import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { detectLanguage, parseSource } from '../src/source.js';
import { parseD2, formatId, shortLabel } from '../src/d2parse.js';
import { parseMermaid } from '../src/mermaidparse.js';
import { parsePlantUml, plantumlToMermaid, plantKey } from '../src/plantumlparse.js';
import { buildModel } from '../src/model.js';

describe('source.js: language detection and dispatch', () => {
  test('detects D2, Mermaid, PlantUML, and rejects unsupported diagram types', () => {
    assert.equal(detectLanguage('Idle -> Busy: go'), 'd2');
    assert.equal(detectLanguage('---\ntitle: demo\n---\n%% comment\nstateDiagram-v2\n[*] --> A'), 'mermaid');
    assert.equal(detectLanguage('stateDiagram\n[*] --> A'), 'mermaid');
    assert.equal(detectLanguage('flowchart TD\nA --> B'), 'mermaid-other');
    assert.equal(detectLanguage('@startuml\n[*] --> Idle\n@enduml'), 'plantuml');
    assert.equal(detectLanguage('@startuml\nstate Idle\nIdle --> Busy\n@enduml'), 'plantuml');
    assert.equal(detectLanguage('@startuml\nAlice -> Bob: hello\n@enduml'), 'plantuml-other');

    const badMmd = parseSource('sequenceDiagram\nAlice->>Bob: Hi');
    assert.equal(badMmd.errors.length, 1);
    assert.match(badMmd.errors[0].message, /Only Mermaid state diagrams/);

    const badPuml = parseSource('@startuml\nAlice -> Bob: Hi\n@enduml');
    assert.equal(badPuml.errors.length, 1);
    assert.match(badPuml.errors[0].message, /Only PlantUML state diagrams/);
  });

  test('extracts D2 @concurrent regions and reports missing or single-child containers', () => {
    const ok = parseSource(`
      # @concurrent: Car
      Car: {
        Door: { Closed -> Open }
        Engine: { Off -> On }
      }
      Parked -> Car
    `);
    assert.equal(ok.regions.get('car')?.length, 2);

    const missing = parseSource('# @concurrent: Missing\nA -> B');
    assert.equal(missing.errors.length, 1);
    assert.match(missing.errors[0].message, /not a container/);

    const tooFew = parseSource('# @concurrent: Box\nBox: { Only: { A -> B } }\nStart -> Box');
    assert.equal(tooFew.warnings.length, 1);
    assert.match(tooFew.warnings[0].message, /at least two containers/);
  });
});

describe('d2parse.js', () => {
  test('parses chains, reverse/bidirectional/undirected arrows, containers, parent _, block strings, and shapes', () => {
    const g = parseD2(`
      title: { label: "Doc"; shape: text }
      Checkout: {
        Cart: |md
          Shopping Cart
          Details
        |
        Cart -> Address -> Payment: step
        Payment -> _.Done: finish
      }
      A <- B: back
      C <-> D: both
      E -- F: undirected
      layers: { other: { X -> Y } }
    `);

    assert.equal(g.nonStateShapes.has(g.nodes.get('title').shape), true);
    assert.equal(shortLabel(g.nodes.get('checkout.cart')), 'Shopping Cart');
    assert.ok(g.edges.some((e) => e.src === 'checkout.cart' && e.dst === 'checkout.address' && e.label === 'step'));
    assert.ok(g.edges.some((e) => e.src === 'checkout.address' && e.dst === 'checkout.payment' && e.label === 'step'));
    assert.ok(g.edges.some((e) => e.src === 'checkout.payment' && e.dst === 'done' && e.label === 'finish'));
    assert.ok(g.edges.some((e) => e.src === 'b' && e.dst === 'a' && e.label === 'back'));
    assert.ok(g.edges.some((e) => e.src === 'c' && e.dst === 'd') && g.edges.some((e) => e.src === 'd' && e.dst === 'c'));
    assert.ok(g.warnings.some((w) => /Undirected connection/.test(w.message)));
    assert.ok(g.warnings.some((w) => /"layers" boards are ignored/.test(w.message)));
    assert.equal(formatId(['Checkout', 'v1.0']), 'Checkout."v1.0"');
  });

  test('preserves container child states whose name matches a D2 keyword like Steps or Top', () => {
    const g = parseD2(`
      Wizard: {
        Steps -> Review
      }
      Start -> Wizard.Steps
      Wizard.Steps.shape: oval
    `);
    assert.ok(
      g.edges.some((e) => e.src === 'start' && e.dst === 'wizard.steps'),
      `Expected edge start -> wizard.steps, got: ${JSON.stringify(g.edges)}`,
    );
    assert.equal(g.nodes.get('wizard.steps')?.shape, 'oval');
  });
});

