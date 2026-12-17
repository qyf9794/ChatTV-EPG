import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPROVED_ADAPTERS, COLLECTOR_VERSION, MAX_CANDIDATES, PRIORITY_CANDIDATES,
  ALL_CANDIDATES, MAX_SOURCE_LOCAL_CANDIDATES, SOURCE_LOCAL_CANDIDATES, SOURCE_LOCAL_PRESET_AUDIT,
  PRIORITY_POOL_MEMBERSHIP_COUNTS, PRIORITY_POOL_QUOTA, PRIORITY_PRESET_AUDIT,
  UPSTREAM_COMMIT, UPSTREAM_REPOSITORY, candidatePools } from "./supplement-preset.mjs";
import { needsSeriesProjection, cacheAttempt, candidateCooldownFor, loadSupplementCache, selectSupplementCandidates,
  collectSelectedSingle, orderSupplementGroupsForCollection, validateSupplementRow, mergeSkyNZUTCDayResponses,
  sourceCooldownAfterHTTP, mergeSupplementCaches, collectTvGuideArtworkTargets, selectTvGuideArtworkTargets,
  applyTvGuideArtworkUpdates, preserveCachedTvGuideArtwork, TVGUIDE_ARTWORK_LIMITS,
  supplementWindow, providerCalendarDayStarts, publishableSupplementRows,
  canReuseFreshSupplementRow, mergeCollectedSupplementRows, encodeBoundedProgrammeHandoff } from "./supplement-runner.mjs";
import { RequestBudget, PILOT_LIMITS } from "./request-budget.mjs";
import { generateSourceLocalRoster } from "./generate-source-local-roster.mjs";

const dayStart = Date.parse("2026-11-15T00:00:00.000Z");
const window = { startMilliseconds: dayStart, endMilliseconds: dayStart + 86_400_000,
  startUTC: new Date(dayStart).toISOString(), endUTC: new Date(dayStart + 86_400_000).toISOString() };

test("rolling collection freezes a whole-second next-24-hour window while legacy callers retain their UTC day", () => {
  const now = Date.parse("2026-11-15T23:58:27.987Z");
  const rolling = supplementWindow(now, { rollingWindow: true });
  assert.equal(rolling.startUTC, "2026-11-15T23:58:27.000Z");
  assert.equal(rolling.endUTC, "2026-11-16T23:58:27.000Z");
  assert.equal(rolling.endMilliseconds - rolling.startMilliseconds, 86_400_000);
  assert.equal(supplementWindow(now).startUTC, window.startUTC);
  assert.equal(supplementWindow(now).endUTC, window.endUTC);
  assert.throws(() => supplementWindow(NaN, { rollingWindow: true }), /supplement_window_invalid/u);
});

test("two provider requests use adjacent local calendar days across UTC midnight and Auckland daylight saving", () => {
  const formatted = (start, zone) => providerCalendarDayStarts(Date.parse(start), zone)
    .map(value => new Date(value).toISOString().slice(0, 10));
  assert.deepEqual(formatted("2026-11-15T15:30:00Z", "Pacific/Auckland"), ["2026-11-16", "2026-11-17"]);
  assert.deepEqual(formatted("2026-11-15T16:30:00Z", "Asia/Shanghai"), ["2026-11-16", "2026-11-17"]);
  // This local day is followed by a 23-hour day. Adding 24 hours to the
  // observation instant would skip the middle provider date entirely.
  assert.deepEqual(formatted("2026-09-26T11:30:00Z", "Pacific/Auckland"), ["2026-09-26", "2026-09-27"]);
  assert.equal(providerCalendarDayStarts(dayStart, "Pacific/Auckland").length, 2);
});

test("expanded preset is exact, pinned, deduplicated, and still includes all four public priority pools", () => {
  assert.equal(COLLECTOR_VERSION, 5);
  assert.equal(PRIORITY_CANDIDATES.length, 854);
  assert.equal(PRIORITY_CANDIDATES.length, PRIORITY_PRESET_AUDIT.candidateCount);
  assert.equal(MAX_CANDIDATES, 4096);
  assert.ok(PRIORITY_CANDIDATES.length <= MAX_CANDIDATES);
  assert.equal(PRIORITY_PRESET_AUDIT.testSnapshotIntersection, 648);
  assert.equal(PRIORITY_PRESET_AUDIT.newExactMapRowsBeforeIdentityDedup, 1304);
  assert.deepEqual(Object.fromEntries(Object.entries(APPROVED_ADAPTERS).map(([site, adapter]) => [site, adapter.sourcePriority])), {
    "tv.cctv.com": 18, "pluto.tv": 19, "i.mjh.nz": 20, "sky.co.nz": 21, "tvguide.com": 22
  });
  const excludedBasePaths = new Set(["Plex/us", "PlutoTV/us", "SamsungTVPlus/us", "SamsungTVPlus/gb", "SamsungTVPlus/in", "au/Sydney/epg"]);
  assert.ok(PRIORITY_CANDIDATES.filter((row) => row.site === "i.mjh.nz")
    .every((row) => !excludedBasePaths.has(row.siteID.split("#", 1)[0])));
  assert.equal(new Set(PRIORITY_CANDIDATES.map((row) => JSON.stringify([row.externalIdentity.channelID, row.externalIdentity.feedID]))).size, 854);
  assert.equal(UPSTREAM_REPOSITORY, "iptv-org/epg");
  assert.match(UPSTREAM_COMMIT, /^[0-9a-f]{40}$/u);
});

test("fair selection exhausts the approved union and reports membership separately from quota fill", () => {
  const selection = selectSupplementCandidates();
  assert.equal(selection.candidates.length, ALL_CANDIDATES.length);
  assert.deepEqual(selection.targetCoverageCounts, { english: PRIORITY_POOL_QUOTA, chinese: PRIORITY_POOL_QUOTA,
    sports: PRIORITY_POOL_QUOTA, movies: PRIORITY_POOL_QUOTA });
  assert.deepEqual(selection.actualPoolMembershipCounts, PRIORITY_POOL_MEMBERSHIP_COUNTS);
  assert.deepEqual(selection.actualPoolMembershipCounts, { english: 1142, chinese: 89, sports: 94, movies: 202 });
  assert.ok(selection.candidates.some((row) => candidatePools(row).length === 0));
});

test("source-local roster preserves all eight pinned markets without canonical identity", () => {
  assert.equal(SOURCE_LOCAL_CANDIDATES.length, 1253);
  assert.ok(SOURCE_LOCAL_CANDIDATES.length <= MAX_SOURCE_LOCAL_CANDIDATES);
  assert.equal(SOURCE_LOCAL_PRESET_AUDIT.sourceLocalCandidatesAvailable, 1253);
  assert.equal(SOURCE_LOCAL_PRESET_AUDIT.omittedCandidates, 0);
  assert.equal(new Set(SOURCE_LOCAL_CANDIDATES.map(row => row.siteID)).size, 1253);
  assert.deepEqual(SOURCE_LOCAL_PRESET_AUDIT.markets.map(row => [row.market, row.selectedCandidates]),
    [["us",221],["ca",187],["uk",102],["dk",210],["no",167],["se",181],["es",104],["it",81]]);
  assert.ok(SOURCE_LOCAL_CANDIDATES.every(row => row.upstreamXMLTVID === "" && row.externalIdentity === undefined
    && row.xmltvChannelID === `source-local:pluto.tv:${row.sourceLocalIdentity.market}:${row.siteID}`
    && row.channelPath === `sites/pluto.tv/pluto.tv_${row.sourceLocalIdentity.market}.channels.xml`
    && row.categoryIDs.length === 0));
});

test("roster generation rejects ambiguous provider IDs and never derives identity from names", () => {
  const rows = Array.from({length: 17}, (_, i) => ({site:"pluto.tv",site_id:String(i+1).padStart(24,"0"),xmltv_id:"",lang:"en"}));
  const inputs = {parseChannelsXML: JSON.parse, readChannelFile: path => JSON.stringify(path.endsWith("_us.channels.xml") ? rows : [])};
  const result = generateSourceLocalRoster(inputs);
  assert.equal(result.candidates.length,17);
  assert.equal(result.audit.omittedCandidates,0);
  assert.throws(() => generateSourceLocalRoster({...inputs, readChannelFile:()=>JSON.stringify(rows)}), /ambiguous_site_id/);
  assert.throws(() => generateSourceLocalRoster({...inputs, readChannelFile:path => JSON.stringify(
    path.endsWith("_us.channels.xml") ? rows
      : path.endsWith("_ca.channels.xml") ? [{...rows[0],xmltv_id:"Other.ca@SD"}] : [])}), /ambiguous_site_id/);
  assert.throws(() => generateSourceLocalRoster({...inputs, channelPaths:[]}), /market_paths_required/);
});

