import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { RequestBudget, PILOT_LIMITS } from "./request-budget.mjs";
import { validateStageRow as validateLegacyCacheRow, isFreshCacheRow, intervalCoverageSeconds } from "./runner.mjs";
import { CATEGORY_IDS } from "./preset.mjs";
import {
  ALL_CANDIDATES, APPROVED_ADAPTERS, COLLECTOR_VERSION, MAX_CACHE_BYTES, MAX_CANDIDATES,
  MAX_SOURCE_LOCAL_CANDIDATES, SOURCE_LOCAL_MARKETS,
  MAX_REPORT_BYTES, MAX_STAGE_BYTES, MIN_REQUEST_START_SPACING_MS,
  PRIORITY_POOL_MEMBERSHIP_COUNTS, PRIORITY_POOL_QUOTA, PRIORITY_PRESET_AUDIT, SOURCE_LOCAL_CANDIDATES,
  SOURCE_LOCAL_PRESET_AUDIT, UPSTREAM_COMMIT,
  UPSTREAM_REPOSITORY, candidatePools
} from "./supplement-preset.mjs";
import { makeIptvOrgRawTransport, parseIjmhResponse, parseSkyNZResponse,
  parseTvGuideScheduleResponse, tvGuideScheduleUrls, boundedProgrammeDescription,
  normalizeProgrammeArtworkURL, programmeArtworkURL, programmeDescription,
  tvGuideProgrammeArtwork, tvGuideProgrammeDetailsTargets, tvGuideProgrammeDetailsURL } from "./bulk-adapters.mjs";

const DAY_MS = 86_400_000;
const CACHE_TTL_MS = DAY_MS;
const CACHE_FRESH_REUSE_MS = 6 * 60 * 60 * 1_000;
const SUCCESS_COOLDOWN_MS = 6 * 60 * 60 * 1_000;
const FAILURE_BACKOFF_BASE_MS = 15 * 60 * 1_000;
const FAILURE_BACKOFF_MAX_MS = 6 * 60 * 60 * 1_000;
const MAX_PROGRAMMES_PER_CHANNEL = 200;
const RENEWAL_PROGRAMME_FIELDS = Object.freeze({ includeDescriptions: true, includeProgrammeIcons: true });
const MAX_BULK_ATTRIBUTED_BYTES = 64 * 1024 * 1024;
export const TVGUIDE_ARTWORK_LIMITS = Object.freeze({
  maxRequests: 12, maxResponseCompressedBytes: 1 * 1024 * 1024,
  maxResponseDecompressedBytes: 4 * 1024 * 1024, maxTotalDecodedBytes: 16 * 1024 * 1024,
  maxDurationMilliseconds: 5 * 60_000, requestTimeoutMilliseconds: 15_000,
  maxConcurrentRequests: 1, minimumRequestStartSpacingMilliseconds: MIN_REQUEST_START_SPACING_MS
});
const GLOBAL_BUDGET_FAILURES = new Set([
  "pilot_request_limit", "pilot_total_byte_limit", "pilot_duration_limit", "pilot_response_byte_limit",
  "pilot_channel_count_limit", "pilot_host_request_limit", "pilot_host_count_limit",
  "bulk_request_limit", "bulk_host_request_limit", "bulk_total_byte_limit", "bulk_duration_limit"
]);
const HASH = /^[0-9a-f]{64}$/u;

function parseArguments(argv) {
  const options = { mode: "priority" };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--mode") options.mode = argv[++index];
    else if (value === "--released-v3") options.releasedV3 = true;
    else if (value === "--cache-only") options.cacheOnly = true;
    else if (value === "--rolling-window") options.rollingWindow = true;
    else if (value === "--seed-cache-file") options.seedCacheFile = argv[++index];
    else if (value === "--upstream-dir") options.upstreamDir = argv[++index];
    else if (value === "--cache-file") options.cacheFile = argv[++index];
    else if (value === "--report-file") options.reportFile = argv[++index];
    else if (value === "--stage-file") options.stageFile = argv[++index];
    else if (value === "--source-local-xmltv-channel-id") options.sourceLocalXMLTVChannelID = argv[++index];
    else throw new Error("supplement_argument_invalid");
  }
  if (options.mode === "source-local-single") {
    if (!options.upstreamDir || !options.reportFile || !options.stageFile
      || !options.sourceLocalXMLTVChannelID || options.cacheFile || options.releasedV3
      || options.cacheOnly || options.seedCacheFile || options.rollingWindow) throw new Error("supplement_argument_missing");
    return options;
  }
  if (options.mode !== "priority" || !options.upstreamDir || !options.cacheFile || !options.reportFile || !options.stageFile
    || options.sourceLocalXMLTVChannelID) {
    throw new Error("supplement_argument_missing");
  }
  return options;
}

function sha256(value) { return createHash("sha256").update(value).digest("hex"); }
function identityKey(candidate) {
  const identity = candidate?.externalIdentity;
  if (identity?.provider === "iptv-org" && identity.channelID && identity.feedID
    && candidate.xmltvChannelID === `${identity.channelID}@${identity.feedID}`
    && candidate.sourceLocalIdentity === undefined) {
    return JSON.stringify([identity.provider, identity.channelID, identity.feedID]);
  }
  const local = candidate?.sourceLocalIdentity;
  if (local?.provider === "pluto.tv" && SOURCE_LOCAL_MARKETS.includes(local.market) && /^[a-f0-9]{24}$/u.test(local.siteID ?? "")
    && candidate.site === "pluto.tv" && candidate.siteID === local.siteID && candidate.upstreamXMLTVID === ""
    && candidate.xmltvChannelID === `source-local:pluto.tv:${local.market}:${local.siteID}` && identity === undefined) {
    return JSON.stringify(["source-local", local.provider, local.market, local.siteID]);
  }
  throw new Error("supplement_identity_invalid");
}
function parseISODate(value) {
  if (typeof value !== "string") return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}
export function supplementWindow(nowMilliseconds, { rollingWindow = false } = {}) {
  if (!Number.isSafeInteger(nowMilliseconds) || nowMilliseconds < 0) throw new Error("supplement_window_invalid");
  const dateUTC = new Date(nowMilliseconds).toISOString().slice(0, 10);
  const startMilliseconds = rollingWindow ? Math.floor(nowMilliseconds / 1_000) * 1_000
    : Date.parse(`${dateUTC}T00:00:00.000Z`);
  return {
    dateUTC, startMilliseconds, endMilliseconds: startMilliseconds + DAY_MS,
    startUTC: new Date(startMilliseconds).toISOString(), endUTC: new Date(startMilliseconds + DAY_MS).toISOString()
  };
}
const utcWindow = (nowMilliseconds) => supplementWindow(nowMilliseconds);

/** Provider calendar days are selected locally; the original two-request cap stays fixed. */
export function providerCalendarDayStarts(startMilliseconds, timeZone) {
  if (!Number.isSafeInteger(startMilliseconds) || startMilliseconds < 0
    || !["Pacific/Auckland", "Asia/Shanghai"].includes(timeZone)) throw new Error("supplement_window_invalid");
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(startMilliseconds)).map(({ type, value }) => [type, value]));
  const first = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  return [first, first + DAY_MS];
}
function metadataDigest() {
  const source = {
    version: COLLECTOR_VERSION, upstreamRepository: UPSTREAM_REPOSITORY, upstreamCommit: UPSTREAM_COMMIT,
    candidates: ALL_CANDIDATES.map(({ site, channelPath, xmltvChannelID, externalIdentity, sourceLocalIdentity,
      upstreamXMLTVID, siteID, languageCodes, categoryIDs, sourceID, sourcePriority }) => ({ site, channelPath,
      xmltvChannelID, ...(externalIdentity ? { externalIdentity } : {}),
      ...(sourceLocalIdentity ? { sourceLocalIdentity } : {}), ...(upstreamXMLTVID !== undefined ? { upstreamXMLTVID } : {}),
      siteID, languageCodes, categoryIDs, sourceID, sourcePriority })),
    audit: { priority: PRIORITY_PRESET_AUDIT, sourceLocal: SOURCE_LOCAL_PRESET_AUDIT }
  };
  return sha256(JSON.stringify(source));
}
// Descriptions are optional. Fit the handoff without dropping a channel, an
// airing, or artwork, and without mutating the fuller private-to-job cache.
export function encodeBoundedProgrammeHandoff(value, maximumBytes, label = "stage") {
  let bytes = Buffer.from(JSON.stringify(value));
  const originalBytes = bytes.byteLength;
  if (originalBytes <= maximumBytes) return { bytes, originalBytes, descriptionsOmitted: 0 };
  const projected = structuredClone(value);
  const optional = [];
  for (const row of projected.rows) {
    for (const item of row.programmeIntervals) {
      if (typeof item.description === "string") {
        // The optional property contributes its encoded key, value, and one comma.
        optional.push({ item, saving: Buffer.byteLength(JSON.stringify({ description: item.description })) - 1 });
      }
    }
  }
  optional.sort((a, b) => b.saving - a.saving);
  let projectedBytes = originalBytes, descriptionsOmitted = 0;
  for (const { item, saving } of optional) {
    if (projectedBytes <= maximumBytes) break;
    delete item.description;
    projectedBytes -= saving;
    descriptionsOmitted++;
  }
  bytes = Buffer.from(JSON.stringify(projected));
  if (bytes.byteLength > maximumBytes) {
    throw new Error(`supplement_${label}_size_limit:${bytes.byteLength}:${maximumBytes}`);
  }
  return { bytes, originalBytes, descriptionsOmitted };
}

function writeJsonAtomic(filePath, value, maximumBytes, label = "report") {
  const result = label === "report"
    ? { bytes: Buffer.from(JSON.stringify(value)) }
    : encodeBoundedProgrammeHandoff(value, maximumBytes, label);
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true });
  const { bytes } = result;
  if (bytes.byteLength > maximumBytes) throw new Error(`supplement_${label}_size_limit:${bytes.byteLength}:${maximumBytes}`);
  const temporary = `${target}.tmp`;
  writeFileSync(temporary, bytes, { mode: 0o600 });
  renameSync(temporary, target);
  return { bytes: bytes.byteLength, originalBytes: result.originalBytes,
    descriptionsOmitted: result.descriptionsOmitted };
}
function readJson(path, maximumBytes) {
  const bytes = readFileSync(path);
  if (bytes.byteLength > maximumBytes) throw new Error("supplement_input_size_limit");
  return JSON.parse(bytes.toString("utf8"));
}
function errorCode(error) {
  if (typeof error?.code === "string" && /^[a-z0-9_:-]{1,80}$/iu.test(error.code)) return error.code;
  if (typeof error?.message === "string" && /^[a-z0-9_:-]{1,80}$/iu.test(error.message)) return error.message;
  return "adapter_error";
}
function bulkRequestCount(site) {
  return site === "i.mjh.nz" ? 1 : site === "sky.co.nz" ? 2 : site === "tvguide.com" ? 6 : 0;
}

export function sourceCooldownAfterHTTP(metrics, nowMilliseconds) {
  const statuses = metrics?.responseStatusCodes ?? [];
  const status = statuses.find(value => [401, 403, 429, 503].includes(value));
  if (status === undefined) return null;
  return new Date(nowMilliseconds + (status === 503 ? 60 : 360) * 60_000).toISOString();
}
function candidateFingerprint(candidate) {
  return sha256(JSON.stringify([candidate.sourceID, candidate.sourcePriority, candidate.site, candidate.channelPath,
    candidate.siteID, candidate.xmltvChannelID, candidate.externalIdentity ?? null,
    candidate.sourceLocalIdentity ?? null, candidate.upstreamXMLTVID ?? null, candidate.languageCodes, candidate.categoryIDs]));
}

function programmeAiringKey(item) {
  return JSON.stringify([item.startMilliseconds, item.endMilliseconds, item.title.trim().normalize("NFC")]);
}

