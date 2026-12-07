// UI: diagram editor (D2, Mermaid or PlantUML), rendered diagram, and Spin verification results.

import { parseSource } from './source.js';
import { DIRECTIVE_LINE } from './directives.js';
import { buildModel, walkTrace, leafStates, formatVars, isLtlOperator } from './model.js';
import { EXAMPLES } from './examples.js';
import { suggestFor, applyWithChanges, previewSuggestion, matchFixes } from './suggest.js';

const MERMAID_MIN_URL = location.hostname === 'achilds.github.io'
          ? new URL('https://cdn.taventry.com/mermaid-v1/mermaid.min.js')
          : new URL('../vendor/mermaid/mermaid.min.js', import.meta.url);

const D2_INDEX_JS_URL = location.hostname === 'achilds.github.io'
          ? new URL('https://cdn.taventry.com/d2-v1/index.js')
          : new URL('../vendor/d2/index.js', import.meta.url);


const $ = (id) => document.getElementById(id);
const STORE_KEY = 'd2-model-checker:source';

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'title' || k === 'type' || k === 'value') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

const editor = $('editor');
const state = {
  model: null,
  results: new Map(), // check id -> check
  resultsFor: null, // model signature the results belong to
  resultsBase: null, // the Promela model (without properties) the results were checked against
  running: false,
  selected: null, // { checkId, index }
  logs: [],
};

const signature = (m) => m.promelaWith(m.properties.filter((p) => !p.error)) + '\n' + m.properties.map((p) => p.formula).join('\n');

// ---------------------------------------------------------------------------
// Source editing

function setSource(text) {
  fixesActive = false;
  editor.value = text;
  onSourceChanged();
}

function onSourceChanged() {
  resetShare();
  try {
    localStorage.setItem(STORE_KEY, editor.value);
  } catch {
    /* storage unavailable: fine */
  }
  state.model = buildModel(parseSource(editor.value));
  if (state.resultsFor !== signature(state.model) && !carryOverResults(state.model)) {
    state.results.clear();
    state.resultsFor = null;
    state.resultsBase = null;
    state.selected = null;
  }
  suggestions = fixesActive ? computeSuggestions() : [];
  renderAll();
  scheduleDiagram();
}

/**
 * Keep the results of the last run when only the properties changed (one was
 * removed, added or renamed) and the state machine itself did not: the core
 * checks still hold, and each property keeps its result if its formula is
 * unchanged. Properties are numbered by position (p1, p2, …), so results are
 * matched by formula, not by number. Returns false when they must be cleared.
 */
function carryOverResults(m) {
  if (state.running || !state.results.size || state.resultsBase !== m.promelaBase) return false;
  const kept = new Map();
  const oldLtl = [...state.results.values()].filter((c) => c.kind === 'ltl');
  for (const c of state.results.values()) if (c.kind !== 'ltl') kept.set(c.id, c);
  const renamed = new Map(); // old check id -> new check id
  for (const p of m.properties) {
    if (p.error) continue;
    const same = oldLtl.filter((c) => c.formula === p.formula && !renamed.has(c.id));
    const old = same.find((c) => c.title === p.name) || same[0];
    if (!old) continue;
    const id = 'ltl:' + p.claim;
    renamed.set(old.id, id);
    kept.set(id, { ...old, id, title: p.name, line: p.line });
  }
  state.results = kept;
  state.resultsFor = signature(m);
  if (state.selected) {
    const id = state.selected.checkId.startsWith('ltl:') ? renamed.get(state.selected.checkId) : state.selected.checkId;
    state.selected = id && kept.has(id) ? { ...state.selected, checkId: id } : null;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Suggested fixes, offered once a diagram is pasted: undeclared variables
// (typed from how they are used), decimals scaled to whole numbers, and
// PlantUML history replaced by a resume variable. Each one is shown under the
// issue it fixes and is applied or rejected on its own.

let fixesActive = false; // set by a paste, cleared by loading an example or Clear
let suggestions = [];
const rejected = new Set(); // suggestion ids the user turned down
const openFixes = new Set(); // "id@line" of the fix sections left open

editor.addEventListener('paste', () => {
  fixesActive = true;
  rejected.clear();
  openFixes.clear();
  // the last run's summary belongs to the old diagram; a run in progress keeps its status
  if (!state.running) setStatus('Ctrl+Enter to run');
});

function computeSuggestions() {
  try {
    return suggestFor(editor.value, state.model).filter((s) => !rejected.has(s.id));
  } catch (e) {
    console.warn('suggestions failed', e);
    return [];
  }
}

function renderPreview(s) {
  const pre = h('pre');
  for (const c of previewSuggestion(editor.value, s, state.model.lang)) {
    if (c.before !== null) {
      pre.append(h('span', { class: 'ln' }, `line ${c.line}\n`), h('span', { class: 'del' }, `- ${c.before}\n`));
    } else {
      pre.append(h('span', { class: 'ln' }, 'added below the header\n'));
    }
    for (const l of c.after.split('\n')) pre.append(h('span', { class: 'add' }, `+ ${l}\n`));
  }
  return pre;
}

function renderFix(s, line) {
  const key = `${s.id}@${line}`;
  return h('details', {
    class: 'fix',
    open: openFixes.has(key),
    ontoggle: (e) => (e.target.open ? openFixes.add(key) : openFixes.delete(key)),
  },
  h('summary', {}, h('strong', {}, 'Suggested Fix'), h('span', { class: 'fix-title' }, s.title)),
  h('div', { class: 'fix-body' },
    h('p', { class: 'fix-detail' }, s.detail),
    renderPreview(s),
    h('div', { class: 'fix-actions' },
      h('button', { class: 'btn small primary', onclick: () => applyFix(s.id) }, 'Apply'),
      h('button', { class: 'btn small', onclick: () => rejectFix(s.id) }, 'Reject'),
      h('span', { class: 'muted' }, 'Ctrl+Z in the editor undoes an apply.'))));
}

function rejectFix(id) {
  rejected.add(id);
  suggestions = suggestions.filter((s) => s.id !== id);
  renderIssues();
}

function applyFix(id) {
  // bring the model up to date with any typing still waiting to be parsed
  if (inputTimer) {
    clearTimeout(inputTimer);
    inputTimer = 0;
    onSourceChanged();
  }
  const s = suggestions.find((x) => x.id === id);
  if (!s) return;
  const { text, changed } = applyWithChanges(editor.value, suggestions, new Set([id]), state.model.lang);
  openFixes.clear();
  // replace through the editor so Ctrl+Z can undo it
  editor.focus();
  editor.select();
  if (!document.execCommand || !document.execCommand('insertText', false, text)) editor.value = text;
  clearTimeout(inputTimer);
  inputTimer = 0;
  onSourceChanged();
  flashLines(changed);
}

// Briefly highlight editor lines (0-based) and scroll the first into view.
// The editor does not wrap lines, so line k sits at padding + k * line height.
const flash = h('div', { class: 'line-flash-layer', 'aria-hidden': 'true' });
editor.after(flash);
editor.addEventListener('scroll', () => {
  flash.style.transform = `translate(${-editor.scrollLeft}px, ${-editor.scrollTop}px)`;
});
let flashTimer = 0;

function flashLines(idxs) {
  if (!idxs.length) return;
  showTab('d2');
  const cs = getComputedStyle(editor);
  let lh = parseFloat(cs.lineHeight) || 19;
  if (lh < 4) lh *= parseFloat(cs.fontSize) || 12.5; // a unitless ratio such as 1.55
  const top = parseFloat(cs.paddingTop) || 0;
  const first = idxs[0];
  let start = 0;
  const lines = editor.value.split('\n');
  for (let k = 0; k < first; k++) start += lines[k].length + 1;
  editor.setSelectionRange(start, start);
  editor.scrollTop = Math.max(0, top + (first - 3) * lh);
  editor.scrollLeft = 0;
  flash.replaceChildren(...idxs.map((k) => h('div', { class: 'line-flash', style: `top:${top + k * lh}px;height:${lh}px` })));
  flash.style.transform = `translate(0px, ${-editor.scrollTop}px)`;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => flash.replaceChildren(), 2200);
}

let inputTimer = 0;
editor.addEventListener('input', () => {
  clearTimeout(inputTimer);
  inputTimer = setTimeout(onSourceChanged, 250);
});
editor.addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
    editor.dispatchEvent(new Event('input'));
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    verifyNow();
  }
});

