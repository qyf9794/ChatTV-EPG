import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPROVED_ADAPTERS, CATEGORY_IDS, MAX_EXPANSION_CHANNELS, PILOT_CANDIDATES,
  MAX_CONCURRENT_REQUESTS, MIN_REQUEST_START_SPACING_MS,
  PRIORITY_CANDIDATES, PRIORITY_POOL_MEMBERSHIP_COUNTS, PRIORITY_PRESET_AUDIT, UPSTREAM_COMMIT
} from "./preset.mjs";
import { candidatePools, identityKey, selectFairPriorityPoolCandidates } from "./priority-pools.mjs";
import { PILOT_LIMITS, RequestBudget } from "./request-budget.mjs";
import {
  acceptedProgrammes, collectionStatusForMode, intervalCoverageSeconds,
  isFreshCacheRow, loadCache, validateStageRow
} from "./runner.mjs";

const validCategories = new Set(CATEGORY_IDS);

test("expanded priority collection has explicit bounded two-host request budgets", () => {
  assert.equal(PILOT_LIMITS.maxChannels, 500);
  assert.equal(PILOT_LIMITS.maxTotalRequests, 620);
  assert.equal(PILOT_LIMITS.maxRequestsPerHost, 500);
  assert.equal(PILOT_LIMITS.maxApprovedHosts, 2);
  assert.equal(PILOT_LIMITS.maxConcurrentRequests, MAX_CONCURRENT_REQUESTS);
  assert.equal(PILOT_LIMITS.minimumRequestStartSpacingMilliseconds, MIN_REQUEST_START_SPACING_MS);
  assert.equal(PILOT_LIMITS.maxDurationMilliseconds, 45 * 60 * 1_000);
  assert.equal(PILOT_LIMITS.maxTotalDecodedBytes, 128 * 1024 * 1024);
});

test("priority queue completion may publish usable partial coverage despite a failed pilot seed", () => {
  assert.equal(collectionStatusForMode("priority", false, true, 1), "success");
  assert.equal(collectionStatusForMode("priority", false, true, 0), "incomplete");
  assert.equal(collectionStatusForMode("priority", true, false, 499), "incomplete");
  assert.equal(collectionStatusForMode("pilot", false, true, 3), "incomplete");
});

test("fair priority selection deduplicates full Channel/Feed identities across four pools", () => {
  assert.equal(PRIORITY_CANDIDATES.length, MAX_EXPANSION_CHANNELS);
  const selected = selectFairPriorityPoolCandidates(PRIORITY_CANDIDATES, {
    seedRows: PILOT_CANDIDATES,
    perPoolLimit: 2,
    totalLimit: MAX_EXPANSION_CHANNELS,
    validCategoryIDs: validCategories
  });

  assert.equal(selected.candidates.length, 500);
  assert.deepEqual(selected.targetCoverageCounts, { english: 2, chinese: 2, sports: 2, movies: 2 });
  assert.deepEqual(selected.eligibleCounts, PRIORITY_POOL_MEMBERSHIP_COUNTS);
  assert.deepEqual(selected.actualPoolMembershipCounts, PRIORITY_POOL_MEMBERSHIP_COUNTS);
  assert.equal(new Set(selected.candidates.map(identityKey)).size, selected.candidates.length);
  assert.deepEqual(selected.candidates.slice(0, 3).map(identityKey), PILOT_CANDIDATES.map(identityKey));
  assert.deepEqual(PRIORITY_PRESET_AUDIT, {
    exactChannelFeedsMatched: 724,
    ambiguousSiteMappingsExcluded: 26,
    outsidePriorityPoolsDeferred: 198,
    eligibleFourPoolUnique: 500,
    poolUniqueMembershipCounts: PRIORITY_POOL_MEMBERSHIP_COUNTS,
    publicMetadataSHA256: PRIORITY_PRESET_AUDIT.publicMetadataSHA256
  });
  for (const row of PRIORITY_CANDIDATES) {
    const adapter = APPROVED_ADAPTERS[row.site];
    assert.equal(row.sourceID, adapter.sourceID);
    assert.equal(row.sourcePriority, adapter.sourcePriority);
    assert.ok(adapter.channelPaths.includes(row.channelPath));
  }
  assert.deepEqual(candidatePools(PILOT_CANDIDATES[0], validCategories), ["chinese", "sports"]);
  assert.deepEqual(candidatePools(PILOT_CANDIDATES[2], validCategories), ["english", "movies"]);
});

