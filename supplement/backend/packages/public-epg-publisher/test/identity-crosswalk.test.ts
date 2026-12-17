import assert from "node:assert/strict";
import { test } from "node:test";
import { identityKey, PUBLIC_EPG_SOURCE_REGISTRY } from "@vocaltv/public-epg-contract";
import { buildChannelSeeds } from "../src/identity.js";
import {
  buildSourceIdentityCrosswalk,
  parseUpstreamIdentityCrosswalk,
  type UpstreamIdentityCrosswalkRecord
} from "../src/identity-crosswalk.js";
import { buildSourceIndex } from "../src/programmes.js";
import { sha256 } from "../src/encoding.js";
import { publicEpgIdentityCrosswalkSources } from "../src/sources.js";
import { categoriesFixture, channelsFixture, feedsFixture, MemoryObjectStore } from "./fixtures.js";

const samsung = publicEpgIdentityCrosswalkSources.find((source) => source.id.endsWith(":samsung"))!;
const gbSourceID = samsung.sitePathSourceIDs["SamsungTVPlus/gb"]!;
const usSourceID = samsung.sitePathSourceIDs["SamsungTVPlus/us"]!;
const selectedSource = PUBLIC_EPG_SOURCE_REGISTRY.find((source) => source.id === gbSourceID)!;

function mappingXML(rows: string[]): Uint8Array {
  return new TextEncoder().encode(`<channels>${rows.join("")}</channels>`);
}

function channel(sitePath: string, siteID: string, xmltvID: string, site = "i.mjh.nz"): string {
  return `<channel site="${site}" site_id="${sitePath}#${siteID}" xmltv_id="${xmltvID}">fixture</channel>`;
}

function fixtureSourceIdentityCrosswalk(records: readonly UpstreamIdentityCrosswalkRecord[]) {
  return buildSourceIdentityCrosswalk(records, buildChannelSeeds(channelsFixture, feedsFixture, categoriesFixture));
}

test("fixed site map parser keeps only exact allowlisted paths and preserves opaque XMLTV IDs", () => {
  const body = mappingXML([
    channel("SamsungTVPlus/gb", "opaque-news-7", "news@en"),
    channel("SamsungTVPlus/us", "opaque-us-2", "news@en"),
    channel("SamsungTVPlus/ca", "opaque-unconfigured", "news@en"),
    "<channel site=\"i.mjh.nz\" site_id=\"SamsungTVPlus/gb#missing-identity\" xmltv_id=\"\"/>"
  ]);
  const rows = parseUpstreamIdentityCrosswalk(body, samsung);
  assert.deepEqual(rows, [
    { sourceID: gbSourceID, xmltvChannelID: "opaque-news-7", externalXMLTVID: "news@en" },
    { sourceID: usSourceID, xmltvChannelID: "opaque-us-2", externalXMLTVID: "news@en" }
  ]);
  const mapped = fixtureSourceIdentityCrosswalk(rows);
  assert.equal(mapped.get(gbSourceID)?.get("opaque-news-7")?.channelID, "news");
  assert.equal(mapped.get(gbSourceID)?.get("opaque-news-7")?.feedID, "en");
  assert.equal(mapped.get(usSourceID)?.get("opaque-us-2")?.channelID, "news");
  assert.throws(() => parseUpstreamIdentityCrosswalk(mappingXML([
    channel("SamsungTVPlus/gb", "wrong-site", "news@en", "other.example")
  ]), samsung), /identity_crosswalk_site_invalid/u);
});

test("invalid structure, doctypes, and exceeded bounds fail closed", () => {
  assert.throws(() => parseUpstreamIdentityCrosswalk(new TextEncoder().encode("<wrong/>"), samsung), /identity_crosswalk_root_invalid/u);
  assert.throws(() => parseUpstreamIdentityCrosswalk(
    new TextEncoder().encode("<!DOCTYPE channels [<!ENTITY x 'x'>]><channels/>") , samsung
  ), /identity_crosswalk_doctype_rejected/u);
  assert.throws(() => parseUpstreamIdentityCrosswalk(new Uint8Array(samsung.maximumBytes + 1), samsung), /identity_crosswalk_oversized/u);
  assert.throws(() => parseUpstreamIdentityCrosswalk(
    new TextEncoder().encode(`<channels>${"<channel/>".repeat(20_001)}</channels>`), samsung
  ), /identity_crosswalk_channel_limit_exceeded/u);
});

