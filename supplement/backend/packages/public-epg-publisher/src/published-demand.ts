import rosterData from "../../../tools/public-epg-grabber-pilot/expanded-candidates.json" with { type: "json" };
import {
  PUBLIC_EPG_CURRENT_KEY,
  PUBLIC_EPG_LIMITS,
  PUBLIC_EPG_PREFIX,
  PUBLIC_EPG_SCHEMA_VERSION,
  programmeIdentityKey,
  publicEpgSourcePriority,
  validArtifactRef,
  validCurrentPointer,
  validPublicProgrammeChannel,
  validSupplementManifest,
  type ArtifactRef,
  type DirectoryChild,
  type PublicEpgSupplementManifest,
  type PublicProgrammeChannel
} from "@vocaltv/public-epg-contract";
import { getVerifiedBytes, getVerifiedJSON, sha256, stableJSON } from "./encoding.js";
import { artworkRank, parseXMLTV, programmeArtworkMarkup, programmeDetailsMarkup, type XMLTVProgramme } from "./xmltv.js";

const EXTENSION_CANONICAL_SHA256 = "5288894d702d61c4203c45ca9f820122ad93b91c6929c0654ce24d19367d1a11";
const EXTENSION_VERIFIED_ROSTER_SHA256 = "153ceb794c2ac0f02d6979061de6a842ed8d3fe9de49dc1aecf4fff994e2934d";
const EXTENSION_UPSTREAM_COMMIT = "3feb97ea3c6b1d5e8eaee468e55ff29392c74269";
const EXTENSION_CANDIDATE_COUNT = 364;
const PUBLIC_KEY = /^[A-Za-z0-9._-]{1,128}@[A-Za-z0-9._-]{1,128}$/u;
const SITE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const MAX_DIRECTORY_OBJECTS = 12;
const MAX_DIRECTORY_DECODED_BYTES = 512 * 1024;
const MAX_PART_READS = 8;
const MAX_PART_COMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_PART_DECODED_BYTES = 16 * 1024 * 1024;
const GUIDE_HINT_MAX_AGE_MS = 6 * 60 * 60_000;

type RosterCandidate = {
  sourceID: string;
  sourcePriority: number;
  site: string;
  siteID: string;
  channelPath: string;
  xmltvChannelID: string;
  externalIdentity: { provider: "iptv-org"; channelID: string; feedID: string };
};

export type PublishedDemandRoute = {
  publicKey: string;
  site: string;
  siteID: string;
  sourceID: string;
  sourcePriority: number;
  routeID: string;
};

/** Minimal raw R2 interface. Keys passed by this module are translated into
 * the isolated v4 namespace before they leave this read-only adapter. */
export type PublishedDemandBaseStore = {
  get(key: string, maximumBytes: number): Promise<Uint8Array | null>;
  getWithETag(key: string, maximumBytes: number): Promise<{ value: Uint8Array; etag: string } | null>;
};

export type PublishedDemandCollection = {
  sourceID: string;
  xmltvChannelID: string;
  routeID: string;
  xml: Uint8Array;
  validUntil: string;
  requestCount: 0;
};

export type PublishedDemandReader = (
  route: PublishedDemandRoute,
  now: number
) => Promise<PublishedDemandCollection | null>;