/** Fairly rotate the small artwork-only allowance across the full pinned TVGuide roster. */
export function selectTvGuideArtworkTargets(entries, orderedCandidates, dayStartMilliseconds,
  maximumRequests = TVGUIDE_ARTWORK_LIMITS.maxRequests, observedNowMilliseconds = Date.now()) {
  if (!Array.isArray(entries) || !Array.isArray(orderedCandidates)
    || !Number.isSafeInteger(dayStartMilliseconds) || dayStartMilliseconds < 0 || dayStartMilliseconds % 1_000 !== 0
    || !Number.isSafeInteger(maximumRequests) || maximumRequests < 0
    || maximumRequests > TVGUIDE_ARTWORK_LIMITS.maxRequests
    || !Number.isSafeInteger(observedNowMilliseconds)) return { programIDs: [], targets: [] };
  const roster = [], rosterIndexes = new Map();
  for (const candidate of orderedCandidates) {
    if (candidate?.site !== "tvguide.com") continue;
    let key;
    try { key = identityKey(candidate); } catch { continue; }
    if (rosterIndexes.has(key)) continue;
    rosterIndexes.set(key, roster.length); roster.push({ candidate, key });
  }
  if (!roster.length || maximumRequests === 0) return { programIDs: [], targets: [] };

  const byCandidate = new Map();
  for (const entry of entries) {
    if (!entry?.candidate || !entry?.target || entry.candidate.site !== "tvguide.com") continue;
    let key;
    try { key = identityKey(entry.candidate); } catch { continue; }
    if (!rosterIndexes.has(key)) continue;
    const { programID, title, startMilliseconds, endMilliseconds } = entry.target;
    if (!/^\d{1,12}$/u.test(String(programID ?? "")) || typeof title !== "string" || !title.trim()
      || title.length > 256 || !Number.isSafeInteger(startMilliseconds) || !Number.isSafeInteger(endMilliseconds)
      || startMilliseconds >= endMilliseconds || endMilliseconds - startMilliseconds > DAY_MS
      || endMilliseconds <= observedNowMilliseconds) continue;
    const rows = byCandidate.get(key) ?? [];
    rows.push({ candidate: entry.candidate, target: { programID: String(programID), title: title.trim().normalize("NFC"),
      startMilliseconds, endMilliseconds, airingKey: programmeAiringKey({ title, startMilliseconds, endMilliseconds }) } });
    byCandidate.set(key, rows);
  }
  for (const rows of byCandidate.values()) rows.sort((a, b) => a.target.startMilliseconds - b.target.startMilliseconds
    || a.target.endMilliseconds - b.target.endMilliseconds || a.target.programID.localeCompare(b.target.programID));

  const rotationSlot = Math.floor(observedNowMilliseconds / (6 * 60 * 60_000));
  const rotate = (members) => {
    if (!members.length) return [];
    const offset = rotationSlot * maximumRequests % members.length;
    return [...members.slice(offset), ...members.slice(0, offset)];
  };
  const preferred = rotate(roster.filter(({ candidate }) => candidatePools(candidate).includes("movies")));
  const regular = rotate(roster.filter(({ candidate }) => !candidatePools(candidate).includes("movies")));
  const selected = [], selectedIDs = new Set(), selectedTargets = new Set();
  const takeRound = (members) => {
    let added = false;
    for (const { key } of members) {
      const entry = (byCandidate.get(key) ?? []).find(row => !selectedTargets.has(JSON.stringify([key,
        row.target.programID, row.target.airingKey])) && !selectedIDs.has(row.target.programID));
      if (!entry) continue;
      selectedIDs.add(entry.target.programID); selected.push(entry.target.programID); added = true;
      selectedTargets.add(JSON.stringify([key, entry.target.programID, entry.target.airingKey]));
      if (selectedIDs.size >= maximumRequests) break;
    }
    return added;
  };
  if (maximumRequests > 0) {
    takeRound(preferred);
    if (selectedIDs.size < maximumRequests) takeRound(regular);
    // Only if the first pass left room, give remaining programme IDs another
    // fair round; the broad roster never lets one busy channel monopolize it.
    while (selectedIDs.size < maximumRequests
      && (takeRound(regular) || takeRound(preferred))) { /* bounded by target count */ }
  }
  const targets = [];
  for (const { key } of roster) for (const entry of byCandidate.get(key) ?? []) {
    if (selectedIDs.has(entry.target.programID)) targets.push(entry);
  }
  return { programIDs: selected, targets };
}

/** Link optional detail IDs only through the exact public schedule channel and airing. */
export function collectTvGuideArtworkTargets(rawJson, candidates, window) {
  const payload = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  const items = payload?.data?.items;
  if (!Array.isArray(items) || items.length > 10_000 || !Array.isArray(candidates)) return [];
  const bySiteID = new Map();
  for (const candidate of candidates) {
    if (candidate?.site !== "tvguide.com") continue;
    const rows = bySiteID.get(candidate.siteID) ?? [];
    rows.push(candidate); bySiteID.set(candidate.siteID, rows);
  }
  const matchingItems = new Map();
  for (const item of items) {
    const siteID = String(item?.channel?.sourceId ?? "");
    if (!bySiteID.has(siteID)) continue;
    const rows = matchingItems.get(siteID) ?? [];
    rows.push(item); matchingItems.set(siteID, rows);
  }
  const targets = new Map();
  for (const [siteID, rows] of matchingItems) {
    const scopedPage = { data: { items: rows } };
    for (const candidate of bySiteID.get(siteID) ?? []) {
      let candidateKey;
      try { candidateKey = identityKey(candidate); } catch { continue; }
      for (const target of tvGuideProgrammeDetailsTargets(scopedPage, candidate, window)) {
        const key = JSON.stringify([candidateKey, target.programID, target.airingKey]);
        if (!targets.has(key)) targets.set(key, { candidate, target });
      }
    }
  }
  return [...targets.values()];
}

/** Apply exact schedule-linked posters without changing any programme or feed evidence. */
export function applyTvGuideArtworkUpdates(targets, artworkByProgramID, originalRowsByIdentity, window,
  nowMilliseconds = Date.now()) {
  const updates = new Map();
  for (const entry of targets) {
    const candidate = entry?.candidate, target = entry?.target;
    if (candidate?.site !== "tvguide.com" || !target || !/^\d{1,12}$/u.test(String(target.programID ?? ""))
      || typeof target.title !== "string" || !target.title.trim()
      || !Number.isSafeInteger(target.startMilliseconds) || !Number.isSafeInteger(target.endMilliseconds)
      || target.startMilliseconds >= target.endMilliseconds || target.endMilliseconds <= nowMilliseconds
      || target.endMilliseconds - target.startMilliseconds > DAY_MS) continue;
    let key;
    try { key = identityKey(candidate); } catch { continue; }
    const artwork = artworkByProgramID.get(String(target.programID));
    if (!artwork || !["poster", "backdrop", "still"].includes(artwork.artworkType)
      || typeof artwork.artworkURL !== "string"
      || normalizeProgrammeArtworkURL(artwork.artworkURL) !== artwork.artworkURL) continue;
    const airingKey = programmeAiringKey(target);
    if (target.airingKey !== airingKey) continue;
    const row = updates.get(key) ?? originalRowsByIdentity.get(key);
    if (!row || row.site !== "tvguide.com") continue;
    let changed = false;
    const programmeIntervals = row.programmeIntervals.map((item) => {
      if (programmeAiringKey(item) !== airingKey || item.artworkType === "poster") return item;
      if (item.artworkURL && artwork.artworkType !== "poster") return item;
      changed = true;
      return { ...item, artworkURL: artwork.artworkURL, artworkType: artwork.artworkType };
    });
    if (!changed) continue;
    const updated = { ...row, programmeIntervals };
    if (validateSupplementRow(updated, candidate, window, nowMilliseconds, { allowLegacy: false })) updates.set(key, updated);
  }
  return updates;
}

/** Keep prior exact-airing catalog art when a fresh schedule page omits it. */
export function preserveCachedTvGuideArtwork(row, previousRow, candidate, window, nowMilliseconds = Date.now()) {
  if (candidate?.site !== "tvguide.com" || !row || !previousRow
    || !validateRetainedSupplementRow(previousRow, candidate, window, nowMilliseconds)) return row;
  const previousArtwork = new Map();
  for (const item of previousRow.programmeIntervals) {
    if (!item.artworkURL || !["poster", "backdrop", "still"].includes(item.artworkType)) continue;
    previousArtwork.set(programmeAiringKey(item), { artworkURL: item.artworkURL, artworkType: item.artworkType });
  }
  let changed = false;
  const programmeIntervals = row.programmeIntervals.map((item) => {
    if (item.artworkType === "poster") return item;
    const prior = previousArtwork.get(programmeAiringKey(item));
    if (!prior || item.artworkURL && prior.artworkType !== "poster") return item;
    changed = true;
    return { ...item, artworkURL: prior.artworkURL, artworkType: prior.artworkType };
  });
  return changed ? { ...row, programmeIntervals } : row;
}

function validEmptyProgrammeAttempt(entry, candidate, window, nowMilliseconds) {
  if (bulkRequestCount(candidate.site) === 0 || !entry || entry.outcome !== "empty_success" || entry.negativeCode !== "programme_window_empty"
    || entry.failureCount !== 0 || entry.upstreamCommit !== UPSTREAM_COMMIT
    || entry.candidateFingerprint !== candidateFingerprint(candidate)
    || entry.targetWindowUTC?.start !== window.startUTC || entry.targetWindowUTC?.end !== window.endUTC
    || !HASH.test(entry.sourceRevision ?? "") || entry.requestCount !== bulkRequestCount(candidate.site)
    || !Array.isArray(entry.responseStatusCodes) || entry.responseStatusCodes.length !== entry.requestCount
    || entry.responseStatusCodes.some((status) => status !== 200)) return false;
  const lastAttemptAt = parseISODate(entry.lastAttemptAtUTC), nextAllowedAt = parseISODate(entry.nextAllowedAtUTC);
  return Number.isFinite(lastAttemptAt) && lastAttemptAt >= window.startMilliseconds
    && lastAttemptAt < window.endMilliseconds && lastAttemptAt <= nowMilliseconds + 60_000
    && Number.isFinite(nextAllowedAt) && nextAllowedAt - lastAttemptAt === SUCCESS_COOLDOWN_MS;
}

export function candidateCooldownFor(entry, candidate, window, nowMilliseconds,
  { rollingWindow = false, cachedRow = null } = {}) {
  if (!entry || !Number.isSafeInteger(entry.failureCount) || entry.failureCount < 0 || entry.failureCount > 16) return null;
  if (entry.outcome === "empty_success" && !validEmptyProgrammeAttempt(entry, candidate, window, nowMilliseconds)) return null;
  // A prior successful fetch cannot postpone renewal past its proved window.
  // Provider failures and exact-window empty evidence retain their backoff.
  if (rollingWindow && entry.failureCount === 0 && entry.outcome !== "empty_success"
    && !(parseISODate(cachedRow?.windowEndUTC) >= nowMilliseconds + SUCCESS_COOLDOWN_MS)) return null;
  const lastAttemptAt = parseISODate(entry.lastAttemptAtUTC), nextAllowedAt = parseISODate(entry.nextAllowedAtUTC);
  if (!Number.isFinite(lastAttemptAt) || !Number.isFinite(nextAllowedAt) || lastAttemptAt > nowMilliseconds
    || nextAllowedAt < lastAttemptAt || nextAllowedAt <= nowMilliseconds) return null;
  return { kind: entry.outcome === "empty_success" ? "empty_success" : "failure", nextAllowedAt };
}

// Before series artwork admission, successful Pluto rows lacked the image
// projection. Revisit them once under the usual limits. Keep the old row
// available on failure and never bypass negative or failure cooldowns.
export function needsSeriesProjection(row, attempt, cache, options) {
  return options.rollingWindow === true && !options.cacheOnly && cache?.seriesProjectionVersion !== 1
    && row?.site === "pluto.tv" && !row.programmeIntervals.some(item => item.artworkURL)
    && (!attempt || (attempt.failureCount === 0 && attempt.outcome !== "empty_success"));
}

export function canReuseFreshSupplementRow(row, nowMilliseconds, { rollingWindow = false } = {}) {
  return isFreshCacheRow(row, nowMilliseconds)
    && (!rollingWindow || parseISODate(row?.windowEndUTC) >= nowMilliseconds + SUCCESS_COOLDOWN_MS);
}

