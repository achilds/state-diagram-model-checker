// Formal-verification soundness and correctness audit test suite.
//
// Part A verifies core soundness properties (independent explicit-state oracle
// differential testing, cross-language D2/Mermaid/PlantUML equivalence, LTL
// algebraic laws & finite/deadlock stuttering semantics, concurrent
// interleaving / fork-join semantics, and step-by-step counterexample trace
// validation).
//
// Part B tests strict formal soundness and semantic correctness regressions
// (unparenthesized LTL comparisons, -c50 isolation, factorized >64 concurrent
// initial states, incomplete/depth-exceeded search status, out-of-range
// reachability isolation, bare enum values, 32-bit overflow checks, rangeVar
// attribution, `m_stopped` symbol safety, and statechart/parser faithfulness).

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSource } from '../src/source.js';
import { buildModel, walkTrace, leafStates } from '../src/model.js';
import { verify } from '../src/engine.js';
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

// ---------------------------------------------------------------------------
// Independent explicit-state reference oracle (ground truth for small models)
//
// Evaluates a finite state machine (states, transitions with JS guard/action
// functions, variables with declared bounds, initial/final sets) directly by
// BFS and Tarjan SCC analysis — completely independent of Promela and Spin.
// ---------------------------------------------------------------------------

function exploreReference({ states, initial, final = [], vars = {}, bounds = {}, transitions }) {
  const finalSet = new Set(final);
  const encode = (st, env) => st + '|' + Object.keys(vars).sort().map((k) => `${k}=${env[k]}`).join(',');

  const visited = new Map(); // key -> { st, env, out: [key], deadlocked, outOfRange }
  const queue = [];
  const reachedStates = new Set();
  const firedTransitions = new Set();
  const deadlocks = new Set();
  const rangeViolations = new Set();

  for (const initSt of initial) {
    const env = { ...vars };
    const k = encode(initSt, env);
    if (!visited.has(k)) {
      visited.set(k, { st: initSt, env, out: [], deadlocked: false });
      queue.push(k);
    }
  }

  while (queue.length) {
    const key = queue.shift();
    const node = visited.get(key);
    reachedStates.add(node.st);

    let anyEnabled = false;
    for (let ti = 0; ti < transitions.length; ti++) {
      const tr = transitions[ti];
      if (tr.src !== node.st) continue;
      if (tr.guard && !tr.guard(node.env)) continue;
      anyEnabled = true;
      firedTransitions.add(ti);

      const nextEnv = { ...node.env };
      if (tr.action) tr.action(nextEnv);

      for (const [vn, [lo, hi]] of Object.entries(bounds)) {
        if (nextEnv[vn] < lo || nextEnv[vn] > hi) {
          rangeViolations.add(vn);
        }
      }

      const nk = encode(tr.dst, nextEnv);
      node.out.push(nk);
      if (!visited.has(nk)) {
        visited.set(nk, { st: tr.dst, env: nextEnv, out: [], deadlocked: false });
        queue.push(nk);
      }
    }

    if (!anyEnabled && !finalSet.has(node.st)) {
      node.deadlocked = true;
      deadlocks.add(node.st);
    }
  }

  // Model semantics: in final states or deadlocks, executions can stutter forever.
  const canStutter = (node) => finalSet.has(node.st) || node.out.length === 0;

  // Check [] P: holds iff every reachable state satisfies P.
  const checkAlways = (pred) => {
    for (const node of visited.values()) {
      if (!pred(node.st, node.env)) return false;
    }
    return true;
  };

  // Check <> Q from a set of starting keys: holds iff NO infinite path
  // (cycle or stuttering state) avoids Q forever.
  const checkEventuallyFrom = (startKeys, predQ) => {
    // Subgraph restricted to states where !Q holds.
    const avoid = new Set();
    const q = [];
    for (const sk of startKeys) {
      const n = visited.get(sk);
      if (n && !predQ(n.st, n.env) && !avoid.has(sk)) {
        avoid.add(sk);
        q.push(sk);
      }
    }
    while (q.length) {
      const k = q.shift();
      const n = visited.get(k);
      if (canStutter(n)) return false; // stutters forever while !Q
      for (const nk of n.out) {
        const nn = visited.get(nk);
        if (!predQ(nn.st, nn.env) && !avoid.has(nk)) {
          avoid.add(nk);
          q.push(nk);
        }
      }
    }
    // Check if the !Q subgraph has any directed cycle (Tarjan / 3-color DFS).
    const color = new Map(); // 0=unvisited, 1=on-stack, 2=done
    const hasCycle = (k) => {
      color.set(k, 1);
      for (const nk of visited.get(k).out) {
        if (!avoid.has(nk)) continue;
        const c = color.get(nk) || 0;
        if (c === 1) return true;
        if (c === 0 && hasCycle(nk)) return true;
      }
      color.set(k, 2);
      return false;
    };
    for (const k of avoid) {
      if (!color.get(k) && hasCycle(k)) return false;
    }
    return true;
  };

  // Check [] (P -> <> Q): for every reachable state satisfying P, <> Q holds.
  const checkResponse = (predP, predQ) => {
    const starts = [];
    for (const [k, n] of visited) {
      if (predP(n.st, n.env)) starts.push(k);
    }
    return checkEventuallyFrom(starts, predQ);
  };

  const unreachable = states.filter((s) => !reachedStates.has(s));
  const deadTransitions = transitions
    .map((tr, i) => ({ tr, i }))
    .filter(({ tr, i }) => reachedStates.has(tr.src) && !firedTransitions.has(i))
    .map(({ i }) => i);

  return {
    visited,
    unreachable,
    deadTransitions,
    deadlocks: [...deadlocks],
    rangeViolations: [...rangeViolations],
    checkAlways,
    checkEventually: (predQ) => checkEventuallyFrom(initial.map((s) => encode(s, vars)), predQ),
    checkResponse,
  };
}