function goToLine(line) {
  showTab('d2');
  const lines = editor.value.split('\n');
  const n = Math.max(1, Math.min(line, lines.length));
  let start = 0;
  for (let k = 0; k < n - 1; k++) start += lines[k].length + 1;
  editor.focus();
  editor.setSelectionRange(start, start + lines[n - 1].length);
  const lh = parseFloat(getComputedStyle(editor).lineHeight) || 19;
  editor.scrollTop = Math.max(0, (n - 4) * lh);
}

// Directives are stored as comments in the diagram source (# in D2, %% in
// Mermaid, ' in PlantUML), so edits made in the side panel rewrite those lines.
const MARKERS = { d2: '#', mermaid: '%%', plantuml: "'" };
const LANG_NAMES = { d2: 'D2', mermaid: 'Mermaid', plantuml: 'PlantUML' };
const marker = () => MARKERS[state.model.lang] || '#';
const quoteRef = (id) => (/[,]/.test(id) ? `"${id}"` : id);

function setListDirective(kind, aliases, ids) {
  const re = new RegExp(`^\\s*(?:#|%%|')\\s*@(${aliases.join('|')})\\b`, 'i');
  const lines = editor.value.split('\n');
  const text = ids.length ? `${marker()} @${kind}: ${ids.map(quoteRef).join(', ')}` : null;
  let placed = false;
  const out = [];
  for (const l of lines) {
    if (!re.test(l)) {
      out.push(l);
    } else if (!placed && text) {
      out.push(text);
      placed = true;
    }
  }
  if (!placed && text) appendLine(out, text);
  setSource(out.join('\n'));
}

function appendLine(lines, text) {
  // PlantUML: keep everything inside @startuml ... @enduml
  let tail = [];
  const end = state.model.lang === 'plantuml' ? lines.findLastIndex((l) => /^\s*@enduml\b/i.test(l)) : -1;
  if (end >= 0) tail = lines.splice(end);
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  const hasDirectives = lines.some((l) => DIRECTIVE_LINE.test(l));
  if (lines.length && !hasDirectives) lines.push('', `${marker()} --- model checking ---`);
  lines.push(text);
  if (tail.length) lines.push(...tail);
  else lines.push('');
}

function addProperty(name, formula) {
  const lines = editor.value.split('\n');
  appendLine(lines, `${marker()} @ltl${name ? ' ' + name : ''}: ${formula}`);
  setSource(lines.join('\n'));
}

function removeLine(line) {
  const lines = editor.value.split('\n');
  lines.splice(line - 1, 1);
  setSource(lines.join('\n'));
}

function toggleState(kind, st) {
  const m = state.model;
  const current = (kind === 'initial' ? m.initial : m.final).filter((s) => !s.synthetic);
  const next = current.includes(st) ? current.filter((s) => s !== st) : [...current, st];
  next.sort((a, b) => a.n - b.n);
  if (kind === 'initial') setListDirective('initial', ['initial', 'start'], next.map((s) => s.id));
  else setListDirective('final', ['final', 'end'], next.map((s) => s.id));
}

// ---------------------------------------------------------------------------
// Tabs

function showTab(name) {
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.tab === name);
  for (const p of document.querySelectorAll('.tabpanel')) p.classList.toggle('active', p.dataset.panel === name);
}
for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => showTab(t.dataset.tab));

// ---------------------------------------------------------------------------
// Verification

let worker = null;
let runId = 0;

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => onWorkerMessage(data);
    worker.onerror = (e) => {
      finishRun(`Verification worker failed: ${e.message || 'could not start'}`);
      worker = null;
    };
  }
  return worker;
}

function setStatus(text, isError = false) {
  const el = $('run-status');
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.classList.toggle('muted', !isError);
}

function verifyNow() {
  if (state.running) return;
  clearTimeout(inputTimer);
  onSourceChanged();
  const m = state.model;
  if (!m.states.length) {
    setStatus(m.issues.find((i) => i.level === 'error')?.message || 'Add at least one transition (A -> B) to have something to check.', true);
    return;
  }
  if (location.protocol === 'file:') {
    setStatus('Open this page through a web server (see README), not as a file:// URL.', true);
    return;
  }
  state.running = true;
  state.results.clear();
  state.resultsFor = signature(m);
  state.resultsBase = m.promelaBase;
  state.selected = null;
  state.logs = [];
  state.startedAt = performance.now();
  $('verify').disabled = true;
  setStatus('Starting…');
  renderAll();
  getWorker().postMessage({ id: ++runId, source: editor.value });
}

function finishRun(error) {
  state.running = false;
  $('verify').disabled = false;
  $('progress').hidden = true;
  if (error) {
    setStatus(error, true);
  } else {
    const all = [...state.results.values()];
    if (!all.length) {
      setStatus('The diagram changed during the run. Press Verify again.');
      renderAll();
      return;
    }
    const bad = all.filter((c) => c.status === 'fail' || c.status === 'error').length;
    const secs = ((performance.now() - state.startedAt) / 1000).toFixed(1);
    setStatus(`${all.length} checks, ${bad ? bad + ' failing' : 'none failing'} · ${secs}s`);
  }
  renderAll();
}

