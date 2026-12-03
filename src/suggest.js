// Suggested fixes for a freshly pasted diagram, so it can be model checked:
//
//  * Undeclared variables: names in guards and actions that are not a
//    variable, value or state get an @var line, typed from how they are used
//    (bool, integer range, or a set of values).
//  * Decimal numbers: a variable compared with or set to decimals (37.5) is
//    scaled to whole numbers (375), and the guards and actions are rewritten.
//  * Shallow history (PlantUML "--> [H]" or "--> Composite[H]"): replaced by
//    a variable that remembers the last child entered, plus one guarded
//    transition per child (the "resume" pattern).
//
// suggestFor() returns the suggestions; applySuggestions() applies a chosen
// subset. Nothing here changes the editor: the caller asks the user first.

import { splitLabel, splitActions } from './expr.js';
import { ARROW, plantKey } from './plantumlparse.js';

const MARKERS = { d2: '#', mermaid: '%%', plantuml: "'" };
const KEYWORDS = new Set(['true', 'false', 'and', 'or', 'not', 'else']);
const CMP = new Set(['==', '!=', '=', '<', '<=', '>', '>=']);
const REL = new Set(['<', '<=', '>', '>=']);
const ARITH = new Set(['+', '-', '*', '/', '%']);
const TOK = /\s+|(&&|\|\||==|!=|<=|>=|:=|\+\+|--|\+=|-=|[-+*/%<>=!(),;])|(\d+(?:\.\d+)?)|"([^"]*)"|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)|(.)/gy;
const NAME = /^[A-Za-z_]\w*$/;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const decimals = (s) => (String(s).split('.')[1] || '').length;

