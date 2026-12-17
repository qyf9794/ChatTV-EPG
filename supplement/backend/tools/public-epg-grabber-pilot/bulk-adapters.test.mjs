import assert from "node:assert/strict";
import { test } from "node:test";
import https from "node:https";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import { programmeArtworkURL, makeIptvOrgRawTransport, normalizeAdapterProgrammes, parseIjmhResponse, parseSkyNZResponse,
  parseTvGuideScheduleResponse, tvGuideProgrammeArtwork, tvGuideProgrammeDetailsTargets,
  tvGuideProgrammeDetailsURL, tvGuideScheduleUrls } from "./bulk-adapters.mjs";

const rawRequest = { url: "https://raw.githubusercontent.com/matthuisman/i.mjh.nz/master/Plex/ca.xml.gz",
  host: "raw.githubusercontent.com", kind: "ijmh" };
function fakeHTTPS(t, responses) {
  const calls = [];
  t.mock.method(https, "request", (url, options, callback) => {
    const response = responses[calls.length] ?? responses.at(-1), request = new EventEmitter();
    const record = { url: String(url), options, startedAt: Date.now(), destroyed: false };
    calls.push(record);
    request.destroy = () => { record.destroyed = true; };
    request.end = (body) => {
      record.body = body;
      if (response?.hang) return;
      const deliver = () => {
        const stream = new PassThrough(); stream.statusCode = response?.status ?? 200;
        stream.headers = response?.headers ?? {}; callback(stream);
        if (stream.destroyed) return;
        for (const chunk of response?.chunks ?? []) { if (stream.destroyed) break; stream.write(chunk); }
        stream.end();
      };
      if (response?.delayMilliseconds) setTimeout(deliver, response.delayMilliseconds);
      else setImmediate(deliver);
    };
    return request;
  });
  return calls;
}
const tickClock = () => { let clock = 0; return () => clock += 1000; };

test("raw gzip transport counts compressed and decoded bytes once and admits only fixed destinations", async (t) => {
  const body = Buffer.from("<tv>synthetic</tv>"), compressed = gzipSync(body);
  const calls = fakeHTTPS(t, [{ headers: { "content-encoding": "gzip" }, chunks: [compressed.subarray(0, 5), compressed.subarray(5)] }]);
  const transport = makeIptvOrgRawTransport({ now: tickClock() });
  const response = await transport.request(rawRequest);
  assert.deepEqual(response.body, body);
  assert.equal(response.rawBytes, compressed.length); assert.equal(response.decodedBytes, body.length);
  assert.equal(transport.summary().rawResponseBytes, compressed.length);
  assert.equal(transport.summary().decodedResponseBytes, body.length);
  for (const changed of [
    { url: "http://raw.githubusercontent.com/matthuisman/i.mjh.nz/master/Plex/ca.xml.gz" },
    { url: "https://evil.example/guide.xml.gz" }, { host: "evil.example" },
    { url: "https://raw.githubusercontent.com/other/repository/master/guide.xml.gz" },
    { headers: { authorization: "synthetic-secret" } }, { headers: { Host: "evil.example" } },
    { headers: { "content-length": "99" } }, { headers: { "transfer-encoding": "chunked" } }
  ]) await assert.rejects(transport.request({ ...rawRequest, ...changed }), /bulk_/u);
  assert.equal(calls.length, 1); assert.equal(transport.summary().requestAttempts, 1);
  assert.ok(!JSON.stringify(transport.summary()).includes("<tv>"));
});

test("compressed, decoded, and aggregate overrun chunks are counted but never returned", async (t) => {
  for (const kind of ["compressed", "decoded", "total"]) {
    t.mock.restoreAll();
    const body = Buffer.from("x".repeat(1000)), compressed = gzipSync(body);
    fakeHTTPS(t, [{ headers: { "content-encoding": "gzip" }, chunks: [compressed] }]);
    const transport = makeIptvOrgRawTransport({ now: tickClock(), limits: {
      ...(kind === "compressed" ? { maxResponseCompressedBytes: compressed.length - 1 } : {}),
      ...(kind === "decoded" ? { maxResponseDecompressedBytes: 999 } : {}),
      ...(kind === "total" ? { maxTotalDecodedBytes: 999 } : {})
    } });
    await assert.rejects(transport.request(rawRequest), new RegExp(`bulk_${kind === "total" ? "total" : kind}_byte_limit`, "u"));
    assert.equal(transport.summary().rawResponseBytes, compressed.length);
    assert.equal(transport.summary().decodedResponseBytes, kind === "compressed" ? 0 : body.length);
  }
});

