import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync, mkdirSync, readFileSync, renameSync, writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  APPROVED_ADAPTERS, CATEGORY_IDS, COLLECTOR_VERSION, MAX_EXPANSION_CHANNELS,
  MAX_CACHE_BYTES, MAX_REPORT_BYTES, MAX_STAGE_BYTES,
  MAX_CONCURRENT_REQUESTS, MIN_REQUEST_START_SPACING_MS,
  PILOT_CANDIDATES, PRIORITY_CANDIDATES, PRIORITY_POOL_QUOTA, PRIORITY_PRESET_AUDIT,
  UPSTREAM_COMMIT, UPSTREAM_REPOSITORY
} from "./preset.mjs";
import { candidatePools, identityKey, selectFairPriorityPoolCandidates } from "./priority-pools.mjs";
import { PILOT_LIMITS, RequestBudget } from "./request-budget.mjs";

const DAY_MS = 86_400_000;
const CACHE_TTL_MS = DAY_MS;
const CACHE_FRESH_REUSE_MS = 6 * 60 * 60 * 1000;
const SUCCESS_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const FAILURE_BACKOFF_BASE_MS = 15 * 60 * 1000;
const FAILURE_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
const MAX_PROGRAMMES_PER_CHANNEL = 200;

function parseArguments(argv) {
  const options = { mode: "pilot" };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--mode") options.mode = argv[++index];
    else if (value === "--upstream-dir") options.upstreamDir = argv[++index];
    else if (value === "--cache-file") options.cacheFile = argv[++index];
    else if (value === "--report-file") options.reportFile = argv[++index];
    else if (value === "--stage-file") options.stageFile = argv[++index];
    else throw new Error("pilot_argument_invalid");
  }
  if (!["pilot", "priority"].includes(options.mode)
    || !options.upstreamDir || !options.cacheFile || !options.reportFile || !options.stageFile) {
    throw new Error("pilot_argument_missing");
  }
  return options;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function metadataDigest() {
  const stable = {
    upstreamRepository: UPSTREAM_REPOSITORY,
    upstreamCommit: UPSTREAM_COMMIT,
    collectorVersion: COLLECTOR_VERSION,
    categories: CATEGORY_IDS,
    candidates: PRIORITY_CANDIDATES.map((candidate) => ({
      site: candidate.site,
      channelPath: candidate.channelPath,
      xmltvChannelID: candidate.xmltvChannelID,
      externalIdentity: candidate.externalIdentity,
      siteID: candidate.siteID,
      languageCodes: candidate.languageCodes,
      categoryIDs: candidate.categoryIDs,
      sourceID: candidate.sourceID,
      sourcePriority: candidate.sourcePriority
    })),
    scopeAudit: PRIORITY_PRESET_AUDIT
  };
  return sha256(JSON.stringify(stable));
}

function utcWindow(nowMilliseconds) {
  const dateUTC = new Date(nowMilliseconds).toISOString().slice(0, 10);
  const startMilliseconds = Date.parse(dateUTC + "T00:00:00.000Z");
  return {
    dateUTC,
    startMilliseconds,
    endMilliseconds: startMilliseconds + DAY_MS,
    startUTC: new Date(startMilliseconds).toISOString(),
    endUTC: new Date(startMilliseconds + DAY_MS).toISOString()
  };
}

