import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSource } from '../src/source.js';
import { buildModel } from '../src/model.js';
import { verify } from '../src/engine.js';
import { assertSpinAccepts, createWasmDeps } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function walkDiagrams(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkDiagrams(p));
    else if (/\.(d2|mmd|mermaid|puml|plantuml)$/i.test(e.name)) out.push(p);
  }
  return out.sort();
}

async function runVerify(source) {
  const deps = await createWasmDeps();
  const model = buildModel(parseSource(source));
  const checks = new Map();
  await verify(model, deps, (ev) => {
    if (ev.type === 'check') checks.set(ev.check.id, ev.check);
  });
  return { model, checks };
}

describe('Promela generation faithfulness', () => {
  test('actions on concurrent composite exits evaluate before child regions are reset', async () => {
    const { checks } = await runVerify(`
      stateDiagram-v2
        %% @var was_open: bool
        [*] --> Driving
        state Driving {
          [*] --> Closed
          Closed --> Open : open
          --
          [*] --> Stopped
        }
        Driving --> Parked : park [Open] / was_open = Open
        Parked --> [*]
        %% @ltl captured_open: [] (Parked -> was_open)
    `);
    assert.equal(checks.get('reach').status, 'pass');
    assert.equal(checks.get('deadlock').status, 'pass');
    assert.equal(checks.get('ltl:p1').status, 'pass');
  });

  test('double logical negation (not not x / !!x) produces valid Promela instead of channel operator !!', async () => {
    const { checks } = await runVerify(`
      # @var ok: bool = true
      A -> B: "[not not ok]"
      # @initial: A
      # @final: B
      # @ltl dbl_not: [] (B -> !!ok)
    `);
    assert.equal(checks.get('reach').status, 'pass');
    assert.equal(checks.get('deadlock').status, 'pass');
    assert.equal(checks.get('ltl:p1').status, 'pass');
  });

  test('nested concurrent composite completion waits for inner concurrent regions to finish', async () => {
    const { checks } = await runVerify(`
      stateDiagram-v2
        [*] --> Outer
        state Outer {
          [*] --> Inner
          state Inner {
            [*] --> X1
            X1 --> StuckX
            --
            [*] --> Y1
          }
          Inner --> [*]
          --
          [*] --> B1
          B1 --> [*]
        }
        Outer --> Done
        Done --> [*]
    `);
    // Inner's regions have no final state, so Done must remain unreachable and Inner must deadlock
    assert.equal(checks.get('reach').status, 'warn');
    assert.equal(checks.get('deadlock').status, 'fail');
  });

  test('unchecked free-text sibling guard does not make [else] permanently dead', async () => {
    const { model, checks } = await runVerify(`
      Check -> Approved: "[card valid]"
      Check -> Rejected: "[else]"
      # @initial: Check
      # @final: Approved, Rejected
    `);
    assert.ok(model.issues.some((i) => /cannot exclude an unchecked sibling guard/.test(i.message)));
    assert.equal(checks.get('reach').status, 'pass');
    assert.equal(checks.get('deadlock').status, 'pass');
  });

  test('warns when a transition out of a paired <<fork>> carries an action', () => {
    const m = buildModel(parseSource(`
      stateDiagram-v2
        %% @var started: bool
        state f <<fork>>
        state j <<join>>
        [*] --> f
        f --> TaskA : / started = true
        f --> TaskB
        TaskA --> j
        TaskB --> j
        j --> Done
        Done --> [*]
    `));
    assert.ok(m.issues.some((i) => i.level === 'warn' && /Actions on transitions out of fork/.test(i.message)));
  });

  test('handles complex LTL arithmetic, modulo, unary minus, enum comparisons, and multiple initial states', async () => {
    const { checks } = await runVerify(`
      # @var x: -2..4 = 2
      # @var mode: {idle, busy}
      A -> B: "/ x = x - 1, mode = busy"
      # @initial: A
      # @final: B
      # @ltl neg_ltl: [] (A -> -x < 0)
      # @ltl mod_ltl: [] (A -> (x % 2) == 0)
      # @ltl enum_ltl: [] (B -> mode == busy)
      # @ltl single_eq: [] (B -> x = 1)
    `);
    for (const id of ['ltl:p1', 'ltl:p2', 'ltl:p3', 'ltl:p4']) {
      assert.equal(checks.get(id).status, 'pass', `expected ${id} to pass`);
    }

    const multiInit = await runVerify(`
      A -> Done
      B -> Done
      # @initial: A, B
      # @final: Done
      # @ltl always_valid: [] (A || B || Done)
      # @ltl starts_in_A: A
    `);
    assert.equal(multiInit.checks.get('ltl:p1').status, 'pass');
    assert.equal(multiInit.checks.get('ltl:p2').status, 'fail');
  });

  test('every diagram in examples/ and public-examples/ compiles cleanly through Spin -a', async () => {
    const files = [
      ...walkDiagrams(path.join(ROOT, 'examples')),
      ...walkDiagrams(path.join(ROOT, 'public-examples')),
    ];
    assert.ok(files.length > 0, 'expected diagram corpus files');
    for (const f of files) {
      const rel = path.relative(ROOT, f);
      const m = buildModel(parseSource(fs.readFileSync(f, 'utf8')));
      assert.ok(m.states.length > 0, `${rel} produced 0 states`);
      assert.deepEqual(
        m.issues.filter((i) => i.level === 'error'),
        [],
        `${rel} had model errors`,
      );
      await assertSpinAccepts(m.promelaBase, `${rel} (safety)`);
      const validProps = m.properties.filter((p) => !p.error);
      if (validProps.length) {
        await assertSpinAccepts(m.promelaWith(validProps), `${rel} (LTL)`);
      }
    }
  });
});