// ---------------------------------------------------------------------------
// Independent counterexample trace validator
// ---------------------------------------------------------------------------

function assertValidCounterexampleTrace(model, trace) {
  assert.ok(trace.steps.length > 0, 'counterexample trace must contain at least one step');
  const walked = walkTrace(model, trace.steps);

  // Step 0 must be an initialization move (t === null) entering a valid root initial state.
  const firstMove = model.moves[trace.steps[0].move];
  assert.equal(firstMove.t, null, 'step 0 must be an initial-state move');
  const rootInitIds = new Set(model.regions[0].initial.map((s) => s.id));
  assert.ok(
    firstMove.sets.some((s) => s.region === model.regions[0] && rootInitIds.has(s.id)),
    'step 0 must enter a declared/implicit root initial state',
  );

  // Every subsequent step must fire a transition whose source state was active before the step.
  for (let i = 1; i < walked.length; i++) {
    const prevActive = new Set(walked[i - 1].active.map((s) => s.n));
    const step = walked[i];
    assert.ok(step.t !== null, `step ${i} must correspond to a diagram transition`);
    assert.ok(
      prevActive.has(step.t.src.n),
      `step ${i} fired ${step.t.src.id} -> ${step.t.dst.id}, but ${step.t.src.id} was not active`,
    );
    assert.ok(
      step.active.some((s) => s.n === step.t.dst.n),
      `step ${i} must leave destination ${step.t.dst.id} active`,
    );
  }

  // If a lasso cycle is reported, the active state + variable valuation at the
  // end of the cycle must have a legal transition back to cycleAt (or match the loop state).
  if (trace.cycleAt !== null) {
    assert.ok(trace.cycleAt >= 0 && trace.cycleAt < walked.length, 'cycleAt must be within trace bounds');
    const cycleStart = walked[trace.cycleAt];
    const last = walked[walked.length - 1];
    // Spin prints START OF CYCLE right before the first step inside the cycle,
    // and replays the cycle closing back to the pre-cycleAt configuration.
    if (trace.cycleAt > 0) {
      const preCycle = walked[trace.cycleAt - 1];
      const sameStates =
        preCycle.active.map((s) => s.n).sort().join(',') ===
        last.active.map((s) => s.n).sort().join(',');
      const sameVars = JSON.stringify(preCycle.vals) === JSON.stringify(last.vals);
      assert.ok(
        sameStates && sameVars,
        `lasso cycle end (${last.active.map((s) => s.id)} / ${last.vals}) must return to pre-cycle state (${preCycle.active.map((s) => s.id)} / ${preCycle.vals})`,
      );
    } else {
      assert.ok(cycleStart, 'valid cycle start');
    }
  }
  return walked;
}

// ===========================================================================
// PART A: Core Soundness & Correctness Verification (should PASS)
// ===========================================================================