export function cacheAttempt(attempts, candidate, nowMilliseconds, succeeded, emptyEvidence = null) {
  const key = identityKey(candidate), previous = attempts[key];
  const failureCount = succeeded ? 0 : Math.min(16, (previous?.failureCount ?? 0) + 1);
  const cooldown = succeeded ? SUCCESS_COOLDOWN_MS
    : Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * (2 ** Math.max(0, failureCount - 1)));
  const entry = {
    failureCount, lastAttemptAtUTC: new Date(nowMilliseconds).toISOString(),
    nextAllowedAtUTC: new Date(nowMilliseconds + cooldown).toISOString()
  };
  if (emptyEvidence) {
    if (bulkRequestCount(candidate.site) === 0 || !succeeded || !emptyEvidence.window || !HASH.test(emptyEvidence.sourceRevision ?? "")
      || emptyEvidence.requestCount !== bulkRequestCount(candidate.site)
      || !Array.isArray(emptyEvidence.responseStatusCodes)
      || emptyEvidence.responseStatusCodes.length !== emptyEvidence.requestCount
      || emptyEvidence.responseStatusCodes.some((status) => status !== 200)) throw new Error("supplement_empty_attempt_evidence_invalid");
    Object.assign(entry, { outcome: "empty_success", negativeCode: "programme_window_empty",
      upstreamCommit: UPSTREAM_COMMIT, candidateFingerprint: candidateFingerprint(candidate),
      targetWindowUTC: { start: emptyEvidence.window.startUTC, end: emptyEvidence.window.endUTC },
      sourceRevision: emptyEvidence.sourceRevision, requestCount: emptyEvidence.requestCount,
      responseStatusCodes: [...emptyEvidence.responseStatusCodes] });
    if (!validEmptyProgrammeAttempt(entry, candidate, emptyEvidence.window, nowMilliseconds)) {
      throw new Error("supplement_empty_attempt_evidence_invalid");
    }
  }
  attempts[key] = entry;
}

function compareCandidate(left, right) {
  const leftOrder = left.externalIdentity
    ? `0\u001f${left.externalIdentity.channelID}\u001f${left.externalIdentity.feedID}`
    : `1\u001f${left.sourceLocalIdentity.provider}\u001f${left.sourceLocalIdentity.market}\u001f${left.sourceLocalIdentity.siteID}`;
  const rightOrder = right.externalIdentity
    ? `0\u001f${right.externalIdentity.channelID}\u001f${right.externalIdentity.feedID}`
    : `1\u001f${right.sourceLocalIdentity.provider}\u001f${right.sourceLocalIdentity.market}\u001f${right.sourceLocalIdentity.siteID}`;
  return leftOrder.localeCompare(rightOrder)
    || left.sourcePriority - right.sourcePriority || left.site.localeCompare(right.site)
    || left.xmltvChannelID.localeCompare(right.xmltvChannelID);
}

/** Fairly fills each exact public pool before processing the remaining roster. */
export function selectSupplementCandidates(candidates = ALL_CANDIDATES, {
  targetCoveragePerPool = PRIORITY_POOL_QUOTA, totalLimit = MAX_CANDIDATES, seedRows = []
} = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0 || candidates.length > MAX_CANDIDATES
    || !Number.isSafeInteger(targetCoveragePerPool) || targetCoveragePerPool < 1
    || !Number.isSafeInteger(totalLimit) || totalLimit < candidates.length) throw new Error("supplement_selection_budget_invalid");
  const ordered = [...candidates].sort(compareCandidate);
  const byIdentity = new Map(ordered.map((row) => [identityKey(row), row]));
  if (byIdentity.size !== ordered.length) throw new Error("supplement_candidate_identity_duplicate");
  const pools = ["english", "chinese", "sports", "movies"];
  const queues = new Map(pools.map((pool) => [pool, ordered.filter((row) => candidatePools(row).includes(pool))]));
  const selected = new Map(), coverage = Object.fromEntries(pools.map((pool) => [pool, 0]));
  const add = (row) => {
    const key = identityKey(row);
    if (selected.has(key) || selected.size >= totalLimit) return false;
    selected.set(key, row);
    for (const pool of candidatePools(row)) if (coverage[pool] < targetCoveragePerPool) coverage[pool] += 1;
    return true;
  };
  for (const seed of seedRows) {
    const approved = byIdentity.get(identityKey(seed));
    if (!approved || approved.siteID !== seed.siteID || approved.sourceID !== seed.sourceID) throw new Error("supplement_seed_not_approved");
    add(approved);
  }
  let advanced = true;
  while (selected.size < totalLimit && advanced && Object.values(coverage).some((count) => count < targetCoveragePerPool)) {
    advanced = false;
    for (const pool of pools) {
      if (coverage[pool] >= targetCoveragePerPool) continue;
      const next = queues.get(pool).find((row) => !selected.has(identityKey(row)));
      if (next && add(next)) advanced = true;
      if (selected.size >= totalLimit) break;
    }
  }
  advanced = true;
  while (selected.size < totalLimit && advanced) {
    advanced = false;
    for (const pool of pools) {
      const next = queues.get(pool).find((row) => !selected.has(identityKey(row)));
      if (next && add(next)) advanced = true;
      if (selected.size >= totalLimit) break;
    }
  }
  // Unclassified public rows still participate; never invent English/Movie membership.
  for (const row of ordered) add(row);
  if (selected.size !== candidates.length) throw new Error("supplement_candidate_pool_unselected");
  const membership = Object.fromEntries(pools.map((pool) => [pool,
    [...selected.values()].filter((row) => candidatePools(row).includes(pool)).length]));
  return { candidates: [...selected.values()], targetCoverageCounts: coverage,
    actualPoolMembershipCounts: membership, eligibleCounts: Object.fromEntries(pools.map((pool) => [pool, queues.get(pool).length])) };
}

/** Stable oldest-attempt rotation survives cache expiry and UTC-day changes. */
export function orderSupplementGroupsForCollection(groups, attemptsByIdentity, protectedCandidateKeys = new Set()) {
  const oldest = (group) => Math.min(...(group.kind === "channel" ? [group.candidate] : group.candidates)
    .map(candidate => parseISODate(attemptsByIdentity[identityKey(candidate)]?.lastAttemptAtUTC))
    .map(value => Number.isFinite(value) ? value : -Infinity));
  return groups.map((group, index) => ({ group, index })).sort((left, right) => {
    // Finish shared feeds before a saturated per-channel host can stop the queue.
    const leftBulk = left.group.kind !== "channel", rightBulk = right.group.kind !== "channel";
    if (leftBulk !== rightBulk) return leftBulk ? -1 : 1;
    const protectedGroup = group => group.kind === "channel"
      && protectedCandidateKeys.has(group.candidate.xmltvChannelID);
    const leftProtected = protectedGroup(left.group), rightProtected = protectedGroup(right.group);
    if (leftProtected !== rightProtected) return leftProtected ? -1 : 1;
    const a = oldest(left.group), b = oldest(right.group);
    return a === b ? left.index - right.index : a < b ? -1 : 1;
  }).map(({ group }) => group);
}

function validInterval(item, window) {
  const allowedFields = new Set(["startMilliseconds", "endMilliseconds", "title", "language", "description", "artworkURL", "artworkType"]);
  return item && Object.keys(item).every((key) => allowedFields.has(key))
    && typeof item.title === "string" && item.title.trim().length > 0 && item.title.length <= 256
    && item.title === item.title.trim() && !/[\u0000-\u001F\u007F-\u009F]/u.test(item.title)
    && Number.isSafeInteger(item.startMilliseconds) && Number.isSafeInteger(item.endMilliseconds)
    && item.startMilliseconds < item.endMilliseconds && item.endMilliseconds - item.startMilliseconds <= DAY_MS
    && item.endMilliseconds > window.startMilliseconds && item.startMilliseconds < window.endMilliseconds
    && typeof item.language === "string" && item.language.length <= 16
    && (item.language === "" || (item.language === item.language.trim() && !/[\u0000-\u001F\u007F-\u009F]/u.test(item.language)))
    && (item.description === undefined || (typeof item.description === "string" && item.description.length > 0
      && boundedProgrammeDescription(item.description) === item.description))
    && (item.artworkURL === undefined || normalizeProgrammeArtworkURL(item.artworkURL) === item.artworkURL)
    && (item.artworkType === undefined || (item.artworkURL !== undefined
      && ["poster", "backdrop", "still"].includes(item.artworkType)));
}

function sanitizePublicText(value, maximum = 256) {
  if (typeof value !== "string" || value.length > maximum) return "";
  return value.normalize("NFC").replace(/[\u0000-\u001F\u007F-\u009F]/gu, " ")
    .replace(/\s+/gu, " ").trim().slice(0, maximum);
}

function normalizeCachedRow(row) {
  if (!row || !Array.isArray(row.displayNames) || !Array.isArray(row.programmeIntervals)) return null;
  const displayNames = row.displayNames.map((name) => sanitizePublicText(name)).filter(Boolean).slice(0, 3);
  const programmeIntervals = row.programmeIntervals.map((item) => {
    if (!item || typeof item.title !== "string" || typeof item.language !== "string") return null;
    return { ...item, title: sanitizePublicText(item.title), language: sanitizePublicText(item.language, 16) };
  }).filter((item) => item?.title);
  return { ...row, ...(row.sourceLocalIdentity && row.upstreamXMLTVID === undefined
    ? { upstreamXMLTVID: "" } : {}), displayNames, programmeIntervals };
}

export function validateSupplementRow(row, candidate, window, nowMilliseconds, { allowLegacy = true } = {}) {
  if (!row || row.schemaVersion !== 1 || row.sourceID !== candidate.sourceID
    || row.sourceSite !== candidate.site || row.site !== candidate.site || row.siteID !== candidate.siteID
    || row.xmltvChannelID !== candidate.xmltvChannelID
    || JSON.stringify(row.externalIdentity ?? null) !== JSON.stringify(candidate.externalIdentity ?? null)
    || JSON.stringify(row.sourceLocalIdentity ?? null) !== JSON.stringify(candidate.sourceLocalIdentity ?? null)
    || JSON.stringify(row.languageCodes) !== JSON.stringify(candidate.languageCodes)
    || JSON.stringify(row.categoryIDs) !== JSON.stringify(candidate.categoryIDs)
    || !HASH.test(row.sourceRevision ?? "") || row.windowStartUTC !== window.startUTC || row.windowEndUTC !== window.endUTC) return false;
  const collectedAt = parseISODate(row.collectedAtUTC);
  if (!Number.isFinite(collectedAt) || collectedAt > nowMilliseconds + 60_000
    || nowMilliseconds - collectedAt > CACHE_TTL_MS) return false;
  if (!Array.isArray(row.displayNames) || row.displayNames.length === 0 || row.displayNames.length > 3
    || row.displayNames.some((name) => typeof name !== "string" || !name.trim() || name !== name.trim()
      || name.length > 256 || /[\u0000-\u001F\u007F-\u009F]/u.test(name))
    || !Array.isArray(row.displayNameLanguages) || row.displayNameLanguages.length > 3
    || row.displayNameLanguages.some((language) => typeof language !== "string" || language.length > 16)
    || !Array.isArray(row.programmeIntervals) || row.programmeIntervals.length === 0
    || row.programmeIntervals.length > MAX_PROGRAMMES_PER_CHANNEL
    || !row.programmeIntervals.every((item) => validInterval(item, window))) return false;
  const expectedPools = candidatePools(candidate);
  const legacyRow = allowLegacy && ["tv.cctv.com", "pluto.tv"].includes(candidate.site)
    && validateLegacyCacheRow(row, candidate, window, nowMilliseconds);
  if (JSON.stringify(row.priorityPools) !== JSON.stringify(expectedPools) && !legacyRow) return false;
  if (!Number.isSafeInteger(row.requestCount) || row.requestCount < 1
    || !Number.isSafeInteger(row.decodedResponseBytes) || row.decodedResponseBytes < 0
    || row.unknownFailedResponseBytesUpperBound !== 0
    || !Array.isArray(row.responseStatusCodes) || row.responseStatusCodes.length !== row.requestCount) return false;
  const maximumRequests = candidate.site === "tvguide.com" ? 6 : 2;
  const maximumBytes = ["i.mjh.nz", "sky.co.nz", "tvguide.com"].includes(candidate.site)
    ? MAX_BULK_ATTRIBUTED_BYTES : PILOT_LIMITS.maxResponseBytes * maximumRequests;
  if (row.requestCount > maximumRequests || row.decodedResponseBytes > maximumBytes
    || row.responseStatusCodes.some((status) => !Number.isSafeInteger(status) || status !== 200)) return false;
  if (candidate.sourceLocalIdentity && (row.requestCount !== 1 || row.responseIdentityMatched !== true
    || row.externalIdentity !== undefined || row.sourceLocalIdentity?.provider !== "pluto.tv"
    || row.sourceLocalIdentity?.market !== candidate.sourceLocalIdentity.market || row.sourceLocalIdentity?.siteID !== candidate.siteID)) return false;
  if (!candidate.sourceLocalIdentity && row.responseIdentityMatched !== undefined) return false;
  return true;
}

