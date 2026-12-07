# AGENTS.md: using the State Diagram Verifier

This file is for AI agents (coding assistants, research agents, chat assistants)
helping a user understand how their software behaves.

**Site:** https://achilds.github.io/state-diagram-model-checker/

The State Diagram Verifier is a formal checker for state diagrams written in
**D2**, **Mermaid** or **PlantUML**. It draws the diagram and turns it into a
Promela model. Then it runs the **Spin** model checker on every possible
execution. It reports:

- unreachable states and transitions that can never be taken;
- deadlocks;
- variables that go out of range;
- any temporal-logic (LTL) property the diagram states.

Each failure comes with a counterexample, drawn as a path on the diagram.

Everything runs in the user's browser. A diagram passed in the URL fragment
(`#src=…`) is never sent to any server, so the tool is safe to use with
models of private code.

## A ready-made skill for Mermaid

If your agent loads skills, use **state-diagram-verifier-mermaid** instead of
re-reading this file each time. It is one self-contained Markdown file with:

- the Mermaid `stateDiagram-v2` syntax the checker understands;
- the full annotation language (`@var`, `@ltl`, `@initial`, `@final`, guards
  and actions);
- the LTL precedence traps, and how the checker reads composites, regions,
  choice and fork/join;
- workarounds for unsupported features, and a table mapping code to diagram
  elements;
- three examples that pass every check;
- how to build the `#src=` link, with the 8,000-character limit;
- a checklist to run before handing a diagram to the user.

It covers Mermaid only. For D2 or PlantUML, use this file and the language
guides.

- Read it: https://achilds.github.io/state-diagram-model-checker/skills/state-diagram-verifier-mermaid/SKILL.md
- Source: https://github.com/achilds/state-diagram-model-checker/tree/main/skills/state-diagram-verifier-mermaid
- Claude Code: copy the folder into `~/.claude/skills/` (all projects) or
  `.claude/skills/` (one project).

## When to reach for it

Use it whenever code has a **lifecycle**, a **protocol** or a **workflow**, and
the user wants to know whether it can get stuck, skip a step, loop forever, or
reach a state it shouldn't. Typical sources:

- `status` / `state` / `phase` enums and the code that assigns them (orders,
  jobs, tickets, payments, deployments, subscriptions);
- reducers, Redux/XState/Zustand stores, `switch (state)` loops, state-pattern classes;
- retry, backoff, timeout and circuit-breaker logic;
- connection and session handling (sockets, TCP-like handshakes, auth/login/refresh);
- UI flows (wizards, checkout, onboarding) and their back/cancel paths;
- parallel work joined later (`Promise.all`, goroutines + `WaitGroup`, fan-out/fan-in jobs);
- multi-component handshakes (producer/consumer, leader/follower, lock holders).

## The workflow

1. **Find the states.** Look for enums, string literals assigned to a status
   field, class names in a state pattern, route names, or database columns.
   Merge states the code treats the same way. Give each one an identifier-like id.
2. **Find the transitions.** For each assignment or event handler that changes
   the state, record `from → to`, what triggers it (the event), the condition
   (the guard), and the side effects on data that matters (the actions).
