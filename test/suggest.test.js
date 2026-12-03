import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSource } from '../src/source.js';
import { buildModel } from '../src/model.js';
import { suggestFor, applySuggestions, applyWithChanges, previewSuggestion, matchFixes } from '../src/suggest.js';

const analyse = (text) => {
  const model = buildModel(parseSource(text));
  return { model, suggestions: suggestFor(text, model) };
};
const applyAll = (text) => {
  const { model, suggestions } = analyse(text);
  return applySuggestions(text, suggestions, new Set(suggestions.map((s) => s.id)), model.lang);
};
const relatedIssues = (text) =>
  buildModel(parseSource(text)).issues.filter((i) => /not a variable|not a declared|History/.test(i.message));

describe('suggest.js: undeclared variables', () => {
  test('bare guard names that nothing sets become bools that start true', () => {
    // the pattern found in protocol diagrams: guards named after flags the diagram never sets
    const src = [
      '@startuml',
      '[*] --> IDLE',
      'state ACTIVE {',
      '  [*] --> ESTABLISHING',
      '  ESTABLISHING --> OPEN : handshake [HANDSHAKE_DONE]',
      '  OPEN --> CLOSING : close',
      '}',
      'IDLE --> ACTIVE : connect',
      'ACTIVE --> DRAINING : peer close [CONNECTION_CLOSE]',
      'CLOSING --> DRAINING : [CONNECTION_CLOSE]',
      'DRAINING --> [*]',
      '@enduml',
    ].join('\n');
    const { suggestions } = analyse(src);
    assert.deepEqual(suggestions.map((s) => s.decls[0]).sort(), [
      '@var CONNECTION_CLOSE: bool = true',
      '@var HANDSHAKE_DONE: bool = true',
    ]);
    const out = applyAll(src);
    assert.match(out, /@startuml\n' Added by the verifier:\n' @var HANDSHAKE_DONE: bool = true\n' @var CONNECTION_CLOSE: bool = true\n/);
    assert.equal(relatedIssues(out).length, 0);
    assert.equal(analyse(out).suggestions.length, 0, 'nothing left to suggest');
  });

  test('types: numbers, bools set in actions, and sets of values', () => {
    const src = [
      'stateDiagram-v2',
      '    [*] --> Idle',
      '    Idle --> Busy : go [count < 3 && !paused] / count++, mode = fast',
      '    Busy --> Idle : done [mode == slow] / paused = true',
    ].join('\n');
    const decls = Object.fromEntries(analyse(src).suggestions.map((s) => [s.id, s.decls[0]]));
    assert.equal(decls['var:count'], '@var count: 0..3');
    assert.equal(decls['var:paused'], '@var paused: bool');
    assert.equal(decls['var:mode'], '@var mode: {fast, slow}');
    assert.equal(relatedIssues(applyAll(src)).length, 0);
  });

  test('decimals are scaled to whole numbers in guards, actions and @ltl lines', () => {
    const src = [
      'Off -> On: "power [battery > 0.2]"',
      'On -> Off: "drain / battery -= 0.15"',
      '# @ltl charged: [] (battery <= 1.0)',
    ].join('\n');
    const out = applyAll(src);
    assert.match(out, /# @var battery: 0\.\.100 # scaled up by 100 so model checking properties can be run, as Promela does not support float/);
    assert.match(out, /\[battery > 20\]/);
    assert.match(out, /battery -= 15/);
    assert.match(out, /battery <= 100/);
    assert.equal(relatedIssues(out).length, 0);
  });

  test('prose guards, function calls and dotted names are left alone', () => {
    const src = [
      '@startuml',
      '[*] --> A',
      'A --> B : [Buffer Queued]',
      'B --> A : [after(10) and ready]',
      'A --> A : / x = event.value',
      '@enduml',
    ].join('\n');
    const ids = analyse(src).suggestions.map((s) => s.id).sort();
    assert.deepEqual(ids, ['var:ready', 'var:x']);
  });

  test('only the chosen suggestions are applied', () => {
    const src = 'stateDiagram-v2\n    [*] --> A\n    A --> B : [p]\n    B --> A : [q]\n';
    const { model, suggestions } = analyse(src);
    const out = applySuggestions(src, suggestions, new Set(['var:q']), model.lang);
    assert.match(out, /%% @var q: bool = true/);
    assert.doesNotMatch(out, /@var p/);
  });
});

describe('suggest.js: PlantUML shallow history', () => {
  const HIST = [
    '@startuml',
    '[*] --> Browsing',
    'state Checkout {',
    '  [*] --> Cart',
    '  Cart --> Payment : next',
    '}',
    'Browsing --> Checkout : start',
    'Checkout --> Paused : interrupted',
    'Paused --> Checkout[H] : resume',
    'Payment --> Done : paid',
    'Done --> [*]',
    '@enduml',
  ].join('\n');

  test('becomes a resume variable with one guarded transition per state', () => {
    const out = applyAll(HIST);
    assert.equal(out, [
      '@startuml',
      "' Added by the verifier:",
      "' @var last_Checkout: {cart, payment}",
      '[*] --> Browsing',
      'state Checkout {',
      '  [*] --> Cart',
      '  Cart --> Payment : next / last_Checkout = payment',
      '}',
      'Browsing --> Checkout : start / last_Checkout = cart',
      'Checkout --> Paused : interrupted',
      'Paused --> Cart : resume [last_Checkout == cart]',
      'Paused --> Payment : resume [last_Checkout == payment]',
      'Payment --> Done : paid',
      'Done --> [*]',
      '@enduml',
    ].join('\n'));
    assert.equal(relatedIssues(out).length, 0);
  });

  test('bare [H] inside the composite, and labels with guards and descriptive actions', () => {
    const src = [
      '@startuml',
      'state Active {',
      '  [*] --> A',
      '  A --> B : go / send ACK',
      '  Waiting --> [H] : back [ok]',
      '}',
      '[*] --> Active',
      'B --> Waiting : wait',
      '@enduml',
    ].join('\n');
    const { suggestions } = analyse(src);
    const hist = suggestions.find((s) => s.id === 'history:Active');
    assert.ok(hist, 'history suggestion offered');
    const out = applyAll(src);
    assert.match(out, /A --> B : go \/ last_Active = b, send ACK/);
    assert.match(out, /Waiting --> A : back \[\(ok\) && last_Active == a\]/);
    assert.match(out, /Waiting --> B : back \[\(ok\) && last_Active == b\]/);
  });

  test('the preview lists the changed lines', () => {
    const { model, suggestions } = analyse(HIST);
    const changes = previewSuggestion(HIST, suggestions[0], model.lang);
    assert.equal(changes[0].after, "' @var last_Checkout: {cart, payment}");
    assert.deepEqual(changes.slice(1).map((c) => c.line), [5, 7, 9]);
  });
});

describe('suggest.js: declared variables used with decimals', () => {
  test('the range, start value and every number used with it are scaled, with a note on the @var line', () => {
    const src = [
      '@startuml',
      "' @var temp: 35..42 = 37",
      '[*] --> Normal',
      'Normal --> Fever : rise [temp > 37.5]',
      'Fever --> Normal : cool [temp <= 37.25] / temp -= 0.5',
      "' @ltl ok: [] (temp < 41.5)",
      '@enduml',
    ].join('\n');
    const { model, suggestions } = analyse(src);
    assert.deepEqual(suggestions.map((s) => s.id), ['scale:temp']);
    const { byIssue } = matchFixes(model.issues, suggestions);
    assert.equal(byIssue.size, model.issues.length, 'every decimal warning offers the fix');
    const out = applyAll(src);
    assert.deepEqual(out.split('\n').slice(1, 6), [
      "' @var temp: 3500..4200 = 3700 ' scaled up by 100 so model checking properties can be run, as Promela does not support float (37.25 is written 3725)",
      '[*] --> Normal',
      'Normal --> Fever : rise [temp > 3750]',
      'Fever --> Normal : cool [temp <= 3725] / temp -= 50',
      "' @ltl ok: [] (temp < 4150)",
    ]);
    const after = buildModel(parseSource(out));
    assert.equal(after.issues.length, 0);
    assert.deepEqual(after.vars.map((v) => [v.name, v.lo, v.hi, v.init]), [['temp', 3500, 4200, 3700]]);
    assert.equal(analyse(out).suggestions.length, 0, 'nothing left to suggest');
  });

  test('a decimal range is scaled rather than declared again, and sums are scaled too', () => {
    const src = 'stateDiagram-v2\n    %% @var battery: 0.0..1.0 = 0.5\n    [*] --> Idle\n    Idle --> Run : go [battery > 0.2]\n    Run --> Idle : stop / battery = battery - 0.05\n';
    const { model, suggestions } = analyse(src);
    assert.deepEqual(suggestions.map((s) => s.id), ['scale:battery']);
    assert.ok(matchFixes(model.issues, suggestions).byIssue.has(model.issues.findIndex((i) => i.line === 2)), 'shown under the @var error');
    const out = applyAll(src);
    assert.match(out, /%% @var battery: 0\.\.100 = 50 %% scaled up by 100 /);
    assert.match(out, /\[battery > 20\]/);
    assert.match(out, /battery = battery - 5\n/);
    assert.equal(buildModel(parseSource(out)).issues.length, 0);
  });

  test('whole-number variables are left alone', () => {
    const src = '# @var n: 0..3\nA -> B: "go [n < 2] / n = n + 1"';
    assert.equal(analyse(src).suggestions.length, 0);
  });
});

describe('suggest.js: fixes applied one at a time', () => {
  const SRC = [
    '@startuml',
    '[*] --> Idle',
    'Idle --> Busy : go [count < 3 && !paused]',
    'Busy --> Idle : done / count++',
    'Busy --> Busy : tick [ready]',
    '@enduml',
  ].join('\n');

  test('each fix sits under the warning it clears', () => {
    const { model, suggestions } = analyse(SRC);
    const { byIssue, unmatched } = matchFixes(model.issues, suggestions);
    assert.equal(unmatched.length, 0);
    const at = (line) => model.issues.flatMap((i, k) => (i.line === line ? (byIssue.get(k) || []).map((s) => s.id) : [])).sort();
    assert.deepEqual(at(3), ['var:count', 'var:paused']);
    assert.deepEqual(at(4), ['var:count']);
    assert.deepEqual(at(5), ['var:ready']);
  });

  test('later fixes join the block the first one added, and report the changed lines', () => {
    let text = SRC;
    let changed;
    for (const id of ['var:ready', 'var:count']) {
      const { model, suggestions } = analyse(text);
      ({ text, changed } = applyWithChanges(text, suggestions, new Set([id]), model.lang));
    }
    assert.deepEqual(text.split('\n').slice(0, 4), [
      '@startuml',
      "' Added by the verifier:",
      "' @var ready: bool = true",
      "' @var count: 0..3",
    ]);
    assert.deepEqual(changed, [3], 'only the new @var line');
    assert.equal(text.match(/Added by the verifier/g).length, 1);
  });

  test('the block goes after a comment block at the top, with a blank line between', () => {
    const mmd = 'stateDiagram-v2\n    %% Door controller\n    %% @ltl safe: [] !Broken\n    [*] --> A\n    A --> B : [p]\n';
    const { model, suggestions } = analyse(mmd);
    const { text, changed } = applyWithChanges(mmd, suggestions, new Set(['var:p']), model.lang);
    assert.deepEqual(text.split('\n').slice(0, 7), [
      'stateDiagram-v2',
      '    %% Door controller',
      '    %% @ltl safe: [] !Broken',
      '',
      '    %% Added by the verifier:',
      '    %% @var p: bool = true',
      '    [*] --> A',
    ]);
    assert.deepEqual(changed, [3, 4, 5]);
    const d2 = '# Title\n# notes\n\nA -> B: "[q]"';
    assert.match(applyAll(d2), /^# Title\n# notes\n\n# Added by the verifier:\n# @var q: bool = true\n\nA -> B/);
  });

  test('history: the changed lines include every rewritten transition', () => {
    const src = '@startuml\nstate C {\n  [*] --> A\n  A --> B : next\n}\n[*] --> C\nC --> P : stop\nP --> C[H] : go\n@enduml';
    const { model, suggestions } = analyse(src);
    const { text, changed } = applyWithChanges(src, suggestions, new Set(['history:C']), model.lang);
    const lines = text.split('\n');
    assert.deepEqual(changed.map((k) => lines[k]), [
      "' Added by the verifier:",
      "' @var last_C: {a, b}",
      '  A --> B : next / last_C = b',
      'P --> A : go [last_C == a]',
      'P --> B : go [last_C == b]',
    ]);
    const { byIssue } = matchFixes(model.issues, suggestions);
    const k = model.issues.findIndex((i) => /^History states/.test(i.message));
    assert.deepEqual(byIssue.get(k).map((s) => s.id), ['history:C']);
  });
});

describe('model.js: partly valid action lists', () => {
  test('applies the assignments and reports the descriptive parts', () => {
    const m = buildModel(parseSource('stateDiagram-v2\n    %% @var n: 0..2\n    [*] --> A\n    A --> B : go / n = 1, send ACK\n'));
    const t = m.transitions.find((x) => x.dst.id === 'B');
    assert.equal(t.actions.length, 1);
    assert.match(m.issues.map((i) => i.message).join('\n'), /Part of the action .* is not applied: "send ACK" is not an assignment\. The other assignments are applied\./);
  });
});