function parseISODate(value) {
  if (typeof value !== "string") return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

export function validateStageRow(row, candidate, window, nowMilliseconds) {
  if (!row || row.schemaVersion !== 1
    || row.sourceID !== candidate.sourceID
    || row.sourceSite !== candidate.site
    || row.xmltvChannelID !== candidate.xmltvChannelID
    || JSON.stringify(row.externalIdentity) !== JSON.stringify(candidate.externalIdentity)
    || !/^[0-9a-f]{64}$/u.test(row.sourceRevision ?? "")
    || row.windowStartUTC !== window.startUTC || row.windowEndUTC !== window.endUTC
    || row.site !== candidate.site
    || row.siteID !== candidate.siteID
    || JSON.stringify(row.languageCodes) !== JSON.stringify(candidate.languageCodes)
    || JSON.stringify(row.categoryIDs) !== JSON.stringify(candidate.categoryIDs)
    || row.collectedAtUTC === undefined) return false;

  const collectedAt = parseISODate(row.collectedAtUTC);
  if (!Number.isFinite(collectedAt) || collectedAt > nowMilliseconds
    || nowMilliseconds - collectedAt > CACHE_TTL_MS) return false;
  if (!Array.isArray(row.programmeIntervals) || row.programmeIntervals.length === 0
    || row.programmeIntervals.length > MAX_PROGRAMMES_PER_CHANNEL) return false;
  if (!Array.isArray(row.displayNames) || row.displayNames.length > 3
    || row.displayNames.some((name) => typeof name !== "string" || !name.trim() || name.length > 256)
    || !Array.isArray(row.displayNameLanguages) || row.displayNameLanguages.length > 3
    || row.displayNameLanguages.some((language) => typeof language !== "string" || language.length > 16)
    || !Number.isSafeInteger(row.requestCount) || row.requestCount < 1
    || row.requestCount > PILOT_LIMITS.maxRequestsPerChannel
    || !Number.isSafeInteger(row.decodedResponseBytes) || row.decodedResponseBytes <= 0
    || row.decodedResponseBytes > row.requestCount * PILOT_LIMITS.maxResponseBytes
    || row.unknownFailedResponseBytesUpperBound !== 0
    || !Array.isArray(row.responseStatusCodes) || row.responseStatusCodes.length !== row.requestCount
    || row.responseStatusCodes.some((status) => !Number.isSafeInteger(status) || status < 200 || status >= 300)) return false;

  const validCategories = new Set(CATEGORY_IDS);
  try {
    if (JSON.stringify(row.priorityPools) !== JSON.stringify(candidatePools(candidate, validCategories))) return false;
  } catch { return false; }
  return row.programmeIntervals.every((item) => {
    if (!item || typeof item.title !== "string" || !item.title.trim()
      || item.title.length > 256 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(item.title)) return false;
    if (!Number.isSafeInteger(item.startMilliseconds) || !Number.isSafeInteger(item.endMilliseconds)
      || item.startMilliseconds >= item.endMilliseconds
      || item.endMilliseconds - item.startMilliseconds > DAY_MS
      || item.endMilliseconds <= window.startMilliseconds
      || item.startMilliseconds >= window.endMilliseconds) return false;
    return typeof item.language === "string" && item.language.length <= 16;
  });
}

export function isFreshCacheRow(row, nowMilliseconds) {
  const collectedAt = parseISODate(row?.collectedAtUTC);
  return Number.isFinite(collectedAt)
    && collectedAt <= nowMilliseconds
    && nowMilliseconds - collectedAt <= CACHE_FRESH_REUSE_MS;
}

export function loadCache(cacheFile, window, nowMilliseconds) {
  if (!existsSync(cacheFile)) return null;
  try {
    const bytes = readFileSync(cacheFile);
    if (bytes.byteLength > MAX_CACHE_BYTES) return null;
    const state = JSON.parse(bytes.toString("utf8"));
    if (state.schemaVersion !== 1 || ![1, COLLECTOR_VERSION].includes(state.collectorVersion)
      || state.upstreamCommit !== UPSTREAM_COMMIT
      || !/^[0-9a-f]{64}$/u.test(state.metadataDigest ?? "")
      || state.targetWindowUTC?.start !== window.startUTC || state.targetWindowUTC?.end !== window.endUTC
      || !Array.isArray(state.rows) || state.rows.length > MAX_EXPANSION_CHANNELS
      || !state.attemptsByIdentity || typeof state.attemptsByIdentity !== "object") return null;
    const allowed = new Map(PRIORITY_CANDIDATES.map((candidate) => [identityKey(candidate), candidate]));
    const rows = [];
    for (const row of state.rows) {
      const candidate = allowed.get(identityKey(row));
      if (candidate && validateStageRow(row, candidate, window, nowMilliseconds)) rows.push(row);
    }
    const attempts = {};
    for (const candidate of PRIORITY_CANDIDATES) {
      const key = identityKey(candidate);
      const entry = state.attemptsByIdentity[key];
      if (!entry || !Number.isSafeInteger(entry.failureCount)
        || entry.failureCount < 0 || entry.failureCount > 16) continue;
      const lastAttemptAt = parseISODate(entry.lastAttemptAtUTC);
      const nextAllowedAt = parseISODate(entry.nextAllowedAtUTC);
      if (Number.isFinite(lastAttemptAt) && Number.isFinite(nextAllowedAt)
        && lastAttemptAt <= nowMilliseconds && nextAllowedAt >= lastAttemptAt) {
        attempts[key] = { failureCount: entry.failureCount, lastAttemptAtUTC: entry.lastAttemptAtUTC, nextAllowedAtUTC: entry.nextAllowedAtUTC };
      }
    }
    return { ...state, rows, attemptsByIdentity: attempts };
  } catch { return null; }
}

function writeJsonAtomic(filePath, value, maximumBytes) {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true });
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.byteLength > maximumBytes) throw new Error("pilot_state_size_limit");
  const temporary = target + ".tmp";
  writeFileSync(temporary, bytes, { mode: 0o600 });
  renameSync(temporary, target);
}

