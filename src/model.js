// Turns the parsed diagram graph (D2, Mermaid or PlantUML) into a Promela
// model for Spin, and reads Spin's output back in terms of diagram states.
//
// Encoding. Every region of the machine (the top level, each region of a
// concurrent composite, each branch of a fork/join pair) is a Promela process
// with a variable r<k> holding the number of its active state (0 = inactive).
// Each diagram transition is one line of the form
//     :: atomic { (r0 == 3 && guard) -> d_step { r0 = 4; actions; printf("@M ...") } }
// so it fires as one indivisible step, Spin's "unreached" report names the
// transitions that can never fire, and a replayed trail prints "@M <move>
// <variable values>" for every step taken. In the safety model Spin's native
// invalid-end-state check reports deadlocks whenever machine() gets stuck
// without being able to break out in a final state.

import { nodeKey, shortLabel } from './d2parse.js';
import { splitLabel, parseExpr, parseActions, splitActions, parseAction, parseVarSpec } from './expr.js';

export const MODEL_FILE = 'model.pml';

const LTL_OPS_EXACT = { U: 'U', W: 'W', V: 'V', X: 'X' };
const LTL_WORDS_LOWER = {
  always: '[]', eventually: '<>', until: 'U', weakuntil: 'W', stronguntil: 'U',
  release: 'V', next: 'X', implies: '->', equivalent: '<->',
  not: '!', and: '&&', or: '||', true: 'true', false: 'false',
};
export const isLtlOperator = (w) => Boolean(LTL_OPS_EXACT[w] || LTL_WORDS_LOWER[String(w).toLowerCase()]);

