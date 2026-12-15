# Choosing cases under a call limit

[README](../README.md) · [Evaluation rules](evaluation.md) · [Roadmap](roadmap.md)

Suppose a suite contains 24 labeled inputs. Running both prompts costs 48 calls. With a limit of 17 calls we can evaluate eight complete pairs. Which eight should we trust, and what evidence would we lose?

## Reproduce one decision

```sh
npm run plan -- examples/job-listings --budget 17 --tag geography --tag currency --seed 42
npm run replay -- examples/job-listings --budget 17 --tag geography --tag currency --seed 42
```

The planner spends 16 calls on paper and leaves one unused. Both strategies keep `canada-only`, `correction`, `remote-interview` and `us-only` because each has a critical field. Only the four optional choices can differ.

| Strategy | Optional cases selected | Regressed cases found | Missed cases |
| --- | --- | ---: | --- |
| Risk | `brazil-only`, `global-cad`, `global-training`, `relocation` | 3/5 | `europe-only`, `remote-argentina` |
| Random | `relocation`, `currency-symbol`, `global-training`, `no-relocation` | 2/5 | `brazil-only`, `europe-only`, `remote-argentina` |

All three missed IDs involve the `worldwide` field. Both plans cover 8/24 cases and would avoid 32 calls relative to a full run. Both block B because of errors in mandatory cases. The verdict alone hides how many other regressions went undetected.

## Selection policy v1

The [planner](../packages/core/src/selection.ts) uses a deterministic priority order. Its inputs are suite identity and revision, IDs, tags, critical fields, call limit, strategy, seed, declared change tags and optional prior failures. The [command](../scripts/selection.mjs) projects the validated suite to those metadata fields. Inputs, labels and current A/B responses stay outside the ranking function.

1. Convert the call limit into `floor(budget / 2)` pairs, capped at suite size. Require at least one pair. Cases with any critical field enter first in ID order. Reject insufficient budgets before reading current responses.
2. **Full** requires capacity for every case. **Random** takes the remaining slots from a seeded permutation of optional IDs, without replacement. It ignores failure history and tag scores.
3. **Risk** ranks optional cases by prior candidate failure first, distinct matching tag count second, then ascending ID. A failure means B was wrong on at least one field, including a persistent error. With no prior run, all cases start tied on history. With no matching tags either, ID order decides priority.
4. When there are at least two optional slots and the suite exceeds capacity, risk uses one of those slots for exploration. It fills the other slots from the ranking, then takes the first remaining case in the same seeded permutation used by random. A single optional slot always goes to the highest priority case.
5. Freeze the selected IDs, reasons, matched tags, prior failure flags, budget, seed, policy version and history run ID. Each inclusion has a reason such as `CRITICAL`, `HISTORY`, `TAGS`, `ID_ORDER`, `EXPLORATION`, `RANDOM` or `FULL`.

The permutation sorts the hexadecimal SHA-256 digest of `seed:caseId`, breaking ties by ID. A fixed seed gives a stable ordering even if the source file is shuffled. The seed changes the exploration and control draws. It never changes the recorded responses. Ranking N cases takes O(N log N) comparisons. Matching tags uses sets and sorting the matched tags makes their display stable.

## What replay can measure

[Replay](../packages/core/src/replay.ts) needs a complete, comparable reference. It checks the suite revision, case IDs, field types, expected values, criticality and recorded outcomes. It rejects partial reports and unavailable pairs. It recomputes the [verdict](evaluation.md) on the selected subset. A clean partial run still requires REVIEW.

| Output | Interpretation |
| --- | --- |
| `coverage` | Selected pairs divided by all pairs |
| `detection` | Selected cases with a regression divided by all cases with a regression. Each affected case counts once, even if two fields regressed. A zero denominator gives a null rate. |
| `optionalDetection` | The same calculation restricted to cases with no critical fields. This isolates choices the policy can influence. |
| `missed` | Omitted regression IDs, affected fields and field criticality |
| `avoidableCalls` | Two times the omitted pairs, assuming one generation per side |
| `newCalls` | Always zero during replay |
| `cost` | Separate selected and full projections from the supplied pair prices. Unknown without prices. |

A standalone partial run lacks evidence about skipped cases. Only the full reference lets replay identify misses. The [ten-case acceptance test](../tests/selection.test.ts) selects four pairs, finds two of three regressed cases, lists `batch-7.boxes` as missed and reports twelve avoidable calls.

### Command options