test("redirects are never followed and timeout destroys its only request", async (t) => {
  const redirectBody = Buffer.from("redirect");
  let calls = fakeHTTPS(t, [{ status: 302, headers: { location: "https://evil.example/redirect",
    "content-length": String(redirectBody.length) }, chunks: [redirectBody] }]);
  let transport = makeIptvOrgRawTransport({ now: tickClock() });
  await assert.rejects(transport.request(rawRequest), /bulk_redirect_rejected/u);
  assert.equal(calls.length, 1); assert.equal(calls[0].destroyed, false);
  assert.equal(transport.summary().redirectResponses, 1);
  assert.equal(transport.summary().rawResponseBytes, redirectBody.length);
  assert.equal(transport.summary().decodedResponseBytes, redirectBody.length);
  assert.equal(transport.summary().unknownFailedResponseBytesUpperBound, 0);
  t.mock.restoreAll(); calls = fakeHTTPS(t, [{ hang: true }]);
  transport = makeIptvOrgRawTransport({ now: tickClock(), limits: { requestTimeoutMilliseconds: 5 } });
  await assert.rejects(transport.request(rawRequest), /bulk_request_timeout/u);
  assert.equal(calls.length, 1); assert.equal(calls[0].destroyed, true);
});

test("queued requests are serialized, spaced, and host/total attempts remain bounded", async (t) => {
  const calls = fakeHTTPS(t, [{ chunks: [Buffer.from("{}")] }]);
  const request = { ...rawRequest, url: rawRequest.url.replace(".gz", "") };
  const transport = makeIptvOrgRawTransport({ limits: { maxRequestsPerHost: 2, maxTotalRequests: 2 } });
  await Promise.all([transport.request(request), transport.request(request)]);
  assert.ok(calls[1].startedAt - calls[0].startedAt >= 995);
  await assert.rejects(transport.request(request), /bulk_request_limit/u);
  assert.equal(calls.length, 2);
  const hostBound = makeIptvOrgRawTransport({ now: tickClock(), limits: { maxRequestsPerHost: 1 } });
  await hostBound.request(request);
  await assert.rejects(hostBound.request(request), /bulk_host_request_limit/u);
  assert.equal(hostBound.summary().requestAttempts, 1);
});

const DAY = 86_400_000, day = Date.parse("2026-11-15T00:00:00Z");
class DateStub {
  constructor(value) { this.value = value; }
  valueOf() { return this.value; }
  add(value, unit) { return new DateStub(this.value + value * (unit === "day" ? DAY : 1)); }
}
const window = { startMilliseconds: day, endMilliseconds: day + DAY };
const row = (start, stop, title = "Programme") => ({ start, stop, title });

test("normalization keeps cross-midnight overlap, exact endpoints, dedup, and no nested fields", () => {
  const programmes = [row(day - 1000, day + 1000),
    { ...row(day - 1000, day + 1000), descriptions: [
      { lang: "fr", value: "French synopsis" }, { lang: "en", value: "Exact duplicate synopsis" }
    ] },
    row(day, day + 1000, "At midnight"),
    row(day + DAY, day + DAY + 1000), row(day - 1000, day), row(day, day - 1), row(day, day + DAY + 1),
    row(day, day + 1000, "bad\u0000title"), { ...row(new DateStub(day + 1000), new DateStub(day + 2000), "Time object"), url: "never-used" }];
  const result = normalizeAdapterProgrammes(programmes, window, "en");
  assert.equal(result.length, 3); assert.equal(result[0].startMilliseconds, day - 1000);
  assert.equal(result[0].endMilliseconds, day + 1000);
  assert.deepEqual(Object.keys(result[0]), ["startMilliseconds", "endMilliseconds", "title", "language"]);
  const onDemand = normalizeAdapterProgrammes(programmes, window, "en", { includeDescriptions: true });
  assert.equal(onDemand.length, 3);
  assert.equal(onDemand[0].description, "Exact duplicate synopsis");
  assert.equal(onDemand[1].description, undefined);
});

test("normalization keeps bounded programme art, merges duplicates, and rejects logos or unsafe URLs", () => {
  const programmes = [
    { ...row(day, day + 1000, "Image field"), image: "https://images.example/posters/image.jpg" },
    { ...row(day + 1000, day + 2000, "Programme icon"), icon: "https://images.example/posters/icon.jpg" },
    row(day + 2000, day + 3000, "Duplicate icon"),
    { ...row(day + 2000, day + 3000, "Duplicate icon"), icon: "https://images.example/posters/duplicate.jpg" },
    { ...row(day + 3000, day + 4000, "HTTP"), image: "http://images.example/poster.jpg" },
    { ...row(day + 4000, day + 5000, "Credentials"), image: "https://user@images.example/poster.jpg" },
    { ...row(day + 5000, day + 6000, "Query"), image: "https://images.example/poster.jpg?size=large" },
    { ...row(day + 6000, day + 7000, "Logo field"), logo: "https://images.example/channel-logo.jpg" }
  ];
  const noIconPermission = normalizeAdapterProgrammes(programmes.slice(1, 2), window, "en");
  assert.equal(noIconPermission[0]?.artworkURL, undefined);
  const result = normalizeAdapterProgrammes(programmes, window, "en", { includeProgrammeIcons: true });
  assert.deepEqual(result.map(item => item.artworkURL), [
    "https://images.example/posters/image.jpg",
    "https://images.example/posters/icon.jpg",
    "https://images.example/posters/duplicate.jpg",
    undefined, undefined, undefined, undefined
  ]);
  assert.equal(result.some(item => item.artworkURL?.includes("channel-logo")), false);
});