const clean = (s) => String(s).replace(/\*\//g, '* /').replace(/\s+/g, ' ').trim();
const uniq = (xs) => [...new Set(xs)];

/**
 * Build the state machine and its Promela text. `issues` are problems with
 * the diagram or its directives ({ level, message, line }).
 */
export function buildModel(graph) {
  const issues = [
    ...(graph.errors || []).map((e) => ({ level: 'error', ...e })),
    ...graph.warnings.map((w) => ({ level: 'warn', ...w })),
  ];
  const error = (message, line) => issues.push({ level: 'error', message, line });
  const warn = (message, line) => issues.push({ level: 'warn', message, line });
  const keyOf = graph.keyOf || nodeKey;
  const implicit = graph.implicit || { initial: [], final: [] };
  const nodes = new Map(graph.nodes);
  let edges = graph.edges.map((e) => ({ ...e, stmts: [...(e.stmts || [])] }));
  const ocRegions = new Map([...(graph.regions || new Map())].map(([k, rs]) => [k, rs.map((r) => ({ ...r, states: [...r.states] }))]));

  // ---- variables -------------------------------------------------------------
  const vars = new Map();
  const enumValues = new Map();
  const enumOwners = new Map();
  for (const d of graph.directives.vars || []) {
    try {
      const v = parseVarSpec(d.name, d.spec);
      if (vars.has(v.name)) throw new Error(`@var ${v.name} is declared twice.`);
      v.line = d.line;
      vars.set(v.name, v);
      v.values?.forEach((x, k) => {
        if (enumValues.has(x) && enumValues.get(x) !== k) error(`"${x}" is a value of two @var lists at different positions; rename one.`, d.line);
        enumValues.set(x, k);
        if (!enumOwners.has(x)) enumOwners.set(x, v.name);
      });
    } catch (e) {
      error(e.message, d.line);
    }
  }

  // ---- fork/join pairs become concurrent branches ------------------------------
  const pairedJoins = pairForks(nodes, edges, ocRegions, warn);
  edges = edges.filter((e) => !e.dropped);

  const mapJoinKey = (k) => pairedJoins.get(k) ?? k;
  const completionFinalKeys = new Set((implicit.completionFinal || []).map(mapJoinKey));
  for (const k of implicit.final || []) {
    if (pairedJoins.has(k)) completionFinalKeys.add(pairedJoins.get(k));
  }
  const implicitInitial = (implicit.initial || []).map(mapJoinKey);
  const implicitFinal = uniq((implicit.final || []).map(mapJoinKey));

  // ---- states ------------------------------------------------------------------
  const used = new Set();
  for (const e of edges) used.add(e.src).add(e.dst);
  for (const key of [...implicitInitial, ...implicitFinal]) used.add(key);
  for (const [oc, regs] of ocRegions) {
    used.add(oc);
    for (const r of regs) r.states.forEach((k) => used.add(k));
  }
  const states = [];
  const byKey = new Map();
  const nonState = graph.nonStateShapes || new Set();
  for (const n of nodes.values()) {
    if (n.paired && !edges.some((e) => e.src === n.key || e.dst === n.key)) continue;
    if (!used.has(n.key)) {
      if (n.children === 0 && !n.synthetic && !n.paired && !nonState.has(n.shape || '')) {
        warn(`"${n.id}" has no connections, so it is not part of the state machine.`, n.line);
      }
      continue;
    }
    const st = {
      n: states.length + 1, key: n.key, svgKey: n.svgKey || n.key, id: n.id,
      name: n.synthetic ? n.label : shortLabel(n), line: n.line,
      out: [], in: [], region: null, oc: null, synthetic: !!n.synthetic,
      completionFinal: false,
    };
    states.push(st);
    if (!n.synthetic) byKey.set(n.key, st);
  }
  const byAnyKey = new Map(states.map((s) => [s.key, s]));

  // ---- regions -------------------------------------------------------------------
  const root = {
    k: 0, name: 'top level', owner: null, states: [], initial: [], final: [],
    initLabels: implicit.initLabels || new Map(), initActions: new Map(),
  };
  const regions = [root];
  const regionOfKey = new Map();
  for (const [ocKey, regs] of ocRegions) {
    const oc = byAnyKey.get(ocKey);
    if (!oc) continue;
    oc.oc = regs.map((r, i) => {
      const reg = {
        k: regions.length, name: r.name || `${oc.id} region ${i + 1}`, owner: oc, states: [],
        initial: [], final: [], implicitInitial: r.initial || [], implicitFinal: r.final || [],
        stmts: r.stmts || new Map(), initLabels: r.initLabels || new Map(), initActions: new Map(),
      };
      regions.push(reg);
      for (const key of r.states) {
        if (regionOfKey.has(key) && regionOfKey.get(key) !== reg) error(`"${key}" is in two concurrent regions.`, oc.line);
        regionOfKey.set(key, reg);
      }
      return reg;
    });
  }
  for (const st of states) {
    st.region = regionOfKey.get(st.key) || root;
    st.region.states.push(st);
  }
  for (const r of regions) r.parent = r.owner ? r.owner.region : null;
  const at = (st) => `r${st.region.k} == ${st.n}`;

  // ---- transitions -----------------------------------------------------------------
  const transitions = [];
  const sameElseGroups = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
  for (const e of edges) {
    const src = byAnyKey.get(e.src), dst = byAnyKey.get(e.dst);
    if (!src || !dst) continue;
    if (src.region !== dst.region) {
      error(`${src.id} → ${dst.id} crosses into or out of a concurrent region; only transitions inside one region, or to and from the whole composite, are supported.`, e.line);
      continue;
    }
    const label = e.label ? clean(e.label) : '';
    const origSrc = e.origSrc ?? src.key;
    let t = src.out.find((x) => x.dst === dst && x.label === label && x.origSrc === origSrc && sameElseGroups(x.elseGroups, e.elseGroups));
    if (t) {
      for (const i of e.stmts) if (!t.stmts.includes(i)) t.stmts.push(i);
      continue;
    }
    const parts = splitLabel(label);
    t = {
      id: transitions.length, src, dst, origSrc,
      label, labels: label ? [label] : [], line: e.line, stmts: [...e.stmts],
      event: parts.event, guardText: parts.guard, actionText: parts.action,
      completion: !!src.oc && (!!e.completion || !parts.event),
      guard: null, isElse: false, elseGroups: e.elseGroups || [], actions: [],
    };
    transitions.push(t);
    src.out.push(t);
    dst.in.push(t);
  }

  // ---- names in expressions: variables, enum values, states ---------------------
  const groups = new Map();
  for (const [id, members] of graph.groups || []) {
    const sts = members.map((k) => byKey.get(k)).filter(Boolean);
    if (sts.length) groups.set(keyOf(id), sts);
  }
  const joins = new Map(); // join name -> its per-branch states
  for (const st of states) if (st.synthetic) joins.set(keyOf(st.id), [...(joins.get(keyOf(st.id)) || []), st]);
  const stateCond = (name) => {
    const st = byKey.get(keyOf(name));
    if (st) return `(${at(st)})`;
    const g = groups.get(keyOf(name));
    if (g) return '(' + g.map(at).join(' || ') + ')';
    const j = joins.get(keyOf(name));
    if (j) return '(' + j.map(at).join(' && ') + ')';
    return null;
  };
  const exactStates = new Set([
    ...[...byKey.values()].map((s) => s.id),
    ...[...(graph.groups || [])].map(([id]) => id),
    ...states.filter((s) => s.synthetic && s.id !== '[*]').map((s) => s.id),
  ]);
  for (const v of vars.values()) {
    if (exactStates.has(v.name)) {
      warn(`Variable "${v.name}" has the same name as a state; quote "${v.name}" to refer to the state.`, v.line);
    }
    for (const x of v.values || []) {
      if (vars.has(x)) {
        warn(`Value "${x}" of @var ${v.name} has the same name as @var ${x}.`, v.line);
      } else if (exactStates.has(x)) {
        warn(`Value "${x}" of @var ${v.name} has the same name as a state; quote "${x}" to refer to the state.`, v.line);
      }
    }
  }

  const resolve = (name, quoted, ctx = {}) => {
    if (!quoted && vars.has(name)) return `v_${name}`;
    if (!quoted && enumValues.has(name)) {
      if (ctx.inComparison) return String(enumValues.get(name));
      if (exactStates.has(name)) return stateCond(name);
      const owner = enumOwners.get(name);
      throw new Error(`"${name}" is a value of @var ${owner}, not a state; write "${owner} == ${name}"`);
    }
    return stateCond(name);
  };

  const parseActionText = (actionText, whereText, line) => {
    try {
      return parseActions(actionText, vars, resolve);
    } catch (err) {
      // apply the parts that are valid assignments; the rest (often plain
      // descriptions such as "send ACK") are reported and skipped
      const ok = [], bad = [];
      for (const part of splitActions(actionText)) {
        try {
          ok.push(parseAction(part, vars, resolve));
        } catch (e) {
          bad.push(e.message);
        }
      }
      if (ok.length) {
        warn(`Part of the action "/ ${actionText}" on ${whereText} is not applied: ${bad.join('; ')}. The other assignments are applied.`, line);
        return ok;
      }
      warn(`Action "/ ${actionText}" on ${whereText} is not applied: ${err.message}.`, line);
      return [];
    }
  };

  const resolveElseGroups = (elseGroups, whereText, line) => {
    const conds = [];
    for (const group of elseGroups || []) {
      if (!group.length) continue;
      const checked = [];
      let hadUnchecked = false;
      for (const g of group) {
        if (g === null) {
          checked.push('1');
          continue;
        }
        try {
          checked.push(parseExpr(g, resolve));
        } catch {
          hadUnchecked = true;
        }
      }
      if (hadUnchecked) {
        warn(`Guard [else] on ${whereText} cannot exclude an unchecked sibling guard, so this transition may be taken whenever checked sibling guards are false.`, line);
      }
      if (checked.length) conds.push(`!(${checked.map((c) => `(${c})`).join(' || ')})`);
    }
    return conds;
  };

  const where = (t) => `${t.src.name} → ${t.dst.name}`;
  for (const t of transitions) {
    if (t.guardText !== null) {
      if (/^else$/i.test(t.guardText)) {
        t.isElse = true;
      } else {
        try {
          t.guard = parseExpr(t.guardText, resolve);
        } catch (err) {
          t.uncheckedGuard = true;
          warn(`Guard [${t.guardText}] on ${where(t)} is not checked: ${err.message}.${vars.size ? '' : ' Declare variables with @var to use them in guards.'}`, t.line);
        }
      }
    }
    if (t.elseGroups.length) {
      const elseConds = resolveElseGroups(t.elseGroups, where(t), t.line);
      if (elseConds.length) {
        t.guard = t.guard ? `${t.guard} && ${elseConds.join(' && ')}` : elseConds.join(' && ');
      }
    }
    if (t.actionText !== null) {
      t.actions = parseActionText(t.actionText, where(t), t.line);
    }
  }

  // ---- initial and final states, per region ----------------------------------------
  const lookup = (refs, what) => {
    const out = [];
    for (const r of refs) {
      const rawKey = keyOf(r.id);
      const mappedKey = what === 'final' && pairedJoins.has(rawKey) ? pairedJoins.get(rawKey) : rawKey;
      if (what === 'final' && pairedJoins.has(rawKey)) completionFinalKeys.add(mappedKey);
      const st = byKey.get(mappedKey);
      if (!st) error(`@${what}: "${r.id}" is not a state in this diagram.`, r.line);
      else if (!out.includes(st)) out.push(st);
    }
    return out;
  };
  const fromKeys = (keys) => keys.map((k) => byAnyKey.get(mapJoinKey(k))).filter(Boolean);
  const dirInitial = graph.directives.initial ? lookup(graph.directives.initial, 'initial') : null;
  const dirFinal = graph.directives.final ? lookup(graph.directives.final, 'final') : null;
  const auto = (r) => {
    const own = r.states.filter((s) => !s.synthetic);
    const free = own.filter((s) => s.in.every((t) => t.src === s));
    return free.length ? free : own.slice(0, 1);
  };
  let initialSource = 'directive';
  const dirFinalRegions = new Set();
  for (const r of regions) {
    const mine = (dirInitial || []).filter((s) => s.region === r);
    const finals = (dirFinal || []).filter((s) => s.region === r);
    if (finals.length) dirFinalRegions.add(r);
    if (r === root) {
      r.initial = mine;
      if (!r.initial.length) {
        r.initial = fromKeys(implicitInitial).filter((s) => s.region === r);
        initialSource = 'diagram';
      }
      if (!r.initial.length && r.states.length) {
        initialSource = 'auto';
        r.initial = auto(r);
      }
      r.final = finals.length ? finals : fromKeys(implicitFinal).filter((s) => s.region === r);
    } else {
      r.initial = mine.length ? mine : fromKeys(r.implicitInitial).filter((s) => s.region === r);
      if (!r.initial.length) r.initial = auto(r);
      r.final = finals.length ? finals : r.states.filter((s) => r.implicitFinal.map(mapJoinKey).includes(s.key) || s.synthetic);
    }
    // Parse actions/guards on initial transitions ([*] --> st : / action)
    for (const st of r.initial) {
      const lbls = r.initLabels.get(st.key) || [];
      const acts = [];
      for (const { label, line } of lbls) {
        const parts = splitLabel(label);
        if (parts.guard) {
          warn(`Guard [${parts.guard}] on initial transition into "${st.name}" is not checked.`, line);
        }
        if (parts.action) {
          acts.push(...parseActionText(parts.action, `initial transition into ${st.name}`, line));
        }
      }
      if (acts.length) r.initActions.set(st.key, acts);
    }
  }
  for (const st of states) {
    if (st.oc && completionFinalKeys.has(st.key)) st.completionFinal = true;
    st.finalGuards = [];
    st.finalGuardConds = [];
    st.unconditionalFinal = false;
  }
  const unconditionalKeys = new Set((implicit.unconditionalFinal || []).map(mapJoinKey));
  for (const st of states) {
    if (dirFinalRegions.has(st.region) || unconditionalKeys.has(st.key)) st.unconditionalFinal = true;
  }
  for (const fg of implicit.finalGuards || []) {
    const st = byAnyKey.get(mapJoinKey(fg.state));
    if (!st || dirFinalRegions.has(st.region)) continue;
    let parsedGuard = null;
    let uncheckedGuard = false;
    const whereExit = `${st.name} → [*]`;
    if (fg.guard !== null) {
      try {
        parsedGuard = parseExpr(fg.guard, resolve);
      } catch (err) {
        uncheckedGuard = true;
        warn(`Guard [${fg.guard}] on ${whereExit} is not checked: ${err.message}.${vars.size ? '' : ' Declare variables with @var to use them in guards.'}`, fg.line);
      }
    }
    const elseConds = resolveElseGroups(fg.elseGroups, whereExit, fg.line);
    const condParts = [parsedGuard, ...elseConds].filter(Boolean);
    const cond = condParts.length ? condParts.join(' && ') : null;
    if (uncheckedGuard && !elseConds.length) {
      st.unconditionalFinal = true;
    } else if (cond) {
      st.finalGuardConds.push(cond);
    } else {
      st.unconditionalFinal = true;
    }
    st.finalGuards.push({
      src: st,
      origSrc: fg.origSrc,
      guard: cond,
      uncheckedGuard,
      completion: !!st.oc && !!fg.completion,
    });
  }

  const initial = regions.flatMap((r) => r.initial);
  const final = regions.flatMap((r) => r.final);
  const initialAuto = initialSource === 'auto';
  const finalSource = graph.directives.final ? 'directive' : 'diagram';

  // completion transitions out of a concurrent composite wait for every region
  const finalAt = (st) => {
    const base = st.oc && st.completionFinal ? `(${at(st)} && (${completionCond(st)}))` : at(st);
    if (!st.unconditionalFinal && st.finalGuardConds.length) {
      const g = st.finalGuardConds.length > 1 ? `(${st.finalGuardConds.join(' || ')})` : st.finalGuardConds[0];
      return `(${base} && ${g})`;
    }
    return base;
  };
  const completionCond = (st) => st.oc.map((r) => (r.final.length ? '(' + r.final.map(finalAt).join(' || ') + ')' : '0')).join(' && ');
  for (const t of transitions) {
    if (!t.completion) continue;
    const stuck = t.src.oc.filter((r) => !r.final.length);
    if (stuck.length) {
      warn(`${where(t)} is only taken once every region of "${t.src.name}" has finished, but ${stuck.map((r) => r.name).join(', ')} has no final state, so it never is.`, t.line);
    }
  }
  for (const st of final) {
    if (!st.completionFinal) continue;
    const stuck = st.oc.filter((r) => !r.final.length);
    if (stuck.length) {
      warn(`"${st.name}" only finishes once every region has finished, but ${stuck.map((r) => r.name).join(', ')} has no final state, so it never does.`, st.line);
    }
  }
  const enabled = (t) => [t.completion ? completionCond(t.src) : null, t.guard].filter(Boolean).join(' && ') || '1';
  for (const t of transitions) {
    if (!t.isElse) continue;
    const allOthers = [
      ...t.src.out.filter((x) => x !== t && !x.isElse && x.origSrc === t.origSrc && (!t.completion || x.completion)),
      ...(t.src.finalGuards || []).filter((fg) => fg.origSrc === t.origSrc && (!t.completion || fg.completion)),
    ];
    const others = allOthers.filter((x) => !x.uncheckedGuard);
    if (allOthers.some((x) => x.uncheckedGuard)) {
      warn(`Guard [else] on ${where(t)} cannot exclude an unchecked sibling guard, so this transition may be taken whenever checked sibling guards are false.`, t.line);
    }
    t.guard = others.length ? `!(${others.map((x) => `(${enabled(x)})`).join(' || ')})` : null;
  }

  // ---- LTL properties --------------------------------------------------------------
  const properties = graph.directives.ltl.map((p, k) => {
    const prop = { claim: `p${k + 1}`, name: p.name || `p${k + 1}`, formula: p.formula, line: p.line };
    try {
      prop.promela = translateLtl(p.formula, resolve);
    } catch (err) {
      prop.error = err.message;
    }
    if (!prop.error) {
      const v = vacuousAlways(p.formula);
      if (v) {
        warn(`Property "${prop.name}" reads as "${v.read}": its "if" part says ${v.cond} holds for ever, which is false on almost every run, so the property passes without checking anything. ` +
          `To check "whenever ${v.cond}, …", put the brackets around the whole implication: ${v.fixed}`, p.line);
      }
    }
    return prop;
  });

  const model = {
    lang: graph.lang || 'd2', renderSource: graph.renderSource || null, stmtCount: graph.stmtCount || 0,
    states, transitions, regions, vars: [...vars.values()], initial, final, initialAuto, initialSource, finalSource,
    issues, properties, concurrent: regions.length > 1,
    // true when a name in a guard or action means something (a variable, a
    // value or a state); used to find undeclared variables
    knownName: (name) => vars.has(name) || enumValues.has(name) || stateCond(name) != null,
  };
  Object.assign(model, generatePromela(model, enabled, at, completionCond, finalAt));
  return model;
}

/**
 * Turn each fork whose branches all meet at one join into a concurrent
 * composite: the fork becomes the composite state, each branch a region that
 * starts at the fork's target and finishes on reaching the join, and the
 * join's outgoing transitions are taken once every branch has finished.
 * Updates nodes, edges and ocRegions in place; returns joinKey -> forkKey.
 */
function pairForks(nodes, edges, ocRegions, warn) {
  const forks = [...nodes.values()].filter((n) => n.shape === 'fork');
  const done = new Set();
  const pairedJoins = new Map();
  const live = () => edges.filter((e) => !e.dropped);
  // inner forks first: a fork waits while one of its branches has an unpaired fork
  for (let pass = 0; pass <= forks.length; pass++) {
    let progress = false;
    for (const f of forks) {
      if (done.has(f.key)) continue;
      // A transition out of a composite around the fork ("CLOSING --> CLOSED : RST")
      // is copied onto every state inside it, the fork included. Those copies are
      // not part of the branches: once paired, the fork's own copy leaves the
      // concurrent state from wherever the branches are.
      const inherited = (e) => e.origSrc !== undefined && e.origSrc !== e.src;
      const copyKey = (e) => [e.origSrc, e.line, e.label || '', e.dst].join('\u0000');
      const around = new Set(live().filter((e) => e.src === f.key && inherited(e)).map(copyKey));
      const own = (e) => !(inherited(e) && around.has(copyKey(e)));
      const outs = live().filter((e) => e.src === f.key && own(e));
      const result = walkBranches(f, outs, live().filter(own), nodes, done);
      if (result === 'later') continue;
      done.add(f.key);
      progress = true;
      if (!result) {
        warn(`Fork "${f.id}" has no single join that every branch reaches on its own, so its branches are read as alternatives, not parallel.`, f.line);
        continue;
      }
      const { join, branches } = result;
      const inside = new Set([join.key, ...branches.flatMap((b) => [...b.states])]);
      for (const e of live()) if (!own(e) && inside.has(e.src)) e.dropped = true;
      nodes.set(join.key, { ...join, paired: true });
      pairedJoins.set(join.key, f.key);
      for (const e of outs) {
        e.dropped = true;
        const parts = splitLabel(e.label || '');
        if (parts.guard) warn(`Guards on transitions out of fork "${f.id}" are ignored: every branch starts.`, e.line);
        if (parts.action) warn(`Actions on transitions out of fork "${f.id}" are ignored: put the action on the transition into the fork or inside the branch.`, e.line);
      }
      const regs = branches.map((b, i) => {
        const key = `${join.key}\u0000${f.key}\u0000${i}`;
        nodes.set(key, { key, id: join.id, svgKey: join.key, label: shortLabel(join), line: join.line, children: 0, synthetic: true });
        return { name: `${f.id} branch ${i + 1}`, states: [...b.states, key], initial: [b.first], final: [key], stmts: new Map([[b.first, b.edge.stmts || []]]), joinKey: key };
      });
      ocRegions.set(f.key, regs);
      for (const e of live()) {
        if (e.dst === join.key) {
          const i = branches.findIndex((b) => b.states.has(e.src));
          if (i >= 0) e.dst = regs[i].joinKey;
        }
        if (e.src === join.key) {
          e.src = f.key;
          e.completion = true;
        }
      }
    }
    if (!progress) break;
  }
  for (const f of forks) {
    if (!done.has(f.key)) warn(`Fork "${f.id}" could not be paired with a join, so its branches are read as alternatives, not parallel.`, f.line);
  }
  return pairedJoins;
}

function walkBranches(f, outs, edges, nodes, done) {
  if (outs.length < 2) return null;
  let join = null;
  const branches = [];
  for (const o of outs) {
    const seen = new Set();
    const stack = [o.dst];
    let reached = null;
    while (stack.length) {
      const k = stack.pop();
      const n = nodes.get(k);
      if (n?.shape === 'join') {
        if (reached && reached !== n) return null;
        reached = n;
        continue;
      }
      if (k === f.key) return null;
      if (n?.shape === 'fork' && !done.has(k)) return 'later';
      if (seen.has(k)) continue;
      seen.add(k);
      for (const e of edges) if (e.src === k) stack.push(e.dst);
    }
    if (!reached || (join && join !== reached)) return null;
    join = reached;
    branches.push({ first: o.dst, states: seen, edge: o });
  }
  // branches must not share states, and only the fork may lead into them
  const all = new Set();
  for (const b of branches) {
    for (const k of b.states) {
      if (all.has(k)) return null;
      all.add(k);
    }
  }
  for (const e of edges) {
    if (all.has(e.dst) && !all.has(e.src) && e.src !== f.key) return null;
    if (e.dst === join.key && !all.has(e.src)) return null;
  }
  return { join, branches };
}

const REL_OPS = new Set(['==', '!=', '<=', '>=', '<', '>']);
const ADD_OPS = new Set(['+', '-']);
const MUL_OPS = new Set(['*', '/', '%']);
const ARITH_OR_REL = new Set([...REL_OPS, ...ADD_OPS, ...MUL_OPS]);

/**
 * Parse an LTL formula into parenthesized Spin Promela LTL so comparisons such
 * as `[] x != 0` or `<> x > 0` bind tighter than `[]`/`<>`/`X` (avoiding Spin's
 * spin.y precedence trap where `[]` binds tighter than `!=` and corrupts into
 * raw token IDs).
 */
function translateLtl(formula, resolve) {
  const re = /\s+|(\[\]|<->|<>|->|&&|\|\||==|!=|<=|>=|[!()<>+*/%=-])|(\d+)|"([^"]*)"|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)|(.)/gy;
  const toks = [];
  let m;
  while ((m = re.exec(formula))) {
    if (m[1]) toks.push({ op: m[1] === '=' ? '==' : m[1] });
    else if (m[2]) toks.push({ num: m[2] });
    else if (m[3] !== undefined) toks.push({ word: m[3], quoted: true });
    else if (m[4]) {
      const ltlOp = LTL_OPS_EXACT[m[4]] || LTL_WORDS_LOWER[m[4].toLowerCase()];
      if (ltlOp === 'true' || ltlOp === 'false') toks.push({ lit: ltlOp });
      else if (ltlOp) toks.push({ op: ltlOp });
      else toks.push({ word: m[4], quoted: false });
    } else if (m[5]) throw new Error(`Unexpected "${m[5]}" in formula.`);
  }
  if (!toks.length) throw new Error('Empty formula.');

  let i = 0;
  const peek = () => toks[i];
  const parseImplies = () => {
    let left = parseOr();
    while (peek()?.op === '->' || peek()?.op === '<->') {
      const op = toks[i++].op;
      const right = parseOr();
      left = { code: `((${left.code}) ${op} (${right.code}))`, temporal: left.temporal || right.temporal };
    }
    return left;
  };
  const parseOr = () => {
    let left = parseAnd();
    while (peek()?.op === '||') {
      i++;
      const right = parseAnd();
      left = { code: `((${left.code}) || (${right.code}))`, temporal: left.temporal || right.temporal };
    }
    return left;
  };
  const parseAnd = () => {
    let left = parseTemporalBin();
    while (peek()?.op === '&&') {
      i++;
      const right = parseTemporalBin();
      left = { code: `((${left.code}) && (${right.code}))`, temporal: left.temporal || right.temporal };
    }
    return left;
  };
  const parseTemporalBin = () => {
    let left = parseUnary();
    while (peek()?.op === 'U' || peek()?.op === 'W' || peek()?.op === 'V') {
      const op = toks[i++].op;
      const right = parseUnary();
      left = { code: `((${left.code}) ${op} (${right.code}))`, temporal: true };
    }
    return left;
  };
  const parseUnary = () => {
    const op = peek()?.op;
    if (op === '[]' || op === '<>' || op === 'X' || op === '!') {
      i++;
      const sub = parseUnary();
      return { code: `${op} (${sub.code})`, temporal: op !== '!' || sub.temporal };
    }
    return parseCompare(false);
  };
  const parseCompare = (inCmp) => {
    let left = parseAdd(inCmp);
    while (REL_OPS.has(peek()?.op)) {
      const op = toks[i++].op;
      if (left.temporal) throw new Error(`Cannot compare a temporal formula with "${op}".`);
      const right = parseAdd(true);
      if (right.temporal) throw new Error(`Cannot compare a temporal formula with "${op}".`);
      left = { code: `(${left.code} ${op} ${right.code})`, temporal: false };
    }
    return left;
  };
  const parseAdd = (inCmp) => {
    let left = parseMul(inCmp);
    while (ADD_OPS.has(peek()?.op)) {
      const op = toks[i++].op;
      if (left.temporal) throw new Error(`Cannot use "${op}" on a temporal formula.`);
      const right = parseMul(true);
      if (right.temporal) throw new Error(`Cannot use "${op}" on a temporal formula.`);
      left = { code: `(${left.code} ${op} ${right.code})`, temporal: false };
    }
    return left;
  };
  const parseMul = (inCmp) => {
    let left = parseArithUnary(inCmp);
    while (MUL_OPS.has(peek()?.op)) {
      const op = toks[i++].op;
      if (left.temporal) throw new Error(`Cannot use "${op}" on a temporal formula.`);
      const right = parseArithUnary(true);
      if (right.temporal) throw new Error(`Cannot use "${op}" on a temporal formula.`);
      left = { code: `(${left.code} ${op} ${right.code})`, temporal: false };
    }
    return left;
  };
  const parseArithUnary = (inCmp) => {
    if (peek()?.op === '+') {
      i++;
      return parseArithUnary(true);
    }
    if (peek()?.op === '-') {
      i++;
      const a = parseArithUnary(true);
      if (a.temporal) throw new Error('Cannot negate a temporal formula with unary "-".');
      return { code: a.code.startsWith('-') ? `-(${a.code})` : `-${a.code}`, temporal: false };
    }
    return parsePrimary(inCmp);
  };
  const parsePrimary = (inCmp) => {
    const t = toks[i++];
    if (!t) throw new Error('Formula ends unexpectedly.');
    if (t.lit) return { code: t.lit, temporal: false };
    if (t.num) return { code: t.num, temporal: false };
    if (t.op === '(') {
      const inner = inCmp ? parseCompare(true) : parseImplies();
      if (toks[i++]?.op !== ')') throw new Error('Missing ")" in formula.');
      return { code: `(${inner.code})`, temporal: inner.temporal };
    }
    if (t.word !== undefined) {
      const nextOp = peek()?.op;
      const inComparison = Boolean(inCmp || (nextOp && ARITH_OR_REL.has(nextOp)));
      const r = resolve(t.word, t.quoted, { inComparison });
      if (r !== null && r !== undefined) return { code: r, temporal: false };
      throw new Error(`"${t.word}" is not a state, variable or LTL operator.`);
    }
    throw new Error(`Unexpected "${t.op}" in formula.`);
  };

  const res = parseImplies();
  if (i < toks.length) {
    const extra = toks[i];
    throw new Error(`Unexpected "${extra.op ?? extra.word ?? extra.num ?? extra.lit}" in formula.`);
  }
  return res.code;
}

