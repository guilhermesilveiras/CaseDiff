# Data contracts · v1

[README](../README.md) · [MVP](mvp.md) · [Roadmap](roadmap.md)

## What the validator verifies

An example directory contains two independent UTF-8 JSON files. The **suite** describes what the correct answers should be. The **recordings** preserve what the two prompt versions returned. The evaluation report describes how the two sides compare with the reference.

For a worked example, open the [job listing suite](../examples/job-listings/suite.json), its [recordings](../examples/job-listings/recordings.json) and the [report for one selected case](report.example.json). An integration test regenerates the report and verifies every field.

[Replay](selection.md) can consume a full report and an optional [cost file](costs.example.json). The [cost schema](../packages/contracts/src/costs.ts) identifies the suite, revision and run. Each entry in `pairMicrosUsd` covers both responses in millionths of a US dollar. A zero is a known free pair. A missing or null price makes any sum containing that pair unknown.

Run `npm run examples -- examples/job-listings` from the repository root after installing dependencies. The checker accepts multiple directories and exits with a nonzero status if any fails. Running `npm run examples` checks every folder under `examples/`.

## Common fields

| Key | Meaning |
| --- | --- |
| `formatVersion` | Integer 1. Identifies the shape of the file. Reject unknown formats. |
| `suiteId` | Stable identifier for a dataset, such as `meeting-notes`. |
| `revision` | Positive integer identifying this edition of the data. Increment it when inputs, labels, field definitions or criticality change. |

All documents use strict objects. IDs, tags, field names and error codes are case-sensitive, 1–64 characters, begin with an ASCII letter or digit and may also contain underscores and hyphens. Text values can use Unicode. Author each JSON object with unique keys.

## 1. Suite

See [suite.ts](../packages/contracts/src/suite.ts). Each suite defines its own output schema and may describe any domain.

- `name` is a nonempty display name with up to 120 characters after trimming.
- `schema` is a restricted JSON Schema object. Supply 1–20 properties, list every name exactly once in `required` and set `additionalProperties` to false.
- Each property contains only `type`. Supported values are `"string"`, `"number"`, `"boolean"` or a two-element array such as `["string", "null"]`. The second position is always `"null"`. Nested objects and arrays of data are outside v1.
- `cases` contains 1–50 entries. Each entry has a unique `id`, nonblank `input`, `tags`, `expected` and `criticalFields`. Both lists may be empty.
- `expected` contains every declared property with its declared type. Use explicit null when the source omits a nullable value. A string such as `"3"` fails a number check. Unknown fields and repeated or undeclared critical fields fail validation.

The validator checks structural consistency. A human author remains responsible for the factual reference and the choice of critical fields.

## 2. Recordings

See [recordings.ts](../packages/contracts/src/recordings.ts). Use the same suite ID and revision. Store both prompt texts in `prompts.a` and `prompts.b`. The list `pairs` must cover every case exactly once. An item's `caseId` links it to the suite, so file order has no effect. Supply both `a` and `b` for every pair.

| Status | Required payload | Meaning |
| --- | --- | --- |
| `RECEIVED` | `raw` string | Preserve exactly what the model sent, even an empty or malformed response |
| `ERROR` | `code` | An operation failed with a known cause |
| `UNKNOWN` | `code` | The outcome could not be confirmed |

The JSON **file** must parse. A received `raw` value can itself contain invalid JSON. Keeping this distinction lets the evaluator report broken model responses without losing the run. Changing a prompt requires new recordings to represent a new experiment.

## 3. Report

See [report.ts](../packages/contracts/src/report.ts). A v1 report describes a `runId`, a `verdict` (`PASS`, `BLOCK`, `REVIEW`, `INCONCLUSIVE`), the suite's `totalCases` and one result per selected case. Result IDs are unique. A selection can cover fewer cases than the total.

- `COMPARED` contains a nonempty `fields` array. Each field records its name, reference, A, B, criticality and outcome. Outcomes are `STABLE`, `REGRESSION`, `IMPROVEMENT` and `PERSISTENT_ERROR`.
- `UNAVAILABLE` contains `issues` instead of fabricated field results. Each affected side has a single issue with a code and a kind of `CONTRACT`, `ERROR` or `UNKNOWN`.

Contract issues may include the offending `field`. If A is unavailable, a valid B can still expose a critical mismatch. The unavailable result then carries `candidateCriticalErrors` with the field name, expected value and B's value. There is no claim about a change from A in that case.

The [engine](evaluation.md) always includes a `summary` of coverage, outcomes, correct fields and error counts. These additions are optional when reading an earlier v1 report. Use the updated reader for new reports. Structural validation alone does not recompute a saved verdict.

## Limits and diagnostics

| Resource | Inclusive limit | How it is measured |
| --- | ---: | --- |
| Each import file | 512 KiB | Bytes on disk, including whitespace |
| Case input | 8 KiB | UTF-8 bytes of decoded text |
| Expected answer | 8 KiB | UTF-8 bytes after compact JSON serialization |
| Each prompt | 4 KiB | UTF-8 bytes of decoded text |
| Each raw reply | 8 KiB | UTF-8 bytes of decoded text |

For example, `suite.cases.0.expected.remote: TYPE_MISMATCH` identifies the first case's reference field. Supply the JSON boolean `true` or `false`. If the checker reports a missing recording, locate the pair by ID before editing the suite. File and encoding errors include the affected path.

## Engineering decisions

- **TypeScript and Zod.** Files enter the adapter as unknown values. Runtime validation proves their shape. TypeScript derives the corresponding types from those same validators to keep both views aligned.
- **Separate packages.** The contracts package owns format rules. The adapter owns reading files and presenting errors. An HTTP endpoint can reuse the rules without depending on a directory layout.
- **Separate format and data versions.** Revising a label changes the dataset revision. A breaking change to the format requires a new format version. Both numbers travel with recordings and reports.
- **Domain independence.** The example datasets declare different fields. A third schema in the [tests](../tests/contracts.test.ts) uses parcel delivery to exercise the same validator. Adding a dataset requires no new application branch.