test("Pluto resize-only image parameters are stripped from its exact public CDN", () => {
  const programmes = [
    { ...row(day, day + 1000, "Pluto movie poster"),
      icon: "https://images.pluto.tv/series/movie/poster.jpg?fill=blur&fit=scale-down&fm=jpg&h=281&q=80&w=500" },
    { ...row(day + 1000, day + 2000, "Pluto unknown parameter"),
      icon: "https://images.pluto.tv/series/movie/poster.jpg?token=discard" },
    { ...row(day + 2000, day + 3000, "Other image host"),
      icon: "https://images.example/poster.jpg?w=500" }
  ];
  const result = normalizeAdapterProgrammes(programmes, window, "en", { includeProgrammeIcons: true });
  assert.deepEqual(result.map(item => item.artworkURL), [
    "https://images.pluto.tv/series/movie/poster.jpg", undefined, undefined
  ]);
});

test("provider image arrays prefer poster, then backdrop, still, untyped image, and allowlisted icons", () => {
  const programmes = [
    { ...row(day, day + 1000, "Typed art"), images: [
      { type: "still", value: "https://images.example/still.jpg" },
      { type: "backdrop", value: "https://images.example/backdrop.jpg" },
      { type: "poster", value: "https://images.example/poster.jpg" },
      { type: "poster", value: "https://images.example/second-poster.jpg" }
    ], icons: [{ src: "https://images.example/icon.jpg" }] },
    { ...row(day + 1000, day + 2000, "Unsafe poster falls back"), images: [
      { type: "poster", value: "https://images.example/poster.jpg?token=private" },
      { type: "backdrop", value: "https://images.example/backdrop.jpg" }
    ] },
    { ...row(day + 2000, day + 3000, "Untyped before icon"), image: "https://images.example/untyped.jpg",
      icon: "https://images.example/icon.jpg" },
    { ...row(day + 3000, day + 4000, "Rating icon stays nested"),
      ratings: [{ icons: [{ src: "https://images.example/rating.jpg" }] }] }
  ];
  const denied = normalizeAdapterProgrammes(programmes, window, "en");
  assert.deepEqual(denied.map(item => item.artworkURL), [
    "https://images.example/poster.jpg",
    "https://images.example/backdrop.jpg",
    "https://images.example/untyped.jpg",
    undefined
  ]);
  const allowed = normalizeAdapterProgrammes(programmes, window, "en", { includeProgrammeIcons: true });
  assert.deepEqual(allowed.map(item => item.artworkURL), denied.map(item => item.artworkURL));
});

test("an explicit poster replaces a still or generic art URL for the same exact airing", () => {
  const title = "Same film";
  const still = "https://images.example/film-still.jpg";
  const poster = "https://images.example/film-poster.jpg";
  const exactAiring = row(day, day + 1_000, title);
  const merged = normalizeAdapterProgrammes([
    { ...exactAiring, images: [{ type: "still", value: still }] },
    { ...exactAiring, images: [{ type: "poster", value: poster }] }
  ], window, "en");
  assert.equal(merged.length, 1);
  assert.equal(merged[0].artworkURL, poster);

  const sameRecord = normalizeAdapterProgrammes([{
    ...exactAiring, artworkURL: still, images: [{ type: "poster", value: poster }]
  }], window, "en");
  assert.equal(sameRecord[0].artworkURL, poster);

  const posterFirst = normalizeAdapterProgrammes([
    { ...exactAiring, images: [{ type: "poster", value: poster }] },
    { ...exactAiring, images: [{ type: "still", value: still }] }
  ], window, "en");
  assert.equal(posterFirst[0].artworkURL, poster);
});

