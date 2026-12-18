import { readFileSync } from "node:fs";
import { CATEGORY_IDS } from "./preset.mjs";

export const COLLECTOR_VERSION = 5;
export const UPSTREAM_REPOSITORY = "iptv-org/epg";
export const UPSTREAM_COMMIT = "3feb97ea3c6b1d5e8eaee468e55ff29392c74269";
export const MAX_CANDIDATES = 4096;
export const MAX_SOURCE_LOCAL_CANDIDATES = 1536;
export const SOURCE_LOCAL_MARKETS = Object.freeze(["us", "ca", "uk", "dk", "no", "se", "es", "it"]);
export const PRIORITY_POOL_QUOTA = 2;
export const MAX_CONCURRENT_REQUESTS = 1;
export const MIN_REQUEST_START_SPACING_MS = 1_000;
// Internal renewal JSON handoff; match the publisher and Python renewal reader.
export const MAX_STAGE_BYTES = 32 * 1024 * 1024;
export const MAX_CACHE_BYTES = 64 * 1024 * 1024;
export const MAX_REPORT_BYTES = 4 * 1024 * 1024;

const SOURCE_REGISTRY = Object.freeze({
  "tv.cctv.com": { sourceID: "iptv-org:grabber:tv.cctv.com", sourcePriority: 18, kind: "per-channel", host: "api.cntv.cn", configPath: "sites/tv.cctv.com/tv.cctv.com.config.js" },
  "pluto.tv": { sourceID: "iptv-org:grabber:pluto.tv", sourcePriority: 19, kind: "per-channel", host: "api.pluto.tv", configPath: "sites/pluto.tv/pluto.tv.config.js" },
  "i.mjh.nz": { sourceID: "iptv-org:grabber:i.mjh.nz", sourcePriority: 20, kind: "bulk-xml", host: "raw.githubusercontent.com", configPath: "sites/i.mjh.nz/i.mjh.nz.config.js" },
  "sky.co.nz": { sourceID: "iptv-org:grabber:sky.co.nz", sourcePriority: 21, kind: "group-day", host: "api.skyone.co.nz", configPath: "sites/sky.co.nz/sky.co.nz.config.js" },
  "tvguide.com": { sourceID: "iptv-org:grabber:tvguide.com", sourcePriority: 22, kind: "schedule-pages", host: "backend.tvguide.com", configPath: "sites/tvguide.com/tvguide.com.config.js", providerID: "9100001138" }
});

const publicPreset = JSON.parse(readFileSync(new URL("./priority-candidates.json", import.meta.url), "utf8"));
if (publicPreset.schemaVersion !== 2
  || publicPreset.upstreamRepository !== UPSTREAM_REPOSITORY
  || publicPreset.upstreamCommit !== UPSTREAM_COMMIT
  || !Array.isArray(publicPreset.candidates)
  || publicPreset.candidates.length === 0
  || publicPreset.candidates.length > MAX_CANDIDATES
  || publicPreset.audit?.candidateCount !== publicPreset.candidates.length
  || publicPreset.sourceLocalAudit?.generatorVersion !== 2
  || publicPreset.sourceLocalAudit?.maxCandidates !== MAX_SOURCE_LOCAL_CANDIDATES
  || publicPreset.sourceLocalAudit?.selectedCandidates !== publicPreset.sourceLocalCandidates?.length
  || publicPreset.sourceLocalAudit?.sourceLocalCandidatesAvailable !== publicPreset.sourceLocalCandidates?.length
  || publicPreset.sourceLocalAudit?.omittedCandidates !== 0
  || publicPreset.sourceLocalAudit?.invalidSiteIDRows !== 0
  || publicPreset.sourceLocalAudit?.blankRowsScanned !== publicPreset.sourceLocalCandidates?.length
  || publicPreset.sourceLocalAudit?.policy !== "all-valid-blank-xmltv-id-rows-from-eight-pinned-pluto-market-files"
  || publicPreset.sourceLocalAudit?.categories !== "unclassified; no public category relation is declared for blank rows"
  || !Array.isArray(publicPreset.sourceLocalAudit?.markets)
  || publicPreset.sourceLocalAudit.markets.length !== SOURCE_LOCAL_MARKETS.length
  || publicPreset.sourceLocalAudit.markets.some((audit, index) =>
    audit.market !== SOURCE_LOCAL_MARKETS[index]
    || audit.channelPath !== `sites/pluto.tv/pluto.tv_${audit.market}.channels.xml`
    || audit.selectedCandidates !== publicPreset.sourceLocalCandidates?.filter(row => row.sourceLocalIdentity?.market === audit.market).length
    || audit.blankRowsScanned !== audit.selectedCandidates || audit.sourceLocalCandidatesAvailable !== audit.selectedCandidates
    || audit.omittedCandidates !== 0 || audit.invalidSiteIDRows !== 0)
  || !Array.isArray(publicPreset.sourceLocalCandidates)
  || publicPreset.sourceLocalCandidates.length === 0
  || publicPreset.sourceLocalCandidates.length > MAX_SOURCE_LOCAL_CANDIDATES) {
  throw new Error("supplement_public_candidate_preset_invalid");
}

