---
name: state-diagram-verifier-mermaid
description: Model code as a verifiable state machine and link to it.
---

# Mermaid state diagrams for the State Diagram Verifier

The State Diagram Verifier
(https://achilds.github.io/state-diagram-model-checker/) draws a Mermaid
`stateDiagram-v2` and checks it with the Spin model checker. It covers every
possible execution and reports four checks:

| Check | Fails when |
| --- | --- |
| Every state is reachable | A state can never be entered, or a transition out of a reachable state can never fire (a warning) |
| No deadlocks | A run gets stuck in a state that isn't final, with nothing enabled |
| Variables stay in range | An action sets a variable outside its `@var` range (shown only when actions assign variables) |
| Each `@ltl` property | Some run breaks it; the counterexample is drawn on the diagram |

Annotations live in `%%` comments, so the file stays plain Mermaid and renders
anywhere (GitHub, GitLab, docs sites).

## Workflow

1. **States:** find them in the code: status enums, string literals assigned to
   a state field, state-pattern classes, `switch (state)` arms. Give each one an
   identifier-like id.
2. **Transitions:** for every place the state changes, note `from → to`, the
   trigger (event), the condition (guard) and the data changes (actions).
3. **Data:** keep only the variables that decide which transition is taken,
   each with a **small bounded range**.
4. **Write the diagram** using the reference below. Add a `%%` comment naming
   the source files and functions you modelled.
5. **Properties:** add `@ltl` properties for what the user cares about, plus
   any the code's intent implies.
6. **Link:** encode the source into a `#src=` link (see
   [Direct link](#direct-link-src)). Give the user the link **and** the source
   in a ```` ```mermaid ```` block. If the link would be longer than 8,000
   characters, give only the source.
7. **Instructions:** tell the user to press **Verify** (or Ctrl+Enter) and click
   a failing check to see its counterexample. Don't claim a property holds until
   the checker has run it.

## Mermaid syntax the checker understands

| Idea | Write | Notes |
| --- | --- | --- |
| Diagram header | `stateDiagram-v2` (or `stateDiagram`) | Must be the first line. `direction LR` is allowed. |
| State | `Idle`, or `state "Waiting for card" as Idle` | Refer to states by **id** (`Idle`), never the display name. Ids are **case-sensitive**. |
| Transition | `Idle --> Busy : event [guard] / action` | Every part of the label is optional. |
| Start | `[*] --> Idle` | Several top-level starts mean "any one of these". |
| Final | `Done --> [*]` | Stopping there is allowed. It may still have exits. |
| Composite | `state Checkout { [*] --> Cart … Pay --> [*] }` | Entering it starts at the inner `[*]`. |
| Parallel regions | `--` on its own line inside a composite | Each region needs its own inner `[*] -->`. |
| Choice | `state c <<choice>>` with guarded exits | A real state that shows up as one counterexample step. |
| Fork / join | `state f <<fork>>`, `state j <<join>>` | The branches must all meet at one join and not share states. |
| Ignored (drawing only) | `note`, `classDef`, `class`, `style`, `click`, `%%{init}%%`, front matter, `direction` | Safe to use. |
| `Idle : some text` | A description (display name) | **Not** an entry action. |

## Annotation language (`%%` comment lines)

| Directive | Meaning |
| --- | --- |
| `%% @var n: 0..3` | Bounded integer, starts at the low end; `0..3 = 1` starts at 1 |
| `%% @var paid: bool` | Boolean, starts `false` (or `bool = true`) |
| `%% @var mode: {idle, busy, off}` | Enumeration, starts at the first value (or `= busy`) |
| `%% @ltl name: formula` | Property that must hold on every run (name optional) |
| `%% @initial: A, B` | Overrides the `[*] -->` starts |
| `%% @final: Done, Cancelled` | Overrides the `--> [*]` finals. Any other state with no way out is a deadlock. |

`@start` and `@end` are accepted for `@initial` and `@final`.

### Transition labels: `event [guard] / action, action`

- **Event:** just a name. **Nothing waits for it.** Whenever a transition is
  enabled, the checker assumes it may happen, in any order.
- **Guard:** the transition is enabled only while the guard is true.
  - Operators: `! && || == != < <= > >= + - * / %`, parentheses, `true`/`false`,
    enum values, and **state ids**. A state id is true while that state is
    active, which is how parallel regions coordinate. A composite's id is true
    while any state inside it is active.
  - The words `and or not` also work.
  - A single `=` in a guard means `==`.
  - Precedence is like C: `!` binds tightest, then `* / %`, `+ -`, comparisons,
    `== !=`, `&&`, `||`.
- **`[else]`** is taken when no other exit from the same state is enabled.
- **Actions:** `x = e`, `x++`, `x--`, `x += e`, `x -= e`, separated by `,` or `;`.
  All of one transition's actions run as one step. Text after `/` counts as an
  action only if it looks like an assignment; in `cancel / refund`, the whole
  label is the event.
- **A guard the checker can't parse** (`[card valid]`) is reported and **not
  enforced**. Use a variable instead: `[card_valid]` with `@var card_valid: bool`.

### LTL properties

- Operators: `[]` always, `<>` eventually, `U` until, `W` weak until,
  `V` release, `!`, `&&`, `||`, `->`, `<->`. The words `always`, `eventually`,
  `until`, `implies`, `and`, `or`, `not` also work.
- Atoms: state ids, composite ids ("in any state inside"), a join's id ("every
  branch has arrived"), and variable comparisons.
- Quote names that contain spaces: `"my state"`.

| In words | Formula |
| --- | --- |
| B never happens | `[] !B` |
| Every A is eventually followed by B | `[] (A -> <> B)` |
| B cannot happen before A | `!B W A` |
| Always ends in Done | `<> Done` |
| Keeps coming back to Idle | `[] <> Idle` |
| While in A, x is zero | `[] (A -> (x == 0))` |
| Never in A and B at once (regions) | `[] !(A && B)` |
| A terminal state stays terminal | `[] (Failed -> [] !Running)` |

**Precedence traps:** always use brackets.

- `[] A -> B` means `([] A) -> B`, which is almost always vacuously true. Write
  `[] (A -> B)`.
- `<> x == 0` means `(<> x) == 0`. Write `<> (x == 0)`. Bracket every
  comparison that sits under a temporal operator.
- Binary operators are left-associative: `A -> B -> C` is `(A -> B) -> C`, and
  `A U B U C` is `(A U B) U C`.
- Never use `X` (next). It counts the checker's internal steps.

## How the checker reads a diagram

- **No fairness.** Any loop that is always possible (retry, poll, wrong
  password) may repeat forever, so `<> Done` fails. If the code bounds the loop,
  model the bound: `[tries < 3] / tries++`. If it doesn't, the failure is a real
  finding.
- **Composites:**
  - `X --> Comp` enters at the inner `[*] -->` target.
  - `Comp --> Y : event` (with an event) can leave from **any** inner state.
  - `Comp --> Y` (no event) waits for the inner `--> [*]`: a completion
    transition. With parallel regions, it waits for **every** region to finish.
- **Regions** move one step at a time, in every interleaving. An arrow from
  inside a region to outside it is an error. Exit through the composite with a
  guard on the inner state instead: `Driving --> Parked : park [Stopped]`.
- **Fork/join:** each branch is everything reachable from one fork arrow before
  the join. Guards on fork arrows are ignored. A fork with no single matching
  join is read as a choice, with a warning. A branch can't leave early: to
  abandon parallel work, use a composite with regions and an exit that has an
  event.
- **Duplicate transitions** (same label, same two states) count once.

## Not supported, and the workarounds

| Feature | Model it as |
| --- | --- |
| History `[H]` / `[H*]` | An enum variable that remembers the inner state, with a guard on each way back in |
| Entry/exit/do actions | Put the action on every transition into (or out of) the state |
| Timers (`after 5s`) | A plain event (`timeout`), optionally limited by a counter guard |
| Events sent between regions | A shared bool as a mailbox: one side sets it, the other has `[flag] / flag = false` |
| Unbounded counters, amounts, time | A small range or a few symbolic values. Scale decimals to integers (no floats). |

## Mapping code to the model

| Code | Diagram |
| --- | --- |
| `status` enum value | A state |
| `if (cond)` choosing the next state | `[cond]` guard (or a `<<choice>>`) |
| Retry or attempt counter | `@var n: 0..MAX`, `[n < MAX] / n++` |
| Boolean flag | `@var flag: bool` |
| Mode field | `@var mode: {a, b}` |
| `catch` / error path | A transition to an error or retry state |
| `Promise.all`, worker pool | `<<fork>>` / `<<join>>`, or a composite with regions |
| Two cooperating components | One composite, one region per component |
| Mutex or lock | A shared bool, plus `[] !(A_crit && B_crit)` |
| Cancel from many steps | A composite exit with an event |
| `DONE` / `FAILED` / `CLOSED` | `--> [*]` |
| A CLI/tool's human workflow | State = the phase the person is in; event = the command they run; guard = a precondition |

When the thing being modelled is a *workflow* — how a human drives a CLI or tool
— rather than a state field, make each phase a state and each command the event.
Leave the tool's internal machinery out unless asked.

Model what the code **does**, not what its comments claim. When the code is
unclear, model the most permissive behaviour and say so.

## Examples (each passes every check)

Composite, parallel regions, variables, guards, actions and properties:

```mermaid
stateDiagram-v2
    direction LR
    %% Order fulfilment: payment and picking run in parallel, then ship.
    %% @var retries: 0..2
    %% @var paid: bool
    [*] --> Cart
    Cart --> Checkout : place order

    state Checkout {
        [*] --> Charging
        Charging --> Charging : card declined [retries < 2] / retries++
        Charging --> Charged : card accepted / paid = true
        Charged --> [*]
        --
        [*] --> Picking
        Picking --> Packed : items found
        Packed --> [*]
    }

    Checkout --> Shipped
    Checkout --> Cancelled : cancel
    Shipped --> [*]
    Cancelled --> [*]

    %% --- model checking ---
    %% @ltl ships_only_when_paid: [] (Shipped -> paid)
    %% @ltl never_ships_and_cancels: [] !(Shipped && Cancelled)
    %% @ltl order_ends: <> (Shipped || Cancelled)
```

Choice with `[else]`:

```mermaid
stateDiagram-v2
    %% @var in_stock: bool
    [*] --> Ordered
    state check <<choice>>
    Ordered --> check : check stock
    check --> Shipping : [in_stock]
    check --> Backordered : [else]
    Backordered --> Ordered : restocked / in_stock = true
    Shipping --> [*]
```

Fork and join:

```mermaid
stateDiagram-v2
    [*] --> Paid
    state split <<fork>>
    state merge <<join>>
    Paid --> split
    split --> Picking
    split --> Invoicing
    Picking --> Picked : items found
    Invoicing --> Invoiced : invoice sent
    Picked --> merge
    Invoiced --> merge
    merge --> Shipped
    Shipped --> [*]

    %% @ltl both_before_ship: [] (Shipped -> (!Picking && !Invoicing))
    %% @ltl always_ships: <> Shipped
```

## Direct link (`#src=`)

```
https://achilds.github.io/state-diagram-model-checker/#src=<token>
```

`<token>` is the diagram source:

1. encoded as **UTF-8**;
2. then **base64**;
3. made URL-safe (`+` → `-`, `/` → `_`);
4. with **trailing `=` padding removed**.

Only `A–Z a–z 0–9 - _` may follow `#src=`. The page puts the decoded text in the
editor and draws it. It does not verify until the user presses Verify.

Encoding in Python:

```python
import base64
url = ("https://achilds.github.io/state-diagram-model-checker/#src="
       + base64.urlsafe_b64encode(source.encode("utf-8")).decode().rstrip("="))
```

**Maximum length: 8,000 characters for the whole URL.** Longer links get cut
off by chat apps, terminals and email clients, and a cut link opens a broken
diagram. Base64 makes the source about a third longer, so this allows roughly
5,900 characters of diagram source. If the link would be longer, don't send
one. Give the Mermaid source in a ```` ```mermaid ```` block and ask the user
to paste it into the checker's editor. Splitting a large model into smaller,
focused diagrams also works.

Things to know:

- The fragment (after `#`) is never sent to a server, so private models stay
  private.
- **Opening the link replaces whatever is in the user's editor.** Mention this
  if they may have work there.
- Never put secrets or personal data in a diagram.

## Before handing over, check

- [ ] The first line is `stateDiagram-v2`; every annotation is its own `%%` line.
- [ ] Every variable used in a guard or action has a `@var` with a range.
- [ ] Every loop the code bounds has a counter guard.
- [ ] Terminal states have `--> [*]` (or are listed in `@final`).
- [ ] Every region inside a composite has its own `[*] -->`.
- [ ] Properties use state **ids**, and every comparison under `[]`/`<>` is bracketed.
- [ ] No arrow crosses from inside a region to outside it.
- [ ] The link was made from exactly the source you show.
- [ ] After any edit — including adding a provenance comment — the `#src=` link
      was regenerated and the link encodes the exact bytes.

More detail: https://achilds.github.io/state-diagram-model-checker/docs/mermaid.html
and https://achilds.github.io/state-diagram-model-checker/docs/annotations.html