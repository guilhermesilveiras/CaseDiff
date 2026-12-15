# Local evaluation engine

[README](../README.md) · [Data contracts](contracts.md) · [Release criteria](mvp.md#3-como-avaliar-uma-versão)

## Reproduce the eligibility regression

From the repository root, after `npm ci`, run

```sh
npm run evaluate -- examples/job-listings --case canada-only --run-id example-selected-run
```

The example has three labeled fields. A gets the currency wrong. B fixes the currency and changes who is eligible to apply.

| Field | Reference | A | B | Outcome |
| --- | --- | --- | --- | --- |
| remote | true | true | true | STABLE |
| worldwide | false | false | true | REGRESSION, critical |
| currency | CAD | USD | CAD | IMPROVEMENT |

Both score 2/3. The global eligibility error blocks B because this case explicitly marks `worldwide` as critical. The [complete JSON for this selection](report.example.json) includes 24 total cases and one planned case.

## From files to a verdict

1. **Read the fixture.** [The file adapter](../packages/adapters/src/index.ts) validates the suite and its paired recordings. Missing IDs or mismatched revisions prevent execution. A raw model reply may still be malformed.
2. **Resolve the plan.** [The core](../packages/core/src/index.ts) indexes cases and recordings by ID and sorts a copy of the requested IDs. Omit IDs to run all cases. Empty, unknown or duplicate selections are errors. Inputs stay unchanged. Supplying the same run ID and data yields the same report even when rows arrive in a different order.
3. **Check each side.** [The comparator](../packages/core/src/compare.ts) parses received text and applies the [same schema check](../packages/contracts/src/suite.ts) used for references. Each broken output produces one issue. A missing nullable key is still a contract failure. Explicit null is valid only when declared.
4. **Compare valid pairs.** Evaluate A and B independently against the reference. Trim outer string whitespace for equality only. Preserve case, internal whitespace and the original values in the evidence. Numbers use JavaScript's finite number representation. No text-to-number coercion or approximate matching occurs.
5. **Aggregate first, decide last.** [The decision function](../packages/core/src/decision.ts) counts all evidence before applying precedence. A blocker in the first case must not hide a timeout in the last one.

Two booleans determine a field's outcome. They also let us calculate both accuracy counts from the same data without evaluating the fields twice.

| A correct | B correct | Outcome | Contributes to |
| --- | --- | --- | --- |
| Yes | Yes | STABLE | A and B |
| Yes | No | REGRESSION | A only |
| No | Yes | IMPROVEMENT | B only |
| No | No | PERSISTENT_ERROR | Neither, even when the two wrong values differ |

## Decision policy

Apply the first matching row. The policy can be tested independently of the example domains.

| Verdict | When it applies |
| --- | --- |
| BLOCK | B returned invalid JSON, violated the schema, or missed any critical reference value. A critical error persisting across both versions also blocks. |
| INCONCLUSIVE | A planned pair could not be compared because of an operational failure or invalid baseline, and there is no known blocker. |
| REVIEW | A noncritical regression occurred or some cases were deliberately left outside the plan. |
| PASS | All cases are comparable, no field regressed and B has no critical errors. A pre-existing noncritical error can remain. |

If A timed out but B arrived, the engine can still check B against the critical reference values. It reports any observed critical errors under the unavailable case and keeps that pair out of both accuracy counts. There is insufficient evidence to label the change a regression.

## Reading the summary

- `plannedCases` is the number of selected IDs. `totalCases` is the entire suite size.
- `receivedPairs` includes cases with two raw responses, even malformed ones. `comparablePairs` requires two contract-valid responses. `evaluatedFields` counts only their fields.
- `correctA` and `correctB` share that field denominator. When zero fields were evaluated, accuracy is undefined.
- `outcomes` counts fields. `regressedCases` counts distinct cases with at least one regression. The two swapped owners in the meeting called `handoff` contribute two regressed fields and one regressed case.
- `candidateCriticalErrors` counts observed wrong critical fields in B. `contractErrors` and `operationalErrors` count affected sides. A pair can have two issues. Invalid JSON and schema violations belong to the first category. Provider failures and unconfirmed operations belong to the second.

## Local command

| Option | Behavior |
| --- | --- |
| `--case ID` | Inspect a specific case. Repeat for multiple IDs. This manual filter makes no prediction about unobserved cases. |
| `--run-id ID` | Supply an ID for repeatable output. Defaults to a random UUID created by the command outside the engine. |
| `--out FILE` | Create the parent directory as needed and write JSON exclusively. Use a fresh file to avoid overwriting evidence. |
| `--out -` | Write only JSON to stdout. Use `npm run --silent evaluate -- examples/meeting-notes --out -` to suppress npm banners too. |

The command exits with 0 when a report is produced. Invalid input, a bad selection or an export failure exits with 1. For automatic selection under a call limit, use [plan and replay](selection.md). Only a complete, comparable report can serve as a replay reference.

## Cost of the algorithm

For N input cases, K selected cases, F fields per case and L bytes of selected responses, expected work after loading is O(N + K log K + L + KF) with bounded identifiers. Two maps provide keyed lookup. Sorting the selected IDs makes the result reproducible. The maps need O(N) entries and the report stores up to K × F field records plus their values. No provider call is made.

## Limitations

These fixtures are authored examples. This run cannot measure model variability or the performance of a live provider. The evaluator compares flat JSON objects only. It uses native JSON parsing, so a repeated object key keeps its last value. Inputs should use unique keys. The decision is only as reliable as the supplied labels and criticality settings.
