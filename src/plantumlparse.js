// Reads a PlantUML state diagram (@startuml ... @enduml).
//
// PlantUML's state syntax is close to Mermaid's, so the source is rewritten
// line for line into a Mermaid stateDiagram-v2 and read by mermaidparse.js.
// Keeping one output line per input line means line numbers in messages and
// "go to line" still point into the PlantUML text, and Mermaid (which also
// draws the diagram, since PlantUML itself needs Java) numbers the
// transitions in the same order they appear in the PlantUML source.
//
// Mapped:   [*], -->/->/-down->/-[#red]-> and other arrow styles, <-- arrows,
//           state "Long name" as X, state X as "Long name", X : description,
//           composites { }, <<choice>>/<<fork>>/<<join>>, <<start>>/<<end>>
//           (drawn and read as [*]), concurrent regions (-- or ||), colours.
// Ignored:  notes, skinparam, title/legend/header/footer, hide/show, !directives.
// Comments: ' line comments and /' block '/ comments; @initial/@final/@ltl
//           directives may be written in either.

import { parseMermaid } from './mermaidparse.js';

/** Mermaid-safe id for a PlantUML state name. */
export const plantKey = (name) => {
  const s = String(name).trim().replace(/^"(.*)"$/, '$1').replace(/[^A-Za-z0-9_]/g, '_');
  return s || '_';
};