/**
 * Spot "[] p -> q" where the [] covers only p. Unary operators bind more
 * tightly than ->, so it means "([] p) -> q": if p holds for ever, then q.
 * That is almost never meant and passes vacuously. Returns { read, cond,
 * fixed } for the warning, or null.
 */
export function vacuousAlways(formula) {
  const re = /\s+|(\[\]|<->|<>|->|&&|\|\||==|!=|<=|>=|[!()<>+*/%=-])|(\d+)|"[^"]*"|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)|(.)/gy;
  const toks = [];
  let m;
  while ((m = re.exec(formula))) {
    if (!m[0].trim()) continue;
    let op = m[1] || null;
    if (m[3] && !op) op = LTL_OPS_EXACT[m[3]] || LTL_WORDS_LOWER[m[3].toLowerCase()] || null;
    if (op === 'true' || op === 'false') op = null;
    toks.push({ op, start: m.index, end: m.index + m[0].length });
  }
  const UNARY = new Set(['!', '[]', '<>', 'X']);
  const BINARY = new Set(['->', '<->', '&&', '||', 'U', 'W', 'V']);
  const text = (a, b) => formula.slice(toks[a].start, toks[b].end).trim();
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].op !== '[]') continue;
    // the operand of this []: unary operators, then a bracketed group or an atom
    let j = i + 1;
    while (j < toks.length && UNARY.has(toks[j].op)) j++;
    if (j >= toks.length) continue;
    if (toks[j].op === '(') {
      let depth = 0;
      for (; j < toks.length; j++) {
        if (toks[j].op === '(') depth++;
        else if (toks[j].op === ')' && --depth === 0) break;
      }
      j++;
    } else {
      while (j < toks.length && !BINARY.has(toks[j].op) && toks[j].op !== ')') j++;
    }
    if (toks[j]?.op !== '->') continue;
    // the right side runs to the end of the enclosing group
    let k = j + 1, depth = 0;
    for (; k < toks.length; k++) {
      if (toks[k].op === '(') depth++;
      else if (toks[k].op === ')' && depth-- === 0) break;
    }
    if (k === j + 1) continue;
    const cond = text(i + 1, j - 1).replace(/^\((.*)\)$/s, '$1');
    const right = text(j + 1, k - 1);
    const fixed = formula.slice(0, toks[i].start) + `[] (${cond} -> ${right})` + formula.slice(toks[k - 1].end);
    return { read: `([] ${cond}) -> ${right}`, cond, fixed: fixed.trim() };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Promela

