import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PUBLIC_EPG_CURRENT_KEY,
  PUBLIC_EPG_GRABBER_SOURCE_REGISTRY,
  PUBLIC_EPG_LOCAL_BULK_SOURCE_REGISTRY,
  PUBLIC_EPG_LOCAL_BASE_REPROJECTION,
  PUBLIC_EPG_PREFIX,
  type PublicEpgSupplementManifest,
  type PublicProgrammeChannel
} from "@vocaltv/public-epg-contract";
import { createPublishedDemandReader, PUBLISHED_DEMAND_ROUTE_COUNT,
  resolvePublishedDemandRoute } from "../src/published-demand.js";
import { ExpandedPublicEPGObjectStore } from "../src/namespace-store.js";
import { jsonBytes, putImmutable, sha256 } from "../src/encoding.js";
import { programmeRecords, writeRoutedDirectory } from "../src/index-builder.js";
import { parseXMLTV } from "../src/xmltv.js";
import { MemoryObjectStore } from "./fixtures.js";

const NOW = Date.parse("2026-12-02T10:00:00.000Z");
const SOURCE_REVISION = "a".repeat(64);

class CountingStore extends MemoryObjectStore {
  getCalls = 0;
  getWithETagCalls = 0;

  override async get(key: string, maximumBytes = 64 * 1024 * 1024) {
    this.getCalls += 1;
    return super.get(key, maximumBytes);
  }

  override async getWithETag(key: string, maximumBytes: number) {
    this.getWithETagCalls += 1;
    return super.getWithETag(key, maximumBytes);
  }

  resetReads() { this.getCalls = 0; this.getWithETagCalls = 0; }
}

function xmlFor(publicKey: string, gap: boolean): Uint8Array {
  const nextStart = gap ? "20261202110000" : "20261202103000";
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?><tv>`
    + `<channel id="${publicKey}"><display-name lang="en">Five USA</display-name></channel>`
    + `<programme start="20261202093000 +0000" stop="20261202103000 +0000" channel="${publicKey}">`
    + `<title lang="en">Current &amp; &lt;show&gt;</title><sub-title>Unselected fallback</sub-title><desc>Current description</desc><image type="poster">https://images.example/current-poster.png</image><credits><director>D &amp; T</director></credits><date>20261202</date><category>News</category></programme>`
    + `<programme start="${nextStart} +0000" stop="20261202120000 +0000" channel="${publicKey}">`
    + `<title lang="en">Next show</title><sub-title>Rugby final: New Zealand &amp; South Africa</sub-title></programme></tv>`);
}

async function publishFixture(options: { stale?: boolean; wrongIdentity?: boolean; gap?: boolean } = {}) {
  const base = new CountingStore();
  const store = new ExpandedPublicEPGObjectStore(base, "v4");
  const route = resolvePublishedDemandRoute("5USA.uk@SD");
  assert.ok(route);
  const rawXML = xmlFor(route.publicKey, options.gap ?? false);
  const artifact = await putImmutable(store, "xml", rawXML);
  const channel: PublicProgrammeChannel = {
    sourceID: route.sourceID,
    sourceRevision: SOURCE_REVISION,
    sourcePriority: route.sourcePriority,
    xmltvChannelID: route.publicKey,
    displayNames: ["Five USA"],
    displayNameLanguages: ["en"],
    externalIdentity: {
      provider: "iptv-org",
      channelID: options.wrongIdentity ? "wrong-channel" : "5USA.uk",
      feedID: "SD"
    },
    days: [{ utcDay: "2026-12-02", parts: [{ ...artifact, utcDay: "2026-12-02", part: 0,
      xmlSha256: sha256(rawXML) }] }]
  };
  const programmeRoot = await writeRoutedDirectory(store, "programme", programmeRecords([channel]));
  const identityRoot = await writeRoutedDirectory(store, "identity", []);
  const programmeNameRoot = await writeRoutedDirectory(store, "programme-names", []);
  const generatedAt = new Date(NOW - 60_000).toISOString();
  const validUntil = new Date(NOW + 12 * 60 * 60_000).toISOString();
  const sources = [...PUBLIC_EPG_GRABBER_SOURCE_REGISTRY, ...PUBLIC_EPG_LOCAL_BULK_SOURCE_REGISTRY,
    ...PUBLIC_EPG_LOCAL_BASE_REPROJECTION].map((source) => source.id === route.sourceID
      ? { sourceID: source.id, sourceRevision: SOURCE_REVISION,
        status: options.stale ? "stale" as const : "ready" as const,
        lastGoodAt: generatedAt }
      : { sourceID: source.id, sourceRevision: null, status: "unavailable" as const, lastGoodAt: null });
  const manifest: PublicEpgSupplementManifest = {
    schemaVersion: 3,
    publicationKind: "programme-supplement",
    revision: "b".repeat(64),
    generatedAt,
    validUntil,
    previousRevision: null,
    sources,
    identityRoot,
    programmeRoot,
    programmeNameRoot
  };
  const manifestBytes = jsonBytes(manifest);
  const manifestDigest = sha256(manifestBytes);
  const pointer = {
    schemaVersion: 1,
    revision: manifest.revision,
    manifestKey: `${PUBLIC_EPG_PREFIX}manifests/${manifestDigest}.json`,
    manifestSha256: manifestDigest
  };
  await store.put(pointer.manifestKey, manifestBytes, { contentType: "application/json", cacheControl: "immutable" });
  await store.put(PUBLIC_EPG_CURRENT_KEY, jsonBytes(pointer), { contentType: "application/json", cacheControl: "no-cache" });
  base.resetReads();
  return { base, route };
}

