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
Red -> Walk: timer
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

const PLANTUML = `@startuml
' A coin vending machine with variables, guards and actions.
' Exact change only: it gives no change, so it never accepts more than the price.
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
    %% @var speed: 0..10
    [*] --> Parked
    Parked --> Driving : start
    state Driving {
        [*] --> Closed
        Closed --> Open : open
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
    %% @ltl parked_means_stopped: [] (Parked -> speed == 0)
    %% This is an example of a modeling failure in this mermaid source
    %%   it's missing a transition and needs guard adjustment!
    %% @ltl cannot_be_moving_with_zero_speed: [] (Moving -> speed != 0)
    %% a bug in real life?
    %% @ltl can_open_door_while_moving: [] !(Moving && Open)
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

const TCP = `@startuml tcp_connection_lifecycle
' ==========================================================================
' Example 26 - TCP connection lifecycle (RFC 9293)   [HAND-AUTHORED]
' Source:      Hand-authored for this collection; models a real system
'              (the RFC 9293 TCP connection state machine, section 3.3.2,
'              Figure 5, plus the RST and FIN handling of section 3.10).
' Repository:  (none - original work)
' License:     Original work, released to the public domain (CC0-1.0)
' ==========================================================================
' A deliberately non-trivial state machine that exercises the PlantUML
' state-diagram grammar while staying faithful to the RFC. Constructs used:
'   * choice pseudostate        <<choice>>
'   * entry / exit points       <<entryPoint>> <<exitPoint>>
'   * concurrent regions        (-- separator, each region has its own [*])
'   * composite (nested) states
'   * entry / do actions on states (SYN-SENT sends its SYN on entry, since
'     both ways in - active OPEN and SEND from LISTEN - send one)
'   * guard [ ] and action / event syntax on transitions
'   * a checked variable (@var) that the guards read
'   * stereotypes + per-stereotype skinparam colours + inline colour
'   * explicit arrow directions (-right->, -up->, -down->)
'   * note right of, note-on-link, legend, title, hide empty description
'   * !pragma layout smetana (built-in state layout, no graphviz needed)
' Simplifications: the RFC's ABORT call and RST handling in SYN-SENT for
' unacceptable ACKs are left out; data transfer inside ESTABLISHED is
' abstracted to one outstanding send and one pending receive.
' ==========================================================================

title TCP connection lifecycle (RFC 9293)

!pragma layout smetana
hide empty description
skinparam shadowing false
skinparam defaultFontName Helvetica

skinparam state {
  BackgroundColor #FAFAFA
  BorderColor #37474F
  FontSize 13
  ArrowColor #546E7A
  StartColor #263238
  EndColor #263238
  BackgroundColor<<passive>> #E3F2FD
  BorderColor<<passive>> #1565C0
  BackgroundColor<<active>> #FFF3E0
  BorderColor<<active>> #EF6C00
  BackgroundColor<<terminal>> #ECEFF1
  BorderColor<<terminal>> #90A4AE
  BackgroundColor<<transient>> #FFFDE7
  BorderColor<<transient>> #F9A825
}

' how the connection was opened; SYN-RECEIVED uses it to decide where a RST goes
' @var origin: {none, active, passive}

' ---------- open: CLOSED holds no TCB; OPEN creates one ----------
state "CLOSED\\n(no TCB)" as CLOSED <<terminal>>
CLOSED : entry / delete TCB
state "OPEN call\\nactive or passive?" as OPEN_Q <<choice>>

[*] --> CLOSED
CLOSED --> OPEN_Q : OPEN\\n/ create TCB

state "LISTEN" as LISTEN <<passive>>
LISTEN : do / wait for a SYN from any remote TCP
state "SYN-SENT" as SYN_SENT <<active>>
SYN_SENT : entry / send SYN
state "SYN-RECEIVED" as SYN_RCVD <<transient>>

OPEN_Q --> LISTEN : passive OPEN\\n/ origin = passive
OPEN_Q --> SYN_SENT : active OPEN\\n/ origin = active

LISTEN --> CLOSED : CLOSE
LISTEN -right-> SYN_RCVD : rcv SYN\\n/ send SYN,ACK
LISTEN --> SYN_SENT : SEND

SYN_SENT --> SYN_RCVD : rcv SYN (simultaneous open)\\n/ send SYN,ACK
SYN_SENT --> ESTABLISHED : rcv SYN,ACK\\n/ send ACK
SYN_SENT --> CLOSED : CLOSE
SYN_SENT --> CLOSED : rcv RST (acceptable ACK)\\n/ signal "connection reset"

SYN_RCVD --> ESTABLISHED : rcv ACK of SYN
SYN_RCVD -up-> LISTEN : rcv RST [origin == passive]
SYN_RCVD --> CLOSED : rcv RST, connection refused\\n[origin == active]
SYN_RCVD --> AC_IN : CLOSE\\n/ send FIN

' ---------- data transfer: full duplex as two concurrent regions ----------
state "ESTABLISHED" as ESTABLISHED {
  state "local -> peer" as SEND_PATH {
    [*] --> S_IDLE
    S_IDLE --> S_DATA : SEND\\n/ send data
    S_DATA --> S_IDLE : rcv ACK of data
  }
  --
  state "peer -> local" as RECV_PATH {
    [*] --> R_IDLE
    R_IDLE --> R_DATA : rcv data\\n/ send ACK
    R_DATA --> R_IDLE : RECEIVE\\n/ deliver to user
  }
}
ESTABLISHED : entry / signal "connection open"

