import { publicEpgGrabberSources, publicEpgLocalBulkSources } from "./sources.js";
import { boundGeneratedXML, MAX_SOURCE_XML_BYTES, XML_HEADER, XML_FOOTER, partitionGeneratedChannelXML, type GeneratedChannelXML, type XMLBudgetAdjustment } from "./generated-xml-budget.js";
import { sha256 } from "./encoding.js";
import { programmeArtworkMarkup, safeProgrammeArtworkURL } from "./xmltv.js";
import { PUBLIC_EPG_LOCAL_BASE_REPROJECTION, PUBLIC_SOURCE_LOCAL_MARKETS, publicSourceLocalXMLTVChannelID, validPublicSourceLocalIdentity,
  type PublicSourceLocalIdentity, type PublicSourceLocalMarket } from "@vocaltv/public-epg-contract";

const UPSTREAM_COMMIT = "3feb97ea3c6b1d5e8eaee468e55ff29392c74269";
const DAY = 86_400_000;
// Internal renewal JSON, not a public XML or device download allowance.
export const MAX_STAGE_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_LOCAL_CANDIDATES = 1536;
const PROGRAMME_FIELDS = new Set(["startMilliseconds", "endMilliseconds", "title", "language", "description", "artworkURL", "artworkType"]);
const SOURCE_LOCAL_AUDIT_POLICY = "all-valid-blank-xmltv-id-rows-from-eight-pinned-pluto-market-files";
const SOURCE_LOCAL_MARKET_DESCRIPTORS: Record<PublicSourceLocalMarket, { channelPath: string; blankRowsScanned: number }> = {
  us: { channelPath: "sites/pluto.tv/pluto.tv_us.channels.xml", blankRowsScanned: 221 },
  ca: { channelPath: "sites/pluto.tv/pluto.tv_ca.channels.xml", blankRowsScanned: 187 },
  uk: { channelPath: "sites/pluto.tv/pluto.tv_uk.channels.xml", blankRowsScanned: 102 },
  dk: { channelPath: "sites/pluto.tv/pluto.tv_dk.channels.xml", blankRowsScanned: 210 },
  no: { channelPath: "sites/pluto.tv/pluto.tv_no.channels.xml", blankRowsScanned: 167 },
  se: { channelPath: "sites/pluto.tv/pluto.tv_se.channels.xml", blankRowsScanned: 181 },
  es: { channelPath: "sites/pluto.tv/pluto.tv_es.channels.xml", blankRowsScanned: 104 },
  it: { channelPath: "sites/pluto.tv/pluto.tv_it.channels.xml", blankRowsScanned: 81 }
};
const SOURCE_LOCAL_MARKET_TOTAL = Object.values(SOURCE_LOCAL_MARKET_DESCRIPTORS)
  .reduce((sum, descriptor) => sum + descriptor.blankRowsScanned, 0);
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function string(value: unknown, maximum = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum
    && value === value.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}
function programmeDescription(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1_024
    && value === value.trim() && value.normalize("NFC") === value
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffe\uffff\p{Surrogate}]/u.test(value);
}
function isStagedArtworkType(value: unknown): value is "poster" | "backdrop" | "still" {
  return value === "poster" || value === "backdrop" || value === "still";
}
function escape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function timestamp(value: number): string {
  return new Date(value).toISOString().replace(/[-:T]/gu, "").slice(0, 14) + " +0000";
}

export type GrabberStageOptions = {
  localBulkAcceptance?: boolean;
  independentWindows?: boolean;
  /** The released v3 reader validates the programme leaf with its original US identity contract. */
  releasedV3?: boolean;
  /** Keep Italy tuples out of legacy buckets and replace direct placeholders with a fixed market guide. */
  omitPlutoItaly?: boolean;
  generatedPartLimits?: ReadonlyMap<string, number>;
  sourceLocalProbeCandidateKey?: string;
  /** Local-only cache assembly is separately authorized by runSupplementPublisher. */
  sourceLocalCacheAssembly?: boolean;
};

