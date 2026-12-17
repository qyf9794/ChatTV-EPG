import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PUBLIC_EPG_LIMITS,
  validPublicGuideCandidatePosting,
  type PublicGuideCandidatePosting
} from "@vocaltv/public-epg-contract";
import { buildGuideCandidateRecords } from "../src/guide-candidates.js";
import { buildChannelSeeds } from "../src/identity.js";
import { sha256 } from "../src/encoding.js";
import { categoriesFixture, channelsFixture, feedsFixture, FixedPublicUpstream, guidesFixture } from "./fixtures.js";
import { createGuideSourceLookup } from "../src/guide-source-lookup.js";
import { publicGuideCandidatesSource } from "../src/sources.js";

const seeds = buildChannelSeeds(channelsFixture, feedsFixture, categoriesFixture);

test("guide candidates publish only exact public identities and URL-free metadata postings", () => {
  const rows = [
    ...guidesFixture,
    { channel: "news", feed: null, site: "newsbase.example", site_id: "news", site_name: "News", lang: "eng",
      sources: [{ url: "https://unpublished.invalid/guide.xml" }] },
    { channel: "unpublished", feed: null, site: "unbound.example", site_id: "unbound", site_name: "News Unbound", lang: "en",
      sources: [{ url: "https://unpublished.invalid/guide.xml" }] },
    { channel: "news", feed: "unknown-feed", site: "unknownfeed.example", site_id: "unknown", site_name: "News Unknown Feed", lang: "en",
      sources: [{ url: "https://unpublished.invalid/guide.xml" }] }
  ];
  const records = buildGuideCandidateRecords(rows, seeds);
  const byTerm = new Map(records.map(({ value }) => [value.term, value]));
  const exact = byTerm.get("id:news@en");
  assert.ok(exact);
  assert.equal(exact!.candidates.length, 1);
  assert.deepEqual(exact!.candidates[0], {
    site: "fixture.example", siteID: "news-en", siteName: "News World", language: "en",
    channelID: "news", feedID: "en"
  });
  assert.equal(byTerm.get("channel:news")?.candidates.length, 2);
  assert.ok(byTerm.get("name:n")?.candidates.some((candidate) => candidate.siteID === "news"));
  const artflix = byTerm.get("name:artflix")?.candidates.find((candidate) => candidate.siteID === "ARTFLIX");
  assert.deepEqual(artflix && [artflix.channelID, artflix.feedID], [null, null]);
  const unbound = byTerm.get("name:news unbound")?.candidates.find((candidate) => candidate.siteID === "unbound");
  assert.deepEqual(unbound && [unbound.channelID, unbound.feedID], [null, null]);
  assert.equal(byTerm.has("id:unpublished@"), false);
  assert.equal(byTerm.has("channel:unpublished"), false);
  assert.equal(records.every(({ hash, value }) => hash === sha256(value.term)), true);
  assert.ok(records.every(({ value }) => validPublicGuideCandidatePosting(value)));
  assert.equal(JSON.stringify(records).includes("unpublished.invalid"), false);
  assert.equal(JSON.stringify(records).includes("private.test.invalid"), false);
  assert.equal(JSON.stringify(records).includes("\"url\""), false);
});

test("guide candidate postings are deterministically capped and marked truncated", () => {
  const rows = Array.from({ length: PUBLIC_EPG_LIMITS.maxGuideCandidatesPerPosting + 1 }, (_, index) => ({
    channel: "news", feed: "en", site: `station${index}.example`, site_id: `station-${index}`,
    site_name: "Popular Guide Name", lang: "en"
  }));
  const records = buildGuideCandidateRecords(rows, seeds);
  const posting = records.find(({ value }) => value.term === "name:popular guide name")?.value as PublicGuideCandidatePosting | undefined;
  assert.ok(posting);
  assert.equal(posting!.ambiguous, true);
  assert.equal(posting!.candidates.length, PUBLIC_EPG_LIMITS.maxGuideCandidatesPerPosting);
  assert.ok(validPublicGuideCandidatePosting(posting));
  assert.equal(validPublicGuideCandidatePosting({
    ...posting,
    candidates: [{ ...posting!.candidates[0], url: "https://untrusted.invalid/guide.xml" }]
  }), false);
  assert.equal(validPublicGuideCandidatePosting({
    ...posting,
    candidates: posting!.candidates.slice(0, -1)
  }), false, "truncated postings must contain the full bounded result set");
  assert.equal(validPublicGuideCandidatePosting({
    ...posting,
    candidates: [{ ...posting!.candidates[0], siteName: "界".repeat(86) }]
  }), false, "label limits use UTF-8 bytes, matching native readers");
});