function onWorkerMessage(msg) {
  if (msg.id !== runId) return;
  switch (msg.type) {
    case 'stage':
      setStatus(msg.text);
      $('progress').hidden = true;
      break;
    case 'download': {
      const mb = (n) => (n / 1048576).toFixed(0);
      setStatus(`Downloading the C compiler (first run only): ${mb(msg.done)} / ${mb(msg.total)} MB`);
      $('progress').hidden = false;
      $('progress-bar').style.width = `${(100 * msg.done) / msg.total}%`;
      break;
    }
    case 'log':
      state.logs.push(msg);
      renderLog();
      break;
    case 'check':
      // results for a diagram that has since been edited are dropped
      if (state.resultsFor === signature(state.model)) state.results.set(msg.check.id, msg.check);
      renderAll();
      break;
    case 'done':
      finishRun(null);
      break;
    case 'error':
      finishRun(msg.message);
      break;
  }
}

$('verify').addEventListener('click', verifyNow);

// ---------------------------------------------------------------------------
// Side panel rendering

const BADGE = { pass: 'pass', fail: 'fail', warn: 'warning', error: 'error', pending: 'not run' };
const byN = (n) => state.model.states[n - 1];

function renderAll() {
  renderIssues();
  renderChecks();
  renderStates();
  renderTemplates();
  renderLog();
  $('promela').textContent = state.model.states.length
    ? state.model.promelaWith(state.model.properties.filter((p) => !p.error))
    : '(no states yet)';
  $('clear-trace').hidden = !state.selected;
  updateDiagramToggle();
  applyMarks();
}

// On narrow screens (where the panes stack) the diagram can be hidden to save
// room. While it is hidden, a selected trace makes the toolbar glow, since the
// trace is drawn on the diagram. The CSS applies both only on narrow screens.
let diagramHidden = false;
function updateDiagramToggle() {
  const pane = document.querySelector('.pane-diagram');
  const btn = $('toggle-diagram');
  pane.classList.toggle('collapsed', diagramHidden);
  btn.textContent = diagramHidden ? 'Show' : 'Hide';
  btn.setAttribute('aria-expanded', String(!diagramHidden));
  btn.title = diagramHidden ? 'Show the diagram' : 'Hide the diagram';
  pane.classList.toggle('attention', diagramHidden && !!state.selected);
}
$('toggle-diagram').addEventListener('click', () => {
  diagramHidden = !diagramHidden;
  updateDiagramToggle();
  // showing it for a selected trace: bring the diagram into view
  if (!diagramHidden && state.selected) document.querySelector('.pane-diagram').scrollIntoView({ block: 'start', behavior: 'smooth' });
});

function renderIssues() {
  const issues = state.model.issues;
  const { byIssue, unmatched } = matchFixes(issues, suggestions);
  const row = (i, fixes) =>
    h('li', { class: 'lvl-' + i.level },
      h('div', { class: 'issue-row', onclick: () => goToLine(i.line) },
        h('span', { class: 'ln' }, 'line ' + i.line), h('span', {}, i.message)),
      fixes.map((s) => renderFix(s, i.line)));
  $('issues').replaceChildren(
    ...issues.map((i, k) => row(i, byIssue.get(k) || [])),
    // a fix with no warning of its own (rare) still gets a row
    ...unmatched.map((s) => row({ level: 'info', line: s.lines[0] || 1, message: s.title }, [s])),
  );
}

function checkList() {
  const m = state.model;
  const pending = (id, kind, title, extra = {}) =>
    state.results.get(id) || { id, kind, title, status: 'pending', summary: state.running ? 'Waiting…' : '', ...extra };
  const list = [];
  // the two core checks are always listed (as "not run" while there is no diagram)
  list.push(pending('reach', 'reach', 'Every state is reachable'));
  list.push(pending('deadlock', 'deadlock', 'No deadlocks'));
  if (m.states.length) {
    if (m.vars.some((v) => v.type !== 'bool' && m.transitions.some((t) => t.actions.some((a) => a.v === v)))) {
      list.push(pending('range', 'range', 'Variables stay in range'));
    }
  }
  for (const p of m.properties) {
    const base = { formula: p.formula, line: p.line };
    if (p.error) list.push({ id: 'ltl:' + p.claim, kind: 'ltl', title: p.name, status: 'error', summary: p.error, ...base });
    else list.push({ ...pending('ltl:' + p.claim, 'ltl', p.name, base), ...base });
  }
  return list;
}

function renderChecks() {
  const box = $('checks');
  const list = checkList();
  const rows = list.map(renderCheck);
  if (!state.model.states.length) {
    rows.unshift(h('p', { class: 'panel-note' }, 'Write a D2 diagram (A -> B), a Mermaid stateDiagram-v2 or a PlantUML state diagram (A --> B) to begin.'));
  }
  box.replaceChildren(...rows);
}