test("bounded collection rotates past previously attempted blocks without inventing failures", () => {
  const rows = SOURCE_LOCAL_CANDIDATES.slice(0, 6);
  const groups = rows.map(candidate => ({kind:"channel",candidate}));
  const attempts = {};
  const key = row => JSON.stringify(["source-local",row.sourceLocalIdentity.provider,row.sourceLocalIdentity.market,row.siteID]);
  const first = orderSupplementGroupsForCollection(groups, attempts).slice(0,2);
  for(const group of first) attempts[key(group.candidate)] = {lastAttemptAtUTC:"2026-11-15T00:00:00Z"};
  const second = orderSupplementGroupsForCollection(groups, attempts).slice(0,2);
  assert.deepEqual(second.map(g=>g.candidate.siteID),rows.slice(2,4).map(r=>r.siteID));
  for(const group of second) attempts[key(group.candidate)] = {lastAttemptAtUTC:"2026-11-16T00:00:00Z"};
  const third = orderSupplementGroupsForCollection(groups, attempts).slice(0,2);
  assert.deepEqual(third.map(g=>g.candidate.siteID),rows.slice(4,6).map(r=>r.siteID));
  const shared = {kind:"ijmh",candidates:[PRIORITY_CANDIDATES.find(r=>r.site==="i.mjh.nz")]};
  assert.equal(orderSupplementGroupsForCollection([...groups,shared],attempts)[0],shared);
});

test("shared collection preserves the entire released scope within the existing Pluto host budget", () => {
  const canonical = PRIORITY_CANDIDATES.filter(row => row.site === "pluto.tv");
  assert.equal(canonical.length, 413);
  const released = SOURCE_LOCAL_CANDIDATES.filter(row => row.sourceLocalIdentity.market === "us").slice(0, 16);
  const protectedKeys = new Set([...canonical, ...released].map(row => row.xmltvChannelID));
  const key = row => row.sourceLocalIdentity
    ? JSON.stringify(["source-local", row.sourceLocalIdentity.provider, row.sourceLocalIdentity.market, row.siteID])
    : JSON.stringify([row.externalIdentity.provider, row.externalIdentity.channelID, row.externalIdentity.feedID]);
  const attempts = Object.fromEntries([...canonical, ...released].map(row => [key(row), {lastAttemptAtUTC: "2026-11-17T00:00:00Z"}]));
  const groups = [...canonical, ...SOURCE_LOCAL_CANDIDATES].map(candidate => ({kind: "channel", candidate}));
  const ordered = orderSupplementGroupsForCollection(groups, attempts, protectedKeys);
  const budget = new RequestBudget({ adapters: { "pluto.tv": { allowedHost: "api.pluto.tv" } },
    limits: { ...PILOT_LIMITS, maxChannels: MAX_CANDIDATES } });
  const admitted = [];
  for (const group of ordered) {
    try {
      budget.beginChannel(group.candidate);
      const request = budget.requestPolicy({ url: "https://api.pluto.tv/v2/channels", method: "GET", headers: {} });
      budget.recordResponse(200, Buffer.from(JSON.stringify([{id: group.candidate.siteID}])), request);
      admitted.push(group.candidate.xmltvChannelID);
    } catch (error) {
      assert.match(error.message, /pilot_host_request_limit/);
      break;
    } finally { budget.endChannel(); }
  }
  assert.equal(admitted.length, 500);
  for (const id of protectedKeys) assert.ok(admitted.includes(id), "No released identity is deferred behind an unattempted foreign-market row");
  const remaining = ordered.filter(group => !protectedKeys.has(group.candidate.xmltvChannelID));
  const first = remaining[0].candidate;
  attempts[key(first)] = {lastAttemptAtUTC: "2026-11-18T00:00:00Z"};
  const next = orderSupplementGroupsForCollection(groups, attempts, protectedKeys)
    .filter(group => !protectedKeys.has(group.candidate.xmltvChannelID));
  assert.notEqual(next[0].candidate.xmltvChannelID, first.xmltvChannelID);
});

test("explicit denial and rate limiting pause the public source instead of retrying every member", () => {
  const now = Date.parse("2026-11-18T00:00:00Z");
  for (const status of [401, 403, 429]) {
    assert.equal(Date.parse(sourceCooldownAfterHTTP({responseStatusCodes: [status]}, now)) - now, 6 * 3_600_000);
  }
  assert.equal(Date.parse(sourceCooldownAfterHTTP({responseStatusCodes: [200, 503]}, now)) - now, 3_600_000);
  assert.equal(sourceCooldownAfterHTTP({responseStatusCodes: [200, 404]}, now), null);
  assert.equal(sourceCooldownAfterHTTP(undefined, now), null);
});

function validLegacyRow(candidate, now) {
  return {
    schemaVersion: 1, sourceID: candidate.sourceID, sourceSite: candidate.site, site: candidate.site,
    siteID: candidate.siteID, sourceRevision: "a".repeat(64), xmltvChannelID: candidate.xmltvChannelID,
    externalIdentity: { ...candidate.externalIdentity }, languageCodes: [...candidate.languageCodes],
    categoryIDs: [...candidate.categoryIDs], priorityPools: candidatePools(candidate),
    windowStartUTC: window.startUTC, windowEndUTC: window.endUTC,
    collectedAtUTC: new Date(now).toISOString(), displayNames: ["Public fixture"], displayNameLanguages: ["en"],
    programmeIntervals: [{ startMilliseconds: dayStart - 30_000, endMilliseconds: dayStart + 30_000,
      title: "Cross-midnight fixture", language: "en" }],
    requestCount: 1, decodedResponseBytes: 128, unknownFailedResponseBytesUpperBound: 0,
    responseStatusCodes: [200]
  };
}

function validSourceLocalRow(candidate, now) {
  return {
    schemaVersion: 1, sourceID: candidate.sourceID, sourceSite: candidate.site, site: candidate.site,
    siteID: candidate.siteID, sourceRevision: "f".repeat(64), xmltvChannelID: candidate.xmltvChannelID,
    sourceLocalIdentity: { ...candidate.sourceLocalIdentity }, languageCodes: [...candidate.languageCodes],
    categoryIDs: [], priorityPools: candidatePools(candidate), windowStartUTC: window.startUTC,
    windowEndUTC: window.endUTC, collectedAtUTC: new Date(now).toISOString(), displayNames: ["Public fixture"],
    displayNameLanguages: ["en"], responseIdentityMatched: true,
    programmeIntervals: [{ startMilliseconds: dayStart + 1_000, endMilliseconds: dayStart + 61_000,
      title: "Public schedule fixture", language: "en" }],
    requestCount: 1, decodedResponseBytes: 128, unknownFailedResponseBytesUpperBound: 0,
    responseStatusCodes: [200]
  };
}

function oneRequestBudget(candidate) {
  return new RequestBudget({ adapters: { "pluto.tv": { allowedHost: "api.pluto.tv" } }, limits: {
    ...PILOT_LIMITS, maxChannels: 1, maxTotalRequests: 1, maxRequestsPerHost: 1,
    maxRequestsPerChannel: 1, maxApprovedHosts: 1, maxConcurrentRequests: 1,
    minimumRequestStartSpacingMilliseconds: 0, maxRedirects: 0,
    requestTimeoutMilliseconds: 10_000, maxDurationMilliseconds: 30_000,
    maxResponseBytes: 1_000_000, maxTotalDecodedBytes: 1_000_000
  } });
}