/** A reused row keeps the exact window and observation time proved by its response. */
export function validateRetainedSupplementRow(row, candidate, window, nowMilliseconds) {
  const startMilliseconds = parseISODate(row?.windowStartUTC), endMilliseconds = parseISODate(row?.windowEndUTC);
  if (!Number.isSafeInteger(startMilliseconds) || !Number.isSafeInteger(endMilliseconds)
    || endMilliseconds - startMilliseconds !== DAY_MS || endMilliseconds <= nowMilliseconds
    || endMilliseconds <= window.startMilliseconds || startMilliseconds >= window.endMilliseconds) return false;
  const originalWindow = { startMilliseconds, endMilliseconds,
    startUTC: row.windowStartUTC, endUTC: row.windowEndUTC };
  return validateSupplementRow(row, candidate, originalWindow, nowMilliseconds)
    && row.programmeIntervals.some(item => item.endMilliseconds > nowMilliseconds
      && item.endMilliseconds > window.startMilliseconds && item.startMilliseconds < window.endMilliseconds);
}

/** Apply the wall-clock fence again after collection, which can span UTC midnight. */
export function publishableSupplementRows(rows, candidates, window, nowMilliseconds) {
  const allowed = new Map(candidates.map(candidate => [identityKey(candidate), candidate]));
  return rows.filter(row => {
    let key;
    try { key = identityKey(row); } catch { return false; }
    const candidate = allowed.get(key);
    return candidate && validateRetainedSupplementRow(row, candidate, window, nowMilliseconds);
  });
}

/** Merge only independently validated responses collected in this same frozen window. */
export function mergeCollectedSupplementRows(first, second, candidate, window, nowMilliseconds) {
  if (!validateSupplementRow(first, candidate, window, nowMilliseconds, { allowLegacy: false })
    || !validateSupplementRow(second, candidate, window, nowMilliseconds, { allowLegacy: false })) {
    throw new Error("supplement_row_validation_failed");
  }
  const row = { ...first,
    sourceRevision: sha256([first.sourceRevision, second.sourceRevision].join("\n")),
    collectedAtUTC: parseISODate(first.collectedAtUTC) <= parseISODate(second.collectedAtUTC)
      ? first.collectedAtUTC : second.collectedAtUTC,
    programmeIntervals: normalizeIntervals([...first.programmeIntervals, ...second.programmeIntervals], window),
    requestCount: first.requestCount + second.requestCount,
    decodedResponseBytes: first.decodedResponseBytes + second.decodedResponseBytes,
    responseStatusCodes: [...first.responseStatusCodes, ...second.responseStatusCodes] };
  if (!validateSupplementRow(row, candidate, window, nowMilliseconds, { allowLegacy: false })) {
    throw new Error("supplement_row_validation_failed");
  }
  return row;
}

export function loadSupplementCache(cacheFile, window, nowMilliseconds, candidates = ALL_CANDIDATES,
  { allowRetainedWindows = false } = {}) {
  if (!existsSync(cacheFile)) return null;
  try {
    const state = readJson(cacheFile, MAX_CACHE_BYTES);
    if (state.schemaVersion !== 1 || ![2, 4, COLLECTOR_VERSION].includes(state.collectorVersion)
      || state.upstreamCommit !== UPSTREAM_COMMIT || !HASH.test(state.metadataDigest ?? "")
      || !Array.isArray(state.rows) || state.rows.length > MAX_CANDIDATES
      || !state.attemptsByIdentity || typeof state.attemptsByIdentity !== "object") return null;
    const allowed = new Map(candidates.map((row) => [identityKey(row), row]));
    const rows = [];
    for (const original of state.rows) {
      const row = normalizeCachedRow(original);
      if (!row) continue;
      let key;
      try { key = identityKey(row); } catch { continue; }
      const candidate = allowed.get(key);
      if (candidate && (allowRetainedWindows
        ? validateRetainedSupplementRow(row, candidate, window, nowMilliseconds)
        : validateSupplementRow(row, candidate, window, nowMilliseconds))) rows.push(row);
    }
    const attemptsByIdentity = {};
    for (const [key, entry] of Object.entries(state.attemptsByIdentity)) {
      const candidate = allowed.get(key);
      if (!candidate || !entry || !Number.isSafeInteger(entry.failureCount) || entry.failureCount < 0 || entry.failureCount > 16) continue;
      if (entry.outcome === "empty_success") {
        if (validEmptyProgrammeAttempt(entry, candidate, window, nowMilliseconds)) {
          attemptsByIdentity[key] = { ...entry }; continue;
        }
        // Keep scheduling age across days, but never carry a previous day's
        // empty-programme conclusion or its cooldown into a new window.
        const attempted = parseISODate(entry.lastAttemptAtUTC);
        if (Number.isFinite(attempted) && attempted <= nowMilliseconds) {
          attemptsByIdentity[key] = { failureCount: 0, lastAttemptAtUTC: entry.lastAttemptAtUTC,
            nextAllowedAtUTC: entry.lastAttemptAtUTC };
        }
        continue;
      }
      const lastAttemptAt = parseISODate(entry.lastAttemptAtUTC), nextAllowedAt = parseISODate(entry.nextAllowedAtUTC);
      if (Number.isFinite(lastAttemptAt) && Number.isFinite(nextAllowedAt) && lastAttemptAt <= nowMilliseconds && nextAllowedAt >= lastAttemptAt) {
        attemptsByIdentity[key] = { failureCount: entry.failureCount, lastAttemptAtUTC: entry.lastAttemptAtUTC, nextAllowedAtUTC: entry.nextAllowedAtUTC };
      }
    }
    return { ...state, rows, attemptsByIdentity };
  } catch { return null; }
}

export function mergeSupplementCaches(primary, seed) {
  if (!seed) return primary;
  if (!primary) return seed;
  const rows = new Map(primary.rows.map(row => [identityKey(row), row]));
  for (const row of seed.rows) {
    const key = identityKey(row), old = rows.get(key);
    if (!old || parseISODate(row.collectedAtUTC) > parseISODate(old.collectedAtUTC)) rows.set(key, row);
  }
  const attemptsByIdentity = { ...primary.attemptsByIdentity };
  for (const [key, attempt] of Object.entries(seed.attemptsByIdentity)) {
    const old = attemptsByIdentity[key];
    if (!old || parseISODate(attempt.lastAttemptAtUTC) > parseISODate(old.lastAttemptAtUTC)) attemptsByIdentity[key] = attempt;
  }
  const hostCooldowns = { ...primary.hostCooldowns };
  for (const [site, until] of Object.entries(seed.hostCooldowns ?? {})) {
    if (!hostCooldowns[site] || parseISODate(until) > parseISODate(hostCooldowns[site])) hostCooldowns[site] = until;
  }
  return { ...primary, rows: [...rows.values()], attemptsByIdentity, hostCooldowns };
}

function staticChannel(EPGGrabber, upstreamRoot, candidate, cache) {
  if (!APPROVED_ADAPTERS[candidate.site]?.channelPaths.includes(candidate.channelPath)) throw new Error("supplement_adapter_not_approved");
  let parsed = cache.get(candidate.channelPath);
  if (!parsed) {
    parsed = EPGGrabber.parseChannelsXML(readFileSync(join(upstreamRoot, candidate.channelPath), "utf8"));
    cache.set(candidate.channelPath, parsed);
  }
  const matches = parsed.filter((channel) => channel.site === candidate.site
    && channel.site_id === candidate.siteID
    && (candidate.sourceLocalIdentity
      ? channel.xmltv_id === "" && candidate.upstreamXMLTVID === ""
        && candidate.sourceLocalIdentity.provider === channel.site
        && candidate.channelPath === `sites/pluto.tv/pluto.tv_${candidate.sourceLocalIdentity.market}.channels.xml`
        && candidate.sourceLocalIdentity.siteID === channel.site_id
      : channel.xmltv_id === candidate.xmltvChannelID));
  if (matches.length !== 1) throw new Error("supplement_channel_crosswalk_invalid");
  return matches[0];
}

function createStageRow(candidate, channel, intervals, window, nowMilliseconds, metrics) {
  const displayName = sanitizePublicText(String(channel?.name ?? "")) || candidate.xmltvChannelID;
  const safeIntervals = intervals.map((item) => {
    const interval = { startMilliseconds: item.startMilliseconds, endMilliseconds: item.endMilliseconds,
      title: sanitizePublicText(item.title), language: sanitizePublicText(item.language ?? "", 16) };
    const description = boundedProgrammeDescription(item.description);
    const artworkURL = normalizeProgrammeArtworkURL(item.artworkURL);
    const artworkType = ["poster", "backdrop", "still"].includes(item.artworkType) ? item.artworkType : undefined;
    if (description) interval.description = description;
    if (artworkURL) {
      interval.artworkURL = artworkURL;
      if (artworkType) interval.artworkType = artworkType;
    }
    return interval;
  }).filter((item) => item.title);
  return {
    schemaVersion: 1, sourceID: candidate.sourceID, sourceSite: candidate.site,
    site: candidate.site, siteID: candidate.siteID, sourceRevision: metrics.sourceRevision,
    xmltvChannelID: candidate.xmltvChannelID,
    ...(candidate.externalIdentity ? { externalIdentity: candidate.externalIdentity } : {}),
    ...(candidate.sourceLocalIdentity ? { sourceLocalIdentity: candidate.sourceLocalIdentity, upstreamXMLTVID: "" } : {}),
    displayNames: [displayName],
    displayNameLanguages: channel.lang ? [String(channel.lang).slice(0, 16)] : [],
    ...(candidate.sourceLocalIdentity ? { responseIdentityMatched: metrics.responseIdentityMatched === true } : {}),
    languageCodes: [...candidate.languageCodes], categoryIDs: [...candidate.categoryIDs],
    priorityPools: candidatePools(candidate), windowStartUTC: window.startUTC, windowEndUTC: window.endUTC,
    collectedAtUTC: new Date(nowMilliseconds).toISOString(), programmeIntervals: safeIntervals,
    requestCount: metrics.requestCount, decodedResponseBytes: metrics.decodedResponseBytes,
    unknownFailedResponseBytesUpperBound: 0, responseStatusCodes: metrics.responseStatusCodes,
    responseAttribution: metrics.responseAttribution ?? "per-channel"
  };
}

function makeLegacyRow(candidate, channel, programmes, window, budget, nowMilliseconds) {
  const metrics = budget.endChannel();
  const intervals = programmes;
  if (!metrics.sourceRevision || !intervals.length) throw new Error("programme_window_empty");
  const row = createStageRow(candidate, channel, intervals, window, nowMilliseconds, {
    sourceRevision: metrics.sourceRevision, requestCount: metrics.requests,
    decodedResponseBytes: metrics.decodedResponseBytes,
    responseStatusCodes: metrics.responseStatusCodes
  });
  if (!validateSupplementRow(row, candidate, window, nowMilliseconds, { allowLegacy: true })) throw new Error("supplement_row_validation_failed");
  return row;
}

function createBulkTransport() {
  const iMkhPathCount = APPROVED_ADAPTERS["i.mjh.nz"].sitePaths.length;
  return makeIptvOrgRawTransport({ limits: {
    maxTotalRequests: iMkhPathCount + 2 + 6,
    maxRequestsPerHost: {
      "raw.githubusercontent.com": Math.max(1, iMkhPathCount),
      "api.skyone.co.nz": 2,
      "backend.tvguide.com": 6
    },
    maxConcurrentRequests: 1, minimumRequestStartSpacingMilliseconds: MIN_REQUEST_START_SPACING_MS,
    requestTimeoutMilliseconds: 15_000, maxDurationMilliseconds: 45 * 60_000,
    maxResponseCompressedBytes: 16 * 1024 * 1024,
    maxResponseDecompressedBytes: 64 * 1024 * 1024,
    maxTotalDecodedBytes: 256 * 1024 * 1024
  } });
}

