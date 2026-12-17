# Event-driven dispatch

[README](../README.md) · [HTTP API](api.md) · [Execution state machine](execution.md)

Confirming a run records a fact. A new run exists with a frozen plan and two pending items per selected case. A Firestore creation event tells the dispatcher about that fact. Each task it prepares describes one piece of work for a future consumer.

## Reproduce the handoff

Run `npm run demo:api` after `npm ci` with Node 22.12+ or 24 and Java 21+. The [demo](../scripts/api-demo.mjs) creates a temporary user, confirms a 24-case run twice with one idempotency key and polls the status URL. The Firestore trigger runs in a separate Functions emulator process.

```text
Dispatch: 48 tasks prepared, 0 model calls
Queue: 48 accepted, 48 duplicates on replay
Queue probe: 49 deliveries including 1 retry, 0 evaluations
QUEUED · 0/48 items complete
RUNNING · 0/48 items complete
FINISHED · 48/48 items complete
```

The demo [publishes the outbox to a controlled queue](queue.md) and tests transport before explicitly starting the fixture simulator. In a manual session, `npm run api:finish` remains the local operator command. Deployment and asynchronous workers belong to later stages.

## How the event travels

```mermaid
sequenceDiagram
    participant Client
    participant API as Fastify
    participant DB as Firestore
    participant D as dispatchRun
    Client->>API: Confirm preview and idempotency key
    API->>DB: Commit receipt, run and pending items
    DB-->>API: Commit accepted
    par HTTP response
        API-->>Client: 202 and status URL
    and Creation event
        DB-->>D: Run document created
        D->>DB: Read current run and pending item identities
        D->>DB: Commit all routing records and tasksPrepared
    end
    Client->>API: GET status URL
    API-->>Client: QUEUED, 48 prepared, 0 completed
```

The two branches can finish in either order. A client that reads immediately after `202` can see `tasksPrepared` equal to zero. After dispatch it equals `total`. The run stays `QUEUED` until processing starts. The [state machine](execution.md) owns `completed` and the run status.

1. [Fastify](../apps/api/src/runs.ts) creates the run and all its pending items in one transaction. A preview alone creates no run.
2. [dispatchRun](../apps/functions/src/index.ts) subscribes to `onDocumentCreated` at `projects/{projectId}/runs/{runId}`. Updating progress or creating child documents cannot retrigger that subscription.
3. [The handler](../apps/functions/src/dispatcher.ts) re-reads the run. A delayed notification may refer to a run that is already processing, expired or gone. The handler verifies the call limit and checks the identities and states of the stored items against the selection.
4. [A pure function](../packages/core/src/dispatcher.ts) expands each selected case into exactly two tasks. This is a fan-out. A 17-call budget fits eight pairs, so the dispatcher prepares 16 tasks. It never selects cases again.
5. One transaction creates the task descriptions in `runs/{runId}/dispatches/{caseId}-{side}` and updates `tasksPrepared`. These records form an outbox. After commit, `publishRunTasks` can read and submit the batch even if the original event has already been handled.

Each dispatch document has exactly four fields. The [strict schema](../packages/contracts/src/execution.ts) rejects extra fields such as input text, prompts, expected values, outputs and user identity.

```json
{ "projectId": "demo", "runId": "run-1", "caseId": "canada-only", "side": "b" }
```

## Why delivery can repeat

The [Firestore event contract](https://firebase.google.com/docs/functions/firestore-events) allows duplicate notifications and reordering. HTTP idempotency protects the creation of a run. The dispatcher independently protects the creation of its tasks. Two deliveries can race for the same run. Both read the run inside a transaction. Once one commits, a repeated transaction sees the prepared count and leaves every task untouched.

| Outcome | Meaning |
| --- | --- |
| `PREPARED` | All routing records and their count committed together |
| `DUPLICATE` | The queued run already has a complete batch |
| `MISSING` or `INACTIVE` | The run disappeared or left the queue |
| `EXPIRED` | The run deadline has passed. Expiration handling belongs to the state machine and future reconciler. |
| `INVALID` | The stored plan or items disagree. The function logs a diagnostic and writes no tasks. |

Unexpected errors propagate for [function retries](https://firebase.google.com/docs/functions/retries). [Firestore can repeat transaction callbacks](https://firebase.google.com/docs/firestore/manage-data/transactions), so the callback performs database operations only. Logs contain routing identifiers and the outcome. The API commit and the dispatch commit are separate. An event that never completes can leave a queued run with zero prepared tasks until recovery is implemented.

For N selected cases, initial dispatch reads one run and 2N item documents, then writes 2N dispatch documents and one counter update. A duplicate on a prepared run only reads the run. The current limit is 50 cases. Staging still needs packaging of the local workspaces, validation of cloud permissions, retry behavior and cost measurement.

## Verification

- `npm run check` exercises [task expansion, payload restrictions and stable keys](../tests/dispatcher.test.ts).
- `npm run test:api` exercises [automatic delivery, duplicate notifications, concurrent transactions and invalid input](../tests/api.integration.test.ts) with the [Firebase emulators](https://firebase.google.com/docs/functions/local-emulator). The automatic-delivery test waits for the outbox before calling the handler directly to simulate redelivery.
- `npm run demo:api` shows the boundary between dispatch and execution over HTTP. Run emulator commands one at a time.