test("renewal field selection applies to movie and non-film programme rows", () => {
  const result = normalizeAdapterProgrammes([
    { ...row(day, day + 1_000, "Movie schedule"), description: "Film synopsis",
      images: [{ type: "poster", value: "https://images.example/movie-poster.jpg" }] },
    { ...row(day + 1_000, day + 2_000, "News schedule"), descriptions: [{ lang: "en", value: "News synopsis" }],
      icon: "https://images.example/news-programme-icon.jpg", logo: "https://images.example/channel-logo.jpg" }
  ], window, "en", { includeDescriptions: true, includeProgrammeIcons: true });
  assert.deepEqual(result.map(item => [item.title, item.description, item.artworkURL]), [
    ["Movie schedule", "Film synopsis", "https://images.example/movie-poster.jpg"],
    ["News schedule", "News synopsis", "https://images.example/news-programme-icon.jpg"]
  ]);
});

test("exact event sub-title is a bounded synopsis fallback and explicit descriptions win", () => {
  const mergedEvent = row(day + 4_000, day + 5_000, "Merged sports event");
  const programmes = [
    { ...row(day, day + 1_000, "Rugby final"), sub_title: "New Zealand versus South Africa" },
    { ...row(day + 1_000, day + 2_000, "Pluto sports event"), subTitle: "Tournament semifinal" },
    { ...row(day + 2_000, day + 3_000, "Supplied description"),
      subTitle: "Episode label", description: "Provider synopsis" },
    { ...row(day + 3_000, day + 4_000, "Repeated title"), subTitle: "Repeated title" },
    { ...row(day + 4_000, day + 5_000, "Bounded event"), sub_title: `${"x".repeat(1_023)}😀` },
    { ...mergedEvent, subTitle: "Fallback event label" },
    { ...mergedEvent, description: "Direct duplicate synopsis" }
  ];
  const result = normalizeAdapterProgrammes(programmes, window, "en", { includeDescriptions: true });
  assert.deepEqual(result.map(item => [item.title, item.description]), [
    ["Rugby final", "New Zealand versus South Africa"],
    ["Pluto sports event", "Tournament semifinal"],
    ["Supplied description", "Provider synopsis"],
    ["Repeated title", undefined],
    ["Bounded event", "x".repeat(1_023)],
    ["Merged sports event", "Direct duplicate synopsis"]
  ]);
  assert.equal(normalizeAdapterProgrammes([programmes[0]], window, "en")[0].description, undefined,
    "the bulk title-only default remains unchanged");
});

test("i.mjh uses only pinned parser and exact channel/site tuple, including prior-day overlap", () => {
  const channel = { site: "i.mjh.nz", site_id: "Plex/ca#provider-id", xmltv_id: "Channel@Feed", lang: "en" };
  const candidate = { site: channel.site, siteID: channel.site_id, xmltvChannelID: channel.xmltv_id };
  const calls = [];
  const parser = ({ channel: actual, date, content }) => {
    assert.equal(actual, channel); assert.equal(content, "synthetic XML"); calls.push(Number(date));
    return [{ ...row(day - 1000, day + 1000, "Cross midnight"), icon: "https://images.example/poster.jpg" }, row(day, day + 1000, "Midnight"),
      { ...row(day, day + 1000, "Wrong provider"), channel: "other-id" }];
  };
  const titleOnly = parseIjmhResponse(parser, "synthetic XML", [channel], new DateStub(day), [candidate]);
  assert.equal(titleOnly.get(channel.xmltv_id)[0]?.artworkURL, undefined,
    "the existing bulk pilot row stays title-only by default");
  calls.length = 0;
  const result = parseIjmhResponse(parser, "synthetic XML", [channel], new DateStub(day), [candidate],
    { includeProgrammeIcons: true });
  assert.deepEqual(calls, [day - DAY - 1, day - 1]);
  assert.equal(result.get(channel.xmltv_id).length, 2);
  assert.equal(result.get(channel.xmltv_id)[0]?.artworkURL, "https://images.example/poster.jpg");
  const mismatch = parseIjmhResponse(() => { throw new Error("must not run"); }, "synthetic XML", [channel], new DateStub(day),
    [{ ...candidate, siteID: "Plex/ca#other-id" }]);
  assert.deepEqual(mismatch.get(channel.xmltv_id), []);
});

test("Sky invokes only its pinned parser with one exact site identity and filters UTC day", () => {
  const channel = { site: "sky.co.nz", site_id: "12", xmltv_id: "Sky@HD", lang: "en" };
  let calls = 0;
  const result = parseSkyNZResponse(({ channel: actual, date }) => {
    calls++; assert.equal(actual, channel); assert.equal(Number(date), day);
    return [{ ...row(new DateStub(day - 5000), new DateStub(day + 5000)), description: "Sky schedule synopsis" },
      row(day + DAY, day + DAY + 1000)];
  }, "{}", new Map([[channel.xmltv_id, channel]]), new DateStub(day),
  [{ site: channel.site, siteID: channel.site_id, xmltvChannelID: channel.xmltv_id }], { includeDescriptions: true });
  assert.equal(calls, 1); assert.equal(result.get(channel.xmltv_id).length, 1);
  assert.equal(result.get(channel.xmltv_id)[0].description, "Sky schedule synopsis");
});