describe('Part A1: Differential testing against independent explicit-state oracle', () => {
  test('bounded vending machine agrees with independent oracle on reachability, deadlocks, ranges, and LTL', async () => {
    const diagram = `
      stateDiagram-v2
        %% @var coins: 0..2 = 0
        %% @var stock: 0..2 = 2
        [*] --> Idle
        Idle --> Idle : coin [coins < 2] / coins++
        Idle --> Idle : refund [coins > 0] / coins = 0
        Idle --> Vending : vend [coins == 2 && stock > 0] / coins = 0, stock--
        Vending --> Idle : done
        Idle --> Empty : [stock == 0 && coins == 0]
        Empty --> [*]
        %% @ltl no_vend_without_pay: !Vending W (coins == 2)
        %% @ltl vend_always_returns: [] (Vending -> <> Idle)
        %% @ltl eventually_empty: <> Empty
        %% @ltl stock_bounded: [] (stock >= 0 && stock <= 2)
    `;

    const oracle = exploreReference({
      states: ['Idle', 'Vending', 'Empty'],
      initial: ['Idle'],
      final: ['Empty'],
      vars: { coins: 0, stock: 2 },
      bounds: { coins: [0, 2], stock: [0, 2] },
      transitions: [
        { src: 'Idle', dst: 'Idle', guard: (e) => e.coins < 2, action: (e) => { e.coins++; } },
        { src: 'Idle', dst: 'Idle', guard: (e) => e.coins > 0, action: (e) => { e.coins = 0; } },
        { src: 'Idle', dst: 'Vending', guard: (e) => e.coins === 2 && e.stock > 0, action: (e) => { e.coins = 0; e.stock--; } },
        { src: 'Vending', dst: 'Idle' },
        { src: 'Idle', dst: 'Empty', guard: (e) => e.stock === 0 && e.coins === 0 },
      ],
    });

    const { model, checks } = await runVerify(diagram);

    assert.equal(checks.get('reach').status === 'pass', oracle.unreachable.length === 0 && oracle.deadTransitions.length === 0);
    assert.equal(checks.get('deadlock').status === 'pass', oracle.deadlocks.length === 0);
    assert.equal(checks.get('range').status === 'pass', oracle.rangeViolations.length === 0);

    // vend_always_returns: [] (Vending -> <> Idle)
    assert.equal(
      checks.get('ltl:p2').status === 'pass',
      oracle.checkResponse((s) => s === 'Vending', (s) => s === 'Idle'),
    );
    // eventually_empty: <> Empty (false without fairness because Idle can coin/refund forever)
    assert.equal(
      checks.get('ltl:p3').status === 'pass',
      oracle.checkEventually((s) => s === 'Empty'),
    );
    assert.equal(checks.get('ltl:p3').status, 'fail');
    assertValidCounterexampleTrace(model, checks.get('ltl:p3').traces[0]);

    // stock_bounded: [] (stock >= 0 && stock <= 2)
    assert.equal(
      checks.get('ltl:p4').status === 'pass',
      oracle.checkAlways((_, e) => e.stock >= 0 && e.stock <= 2),
    );
  });

  test('state machine with conditional deadlock and dead guard agrees with independent oracle', async () => {
    const diagram = `
      # @var x: 0..3 = 0
      Init -> Try: "/ x = 1"
      Try -> Try: "[x < 2] / x++"
      Try -> Ok: "[x == 1]"
      Try -> Never: "[x == 3]"
      # @initial: Init
      # @final: Ok
      # @ltl never_in_never: [] !Never
      # @ltl always_reaches_ok: <> Ok
    `;

    const oracle = exploreReference({
      states: ['Init', 'Try', 'Ok', 'Never'],
      initial: ['Init'],
      final: ['Ok'],
      vars: { x: 0 },
      bounds: { x: [0, 3] },
      transitions: [
        { src: 'Init', dst: 'Try', action: (e) => { e.x = 1; } },
        { src: 'Try', dst: 'Try', guard: (e) => e.x < 2, action: (e) => { e.x++; } },
        { src: 'Try', dst: 'Ok', guard: (e) => e.x === 1 },
        { src: 'Try', dst: 'Never', guard: (e) => e.x === 3 },
      ],
    });

    const { model, checks } = await runVerify(diagram);

    // Oracle finds Never unreachable, Try deadlocks when x == 2
    assert.deepEqual(oracle.unreachable, ['Never']);
    assert.deepEqual(oracle.deadlocks, ['Try']);
    assert.equal(oracle.checkAlways((s) => s !== 'Never'), true);
    assert.equal(oracle.checkEventually((s) => s === 'Ok'), false);

    assert.equal(checks.get('reach').status, 'warn');
    assert.deepEqual(checks.get('reach').unreachable.map((n) => model.states[n - 1].id), ['Never']);
    assert.equal(checks.get('deadlock').status, 'fail');
    const dlWalked = assertValidCounterexampleTrace(model, checks.get('deadlock').traces[0]);
    assert.deepEqual(leafStates(dlWalked[dlWalked.length - 1].active).map((s) => s.id), ['Try']);
    assert.deepEqual(dlWalked[dlWalked.length - 1].vals, [2]);
    assert.equal(checks.get('ltl:p1').status, 'pass');
    assert.equal(checks.get('ltl:p2').status, 'fail');
    assertValidCounterexampleTrace(model, checks.get('ltl:p2').traces[0]);
  });
});

