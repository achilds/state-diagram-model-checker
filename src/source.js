// Picks the right reader for the diagram source: D2, Mermaid or PlantUML.

import { parseD2, nodeKey, formatId } from './d2parse.js';
import { parseMermaid } from './mermaidparse.js';
import { parsePlantUml } from './plantumlparse.js';
import { newDirectives } from './directives.js';

const MERMAID_OTHER = /^(flowchart|graph|sequenceDiagram|classDiagram|erDiagram|journey|gantt|pie|gitGraph|mindmap|timeline|quadrantChart|requirementDiagram|sankey|xychart|block|architecture|kanban|packet|C4\w*)\b/;

/** 'mermaid' | 'mermaid-other' | 'plantuml' | 'plantuml-other' | 'd2' */
export function detectLanguage(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.some((l) => /^\s*@startuml\b/i.test(l))) {
    // like PlantUML itself: a state diagram is one that uses [*] or "state"
    return /\[\*\]|^\s*state\s/m.test(text) ? 'plantuml' : 'plantuml-other';
  }
  let k = 0;
  while (k < lines.length && lines[k].trim() === '') k++;
  if (k < lines.length && lines[k].trim() === '---') {
    k++;
    while (k < lines.length && lines[k].trim() !== '---') k++;
    k++;
  }
  for (; k < lines.length; k++) {
    const s = lines[k].trim();
    if (s === '' || s.startsWith('%%')) continue;
    if (/^stateDiagram(-v2)?\b/.test(s)) return 'mermaid';
    if (MERMAID_OTHER.test(s) && !/[:{]|->/.test(s.replace(MERMAID_OTHER, ''))) return 'mermaid-other';
    return 'd2';
  }
  return 'd2';
}

export function parseSource(text) {
  const lang = detectLanguage(text);
  if (lang === 'mermaid') return parseMermaid(text);
  if (lang === 'plantuml') return parsePlantUml(text);
  if (lang === 'mermaid-other' || lang === 'plantuml-other') {
    const plant = lang === 'plantuml-other';
    return {
      lang: plant ? 'plantuml' : 'mermaid',
      nodes: new Map(),
      edges: [],
      directives: newDirectives(),
      nonStateShapes: new Set(),
      warnings: [],
      errors: [{
        line: 1,
        message: plant
          ? 'Only PlantUML state diagrams can be checked. A state diagram uses [*] or "state" declarations.'
          : 'Only Mermaid state diagrams (stateDiagram-v2) can be checked, not other Mermaid diagram types.',
      }],
    };
  }
  const g = parseD2(text);
  g.lang = 'd2';
  g.regions = d2Regions(g);
  return g;
}

// D2 has no notation for concurrency, so "# @concurrent: Car" says that the
// containers directly inside Car are regions that run in parallel. Each state
// belongs to the innermost such region around it.
function d2Regions(g) {
  const regions = new Map();
  const regionOf = new Map(); // container key -> region object
  for (const ref of g.directives.concurrent) {
    const key = nodeKey(ref.id);
    const oc = g.nodes.get(key);
    if (!oc) {
      (g.errors ||= []).push({ line: ref.line, message: `@concurrent: "${ref.id}" is not a container in this diagram.` });
      continue;
    }
    const kids = [...g.nodes.values()].filter((n) => n.children > 0 && n.segs.length === oc.segs.length + 1 &&
      nodeKey(formatId(n.segs.slice(0, -1))) === oc.key);
    if (kids.length < 2) {
      g.warnings.push({ line: ref.line, message: `@concurrent: "${ref.id}" needs at least two containers inside it, one per region.` });
      continue;
    }
    const list = kids.map((n) => ({ name: n.id, states: [], initial: [], final: [] }));
    kids.forEach((n, k) => regionOf.set(n.key, list[k]));
    regions.set(oc.key, list);
  }
  if (!regions.size) return regions;
  const nonState = g.nonStateShapes || new Set();
  const used = new Set();
  for (const e of g.edges) used.add(e.src).add(e.dst);
  for (const key of regions.keys()) used.add(key);
  for (const ref of [...(g.directives.initial || []), ...(g.directives.final || [])]) used.add(nodeKey(ref.id));
  for (const n of g.nodes.values()) {
    if (n.children === 0 && !nonState.has(n.shape || '')) used.add(n.key);
  }
  for (const key of used) {
    const n = g.nodes.get(key);
    if (!n) continue;
    for (let k = n.segs.length - 1; k > 0; k--) {
      const r = regionOf.get(nodeKey(formatId(n.segs.slice(0, k))));
      if (r) {
        r.states.push(key);
        break;
      }
    }
  }
  return regions;
}
