// Reads a Mermaid stateDiagram / stateDiagram-v2 into the same graph shape
// that d2parse.js produces. Rendering is done by the real Mermaid.
//
// Mermaid semantics that are mapped onto the flat state machine Spin checks:
//   [*] --> A          A is an initial state
//   A --> [*]          A is a final state
//   state C { ... }    composite state; C itself is not a state, its leaves are
//   X --> C            enters C at its inner "[*] --> ..." targets
//   C --> Y            (no event)  leaves C when its inner "... --> [*]" is reached
//   C --> Y : event    (with an event)  can leave C from any state inside it
// A composite with no inner "--> [*]" can be left from any state inside it.
// A composite split into concurrent regions by "--" is not flattened: it stays
// a state of its own, and its regions are returned in `regions` (model.js runs
// them in parallel).

import { newDirectives, parseDirective } from './directives.js';
import { splitLabel, hasEvent, combineLabels } from './expr.js';

const STAR = '[*]';
const SKIP = /^(direction\s|hide\s|scale\s|classDef\s|class\s|style\s|accTitle\b|accDescr\b|click\s|title\s)/i;

const cleanId = (s) => s.replace(/:::.*$/, '').trim();
const cleanLabel = (s) => s.replace(/<br\s*\/?>/gi, '\n').replace(/\\n/g, '\n').trim();

function stripElseGuard(label) {
  const p = splitLabel(label);
  if (!p.guard || !/^else$/i.test(p.guard)) return { label, isElse: false };
  const stripped = [p.event, p.action && `/ ${p.action}`].filter(Boolean).join(' ');
  return { label: stripped, isElse: true };
}

function collectElseGroup(siblings) {
  const others = siblings.filter((sib) => !/^else$/i.test(splitLabel(sib.label).guard || ''));
  return others.map((sib) => splitLabel(sib.label).guard || null);
}

function combineEntryActions(outerLabel, entryLabels) {
  if (!entryLabels.length) return outerLabel || '';
  const outer = splitLabel(outerLabel);
  const innerActions = entryLabels.map((l) => splitLabel(l).action).filter(Boolean);
  if (!innerActions.length) return outerLabel || '';
  const actions = [...(outer.action ? [outer.action] : []), ...innerActions];
  return [outer.event, outer.guard && `[${outer.guard}]`, `/ ${actions.join(', ')}`].filter(Boolean).join(' ');
}