describe('Part A2: Cross-language semantic equivalence (D2 ≡ Mermaid ≡ PlantUML)', () => {
  test('identical protocol modeled in D2, Mermaid, and PlantUML yields identical verdicts', async () => {
    const d2 = `
      # @var tries: 0..2 = 0
      Idle -> Auth: "login"
      Auth -> Auth: "retry [tries < 2] / tries++"
      Auth -> Active: "ok [tries < 2]"
      Auth -> Locked: "[else]"
      Active -> Idle: "logout / tries = 0"
      # @initial: Idle
      # @final: Idle, Locked
      # @ltl locked_only_after_retries: [] (Locked -> tries == 2)
      # @ltl auth_resolves: [] (Auth -> <> (Active || Locked))
      # @ltl never_locked: [] !Locked
    `;

    const mermaid = `
      stateDiagram-v2
        %% @var tries: 0..2 = 0
        [*] --> Idle
        Idle --> Auth : login
        Auth --> Auth : retry [tries < 2] / tries++
        Auth --> Active : ok [tries < 2]
        Auth --> Locked : [else]
        Active --> Idle : logout / tries = 0
        Idle --> [*]
        Locked --> [*]
        %% @ltl locked_only_after_retries: [] (Locked -> tries == 2)
        %% @ltl auth_resolves: [] (Auth -> <> (Active || Locked))
        %% @ltl never_locked: [] !Locked
    `;

    const plantuml = `
      @startuml
      ' @var tries: 0..2 = 0
      [*] --> Idle
      Idle --> Auth : login
      Auth --> Auth : retry [tries < 2] / tries++
      Auth --> Active : ok [tries < 2]
      Auth --> Locked : [else]
      Active --> Idle : logout / tries = 0
      Idle --> [*]
      Locked --> [*]
      ' @ltl locked_only_after_retries: [] (Locked -> tries == 2)
      ' @ltl auth_resolves: [] (Auth -> <> (Active || Locked))
      ' @ltl never_locked: [] !Locked
      @enduml
    `;

    const [rD2, rMmd, rPuml] = await Promise.all([runVerify(d2), runVerify(mermaid), runVerify(plantuml)]);
    const summary = (r) => ({
      reach: r.checks.get('reach').status,
      deadlock: r.checks.get('deadlock').status,
      range: r.checks.get('range').status,
      p1: r.checks.get('ltl:p1').status,
      p2: r.checks.get('ltl:p2').status,
      p3: r.checks.get('ltl:p3').status,
    });

    const expected = { reach: 'pass', deadlock: 'pass', range: 'pass', p1: 'pass', p2: 'pass', p3: 'fail' };
    assert.deepEqual(summary(rD2), expected);
    assert.deepEqual(summary(rMmd), expected);
    assert.deepEqual(summary(rPuml), expected);
  });
});

describe('Part A3: LTL temporal axioms, duality, non-fairness, and deadlock/stuttering semantics', () => {
  test('verifies U vs W vs V duality and non-fairness loop counterexamples', async () => {
    const { model, checks } = await runVerify(`
      A -> A
      A -> B
      B -> B
      # @initial: A
      # @ltl strong_until_fails: A U B
      # @ltl weak_until_passes: A W B
      # @ltl weak_until_equiv: ([] A) || (A U B)
      # @ltl release_false: B V A
      # @ltl release_dual_false: !((!B) U (!A))
      # @ltl release_true: B V (A || B)
      # @ltl release_dual_true: !((!B) U (!(A || B)))
    `);

    assert.equal(checks.get('ltl:p1').status, 'fail');
    assertValidCounterexampleTrace(model, checks.get('ltl:p1').traces[0]);
    assert.equal(checks.get('ltl:p2').status, 'pass');
    assert.equal(checks.get('ltl:p3').status, 'pass');
    assert.equal(checks.get('ltl:p4').status, 'fail');
    assert.equal(checks.get('ltl:p5').status, 'fail');
    assert.equal(checks.get('ltl:p6').status, 'pass');
    assert.equal(checks.get('ltl:p7').status, 'pass');
  });

  test('evaluates safety and liveness LTL accurately on finite / deadlocking runs', async () => {
    const { model, checks } = await runVerify(`
      A -> B
      B -> C
      # @initial: A
      # @ltl reaches_C: <> C
      # @ltl never_C: [] !C
      # @ltl A_until_C: A U C
      # @ltl C_returns_to_A: [] (C -> <> A)
      # @ltl A_until_B_then_C: A U (B && <> C)
    `);

    assert.equal(checks.get('deadlock').status, 'fail');
    assert.equal(checks.get('ltl:p1').status, 'pass');
    assert.equal(checks.get('ltl:p2').status, 'fail');
    assertValidCounterexampleTrace(model, checks.get('ltl:p2').traces[0]);
    assert.equal(checks.get('ltl:p3').status, 'fail');
    assert.equal(checks.get('ltl:p4').status, 'fail');
    assert.equal(checks.get('ltl:p5').status, 'pass');
  });

  test('multi-claim LTL verification replays the correct never claim trail for each failing property', async () => {
    const { model, checks } = await runVerify(`
      A -> B
      B -> C
      C -> B
      # @initial: A
      # @ltl p1_passes: [] (A || B || C)
      # @ltl p2_safety_fail: [] !C
      # @ltl p3_liveness_fail: [] (B -> <> A)
    `);

    assert.equal(checks.get('ltl:p1').status, 'pass');
    assert.equal(checks.get('ltl:p2').status, 'fail');
    assert.equal(checks.get('ltl:p3').status, 'fail');

    const w2 = assertValidCounterexampleTrace(model, checks.get('ltl:p2').traces[0]);
    assert.equal(leafStates(w2[w2.length - 1].active)[0].id, 'C');

    const t3 = checks.get('ltl:p3').traces[0];
    assert.notEqual(t3.cycleAt, null, 'liveness failure must identify acceptance cycle');
    assertValidCounterexampleTrace(model, t3);
  });
});