test("bounded name postings prefer confirmed public identities over unbound rows", () => {
  const unboundRows = Array.from({ length: PUBLIC_EPG_LIMITS.maxGuideCandidatesPerPosting }, (_, index) => ({
    channel: `unlisted-${index}`, feed: null, site: `unlisted${index}.example`, site_id: `unlisted-${index}`,
    site_name: "Shared Guide Name", lang: "en"
  }));
  const records = buildGuideCandidateRecords([
    ...unboundRows,
    { channel: "news", feed: "en", site: "confirmed.example", site_id: "confirmed-news",
      site_name: "Shared Guide Name", lang: "en" }
  ], seeds);
  const posting = records.find(({ value }) => value.term === "name:shared guide name")?.value;
  assert.ok(posting?.ambiguous);
  assert.equal(posting?.candidates.length, PUBLIC_EPG_LIMITS.maxGuideCandidatesPerPosting);
  assert.ok(posting?.candidates.some((candidate) => candidate.channelID === "news" && candidate.feedID === "en"));
  assert.equal(posting?.candidates.filter((candidate) => candidate.channelID === null).length, 11);
});

test("on-demand source lookup is hash-only, coalesces public reads and preserves feed constraints", async () => {
  let now = 1_000_000;
  const upstream = new FixedPublicUpstream();
  const lookup = createGuideSourceLookup({ fetchImpl: upstream.fetch, now: () => now });
  const exactBody = { operation: "guide-sources", channelHash: sha256("channel:news"), feedHash: sha256("id:news@en"),
    feedProved: true, nameHashes: [sha256("name:artflix")] };
  assert.equal((await lookup({ ...exactBody, name: "raw private name" })).status, 400);
  assert.equal(upstream.requests.size, 0);
  const nameBody = { operation: "guide-sources", feedProved: false, nameHashes: [sha256("name:artflix")] };
  const [exact, name] = await Promise.all([lookup(exactBody), lookup(nameBody)]);
  assert.equal(exact.body.result?.match, "feed");
  assert.equal(exact.body.result?.candidates[0]?.siteID, "news-en");
  assert.equal(name.body.result?.match, "name");
  assert.equal(name.body.result?.candidates[0]?.channelID, null);
  assert.equal(upstream.requests.size, 3);
  assert.ok([...upstream.requests.values()].every(count => count === 1));

  const mismatch = await lookup({ ...exactBody, feedHash: sha256("id:news@unknown"), nameHashes: [sha256("name:news world")] });
  assert.deepEqual(mismatch.body.result?.candidates, []);
  upstream.failingMetadataSourceIDs.add(publicGuideCandidatesSource.id);
  now += 3_600_001;
  assert.deepEqual((await lookup(exactBody)).body, exact.body);
  assert.deepEqual((await lookup(exactBody)).body, exact.body);
  assert.equal(upstream.requests.get(publicGuideCandidatesSource.id), 2);
  now += 6 * 3_600_000;
  assert.equal((await lookup(exactBody)).status, 503);
});