type SourceLocalRosterCandidate = Record<string, unknown> & {
  xmltvChannelID: string;
  sourceLocalIdentity: PublicSourceLocalIdentity;
};

function validSourceLocalRosterCandidate(value: unknown): value is SourceLocalRosterCandidate {
  if (!record(value) || Object.keys(value).some((key) => !["sourceID", "sourcePriority", "site", "channelPath",
    "siteID", "xmltvChannelID", "upstreamXMLTVID", "sourceLocalIdentity", "languageCodes", "categoryIDs"].includes(key))) return false;
  const identity = value.sourceLocalIdentity;
  if (!validPublicSourceLocalIdentity(identity)) return false;
  const market = SOURCE_LOCAL_MARKET_DESCRIPTORS[identity.market];
  return value.sourceID === "iptv-org:grabber:pluto.tv" && value.sourcePriority === 19
    && value.site === "pluto.tv" && value.channelPath === market.channelPath
    && value.siteID === identity.siteID && value.upstreamXMLTVID === ""
    && value.xmltvChannelID === publicSourceLocalXMLTVChannelID(identity)
    && Array.isArray(value.languageCodes) && value.languageCodes.length <= 1
    && value.languageCodes.every((code) => typeof code === "string" && /^[a-z]{2,3}$/u.test(code))
    && Array.isArray(value.categoryIDs) && value.categoryIDs.length === 0
    && value.externalIdentity === undefined;
}

function validSourceLocalAudit(value: unknown, candidates: readonly unknown[]): boolean {
  if (!record(value) || Object.keys(value).length !== 10
    || Object.keys(value).some((key) => !["generatorVersion", "policy", "maxCandidates", "markets", "blankRowsScanned",
      "invalidSiteIDRows", "sourceLocalCandidatesAvailable", "selectedCandidates", "omittedCandidates", "categories"].includes(key))
    || value.generatorVersion !== 2 || value.policy !== SOURCE_LOCAL_AUDIT_POLICY
    || value.maxCandidates !== MAX_SOURCE_LOCAL_CANDIDATES
    || !Array.isArray(value.markets) || value.markets.length !== PUBLIC_SOURCE_LOCAL_MARKETS.length
    || !Number.isSafeInteger(value.blankRowsScanned) || value.blankRowsScanned !== SOURCE_LOCAL_MARKET_TOTAL
    || value.invalidSiteIDRows !== 0
    || !Number.isSafeInteger(value.sourceLocalCandidatesAvailable)
    || value.sourceLocalCandidatesAvailable !== SOURCE_LOCAL_MARKET_TOTAL
    || value.selectedCandidates !== candidates.length || candidates.length !== SOURCE_LOCAL_MARKET_TOTAL
    || value.omittedCandidates !== 0
    || value.categories !== "unclassified; no public category relation is declared for blank rows") return false;

  const actualCounts = new Map<PublicSourceLocalMarket, number>(PUBLIC_SOURCE_LOCAL_MARKETS.map((market) => [market, 0]));
  const siteIDs = new Set<string>();
  for (const candidate of candidates) {
    if (!validSourceLocalRosterCandidate(candidate)) return false;
    const identity = candidate.sourceLocalIdentity;
    if (siteIDs.has(identity.siteID)) return false;
    siteIDs.add(identity.siteID);
    actualCounts.set(identity.market, (actualCounts.get(identity.market) ?? 0) + 1);
  }
  let aggregateScanned = 0, aggregateAvailable = 0, aggregateSelected = 0, aggregateOmitted = 0;
  for (let index = 0; index < PUBLIC_SOURCE_LOCAL_MARKETS.length; index++) {
    const market = PUBLIC_SOURCE_LOCAL_MARKETS[index]!;
    const descriptor = SOURCE_LOCAL_MARKET_DESCRIPTORS[market];
    const entry = value.markets[index];
    if (!record(entry) || Object.keys(entry).length !== 7
      || Object.keys(entry).some((key) => !["market", "channelPath", "blankRowsScanned", "invalidSiteIDRows",
        "sourceLocalCandidatesAvailable", "selectedCandidates", "omittedCandidates"].includes(key))
      || entry.market !== market || entry.channelPath !== descriptor.channelPath
      || entry.blankRowsScanned !== descriptor.blankRowsScanned
      || entry.invalidSiteIDRows !== 0
      || entry.sourceLocalCandidatesAvailable !== descriptor.blankRowsScanned
      || entry.selectedCandidates !== actualCounts.get(market)
      || entry.selectedCandidates !== descriptor.blankRowsScanned || entry.omittedCandidates !== 0) return false;
    aggregateScanned += Number(entry.blankRowsScanned);
    aggregateAvailable += Number(entry.sourceLocalCandidatesAvailable);
    aggregateSelected += Number(entry.selectedCandidates);
    aggregateOmitted += Number(entry.omittedCandidates);
  }
  return aggregateScanned === value.blankRowsScanned
    && aggregateAvailable === value.sourceLocalCandidatesAvailable
    && aggregateSelected === value.selectedCandidates
    && aggregateOmitted === value.omittedCandidates;
}