function renderCheck(c) {
  // during a run, a check without a result yet is being checked (or queued)
  const checking = state.running && c.status === 'pending';
  const el = h('div', { class: 'check ' + c.status + (checking ? ' checking' : ''), 'aria-busy': checking ? 'true' : null });
  el.append(
    h('div', { class: 'check-head' },
      h('span', { class: 'check-title' }, c.title),
      checking
        ? h('span', { class: 'badge' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'checking')
        : h('span', { class: 'badge' }, BADGE[c.status]),
      c.kind === 'ltl' && h('button', { class: 'icon-btn', title: 'Remove this property', 'aria-label': 'Remove property', onclick: () => removeLine(c.line) }, '✕'))
  );
  if (c.formula) {
    el.append(h('code', { class: 'check-formula', title: 'Go to the directive in the source', onclick: () => goToLine(c.line) }, c.formula));
  }
  if (c.summary) el.append(h('div', { class: 'check-summary' }, c.summary));
  if (c.unreachable?.length) {
    el.append(h('div', { class: 'chips' }, c.unreachable.map((n) =>
      h('button', { class: 'chip', onclick: () => focusState(byN(n)) }, byN(n).name))));
  }
  if (c.deadTransitions?.length) {
    el.append(h('div', { class: 'chips' }, c.deadTransitions.map((i) => {
      const t = state.model.transitions[i];
      return h('button', { class: 'chip', title: 'Never taken. Go to it in the source', onclick: () => { focusState(t.src); goToLine(t.line); } },
        `${t.src.name} → ${t.dst.name}${t.label ? ' · ' + t.label : ''}`);
    })));
  }
  (c.traces || []).forEach((t, index) => {
    const active = state.selected?.checkId === c.id && state.selected.index === index;
    el.append(h('button', {
      class: 'btn trace-btn' + (active ? ' active' : ''),
      onclick: () => {
        state.selected = active ? null : { checkId: c.id, index };
        renderAll();
      },
    }, `${active ? '▾' : '▸'} ${t.title} · ${t.steps.length} step${t.steps.length === 1 ? '' : 's'}`));
    if (active) el.append(renderTrace(c, t));
  });
  if (c.stats?.states != null) {
    el.append(h('div', { class: 'check-stats' }, `Spin explored ${c.stats.states} states, ${c.stats.transitions} transitions`));
  }
  return el;
}

function renderTrace(c, t) {
  const m = state.model;
  const ol = h('ol', { class: 'trace' });
  const walked = walkTrace(m, t.steps);
  let prevVals = null;
  walked.forEach((w, k) => {
    if (t.cycleAt !== null && k === t.cycleAt) {
      ol.append(h('li', { class: 'marker' }, '↻ from here it can repeat forever:'));
    }
    // the state(s) entered; for a concurrent composite, also where its regions start
    const main = w.entered[0];
    const title = w.entered.map((s) => s.name).join(' + ');
    let via;
    if (!w.t) via = 'initial state';
    else if (m.concurrent || w.t.src.oc) via = `${w.t.src.name} → ${w.t.dst.name}${w.t.label ? ' · ' + w.t.label : ''}`;
    else via = w.t.label ? '↳ ' + w.t.label : '';
    const vars = formatVars(m, w.vals).filter((v, i) => !prevVals || prevVals[i] !== w.vals[i]);
    prevVals = w.vals;
    ol.append(h('li', { class: t.cycleAt !== null && k >= t.cycleAt ? 'loop' : '', onclick: () => focusState(main) },
      h('span', { class: 'num' }, k + 1),
      h('span', {}, title,
        via && h('span', { class: 'via' }, via),
        vars.length > 0 && h('span', { class: 'vars' }, vars.map((v) => `${v.name} = ${v.value}`).join(', ')))));
  });
  const last = walked[walked.length - 1];
  if (c.kind === 'deadlock') ol.append(h('li', { class: 'marker' }, '✖ no transition can be taken here'));
  else if (c.kind === 'range') ol.append(h('li', { class: 'marker' }, '✖ ' + t.title));
  else if (t.cycleAt === null && last && leafStates(last.active).every((s) => !s.out.length)) ol.append(h('li', { class: 'marker' }, '■ the machine stays here forever'));
  return ol;
}

function renderStates() {
  const m = state.model;
  $('state-count').textContent = m.states.length ? `(${m.states.length})` : '';
  const mk = marker();
  $('initial-note').textContent = !m.states.length
    ? ''
    : m.initialAuto
      ? 'No initial state set: starting from states with no incoming transitions. Click a toggle to choose.'
        : m.lang !== 'd2' && (m.initialSource === 'diagram' || m.finalSource === 'diagram')
        ? `Initial and final states come from [*] in the diagram. Toggles override them with ${mk} @initial / ${mk} @final comments.`
        : `Toggles are saved in the source as ${mk} @initial / ${mk} @final comments.`;
  $('lang').textContent = LANG_NAMES[m.lang] || 'D2';
  $('lang').title = m.lang === 'plantuml'
    ? 'PlantUML state diagram (drawn here with Mermaid, so the layout differs from PlantUML\'s)'
    : 'Detected diagram language';
  const unreachable = new Set(state.results.get('reach')?.unreachable || []);
  const dead = new Set((state.results.get('deadlock')?.traces || []).flatMap((t) => t.end || []));
  $('vars-note').textContent = m.vars.length
    ? 'Variables: ' + m.vars.map((v) => `${v.name} ${v.type === 'bool' ? 'bool' : v.type === 'enum' ? '{' + v.values.join(', ') + '}' : v.lo + '..' + v.hi} = ${formatVars(m, m.vars.map((x) => x.init)).find((x) => x.name === v.name).value}`).join('; ')
    : '';
  $('states').replaceChildren(...m.states.filter((st) => !st.synthetic).map((st) => {
    const isInit = m.initial.includes(st);
    const isFinal = m.final.includes(st);
    return h('li', {},
      h('span', { class: 'name', title: st.region.owner ? `${st.id} (in ${st.region.name})` : st.id, onclick: () => { focusState(st); goToLine(st.line); } },
        st.region.owner && h('span', { class: 'region-mark', 'aria-hidden': 'true' }, '∥ '), st.name),
      dead.has(st.n) && h('span', { class: 'flag dead' }, 'deadlock'),
      unreachable.has(st.n) && h('span', { class: 'flag unreach' }, 'unreachable'),
      h('button', { class: 'toggle' + (isInit ? ' on' : '') + (isInit && m.initialAuto ? ' auto' : ''), 'aria-pressed': String(isInit), title: 'Initial state', onclick: () => toggleState('initial', st) }, 'initial'),
      h('button', { class: 'toggle' + (isFinal ? ' on' : ''), 'aria-pressed': String(isFinal), title: 'Final state: stopping here is not a deadlock', onclick: () => toggleState('final', st) }, 'final'));
  }));
}

function renderLog() {
  const box = $('log');
  if (!state.logs.length) {
    box.replaceChildren(h('p', { class: 'muted' }, 'Nothing yet. Press Verify.'));
    return;
  }
  box.replaceChildren(...state.logs.map((l) =>
    h('details', {}, h('summary', {}, '$ ' + l.title), h('pre', {}, l.text))));
}

// ---- property templates ----------------------------------------------------

const TEMPLATES = [
  ['Custom formula', null],
  ['A always leads to B', (a, b) => `[] (${a} -> <> ${b})`],
  ['A is never entered', (a) => `[] !${a}`],
  ['A is eventually entered', (a) => `<> ${a}`],
  ['A is entered again and again', (a) => `[] <> ${a}`],
  ['B never happens before A', (a, b) => `!${b} W ${a}`],
  ['Once in A, stays in A', (a) => `[] (${a} -> [] ${a})`],
  ['From A, the very next state is B', (a, b) => `[] (${a} -> (${a} U ${b}))`],
];
const ltlRef = (st) => (/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(st.id) && !isLtlOperator(st.id) ? st.id : `"${st.id.replace(/"/g, '')}"`);

function renderTemplates() {
  const tpl = $('tpl');
  if (!tpl.options.length) {
    tpl.replaceChildren(...TEMPLATES.map(([label], k) => h('option', { value: String(k) }, k ? 'Template: ' + label : label)));
  }
  const realStates = state.model.states.filter((st) => !st.synthetic);
  for (const id of ['tplA', 'tplB']) {
    const sel = $(id);
    const prev = sel.value;
    const prevState = prev ? byN(Number(prev)) : null;
    sel.replaceChildren(...realStates.map((st) => h('option', { value: String(st.n) }, `${id === 'tplA' ? 'A' : 'B'} = ${st.name}`)));
    if (prevState && !prevState.synthetic) sel.value = prev;
    else if (id === 'tplB' && realStates.length > 1) sel.value = String(realStates[1].n);
  }
  syncTemplateInputs();
}

function syncTemplateInputs() {
  const fn = TEMPLATES[Number($('tpl').value)]?.[1];
  $('tplA').hidden = !fn;
  $('tplB').hidden = !fn || fn.length < 2;
  $('tplA').parentElement.hidden = !fn;
}

function fillTemplate() {
  syncTemplateInputs();
  const fn = TEMPLATES[Number($('tpl').value)]?.[1];
  const a = byN(Number($('tplA').value)), b = byN(Number($('tplB').value));
  if (fn && a && (fn.length < 2 || b)) $('prop-formula').value = fn(ltlRef(a), b ? ltlRef(b) : '');
}
for (const id of ['tpl', 'tplA', 'tplB']) $(id).addEventListener('change', fillTemplate);

$('add-prop').addEventListener('submit', (e) => {
  e.preventDefault();
  const formula = $('prop-formula').value.trim();
  if (!formula) return;
  addProperty($('prop-name').value.trim(), formula);
  $('prop-name').value = '';
  $('prop-formula').value = '';
  $('tpl').value = '0';
  syncTemplateInputs();
});

// ---------------------------------------------------------------------------
// Diagram: rendered by the real D2 (WebAssembly) or the real Mermaid

const viewport = $('viewport');
const canvas = $('canvas');
let d2 = null;
let mermaidLib = null;
const rendererFailed = {}; // lang -> message, when a renderer cannot be loaded
let mermaidSeq = 0;
let diagramTimer = 0;
let svgIndex = { nodes: new Map(), edges: [], root: null };
const view = { x: 0, y: 0, k: 1, w: 0, h: 0, touched: false };

function scheduleDiagram() {
  clearTimeout(diagramTimer);
  diagramTimer = setTimeout(renderDiagram, 150);
}

function diagramMessage(text) {
  const el = $('diagram-message');
  el.hidden = !text;
  el.textContent = text || '';
}

async function renderD2(source) {
  if (!d2) {
    $('diagram-status').textContent = 'Loading D2…';
    const mod = await import(D2_INDEX_JS_URL);
    d2 = new mod.D2();
  }
  $('diagram-status').textContent = 'Rendering…';
  const result = await d2.compile(source, { layout: 'dagre', pad: 24 });
  return d2.render(result.diagram, { ...result.renderOptions, pad: 24, noXMLTag: true });
}

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = url;
    el.onload = resolve;
    el.onerror = () => reject(new Error(`could not load ${url}`));
    document.head.append(el);
  });
}