function generatePromela(model, enabled, at, completionCond, finalAt) {
  const { states, regions, transitions, vars } = model;
  const root = regions[0];
  const lines = [];
  const emit = (s) => lines.push(s);
  const moves = []; // one per d_step line: { line, index, t, sets: [state], resets: [region], stmts, sub? }
  const rv = (r) => `r${r.k}`;
  const type = states.length > 250 ? 'short' : 'byte';
  const fmt = vars.map(() => ' %d').join('');
  const args = vars.map((v) => `, v_${v.name}`).join('');
  const descendants = (st) => (st.oc || []).flatMap((r) => [r, ...r.states.flatMap(descendants)]);
  const allActions = [
    ...transitions.flatMap((t) => t.actions),
    ...regions.flatMap((r) => [...r.initActions.values()].flat()),
  ];
  const rangedVars = uniq(allActions.filter((a) => a.v.type !== 'bool' || a.safeChecks?.length).map((a) => a.v));
  const hasRangedActions = rangedVars.length > 0;
  const hasRegionTransitions = regions.slice(1).some((r) => transitions.some((t) => t.src.region === r));
  const needStopFlag = regions.length > 1 && (root.final.length > 0 || hasRangedActions) && hasRegionTransitions;

  const enterCount = (st) => {
    let total = 1;
    for (const r of st.oc || []) {
      if (!r.initial.length) continue;
      let sum = 0;
      for (const i of r.initial) sum += enterCount(i);
      total *= sum;
    }
    return total;
  };
  // Single deterministic entry path (used when enterCount(st) === 1).
  const singleEnter = (st) => {
    const sets = [st], stmts = [], actions = [];
    for (const r of st.oc || []) {
      if (!r.initial.length) continue;
      const i = r.initial[0];
      stmts.push(...(r.stmts.get(i.key) || []));
      actions.push(...(r.initActions.get(i.key) || []));
      const sub = singleEnter(i);
      sets.push(...sub.sets);
      stmts.push(...sub.stmts);
      actions.push(...sub.actions);
    }
    return { sets, stmts, actions };
  };

  const buildActionStmts = (actions) => {
    const stmts = [];
    const asserts = [];
    const oobChecks = [];
    const staticOobVars = new Set();
    const runtimeSafeVars = new Set();

    for (const a of actions || []) {
      const checks = a.safeChecks || [];
      if (checks.includes('0')) {
        staticOobVars.add(a.v);
        stmts.push('m_oob = 1');
      } else if (checks.length) {
        runtimeSafeVars.add(a.v);
        const safe = checks.join(' && ');
        stmts.push(`if :: (${safe}) -> ${a.promela} :: else -> m_oob = 1 fi`);
      } else {
        stmts.push(a.promela);
      }
    }
    const checkedVars = uniq((actions || []).filter((a) => a.v.type !== 'bool' || a.safeChecks?.length).map((a) => a.v));
    for (const v of checkedVars) {
      const rangeCond = `(v_${v.name} >= ${v.lo} && v_${v.name} <= ${v.hi})`;
      if (staticOobVars.has(v)) {
        asserts.push(`assert(0 && ${rangeCond})`);
      } else if (v.type === 'bool') {
        asserts.push('assert(!m_oob)');
      } else {
        oobChecks.push(`!${rangeCond}`);
        asserts.push(runtimeSafeVars.has(v) ? `assert(!m_oob && ${rangeCond})` : `assert(${rangeCond})`);
      }
    }
    if (oobChecks.length) {
      stmts.push(`m_oob = m_oob || ${oobChecks.join(' || ')}`);
    }
    return { stmts, asserts };
  };

  const step = (move, wrap, tag = '@M') => {
    move.line = lines.length + 1;
    move.index = moves.length;
    moves.push(move);
    const { stmts: actStmts, asserts } = buildActionStmts(move.actions);
    const resets = move.resets.map((r) => `${rv(r)} = 0`);
    const assigns = move.sets.map((s) => `${rv(s.region)} = ${s.n}`);
    const print = `printf("${tag} ${move.index}${fmt}\\n"${args})`;
    emit(wrap([...actStmts, ...resets, ...assigns, ...asserts, print].join('; ')));
  };

  // Emit factorized atomic initialization of all child regions of `st`
  // (used when enterCount(st) > 1 so Promela size stays linear in region initials).
  const emitRegionInits = (st, indent) => {
    const activeRegions = (st.oc || []).filter((r) => r.initial.length > 0);
    for (let idx = 0; idx < activeRegions.length; idx++) {
      const r = activeRegions[idx];
      const semi = idx < activeRegions.length - 1 ? ';' : '';
      if (r.initial.length === 1 && enterCount(r.initial[0]) === 1) {
        const i = r.initial[0];
        const sub = singleEnter(i);
        const subStmts = [...(r.stmts.get(i.key) || []), ...sub.stmts];
        const subActs = [...(r.initActions.get(i.key) || []), ...sub.actions];
        step(
          { t: null, sub: true, sets: sub.sets, resets: [], stmts: subStmts, actions: subActs },
          (b) => `${indent}d_step { ${b} }${semi}`,
          '@E',
        );
      } else {
        emit(`${indent}if`);
        for (const i of r.initial) {
          const iStmts = r.stmts.get(i.key) || [];
          const iActs = r.initActions.get(i.key) || [];
          if (enterCount(i) === 1) {
            const sub = singleEnter(i);
            step(
              { t: null, sub: true, sets: sub.sets, resets: [], stmts: [...iStmts, ...sub.stmts], actions: [...iActs, ...sub.actions] },
              (b) => `${indent}:: d_step { ${b} }`,
              '@E',
            );
          } else {
            emit(`${indent}:: atomic {`);
            step(
              { t: null, sub: true, sets: [i], resets: [], stmts: iStmts, actions: iActs },
              (b) => `${indent}\td_step { ${b} };`,
              '@E',
            );
            emitRegionInits(i, `${indent}\t`);
            emit(`${indent}}`);
          }
        }
        emit(`${indent}fi${semi}`);
      }
    }
  };

  emit('/* Generated from a state diagram. Each region of the diagram is a process;');
  emit(' * r<k> holds the number of its current state (0 = not active). */');
  for (const v of vars) {
    const note = v.type === 'enum' ? v.values.map((x, k) => `${k}=${x}`).join(' ') : v.type === 'bool' ? 'bool' : `${v.lo}..${v.hi}`;
    emit(`${v.type === 'bool' ? 'bit' : 'int'} v_${v.name} = ${v.init};\t/* ${note} */`);
  }
  for (const r of regions) emit(`${type} ${rv(r)} = 0;\t/* ${clean(r.name)} */`);
  if (needStopFlag) emit('bit m_stopped = 0;\t/* set when machine stops in a final state */');
  if (hasRangedActions) emit('bit m_oob = 0;\t/* set when a variable leaves its declared range */');
  emit('');

  const hasRootStarts = root.initial.length > 0;
  for (const r of regions) {
    emit(r === root ? 'active proctype machine()' : `active proctype region${r.k}()\t/* ${clean(r.name)} */`);
    emit('{');
    if (r === root && hasRootStarts) {
      emit('\tif\t/* initial state */');
      for (const st of root.initial) {
        const initActs = root.initActions.get(st.key) || [];
        if (enterCount(st) === 1) {
          const v = singleEnter(st);
          step(
            { t: null, sets: v.sets, resets: [], stmts: v.stmts, actions: [...initActs, ...v.actions] },
            (b) => `\t:: d_step { ${b} }\t/* start in ${clean(st.id)} */`,
          );
        } else {
          emit(`\t:: atomic {\t/* start in ${clean(st.id)} */`);
          step(
            { t: null, sets: [st], resets: [], stmts: [], actions: initActs },
            (b) => `\t\td_step { ${b} };`,
          );
          emitRegionInits(st, '\t\t');
          emit('\t}');
        }
      }
      emit('\tfi;');
    }
    // Only child regions carry an end_ label: machine() stops cleanly via break
    // in a final state, so blocking inside do..od is a native Spin deadlock.
    if (r !== root) emit(`end_${r.k}:`);
    emit('\tdo');
    let options = 0;
    for (const t of transitions) {
      if (t.src.region !== r) continue;
      const cond = [
        hasRangedActions ? '!m_oob' : null,
        r !== root && needStopFlag ? '!m_stopped' : null,
        at(t.src),
        enabled(t),
      ].filter((c) => c && c !== '1').join(' && ');
      const resets = t.src.oc ? descendants(t.src) : [];
      const note = `/* ${clean(t.src.id)} -> ${clean(t.dst.id)}${t.label ? ': ' + t.label : ''} */`;
      options++;
      if (enterCount(t.dst) === 1) {
        const v = singleEnter(t.dst);
        step(
          { t, sets: v.sets, resets, stmts: [...t.stmts, ...v.stmts], actions: [...t.actions, ...v.actions] },
          (b) => `\t:: atomic { (${cond}) -> d_step { ${b} } }\t${note}`,
        );
      } else {
        emit(`\t:: atomic { (${cond}) ->\t${note}`);
        step(
          { t, sets: [t.dst], resets, stmts: [...t.stmts], actions: [...t.actions] },
          (b) => `\t\td_step { ${b} };`,
        );
        emitRegionInits(t.dst, '\t\t');
        emit('\t}');
      }
    }
    if (r === root) {
      const stopTerms = [
        ...root.final.map(finalAt),
        ...(hasRangedActions ? ['m_oob'] : []),
      ];
      if (stopTerms.length) {
        options++;
        const stopCond = stopTerms.join(' || ');
        const stopNote = root.final.length ? '/* final state: may stop here */' : '/* stop exploring after range violation */';
        if (needStopFlag) emit(`\t:: atomic { (${stopCond}) -> m_stopped = 1; break }\t${stopNote}`);
        else emit(`\t:: (${stopCond}) -> break\t${stopNote}`);
      }
    }
    if (!options) emit('\t:: false');
    emit('\tod');
    emit('}');
    emit('');
  }
  const body = lines.join('\n') + '\n';
  const ltlBlock = (p) => `ltl ${p.claim} { ${hasRootStarts ? `X (${p.promela})` : p.promela} }\t/* ${clean(p.name)} */\n`;
  return {
    moves,
    rangedVars,
    promelaBase: body,
    ltlBlock,
    promelaWith: (props) => body + '\n' + props.map(ltlBlock).join(''),
  };
}