export const APPROVED_ADAPTERS = Object.freeze(Object.fromEntries(Object.entries(SOURCE_REGISTRY).map(([site, adapter]) => {
  const channelPaths = [...new Set([...publicPreset.candidates, ...publicPreset.sourceLocalCandidates]
    .filter((row) => row.site === site).map((row) => row.channelPath))].sort();
  const sitePaths = site === "i.mjh.nz"
    ? [...new Set(publicPreset.candidates.filter((row) => row.site === site).map((row) => row.siteID.split("#", 1)[0]))].sort()
    : [];
  return [site, Object.freeze({ ...adapter, channelPaths: Object.freeze(channelPaths), sitePaths: Object.freeze(sitePaths) })];
})));

function validLanguageCode(value) {
  return typeof value === "string" && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/u.test(value);
}

function validChannelPath(site, path) {
  if (typeof path !== "string" || path.includes("..") || path.startsWith("/")) return false;
  return APPROVED_ADAPTERS[site]?.channelPaths.includes(path) === true;
}

function validCandidate(row) {
  const adapter = SOURCE_REGISTRY[row?.site];
  const identity = row?.externalIdentity;
  if (!adapter || row.sourceID !== adapter.sourceID || row.sourcePriority !== adapter.sourcePriority
    || !validChannelPath(row.site, row.channelPath)
    || !Array.isArray(row.languageCodes) || !row.languageCodes.every(validLanguageCode)
    || !Array.isArray(row.categoryIDs) || !row.categoryIDs.every((id) => CATEGORY_IDS.includes(id))) return false;
  if (row.sourceLocalIdentity !== undefined) {
    const local = row.sourceLocalIdentity;
    const pathMarket = /^sites\/pluto\.tv\/pluto\.tv_([a-z]{2,5})\.channels\.xml$/u.exec(row.channelPath)?.[1];
    const expectedID = local && typeof local === "object"
      ? `source-local:${local.provider}:${local.market}:${local.siteID}` : "";
    if (row.site !== "pluto.tv" || row.sourceID !== "iptv-org:grabber:pluto.tv" || identity !== undefined
      || !local || Object.keys(local).length !== 3
      || Object.keys(local).some((key) => !["provider", "market", "siteID"].includes(key))
      || local.provider !== "pluto.tv" || !SOURCE_LOCAL_MARKETS.includes(local.market) || pathMarket !== local.market
      || typeof local.siteID !== "string" || !/^[a-f0-9]{24}$/u.test(local.siteID)
      || local.siteID !== row.siteID || !/^source-local:pluto\.tv:(?:us|ca|uk|dk|no|se|es|it):[a-f0-9]{24}$/u.test(expectedID)
      || row.xmltvChannelID !== expectedID || row.upstreamXMLTVID !== ""
      || row.categoryIDs.length !== 0) return false;
    return true;
  }
  if (row.upstreamXMLTVID !== undefined || !identity || identity.provider !== "iptv-org"
    || typeof identity.channelID !== "string" || !identity.channelID.trim()
    || typeof identity.feedID !== "string" || !identity.feedID.trim()
    || row.xmltvChannelID !== `${identity.channelID}@${identity.feedID}`
    || typeof row.siteID !== "string" || !row.siteID.trim()
    || /^(?:https?:)?\/\//iu.test(row.siteID)) return false;
  if (row.site === "i.mjh.nz") {
    const [sitePath, channelID, ...extra] = row.siteID.split("#");
    const excluded = new Set(["Plex/us", "PlutoTV/us", "SamsungTVPlus/us", "SamsungTVPlus/gb", "SamsungTVPlus/in", "au/Sydney/epg"]);
    if (extra.length || !channelID || excluded.has(sitePath) || !APPROVED_ADAPTERS[row.site]?.sitePaths.includes(sitePath)) return false;
    const pathToMap = sitePath.startsWith("Plex/") ? "sites/i.mjh.nz/i.mjh.nz_plex.channels.xml"
      : sitePath.startsWith("PlutoTV/") ? "sites/i.mjh.nz/i.mjh.nz_pluto.channels.xml"
      : sitePath.startsWith("SamsungTVPlus/") ? "sites/i.mjh.nz/i.mjh.nz_samsung.channels.xml"
      : sitePath.startsWith("Roku/") ? "sites/i.mjh.nz/i.mjh.nz_roku.channels.xml"
      : sitePath.startsWith("SkyGo/") ? "sites/i.mjh.nz/i.mjh.nz_skygo.channels.xml"
      : sitePath.startsWith("SkySportNow/") ? "sites/i.mjh.nz/i.mjh.nz_skysportnow.channels.xml"
      : sitePath.startsWith("Flash/") ? "sites/i.mjh.nz/i.mjh.nz_flash.channels.xml"
      : sitePath.startsWith("Foxtel/") ? "sites/i.mjh.nz/i.mjh.nz_foxtel.channels.xml"
      : sitePath.startsWith("au/") ? "sites/i.mjh.nz/i.mjh.nz_au.channels.xml"
      : null;
    if (pathToMap !== row.channelPath) return false;
  } else if (row.site === "sky.co.nz") {
    if (!/^\d{1,6}$/u.test(row.siteID)) return false;
  } else if (row.site === "tvguide.com") {
    if (!/^\d{1,16}$/u.test(row.siteID)) return false;
  } else if (!/^https?:/iu.test(row.siteID) && /[\r\n]/u.test(row.siteID)) return false;
  return true;
}

export const PRIORITY_CANDIDATES = Object.freeze(publicPreset.candidates.map((row) => {
  if (!validCandidate(row)) throw new Error("supplement_public_candidate_record_invalid");
  return Object.freeze({ ...row, externalIdentity: Object.freeze({ ...row.externalIdentity }),
    languageCodes: Object.freeze([...row.languageCodes]), categoryIDs: Object.freeze([...row.categoryIDs]) });
}));
export const SOURCE_LOCAL_CANDIDATES = Object.freeze(publicPreset.sourceLocalCandidates.map((row) => {
  if (!validCandidate(row)) throw new Error("supplement_source_local_candidate_record_invalid");
  return Object.freeze({ ...row, sourceLocalIdentity: Object.freeze({ ...row.sourceLocalIdentity }),
    languageCodes: Object.freeze([...row.languageCodes]), categoryIDs: Object.freeze([...row.categoryIDs]) });
}));
export const ALL_CANDIDATES = Object.freeze([...PRIORITY_CANDIDATES, ...SOURCE_LOCAL_CANDIDATES]);

const identityKeys = PRIORITY_CANDIDATES.map((row) => `${row.externalIdentity.channelID}\u001f${row.externalIdentity.feedID}`);
if (new Set(identityKeys).size !== PRIORITY_CANDIDATES.length) throw new Error("supplement_public_candidate_duplicate");
const sourceLocalKeys = SOURCE_LOCAL_CANDIDATES.map((row) => row.xmltvChannelID);
if (new Set(SOURCE_LOCAL_CANDIDATES.map(row => row.siteID)).size !== SOURCE_LOCAL_CANDIDATES.length
  || new Set(sourceLocalKeys).size !== SOURCE_LOCAL_CANDIDATES.length
  || SOURCE_LOCAL_CANDIDATES.some((row) => identityKeys.includes(row.xmltvChannelID))) {
  throw new Error("supplement_source_local_candidate_duplicate");
}

export const PRIORITY_POOL_MEMBERSHIP_COUNTS = Object.freeze(Object.fromEntries(
  ["english", "chinese", "sports", "movies"].map((pool) => [pool,
    ALL_CANDIDATES.filter((row) => candidatePools(row).includes(pool)).length])
));

export function candidatePools(row) {
  const languages = new Set(row.languageCodes.map((code) => code.toLowerCase()));
  const categories = new Set(row.categoryIDs);
  const pools = new Set();
  if (languages.has("eng") || languages.has("en")) pools.add("english");
  if (["zh", "zho", "chi", "cmn", "yue"].some((code) => languages.has(code))) pools.add("chinese");
  if (categories.has("sports")) pools.add("sports");
  if (categories.has("movies")) pools.add("movies");
  return ["english", "chinese", "sports", "movies"].filter((pool) => pools.has(pool));
}

export const PILOT_CANDIDATES = Object.freeze(["CCTV5.cn@SD", "PlutoTVCompetition.us@SD", "70sCinema.us@SD"]
  .map((xmltvChannelID) => {
    const row = PRIORITY_CANDIDATES.find((candidate) => candidate.xmltvChannelID === xmltvChannelID);
    if (!row) throw new Error("supplement_pilot_candidate_missing");
    return row;
  }));

export const PRIORITY_PRESET_AUDIT = Object.freeze({ ...publicPreset.audit, publicMetadataSHA256: publicPreset.publicMetadataSHA256 });
export const SOURCE_LOCAL_PRESET_AUDIT = Object.freeze({ ...publicPreset.sourceLocalAudit });