test("rolling cache reuse keeps original evidence and expiry and fences rows again when collection finishes", () => {
  const candidate = SOURCE_LOCAL_CANDIDATES[0], now = dayStart + 23 * 3_600_000 + 55 * 60_000;
  const rolling = supplementWindow(now, { rollingWindow: true });
  const row = { ...validSourceLocalRow(candidate, now - 60_000), upstreamXMLTVID: "", programmeIntervals: [{
    startMilliseconds: now - 60_000, endMilliseconds: now + 30 * 60_000,
    title: "Observed cross-midnight airing", language: "en" }] };
  const attemptsByIdentity = {};
  cacheAttempt(attemptsByIdentity, candidate, now - 60_000, true);
  const temp = mkdtempSync(join(tmpdir(), "epg-rolling-cache-"));
  try {
    const cacheFile = join(temp, "cache.json");
    writeFileSync(cacheFile, JSON.stringify({ schemaVersion: 1, collectorVersion: COLLECTOR_VERSION,
      upstreamCommit: UPSTREAM_COMMIT, metadataDigest: "a".repeat(64), rows: [row], attemptsByIdentity }));
    assert.equal(loadSupplementCache(cacheFile, rolling, now, [candidate]).rows.length, 0,
      "the legacy exact-window mode does not silently change");
    const loaded = loadSupplementCache(cacheFile, rolling, now, [candidate], { allowRetainedWindows: true });
    assert.deepEqual(loaded.rows, [row], "reuse cannot renew observation time, window expiry or programme times");
    assert.equal(canReuseFreshSupplementRow(row, now), true);
    assert.equal(canReuseFreshSupplementRow(row, now, { rollingWindow: true }), false,
      "a fresh old UTC-day row expiring in five minutes must renew before the next six-hour run");
    const attempt = loaded.attemptsByIdentity[JSON.stringify(["source-local", "pluto.tv",
      candidate.sourceLocalIdentity.market, candidate.siteID])];
    assert.ok(candidateCooldownFor(attempt, candidate, rolling, now));
    assert.equal(candidateCooldownFor(attempt, candidate, rolling, now,
      { rollingWindow: true, cachedRow: row }), null, "old success cannot postpone renewal past expiry");
    const failed = { ...attempt, failureCount: 1 };
    assert.ok(candidateCooldownFor(failed, candidate, rolling, now, { rollingWindow: true, cachedRow: row }),
      "provider failure backoff is preserved even when the old window is short");
    assert.deepEqual(publishableSupplementRows(loaded.rows, [candidate], rolling, now), [row]);
    assert.equal(publishableSupplementRows(loaded.rows, [candidate], rolling, window.endMilliseconds).length, 0,
      "a row expiring during collection never reaches the stage, even if its last airing continues");
    assert.equal(publishableSupplementRows([{ ...row, windowEndUTC: rolling.endUTC }], [candidate], rolling, now).length, 0,
      "an independently changed expiry is not valid cache evidence");
    const pastOnly = { ...row, programmeIntervals: [{ ...row.programmeIntervals[0], endMilliseconds: now }] };
    assert.equal(publishableSupplementRows([pastOnly], [candidate], rolling, now).length, 0);
    const freshRollingRow = { ...row, windowStartUTC: rolling.startUTC, windowEndUTC: rolling.endUTC };
    assert.equal(canReuseFreshSupplementRow(freshRollingRow, now, { rollingWindow: true }), true);
    assert.ok(candidateCooldownFor(attempt, candidate, rolling, now,
      { rollingWindow: true, cachedRow: freshRollingRow }), "a genuinely renewable row retains normal success pacing");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("rolling windows do not reuse old empty conclusions but retain exact-window negative backoff", () => {
  const candidate = PRIORITY_CANDIDATES.find(row => row.site === "tvguide.com");
  const now = dayStart + 23 * 3_600_000;
  const rolling = supplementWindow(now, { rollingWindow: true }), attempts = {};
  const evidence = { sourceRevision: "c".repeat(64), requestCount: 6, responseStatusCodes: Array(6).fill(200) };
  cacheAttempt(attempts, candidate, now, true, { ...evidence, window });
  const key = JSON.stringify([candidate.externalIdentity.provider, candidate.externalIdentity.channelID,
    candidate.externalIdentity.feedID]);
  assert.equal(candidateCooldownFor(attempts[key], candidate, rolling, now + 60_000,
    { rollingWindow: true }), null, "an old day cannot prove the following UTC day's programme window empty");
  cacheAttempt(attempts, candidate, now, true, { ...evidence, window: rolling });
  assert.equal(candidateCooldownFor(attempts[key], candidate, rolling, now + 60_000,
    { rollingWindow: true })?.kind, "empty_success");
});

test("rolling CCTV collection uses the existing two-request allowance and retains first-day data after adjacent-day failure", async () => {
  const candidate = PRIORITY_CANDIDATES.find(row => row.site === "tv.cctv.com");
  const start = dayStart + 15 * 3_600_000 + 30 * 60_000;
  const rolling = supplementWindow(start, { rollingWindow: true });
  const channel = { site: candidate.site, site_id: candidate.siteID, xmltv_id: candidate.xmltvChannelID, lang: "zh", name: "Fixture" };
  const makeBudget = () => new RequestBudget({ adapters: { "tv.cctv.com": { allowedHost: "api.cntv.cn" } },
    limits: { ...PILOT_LIMITS, maxChannels: 1, maxTotalRequests: 2, maxRequestsPerHost: 2, maxRequestsPerChannel: 2 } });
  for (const failSecond of [false, true]) {
    const budget = makeBudget(), dates = [];
    const grabber = { async grab(input, date, config) {
      dates.push(date.toISOString()); assert.equal(config.days, 1);
      const request = budget.requestPolicy({ url: "https://api.cntv.cn/epg/getEpgInfoByChannelNew", method: "GET", headers: {} });
      if (dates.length === 2 && failSecond) {
        budget.recordResponse(403, Buffer.from("denied"), request);
        throw new Error("provider_http_denied");
      }
      budget.recordResponse(200, Buffer.from(`day-${dates.length}`), request);
      const current = { channel: input.xmltv_id, start, stop: dayStart + 16 * 3_600_000,
        titles: [{ value: "Already on air", lang: "zh" }] };
      return dates.length === 1 ? [current] : [current,
        { channel: input.xmltv_id, start: dayStart + 24 * 3_600_000, stop: dayStart + 25 * 3_600_000,
          titles: [{ value: "Next UTC day", lang: "zh" }] }];
    } };
    const collect = providerDay => collectSelectedSingle({ candidate, channel, grabber, budget, window: rolling,
      nowMilliseconds: start, rollingWindow: true, providerDay,
      upstreamRoot: "/pinned-upstream", upstreamRequire: () => ({ days: 1 }) });
    const first = await collect(0);
    let row = first.row;
    if (failSecond) await assert.rejects(collect(1), /provider_http_denied/u);
    else row = mergeCollectedSupplementRows(first.row, (await collect(1)).row, candidate, rolling, start);
    assert.deepEqual(dates, ["2026-11-15T00:00:00.000Z", "2026-11-16T00:00:00.000Z"]);
    assert.equal(budget.snapshot().requestAttempts, 2, "no third request or retry can escape the shared budget");
    assert.equal(row.requestCount, failSecond ? 1 : 2, "only successful responses attest programme rows");
    assert.deepEqual(row.responseStatusCodes, failSecond ? [200] : [200, 200]);
    assert.deepEqual(row.programmeIntervals.map(item => item.title), failSecond
      ? ["Already on air"] : ["Already on air", "Next UTC day"]);
    assert.equal(row.windowStartUTC, rolling.startUTC);
    assert.equal(row.windowEndUTC, rolling.endUTC);
    if (failSecond) assert.ok(sourceCooldownAfterHTTP(budget.channelMetrics.get(JSON.stringify([
      candidate.externalIdentity.provider, candidate.externalIdentity.channelID, candidate.externalIdentity.feedID])), start),
    "the failed adjacent day still pauses the provider host");
  }
});

test("a deferred CCTV adjacent date shares its original per-channel allowance and cannot displace a primary channel request", async () => {
  const candidates = PRIORITY_CANDIDATES.filter(row => row.site === "tv.cctv.com").slice(0, 2);
  const start = dayStart + 15 * 3_600_000 + 30 * 60_000;
  const rolling = supplementWindow(start, { rollingWindow: true });
  const budget = new RequestBudget({ adapters: { "tv.cctv.com": { allowedHost: "api.cntv.cn" } },
    limits: { ...PILOT_LIMITS, maxChannels: 2, maxTotalRequests: 3, maxRequestsPerHost: 3, maxRequestsPerChannel: 2 } });
  const order = [];
  const collect = async (candidate, providerDay) => collectSelectedSingle({ candidate,
    channel: { site: candidate.site, site_id: candidate.siteID, xmltv_id: candidate.xmltvChannelID, lang: "zh" },
    grabber: { async grab(input, date) {
      const request = budget.requestPolicy({ url: "https://api.cntv.cn/epg/getEpgInfoByChannelNew", method: "GET", headers: {} });
      order.push([candidate.siteID, date.toISOString()]);
      budget.recordResponse(200, Buffer.from(JSON.stringify({ day: date.toISOString() })), request);
      const first = providerDay === 0 ? start : dayStart + 24 * 3_600_000;
      return [{ channel: input.xmltv_id, start: first, stop: first + 30 * 60_000,
        titles: [{ value: providerDay === 0 ? "Primary" : "Adjacent", lang: "zh" }] }];
    } }, budget, window: rolling, nowMilliseconds: start, rollingWindow: true, providerDay,
    upstreamRoot: "/pinned-upstream", upstreamRequire: () => ({ days: 1 }) });
  const first = await collect(candidates[0], 0);
  const other = await collect(candidates[1], 0);
  const adjacent = await collect(candidates[0], 1);
  const combined = mergeCollectedSupplementRows(first.row, adjacent.row, candidates[0], rolling, start);
  assert.deepEqual(order.map(([id]) => id), [candidates[0].siteID, candidates[1].siteID, candidates[0].siteID]);
  assert.equal(combined.requestCount, 2);
  assert.deepEqual(combined.programmeIntervals.map(item => item.title), ["Primary", "Adjacent"]);
  assert.equal(other.row.requestCount, 1, "the second primary channel survives before the optional adjacent date");
  await assert.rejects(collect(candidates[0], 1), /pilot_request_limit/u);
  assert.equal(budget.snapshot().requestAttempts, 3, "ending and reopening a channel never resets its total allowance");
});

test("source-local rows require a typed exact ID and one response identity proof", () => {
  const candidate = SOURCE_LOCAL_CANDIDATES[0];
  const now = dayStart + 1_000;
  const row = validSourceLocalRow(candidate, now);
  assert.equal(validateSupplementRow(row, candidate, window, now), true);
  assert.equal(validateSupplementRow({ ...row, responseIdentityMatched: false }, candidate, window, now), false);
  assert.equal(validateSupplementRow({ ...row, requestCount: 2, responseStatusCodes: [200, 200] }, candidate, window, now), false);
  assert.equal(validateSupplementRow({ ...row, externalIdentity: { provider: "iptv-org", channelID: "fake", feedID: "SD" } }, candidate, window, now), false);
  assert.equal(validateSupplementRow({ ...row, sourceLocalIdentity: { ...row.sourceLocalIdentity, market: "uk" } }, candidate, window, now), false);
  assert.equal(validateSupplementRow({ ...row, programmeIntervals: [{ ...row.programmeIntervals[0],
    artworkURL: "https://images.example/poster.jpg?token=private" }] }, candidate, window, now), false);
  assert.equal(validateSupplementRow({ ...row, programmeIntervals: [{ ...row.programmeIntervals[0],
    channelLogo: "https://images.example/channel.png" }] }, candidate, window, now), false);
});

test("selected source-local collector uses the bounded pinned adapter path and rejects a mismatched response ID", async () => {
  const candidate = SOURCE_LOCAL_CANDIDATES[0];
  const channel = { site: "pluto.tv", site_id: candidate.siteID, xmltv_id: "", lang: "en", name: "Public fixture" };
  const grab = async (budget, responseID) => ({
    async grab(input, date, config, callback) {
      assert.equal(input.site_id, candidate.siteID);
      assert.equal(input.xmltv_id, candidate.siteID, "blank XMLTV ID is filled only for the in-memory adapter call");
      assert.equal(date.toISOString(), window.startUTC);
      assert.equal(config.days, 1);
      const request = budget.requestPolicy({ url: `https://api.pluto.tv/v2/channels/${candidate.siteID}`,
        method: "GET", headers: {} });
      const responseBody = typeof responseID === "string" ? { _id: responseID } : responseID;
      budget.recordResponse(200, Buffer.from(JSON.stringify(responseBody)), request);
      const programmes = [{ channel: input.xmltv_id, start: dayStart + 1_000, stop: dayStart + 61_000,
        titles: [{ value: "Public schedule fixture", lang: "en" }],
        descriptions: [{ value: "Exact programme synopsis", lang: "en" }],
        images: [{ type: "poster", value: "https://images.example/programme-poster.jpg" }],
        icons: [{ src: "https://images.pluto.tv/episodes/generic-provider-logo.jpg" }] }];
      callback({ channel: input, programs: programmes }, null);
      return programmes;
    }
  });
  const budget = oneRequestBudget(candidate);
  const accepted = await collectSelectedSingle({ candidate, channel, grabber: await grab(budget, candidate.siteID),
    upstreamRequire: () => ({ days: 1 }), upstreamRoot: "/pinned-upstream", budget, window, nowMilliseconds: dayStart + 2_000 });
  assert.equal(accepted.row.sourceLocalIdentity.siteID, candidate.siteID);
  assert.equal(accepted.row.externalIdentity, undefined);
  assert.equal(accepted.row.upstreamXMLTVID, "");
  assert.equal(accepted.metrics.requests, 1);
  assert.equal(accepted.metrics.decodedResponseBytes, Buffer.byteLength(JSON.stringify({ _id: candidate.siteID })));
  assert.equal(accepted.metrics.responseIdentityMatched, true);
  assert.equal(accepted.programmeCount, 1);
  assert.equal(accepted.row.programmeIntervals[0].description, "Exact programme synopsis");
  assert.equal(accepted.row.programmeIntervals[0].artworkURL, "https://images.example/programme-poster.jpg");
  assert.equal(channel.xmltv_id, "", "the pinned public upstream XMLTV field remains blank after collection");

  const wrongBudget = oneRequestBudget(candidate);
  await assert.rejects(collectSelectedSingle({ candidate, channel, grabber: await grab(wrongBudget, "000000000000000000000000"),
    upstreamRequire: () => ({ days: 1 }), upstreamRoot: "/pinned-upstream", budget: wrongBudget,
    window, nowMilliseconds: dayStart + 2_000 }), /source_local_response_identity_unconfirmed/u);
  assert.equal(wrongBudget.snapshot().requestAttempts, 1, "a mismatch cannot trigger another provider request");
  assert.equal(channel.xmltv_id, "", "failed collection also restores the blank upstream field");

  const conflictBudget = oneRequestBudget(candidate);
  await assert.rejects(collectSelectedSingle({ candidate, channel,
    grabber: await grab(conflictBudget, { _id: candidate.siteID, id: "000000000000000000000000" }),
    upstreamRequire: () => ({ days: 1 }), upstreamRoot: "/pinned-upstream", budget: conflictBudget,
    window, nowMilliseconds: dayStart + 2_000 }), /source_local_response_identity_unconfirmed/u);
  assert.equal(conflictBudget.snapshot().requestAttempts, 1, "conflicting declared provider IDs are rejected without retry");
  const temp = mkdtempSync(join(tmpdir(), "epg-blank-cache-"));
  try {
    const cacheFile = join(temp, "state.json");
    const legacy = { ...accepted.row };
    delete legacy.upstreamXMLTVID;
    const state = {schemaVersion:1, collectorVersion:COLLECTOR_VERSION, upstreamCommit:UPSTREAM_COMMIT,
      metadataDigest:"a".repeat(64), rows:[legacy], attemptsByIdentity:{}};
    writeFileSync(cacheFile, JSON.stringify(state));
    const loaded = loadSupplementCache(cacheFile, window, dayStart + 3_000, [candidate]);
    assert.equal(loaded.rows.length, 1, "Older collected local identities remain reusable");
    assert.equal(loaded.rows[0].upstreamXMLTVID, "");
    legacy.upstreamXMLTVID = "InventedCanonical.us@SD";
    writeFileSync(cacheFile, JSON.stringify(state));
    assert.equal(loadSupplementCache(cacheFile, window, dayStart + 3_000, [candidate]).rows.length, 0);
  } finally { rmSync(temp, {recursive:true, force:true}); }
});

test("cache recovery keeps the newest proven row and unions distinct identities", () => {
  const a = validLegacyRow(PRIORITY_CANDIDATES[0], dayStart + 1_000);
  const b = validLegacyRow(PRIORITY_CANDIDATES[1], dayStart + 1_000);
  const primary = {rows:[a], attemptsByIdentity:{}, hostCooldowns:{"pluto.tv":"2026-11-18T01:00:00Z"}};
  const older = {...a, collectedAtUTC:new Date(dayStart).toISOString()};
  const merged = mergeSupplementCaches(primary, {rows:[older,b], attemptsByIdentity:{},
    hostCooldowns:{"pluto.tv":"2026-11-18T02:00:00Z"}});
  assert.equal(merged.rows.length, 2);
  assert.ok(merged.rows.includes(a));
  assert.ok(merged.rows.includes(b));
  assert.equal(merged.hostCooldowns["pluto.tv"], "2026-11-18T02:00:00Z");
});

test("pinned EPGGrabber mock cache-only CLI restores both legacy local rows with zero provider requests",
  {skip: !process.env.VOCALTV_EPG_TEST_UPSTREAM_DIR}, () => {
    const temp = mkdtempSync(join(tmpdir(), "epg-cache-only-"));
    try {
      const now = Date.now(), start = Date.parse(new Date(now).toISOString().slice(0,10)+"T00:00:00Z");
      const row = candidate => ({schemaVersion:1, sourceID:candidate.sourceID, sourceSite:candidate.site,
        site:candidate.site,siteID:candidate.siteID,sourceRevision:"a".repeat(64),xmltvChannelID:candidate.xmltvChannelID,
        sourceLocalIdentity:candidate.sourceLocalIdentity, responseIdentityMatched:true,displayNames:["Public fixture"],
        displayNameLanguages:[],languageCodes:candidate.languageCodes,categoryIDs:candidate.categoryIDs,
        priorityPools:candidatePools(candidate),windowStartUTC:new Date(start).toISOString(),windowEndUTC:new Date(start+86_400_000).toISOString(),
        collectedAtUTC:new Date(now).toISOString(),programmeIntervals:[{startMilliseconds:now-60_000,endMilliseconds:now+60_000,title:"Fixture",language:"en"}],
        requestCount:1,decodedResponseBytes:10,unknownFailedResponseBytesUpperBound:0,responseStatusCodes:[200]});
      const state = candidate => ({schemaVersion:1,collectorVersion:COLLECTOR_VERSION,upstreamCommit:UPSTREAM_COMMIT,
        metadataDigest:"a".repeat(64),rows:[row(candidate)],attemptsByIdentity:{}});
      const cache = join(temp,"cache.json"),seed = join(temp,"seed.json"),report=join(temp,"report.json"),stage=join(temp,"stage.json");
      writeFileSync(cache,JSON.stringify(state(SOURCE_LOCAL_CANDIDATES[0])));
      writeFileSync(seed,JSON.stringify(state(SOURCE_LOCAL_CANDIDATES[1])));
      execFileSync(process.execPath,[new URL("./supplement-runner.mjs",import.meta.url).pathname,
        "--upstream-dir",process.env.VOCALTV_EPG_TEST_UPSTREAM_DIR,"--mode","priority","--cache-only",
        "--cache-file",cache,"--seed-cache-file",seed,"--report-file",report,"--stage-file",stage],{stdio:"pipe",timeout:30_000});
      const output=JSON.parse(readFileSync(report,"utf8"));
      assert.equal(output.network.requestAttempts,0);
      assert.equal(output.network.artworkRequestAttempts,0, "cache-only never starts optional artwork requests");
      assert.equal(output.artworkEnrichment.requestAttempts,0);
      assert.equal(output.artworkEnrichment.cacheOnlySkipped,true);
      assert.equal(output.limits.bulk.maxTvGuideSchedulePageRequests,6, "the existing schedule budget is unchanged");
      assert.equal(output.limits.tvGuideArtwork.maxRequests,12, "optional decoration has its separate cap");
      assert.equal(output.collection.cachedChannelFeedsUsed,2);
      const published=JSON.parse(readFileSync(stage,"utf8"));
      assert.equal(published.rows.length,2);
      assert.ok(published.rows.every(row=>row.upstreamXMLTVID===""));
      execFileSync(process.execPath,[new URL("./supplement-runner.mjs",import.meta.url).pathname,
        "--upstream-dir",process.env.VOCALTV_EPG_TEST_UPSTREAM_DIR,"--mode","priority","--cache-only","--rolling-window",
        "--cache-file",cache,"--seed-cache-file",seed,"--report-file",report,"--stage-file",stage],{stdio:"pipe",timeout:30_000});
      const rollingOutput=JSON.parse(readFileSync(report,"utf8")), rollingStage=JSON.parse(readFileSync(stage,"utf8"));
      assert.equal(rollingOutput.network.requestAttempts,0, "rolling cache-only recovery also makes no provider requests");
      assert.equal(rollingStage.rows.length,2);
      assert.ok(rollingStage.rows.every(row=>row.windowEndUTC===new Date(start+86_400_000).toISOString()),
        "rolling recovery preserves each legacy row's original expiry");
      assert.equal(Date.parse(rollingOutput.targetWindowUTC.end)-Date.parse(rollingOutput.targetWindowUTC.start),86_400_000);
    } finally {rmSync(temp,{recursive:true,force:true});}
  });

test("pinned EPGGrabber mock preserves the blank public row while its Program channel uses the local key",
  { skip: !process.env.VOCALTV_EPG_TEST_UPSTREAM_DIR }, async () => {
    const upstreamRoot = process.env.VOCALTV_EPG_TEST_UPSTREAM_DIR;
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: upstreamRoot, encoding: "utf8" }).trim(), UPSTREAM_COMMIT);
    const upstreamRequire = createRequire(join(upstreamRoot, "package.json"));
    const { EPGGrabber } = upstreamRequire("epg-grabber");
    const MockAdapter = upstreamRequire("axios-mock-adapter");
    for (const market of ["us", "ca", "uk", "dk", "no", "se", "es", "it"]) {
    const candidate = SOURCE_LOCAL_CANDIDATES.find(row => row.sourceLocalIdentity.market === market);
    const channel = EPGGrabber.parseChannelsXML(readFileSync(join(upstreamRoot, candidate.channelPath), "utf8"))
      .find((row) => row.site === "pluto.tv" && row.site_id === candidate.siteID && row.xmltv_id === "");
    assert.ok(channel, "the pinned public upstream XML row is still blank");
    const start = dayStart + 60_000;
    const budget = oneRequestBudget(candidate);
    const grabber = new EPGGrabber({ days: 1, delay: 0, maxConnections: 1,
      request: { timeout: 10_000, maxContentLength: 1_000_000, maxBodyLength: 0, maxRedirects: 0,
        withCredentials: false, proxy: false, cache: false, responseType: "arraybuffer" }
    });
    grabber.client.instance.interceptors.request.use((config) => budget.requestPolicy(config));
    grabber.client.instance.interceptors.response.use((response) => {
      budget.recordResponse(response.status, response.data, response.config); return response;
    }, (error) => { budget.recordNetworkError(error); throw error; });
    const mock = new MockAdapter(grabber.client.instance);
    mock.onGet().reply(200, Buffer.from(JSON.stringify({ _id: candidate.siteID, id: candidate.siteID,
      timelines: [{ title: "Local adapter fixture", start: new Date(start).toISOString(),
        stop: new Date(start + 60_000).toISOString() }] })), { "content-type": "application/json" });
    try {
      const collected = await collectSelectedSingle({ candidate, channel, grabber, upstreamRequire,
        upstreamRoot, budget, window, nowMilliseconds: start });
      assert.equal(collected.metrics.requests, 1);
      assert.equal(collected.metrics.responseIdentityMatched, true);
      assert.equal(collected.programmeCount, 1);
      assert.equal(collected.row.xmltvChannelID, candidate.xmltvChannelID);
      assert.equal(collected.row.externalIdentity, undefined);
      assert.equal(channel.xmltv_id, "", "the in-memory adapter substitution is restored after grab");
      assert.equal(mock.history.get.length, 1, "the adapter issued one mocked API request");
    } finally { mock.restore(); }
    }
  });