3. **Abstract the data.** Keep only the variables that decide which transition
   is taken, and give each one a **small bounded range** (see
   [Mapping code to a model](#mapping-code-to-a-model)).
4. **Write the diagram** in the language that fits (see
   [Choosing a language](#choosing-a-language)). Add a comment naming the
   source files and functions you modelled.
5. **Add properties** (`@ltl`) for what the user cares about. Propose ones
   that the code's intent implies, even if the user didn't ask (see
   [Properties to propose](#properties-to-propose)).
6. **Build the link** with the source in `#src=` (see
   [Opening a diagram by URL](#opening-a-diagram-by-url)) and give it to the user.
7. **Tell the user what to look at:** press **Verify** (or Ctrl+Enter); click a
   failing check to see its counterexample on the diagram. Say which checks you
   expect to fail and why, if you already suspect a bug.

Always also show the diagram source in a code block. It renders in most
Markdown viewers, the user can review it, and it still works if the link is
too long or gets truncated.

Do not claim a property "holds" unless the checker has actually run it. The
first Verify downloads an in-browser C compiler (about 100 MB, then cached),
and each run takes a few seconds. If you can drive a browser yourself, you can
open the link, press Verify, and read the results from the Checks panel.

## Opening a diagram by URL

```
https://achilds.github.io/state-diagram-model-checker/#src=<base64url>
```

`<base64url>` is the diagram source:

1. encoded as **UTF-8**;
2. then **base64**;
3. with `+` → `-` and `/` → `_`;
4. with **trailing `=` padding removed**.

Only `A–Z a–z 0–9 - _` may appear after `#src=`. The page decodes it, puts it
in the editor, and draws it. The fragment is then cleared from the address
bar.

Encoders:

```python
# Python
import base64
url = "https://achilds.github.io/state-diagram-model-checker/#src=" + \
      base64.urlsafe_b64encode(source.encode("utf-8")).decode().rstrip("=")
```

```js
// Node.js (base64url has no padding)
const url = 'https://achilds.github.io/state-diagram-model-checker/#src=' +
  Buffer.from(source, 'utf8').toString('base64url');

// Browser
const bytes = new TextEncoder().encode(source);
const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
```

```sh
# Shell
printf '%s' "$SOURCE" | base64 -w0 | tr '+/' '-_' | tr -d '='   # macOS: base64 -i - | tr …
```

Notes:

- **Opening a link replaces whatever is in the user's editor**, including
  their saved diagram. Mention this if they may have unsaved work there.
- Keep links under about **8,000 characters** so chat clients and terminals
  don't truncate them. For bigger models, split them into focused diagrams (one
  per component or concern), or give the source and ask the user to paste it
  into the editor.
- Never put secrets, credentials or personal data in a diagram. Use
  descriptive names instead.

The site also has link-only examples:
`index.html?example=<name>` loads `public-examples/<name>` from the site.
That's for diagrams published in the repository, not for generated ones.

## Choosing a language

| Need | Best choice |
| --- | --- |
| Composite (nested) states with UML entry/exit behaviour | **Mermaid** or **PlantUML** |
| Parallel regions inside a state | Mermaid / PlantUML (`--`), or D2 with `@concurrent` |
| Fork / join of parallel work | **Mermaid** or **PlantUML** (`<<fork>>`, `<<join>>`) |
| Choice points | All three (Mermaid/PlantUML `<<choice>>`; in D2 a state with guarded exits) |
| The user's project already uses one of these | Use that one |
| Renders natively on GitHub/GitLab | **Mermaid** |

The default is **Mermaid `stateDiagram-v2`**: it is the most widely rendered
and has full composite, region, choice and fork/join support here.

The language is detected automatically:

- source starting with `stateDiagram` or `stateDiagram-v2` is Mermaid;
- `@startuml … @enduml` using `[*]` or `state` is PlantUML;
- anything else is D2.

## The annotation language (in comments)

Everything the checker needs beyond the drawing goes in comments. The file
stays a valid diagram that renders anywhere. Comment markers: `#` in D2,
`%%` in Mermaid, `'` in PlantUML. Each annotation is its own comment line.

| Directive | Meaning |
| --- | --- |
| `@initial: A, B` | Where the machine starts (any one of them). Needed in D2, which has no start dot. Mermaid/PlantUML use `[*] --> A`. |
| `@final: Done, Cancelled` | States where stopping is fine. **Any other state with no way out is a deadlock.** Final states may still have exits. |
| `@var n: 0..3` | Bounded integer, starts at the low end; `0..3 = 1` starts at 1. |
| `@var ok: bool` | Boolean, starts false; `bool = true` to change. |
| `@var mode: {idle, busy, off}` | Enumeration, starts at the first value; `= busy` to change. |
| `@ltl name: formula` | A property that must hold on every run. |
| `@concurrent: Car` | D2 only: each container directly inside `Car` is a parallel region. |

`@start` / `@end` are accepted as spellings of `@initial` / `@final`.

**Transition labels** use the UML form `event [guard] / action, action`. Every part is optional.

- **Event:** only a name. Nothing waits for it.
- **Guard `[…]`:** the transition is possible only while it is true.
  - Operators: `! && || == != < <= > >= + - * / %`, parentheses, `true`/`false`,
    enum values and **state names**. A state name is true while that state is
    active, which is how parallel regions coordinate.
  - A single `=` in a guard means `==`.
  - `[else]` is taken when no other exit from that state is possible.
  - Precedence is C-like.
- **Actions after `/`:** `x = e`, `x++`, `x--`, `x += e`, `x -= e`, separated
  by commas. They run as one atomic step.

**LTL operators**: `[]` always, `<>` eventually, `U` until, `W` weak until,
`V` release, `!`, `&&`, `||`, `->`, `<->`. The words `always`, `eventually`,
`until`, `implies`, `and`, `or`, `not` also work. Atoms are state ids,
comparisons on variables, and (in Mermaid and PlantUML) composite names,
meaning "in any state inside". In D2, list the inner states instead:
`(Checkout.Cart || Checkout.Payment)`.
Quote a state name that contains spaces: `"my state"`.

**LTL precedence traps.** Bracket generously:

- `[] A -> B` is `([] A) -> B`, which is almost always vacuously true. Write
  `[] (A -> B)`. The tool warns about this one.
- `<> x == 0` is `(<> x) == 0`. Write `<> (x == 0)`. Always bracket a
  comparison that sits under a temporal operator: `[] (x > 1)`.
- All binary operators are left-associative, including `->` and `U`:
  `A -> B -> C` is `(A -> B) -> C`.
- Don't use `X` (next): it counts Spin's internal steps, not your transitions.

## How the checker reads a diagram

These semantics matter when you translate code:

- **A transition is a possibility, not an input.** Every enabled transition may
  happen, in any order. The checker explores all of them.
- **There is no fairness.** A loop that is always possible (retry, poll, wrong
  password) may run forever in some execution. Liveness properties such as
  `<> Done` then fail. If the code bounds the loop, model the bound with a
  counter guard (`[retries < 3] / retries++`). If the code really is unbounded,
  the failure is a real finding: tell the user.
- **Every variable needs a range**, and an action that leaves the range fails
  the *Variables stay in range* check. Pick the smallest range that still shows
  the behaviour. The checker's state space is the product of all ranges.
- **A guard the checker can't parse** (`[card valid]`) gives a warning and is
  *not enforced*. Turn it into a variable: `[card_valid]` with `@var card_valid: bool`.
- **Composites** (Mermaid/PlantUML `state X { … }`):
  - entering `X` starts at its inner `[*]`;
  - an exit from `X` with an event can leave from any inner state;
  - an exit with no event waits until the inner machine reaches its `--> [*]`
    (a UML completion transition).
- **Regions** (`--` inside a composite) run side by side, one step at a time,
  in every interleaving. An arrow from inside a region to outside it is
  rejected; exit through the composite instead.
- **Fork/join**: the branches must all meet at a single join, and their states
  must not overlap. Otherwise the fork is read as a choice, with a warning.
  Guards on fork arrows are ignored.
- **D2 containers are groups, not composite states.** Connect to inner states
  by path (`Checkout.Cart`). D2 labels with `[` must be quoted:
  `A -> B: "retry [n < 3] / n++"`.
- **Ids, not labels**:
  - Mermaid `state "Waiting" as Idle`: the id is `Idle`. Mermaid ids are case-sensitive.
  - D2 keys are case-insensitive. In `idle: Waiting`, the id is `idle`.
- **Not supported**: history states, entry/exit/do actions, timers, event
  queues, unbounded counters. Workarounds:
  - **History:** keep the inner state in an enum variable and guard each way back in.
  - **Entry/exit actions:** put the action on every transition into or out of the state.
  - **Timers:** use a plain `timeout` event, optionally bounded by a counter.
  - **Signals between regions:** use a shared bool as a mailbox: one side sets
    it, and the other has `[flag] / flag = false`.

## Mapping code to a model

| In the code | In the diagram |
| --- | --- |
| `status` enum / string field | One state per value |
| `if (cond)` deciding the next state | Guard `[cond]` on that transition |
| `else` branch | `[else]` |
| Retry counter, attempt number, queue length | `@var n: 0..MAX` with `n++` / `n--` actions |
| Boolean flag (`isPaid`, `locked`) | `@var paid: bool` |
| Mode / sub-status field | `@var mode: {a, b, c}` |
| Amounts, prices, timestamps | Abstract to a small range or a few symbolic values. Scale decimals to integers (Promela has no floats). |
| Exceptions / `catch` | A transition to an error or retry state |
| `await sleep()` / timer callback | A plain event (`timeout`, `sleep done`) |
| `Promise.all`, worker pool, parallel tasks | Fork/join, or a composite with regions |
| Two cooperating components (client/server, UI/backend) | One composite with a region per component, coordinating through shared variables or guards on each other's state names |
| Lock / mutex / semaphore | Shared bool or counter, plus a property like `[] !(A_critical && B_critical)` |
| Cancel/abort available from many steps | An exit with an event from the composite that wraps those steps |
| Terminal states (`DONE`, `FAILED`, `CLOSED`) | `--> [*]` (Mermaid/PlantUML) or `@final:` |

Model what the **code** does, not what the comments or docs say it does. The
gap between the two is exactly what the checker is good at finding. When you
can't tell what the code does, model the most permissive behaviour and say so.

## Properties to propose

| Intent | Formula |
| --- | --- |
| Every request finishes | `<> (Succeeded \|\| Failed)` |
| Every A is eventually followed by B | `[] (A -> <> B)` |
| B never happens before A | `!B W A` |
| Never charged twice / never in two states at once | `[] !(A && B)` |
| A terminal state stays terminal | `[] (Failed -> [] !Running)` |
| A value is right whenever in a state | `[] (Shipped -> (paid == true))` |
| The system keeps coming back to idle | `[] <> Idle` |
| Retries stay bounded | `[] (retries <= 3)` |
| Something is reachable at all | Use the built-in *Every state is reachable* check |

Name properties after the intent (`no_double_charge`, `paid_before_ship`). The
name appears in the results.

## A worked example

Code under analysis (TypeScript, `src/jobs/runner.ts`):

```ts
const MAX_RETRIES = 3;
async function runJob(job: Job) {
  job.status = 'running';
  for (;;) {
    try {
      await job.execute();
      job.status = 'succeeded';
      return;
    } catch {
      if (job.attempts >= MAX_RETRIES) { job.status = 'failed'; return; }
      job.attempts++;
      job.status = 'backoff';
      await sleep(backoff(job.attempts));
      job.status = 'running';
    }
  }
}
```

The diagram an agent should produce:

```mermaid
stateDiagram-v2
    %% Job lifecycle, modelled from runJob() in src/jobs/runner.ts
    %% MAX_RETRIES = 3 in the code; attempts is bounded to match.
    %% @var attempts: 0..3
    [*] --> Queued
    Queued --> Running : dequeue
    Running --> Succeeded : execute ok
    Running --> Backoff : execute throws [attempts < 3] / attempts++
    Running --> Failed : execute throws [attempts >= 3]
    Backoff --> Running : sleep done
    Succeeded --> [*]
    Failed --> [*]

    %% --- model checking ---
    %% @ltl always_finishes: <> (Succeeded || Failed)
    %% @ltl retries_bounded: [] (Backoff -> attempts <= 3)
    %% @ltl failure_is_final: [] (Failed -> [] !Running)
```

The link to hand the user (that source, encoded as above):

```
https://achilds.github.io/state-diagram-model-checker/#src=c3RhdGVEaWFncmFtLXYyCiAgICAlJSBKb2IgbGlmZWN5Y2xlLCBtb2RlbGxlZCBmcm9tIHJ1bkpvYigpIGluIHNyYy9qb2JzL3J1bm5lci50cwogICAgJSUgTUFYX1JFVFJJRVMgPSAzIGluIHRoZSBjb2RlOyBhdHRlbXB0cyBpcyBib3VuZGVkIHRvIG1hdGNoLgogICAgJSUgQHZhciBhdHRlbXB0czogMC4uMwogICAgWypdIC0tPiBRdWV1ZWQKICAgIFF1ZXVlZCAtLT4gUnVubmluZyA6IGRlcXVldWUKICAgIFJ1bm5pbmcgLS0-IFN1Y2NlZWRlZCA6IGV4ZWN1dGUgb2sKICAgIFJ1bm5pbmcgLS0-IEJhY2tvZmYgOiBleGVjdXRlIHRocm93cyBbYXR0ZW1wdHMgPCAzXSAvIGF0dGVtcHRzKysKICAgIFJ1bm5pbmcgLS0-IEZhaWxlZCA6IGV4ZWN1dGUgdGhyb3dzIFthdHRlbXB0cyA-PSAzXQogICAgQmFja29mZiAtLT4gUnVubmluZyA6IHNsZWVwIGRvbmUKICAgIFN1Y2NlZWRlZCAtLT4gWypdCiAgICBGYWlsZWQgLS0-IFsqXQoKICAgICUlIC0tLSBtb2RlbCBjaGVja2luZyAtLS0KICAgICUlIEBsdGwgYWx3YXlzX2ZpbmlzaGVzOiA8PiAoU3VjY2VlZGVkIHx8IEZhaWxlZCkKICAgICUlIEBsdGwgcmV0cmllc19ib3VuZGVkOiBbXSAoQmFja29mZiAtPiBhdHRlbXB0cyA8PSAzKQogICAgJSUgQGx0bCBmYWlsdXJlX2lzX2ZpbmFsOiBbXSAoRmFpbGVkIC0-IFtdICFSdW5uaW5nKQo
```

All checks pass for this model. If the code had used `job.attempts > MAX_RETRIES`
instead, the matching guard `[attempts <= 3] / attempts++` would push
`attempts` to 4, and the *Variables stay in range* check would fail with the
exact run that causes it. That is an off-by-one the user can see on the
diagram. The `@ltl` checks then show "Not decided", because a range failure
is reported first.

## Reading results back

If the user pastes results, or you can read the page:

| Check | Fails when |
| --- | --- |
| Every state is reachable | A state can never be entered, or a transition out of a reachable state can never fire (a warning: often dead code or an impossible guard) |
| No deadlocks | Some run gets stuck in a non-final state with nothing enabled (often a missing error path, or a terminal state not marked final) |
| Variables stay in range | An action pushes a variable outside its `@var` range (often an off-by-one, or a missing guard) |
| Each `@ltl` property | Some run breaks it. The counterexample is a step list, and for liveness properties it ends in a loop marked as the cycle |

When a check fails, decide whether it's a modelling mistake (fix the diagram
and regenerate the link) or a real behaviour of the code (report it to the
user, pointing at the lines that cause each step of the counterexample).

## More detail

- Annotation language: https://achilds.github.io/state-diagram-model-checker/docs/annotations.html
- D2 guide: https://achilds.github.io/state-diagram-model-checker/docs/d2.html
- Mermaid guide: https://achilds.github.io/state-diagram-model-checker/docs/mermaid.html
- PlantUML guide: https://achilds.github.io/state-diagram-model-checker/docs/plantuml.html

Each guide lists exactly what is supported in that language, how ambiguous
notation is read, and runnable examples.
