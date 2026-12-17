import { defaultEpgSources } from "../../../services/api/src/shared/public-epg-sources.js";
import { PUBLIC_EPG_SOURCE_REGISTRY, PUBLIC_EPG_GRABBER_SOURCE_REGISTRY, PUBLIC_EPG_LOCAL_BULK_SOURCE_REGISTRY, PUBLIC_EPG_PROVIDER_EDITION_SOURCE_REGISTRY, PUBLIC_EPG_LOCAL_BASE_REPROJECTION, validPublicEpgSourceRegistry } from "@vocaltv/public-epg-contract";

export type PublicEpgPublisherSource = {
  id: string;
  publicURL: string;
  allowedRedirectHosts: string[];
  maximumCompressedBytes: number;
  maximumDecompressedBytes: number;
  priority: number;
};

/** The only public XMLTV inputs this publisher can request. */
export const publicEpgSources: PublicEpgPublisherSource[] = defaultEpgSources.filter((source) => source.enabled).map((source) => ({
  id: source.id,
  publicURL: source.publicURL,
  allowedRedirectHosts: [...source.allowedRedirectHosts],
  maximumCompressedBytes: source.maximumCompressedBytes,
  maximumDecompressedBytes: source.maximumDecompressedBytes,
  priority: source.priority
}));

export const IPTV_ORG_API = "https://iptv-org.github.io/api";

export const publicMetadataSources = [
  {
    id: "iptv-org:channels",
    publicURL: `${IPTV_ORG_API}/channels.json`,
    allowedRedirectHosts: ["iptv-org.github.io", "raw.githubusercontent.com"],
    maximumBytes: 64 * 1024 * 1024
  },
  {
    id: "iptv-org:feeds",
    publicURL: `${IPTV_ORG_API}/feeds.json`,
    allowedRedirectHosts: ["iptv-org.github.io", "raw.githubusercontent.com"],
    maximumBytes: 64 * 1024 * 1024
  },
  {
    id: "iptv-org:categories",
    publicURL: `${IPTV_ORG_API}/categories.json`,
    allowedRedirectHosts: ["iptv-org.github.io", "raw.githubusercontent.com"],
    maximumBytes: 1024 * 1024
  },
  {
    id: "iptv-org:streams",
    publicURL: `${IPTV_ORG_API}/streams.json`,
    allowedRedirectHosts: ["iptv-org.github.io", "raw.githubusercontent.com"],
    maximumBytes: 16 * 1024 * 1024
  }
] as const;

/** Fixed public input to authenticated, on-demand guide source lookup. */
export const publicGuideCandidatesSource = {
  id: "iptv-org:guides",
  publicURL: `${IPTV_ORG_API}/guides.json`,
  allowedRedirectHosts: ["iptv-org.github.io", "raw.githubusercontent.com"],
  maximumBytes: 32 * 1024 * 1024
} as const;

const IPTV_ORG_EPG_GITHUB = "https://raw.githubusercontent.com/iptv-org/epg/master/sites/i.mjh.nz";
const IDENTITY_CROSSWALK_MAXIMUM_BYTES = 4 * 1024 * 1024;

function publicEpgSourceIDForSitePath(sitePath: string): string {
  const suffix = `/${sitePath}.xml`;
  const matches = publicEpgSources.filter((source) => {
    let url: URL;
    try { url = new URL(source.publicURL); } catch { return false; }
    return url.hostname === "raw.githubusercontent.com" && url.pathname.endsWith(suffix);
  });
  if (matches.length !== 1) throw new Error("public_epg_identity_source_path_invalid");
  return matches[0]!.id;
}

/**
 * Trusted upstream site_id -> full iptv-org Channel/Feed mappings. These files
 * are inputs to the scheduled static publisher; clients never fetch them
 * directly and private subscription data never enters this path.
 */
export const publicEpgIdentityCrosswalkSources = [
  {
    id: "iptv-org:epg-site-map:samsung",
    publicURL: `${IPTV_ORG_EPG_GITHUB}/i.mjh.nz_samsung.channels.xml`,
    allowedRedirectHosts: ["raw.githubusercontent.com"],
    maximumBytes: IDENTITY_CROSSWALK_MAXIMUM_BYTES,
    sitePathSourceIDs: Object.fromEntries([
      "SamsungTVPlus/gb", "SamsungTVPlus/us", "SamsungTVPlus/in"
    ].map((sitePath) => [sitePath, publicEpgSourceIDForSitePath(sitePath)]))
  },
  {
    id: "iptv-org:epg-site-map:pluto",
    publicURL: `${IPTV_ORG_EPG_GITHUB}/i.mjh.nz_pluto.channels.xml`,
    allowedRedirectHosts: ["raw.githubusercontent.com"],
    maximumBytes: IDENTITY_CROSSWALK_MAXIMUM_BYTES,
    sitePathSourceIDs: Object.fromEntries([
      "PlutoTV/us"
    ].map((sitePath) => [sitePath, publicEpgSourceIDForSitePath(sitePath)]))
  },
  {
    id: "iptv-org:epg-site-map:plex",
    publicURL: `${IPTV_ORG_EPG_GITHUB}/i.mjh.nz_plex.channels.xml`,
    allowedRedirectHosts: ["raw.githubusercontent.com"],
    maximumBytes: IDENTITY_CROSSWALK_MAXIMUM_BYTES,
    sitePathSourceIDs: Object.fromEntries([
      "Plex/us"
    ].map((sitePath) => [sitePath, publicEpgSourceIDForSitePath(sitePath)]))
  },
  {
    id: "iptv-org:epg-site-map:au",
    publicURL: `${IPTV_ORG_EPG_GITHUB}/i.mjh.nz_au.channels.xml`,
    allowedRedirectHosts: ["raw.githubusercontent.com"],
    maximumBytes: IDENTITY_CROSSWALK_MAXIMUM_BYTES,
    sitePathSourceIDs: Object.fromEntries([
      "au/Sydney/epg"
    ].map((sitePath) => [sitePath, publicEpgSourceIDForSitePath(sitePath)]))
  }
] as const;

