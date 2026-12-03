// Model-checking settings are written as comments in the diagram source, so
// the file stays a valid diagram:
//   @initial: Idle
//   @final: Done, Cancelled
//   @ltl progress: [] (Submitted -> <> Done)
//   @var coins: 0..3                 (see expr.js)
//   @concurrent: Car                 (D2: Car's child containers run in parallel)
// The comment marker differs per language (# in D2, %% in Mermaid, ' in PlantUML).

export function newDirectives() {
  return { initial: null, final: null, ltl: [], vars: [], concurrent: [] };
}

/** Matches a directive comment line in any of the languages. */
export const DIRECTIVE_LINE = /^\s*(?:#|%%|')\s*@(initial|start|final|end|ltl|var|concurrent)\b/i;

/**
 * Record the directive in `body` (comment text without its marker), if any.
 */
export function parseDirective(body, line, directives) {
  const m = /^@([A-Za-z]+)(?:\s+([A-Za-z_]\w*))?\s*:\s*(.*)$/.exec(body.trim());
  if (!m) return;
  const kind = m[1].toLowerCase();
  const rest = m[3].trim();
  const list = () =>
    (rest.match(/"[^"]*"|[^,]+/g) || [])
      .map((x) => x.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean)
      .map((id) => ({ id, line }));
  if (kind === 'initial' || kind === 'start') {
    directives.initial = (directives.initial || []).concat(list());
  } else if (kind === 'final' || kind === 'end') {
    directives.final = (directives.final || []).concat(list());
  } else if (kind === 'ltl') {
    if (rest) directives.ltl.push({ name: m[2] || null, formula: rest, line });
  } else if (kind === 'var') {
    // a note may follow the spec as another comment: "@var t: 0..400 ' scaled up by 10"
    directives.vars.push({ name: m[2] || null, spec: rest.replace(/\s+(?:#|%%|'|\/\/).*$/, ''), line });
  } else if (kind === 'concurrent') {
    directives.concurrent.push(...list());
  }
}