function isSHA256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function validSourceLocalCacheAssembly(scope: unknown, stage: Record<string, unknown>, approved: ReadonlyMap<string, unknown>,
  rosterBytes: Uint8Array, now: number): boolean {
  if (!record(scope) || Object.keys(scope).length !== 6
    || Object.keys(scope).some((key) => !["kind", "schemaVersion", "pinnedRosterSHA256", "baselineStageSHA256",
      "baselineMaxAgeLimitSeconds", "candidateDispositions"].includes(key))
    || scope.kind !== "source-local-cache-assembly" || scope.schemaVersion !== 1
    || scope.pinnedRosterSHA256 !== sha256(rosterBytes) || !isSHA256(scope.baselineStageSHA256)
    || !Number.isSafeInteger(scope.baselineMaxAgeLimitSeconds) || Number(scope.baselineMaxAgeLimitSeconds) < 0
    || Number(scope.baselineMaxAgeLimitSeconds) > 24 * 60 * 60
    || !Array.isArray(scope.candidateDispositions) || scope.candidateDispositions.length !== approved.size
    || stage.collectionStatus !== "cache-assembled" || stage.candidateTotal !== approved.size
    || stage.processedCount !== approved.size || stage.deferredCount !== undefined
    || stage.deferredCandidateKeys !== undefined || !Array.isArray(stage.rows)) return false;

  const dispositions = new Map<string, { outcome: string; evidenceSHA256?: string }>();
  let previousKey: string | undefined;
  for (const raw of scope.candidateDispositions) {
    if (!record(raw) || Object.keys(raw).some((key) => !["xmltvChannelID", "outcome", "evidenceSHA256"].includes(key))
      || !string(raw.xmltvChannelID) || !approved.has(raw.xmltvChannelID) || dispositions.has(raw.xmltvChannelID)
      || previousKey !== undefined && previousKey.localeCompare(raw.xmltvChannelID) >= 0
      || !(raw.outcome === "cached_baseline" || raw.outcome === "probe_accepted" || raw.outcome === "not_collected")) return false;
    previousKey = raw.xmltvChannelID;
    if (raw.outcome === "not_collected") {
      if (raw.evidenceSHA256 !== undefined) return false;
      dispositions.set(raw.xmltvChannelID, { outcome: raw.outcome });
      continue;
    }
    if (!isSHA256(raw.evidenceSHA256)
      || raw.outcome === "cached_baseline" && raw.evidenceSHA256 !== scope.baselineStageSHA256) return false;
    if (raw.outcome === "probe_accepted") {
      const candidate = approved.get(raw.xmltvChannelID);
      if (!validSourceLocalRosterCandidate(candidate)) return false;
    }
    dispositions.set(raw.xmltvChannelID, { outcome: raw.outcome, evidenceSHA256: raw.evidenceSHA256 });
  }

  const stageRows = new Map<string, Record<string, unknown>>();
  for (const raw of stage.rows) {
    if (!record(raw) || !string(raw.xmltvChannelID) || stageRows.has(raw.xmltvChannelID)) return false;
    stageRows.set(raw.xmltvChannelID, raw);
  }
  let baselineMaxAgeSeconds = 0, baselineRowCount = 0;
  for (const [key, disposition] of dispositions) {
    const row = stageRows.get(key);
    if (disposition.outcome === "not_collected") {
      if (row) return false;
      continue;
    }
    if (!row) return false;
    if (disposition.outcome === "cached_baseline") {
      const collected = typeof row.collectedAtUTC === "string" ? Date.parse(row.collectedAtUTC) : NaN;
      if (!Number.isFinite(collected) || collected > now + 60_000 || now - collected > 24 * 60 * 60_000) return false;
      baselineMaxAgeSeconds = Math.max(baselineMaxAgeSeconds, Math.max(0, Math.ceil((now - collected) / 1000)));
      baselineRowCount++;
    }
  }
  return baselineRowCount > 0 && stageRows.size === [...dispositions.values()].filter(({ outcome }) => outcome !== "not_collected").length
    && baselineMaxAgeSeconds <= Number(scope.baselineMaxAgeLimitSeconds);
}