function exactRoster(): RosterCandidate[] {
  const raw = rosterData as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("published_demand_roster_invalid");
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion !== 1 || value.upstreamRepository !== "iptv-org/epg"
    || value.upstreamCommit !== EXTENSION_UPSTREAM_COMMIT
    || value.verifiedRosterSHA256 !== EXTENSION_VERIFIED_ROSTER_SHA256
    || sha256(stableJSON(value)) !== EXTENSION_CANONICAL_SHA256
    || !Array.isArray(value.candidates) || value.candidates.length !== EXTENSION_CANDIDATE_COUNT) {
    throw new Error("published_demand_roster_invalid");
  }
  const keys = new Set<string>();
  const routes = value.candidates.map((rawCandidate): RosterCandidate => {
    if (!rawCandidate || typeof rawCandidate !== "object" || Array.isArray(rawCandidate)) {
      throw new Error("published_demand_roster_invalid");
    }
    const candidate = rawCandidate as Record<string, unknown>;
    const identity = candidate.externalIdentity as Record<string, unknown> | undefined;
    if (typeof candidate.sourceID !== "string" || !Number.isInteger(candidate.sourcePriority)
      || candidate.sourcePriority !== publicEpgSourcePriority(candidate.sourceID)
      || typeof candidate.site !== "string" || !SITE.test(candidate.site)
      || typeof candidate.siteID !== "string" || candidate.siteID.length === 0 || candidate.siteID.length > 256
      || /[\u0000-\u001f\u007f-\u009f]/u.test(candidate.siteID) || candidate.siteID.includes("://")
      || typeof candidate.channelPath !== "string" || !/^sites\/[A-Za-z0-9._/-]+\.channels\.xml$/u.test(candidate.channelPath)
      || typeof candidate.xmltvChannelID !== "string" || !PUBLIC_KEY.test(candidate.xmltvChannelID)
      || !identity || identity.provider !== "iptv-org" || typeof identity.channelID !== "string"
      || typeof identity.feedID !== "string" || candidate.xmltvChannelID !== `${identity.channelID}@${identity.feedID}`
      || !(candidate.sourceID === `iptv-org:grabber:${candidate.site}`
        || candidate.site === "i.mjh.nz" && ["public-f052ed19cc993c717cc4e430",
          "public-5f12e5943977c123ae609757", "public-68cf04206c85720419d2d391"].includes(candidate.sourceID))) {
      throw new Error("published_demand_roster_invalid");
    }
    if (keys.has(candidate.xmltvChannelID)) throw new Error("published_demand_roster_duplicate");
    keys.add(candidate.xmltvChannelID);
    return {
      sourceID: candidate.sourceID,
      sourcePriority: candidate.sourcePriority as number,
      site: candidate.site,
      siteID: candidate.siteID,
      channelPath: candidate.channelPath,
      xmltvChannelID: candidate.xmltvChannelID,
      externalIdentity: {
        provider: "iptv-org",
        channelID: identity.channelID,
        feedID: identity.feedID
      }
    };
  });
  return routes;
}

const ROUTES = exactRoster();
const ROUTE_BY_KEY = new Map(ROUTES.map((row) => [row.xmltvChannelID, row]));

function routeID(publicKey: string, site: string, siteID: string): string {
  return sha256(`vocaltv-public-epg-route-v1\n${publicKey}\n${site}\n${siteID}`);
}

/** Return the one exact, reviewed route from the 364-row expanded roster. A
 * caller-supplied route ID can only select that same fixed site/siteID tuple. */
export function resolvePublishedDemandRoute(publicKey: string, requestedRouteID?: string): PublishedDemandRoute | null {
  if (typeof publicKey !== "string" || !PUBLIC_KEY.test(publicKey)) return null;
  const candidate = ROUTE_BY_KEY.get(publicKey);
  if (!candidate || candidate.xmltvChannelID !== candidate.externalIdentity.channelID + "@" + candidate.externalIdentity.feedID) {
    return null;
  }
  const id = routeID(publicKey, candidate.site, candidate.siteID);
  if (requestedRouteID !== undefined && requestedRouteID !== id) return null;
  return {
    publicKey,
    site: candidate.site,
    siteID: candidate.siteID,
    sourceID: candidate.sourceID,
    sourcePriority: candidate.sourcePriority,
    routeID: id
  };
}

function physicalKey(logicalKey: string): string {
  if (!logicalKey.startsWith(PUBLIC_EPG_PREFIX)) throw new Error("published_demand_key_invalid");
  return `public-epg/v4/${logicalKey.slice(PUBLIC_EPG_PREFIX.length)}`;
}

function isImmutableKey(key: string): boolean {
  return /^public-epg\/v1\/(?:manifests\/[a-f0-9]{64}\.json|objects\/[a-f0-9]{64}\.(?:json|xml)\.gz)$/u.test(key);
}

