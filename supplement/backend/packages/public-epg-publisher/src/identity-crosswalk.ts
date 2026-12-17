import { SaxesParser } from "saxes";
import {
  identityKey,
  validPublicXMLTVChannelID,
  type PublicChannelIdentity
} from "@vocaltv/public-epg-contract";
import type { ChannelSeed } from "./identity.js";
import { publicEpgIdentityCrosswalkSources } from "./sources.js";

export type IdentityCrosswalkSource = typeof publicEpgIdentityCrosswalkSources[number];

export type UpstreamIdentityCrosswalkRecord = {
  sourceID: string;
  xmltvChannelID: string;
  externalXMLTVID: string;
};

export type SourceIdentityCrosswalk = ReadonlyMap<string, ReadonlyMap<string, PublicChannelIdentity>>;

const MAX_CHANNEL_ROWS_PER_FILE = 20_000;
const MAX_MAPPINGS_PER_FILE = 20_000;
const MAX_EXTERNAL_XMLTV_ID_LENGTH = 257;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u;

function validExternalXMLTVID(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_EXTERNAL_XMLTV_ID_LENGTH
    && value === value.trim() && !CONTROL_CHARS.test(value);
}

/** Parse only bounded site_id -> xmltv_id fields from one allowlisted upstream XML file. */
export function parseUpstreamIdentityCrosswalk(
  bytes: Uint8Array,
  source: IdentityCrosswalkSource
): UpstreamIdentityCrosswalkRecord[] {
  if (bytes.byteLength > source.maximumBytes) throw new Error("identity_crosswalk_oversized");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parser = new SaxesParser({ xmlns: false });
  const records: UpstreamIdentityCrosswalkRecord[] = [];
  let depth = 0;
  let rootSeen = false;
  let channelRows = 0;
  let error: Error | null = null;

  parser.on("opentag", (tag) => {
    if (depth === 0) {
      if (rootSeen || tag.name !== "channels") {
        error = new Error("identity_crosswalk_root_invalid");
        return;
      }
      rootSeen = true;
    }
    depth += 1;
    if (tag.name !== "channel") return;
    if (depth !== 2) {
      error = new Error("identity_crosswalk_channel_shape_invalid");
      return;
    }
    channelRows += 1;
    if (channelRows > MAX_CHANNEL_ROWS_PER_FILE) {
      error = new Error("identity_crosswalk_channel_limit_exceeded");
      return;
    }

    const attributes = tag.attributes as Record<string, string>;
    const siteID = attributes.site_id ?? "";
    const delimiter = siteID.indexOf("#");
    if (delimiter < 1) return;
    const sitePath = siteID.slice(0, delimiter);
    const sourceID = source.sitePathSourceIDs[sitePath];
    if (!sourceID) return;
    if (attributes.site !== "i.mjh.nz") {
      error = new Error("identity_crosswalk_site_invalid");
      return;
    }

    const xmltvChannelID = siteID.slice(delimiter + 1);
    const externalXMLTVID = attributes.xmltv_id ?? "";
    if (!validPublicXMLTVChannelID(xmltvChannelID) || !validExternalXMLTVID(externalXMLTVID)) return;
    if (records.length >= MAX_MAPPINGS_PER_FILE) {
      error = new Error("identity_crosswalk_mapping_limit_exceeded");
      return;
    }
    records.push({ sourceID, xmltvChannelID, externalXMLTVID });
  });
  parser.on("closetag", () => { depth -= 1; });
  parser.on("doctype", () => { error = new Error("identity_crosswalk_doctype_rejected"); });
  parser.on("error", (value) => { error = value; });

  try {
    const chunkSize = 64 * 1024;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      parser.write(decoder.decode(bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize)), { stream: true }));
      if (error) throw error;
    }
    parser.write(decoder.decode());
    parser.close();
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("identity_crosswalk_")) throw cause;
    throw new Error("identity_crosswalk_xml_invalid");
  }
  if (error || !rootSeen || depth !== 0) throw new Error("identity_crosswalk_xml_invalid");
  return records;
}

function externalXMLTVID(identity: PublicChannelIdentity): string {
  return identity.feedID === null ? identity.channelID : `${identity.channelID}@${identity.feedID}`;
}

function tupleKey(sourceID: string, value: string): string {
  return `${sourceID}\u001f${value}`;
}

/** Join upstream full Channel/Feed IDs to their exact existing publisher seeds. */
export function buildSourceIdentityCrosswalk(
  records: readonly UpstreamIdentityCrosswalkRecord[],
  seeds: readonly ChannelSeed[]
): SourceIdentityCrosswalk {
  const seedsByExternalXMLTVID = new Map<string, Map<string, PublicChannelIdentity>>();
  for (const seed of seeds) {
    const externalID = externalXMLTVID(seed.identity);
    const identities = seedsByExternalXMLTVID.get(externalID) ?? new Map<string, PublicChannelIdentity>();
    identities.set(identityKey(seed.identity), seed.identity);
    seedsByExternalXMLTVID.set(externalID, identities);
  }

  const externalClaimsBySourceTuple = new Map<string, Set<string>>();
  const rawClaimsBySourceIdentity = new Map<string, Set<string>>();
  const identitiesBySourceExternalID = new Map<string, Map<string, PublicChannelIdentity>>();
  for (const record of records) {
    const rawKey = tupleKey(record.sourceID, record.xmltvChannelID);
    const rawClaims = externalClaimsBySourceTuple.get(rawKey) ?? new Set<string>();
    rawClaims.add(record.externalXMLTVID);
    externalClaimsBySourceTuple.set(rawKey, rawClaims);

    const seedMatches = seedsByExternalXMLTVID.get(record.externalXMLTVID);
    if (!seedMatches || seedMatches.size !== 1) continue;
    const identity = [...seedMatches.values()][0]!;
    const identityKeyValue = identityKey(identity);
    const identityTupleKey = tupleKey(record.sourceID, identityKeyValue);
    const rawIDs = rawClaimsBySourceIdentity.get(identityTupleKey) ?? new Set<string>();
    rawIDs.add(record.xmltvChannelID);
    rawClaimsBySourceIdentity.set(identityTupleKey, rawIDs);

    const identities = identitiesBySourceExternalID.get(tupleKey(record.sourceID, record.externalXMLTVID))
      ?? new Map<string, PublicChannelIdentity>();
    identities.set(identityKeyValue, identity);
    identitiesBySourceExternalID.set(tupleKey(record.sourceID, record.externalXMLTVID), identities);
  }

  const output = new Map<string, Map<string, PublicChannelIdentity>>();
  for (const [rawKey, externalIDs] of externalClaimsBySourceTuple) {
    if (externalIDs.size !== 1) continue;
    const [sourceID, xmltvChannelID] = rawKey.split("\u001f", 2);
    const externalID = [...externalIDs][0]!;
    const identities = identitiesBySourceExternalID.get(tupleKey(sourceID!, externalID));
    if (!identities || identities.size !== 1) continue;
    const identity = [...identities.values()][0]!;
    if (rawClaimsBySourceIdentity.get(tupleKey(sourceID!, identityKey(identity)))?.size !== 1) continue;
    const source = output.get(sourceID!) ?? new Map<string, PublicChannelIdentity>();
    source.set(xmltvChannelID!, identity);
    output.set(sourceID!, source);
  }
  return output;
}