describe('Part A4: Concurrency interleaving, mutual exclusion, and fork/join barrier soundness', () => {
  test('explores all interleavings in orthogonal regions to catch order-dependent deadlocks and races', async () => {
    // Region 1 sets x=1 then waits for x==2; Region 2 sets x=2.
    // Interleaving A0->A1(x=1), B0->B1(x=2), A1->A2 succeeds (reaches Done).
    // Interleaving B0->B1(x=2), A0->A1(x=1) deadlocks in A1+B1 (x stays 1 forever).
    const { model, checks } = await runVerify(`
      stateDiagram-v2
        %% @var x: 0..2 = 0
        [*] --> Par
        state Par {
          [*] --> A0
          A0 --> A1 : / x = 1
          A1 --> A2 : [x == 2]
          A2 --> [*]
          --
          [*] --> B0
          B0 --> B1 : / x = 2
          B1 --> [*]
        }
        Par --> Done
        Done --> [*]
        %% @ltl done_is_reachable_negated: [] !Done
        %% @ltl always_reaches_done: <> Done
    `);

    assert.equal(checks.get('reach').status, 'pass');
    assert.equal(checks.get('deadlock').status, 'fail');
    const dlWalked = assertValidCounterexampleTrace(model, checks.get('deadlock').traces[0]);
    assert.deepEqual(leafStates(dlWalked[dlWalked.length - 1].active).map((s) => s.id).sort(), ['A1', 'B1']);
    assert.deepEqual(dlWalked[dlWalked.length - 1].vals, [1]);

    assert.equal(checks.get('ltl:p1').status, 'fail'); // Done IS reachable on the winning interleaving
    assert.equal(checks.get('ltl:p2').status, 'fail'); // Done is NOT guaranteed on the losing interleaving
  });

  test('fork/join enforces barrier synchronization: post-join state cannot occur until all branches complete', async () => {
    const { checks } = await runVerify(`
      stateDiagram-v2
        %% @var a_done: bool
        %% @var b_done: bool
        state f <<fork>>
        state j <<join>>
        [*] --> f
        f --> A1
        f --> B1
        A1 --> j : / a_done = true
        B1 --> j : / b_done = true
        j --> Merged
        Merged --> [*]
        %% @ltl barrier_holds: [] (Merged -> (a_done && b_done))
        %% @ltl never_merged_early: !Merged W (a_done && b_done)
        %% @ltl reaches_merged: <> Merged
    `);

    assert.equal(checks.get('reach').status, 'pass');
    assert.equal(checks.get('deadlock').status, 'pass');
    assert.equal(checks.get('ltl:p1').status, 'pass');
    assert.equal(checks.get('ltl:p2').status, 'pass');
    assert.equal(checks.get('ltl:p3').status, 'pass');
  });
});

// ===========================================================================
// PART B: Soundness & Correctness Regression Tests
// ===========================================================================