function statusCode(error) {
  if (typeof error?.code === "string") return error.code.slice(0, 80);
  if (typeof error?.message === "string" && /^pilot_[a-z0-9_]+$/u.test(error.message)) return error.message;
  if (typeof error?.name === "string") return error.name.slice(0, 80);
  return "adapter_error";
}

export function acceptedProgrammes(programmes, expectedChannelID, window) {
  if (programmes.length > MAX_PROGRAMMES_PER_CHANNEL) throw new Error("pilot_programme_limit");
  const seen = new Set();
  const output = [];
  for (const programme of programmes) {
    if (programme.channel !== expectedChannelID) continue;
    const title = Array.isArray(programme.titles)
      ? programme.titles.find((item) => typeof item?.value === "string" && item.value.trim())
      : null;
    const startMilliseconds = Number(programme.start);
    const endMilliseconds = Number(programme.stop);
    if (!title || !Number.isSafeInteger(startMilliseconds) || !Number.isSafeInteger(endMilliseconds)
      || startMilliseconds >= endMilliseconds
      || endMilliseconds - startMilliseconds > DAY_MS) continue;
    if (endMilliseconds <= window.startMilliseconds || startMilliseconds >= window.endMilliseconds) continue;
    const cleanTitle = title.value.trim().normalize("NFC");
    if (!cleanTitle || cleanTitle.length > 256
      || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(cleanTitle)) continue;
    const uniqueKey = JSON.stringify([startMilliseconds, endMilliseconds, cleanTitle]);
    if (seen.has(uniqueKey)) continue;
    seen.add(uniqueKey);
    output.push({
      startMilliseconds,
      endMilliseconds,
      title: cleanTitle,
      language: typeof title.lang === "string" ? title.lang.slice(0, 16) : ""
    });
  }
  output.sort((left, right) => left.startMilliseconds - right.startMilliseconds || left.endMilliseconds - right.endMilliseconds);
  return output;
}

export function collectionStatusForMode(mode, pilotSuccess, priorityQueueComplete, acceptedChannelFeeds) {
  if (mode === "priority") {
    return priorityQueueComplete && acceptedChannelFeeds > 0 ? "success" : "incomplete";
  }
  return pilotSuccess ? "success" : "incomplete";
}

export function intervalCoverageSeconds(programmes, window) {
  const intervals = programmes
    .map((item) => [
      Math.max(item.startMilliseconds, window.startMilliseconds),
      Math.min(item.endMilliseconds, window.endMilliseconds)
    ])
    .filter(([start, end]) => end > start)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let covered = 0;
  let activeEnd = 0;
  for (const [start, end] of intervals) {
    if (start > activeEnd) covered += end - start;
    else if (end > activeEnd) covered += end - activeEnd;
    activeEnd = Math.max(activeEnd, end);
  }
  return Math.floor(covered / 1000);
}