test("one downloaded i.mjh response supplies a rolling window across UTC midnight without extending programme times", () => {
  const start = day + 23 * 3_600_000, end = start + DAY;
  const channel = { site: "i.mjh.nz", site_id: "Plex/ca#provider-id", xmltv_id: "Channel@Feed", lang: "en" };
  const candidate = { site: channel.site, siteID: channel.site_id, xmltvChannelID: channel.xmltv_id };
  const programmes = [row(start - 3_600_000, start + 1_800_000, "Already on air"),
    row(day + DAY, day + DAY + 3_600_000, "Next UTC day"),
    row(end - 3_600_000, end, "Tomorrow evening"), row(end, end + 3_600_000, "Outside")];
  let calls = 0;
  const parsed = parseIjmhResponse(({ date, content }) => {
    calls++; assert.equal(content, "single response");
    // The pinned adapter's parser selects by programme start with strict day bounds.
    return programmes.filter(item => item.start > Number(date) && item.start < Number(date) + DAY);
  }, "single response", [channel], new DateStub(start), [candidate],
  { targetWindow: { startMilliseconds: start, endMilliseconds: end } });
  assert.equal(calls, 2, "both parser slices reuse the exact same downloaded response");
  assert.deepEqual(parsed.get(channel.xmltv_id).map(item => [item.title, item.startMilliseconds, item.endMilliseconds]),
    programmes.slice(0, 3).map(item => [item.title, item.start, item.stop]));
  assert.throws(() => parseIjmhResponse(() => [], "", [channel], new DateStub(start), [candidate]), /bulk_window_invalid/u);
  assert.throws(() => parseIjmhResponse(() => [], "", [channel], new DateStub(start), [candidate],
    { targetWindow: { startMilliseconds: start, endMilliseconds: end + 1 } }), /bulk_window_invalid/u);
});

test("TVGuide rolling collection keeps six four-hour requests and includes the following UTC day", () => {
  const start = day + 23 * 3_600_000 + 37 * 60_000;
  const urls = tvGuideScheduleUrls(start, { rollingWindow: true });
  assert.equal(urls.length, 6);
  const pages = urls.map(value => new URL(value));
  assert.deepEqual(pages.map(url => Number(url.searchParams.get("start"))),
    Array.from({ length: 6 }, (_, index) => start / 1_000 + index * 240 * 60));
  assert.equal(Number(pages.at(-1).searchParams.get("start")) + 240 * 60, (start + DAY) / 1_000);
  assert.ok(pages.every(url => url.searchParams.get("duration") === "240"));
  assert.throws(() => tvGuideScheduleUrls(start), /bulk_window_invalid/u);
  assert.throws(() => tvGuideScheduleUrls(start + 1, { rollingWindow: true }), /bulk_window_invalid/u);
});

test("TVGuide reads direct schedule fields only and generates six fixed 240-minute pages", () => {
  const programme = { title: "Direct schedule", description: "Direct schedule synopsis",
    icon: "https://images.example/programme-icon.jpg",
    startTime: String((day - 1000) / 1000), endTime: String((day + 1000) / 1000) };
  Object.defineProperty(programme, "programDetails", { get() { throw new Error("nested request forbidden"); } });
  const result = parseTvGuideScheduleResponse({ data: { items: [
    { channel: { sourceId: 12 }, programSchedules: [programme] },
    { channel: { sourceId: 123 }, programSchedules: [row(0, 1)] }
  ] } }, [{ site: "tvguide.com", siteID: "12", xmltvChannelID: "Exact@HD" },
    { site: "tvguide.com", siteID: "012", xmltvChannelID: "NoAlias@HD" }],
  { includeDescriptions: true, includeProgrammeIcons: true });
  assert.equal(result.get("Exact@HD").length, 1); assert.deepEqual(result.get("NoAlias@HD"), []);
  assert.equal(result.get("Exact@HD")[0].description, "Direct schedule synopsis");
  assert.equal(result.get("Exact@HD")[0].artworkURL, "https://images.example/programme-icon.jpg");
  const urls = tvGuideScheduleUrls(day);
  assert.equal(urls.length, 6);
  assert.deepEqual(urls.map((url) => Number(new URL(url).searchParams.get("start"))),
    Array.from({ length: 6 }, (_, i) => day / 1000 + i * 240 * 60));
  assert.ok(urls.every((url) => new URL(url).pathname === "/tvschedules/tvguide/9100001138/web"
    && new URL(url).searchParams.get("duration") === "240"));
  assert.throws(() => tvGuideScheduleUrls(day + 1), /bulk_window_invalid/u);

  const sports = parseTvGuideScheduleResponse({ data: { items: [{ channel: { sourceId: 12 }, programSchedules: [{
    title: "Rugby fixture", sub_title: "New Zealand versus South Africa",
    startTime: String(day / 1000), endTime: String((day + 1_000) / 1000)
  }] }] } }, [{ site: "tvguide.com", siteID: "12", xmltvChannelID: "Sports@HD" }],
  { includeDescriptions: true });
  assert.deepEqual(sports.get("Sports@HD")?.map(item => [item.title, item.description]), [
    ["Rugby fixture", "New Zealand versus South Africa"]
  ]);
});