function createTvGuideArtworkTransport() {
  return makeIptvOrgRawTransport({ limits: {
    maxTotalRequests: TVGUIDE_ARTWORK_LIMITS.maxRequests,
    maxRequestsPerHost: { "backend.tvguide.com": TVGUIDE_ARTWORK_LIMITS.maxRequests },
    maxConcurrentRequests: TVGUIDE_ARTWORK_LIMITS.maxConcurrentRequests,
    minimumRequestStartSpacingMilliseconds: TVGUIDE_ARTWORK_LIMITS.minimumRequestStartSpacingMilliseconds,
    requestTimeoutMilliseconds: TVGUIDE_ARTWORK_LIMITS.requestTimeoutMilliseconds,
    maxDurationMilliseconds: TVGUIDE_ARTWORK_LIMITS.maxDurationMilliseconds,
    maxResponseCompressedBytes: TVGUIDE_ARTWORK_LIMITS.maxResponseCompressedBytes,
    maxResponseDecompressedBytes: TVGUIDE_ARTWORK_LIMITS.maxResponseDecompressedBytes,
    maxTotalDecodedBytes: TVGUIDE_ARTWORK_LIMITS.maxTotalDecodedBytes
  } });
}

export function mergeSkyNZUTCDayResponses(configParser, responseBodies, channels, targetDay, candidates, options = {}) {
  if (!Array.isArray(responseBodies) || responseBodies.length !== 2) throw new Error("sky_local_days_incomplete");
  const window = options.targetWindow ?? utcWindow(Number(targetDay.valueOf()));
  const merged = new Map(candidates.map((candidate) => [candidate.xmltvChannelID, []]));
  for (const body of responseBodies) {
    // Provider request dates differ; both responses belong to one target UTC day.
    const parsed = parseSkyNZResponse(configParser, body, channels, targetDay, candidates, options);
    for (const [xmltvID, intervals] of parsed) merged.get(xmltvID)?.push(...intervals);
  }
  for (const [xmltvID, intervals] of merged) merged.set(xmltvID, normalizeIntervals(intervals, window));
  return merged;
}

/** Run the pinned adapter for exactly one candidate through the production request fence. */
export async function collectSelectedSingle({ candidate, channel, grabber, upstreamRequire, upstreamRoot,
  budget, window, nowMilliseconds = Date.now(), rollingWindow = false, providerDay = null }) {
  let approved;
  try { approved = ALL_CANDIDATES.find((row) => identityKey(row) === identityKey(candidate)); }
  catch { throw new Error("supplement_candidate_not_pinned"); }
  if (!approved || JSON.stringify(approved) !== JSON.stringify(candidate)
    || !channel || channel.site !== candidate.site || channel.site_id !== candidate.siteID
    || (candidate.sourceLocalIdentity
      ? channel.xmltv_id !== ""
        || candidate.upstreamXMLTVID !== "" || candidate.sourceLocalIdentity.provider !== channel.site
        || !SOURCE_LOCAL_MARKETS.includes(candidate.sourceLocalIdentity.market) || candidate.sourceLocalIdentity.siteID !== channel.site_id
      : channel.xmltv_id !== candidate.xmltvChannelID)
    || !grabber || typeof grabber.grab !== "function" || !upstreamRequire || !upstreamRoot
    || !budget || typeof budget.beginChannel !== "function" || !window
    || providerDay !== null && (!rollingWindow || candidate.site !== "tv.cctv.com" || ![0, 1].includes(providerDay))) {
    throw new Error("supplement_candidate_not_pinned");
  }
  const adapter = (await import("./preset.mjs")).APPROVED_ADAPTERS[candidate.site];
  if (!adapter) throw new Error("supplement_adapter_not_approved");
  const siteConfig = { ...upstreamRequire(join(upstreamRoot, adapter.configPath)), days: 1 };
  if (rollingWindow && candidate.site === "pluto.tv") {
    // EPGGrabber normalizes its date to UTC midnight before invoking the
    // adapter. Freeze the existing exact-channel endpoint to the actual
    // requested interval so the host timezone cannot truncate tomorrow's data.
    siteConfig.url = () => `https://api.pluto.tv/v2/channels/${candidate.siteID}`
      + `?start=${encodeURIComponent(window.startUTC)}&stop=${encodeURIComponent(window.endUTC)}`;
  }
  let adapterError = null;
  budget.beginChannel(candidate);
  try {
    const originalXMLTVID = channel.xmltv_id;
    if (candidate.sourceLocalIdentity) channel.xmltv_id = candidate.siteID;
    let programmes;
    try {
      const start = rollingWindow && candidate.site === "tv.cctv.com"
        ? providerCalendarDayStarts(window.startMilliseconds, "Asia/Shanghai")[providerDay ?? 0] : window.startMilliseconds;
      programmes = await grabber.grab(channel, new Date(start), siteConfig, (_context, failure) => {
        if (failure) adapterError = errorCode(failure);
      });
    } finally {
      if (candidate.sourceLocalIdentity) channel.xmltv_id = originalXMLTVID;
    }
    if (adapterError) throw new Error(adapterError);
    if (!Array.isArray(programmes) || programmes.length > 10_000) throw new Error("supplement_programme_count_limit");
    const expectedAdapterID = candidate.sourceLocalIdentity ? candidate.siteID : candidate.xmltvChannelID;
    const accepted = [];
    for (const programme of programmes) {
      if (programme.channel !== expectedAdapterID) continue;
      const title = Array.isArray(programme.titles)
        ? programme.titles.find((item) => typeof item?.value === "string" && item.value.trim()) : null;
      const startMilliseconds = Number(programme.start), endMilliseconds = Number(programme.stop);
      if (!title || !Number.isSafeInteger(startMilliseconds) || !Number.isSafeInteger(endMilliseconds)
        || startMilliseconds >= endMilliseconds || endMilliseconds - startMilliseconds > DAY_MS
        || endMilliseconds <= window.startMilliseconds || startMilliseconds >= window.endMilliseconds) continue;
      const interval = { startMilliseconds, endMilliseconds, title: title.value.trim().normalize("NFC"),
        language: typeof title.lang === "string" ? title.lang.slice(0, 16) : "" };
      const description = programmeDescription(programme, interval.language);
      const artworkURL = programmeArtworkURL(programme, candidate.site === "pluto.tv"
        ? { plutoSeriesOnly: true } : { includeProgrammeIcons: true });
      if (description) interval.description = description;
      if (artworkURL) interval.artworkURL = artworkURL;
      accepted.push(interval);
    }
    const metrics = budget.endChannel();
    if (!metrics.sourceRevision || !accepted.length
      || candidate.sourceLocalIdentity && (metrics.requests !== 1 || metrics.responseIdentityMatched !== true)) {
      throw new Error(candidate.sourceLocalIdentity ? "source_local_response_identity_unconfirmed" : "programme_window_empty");
    }
    const intervals = normalizeIntervals(accepted, window);
    const row = createStageRow(candidate, channel, intervals, window, nowMilliseconds, {
      sourceRevision: metrics.sourceRevision, requestCount: metrics.requests,
      decodedResponseBytes: metrics.decodedResponseBytes, responseStatusCodes: metrics.responseStatusCodes
        .map((status) => status), responseIdentityMatched: metrics.responseIdentityMatched
    });
    if (!validateSupplementRow(row, candidate, window, nowMilliseconds, { allowLegacy: false })) {
      throw new Error("supplement_row_validation_failed");
    }
    return { row, programmeCount: intervals.length, metrics };
  } catch (failure) {
    if (budget.active) {
      try { budget.endChannel(); } catch { /* keep the adapter error */ }
    }
    throw failure;
  }
}