test("the published resolver is pinned to the exact expanded 364-row roster", () => {
  assert.equal(PUBLISHED_DEMAND_ROUTE_COUNT, 364);
  const route = resolvePublishedDemandRoute("5USA.uk@SD");
  assert.ok(route);
  assert.equal(route.site, "freeview.co.uk");
  assert.equal(route.sourceID, "iptv-org:grabber:freeview.co.uk");
  const airtel = resolvePublishedDemandRoute("ABPNews.in@SD");
  assert.ok(airtel);
  assert.equal(airtel.site, "airtelxstream.in");
  assert.equal(airtel.sourceID, "iptv-org:grabber:airtelxstream.in");
  const publicEPG = resolvePublishedDemandRoute("10Bold.au@Sydney");
  assert.ok(publicEPG);
  assert.equal(publicEPG.site, "i.mjh.nz");
  assert.equal(publicEPG.sourceID, "public-68cf04206c85720419d2d391");
  assert.equal(resolvePublishedDemandRoute("5USA.uk@SD", "0".repeat(64)), null);
  assert.equal(resolvePublishedDemandRoute("unknown@feed"), null);
});

test("a current published programme shard loads with bounded reads and zero provider requests", async () => {
  const { base, route } = await publishFixture();
  const read = createPublishedDemandReader(base);
  const writesBeforeRead = base.puts.length;
  const collection = await read(route, NOW);
  assert.ok(collection);
  assert.equal(collection.requestCount, 0);
  assert.equal(collection.sourceID, route.sourceID);
  assert.equal(collection.routeID, route.routeID);
  assert.ok(Date.parse(collection.validUntil) > NOW);
  assert.ok(Date.parse(collection.validUntil) <= NOW + 6 * 60 * 60_000);
  const programmes: Array<{ title: string; start: number; end: number; description: string | null; artworkURL?: string }> = [];
  const channels = parseXMLTV(collection.xml, (programme) => programmes.push(programme));
  assert.deepEqual([...channels.keys()], [route.publicKey]);
  assert.deepEqual(programmes.map((programme) => programme.title), ["Current & <show>", "Next show"]);
  assert.deepEqual(programmes.map((programme) => programme.description), [
    "Current description", "Rugby final: New Zealand & South Africa"
  ]);
  assert.match(new TextDecoder().decode(collection.xml), /<title lang="en">Next show<\/title><desc>Rugby final: New Zealand &amp; South Africa<\/desc>/u);
  const selectedXML = new TextDecoder().decode(collection.xml);
  assert.match(selectedXML, /<image type="poster">/u);
  assert.match(selectedXML, /<director>D &amp; T<\/director>/u);
  assert.match(selectedXML, /<date>20261202<\/date>/u);
  assert.equal(programmes[0]?.artworkURL, "https://images.example/current-poster.png");
  assert.ok(base.getWithETagCalls <= 1);
  assert.ok(base.getCalls <= 5, `expected at most five object reads, got ${base.getCalls}`);
  assert.equal(base.puts.length, writesBeforeRead);
});

test("a published proof expires at the current programme end when the next row has a gap", async () => {
  const { base, route } = await publishFixture({ gap: true });
  const collection = await createPublishedDemandReader(base)(route, NOW);
  assert.ok(collection);
  assert.equal(collection.validUntil, "2026-12-02T10:30:00.000Z");
  const programmes: string[] = [];
  parseXMLTV(collection.xml, (programme) => programmes.push(programme.title));
  assert.deepEqual(programmes, ["Current & <show>"]);
});

test("stale and wrong-identity publication evidence is never loadable", async (t) => {
  await t.test("stale source status", async () => {
    const { base, route } = await publishFixture({ stale: true });
    const reader = createPublishedDemandReader(base);
    assert.equal(await reader(route, NOW), null);
    assert.ok(base.getCalls <= 2);
  });
  await t.test("exact route does not accept a conflicting Channel+Feed row", async () => {
    const { base, route } = await publishFixture({ wrongIdentity: true });
    assert.equal(await createPublishedDemandReader(base)(route, NOW), null);
  });
  await t.test("a changed site ID cannot reuse the reviewed route ID", async () => {
    const { base, route } = await publishFixture();
    const altered = { ...route, siteID: `${route.siteID}-other` };
    assert.equal(await createPublishedDemandReader(base)(altered, NOW), null);
    assert.equal(base.getWithETagCalls, 0);
  });
});