test("v2 rows are reusable only when the exact expanded source identity and full interval validate", () => {
  const now = dayStart + 1_000;
  const candidate = PRIORITY_CANDIDATES.find((row) => row.site === "pluto.tv");
  const valid = validLegacyRow(candidate, now);
  assert.equal(validateSupplementRow(valid, candidate, window, now), true);
  assert.equal(valid.programmeIntervals[0].startMilliseconds, dayStart - 30_000);
  const needsSanitizing = { ...valid, displayNames: ["Public\t fixture\u0085"],
    programmeIntervals: [{ ...valid.programmeIntervals[0], title: "Cross-\nmidnight\u0085 fixture" }] };
  assert.equal(validateSupplementRow(needsSanitizing, candidate, window, now), false);
  const invalid = { ...valid, siteID: `${valid.siteID}-tampered` };
  assert.equal(validateSupplementRow(invalid, candidate, window, now), false);

  const root = mkdtempSync(join(tmpdir(), "vocaltv epg v2 cache "));
  const file = join(root, "state.json");
  try {
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, collectorVersion: 2, upstreamCommit: UPSTREAM_COMMIT,
      metadataDigest: "b".repeat(64), targetWindowUTC: { start: window.startUTC, end: window.endUTC },
      rows: [valid, invalid, needsSanitizing], attemptsByIdentity: {} }));
    const loaded = loadSupplementCache(file, window, now);
    assert.equal(loaded.rows.length, 2);
    assert.equal(loaded.rows[0].xmltvChannelID, candidate.xmltvChannelID);
    assert.deepEqual(loaded.rows[1].displayNames, ["Public fixture"]);
    assert.equal(loaded.rows[1].programmeIntervals[0].title, "Cross- midnight fixture");
    assert.ok(loaded.rows.every((item) => item.displayNames.length > 0
      && item.displayNames.every((name) => name === name.trim() && !/[\u0000-\u001F\u007F-\u009F]/u.test(name))
      && item.programmeIntervals.every((programme) => programme.title === programme.title.trim()
        && !/[\u0000-\u001F\u007F-\u009F]/u.test(programme.title))));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fresh cache and cooldown logic remain bounded to pinned Channel plus Feed identities", () => {
  const now = dayStart + 1_000;
  const candidate = PRIORITY_CANDIDATES.find((row) => row.site === "tvguide.com");
  const row = validLegacyRow(candidate, now);
  assert.equal(validateSupplementRow(row, candidate, window, now, { allowLegacy: false }), true);
  assert.equal(validateSupplementRow({ ...row, sourceID: "iptv-org:grabber:unknown" }, candidate, window, now), false);
  assert.equal(validateSupplementRow({ ...row, programmeIntervals: [{ ...row.programmeIntervals[0], title: "" }] }, candidate, window, now), false);
});

