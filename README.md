# CaseDiff

**Regression testing for AI applications that extract structured data.**

Which test cases should you run when a full evaluation is expensive? How many regressions would that choice miss?

**Stage 4.3 · Task queue.** Preview the cases that fit a call limit, confirm a run and track each side of a comparison. A Firestore creation event prepares one task per selected case and prompt. Try a lost acknowledgment in the local queue, then replay recorded A/B responses to see which regressions a smaller run would miss. Both examples use synthetic data and run locally without model credentials.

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

The demo starts the Firebase emulators, signs in a temporary user and imports Job Listings. It confirms the same preview twice, checks that both requests return one run ID and waits for the [dispatcher](docs/dispatcher.md) to prepare 48 tasks.

The [controlled queue](docs/queue.md) accepts those 48 tasks once across two publications. Simulating a lost acknowledgment produces **49 deliveries for 48 tasks**. The run still has zero completed items. The demo then invokes the fixture simulator separately. The 17-call replay finds **3 of 5** regressed cases. The emulators stop when the command exits.

Watch the API report `QUEUED 0/48`, `RUNNING 0/48` and `FINISHED 48/48`. The evaluation still returns BLOCK. Completion counts terminal items, including failures. The verdict describes whether the candidate prompt is safe to release according to the [evaluation rules](docs/evaluation.md).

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
| `npm run test:api` | Test authentication, persistence and Firestore event delivery through the Firebase emulators |
| `npm run build` | Compile the TypeScript packages and type-check scripts and tests |
| `npm run lint` | Check formatting, imports and lint rules with Biome |
| `npm run examples` | Validate all suite and recording files without scoring them |

The [contracts](packages/contracts/src/index.ts) define the versioned data formats. The [file adapter](packages/adapters/src/index.ts) reads bounded UTF-8 documents. The [evaluation engine](packages/core/src/index.ts) consumes the validated input without touching files, clocks or external services.

## Planned architecture

```mermaid
flowchart LR
    UI["Flutter Web"] -->|"ID token"| API["Fastify API on Cloud Run"]
    API --> DB[("Firestore")]
    DB -->|"Run created"| Dispatch["Dispatcher function"]
    Dispatch --> Outbox[("Firestore dispatches")]
    Outbox --> Publisher["Publisher"]
    Publisher --> Local["Controlled queue (local demo)"]
    Publisher -.-> Q["Cloud Tasks"]
    Q -.-> Worker["Evaluation function"]
    Worker -->|"One input per call"| Model["Fixture or Gemini"]
    Worker -->|"Results and progress"| DB
    API -->|"Progress and report"| UI
```

The TypeScript engine, Fastify API and Firestore trigger run locally. The demo drives an in-memory queue with virtual time. The Firebase Admin producer is disabled by default. Deploying a queue, connecting workers, building the web client and calling live models are future work.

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