/** Tokens of a guard or action expression, or null when it is free text. */
function tokens(text) {
  const out = [];
  TOK.lastIndex = 0;
  let m;
  while (TOK.lastIndex < text.length && (m = TOK.exec(text))) {
    if (m[1]) out.push({ op: m[1] });
    else if (m[2]) out.push({ num: m[2] });
    else if (m[3] !== undefined) out.push({ str: m[3] });
    else if (m[4]) {
      const lw = m[4].toLowerCase();
      if (lw === 'and') out.push({ op: '&&' });
      else if (lw === 'or') out.push({ op: '||' });
      else if (lw === 'not') out.push({ op: '!' });
      else out.push({ name: m[4] });
    } else if (m[5]) return null; // a character expressions never use
  }
  // two operands in a row ("Buffer Queued") means prose, not an expression;
  // a name directly before "(" is a function call such as after(10)
  const operand = (t) => t && (t.name !== undefined || t.num !== undefined || t.str !== undefined);
  for (let i = 1; i < out.length; i++) {
    const a = out[i - 1], b = out[i];
    if ((operand(a) || a.op === ')') && (operand(b) || (b.op === '(' && a.name === undefined))) return null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Undeclared variables

function inferVariables(text, model) {
  const declared = new Set(declaredVars(text.split('\n')).map((d) => d.name));
  const known = (n) => KEYWORDS.has(n.toLowerCase()) || model.knownName(n) || declared.has(n);
  const info = new Map();
  const get = (n) => {
    if (!info.has(n)) {
      info.set(n, { name: n, pos: 0, neg: 0, nums: [], dec: 0, values: [], arith: false, rel: false,
        assigned: false, assignedBool: false, pairs: [], lines: new Set() });
    }
    return info.get(n);
  };
  const isVarName = (t) => t && t.name !== undefined && NAME.test(t.name) && !known(t.name);
  const addNum = (v, s, sign = '') => {
    v.nums.push(Number(sign + s));
    v.dec = Math.max(v.dec, decimals(s));
  };

  // the literal (or name) on the other side of a comparison
  const operandAt = (toks, i, dir) => {
    const t = toks[i];
    if (!t) return null;
    if (dir > 0 && t.op === '-' && toks[i + 1]?.num !== undefined) return { num: toks[i + 1].num, sign: '-' };
    if (dir < 0 && t.num !== undefined && toks[i - 1]?.op === '-' && !isOperandTok(toks[i - 2])) return { num: t.num, sign: '-' };
    return t;
  };
  const isOperandTok = (t) => t && (t.name !== undefined || t.num !== undefined || t.op === ')');

  const scanExpr = (toks, line) => {
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (!isVarName(t) || toks[i + 1]?.op === '(') continue;
      const v = get(t.name);
      v.lines.add(line);
      const prev = toks[i - 1], next = toks[i + 1];
      let op = null, other = null;
      if (next?.op && CMP.has(next.op)) { op = next.op; other = operandAt(toks, i + 2, 1); }
      else if (prev?.op && CMP.has(prev.op)) { op = prev.op; other = operandAt(toks, i - 2, -1); }
      if (op) {
        if (REL.has(op)) v.rel = true;
        if (other?.num !== undefined) addNum(v, other.num, other.sign);
        else if (other?.name !== undefined && /^(true|false)$/i.test(other.name)) v.pos++;
        else if (other?.name !== undefined && isVarName(other)) v.pairs.push({ other: other.name, rel: REL.has(op) });
        continue;
      }
      const arith = (x) => x?.op && ARITH.has(x.op);
      const unaryMinus = prev?.op === '-' && !isOperandTok(toks[i - 2]);
      if ((arith(prev) && !unaryMinus) || arith(next)) {
        v.arith = true;
        continue;
      }
      if (prev?.op === '!') v.neg++;
      else v.pos++;
    }
  };

  const seen = new Set();
  for (const t of model.transitions) {
    if (t.guardText && !/^else$/i.test(t.guardText) && !seen.has('g' + t.line + t.guardText)) {
      seen.add('g' + t.line + t.guardText);
      const toks = tokens(t.guardText);
      if (toks) scanExpr(toks, t.line);
    }
    if (t.actionText && !seen.has('a' + t.line + t.actionText)) {
      seen.add('a' + t.line + t.actionText);
      for (const part of splitActions(t.actionText)) {
        const m = /^([A-Za-z_]\w*)\s*(\+\+|--|\+=|-=|:=|=)\s*(.*)$/.exec(part);
        if (!m) continue;
        const rhs = m[3].trim();
        const rt = rhs ? tokens(rhs) : [];
        if (rt === null) continue;
        if (!known(m[1])) {
          const v = get(m[1]);
          v.assigned = true;
          v.lines.add(t.line);
          if (m[2] === '++' || m[2] === '--') v.arith = true;
          else if (rt.length === 1 && rt[0].num !== undefined) {
            addNum(v, rt[0].num);
            if (m[2] !== '=' && m[2] !== ':=') v.arith = true;
          } else if (rt.length === 2 && rt[0].op === '-' && rt[1].num !== undefined) addNum(v, rt[1].num, '-');
          else if (rt.length === 1 && rt[0].name !== undefined && /^(true|false)$/i.test(rt[0].name)) v.assignedBool = true;
          else if (rt.length === 1 && isVarName(rt[0])) v.pairs.push({ other: rt[0].name, rel: false, assign: true });
          else v.arith = true; // set from an expression: a number
        }
        if (rt.length > 1) scanExpr(rt.map((x) => x), t.line);
      }
    }
  }

  // "a == b" between two unknown names: b is a value of a, unless b is
  // clearly a variable itself (assigned, compared with numbers, used in sums)
  const isVariable = (v) => v && (v.assigned || v.nums.length || v.arith || v.rel || v.pos || v.neg);
  const valueNames = new Set();
  for (const v of info.values()) {
    for (const p of v.pairs) {
      const o = info.get(p.other);
      if (p.rel || isVariable(o)) {
        v.rel = v.rel || p.rel;
        if (o) o.rel = o.rel || p.rel;
        if (p.rel || o?.nums.length || o?.arith || o?.rel) v.arith = true;
      } else {
        if (!v.values.includes(p.other)) v.values.push(p.other);
        valueNames.add(p.other);
      }
    }
  }

  // numbers that @ltl properties compare a variable with also show its range
  for (const v of info.values()) {
    const n = esc(v.name);
    const left = new RegExp(`\\b${n}\\s*(?:==|!=|<=|>=|=|<|>)\\s*(-?\\d+(?:\\.\\d+)?)(?![\\w.])`, 'g');
    const right = new RegExp(`(?<![\\w.])(-?\\d+(?:\\.\\d+)?)\\s*(?:==|!=|<=|>=|<|>)\\s*${n}\\b`, 'g');
    for (const p of model.properties) {
      for (const m of p.formula.matchAll(left)) addNum(v, m[1].replace(/^-/, ''), m[1].startsWith('-') ? '-' : '');
      for (const m of p.formula.matchAll(right)) addNum(v, m[1].replace(/^-/, ''), m[1].startsWith('-') ? '-' : '');
    }
  }

  const stateNames = new Set(model.states.map((s) => s.id));
  const out = [];
  for (const v of info.values()) {
    if (valueNames.has(v.name) && !isVariable(v)) continue;
    if (!NAME.test(v.name)) continue;
    let decl, detail = [], type;
    const numeric = v.nums.length || v.arith || v.rel;
    if (v.values.length && !numeric) {
      if (v.values.some((x) => KEYWORDS.has(x.toLowerCase()) || stateNames.has(x))) continue;
      type = 'enum';
      decl = `${v.name}: {${v.values.join(', ')}}`;
      detail.push(`Compared with or set to ${v.values.map((x) => `"${x}"`).join(', ')}, so it gets those values.`);
    } else if (numeric) {
      type = 'int';
      const scale = 10 ** v.dec;
      const vals = [0, ...v.nums.map((x) => Math.round(x * scale))];
      let lo = Math.min(...vals), hi = Math.max(...vals);
      if (v.arith || v.rel) hi = Math.max(hi, lo + 3);
      if (hi === lo) hi = lo + 1;
      const init = lo <= 0 && hi >= 0 ? 0 : lo;
      decl = `${v.name}: ${lo}..${hi}${init !== lo ? ` = ${init}` : ''}`;
      detail.push(`Compared with or set to numbers, so it is a whole number. The range ${lo}..${hi} is a guess from the numbers used; widen it if it can go further.`);
      if (v.dec) {
        const ex = v.nums.find((x) => decimals(String(x)) === v.dec) ?? v.nums[0];
        detail.push(`It uses decimals, so it is scaled ×${scale} to whole numbers (${ex} becomes ${Math.round(ex * scale)}), and the guards and actions that use it are rewritten to match.`);
      }
      v.scale = v.dec ? scale : 1;
    } else if (v.pos || v.neg || v.assignedBool) {
      type = 'bool';
      const startTrue = !v.assigned && !v.assignedBool && v.pos && !v.neg;
      decl = `${v.name}: bool${startTrue ? ' = true' : ''}`;
      detail.push('Used as a true/false condition, so it is a bool.');
      if (startTrue) detail.push('It starts true so the transitions it guards stay possible.');
    } else {
      continue;
    }
    if (!v.assigned && !v.assignedBool) {
      detail.push(`Nothing in the diagram sets ${v.name}, so it keeps its start value for the whole run. Set it in an action (/ ${v.name} = …) to model when it changes.`);
    }
    out.push({ v, type, decl, detail: detail.join(' ') });
  }
  return out;
}

function variableSuggestions(text, model, mark) {
  const lines = text.split('\n');
  const ltlLines = ltlLineIdxs(lines);
  return inferVariables(text, model).map(({ v, type, decl, detail }) => {
    const edits = [];
    if (v.scale > 1) {
      const fn = scaleLine(v.name, v.scale);
      for (const ln of new Set([...[...v.lines].map((l) => l - 1), ...ltlLines])) edits.push({ idx: ln, order: 0, fn });
      const ex = v.nums.find((x) => decimals(String(x)) === v.dec) ?? v.nums[0];
      decl += ` ${mark} ${scaleNote(v.scale, ex)}`;
    }
    return {
      id: 'var:' + v.name,
      kind: 'var',
      name: v.name,
      lines: [...v.lines].sort((a, b) => a - b),
      title: `Declare ${v.name} as ${type === 'int' ? 'a number' : type === 'enum' ? 'a set of values' : 'a bool'}${v.scale > 1 ? ' (scaled to whole numbers)' : ''}`,
      decls: [`@var ${decl}`],
      edits,
      detail,
    };
  });
}

// ---------------------------------------------------------------------------
// Decimals: Promela has no floating point, so a variable used with decimal
// numbers is scaled to whole numbers, together with every number used with it.

const NUM = '(-?\\d+(?:\\.\\d+)?)';
const ltlLineIdxs = (lines) => lines.flatMap((l, i) => (/^\s*(?:#|%%|')\s*@ltl\b/i.test(l) ? [i] : []));

/** Numbers compared with, assigned to, or added to `name`, as regexes (left and right of it). */
function numberRegexes(name) {
  const n = esc(name);
  return {
    left: new RegExp(`(\\b${n}\\s*(?:==|!=|<=|>=|:=|\\+=|-=|=|<|>|\\+|-)\\s*)${NUM}(?![\\w.])`, 'g'),
    right: new RegExp(`(?<![\\w.])${NUM}(\\s*(?:==|!=|<=|>=|<|>|\\+|-)\\s*${n}\\b)`, 'g'),
  };
}

/** A line rewriter that multiplies the numbers used with `name` by `scale`. */
function scaleLine(name, scale) {
  const { left, right } = numberRegexes(name);
  const up = (s) => String(Math.round(Number(s) * scale));
  return (line) => line.replace(left, (_, a, num) => a + up(num)).replace(right, (_, num, b) => up(num) + b);
}

const scaleNote = (scale, ex) =>
  `scaled up by ${scale} so model checking properties can be run, as Promela does not support float` +
  (ex !== undefined && decimals(String(ex)) ? ` (${ex} is written ${Math.round(Number(ex) * scale)})` : '');

const VAR_LINE = /^(\s*(?:#|%%|')\s*@var\s+)([A-Za-z_]\w*)(\s*:\s*)(.*?)(?:\s+(?:#|%%|'|\/\/)\s*(.*))?\s*$/i;
const RANGE = new RegExp(`^${NUM}\\s*\\.\\.\\s*${NUM}\\s*(?:=\\s*${NUM})?$`);

/** The @var lines of a source, valid or not. */
function declaredVars(lines) {
  return lines.flatMap((l, idx) => {
    const m = VAR_LINE.exec(l);
    return m ? [{ idx, name: m[2], head: m[1] + m[2] + m[3], spec: m[4].trim(), note: m[5] || '' }] : [];
  });
}

function scaleSuggestions(text, model, mark) {
  const lines = text.split('\n');
  const ltlLines = ltlLineIdxs(lines);
  const out = [];
  for (const d of declaredVars(lines)) {
    const range = RANGE.exec(d.spec);
    if (!range) continue; // bools and sets of values have no numbers to scale
    const { left, right } = numberRegexes(d.name);
    const found = []; // decimal-looking numbers used with the variable
    const at = new Set(); // 1-based lines that use it with a number
    const scan = (str, line) => {
      let hit = false;
      for (const re of [left, right]) {
        for (const m of str.matchAll(re)) {
          found.push(re === left ? m[2] : m[1]);
          hit = true;
        }
      }
      if (hit && line) at.add(line);
    };
    const seen = new Set();
    for (const t of model.transitions) {
      for (const part of [t.guardText, t.actionText]) {
        if (part && !seen.has(t.line + '\u0000' + part)) {
          seen.add(t.line + '\u0000' + part);
          scan(part, t.line);
        }
      }
    }
    for (const i of ltlLines) scan(lines[i], i + 1);
    const specNums = range.slice(1).filter((x) => x !== undefined);
    const dec = Math.max(0, ...found.map(decimals), ...specNums.map(decimals));
    if (!dec) continue;
    const scale = 10 ** dec;
    const up = (x) => Math.round(Number(x) * scale);
    const [lo, hi, init] = [up(range[1]), up(range[2]), range[3] !== undefined ? up(range[3]) : undefined];
    const spec = `${lo}..${hi}${init !== undefined ? ` = ${init}` : ''}`;
    const ex = [...found, ...specNums].find((x) => decimals(x) === dec);
    const before = /scaled up by (\d+)/.exec(d.note);
    const total = before ? scale * Number(before[1]) : scale;
    const note = `${mark} ${scaleNote(total, before ? undefined : ex)}`;
    const fn = scaleLine(d.name, scale);
    const edits = [{ idx: d.idx, order: 0, fn: () => `${d.head}${spec} ${note}` }];
    for (const ln of at) edits.push({ idx: ln - 1, order: 0, fn });
    out.push({
      id: 'scale:' + d.name,
      kind: 'scale',
      name: d.name,
      lines: [d.idx + 1, ...[...at].sort((a, b) => a - b)],
      title: `Scale ${d.name} up by ${scale} to whole numbers`,
      decls: [],
      edits,
      detail: `${d.name} is used with decimal numbers (${ex}), but Promela has no floating point, so guards and properties that use it cannot be checked. ` +
        `Multiplying ${d.name} and every number used with it by ${scale} keeps the same behaviour in whole numbers: ` +
        `its range becomes ${spec}, ${ex} becomes ${up(ex)}, and a comment on the @var line records the scale.`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Shallow history in PlantUML

const PSEUDO = new Set(['choice', 'fork', 'join', 'entrypoint', 'exitpoint', 'history', 'deephistory', 'start', 'end', 'inputpin', 'outputpin', 'expansioninput', 'expansionoutput']);
const HIST_ARROW = /^(\s*)(\[\*\]|"[^"]*"|[\w.]+)\s*([-.=]+(?:\[[^\]]*\])?(?:left|right|up|down|le|ri|do|l|r|u|d)?(?:\[[^\]]*\])?[-.=]*>)\s*("[^"]*"|[\w.]+)?\s*\[H\]\s*(?::\s*(.*))?$/;

/** Composite structure and arrows of a PlantUML source, read line by line. */
function scanPlantUml(lines) {
  const parent = new Map(); // state key -> composite key ('' for top level)
  const comps = new Map(); // composite key -> { key, children: [], initial, concurrent }
  const kind = new Map(); // state key -> stereotype
  const arrows = [];
  const stack = [];
  const top = () => (stack.length ? stack[stack.length - 1] : '');
  const declare = (key) => {
    if (key === '[*]' || parent.has(key)) return;
    parent.set(key, top());
    if (top()) comps.get(top()).children.push(key);
  };
  let skipUntil = null, inComment = false;
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (inComment) {
      if (s.includes("'/")) inComment = false;
      continue;
    }
    if (s.startsWith("/'")) {
      if (!s.includes("'/", 2)) inComment = true;
      continue;
    }
    if (skipUntil) {
      if (skipUntil.test(s)) skipUntil = null;
      continue;
    }
    if (!s || s.startsWith("'") || /^@(start|end)uml/i.test(s)) continue;
    if (/^skinparam\b.*\{$/i.test(s)) { skipUntil = /^\}$/; continue; }
    if (/^legend\b/i.test(s)) { skipUntil = /^end\s*legend$/i; continue; }
    if (/^note\b/i.test(s) && !s.includes(':') && !/^note\s+"/i.test(s)) { skipUntil = /^end\s*note\b/i; continue; }
    if (s === '}') { stack.pop(); continue; }
    if (/^(--+|\|\|)$/.test(s)) { if (top()) comps.get(top()).concurrent = true; continue; }

    let m = /^state\s+("[^"]*"|[\w.]+)(?:\s+as\s+("[^"]*"|[\w.]+))?(.*)$/i.exec(s);
    if (m) {
      let id = m[1];
      if (m[2]) id = m[1].startsWith('"') ? m[2] : m[2].startsWith('"') ? m[1] : m[2];
      const key = plantKey(id);
      const rest = m[3].trim();
      const st = /<<\s*(\w+)\s*>>/.exec(rest)?.[1].toLowerCase();
      if (st) kind.set(key, st);
      declare(key);
      if (/\{$/.test(rest)) {
        if (!comps.has(key)) comps.set(key, { key, children: [], initial: null, concurrent: false });
        stack.push(key);
      }
      continue;
    }
    m = HIST_ARROW.exec(lines[i]);
    if (m) {
      const src = m[2] === '[*]' ? '[*]' : plantKey(m[2]);
      declare(src);
      arrows.push({ idx: i, hist: true, src, target: m[4] ? plantKey(m[4]) : top(), label: m[5] || '', indent: m[1], arrow: m[3], srcText: m[2] });
      continue;
    }
    m = ARROW.exec(s);
    if (m && (m[2] || m[4])) {
      let src = m[1] === '[*]' ? '[*]' : plantKey(m[1]), dst = m[5] === '[*]' ? '[*]' : plantKey(m[5]);
      if (m[2] && !m[4]) [src, dst] = [dst, src];
      declare(src);
      declare(dst);
      if (src === '[*]' && dst !== '[*]' && top() && !comps.get(top()).initial) comps.get(top()).initial = dst;
      arrows.push({ idx: i, hist: false, deepHist: !!m[6], src, dst, label: m[7] ?? null });
      continue;
    }
    m = /^("[^"]*"|[\w.]+)\s*:/.exec(s);
    if (m) declare(plantKey(m[1]));
  }
  return { parent, comps, kind, arrows };
}

/** Add an assignment to a transition label, keeping its event, guard and other actions. */
function addAssignment(label, assign) {
  const text = (label || '').trim();
  if (!text) return `/ ${assign}`;
  const parts = splitLabel(text);
  if (parts.action) return `${text}, ${assign}`;
  // an action that is only a description ("go / send ACK"): put the assignment
  // first so the "/" is read as the start of the actions
  const slash = text.lastIndexOf(' / ') >= 0 ? text.lastIndexOf(' / ') + 1 : text.lastIndexOf('/');
  if (slash >= 0 && !parts.guard) return `${text.slice(0, slash)}/ ${assign}, ${text.slice(slash + 1).trim()}`;
  if (slash >= 0 && parts.guard && text.indexOf('/', text.indexOf(']')) >= 0) {
    const at = text.indexOf('/', text.indexOf(']'));
    return `${text.slice(0, at)}/ ${assign}, ${text.slice(at + 1).trim()}`;
  }
  return `${text} / ${assign}`;
}

/** Rewrite a label to carry an extra guard. */
function addGuard(label, cond) {
  const p = splitLabel((label || '').trim());
  const guard = p.guard && !/^else$/i.test(p.guard) ? `(${p.guard}) && ${cond}` : cond;
  return [p.event, `[${guard}]`, p.action && `/ ${p.action}`].filter(Boolean).join(' ');
}

function historySuggestions(text, model) {
  if (model.lang !== 'plantuml') return [];
  const lines = text.split('\n');
  const { parent, comps, kind, arrows } = scanPlantUml(lines);
  const hist = arrows.filter((a) => a.hist);
  if (!hist.length) return [];
  const stateIds = new Set([...parent.keys(), ...model.states.map((s) => s.id)]);
  const takenNames = new Set([...stateIds, ...model.vars.map((v) => v.name)]);
  const out = [];
  for (const key of [...new Set(hist.map((a) => a.target))]) {
    const c = comps.get(key);
    if (!c || c.concurrent) continue;
    const children = c.children.filter((k) => !PSEUDO.has(kind.get(k) || ''));
    if (!children.length) continue;
    const first = c.initial && children.includes(c.initial) ? c.initial : children[0];
    const ordered = [first, ...children.filter((k) => k !== first)];
    let varName = `last_${key}`;
    while (takenNames.has(varName)) varName += '_';
    takenNames.add(varName);
    const valueOf = new Map();
    const usedValues = new Set();
    for (const k of ordered) {
      let v = k.toLowerCase().replace(/\W/g, '_');
      if (!NAME.test(v)) v = 'at_' + v;
      while (stateIds.has(v) || KEYWORDS.has(v) || usedValues.has(v) || takenNames.has(v)) v = 'at_' + v;
      usedValues.add(v);
      valueOf.set(k, v);
    }
    // the child of `key` that contains `k` (or k itself), if any
    const childOf = (k) => {
      for (let x = k; x && x !== '[*]'; x = parent.get(x)) if (parent.get(x) === key) return x;
      return null;
    };
    const edits = [];
    let recorded = 0;
    for (const a of arrows) {
      if (a.hist || a.src === '[*]') continue;
      let assign = null;
      if (a.dst === key) assign = `${varName} = ${valueOf.get(first)}`; // entered normally: starts over
      else {
        const k = childOf(a.dst);
        if (k && valueOf.has(k)) assign = `${varName} = ${valueOf.get(k)}`;
      }
      if (!assign) continue;
      recorded++;
      edits.push({
        idx: a.idx, order: 1,
        fn: (line) => {
          const m = /^(\s*)(.*?)\s*(?::\s*(.*))?$/.exec(line);
          const body = ARROW.exec(line.trim());
          if (!body) return line;
          const label = body[7] ?? '';
          const head = line.trim().slice(0, line.trim().length - label.length).replace(/\s*:\s*$/, '');
          return `${m[1]}${head} : ${addAssignment(label, assign)}`;
        },
      });
    }
    const mine = hist.filter((a) => a.target === key);
    for (const a of mine) {
      edits.push({
        idx: a.idx, order: 2,
        fn: (line) => {
          const m = HIST_ARROW.exec(line);
          if (!m) return line;
          return ordered.map((k) => `${m[1]}${m[2]} ${m[3]} ${k} : ${addGuard(m[5] || '', `${varName} == ${valueOf.get(k)}`)}`).join('\n');
        },
      });
    }
    out.push({
      id: 'history:' + key,
      kind: 'history',
      name: varName,
      lines: mine.map((a) => a.idx + 1),
      title: `Replace the history state of ${key} with a resume variable`,
      decls: [`@var ${varName}: {${ordered.map((k) => valueOf.get(k)).join(', ')}}`],
      edits,
      detail: `${varName} remembers which state inside ${key} was entered last; ${recorded} transition${recorded === 1 ? '' : 's'} set it. ` +
        `Each "${mine.map((a) => `${a.srcText} --> ${a.target ? key + '[H]' : '[H]'}`).join('", "')}" becomes ${ordered.length} transitions, one per state, ` +
        `guarded by [${varName} == …]. Entering ${key} normally starts over at ${first}.`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------

/** Suggestions for this source; empty when nothing needs changing. */
export function suggestFor(text, model) {
  if (!model || !model.states.length) return [];
  const mark = MARKERS[model.lang] || '#';
  return [...historySuggestions(text, model), ...scaleSuggestions(text, model, mark), ...variableSuggestions(text, model, mark)];
}

/** Where added @var lines go: just below the diagram header. */
function headerIndex(lines, lang) {
  const re = lang === 'plantuml' ? /^\s*@startuml\b/i : lang === 'mermaid' ? /^\s*stateDiagram(-v2)?\b/ : null;
  if (!re) return 0;
  const i = lines.findIndex((l) => re.test(l));
  return i >= 0 ? i + 1 : 0;
}

/**
 * The line after the comment block that starts at `from` (blank lines before
 * it are skipped), or `from` when there is none.
 */
function topCommentEnd(lines, from, mark) {
  let i = from;
  while (i < lines.length && !lines[i].trim()) i++;
  let end = from;
  while (i < lines.length && lines[i].trim().startsWith(mark)) end = ++i;
  return end;
}

const VERIFIER_BLOCK = /^\s*(?:#|%%|')\s*Added by the verifier:/;
const DECL_LINE = /^\s*(?:#|%%|')\s*@var\b/;

/**
 * Apply the suggestions whose ids are in `ids`. Returns the new source and
 * the (0-based) lines of it that are new or changed, for highlighting.
 */
export function applyWithChanges(text, suggestions, ids, lang) {
  const lines = text.split('\n');
  const chosen = suggestions.filter((s) => ids.has(s.id));
  const edited = new Set();
  for (const e of chosen.flatMap((s) => s.edits).sort((a, b) => a.order - b.order)) {
    const after = e.fn(lines[e.idx]);
    if (after !== lines[e.idx]) edited.add(e.idx);
    lines[e.idx] = after;
  }
  // an edit can turn one line into several (one transition per history state)
  const out = [];
  const changed = [];
  lines.forEach((l, i) => {
    for (const part of l.split('\n')) {
      if (edited.has(i)) changed.push(out.length);
      out.push(part);
    }
  });
  const decls = chosen.flatMap((s) => s.decls);
  if (decls.length) {
    const mark = MARKERS[lang] || '#';
    const block = out.findIndex((l) => VERIFIER_BLOCK.test(l));
    let at, add;
    if (block >= 0) {
      // fixes applied one at a time share the block added by the first
      at = block + 1;
      while (at < out.length && DECL_LINE.test(out[at])) at++;
      const indent = out[block].match(/^\s*/)[0];
      add = decls.map((d) => `${indent}${mark} ${d}`);
    } else {
      at = headerIndex(out, lang);
      const indent = lang === 'mermaid' ? (out.slice(at).find((l) => l.trim())?.match(/^\s*/)[0] ?? '    ') : '';
      add = [`${indent}${mark} Added by the verifier:`, ...decls.map((d) => `${indent}${mark} ${d}`)];
      // after a comment block at the top (a title, a licence, notes), with a blank line between
      const end = topCommentEnd(out, at, mark);
      if (end > at) {
        at = end;
        add.unshift('');
      }
    }
    out.splice(at, 0, ...add);
    for (let k = 0; k < changed.length; k++) if (changed[k] >= at) changed[k] += add.length;
    changed.push(...add.map((_, k) => at + k));
  }
  return { text: out.join('\n'), changed: [...new Set(changed)].sort((a, b) => a - b) };
}

/** Apply the suggestions whose ids are in `ids`. Returns the new source. */
export function applySuggestions(text, suggestions, ids, lang) {
  return applyWithChanges(text, suggestions, ids, lang).text;
}

const GUARD_OR_ACTION = /^(Guard \[|Action "|Part of the action ")/;

/**
 * Pair suggestions with the issues they fix: a variable with the guard and
 * action warnings on its lines that mention it, a history replacement with
 * the history warning. Returns { byIssue: Map(issue index -> [suggestion]),
 * unmatched: [suggestion] }.
 */
export function matchFixes(issues, suggestions) {
  const byIssue = new Map();
  const unmatched = [];
  for (const s of suggestions) {
    const word = s.kind !== 'history' ? new RegExp(`(^|[^\\w.])${esc(s.name)}(?![\\w.])`) : null;
    const hits = [];
    issues.forEach((i, k) => {
      const ok = s.kind === 'history'
        ? /^History states/.test(i.message)
        : s.lines.includes(i.line) && word.test(i.message) &&
          (GUARD_OR_ACTION.test(i.message) || (s.kind === 'scale' && i.line === s.lines[0]));
      if (ok) hits.push(k);
    });
    if (!hits.length) unmatched.push(s);
    for (const k of hits) {
      if (!byIssue.has(k)) byIssue.set(k, []);
      byIssue.get(k).push(s);
    }
  }
  return { byIssue, unmatched };
}

/** The lines one suggestion changes, as [{ before, after }] for a preview. */
export function previewSuggestion(text, suggestion, lang) {
  const lines = text.split('\n');
  const changes = [];
  const mark = MARKERS[lang] || '#';
  if (suggestion.decls.length) changes.push({ before: null, after: suggestion.decls.map((d) => `${mark} ${d}`).join('\n') });
  const byLine = new Map();
  for (const e of [...suggestion.edits].sort((a, b) => a.order - b.order)) {
    byLine.set(e.idx, e.fn(byLine.has(e.idx) ? byLine.get(e.idx) : lines[e.idx]));
  }
  for (const [idx, after] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
    if (after !== lines[idx]) changes.push({ line: idx + 1, before: lines[idx].trim(), after: after.split('\n').map((l) => l.trim()).join('\n') });
  }
  return changes;
}