describe('Part B1: Critical soundness bugs (false PASSes and silent truncation)', () => {
  test('SOUNDNESS: unparenthesized LTL comparisons ([] x != 0, <> x > 0) must not falsely pass when x is always 0', async () => {
    // Spin's spin.y gives [] and <> %prec NEG (tighter than !=, >, <), causing
    // `[] v_x != 0` to silently parse as `(333 != 0)` (true!) and `<> v_x > 0`
    // as `(334 > 0)` (true!) using Spin's internal Yacc token numbers.
    const { checks } = await runVerify(`
      # @var x: 0..5 = 0
      A -> B: "/ x = 0"
      # @initial: A
      # @final: B
      # @ltl always_nonzero: [] x != 0
      # @ltl eventually_pos: <> x > 0
    `);

    assert.notEqual(
      checks.get('ltl:p1').status,
      'pass',
      '[] x != 0 must NOT pass when x is always 0 (must either fail or be rejected as syntax error)',
    );
    assert.notEqual(
      checks.get('ltl:p2').status,
      'pass',
      '<> x > 0 must NOT pass when x is always 0 (must either fail or be rejected as syntax error)',
    );
  });

  test('SOUNDNESS: -c50 trail limit on range violations must not cause a real deadlock to report PASS', async () => {
    // 55 distinct in-range valuations (c = 0..54) each trigger a range violation
    // (exceeding -c50) before Spin explores Start -> Stuck. Separating deadlock
    // (-A) and range (-E) passes ensures Stuck is still detected as a deadlock.
    const { checks } = await runVerify(`
      # @var x: 0..2 = 0
      # @var c: 0..60 = 0
      Start -> Count
      Count -> Count: "[c < 55] / c++"
      Count -> Over: "/ x = 3"
      Start -> Stuck
      # @initial: Start
      # @final: Count, Over
    `);

    assert.equal(checks.get('range').status, 'fail');
    assert.equal(checks.get('deadlock').status, 'fail', 'real deadlock in Stuck must fail even when >50 range errors occur');
  });

  test('SOUNDNESS: -c50 trail limit on deadlocks must not cause a real range violation to report PASS', async () => {
    // 55 deadlocks (Dead with c=0..54) occur before Spin explores Start -> Bad (/ x = 2).
    const { checks } = await runVerify(`
      # @var c: 0..60 = 0
      # @var x: 0..1 = 0
      Start -> Count
      Count -> Count: "[c < 55] / c++"
      Count -> Dead
      Start -> Bad: "/ x = 2"
      # @initial: Start
      # @final: Bad
    `);

    assert.equal(checks.get('deadlock').status, 'fail');
    assert.notEqual(
      checks.get('range').status,
      'pass',
      'real range violation (x = 2 outside 0..1) must NOT be reported as pass when >50 deadlocks occur first',
    );
  });

  test('SOUNDNESS: concurrent initial-state explosion (>64 combinations) must not silently drop states and falsely pass', async () => {
    // 7 regions x 2 initial states = 128 initial combinations.
    // MAX_VARIANTS = 64 silently drops combinations 65..128 (all with A1),
    // missing both the deadlock and the LTL violation at (A1..G1).
    const { model, checks } = await runVerify(`
      stateDiagram-v2
        [*] --> Par
        state Par {
          [*] --> A0
          [*] --> A1
          A0 --> A0 : tick
          --
          [*] --> B0
          [*] --> B1
          --
          [*] --> C0
          [*] --> C1
          --
          [*] --> D0
          [*] --> D1
          --
          [*] --> E0
          [*] --> E1
          --
          [*] --> F0
          [*] --> F1
          --
          [*] --> G0
          [*] --> G1
        }
        Par --> Ok : go [!(A1 && B1 && C1 && D1 && E1 && F1 && G1)]
        Ok --> [*]
        %% @ltl never_all_ones: [] !(A1 && B1 && C1 && D1 && E1 && F1 && G1)
    `);

    const warnedTruncation = model.issues.some((i) => /truncat|limit|too many|64/i.test(i.message));
    assert.ok(
      checks.get('deadlock').status === 'fail' || warnedTruncation,
      'must either detect the deadlock in (A1..G1) or report an error/warning about initial-state truncation',
    );
    assert.ok(
      checks.get('ltl:p1').status === 'fail' || warnedTruncation,
      '[] !(A1 && ... && G1) must fail (or refuse verification) rather than silently passing',
    );
  });

  test('SOUNDNESS: depth-exceeded incomplete search must not report status: "pass" for deadlock or LTL', async () => {
    // Boom is reachable at depth 10501, beyond -m10000.
    const { checks } = await runVerify(`
      # @var x: 0..10500 = 0
      A -> A: "[x < 10500] / x++"
      A -> Boom: "[x == 10500]"
      # @initial: A
      # @ltl never_boom: [] !Boom
    `);

    assert.notEqual(
      checks.get('deadlock').status,
      'pass',
      'incomplete search that hit max search depth must NOT report deadlock status: "pass"',
    );
    assert.notEqual(
      checks.get('ltl:p1').status,
      'pass',
      'incomplete search that hit max search depth must NOT report LTL status: "pass"',
    );
  });

  test('SOUNDNESS: pan OOM / "Search not completed" must not be ignored and report status: "pass"', async () => {
    // Simulate Spin's exact wrapup output when pan runs out of memory without hitting depth limit.
    const model = buildModel(parseSource(`
      A -> B
      # @initial: A
      # @final: B
      # @ltl safe: [] !B
    `));
    const oomPanOut = [
      'pan: out of memory',
      'Full statespace search for:',
      'State-vector 20 byte, depth reached 2, errors: 0',
      '        1 states, stored',
      '        1 transitions (= stored+matched)',
      'Warning: Search not completed',
    ].join('\n');

    const mockDeps = {
      spin: (args, fs) => {
        if (args[0] === '-a') fs.write('pan.c', '/* stub */');
        return { code: 0, out: '' };
      },
      compile: async () => ({}),
      pan: () => ({ code: 1, out: oomPanOut }),
    };

    const checks = new Map();
    await verify(model, mockDeps, (ev) => {
      if (ev.type === 'check') checks.set(ev.check.id, ev.check);
    });

    assert.notEqual(
      checks.get('deadlock').status,
      'pass',
      'OOM / Search not completed must NOT report deadlock status: "pass"',
    );
    assert.notEqual(
      checks.get('ltl:p1').status,
      'pass',
      'OOM / Search not completed must NOT report LTL status: "pass"',
    );
  });

  test('SOUNDNESS: reachability check (-A) must not mark a state reachable solely via out-of-range variable values', async () => {
    // x is declared 0..2, so x == 5 is never a legal state of the specification.
    const { model, checks } = await runVerify(`
      # @var x: 0..2 = 0
      A -> A: "[x < 6] / x++"
      A -> Secret: "[x == 5]"
      # @initial: A
      # @final: Secret
    `);

    const secretId = model.states.find((s) => s.id === 'Secret').n;
    assert.ok(
      checks.get('reach').unreachable.includes(secretId),
      'Secret (guarded by x == 5 with @var x: 0..2) must not be treated as legally reachable',
    );
  });

  test('SOUNDNESS: bare enum value in LTL (or D2 case-mismatch) must not silently evaluate to constant 1 (true)', async () => {
    // State "Busy" is unreachable, yet `@ltl <> busy` compiles to `<> 1` and passes!
    const { checks } = await runVerify(`
      # @var mode: {idle, busy}
      Idle -> Idle
      Busy -> Busy
      # @initial: Idle
      # @ltl reaches_busy: <> busy
    `);

    assert.notEqual(
      checks.get('ltl:p1').status,
      'pass',
      '<> busy must NOT pass when Busy is unreachable and mode never becomes busy',
    );
  });

  test('SOUNDNESS: 32-bit C int overflow in action must not wrap into declared range and pass range check', async () => {
    // 2147483647 + 2147483647 + 2 wraps to 0 in 32-bit two's-complement int.
    const { checks } = await runVerify(`
      # @var x: 0..5 = 0
      A -> B: "/ x = 2147483647 + 2147483647 + 2"
      # @initial: A
      # @final: B
    `);

    assert.notEqual(
      checks.get('range').status,
      'pass',
      'integer overflow wrapping to 0 must NOT pass range check 0..5',
    );
  });
});

