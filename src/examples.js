// Built-in example diagrams.

const ORDER = `# An order workflow with a few deliberate modelling mistakes.
# Press Verify, then click a failing check to see Spin's counterexample.

direction: down

Cart -> Checkout: place order
Checkout -> Cart: edit
Checkout -> Payment: confirm
Payment -> Paid: card accepted
Payment -> Payment_Failed: card declined
Payment_Failed -> Payment: retry
Paid -> Packing: reserve stock
Packing -> Shipped: hand to courier
Packing -> Backordered: out of stock
Shipped -> Delivered: signed for
Shipped -> Returned: refused
Returned -> Refunded: refund issued
Fraud_Review -> Refunded: fraud confirmed

Cart.shape: oval
Delivered.shape: oval
Refunded.shape: oval

# --- model checking ---
# @initial: Cart
# @final: Delivered, Refunded
# @ltl paid_orders_ship: [] (Paid -> <> Shipped)
# @ltl pay_before_packing: !Packing W Paid
# @ltl no_refund_after_delivery: [] (Delivered -> [] !Refunded)
# @ltl always_completes: <> (Delivered || Refunded)
`;

const TRAFFIC = `# A pedestrian crossing. Every check passes.

direction: right

Green -> Yellow: timer
Yellow -> Red: timer
Red -> Walk: cars stopped
Walk -> Flashing: timer
Flashing -> Red_Clear: timer
Red_Clear -> Green: crossing empty

# --- model checking ---
# @initial: Green
# @ltl cars_get_a_turn: [] <> Green
# @ltl pedestrians_get_a_turn: [] <> Walk
# @ltl green_then_yellow: [] (Green -> (Green U Yellow))
# @ltl no_walk_while_cars_go: [] (Green -> (!Walk U Red))
`;

const AGENT_PROPS = `

# --- model checking (sample properties added by the example loader;
#     they are not in d2-example/agent.d2 on disk) ---
# @ltl pr_gets_merged: [] (Stage_3_PR_Submission -> <> Stage_5_Merged_Cleanup)
# @ltl plan_before_implementing: !Stage_2_Implementation W Stage_1_Planning
# @ltl review_before_merge: !HITL_PR_Merge W Stage_4_In_Review_Gate
`;

const MERMAID = `stateDiagram-v2
    %% A document review flow written as a Mermaid state diagram.
    %% [*] marks the initial and final states.
    [*] --> Draft
    Draft --> Review : submit
    state Review {
        [*] --> Assigned
        Assigned --> Reading : reviewer accepts
        Reading --> Commenting : issues found
        Commenting --> Reading : keep reading
        Reading --> [*] : no more issues
    }
    state Decision <<choice>>
    Review --> Draft : withdrawn
    Review --> Decision
    Decision --> Approved : no open comments
    Decision --> Draft : changes requested
    Approved --> Published : publish
    Approved --> Expired : approval lapses
    Published --> [*]
    Legal_Hold --> Draft : released

    %% --- model checking ---
    %% @ltl published_eventually: <> Published
    %% @ltl reviewed_before_publishing: !Published W Review
    %% @ltl review_always_ends: [] (Review -> <> !Review)
    %% @ltl approved_gets_published: [] (Approved -> <> Published)
`;

const PLANTUML = `@startuml
' A vending machine with variables, guards and actions.
' Labels follow UML: event [guard] / action
left to right direction

' @var coins: 0..3
' @var price: 1..3 = 2
' @var stock: 0..2 = 2

state "Waiting for coins" as Idle
state Paying {
  [*] --> Collecting
  Collecting --> Collecting : coin [coins < price] / coins++
  Collecting --> [*] : [coins >= price]
}

[*] --> Idle
Idle --> Paying : coin / coins = 1
Paying --> Idle : cancel / coins = 0
Paying -down-> Vending
Vending --> Idle : [stock > 0] / stock--, coins = 0
Vending -[#red]-> Out_of_Stock : [else]
Out_of_Stock --> [*]
Idle --> Service : [coins > price]

note right of Vending : drops the item

' --- model checking ---
' @ltl paying_ends: [] (Paying -> <> !Paying)
' @ltl paid_before_vending: [] (Vending -> coins >= price)
' @ltl never_overpaid: [] (coins <= price)
@enduml
`;

const CAR = `stateDiagram-v2
    %% Concurrent regions: the door and the engine run in parallel while
    %% driving, and their guards look at each other ([Closed], speed).
    %% One deliberate bug: coasting can bring speed to 0 while still Moving.
    %% @var speed: 0..2
    [*] --> Parked
    Parked --> Driving : start
    state Driving {
        [*] --> Closed
        Closed --> Open : open [speed == 0]
        Open --> Closed : close
        --
        [*] --> Stopped
        Stopped --> Moving : accelerate [Closed] / speed = 1
        Moving --> Moving : accelerate [speed < 2] / speed++
        Moving --> Moving : coast [speed > 0] / speed--
        Moving --> Stopped : brake / speed = 0
    }
    Driving --> Parked : park [Stopped && Closed]

    %% --- model checking ---
    %% @ltl door_closed_while_moving: [] (Moving -> Closed)
    %% @ltl parked_means_stopped: [] (Parked -> speed == 0)
`;

const FULFIL = `stateDiagram-v2
    %% A fork starts branches that run in parallel; the join waits for all.
    state fork_state <<fork>>
    state join_state <<join>>
    [*] --> Ordered
    Ordered --> fork_state
    fork_state --> Picking
    fork_state --> Charging
    Picking --> Packed : items found
    Picking --> Backorder : missing item
    Backorder --> Picking : restocked
    Packed --> join_state
    Charging --> Charged : accepted
    Charging --> Declined : declined
    Charged --> join_state
    join_state --> Shipped
    Shipped --> [*]

    %% --- model checking ---
    %% @ltl shipped_only_when_paid: [] (Shipped -> !Declined)
    %% @ltl always_ships: <> Shipped
`;

export const EXAMPLES = [
  { name: 'Order workflow (D2, has bugs)', load: async () => ORDER },
  { name: 'Traffic light (D2, all pass)', load: async () => TRAFFIC },
  { name: 'Document review (Mermaid)', load: async () => MERMAID },
  { name: 'Vending machine (PlantUML, guards)', load: async () => PLANTUML },
  { name: 'Car (Mermaid, concurrent regions)', load: async () => CAR },
  { name: 'Order fulfilment (Mermaid, fork/join)', load: async () => FULFIL },
  {
    name: 'Agent workflow (D2, d2-example/agent.d2)',
    load: async () => {
      const resp = await fetch(new URL('../d2-example/agent.d2', import.meta.url));
      if (!resp.ok) throw new Error(`d2-example/agent.d2: HTTP ${resp.status}`);
      return (await resp.text()).trimEnd() + AGENT_PROPS;
    },
  },
];