// Render-only formatting for Mermaid: turns PlantUML-style "\n" escapes into
// actual <br/> line breaks, and wraps long transition labels at natural phrase
// boundaries ([guard], &&, ||, / action, commas) while avoiding runt lines (< 4 chars).
function wrapLabelSegment(seg, maxLen = 22) {
  const s = seg.trim();
  if (s.length <= maxLen) return [s];

  // Insert split markers before natural phrase boundaries:
  // `[guard]`, `&&`, `||`, `/ action`, and after `, `
  const marked = s
    .replace(/\s+(?=\[)/g, '\u0000')
    .replace(/\s+(?=(?:&&|\|\|)\b|\s*(?:&&|\|\|))/g, (m) => m.replace(/^\s+/, '\u0000'))
    .replace(/\s+(?=\/)/g, '\u0000')
    .replace(/,\s+/g, ',\u0000');

  const phrases = marked.split('\u0000').map((p) => p.trim()).filter(Boolean);
  const lines = [];
  for (const p of phrases) {
    if (!lines.length) {
      lines.push(p);
    } else if (lines[lines.length - 1].length + 1 + p.length <= maxLen) {
      lines[lines.length - 1] += ' ' + p;
    } else {
      lines.push(p);
    }
  }

  // If any single phrase still exceeds maxLen, wrap it at spaces without creating runts
  const wrapped = [];
  for (const line of lines) {
    if (line.length <= maxLen) {
      wrapped.push(line);
      continue;
    }
    const words = line.split(/\s+/);
    const sub = [];
    for (const w of words) {
      if (!sub.length || sub[sub.length - 1].length + 1 + w.length <= maxLen) {
        sub.push(sub.length ? sub.pop() + ' ' + w : w);
      } else {
        sub.push(w);
      }
    }
    wrapped.push(...sub);
  }

  // Eliminate runt lines (< 4 chars) by merging or borrowing a token from the prior line
  for (let i = wrapped.length - 1; i > 0; i--) {
    if (wrapped[i].length >= 4) continue;
    const prev = wrapped[i - 1];
    const sp = prev.lastIndexOf(' ');
    if (prev.length + 1 + wrapped[i].length <= maxLen + 8 || sp <= 0) {
      wrapped[i - 1] = prev + ' ' + wrapped[i];
      wrapped.splice(i, 1);
    } else {
      wrapped[i] = prev.slice(sp + 1) + ' ' + wrapped[i];
      wrapped[i - 1] = prev.slice(0, sp);
    }
  }
  return wrapped;
}

function formatMermaidForRender(source) {
  return source.split('\n').map((line) => {
    const t = line.trim();
    if (!t || t.startsWith('%%')) return line;
    let out = line.replace(/\\n/g, '<br/>');
    const arrow = /^(\s*.+?\s*-->\s*.+?\s*:\s*)(.*)$/.exec(out);
    if (arrow) {
      const label = arrow[2]
        .split(/<br\s*\/?>/i)
        .flatMap((seg) => wrapLabelSegment(seg))
        .join('<br/>');
      out = arrow[1] + label;
    }
    return out;
  }).join('\n');
}

let mermaidSandbox = null;
async function renderMermaid(source) {
  if (!mermaidLib) {
    $('diagram-status').textContent = 'Loading Mermaid…';
    await loadScript(new URL(MERMAID_MIN_URL, import.meta.url).href);
    globalThis.mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'default',
      suppressErrorRendering: true,
      flowchart: {
        wrappingWidth: 260,
      },
      state: {
        wrappingWidth: 260,
      },
      themeVariables: {
        edgeLabelBackground: 'rgba(255, 255, 255, 0.92)',
      },
    });
    mermaidLib = globalThis.mermaid;
  }
  if (!mermaidSandbox) {
    mermaidSandbox = h('div', {
      style: 'position:fixed;left:-99999px;top:0;visibility:hidden;pointer-events:none;',
      'aria-hidden': 'true',
    });
    document.body.append(mermaidSandbox);
  }
  $('diagram-status').textContent = 'Rendering…';
  const { svg } = await mermaidLib.render(`mmd${++mermaidSeq}`, formatMermaidForRender(source), mermaidSandbox);
  mermaidSandbox.replaceChildren();
  return svg;
}

// Renderers handle one job at a time, so renders are queued: while one is in
// flight, only the most recent request is kept.
let rendering = false;
let renderQueued = false;

