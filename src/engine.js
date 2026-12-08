// Verification pipeline: Promela -> spin -a -> compile pan.c -> run pan ->
// replay any counterexample trail with spin -t. The three tools are injected
// so the same code runs in the browser worker and in node tests.
//
//   deps.spin(args, fs)                 -> { code, out }
//   deps.compile(files, defines, key)   -> Promise<verifier>
//   deps.pan(verifier, args, fs)        -> { code, out }
//
// Traces sent to the UI are { title, steps: [{ move, vals }], cycleAt, end? }
// where `move` indexes model.moves (see walkTrace in model.js).

import { MemFS } from './wasi.js';
import { MODEL_FILE, parsePan, parseTrail, parseUnreached, tidyPanOutput, walkTrace, leafStates } from './model.js';

const PAN_FILES = ['pan.c', 'pan.h', 'pan.m', 'pan.t', 'pan.b', 'pan.p'];
const SAFETY_DEFINES = ['-DSAFETY', '-DNOCLAIM', '-DREACH'];
const LIVENESS_DEFINES = [];
const MAX_TRAILS = 50;
const HASH_BITS = '-w18';

const names = (sts) => sts.map((s) => s.name).join(' + ');

export async function verify(model, deps, emit) {
  const stage = (text) => emit({ type: 'stage', text });
  const log = (title, text) => emit({ type: 'log', title, text });
  const check = (c) => emit({ type: 'check', check: c });
  const depth = `-m${Math.max(10000, model.moves.length * 64)}`;

  const generate = (promela, what) => {
    const fs = new MemFS();
    fs.write(MODEL_FILE, promela);
    const r = deps.spin(['-a', MODEL_FILE], fs);
    const ok = r.code === 0 && fs.has('pan.c') && !/\bError:|syntax error/i.test(r.out);
    if (what) log(`spin -a ${MODEL_FILE}  (${what})`, r.out.trim() || '(no output)');
    return { fs, ok, out: r.out.trim() };
  };
  const build = async (fs, defines, key) => {
    const files = {};
    for (const f of PAN_FILES) if (fs.has(f)) files[f] = fs.readText(f);
    return deps.compile(files, defines, key);
  };
  const runPan = (verifier, args, fs) => {
    const r = deps.pan(verifier, args, fs);
    const out = tidyPanOutput(r.out);
    log(`pan ${args.join(' ')}`, out);
    return { out, info: parsePan(out) };
  };
  const replay = (fs, trailFile, flag) => {
    const r = deps.spin([flag, MODEL_FILE], fs);
    log(`spin ${flag} ${MODEL_FILE}`, r.out.trim());
    fs.remove(trailFile);
    return parseTrail(r.out, model);
  };
  const stats = (info) => ({ states: info.statesStored, transitions: info.transitions });
  const incompleteReason = (info) => {
    if (info.depthExceeded) return 'Search depth limit was hit, so the search is incomplete.';
    if (info.incomplete) return 'Spin did not complete the state-space search.';
    return '';
  };
  // range asserts read "((v_x>=lo)&&(v_x<=hi))" (with "-(n)" for negative
  // bounds) in Spin's output
  const fmtBound = (n) => (n < 0 ? `-(${-n})` : String(n));
  const rangeVar = (text) => {
    const s = (text || '').replace(/\s+/g, '');
    return model.vars.find((v) =>
      s.includes(`(v_${v.name}>=${fmtBound(v.lo)})&&(v_${v.name}<=${fmtBound(v.hi)})`) ||
      s.includes(`(v_${v.name}>=${v.lo})&&(v_${v.name}<=${v.hi})`)) || null;
  };
  const ranged = model.rangedVars || model.vars.filter((v) => v.type !== 'bool' && model.transitions.some((t) => t.actions.some((a) => a.v === v)));

  // ---- safety: reachability, deadlocks, variable ranges --------------------------
  stage('Spin is generating the verifier…');
  const safety = generate(model.promelaBase, 'safety model');
  if (!safety.ok) throw new Error('Spin rejected the generated model:\n' + safety.out);

  stage('Compiling the verifier…');
  const safetyPan = await build(safety.fs, SAFETY_DEFINES, 'safety\n' + model.promelaBase);

  stage('Checking reachability…');
  {
    const { out, info } = runPan(safetyPan, ['-E', '-A', HASH_BITS, depth], safety.fs);
    if (!info.ran) throw new Error('The verifier did not run:\n' + out);
    const reason = incompleteReason(info);
    const unreachedMoves = parseUnreached(out, model);
    const reached = new Set();
    for (const mv of model.moves) if (!unreachedMoves.has(mv)) mv.sets.forEach((s) => reached.add(s));
    const unreachable = model.states.filter((s) => !reached.has(s) && !s.synthetic);
    const fired = new Set(model.moves.filter((mv) => mv.t && !unreachedMoves.has(mv)).map((mv) => mv.t));
    // transitions out of reachable states that can never be taken (a guard
    // that is never true, a region that never finishes, ...)
    const dead = model.transitions.filter((t) => !fired.has(t) && reached.has(t.src));
    const parts = [];
    if (unreachable.length) {
      parts.push(`${unreachable.length} of ${model.states.filter((s) => !s.synthetic).length} states can never be entered.`);
    }
    if (dead.length) parts.push(`${dead.length} transition${dead.length === 1 ? '' : 's'} out of reachable states can never be taken.`);
    const baseSummary = parts.length
      ? parts.join(' ')
      : `All ${model.states.filter((s) => !s.synthetic).length} states can be entered${model.transitions.some((t) => t.guard) ? ' and every transition can be taken' : ''}.`;
    check({
      id: 'reach',
      kind: 'reach',
      title: 'Every state is reachable',
      status: parts.length || reason ? 'warn' : 'pass',
      summary: reason ? `${baseSummary} ${reason}` : baseSummary,
      unreachable: unreachable.map((s) => s.n),
      deadTransitions: dead.map((t) => t.id),
      stats: stats(info),
    });
  }

  stage('Checking for deadlocks…');
  {
    // -A disables variable-range asserts so range errors cannot consume the
    // -c50 trail budget or mask deadlocks (native invalid end states).
    const { out, info } = runPan(safetyPan, ['-A', '-e', `-c${MAX_TRAILS}`, HASH_BITS, depth], safety.fs);
    if (!info.ran) {
      check({
        id: 'deadlock',
        kind: 'deadlock',
        title: 'No deadlocks',
        status: 'error',
        summary: 'The verifier did not run: ' + out.split('\n')[0],
        traces: [],
        stats: stats(info),
      });
    } else {
      const byEnd = new Map();
      for (const file of info.trails) {
        const m = /(\d+)\.trail$/.exec(file);
        const trail = replay(safety.fs, file, m ? `-t${m[1]}` : '-t');
        if (!trail.steps.length) continue;
        const walked = walkTrace(model, trail.steps);
        const end = leafStates(walked[walked.length - 1].active);
        const key = end.map((s) => s.n).sort().join(',');
        const prev = byEnd.get(key);
        if (!prev || trail.steps.length < prev.steps.length) byEnd.set(key, { steps: trail.steps, end });
      }
      const traces = [...byEnd.values()].map(({ steps, end }) => ({
        title: `Stuck in ${names(end)}`,
        steps,
        cycleAt: null,
        end: end.map((s) => s.n),
      }));
      const reason = incompleteReason(info);
      const capped = info.errors >= MAX_TRAILS ? ` (stopped after ${MAX_TRAILS} trails; more may exist)` : '';
      const failed = traces.length > 0 || (info.errors || 0) > 0;
      check({
        id: 'deadlock',
        kind: 'deadlock',
        title: 'No deadlocks',
        status: failed ? 'fail' : reason ? 'warn' : 'pass',
        summary: traces.length
          ? `${traces.length} way${traces.length === 1 ? '' : 's'} to get stuck where no transition can be taken and the machine is not in a final state.${capped}`
          : failed
            ? 'The machine can reach a deadlock.'
            : reason
              ? `Not proven: ${reason}`
              : 'The machine can always take a step, or has stopped in a final state.',
        traces,
        stats: stats(info),
      });
    }
  }

  if (ranged.length) {
    stage('Checking variable ranges…');
    // -E disables invalid-end-state deadlocks so deadlocks cannot consume the
    // -c50 trail budget or mask variable range / overflow violations.
    const { out, info } = runPan(safetyPan, ['-E', '-e', `-c${MAX_TRAILS}`, HASH_BITS, depth], safety.fs);
    if (!info.ran) {
      check({
        id: 'range',
        kind: 'range',
        title: 'Variables stay in range',
        status: 'error',
        summary: 'The verifier did not run: ' + out.split('\n')[0],
        traces: [],
        stats: stats(info),
      });
    } else {
      const byVar = new Map();
      for (const file of info.trails) {
        const m = /(\d+)\.trail$/.exec(file);
        const trail = replay(safety.fs, file, m ? `-t${m[1]}` : '-t');
        if (!trail.steps.length) continue;
        const v = rangeVar(trail.assertText);
        const key = v ? v.name : '?';
        const prev = byVar.get(key);
        if (!prev || trail.steps.length < prev.steps.length) {
          byVar.set(key, { steps: trail.steps, v, vals: trail.steps[trail.steps.length - 1].vals });
        }
      }
      const rtraces = [...byVar.values()].map(({ steps, v, vals }) => {
        if (!v) return { title: 'An action overflows or divides by zero', steps, cycleAt: null };
        const val = vals[model.vars.indexOf(v)];
        const title = val < v.lo || val > v.hi
          ? `${v.name} = ${val}, outside ${v.lo}..${v.hi}`
          : `${v.name} overflows 32-bit integer (outside ${v.lo}..${v.hi})`;
        return { title, steps, cycleAt: null };
      });
      const reason = incompleteReason(info);
      const capped = info.errors >= MAX_TRAILS ? ` (stopped after ${MAX_TRAILS} trails; more may exist)` : '';
      const failed = rtraces.length > 0 || (info.errors || 0) > 0;
      check({
        id: 'range',
        kind: 'range',
        title: 'Variables stay in range',
        status: failed ? 'fail' : reason ? 'warn' : 'pass',
        summary: failed
          ? `An action can set ${rtraces.length === 1 ? 'a variable' : 'variables'} outside the range declared with @var.${capped}`
          : reason
            ? `Not proven: ${reason}`
            : `${ranged.map((v) => `${v.name} stays within ${v.lo}..${v.hi}`).join('; ')}.`,
        traces: rtraces,
        stats: stats(info),
      });
    }
  }

  // ---- LTL properties -------------------------------------------------------
  const props = model.properties;
  if (!props.length) return;
  const propCheck = (p, rest) => ({ id: 'ltl:' + p.claim, kind: 'ltl', title: p.name, formula: p.formula, line: p.line, ...rest });

  stage('Translating LTL properties…');
  const valid = [];
  for (const p of props) {
    if (p.error) {
      check(propCheck(p, { status: 'error', summary: p.error }));
      continue;
    }
    const one = generate(model.promelaWith([p]), null);
    if (!one.ok) {
      log(`spin -a ${MODEL_FILE}  (property ${p.name})`, one.out);
      const why = one.out.split('\n').filter((l) => /error|expected|tl_spin/i.test(l)).join(' ').trim();
      check(propCheck(p, { status: 'error', summary: 'Spin could not parse this formula. ' + why }));
      continue;
    }
    valid.push(p);
  }
  if (!valid.length) return;

  const text = model.promelaWith(valid);
  const live = generate(text, 'model with LTL claims');
  if (!live.ok) throw new Error('Spin rejected the model with LTL claims:\n' + live.out);
  stage('Compiling the LTL verifier…');
  const livePan = await build(live.fs, LIVENESS_DEFINES, 'ltl\n' + text);

  for (const p of valid) {
    stage(`Checking ${p.name}…`);
    const { out, info } = runPan(livePan, ['-a', '-N', p.claim, HASH_BITS, depth], live.fs);
    if (!info.ran) {
      check(propCheck(p, { status: 'error', summary: 'The verifier did not run: ' + out.split('\n')[0] }));
      continue;
    }
    if (!info.errors) {
      const reason = incompleteReason(info);
      check(propCheck(p, {
        status: reason ? 'warn' : 'pass',
        summary: reason ? `Not proven: ${reason}` : 'Holds on every execution.',
        stats: stats(info),
      }));
      continue;
    }
    const traces = [];
    let trail = null;
    for (const file of info.trails.slice(0, 1)) {
      trail = replay(live.fs, file, '-t');
      traces.push({ title: 'Counterexample', steps: trail.steps, cycleAt: trail.cycleAt });
    }
    // Only assertions originating in model.pml (not Spin's _spin_nvr.tmp claim)
    // represent @var range or arithmetic-overflow violations.
    const outOfRange = Boolean(
      trail &&
      trail.assertLine !== null &&
      (rangeVar(trail.assertText) || /!m_oob/.test((trail.assertText || '').replace(/\s+/g, ''))),
    );
    check(propCheck(p, {
      status: outOfRange ? 'error' : 'fail',
      summary: outOfRange
        ? 'Not decided: a variable leaves its declared range first (see "Variables stay in range").'
        : /acceptance cycle/.test(info.messages.join(' '))
          ? 'Violated: there is an execution that avoids it forever.'
          : 'Violated: there is an execution that breaks it.',
      traces: outOfRange ? [] : traces,
      stats: stats(info),
    }));
  }
}
