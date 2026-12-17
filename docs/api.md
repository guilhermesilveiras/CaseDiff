# CaseDiff HTTP API

[README](../README.md) · [Evaluation](evaluation.md) · [Selection](selection.md) · [Architecture](architecture.md)

## Run the demo

From the repository root, use Node 22.12+ on the 22.x line or Node 24, npm and Java 21+. The first run downloads the pinned Firebase CLI and the Firestore emulator. No Firebase account, service account key, paid project or model key is required.

```sh
npm ci
npm run check
npm run test:api
npm run demo:api
```

On a machine with Node 22.11, use `npm exec --yes --package=node@24.24.0 -- npm run demo:api` to run the demo with a compatible Node version without changing the global installation. The Firebase Admin authentication dependency loads an ES module from CommonJS. The lockfile also pins a compatible Firebase database types package for Node 22.

Each of `api`, `test:api` and `demo:api` starts its own Firebase emulator session. Run them one at a time. The [HTTP demo](../scripts/api-demo.mjs) signs in an anonymous account, creates a project, imports 24 cases, confirms the same request twice and checks the run ID. It completes the fixture and reads the report and replay over HTTP. Expected results include BLOCK, three of five regressed cases detected and zero model calls.

The [emulator configuration](../firebase.json) includes Auth, Firestore, Functions and Eventarc. Keep ports 9099, 8080, 5001 and 9299 available on loopback. The local trigger watches run creation and prepares dispatch records in Firestore. In `demo:api`, a [controlled queue](queue.md) receives the batch twice and simulates one lost acknowledgment before the simulator starts. The manual `api` command stops at the outbox until the operator runs `api:finish`. The queue has no public HTTP endpoint.

## Inspect the server