test("reviewed load routes survive the public candidate cap while additional routes stay routeID-only", async () => {
  const rows = Array.from({ length: PUBLIC_EPG_LIMITS.maxGuideCandidatesPerPosting }, (_, index) => ({
    channel: "news", feed: "en", site: `station${index}.example`, site_id: `station-${index}`,
    site_name: `Station ${index}`, lang: "en"
  }));
  const upstream = new FixedPublicUpstream();
  upstream.metadataOverrides.set(publicGuideCandidatesSource.id, rows);
  const lookup = createGuideSourceLookup({ fetchImpl: upstream.fetch, now: () => 1_000_000 });
  const exactBody = { operation: "guide-sources", channelHash: sha256("channel:news"), feedHash: sha256("id:news@en"),
    feedProved: true, nameHashes: [] };
  const routes = [
    { site: "pluto.tv", siteID: "reviewed-primary", sourceID: "iptv-org:grabber:pluto.tv",
      routeID: sha256("vocaltv-public-epg-route-v1\nnews@en\npluto.tv\nreviewed-primary"), directoryName: "Reviewed primary" },
    { site: "i.mjh.nz", siteID: "Plex/ca#reviewed-alternate", sourceID: "iptv-org:grabber:i.mjh.nz",
      routeID: sha256("vocaltv-public-epg-route-v1\nnews@en\ni.mjh.nz\nPlex/ca#reviewed-alternate"), directoryName: "Reviewed alternate" }
  ];
  const response = await lookup(exactBody, () => routes);
  const result = response.body.result!;
  assert.equal(result.truncated, true);
  assert.equal(result.candidates.length, PUBLIC_EPG_LIMITS.maxGuideCandidatesPerPosting);
  assert.deepEqual(result.candidates.slice(0, 2).map(candidate => [candidate.site, candidate.siteID,
    candidate.demandSourceID, candidate.demandRouteID]), [
    ["pluto.tv", "reviewed-primary", "iptv-org:grabber:pluto.tv", routes[0]!.routeID],
    ["i.mjh.nz", "Plex/ca#reviewed-alternate", undefined, routes[1]!.routeID]
  ]);
  assert.equal(result.candidates.filter(candidate => candidate.demandRouteID).length, 2);
});

test("published candidates appear as ready only with fresh exact evidence and stay route-only for older clients", async () => {
  const now = 1_000_000;
  const upstream = new FixedPublicUpstream();
  const lookup = createGuideSourceLookup({ fetchImpl: upstream.fetch, now: () => now });
  const exactBody = { operation: "guide-sources", channelHash: sha256("channel:news"), feedHash: sha256("id:news@en"),
    feedProved: true, nameHashes: [] };
  const routeID = (site: string, id: string) => sha256(`vocaltv-public-epg-route-v1\nnews@en\n${site}\n${id}`);
  const live = { site: "pluto.tv", siteID: "primary", sourceID: "iptv-org:grabber:pluto.tv",
    routeID: routeID("pluto.tv", "primary"), directoryName: "Live" };
  const scheduled = { site: "i.mjh.nz", siteID: "Plex/ca#published", sourceID: "public-f052ed19cc993c717cc4e430",
    routeID: routeID("i.mjh.nz", "Plex/ca#published"), publishedOnly: true, readyUntil: now + 60_000 };
  const response = await lookup(exactBody, async () => [live, scheduled]);
  const [first, second] = response.body.result!.candidates;
  assert.equal(first?.demandRouteID, scheduled.routeID);
  assert.equal(first?.demandRouteSourceID, scheduled.sourceID);
  assert.equal(first?.demandSourceID, undefined);
  assert.equal(first?.demandReadyUntil, scheduled.readyUntil);
  assert.equal(second?.demandSourceID, live.sourceID);

  const stale = await lookup(exactBody, async () => [{ ...scheduled, readyUntil: now }]);
  assert.ok(stale.body.result?.candidates.every(candidate => candidate.demandRouteID === undefined));
  const unproved = await lookup({ ...exactBody, feedProved: false }, async () => [scheduled]);
  assert.ok(unproved.body.result?.candidates.every(candidate => candidate.demandRouteID === undefined));
});