async function renderDiagram() {
  if (rendering) {
    renderQueued = true;
    return;
  }
  rendering = true;
  // PlantUML is drawn by Mermaid from the translated source (PlantUML needs Java)
  const lang = state.model.lang === 'plantuml' ? 'mermaid' : state.model.lang;
  const source = state.model.lang === 'plantuml' ? state.model.renderSource : editor.value;
  const name = LANG_NAMES[lang];
  let loaded = false;
  try {
    if (source === null || !editor.value.trim()) throw Object.assign(new Error('Nothing to draw.'), { quiet: true });
    if (rendererFailed[lang]) throw new Error(rendererFailed[lang]);
    const svg = await (lang === 'mermaid' ? renderMermaid(source) : renderD2(source));
    loaded = true;
    showSvg(svg, lang);
    diagramMessage('');
  } catch (e) {
    const msg = String(e?.message || e);
    if (e?.quiet) {
      canvas.replaceChildren();
      svgIndex = { nodes: new Map(), edges: [], root: null };
      diagramMessage(msg);
      return;
    }
    loaded = loaded || (lang === 'mermaid' ? !!mermaidLib : !!d2);
    if (!loaded) {
      rendererFailed[lang] = msg;
      diagramMessage(`The ${name} renderer could not be loaded, so the diagram is not shown. Verification still works.\n` + msg);
    } else {
      const hint = lang === 'd2' && /unexpected text after unquoted string/.test(msg)
        ? '\nIn D2, quote labels that contain [guards] or actions: A -> B: "go [x > 0] / x--"\n'
        : '';
      diagramMessage(`${name} could not render this source:\n` + hint + msg);
    }
  } finally {
    $('diagram-status').textContent = '';
    rendering = false;
    if (renderQueued) {
      renderQueued = false;
      renderDiagram();
    }
  }
}

// Mermaid's HTML labels (multi-line state descriptions, notes) contain HTML
// such as an unclosed <br>, which is not well-formed XML. If the strict SVG
// parse fails, parse it as HTML instead, which handles inline SVG.
function parseSvg(text) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = doc.documentElement;
  if (root && root.nodeName.toLowerCase() === 'svg' && !doc.querySelector('parsererror')) return root;
  return new DOMParser().parseFromString(text, 'text/html').querySelector('svg');
}

function showSvg(text, lang) {
  const svg = parseSvg(text);
  if (!svg || svg.nodeName.toLowerCase() !== 'svg') throw new Error('the renderer returned no SVG');
  const vb = (svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
  const w = vb.length === 4 && vb[2] > 0 ? vb[2] : parseFloat(svg.getAttribute('width')) || 800;
  const hgt = vb.length === 4 && vb[3] > 0 ? vb[3] : parseFloat(svg.getAttribute('height')) || 600;
  svg.setAttribute('width', w);
  svg.setAttribute('height', hgt);
  svg.style.maxWidth = 'none';
  if (lang === 'mermaid') {
    // Mermaid's default 20x14 barbEnd arrowheads crowd parallel entry/exit
    // edges on busy states; scale them down via viewBox so every arrow stays legible.
    for (const m of svg.querySelectorAll('marker[id$="barbEnd"], marker[id$="barbEnd-margin"]')) {
      if (!m.getAttribute('viewBox')) m.setAttribute('viewBox', '0 0 20 14');
      m.setAttribute('markerWidth', '11');
      m.setAttribute('markerHeight', '9');
    }
  }
  canvas.replaceChildren(document.importNode(svg, true));
  const sizeChanged = Math.abs(view.w - w) > 1 || Math.abs(view.h - hgt) > 1;
  view.w = w;
  view.h = hgt;
  if (!view.touched || sizeChanged) fitView();
  if (lang === 'mermaid') indexMermaidSvg();
  else indexSvg();
  applyMarks();
}

function fitView() {
  const cw = viewport.clientWidth, ch = viewport.clientHeight;
  if (!view.w || !cw) return;
  view.k = Math.min(cw / view.w, ch / view.h, 1.5);
  view.x = (cw - view.w * view.k) / 2;
  view.y = (ch - view.h * view.k) / 2;
  view.touched = false;
  applyView();
}
function applyView() {
  canvas.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
}
$('fit').addEventListener('click', fitView);
new ResizeObserver(() => {
  if (!view.touched) fitView();
}).observe(viewport);

viewport.addEventListener('wheel', (e) => {
  e.preventDefault();
  const r = viewport.getBoundingClientRect();
  const px = e.clientX - r.left, py = e.clientY - r.top;
  const k = Math.min(8, Math.max(0.05, view.k * Math.exp(-e.deltaY * 0.0015)));
  view.x = px - ((px - view.x) * k) / view.k;
  view.y = py - ((py - view.y) * k) / view.k;
  view.k = k;
  view.touched = true;
  applyView();
}, { passive: false });

let drag = null;
viewport.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  // stop the browser starting a text selection, which would spread over the
  // whole page while the pointer is captured (clicks on states still work)
  e.preventDefault();
  drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
  viewport.setPointerCapture(e.pointerId);
  viewport.classList.add('dragging');
  document.body.classList.add('panning');
});
viewport.addEventListener('pointermove', (e) => {
  if (!drag) return;
  view.x = drag.vx + e.clientX - drag.x;
  view.y = drag.vy + e.clientY - drag.y;
  view.touched = true;
  applyView();
});
const endDrag = () => {
  drag = null;
  viewport.classList.remove('dragging');
  document.body.classList.remove('panning');
};
viewport.addEventListener('pointerup', endDrag);
viewport.addEventListener('pointercancel', endDrag);

// D2 tags each shape/connection <g> with the base64 of its id. Decode those to
// find the SVG element for a state or transition.
function decodeClass(token) {
  try {
    const bin = atob(token.replace(/-/g, '+').replace(/_/g, '/'));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    return text.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&#34;|&quot;/g, '"').replace(/&amp;/g, '&');
  } catch {
    return null;
  }
}

function indexSvg() {
  svgIndex = { nodes: new Map(), edges: [], root: canvas.querySelector('svg') };
  const keys = new Set(state.model.states.map((s) => s.svgKey));
  for (const g of canvas.querySelectorAll('g[class]')) {
    for (const token of g.classList) {
      if (token.length < 2 || token.startsWith('mc-')) continue;
      const id = decodeClass(token);
      if (!id) continue;
      const edge = /^(?:(.+)\.)?\((.+?) (<->|->|<-|--) (.+?)\)\[\d+\]$/.exec(id);
      if (edge) {
        const abs = (x) => (edge[1] ? edge[1] + '.' + x : x).toLowerCase();
        svgIndex.edges.push({ a: abs(edge[2]), b: abs(edge[4]), arrow: edge[3], el: g });
        g.classList.add('mc-el', 'mc-edge');
        break;
      }
      const key = id.toLowerCase();
      if (keys.has(key)) {
        svgIndex.nodes.set(key, g);
        g.classList.add('mc-el', 'mc-node');
        break;
      }
    }
  }
}

// Mermaid ids each state element "<svg id>-state-<state id>-<n>" and numbers
// transition paths edge0, edge1, ... in source order.
function indexMermaidSvg() {
  const root = canvas.querySelector('svg');
  svgIndex = { nodes: new Map(), edges: [], root };
  if (!root) return;
  const prefix = root.id + '-state-';
  const keys = new Set(state.model.states.map((s) => s.svgKey));
  for (const g of root.querySelectorAll('g.node[id]')) {
    if (!g.id.startsWith(prefix)) continue;
    const key = g.id.slice(prefix.length).replace(/-\d+$/, '');
    if (!keys.has(key) || svgIndex.nodes.has(key)) continue;
    svgIndex.nodes.set(key, g);
    g.classList.add('mc-el', 'mc-node');
  }
  const paths = new Map();
  for (const p of root.querySelectorAll('path[data-edge="true"]')) {
    const m = /^edge(\d+)$/.exec(p.getAttribute('data-id') || '');
    if (m) paths.set(Number(m[1]), p);
  }
  // only trust the numbering if it lines up with the transitions we read
  if (paths.size !== state.model.stmtCount) return;
  for (const p of paths.values()) p.classList.add('mc-el', 'mc-edge');
  svgIndex.byStmt = paths;
}