function canonicalDate(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const date = Date.parse(value);
  return Number.isFinite(date) && new Date(date).toISOString() === value ? date : null;
}

function createReadOnlyV4Store(base: PublishedDemandBaseStore): {
  get(key: string, maximumBytes?: number): Promise<Uint8Array | null>;
  getWithETag(key: string, maximumBytes: number): Promise<{ value: Uint8Array; etag: string } | null>;
  put(key: string, value: Uint8Array): Promise<void>;
  putConditional(key: string, value: Uint8Array): Promise<string>;
} {
  const readImmutable = async (key: string, maximumBytes: number): Promise<Uint8Array | null> => {
    if (!isImmutableKey(key)) throw new Error("published_demand_key_invalid");
    const value = await base.get(physicalKey(key), maximumBytes);
    if (!value) return null;
    if (value.byteLength > maximumBytes) throw new Error("r2_object_size_invalid");
    return new Uint8Array(value);
  };
  return {
    get: readImmutable,
    async getWithETag(key, maximumBytes) {
      if (key !== PUBLIC_EPG_CURRENT_KEY) throw new Error("published_demand_key_invalid");
      return base.getWithETag(physicalKey(key), maximumBytes);
    },
    async put() { throw new Error("published_demand_read_only"); },
    async putConditional() { throw new Error("published_demand_read_only"); }
  };
}

function commonPrefix(values: readonly string[]): string {
  if (!values.length) return "";
  let prefix = values[0]!;
  for (const value of values.slice(1)) {
    let length = 0;
    while (length < prefix.length && length < value.length && prefix[length] === value[length]) length += 1;
    prefix = prefix.slice(0, length);
  }
  return prefix;
}

function validDirectoryChild(value: unknown): value is DirectoryChild {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && typeof (value as DirectoryChild).prefix === "string"
    && /^[a-f0-9]{1,64}$/u.test((value as DirectoryChild).prefix)
    && validArtifactRef((value as DirectoryChild).ref)
    && (value as DirectoryChild).ref.key === `${PUBLIC_EPG_PREFIX}objects/${(value as DirectoryChild).ref.sha256}.json.gz`
    && (value as DirectoryChild).ref.bytes > 0
    && (value as DirectoryChild).ref.bytes <= PUBLIC_EPG_LIMITS.maxIndexNodeUncompressedBytes
    && (value as DirectoryChild).ref.compressedBytes > 0
    && (value as DirectoryChild).ref.compressedBytes <= PUBLIC_EPG_LIMITS.maxCompressedShardBytes;
}