describe('mermaidparse.js', () => {
  test('flattens composite states (entry, completion exit with combined label, and event exit from all leaves)', () => {
    const g = parseMermaid(`
      stateDiagram-v2
        [*] --> Idle
        Idle --> Checkout : begin
        state Checkout {
          [*] --> Cart
          Cart --> Pay : next
          Pay --> [*] : ok [paid] / done = 1
        }
        Checkout --> Complete : [ready] / notified = 1
        Checkout --> Idle : cancel
        Complete --> [*]
    `);

    assert.deepEqual(g.implicit.initial, ['Idle']);
    assert.deepEqual(g.implicit.final, ['Complete']);
    assert.deepEqual(g.groups.get('Checkout'), ['Cart', 'Pay']);

    // Entry lands on Cart
    assert.ok(g.edges.some((e) => e.src === 'Idle' && e.dst === 'Cart' && e.label === 'begin'));
    // Event exit leaves from every inner leaf
    assert.ok(g.edges.some((e) => e.src === 'Cart' && e.dst === 'Idle' && e.label === 'cancel'));
    assert.ok(g.edges.some((e) => e.src === 'Pay' && e.dst === 'Idle' && e.label === 'cancel'));
    // Completion exit leaves only from Pay and merges inner + outer guard/action
    const comp = g.edges.filter((e) => e.dst === 'Complete');
    assert.equal(comp.length, 1);
    assert.equal(comp[0].src, 'Pay');
    assert.equal(comp[0].label, 'ok [(ready) && (paid)] / done = 1, notified = 1');
  });

  test('allows state display-name declarations before a concurrent composite containing that state', () => {
    const m = buildModel(parseMermaid(`
      stateDiagram-v2
        state "Door Closed" as Closed
        [*] --> Parked
        Parked --> Driving : start
        state Driving {
          [*] --> Closed
          Closed --> Open : open
          --
          [*] --> Stopped
        }
    `));
    const errors = m.issues.filter((i) => i.level === 'error');
    assert.deepEqual(errors, []);
  });
});

describe('plantumlparse.js', () => {
  test('rewrites PlantUML line-for-line into Mermaid preserving line numbers, arrows, stereotypes, and block directives', () => {
    const src = [
      '@startuml',
      'left to right direction',
      'skinparam state {',
      '  BackgroundColor Wheat',
      '}',
      'state Begin <<start>>',
      'state Finish <<end>>',
      'state "Waiting for card" as Idle',
      'Begin -> Idle',
      'Idle -[#red]down-> "In Use" : insert',
      'Idle <-- "In Use" : eject',
      '"In Use" -[hidden]-> Finish',
      '"In Use" --> Finish',
      "/'",
      '@ltl back_to_idle: [] ("In Use" -> <> Idle)',
      "'/",
      '@enduml',
    ].join('\n');

    const { mermaid } = plantumlToMermaid(src);
    assert.equal(mermaid.split('\n').length, src.split('\n').length, 'must preserve 1-to-1 line count');

    const g = parsePlantUml(src);
    assert.equal(plantKey('"In Use"'), 'In_Use');
    assert.deepEqual(g.implicit.initial, ['Idle']);
    assert.deepEqual(g.implicit.final, ['In_Use']);
    assert.equal(g.nodes.get('Idle').label, 'Waiting for card');
    assert.equal(g.nodes.get('In_Use').label, 'In Use');
    assert.equal(g.directives.ltl.length, 1);
    assert.equal(g.directives.ltl[0].line, 15);
    // Hidden layout arrow must be dropped
    assert.equal(g.edges.length, 2);
  });

  test('handles <<start>> and <<end>> stereotypes with trailing PlantUML color tags', () => {
    const g = parsePlantUml(`
      @startuml
      state s <<start>> #green
      s --> Idle
      Idle --> [*]
      @enduml
    `);
    assert.deepEqual(g.implicit.initial, ['Idle']);
    assert.equal(g.nodes.has('s'), false);
  });

  test('drops description lines on composite states from the Mermaid translation', () => {
    const src = [
      '@startuml',
      'Busy : entry / start timer', // before the composite is declared
      'state "Busy state" as Busy {',
      '  [*] --> Working',
      '  Working : do / work',
      '}',
      'Busy : exit / stop timer', // and after
      '[*] --> Busy',
      '@enduml',
    ].join('\n');
    const { mermaid } = plantumlToMermaid(src);
    const lines = mermaid.split('\n');
    assert.equal(lines.length, src.split('\n').length, 'line numbers are kept');
    assert.ok(!lines.some((l) => /^Busy\s*:/.test(l)), 'composite descriptions removed');
    assert.ok(lines.some((l) => /Working : do \/ work/.test(l)), 'leaf descriptions kept');
  });
});