test("TVGuide detail targets stay linked to exact public channel and airing identities", () => {
  const candidate = PRIORITY_CANDIDATES.find((row) => row.site === "tvguide.com");
  const start = dayStart + 60 * 60_000, end = start + 60 * 60_000;
  const programme = { programId: "12345", title: "Public film", startTime: start / 1000, endTime: end / 1000,
    programDetails: "https://private.invalid/ignored" };
  const page = { data: { items: [
    { channel: { sourceId: candidate.siteID }, programSchedules: [programme, { ...programme }] },
    { channel: { sourceId: "unmatched-channel" }, programSchedules: [{ ...programme, programId: "99999" }] }
  ] } };
  const targets = collectTvGuideArtworkTargets(page, [candidate], window);
  assert.equal(targets.length, 1, "duplicate channel/time page records do not duplicate a request target");
  assert.equal(targets[0].candidate.xmltvChannelID, candidate.xmltvChannelID);
  assert.deepEqual(targets[0].target, { programID: "12345", title: "Public film", startMilliseconds: start,
    endMilliseconds: end, airingKey: JSON.stringify([start, end, "Public film"]) });
});

test("TVGuide artwork selection rotates movie feeds, prefers live and upcoming airings, and caps distinct IDs", () => {
  const movieCandidates = PRIORITY_CANDIDATES.filter(row => row.site === "tvguide.com" && candidatePools(row).includes("movies")).slice(0, 3);
  const other = PRIORITY_CANDIDATES.find(row => row.site === "tvguide.com" && !candidatePools(row).includes("movies"));
  assert.equal(movieCandidates.length, 3);
  assert.ok(other);
  const entries = movieCandidates.map((candidate, index) => ({ candidate, target: {
    programID: String(700 + index), title: `Public airing ${index}`, startMilliseconds: dayStart + 12 * 60 * 60_000 + index * 60_000,
    endMilliseconds: dayStart + 13 * 60 * 60_000 + index * 60_000
  } }));
  entries.push({ candidate: other, target: { programID: "999", title: "Expired airing",
    startMilliseconds: dayStart - 120_000, endMilliseconds: dayStart - 60_000 } });
  const first = selectTvGuideArtworkTargets(entries, movieCandidates, dayStart, 2, dayStart);
  const repeat = selectTvGuideArtworkTargets(entries, movieCandidates, dayStart, 2, dayStart);
  const nextSlot = selectTvGuideArtworkTargets(entries, movieCandidates, dayStart, 2, dayStart + 6 * 60 * 60_000);
  assert.deepEqual(first.programIDs, repeat.programIDs, "the same UTC run has a stable selection");
  assert.equal(first.programIDs.length, 2);
  assert.equal(new Set(first.programIDs).size, first.programIDs.length, "airings with a shared detail ID consume one request");
  assert.notEqual(first.programIDs[0], nextSlot.programIDs[0], "the next six-hour scheduled slot rotates the movie channel start");
  assert.ok(!first.programIDs.includes("999"), "ended targets are ineligible even when the UTC day still contains them");
  assert.equal(TVGUIDE_ARTWORK_LIMITS.maxRequests, 12);

  const mixed = selectTvGuideArtworkTargets([entries[0], { candidate: other, target: {
    programID: "998", title: "Upcoming show", startMilliseconds: dayStart + 90_000,
    endMilliseconds: dayStart + 120_000
  } }], [other, movieCandidates[0]], dayStart, 2, dayStart);
  assert.deepEqual(mixed.programIDs, [entries[0].target.programID, "998"], "pinned movie feeds fill the first pass");
});