test("TVGuide detail art requires an exact schedule ID and selects the provider poster", () => {
  const candidate = { site: "tvguide.com", siteID: "9200004886", xmltvChannelID: "HBO.us@East" };
  const first = Math.floor(day / 1000) + 60;
  const schedule = { data: { items: [
    { channel: { sourceId: 9200004886 }, programSchedules: [
      { programId: 9000000001, title: "Exact Film", startTime: first, endTime: first + 7_200,
        programDetails: "https://attacker.example/programdetails/9000000001/web" },
      { programId: "invalid", title: "No provider identity", startTime: first, endTime: first + 60 }
    ] },
    { channel: { sourceId: 9200004887 }, programSchedules: [
      { programId: 9000000002, title: "Other feed", startTime: first, endTime: first + 3_600 }
    ] }
  ] } };
  const targets = tvGuideProgrammeDetailsTargets(JSON.stringify(schedule), candidate, window);
  assert.deepEqual(targets.map(({ programID, title }) => [programID, title]), [["9000000001", "Exact Film"]]);
  assert.equal(tvGuideProgrammeDetailsURL(targets[0].programID),
    "https://backend.tvguide.com/tvschedules/tvguide/programdetails/9000000001/web");
  assert.throws(() => tvGuideProgrammeDetailsURL("../9000000001"), /bulk_candidate_invalid/u);

  const detail = { data: { item: { id: 9000000001, name: "Exact Film", images: [
    { bucketType: "catalog", bucketPath: "/provider/2/2/landscape.jpg",
      imageType: { typeName: "poster art", providerTypeName: "poster art" }, width: 535, height: 364 },
    { bucketType: "catalog", bucketPath: "/provider/2/2/portrait.jpg",
      imageType: { typeName: "poster art", providerTypeName: "poster art" }, width: 500, height: 733 },
    { bucketType: "catalog", bucketPath: "/provider/2/2/../wrong.jpg",
      imageType: { typeName: "poster art" }, width: 500, height: 733 },
    { bucketType: "catalog", bucketPath: "/provider/2/2/channel-logo.jpg",
      imageType: { typeName: "channel logo" }, width: 500, height: 733 }
  ] } } };
  assert.deepEqual(tvGuideProgrammeArtwork(JSON.stringify(detail), "9000000001"),
    { artworkURL: "https://www.tvguide.com/a/img/catalog/provider/2/2/portrait.jpg", artworkType: "poster" });
  assert.equal(tvGuideProgrammeArtwork(JSON.stringify({ data: { item: { ...detail.data.item, id: 9000000002 } } }),
    "9000000001"), undefined, "mismatched source detail IDs cannot supply programme art");
  assert.equal(tvGuideProgrammeArtwork(JSON.stringify({ data: { item: { id: 9000000001, images: [
    { bucketType: "catalog", bucketPath: "/provider/2/2/poster.jpg?token=x",
      imageType: { typeName: "poster art" }, width: 500, height: 733 }
  ] } } }), "9000000001"), undefined, "query-bearing and untyped provider paths are rejected");
});

test("TVGuide transport admits only fixed schedule and numeric programme-detail paths", async t => {
  const calls = fakeHTTPS(t, [{ chunks: [Buffer.from('{"data":{"item":{}}}')] }]);
  const transport = makeIptvOrgRawTransport({ now: tickClock(), limits: {
    maxTotalRequests: 1, maxRequestsPerHost: 1
  } });
  const detail = { url: "https://backend.tvguide.com/tvschedules/tvguide/programdetails/9000000001/web",
    host: "backend.tvguide.com", kind: "tvguide-artwork", method: "GET", headers: { referer: "https://www.tvguide.com/" } };
  const response = await transport.request(detail);
  assert.match(response.body.toString(), /data/u);
  assert.equal(new URL(calls[0].url).pathname,
    "/tvschedules/tvguide/programdetails/9000000001/web");
  for (const changed of [
    { url: detail.url.replace("9000000001", "../private") },
    { url: detail.url + "?apiKey=not-allowed" },
    { url: detail.url.replace("programdetails/", "unreviewed/") },
    { url: detail.url.replace("backend.tvguide.com", "evil.example") },
    { method: "POST" }, { kind: "other" }, { kind: "tvguide" }, { kind: "tvguide.com" }
  ]) await assert.rejects(transport.request({ ...detail, ...changed }), /bulk_.*rejected/u);
  assert.equal(calls.length, 1);
  assert.equal(transport.summary().requestAttempts, 1);
});


