# CaseDiff

**Regression testing for AI applications that extract structured data.**

CaseDiff compares two prompts field by field, selects test cases under a call budget and replays recorded responses to show which regressions a smaller run would miss. Both example suites use synthetic data and run locally without model credentials.

In the Job Listings example, prompt B improves from **59 to 66 correct fields out of 72**. It also introduces five regressions. A [17-call budget](#what-happens-with-only-17-calls) catches three of them.

**Stage 4.3 · Task queue.** The [local demo](#walk-through-the-api) shows how 48 tasks produce 49 deliveries when an acknowledgment is lost. See the [queue design](docs/queue.md) or [run the queue tests](#development).

## Try the examples

Use Node.js 22.12+ on the 22.x line or Node.js 24 and npm. Try one case where both prompts get the same number of fields right.

```sh
npm ci
npm run evaluate -- examples/job-listings --case canada-only --run-id example-selected-run
```

Both versions score **2/3**. Version B fixes the currency but incorrectly marks a Canada-only role as open worldwide. Because eligibility is critical, the verdict is **BLOCK**. Inspect the [generated report](docs/report.example.json).

### Walk through the API

With Java 21+ on your path, run the local HTTP demo.

```sh
npm run demo:api
```

The demo starts the Firebase emulators, signs in a temporary user and imports Job Listings. Confirming the same preview twice returns one run ID. The [dispatcher](docs/dispatcher.md) prepares two tasks per case, one for each prompt.

```text
Dispatch: 48 tasks prepared, 0 model calls
Queue: 48 accepted, 48 duplicates on replay
Queue probe: 49 deliveries including 1 retry, 0 evaluations
QUEUED · 0/48 items complete
RUNNING · 0/48 items complete
FINISHED · 48/48 items complete
```

Two different events explain the counts.

- **Repeated publication.** The demo submits the same batch twice. Stable task names let the [queue](docs/queue.md) recognize all 48 duplicates.
- **Repeated delivery.** One acknowledgment is lost. The queue delivers that task again, bringing the total to 49. The test consumer only acknowledges deliveries, so evaluation progress stays at `0/48`.

The demo then starts the fixture simulator separately. It reaches `FINISHED` when all items have a terminal state, including failures. The [evaluation rules](docs/evaluation.md) still return `BLOCK` because the candidate introduced critical regressions. The emulators stop when the command exits.

For a running server, use `npm run api` and open the [OpenAPI 3.1 contract](http://127.0.0.1:3000/openapi.json). The [API guide](docs/api.md) covers token acquisition, local fixture completion and error responses.

### What happens with only 17 calls?

Each case needs two calls, one per prompt. Preview the eight pairs that fit, then replay the plan against all 24 recorded pairs.

```sh
npm run plan -- examples/job-listings --budget 17 --tag geography --tag currency --seed 42
npm run replay -- examples/job-listings --budget 17 --tag geography --tag currency --seed 42
npm run benchmark
```

Both strategies keep the four mandatory cases. Risk-based selection catches **3 of 5** regressed cases and misses `europe-only` and `remote-argentina`. The random control catches **2 of 5** and also misses `brazil-only`. Both verdicts are BLOCK. Replay makes zero new model calls.

At **half the full budget**, the direction changes across datasets. Each cell shows the median number of regressed cases detected across seeds 1–20.

| Synthetic suite | Pairs selected | Risk | Random control |
| --- | ---: | ---: | ---: |
| Job Listings | 12/24 | 4/5 | 3/5 |
| Meeting Notes | 6/12 | 1/3 | 2/3 |

The meeting tags missed two kinds of failure. See the [selection algorithm, missed cases and full experiment](docs/selection.md) for the explanation and reproducible commands.

### Evaluate all cases

To evaluate the complete suites and export one report, run

```sh
npm run evaluate -- examples/job-listings
npm run evaluate -- examples/meeting-notes --out reports/meetings.json
```

The export creates the parent directory and refuses to replace an existing file. Pass a different filename on subsequent runs. Repeat `--case ID` to inspect a manual subset. Use `npm run --silent evaluate -- examples/job-listings --out -` for JSON on stdout.

| Synthetic dataset | What the inputs exercise |
| --- | --- |
| [Job Listings](examples/job-listings/suite.json) · [A/B replies](examples/job-listings/recordings.json) | Location restrictions, negation and missing salary information |
| [Meeting Notes](examples/meeting-notes/suite.json) · [A/B replies](examples/meeting-notes/recordings.json) | Ownership, similar names and corrections during a conversation |

### Results on the included recordings

| Suite | Cases | Correct fields A → B | Improvements | Regressed fields | Affected cases | Verdict |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Job Listings | 24 | 59/72 → 66/72 | 12 | 5 | 5 | BLOCK |
| Meeting Notes | 12 | 42/48 → 42/48 | 5 | 5 | 3 | BLOCK |

The examples deliberately contain mistakes. One meeting can contain multiple regressions when the speakers swap responsibilities. These counts describe the fixtures only. A completed evaluation exits successfully even if its verdict is BLOCK. Read the report's `verdict` to make a release decision.

## Development

| Command | Purpose |
| --- | --- |
| `npm run check` | Run lint, build, offline tests and example checks |
| `npm test` | Build the workspaces and run the offline Vitest suite |
| `npm test -- tests/queue.test.ts` | Test delivery order, rate limits, retries and Firebase Admin requests locally without Java |
| `npm run test:api` | Test authentication, persistence, Firestore events and recovery from interrupted publication in the Firebase emulators |
| `npm run demo:api` | Reproduce duplicate publication and a lost acknowledgment, then evaluate the recorded replies |
| `npm run build` | Compile the TypeScript packages and type-check scripts and tests |
| `npm run lint` | Check formatting, imports and lint rules with Biome |
| `npm run examples` | Validate all suite and recording files without scoring them |

The [contracts](packages/contracts/src/index.ts) define the versioned data formats. The [file adapter](packages/adapters/src/index.ts) reads bounded UTF-8 documents. The [evaluation engine](packages/core/src/index.ts) consumes the validated input without touching files, clocks or external services.

## How the local demo works

```mermaid
flowchart LR
    Demo["Demo script"] -->|"Confirm run"| API["Fastify API"]
    API -->|"Persist plan and items"| DB[("Firestore")]
    DB -->|"Run created"| Dispatch["Dispatcher function"]
    Dispatch -->|"Prepare tasks"| Outbox[("Firestore outbox")]
    Outbox -->|"Read batch"| Publisher["Publisher"]
    Publisher --> Queue["In-memory queue"]
    Queue --> Probe["Test consumer"]
    Demo -->|"After the queue test"| Simulator["Fixture simulator"]
    Simulator -->|"Save results and progress"| DB
```

The [publisher](apps/functions/src/dispatcher.ts) reads the outbox after the Firestore transaction commits. Both [queue adapters](packages/adapters/src/queue.ts) implement the same [contract](packages/contracts/src/execution.ts). The demo controls time in memory so it can reproduce retries without waiting. Firebase Admin publication to Cloud Tasks is disabled by default.

The [next milestone](docs/roadmap.md) connects a worker to the queue to process one side of a comparison per task. The [target architecture](docs/architecture.md) also covers Cloud Run, Flutter Web and Gemini.

## Design documents

| Document | Decision |
| --- | --- |
| [Data contracts v1](docs/contracts.md) | How to write a suite, record responses and read validation errors |
| [Evaluation engine](docs/evaluation.md) | How scores, missing evidence and release verdicts work |
| [Test selection and replay](docs/selection.md) | How each case earns a slot and how to reproduce the experiment |
| [API guide](docs/api.md) | How to reproduce an authenticated run, retry a confirmation and read persisted evidence |
| [Execution state machine](docs/execution.md) | Which events change progress and how duplicate or late results are handled |
| [Event-driven dispatch](docs/dispatcher.md) | How one creation event produces a durable set of tasks and tolerates redelivery |
| [Task queue](docs/queue.md) | How to recover from a lost publication response, test retries and control throughput |
| [MVP scope and evaluation protocol](docs/mvp.md) | What counts as a regression, how selection works and what qualifies for release |
| [System architecture](docs/architecture.md) | Service boundaries, data model, API, failure handling and access control |
| [Development roadmap](docs/roadmap.md) | Delivery order, estimates, exit criteria and the first demo |

No performance or cost savings have been measured on live models.
