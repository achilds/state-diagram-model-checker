import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSource } from '../src/source.js';
import { buildModel } from '../src/model.js';
import { EXAMPLES } from '../src/examples.js';
import { assertSpinAccepts } from './helpers.js';

const rootPath = (rel) => fileURLToPath(new URL('../' + rel, import.meta.url));

function decodeHtml(html) {
  return html
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"');
}

function extractGuideFigures(relPath) {
  const html = fs.readFileSync(rootPath(relPath), 'utf8');
  const re = /<figure class="ex([^"]*)"([^>]*)>[\s\S]*?<figcaption>(.*?)<\/figcaption>\s*<pre>([\s\S]*?)<\/pre>/g;
  const out = [];
  let m;
  while ((m = re.exec(html))) {
    if (m[2].includes('data-no-open')) continue;
    out.push({
      classes: m[1].trim(),
      caption: decodeHtml(m[3].replace(/<[^>]+>/g, '').trim()),
      source: decodeHtml(m[4]).replace(/^\n/, '').replace(/\s+$/, '') + '\n',
    });
  }
  return out;
}

describe('Built-in examples and documentation diagrams', () => {
  test('all built-in examples in src/examples.js compile cleanly through Spin -a', async () => {
    for (const ex of EXAMPLES) {
      let src;
      if (ex.name.includes('agent.d2')) {
        src = fs.readFileSync(rootPath('d2-example/agent.d2'), 'utf8').trimEnd() + '\n' +
          '# @ltl pr_gets_merged: [] (Stage_3_PR_Submission -> <> Stage_5_Merged_Cleanup)\n' +
          '# @ltl plan_before_implementing: !Stage_2_Implementation W Stage_1_Planning\n' +
          '# @ltl review_before_merge: !HITL_PR_Merge W Stage_4_In_Review_Gate\n';
      } else {
        src = await ex.load();
      }
      const m = buildModel(parseSource(src));
      assert.equal(
        m.issues.filter((i) => i.level === 'error').length,
        0,
        `Unexpected model errors in "${ex.name}": ${JSON.stringify(m.issues)}`,
      );
      for (const p of m.properties) {
        assert.equal(p.error, undefined, `Unexpected LTL error in "${ex.name}" (${p.name}): ${p.error}`);
      }
      await assertSpinAccepts(m.promelaBase, `${ex.name} (safety)`);
      if (m.properties.length) {
        await assertSpinAccepts(m.promelaWith(m.properties), `${ex.name} (LTL)`);
      }
    }
  });

  for (const [guide, min] of [['docs/d2.html', 8], ['docs/mermaid.html', 8], ['docs/plantuml.html', 8], ['docs/annotations.html', 1]]) {
    test(`every interactive example in ${guide} parses and compiles through Spin -a`, async () => {
      const figs = extractGuideFigures(guide);
      assert.ok(figs.length >= min, `Expected at least ${min} examples in ${guide}, found ${figs.length}`);
      for (const fig of figs) {
        const m = buildModel(parseSource(fig.source));
        assert.ok(m.states.length > 0, `${guide} "${fig.caption}" produced 0 states`);
        assert.equal(
          m.issues.filter((i) => i.level === 'error').length,
          0,
          `${guide} "${fig.caption}" had errors: ${JSON.stringify(m.issues)}`,
        );
        for (const p of m.properties) {
          assert.equal(p.error, undefined, `${guide} "${fig.caption}" LTL error: ${p.error}`);
        }
        await assertSpinAccepts(m.promelaBase, `${guide} "${fig.caption}" (safety)`);
        if (m.properties.length) {
          await assertSpinAccepts(m.promelaWith(m.properties), `${guide} "${fig.caption}" (LTL)`);
        }
      }
    });
  }

  test('d2-example/agent.d2 parses without stray-node warnings', () => {
    const src = fs.readFileSync(rootPath('d2-example/agent.d2'), 'utf8');
    const m = buildModel(parseSource(src));
    assert.deepEqual(m.issues, []);
  });

  test('site reproduces Spin BSD 3-Clause license notice and disclaimer', () => {
    const indexHtml = fs.readFileSync(rootPath('index.html'), 'utf8');
    const licensesHtml = fs.readFileSync(rootPath('docs/licenses.html'), 'utf8');
    const spinLicense = fs.readFileSync(rootPath('vendor/spin-src/LICENSE'), 'utf8').trim();
    assert.match(indexHtml, /docs\/licenses\.html/);
    assert.match(indexHtml, /BSD 3-Clause/);
    assert.ok(licensesHtml.includes(spinLicense), 'docs/licenses.html must reproduce vendor/spin-src/LICENSE verbatim');
  });
});
