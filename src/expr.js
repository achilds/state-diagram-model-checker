// Guards, actions and variables on transitions.
//
// Transition labels follow the UML convention used by all three languages:
//     event [guard] / action, action
// e.g. "coin [coins < 3] / coins++"  or  "[else]"  or  "reset / coins = 0, paid = false".
// Variables are declared with directives:
//     @var coins: 0..3          (integer range, starts at the low end)
//     @var coins: 0..3 = 1
//     @var paid: bool           (starts false)
//     @var mode: {idle, busy}   (enumeration, starts at the first value)
// Expressions may use variables, enumeration values, numbers, true/false,
// state names (true while that state is active), ! && || (or not/and/or),
// == != < <= > >= (a single = in a guard means ==), + - * / % and parentheses.

/** Split a transition label into its UML parts. */
export function splitLabel(text) {
  const label = (text || '').replace(/\s+/g, ' ').trim();
  let event = label, guard = null, action = null;
  const open = label.indexOf('[');
  if (open >= 0) {
    let depth = 0, close = -1;
    for (let i = open; i < label.length; i++) {
      if (label[i] === '[') depth++;
      else if (label[i] === ']' && --depth === 0) {
        close = i;
        break;
      }
    }
    if (close > open) {
      guard = label.slice(open + 1, close).trim();
      event = label.slice(0, open).trim();
      const rest = label.slice(close + 1).trim();
      if (rest.startsWith('/')) action = rest.slice(1).trim();
      else if (rest) event = (event + ' ' + rest).trim();
    }
  }
  if (guard === null) {
    // "event / action": scan for the first "/" whose right-hand side is an
    // assignment, so "cancel / refund" stays plain text while "halve / x = x / 2"
    // splits at the action separator rather than the division operator
    for (let slash = label.indexOf('/'); slash >= 0; slash = label.indexOf('/', slash + 1)) {
      if (looksLikeAction(label.slice(slash + 1))) {
        action = label.slice(slash + 1).trim();
        event = label.slice(0, slash).trim();
        break;
      }
    }
  }
  return { event, guard: guard || null, action: action || null };
}

const looksLikeAction = (s) => /^\s*[A-Za-z_]\w*\s*(\+\+|--|[-+]?=|:=)/.test(s);

/**
 * Combine the label of a transition out of a composite with the labels of the
 * inner "--> [*]" it waits for: guards are and-ed, actions run inner first.
 */
export function combineLabels(outer, inner) {
  const parts = [splitLabel(outer), ...inner.map(splitLabel)];
  if (parts.length === 1) return outer || '';
  const event = parts[0].event || parts.slice(1).map((p) => p.event).filter(Boolean).join(' ');
  const guards = parts.map((p) => p.guard).filter(Boolean);
  const actions = [...parts.slice(1), parts[0]].map((p) => p.action).filter(Boolean);
  const guard = guards.length > 1 ? guards.map((g) => `(${g})`).join(' && ') : guards[0];
  return [event, guard && `[${guard}]`, actions.length && `/ ${actions.join(', ')}`].filter(Boolean).join(' ');
}

/** True when the label names an event (UML trigger), ignoring guard and action. */
export const hasEvent = (text) => !!splitLabel(text).event;

const EXPR_KEYWORDS = new Set(['true', 'false', 'and', 'or', 'not', 'else']);