async function runSourceLocalProbe(options, upstreamRoot) {
  const candidate = SOURCE_LOCAL_CANDIDATES.find((row) => row.xmltvChannelID === options.sourceLocalXMLTVChannelID);
  if (!candidate) throw new Error("source_local_probe_candidate_not_pinned");
  const startedAt = Date.now(), window = utcWindow(startedAt);
  const upstreamRequire = createRequire(join(upstreamRoot, "package.json"));
  const legacyPreset = await import("./preset.mjs");
  const limits = {
    ...PILOT_LIMITS, maxChannels: 1, maxTotalRequests: 1, maxRequestsPerHost: 1,
    maxRequestsPerChannel: 1, maxApprovedHosts: 1, maxConcurrentRequests: 1,
    minimumRequestStartSpacingMilliseconds: 0, maxRedirects: 0,
    requestTimeoutMilliseconds: 10_000, maxDurationMilliseconds: 30_000,
    maxResponseBytes: 1_000_000, maxTotalDecodedBytes: 1_000_000
  };
  const budget = new RequestBudget({ adapters: { "pluto.tv": legacyPreset.APPROVED_ADAPTERS["pluto.tv"] }, limits });
  try {
    const { EPGGrabber } = upstreamRequire("epg-grabber");
    const dayjs = upstreamRequire("dayjs");
    dayjs.extend(upstreamRequire("dayjs/plugin/utc"));
    const channel = staticChannel(EPGGrabber, upstreamRoot, candidate, new Map());
    const grabber = new EPGGrabber({ days: 1, delay: 0, maxConnections: 1,
      request: { timeout: limits.requestTimeoutMilliseconds, maxContentLength: limits.maxResponseBytes,
        maxBodyLength: 0, maxRedirects: 0, withCredentials: false, proxy: false, cache: false,
        responseType: "arraybuffer" }
    });
    grabber.client.instance.interceptors.request.use((config) => budget.requestPolicy(config));
    grabber.client.instance.interceptors.response.use((response) => {
      budget.recordResponse(response.status, response.data, response.config); return response;
    }, (error) => { budget.recordNetworkError(error); throw error; });
    const collected = await collectSelectedSingle({ candidate, channel, grabber, upstreamRequire,
      upstreamRoot, budget, window, nowMilliseconds: Date.now() });
    const stage = {
      schemaVersion: 1, stagingOnly: true, collectionStatus: "success", coverageStatus: "partial",
      candidateTotal: 1, processedCount: 1, productionManifestWritten: false,
      upstreamRepository: UPSTREAM_REPOSITORY, upstreamCommit: UPSTREAM_COMMIT,
      metadataDigest: metadataDigest(), targetWindowUTC: { start: window.startUTC, end: window.endUTC },
      sourcePriorityAssigned: false, integrationStatus: "awaiting_local_v3_probe_publication",
      scope: { kind: "source-local-probe", xmltvChannelID: candidate.xmltvChannelID }, rows: [collected.row]
    };
    const report = {
      schemaVersion: 1, mode: "source-local-single", stagingOnly: true, collectionStatus: "success",
      productionManifestWritten: false, productionPointerChanged: false, upstreamRepository: UPSTREAM_REPOSITORY,
      upstreamCommit: UPSTREAM_COMMIT, metadataDigest: stage.metadataDigest,
      targetWindowUTC: stage.targetWindowUTC, candidateTotal: 1, processedCount: 1,
      acceptedProgrammes: collected.programmeCount, sourceLocalPresetAudit: SOURCE_LOCAL_PRESET_AUDIT,
      limits: { requests: 1, concurrentRequests: 1, maximumDurationMilliseconds: 30_000,
        requestTimeoutMilliseconds: 10_000, maximumResponseBytes: 1_000_000, redirects: 0,
        m3uRequests: 0, streamRequests: 0 },
      network: { ...budget.snapshot(), responseIdentityMatched: collected.metrics.responseIdentityMatched === true,
        m3uRequests: 0, streamRequests: 0 },
      elapsedMilliseconds: Date.now() - startedAt
    };
    writeJsonAtomic(options.stageFile, stage, MAX_STAGE_BYTES, "stage");
    writeJsonAtomic(options.reportFile, report, MAX_REPORT_BYTES);
    process.stdout.write(JSON.stringify({ ok: true, mode: "source-local-single", candidateTotal: 1,
      processedCount: 1, requests: collected.metrics.requests, decodedResponseBytes: collected.metrics.decodedResponseBytes,
      acceptedProgrammes: collected.programmeCount, responseIdentityMatched: true }) + "\n");
  } catch (failure) {
    const network = budget.snapshot();
    const error = errorCode(failure);
    const report = {
      schemaVersion: 1, mode: "source-local-single", status: "failed", stagingOnly: true,
      collectionStatus: "incomplete", productionPointerChanged: false, upstreamRepository: UPSTREAM_REPOSITORY,
      upstreamCommit: UPSTREAM_COMMIT, metadataDigest: metadataDigest(),
      targetWindowUTC: { start: window.startUTC, end: window.endUTC }, candidateTotal: 1,
      processedCount: network.requestAttempts > 0 ? 1 : 0, sourceLocalPresetAudit: SOURCE_LOCAL_PRESET_AUDIT,
      limits: { requests: 1, concurrentRequests: 1, maximumDurationMilliseconds: 30_000,
        requestTimeoutMilliseconds: 10_000, maximumResponseBytes: 1_000_000, redirects: 0,
        m3uRequests: 0, streamRequests: 0 },
      network: { ...network, m3uRequests: 0, streamRequests: 0 },
      errors: { [error]: 1 }, elapsedMilliseconds: Date.now() - startedAt
    };
    writeJsonAtomic(options.reportFile, report, MAX_REPORT_BYTES);
    const summarized = Object.assign(new Error(error), { sourceLocalProbeReportWritten: true,
      sourceLocalProbeRequestAttempts: network.requestAttempts,
      sourceLocalProbeDecodedBytes: network.decodedResponseBytes });
    throw summarized;
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const startedAt = Date.now(), upstreamRoot = resolve(options.upstreamDir);
  const actualCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: upstreamRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
  }).trim();
  if (actualCommit !== UPSTREAM_COMMIT) throw new Error("supplement_upstream_revision_mismatch");
  if (options.mode === "source-local-single") {
    await runSourceLocalProbe(options, upstreamRoot);
    return;
  }

  const nowMilliseconds = Date.now(), collectedAtUTC = new Date(nowMilliseconds).toISOString();
  const window = supplementWindow(nowMilliseconds, options), metadata = metadataDigest();
  const eligible = options.releasedV3
    ? [...ALL_CANDIDATES.filter(candidate => !candidate.sourceLocalIdentity),
      ...SOURCE_LOCAL_CANDIDATES.filter(candidate => candidate.sourceLocalIdentity.market === "us").slice(0, 16)]
    : ALL_CANDIDATES;
  const selection = selectSupplementCandidates(eligible, {
    seedRows: [], totalLimit: eligible.length
  });
  const candidates = selection.candidates;
  const cacheOptions = { allowRetainedWindows: options.rollingWindow === true };
  const cache = mergeSupplementCaches(loadSupplementCache(options.cacheFile, window, nowMilliseconds, candidates, cacheOptions),
    options.seedCacheFile ? loadSupplementCache(options.seedCacheFile, window, nowMilliseconds, candidates, cacheOptions) : null);
  const rowsByIdentity = new Map((cache?.rows ?? []).map((row) => [identityKey(row), row]));
  const attemptsByIdentity = { ...(cache?.attemptsByIdentity ?? {}) };

  const legacyCandidates = candidates.filter((candidate) => candidate.site === "tv.cctv.com" || candidate.site === "pluto.tv");
  const legacyAdapters = Object.fromEntries(legacyCandidates.length ? Object.entries((await import("./preset.mjs")).APPROVED_ADAPTERS)
    .filter(([site]) => ["tv.cctv.com", "pluto.tv"].includes(site)) : []);
  const legacyBudget = new RequestBudget({ adapters: legacyAdapters,
    limits: { ...PILOT_LIMITS, maxChannels: PILOT_LIMITS.maxChannels + MAX_SOURCE_LOCAL_CANDIDATES } });
  const upstreamRequire = createRequire(join(upstreamRoot, "package.json"));
  const { EPGGrabber } = upstreamRequire("epg-grabber");
  const grabber = new EPGGrabber({
    days: 1, delay: MIN_REQUEST_START_SPACING_MS, maxConnections: 1,
    request: { timeout: PILOT_LIMITS.requestTimeoutMilliseconds, maxContentLength: PILOT_LIMITS.maxResponseBytes,
      maxBodyLength: 0, maxRedirects: 0, withCredentials: false, proxy: false, cache: false, responseType: "arraybuffer" }
  });
  grabber.client.instance.interceptors.request.use((config) => legacyBudget.requestPolicy(config));
  grabber.client.instance.interceptors.response.use((response) => {
    legacyBudget.recordResponse(response.status, response.data, response.config); return response;
  }, (error) => { legacyBudget.recordNetworkError(error); throw error; });

  const dayjs = upstreamRequire("dayjs");
  dayjs.extend(upstreamRequire("dayjs/plugin/utc"));
  const day = dayjs.utc(new Date(window.startMilliseconds));
  const channelsByIdentity = new Map(), channelsByPath = new Map();
  const staticChannels = new Map();
  const errorCounts = new Map(), rowsOut = new Map(), rowStatus = new Map();
  const tvGuideArtworkTargetsByKey = new Map();
  const adjacentCCTVGroups = [];
  const lkgIdentities = new Set(), cachedIdentities = new Set(), cooldownSkipped = new Set();
  const emptyProgrammeResults = new Set(), emptyProgrammeCooldownSkipped = new Set();
  const successFresh = new Set();
  let processedCandidateCount = 0, globalBudgetStop = options.cacheOnly === true;
  const hostCooldowns = Object.fromEntries(Object.entries(cache?.hostCooldowns ?? {}).filter(([site, until]) =>
    APPROVED_ADAPTERS[site] && parseISODate(until) > nowMilliseconds
    && parseISODate(until) <= nowMilliseconds + FAILURE_BACKOFF_MAX_MS));
  const deferredSites = new Set(Object.keys(hostCooldowns));
  const recordError = (code, count = 1) => errorCounts.set(code, (errorCounts.get(code) ?? 0) + count);

  for (const candidate of candidates) {
    const key = identityKey(candidate), cached = rowsByIdentity.get(key);
    const reproject = needsSeriesProjection(cached, attemptsByIdentity[key], cache, options);
    if (cached && !reproject && canReuseFreshSupplementRow(cached, nowMilliseconds, options)) {
      rowsOut.set(key, cached); cachedIdentities.add(key); successFresh.add(key); processedCandidateCount++; rowStatus.set(key, "cached");
      continue;
    }
    const cooldown = candidateCooldownFor(attemptsByIdentity[key], candidate, window, nowMilliseconds,
      { rollingWindow: options.rollingWindow === true, cachedRow: cached });
    if (cooldown && !reproject) {
      cooldownSkipped.add(key); recordError("cooldown_active"); processedCandidateCount++;
      if (cooldown.kind === "empty_success") emptyProgrammeCooldownSkipped.add(key);
      if (cached) { rowsOut.set(key, cached); lkgIdentities.add(key); }
      rowStatus.set(key, cooldown.kind === "empty_success" ? "empty_success_cooldown" : "failure_cooldown");
      continue;
    }
    const adapter = APPROVED_ADAPTERS[candidate.site];
    let channel;
    try { channel = staticChannel(EPGGrabber, upstreamRoot, candidate, staticChannels); }
    catch (error) {
      const code = errorCode(error); recordError(code); cacheAttempt(attemptsByIdentity, candidate, Date.now(), false);
      processedCandidateCount++; rowStatus.set(key, code);
      if (cached) { rowsOut.set(key, cached); lkgIdentities.add(key); }
      continue;
    }
    channelsByIdentity.set(key, channel);
    if (adapter.kind === "bulk-xml") {
      const providerPath = candidate.siteID.split("#", 1)[0];
      const groupKey = `ijmh:${providerPath}`;
      const group = channelsByPath.get(groupKey) ?? { kind: "ijmh", path: providerPath, candidates: [] };
      group.candidates.push(candidate); channelsByPath.set(groupKey, group);
    } else if (adapter.kind === "group-day") {
      const group = channelsByPath.get("sky");
      if (group) group.candidates.push(candidate);
      else channelsByPath.set("sky", { kind: "sky", candidates: [candidate] });
    } else if (adapter.kind === "schedule-pages") {
      const group = channelsByPath.get("tvguide");
      if (group) group.candidates.push(candidate);
      else channelsByPath.set("tvguide", { kind: "tvguide", candidates: [candidate] });
    } else {
      channelsByPath.set(`channel:${key}`, { kind: "channel", candidate, channel, queueIndex: candidates.indexOf(candidate) });
    }
  }

  const groups = [...channelsByPath.values()].sort((left, right) => {
    const index = (group) => group.kind === "channel" ? group.queueIndex
      : Math.min(...group.candidates.map((candidate) => candidates.indexOf(candidate)));
    return index(left) - index(right);
  });
  const bulk = createBulkTransport();
  const freshConfig = (site) => {
    const path = upstreamRequire.resolve(join(upstreamRoot, APPROVED_ADAPTERS[site].configPath));
    delete upstreamRequire.cache[path];
    return upstreamRequire(path);
  };
  const eligibleCandidates = (group) => group.kind === "channel" ? [group.candidate]
    : group.candidates.filter((candidate) => !rowsOut.has(identityKey(candidate)));
  const failGroup = (group, code, now = Date.now()) => {
    if (GLOBAL_BUDGET_FAILURES.has(code)) {
      if (code === "pilot_host_request_limit" && group.kind === "channel") deferredSites.add(group.candidate.site);
      else globalBudgetStop = true;
      recordError(code); return;
    }
    const list = eligibleCandidates(group);
    for (const candidate of list) {
      const key = identityKey(candidate); recordError(code); cacheAttempt(attemptsByIdentity, candidate, now, false);
      processedCandidateCount++; rowStatus.set(key, code);
      const cached = rowsByIdentity.get(key);
      if (cached) { rowsOut.set(key, cached); lkgIdentities.add(key); }
    }
    if (GLOBAL_BUDGET_FAILURES.has(code)) globalBudgetStop = true;
  };
  const acceptRows = (group, parsedByID, metrics) => {
    const list = eligibleCandidates(group), sharedCount = Math.max(1, list.length);
    for (const candidate of list) {
      const key = identityKey(candidate), channel = channelsByIdentity.get(key);
      const intervals = parsedByID.get(candidate.xmltvChannelID) ?? [];
      if (!intervals.length) {
        const attemptedAt = Date.now();
        recordError("programme_window_empty");
        cacheAttempt(attemptsByIdentity, candidate, attemptedAt, true, {
          window, sourceRevision: metrics.sourceRevision, requestCount: metrics.requestCount,
          responseStatusCodes: metrics.responseStatusCodes
        });
        emptyProgrammeResults.add(key); processedCandidateCount++; rowStatus.set(key, "empty_success");
        const cached = rowsByIdentity.get(key);
        if (cached) { rowsOut.set(key, cached); lkgIdentities.add(key); }
        continue;
      }
      const acceptedAt = Date.now();
      let row = createStageRow(candidate, channel, intervals, window, acceptedAt, {
        sourceRevision: metrics.sourceRevision, requestCount: metrics.requestCount,
        decodedResponseBytes: Math.floor(metrics.decodedResponseBytes / sharedCount),
        responseStatusCodes: metrics.responseStatusCodes, responseAttribution: metrics.responseAttribution
      });
      row = preserveCachedTvGuideArtwork(row, rowsByIdentity.get(key), candidate, window, acceptedAt);
      if (!validateSupplementRow(row, candidate, window, Date.now(), { allowLegacy: false })) {
        recordError("supplement_row_validation_failed"); cacheAttempt(attemptsByIdentity, candidate, Date.now(), false);
        processedCandidateCount++; rowStatus.set(key, "supplement_row_validation_failed");
        const cached = rowsByIdentity.get(key);
        if (cached) { rowsOut.set(key, cached); lkgIdentities.add(key); }
        continue;
      }
      rowsByIdentity.set(key, row); rowsOut.set(key, row); cacheAttempt(attemptsByIdentity, candidate, Date.now(), true);
      successFresh.add(key); processedCandidateCount++; rowStatus.set(key, "network");
    }
  };

  async function collectPerChannel(group, providerDay = null) {
    const candidate = group.candidate, key = identityKey(candidate);
    try {
      const { row } = await collectSelectedSingle({ candidate, channel: group.channel, grabber,
        upstreamRequire, upstreamRoot, budget: legacyBudget, window, nowMilliseconds: Date.now(),
        rollingWindow: options.rollingWindow === true, providerDay });
      const accepted = providerDay === 1
        ? mergeCollectedSupplementRows(rowsOut.get(key), row, candidate, window, Date.now()) : row;
      rowsByIdentity.set(key, accepted); rowsOut.set(key, accepted);
      cacheAttempt(attemptsByIdentity, candidate, Date.now(), true);
      successFresh.add(key);
      if (providerDay === 0) adjacentCCTVGroups.push(group);
      if (providerDay !== 1) processedCandidateCount++;
      rowStatus.set(key, "network");
    } catch (failure) {
      const code = errorCode(failure);
      if (providerDay === 1) {
        // The optional adjacent date cannot erase a successful primary date or
        // count the same candidate as processed twice.
        recordError(code); cacheAttempt(attemptsByIdentity, candidate, Date.now(), false);
        if (GLOBAL_BUDGET_FAILURES.has(code)) globalBudgetStop = true;
      } else failGroup(group, code);
      const until = sourceCooldownAfterHTTP(legacyBudget.channelMetrics.get(key), Date.now());
      if (until) {
        hostCooldowns[candidate.site] = until;
        deferredSites.add(candidate.site);
      }
    }
  }

  async function collectBulkGroup(group) {
    const list = eligibleCandidates(group);
    if (!list.length) return;
    try {
      let responseBody, responseHashes = [], responseStatusCodes = [];
      if (group.kind === "ijmh") {
        if (!APPROVED_ADAPTERS["i.mjh.nz"].sitePaths.includes(group.path)) throw new Error("bulk_path_not_approved");
        const url = `https://raw.githubusercontent.com/matthuisman/i.mjh.nz/master/${group.path}.xml`;
        const response = await bulk.request({ url, host: "raw.githubusercontent.com", kind: "ijmh", method: "GET" });
        responseBody = response.body.toString("utf8"); responseHashes.push(response.sha256); responseStatusCodes.push(response.status);
        const channels = list.map((candidate) => channelsByIdentity.get(identityKey(candidate)));
        const config = freshConfig("i.mjh.nz");
        const parsed = parseIjmhResponse(config.parser, responseBody, channels, day, list,
          { ...RENEWAL_PROGRAMME_FIELDS, ...(options.rollingWindow ? { targetWindow: window } : {}) });
        acceptRows(group, parsed, { sourceRevision: response.sha256, requestCount: 1,
          decodedResponseBytes: response.decodedBytes, responseStatusCodes, responseAttribution: "shared-bulk" });
      } else if (group.kind === "sky") {
        const config = freshConfig("sky.co.nz");
        const url = config.url;
        const headers = typeof config.request.headers === "function" ? config.request.headers({}) : config.request.headers;
        const channels = list.map((candidate) => channelsByIdentity.get(identityKey(candidate)));
        const responseBodies = [];
        let decodedBytes = 0;
        // Keep two adjacent provider calendar days even when a rolling window
        // crosses UTC midnight or Auckland changes its UTC offset. Missing
        // intervals remain missing; the fixed two-request budget is unchanged.
        const requestDays = options.rollingWindow
          ? providerCalendarDayStarts(window.startMilliseconds, "Pacific/Auckland").map(start => dayjs.utc(new Date(start)))
          : [day, day.add(1, "day")];
        for (const date of requestDays) {
          const body = JSON.stringify(config.request.data({ date }));
          const response = await bulk.request({ url, host: "api.skyone.co.nz", kind: "sky", method: "POST", headers, body });
          responseBody = response.body.toString("utf8"); responseHashes.push(response.sha256); responseStatusCodes.push(response.status);
          decodedBytes += response.decodedBytes;
          responseBodies.push(responseBody);
        }
        const parsedRows = mergeSkyNZUTCDayResponses(config.parser, responseBodies, channels, day, list,
          { ...RENEWAL_PROGRAMME_FIELDS, ...(options.rollingWindow ? { targetWindow: window } : {}) });
        acceptRows(group, parsedRows, { sourceRevision: sha256(responseHashes.join("\n")), requestCount: 2,
          decodedResponseBytes: decodedBytes, responseStatusCodes, responseAttribution: "shared-bulk" });
      } else if (group.kind === "tvguide") {
        const config = freshConfig("tvguide.com"), headers = config.request.headers();
        const urls = tvGuideScheduleUrls(window.startMilliseconds, options), pages = [];
        let decodedBytes = 0;
        for (const url of urls) {
          const response = await bulk.request({ url, host: "backend.tvguide.com", kind: "tvguide", method: "GET", headers });
          decodedBytes += response.decodedBytes; responseHashes.push(response.sha256); responseStatusCodes.push(response.status);
          const rawSchedule = response.body.toString("utf8");
          pages.push(parseTvGuideScheduleResponse(rawSchedule, list, RENEWAL_PROGRAMME_FIELDS));
          // Detail demand is optional metadata linked only from this public,
          // exact-channel schedule response. Parser failure cannot change the
          // accepted schedule rows or their existing six-page budget.
          try {
            for (const entry of collectTvGuideArtworkTargets(rawSchedule, list, window)) {
              const key = JSON.stringify([identityKey(entry.candidate), entry.target.programID, entry.target.airingKey]);
              if (!tvGuideArtworkTargetsByKey.has(key)) tvGuideArtworkTargetsByKey.set(key, entry);
            }
          } catch { /* schedule acceptance remains independent of optional artwork metadata */ }
        }
        const merged = new Map(list.map((candidate) => [candidate.xmltvChannelID, []]));
        for (const page of pages) for (const [xmltvID, intervals] of page) merged.get(xmltvID)?.push(...intervals);
        for (const [xmltvID, intervals] of merged) merged.set(xmltvID, normalizeIntervals(intervals, window));
        acceptRows(group, merged, { sourceRevision: sha256(responseHashes.join("\n")), requestCount: urls.length,
          decodedResponseBytes: decodedBytes, responseStatusCodes, responseAttribution: "shared-bulk" });
      }
    } catch (failure) {
      failGroup(group, errorCode(failure));
    }
  }

  // Keep the complete released v3 scope ahead of newly admitted markets. On a
  // cold UTC day, new rows have no attempt age and would otherwise consume the
  // host budget before either canonical rows or the fixed released US16.
  const releasedCandidateKeys = new Set([
    ...ALL_CANDIDATES.filter(candidate => !candidate.sourceLocalIdentity),
    ...SOURCE_LOCAL_CANDIDATES.filter(candidate => candidate.sourceLocalIdentity.market === "us").slice(0, 16)
  ].map(candidate => candidate.xmltvChannelID));
  for (const group of orderSupplementGroupsForCollection(groups, attemptsByIdentity, releasedCandidateKeys)) {
    if (globalBudgetStop) break;
    if (group.kind === "channel" && deferredSites.has(group.candidate.site)) continue;
    if (group.kind === "channel") await collectPerChannel(group,
      options.rollingWindow && group.candidate.site === "tv.cctv.com" ? 0 : null);
    else await collectBulkGroup(group);
  }

  // Preserve every original first-pass opportunity before spending remaining
  // request capacity on the adjacent CCTV day. Both passes share the unchanged
  // per-channel, per-host, total-attempt, byte and runtime counters.
  for (const group of adjacentCCTVGroups) {
    if (globalBudgetStop || deferredSites.has("tv.cctv.com")
      || legacyBudget.totalRequests >= legacyBudget.limits.maxTotalRequests
      || (legacyBudget.requestsByHost.get("api.cntv.cn") ?? 0) >= legacyBudget.limits.maxRequestsPerHost) break;
    if ((legacyBudget.requestsByChannel.get(identityKey(group.candidate)) ?? 0) >= legacyBudget.limits.maxRequestsPerChannel) continue;
    await collectPerChannel(group, 1);
  }

  // Optional poster metadata is fetched only after every scheduled guide group
  // has completed. It has an independent fixed-host allowance and never changes
  // schedule coverage, candidate cooldowns, or the six-page TVGuide budget.
  const artworkObservedAt = Date.now();
  const artworkCandidates = [...tvGuideArtworkTargetsByKey.values()].filter(({ candidate, target }) => {
    const key = identityKey(candidate), row = rowsOut.get(key);
    if (rowStatus.get(key) !== "network" || !row) return false;
    const airingKey = programmeAiringKey(target);
    return row.programmeIntervals.some(item => programmeAiringKey(item) === airingKey && item.artworkType !== "poster");
  });
  const artworkSelection = options.cacheOnly ? { programIDs: [], targets: [] }
    : selectTvGuideArtworkTargets(artworkCandidates, candidates, window.startMilliseconds,
      TVGUIDE_ARTWORK_LIMITS.maxRequests, artworkObservedAt);
  const artworkByProgramID = new Map();
  let tvGuideArtworkTransport = null;
  if (artworkSelection.programIDs.length > 0) {
    try { tvGuideArtworkTransport = createTvGuideArtworkTransport(); }
    catch { tvGuideArtworkTransport = null; }
  }
  if (tvGuideArtworkTransport) {
    for (const programID of artworkSelection.programIDs) {
      try {
        const response = await tvGuideArtworkTransport.request({
          url: tvGuideProgrammeDetailsURL(programID), host: "backend.tvguide.com", kind: "tvguide-artwork", method: "GET"
        });
        const artwork = tvGuideProgrammeArtwork(response.body.toString("utf8"), programID);
        if (artwork && ["poster", "backdrop", "still"].includes(artwork.artworkType) && artwork.artworkURL) {
          artworkByProgramID.set(programID, artwork);
        }
      } catch (failure) {
        const code = errorCode(failure);
        if (["bulk_request_limit", "bulk_host_request_limit", "bulk_total_byte_limit", "bulk_duration_limit"].includes(code)) break;
      }
    }
  }
  const artworkRows = applyTvGuideArtworkUpdates(artworkSelection.targets, artworkByProgramID,
    rowsByIdentity, window, Date.now());
  for (const [key, row] of artworkRows) {
    rowsByIdentity.set(key, row);
    rowsOut.set(key, row);
  }
  const artworkNetwork = tvGuideArtworkTransport?.summary() ?? {
    requestAttempts: 0, rawResponseBytes: 0, decodedResponseBytes: 0, unknownFailedResponseBytesUpperBound: 0,
    redirectResponses: 0, requestsByHost: {}, statusCodes: [], errorCodes: []
  };

  const budgetDeferred = (globalBudgetStop || deferredSites.size > 0)
    && candidates.some(candidate => !rowStatus.has(identityKey(candidate)));
  const deferredCandidateKeys = budgetDeferred
    ? candidates.filter(candidate => !rowStatus.has(identityKey(candidate))).map(candidate => candidate.xmltvChannelID) : [];
  if (budgetDeferred) {
    recordError("collection_budget_deferred", deferredCandidateKeys.length);
    for (const candidate of candidates) {
      const key = identityKey(candidate), cached = rowsByIdentity.get(key);
      if (cached && !rowsOut.has(key)) { rowsOut.set(key, cached); lkgIdentities.add(key); }
    }
  }
  const processed = Math.min(processedCandidateCount, candidates.length);
  const acceptedRows = publishableSupplementRows([...rowsOut.values()], candidates, window, Date.now());
  const acceptedKeys = new Set(acceptedRows.map(row => identityKey(row)));
  const fairPoolComplete = Object.values(selection.targetCoverageCounts).every((count) => count === PRIORITY_POOL_QUOTA);
  const collectionStatus = acceptedRows.length > 0 && fairPoolComplete
    ? (!budgetDeferred && processed === candidates.length ? "success"
      : budgetDeferred && processed + deferredCandidateKeys.length === candidates.length ? "budgeted" : "incomplete")
    : "incomplete";
  const coverageStatus = acceptedRows.length === candidates.length ? "complete" : "partial";
  const legacyNetwork = legacyBudget.snapshot(), bulkNetwork = bulk.summary();
  const totalDecodedBytes = legacyNetwork.decodedResponseBytes + bulkNetwork.decodedResponseBytes + artworkNetwork.decodedResponseBytes;
  const totalUnknownBytes = legacyNetwork.unknownFailedResponseBytesUpperBound
    + (bulkNetwork.unknownFailedResponseBytesUpperBound ?? 0)
    + artworkNetwork.unknownFailedResponseBytesUpperBound;
  const acceptedProgrammeCount = acceptedRows.reduce((sum, row) => sum + row.programmeIntervals.length, 0);
  const rowsBySource = new Map();
  for (const row of acceptedRows) {
    const source = rowsBySource.get(row.sourceID) ?? { channels: 0, programmes: 0 };
    source.channels++; source.programmes += row.programmeIntervals.length; rowsBySource.set(row.sourceID, source);
  }
  const report = {
    schemaVersion: 1, collectorVersion: COLLECTOR_VERSION, mode: "priority",
    collectionStatus, coverageStatus, stagingOnly: true, productionManifestWritten: false,
    productionPointerChanged: false, upstreamRepository: UPSTREAM_REPOSITORY, upstreamCommit: UPSTREAM_COMMIT,
    metadataDigest: metadata, collectedAtUTC, targetWindowUTC: { start: window.startUTC, end: window.endUTC },
    scope: { targetCountFromPinnedRoster: eligible.length, maximumTargets: MAX_CANDIDATES,
      priorityPoolTargetCoverage: PRIORITY_POOL_QUOTA, eligiblePoolMembershipCounts: selection.eligibleCounts,
      actualPoolMembershipCounts: selection.actualPoolMembershipCounts, presetAudit: PRIORITY_PRESET_AUDIT,
      sourceLocalPresetAudit: SOURCE_LOCAL_PRESET_AUDIT },
    collection: { candidateTotal: candidates.length, processedCount: processed,
      acceptedChannelFeeds: acceptedRows.length, unavailableChannelFeeds: Math.max(0, processed - [...acceptedKeys].filter(key => rowStatus.has(key)).length),
      deferredCount: deferredCandidateKeys.length,
      lastKnownGoodChannelFeedsUsed: lkgIdentities.size, cachedChannelFeedsUsed: cachedIdentities.size,
      cooldownSkippedChannelFeeds: cooldownSkipped.size, emptyProgrammeResults: emptyProgrammeResults.size,
      emptyProgrammeCooldownSkipped: emptyProgrammeCooldownSkipped.size,
      artworkDecorationEligibleAirings: artworkCandidates.length,
      artworkDecorationSelectedProgrammes: artworkSelection.programIDs.length,
      artworkDecorationReturnedPrograms: artworkByProgramID.size,
      artworkDecorationUpdatedFeeds: artworkRows.size,
      queueCompleted: collectionStatus === "success" },
    acceptedProgrammes: acceptedProgrammeCount,
    sources: Object.fromEntries([...rowsBySource.entries()].sort(([a],[b]) => a.localeCompare(b))),
    errors: Object.fromEntries([...errorCounts.entries()].sort(([a],[b]) => a.localeCompare(b))),
    network: {
      requestAttempts: legacyNetwork.requestAttempts + bulkNetwork.requestAttempts + artworkNetwork.requestAttempts,
      perChannelRequestAttempts: legacyNetwork.requestAttempts,
      batchRequestAttempts: bulkNetwork.requestAttempts,
      artworkRequestAttempts: artworkNetwork.requestAttempts,
      requestsByApprovedHost: mergeCountObjects(mergeCountObjects(legacyNetwork.requestsByApprovedHost, bulkNetwork.requestsByHost),
        artworkNetwork.requestsByHost),
      responseStatusCodes: [...legacyNetwork.responseStatusCodes, ...bulkNetwork.statusCodes, ...artworkNetwork.statusCodes],
      decodedResponseBytes: totalDecodedBytes,
      perChannelDecodedResponseBytes: legacyNetwork.decodedResponseBytes,
      bulkRawResponseBytes: bulkNetwork.rawResponseBytes,
      bulkDecodedResponseBytes: bulkNetwork.decodedResponseBytes,
      artworkRawResponseBytes: artworkNetwork.rawResponseBytes,
      artworkDecodedResponseBytes: artworkNetwork.decodedResponseBytes,
      unknownFailedResponseBytesUpperBound: totalUnknownBytes,
      budgetChargedDecodedBytes: totalDecodedBytes + totalUnknownBytes,
      responseBytesAreDecodedPayload: true,
      compressedResponseBytesAreCountedSeparately: true
    },
    artworkEnrichment: { fixedHost: "backend.tvguide.com", eligibleAirings: artworkCandidates.length,
      selectedDistinctProgrammes: artworkSelection.programIDs.length, returnedTypedArtwork: artworkByProgramID.size,
      updatedFeeds: artworkRows.size, requestAttempts: artworkNetwork.requestAttempts,
      responseStatusCodes: [...artworkNetwork.statusCodes], errorCodes: [...artworkNetwork.errorCodes],
      cacheOnlySkipped: options.cacheOnly === true },
    limits: { maximumTargets: MAX_CANDIDATES, actualRosterCandidates: eligible.length,
      ordinaryUniqueChannelLimit: PILOT_LIMITS.maxChannels,
      sourceLocalAdditionalUniqueChannelLimit: MAX_SOURCE_LOCAL_CANDIDATES,
      ordinary: legacyNetwork.limits,
      bulk: { maxIptvOrgPathRequests: APPROVED_ADAPTERS["i.mjh.nz"].sitePaths.length,
        maxSkyNzGroupRequests: 2, maxTvGuideSchedulePageRequests: 6,
        maxTotalRequests: APPROVED_ADAPTERS["i.mjh.nz"].sitePaths.length + 2 + 6,
        maxResponseCompressedBytes: 16 * 1024 * 1024, maxResponseDecompressedBytes: 64 * 1024 * 1024,
        maxTotalDecodedBytes: 256 * 1024 * 1024, maximumConcurrentRequests: 1,
        minimumRequestStartSpacingMilliseconds: MIN_REQUEST_START_SPACING_MS,
        requestTimeoutMilliseconds: 15_000, maximumRuntimeMilliseconds: 45 * 60_000 },
      tvGuideArtwork: { maxRequests: TVGUIDE_ARTWORK_LIMITS.maxRequests,
        maximumResponseCompressedBytes: TVGUIDE_ARTWORK_LIMITS.maxResponseCompressedBytes,
        maximumResponseDecompressedBytes: TVGUIDE_ARTWORK_LIMITS.maxResponseDecompressedBytes,
        maximumTotalDecodedBytes: TVGUIDE_ARTWORK_LIMITS.maxTotalDecodedBytes,
        maximumConcurrentRequests: TVGUIDE_ARTWORK_LIMITS.maxConcurrentRequests,
        minimumRequestStartSpacingMilliseconds: TVGUIDE_ARTWORK_LIMITS.minimumRequestStartSpacingMilliseconds,
        requestTimeoutMilliseconds: TVGUIDE_ARTWORK_LIMITS.requestTimeoutMilliseconds,
        maximumRuntimeMilliseconds: TVGUIDE_ARTWORK_LIMITS.maxDurationMilliseconds },
      cacheTtlMilliseconds: CACHE_TTL_MS, cacheFreshReuseMilliseconds: CACHE_FRESH_REUSE_MS,
      successCooldownMilliseconds: SUCCESS_COOLDOWN_MS, failureBackoffBaseMilliseconds: FAILURE_BACKOFF_BASE_MS,
      failureBackoffMaximumMilliseconds: FAILURE_BACKOFF_MAX_MS },
    elapsedMilliseconds: Date.now() - startedAt
  };
  const failureCount = collectionStatus !== "incomplete" ? 0 : Math.min(16, (cache?.failureCount ?? 0) + 1);
  const globalCooldown = collectionStatus !== "incomplete" ? SUCCESS_COOLDOWN_MS
    : Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * (2 ** Math.max(0, failureCount - 1)));
  const state = {
    schemaVersion: 1, collectorVersion: COLLECTOR_VERSION, upstreamCommit: UPSTREAM_COMMIT,
    metadataDigest: metadata, targetWindowUTC: { start: window.startUTC, end: window.endUTC },
    savedAtUTC: new Date(Date.now()).toISOString(), lastAttemptAtUTC: collectedAtUTC,
    nextAllowedAtUTC: new Date(Date.now() + globalCooldown).toISOString(), failureCount,
    seriesProjectionVersion: options.rollingWindow && !options.cacheOnly ? 1 : cache?.seriesProjectionVersion,
    lastOutcome: collectionStatus, rows: acceptedRows.slice(0, MAX_CANDIDATES), attemptsByIdentity, hostCooldowns
  };
  const stage = {
    schemaVersion: 1, stagingOnly: true, collectionStatus, coverageStatus,
    candidateTotal: candidates.length, processedCount: processed,
    ...(collectionStatus === "budgeted" ? { deferredCount: deferredCandidateKeys.length, deferredCandidateKeys } : {}),
    productionManifestWritten: false, upstreamRepository: UPSTREAM_REPOSITORY,
    upstreamCommit: UPSTREAM_COMMIT, metadataDigest: metadata,
    targetWindowUTC: report.targetWindowUTC, sourcePriorityAssigned: false,
    integrationStatus: "awaiting_v3_supplement_publication", rows: acceptedRows
  };
  report.handoff = {
    cache: writeJsonAtomic(options.cacheFile, state, MAX_CACHE_BYTES, "cache"),
    stage: writeJsonAtomic(options.stageFile, stage, MAX_STAGE_BYTES, "core_stage")
  };
  writeJsonAtomic(options.reportFile, report, MAX_REPORT_BYTES);
  process.stdout.write(JSON.stringify(report) + "\n");
  if (collectionStatus === "incomplete") process.exitCode = 1;
}

