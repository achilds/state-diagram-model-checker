// A small D2 reader that extracts the state-transition graph from D2 source:
// shapes that take part in a connection become states, connections become
// transitions. It understands the subset of D2 that state diagrams use
// (nested containers, connection chains, quoted keys, block strings, classes,
// style blocks) and skips everything else. Rendering is done by the real D2.
//
// Model-checking settings live in D2 comments so the file stays valid D2:
//   # @initial: Idle
//   # @final: Done, Cancelled
//   # @ltl progress: [] (Submitted -> <> Done)

import { newDirectives, parseDirective } from './directives.js';

const RESERVED = new Set([
  'label', 'shape', 'icon', 'style', 'class', 'classes', 'vars', 'direction', 'near',
  'width', 'height', 'tooltip', 'link', 'constraint', 'top', 'left',
  'grid-rows', 'grid-columns', 'grid-gap', 'vertical-gap', 'horizontal-gap',
  'source-arrowhead', 'target-arrowhead', 'layers', 'scenarios', 'steps',
]);
const BLOCK_RESERVED = new Set(['style', 'classes', 'vars']);
const BOARDS = new Set(['layers', 'scenarios', 'steps']);
const NON_STATE_SHAPES = new Set(['text', 'image', 'sql_table', 'class', 'code']);

const ARROW = /(<-+>|<-+|-+>|--+)/y;

export function nodeKey(id) {
  return id.toLowerCase();
}

