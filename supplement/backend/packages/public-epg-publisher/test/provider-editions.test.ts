import assert from "node:assert/strict";
import { test } from "node:test";
import { collectRakutenItaly, rakutenEditionXML } from "../src/provider-editions.js";
import { parseXMLTV } from "../src/xmltv.js";

const now = Date.parse("2026-12-17T21:20:00Z");
function upstream(duplicate = false) {
  const inspected: URL[] = [];
  const fetchImpl: typeof fetch = async (raw, init) => {
    const url = new URL(String(raw)); inspected.push(url);
    assert.equal(url.origin, "https://gizmo.rakuten.tv");
    assert.equal(url.pathname, "/v3/live_channels");
    assert.equal(url.searchParams.get("market_code"), "it");
    assert.equal(url.searchParams.get("per_page"), "50");
    assert.equal(init?.redirect, "error");
    const page = Number(url.searchParams.get("page"));
    return Response.json({
      meta: { pagination: { page, count: 51, per_page: 50, offset: (page - 1) * 50, total_pages: 2 } },
      data: (page === 1 ? Array.from({ length: 50 }, (_, i) => `channel-${i}`) : [duplicate ? "channel-0" : "bbc-series-it"])
        .map(id => ({ id, title: "Same display title", live_programs: [
          { id: "one", title: id, starts_at: "2026-12-17T22:15:05+01:00", ends_at: "2026-12-17T22:41:02+01:00",
            description: "Original synopsis", images: { snapshot: "https://images.example.org/art.jpg" } },
          { id: "late", title: "Crosses horizon", starts_at: "2026-12-17T22:41:02+01:00", ends_at: "2026-12-17T23:00:00+01:00",
            images: { snapshot: "https://images.example.org/private.jpg?token=no" } }
        ] }))
    });
  };
  return { fetchImpl, inspected };
}

test("fixed two-page Rakuten guide keeps edition identity and exact offset times, not matching on names", async () => {
  const { fetchImpl, inspected } = upstream();
  const stage = await collectRakutenItaly(fetchImpl, now);
  assert.equal(inspected.length, 2);
  assert.equal(stage.editions.length, 51);
  const xml = rakutenEditionXML(new TextEncoder().encode(JSON.stringify(stage)), now, Date.parse("2026-12-17T21:45:00Z"));
  const rows: Array<Parameters<Parameters<typeof parseXMLTV>[1]>[0]> = [];
  parseXMLTV(xml, row => rows.push(row));
  assert.equal(rows.length, 51);
  const target = rows.find(row => row.xmltvChannelID === "source-local:rakuten.tv:it:bbc-series-it");
  assert.equal(target?.start, Date.parse("2026-12-17T21:15:05Z"));
  assert.equal(target?.end, Date.parse("2026-12-17T21:41:02Z"));
  assert.equal(target?.artworkURL, "https://images.example.org/art.jpg");
  assert.ok(rows.every(row => row.title !== "Crosses horizon"));
});

test("rejects invalid cross-page identities, cross-market stages and stale receipt timestamps", async () => {
  await assert.rejects(collectRakutenItaly(upstream(true).fetchImpl, now), /rakuten_edition_identity_invalid/u);
  const stage = await collectRakutenItaly(upstream().fetchImpl, now);
  const encode = (x: unknown) => new TextEncoder().encode(JSON.stringify(x));
  assert.throws(() => rakutenEditionXML(encode({ ...stage, market: "es" }), now, now + 20_000), /rakuten_stage_invalid/u);
  assert.throws(() => rakutenEditionXML(encode(stage), now + 3 * 3_600_000, now + 4 * 3_600_000), /rakuten_stage_invalid/u);
});

test("the market guide omits a full-day channel placeholder but retains safe Pluto series artwork", async () => {
  const id = "62e7fa5ab5062e0007dcf97d";
  const path = "https://images.pluto.tv/series/0123456789abcdef01234567/poster.jpg";
  const { collectPlutoItaly, providerEditionXML } = await import("../src/provider-editions.js");
  const source = await collectPlutoItaly(new Set([id]), async (_url, opts) => {
    assert.equal(opts?.redirect, "error");
    return new Response(`<tv><channel id="${id}"><display-name>Series</display-name></channel>
      <programme channel="${id}" start="20261217210000 +0000" stop="20261218210000 +0000"><title>Series</title></programme>
      <programme channel="${id}" start="20261217211000 +0000" stop="20261217213000 +0000">
        <title>Exact airing</title><icon src="${path}?fit=crop&amp;w=512&amp;q=72"/></programme>
      <programme channel="${id}" start="20261217213000 +0000" stop="20261217214500 +0000">
        <title>No token leak</title><icon src="${path}?token=invalid"/></programme></tv>`);
  }, now);
  assert.equal(source.editions[0]?.programmes.length, 2);
  const bytes = providerEditionXML(new TextEncoder().encode(JSON.stringify(source)), now, now + 2_000_000, new Set([id]));
  const records: Array<Parameters<Parameters<typeof parseXMLTV>[1]>[0]> = [];
  parseXMLTV(bytes, x => records.push(x));
  assert.equal(records[0]?.artworkURL, path);
  assert.equal(records[1]?.artworkURL, undefined);
  assert.ok(records.every(row => row.xmltvChannelID === "source-local:pluto.tv:it:" + id));
});