export const ARROW = /^(\[\*\]|"[^"]*"|[\w.]+)(?:\[H\*?\])?\s*(<)?([-.=]+(?:\[[^\]]*\])?(?:left|right|up|down|le|ri|do|l|r|u|d)?(?:\[[^\]]*\])?[-.=]*)(>)?\s*(\[\*\]|"[^"]*"|[\w.]+)(\[H\*?\])?(?:\s*<<[^>]*>>)?(?:\s*#\S+)?\s*(?::\s*(.*))?$/;
const IGNORE = /^(skinparam\b|hide\b|show\b|scale\b|title\b|caption\b|header\b|footer\b|center\s+header\b|right\s+footer\b|left\s+header\b|!|allowmixing\b|set\s|mainframe\b|sprite\b|style\b)/i;
const BLOCKS = [
  [/^skinparam\b.*\{$/i, /^\}$/],
  [/^(legend\b|title$)/i, /^end\s*(legend|title)$/i],
  [/^(header|footer)$/i, /^end\s*(header|footer)$/i],
  [/^<style>/i, /^<\/style>/i],
];

/**
 * Translate PlantUML to Mermaid. Returns { mermaid, labels, warnings }.
 * `labels` maps the Mermaid id to the PlantUML name where they differ.
 */
export function plantumlToMermaid(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const labels = new Map();
  const bidiLines = new Set();
  const warnings = [];
  const warned = new Set();
  const warn = (key, message, line) => {
    if (warned.has(key)) return;
    warned.add(key);
    warnings.push({ message, line });
  };
  const pseudo = new Map(); // <<start>>/<<end>> state ids -> '[*]'
  const ref = (name, line) => {
    if (name === '[*]') return name;
    const k = plantKey(name);
    if (pseudo.has(k)) return '[*]';
    const plain = name.replace(/^"(.*)"$/, '$1');
    if (k !== plain && !labels.has(k)) labels.set(k, plain);
    return k;
  };

  // <<start>>/<<end>> states may be used before they are declared
  for (const l of lines) {
    const m = /^\s*state\s+("[^"]*"|[\w.]+)(?:\s+as\s+("[^"]*"|[\w.]+))?\s*<<(start|end)>>/i.exec(l);
    if (m) pseudo.set(plantKey(m[2] && !m[2].startsWith('"') ? m[2] : m[1]), '[*]');
  }

  let started = false, ended = false;
  let blockEnd = null; // regex that ends the block being skipped
  let inComment = false;

  for (let k = 0; k < lines.length; k++) {
    const line = k + 1;
    let s = lines[k].trim();
    let o = '';

    if (inComment) {
      const end = s.indexOf("'/");
      const body = end >= 0 ? s.slice(0, end) : s;
      if (/^\s*@\w+/.test(body)) o = '%% ' + body.trim();
      if (end >= 0) inComment = false;
      out.push(o);
      continue;
    }
    if (s.startsWith("/'")) {
      const end = s.indexOf("'/", 2);
      const body = (end >= 0 ? s.slice(2, end) : s.slice(2)).trim();
      if (body.startsWith('@')) o = '%% ' + body;
      if (end < 0) inComment = true;
      out.push(o);
      continue;
    }
    if (s.startsWith("'")) {
      const body = s.slice(1).trim();
      out.push(body.startsWith('@') ? '%% ' + body : '');
      continue;
    }
    if (!started) {
      if (/^@startuml\b/i.test(s)) {
        started = true;
        o = 'stateDiagram-v2';
      }
      out.push(o);
      continue;
    }
    if (ended || s === '') {
      out.push('');
      continue;
    }
    if (/^@enduml\b/i.test(s)) {
      ended = true;
      out.push('');
      continue;
    }
    if (blockEnd) {
      if (blockEnd.test(s)) blockEnd = null;
      out.push('');
      continue;
    }
    const block = BLOCKS.find(([start]) => start.test(s));
    if (block) {
      blockEnd = block[1];
      out.push('');
      continue;
    }
    if (/^note\b/i.test(s) || /^end\s*note\b/i.test(s)) {
      // single-line notes have ":" ; floating ones are note "..." as N
      if (!/^end/i.test(s) && !/:/.test(s) && !/^note\s+"/i.test(s)) blockEnd = /^end\s*note\b/i;
      out.push('');
      continue;
    }
    if (/^(left\s+to\s+right|top\s+to\s+bottom)\s+direction$/i.test(s)) {
      out.push(/^left/i.test(s) ? 'direction LR' : 'direction TB');
      continue;
    }
    if (IGNORE.test(s)) {
      if (/^!include/i.test(s)) warn('include', '!include is not followed; only this file is checked.', line);
      out.push('');
      continue;
    }
    if (s === '}') {
      out.push('}');
      continue;
    }
    if (/^(--+|\|\|)$/.test(s)) {
      out.push('--');
      continue;
    }

    let m;
    if ((m = /^state\s+("[^"]*"|[\w.]+)(?:\s+as\s+("[^"]*"|[\w.]+))?(.*)$/i.exec(s))) {
      // state Name | state "Label" as Id | state Id as "Label"  [<<stereo>>] [#colour] [: desc] [{]
      let id = m[1], label = null;
      if (m[2]) {
        if (m[1].startsWith('"')) { label = m[1].slice(1, -1); id = m[2]; }
        else if (m[2].startsWith('"')) { label = m[2].slice(1, -1); id = m[1]; }
        else { id = m[2]; label = m[1]; }
      } else if (id.startsWith('"')) {
        label = id.slice(1, -1);
      }
      let rest = m[3].trim();
      const brace = /\{$/.test(rest);
      if (brace) rest = rest.slice(0, -1).trim();
      const stereo = /<<\s*(\w+)\s*>>/.exec(rest)?.[1].toLowerCase() || null;
      const desc = /:\s*(.*)$/.exec(rest)?.[1] ?? null;
      const key = plantKey(id);
      if (stereo === 'start' || stereo === 'end') {
        out.push(''); // read and drawn as [*]
        continue;
      }
      if (stereo === 'history' || stereo === 'deephistory') {
        warn('history', 'History states are not modelled; entering a composite always starts at its [*].', line);
      }
      if (label === null && key !== id) label = id;
      const decl = label !== null ? `state "${label.replace(/"/g, "'")}" as ${key}` : `state ${key}`;
      if (brace) out.push(decl + ' {');
      else if (stereo === 'choice' || stereo === 'fork' || stereo === 'join') out.push(`state ${key} <<${stereo}>>`);
      else if (desc !== null && label === null) out.push(`${key} : ${desc}`);
      else out.push(decl);
      if (label !== null && !labels.has(key)) labels.set(key, label);
      continue;
    }
    if ((m = ARROW.exec(s)) && (m[2] || m[4])) {
      if (/\[[^\]]*\bhidden\b/i.test(m[3])) {
        out.push(''); // -[hidden]-> only steers PlantUML's layout; it is not a transition
        continue;
      }
      if (/\[H\*?\]/.test(s)) warn('history', 'History states ([H], [H*]) are not modelled; entering a composite always starts at its [*].', line);
      let src = ref(m[1], line), dst = ref(m[5], line);
      if (m[2] && m[4] && src !== '[*]' && dst !== '[*]') bidiLines.add(line);
      else if (m[2] && !m[4]) [src, dst] = [dst, src];
      const label = m[7] ? m[7].trim() : '';
      out.push(`${src} --> ${dst}${label ? ' : ' + label : ''}`);
      continue;
    }
    if ((m = /^("[^"]*"|[\w.]+)\s*:\s*(.*)$/.exec(s))) {
      out.push(`${ref(m[1], line)} : ${m[2]}`);
      continue;
    }
    if (/^[\w.]+$/.test(s)) {
      out.push(ref(s, line));
      continue;
    }
    warn('line:' + line, `Line not understood, ignored: ${s.slice(0, 60)}`, line);
    out.push('');
  }

  // PlantUML lets a composite state carry description lines ("Busy : entry /
  // x"), but Mermaid rejects them ("Group nodes can only have label"). They are
  // display text only, so blank them (keeping line numbers) wherever the
  // composite is declared, before or after its description.
  const composites = new Set();
  for (const l of out) {
    const c = /^state\s+(?:"[^"]*"\s+as\s+)?([\w.]+)\s*\{$/.exec(l);
    if (c) composites.add(c[1]);
  }
  if (composites.size) {
    for (let k = 0; k < out.length; k++) {
      const d = /^([\w.]+)\s*:/.exec(out[k]);
      if (d && composites.has(d[1])) out[k] = '';
    }
  }

  if (!started) warnings.unshift({ line: 1, message: 'Expected "@startuml" before the diagram.' });
  return { mermaid: out.join('\n'), labels, warnings, bidiLines };
}

export function parsePlantUml(text) {
  const { mermaid, labels, warnings, bidiLines } = plantumlToMermaid(text);
  const g = parseMermaid(mermaid, { bidiLines });
  for (const [key, label] of labels) {
    const n = g.nodes.get(key);
    if (n && n.label === null) n.label = label;
  }
  // mermaidparse's own warnings refer to the Mermaid wording; the header one
  // is already covered by the @startuml check
  g.warnings = [...warnings, ...g.warnings.filter((w) => !/stateDiagram-v2/.test(w.message))];
  g.lang = 'plantuml';
  g.renderSource = mermaid;
  g.keyOf = plantKey;
  return g;
}