test("crosswalk requires one-to-one source and full external identity claims", () => {
  const conflictRaw: UpstreamIdentityCrosswalkRecord[] = [
    { sourceID: gbSourceID, xmltvChannelID: "shared-opaque", externalXMLTVID: "news@en" },
    { sourceID: gbSourceID, xmltvChannelID: "shared-opaque", externalXMLTVID: "other@shared" }
  ];
  assert.equal(fixtureSourceIdentityCrosswalk(conflictRaw).get(gbSourceID)?.has("shared-opaque") ?? false, false);

  const conflictIdentity: UpstreamIdentityCrosswalkRecord[] = [
    { sourceID: gbSourceID, xmltvChannelID: "opaque-a", externalXMLTVID: "news@en" },
    { sourceID: gbSourceID, xmltvChannelID: "opaque-b", externalXMLTVID: "news@en" }
  ];
  assert.equal(fixtureSourceIdentityCrosswalk(conflictIdentity).get(gbSourceID)?.size ?? 0, 0);

  const unknownAndKnown: UpstreamIdentityCrosswalkRecord[] = [
    { sourceID: gbSourceID, xmltvChannelID: "opaque-a", externalXMLTVID: "news@en" },
    { sourceID: gbSourceID, xmltvChannelID: "opaque-a", externalXMLTVID: "missing@feed" }
  ];
  assert.equal(fixtureSourceIdentityCrosswalk(unknownAndKnown).get(gbSourceID)?.size ?? 0, 0,
    "an unknown conflicting claim still makes the raw source tuple ambiguous");

  const exact = fixtureSourceIdentityCrosswalk([
    { sourceID: gbSourceID, xmltvChannelID: "opaque-a", externalXMLTVID: "news@en" }
  ]);
  assert.deepEqual(exact.get(gbSourceID)?.get("opaque-a"), {
    provider: "iptv-org", channelID: "news", feedID: "en"
  });
  assert.equal(identityKey(exact.get(gbSourceID)!.get("opaque-a")!), "news\u001fen");
});

test("source index publishes only exact crosswalk relations backed by declared programme channels", async () => {
  const seeds = buildChannelSeeds(channelsFixture, feedsFixture, categoriesFixture);
  const source = {
    id: selectedSource.id,
    publicURL: "https://guide.example/source.xml",
    maximumCompressedBytes: 1024 * 1024,
    maximumDecompressedBytes: 4 * 1024 * 1024,
    priority: selectedSource.priority
  };
  const records: UpstreamIdentityCrosswalkRecord[] = [
    { sourceID: source.id, xmltvChannelID: "opaque-news", externalXMLTVID: "news@en" }
  ];
  const crosswalk = fixtureSourceIdentityCrosswalk(records).get(source.id)!;
  const xml = '<tv><channel id="opaque-news"><display-name lang="en">News English</display-name></channel>'
    + '<programme start="20261001093000 +0000" stop="20261001100000 +0000" channel="opaque-news">'
    + '<title lang="en">Fixture bulletin</title></programme></tv>';
  const body = new TextEncoder().encode(xml);
  const result = await buildSourceIndex(new MemoryObjectStore(), source, body, sha256(body), seeds,
    undefined, crosswalk);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0]?.xmltvChannelID, "opaque-news");
  assert.deepEqual(result.entries[0]?.externalIdentity, {
    provider: "iptv-org", channelID: "news", feedID: "en"
  });
  assert.equal(result.entries[0]?.displayNames[0], "News English");

  const undeclaredXML = '<tv><programme start="20261001093000 +0000" stop="20261001100000 +0000" channel="opaque-news">'
    + '<title lang="en">Fixture bulletin</title></programme></tv>';
  const undeclaredBody = new TextEncoder().encode(undeclaredXML);
  const undeclared = await buildSourceIndex(new MemoryObjectStore(), source, undeclaredBody,
    sha256(undeclaredBody), seeds, undefined, crosswalk);
  assert.equal(undeclared.entries[0]?.externalIdentity, undefined,
    "a crosswalk does not manufacture an undeclared XMLTV channel");
});

test("direct XMLTV ID and trusted site map conflicts do not publish an external identity", async () => {
  const seeds = buildChannelSeeds(channelsFixture, feedsFixture, categoriesFixture);
  const source = {
    id: selectedSource.id,
    publicURL: "https://guide.example/source.xml",
    maximumCompressedBytes: 1024 * 1024,
    maximumDecompressedBytes: 4 * 1024 * 1024,
    priority: selectedSource.priority
  };
  const xml = '<tv><channel id="news@en"><display-name lang="en">News English</display-name></channel>'
    + '<programme start="20261001093000 +0000" stop="20261001100000 +0000" channel="news@en">'
    + '<title lang="en">Fixture bulletin</title></programme></tv>';
  const body = new TextEncoder().encode(xml);
  const conflictingIdentity = buildSourceIdentityCrosswalk([
    { sourceID: source.id, xmltvChannelID: "news@en", externalXMLTVID: "other@shared" }
  ], seeds).get(source.id)!;
  const result = await buildSourceIndex(new MemoryObjectStore(), source, body, sha256(body), seeds,
    undefined, conflictingIdentity);
  assert.equal(result.entries[0]?.externalIdentity, undefined);
});