test("priority selector rejects malformed identities and seeds outside the approved preset", () => {
  const malformed = {
    ...PRIORITY_CANDIDATES[0],
    xmltvChannelID: ""
  };
  assert.throws(() => identityKey(malformed), /pilot_xmltv_identity_mismatch/u);

  const outsidePreset = {
    ...PRIORITY_CANDIDATES[0],
    xmltvChannelID: "Other.cn@SD",
    externalIdentity: { provider: "iptv-org", channelID: "Other.cn", feedID: "SD" }
  };
  assert.throws(() => selectFairPriorityPoolCandidates(PRIORITY_CANDIDATES, {
    seedRows: [outsidePreset], validCategoryIDs: validCategories
  }), /pilot_seed_not_in_approved_candidates/u);
});

test("request interceptor reasserts HTTPS host, byte, timeout, redirect and credential limits", () => {
  let now = 1_000;
  const candidate = PILOT_CANDIDATES[0];
  const budget = new RequestBudget({
    adapters: APPROVED_ADAPTERS,
    limits: {
      ...PILOT_LIMITS,
      maxResponseBytes: 1_000,
      maxTotalDecodedBytes: 1_500,
      requestTimeoutMilliseconds: 9_000,
      maxDurationMilliseconds: 10_000
    },
    now: () => now
  });
  budget.beginChannel(candidate);

  assert.throws(() => budget.requestPolicy({
    url: "https://api.cntv.cn/private",
    method: "GET",
    headers: { Authorization: "must-not-pass" }
  }), /pilot_request_credentials_rejected/u);
  assert.throws(() => budget.requestPolicy({ url: "http://api.cntv.cn/path", method: "GET" }),
    /pilot_request_destination_rejected/u);
  assert.throws(() => budget.requestPolicy({ url: "https://example.org/path", method: "GET" }),
    /pilot_request_destination_rejected/u);

  const first = budget.requestPolicy({
    url: "https://api.cntv.cn/path",
    method: "GET",
    timeout: 300_000,
    maxContentLength: 99_000_000,
    maxRedirects: 15,
    responseType: "json",
    withCredentials: true,
    proxy: { host: "proxy.example" },
    headers: { "x-api-key": "" }
  });
  assert.equal(first.timeout, 9_000);
  assert.equal(first.maxContentLength, 1_000);
  assert.equal(first.maxRedirects, 0);
  assert.equal(first.responseType, "arraybuffer");
  assert.equal(first.withCredentials, false);
  assert.equal(first.proxy, false);
  assert.equal(typeof first.beforeRedirect, "function");
  budget.recordResponse(200, Buffer.alloc(600), first);

  now += 2_000;
  const second = budget.requestPolicy({ url: "https://api.cntv.cn/path2", method: "GET" });
  assert.equal(second.maxContentLength, 900);
  assert.equal(second.timeout, 8_000);
  budget.recordResponse(200, Buffer.alloc(900), second);
  assert.equal(budget.snapshot().decodedResponseBytes, 1_500);
  assert.equal(budget.endChannel().requests, 2);
});

test("unmeasurable failed responses conservatively charge the full reserved response cap", () => {
  const candidate = PILOT_CANDIDATES[0];
  const budget = new RequestBudget({
    adapters: APPROVED_ADAPTERS,
    limits: { ...PILOT_LIMITS, maxResponseBytes: 1_000, maxTotalDecodedBytes: 1_500 }
  });
  budget.beginChannel(candidate);
  const first = budget.requestPolicy({ url: "https://api.cntv.cn/path", method: "GET" });
  budget.recordNetworkError({ config: first });
  assert.equal(budget.snapshot().unknownFailedResponseBytesUpperBound, 1_000);
  const second = budget.requestPolicy({ url: "https://api.cntv.cn/path2", method: "GET" });
  assert.equal(second.maxContentLength, 500);
  budget.recordResponse(200, Buffer.alloc(500), second);
  assert.equal(budget.snapshot().budgetChargedBytes, 1_500);
  budget.endChannel();
});

test("unmeasurable error-response payloads retain a full conservative byte charge", () => {
  const candidate = PILOT_CANDIDATES[0];
  const budget = new RequestBudget({
    adapters: APPROVED_ADAPTERS,
    limits: { ...PILOT_LIMITS, maxResponseBytes: 1_000, maxTotalDecodedBytes: 1_500 }
  });
  budget.beginChannel(candidate);
  const config = budget.requestPolicy({ url: "https://api.cntv.cn/path", method: "GET" });
  budget.recordNetworkError({
    config,
    response: { status: 502, data: "unmeasurable transformed body" }
  });
  assert.equal(budget.snapshot().unknownFailedResponseBytesUpperBound, 1_000);
  assert.equal(budget.snapshot().budgetChargedBytes, 1_000);
  budget.endChannel();
});