// ---------------------------------------------------------------------------
// Reading Spin's output

/** Summary numbers and verdict lines from a pan run. */
export function parsePan(output) {
  const num = (re) => {
    const m = re.exec(output);
    return m ? Number(m[1]) : null;
  };
  const trails = [...output.matchAll(/^pan: wrote (\S+\.trail)\s*$/gm)].map((m) => m[1]);
  return {
    errors: num(/errors:\s*(\d+)/),
    statesStored: num(/(\d+) states, stored/),
    transitions: num(/(\d+) transitions \(/),
    depth: num(/depth reached (\d+)/),
    incomplete: /Search not completed|max search depth too small|out of memory|VECTORSZ too small/i.test(output),
    depthExceeded: /max search depth too small/.test(output),
    messages: [...output.matchAll(/^pan:\d+:\s*(.*)$/gm)].map((m) => m[1]),
    trails: [...new Set(trails)],
    ran: /Full statespace search|Bit statespace search/.test(output),
  };
}

/** Moves (d_step lines) that pan lists as unreached. */
export function parseUnreached(output, model) {
  const lines = new Set([...output.matchAll(/model\.pml:(\d+), state \d+, "D_STEP/g)].map((m) => Number(m[1])));
  return new Set(model.moves.filter((mv) => lines.has(mv.line)));
}

/**
 * Read the output of `spin -t` for a trail: the moves taken, with variable
 * values after each, the index where the repeating part starts (or null),
 * and the source line of a failed assertion (or null).
 */
export function parseTrail(output, model) {
  const steps = [];
  let cycleAt = null;
  for (const line of output.split('\n')) {
    if (line.includes('START OF CYCLE')) {
      cycleAt = steps.length;
      continue;
    }
    const m = /^\s*@([ME]) (\d+)((?: -?\d+)*)\s*$/.exec(line);
    if (m && model.moves[Number(m[2])]) {
      const idx = Number(m[2]);
      const vals = m[3].trim() ? m[3].trim().split(/\s+/).map(Number) : [];
      if (m[1] === 'M') {
        steps.push({ move: idx, vals });
      } else if (steps.length) {
        const last = steps[steps.length - 1];
        (last.subs ||= []).push(idx);
        if (vals.length) last.vals = vals;
      }
    }
  }
  if (cycleAt !== null && cycleAt >= steps.length) cycleAt = null;
  const a = /model\.pml:(\d+), Error: assertion violated/.exec(output);
  const text = /text of failed assertion: (.*)/.exec(output);
  return { steps, cycleAt, assertLine: a ? Number(a[1]) : null, assertText: text ? text[1] : null };
}

/**
 * Follow a trace: for each step, the transition taken, the states it entered,
 * and every state active afterwards.
 */
export function walkTrace(model, steps) {
  const current = new Map(); // region -> state
  return steps.map((s) => {
    const mv = model.moves[s.move];
    for (const r of mv.resets) current.delete(r);
    const entered = [...mv.sets];
    const stmts = [...mv.stmts];
    for (const st of mv.sets) current.set(st.region, st);
    for (const subIdx of s.subs || []) {
      const sub = model.moves[subIdx];
      if (!sub) continue;
      for (const st of sub.sets) {
        current.set(st.region, st);
        entered.push(st);
      }
      stmts.push(...sub.stmts);
    }
    return { ...s, t: mv.t, entered, stmts, active: [...current.values()] };
  });
}

/** The states a configuration is "in", for display: leaves, not composites. */
export const leafStates = (active) => active.filter((s) => !s.oc);

/** Variable values for display. */
export function formatVars(model, vals) {
  return model.vars.map((v, k) => {
    const x = vals[k];
    const shown = v.type === 'bool' ? (x ? 'true' : 'false') : v.type === 'enum' ? (v.values[x] ?? x) : x;
    return { name: v.name, value: shown };
  });
}

/** Drop pan's timing lines (WASI has no process clock, so they are noise). */
export function tidyPanOutput(output) {
  return output
    .split('\n')
    .filter((l) => !/^pan: (elapsed time|rate) /.test(l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
