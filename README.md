# CaseDiff

**Regression testing for AI applications that extract structured data.**

Which test cases should you run when a full evaluation is expensive? How many regressions would that choice miss?

**Stage 2 · Budgeted test selection and offline replay.** Compare recorded A/B responses against labeled examples, choose cases under a call limit and see exactly which regressions a smaller run would miss. Both examples use synthetic data and run locally without model credentials.

## Try the examples

Use Node.js 22.11+ or 24 and npm. Try one case where both prompts get the same number of fields right.

```sh
npm ci
npm run evaluate -- examples/job-listings --case canada-only --run-id example-selected-run
```

Both versions score **2/3**. Version B fixes the currency but incorrectly marks a Canada-only role as open worldwide. Because eligibility is critical, the verdict is **BLOCK**. Inspect the [generated report](docs/report.example.json).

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
| `npm run check` | Run the same lint, build, test and example checks as CI |
| `npm test` | Build the workspaces and run Vitest |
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
    Dispatch --> Q["Cloud Tasks"]
    Q --> Worker["Evaluation function"]
    Worker -->|"One input per call"| Model["Fixture or Gemini"]
    Worker -->|"Results and progress"| DB
    API -->|"Progress and report"| UI
```

Only the local TypeScript engine and file-based workflow are implemented. Live model calls will be an explicit, separate operation.

## Design documents

| Document | Decision |
| --- | --- |
| [Data contracts v1](docs/contracts.md) | How to write a suite, record responses and read validation errors |
| [Evaluation engine](docs/evaluation.md) | How scores, missing evidence and release verdicts work |
| [Test selection and replay](docs/selection.md) | How each case earns a slot and how to reproduce the experiment |
| [MVP scope and evaluation protocol](docs/mvp.md) | What counts as a regression, how selection works and what qualifies for release |
| [System architecture](docs/architecture.md) | Service boundaries, data model, API, failure handling and access control |
| [Development roadmap](docs/roadmap.md) | Delivery order, estimates, exit criteria and the first demo |

No performance or cost savings have been measured on live models.