test("typed TVGuide poster updates preserve artwork kind through cache and keep legacy rows valid", () => {
  const now = dayStart + 1_000;
  const candidate = PRIORITY_CANDIDATES.find(row => row.site === "tvguide.com");
  const original = validLegacyRow(candidate, now);
  const item = original.programmeIntervals[0];
  const target = { candidate, target: { programID: "12345", title: item.title,
    startMilliseconds: item.startMilliseconds, endMilliseconds: item.endMilliseconds,
    airingKey: JSON.stringify([item.startMilliseconds, item.endMilliseconds, item.title]) } };
  const withStill = { ...original, programmeIntervals: [{ ...item, artworkURL: "https://images.example/still.jpg", artworkType: "still" }] };
  const posterUpdates = applyTvGuideArtworkUpdates([target], new Map([["12345", {
    artworkURL: "https://images.example/poster.jpg", artworkType: "poster"
  }]]), new Map([[JSON.stringify([candidate.externalIdentity.provider, candidate.externalIdentity.channelID,
    candidate.externalIdentity.feedID]), withStill]]), window, now);
  const key = JSON.stringify([candidate.externalIdentity.provider, candidate.externalIdentity.channelID, candidate.externalIdentity.feedID]);
  const posterRow = posterUpdates.get(key);
  assert.equal(posterRow.programmeIntervals[0].artworkURL, "https://images.example/poster.jpg");
  assert.equal(posterRow.programmeIntervals[0].artworkType, "poster", "a poster upgrades a valid still");

  const blankUpdates = applyTvGuideArtworkUpdates([target], new Map([["12345", {
    artworkURL: "https://images.example/backdrop.jpg", artworkType: "backdrop"
  }]]), new Map([[key, original]]), window, now);
  assert.equal(blankUpdates.get(key).programmeIntervals[0].artworkType, "backdrop");
  const stillDoesNotReplace = applyTvGuideArtworkUpdates([target], new Map([["12345", {
    artworkURL: "https://images.example/backdrop.jpg", artworkType: "backdrop"
  }]]), new Map([[key, withStill]]), window, now);
  assert.equal(stillDoesNotReplace.size, 0, "non-poster metadata cannot replace an existing valid artwork");

  assert.equal(validateSupplementRow(original, candidate, window, now, { allowLegacy: false }), true,
    "legacy programme records without artworkType remain reusable");
  assert.equal(validateSupplementRow({ ...original, programmeIntervals: [{ ...item, artworkType: "poster" }] },
    candidate, window, now, { allowLegacy: false }), false, "a type without a URL is invalid");
  assert.equal(validateSupplementRow(posterRow, candidate, window, now, { allowLegacy: false }), true);
  const refreshedBlank = { ...original, programmeIntervals: [{ ...item }] };
  const preserved = preserveCachedTvGuideArtwork(refreshedBlank, posterRow, candidate, window, now);
  assert.equal(preserved.programmeIntervals[0].artworkType, "poster",
    "a fresh schedule refresh carries forward only the exact prior airing's typed poster");
  const refreshedDifferentAiring = { ...original, programmeIntervals: [{ ...item, title: "Different public airing" }] };
  const notPreserved = preserveCachedTvGuideArtwork(refreshedDifferentAiring, posterRow, candidate, window, now);
  assert.equal(notPreserved.programmeIntervals[0].artworkURL, undefined,
    "a poster is never carried across a changed title or airing key");
  const temp = mkdtempSync(join(tmpdir(), "tvguide-typed-art-cache-"));
  const file = join(temp, "cache.json");
  try {
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, collectorVersion: COLLECTOR_VERSION,
      upstreamCommit: UPSTREAM_COMMIT, metadataDigest: "a".repeat(64), rows: [posterRow], attemptsByIdentity: {} }));
    const loaded = loadSupplementCache(file, window, now, [candidate]);
    assert.equal(loaded.rows.length, 1);
    assert.equal(loaded.rows[0].programmeIntervals[0].artworkType, "poster");
    assert.equal(loaded.rows[0].programmeIntervals[0].artworkURL, "https://images.example/poster.jpg");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("successfully parsed empty bulk guides cache a day-and-identity-fenced six-hour negative result", () => {
  const now = dayStart + 1_000;
  const candidate = PRIORITY_CANDIDATES.find((row) => row.site === "tvguide.com");
  const attemptsByIdentity = {};
  cacheAttempt(attemptsByIdentity, candidate, now, true, { window, sourceRevision: "c".repeat(64),
    requestCount: 6, responseStatusCodes: [200, 200, 200, 200, 200, 200] });
  const key = JSON.stringify([candidate.externalIdentity.provider,
    candidate.externalIdentity.channelID, candidate.externalIdentity.feedID]);
  const emptyAttempt = attemptsByIdentity[key];
  assert.equal(emptyAttempt.outcome, "empty_success");
  assert.equal(emptyAttempt.negativeCode, "programme_window_empty");
  assert.equal(Date.parse(emptyAttempt.nextAllowedAtUTC) - now, 6 * 60 * 60 * 1000);
  assert.equal(candidateCooldownFor(emptyAttempt, candidate, window, now + 5 * 60 * 1000)?.kind, "empty_success");
  assert.equal(candidateCooldownFor({ ...emptyAttempt, candidateFingerprint: "0".repeat(64) }, candidate,
    window, now + 5 * 60 * 1000), null);
  assert.equal(candidateCooldownFor({ ...emptyAttempt, upstreamCommit: "0".repeat(40) }, candidate,
    window, now + 5 * 60 * 1000), null);

  assert.equal(candidateCooldownFor(emptyAttempt, { ...candidate, languageCodes: ["zho"] },
    window, now + 5 * 60 * 1000), null, "changed language metadata invalidates negative evidence");
  assert.equal(candidateCooldownFor(emptyAttempt, candidate, window, now + 6 * 60 * 60 * 1000), null);
  const perChannel = PRIORITY_CANDIDATES.find((row) => row.site === "pluto.tv");
  assert.throws(() => cacheAttempt({}, perChannel, now, true, { window, sourceRevision: "c".repeat(64),
    requestCount: 0, responseStatusCodes: [] }), /supplement_empty_attempt_evidence_invalid/u);

  const temp = mkdtempSync(join(tmpdir(), "vocaltv epg empty cache "));
  const file = join(temp, "state.json");
  try {
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, collectorVersion: COLLECTOR_VERSION,
      upstreamCommit: UPSTREAM_COMMIT, metadataDigest: "d".repeat(64),
      targetWindowUTC: { start: window.startUTC, end: window.endUTC }, rows: [], attemptsByIdentity }));
    const loaded = loadSupplementCache(file, window, now + 5 * 60 * 1000);
    assert.equal(loaded.rows.length, 0, "empty evidence does not create programme rows");
    assert.equal(loaded.attemptsByIdentity[key].outcome, "empty_success");
    assert.equal(candidateCooldownFor(loaded.attemptsByIdentity[key], candidate, window,
      now + 5 * 60 * 1000)?.kind, "empty_success", "the next run skips the bulk fetch during the six-hour cooldown");

    const tomorrow = { startMilliseconds: window.endMilliseconds, endMilliseconds: window.endMilliseconds + 86_400_000,
      startUTC: new Date(window.endMilliseconds).toISOString(), endUTC: new Date(window.endMilliseconds + 86_400_000).toISOString() };
    assert.equal(candidateCooldownFor(loaded.attemptsByIdentity[key], candidate, tomorrow,
      tomorrow.startMilliseconds + 1_000), null, "a new target UTC day invalidates the negative result");
    const nextDay = loadSupplementCache(file, tomorrow, tomorrow.startMilliseconds + 1_000);
    assert.equal(nextDay.rows.length, 0);
    assert.equal(nextDay.attemptsByIdentity[key].outcome, undefined);
    assert.equal(candidateCooldownFor(nextDay.attemptsByIdentity[key], candidate, tomorrow,
      tomorrow.startMilliseconds + 1_000), null);
    assert.equal(nextDay.attemptsByIdentity[key].lastAttemptAtUTC, loaded.attemptsByIdentity[key].lastAttemptAtUTC);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("HTTP failures retain the ordinary fifteen-minute retry backoff and cannot become empty-success cache entries", () => {
  const now = dayStart + 1_000;
  const candidate = PRIORITY_CANDIDATES.find((row) => row.site === "tvguide.com");
  const attemptsByIdentity = {};
  cacheAttempt(attemptsByIdentity, candidate, now, false);
  const key = JSON.stringify([candidate.externalIdentity.provider,
    candidate.externalIdentity.channelID, candidate.externalIdentity.feedID]);
  const failure = attemptsByIdentity[key];
  assert.equal(failure.outcome, undefined);
  assert.equal(Date.parse(failure.nextAllowedAtUTC) - now, 15 * 60 * 1000);
  assert.equal(candidateCooldownFor(failure, candidate, window, now + 5 * 60 * 1000)?.kind, "failure");
  assert.equal(candidateCooldownFor(failure, candidate, window, now + 16 * 60 * 1000), null);
  assert.throws(() => cacheAttempt(attemptsByIdentity, candidate, now, true, { window,
    sourceRevision: "e".repeat(64), requestCount: 6, responseStatusCodes: [200, 200, 200, 200, 200, 503] }),
  /supplement_empty_attempt_evidence_invalid/u);
  assert.throws(() => cacheAttempt(attemptsByIdentity, candidate, now, true, { window,
    sourceRevision: "e".repeat(64), requestCount: 5, responseStatusCodes: [200, 200, 200, 200, 200] }),
  /supplement_empty_attempt_evidence_invalid/u, "a budget-aborted six-page TVGuide batch cannot be cached as empty success");
});