function normalizeIntervals(items, window) {
  const byKey = new Map(), out = [];
  for (const item of items) {
    if (!item || !validInterval(item, window)) continue;
    const normalized = { startMilliseconds: item.startMilliseconds, endMilliseconds: item.endMilliseconds,
      title: item.title.trim().normalize("NFC"), language: item.language ?? "" };
    const description = boundedProgrammeDescription(item.description);
    const artworkURL = normalizeProgrammeArtworkURL(item.artworkURL);
    const artworkType = ["poster", "backdrop", "still"].includes(item.artworkType) ? item.artworkType : undefined;
    if (description) normalized.description = description;
    if (artworkURL) {
      normalized.artworkURL = artworkURL;
      if (artworkType) normalized.artworkType = artworkType;
    }
    const key = JSON.stringify([normalized.startMilliseconds, normalized.endMilliseconds, normalized.title, normalized.language]);
    const previous = byKey.get(key);
    if (!previous) { byKey.set(key, normalized); out.push(normalized); }
    else {
      if (!previous.description && normalized.description) previous.description = normalized.description;
      const artworkPriority = (item) => item.artworkType === "poster" ? 4 : item.artworkType === "backdrop" ? 3
        : item.artworkType === "still" ? 2 : item.artworkURL ? 1 : 0;
      if (normalized.artworkURL && artworkPriority(normalized) > artworkPriority(previous)) {
        previous.artworkURL = normalized.artworkURL;
        if (normalized.artworkType) previous.artworkType = normalized.artworkType;
        else delete previous.artworkType;
      }
    }
  }
  return out.sort((a,b) => a.startMilliseconds-b.startMilliseconds || a.endMilliseconds-b.endMilliseconds);
}
function mergeCountObjects(left = {}, right = {}) {
  const output = { ...left };
  for (const [key,value] of Object.entries(right)) output[key] = (output[key] ?? 0) + value;
  return Object.fromEntries(Object.entries(output).sort(([a],[b]) => a.localeCompare(b)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((failure) => {
    const reportFile = process.argv.includes("--report-file") ? process.argv[process.argv.indexOf("--report-file") + 1] : null;
    if (reportFile && failure?.sourceLocalProbeReportWritten !== true) {
      try { writeJsonAtomic(reportFile, { schemaVersion: 1, status: "failed", collectionStatus: "incomplete",
        stagingOnly: true, productionPointerChanged: false, errors: { [errorCode(failure)]: 1 } }, MAX_REPORT_BYTES); } catch { /* preserve original error */ }
    }
    process.stderr.write(JSON.stringify({ ok: false, error: errorCode(failure),
      ...(failure?.sourceLocalProbeReportWritten === true ? { requests: failure.sourceLocalProbeRequestAttempts,
        decodedResponseBytes: failure.sourceLocalProbeDecodedBytes } : {}) }) + "\n");
    process.exitCode = 1;
  });
}