const identityCrosswalkSourceIDs = new Set<string>();
const identityCrosswalkPaths = new Set<string>();
for (const source of publicEpgIdentityCrosswalkSources) {
  let url: URL;
  try { url = new URL(source.publicURL); } catch { throw new Error("public_epg_identity_metadata_invalid"); }
  if (!/^iptv-org:epg-site-map:[a-z]+$/u.test(source.id)
    || identityCrosswalkSourceIDs.has(source.id)
    || url.protocol !== "https:"
    || !source.allowedRedirectHosts.some((host) => host === url.hostname.toLowerCase())
    || source.maximumBytes > 8 * 1024 * 1024
    || Object.keys(source.sitePathSourceIDs).length === 0) {
    throw new Error("public_epg_identity_metadata_invalid");
  }
  identityCrosswalkSourceIDs.add(source.id);
  for (const [sitePath, sourceID] of Object.entries(source.sitePathSourceIDs)) {
    if (identityCrosswalkPaths.has(sitePath)
      || !publicEpgSources.some((epgSource) => epgSource.id === sourceID)) {
      throw new Error("public_epg_identity_path_registry_invalid");
    }
    identityCrosswalkPaths.add(sitePath);
  }
}

if (publicEpgSources.length !== 18
  || !validPublicEpgSourceRegistry(publicEpgSources.map(({ id, priority }) => ({ id, priority })))
  || new Set(publicEpgSources.map((source) => source.publicURL)).size !== PUBLIC_EPG_SOURCE_REGISTRY.length
  || publicEpgSources.some((source) => {
    let url: URL;
    try { url = new URL(source.publicURL); } catch { return true; }
    return url.protocol !== "https:" || !source.allowedRedirectHosts.some((host: string) => host === url.hostname.toLowerCase());
  })) throw new Error("public_epg_registry_invalid");

/** Optional display input. Its absence must not stop EPG publication. */
export const publicLogoMetadataSource = {
  id: "iptv-org:logos",
  publicURL: `${IPTV_ORG_API}/logos.json`,
  allowedRedirectHosts: ["iptv-org.github.io", "raw.githubusercontent.com"],
  maximumBytes: 32 * 1024 * 1024
} as const;

/** Local collector inputs only: these URLs are identifiers, never fetch targets. */
export const publicEpgGrabberSources = PUBLIC_EPG_GRABBER_SOURCE_REGISTRY.map((source, index) => ({
  ...source,
  publicURL: `https://edge.chattv.bqxb.org/v2/epg/collector/${index}.xml`,
  allowedRedirectHosts: ["edge.chattv.bqxb.org"],
  maximumCompressedBytes: 16 * 1024 * 1024,
  maximumDecompressedBytes: 16 * 1024 * 1024
}));

/** Historical full-v2 publications keep their original twenty-source contract. */
export const publicEpgV2GrabberSources = publicEpgGrabberSources.filter((source) => source.priority < 20);

const localBaseReprojectionSources = PUBLIC_EPG_LOCAL_BASE_REPROJECTION.map((proof) => {
  const source = publicEpgSources.find((candidate) => candidate.id === proof.id);
  if (!source || publicEpgSourceIDForSitePath(proof.path) !== source.id) {
    throw new Error("local_base_reprojection_source_path_invalid");
  }
  return source;
});
export const publicEpgProviderEditionSources = PUBLIC_EPG_PROVIDER_EDITION_SOURCE_REGISTRY.map(source => ({
  ...source, publicURL: "https://gizmo.rakuten.tv/v3/live_channels",
  allowedRedirectHosts: ["gizmo.rakuten.tv"],
  maximumCompressedBytes: 4 * 1024 * 1024, maximumDecompressedBytes: 4 * 1024 * 1024
}));

export const publicEpgLocalBulkSources = [...PUBLIC_EPG_LOCAL_BULK_SOURCE_REGISTRY.map((source) => ({
  ...source,
  publicURL: `https://edge.chattv.bqxb.org/v2/epg/collector/${source.priority - 18}.xml`,
  allowedRedirectHosts: ["edge.chattv.bqxb.org"],
  maximumCompressedBytes: 16 * 1024 * 1024,
  maximumDecompressedBytes: 16 * 1024 * 1024
})), ...localBaseReprojectionSources];