test("adjacent Auckland responses retain both halves of one UTC day without trimming boundaries", () => {
  const candidate = PRIORITY_CANDIDATES.find((row) => row.site === "sky.co.nz");
  const channel = { site: candidate.site, site_id: candidate.siteID, xmltv_id: candidate.xmltvChannelID, lang: "en" };
  const first = { title: "Before local midnight", start: dayStart - 3_600_000, stop: dayStart + 3_600_000,
    descriptions: [{ lang: "en", value: "Original Sky synopsis" }],
    icons: [{ src: "https://images.example/sky-programme-icon.jpg" }] };
  const second = { title: "After local midnight", start: dayStart + 12 * 3_600_000, stop: dayStart + 14 * 3_600_000 };
  const outside = { title: "Next UTC day", start: window.endMilliseconds, stop: window.endMilliseconds + 3_600_000 };
  const parsed = mergeSkyNZUTCDayResponses(({ content }) => JSON.parse(content),
    [JSON.stringify([first]), JSON.stringify([second, outside])], [channel], { valueOf: () => dayStart }, [candidate],
    { includeDescriptions: true, includeProgrammeIcons: true });
  assert.deepEqual(parsed.get(candidate.xmltvChannelID).map((row) => [row.startMilliseconds, row.endMilliseconds]),
    [[first.start, first.stop], [second.start, second.stop]]);
  assert.equal(parsed.get(candidate.xmltvChannelID)[0].description, "Original Sky synopsis");
  assert.equal(parsed.get(candidate.xmltvChannelID)[0].artworkURL, "https://images.example/sky-programme-icon.jpg");
  assert.throws(() => mergeSkyNZUTCDayResponses(() => [], ["[]"], [channel], { valueOf: () => dayStart }, [candidate]),
    /sky_local_days_incomplete/u);
});

test("two Sky response bodies retain a rolling interval on the following UTC day", () => {
  const candidate = PRIORITY_CANDIDATES.find(row => row.site === "sky.co.nz");
  const channel = { site: candidate.site, site_id: candidate.siteID, xmltv_id: candidate.xmltvChannelID, lang: "en" };
  const start = dayStart + 23 * 3_600_000;
  const rolling = supplementWindow(start, { rollingWindow: true });
  const items = [{ title: "Current", start: start - 60_000, stop: start + 60_000 },
    { title: "Next UTC day", start: dayStart + 25 * 3_600_000, stop: dayStart + 26 * 3_600_000 },
    { title: "Outside", start: rolling.endMilliseconds, stop: rolling.endMilliseconds + 60_000 }];
  const result = mergeSkyNZUTCDayResponses(({ content }) => JSON.parse(content),
    [JSON.stringify(items.slice(0, 1)), JSON.stringify(items.slice(1))], [channel], { valueOf: () => start }, [candidate],
    { targetWindow: rolling });
  assert.deepEqual(result.get(candidate.xmltvChannelID).map(item => item.title), ["Current", "Next UTC day"]);
});

