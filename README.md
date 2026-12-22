# ChatTV Public EPG Publisher

The **standalone public-data publisher** for the ChatTV programme guide.

It reads a fixed allowlist of public XMLTV / channel metadata sources and publishes bounded, versioned static objects to Cloudflare R2. ChatTV clients consume the same edge URL as before this repository split. **No iOS/tvOS application, account sync, payment, Realtime, private EPG subscriptions, private user data, or Git history from the private application repository are included.**

## Scope / provenance

This is an explicitly allowlisted source snapshot from the private ChatTV application repository:
- `backend/packages/public-epg-publisher/` — existing publisher, including tests;
- `backend/packages/public-epg-contract/` — stable manifest/artifact contract;
- `backend/services/api/src/shared/public-epg-sources.ts` — only the **public** XMLTV source definitions.

The private ChatTV repository remains the authoritative source of shared contract changes and backend maintenance/upload integration. To refresh the public code, run `scripts/sync-from-private.sh /path/to/VocalTV_ios` on a trusted developer machine. The script copies **only these explicit paths**, reruns checks, and leaves all other private data out. Review the diff and tests before commit. Do not mirror the entire private repository or its commit history.

This repository intentionally contains **no R2 credentials**, private APIs, or production .env files.

Programme shards preserve at most one bounded, credential-free HTTPS image from
the programme itself. A declared poster beats generic artwork; URLs with
queries or fragments and images nested under credits or ratings are omitted.
The publisher carries the image URL in XMLTV and does not fetch that image.


## Local verification

Requirements: Node 24 and pnpm 9.12.2.

```sh
cd backend
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run test
```

Run `pnpm --filter @vocaltv/public-epg-publisher run dry-run-local` for a bounded local source fetch that does not publish to R2. The GitHub `Validate public EPG publisher` workflow uses only non-secret dependencies and can run on PRs.

## Publishing / rollout safety

- `Public EPG publication` runs at `17 */12 * * *` (UTC), twice daily, only when the **non-secret repository variable** `PUBLIC_EPG_PUBLISH_ENABLED=true` is set. Manual dispatch is also available for an authorized operator.
- The production writer requires these four GitHub Actions **repository secrets**: `EPG_PUBLISHER_R2_ACCOUNT_ID`, `EPG_PUBLISHER_R2_BUCKET`, `EPG_PUBLISHER_R2_ACCESS_KEY_ID`, `EPG_PUBLISHER_R2_SECRET_ACCESS_KEY`. Use a narrowly scoped R2 token; never commit a .env or echo credentials.
- The `Verify R2 publication access` workflow is strictly read-only. Verify it before initiating a first publish.
- **Only one repository may have scheduled publishing enabled at a time.** During cutover, verify this repo first, switch off the private repo variable, then enable this repository after a successful controlled publish. On failure, keep/restore the private publisher and disable this one.
- Publishing uses the original R2 bucket and `public-epg/v1/` immutable object keys, last-good pointer, bounded upload budgets and publication lease. It does not require an App release.
- Once the current pointer commits, the publisher emits a `publication` progress record with its revision. The final result reports `publicationOK: true` and a separate `retentionStatus` (`succeeded`, `skipped`, or `failed`). Cleanup failure keeps the committed pointer, reports a safe error code, public object key when available, and stage (`mark`, `list`, `delete`, or `checkpoint`), and still exits nonzero so Actions surfaces the failure. `retentionRan` means cleanup was attempted; only a complete sweep and successful checkpoint advance `lastRetentionAt`.
- Retention retries transient GET failures at most three times, with every attempt charged to the existing budgets and fenced by the current lease. Each R2 GET retains its 60-second deadline across headers and body consumption. A final read or validation failure stops queued reads and joins all in-flight branches before releasing the lease; graph or listing failure prevents deletion.
- PR builds receive **no secrets**. Do not merge untrusted workflow/code changes with write credentials in place. Protect the default branch and restrict maintainers.

This separation prevents the 12-hour publisher from consuming GitHub-hosted **private-repository** Actions minutes, using a standard runner in a public repository.

## Supplement renewal (v3, v4, v5)

The existing 18-source workflow and its v1 output remain unchanged. The
independent `public-epg-supplement-renew.yml` workflow runs the scheduled
public-only collector and publisher from `supplement/`, based on the
reviewed app-side publisher as of its 2026-12-18 release. The separate
workspace and lockfile preserve the v1 publisher and its artwork fixes.
Keep the allowlisted schedules and contracts synchronized deliberately;
do not copy the app, account services, private subscriptions, environment
files, credentials, or runtime caches into this repository.

- The checked-in roster and pinned public adapters define scope. Collection
  never receives production credentials. Only the validated projection
  travels between the jobs; raw responses, provider sessions and caches
  are not uploaded as artifacts. The minimum projection expires after one day.
- Run the tests with `pnpm --dir supplement/backend typecheck` and
  `pnpm --dir supplement/backend test`. CI also runs both credential-free
  Python suites and the collector tests. Manual staging defaults to
  `stage-only` and never writes R2.
- For production, the workflow reads the existing R2 publisher secrets from
  the default branch only. During the first manual v5 release, both audited
  Italy editions must have schedules before production writes. The regular
  schedule tolerates a missing provider without substituting another one.
- Keep `PUBLIC_EPG_SUPPLEMENT_SCHEDULE_ENABLED` unset until the first
  manually published v3/v4/v5 manifests and both exact Italy programme
  entries are verified. Disable the former app-repository schedule before
  setting this variable to `true`. This keeps one scheduled writer. All
  published namespaces, client URLs and fallback behavior are unchanged.

The supplement release handoff allows 32 MiB of validated internal JSON.
Each generated XML input is partitioned at channel boundaries against the
source's existing parser limit (at most 16 MiB per part) with bounded
aggregate work. Indexing recomputes channel identity across all parts and
rejects repeated channel keys. This does not change upstream requests,
client XML shard limits, published keys, or namespace URLs.

Supplement renewal shares one bounded core collection. The released v3
projection and the expanded input for v4/v5 are produced independently.
Only v5 uses Italy edition receipts. Each namespace runs its own preflight
and publisher with a separate concurrency key and timeout. A failed matrix
job stays red without cancelling its siblings. Rerun only failed jobs while
their receipts are valid, or start a fresh collection after expiry. Shared
core or artifact service failures can still affect all consumers.
