import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { newDirectives, DIRECTIVE_LINE, parseDirective } from '../src/directives.js';
import { splitLabel, combineLabels, hasEvent, parseVarSpec, parseExpr, parseActions } from '../src/expr.js';
import { parseSource } from '../src/source.js';
import { buildModel } from '../src/model.js';
import { spinGenerate } from './helpers.js';

describe('directives.js', () => {
  test('matches directive comment lines across D2, Mermaid, and PlantUML', () => {
    assert.equal(DIRECTIVE_LINE.test('# @initial: Idle'), true);
    assert.equal(DIRECTIVE_LINE.test('  %% @ltl safe: [] !Bad'), true);
    assert.equal(DIRECTIVE_LINE.test("' @var coins: 0..3"), true);
    assert.equal(DIRECTIVE_LINE.test('# @start: A'), true);
    assert.equal(DIRECTIVE_LINE.test('# @end: B'), true);
    assert.equal(DIRECTIVE_LINE.test('# @concurrent: Car'), true);
    assert.equal(DIRECTIVE_LINE.test('# plain comment'), false);
  });

  test('a comment after an @var spec is not part of it', () => {
    const d = newDirectives();
    parseDirective("@var t: 0..400 ' scaled up by 10", 1, d);
    parseDirective('@var u: 0..4 %% note', 2, d);
    parseDirective('@var v: {a, b} # note', 3, d);
    assert.deepEqual(d.vars.map((v) => v.spec), ['0..400', '0..4', '{a, b}']);
  });

  test('parses initial/start, final/end, ltl, var, and concurrent directives', () => {
    const d = newDirectives();
    parseDirective('@initial: Idle, "Out of Service"', 3, d);
    parseDirective('@start: Ready', 4, d);
    parseDirective('@final: Done', 5, d);
    parseDirective('@end: "Timed, Out"', 6, d);
    parseDirective('@ltl eventually_done: <> Done', 7, d);
    parseDirective('@ltl: [] !Crash', 8, d);
    parseDirective('@var coins: 0..3 = 1', 9, d);
    parseDirective('@concurrent: Car, Train', 10, d);

    assert.deepEqual(d.initial, [
      { id: 'Idle', line: 3 },
      { id: 'Out of Service', line: 3 },
      { id: 'Ready', line: 4 },
    ]);
    assert.deepEqual(d.final, [
      { id: 'Done', line: 5 },
      { id: 'Timed, Out', line: 6 },
    ]);
    assert.deepEqual(d.ltl, [
      { name: 'eventually_done', formula: '<> Done', line: 7 },
      { name: null, formula: '[] !Crash', line: 8 },
    ]);
    assert.deepEqual(d.vars, [{ name: 'coins', spec: '0..3 = 1', line: 9 }]);
    assert.deepEqual(d.concurrent, [
      { id: 'Car', line: 10 },
      { id: 'Train', line: 10 },
    ]);
  });
});

describe('expr.js: splitLabel and combineLabels', () => {
  test('splits UML event [guard] / action labels', () => {
    assert.deepEqual(splitLabel('coin [coins < 3] / coins++'), {
      event: 'coin',
      guard: 'coins < 3',
      action: 'coins++',
    });
    assert.deepEqual(splitLabel('[else]'), {
      event: '',
      guard: 'else',
      action: null,
    });
    assert.deepEqual(splitLabel('reset / coins = 0, paid = false'), {
      event: 'reset',
      guard: null,
      action: 'coins = 0, paid = false',
    });
    // Plain descriptive slash should remain part of event text
    assert.deepEqual(splitLabel('cancel / refund'), {
      event: 'cancel / refund',
      guard: null,
      action: null,
    });
    assert.equal(hasEvent('coin [x > 0] / x--'), true);
    assert.equal(hasEvent('[x > 0] / x--'), false);
  });

  test('combines outer and inner composite exit labels in inner-first action order', () => {
    const combined = combineLabels('[stock > 0] / stock--', ['done [paid] / coins = 0']);
    assert.equal(combined, 'done [(stock > 0) && (paid)] / coins = 0, stock--');
  });

  test('splits unguarded action containing division operator', () => {
    assert.deepEqual(splitLabel('halve / x = x / 2'), {
      event: 'halve',
      guard: null,
      action: 'x = x / 2',
    });
  });
});

