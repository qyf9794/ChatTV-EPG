import { boundGeneratedXML, XML_HEADER, XML_FOOTER, MAX_SOURCE_XML_BYTES, partitionGeneratedChannelXML, type GeneratedChannelXML } from "./generated-xml-budget.js";
import { parseXMLTV, programmeArtworkMarkup, safeProgrammeArtworkURL } from "./xmltv.js";

export const RAKUTEN_SOURCE_ID = "iptv-org:grabber:rakuten.tv";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const PAGE_SIZE = 50;
const MAX_PAGES = 3;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_STAGE_BYTES = 4 * 1024 * 1024;
const MAX_PLUTO_XML_BYTES = 8 * 1024 * 1024;
export const PLUTO_SOURCE_ID = "iptv-org:grabber:pluto.tv";
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u;
type Json = Record<string, unknown>;
type Programme = { start: number; end: number; title: string; description: string; artwork: string | null };
type Edition = { id: string; title: string; programmes: Programme[] };
type Stage = { schemaVersion: 1; provider: "rakuten.tv" | "pluto.tv"; market: "it"; collectedAt: number; from: number; until: number; editions: Edition[] };

function asRecord(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("rakuten_invalid_record");
  return value as Json;
}
function label(raw: unknown, max: number): string {
  return typeof raw === "string" ? raw.replace(/[\p{Cc}\p{Surrogate}\ufffe\uffff]/gu, " ").trim().slice(0, max) : "";
}
function time(raw: unknown): number {
  return typeof raw === "string" && TIME.test(raw) ? Date.parse(raw) : Number.NaN;
}
function escape(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function stamp(at: number): string {
  return new Date(at).toISOString().replace(/[-:T]/gu, "").slice(0, 14) + " +0000";
}

async function boundedBody(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
    throw new Error("provider_edition_fetch_failed");
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) throw new Error("provider_edition_fetch_size");
      chunks.push(next.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}

async function readPage(fetchImpl: typeof fetch, page: number, from: number, until: number): Promise<Json> {
  const url = new URL("https://gizmo.rakuten.tv/v3/live_channels");
  url.search = new URLSearchParams({
    classification_id: "36", device_identifier: "web", locale: "it", market_code: "it",
    device_stream_audio_quality: "2.0", device_stream_hdr_type: "NONE", device_stream_video_quality: "FHD",
    epg_duration_minutes: "360", epg_starts_at: new Date(from).toISOString(),
    epg_ends_at: new Date(until).toISOString(),
    epg_starts_at_timestamp: (from / 1000).toFixed(1), epg_ends_at_timestamp: (until / 1000).toFixed(1),
    page: String(page), per_page: String(PAGE_SIZE)
  }).toString();
  const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(12_000), headers: { accept: "application/json" } });
  if (!/^application\/json\b/iu.test(response.headers.get("content-type") ?? "")) throw new Error("rakuten_fetch_failed");
  return asRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await boundedBody(response, MAX_PAGE_BYTES))));
}