/** Public pinned-adapter evidence only; the sole URL field is direct programme artwork. */
export function grabberStageXML(bytes: Uint8Array, rosterBytes: Uint8Array, now = Date.now(),
  options: GrabberStageOptions = {}): Map<string, Uint8Array> {
  return grabberStagePublication(bytes, rosterBytes, now, options).xmlBySource;
}

export function grabberStagePublication(bytes: Uint8Array, rosterBytes: Uint8Array, now: number,
  options: GrabberStageOptions) {
  if (bytes.byteLength > MAX_STAGE_BYTES) throw new Error("grabber_stage_size_invalid");
  if (rosterBytes.byteLength > 2 * 1024 * 1024) throw new Error("grabber_roster_size_invalid");
  let roster: unknown;
  try { roster = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rosterBytes)); }
  catch { throw new Error("grabber_roster_json_invalid"); }
  if (!record(roster) || roster.upstreamRepository !== "iptv-org/epg" || roster.upstreamCommit !== UPSTREAM_COMMIT
    || !Array.isArray(roster.candidates) || roster.candidates.length === 0 || roster.candidates.length > 4096) {
    throw new Error("grabber_roster_invalid");
  }
  const approved = new Map<string, Record<string, unknown>>();
  for (const candidate of roster.candidates) {
    if (!record(candidate) || !string(candidate.xmltvChannelID) || approved.has(candidate.xmltvChannelID)) {
      throw new Error("grabber_roster_identity_invalid");
    }
    approved.set(candidate.xmltvChannelID, candidate);
  }
  const sourceLocalCandidates = roster.sourceLocalCandidates === undefined ? [] : roster.sourceLocalCandidates;
  if (!Array.isArray(sourceLocalCandidates) || sourceLocalCandidates.length > MAX_SOURCE_LOCAL_CANDIDATES
    || sourceLocalCandidates.length > 0 && !validSourceLocalAudit(roster.sourceLocalAudit, sourceLocalCandidates)) {
    throw new Error("grabber_source_local_roster_invalid");
  }
  if (sourceLocalCandidates.length === 0 && roster.sourceLocalAudit !== undefined) {
    throw new Error("grabber_source_local_roster_invalid");
  }
  let releasedUSCandidates = 0;
  for (const candidate of sourceLocalCandidates) {
    if (!validSourceLocalRosterCandidate(candidate) || approved.has(candidate.xmltvChannelID)) {
      throw new Error("grabber_source_local_roster_invalid");
    }
    if (options.releasedV3 && (candidate.sourceLocalIdentity.market !== "us" || releasedUSCandidates++ >= 16)) continue;
    approved.set(candidate.xmltvChannelID as string, candidate);
  }
  if (approved.size > 4096) throw new Error("grabber_roster_invalid");
  let stage: unknown;
  try { stage = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("grabber_stage_json_invalid"); }
  const probeKey = options.sourceLocalProbeCandidateKey;
  const cacheAssemblyRequested = options.sourceLocalCacheAssembly === true;
  const cacheAssemblyScope = record(stage) && record(stage.scope) && stage.scope.kind === "source-local-cache-assembly";
  const scopedCandidate = typeof probeKey === "string" ? approved.get(probeKey) : undefined;
  const probeScope = record(stage) && record(stage.scope) && stage.scope.kind === "source-local-probe"
    && stage.scope.xmltvChannelID === probeKey && Object.keys(stage.scope).length === 2;
  const targetedProbe = typeof probeKey === "string" && validSourceLocalRosterCandidate(scopedCandidate)
    && probeScope;
  if (typeof probeKey === "string" && !targetedProbe) throw new Error("grabber_source_local_probe_scope_invalid");
  if (cacheAssemblyRequested !== cacheAssemblyScope || cacheAssemblyRequested && typeof probeKey === "string") {
    throw new Error("grabber_source_local_cache_assembly_scope_invalid");
  }
  if (!record(stage) || stage.schemaVersion !== 1
    || stage.upstreamRepository !== "iptv-org/epg"
    || stage.upstreamCommit !== UPSTREAM_COMMIT || !Array.isArray(stage.rows)
    || stage.rows.length === 0 || stage.rows.length > 4096) throw new Error("grabber_stage_invalid");
  if (targetedProbe) {
    if (stage.collectionStatus !== "success" || stage.candidateTotal !== 1 || stage.processedCount !== 1
      || stage.deferredCount !== undefined || stage.deferredCandidateKeys !== undefined
      || !Array.isArray(stage.rows) || stage.rows.length !== 1) throw new Error("grabber_stage_invalid");
  } else if (cacheAssemblyRequested) {
    if (sourceLocalCandidates.length === 0
      || !validSourceLocalCacheAssembly(stage.scope, stage, approved, rosterBytes, now)) {
      throw new Error("grabber_source_local_cache_assembly_invalid");
    }
  } else if (stage.collectionStatus === "success") {
    if (stage.scope !== undefined || stage.deferredCount !== undefined || stage.deferredCandidateKeys !== undefined
      || stage.candidateTotal !== approved.size || stage.processedCount !== approved.size) {
      throw new Error("grabber_stage_invalid");
    }
  } else if (stage.collectionStatus === "budgeted") {
    const deferredKeys = stage.deferredCandidateKeys;
    if (stage.scope !== undefined || !Number.isSafeInteger(stage.candidateTotal) || stage.candidateTotal !== approved.size
      || !Number.isSafeInteger(stage.processedCount) || !Number.isSafeInteger(stage.deferredCount)
      || !Array.isArray(deferredKeys) || Number(stage.deferredCount) !== deferredKeys.length || deferredKeys.length === 0
      || Number(stage.processedCount) + Number(stage.deferredCount) !== approved.size) {
      throw new Error("grabber_stage_budget_accounting_invalid");
    }
    const seenDeferred = new Set<string>();
    for (const key of deferredKeys) {
      if (!string(key) || !approved.has(key) || seenDeferred.has(key)) {
        throw new Error("grabber_stage_deferred_candidates_invalid");
      }
      seenDeferred.add(key);
    }
  } else {
    throw new Error("grabber_stage_invalid");
  }
  // Extensions start later than the shared core collection. Prefer the last
  // core window when it covers a full renewal cycle, so a later extension
  // cannot discard the core's final boundary-crossing programmes. Short
  // receipts never extend their own airings. All inputs are validated below.
  let horizon: number | undefined;
  if (options.independentWindows) {
    let coreEnd = 0, latestEnd = 0;
    for (const row of stage.rows) {
      if (!record(row) || typeof row.windowEndUTC !== "string") throw new Error("grabber_window_invalid");
      if (options.omitPlutoItaly && record(row.sourceLocalIdentity) && row.sourceLocalIdentity.market === "it") continue;
      const end = Date.parse(row.windowEndUTC);
      latestEnd = Math.max(latestEnd, end);
      if (publicEpgGrabberSources.some(source => source.id === row.sourceID)) coreEnd = Math.max(coreEnd, end);
    }
    horizon = Math.min(now + DAY, coreEnd >= now + 6 * 3_600_000 ? coreEnd : latestEnd);
  }
  const groups = new Map<string, GeneratedChannelXML[]>();
  const bulkSourceIDs = new Set<string>(options.localBulkAcceptance
    ? publicEpgLocalBulkSources.map((source) => source.id) : []);
  const identities = new Set<string>();
  const sourceLocalIdentities = new Set<string>();
  const sourceTuples = new Set<string>();
  for (const raw of stage.rows) {
    if (!record(raw)) throw new Error("grabber_row_invalid");
    const baseProjection = options.localBulkAcceptance
      ? PUBLIC_EPG_LOCAL_BASE_REPROJECTION.find((source) => source.id === raw.sourceID)
      : undefined;
    if (raw.schemaVersion !== 1 || !string(raw.sourceID) || !string(raw.site)
      || !(publicEpgGrabberSources.some((source) => source.id === raw.sourceID)
        || bulkSourceIDs.has(raw.sourceID))
      || (baseProjection ? raw.sourceSite !== "i.mjh.nz"
        : raw.sourceID !== "iptv-org:grabber:" + raw.sourceSite) || raw.site !== raw.sourceSite
      || !string(raw.xmltvChannelID) || !string(raw.sourceRevision, 64)
      || !/^[a-f0-9]{64}$/u.test(raw.sourceRevision)
      || !Array.isArray(raw.displayNames) || raw.displayNames.length === 0 || raw.displayNames.length > 3
      || !raw.displayNames.every((name) => string(name))
      || !Array.isArray(raw.programmeIntervals) || raw.programmeIntervals.length === 0
      || raw.programmeIntervals.length > 200) throw new Error("grabber_row_invalid");
    const candidate = approved.get(raw.xmltvChannelID);
    if (!candidate || candidate.sourceID !== raw.sourceID || candidate.site !== raw.site
      || candidate.siteID !== raw.siteID
      || candidate.sourceLocalIdentity !== undefined && !validSourceLocalRosterCandidate(candidate)
      || typeof probeKey === "string" && raw.xmltvChannelID !== probeKey) throw new Error("grabber_roster_mismatch");
    if (bulkSourceIDs.has(raw.sourceID)
      && (raw.sourceLocalIdentity !== undefined || !string(raw.siteID)
        || (baseProjection ? candidate.channelPath !== `sites/i.mjh.nz/i.mjh.nz_${baseProjection.map}.channels.xml`
          || !raw.siteID.startsWith(baseProjection.path + "#")
          || raw.siteID.split("#").length !== 2
          : !localBulkMapPathMatches(raw.site, candidate.channelPath))
        || !(raw.responseAttribution === "shared-bulk"
          || (raw.responseAttribution === "single-public-guide"
            && validSinglePublicGuideProof(raw)))
        || (raw.site === "dstv.com" && !/^zaf#\d{1,6}$/u.test(raw.siteID))
        || !Number.isSafeInteger(raw.requestCount) || Number(raw.requestCount) < 1 || Number(raw.requestCount) > 8
        || !Array.isArray(raw.responseStatusCodes) || raw.responseStatusCodes.length !== raw.requestCount
        || raw.responseStatusCodes.some((status) => status !== 200)
        || raw.unknownFailedResponseBytesUpperBound !== 0)) throw new Error("bulk_stage_proof_invalid");
    let identity: string;
    let v5Only = false;
    const sourceLocalCandidate = candidate.sourceLocalIdentity !== undefined;
    if (sourceLocalCandidate) {
      const local = candidate.sourceLocalIdentity as PublicSourceLocalIdentity;
      if (raw.externalIdentity !== undefined || !validPublicSourceLocalIdentity(raw.sourceLocalIdentity)
        || JSON.stringify(raw.sourceLocalIdentity) !== JSON.stringify(local)
        || raw.responseIdentityMatched !== true || raw.requestCount !== 1
        || !Array.isArray(raw.responseStatusCodes) || raw.responseStatusCodes.length !== 1 || raw.responseStatusCodes[0] !== 200
        || typeof raw.decodedResponseBytes !== "number" || !Number.isSafeInteger(raw.decodedResponseBytes) || raw.decodedResponseBytes < 0
        || raw.decodedResponseBytes > 1_000_000 || raw.unknownFailedResponseBytesUpperBound !== 0
        || !Array.isArray(raw.languageCodes) || JSON.stringify(raw.languageCodes) !== JSON.stringify(candidate.languageCodes)
        || !Array.isArray(raw.categoryIDs) || raw.categoryIDs.length !== 0
        || raw.xmltvChannelID !== publicSourceLocalXMLTVChannelID(local)) throw new Error("grabber_source_local_identity_invalid");
      v5Only = local.market === "it";
      identity = raw.xmltvChannelID;
      if (sourceLocalIdentities.has(identity)) throw new Error("grabber_identity_invalid");
      sourceLocalIdentities.add(identity);
    } else {
      if (raw.sourceLocalIdentity !== undefined || !record(raw.externalIdentity) || raw.externalIdentity.provider !== "iptv-org"
        || !string(raw.externalIdentity.channelID)
        || !(raw.externalIdentity.feedID === null || string(raw.externalIdentity.feedID))
        || !record(candidate.externalIdentity)
        || candidate.externalIdentity.provider !== raw.externalIdentity.provider
        || candidate.externalIdentity.channelID !== raw.externalIdentity.channelID
        || candidate.externalIdentity.feedID !== raw.externalIdentity.feedID) throw new Error("grabber_roster_mismatch");
      identity = raw.externalIdentity.channelID
        + (raw.externalIdentity.feedID === null ? "" : "@" + raw.externalIdentity.feedID);
      if (raw.xmltvChannelID !== identity || identities.has(identity)) throw new Error("grabber_identity_invalid");
      identities.add(identity);
    }
    if (sourceTuples.has(raw.sourceID + "\u001f" + raw.xmltvChannelID)) throw new Error("grabber_identity_invalid");
    sourceTuples.add(raw.sourceID + "\u001f" + raw.xmltvChannelID);
    const collected = typeof raw.collectedAtUTC === "string" ? Date.parse(raw.collectedAtUTC) : NaN;
    const start = typeof raw.windowStartUTC === "string" ? Date.parse(raw.windowStartUTC) : NaN;
    const end = typeof raw.windowEndUTC === "string" ? Date.parse(raw.windowEndUTC) : NaN;
    if (!Number.isFinite(collected) || collected > now + 60_000 || now - collected > 36 * 60 * 60_000
      || !Number.isFinite(start) || !Number.isFinite(end) || end - start !== DAY
      || end <= now || start > now + DAY) throw new Error("grabber_window_invalid");
    const programmes: string[] = [];
    for (const item of raw.programmeIntervals) {
      if (!record(item) || Object.keys(item).some((key) => !PROGRAMME_FIELDS.has(key))
        || !string(item.title) || !Number.isSafeInteger(item.startMilliseconds)
        || !Number.isSafeInteger(item.endMilliseconds) || typeof item.startMilliseconds !== "number"
        || typeof item.endMilliseconds !== "number" || item.endMilliseconds <= item.startMilliseconds
        || item.endMilliseconds - item.startMilliseconds > DAY || item.endMilliseconds <= start
        || item.startMilliseconds >= end || !(item.language === "" || string(item.language, 16))
        || item.description !== undefined && !programmeDescription(item.description)
        || item.artworkURL !== undefined && safeProgrammeArtworkURL(item.artworkURL) === null
        || item.artworkType !== undefined
          && (!isStagedArtworkType(item.artworkType)
            || item.artworkURL === undefined || safeProgrammeArtworkURL(item.artworkURL) === null)) {
        throw new Error("grabber_programme_invalid");
      }
      if (options.omitPlutoItaly && v5Only) continue;
      // Do not truncate a crossing airing: changing its end breaks exact-airing artwork matching.
      if (horizon !== undefined && end < horizon && item.endMilliseconds > end) continue;
      const language = item.language ? ` lang="${escape(item.language as string)}"` : "";
      const description = item.description ? `<desc>${escape(item.description as string)}</desc>` : "";
      const artworkURL = item.artworkURL === undefined ? null : safeProgrammeArtworkURL(item.artworkURL);
      const artworkType = isStagedArtworkType(item.artworkType) ? item.artworkType : undefined;
      const artwork = artworkURL ? programmeArtworkMarkup({ artworkURL, artworkType }) : "";
      programmes.push(`<programme channel="${escape(identity)}" start="${timestamp(item.startMilliseconds)}"`
        + ` stop="${timestamp(item.endMilliseconds)}"><title${language}>${escape(item.title)}</title>`
        + `${description}${artwork}</programme>`);
    }
    if (programmes.length === 0) continue;
    const channel = `<channel id="${escape(identity)}">`
      + raw.displayNames.map((name) => `<display-name>${escape(name as string)}</display-name>`).join("") + "</channel>";
    const group = groups.get(raw.sourceID) ?? [];
    group.push({ channel, programmes });
    groups.set(raw.sourceID, group);
  }
  const xmlBudgetAdjustments: XMLBudgetAdjustment[] = [];
  const xmlBySource = new Map<string, Uint8Array>(), partitionedSources = new Map<string, Uint8Array[]>();
  for (const [id, group] of groups) {
    if (options.generatedPartLimits) {
      const limit = options.generatedPartLimits.get(id);
      if (!limit || limit > MAX_SOURCE_XML_BYTES) throw new Error("supplement_generated_xml_part_limit_invalid");
      partitionedSources.set(id, partitionGeneratedChannelXML(group, limit));
      continue;
    }
    const { xml, adjustment } = boundGeneratedXML(id, XML_HEADER
      + group.map((row) => row.channel).join("") + group.flatMap((row) => row.programmes).join("") + XML_FOOTER);
    if (adjustment) xmlBudgetAdjustments.push(adjustment);
    xmlBySource.set(id, xml);
  }
  return { xmlBySource, partitionedSources, xmlBudgetAdjustments,
    validUntil: horizon === undefined ? undefined : new Date(horizon).toISOString() };
}

function validSinglePublicGuideProof(raw: Record<string, unknown>): boolean {
  const compactGuide = raw.site === "tvpassport.com" || raw.site === "gigatv.3bbtv.co.th"
    || raw.site === "programtv.onet.pl" || raw.site === "tvireland.ie" || raw.site === "maxstream.tv"
    || raw.site === "rtmklik.rtm.gov.my";
  const partLimit = raw.site === "airtelxstream.in" ? 1024 ** 2
    : compactGuide ? 512 * 1024 : 0;
  return partLimit > 0 && typeof raw.decodedResponseBytes === "number"
    && Number.isSafeInteger(raw.decodedResponseBytes) && raw.decodedResponseBytes > 0
    && typeof raw.requestCount === "number" && raw.decodedResponseBytes <= raw.requestCount * partLimit;
}

function localBulkMapPathMatches(site: string, channelPath: unknown): boolean {
  const suffixes = site === "teliatv.ee" ? ["_en", "_et", "_ru"]
    : site === "dstv.com" ? ["_za"]
    : site === "rthk.hk" || site === "starhubtvplus.com" ? ["_en"] : [""];
  return suffixes.some((suffix) => channelPath === `sites/${site}/${site}${suffix}.channels.xml`);
}
