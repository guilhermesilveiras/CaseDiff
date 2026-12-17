# Execution state machine

[README](../README.md) · [API guide](api.md) · [Evaluation rules](evaluation.md)

One case produces two work items, one for prompt A and one for prompt B. Each item can contribute at most one unit to `completed`. The [core transition function](../packages/core/src/execution.ts) accepts a run snapshot, an item snapshot and an event. It returns the next two states and an `applied` flag. The caller supplies the current data and commits both states together.

## Follow one item

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> STARTED: START
    PENDING --> ERROR: EXPIRE before start
    STARTED --> RECEIVED: COMPLETE with reply
    STARTED --> ERROR: COMPLETE with confirmed failure
    STARTED --> UNKNOWN: COMPLETE with uncertain outcome
    STARTED --> UNKNOWN: EXPIRE after start
```

`START` records the attempt ID. `COMPLETE` must carry that same ID. `EXPIRE` means the caller has checked the run deadline. A pending item that expires never began processing. An item that expires after starting may have produced a result that never arrived. The latter stays `UNKNOWN` because repeating a paid operation could incur a second charge.

| Situation | Decision |
| --- | --- |
| Another start while already started | Keep the first attempt ID |
| Completion for a different attempt | Ignore it and keep the active attempt |
| Any event after a terminal result | Preserve the first outcome and the counter |
| Completion while pending | Reject the event because no attempt exists |
| Active item in a finished run | Reject the inconsistent snapshots |

The [contracts](../packages/contracts/src/execution.ts) distinguish successful transport (`RECEIVED` and raw output) from confirmed failure (`ERROR`) and uncertainty (`UNKNOWN`). Malformed JSON still counts as a received reply. The evaluator checks its content. Reports from Stage 3 can still be read when terminal records lack an attempt ID.

## Follow one run

The total is an even number from 2 to 100. A new run is `QUEUED` with zero completions. Starting a side puts the run in `RUNNING`. A terminal transition increments the counter once. When the counter equals the total, the run becomes `FINISHED`. If every item expires in the queue, the simulator closes the run in one transaction without beginning any attempt.

For a one-case run where B finishes first, the caller observes the following sequence.

| Event | A | B | Run | Completed |
| --- | --- | --- | --- | --- |
| Confirm | PENDING | PENDING | QUEUED | 0/2 |
| Start A and B | STARTED | STARTED | RUNNING | 0/2 |
| Receive B | STARTED | RECEIVED | RUNNING | 1/2 |
| Receive B again | STARTED | RECEIVED | RUNNING | 1/2 |
| Deadline expires for A | UNKNOWN | RECEIVED | FINISHED | 2/2 |
| A arrives late | UNKNOWN | RECEIVED | FINISHED | 2/2 |

The final report lacks a comparable pair. The execution has ended, and its verdict is INCONCLUSIVE unless stronger blocking evidence exists. Only a full run with every pair comparable can update selection history or serve as a replay reference.

## Local persistence

The [fixture simulator](../apps/api/src/simulator.ts) operates on the selected items as a batch. The first transaction marks them started. The second checks their identities and deadline again before persisting outcomes and any eligible history. The simulator derives each attempt ID from the run path and item ID because it uses one immutable recording per side. Repeating the operator command after an interruption can complete that same batch. An unexpected attempt ID aborts the transaction.

The [dispatcher](dispatcher.md) prepares tasks automatically when a run is created. The [queue demo](queue.md) exercises delivery without changing item states. The simulator checks time only when invoked. There is no automatic recovery yet. Workers, per-item reservation and periodic reconciliation belong to later milestones. A pure function alone cannot prevent concurrent writers from committing stale data. The storage layer must read the latest item and run in the same transaction that writes the decision.

Run `npm run check` for [deterministic transition tests](../tests/execution.test.ts), `npm run test:api` for [emulator tests](../tests/api.integration.test.ts) and `npm run demo:api` to observe the three run states through HTTP.