function publicChannelFromUpstream(EPGGrabber, upstreamRoot, candidate) {
  const adapter = APPROVED_ADAPTERS[candidate.site];
  if (!adapter || !adapter.channelPaths.includes(candidate.channelPath)) throw new Error("pilot_adapter_not_approved");
  const xml = readFileSync(join(upstreamRoot, candidate.channelPath), "utf8");
  const matches = EPGGrabber.parseChannelsXML(xml).filter((channel) =>
    channel.site === candidate.site
      && channel.xmltv_id === candidate.xmltvChannelID
      && channel.site_id === candidate.siteID);
  if (matches.length !== 1) throw new Error("pilot_channel_crosswalk_invalid");
  return matches[0];
}

function cacheAttempt(attempts, candidate, nowMilliseconds, succeeded) {
  const key = identityKey(candidate);
  const previous = attempts[key];
  const failureCount = succeeded ? 0 : Math.min(16, (previous?.failureCount ?? 0) + 1);
  const cooldownMilliseconds = succeeded
    ? SUCCESS_COOLDOWN_MS
    : Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * (2 ** Math.max(0, failureCount - 1)));
  attempts[key] = {
    failureCount,
    lastAttemptAtUTC: new Date(nowMilliseconds).toISOString(),
    nextAllowedAtUTC: new Date(nowMilliseconds + cooldownMilliseconds).toISOString()
  };
}