/** Parse the spec of an @var directive. Throws with a readable message. */
export function parseVarSpec(name, spec) {
  if (!/^[A-Za-z_]\w*$/.test(name || '')) throw new Error('@var needs a name: "@var coins: 0..3".');
  if (EXPR_KEYWORDS.has(name.toLowerCase())) throw new Error(`@var "${name}" is a reserved keyword; choose another name.`);
  let m;
  const s = spec.trim();
  if ((m = /^bool(?:ean)?\s*(?:=\s*(true|false|0|1))?$/i.exec(s))) {
    return { name, type: 'bool', init: m[1] && /true|1/i.test(m[1]) ? 1 : 0, lo: 0, hi: 1 };
  }
  if ((m = /^(-?\d+)\s*\.\.\s*(-?\d+)\s*(?:=\s*(-?\d+))?$/.exec(s))) {
    const lo = Number(m[1]), hi = Number(m[2]);
    if (lo > hi) throw new Error(`@var ${name}: the range ${lo}..${hi} is empty.`);
    const init = m[3] !== undefined ? Number(m[3]) : lo;
    if (init < lo || init > hi) throw new Error(`@var ${name}: the start value ${init} is outside ${lo}..${hi}.`);
    return { name, type: 'int', init, lo, hi };
  }
  if ((m = /^\{([^}]*)\}\s*(?:=\s*([A-Za-z_]\w*))?$/.exec(s))) {
    const values = m[1].split(',').map((x) => x.trim()).filter(Boolean);
    if (!values.length || values.some((v) => !/^[A-Za-z_]\w*$/.test(v))) {
      throw new Error(`@var ${name}: list the values as {a, b, c}.`);
    }
    const kw = values.find((v) => EXPR_KEYWORDS.has(v.toLowerCase()));
    if (kw) throw new Error(`@var ${name}: "${kw}" is a reserved keyword; use bool for true/false or choose another value name.`);
    if (new Set(values).size !== values.length) throw new Error(`@var ${name}: duplicate value in {${values.join(', ')}}.`);
    const init = m[2] ? values.indexOf(m[2]) : 0;
    if (init < 0) throw new Error(`@var ${name}: "${m[2]}" is not one of its values.`);
    return { name, type: 'enum', values, init, lo: 0, hi: values.length - 1 };
  }
  throw new Error(`@var ${name}: expected a range (0..3), bool, or a list of values ({a, b}).`);
}

// ---------------------------------------------------------------------------
// Expressions

const TOKEN = /\s+|(&&|\|\||==|!=|<=|>=|:=|\+\+|--|\+=|-=|[-+*/%<>=!(),;])|(\d+)|"([^"]*)"|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)|(.)/gy;

function tokenize(text) {
  const out = [];
  TOKEN.lastIndex = 0;
  let m;
  while (TOKEN.lastIndex < text.length && (m = TOKEN.exec(text))) {
    if (m[1]) out.push({ op: m[1] });
    else if (m[2]) out.push({ num: Number(m[2]) });
    else if (m[3] !== undefined) out.push({ name: m[3], quoted: true });
    else if (m[4]) {
      const w = m[4];
      const lw = w.toLowerCase();
      if (lw === 'and') out.push({ op: '&&' });
      else if (lw === 'or') out.push({ op: '||' });
      else if (lw === 'not') out.push({ op: '!' });
      else out.push({ name: w });
    } else if (m[5]) throw new Error(`unexpected "${m[5]}"`);
  }
  return out;
}

const BINARY = {
  '||': 1, '&&': 2, '==': 3, '!=': 3, '=': 3, '<': 4, '<=': 4, '>': 4, '>=': 4,
  '+': 5, '-': 5, '*': 6, '/': 6, '%': 6,
};

/**
 * Parse an expression. `resolve(name, quoted)` returns the Promela text for a
 * name, or null if it is unknown. Returns the Promela text; throws on errors.
 */