test("unread failure reservations consume the aggregate bound and oversized bodies are rejected without buffering", async (t) => {
  for (const kind of ["redirect", "http", "delayed-http", "length", "overrun", "timeout", "truncated", "gzip-file-error"]) {
    t.mock.restoreAll();
    const response = kind === "redirect" ? { status: 302, chunks: [Buffer.from("redirect")] }
      : kind === "http" ? { status: 503, headers: { "content-length": "5" }, chunks: [Buffer.from("error")] }
      : kind === "delayed-http" ? { status: 503, headers: { "content-length": "5" }, chunks: [Buffer.from("error")], delayMilliseconds: 25 }
      : kind === "length" ? { status: 404, headers: { "content-length": "65537" }, chunks: [Buffer.alloc(65537)] }
      : kind === "overrun" ? { status: 404, chunks: [Buffer.alloc(65537)] }
      : kind === "timeout" ? { hang: true }
      : kind === "gzip-file-error" ? { status: 404, chunks: [Buffer.from("Not Found")] }
      : { status: 400, headers: { "content-length": "5" }, chunks: [Buffer.from("abc")] };
    const calls = fakeHTTPS(t, [response]);
    const transport = makeIptvOrgRawTransport({ now: tickClock(), limits: {
      maxResponseCompressedBytes: 100, maxResponseDecompressedBytes: 10, maxTotalDecodedBytes: 10,
      requestTimeoutMilliseconds: kind === "timeout" ? 5 : 1_000
    } });
    const request = kind === "gzip-file-error" ? rawRequest : { ...rawRequest, url: rawRequest.url.replace(".gz", "") };
    await assert.rejects(transport.request(request), /bulk_/u);
    const summary = transport.summary();
    assert.equal(summary.reservedBytes, 0);
    if (kind === "redirect" || kind === "http" || kind === "delayed-http" || kind === "gzip-file-error") {
      const actualBytes = kind === "redirect" ? 8 : kind === "gzip-file-error" ? 9 : 5;
      assert.equal(summary.unknownFailedResponseBytesUpperBound, 0);
      assert.equal(summary.rawResponseBytes, actualBytes);
      assert.equal(summary.decodedResponseBytes, actualBytes);
    } else {
      assert.equal(summary.unknownFailedResponseBytesUpperBound, kind === "truncated" ? 7 : 10);
      assert.equal(summary.rawResponseBytes, kind === "truncated" ? 3 : kind === "overrun" ? 65537 : 0);
      assert.equal(summary.decodedResponseBytes, kind === "truncated" ? 3 : 0);
    }
    if (kind === "length" || kind === "overrun" || kind === "timeout" || kind === "truncated") {
      await assert.rejects(transport.request(request), /bulk_total_byte_limit/u);
    }
    assert.equal(calls.length, 1);
  }
});

