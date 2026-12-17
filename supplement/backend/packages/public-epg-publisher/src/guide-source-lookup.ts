import { PUBLIC_EPG_LIMITS, validPublicEpgSourceID, type PublicGuideCandidate, type PublicGuideCandidatePosting } from "@vocaltv/public-epg-contract";
import { sha256 } from "./encoding.js";
import { buildGuideCandidateRecords } from "./guide-candidates.js";
import { buildChannelSeeds } from "./identity.js";
import { fetchFixed } from "./publish.js";
import { publicGuideCandidatesSource, publicMetadataSources } from "./sources.js";

const HOUR_MS = 3_600_000;
const ERROR_COOLDOWN_MS = 60_000;
const HASH = /^[a-f0-9]{64}$/u;
const REPUBLISHED_I_MJH_SOURCES = new Set([
  "public-f052ed19cc993c717cc4e430", "public-68cf04206c85720419d2d391", "public-5f12e5943977c123ae609757"
]);
const REQUEST_FIELDS = new Set(["operation", "feedHash", "channelHash", "feedProved", "nameHashes"]);
type Request = {
  operation: "guide-sources";
  feedHash?: string;
  channelHash?: string;
  feedProved: boolean;
  nameHashes: string[];
};
type DemandRoute = { site: string; siteID: string; sourceID: string; routeID: string; directoryName?: string;
  publishedOnly?: boolean; readyUntil?: number };
type DemandRoutes = DemandRoute | readonly DemandRoute[] | null;
type ResolveDemandRoutes = (publicKey: string) => DemandRoutes | Promise<DemandRoutes>;

function validRequest(body: unknown): body is Request {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  return value.operation === "guide-sources" && Object.keys(value).every(field => REQUEST_FIELDS.has(field))
    && (value.channelHash === undefined || (typeof value.channelHash === "string" && HASH.test(value.channelHash)))
    && (value.feedHash === undefined || (typeof value.feedHash === "string" && HASH.test(value.feedHash)
      && value.channelHash !== undefined))
    && typeof value.feedProved === "boolean" && (!value.feedProved || value.feedHash !== undefined)
    && Array.isArray(value.nameHashes) && value.nameHashes.length <= 3
    && value.nameHashes.every(hash => typeof hash === "string" && HASH.test(hash))
    && (value.channelHash !== undefined || value.nameHashes.length > 0);
}

function selectSources(index: ReadonlyMap<string, PublicGuideCandidatePosting>, request: Request) {
  const byFeed = request.feedHash ? index.get(request.feedHash) : undefined;
  if (byFeed?.term.startsWith("id:") && sha256(`channel:${byFeed.candidates[0]?.channelID}`) === request.channelHash) {
    return { match: "feed" as const, candidates: byFeed.candidates, truncated: byFeed.ambiguous };
  }
  const byChannel = request.channelHash ? index.get(request.channelHash) : undefined;
  const knownChannel = byChannel?.term.startsWith("channel:") ? byChannel : undefined;
  if (!request.feedHash && knownChannel) {
    return { match: "channel" as const, candidates: knownChannel.candidates, truncated: knownChannel.ambiguous };
  }
  const constrainFeed = request.feedHash && (request.feedProved || knownChannel);
  const candidates = new Map<string, PublicGuideCandidate>();
  let truncated = false;
  for (const hash of new Set(request.nameHashes)) {
    const posting = index.get(hash);
    if (!posting?.term.startsWith("name:")) continue;
    truncated ||= posting.ambiguous;
    for (const candidate of posting.candidates) {
      if (constrainFeed && candidate.channelID && (sha256(`channel:${candidate.channelID}`) !== request.channelHash
        || (candidate.feedID && sha256(`id:${candidate.channelID}@${candidate.feedID}`) !== request.feedHash))) continue;
      candidates.set(JSON.stringify(candidate), candidate);
    }
  }
  const limit = PUBLIC_EPG_LIMITS.maxGuideCandidatesPerPosting;
  return { match: "name" as const, candidates: [...candidates.values()].slice(0, limit),
    truncated: truncated || candidates.size > limit };
}