describe('Part B2: Correctness bugs in engine, compiler integration, statecharts, and parsers', () => {
  test('CORRECTNESS: rangeVar must not misclassify a real safety-LTL violation as a variable range error', async () => {
    // x stays within 0..2, y stays within 0..2; LTL fails solely because y becomes 1.
    const { checks } = await runVerify(`
      # @var x: 0..2 = 0
      # @var y: 0..2 = 0
      A -> B: "/ y = 1"
      # @initial: A
      # @final: B
      # @ltl valid_check: [] (x >= 0 && x <= 2 && y == 0)
    `);

    assert.equal(checks.get('range').status, 'pass');
    assert.equal(
      checks.get('ltl:p1').status,
      'fail',
      'real LTL violation must be reported as "fail" with counterexample, not "error: leaves its declared range"',
    );
  });

  test('CORRECTNESS: concurrent composite with zero-transition regions and a final state must compile without C symbol collision on `stopped`', async () => {
    // Spin promotes write-only `bit stopped` to a global C variable colliding with `void stopped(int)` in pan.c.
    const { checks } = await runVerify(`
      stateDiagram-v2
        [*] --> Par
        state Par {
          [*] --> A1
          A1 --> [*]
          --
          [*] --> B1
          B1 --> [*]
        }
        Par --> Done
        Done --> [*]
    `);

    assert.equal(checks.get('reach').status, 'pass');
    assert.equal(checks.get('deadlock').status, 'pass');
  });

  test('CORRECTNESS: nested composite event exit `Inner --> [*] : abort` must fire from all inner states, not only inner final', async () => {
    // Inner contains A -> B -> [*]. `Inner --> [*] : abort` should allow aborting directly from A to Done
    // without visiting B, falsifying `[] (A -> <> B)`.
    const { checks } = await runVerify(`
      stateDiagram-v2
        [*] --> Outer
        state Outer {
          [*] --> Inner
          state Inner {
            [*] --> A
            A --> B : step
            B --> [*]
          }
          Inner --> [*] : abort
        }
        Outer --> Done
        Done --> [*]
        %% @ltl must_visit_B: [] (A -> <> B)
    `);

    assert.equal(
      checks.get('ltl:p1').status,
      'fail',
      'abort from A inside Inner must be able to exit Outer to Done without visiting B',
    );
  });

  test('CORRECTNESS: 3-level nested composite exit actions must run inner-to-outer (Inner -> Mid -> Outer)', async () => {
    // Inner: x = 1; Mid: x = x * 2; Outer: x = x + 1 => expected final x == 3.
    const { checks } = await runVerify(`
      stateDiagram-v2
        %% @var x: 0..10 = 0
        [*] --> Outer
        state Outer {
          [*] --> Mid
          state Mid {
            [*] --> Inner
            Inner --> [*] : / x = 1
          }
          Mid --> [*] : / x = x * 2
        }
        Outer --> Done : / x = x + 1
        Done --> [*]
        %% @ltl inner_then_mid_then_outer: [] (Done -> x == 3)
    `);

    assert.equal(checks.get('ltl:p1').status, 'pass', 'actions must execute Inner (x=1), then Mid (x=2), then Outer (x=3)');
  });

  test('CORRECTNESS: composite [else] with an unchecked sibling must still exclude checked sibling guards', async () => {
    // With x == 1, Comp --> Checked [x == 1] is enabled, so Comp --> ElseBranch [else] must NOT fire.
    const { checks } = await runVerify(`
      stateDiagram-v2
        %% @var x: 0..1 = 1
        [*] --> Comp
        state Comp {
          [*] --> A
          A --> [*]
        }
        Comp --> Checked : [x == 1]
        Comp --> FreeText : [card valid]
        Comp --> ElseBranch : [else]
        Checked --> [*]
        FreeText --> [*]
        ElseBranch --> [*]
        %% @ltl else_excludes_checked: [] !ElseBranch
    `);

    assert.equal(checks.get('ltl:p1').status, 'pass', '[else] must still exclude the checked [x == 1] sibling');
  });

  test('CORRECTNESS: composite [else] must exclude a guarded `Comp --> [*] : [x > 0]` exit', async () => {
    const { checks } = await runVerify(`
      stateDiagram-v2
        %% @var x: 0..1 = 1
        [*] --> Comp
        state Comp {
          [*] --> A
          A --> [*]
        }
        Comp --> [*] : [x > 0]
        Comp --> Other : [else]
        Other --> [*]
        %% @ltl else_excludes_guarded_exit: [] !Other
    `);

    assert.equal(checks.get('ltl:p1').status, 'pass', '[else] must exclude guarded Comp --> [*] : [x > 0]');
  });

  test('CORRECTNESS: concurrent composite completion [else] must not be killed by an unguarded event exit', async () => {
    // Matches non-concurrent composite behavior: `abort` interrupt must not make completion `[else]` unreachable.
    const { model, checks } = await runVerify(`
      stateDiagram-v2
        %% @var x: 0..1 = 0
        [*] --> Par
        state Par {
          [*] --> A0
          A0 --> A1
          A1 --> [*]
          --
          [*] --> B0
          B0 --> B1
          B1 --> [*]
        }
        Par --> Good : [x == 1]
        Par --> Fallback : [else]
        Par --> Aborted : abort
        Good --> [*]
        Fallback --> [*]
        Aborted --> [*]
    `);

    const fallbackId = model.states.find((s) => s.id === 'Fallback').n;
    assert.ok(
      !checks.get('reach').unreachable.includes(fallbackId),
      'Fallback via completion [else] must remain reachable when x == 0',
    );
  });

  test('CORRECTNESS: tautological guard `A --> [*] : [true]` must have the same LTL semantics as `A --> [*]`', async () => {
    const rPlain = await runVerify(`
      stateDiagram-v2
        [*] --> A
        A --> [*]
        %% @ltl stays_in_A: [] A
    `);
    const rTrue = await runVerify(`
      stateDiagram-v2
        [*] --> A
        A --> [*] : [true]
        %% @ltl stays_in_A: [] A
    `);

    assert.equal(
      rTrue.checks.get('ltl:p1').status,
      rPlain.checks.get('ltl:p1').status,
      'adding tautological guard [true] to A --> [*] must not invert the verdict of [] A',
    );
  });

  test('CORRECTNESS: PlantUML bidirectional arrow `A <--> B` must create transitions in both directions', () => {
    const m = buildModel(parseSource(`
      @startuml
      [*] --> A
      A <--> B
      B --> [*]
      @enduml
    `));

    const pairs = m.transitions.map((t) => `${t.src.id}->${t.dst.id}`).sort();
    assert.deepEqual(pairs, ['A->B', 'B->A']);
  });

  test('CORRECTNESS: Mermaid initial transition action `[*] --> A : / x = 2` must be applied or warned', async () => {
    const { model, checks } = await runVerify(`
      stateDiagram-v2
        %% @var x: 0..5 = 0
        [*] --> A : / x = 2
        A --> [*]
        %% @ltl init_action_ran: [] (A -> x == 2)
    `);

    const warned = model.issues.some((i) => /initial|action|ignored/i.test(i.message));
    assert.ok(
      checks.get('ltl:p1').status === 'pass' || warned,
      'initial transition action `/ x = 2` must either execute or emit a warning instead of being silently dropped',
    );
  });

  test('CORRECTNESS: @var named after an LTL word operator (`next`) must either work in LTL or be rejected at declaration', async () => {
    const { model, checks } = await runVerify(`
      # @var next: 0..3 = 0
      A -> B: "[next < 3] / next++"
      # @initial: A
      # @final: B
      # @ltl bounded: [] (next <= 3)
    `);

    const rejectedAtDecl = model.issues.some((i) => i.level === 'error' && /next/i.test(i.message));
    assert.ok(
      checks.get('ltl:p1').status === 'pass' || rejectedAtDecl,
      '@var next must either resolve as a variable in LTL or be rejected as a reserved keyword at @var declaration',
    );
  });
});