| Option | Meaning |
| --- | --- |
| `--budget N` | Required maximum calls for plan and replay. Odd balances remain unused. |
| `--strategy risk\|random\|full` | Plan defaults to risk. Replay defaults to comparing risk and random at the same budget. |
| `--tag TAG` | Repeat for each change tag. Duplicates count once. |
| `--seed N` | Unsigned 32-bit integer. Default 1. |
| `--history FILE` | Prior comparable full report for risk. Omit for a cold start. |
| `--reference FILE` | Full evaluation report for replay. By default the command evaluates the local recordings once after creating all plans for that suite. |
| `--costs FILE` | Optional prices for the same replay reference. |
| `--out FILE` or `--out -` | Create a new JSON file or write JSON to stdout. Use `npm run --silent` to suppress npm banners. |

For example, save a report and use it independently of the recordings.

```sh
npm run evaluate -- examples/job-listings --run-id jobs-full --out reports/jobs-full.json
npm run replay -- examples/job-listings --reference reports/jobs-full.json --budget 24 --tag geography --tag currency --seed 1
```

Use `--history` only for an earlier completed evaluation with comparable settings. Replay rejects using the same run ID as both history and reference. A v1 local report has no trusted time or provider identity. The operator must verify chronology and provenance, including whether a file is a renamed copy of current observations. The benchmark uses no history.

### Unequal pair prices

```sh
npm run replay -- examples/meeting-notes --strategy risk --budget 12 --tag correction --tag dates --seed 42 --costs docs/costs.example.json
```

The [simulated prices](costs.example.json) give 1,550 micro-USD for six selected pairs out of 2,600 for twelve pairs. Half of the calls would account for about 60% of this fictional total. The [schema](../packages/contracts/src/costs.ts) also supports `ESTIMATED` prices supplied from usage data. Each total becomes unknown if any price needed for that total is missing or null. Zero is a valid known price.

## Benchmark on frozen recordings

```sh
npm run benchmark -- --out reports/benchmark.json
```

The [experiment](../scripts/benchmark.mjs) uses policy v1, revision 2 of both synthetic suites, no prior history, and seeds 1 through 20. Job Listings uses `geography` and `currency`. Meeting Notes uses `correction` and `dates`. Both strategies receive the same mandatory cases and seed. The script rounds each fraction of the suite down to whole pairs and records infeasible budgets explicitly.

Each cell gives **median cases found / total regressed cases [minimum–maximum found]**. For twenty seeds the median averages the tenth and eleventh sorted counts. The optional columns exclude every mandatory case. Calls avoided are projections against full execution.

| Suite | Budget | Pairs | Risk | Random | Optional risk | Optional random | Calls avoided |
| --- | ---: | ---: | --- | --- | --- | --- | ---: |
| Jobs | 25% | 6/24 | 3/5 [3–3] | 2/5 [2–3] | 1/3 [1–1] | 0/3 [0–1] | 36 |
| Jobs | 50% | 12/24 | 4/5 [4–5] | 3/5 [2–4] | 2/3 [2–3] | 1/3 [0–2] | 24 |
| Jobs | 75% | 18/24 | 5/5 [5–5] | 4/5 [3–5] | 3/3 [3–3] | 2/3 [1–3] | 12 |
| Jobs | 100% | 24/24 | 5/5 [5–5] | 5/5 [5–5] | 3/3 [3–3] | 3/3 [3–3] | 0 |
| Meetings | 25% | 3/12 | 1/3 [1–1] | 1/3 [1–1] | 0/2 [0–0] | 0/2 [0–0] | 18 |
| Meetings | 50% | 6/12 | 1/3 [1–2] | 2/3 [1–3] | 0/2 [0–1] | 1/2 [0–2] | 12 |
| Meetings | 75% | 9/12 | 2/3 [1–2] | 2/3 [1–3] | 1/2 [0–1] | 1/2 [0–2] | 6 |
| Meetings | 100% | 12/12 | 3/3 [3–3] | 3/3 [3–3] | 2/2 [2–2] | 2/2 [2–2] | 0 |

### Where the policy failed

At 50% on jobs, risk detected more regressions than random on 16 seeds and tied on four. It still missed `europe-only` on 19 seeds. At 50% on meetings, it lost on ten seeds and tied on ten. It missed `draft-count` on all twenty and `reverse-order` on sixteen. Neither case shares a declared change tag. The two ranked slots go to other inputs, leaving only the exploration slot to detect either failure. At 25% on meetings the mandatory cases take every slot.

The JSON export lists selected and missed IDs per seed for all 320 plans. Both references had zero contract errors and zero operational errors. Neither supplied price data, so financial savings remain unknown. Both strategies recovered every observed regression at full coverage.

These are deliberately constructed examples with known errors. The seeds measure variation in which cases get selected on the same two sets of responses. Evaluating whether the tags predict failures in practice requires new changes and independent model outputs.
