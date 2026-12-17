# Task queue

[README](../README.md) · [Dispatcher](dispatcher.md) · [Execution states](execution.md)

**Why can 48 tasks produce 49 deliveries and zero completed items?** A task identifies work. A delivery gives a consumer a chance to do that work. Only recording a terminal item advances evaluation progress.

## Reproduce a lost acknowledgment

With Node 22.12+ on the 22.x line or Node 24 and Java 21+, run `npm ci` and `npm run demo:api`. The [demo](../scripts/api-demo.mjs) confirms a 24-case plan twice and waits for the Firestore trigger. It then publishes the same outbox twice to one in-memory queue. A test consumer simulates a lost acknowledgment on the first delivery and acknowledges the rest.

```text
Dispatch: 48 tasks prepared, 0 model calls
Queue: 48 accepted, 48 duplicates on replay
Queue probe: 49 deliveries including 1 retry, 0 evaluations
QUEUED · 0/48 items complete
```

The queue probe ends here. The demo invokes the batch simulator separately to reach `FINISHED`. A queue acknowledgment never modifies `completed`, `modelCalls` or the item state.

## Two failures that look alike

| Lost response | What the sender knows | Recovery |
| --- | --- | --- |
| Queue accepted a task, publisher missed the response | The publisher cannot tell whether the task exists | Replay the outbox with the same task names |
| Consumer received a task, queue missed the acknowledgment | The queue cannot tell whether processing finished | Deliver again within the retry policy. The worker must check the stored item before doing work |

```mermaid
sequenceDiagram
    participant P as Publisher
    participant Q as Queue
    participant C as Test consumer
    P->>Q: Enqueue named task A
    Q--xP: Acceptance response lost
    P->>Q: Enqueue same name
    Q-->>P: DUPLICATE
    Q->>C: A, delivery 1
    C--xQ: Acknowledgment lost
    Note over Q: Wait at least one virtual second
    Q->>C: A, delivery 2
    C-->>Q: Acknowledge
```

The first failure is covered by the [integration suite](../tests/api.integration.test.ts). An eight-task batch loses the response after the third acceptance. On replay, three tasks are recognized and five are added, even if a consumer already moved the run to `RUNNING`. The demo covers the second failure.

## Producer contract

The [publisher](../apps/functions/src/dispatcher.ts) depends on one [operation](../packages/contracts/src/execution.ts), `enqueue(task)`. It reads the run and checks every outbox record against the frozen selection, document key and run scope before the first submission. A missing or corrupt batch fails validation. It skips unprepared and finished runs and checks the deadline before each enqueue. A run can change during publication, so the eventual worker must recheck its state.

Publication happens **after** the Firestore transaction commits. For at most 100 tasks, the publisher submits one at a time and stops on unexpected failure. It can repeat the entire batch without a second database write per acceptance. The API field `tasksPrepared` counts durable outbox records only.

Both [adapters](../packages/adapters/src/queue.ts) validate a strict payload of `projectId`, `runId`, `caseId` and `side`. The name is the SHA-256 digest of a JSON array of those four values in that order. Including the project and run prevents collisions across evaluations. The fixed tuple also avoids ambiguous names when IDs contain hyphens. The name stays in transport metadata.

## Local controls

Each test creates one `ControlledTaskQueue`. Its virtual clock starts at zero. No timers or background consumers run.

| Control | Effect |
| --- | --- |
| `enqueue(task)` | Accept a copy once per queue instance. Replays return `DUPLICATE`, including after acknowledgment or exhaustion. |
| `take()` or `take(task)` | Start the first available delivery or choose a specific one, for example B before A. An unavailable task or full queue returns `undefined`. |
| `delivery.ack()` | Release one in-flight slot. The same delivery cannot settle twice. |
| `delivery.retry()` | Release the slot and schedule another delivery, or return `EXHAUSTED` on the third failure. |
| `advanceBy(ms)` | Move virtual time forward. Delayed work still requires an explicit `take`. |
| `pending` and `inFlight` | Count waiting tasks, including delayed retries, and unsettled deliveries respectively. |

At most two deliveries can be in flight. At most two can start in a rolling second across all runs, including retries. A fast consumer can free both slots and still have to wait. Slow consumers hold both slots even after a full second. The waiting tasks absorb the backlog.

The three-delivery budget includes the initial attempt. For immediate failures at virtual time 0, retries become eligible at 1 s and 3 s. Waiting starts when the failure is reported. Exhaustion ends transport attempts. Recovery of unfinished items belongs to the reconciler. A transport retry never authorizes another paid call.

## Firebase boundary

The [function entry point](../apps/functions/src/index.ts) leaves cloud publication disabled by default and inside the Functions emulator. The demo owns its queue in the same process as the test consumer. The outbox survives a publisher restart in Firestore. Local queue contents last only as long as their instance.

The Firebase Admin adapter targets `evaluateSide`. Only `functions/task-already-exists` counts as a duplicate. Other failures propagate to the event handler for retry. The [SDK test](../tests/queue.test.ts) sends real Admin SDK requests to a loopback HTTP server and checks the task name, encoded body and responses for success, duplicate and permission failure.

The future [task function](https://firebase.google.com/docs/functions/task-functions) must apply `queueOptions` on deployment. Creating a producer alone does not provision a queue. Keep `CASEDIFF_TASK_QUEUE=firebase` unset until that consumer, permissions and staging checks are in place.

The local rolling window is deliberately strict. [Cloud Tasks uses a token bucket](https://docs.cloud.google.com/tasks/docs/configuring-queues) and can burst. Its [task name retention is finite](https://docs.cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues.tasks/create), and [delivery can repeat or arrive out of order](https://docs.cloud.google.com/tasks/docs/common-pitfalls). A worker still needs transactional reservation before contacting a model.

Run `npm run check` for deterministic delivery and the local SDK test. Run `npm run test:api` separately for the Firestore handoff, partial publication, corrupt outboxes and the 100-task boundary.