test("pinned EPGGrabber mock rolling CCTV uses two provider dates and keeps the first response after second-date HTTP denial",
  { skip: !process.env.VOCALTV_EPG_TEST_UPSTREAM_DIR }, async () => {
    const upstreamRoot = process.env.VOCALTV_EPG_TEST_UPSTREAM_DIR;
    const upstreamRequire = createRequire(join(upstreamRoot, "package.json"));
    const { EPGGrabber } = upstreamRequire("epg-grabber"), MockAdapter = upstreamRequire("axios-mock-adapter");
    const candidate = PRIORITY_CANDIDATES.find(row => row.site === "tv.cctv.com");
    const start = dayStart + 15 * 3_600_000 + 30 * 60_000, rolling = supplementWindow(start, { rollingWindow: true });
    const channel = EPGGrabber.parseChannelsXML(readFileSync(join(upstreamRoot, candidate.channelPath), "utf8"))
      .find(row => row.site_id === candidate.siteID && row.xmltv_id === candidate.xmltvChannelID);
    for (const failSecond of [false, true]) {
      const budget = new RequestBudget({ adapters: { "tv.cctv.com": { allowedHost: "api.cntv.cn" } },
        limits: { ...PILOT_LIMITS, maxChannels: 1, maxTotalRequests: 2, maxRequestsPerHost: 2 } });
      const grabber = new EPGGrabber({ days: 1, delay: 0, maxConnections: 1,
        request: { responseType: "arraybuffer", proxy: false, cache: false, maxRedirects: 0 } });
      grabber.client.instance.interceptors.request.use(config => budget.requestPolicy(config));
      grabber.client.instance.interceptors.response.use(response => {
        budget.recordResponse(response.status, response.data, response.config); return response;
      }, failure => { budget.recordNetworkError(failure); throw failure; });
      const mock = new MockAdapter(grabber.client.instance), dates = [];
      mock.onGet().reply(config => {
        dates.push(new URL(config.url).searchParams.get("d"));
        if (failSecond && dates.length === 2) return [403, Buffer.from("denied")];
        const eventStart = dates.length === 1 ? start : dayStart + 24 * 3_600_000;
        return [200, Buffer.from(JSON.stringify({ data: { [candidate.siteID]: { list: [{
          title: dates.length === 1 ? "First observed day" : "Next observed day",
          startTime: eventStart / 1_000, endTime: (eventStart + 30 * 60_000) / 1_000
        }] } } }))];
      });
      try {
        const collect = providerDay => collectSelectedSingle({ candidate, channel, grabber, budget, upstreamRequire, upstreamRoot,
          window: rolling, nowMilliseconds: start, rollingWindow: true, providerDay });
        const first = await collect(0);
        let row = first.row;
        if (failSecond) await assert.rejects(collect(1));
        else row = mergeCollectedSupplementRows(first.row, (await collect(1)).row, candidate, rolling, start);
        assert.deepEqual(dates, ["20261115", "20261116"]);
        assert.equal(budget.snapshot().requestAttempts, 2);
        assert.deepEqual(row.programmeIntervals.map(item => item.title), failSecond
          ? ["First observed day"] : ["First observed day", "Next observed day"]);
        assert.equal(row.requestCount, failSecond ? 1 : 2);
        assert.ok(row.responseStatusCodes.every(status => status === 200));
      } finally { mock.restore(); }
    }
  });

test("pinned EPGGrabber mock rolling source-local Pluto obtains both UTC days with exactly one proved response",
  { skip: !process.env.VOCALTV_EPG_TEST_UPSTREAM_DIR }, async () => {
    const upstreamRoot = process.env.VOCALTV_EPG_TEST_UPSTREAM_DIR;
    const upstreamRequire = createRequire(join(upstreamRoot, "package.json"));
    const { EPGGrabber } = upstreamRequire("epg-grabber"), MockAdapter = upstreamRequire("axios-mock-adapter");
    const candidate = SOURCE_LOCAL_CANDIDATES[0], start = dayStart + 23 * 3_600_000 + 30 * 60_000;
    const rolling = supplementWindow(start, { rollingWindow: true });
    const channel = EPGGrabber.parseChannelsXML(readFileSync(join(upstreamRoot, candidate.channelPath), "utf8"))
      .find(row => row.site_id === candidate.siteID && row.xmltv_id === "");
    const budget = oneRequestBudget(candidate);
    const grabber = new EPGGrabber({ days: 1, delay: 0, maxConnections: 1,
      request: { responseType: "arraybuffer", proxy: false, cache: false, maxRedirects: 0 } });
    grabber.client.instance.interceptors.request.use(config => budget.requestPolicy(config));
    grabber.client.instance.interceptors.response.use(response => {
      budget.recordResponse(response.status, response.data, response.config); return response;
    }, failure => { budget.recordNetworkError(failure); throw failure; });
    const mock = new MockAdapter(grabber.client.instance);
    mock.onGet().reply(config => {
      const request = new URL(config.url);
      assert.equal(Date.parse(request.searchParams.get("start")), rolling.startMilliseconds);
      assert.equal(Date.parse(request.searchParams.get("stop")), rolling.endMilliseconds);
      return [200, Buffer.from(JSON.stringify({ _id: candidate.siteID, timelines: [
        { title: "Current", start: new Date(start).toISOString(), stop: new Date(window.endMilliseconds).toISOString(),
          episode: { series: { tile: { path: "https://images.pluto.tv/series/0123456789abcdef01234567/tile.jpg?fill=blur&fit=fill&fm=jpg&h=660&q=75&w=660" } } } },
        { title: "Next UTC day", episode: { series: { tile: { path: "https://images.pluto.tv/episodes/brand.jpg" } } },
          start: new Date(window.endMilliseconds).toISOString(),
          stop: new Date(window.endMilliseconds + 3_600_000).toISOString() }
      ] }))];
    });
    try {
      const result = await collectSelectedSingle({ candidate, channel, grabber, budget, upstreamRequire, upstreamRoot,
        window: rolling, nowMilliseconds: start, rollingWindow: true });
      assert.equal(budget.snapshot().requestAttempts, 1);
      assert.equal(result.metrics.responseIdentityMatched, true);
      assert.deepEqual(result.row.programmeIntervals.map(item => item.title), ["Current", "Next UTC day"]);
      assert.deepEqual(result.row.programmeIntervals.map(item => item.artworkURL),
        ["https://images.pluto.tv/series/0123456789abcdef01234567/tile.jpg", undefined]);
      assert.equal(channel.xmltv_id, "");
    } finally { mock.restore(); }
  });

test("series projection revisits legacy successes once without bypassing failure cooldowns or cache-only", () => {
  const row = { site: "pluto.tv", programmeIntervals: [{}] }, options = { rollingWindow: true };
  const success = { failureCount: 0 };
  assert.equal(needsSeriesProjection(row, success, {}, options), true);
  assert.equal(needsSeriesProjection(row, success, { seriesProjectionVersion: 1 }, options), false);
  assert.equal(needsSeriesProjection(row, { failureCount: 1 }, {}, options), false);
  assert.equal(needsSeriesProjection(row, { ...success, outcome: "empty_success" }, {}, options), false);
  assert.equal(needsSeriesProjection(row, success, {}, { ...options, cacheOnly: true }), false);
  assert.equal(needsSeriesProjection({ ...row, site: "other" }, success, {}, options), false);
});


test("an oversized core handoff sheds optional descriptions, not airings, artwork or cache data", () => {
  const min = { rows: [{ xmltvChannelID: "CineLife.us@SD", programmeIntervals: [
    { title: "Café", startMilliseconds: 1, endMilliseconds: 2, artworkURL: "https://example.com/p.jpg", artworkType: "poster" },
    { title: "Next", startMilliseconds: 2, endMilliseconds: 3, language: "en", description: "short" }
  ] }] };
  const stage = structuredClone(min);
  stage.rows[0].programmeIntervals[0].description = '節目🎬"'.repeat(60);
  const limit = Buffer.byteLength(JSON.stringify(min));
  const full = JSON.stringify(stage);
  assert.equal(encodeBoundedProgrammeHandoff(stage, Buffer.byteLength(full)).bytes.toString(), full);
  const result = encodeBoundedProgrammeHandoff(stage, limit, "core_stage");
  assert.equal(result.descriptionsOmitted, 1);
  assert.equal(result.bytes.byteLength, limit);
  assert.deepEqual(JSON.parse(result.bytes), min);
  assert.equal(JSON.stringify(stage), full);
  assert.throws(() => encodeBoundedProgrammeHandoff(stage, 1, "core_stage"),
    /supplement_core_stage_size_limit:[0-9]+:1/);
});