export function parseMermaid(text, opts = {}) {
  const bidiLines = opts.bidiLines || null;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const nodes = new Map();
  const directives = newDirectives();
  const warnings = [];
  const warned = new Set();
  const warn = (key, message, line) => {
    if (warned.has(key)) return;
    warned.add(key);
    warnings.push({ message, line });
  };

  const newRegion = () => ({ entries: [], exits: [], children: [] });
  const root = { id: null, regions: [newRegion()] };
  const cur = (sc) => sc.regions[sc.regions.length - 1];
  const scopes = new Map();
  const stack = [root];
  const raw = []; // transitions between named states
  let stmtCount = 0; // every "-->" statement, in source order (Mermaid's edge numbering)
  let header = false;
  let inNote = false;

  const placed = new Map(); // id -> { reg, scope, tentative }
  const declare = (id, line, scope = stack[stack.length - 1], tentative = false) => {
    let n = nodes.get(id);
    const reg = cur(scope);
    if (!n) {
      n = { key: id, id, segs: [id], label: null, shape: null, line, children: 0 };
      nodes.set(id, n);
      reg.children.push(id);
      placed.set(id, { reg, scope, tentative });
    } else {
      const prev = placed.get(id);
      if (prev && prev.tentative && prev.reg !== reg && scope !== root && scopes.get(id) !== scope) {
        const idx = prev.reg.children.indexOf(id);
        if (idx >= 0) prev.reg.children.splice(idx, 1);
        if (!reg.children.includes(id)) reg.children.push(id);
        placed.set(id, { reg, scope, tentative: false });
      } else if (prev && prev.reg === reg && !tentative) {
        prev.tentative = false;
      }
    }
    return n;
  };
  const openScope = (id) => {
    let sc = scopes.get(id);
    if (!sc) {
      sc = { id, regions: [newRegion()] };
      scopes.set(id, sc);
    }
    stack.push(sc);
  };

  // front matter: --- ... --- at the very top
  let k = 0;
  while (k < lines.length && lines[k].trim() === '') k++;
  if (k < lines.length && lines[k].trim() === '---') {
    k++;
    while (k < lines.length && lines[k].trim() !== '---') k++;
    k++;
  }

  for (; k < lines.length; k++) {
    const line = k + 1;
    let s = lines[k].trim();
    if (s === '') continue;
    if (s.startsWith('%%')) {
      if (!s.startsWith('%%{')) parseDirective(s.slice(2), line, directives);
      continue;
    }
    if (inNote) {
      if (/^end\s+note\b/i.test(s)) inNote = false;
      continue;
    }
    if (!header) {
      if (/^stateDiagram(-v2)?\s*;?$/.test(s)) header = true;
      else warn('header', 'Expected "stateDiagram-v2" on the first line.', line);
      if (header) continue;
    }
    s = s.replace(/;$/, '').trim();

    let m;
    if (SKIP.test(s)) continue;
    if (/^note\b/i.test(s)) {
      if (!s.includes(':') && !/^note\s+"/i.test(s)) inNote = true;
      continue;
    }
    if (s === '}') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    if (/^--+$/.test(s)) {
      if (stack.length > 1) stack[stack.length - 1].regions.push(newRegion());
      else warn('regions', '"--" separates concurrent regions inside a composite state; at the top level it is ignored.', line);
      continue;
    }
    if ((m = /^state\s+"([^"]*)"\s+as\s+(\S+?)\s*(\{)?$/.exec(s))) {
      const n = declare(cleanId(m[2]), line, stack[stack.length - 1], !m[3]);
      n.label = cleanLabel(m[1]);
      if (m[3]) openScope(n.id);
      continue;
    }
    if ((m = /^state\s+(\S+?)\s*(?:<<(\w+)>>|\[\[(\w+)\]\])$/.exec(s))) {
      const n = declare(cleanId(m[1]), line, stack[stack.length - 1], true);
      n.shape = (m[2] || m[3]).toLowerCase();
      continue;
    }
    if ((m = /^state\s+(\S+?)\s*(\{)?$/.exec(s))) {
      const n = declare(cleanId(m[1]), line, stack[stack.length - 1], !m[2]);
      if (m[2]) openScope(n.id);
      continue;
    }
    if ((m = /^(.+?)\s*-->\s*(.+?)(?:\s*:\s*(.*))?$/.exec(s))) {
      const scope = stack[stack.length - 1];
      const src = cleanId(m[1]), dst = cleanId(m[2]);
      const label = m[3] ? cleanLabel(m[3]) : '';
      const idx = stmtCount++;
      if (/\[H\*?\]$/.test(src) || /\[H\*?\]$/.test(dst)) {
        warn('history', `Mermaid has no history states, so "${/\[H\*?\]$/.test(dst) ? dst : src}" is read as an ordinary state of that name.`, line);
      }
      if (src !== STAR) declare(src, line, scope, false);
      if (dst !== STAR) declare(dst, line, scope, false);
      if (src === STAR && dst === STAR) continue;
      if (src === STAR) cur(scope).entries.push({ id: dst, idx, label, line });
      else if (dst === STAR) cur(scope).exits.push({ id: src, idx, label, line });
      else {
        raw.push({ src, dst, label, line, idx, scope });
        if (bidiLines?.has(line)) raw.push({ src: dst, dst: src, label, line, idx, scope });
      }
      continue;
    }
    if ((m = /^([^\s:]+)\s*:\s*(.*)$/.exec(s))) {
      const n = declare(cleanId(m[1]), line, stack[stack.length - 1], true);
      if (n.label === null) n.label = cleanLabel(m[2]);
      continue;
    }
    if (/^[^\s:]+$/.test(s)) {
      declare(cleanId(s), line, stack[stack.length - 1], true);
      continue;
    }
    warn('line:' + line, `Line not understood, ignored: ${s.slice(0, 60)}`, line);
  }

  // ---- flatten composite states -------------------------------------------
  const scopeExitsFor = (scope, id) => {
    const regs = scope ? scope.regions : [root.regions[0]].filter(Boolean);
    return regs.flatMap((r) => r.exits).filter((e) => {
      if (e.id !== id) return false;
      const p = splitLabel(e.label);
      return Boolean(p.guard || p.action);
    });
  };
  for (const sc of [root, ...scopes.values()]) {
    sc.regions = sc.regions.filter((r) => r.children.length);
    for (const r of sc.regions) {
      for (const e of r.exits) {
        const stripped = stripElseGuard(e.label || '');
        if (stripped.isElse) {
          const sibs = [
            ...raw.filter((x) => x.src === e.id && (hasEvent(e.label) || !hasEvent(x.label))),
            ...r.exits.filter((x) => x.id === e.id && x !== e && (splitLabel(x.label).guard || splitLabel(x.label).action)),
          ];
          e.label = stripped.label;
          e.elseGroups = [collectElseGroup(sibs)];
        } else {
          e.elseGroups = [];
        }
      }
    }
  }
  const isComposite = (id) => (scopes.get(id)?.regions.length || 0) > 0;
  const isConcurrent = (id) => (scopes.get(id)?.regions.length || 0) > 1;
  const body = (id) => scopes.get(id).regions[0];
  const leaves = (id, visiting = new Set()) => {
    if (!isComposite(id) || isConcurrent(id) || visiting.has(id)) return [id];
    const next = new Set(visiting).add(id);
    return body(id).children.flatMap((c) => leaves(c, next));
  };

  // where a transition into `id` actually lands
  const entry = (id, line, visiting = new Set()) => {
    if (!isComposite(id) || isConcurrent(id) || visiting.has(id)) return [{ id, stmts: [], labels: [] }];
    const next = new Set(visiting).add(id);
    const sc = body(id);
    if (!sc.entries.length) {
      warn('entry:' + id, `Composite state "${id}" has no "[*] -->" inside; entering it goes to its first state.`, line);
      return entry(sc.children[0], line, next);
    }
    return sc.entries.flatMap((e) => entry(e.id, line, next).map((x) => ({
      id: x.id,
      stmts: [e.idx, ...x.stmts],
      labels: [...(e.label ? [{ label: e.label, line: e.line }] : []), ...(x.labels || [])],
    })));
  };
  // which states a transition out of `id` can be taken from
  const sources = (id, label, visiting = new Set()) => {
    if (!isComposite(id) || isConcurrent(id) || visiting.has(id)) return [{ id, stmts: [], labels: [], elseGroups: [] }];
    const next = new Set(visiting).add(id);
    const sc = body(id);
    if (hasEvent(label) || !sc.exits.length) return leaves(id).map((l) => ({ id: l, stmts: [], labels: [], elseGroups: [] }));
    // the inner "X --> [*] : [guard] / action" is part of leaving
    return sc.exits.flatMap((e) => sources(e.id, e.label, next).map((x) => ({
      id: x.id,
      stmts: [e.idx, ...x.stmts],
      labels: [...(x.labels || []), ...(e.label ? [e.label] : [])],
      elseGroups: [...(x.elseGroups || []), ...(e.elseGroups || [])],
    })));
  };

  const edges = [];
  for (const t of raw) {
    let outerLabel = t.label || '';
    let outerElseGroups = [];
    if (isComposite(t.src) && !isConcurrent(t.src)) {
      const stripped = stripElseGuard(outerLabel);
      if (stripped.isElse) {
        const sibs = [
          ...raw.filter((r) => r.src === t.src && r !== t && (hasEvent(outerLabel) || !hasEvent(r.label))),
          ...scopeExitsFor(t.scope, t.src).filter((e) => hasEvent(outerLabel) || !hasEvent(e.label)),
        ];
        outerLabel = stripped.label;
        outerElseGroups = [collectElseGroup(sibs)];
      }
    }
    for (const s of sources(t.src, outerLabel)) {
      for (const d of entry(t.dst, t.line)) {
        let label = combineLabels(outerLabel, s.labels || []);
        label = combineEntryActions(label, (d.labels || []).map((x) => x.label));
        const elseGroups = [...outerElseGroups, ...(s.elseGroups || [])];
        edges.push({
          src: s.id, dst: d.id, origSrc: t.src, label: label || null, line: t.line, arrow: '->',
          stmts: [t.idx, ...s.stmts, ...d.stmts],
          ...(elseGroups.length ? { elseGroups } : {}),
        });
      }
    }
  }
  for (const [id, sc] of scopes) {
    const n = nodes.get(id);
    if (n) n.children = sc.regions.reduce((a, r) => a + r.children.length, 0);
  }

  const uniq = (xs) => [...new Set(xs)];
  const groups = new Map();
  for (const id of scopes.keys()) if (isComposite(id) && !isConcurrent(id)) groups.set(id, leaves(id));

  const processExits = (exits, endKey, extraStates = null) => {
    const finals = [];
    const completionFinals = [];
    const finalGuards = [];
    const unconditional = new Set();
    for (const e of exits) {
      for (const s of sources(e.id, e.label)) {
        const combined = combineLabels(e.label || '', s.labels || []);
        const parts = splitLabel(combined);
        const elseGroups = [...(e.elseGroups || []), ...(s.elseGroups || [])];
        if (parts.action) {
          if (!nodes.has(endKey)) {
            nodes.set(endKey, { key: endKey, id: STAR, segs: [STAR], svgKey: null, label: STAR, line: e.line || 1, children: 0, synthetic: true });
          }
          if (extraStates) extraStates.push(endKey);
          finals.push(endKey);
          edges.push({
            src: s.id, dst: endKey, origSrc: e.id, label: combined, line: e.line || 1, arrow: '->',
            stmts: [e.idx, ...s.stmts],
            ...(elseGroups.length ? { elseGroups } : {}),
          });
        } else if (parts.guard || elseGroups.length) {
          finals.push(s.id);
          if (!parts.event) completionFinals.push(s.id);
          finalGuards.push({
            state: s.id, origSrc: e.id, guard: parts.guard || null, elseGroups,
            line: e.line || 1, completion: !parts.event,
          });
        } else {
          finals.push(s.id);
          unconditional.add(s.id);
          if (!parts.event) completionFinals.push(s.id);
        }
      }
    }
    return { finals: uniq(finals), completionFinals: uniq(completionFinals), finalGuards, unconditional };
  };

  // concurrent composites: each region is a small state machine of its own
  const regions = new Map();
  const completionFinals = new Set();
  const allFinalGuards = [];
  const allUnconditionalFinals = new Set();
  const collectInitLabels = (entries) => {
    const map = new Map();
    for (const x of entries) {
      if (x.labels?.length) map.set(x.id, [...(map.get(x.id) || []), ...x.labels]);
    }
    return map;
  };
  for (const id of scopes.keys()) {
    if (!isConcurrent(id)) continue;
    regions.set(id, scopes.get(id).regions.map((r, regIdx) => {
      const initial = r.entries.flatMap((e) => entry(e.id, nodes.get(id)?.line || 1).map((x) => ({
        id: x.id,
        stmts: [e.idx, ...x.stmts],
        labels: [...(e.label ? [{ label: e.label, line: e.line }] : []), ...(x.labels || [])],
      })));
      const regStates = r.children.flatMap((c) => leaves(c));
      const ex = processExits(r.exits, `\u0000end\u0000${id}\u0000${regIdx}`, regStates);
      ex.completionFinals.forEach((k) => completionFinals.add(k));
      allFinalGuards.push(...ex.finalGuards);
      ex.unconditional.forEach((k) => allUnconditionalFinals.add(k));
      return {
        states: uniq(regStates),
        initial: uniq(initial.map((x) => x.id)),
        final: ex.finals,
        stmts: new Map(initial.map((x) => [x.id, x.stmts])),
        initLabels: collectInitLabels(initial),
      };
    }));
  }

  const rootRegion = root.regions[0] || newRegion();
  const rootEntries = rootRegion.entries.flatMap((e) => entry(e.id, 1).map((x) => ({
    id: x.id,
    labels: [...(e.label ? [{ label: e.label, line: e.line }] : []), ...(x.labels || [])],
  })));
  const rootExits = processExits(rootRegion.exits, '\u0000end');
  rootExits.completionFinals.forEach((k) => completionFinals.add(k));
  allFinalGuards.push(...rootExits.finalGuards);
  rootExits.unconditional.forEach((k) => allUnconditionalFinals.add(k));
  return {
    lang: 'mermaid',
    nodes,
    edges,
    directives,
    warnings,
    nonStateShapes: new Set(),
    keyOf: (id) => id, // Mermaid ids are case-sensitive
    implicit: {
      initial: uniq(rootEntries.map((x) => x.id)),
      final: rootExits.finals,
      completionFinal: [...completionFinals],
      finalGuards: allFinalGuards,
      unconditionalFinal: [...allUnconditionalFinals],
      initLabels: collectInitLabels(rootEntries),
    },
    groups,
    regions,
    stmtCount,
    valid: header,
  };
}