function channelSummary(candidate, stageRow, metrics, result, cacheStatus) {
  return {
    sourceID: candidate.sourceID,
    sourcePriority: candidate.sourcePriority,
    sourceSite: candidate.site,
    xmltvChannelID: candidate.xmltvChannelID,
    externalIdentity: candidate.externalIdentity,
    sourceRevision: stageRow?.sourceRevision ?? metrics?.sourceRevision ?? null,
    canonicalLanguagePool: candidate.languageCodes.map((code) => code.toLowerCase()),
    categoryIDs: [...candidate.categoryIDs],
    priorityPools: stageRow?.priorityPools ?? candidatePools(candidate, new Set(CATEGORY_IDS)),
    programmeCount: stageRow?.programmeIntervals.length ?? 0,
    coveredSeconds: stageRow ? intervalCoverageSeconds(stageRow.programmeIntervals, {
      startMilliseconds: parseISODate(stageRow.windowStartUTC),
      endMilliseconds: parseISODate(stageRow.windowEndUTC)
    }) : 0,
    requestCount: metrics?.requests ?? stageRow?.requestCount ?? 0,
    decodedResponseBytes: metrics?.decodedResponseBytes ?? stageRow?.decodedResponseBytes ?? 0,
    responseStatusCodes: metrics?.responseStatusCodes ?? stageRow?.responseStatusCodes ?? [],
    cacheStatus,
    errorCode: result?.errorCode ?? null
  };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const upstreamRoot = resolve(options.upstreamDir);
  const actualCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: upstreamRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
  if (actualCommit !== UPSTREAM_COMMIT) throw new Error("pilot_upstream_revision_mismatch");

  const nowMilliseconds = Date.now();
  const collectedAtUTC = new Date(nowMilliseconds).toISOString();
  const window = utcWindow(nowMilliseconds);
  const candidates = new Map(PRIORITY_CANDIDATES.map((candidate) => [identityKey(candidate), candidate]));
  const cache = loadCache(options.cacheFile, window, nowMilliseconds);
  const rowsByIdentity = new Map((cache?.rows ?? []).map((row) => [identityKey(row), row]));
  const attemptsByIdentity = { ...(cache?.attemptsByIdentity ?? {}) };
  const cooldowns = new Map(Object.entries(attemptsByIdentity).map(([key, value]) => [key, parseISODate(value.nextAllowedAtUTC)]));
  const budget = new RequestBudget({ adapters: APPROVED_ADAPTERS });
  const upstreamRequire = createRequire(join(upstreamRoot, "package.json"));
  const { EPGGrabber } = upstreamRequire("epg-grabber");
  const grabber = new EPGGrabber({
    days: 1,
    delay: MIN_REQUEST_START_SPACING_MS,
    maxConnections: 1,
    request: {
      timeout: PILOT_LIMITS.requestTimeoutMilliseconds,
      maxContentLength: PILOT_LIMITS.maxResponseBytes,
      maxBodyLength: 0,
      maxRedirects: 0,
      withCredentials: false,
      proxy: false,
      cache: false,
      responseType: "arraybuffer"
    }
  });
  grabber.client.instance.interceptors.request.use((config) => budget.requestPolicy(config));
  grabber.client.instance.interceptors.response.use((response) => {
    budget.recordResponse(response.status, response.data, response.config);
    return response;
  }, (error) => {
    budget.recordNetworkError(error);
    throw error;
  });

  const results = new Map();
  const metricsByIdentity = new Map();
  const candidateErrors = new Map();
  const validCategoryIDs = new Set(CATEGORY_IDS);
  const networkFreshRows = [];
  const lkgRows = new Set();
  const cooldownSkipped = new Set();
  let priorityProcessedCount = 0;
  let globalBudgetStop = false;

  async function collect(candidate) {
    const key = identityKey(candidate);
    const adapter = APPROVED_ADAPTERS[candidate.site];
    let channel;
    try {
      channel = publicChannelFromUpstream(EPGGrabber, upstreamRoot, candidate);
    } catch (error) {
      candidateErrors.set(key, statusCode(error));
      cacheAttempt(attemptsByIdentity, candidate, Date.now(), false);
      cooldowns.set(key, parseISODate(attemptsByIdentity[key].nextAllowedAtUTC));
      return null;
    }

    budget.beginChannel(candidate);
    let adapterError = null;
    let programmes = [];
    try {
      const siteConfigPath = join(upstreamRoot, adapter.configPath);
      const siteConfig = upstreamRequire(siteConfigPath);
      siteConfig.days = 1;
      programmes = await grabber.grab(channel, new Date(window.startMilliseconds), siteConfig, (_context, error) => {
        if (error) adapterError = statusCode(error);
      });
    } catch (error) {
      adapterError = statusCode(error);
    }
    const metrics = budget.endChannel();
    metricsByIdentity.set(key, metrics);
    let intervals;
    try {
      intervals = acceptedProgrammes(programmes, candidate.xmltvChannelID, window);
    } catch (error) {
      candidateErrors.set(key, statusCode(error));
      cacheAttempt(attemptsByIdentity, candidate, Date.now(), false);
      cooldowns.set(key, parseISODate(attemptsByIdentity[key].nextAllowedAtUTC));
      return null;
    }
    if (!metrics.sourceRevision || intervals.length === 0 || adapterError) {
      candidateErrors.set(key, adapterError ?? (intervals.length === 0 ? "programme_window_empty" : "response_missing"));
      cacheAttempt(attemptsByIdentity, candidate, Date.now(), false);
      cooldowns.set(key, parseISODate(attemptsByIdentity[key].nextAllowedAtUTC));
      return null;
    }
    const row = {
      schemaVersion: 1,
      sourceID: candidate.sourceID,
      sourceSite: candidate.site,
      site: candidate.site,
      siteID: candidate.siteID,
      sourceRevision: metrics.sourceRevision,
      xmltvChannelID: candidate.xmltvChannelID,
      externalIdentity: candidate.externalIdentity,
      displayNames: [String(channel.name ?? "").trim().normalize("NFC")].filter(Boolean).slice(0, 3),
      displayNameLanguages: channel.lang ? [String(channel.lang).slice(0, 16)] : [],
      languageCodes: [...candidate.languageCodes],
      categoryIDs: [...candidate.categoryIDs],
      priorityPools: candidatePools(candidate, validCategoryIDs),
      windowStartUTC: window.startUTC,
      windowEndUTC: window.endUTC,
      collectedAtUTC: new Date(Date.now()).toISOString(),
      programmeIntervals: intervals,
      requestCount: metrics.requests,
      decodedResponseBytes: metrics.decodedResponseBytes,
      unknownFailedResponseBytesUpperBound: metrics.unknownFailedResponseBytesUpperBound,
      responseStatusCodes: metrics.responseStatusCodes
    };
    if (!validateStageRow(row, candidate, window, Date.now())) {
      candidateErrors.set(key, "staging_validation_failed");
      cacheAttempt(attemptsByIdentity, candidate, Date.now(), false);
      cooldowns.set(key, parseISODate(attemptsByIdentity[key].nextAllowedAtUTC));
      return null;
    }
    rowsByIdentity.set(key, row);
    results.set(key, row);
    networkFreshRows.push(row);
    cacheAttempt(attemptsByIdentity, candidate, Date.now(), true);
    cooldowns.set(key, parseISODate(attemptsByIdentity[key].nextAllowedAtUTC));
    return row;
  }

  const pilotResults = [];
  for (const candidate of PILOT_CANDIDATES) {
    const key = identityKey(candidate);
    const cached = rowsByIdentity.get(key);
    if (cached && isFreshCacheRow(cached, nowMilliseconds)) {
      results.set(key, cached);
      pilotResults.push(cached);
      continue;
    }
    if ((cooldowns.get(key) ?? 0) > Date.now()) {
      cooldownSkipped.add(key);
      candidateErrors.set(key, "cooldown_active");
      if (cached) {
        results.set(key, cached);
        pilotResults.push(cached);
        lkgRows.add(key);
      }
      continue;
    }
    const row = await collect(candidate);
    if (row) pilotResults.push(row);
    else if (cached) {
      results.set(key, cached);
      pilotResults.push(cached);
      lkgRows.add(key);
    }
  }
  const pilotSuccess = pilotResults.length === PILOT_CANDIDATES.length
    && pilotResults.every((row) => row.programmeIntervals.length > 0);

  let prioritySelection = null;
  let priorityRows = [];
  if (options.mode === "priority") {
    prioritySelection = selectFairPriorityPoolCandidates(PRIORITY_CANDIDATES, {
      seedRows: PILOT_CANDIDATES,
      perPoolLimit: PRIORITY_POOL_QUOTA,
      totalLimit: MAX_EXPANSION_CHANNELS,
      validCategoryIDs
    });
  }
  if (options.mode === "priority" && prioritySelection) {
    for (const candidate of prioritySelection.candidates) {
      const key = identityKey(candidate);
      const cached = rowsByIdentity.get(key);
      if (cached && isFreshCacheRow(cached, Date.now())) {
        priorityRows.push(cached);
        results.set(key, cached);
        priorityProcessedCount += 1;
        continue;
      }
      if ((cooldowns.get(key) ?? 0) > Date.now()) {
        cooldownSkipped.add(key);
        candidateErrors.set(key, "cooldown_active");
        priorityProcessedCount += 1;
        if (cached) {
          priorityRows.push(cached);
          results.set(key, cached);
          lkgRows.add(key);
        }
        continue;
      }
      const row = await collect(candidate);
      if (row) {
        priorityRows.push(row);
        priorityProcessedCount += 1;
      } else {
        const error = candidateErrors.get(key) ?? "adapter_error";
        const hardBudgetFailure = [
          "pilot_request_limit", "pilot_total_byte_limit", "pilot_duration_limit",
          "pilot_response_byte_limit", "pilot_channel_count_limit",
          "pilot_host_request_limit", "pilot_host_count_limit"
        ].includes(error);
        if (hardBudgetFailure) {
          globalBudgetStop = true;
          break;
        }
        priorityProcessedCount += 1;
        if (cached) {
          priorityRows.push(cached);
          results.set(key, cached);
          lkgRows.add(key);
        }
      }
    }
  } else if (options.mode === "pilot") {
    priorityRows = [...pilotResults];
  }

  const selectedRows = options.mode === "priority" && prioritySelection
    ? prioritySelection.candidates.map((candidate) => results.get(identityKey(candidate))).filter(Boolean)
    : [...pilotResults];
  const uniqueSelected = new Map(selectedRows.map((row) => [identityKey(row), row]));
  const priorityRowsComplete = options.mode !== "priority"
    || (!!prioritySelection && !globalBudgetStop
      && priorityProcessedCount === prioritySelection.candidates.length
      && Object.values(prioritySelection.targetCoverageCounts).every((count) => count === PRIORITY_POOL_QUOTA));
  const acceptedProgrammeCount = [...uniqueSelected.values()]
    .reduce((sum, row) => sum + row.programmeIntervals.length, 0);
  const pilotProgrammeCount = pilotResults.reduce((sum, row) => sum + row.programmeIntervals.length, 0);
  const network = budget.snapshot();
  const selectedCandidateCount = options.mode === "priority"
    ? prioritySelection?.candidates.length ?? 0
    : PILOT_CANDIDATES.length;
  const processedCandidateCount = options.mode === "priority"
    ? priorityProcessedCount
    : pilotResults.length;
  const collectionStatus = collectionStatusForMode(
    options.mode, pilotSuccess, priorityRowsComplete, uniqueSelected.size
  );
  const coverageStatus = uniqueSelected.size === selectedCandidateCount ? "complete" : "partial";
  const report = {
    schemaVersion: 1,
    status: collectionStatus,
    collectionStatus,
    coverageStatus,
    mode: options.mode,
    stagingOnly: true,
    productionManifestWritten: false,
    productionPointerChanged: false,
    upstreamRepository: UPSTREAM_REPOSITORY,
    upstreamCommit: UPSTREAM_COMMIT,
    metadataDigest: metadataDigest(),
    scope: {
      ...PRIORITY_PRESET_AUDIT,
      selectedUniqueFourPoolChannelFeeds: prioritySelection?.candidates.length ?? PILOT_CANDIDATES.length,
      targetCoveragePerPriorityPool: PRIORITY_POOL_QUOTA,
      actualSelectedPoolMembershipCounts: prioritySelection?.actualPoolMembershipCounts ?? null
    },
    collection: {
      candidateTotal: selectedCandidateCount,
      processedCount: processedCandidateCount,
      acceptedChannelFeeds: uniqueSelected.size,
      lastKnownGoodChannelFeedsUsed: lkgRows.size,
      unavailableChannelFeeds: Math.max(0, processedCandidateCount - uniqueSelected.size),
      queueCompleted: collectionStatus === "success"
    },
    collectedAtUTC,
    targetWindowUTC: { start: window.startUTC, end: window.endUTC },
    gates: {
      pilotSuccess,
      pilotRequestedChannelFeeds: PILOT_CANDIDATES.length,
      pilotAcceptedChannelFeeds: pilotResults.length,
      pilotAcceptedProgrammes: pilotProgrammeCount,
      prioritySelectionSuccess: options.mode === "pilot" ? null : priorityRowsComplete,
      prioritySelectedUniqueChannelFeeds: prioritySelection?.candidates.length ?? 0,
      priorityAcceptedChannelFeeds: uniqueSelected.size,
      priorityCandidateTotal: selectedCandidateCount,
      priorityProcessedCount: processedCandidateCount,
      priorityAcceptedProgrammes: acceptedProgrammeCount,
      fairPoolQuota: PRIORITY_POOL_QUOTA,
      priorityTargetCoverageCounts: prioritySelection?.targetCoverageCounts ?? null,
      priorityActualPoolMembershipCounts: prioritySelection?.actualPoolMembershipCounts ?? null,
      perPoolEligibleCandidates: prioritySelection?.eligibleCounts ?? null
    },
    network: {
      ...network,
      unknownFailedResponseBytesUpperBound: network.unknownFailedResponseBytesUpperBound,
      budgetChargedBytes: network.budgetChargedBytes,
      cachedChannelFeedsUsed: [...uniqueSelected.values()].filter((row) =>
        !networkFreshRows.some((fresh) => identityKey(fresh) === identityKey(row))).length,
      newlyCollectedChannelFeeds: networkFreshRows.length,
      cooldownSkippedChannelFeeds: cooldownSkipped.size,
      responseBytesAreDecodedPayload: true
    },
    channels: [...uniqueSelected.values()].map((row) => channelSummary(
      candidates.get(identityKey(row)),
      row,
      metricsByIdentity.get(identityKey(row)),
      null,
        networkFreshRows.some((fresh) => identityKey(fresh) === identityKey(row))
          ? "network"
          : lkgRows.has(identityKey(row)) ? "last_known_good" : "cache"
    )),
    rejectedOrDeferred: [...candidateErrors.entries()].map(([key, errorCode]) => {
      const identity = JSON.parse(key);
      return { provider: identity[0], channelID: identity[1], feedID: identity[2], errorCode };
    }),
    limits: {
      maximumUpstreamAdapters: Object.keys(APPROVED_ADAPTERS).length,
      maximumCandidateChannelFeeds: MAX_EXPANSION_CHANNELS,
      targetCoveragePerPriorityPool: PRIORITY_POOL_QUOTA,
      maximumConcurrentRequests: MAX_CONCURRENT_REQUESTS,
      minimumRequestStartSpacingMilliseconds: MIN_REQUEST_START_SPACING_MS,
      cacheTTLMilliseconds: CACHE_TTL_MS,
      successCooldownMilliseconds: SUCCESS_COOLDOWN_MS,
      failureBackoffBaseMilliseconds: FAILURE_BACKOFF_BASE_MS,
      failureBackoffMaximumMilliseconds: FAILURE_BACKOFF_MAX_MS,
      request: network.limits
    }
  };

  const successfulAttempt = collectionStatus === "success";
  const nextFailureCount = successfulAttempt ? 0 : Math.min(16, (cache?.failureCount ?? 0) + 1);
  const nextCooldownMilliseconds = successfulAttempt
    ? SUCCESS_COOLDOWN_MS
    : Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * (2 ** Math.max(0, nextFailureCount - 1)));
  const state = {
    schemaVersion: 1,
    collectorVersion: COLLECTOR_VERSION,
    upstreamCommit: UPSTREAM_COMMIT,
    metadataDigest: metadataDigest(),
    targetWindowUTC: { start: window.startUTC, end: window.endUTC },
    savedAtUTC: new Date(Date.now()).toISOString(),
    lastAttemptAtUTC: collectedAtUTC,
    nextAllowedAtUTC: new Date(Date.now() + nextCooldownMilliseconds).toISOString(),
    failureCount: nextFailureCount,
    lastOutcome: successfulAttempt ? "success" : "incomplete",
    rows: [...uniqueSelected.values()].slice(0, MAX_EXPANSION_CHANNELS),
    attemptsByIdentity
  };
  writeJsonAtomic(options.cacheFile, state, MAX_CACHE_BYTES);
  const stage = {
    schemaVersion: 1,
    stagingOnly: true,
    collectionStatus,
    coverageStatus,
    candidateTotal: selectedCandidateCount,
    processedCount: processedCandidateCount,
    productionManifestWritten: false,
    upstreamRepository: UPSTREAM_REPOSITORY,
    upstreamCommit: UPSTREAM_COMMIT,
    metadataDigest: metadataDigest(),
    targetWindowUTC: report.targetWindowUTC,
    sourcePriorityAssigned: false,
    integrationStatus: "awaiting_fixed_registry_and_reader_compatibility",
    rows: [...uniqueSelected.values()]
  };
  writeJsonAtomic(options.stageFile, stage, MAX_STAGE_BYTES);
  writeJsonAtomic(options.reportFile, report, MAX_REPORT_BYTES);
  process.stdout.write(JSON.stringify(report) + "\n");
  if (!successfulAttempt) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    const reportFile = process.argv.includes("--report-file")
      ? process.argv[process.argv.indexOf("--report-file") + 1]
      : null;
    if (reportFile) {
      try {
        writeJsonAtomic(reportFile, {
          schemaVersion: 1,
          status: "failed",
          stagingOnly: true,
          productionManifestWritten: false,
          errorCode: statusCode(error)
        }, MAX_REPORT_BYTES);
      } catch { /* keep diagnostics content-free */ }
    }
    process.stderr.write(statusCode(error) + "\n");
    process.exitCode = 1;
  });
}