async function readProgrammeChannel(store: ReturnType<typeof createReadOnlyV4Store>, rootRef: ArtifactRef,
  route: PublishedDemandRoute): Promise<PublicProgrammeChannel | null> {
  const targetHash = sha256(programmeIdentityKey({ sourceID: route.sourceID, xmltvChannelID: route.publicKey }));
  let objectCount = 0, decodedBytes = 0;
  const read = async (ref: ArtifactRef, maxBytes: number): Promise<unknown> => {
    if (++objectCount > MAX_DIRECTORY_OBJECTS || ref.bytes > MAX_DIRECTORY_DECODED_BYTES - decodedBytes) {
      throw new Error("published_demand_directory_budget_exceeded");
    }
    decodedBytes += ref.bytes;
    return getVerifiedJSON<unknown>(store, ref, maxBytes);
  };
  const rootValue = await read(rootRef, PUBLIC_EPG_LIMITS.maxRootUncompressedBytes);
  if (!rootValue || typeof rootValue !== "object" || Array.isArray(rootValue)) throw new Error("published_demand_root_invalid");
  const root = rootValue as Record<string, unknown>;
  if (root.schemaVersion !== PUBLIC_EPG_SCHEMA_VERSION || root.kind !== "programme-root"
    || !Array.isArray(root.entries) || root.entries.length > 16 || !root.entries.every(validDirectoryChild)) {
    throw new Error("published_demand_root_invalid");
  }
  let selectedChildren = root.entries as DirectoryChild[];
  let selected = selectedChildren.find((child) => targetHash.startsWith(child.prefix));
  if (!selected) return null;
  let expectedPrefix = selected.prefix;
  let ref = selected.ref;
  while (true) {
    selectedChildren = selectedChildren.filter((child) => child.ref.key === ref.key);
    if (selectedChildren.some((child) => child.ref.sha256 !== ref.sha256 || child.ref.bytes !== ref.bytes
      || child.ref.compressedBytes !== ref.compressedBytes)) throw new Error("published_demand_ref_conflict");
    const nodeValue = await read(ref, PUBLIC_EPG_LIMITS.maxIndexNodeUncompressedBytes);
    if (!nodeValue || typeof nodeValue !== "object" || Array.isArray(nodeValue)) throw new Error("published_demand_node_invalid");
    const node = nodeValue as Record<string, unknown>;
    if (node.schemaVersion !== PUBLIC_EPG_SCHEMA_VERSION || !Array.isArray(node.entries)) {
      throw new Error("published_demand_node_invalid");
    }
    if (node.kind === "programme-bucket") {
      const siblings = selectedChildren.map((child) => child.prefix);
      if (node.prefix !== commonPrefix(siblings) || !node.entries.every(validPublicProgrammeChannel)) {
        throw new Error("published_demand_bucket_invalid");
      }
      let found: PublicProgrammeChannel | null = null;
      const identities = new Set<string>();
      for (const value of node.entries as PublicProgrammeChannel[]) {
        const key = programmeIdentityKey(value), hash = sha256(key);
        if (!siblings.some((prefix) => hash.startsWith(prefix)) || identities.has(key)) {
          throw new Error("published_demand_bucket_invalid");
        }
        identities.add(key);
        if (hash === targetHash) {
          if (value.sourceID !== route.sourceID || value.xmltvChannelID !== route.publicKey) {
            throw new Error("published_demand_identity_invalid");
          }
          found = value;
        }
      }
      return found;
    }
    if (node.kind !== "programme-node" || node.prefix !== expectedPrefix
      || !node.entries.every(validDirectoryChild)) throw new Error("published_demand_node_invalid");
    const children = node.entries as DirectoryChild[];
    if (children.some((child) => !child.prefix.startsWith(expectedPrefix)
      || child.prefix.length !== expectedPrefix.length + 1)) throw new Error("published_demand_child_invalid");
    selected = children.find((child) => targetHash.startsWith(child.prefix));
    if (!selected) return null;
    expectedPrefix = selected.prefix;
    ref = selected.ref;
    selectedChildren = children;
  }
}

function escapeXML(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
}

function xmltvTimestamp(milliseconds: number): string {
  const date = new Date(milliseconds);
  return `${date.getUTCFullYear().toString().padStart(4, "0")}`
    + `${(date.getUTCMonth() + 1).toString().padStart(2, "0")}`
    + `${date.getUTCDate().toString().padStart(2, "0")}`
    + `${date.getUTCHours().toString().padStart(2, "0")}`
    + `${date.getUTCMinutes().toString().padStart(2, "0")}`
    + `${date.getUTCSeconds().toString().padStart(2, "0")} +0000`;
}

