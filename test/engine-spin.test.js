import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSource } from '../src/source.js';
import { buildModel, walkTrace, leafStates } from '../src/model.js';
import { verify } from '../src/engine.js';
import { EXAMPLES } from '../src/examples.js';
import { createWasmDeps } from './helpers.js';

async function runVerify(source) {
  const deps = await createWasmDeps();
  const model = buildModel(parseSource(source));
  const checks = new Map();
  const logs = [];
  await verify(model, deps, (ev) => {
    if (ev.type === 'check') checks.set(ev.check.id, ev.check);
    if (ev.type === 'log') logs.push(ev);
  });
  return { model, checks, logs };
}

describe('engine.js: end-to-end Spin + Clang wasm verification', () => {
  test('verifies Traffic Light example with all safety and LTL checks passing', async () => {
    const src = await EXAMPLES.find((e) => e.name.startsWith('Traffic light')).load();
    const { checks } = await runVerify(src);
    assert.equal(checks.get('reach').status, 'pass');
    assert.equal(checks.get('deadlock').status, 'pass');
    for (const id of ['ltl:p1', 'ltl:p2', 'ltl:p3', 'ltl:p4']) {
      assert.equal(checks.get(id).status, 'pass', `expected ${id} to pass`);
    }
  });

  test('detects unreachable states, deadlocks, and LTL counterexamples in Order Workflow', async () => {
    const src = await EXAMPLES.find((e) => e.name.startsWith('Order workflow')).load();
    const { model, checks } = await runVerify(src);

    const reach = checks.get('reach');
    assert.equal(reach.status, 'warn');
    assert.deepEqual(
      reach.unreachable.map((n) => model.states[n - 1].id),
      ['Fraud_Review'],
    );

    const deadlock = checks.get('deadlock');
    assert.equal(deadlock.status, 'fail');
    assert.equal(deadlock.traces.length, 1);
    const walked = walkTrace(model, deadlock.traces[0].steps);
    assert.deepEqual(leafStates(walked[walked.length - 1].active).map((s) => s.id), ['Backordered']);

    assert.equal(checks.get('ltl:p1').status, 'fail'); // paid_orders_ship
    assert.equal(checks.get('ltl:p2').status, 'pass'); // pay_before_packing
    assert.equal(checks.get('ltl:p3').status, 'pass'); // no_refund_after_delivery
    assert.equal(checks.get('ltl:p4').status, 'fail'); // always_completes
  });

  test('detects positive @var range violations and marks LTL undecided when range fails first', async () => {
    const { checks } = await runVerify(`
      # @var x: 0..2 = 2
      Idle -> Overflow: "/ x++"
      Overflow -> Idle: "/ x = 0"
      # @initial: Idle
      # @ltl always_bounded: [] (x <= 2)
    `);

    const range = checks.get('range');
    assert.equal(range.status, 'fail');
    assert.equal(range.traces[0].title, 'x = 3, outside 0..2');

    const ltl = checks.get('ltl:p1');
    assert.equal(ltl.status, 'error');
    assert.match(ltl.summary, /leaves its declared range first/);
  });

  test('finds concurrent interleaving bug in Car example and passes when fixed', async () => {
    const buggy = await EXAMPLES.find((e) => e.name.startsWith('Car')).load();
    const { checks: buggyChecks } = await runVerify(buggy);
    assert.equal(buggyChecks.get('deadlock').status, 'pass');
    assert.equal(buggyChecks.get('ltl:p1').status, 'pass'); // parked_means_stopped
    assert.equal(buggyChecks.get('ltl:p2').status, 'fail'); // cannot_be_moving_with_zero_speed
    assert.equal(buggyChecks.get('ltl:p3').status, 'fail'); // can_open_door_while_moving

    const fixed = buggy
      .replace('Closed --> Open : open', 'Closed --> Open : open [speed == 0]')
      .replace('Moving --> Moving : coast [speed > 0] / speed--', 'Moving --> Moving : coast [speed > 1] / speed--');
    const { checks: fixedChecks } = await runVerify(fixed);
    assert.equal(fixedChecks.get('ltl:p1').status, 'pass');
    assert.equal(fixedChecks.get('ltl:p2').status, 'pass');
    assert.equal(fixedChecks.get('ltl:p3').status, 'pass');
  });

  test('isolates invalid LTL formulas as errors while still verifying valid LTL formulas', async () => {
    const { checks } = await runVerify(`
      A -> B
      # @initial: A
      # @final: B
      # @ltl bad_syntax: [] (A -> )
      # @ltl good_prop: <> B
    `);
    assert.equal(checks.get('ltl:p1').status, 'error');
    assert.equal(checks.get('ltl:p2').status, 'pass');
  });
});

describe('engine.js & model.js: end-to-end Spin bug regressions', () => {
  test('LTL state invariants hold at step 0 without failing on uninitialized r0 == 0', async () => {
    const { checks } = await runVerify(`
      Idle -> Busy
      Busy -> Idle
      # @initial: Idle
      # @ltl always_in_a_state: [] (Idle || Busy)
      # @ltl idle_until_busy: Idle U Busy
    `);
    assert.equal(checks.get('ltl:p1').status, 'pass');
    assert.equal(checks.get('ltl:p2').status, 'pass');
  });

  test('negative @var range violation identifies variable name and does not falsely fail valid LTL invariants', async () => {
    const { checks } = await runVerify(`
      # @var temp: -2..2 = -2
      Idle -> Cold: "/ temp--"
      Cold -> Idle: "/ temp = 0"
      # @initial: Idle
      # @ltl cold_is_negative: [] (Cold -> temp < 0)
    `);
    assert.equal(checks.get('range').traces[0].title, 'temp = -3, outside -2..2');
    assert.equal(checks.get('ltl:p1').status, 'error');
    assert.match(checks.get('ltl:p1').summary, /leaves its declared range first/);
  });

  test('assigning non-zero integer > 1 to a bool @var does not silently wrap to false via 1-bit truncation', async () => {
    const { checks } = await runVerify(`
      # @var flag: bool
      # @var n: 0..2 = 2
      Idle -> Done: "/ flag = n"
      # @initial: Idle
      # @final: Done
      # @ltl flag_is_truthy: [] (Done -> flag)
    `);
    assert.equal(checks.get('ltl:p1').status, 'pass');
  });

  test('fork/join with `join_state --> [*]` terminates cleanly without false deadlock or unreachable join', async () => {
    const { checks } = await runVerify(`
      stateDiagram-v2
        state fork_state <<fork>>
        state join_state <<join>>
        [*] --> fork_state
        fork_state --> TaskA
        fork_state --> TaskB
        TaskA --> join_state
        TaskB --> join_state
        join_state --> [*]
    `);
    assert.equal(checks.get('reach').status, 'pass');
    assert.equal(checks.get('deadlock').status, 'pass');
  });

  test('concurrent composite `Driving --> [*]` waits for regions and does not mask region deadlocks', async () => {
    const { checks } = await runVerify(`
      stateDiagram-v2
        [*] --> Driving
        state Driving {
          [*] --> Closed
          Closed --> Stuck
          --
          [*] --> Stopped
        }
        Driving --> [*]
    `);
    assert.equal(checks.get('deadlock').status, 'fail');
  });
});