test("programme intervals retain original cross-midnight times while coverage clips to the UTC window", () => {
  const start = Date.parse("2026-11-15T00:00:00.000Z");
  const window = { startMilliseconds: start, endMilliseconds: start + 86_400_000 };
  const beforeAndAfter = [
    {
      channel: "CCTV5.cn@SD",
      start: start - 1_800_000,
      stop: start + 1_800_000,
      titles: [{ lang: "zh", value: "Fixture" }]
    },
    {
      channel: "CCTV5.cn@SD",
      start: window.endMilliseconds - 1_800_000,
      stop: window.endMilliseconds + 1_800_000,
      titles: [{ lang: "zh", value: "Late fixture" }]
    }
  ];

  const accepted = acceptedProgrammes(beforeAndAfter, "CCTV5.cn@SD", window);
  assert.deepEqual(accepted.map((item) => [item.startMilliseconds, item.endMilliseconds]), [
    [start - 1_800_000, start + 1_800_000],
    [window.endMilliseconds - 1_800_000, window.endMilliseconds + 1_800_000]
  ]);
  assert.equal(intervalCoverageSeconds(accepted, window), 3_600);
});

test("staging cache rows must retain the exact approved identity, metadata and measured response bounds", () => {
  const candidate = PILOT_CANDIDATES[0];
  const start = Date.parse("2026-11-15T00:00:00.000Z");
  const window = {
    startMilliseconds: start,
    endMilliseconds: start + 86_400_000,
    startUTC: new Date(start).toISOString(),
    endUTC: new Date(start + 86_400_000).toISOString()
  };
  const row = {
    schemaVersion: 1,
    sourceID: candidate.sourceID,
    sourceSite: candidate.site,
    site: candidate.site,
    siteID: candidate.siteID,
    sourceRevision: "a".repeat(64),
    xmltvChannelID: candidate.xmltvChannelID,
    externalIdentity: candidate.externalIdentity,
    displayNames: ["Fixture channel"],
    displayNameLanguages: ["zh"],
    languageCodes: [...candidate.languageCodes],
    categoryIDs: [...candidate.categoryIDs],
    priorityPools: candidatePools(candidate, validCategories),
    windowStartUTC: window.startUTC,
    windowEndUTC: window.endUTC,
    collectedAtUTC: "2026-11-15T12:00:00.000Z",
    programmeIntervals: [{
      startMilliseconds: start - 1_800_000,
      endMilliseconds: start + 1_800_000,
      title: "Fixture programme",
      language: "zh"
    }],
    requestCount: 1,
    decodedResponseBytes: 100,
    unknownFailedResponseBytesUpperBound: 0,
    responseStatusCodes: [200]
  };

  assert.equal(validateStageRow(row, candidate, window, Date.parse("2026-11-15T12:01:00.000Z")), true);
  assert.equal(isFreshCacheRow(row, Date.parse("2026-11-15T18:00:00.000Z")), true);
  assert.equal(isFreshCacheRow(row, Date.parse("2026-11-15T18:01:00.000Z")), false);
  assert.equal(validateStageRow(row, candidate, window, Date.parse("2026-11-15T18:01:00.000Z")), true);
  assert.equal(validateStageRow({ ...row, xmltvChannelID: "CCTV5.cn@Other" }, candidate, window,
    Date.parse("2026-11-15T12:01:00.000Z")), false);
  assert.equal(validateStageRow({ ...row, categoryIDs: ["movies"] }, candidate, window,
    Date.parse("2026-11-15T12:01:00.000Z")), false);
  assert.equal(validateStageRow({ ...row, decodedResponseBytes: PILOT_LIMITS.maxResponseBytes + 1 }, candidate, window,
    Date.parse("2026-11-15T12:01:00.000Z")), false);

  const directory = mkdtempSync(join(tmpdir(), "vocaltv-expanded-cache-"));
  try {
    const cachePath = join(directory, "state.json");
    writeFileSync(cachePath, JSON.stringify({
      schemaVersion: 1,
      collectorVersion: 1,
      upstreamCommit: UPSTREAM_COMMIT,
      metadataDigest: "b".repeat(64),
      targetWindowUTC: { start: window.startUTC, end: window.endUTC },
      rows: [row],
      attemptsByIdentity: {}
    }));
    const migrated = loadCache(cachePath, window, Date.parse("2026-11-15T12:01:00.000Z"));
    assert.equal(migrated?.rows.length, 1);
    assert.equal(migrated?.rows[0]?.xmltvChannelID, candidate.xmltvChannelID);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