function renderCurrentProgrammeXML(channel: PublicProgrammeChannel, selected: XMLTVProgramme[]): Uint8Array {
  const channelNames = channel.displayNames.map((name, index) => {
    const language = channel.displayNameLanguages[index];
    return `<display-name${language ? ` lang="${escapeXML(language)}"` : ""}>${escapeXML(name)}</display-name>`;
  }).join("");
  const programXML = selected.map((program) => {
    const artwork = programmeArtworkMarkup(program);
    return `<programme start="${xmltvTimestamp(program.start)}"`
      + ` stop="${xmltvTimestamp(program.end)}" channel="${escapeXML(channel.xmltvChannelID)}">`
      + `${program.language ? `<title lang="${escapeXML(program.language)}">` : "<title>"}${escapeXML(program.title)}</title>`
      + `${program.description ? `<desc>${escapeXML(program.description)}</desc>` : ""}`
      + artwork
      + program.categories.map((category) => `<category>${escapeXML(category)}</category>`).join("")
      + programmeDetailsMarkup(program.programmeDetails)
      + `</programme>`;
  }).join("");
  const xml = new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?><tv>`
    + `<channel id="${escapeXML(channel.xmltvChannelID)}">${channelNames}</channel>${programXML}</tv>`);
  if (!selected.length) throw new Error("published_demand_programme_missing");
  return xml;
}

async function readPublishedDemandFromStore(store: ReturnType<typeof createReadOnlyV4Store>,
  route: PublishedDemandRoute, now: number): Promise<PublishedDemandCollection | null> {
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())
    || !route || typeof route !== "object" || !PUBLIC_KEY.test(route.publicKey)
    || !SITE.test(route.site) || typeof route.siteID !== "string" || route.siteID.length === 0
    || route.siteID.length > 256 || /[\u0000-\u001f\u007f-\u009f]/u.test(route.siteID)
    || route.siteID.includes("://") || routeID(route.publicKey, route.site, route.siteID) !== route.routeID) return null;
  const reviewed = resolvePublishedDemandRoute(route.publicKey, route.routeID);
  if (!reviewed || reviewed.site !== route.site || reviewed.siteID !== route.siteID
    || reviewed.sourceID !== route.sourceID || reviewed.sourcePriority !== route.sourcePriority) return null;
  const current = await store.getWithETag(PUBLIC_EPG_CURRENT_KEY, 1024);
  if (!current || current.value.byteLength > 1024) return null;
  let pointer: unknown;
  try { pointer = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(current.value)); }
  catch { return null; }
  if (!validCurrentPointer(pointer)) return null;
  const manifestBytes = await store.get(pointer.manifestKey, 32 * 1024);
  if (!manifestBytes || sha256(manifestBytes) !== pointer.manifestSha256) return null;
  let manifestValue: unknown;
  try { manifestValue = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)); }
  catch { return null; }
  if (!validSupplementManifest(manifestValue) || manifestValue.revision !== pointer.revision) return null;
  const manifest = manifestValue as PublicEpgSupplementManifest;
  const generatedAt = canonicalDate(manifest.generatedAt);
  const validUntil = canonicalDate(manifest.validUntil);
  const utcDate = new Date(now).toISOString().slice(0, 10);
  const windowEnd = Date.parse(`${utcDate}T00:00:00.000Z`) + 86_400_000;
  if (generatedAt === null || validUntil === null || generatedAt > now || validUntil <= now || validUntil > windowEnd) return null;
  const status = manifest.sources.find((source) => source.sourceID === route.sourceID);
  const lastGoodAt = status ? canonicalDate(status.lastGoodAt) : null;
  if (!status || status.status !== "ready" || !status.sourceRevision || lastGoodAt === null || lastGoodAt > now) return null;
  const channel = await readProgrammeChannel(store, manifest.programmeRoot, route);
  if (!channel || channel.sourceRevision !== status.sourceRevision
    || channel.sourcePriority !== route.sourcePriority || channel.xmltvChannelID !== route.publicKey
    || !channel.externalIdentity || channel.externalIdentity.provider !== "iptv-org"
    || `${channel.externalIdentity.channelID}@${channel.externalIdentity.feedID}` !== route.publicKey) return null;
  const day = channel.days.find((entry) => entry.utcDay === utcDate);
  if (!day || day.parts.length === 0) return null;
  const programmes = new Map<string, XMLTVProgramme>();
  let compressedBytes = 0, decodedBytes = 0, partReads = 0;
  let channelNames: string[] | null = null, channelLanguages: string[] | null = null;
  let currentProgramme: XMLTVProgramme | null = null, nextProgramme: XMLTVProgramme | undefined;
  for (const part of day.parts) {
    if (++partReads > MAX_PART_READS || part.compressedBytes > MAX_PART_COMPRESSED_BYTES - compressedBytes
      || part.bytes > MAX_PART_DECODED_BYTES - decodedBytes) return null;
    compressedBytes += part.compressedBytes;
    decodedBytes += part.bytes;
    const raw = await getVerifiedBytes(store, part, PUBLIC_EPG_LIMITS.maxUncompressedShardBytes);
    if (sha256(raw) !== part.xmlSha256) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    if (/<!DOCTYPE|<!ENTITY/iu.test(text)) return null;
    const parsedPrograms: XMLTVProgramme[] = [];
    const declaredChannels = parseXMLTV(raw, (programme) => parsedPrograms.push(programme));
    if (declaredChannels.size !== 1 || !declaredChannels.has(route.publicKey)) return null;
    const parsedChannel = declaredChannels.get(route.publicKey)!;
    if (channelNames === null) {
      channelNames = parsedChannel.names;
      channelLanguages = parsedChannel.languages;
    } else if (stableJSON(channelNames) !== stableJSON(parsedChannel.names)
      || stableJSON(channelLanguages) !== stableJSON(parsedChannel.languages)) return null;
    if (parsedPrograms.length > 2_000 - programmes.size) return null;
    for (const programme of parsedPrograms) {
      if (programme.xmltvChannelID !== route.publicKey || programme.end <= programme.start
        || programme.end - programme.start > 86_400_000) return null;
      const previous = programmes.get(programme.deduplicationKey);
      if (!previous || artworkRank(programme) > artworkRank(previous)) {
        programmes.set(programme.deduplicationKey, programme);
      }
    }
    const ordered = [...programmes.values()].sort((left, right) => left.start - right.start || left.end - right.end);
    currentProgramme = ordered.filter((item) => item.start <= now && now < item.end)
      .sort((left, right) => right.start - left.start || left.end - right.end)[0] ?? null;
    nextProgramme = currentProgramme
      ? ordered.filter((item) => item.start >= currentProgramme!.end)
        .sort((left, right) => left.start - right.start || left.end - right.end)[0]
      : undefined;
    const latestStart = ordered.at(-1)?.start ?? Number.NEGATIVE_INFINITY;
    if (currentProgramme && latestStart > now) break;
  }
  if (!currentProgramme || channelNames === null || channelLanguages === null) return null;
  const windowStart = windowEnd - 86_400_000;
  const windowPrograms = [...programmes.values()].filter((item) => item.end > windowStart && item.start < windowEnd);
  if (!windowPrograms.includes(currentProgramme) || nextProgramme && !windowPrograms.includes(nextProgramme)) return null;
  if (stableJSON(channelNames) !== stableJSON(channel.displayNames)
    || stableJSON(channelLanguages) !== stableJSON(channel.displayNameLanguages)) return null;
  const selected = [currentProgramme,
    ...(nextProgramme?.start === currentProgramme.end ? [nextProgramme] : [])];
  const xml = renderCurrentProgrammeXML({ ...channel, displayNames: channelNames, displayNameLanguages: channelLanguages }, selected);
  if (xml.byteLength === 0 || xml.byteLength > PUBLIC_EPG_LIMITS.maxUncompressedShardBytes) return null;
  const contiguousNextEnd = nextProgramme?.start === currentProgramme.end ? nextProgramme.end : currentProgramme.end;
  const expiry = Math.min(validUntil, windowEnd, contiguousNextEnd, now + GUIDE_HINT_MAX_AGE_MS);
  if (expiry <= now) return null;
  return {
    sourceID: route.sourceID,
    xmltvChannelID: route.publicKey,
    routeID: route.routeID,
    xml,
    validUntil: new Date(expiry).toISOString(),
    requestCount: 0
  };
}

/** Creates a cache-only reader over the isolated immutable v4 publication.
 * It performs bounded reads and does not mutate publication state. */
export function createPublishedDemandReader(base: PublishedDemandBaseStore): PublishedDemandReader {
  const store = createReadOnlyV4Store(base);
  return async (route, now) => {
    try { return await readPublishedDemandFromStore(store, route, now); }
    catch { return null; }
  };
}

/** Export the reviewed route count for focused operational tests and metrics. */
export const PUBLISHED_DEMAND_ROUTE_COUNT = ROUTES.length;