// SVG elements for one step of a trace: Mermaid numbers every arrow, so a step
// lights exactly the arrows it used; for D2, the connections between the states
function stepEdgeEls(w) {
  if (svgIndex.byStmt) return w.stmts.map((i) => svgIndex.byStmt.get(i)).filter(Boolean);
  return w.t ? edgeEls(w.t.src, w.t.dst) : [];
}

function edgeEls(src, dst) {
  return svgIndex.edges.filter((e) => {
    const fwd = e.a === src.svgKey && e.b === dst.svgKey;
    const back = e.a === dst.svgKey && e.b === src.svgKey;
    if (e.arrow === '->') return fwd;
    if (e.arrow === '<-') return back;
    return fwd || back;
  }).map((e) => e.el);
}

function selectedTrace() {
  if (!state.selected) return null;
  const c = state.results.get(state.selected.checkId);
  return c?.traces?.[state.selected.index] || null;
}

function applyMarks() {
  const root = svgIndex.root;
  if (!root || !root.isConnected) return;
  const m = state.model;
  for (const el of root.querySelectorAll('.mc-badge')) el.remove();
  for (const el of root.querySelectorAll('.mc-el')) {
    el.classList.remove('mc-on', 'mc-initial', 'mc-final', 'mc-dead', 'mc-unreach', 'mc-focus');
  }
  const node = (st) => svgIndex.nodes.get(st.svgKey);
  const unreachable = new Set(state.results.get('reach')?.unreachable || []);
  const dead = new Set((state.results.get('deadlock')?.traces || []).flatMap((t) => t.end || []));
  for (const st of m.states) {
    const el = node(st);
    if (!el) continue;
    el.classList.toggle('mc-initial', m.initial.includes(st));
    el.classList.toggle('mc-final', m.final.includes(st));
    el.classList.toggle('mc-unreach', unreachable.has(st.n));
    el.classList.toggle('mc-dead', dead.has(st.n));
  }

  const trace = selectedTrace();
  root.classList.toggle('mc-tracing', !!trace);
  if (!trace) return;
  const visits = new Map(); // svg node -> steps
  walkTrace(m, trace.steps).forEach((w, k) => {
    for (const el of stepEdgeEls(w)) el.classList.add('mc-on');
    for (const st of w.entered) {
      const el = node(st);
      if (!el) continue;
      el.classList.add('mc-on');
      if (!visits.has(el)) visits.set(el, { steps: [], loop: false });
      const v = visits.get(el);
      if (!v.steps.includes(k + 1)) v.steps.push(k + 1);
      if (trace.cycleAt !== null && k >= trace.cycleAt) v.loop = true;
    }
  });
  for (const [el, v] of visits) addBadge(el, v);
}

function addBadge(el, { steps, loop }) {
  if (!el) return;
  try {
    const box = el.getBBox();
    const label = steps.length > 3 ? `${steps[0]}…${steps[steps.length - 1]}` : steps.join(',');
    const r = Math.max(13, 6 + label.length * 4);
    const NS = 'http://www.w3.org/2000/svg';
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'mc-badge' + (loop ? ' loop' : ''));
    g.setAttribute('transform', `translate(${box.x}, ${box.y})`);
    g.setAttribute('pointer-events', 'none');
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('r', r);
    const t = document.createElementNS(NS, 'text');
    t.textContent = label;
    g.append(c, t);
    el.append(g);
  } catch {
    /* badge is decoration only */
  }
}

function focusState(st) {
  if (!st) return;
  const el = svgIndex.nodes.get(st.svgKey);
  if (!el) return;
  for (const x of canvas.querySelectorAll('.mc-focus')) x.classList.remove('mc-focus');
  el.classList.add('mc-focus');
  setTimeout(() => el.classList.remove('mc-focus'), 1800);
  // bring it into view if it is off screen
  const r = el.getBoundingClientRect(), v = viewport.getBoundingClientRect();
  if (r.right < v.left + 20 || r.left > v.right - 20 || r.bottom < v.top + 20 || r.top > v.bottom - 20) {
    view.x += v.left + v.width / 2 - (r.left + r.width / 2);
    view.y += v.top + v.height / 2 - (r.top + r.height / 2);
    view.touched = true;
    applyView();
  }
}

$('clear-trace').addEventListener('click', () => {
  state.selected = null;
  renderAll();
});