Run `npm run api` in one terminal. The API listens on `127.0.0.1:3000`. Open [GET /openapi.json](http://127.0.0.1:3000/openapi.json) for the OpenAPI 3.1 document. Fastify generates it from the same [Zod schemas](../packages/contracts/src/api.ts) used to check requests and responses.

The [local adapter](../packages/adapters/src/firebase.ts) checks for the demo project `demo-casediff`, Auth on `127.0.0.1:9099` and Firestore on `127.0.0.1:8080` before initializing the Admin SDK. Keep these services on loopback and use synthetic data. The [Auth emulator issues unsigned tokens](https://firebase.google.com/docs/emulator-suite/connect_auth). Never configure production services to trust emulator tokens. Data survives restarting a Fastify instance within the same emulator session. The default session discards data on emulator shutdown.

In a second PowerShell terminal, create a temporary account and project. Run these commands from the repository root. The token stays in memory.

```powershell
$api = 'http://127.0.0.1:3000/api/v1'
$auth = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo'
$user = Invoke-RestMethod -Method Post -Uri $auth -ContentType 'application/json' -Body '{"returnSecureToken":true}'
$headers = @{ Authorization = "Bearer $($user.idToken)" }
$post = @{ Method = 'Post'; Headers = $headers; ContentType = 'application/json' }
$project = Invoke-RestMethod @post -Uri "$api/projects" -Body '{"name":"Local demo"}'
$root = "$api/projects/$($project.projectId)"
$fixture = @{
  suite = Get-Content -Raw -Encoding utf8 examples/job-listings/suite.json | ConvertFrom-Json
  recordings = Get-Content -Raw -Encoding utf8 examples/job-listings/recordings.json | ConvertFrom-Json
}
$version = Invoke-RestMethod @post -Uri "$root/suite-versions" -Body ($fixture | ConvertTo-Json -Depth 20)
$config = @{
  versionId = $version.versionId
  provider = 'fixture'
  strategy = 'full'
  seed = 42
  budget = 48
  changedTags = @()
}
$preview = Invoke-RestMethod @post -Uri "$root/plans" -Body ($config | ConvertTo-Json)
$preview.plan.selected
```

Review the selected IDs and prompts. Confirm the plan and read its status.

```powershell
$config.planHash = $preview.planHash
$headers['Idempotency-Key'] = [guid]::NewGuid().ToString()
$run = Invoke-RestMethod @post -Uri "$root/runs" -Body ($config | ConvertTo-Json)
$status = "$root/runs/$($run.runId)"
Invoke-RestMethod -Headers $headers -Uri $status
```

The API returns `202 Accepted` and a `Location` header. The [dispatcher](dispatcher.md) runs asynchronously in the Functions emulator. Read the status URL until `tasksPrepared` equals `total`. A full Job Listings run should show 48 tasks prepared, zero completed items and zero model calls. The first read can show zero prepared tasks. A new run remains `QUEUED` until the local operator starts it.

The [fixture simulator](../apps/api/src/simulator.ts) records `RUNNING` and the started items in one transaction, then saves the final responses and `FINISHED` in a second transaction. Use the same command to resume after an interruption. The [state machine](execution.md) checks the deadline when the command runs. There is no background scheduler or public HTTP endpoint for completing items.

```powershell
npm run api:finish -- $project.projectId $run.runId
$report = Invoke-RestMethod -Headers $headers -Uri "$status/report"
$report.summary
$options = '{"strategy":"risk","budget":17,"seed":42,"changedTags":["geography","currency"]}'
$replay = Invoke-RestMethod @post -Uri "$status/replays" -Body $options
$replay.result.detection
$replay.result.missed
```

The two missed IDs are `europe-only` and `remote-argentina`. Retrieve the saved result at `GET /api/v1/projects/{projectId}/runs/{runId}/replays/{replayId}`. Stop the main server with Ctrl+C after the session.

## Trust boundaries and consistency

- **Identity.** Every route under `/api/v1` requires a Firebase ID token in `Authorization: Bearer <token>`. [Firebase Admin verifies the token](https://firebase.google.com/docs/auth/admin/verify-id-tokens). The project owner comes from its verified UID. Private responses carry `Cache-Control: private, no-store`.
- **Access.** The [request hook](../apps/api/src/index.ts) checks the owner before processing project input. Missing and foreign resources both yield `404`. The [Firestore rules](../firestore.rules) deny client reads and writes. The [Admin SDK bypasses client rules](https://firebase.google.com/docs/firestore/security/rules-conditions), so every nested API route uses the authorized project reference.
- **Versions.** POST the `{suite, recordings}` envelope to `/projects/{projectId}/suite-versions`. The entire HTTP body is limited to 512 KiB. A create-only batch writes metadata, individual cases and separate A/B recordings. Each suite ID and revision pair can appear once per project. Change the revision in both files for a new import. Fixture prompts are fixed by that version.
- **Preview.** The plan hash binds the project, version, content, recorded prompts, provider, evaluator version and complete selection plan, including the history ID and call limit. A hash detects a changed preview. Project ownership determines access.
- **Confirmation.** Send the original configuration plus `planHash` and a project-scoped `Idempotency-Key` of 1–128 letters, digits, underscores or hyphens. A retry must reuse the same key and body. JSON object key order is immaterial. The [transaction](../apps/api/src/runs.ts) reads the receipt again, checks the latest eligible history for risk selection and commits the receipt, frozen plan and both pending sides of each pair together. [Firestore can retry a transaction](https://firebase.google.com/docs/firestore/manage-data/transactions). No external generation occurs inside it.
- **Reports.** Status includes progress, model calls and cost. The simulator makes zero model calls and records cost as unknown. The report endpoint returns the existing [v1 evaluation format](contracts.md) computed from immutable inputs and saved item outcomes. A completed run can contain missing evidence.
- **History.** Only a finished `full` run with every pair comparable updates the history pointer for the version, fixture provider and evaluator. Risk previews may reuse those prior failures. Running an identical fixture again demonstrates persistence with repeated observations. For independent measurement, use new evidence. The HTTP replay always starts without history, freezes its selection before reading item outcomes and never promotes its own results.
- **Lists.** Projects, suite versions and runs accept `limit` from 1 to 50, defaulting to 20. Pass the returned `nextCursor` as `cursor` until it is null. Runs also accept `versionId`. Creation time and document ID define a stable order. [Index definitions](../firestore.indexes.json) are checked in for future staging verification.

## Failure handling

| Status | Typical cause | Next action |
| --- | --- | --- |
| 401 | Missing or invalid ID token | Sign in and supply a fresh ID token |
| 404 | No accessible project or nested resource | Check the account and IDs |
| 409 | `REVISION_EXISTS`, `KEY_REUSED` or `STALE_PLAN` | Bump the revision, retry the original body, or review a fresh preview as appropriate |
| 409 | `RUN_NOT_FINISHED` or `INELIGIBLE_REFERENCE` | Wait for completion or select a comparable full run |
| 413 | Body larger than 512 KiB | Reduce the import size |
| 422 | Invalid contract, missing key, invalid cursor or insufficient call budget | Fix the input. A budget rejection includes `requiredCalls`. |

The [integration tests](../tests/api.integration.test.ts) cover access across users, denied direct database access, simultaneous retries, stale plans, incomplete evidence, reopening reports on a second server, immutable revisions and the 100-item limit.