export function formatId(segs) {
  return segs.map((s) => (/^[\w \-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`)).join('.');
}

class Parser {
  constructor(text) {
    this.s = text.replace(/\r\n?/g, '\n');
    this.i = 0;
    this.lineStarts = [0];
    for (let k = 0; k < this.s.length; k++) if (this.s[k] === '\n') this.lineStarts.push(k + 1);
    this.nodes = new Map();
    this.edges = [];
    this.directives = newDirectives();
    this.warnings = [];
    this.warned = new Set();
  }

  lineAt(idx) {
    let lo = 0, hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= idx) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  warn(key, message, line) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.warnings.push({ message, line });
  }

  skipSpaces() {
    while (this.i < this.s.length && (this.s[this.i] === ' ' || this.s[this.i] === '\t')) this.i++;
  }

  toLineEnd() {
    const e = this.s.indexOf('\n', this.i);
    const end = e < 0 ? this.s.length : e;
    const text = this.s.slice(this.i, end);
    this.i = end;
    return text;
  }

  arrowAt(idx) {
    ARROW.lastIndex = idx;
    const m = ARROW.exec(this.s);
    return m ? m[1] : null;
  }

  quoted() {
    const q = this.s[this.i++];
    let out = '';
    while (this.i < this.s.length && this.s[this.i] !== q) {
      let c = this.s[this.i++];
      if (c === '\\' && q === '"' && this.i < this.s.length) {
        c = this.s[this.i++];
        out += c === 'n' ? '\n' : c;
      } else if (c === '\n') {
        break; // unterminated string: stop at the line end
      } else {
        out += c;
      }
    }
    this.i++;
    return out;
  }

  // |...|, ||...||, |`...`| and tagged forms such as |md ... |
  blockString() {
    const m = /^\|[|`'"]*/.exec(this.s.slice(this.i, this.i + 8));
    const closer = [...m[0]].reverse().join('');
    const start = this.i + m[0].length;
    const end = this.s.indexOf(closer, start);
    if (end < 0) {
      this.i = this.s.length;
      return '';
    }
    this.i = end + closer.length;
    return this.s.slice(start, end).replace(/^[a-z0-9]+\s/i, '').trim();
  }

  keyPath() {
    const segs = [];
    for (;;) {
      this.skipSpaces();
      const c = this.s[this.i];
      let seg;
      if (c === '"' || c === "'") {
        seg = this.quoted();
      } else {
        const start = this.i;
        while (this.i < this.s.length) {
          const ch = this.s[this.i];
          if ('.:;{}\n'.includes(ch)) break;
          if (ch === '#' && (this.i === start || /\s/.test(this.s[this.i - 1]))) break;
          if ((ch === '-' || ch === '<') && this.arrowAt(this.i)) break;
          this.i++;
        }
        seg = this.s.slice(start, this.i).trim();
        if (seg === '') return segs.length ? segs : null;
      }
      segs.push(seg);
      this.skipSpaces();
      if (this.s[this.i] === '.') this.i++;
      else return segs;
    }
  }

  value() {
    const c = this.s[this.i];
    if (c === '"' || c === "'") return this.quoted();
    const start = this.i;
    while (this.i < this.s.length) {
      const ch = this.s[this.i];
      if (ch === '\n' || ch === ';' || ch === '}') break;
      if (ch === '{' && this.s[this.i - 1] !== '$') break;
      if (ch === '$' && this.s[this.i + 1] === '{') {
        const e = this.s.indexOf('}', this.i);
        this.i = e < 0 ? this.s.length : e + 1;
        continue;
      }
      if (ch === '#' && /\s/.test(this.s[this.i - 1])) break;
      this.i++;
    }
    return this.s.slice(start, this.i).trim().replace(/\\n/g, '\n');
  }

  // Skip a balanced { ... } or [ ... ] starting at the opening bracket.
  skipBalanced() {
    let depth = 0;
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === '"' || c === "'") {
        this.quoted();
        continue;
      }
      if (c === '|') {
        this.blockString();
        continue;
      }
      if (c === '#' && (this.i === 0 || /\s/.test(this.s[this.i - 1]))) {
        this.toLineEnd();
        continue;
      }
      if (c === '{' || c === '[') depth++;
      if (c === '}' || c === ']') {
        depth--;
        if (depth <= 0) {
          this.i++;
          return;
        }
      }
      this.i++;
    }
  }

  // Skip the rest of a statement we do not interpret.
  skipStatement() {
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === '\n' || c === ';' || c === '}') return;
      if (c === '{' || c === '[') {
        this.skipBalanced();
        continue;
      }
      if (c === '"' || c === "'") {
        this.quoted();
        continue;
      }
      if (c === '|') {
        this.blockString();
        continue;
      }
      this.i++;
    }
  }

  comment() {
    const line = this.lineAt(this.i);
    const text = this.toLineEnd().trim();
    parseDirective(text.replace(/^#+/, ''), line, this.directives);
  }

  resolve(ctx, segs) {
    const out = [...ctx];
    for (const s of segs) {
      if (s === '_') out.pop();
      else out.push(s);
    }
    return out;
  }

  node(segs, line) {
    const id = formatId(segs);
    const key = nodeKey(id);
    let n = this.nodes.get(key);
    if (!n) {
      n = { key, id, segs, label: null, shape: null, line, children: 0 };
      this.nodes.set(key, n);
      if (segs.length > 1) {
        const parent = this.node(segs.slice(0, -1), line);
        parent.children++;
      }
    }
    return n;
  }

  // owner: { kind: 'node'|'edge'|'none', node?, edges? }
  map(ctx, nested, owner) {
    for (;;) {
      while (this.i < this.s.length && /[\s;]/.test(this.s[this.i])) this.i++;
      if (this.i >= this.s.length) return;
      const c = this.s[this.i];
      if (c === '}') {
        this.i++;
        if (nested) return;
        continue;
      }
      if (c === '#') {
        this.comment();
        continue;
      }
      if (this.s.startsWith('"""', this.i)) {
        const e = this.s.indexOf('"""', this.i + 3);
        this.i = e < 0 ? this.s.length : e + 3;
        continue;
      }
      const before = this.i;
      this.statement(ctx, owner);
      if (this.i === before) this.i++; // never stall on unexpected input
    }
  }

  statement(ctx, owner) {
    const line = this.lineAt(this.i);
    const c = this.s[this.i];
    // edge references "(a -> b)[0]...", globs, filters and spreads are not modelled
    if (c === '(' || c === '*' || c === '&' || c === '!' || this.s.startsWith('...', this.i)) {
      this.skipStatement();
      return;
    }

    const paths = [];
    const arrows = [];
    for (;;) {
      const path = this.keyPath();
      if (!path) {
        this.skipStatement();
        return;
      }
      paths.push(path);
      this.skipSpaces();
      const arrow = this.arrowAt(this.i);
      if (!arrow) break;
      arrows.push(arrow);
      this.i += arrow.length;
    }

    let label = null;
    let hasBlock = false;
    this.skipSpaces();
    if (this.s[this.i] === ':') {
      this.i++;
      this.skipSpaces();
      const v = this.s[this.i];
      if (v === '|') label = this.blockString();
      else if (v === '[') this.skipBalanced();
      else if (v !== '{' && v !== undefined) label = this.value();
      this.skipSpaces();
    }
    if (this.s[this.i] === '{') hasBlock = true;
    const block = (c2, o) => {
      if (!hasBlock) return;
      this.i++;
      this.map(c2, true, o);
    };
    const skipBlock = () => {
      if (hasBlock) this.skipBalanced();
    };

    if (paths.some((p) => p.some((s) => s.includes('*')))) {
      skipBlock();
      return;
    }

    if (arrows.length) {
      if (owner.kind !== 'node') {
        skipBlock();
        return;
      }
      const ends = paths.map((p) => this.node(this.resolve(ctx, p), line));
      const made = [];
      for (let k = 0; k < arrows.length; k++) {
        const a = arrows[k];
        const fwd = a.endsWith('>');
        const back = a.startsWith('<');
        const A = ends[k], B = ends[k + 1];
        const base = { label, line, arrow: a };
        if (fwd || !back) made.push({ ...base, src: A.key, dst: B.key });
        if (back || !fwd) made.push({ ...base, src: B.key, dst: A.key });
        if (!fwd && !back) {
          this.warn('undirected', `Undirected connection (${a}) is treated as a transition in both directions.`, line);
        }
      }
      const edgeOwner = { kind: 'edge', edges: made };
      block(ctx, edgeOwner);
      this.edges.push(...made);
      return;
    }

    const segs = paths[0];
    const first = segs[0].toLowerCase();
    const last = segs[segs.length - 1].toLowerCase();
    let r = -1;
    if (segs.length === 1 && BOARDS.has(first) && hasBlock && label === null) {
      r = 0;
    } else {
      const blkIdx = segs.findIndex((s) => BLOCK_RESERVED.has(s.toLowerCase()));
      if (blkIdx >= 0) r = blkIdx;
      else if (RESERVED.has(last) && !BOARDS.has(last)) r = segs.length - 1;
    }
    if (r >= 0) {
      const kw = segs[r].toLowerCase();
      let target = null;
      if (r === 0) {
        target = owner;
      } else if (owner.kind === 'node') {
        target = { kind: 'node', node: this.node(this.resolve(ctx, segs.slice(0, r)), line) };
      }
      if (target && r === segs.length - 1 && label !== null) {
        if (kw === 'label') {
          if (target.kind === 'node' && target.node) target.node.label = label;
          if (target.kind === 'edge') for (const e of target.edges) e.label = label;
        } else if (kw === 'shape' && target.kind === 'node' && target.node) {
          target.node.shape = label.toLowerCase();
        }
      }
      if (r === 0 && BOARDS.has(kw) && owner.kind === 'node' && !owner.node) {
        this.warn('boards', `"${kw}" boards are ignored; only the root diagram is checked.`, line);
      }
      skipBlock();
      return;
    }

    if (owner.kind !== 'node') {
      skipBlock();
      return;
    }
    const n = this.node(this.resolve(ctx, segs), line);
    if (label !== null) n.label = label;
    block(n.segs, { kind: 'node', node: n });
  }

  result() {
    return {
      nodes: this.nodes,
      edges: this.edges,
      directives: this.directives,
      warnings: this.warnings,
    };
  }
}

/** Parse D2 source into { nodes: Map, edges: [], directives, warnings }. */
export function parseD2(text) {
  const p = new Parser(text);
  p.map([], false, { kind: 'node', node: null });
  const g = p.result();
  g.nonStateShapes = NON_STATE_SHAPES;
  return g;
}

/** First line of a D2 label, for compact display. */
export function shortLabel(node) {
  const raw = node.label ?? node.segs[node.segs.length - 1];
  const first = String(raw).split('\n')[0].trim();
  return first || node.id;
}