describe('expr.js: parseVarSpec, parseExpr, and parseActions', () => {
  test('parses int range, bool, and enum @var specs and rejects invalid ones', () => {
    assert.deepEqual(parseVarSpec('coins', '0..3'), { name: 'coins', type: 'int', init: 0, lo: 0, hi: 3 });
    assert.deepEqual(parseVarSpec('temp', '-5..5 = -2'), { name: 'temp', type: 'int', init: -2, lo: -5, hi: 5 });
    assert.deepEqual(parseVarSpec('paid', 'bool = true'), { name: 'paid', type: 'bool', init: 1, lo: 0, hi: 1 });
    assert.deepEqual(parseVarSpec('paid', 'boolean'), { name: 'paid', type: 'bool', init: 0, lo: 0, hi: 1 });
    assert.deepEqual(parseVarSpec('mode', '{idle, busy, off} = busy'), {
      name: 'mode',
      type: 'enum',
      values: ['idle', 'busy', 'off'],
      init: 1,
      lo: 0,
      hi: 2,
    });

    assert.throws(() => parseVarSpec('bad-name', '0..2'), /@var needs a name/);
    assert.throws(() => parseVarSpec('x', '5..2'), /empty/);
    assert.throws(() => parseVarSpec('x', '0..3 = 9'), /outside 0\.\.3/);
    assert.throws(() => parseVarSpec('m', '{a, b} = c'), /not one of its values/);
  });

  test('compiles guard expressions with precedence, word operators, single =, and quoted states', () => {
    const resolve = (name, quoted) => {
      if (!quoted && name === 'x') return 'v_x';
      if (!quoted && name === 'busy') return '1';
      if (name === 'Out of stock') return '(r0 == 3)';
      return null;
    };
    assert.equal(parseExpr('x = 1 and not "Out of stock" or false', resolve), '(v_x == 1 && !(r0 == 3) || 0)');
    assert.equal(parseExpr('(x + 2) * 3 >= 6', resolve), '((v_x + 2) * 3 >= 6)');
    assert.equal(parseExpr('-x < 0', resolve), '(-v_x < 0)');
    assert.throws(() => parseExpr('unknown_var > 0', resolve), /not a variable, value or state/);
    assert.throws(() => parseExpr('(x == 1', resolve), /missing "\)"/);
  });

  test('compiles comma- and semicolon-separated actions', () => {
    const vars = new Map([
      ['x', { name: 'x', type: 'int', lo: 0, hi: 5 }],
      ['flag', { name: 'flag', type: 'bool', lo: 0, hi: 1 }],
    ]);
    const resolve = (name, quoted) => (!quoted && vars.has(name) ? `v_${name}` : name === 'S1' ? '(r0 == 1)' : null);
    const acts = parseActions('x++, x -= 2; flag := true, x = x + 1', vars, resolve);
    assert.deepEqual(
      acts.map((a) => a.promela),
      ['v_x = v_x + 1', 'v_x = v_x - (2)', 'v_flag = (1)', 'v_x = (v_x + 1)'],
    );
    assert.throws(() => parseActions('undeclared = 1', vars, resolve), /not a declared @var/);
    assert.throws(() => parseActions('x++ 2', vars, resolve), /unexpected "2"/);
  });

  test('double unary minus (- -1) produces valid Promela accepted by Spin', async () => {
    const m = buildModel(parseSource('# @var x: -2..2 = 0\nA -> B: "[true] / x = - -1"\n# @initial: A\n# @final: B'));
    const res = await spinGenerate(m.promelaBase);
    assert.equal(res.ok, true, res.out);
  });

  test('parseActions preserves commas inside quoted state names', () => {
    const vars = new Map([['in_ab', { name: 'in_ab', type: 'bool', lo: 0, hi: 1 }]]);
    const resolve = (name) => (name === 'A, B' ? '(r0 == 2)' : null);
    const acts = parseActions('in_ab = "A, B"', vars, resolve);
    assert.equal(acts.length, 1);
    assert.equal(acts[0].promela, 'v_in_ab = ((((r0 == 2))) != 0)');
  });

  test('parseVarSpec rejects boolean literal names in enum value lists', () => {
    assert.throws(() => parseVarSpec('v', '{true, false}'));
  });
});