/** The in-process cache contains only the fixed public directory, never request keys or identities. */
export function createGuideSourceLookup(options: { fetchImpl?: typeof fetch; now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  type Directory = Map<string, PublicGuideCandidatePosting>;
  let cache: { directory: Directory; loadedAt: number } | undefined;
  let flight: Promise<Directory> | undefined;
  let retryAt = 0;
  async function readDirectory(): Promise<Directory> {
    const load = async (source: typeof publicMetadataSources[0 | 1] | typeof publicGuideCandidatesSource, limit: number) => {
      const result = await fetchFixed(source.publicURL, source.allowedRedirectHosts,
        Math.min(limit, source.maximumBytes), {}, options.fetchImpl);
      if (result.kind !== "modified") throw new Error("guide_source_payload_missing");
      const rows: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.body));
      if (!Array.isArray(rows) || rows.length === 0 || rows.length > PUBLIC_EPG_LIMITS.maxGuideSourceRows) {
        throw new Error("guide_source_payload_invalid");
      }
      return rows;
    };
    const [channels, feeds, guides] = await Promise.all([
      load(publicMetadataSources[0], 16 * 1024 * 1024),
      load(publicMetadataSources[1], 16 * 1024 * 1024),
      load(publicGuideCandidatesSource, 32 * 1024 * 1024)
    ]);
    const records = buildGuideCandidateRecords(guides, buildChannelSeeds(channels, feeds, []));
    if (!records.length) throw new Error("guide_source_payload_invalid");
    return new Map(records.map(({ hash, value }) => [hash, value]));
  }
  async function getDirectory() {
    const instant = now();
    if (cache && instant - cache.loadedAt < HOUR_MS) return cache.directory;
    if (instant >= retryAt) {
      flight ??= readDirectory().then(directory => {
        cache = { directory, loadedAt: now() };
        return directory;
      }).catch((error: unknown) => {
        retryAt = now() + ERROR_COOLDOWN_MS;
        throw error;
      }).finally(() => { flight = undefined; });
      try { return await flight; } catch { /* Use last good public directory during a bounded outage. */ }
    }
    if (cache && instant - cache.loadedAt < 6 * HOUR_MS) return cache.directory;
    return null;
  }
  return async (body: unknown, resolveDemandRoutes?: ResolveDemandRoutes) => {
    if (!validRequest(body)) return { status: 400, body: { ok: false, error: "epg_demand_request_invalid" } };
    const directory = await getDirectory();
    if (!directory) return { status: 503, body: { ok: false, error: "guide_sources_unavailable" } };
    const result = selectSources(directory, body);
    if (body.feedProved && result.match === "feed" && resolveDemandRoutes) {
      const identity = result.candidates[0];
      const publicKey = identity?.channelID && identity.feedID ? `${identity.channelID}@${identity.feedID}` : null;
      const resolved = publicKey ? await resolveDemandRoutes(publicKey) : null;
      const routes = Array.isArray(resolved) ? resolved : resolved ? [resolved] : [];
      if (routes.length && identity?.channelID && identity.feedID) {
        const candidates = [...result.candidates];
        const instant = now();
        const freshUntil = (route: DemandRoute) => {
          const expiry = route.readyUntil;
          return typeof expiry === "number" && Number.isSafeInteger(expiry) && expiry > instant
            && expiry <= instant + 6 * HOUR_MS ? expiry : undefined;
        };
        const routeValid = (route: DemandRoute) => !!route
          && typeof route.site === "string" && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(route.site)
          && typeof route.siteID === "string" && route.siteID.length > 0 && route.siteID.length <= 256
          && !/[\u0000-\u001f\u007f-\u009f]/u.test(route.siteID) && !route.siteID.includes("://")
          && (route.publishedOnly === true
            ? freshUntil(route) !== undefined && validPublicEpgSourceID(route.sourceID)
              && (route.sourceID === `iptv-org:grabber:${route.site}`
                || route.site === "i.mjh.nz" && REPUBLISHED_I_MJH_SOURCES.has(route.sourceID))
            : validPublicEpgSourceID(route.sourceID) && route.sourceID === `iptv-org:grabber:${route.site}`)
          && HASH.test(route.routeID)
          && route.routeID === sha256(`vocaltv-public-epg-route-v1\n${publicKey}\n${route.site}\n${route.siteID}`)
          && (route.directoryName === undefined || typeof route.directoryName === "string"
            && route.directoryName.trim() === route.directoryName && route.directoryName.length > 0
            && route.directoryName.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/u.test(route.directoryName));
        for (const [routeIndex, route] of routes.entries()) {
          if (!routeValid(route)) continue;
          const readyUntil = freshUntil(route);
          const action = { demandRouteID: route.routeID,
            ...(routeIndex === 0 && !route.publishedOnly ? { demandSourceID: route.sourceID } : {}),
            ...(route.publishedOnly ? { demandRouteSourceID: route.sourceID } : {}),
            ...(readyUntil !== undefined ? { demandReadyUntil: readyUntil } : {}) };
          const matches = (candidate: PublicGuideCandidate) => candidate.channelID === identity.channelID
            && candidate.feedID === identity.feedID && candidate.site === route.site && candidate.siteID === route.siteID;
          const index = candidates.findIndex(matches);
          if (index >= 0) {
            candidates[index] = { ...candidates[index]!, ...action };
          } else if (route.directoryName || route.publishedOnly) {
            candidates.unshift({ channelID: identity.channelID, feedID: identity.feedID,
              site: route.site, siteID: route.siteID, siteName: route.directoryName ?? identity.siteName, language: "en",
              ...action });
          }
        }
        const cap = PUBLIC_EPG_LIMITS.maxGuideCandidatesPerPosting;
        const routeOrder = new Map(routes.map((route, index) => [route.routeID, index]));
        const loadable = candidates.filter(candidate => candidate.demandRouteID)
          .sort((left, right) => Number(right.demandReadyUntil !== undefined) - Number(left.demandReadyUntil !== undefined)
            || (routeOrder.get(left.demandRouteID!) ?? Number.MAX_SAFE_INTEGER)
            - (routeOrder.get(right.demandRouteID!) ?? Number.MAX_SAFE_INTEGER));
        const ordered = [...loadable,
          ...candidates.filter(candidate => !candidate.demandRouteID)];
        return { status: 200, body: { ok: true, result: { ...result,
          truncated: result.truncated || candidates.length > cap, candidates: ordered.slice(0, cap) } } };
      }
    }
    return { status: 200, body: { ok: true, result } };
  };
}

export const lookupGuideSources = createGuideSourceLookup();