/** Collect only the fixed Italy public catalogue, before credentials are made available. */
export async function collectRakutenItaly(fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<Stage> {
  const from = Math.floor(now / HOUR) * HOUR, until = from + DAY;
  const editions: Edition[] = [], seen = new Set<string>();
  let expectedPages = 0, expectedCount = 0;
  for (let page = 1; page <= (expectedPages || 1); page++) {
    const body = await readPage(fetchImpl, page, from, until);
    const pager = asRecord(asRecord(body.meta).pagination);
    if (typeof pager.count !== "number" || !Number.isSafeInteger(pager.count)
      || pager.count < 1 || pager.count > PAGE_SIZE * MAX_PAGES || pager.per_page !== PAGE_SIZE
      || pager.page !== page || pager.offset !== (page - 1) * PAGE_SIZE
      || pager.total_pages !== Math.ceil(pager.count / PAGE_SIZE)
      || page > 1 && (pager.total_pages !== expectedPages || pager.count !== expectedCount)
      || !Array.isArray(body.data) || body.data.length !== Math.min(PAGE_SIZE, pager.count - (page - 1) * PAGE_SIZE)) {
      throw new Error("rakuten_pagination_invalid");
    }
    expectedPages = pager.total_pages as number;
    expectedCount = pager.count;
    for (const value of body.data) {
      const row = asRecord(value), id = row.id;
      if (typeof id !== "string" || !SLUG.test(id) || seen.has(id)) throw new Error("rakuten_edition_identity_invalid");
      seen.add(id);
      const title = label(row.title, 256);
      if (!title || !Array.isArray(row.live_programs) || row.live_programs.length > 200) continue;
      const programmes: Programme[] = [], intervals = new Set<string>();
      for (const value of row.live_programs) {
        const p = asRecord(value), start = time(p.starts_at), end = time(p.ends_at);
        const title = label(p.title, 256), key = `${start}:${end}`;
        if (!title || !Number.isFinite(start) || !Number.isFinite(end) || start >= end
          || end - start > DAY || end <= from || start >= until || intervals.has(key)) continue;
        intervals.add(key);
        const images = p.images as Json | undefined;
        const icon = safeProgrammeArtworkURL(images?.snapshot_webp ?? images?.snapshot);
        programmes.push({ start, end, title, description: label(p.description ?? p.subtitle, 1024), artwork: icon });
      }
      if (programmes.length) editions.push({ id, title, programmes });
    }
  }
  if (seen.size !== expectedCount || !editions.length) throw new Error("rakuten_catalogue_empty");
  return { schemaVersion: 1, provider: "rakuten.tv", market: "it", collectedAt: now, from, until, editions };
}

/** Italy's verified public XMLTV mirror supplies the full schedules. Pluto's
 * direct response can be a single 24-hour channel-name placeholder. Never
 * turn that placeholder, or a name-only match, into apparent coverage. */
export async function collectPlutoItaly(
  allowed: ReadonlySet<string>, fetchImpl: typeof fetch = fetch, now = Date.now()
): Promise<Stage> {
  const response = await fetchImpl("https://raw.githubusercontent.com/matthuisman/i.mjh.nz/master/PlutoTV/it.xml",
    { redirect: "error", signal: AbortSignal.timeout(15_000) });
  const from = Math.floor(now / HOUR) * HOUR, until = from + DAY;
  const byID = new Map<string, Programme[]>(), intervals = new Set<string>();
  const channels = parseXMLTV(await boundedBody(response, MAX_PLUTO_XML_BYTES), row => {
    const id = row.xmltvChannelID;
    if (!allowed.has(id) || row.end <= from || row.start >= until || row.end - row.start >= 23 * HOUR) return;
    const rows = byID.get(id) ?? [];
    const key = id + ":" + row.start + ":" + row.end;
    const title = label(row.title, 256);
    if (!title || rows.length >= 200 || intervals.has(key)) return;
    intervals.add(key);
    rows.push({ start: row.start, end: row.end, title, description: label(row.description, 1024),
      artwork: safeProgrammeArtworkURL(row.artworkURL) });
    byID.set(id, rows);
  });
  const editions = [...byID].flatMap(([id, programmes]) => {
    const title = label(channels.get(id)?.names[0], 256);
    return title ? [{ id, title, programmes }] : [];
  });
  if (!editions.length) throw new Error("pluto_italy_guide_empty");
  return { schemaVersion: 1, provider: "pluto.tv", market: "it", collectedAt: now, from, until, editions };
}

export function auditedPlutoItaly(approvedRoster: unknown): ReadonlySet<string> {
  const r = asRecord(approvedRoster);
  if (r.upstreamRepository !== "iptv-org/epg"
    || r.upstreamCommit !== "3feb97ea3c6b1d5e8eaee468e55ff29392c74269"
    || !Array.isArray(r.sourceLocalCandidates) || r.sourceLocalCandidates.length > 1536) throw new Error("pluto_italy_roster_invalid");
  const found = new Set<string>(), all = new Set<string>();
  for (const item of r.sourceLocalCandidates) {
    const row = asRecord(item), local = asRecord(row.sourceLocalIdentity);
    if (local.provider !== "pluto.tv" || typeof local.siteID !== "string" || !/^[a-f0-9]{24}$/u.test(local.siteID)
      || all.has(local.siteID)) throw new Error("pluto_italy_roster_invalid");
    all.add(local.siteID);
    if (local.market !== "it") continue;
    if (row.xmltvChannelID !== "source-local:pluto.tv:it:" + local.siteID || row.siteID !== local.siteID
      || row.channelPath !== "sites/pluto.tv/pluto.tv_it.channels.xml" || row.upstreamXMLTVID !== ""
      || row.externalIdentity !== undefined) throw new Error("pluto_italy_roster_invalid");
    found.add(local.siteID);
  }
  if (found.size !== 81) throw new Error("pluto_italy_roster_invalid");
  return found;
}

/** Accept only sanitized, whole, still-valid airings for the committed horizon. */
function providerEditionMarkup(bytes: Uint8Array, now: number, horizon: number,
  plutoIDs?: ReadonlySet<string>): GeneratedChannelXML[] {
  const provider = plutoIDs ? "pluto.tv" : "rakuten.tv";
  if (!bytes.length || bytes.byteLength > MAX_STAGE_BYTES) throw new Error("rakuten_stage_size");
  const stage = asRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  const { from, until, collectedAt } = stage;
  if (stage.schemaVersion !== 1 || stage.provider !== provider || stage.market !== "it"
    || typeof from !== "number" || !Number.isSafeInteger(from) || from % HOUR !== 0
    || typeof until !== "number" || until !== from + DAY || until <= now
    || typeof collectedAt !== "number" || !Number.isSafeInteger(collectedAt) || collectedAt < from
    || collectedAt >= from + HOUR || collectedAt > now + 60_000 || now - collectedAt > 2 * HOUR
    || !Array.isArray(stage.editions) || stage.editions.length > PAGE_SIZE * MAX_PAGES) throw new Error("rakuten_stage_invalid");
  const seen = new Set<string>(), parts: GeneratedChannelXML[] = [];
  let count = 0;
  for (const item of stage.editions) {
    const row = asRecord(item), { id, title } = row;
    if (typeof id !== "string" || !SLUG.test(id) || plutoIDs && !plutoIDs.has(id) || seen.has(id) || typeof title !== "string"
      || !title || title !== label(title, 256) || !Array.isArray(row.programmes)
      || row.programmes.length > 200) throw new Error("rakuten_stage_edition_invalid");
    seen.add(id);
    const key = "source-local:" + provider + ":it:" + id, lines: string[] = [], intervals = new Set<string>();
    for (const raw of row.programmes) {
      const p = asRecord(raw), { start, end } = p;
      if (typeof start !== "number" || !Number.isSafeInteger(start) || typeof end !== "number" || !Number.isSafeInteger(end)
        || start >= end || end - start > DAY || plutoIDs && end - start >= 23 * HOUR || end <= from || start >= until
        || typeof p.title !== "string" || !p.title || p.title !== label(p.title, 256)
        || typeof p.description !== "string" || p.description !== label(p.description, 1024)
        || p.artwork !== null && (typeof p.artwork !== "string" || safeProgrammeArtworkURL(p.artwork) !== p.artwork)) {
        throw new Error("rakuten_stage_airing_invalid");
      }
      const interval = `${start}:${end}`;
      if (intervals.has(interval)) throw new Error("rakuten_stage_airing_duplicate");
      intervals.add(interval);
      if (end <= now || end > Math.min(horizon, until)) continue;
      const image = typeof p.artwork === "string" ? programmeArtworkMarkup({ artworkURL: p.artwork, artworkType: "still" }) : "";
      const desc = p.description ? `<desc>${escape(p.description)}</desc>` : "";
      lines.push(`<programme channel="${key}" start="${stamp(start)}" stop="${stamp(end)}"><title>${escape(p.title)}</title>${desc}${image}</programme>`);
    }
    if (lines.length) {
      parts.push({ channel: `<channel id="${key}"><display-name>${escape(title)}</display-name></channel>`, programmes: lines });
      count += lines.length;
    }
  }
  if (!count) throw new Error("rakuten_stage_empty");
  return parts;
}

export function providerEditionXML(bytes: Uint8Array, now: number, horizon: number,
  plutoIDs?: ReadonlySet<string>): Uint8Array {
  const rows = providerEditionMarkup(bytes, now, horizon, plutoIDs);
  return boundGeneratedXML(plutoIDs ? PLUTO_SOURCE_ID : RAKUTEN_SOURCE_ID,
    XML_HEADER + rows.map((row) => row.channel + row.programmes.join("")).join("") + XML_FOOTER).xml;
}

export function providerEditionXMLParts(bytes: Uint8Array, now: number, horizon: number,
  maximumPartBytes: number, plutoIDs?: ReadonlySet<string>): Uint8Array[] {
  return partitionGeneratedChannelXML(providerEditionMarkup(bytes, now, horizon, plutoIDs), maximumPartBytes);
}

export const rakutenEditionXML = (bytes: Uint8Array, now: number, horizon: number): Uint8Array =>
  providerEditionXML(bytes, now, horizon);

export function mergeEditionXML(base: Uint8Array | undefined, extra: Uint8Array) {
  if (!base) return { xml: extra };
  if (base.byteLength > MAX_SOURCE_XML_BYTES || extra.byteLength > MAX_SOURCE_XML_BYTES) {
    throw new Error("pluto_edition_merge_invalid");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const left = decoder.decode(base), right = decoder.decode(extra);
  if (!left.startsWith(XML_HEADER) || !right.startsWith(XML_HEADER)
    || !left.endsWith(XML_FOOTER) || !right.endsWith(XML_FOOTER)) throw new Error("pluto_edition_merge_invalid");
  return boundGeneratedXML(PLUTO_SOURCE_ID, left.slice(0, -XML_FOOTER.length) + right.slice(XML_HEADER.length));
}
