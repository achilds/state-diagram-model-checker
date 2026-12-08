import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSource } from '../src/source.js';
import {
  buildModel,
  parsePan,
  parseUnreached,
  parseTrail,
  walkTrace,
  leafStates,
  formatVars,
  tidyPanOutput,
} from '../src/model.js';
import { assertSpinAccepts, spinGenerate } from './helpers.js';

describe('model.js: Promela generation and Spin -a validation', () => {
  test('generates valid Promela for variables, guards, [else], actions, and LTL claims', async () => {
    const m = buildModel(parseSource(`
      # @var coins: 0..3
      # @var paid: bool
      # @var mode: {idle, vending}
      Idle -> Collecting: "coin [coins < 2] / coins++, mode = vending"
      Collecting -> Idle: "cancel / coins = 0, mode = idle"
      Collecting -> Paid: "[coins >= 2] / paid = true"
      Collecting -> Stay: "[else]"
      Stay -> Collecting
      # @initial: Idle
      # @final: Paid
      # @ltl paid_when_done: [] (Paid -> paid && coins >= 2)
    `));

    assert.equal(m.issues.length, 0);
    await assertSpinAccepts(m.promelaBase, 'safety model');
    await assertSpinAccepts(m.promelaWith(m.properties), 'LTL model');

    const elseTrans = m.transitions.find((t) => t.dst.id === 'Stay');
    assert.equal(elseTrans.isElse, true);
    assert.match(elseTrans.guard, /^!\(/);
  });

  test('switches state variable type from byte to short when > 250 states exist', async () => {
    const edges = Array.from({ length: 252 }, (_, i) => `S${i} -> S${i + 1}`).join('\n');
    const m = buildModel(parseSource(edges));
    assert.equal(m.states.length, 253);
    assert.match(m.promelaBase, /\bshort r0 = 0;/);
    await assertSpinAccepts(m.promelaBase, '253-state model');
  });

  test('pairs fork/join into parallel branch regions and warns on unpaired forks', async () => {
    const paired = buildModel(parseSource(`
      stateDiagram-v2
        state f <<fork>>
        state j <<join>>
        [*] --> f
        f --> A1
        f --> B1
        A1 --> j
        B1 --> j
        j --> Done
        Done --> [*]
        %% @ltl join_reaches_done: [] (j -> <> Done)
    `));
    assert.equal(paired.concurrent, true);
    assert.equal(paired.regions.length, 3);
    assert.equal(paired.issues.length, 0);
    await assertSpinAccepts(paired.promelaBase, 'paired fork/join safety');
    await assertSpinAccepts(paired.promelaWith(paired.properties), 'paired fork/join LTL');

    const unpaired = buildModel(parseSource(`
      stateDiagram-v2
        state f <<fork>>
        [*] --> f
        f --> A
        f --> B
        A --> [*]
        B --> [*]
    `));
    assert.equal(unpaired.concurrent, false);
    assert.ok(unpaired.issues.some((i) => /read as alternatives, not parallel/.test(i.message)));
  });

  test('a fork inside a composite stays parallel when the composite has its own exits', async () => {
    const m = buildModel(parseSource(`
      stateDiagram-v2
        [*] --> ESTABLISHED
        ESTABLISHED --> CLOSING : FIN
        state CLOSING {
          state C_FORK <<fork>>
          state C_JOIN <<join>>
          [*] --> C_FORK
          C_FORK --> C_ACK
          C_FORK --> C_WAIT
          C_ACK --> C_JOIN
          C_WAIT --> C_JOIN
          C_JOIN --> [*]
        }
        CLOSING --> TIME_WAIT
        CLOSING --> CLOSED : RST
        TIME_WAIT --> CLOSED : timeout
        CLOSED --> [*]
    `));
    assert.deepEqual(m.issues, []);
    assert.equal(m.concurrent, true);
    const out = m.transitions.filter((t) => t.src.id === 'C_FORK').map((t) => `${t.dst.id}:${t.label}:${t.completion}`).sort();
    // RST leaves the parallel branches from anywhere; TIME_WAIT once both finish
    assert.deepEqual(out, ['CLOSED:RST:false', 'TIME_WAIT::true']);
    assert.ok(!m.transitions.some((t) => t.label === 'RST' && t.src.id !== 'C_FORK'), 'no RST copies left on the branch states');
    await assertSpinAccepts(m.promelaBase, 'fork inside a composite with exits');
  });

  test('warns when [] covers only the left side of ->, which makes a property pass vacuously', () => {
    const m = buildModel(parseSource(`
      stateDiagram-v2
        [*] --> Payment
        Payment --> Done
        Done --> [*]
        %% @ltl loose: [] Payment -> <> Done
        %% @ltl fine: [] (Payment -> <> Done)
        %% @ltl also_fine: [] !(Payment && Done)
    `));
    const warns = m.issues.filter((i) => /passes without checking anything/.test(i.message));
    assert.equal(warns.length, 1);
    assert.match(warns[0].message, /Property "loose" reads as "\(\[\] Payment\) -> <> Done"/);
    assert.match(warns[0].message, /put the brackets around the whole implication: \[\] \(Payment -> <> Done\)$/);
    assert.equal(warns[0].line, 6);
  });

  test('rejects transitions crossing directly into or out of a concurrent region', () => {
    const m = buildModel(parseSource(`
      stateDiagram-v2
        [*] --> Outside
        state Par {
          [*] --> A1
          --
          [*] --> B1
        }
        Outside --> A1 : illegal_jump
    `));
    assert.ok(m.issues.some((i) => i.level === 'error' && /crosses into or out of a concurrent region/.test(i.message)));
  });

  test('parses pan output, unreached d_step moves, trail steps, and variable formatting', () => {
    const m = buildModel(parseSource(`
      # @var flag: bool
      # @var mode: {off, on}
      # @var count: 0..5
      A -> B: "/ flag = true, mode = on, count = 3"
      B -> C
      # @initial: A
      # @final: B
    `));

    assert.deepEqual(formatVars(m, [1, 1, 3]), [
      { name: 'flag', value: 'true' },
      { name: 'mode', value: 'on' },
      { name: 'count', value: 3 },
    ]);

    const rawPan = [
      'pan:1: assertion violated (r0==2) (at depth 4)',
      'pan: wrote model.pml1.trail',
      'Full statespace search for:',
      'State-vector 20 byte, depth reached 7, errors: 1',
      '       12 states, stored',
      '       19 transitions (= stored+matched)',
      'pan: elapsed time 0 seconds',
      'pan: rate 0 states/second',
    ].join('\n');

    const cleaned = tidyPanOutput(rawPan);
    assert.doesNotMatch(cleaned, /elapsed time|rate/);

    const info = parsePan(cleaned);
    assert.equal(info.errors, 1);
    assert.equal(info.statesStored, 12);
    assert.equal(info.transitions, 19);
    assert.equal(info.depth, 7);
    assert.equal(info.ran, true);
    assert.deepEqual(info.trails, ['model.pml1.trail']);

    const bToCMove = m.moves.find((mv) => mv.t?.dst.id === 'C');
    const unreached = parseUnreached(`model.pml:${bToCMove.line}, state 5, "D_STEP"`, m);
    assert.equal(unreached.has(bToCMove), true);

    const trailOut = [
      '  @M 0 0 0 0',
      '<<<<<START OF CYCLE>>>>>',
      '  @M 1 1 1 3',
      `spin: model.pml:${bToCMove.line}, Error: assertion violated`,
      'spin: text of failed assertion: assert((v_count>=0)&&(v_count<=5))',
    ].join('\n');
    const trail = parseTrail(trailOut, m);
    assert.equal(trail.cycleAt, 1);
    assert.equal(trail.assertLine, bToCMove.line);
    assert.equal(trail.assertText, 'assert((v_count>=0)&&(v_count<=5))');

    const walked = walkTrace(m, trail.steps);
    assert.deepEqual(leafStates(walked[1].active).map((s) => s.id), ['B']);
  });
});

describe('model.js: Promela generation bug regressions', () => {
  test('state named u/w/v/x in D2 does not shadow unquoted U/W/V/X LTL operators', async () => {
    const m = buildModel(parseSource(`
      a -> u -> b
      # @initial: a
      # @final: b
      # @ltl a_until_b: (a || u) U b
    `));
    assert.equal(m.properties[0].error, undefined);
    const res = await spinGenerate(m.promelaWith(m.properties));
    assert.equal(res.ok, true, res.out);
  });

  test('uppercase boolean/temporal keywords (AND, OR, NOT, TRUE, FALSE) work in LTL as in guards', () => {
    const m = buildModel(parseSource(`
      A -> B
      # @initial: A
      # @final: B
      # @ltl prop: [] (A -> NOT FALSE AND TRUE)
    `));
    assert.equal(m.properties[0].error, undefined);
  });

  test('enum value sharing a name with a state warns and preserves standalone state propositions', () => {
    const m = buildModel(parseSource(`
      # @var mode: {idle, busy}
      idle -> busy: "/ mode = busy"
      # @initial: idle
      # @final: busy
      # @ltl reaches_idle: <> idle
    `));
    assert.ok(m.issues.some((i) => i.level === 'warn' && /same name as a state/.test(i.message)));
    assert.match(m.properties[0].promela, /\br0\s*==/);
  });

  test('composite inner `--> [*] : [else]` is not disabled by an outer event exit on the composite', () => {
    const m = buildModel(parseSource(`
      stateDiagram-v2
        %% @var issues: 0..2
        [*] --> Review
        state Review {
          [*] --> Reading
          Reading --> Fixing : [issues > 0]
          Reading --> [*] : [else]
        }
        Review --> Published
        Review --> Cancelled : cancel
    `));
    const toPub = m.transitions.find((t) => t.dst.id === 'Published');
    assert.ok(toPub, 'expected transition to Published');
    assert.doesNotMatch(toPub.guard || '', /\|\|\s*\(1\)/, `guard is permanently false: ${toPub.guard}`);
  });

  test('composite outer `[else]` combined with guarded inner `--> [*] : [ready]` parses cleanly', () => {
    const m = buildModel(parseSource(`
      stateDiagram-v2
        %% @var x: 0..2
        %% @var ready: bool = true
        [*] --> Review
        state Review {
          [*] --> Reading
          Reading --> [*] : [ready]
        }
        Review --> A : [x > 0]
        Review --> B : [else]
    `));
    assert.deepEqual(m.issues, []);
  });

  test('top-level `State --> [*] : [guard]` enforces the guard before stopping', () => {
    const m = buildModel(parseSource(`
      stateDiagram-v2
        %% @var coins: 0..2
        [*] --> Collecting
        Collecting --> Collecting : coin [coins < 2] / coins++
        Collecting --> [*] : [coins >= 2]
    `));
    assert.ok(m.promelaBase.includes('v_coins >= 2'));
  });

  test('setting `@final` for a concurrent region state does not wipe top-level `--> [*]` finals', () => {
    const m = buildModel(parseSource(`
      stateDiagram-v2
        [*] --> Par
        state Par {
          [*] --> A1
          A1 --> A2
          --
          [*] --> B1
          B1 --> [*]
        }
        Par --> Done
        Done --> [*]
        %% @final: A2
    `));
    assert.ok(
      m.regions[0].final.some((s) => s.id === 'Done'),
      'Expected top-level Done --> [*] to remain final when @final only specifies region state A2',
    );
  });

  test('D2 `@concurrent` with a single-state region without internal edges still enters the composite', () => {
    const m = buildModel(parseSource(`
      # @concurrent: Car
      Car: {
        Door: { Closed -> Open }
        Lights: { On }
      }
      Off -> Car
      # @initial: Off
    `));
    const offToCarMoves = m.moves.filter((mv) => mv.t?.src.id === 'Off' && mv.t?.dst.id === 'Car');
    assert.ok(offToCarMoves.length > 0, 'Expected at least one Promela move for Off -> Car');
  });
});
