

https://github.com/user-attachments/assets/92b3d2dd-3b1e-489f-9305-d543b8e4f01b

----

[![State Diagram Verifier](https://github.com/user-attachments/assets/69abf607-2273-427d-b88d-bfa7304541bd)](https://achilds.github.io/state-diagram-model-checker/)

I've wanted this tool for a long time - a formal checker for state-transition diagrams written in diagramming languages; [D2](https://d2lang.com), [Mermaid](https://mermaid.js.org/syntax/stateDiagram.html) and [PlantUML](https://plantuml.com/state-diagram). This tool turns the diagram into a Promela model and runs it through Spin model checker - entirely in the browser.

I've added support for variables, property definitions, and a few useful constructs when missing from the respective diagram language (details in the [Annotation Language guide](https://achilds.github.io/state-diagram-model-checker/docs/annotations.html)) This supports in-line definitions of properties for checking, e.g; State A before B, never in both state A && B, var_value>1 when in state B, etc.

Verification is powered by [Spin](https://spinroot.com/spin/whatispin.html), run within your browser.  Spin is under BSD 3-Clause, Copyright © 2016–2020 Gerard J. Holzmann.  This project is not affiliated or endorsed by Spin or Gerard J. Holzmann.

## Run It

Latest Version online: https://achilds.github.io/state-diagram-model-checker/

### Run Local
```sh
python3 -m http.server 8000     # any static file server works
# open http://localhost:8000/
```

It must be served over http(s); opening `index.html` as a `file://` URL does not
work (browser disallows module workers and wasm fetches).

Each language has a guide (also linked from the app's top bar):
[D2](docs/d2.html), [Mermaid](docs/mermaid.html) and
[PlantUML](docs/plantuml.html). Each covers what is supported, how ambiguous
notation is read, and workarounds, with examples that open in the checker.

### Using it with AI agents

- [AGENTS.md](AGENTS.md) tells an agent how to model code as a state diagram
  and hand you a `#src=` link that opens it in the checker.
- The [state-diagram-verifier-mermaid](skills/state-diagram-verifier-mermaid/SKILL.md)
  skill packs the Mermaid syntax, the annotation language and the link format
  into one file for agents that load skills. For Claude Code, copy the
  `skills/state-diagram-verifier-mermaid` folder into `~/.claude/skills/` (all
  projects) or `.claude/skills/` (one project).

The first Verify downloads the in-browser C compiler (about 100 MB, then cached
by the browser). After that a run takes roughly 4 s per verifier build.

## Checks Available

The language is detected from the source: a diagram that starts with
`stateDiagram` or `stateDiagram-v2` is Mermaid, one inside `@startuml` …
`@enduml` that uses `[*]` or `state` is PlantUML, anything else is D2. States are
the shapes that take part in a connection; connections are transitions, chosen
nondeterministically.

| Check | How Spin does it |
| --- | --- |
| Every state is reachable | full state-space search, then pan's "unreached" report; also lists transitions whose guard is never true |
| No deadlocks | Spin's native invalid-end-state check (`pan -A -e`) flags any non-final configuration where no transition can fire |
| Variables stay in range | every action asserts the `@var` range (and 32-bit overflow safety) of what it assigns (`pan -E -e`, shown only when there are actions) |
| LTL properties | each formula becomes a never claim; pan searches for acceptance cycles (`pan -a`) |

Failing checks come with Spin's counterexample trail, shown as a step list and
highlighted on the diagram.

An annotation language for property checking lives in comments, so the file stays a valid mermaid/d2/plantuml:

```d2
# @initial: Cart                 (default: states with no incoming transitions)
# @final: Delivered, Refunded    (stopping here is not a deadlock)
# @ltl ships: [] (Paid -> <> Shipped)
```

In Mermaid the same directives go in `%%` comments, and `[*]` already says
which states are initial and final:

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Review : submit
    state Review {
        [*] --> Reading
        Reading --> [*] : no more issues
    }
    Review --> Draft : withdrawn
    Review --> Published
    Published --> [*]
    %% @ltl published: <> Published
```

PlantUML works the same way, with directives in `'` comments (or `/' … '/`
blocks) inside `@startuml` … `@enduml`:

```plantuml
@startuml
state "Waiting for coins" as Idle
[*] --> Idle
Idle --> Paying : coin
Paying -down-> Vending
Vending --> Idle : item taken
' @ltl vends: [] (Paying -> <> Vending)
@enduml
```

States are referred to by their id (`Idle`, not `"Waiting for coins"`); a
quoted name used directly in a transition becomes an id with `_` for spaces and
punctuation. `<<start>>`/`<<end>>` states mean the same as `[*]`.

Composite states (Mermaid and PlantUML) are flattened into the states inside them:

- a transition into a composite lands on its inner `[*] -->` targets;
- a transition out of it without an event is taken once its inner `--> [*]`
  is reached (from any inner state if there is none), and the guard and
  action on that inner `--> [*]` apply too;
- one with an event (like `withdrawn` above) can be taken from any state
  inside it;
- in LTL, the composite's name means "in any state inside it".

## Guards, actions and variables

Transition labels are read the UML way, `event [guard] / action`, in all
three languages. Variables are declared in directives:

```
@var coins: 0..3          integer range, starts at the low end (or "= 1")
@var paid: bool           starts false (or "= true")
@var mode: {idle, busy}   list of values, starts at the first
```

```
Collecting --> Collecting : coin [coins < price] / coins++
Collecting --> Vending : [coins >= price]
Vending --> Idle : [stock > 0] / stock--, coins = 0
Vending --> Sold_Out : [else]
```

- Guards use variables, values, numbers, `true`/`false`, `! && || == != < <=
  > >=` (or `not`/`and`/`or`), `+ - * / %`, and state names, which are true
  while that state is active (useful across concurrent regions: `[Closed]`).
- `[else]` is taken when no other transition out of the same state is.
- Actions are `x = expr`, `x++`, `x--`, `x += n`, `x -= n`, separated by `,`
  (or `;`).
- A guard the checker cannot read (free text like `[card valid]`, or a name
  that is not a variable or state) is shown as a warning and not enforced:
  that transition is then possible at any time.
- The event part is a name only; events are not queued or broadcast.
- In D2, quote such labels: `A -> B: "coin [coins < 3] / coins++"` (D2 reads
  `[` as the start of an array otherwise).
- Counterexamples show variable values after each step.

## Concurrency

- **Mermaid / PlantUML regions**: a composite split by `--` (PlantUML also
  `||`) runs its regions in parallel. Entering it starts every region at its
  `[*]`; a transition out without an event waits until every region has
  reached its `--> [*]`; one with an event leaves at any time and stops all
  regions.
- **Fork/join**: a `<<fork>>` whose branches all lead to the same `<<join>>`
  runs the branches in parallel and continues past the join once all of them
  arrive. A fork that does not pair up this way is read as a choice, with a
  warning.
- **D2**: `# @concurrent: Car` makes each container directly inside `Car` a
  region. Set where regions start with `@initial` (e.g. `@initial: Off,
  Car.Door.Closed, Car.Engine.Stopped`) and where they finish with `@final`.
- Regions interleave: one transition fires at a time, in any order. They can
  coordinate through shared variables and in-state guards.

LTL uses state names as propositions (`"quoted"` if they contain spaces), with
`[]`, `<>`, `U`, `W`, `V`, `!`, `&&`, `||`, `->`, `<->`, and variable
comparisons such as `[] (Vending -> coins >= price)`. The next-step operator
`X` is accepted by Spin but counts Spin steps, not diagram transitions, so
avoid it. Liveness is checked without fairness: "it may loop here forever" is
reported as a violation.

Additional annotation language info is available in <a href="https://achilds.github.io/state-diagram-model-checker/docs/annotations.html">annotions.html</a>

## How it works

![Architecture: D2, Mermaid and PlantUML diagrams are parsed into a state graph, turned into Promela by model.js, and verified in a Web Worker with spin.wasm, YoWASP Clang and pan.wasm over an in-memory WASI filesystem](docs/architecture.svg)

```
PlantUML ──src/plantumlparse.js──▶ Mermaid text
D2 / Mermaid text ──src/d2parse.js | src/mermaidparse.js──▶ graph ──src/model.js──▶ Promela
   Promela ──spin.wasm -a──▶ pan.c ──clang (wasm)──▶ pan.wasm ──run──▶ verdict + trail
   trail ──spin.wasm -t -p──▶ step-by-step counterexample
```

- `vendor/spin.wasm` is Spin itself, compiled to wasm32-wasi from
  `vendor/spin-src` (unmodified upstream source; see `vendor/spin-src/COMMIT`).
- Spin emits a model-specific verifier as C (`pan.c`), so a C compiler has to
  run in the browser too: `vendor/clang` is the YoWASP build of clang/lld.
- `src/wasi.js` is a small WASI host with an in-memory filesystem that runs
  both spin.wasm and the generated pan.wasm inside a web worker.
- `vendor/d2` is the official D2 wasm build and `vendor/mermaid` the official
  Mermaid bundle; they render the diagram, and the SVG ids they emit are used
  to highlight states and transitions.
- PlantUML itself needs Java, so a PlantUML diagram is rewritten line for line
  into Mermaid (`src/plantumlparse.js`) and both checked and drawn from that.
  The drawing therefore uses Mermaid's layout and look, not PlantUML's;
  arrow directions (`-down->`) and colours are dropped.
- The "Promela" and "Spin output" tabs show the generated model and every
  command with its raw output.

## Tests
```node --test```

## Rebuilding spin.wasm Locally

```sh
./build/build-spin.sh     # needs bison and docker (official wasi-sdk image)
```

`build/wasi_compat.[ch]` replaces Spin's `system()` call to the C preprocessor
with a file copy (WASI has no subprocesses; the generated Promela has no
macros), and `build/termios.h` stubs out terminal handling.

## Limitations

### Verification & semantics

- **Events are labels, not queued triggers:** Transition event names are not queued, delivered, or broadcast across regions; any enabled transition may fire nondeterministically. There is no inner-first UML priority between nested states and enclosing composites, and state `entry`/`exit`/`do` actions and timers are not modeled.
- **Choice nodes are explicit states:** `<<choice>>` pseudostates are modeled as states the machine passes through rather than atomic run-to-completion steps, so orthogonal regions can interleave while another region is at a choice node, and state invariants observe it as an active state.
- **Global deadlock only:** The deadlock check detects *global* deadlocks (no transition is enabled anywhere and the machine is not in a final state). A stuck concurrent region whose sibling region can loop forever is not flagged as a global deadlock, though unreachable states or LTL liveness checks will still expose it.
- **No fairness and no diagram-step `X`:** Liveness is checked without weak or strong fairness, so any enabled loop ("it may retry forever") is a valid counterexample unless bounded by a guard. Avoid `X` (next) in LTL: it counts internal Spin steps rather than diagram transitions and is not preserved by Spin's partial-order reduction.
- **Unchecked guards are over-approximated:** Guards the checker cannot parse (free text like `[card valid]`) emit a warning and are treated as always enabled, which may introduce spurious paths or mask deadlocks.
- **Finite state space, 32-bit integers, and browser limits:** Variables require declared finite ranges within signed 32-bit integers (actions are checked for range and 32-bit overflow). Verification runs inside browser WebAssembly memory with a search depth limit (`-m10000`, scaled up for larger models) and up to 50 counterexample trails per deadlock/range pass; if a depth or memory limit is hit, checks report an incomplete warning (`Not proven`) rather than passing.
- **Depth-first counterexamples:** Spin's breadth-first mode does not build at the vendored commit, so counterexamples come from depth-first search and are not guaranteed to be the shortest.

### Diagram language coverage

- **D2:** Covers what state diagrams use (containers, chains, `<-`, `<->`, labels, classes, styles, and `# @concurrent`). Globs, imports, and `layers`/`scenarios`/`steps` boards are ignored for checking, though D2 still renders them.
- **Mermaid:** Covers transitions, descriptions, composite states, concurrent regions (`--`), choice and fork/join nodes, and notes. Other Mermaid diagram types are not checked.
- **PlantUML:** Has the same coverage as Mermaid, plus: history states (`[H]`, `[H*]`) are treated as entering the composite at its `[*]` (with a warning); notes, `skinparam`, titles, and legends are ignored; `!include` is not followed; and other PlantUML diagram types are not checked.
- **Structural constraints:** Transitions that cross directly into or out of a concurrent region (rather than to or from the whole composite) are rejected with an error. Unpaired `<<fork>>` nodes are read as choices (with a warning). Parallel connections between the same two states with the same label are treated as a single transition.

## Licenses

- **State Diagram Verifier:** Copyright (c) 2026 Adam Childs. Licensed under the **MIT License** — see [LICENSE](LICENSE).
- **Spin** (`vendor/spin.wasm`, `vendor/spin-src`): Copyright (C) 2016–2020, Gerard J. Holzmann. Licensed under the **BSD 3-Clause License** — see [vendor/spin-src/LICENSE](vendor/spin-src/LICENSE) and [docs/licenses.html](docs/licenses.html). This project is not affiliated with or endorsed by Spin or Gerard J. Holzmann.
- **Other bundled third-party components:** Mermaid (MIT), D2 (MPL-2.0), YoWASP Clang/LLD (Apache-2.0 with LLVM Exceptions), and `@yowasp/runtime` (ISC) — see [NOTICE](NOTICE) for full notices.