export function parseExpr(text, resolve) {
  const toks = tokenize(text);
  let i = 0;
  const peek = () => toks[i];
  const atom = () => {
    const t = toks[i++];
    if (!t) throw new Error('the expression ends too early');
    if (t.num !== undefined) return String(t.num);
    if (t.op === '(') {
      const e = expr(0);
      if (toks[i++]?.op !== ')') throw new Error('missing ")"');
      return `(${e})`;
    }
    if (t.op === '!') {
      const a = atom();
      return a.startsWith('!') ? `!(${a})` : `!${a}`;
    }
    if (t.op === '+') return atom();
    if (t.op === '-') {
      const a = atom();
      return a.startsWith('-') ? `-(${a})` : `-${a}`;
    }
    if (t.name !== undefined) {
      if (!t.quoted && /^(true|false)$/i.test(t.name)) return /^true$/i.test(t.name) ? '1' : '0';
      const prevOp = toks[i - 2]?.op, nextOp = toks[i]?.op;
      const inComparison = Boolean((prevOp && BINARY[prevOp] >= 3) || (nextOp && BINARY[nextOp] >= 3));
      const r = resolve(t.name, !!t.quoted, { inComparison });
      if (r === null || r === undefined) throw new Error(`"${t.name}" is not a variable, value or state`);
      return r;
    }
    throw new Error(`unexpected "${t.op}"`);
  };
  const expr = (min) => {
    let left = atom();
    for (;;) {
      const t = peek();
      const p = t && t.op && BINARY[t.op];
      if (!p || p <= min) break;
      i++;
      const right = expr(p);
      left = `${left} ${t.op === '=' ? '==' : t.op} ${right}`;
    }
    return left;
  };
  if (!toks.length) throw new Error('empty expression');
  const out = expr(0);
  if (i < toks.length) throw new Error(`unexpected "${toks[i].op ?? toks[i].name ?? toks[i].num}"`);
  return `(${out})`;
}

/**
 * Parse an action list ("x = 1, y++; z += 2"). `vars` maps a name to its
 * variable. Returns [{ v, promela }]; throws on errors.
 */
export function parseActions(text, vars, resolve) {
  return splitActions(text).map((p) => parseAction(p, vars, resolve));
}

/** Split an action list at top-level commas and semicolons. */
export function splitActions(text) {
  const parts = [];
  let depth = 0, inQuote = false, start = 0;
  for (let k = 0; k <= text.length; k++) {
    const c = text[k];
    if (c === '"' && text[k - 1] !== '\\') inQuote = !inQuote;
    else if (!inQuote && c === '(') depth++;
    else if (!inQuote && c === ')') depth--;
    else if (k === text.length || (!inQuote && (c === ',' || c === ';') && depth === 0)) {
      if (text.slice(start, k).trim()) parts.push(text.slice(start, k).trim());
      start = k + 1;
    }
  }
  return parts;
}

/** Parse one assignment ("x = 1", "y++"). Returns { v, promela }; throws on errors. */
export function parseAction(p, vars, resolve) {
  const m = /^([A-Za-z_]\w*)\s*(\+\+|--|\+=|-=|:=|=)\s*(.*)$/.exec(p);
  if (!m) throw new Error(`"${p}" is not an assignment`);
  const v = vars.get(m[1]);
  if (!v) throw new Error(`"${m[1]}" is not a declared @var`);
  const target = `v_${v.name}`;
  if (m[2] === '++' || m[2] === '--') {
    if (m[3].trim()) throw new Error(`unexpected "${m[3].trim()}" after ${m[2]}`);
    if (v.type === 'bool') throw new Error(`"${v.name}" is bool; assign true or false instead of ${m[2]}`);
    return { v, promela: `${target} = ${target} ${m[2][0]} 1` };
  }
  const rhsResolve = v.type === 'enum'
    ? (name, quoted, ctx) => resolve(name, quoted, { ...ctx, inComparison: true })
    : resolve;
  const rhs = parseExpr(m[3], rhsResolve);
  if (m[2] === '+=' || m[2] === '-=') {
    if (v.type === 'bool') throw new Error(`"${v.name}" is bool; assign true or false instead of ${m[2]}`);
    return { v, promela: `${target} = ${target} ${m[2][0]} ${rhs}` };
  }
  if (v.type === 'bool' && rhs !== '(0)' && rhs !== '(1)') {
    return { v, promela: `${target} = ((${rhs}) != 0)` };
  }
  return { v, promela: `${target} = ${rhs}` };
}