ESTABLISHED -down-> AC_IN : CLOSE\\n/ send FIN
ESTABLISHED -down-> PC_IN : rcv FIN\\n/ send ACK
ESTABLISHED --> CLOSED : rcv RST\\n/ signal "connection reset"

' ---------- active close: we sent the first FIN ----------
state "Active close" as ACTIVE_CLOSE {
  state "close" as AC_IN <<entryPoint>>
  state "done" as AC_OUT <<exitPoint>>
  state "FIN-WAIT-1" as FIN_WAIT_1
  state "FIN-WAIT-2" as FIN_WAIT_2
  state "CLOSING\\n(simultaneous close)" as CLOSING <<transient>>
  state "TIME-WAIT\\n(2*MSL)" as TIME_WAIT #FFE0B2
  TIME_WAIT : entry / start 2*MSL timer

  AC_IN --> FIN_WAIT_1
  FIN_WAIT_1 --> FIN_WAIT_2 : rcv ACK of FIN
  FIN_WAIT_1 --> CLOSING : rcv FIN\\n/ send ACK
  note on link
    Simultaneous close: both FINs crossed on the wire.
    We have ACKed the peer's FIN and now only wait
    for the ACK of our own.
  end note
  FIN_WAIT_1 --> TIME_WAIT : rcv FIN + ACK of FIN\\n/ send ACK
  FIN_WAIT_2 --> TIME_WAIT : rcv FIN\\n/ send ACK
  CLOSING --> TIME_WAIT : rcv ACK of FIN
  TIME_WAIT --> AC_OUT : 2*MSL timeout
}
AC_OUT --> CLOSED
ACTIVE_CLOSE --> CLOSED : rcv RST

note right of TIME_WAIT
  TIME-WAIT lasts 2*MSL so late
  duplicate segments expire and the
  4-tuple cannot be reused too soon.
end note

' ---------- passive close: the peer sent the first FIN ----------
state "Passive close" as PASSIVE_CLOSE {
  state "peer FIN" as PC_IN <<entryPoint>>
  state "done" as PC_OUT <<exitPoint>>
  state "CLOSE-WAIT" as CLOSE_WAIT
  state "LAST-ACK" as LAST_ACK

  PC_IN --> CLOSE_WAIT
  CLOSE_WAIT --> LAST_ACK : CLOSE\\n/ send FIN
  LAST_ACK --> PC_OUT : rcv ACK of FIN
}
PC_OUT --> CLOSED
PASSIVE_CLOSE --> CLOSED : rcv RST

legend right
  Guards are shown as [ condition ].
  Actions follow a slash: / action.
  |  Concurrent regions are separated by --.
  Upper-case events (OPEN, SEND, CLOSE) are user calls;
  "rcv X" is a segment arriving from the peer.
endlegend

' --- model checking: RFC 9293 rules (all hold) ---
' @ltl established_only_after_handshake: !ESTABLISHED W (SYN_SENT || SYN_RCVD)
' @ltl listen_exits_per_rfc: [] (LISTEN -> (LISTEN U (SYN_RCVD || SYN_SENT || CLOSED)))
' @ltl close_wait_exits_per_rfc: [] (CLOSE_WAIT -> (CLOSE_WAIT U (LAST_ACK || CLOSED)))
' @ltl time_wait_only_after_our_fin: !TIME_WAIT W FIN_WAIT_1

@enduml
`;

const SWE_AGENTS = `stateDiagram-v2
    direction LR
    %% A software engineer runs up to 3 coding agents at once, gets coffee
    %% while they all work, then reviews changes as agents finish:
    %% approve them, or reprompt the agent (at most 2 reprompts in total).
    %% @var running: 0..3
    %% @var review: 0..3

    [*] --> Prompting
    Prompting --> Prompting : prompt agent [running + review < 3 ] / running++
    Prompting --> Coffee : all agents busy [running == 3 && review == 0]
    Prompting --> Reviewing : changes waiting [review > 0]
    Prompting --> Done : all work merged [running == 0 && review == 0]
    Coffee --> Reviewing : agent finishes [running > 0] / running--, review++
    Reviewing --> Reviewing : agent finishes [running > 0] / running--, review++
    Reviewing --> Prompting : approve [review > 0] / review--
    Reviewing --> Prompting : reprompt [review > 0] / review--, running++
    Done --> [*]

    %% --- model checking ---
    %% @final: Done
    %% @ltl within_agent_limit: [] (running + review <= 3)
    %% @ltl coffee_only_when_busy: [] (Coffee -> (running == 3))
    %% @ltl no_coffee_with_changes_waiting: [] (Coffee -> review == 0)
    %% @ltl finished_work_gets_reviewed: [] (review > 0 -> <> Reviewing)
    %% @ltl done_means_everything_merged: [] (Done -> (running == 0 && review == 0))
    %% Are we ever done?
    %% @ltl always_finishes: <> Done
`;

export const EXAMPLES = [
  { name: 'Order workflow (D2, has bugs)', load: async () => ORDER },
  { name: 'Traffic light (D2, all pass)', load: async () => TRAFFIC },
  { name: 'Coin Vending Machine (PlantUML, guards)', load: async () => PLANTUML },
  { name: 'Car (Mermaid, concurrent regions)', load: async () => CAR },
  { name: 'Order fulfilment (Mermaid, fork/join)', load: async () => FULFIL },
  { name: 'TCP connection (PlantUML, RFC 9293)', load: async () => TCP },
  { name: 'Engineer running agents (Mermaid, has bugs)', load: async () => SWE_AGENTS },
];
