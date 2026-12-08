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
const LTL_RESERVED_LOWER = new Set([
  'always', 'eventually', 'until', 'weakuntil', 'stronguntil', 'release', 'next', 'implies', 'equivalent',
]);
const LTL_RESERVED_EXACT = new Set(['U', 'W', 'V', 'X']);
const INT32_MIN = -2147483648n;
const INT32_MAX = 2147483647n;
const C_INT_MIN = '(-2147483647 - 1)';
const C_INT_MAX = '2147483647';

/** Parse the spec of an @var directive. Throws with a readable message. */
export function parseVarSpec(name, spec) {
  if (!/^[A-Za-z_]\w*$/.test(name || '')) throw new Error('@var needs a name: "@var coins: 0..3".');
  if (EXPR_KEYWORDS.has(name.toLowerCase()) || LTL_RESERVED_LOWER.has(name.toLowerCase()) || LTL_RESERVED_EXACT.has(name)) {
    throw new Error(`@var "${name}" is a reserved keyword; choose another name.`);
  }
  let m;
  const s = spec.trim();
  if ((m = /^bool(?:ean)?\s*(?:=\s*(true|false|0|1))?$/i.exec(s))) {
    return { name, type: 'bool', init: m[1] && /true|1/i.test(m[1]) ? 1 : 0, lo: 0, hi: 1 };
  }
  if ((m = /^(-?\d+)\s*\.\.\s*(-?\d+)\s*(?:=\s*(-?\d+))?$/.exec(s))) {
    const loBig = BigInt(m[1]), hiBig = BigInt(m[2]);
    if (loBig < INT32_MIN || hiBig > INT32_MAX) {
      throw new Error(`@var ${name}: range ${m[1]}..${m[2]} exceeds 32-bit signed integer bounds.`);
    }
    const lo = Number(loBig), hi = Number(hiBig);
    if (lo > hi) throw new Error(`@var ${name}: the range ${lo}..${hi} is empty.`);
    const init = m[3] !== undefined ? Number(BigInt(m[3])) : lo;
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
    else if (m[2]) out.push({ num: Number(m[2]), big: BigInt(m[2]), raw: m[2] });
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

const inInt32 = (lo, hi) => lo >= INT32_MIN && hi <= INT32_MAX;

function combineArith(op, L, R) {
  const checks = [...L.checks, ...R.checks];
  const isConst = L.lo === L.hi && R.lo === R.hi;
  const code = `${L.code} ${op === '=' ? '==' : op} ${R.code}`;
  if (op === '+' || op === '-') {
    const lo = op === '+' ? L.lo + R.lo : L.lo - R.hi;
    const hi = op === '+' ? L.hi + R.hi : L.hi - R.lo;
    if (!inInt32(lo, hi)) {
      if (isConst) {
        checks.push('0');
      } else if (op === '+') {
        checks.push(`(((${R.code}) <= 0 || (${L.code}) <= ${C_INT_MAX} - (${R.code})) && ((${R.code}) >= 0 || (${L.code}) >= ${C_INT_MIN} - (${R.code})))`);
      } else {
        checks.push(`(((${R.code}) >= 0 || (${L.code}) <= ${C_INT_MAX} + (${R.code})) && ((${R.code}) <= 0 || (${L.code}) >= ${C_INT_MIN} + (${R.code})))`);
      }
    }
    return { code, lo, hi, checks };
  }
  if (op === '*') {
    const ps = [L.lo * R.lo, L.lo * R.hi, L.hi * R.lo, L.hi * R.hi];
    const lo = ps.reduce((a, b) => (a < b ? a : b));
    const hi = ps.reduce((a, b) => (a > b ? a : b));
    if (!inInt32(lo, hi)) {
      if (isConst) {
        checks.push('0');
      } else {
        checks.push(
          `(((${L.code}) == 0) || ((${R.code}) == 0)` +
          ` || (((${R.code}) > 0) && ((${L.code}) <= ${C_INT_MAX} / (${R.code})) && ((${L.code}) >= ${C_INT_MIN} / (${R.code})))` +
          ` || (((${R.code}) == -1) && ((${L.code}) > ${C_INT_MIN}))` +
          ` || (((${R.code}) < -1) && ((${L.code}) >= ${C_INT_MAX} / (${R.code})) && ((${L.code}) <= ${C_INT_MIN} / (${R.code}))))`
        );
      }
    }
    return { code, lo, hi, checks };
  }
  if (op === '/' || op === '%') {
    if (R.lo <= 0n && R.hi >= 0n) {
      checks.push(isConst && R.lo === 0n ? '0' : `((${R.code}) != 0)`);
    }
    if (L.lo <= INT32_MIN && R.lo <= -1n && R.hi >= -1n) {
      checks.push(isConst && L.lo === INT32_MIN && R.lo === -1n ? '0' : `!(((${L.code}) == ${C_INT_MIN}) && ((${R.code}) == -1))`);
    }
    if (isConst && R.lo !== 0n && !(L.lo === INT32_MIN && R.lo === -1n)) {
      const val = op === '/' ? L.lo / R.lo : L.lo % R.lo;
      return { code, lo: val, hi: val, checks };
    }
    return { code, lo: INT32_MIN, hi: INT32_MAX, checks };
  }
  return { code, lo: 0n, hi: 1n, checks };
}

/**
 * Parse an expression and track 32-bit integer bounds and overflow/div-by-zero
 * safety checks. Returns { promela, lo, hi, checks }.
 */
export function parseExprInfo(text, resolve, vars = null) {
  const toks = tokenize(text);
  let i = 0;
  const peek = () => toks[i];
  const atom = () => {
    const t = toks[i++];
    if (!t) throw new Error('the expression ends too early');
    if (t.num !== undefined) {
      const checks = inInt32(t.big, t.big) ? [] : ['0'];
      return { code: checks.length ? '0' : t.raw, lo: t.big, hi: t.big, checks };
    }
    if (t.op === '(') {
      const e = expr(0);
      if (toks[i++]?.op !== ')') throw new Error('missing ")"');
      return { code: `(${e.code})`, lo: e.lo, hi: e.hi, checks: e.checks };
    }
    if (t.op === '!') {
      const a = atom();
      const code = a.code.startsWith('!') ? `!(${a.code})` : `!${a.code}`;
      return { code, lo: 0n, hi: 1n, checks: a.checks };
    }
    if (t.op === '+') return atom();
    if (t.op === '-') {
      const a = atom();
      const lo = -a.hi, hi = -a.lo;
      const checks = [...a.checks];
      if (!inInt32(lo, hi)) {
        if (a.lo === a.hi) checks.push('0');
        else checks.push(`((${a.code}) > ${C_INT_MIN})`);
      }
      const code = a.code.startsWith('-') ? `-(${a.code})` : `-${a.code}`;
      return { code, lo, hi, checks };
    }
    if (t.name !== undefined) {
      if (!t.quoted && /^(true|false)$/i.test(t.name)) {
        const b = /^true$/i.test(t.name) ? 1n : 0n;
        return { code: String(b), lo: b, hi: b, checks: [] };
      }
      const prevOp = toks[i - 2]?.op, nextOp = toks[i]?.op;
      const inComparison = Boolean((prevOp && BINARY[prevOp] >= 3) || (nextOp && BINARY[nextOp] >= 3));
      const r = resolve(t.name, !!t.quoted, { inComparison });
      if (r === null || r === undefined) throw new Error(`"${t.name}" is not a variable, value or state`);
      if (!t.quoted && vars?.has(t.name)) {
        const v = vars.get(t.name);
        return { code: r, lo: BigInt(v.lo), hi: BigInt(v.hi), checks: [] };
      }
      if (/^-?\d+$/.test(r)) {
        const b = BigInt(r);
        return { code: r, lo: b, hi: b, checks: [] };
      }
      if (r.startsWith('(')) return { code: r, lo: 0n, hi: 1n, checks: [] };
      return { code: r, lo: INT32_MIN, hi: INT32_MAX, checks: [] };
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
      left = combineArith(t.op, left, right);
    }
    return left;
  };
  if (!toks.length) throw new Error('empty expression');
  const out = expr(0);
  if (i < toks.length) throw new Error(`unexpected "${toks[i].op ?? toks[i].name ?? toks[i].num}"`);
  return { promela: `(${out.code})`, lo: out.lo, hi: out.hi, checks: [...new Set(out.checks)] };
}

/**
 * Parse an expression. `resolve(name, quoted)` returns the Promela text for a
 * name, or null if it is unknown. Returns the Promela text; throws on errors.
 */
export function parseExpr(text, resolve) {
  return parseExprInfo(text, resolve).promela;
}

/**
 * Parse an action list ("x = 1, y++; z += 2"). `vars` maps a name to its
 * variable. Returns [{ v, promela, safeChecks }]; throws on errors.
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

/** Parse one assignment ("x = 1", "y++"). Returns { v, promela, safeChecks }; throws on errors. */
export function parseAction(p, vars, resolve) {
  const m = /^([A-Za-z_]\w*)\s*(\+\+|--|\+=|-=|:=|=)\s*(.*)$/.exec(p);
  if (!m) throw new Error(`"${p}" is not an assignment`);
  const v = vars.get(m[1]);
  if (!v) throw new Error(`"${m[1]}" is not a declared @var`);
  const target = `v_${v.name}`;
  if (m[2] === '++' || m[2] === '--') {
    if (m[3].trim()) throw new Error(`unexpected "${m[3].trim()}" after ${m[2]}`);
    if (v.type === 'bool') throw new Error(`"${v.name}" is bool; assign true or false instead of ${m[2]}`);
    const safeChecks = [];
    if (m[2] === '++' && BigInt(v.hi) + 1n > INT32_MAX) safeChecks.push(`(${target} < ${C_INT_MAX})`);
    if (m[2] === '--' && BigInt(v.lo) - 1n < INT32_MIN) safeChecks.push(`(${target} > ${C_INT_MIN})`);
    return { v, promela: `${target} = ${target} ${m[2][0]} 1`, safeChecks };
  }
  const rhsResolve = v.type === 'enum'
    ? (name, quoted, ctx) => resolve(name, quoted, { ...ctx, inComparison: true })
    : resolve;
  const info = parseExprInfo(m[3], rhsResolve, vars);
  const rhs = info.promela;
  const safeChecks = [...info.checks];
  if (m[2] === '+=' || m[2] === '-=') {
    if (v.type === 'bool') throw new Error(`"${v.name}" is bool; assign true or false instead of ${m[2]}`);
    const combined = combineArith(
      m[2][0],
      { code: target, lo: BigInt(v.lo), hi: BigInt(v.hi), checks: [] },
      { code: rhs, lo: info.lo, hi: info.hi, checks: safeChecks },
    );
    return { v, promela: `${target} = ${target} ${m[2][0]} ${rhs}`, safeChecks: [...new Set(combined.checks)] };
  }
  if (v.type === 'bool' && rhs !== '(0)' && rhs !== '(1)') {
    return { v, promela: `${target} = ((${rhs}) != 0)`, safeChecks };
  }
  return { v, promela: `${target} = ${rhs}`, safeChecks };
}