test("complete small HTTP failures consume actual bytes, and UTF-8 Sky POST framing is transport-owned", async (t) => {
  const errorBody = Buffer.from("404 节目暂不可用", "utf8");
  const calls = fakeHTTPS(t, [{ status: 404, headers: { "content-length": String(errorBody.length) }, chunks: [errorBody] },
    { chunks: [Buffer.from("{}")] }]);
  const errorBudget = makeIptvOrgRawTransport({ now: tickClock(), limits: { maxTotalDecodedBytes: errorBody.length } });
  await assert.rejects(errorBudget.request({ ...rawRequest, url: rawRequest.url.replace(".gz", "") }), /bulk_http_status_rejected/u);
  const errorSummary = errorBudget.summary();
  assert.equal(errorSummary.rawResponseBytes, errorBody.length);
  assert.equal(errorSummary.decodedResponseBytes, errorBody.length);
  assert.equal(errorSummary.unknownFailedResponseBytesUpperBound, 0);
  assert.ok(!JSON.stringify(errorSummary).includes("节目"));
  await assert.rejects(errorBudget.request({ ...rawRequest, url: rawRequest.url.replace(".gz", "") }), /bulk_total_byte_limit/u);
  assert.equal(calls.length, 1, "measured error bytes exhaust the actual remaining aggregate budget");

  t.mock.restoreAll();
  const skyCalls = fakeHTTPS(t, [{ chunks: [Buffer.from("{}")]}]);
  const body = JSON.stringify({ query: "节目 guide" });
  const transport = makeIptvOrgRawTransport({ now: tickClock() });
  await transport.request({ url: "https://api.skyone.co.nz/exp/graph", host: "api.skyone.co.nz", kind: "sky",
    method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal(skyCalls[0].options.headers["content-length"], String(Buffer.byteLength(body, "utf8")));
  assert.deepEqual(skyCalls[0].body, Buffer.from(body, "utf8"));
  assert.ok(Buffer.byteLength(body, "utf8") > body.length, "fixture exercises multibyte UTF-8 framing");
});

test("the next response receives only remaining aggregate admission and an overrun is fully counted", async (t) => {
  const calls = fakeHTTPS(t, [{ chunks: [Buffer.from("123456")] }, { chunks: [Buffer.from("78901")] }]);
  const transport = makeIptvOrgRawTransport({ now: tickClock(), limits: {
    maxResponseDecompressedBytes: 10, maxTotalDecodedBytes: 10
  } });
  const request = { ...rawRequest, url: rawRequest.url.replace(".gz", "") };
  assert.equal((await transport.request(request)).decodedBytes, 6);
  await assert.rejects(transport.request(request), /bulk_total_byte_limit/u);
  assert.equal(transport.summary().decodedResponseBytes, 11);
  assert.equal(transport.summary().unknownFailedResponseBytesUpperBound, 0);
  assert.equal(transport.summary().reservedBytes, 0);
  assert.equal(calls.length, 2);
});


test("all six legacy base feed paths are rejected before any HTTPS attempt", async (t) => {
  const calls = fakeHTTPS(t, []);
  const transport = makeIptvOrgRawTransport({ now: tickClock() });
  for (const path of ["Plex/us", "PlutoTV/us", "SamsungTVPlus/us", "SamsungTVPlus/gb", "SamsungTVPlus/in", "au/Sydney/epg"]) {
    for (const extension of [".xml", ".xml.gz"]) {
      await assert.rejects(transport.request({ ...rawRequest,
        url: `https://raw.githubusercontent.com/matthuisman/i.mjh.nz/master/${path}${extension}` }),
      /bulk_base_source_excluded/u);
    }
  }
  assert.equal(calls.length, 0);
  assert.equal(transport.summary().requestAttempts, 0);
  assert.equal(transport.summary().reservedBytes, 0);
});


test("complete compressed errors release only unused reservations and retain configured raw caps", async (t) => {
  const errorBody = Buffer.from("unavailable"), compressed = gzipSync(errorBody);
  fakeHTTPS(t, [{ status: 503, headers: { "content-encoding": "gzip", "content-length": String(compressed.length) }, chunks: [compressed] }]);
  const transport = makeIptvOrgRawTransport({ now: tickClock() });
  await assert.rejects(transport.request(rawRequest), { message: "bulk_http_status_rejected", statusCode: 503 });
  assert.equal(transport.summary().rawResponseBytes, compressed.length);
  assert.equal(transport.summary().decodedResponseBytes, errorBody.length);
  assert.equal(transport.summary().unknownFailedResponseBytesUpperBound, 0);
  t.mock.restoreAll();
  const calls = fakeHTTPS(t, [{ status: 503, headers: { "content-encoding": "gzip", "content-length": String(compressed.length) }, chunks: [compressed] }]);
  const bounded = makeIptvOrgRawTransport({ now: tickClock(), limits: { maxResponseCompressedBytes: compressed.length - 1 } });
  await assert.rejects(bounded.request(rawRequest), /bulk_error_body_byte_limit/u);
  assert.equal(bounded.summary().rawResponseBytes, 0);
  assert.equal(bounded.summary().unknownFailedResponseBytesUpperBound, 64 * 1024 * 1024);
  assert.equal(calls.length, 1);
});

test("only reviewed Pluto series tiles survive as icon fallback", () => {
  const image = "https://images.pluto.tv/series/0123456789abcdef01234567/tile.jpg";
  const select = src => programmeArtworkURL({ icons: [{ src }] }, { plutoSeriesOnly: true });
  assert.equal(select(image + "?fit=fill&h=660&q=75"), image);
  for (const invalid of ["?token=test", "?q=101", "?w=0", "?fit=unknown", "?fm=jpg&fm=png", "#secret"]) {
    assert.equal(select(image + invalid), "");
  }
  for (const invalid of [image.replace("/series/", "/channels/"), image.replace("images.", "other.")]) {
    assert.equal(select(invalid), "");
  }
  assert.equal(programmeArtworkURL({ poster: "https://images.example/poster.jpg", icons: [{ src: image }] },
    { plutoSeriesOnly: true }), "https://images.example/poster.jpg");
});