// New / clear: empties the source (the drawing, results and trace go with it);
// ---------------------------------------------------------------------------
// Share: the first click puts a "#src=<base64url>" link to the current source
// in the address bar (the same format the guides use, read by sourceFromHash);
// the second click copies it. Any edit to the source resets the button.
let shareUrl = null;
function encodeSource(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function setShareLabel(text, title) {
  const btn = $('share-source');
  if (!btn) return;
  btn.querySelector('.share-label').textContent = text;
  btn.title = title;
}
function resetShare() {
  if (shareUrl === null) return;
  shareUrl = null;
  // the link in the address bar no longer matches the editor
  if (location.hash.startsWith('#src=')) history.replaceState(null, '', location.pathname + location.search);
  setShareLabel('Share', 'Make a link that opens this diagram');
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // older browsers, or clipboard permission refused: copy through a hidden field
    const ta = h('textarea', { 'aria-hidden': 'true', style: 'position:fixed;opacity:0;pointer-events:none' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* not supported */ }
    ta.remove();
    editor.focus({ preventScroll: true });
    return ok;
  }
}
$('share-source').addEventListener('click', async () => {
  if (!editor.value.trim()) {
    setStatus('There is nothing to share yet.', true);
    return;
  }
  if (shareUrl === null) {
    // flush a pending debounced edit so the link has the latest text
    if (inputTimer) { clearTimeout(inputTimer); inputTimer = 0; onSourceChanged(); }
    const url = new URL(location.href);
    url.hash = 'src=' + encodeSource(editor.value);
    shareUrl = url.href;
    history.replaceState(null, '', shareUrl);
    setShareLabel('Copy link', 'Copy the link in the address bar');
    setStatus(shareUrl.length > 8000
      ? `Link ready (${shareUrl.length.toLocaleString()} characters; some apps cut long links). Click Copy link.`
      : 'Link ready in the address bar. Click Copy link to copy it.');
    return;
  }
  if (await copyText(shareUrl)) {
    setShareLabel('Copied', 'The link is on the clipboard');
    setStatus('Link copied. Opening it replaces the editor contents with this diagram.');
  } else {
    setStatus('Could not copy automatically. Copy the link from the address bar.', true);
  }
});

// the core checks stay listed as "not run". Requires a second click within 3s
// when the editor is non-empty, and uses the editor's own edit so Ctrl+Z undoes it.
let clearArmTimer = 0;
const resetClearBtn = () => {
  clearTimeout(clearArmTimer);
  const btn = $('clear-source');
  delete btn.dataset.armed;
  btn.textContent = 'Clear';
};
$('clear-source').addEventListener('click', () => {
  const btn = $('clear-source');
  if (editor.value.trim() && btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = 'Confirm?';
    clearTimeout(clearArmTimer);
    clearArmTimer = setTimeout(resetClearBtn, 3000);
    return;
  }
  resetClearBtn();
  showTab('d2');
  editor.focus();
  editor.select();
  if (!document.execCommand || !document.execCommand('delete')) editor.value = '';
  clearTimeout(inputTimer); // the edit above queued a redundant re-parse
  state.logs = [];
  view.touched = false;
  setStatus('Ctrl+Enter to run');
  onSourceChanged();
});

// ---------------------------------------------------------------------------
// Resizable source pane: drag the handle on its right edge (or focus it and
// use the arrow keys); double-click resets. The width is remembered locally.

const WIDTH_KEY = 'd2-model-checker:source-width';
const layout = document.querySelector('.layout');
const resizer = $('source-resizer');
const SOURCE_MIN = 240; // px
const DIAGRAM_MIN = 280; // px left for the diagram pane
let sourceWidth = null; // px chosen by the user, or null for the default

function clampSourceWidth(px) {
  const checksW = layout.lastElementChild.getBoundingClientRect().width || 360;
  const max = layout.clientWidth - checksW - DIAGRAM_MIN - 2;
  return Math.round(Math.max(SOURCE_MIN, Math.min(px, max)));
}
function applySourceWidth() {
  if (sourceWidth === null) {
    layout.style.removeProperty('--source-w');
  } else {
    layout.style.setProperty('--source-w', clampSourceWidth(sourceWidth) + 'px');
  }
  const now = Math.round(layout.firstElementChild.getBoundingClientRect().width);
  resizer.setAttribute('aria-valuenow', String(now));
}
function setSourceWidth(px, save = true) {
  sourceWidth = px === null ? null : clampSourceWidth(px);
  applySourceWidth();
  if (!save) return;
  try {
    if (sourceWidth === null) localStorage.removeItem(WIDTH_KEY);
    else localStorage.setItem(WIDTH_KEY, String(sourceWidth));
  } catch {
    /* storage unavailable: fine */
  }
}

resizer.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  resizer.setPointerCapture(e.pointerId);
  resizer.classList.add('dragging');
  document.body.classList.add('resizing');
  const left = layout.getBoundingClientRect().left;
  const move = (ev) => setSourceWidth(ev.clientX - left, false);
  const end = () => {
    resizer.removeEventListener('pointermove', move);
    resizer.removeEventListener('pointerup', end);
    resizer.removeEventListener('pointercancel', end);
    resizer.classList.remove('dragging');
    document.body.classList.remove('resizing');
    if (sourceWidth !== null) setSourceWidth(sourceWidth); // save once, at the end
  };
  resizer.addEventListener('pointermove', move);
  resizer.addEventListener('pointerup', end);
  resizer.addEventListener('pointercancel', end);
});
resizer.addEventListener('dblclick', () => setSourceWidth(null));
resizer.addEventListener('keydown', (e) => {
  const step = e.shiftKey ? 80 : 20;
  const cur = layout.firstElementChild.getBoundingClientRect().width;
  if (e.key === 'ArrowLeft') setSourceWidth(cur - step);
  else if (e.key === 'ArrowRight') setSourceWidth(cur + step);
  else if (e.key === 'Home') setSourceWidth(SOURCE_MIN);
  else if (e.key === 'Enter') setSourceWidth(null);
  else return;
  e.preventDefault();
});
// keep the remembered width within bounds when the window is resized
window.addEventListener('resize', applySourceWidth);

try {
  const saved = Number(localStorage.getItem(WIDTH_KEY));
  if (saved > 0) sourceWidth = saved;
} catch {
  /* ignore */
}
applySourceWidth();

// ---------------------------------------------------------------------------
// Examples and startup

const picker = $('example');
for (const [k, ex] of EXAMPLES.entries()) picker.append(h('option', { value: String(k) }, ex.name));
picker.addEventListener('change', async () => {
  const ex = EXAMPLES[Number(picker.value)];
  picker.value = '';
  if (!ex) return;
  try {
    view.touched = false;
    setSource(await ex.load());
  } catch (e) {
    setStatus(`Could not load example: ${e.message}`, true);
  }
});

// "#src=<base64url of UTF-8 text>" opens that diagram (used by the guide pages)
function sourceFromHash() {
  const m = /^#src=([A-Za-z0-9_-]+)/.exec(location.hash);
  if (!m) return null;
  try {
    const bin = atob(m[1].replace(/-/g, '+').replace(/_/g, '/'));
    const text = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    history.replaceState(null, '', location.pathname + location.search);
    return text;
  } catch {
    return null;
  }
}
window.addEventListener('hashchange', () => {
  const text = sourceFromHash();
  if (text !== null) {
    view.touched = false;
    setSource(text);
  }
});

// "?example=<file>" opens a file from public-examples/: examples that are only
// reachable by link (the page does not list them). The name is a plain file
// name; without an extension, .puml, .mmd, .d2 and .txt are tried in turn.
const PUBLIC_EXAMPLE_EXTS = ['.puml', '.mmd', '.d2', '.txt'];
async function sourceFromExampleParam() {
  const params = new URLSearchParams(location.search);
  const name = params.get('example');
  if (name === null) return null;
  // drop the parameter so a reload keeps the user's edits (bookmarks keep it)
  params.delete('example');
  const rest = params.toString();
  history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.length > 120) {
    setStatus(`"${name}" is not a valid example name: use only letters, digits, ".", "_" and "-".`, true);
    return null;
  }
  const names = /\.[A-Za-z0-9]+$/.test(name) ? [name] : PUBLIC_EXAMPLE_EXTS.map((ext) => name + ext);
  for (const file of names) {
    try {
      const resp = await fetch(new URL(`../public-examples/${file}`, import.meta.url));
      if (resp.ok) return await resp.text();
    } catch {
      /* try the next extension */
    }
  }
  setStatus(`Could not find the example "${name}" in public-examples/.`, true);
  return null;
}

let initial = sourceFromHash();
if (initial === null) initial = await sourceFromExampleParam();
if (initial === null) {
  try {
    initial = localStorage.getItem(STORE_KEY);
  } catch {
    /* ignore */
  }
}
// with nothing saved, start on the Car example
const DEFAULT_EXAMPLE = EXAMPLES.find((e) => e.name.startsWith('Car')) || EXAMPLES[0];
setSource(initial && initial.trim() ? initial : await DEFAULT_EXAMPLE.load());
