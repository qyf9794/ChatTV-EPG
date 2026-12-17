import { readFileSync } from "node:fs";

export const COLLECTOR_VERSION = 2;
export const UPSTREAM_REPOSITORY = "iptv-org/epg";
export const UPSTREAM_COMMIT = "3feb97ea3c6b1d5e8eaee468e55ff29392c74269";
export const MAX_EXPANSION_CHANNELS = 500;
export const PRIORITY_POOL_QUOTA = 2;
export const MIN_REQUEST_START_SPACING_MS = 1_000;
export const MAX_CONCURRENT_REQUESTS = 1;
export const MAX_STAGE_BYTES = 16 * 1024 * 1024;
export const MAX_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_REPORT_BYTES = 4 * 1024 * 1024;

export const CATEGORY_IDS = Object.freeze([
  "animation", "auto", "business", "classic", "comedy", "cooking", "culture",
  "documentary", "education", "entertainment", "family", "general", "interactive",
  "kids", "legislative", "lifestyle", "movies", "music", "news", "outdoor",
  "public", "relax", "religious", "science", "series", "shop", "sports",
  "travel", "weather", "xxx"
]);

// Historical v2 workflows keep their original fixed 500-row input. The
// expanded v3 supplement uses priority-candidates.json through its own preset.
const publicPreset = JSON.parse(readFileSync(new URL("./legacy-v2-candidates.json", import.meta.url), "utf8"));
if (publicPreset.schemaVersion !== 1
  || publicPreset.upstreamRepository !== UPSTREAM_REPOSITORY
  || publicPreset.upstreamCommit !== UPSTREAM_COMMIT
  || !Array.isArray(publicPreset.candidates)
  || publicPreset.candidates.length !== MAX_EXPANSION_CHANNELS) {
  throw new Error("pilot_public_candidate_preset_invalid");
}

export const PRIORITY_PRESET_AUDIT = Object.freeze({
  ...publicPreset.audit,
  publicMetadataSHA256: publicPreset.publicMetadataSHA256
});

export const PRIORITY_POOL_MEMBERSHIP_COUNTS = Object.freeze({
  english: 302,
  chinese: 88,
  sports: 43,
  movies: 172
});

function candidate(row) {
  const expectedPriority = row.site === "tv.cctv.com" ? 18 : row.site === "pluto.tv" ? 19 : null;
  if (!expectedPriority || row.sourceID !== "iptv-org:grabber:" + row.site
    || row.sourcePriority !== expectedPriority
    || typeof row.channelPath !== "string"
    || !row.externalIdentity || row.externalIdentity.provider !== "iptv-org"
    || row.xmltvChannelID !== row.externalIdentity.channelID + "@" + row.externalIdentity.feedID
    || !Array.isArray(row.languageCodes) || !Array.isArray(row.categoryIDs)) {
    throw new Error("pilot_public_candidate_record_invalid");
  }
  return Object.freeze({
    site: row.site,
    channelPath: row.channelPath,
    xmltvChannelID: row.xmltvChannelID,
    externalIdentity: Object.freeze({ ...row.externalIdentity }),
    siteID: row.siteID,
    languageCodes: Object.freeze([...row.languageCodes]),
    categoryIDs: Object.freeze([...row.categoryIDs]),
    sourceID: row.sourceID,
    sourcePriority: row.sourcePriority
  });
}

export const PRIORITY_CANDIDATES = Object.freeze(publicPreset.candidates.map(candidate));
export const PILOT_CANDIDATES = Object.freeze([
  "CCTV5.cn@SD",
  "PlutoTVCompetition.us@SD",
  "70sCinema.us@SD"
].map((xmltvChannelID) => {
  const match = PRIORITY_CANDIDATES.find((row) => row.xmltvChannelID === xmltvChannelID);
  if (!match) throw new Error("pilot_smoke_candidate_missing");
  return match;
}));
export const PRIORITY_POOLS = Object.freeze(["english", "chinese", "sports", "movies"]);

const approvedChannelPaths = (site) => Object.freeze([...new Set(
  PRIORITY_CANDIDATES.filter((row) => row.site === site).map((row) => row.channelPath)
)].sort());

export const APPROVED_ADAPTERS = Object.freeze({
  "tv.cctv.com": Object.freeze({
    allowedHost: "api.cntv.cn",
    sourceID: "iptv-org:grabber:tv.cctv.com",
    sourcePriority: 18,
    configPath: "sites/tv.cctv.com/tv.cctv.com.config.js",
    channelPaths: approvedChannelPaths("tv.cctv.com")
  }),
  "pluto.tv": Object.freeze({
    allowedHost: "api.pluto.tv",
    sourceID: "iptv-org:grabber:pluto.tv",
    sourcePriority: 19,
    configPath: "sites/pluto.tv/pluto.tv.config.js",
    channelPaths: approvedChannelPaths("pluto.tv")
  })
});

if (PRIORITY_PRESET_AUDIT.exactChannelFeedsMatched !== 724
  || PRIORITY_PRESET_AUDIT.ambiguousSiteMappingsExcluded !== 26
  || PRIORITY_PRESET_AUDIT.outsidePriorityPoolsDeferred !== 198
  || PRIORITY_PRESET_AUDIT.eligibleFourPoolUnique !== MAX_EXPANSION_CHANNELS
  || JSON.stringify(PRIORITY_PRESET_AUDIT.poolUniqueMembershipCounts) !== JSON.stringify(PRIORITY_POOL_MEMBERSHIP_COUNTS)) {
  throw new Error("pilot_public_candidate_audit_mismatch");
}
