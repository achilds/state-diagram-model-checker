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
// <variable values>" for every step taken. In the safety model a watchdog
// process asserts, once nothing can move any more, that the machine stopped
// in a final state: that is the deadlock check.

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
const MAX_VARIANTS = 64;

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
  for (const d of graph.directives.vars || []) {
    try {
      const v = parseVarSpec(d.name, d.spec);
      if (vars.has(v.name)) throw new Error(`@var ${v.name} is declared twice.`);
      v.line = d.line;
      vars.set(v.name, v);
      v.values?.forEach((x, k) => {
        if (enumValues.has(x) && enumValues.get(x) !== k) error(`"${x}" is a value of two @var lists at different positions; rename one.`, d.line);
        enumValues.set(x, k);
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
  const root = { k: 0, name: 'top level', owner: null, states: [], initial: [], final: [] };
  const regions = [root];
  const regionOfKey = new Map();
  for (const [ocKey, regs] of ocRegions) {
    const oc = byAnyKey.get(ocKey);
    if (!oc) continue;
    oc.oc = regs.map((r, i) => {
      const reg = {
        k: regions.length, name: r.name || `${oc.id} region ${i + 1}`, owner: oc, states: [],
        initial: [], final: [], implicitInitial: r.initial || [], implicitFinal: r.final || [], stmts: r.stmts || new Map(),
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
  for (const e of edges) {
    const src = byAnyKey.get(e.src), dst = byAnyKey.get(e.dst);
    if (!src || !dst) continue;
    if (src.region !== dst.region) {
      error(`${src.id} → ${dst.id} crosses into or out of a concurrent region; only transitions inside one region, or to and from the whole composite, are supported.`, e.line);
      continue;
    }
    const label = e.label ? clean(e.label) : '';
    let t = src.out.find((x) => x.dst === dst && x.label === label);
    if (t) {
      for (const i of e.stmts) if (!t.stmts.includes(i)) t.stmts.push(i);
      continue;
    }
    const parts = splitLabel(label);
    t = {
      id: transitions.length, src, dst, origSrc: e.origSrc ?? src.key,
      label, labels: label ? [label] : [], line: e.line, stmts: [...e.stmts],
      event: parts.event, guardText: parts.guard, actionText: parts.action,
      completion: !!src.oc && (!!e.completion || !parts.event),
      guard: null, isElse: false, actions: [],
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
      if (exactStates.has(name) && !ctx.inComparison) return stateCond(name);
      return String(enumValues.get(name));
    }
    return stateCond(name);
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
    if (t.actionText !== null) {
      try {
        t.actions = parseActions(t.actionText, vars, resolve);
      } catch (err) {
        // apply the parts that are valid assignments; the rest (often plain
        // descriptions such as "send ACK") are reported and skipped
        const ok = [], bad = [];
        for (const part of splitActions(t.actionText)) {
          try {
            ok.push(parseAction(part, vars, resolve));
          } catch (e) {
            bad.push(e.message);
          }
        }
        if (ok.length) {
          t.actions = ok;
          warn(`Part of the action "/ ${t.actionText}" on ${where(t)} is not applied: ${bad.join('; ')}. The other assignments are applied.`, t.line);
        } else {
          warn(`Action "/ ${t.actionText}" on ${where(t)} is not applied: ${err.message}.`, t.line);
        }
      }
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
  for (const r of regions) {
    const mine = (dirInitial || []).filter((s) => s.region === r);
    const finals = (dirFinal || []).filter((s) => s.region === r);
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
  }
  for (const st of states) {
    if (st.oc && completionFinalKeys.has(st.key)) st.completionFinal = true;
  }
  const initial = regions.flatMap((r) => r.initial);
  const final = regions.flatMap((r) => r.final);
  const initialAuto = initialSource === 'auto';
  const finalSource = graph.directives.final ? 'directive' : 'diagram';

  // completion transitions out of a concurrent composite wait for every region
  const finalAt = (st) => (st.oc && st.completionFinal ? `(${at(st)} && (${completionCond(st)}))` : at(st));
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
    const allOthers = t.src.out.filter((x) => x !== t && !x.isElse && x.origSrc === t.origSrc);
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
    knownName: (name) => resolve(name, false) != null,
  };
  Object.assign(model, generatePromela(model, enabled, at, completionCond));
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

const REL_OR_ARITH = /^(==|=|!=|<=|>=|<|>|\+|-|\*|\/|%)$/;

function translateLtl(formula, resolve) {
  const re = /\s+|(\[\]|<->|<>|->|&&|\|\||==|!=|<=|>=|[!()<>+*/%=-])|(\d+)|"([^"]*)"|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)|(.)/gy;
  const toks = [];
  let m;
  while ((m = re.exec(formula))) {
    if (m[1]) toks.push({ op: m[1] === '=' ? '==' : m[1] });
    else if (m[2]) toks.push({ num: m[2] });
    else if (m[3] !== undefined) toks.push({ word: m[3], quoted: true });
    else if (m[4]) toks.push({ word: m[4], quoted: false });
    else if (m[5]) throw new Error(`Unexpected "${m[5]}" in formula.`);
  }
  if (!toks.length) throw new Error('Empty formula.');
  const out = toks.map((t, idx) => {
    if (t.op) return t.op;
    if (t.num) return t.num;
    if (!t.quoted) {
      const ltlOp = LTL_OPS_EXACT[t.word] || LTL_WORDS_LOWER[t.word.toLowerCase()];
      if (ltlOp) return ltlOp;
    }
    const prevOp = toks[idx - 1]?.op, nextOp = toks[idx + 1]?.op;
    const inComparison = Boolean((prevOp && REL_OR_ARITH.test(prevOp)) || (nextOp && REL_OR_ARITH.test(nextOp)));
    const r = resolve(t.word, t.quoted, { inComparison });
    if (r !== null && r !== undefined) return r;
    throw new Error(`"${t.word}" is not a state, variable or LTL operator.`);
  });
  return out.join(' ');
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

function generatePromela(model, enabled, at, completionCond) {
  const { states, regions, transitions, vars } = model;
  const root = regions[0];
  const lines = [];
  const emit = (s) => lines.push(s);
  const moves = []; // one per d_step line: { line, t, sets: [state], resets: [region], stmts }
  const rv = (r) => `r${r.k}`;
  const type = states.length > 250 ? 'short' : 'byte';
  const fmt = vars.map(() => ' %d').join('');
  const args = vars.map((v) => `, v_${v.name}`).join('');
  const descendants = (st) => (st.oc || []).flatMap((r) => [r, ...r.states.flatMap(descendants)]);
  const finalAt = (st) => (st.oc && st.completionFinal ? `(${at(st)} && (${completionCond(st)}))` : at(st));
  const needStopFlag = regions.length > 1 && root.final.length > 0;

  // entering a state also starts every region inside it (one variant per
  // combination of their initial states)
  const enter = (st) => {
    let variants = [{ sets: [st], stmts: [] }];
    for (const r of st.oc || []) {
      if (!r.initial.length) continue;
      const next = [];
      for (const v of variants) {
        for (const i of r.initial) {
          for (const sub of enter(i)) {
            if (next.length < MAX_VARIANTS) next.push({ sets: [...v.sets, ...sub.sets], stmts: [...v.stmts, ...(r.stmts.get(i.key) || []), ...sub.stmts] });
          }
        }
      }
      variants = next;
    }
    return variants;
  };
  const step = (move, wrap) => {
    move.line = lines.length + 1;
    move.index = moves.length;
    moves.push(move);
    const resets = move.resets.map((r) => `${rv(r)} = 0`);
    const acts = (move.t?.actions || []).map((a) => a.promela);
    const assigns = move.sets.map((s) => `${rv(s.region)} = ${s.n}`);
    const checks = uniq((move.t?.actions || []).map((a) => a.v).filter((v) => v.type !== 'bool'))
      .map((v) => `assert(v_${v.name} >= ${v.lo} && v_${v.name} <= ${v.hi})`);
    const print = `printf("@M ${move.index}${fmt}\\n"${args})`;
    emit(wrap([...acts, ...resets, ...assigns, ...checks, print].join('; ')));
  };

  emit('/* Generated from a state diagram. Each region of the diagram is a process;');
  emit(' * r<k> holds the number of its current state (0 = not active). */');
  for (const v of vars) {
    const note = v.type === 'enum' ? v.values.map((x, k) => `${k}=${x}`).join(' ') : v.type === 'bool' ? 'bool' : `${v.lo}..${v.hi}`;
    emit(`${v.type === 'bool' ? 'bit' : 'int'} v_${v.name} = ${v.init};\t/* ${note} */`);
  }
  for (const r of regions) emit(`${type} ${rv(r)} = 0;\t/* ${clean(r.name)} */`);
  if (needStopFlag) emit('bit stopped = 0;\t/* set when machine stops in a final state */');
  emit('');

  const rootStarts = root.initial.flatMap((st) => enter(st).map((v) => ({ st, v })));
  for (const r of regions) {
    emit(r === root ? 'active proctype machine()' : `active proctype region${r.k}()\t/* ${clean(r.name)} */`);
    emit('{');
    if (r === root && rootStarts.length) {
      emit('\tif\t/* initial state */');
      for (const { st, v } of rootStarts) {
        step({ t: null, sets: v.sets, resets: [], stmts: v.stmts }, (b) => `\t:: d_step { ${b} }\t/* start in ${clean(st.id)} */`);
      }
      emit('\tfi;');
    }
    emit(`end_${r.k}:`);
    emit('\tdo');
    let options = 0;
    for (const t of transitions) {
      if (t.src.region !== r) continue;
      const cond = [r !== root && needStopFlag ? '!stopped' : null, at(t.src), enabled(t)].filter((c) => c && c !== '1').join(' && ');
      const resets = t.src.oc ? descendants(t.src) : [];
      const note = `/* ${clean(t.src.id)} -> ${clean(t.dst.id)}${t.label ? ': ' + t.label : ''} */`;
      for (const v of enter(t.dst)) {
        options++;
        step({ t, sets: v.sets, resets, stmts: [...t.stmts, ...v.stmts] }, (b) => `\t:: atomic { (${cond}) -> d_step { ${b} } }\t${note}`);
      }
    }
    if (r === root && root.final.length) {
      options++;
      const stopCond = root.final.map(finalAt).join(' || ');
      if (needStopFlag) emit(`\t:: atomic { (${stopCond}) -> stopped = 1; break }\t/* final state: may stop here */`);
      else emit(`\t:: (${stopCond}) -> break\t/* final state: may stop here */`);
    }
    if (!options) emit('\t:: false');
    emit('\tod');
    emit('}');
    emit('');
  }
  const body = lines.join('\n') + '\n';
  const finalCond = root.final.length ? root.final.map(finalAt).join(' || ') : '0';
  const watchdog = [
    '/* Once nothing can move, the machine must have stopped in a final state. */',
    'active proctype watchdog()',
    '{',
    `end_watch:\ttimeout -> assert(${finalCond})`,
    '}',
    '',
  ];
  const ltlBlock = (p) => `ltl ${p.claim} { ${rootStarts.length ? `X (${p.promela})` : p.promela} }\t/* ${clean(p.name)} */\n`;
  return {
    moves,
    promelaBase: body + watchdog.join('\n'),
    watchdogLine: lines.length + 4,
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
    incomplete: /Search not completed|max search depth too small/.test(output) && !/errors: [1-9]/.test(output),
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
    const m = /^\s*@M (\d+)((?: -?\d+)*)\s*$/.exec(line);
    if (m && model.moves[Number(m[1])]) {
      steps.push({ move: Number(m[1]), vals: m[2].trim() ? m[2].trim().split(/\s+/).map(Number) : [] });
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
    for (const st of mv.sets) current.set(st.region, st);
    return { ...s, t: mv.t, entered: mv.sets, stmts: mv.stmts, active: [...current.values()] };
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
