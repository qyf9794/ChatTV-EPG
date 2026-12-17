import https from "node:https";
import { createGunzip } from "node:zlib";
import { createHash } from "node:crypto";
import { allowsReviewedScheduleDemandRequest, reviewedScheduleDemandKindsByHost } from "../../packages/epg-on-demand-grabber/demand-policy.mjs";

const MIB = 1024 * 1024, DAY = 86_400_000;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const PLUTO_IMAGE_QUERY_KEYS = new Set(["fill", "fit", "fm", "h", "q", "w"]);
const EXCLUDED_BASE_EPG_PATHS = new Set([
  "Plex/us", "PlutoTV/us", "SamsungTVPlus/us", "SamsungTVPlus/gb", "SamsungTVPlus/in", "au/Sydney/epg"
]);
// This remains the only Tata Play row admitted to the hosted demand lane.
export const TATA_PLAY_DEMAND_SOURCE = Object.freeze({
  site: "tataplay.com",
  host: "tm.tapi.videoready.tv",
  sourceID: "iptv-org:grabber:tataplay.com",
  sourcePriority: 48,
  xmltvChannelID: "MoviesNow.in@HD",
  siteID: "562",
  channelName: "Movies Now HD",
  languageCodes: Object.freeze(["en"])
});
// Independently reviewed Airtel routes are a strict subset of the pinned
// expanded-v4 roster. Do not derive demand permission from roster membership:
// every key/siteID pair below was separately checked against Airtel's public
// exact-channel response and the pinned parser's current programme interval.
// The regression fixture requires this list to stay equal to the audited 27
// scheduled Airtel rows until a deliberate evidence review changes it.
const AIRTEL_REVIEWED_DEMAND_SITE_IDS = Object.freeze({
  "ABPNews.in@SD": "LIVETV_LIVETVCHANNEL_ABP_NEWS",
  "BBCNews.uk@SouthAsia": "LIVETV_LIVETVCHANNEL_BBC_NEWS",
  "BharatExpress.in@SD": "LIVETV_LIVETVCHANNEL_BHARAT_EXPRESS",
  "CNBCTV18.in@SD": "LIVETV_LIVETVCHANNEL_CNBC_TV18",
  "CNNInternational.us@SouthAsia": "LIVETV_LIVETVCHANNEL_CNN_INTERNATIONAL",
  "CNNNews18.in@SD": "LIVETV_LIVETVCHANNEL_CNN_NEWS18",
  "DDAssam.in@SD": "LIVETV_LIVETVCHANNEL_DD_NORTH_EAST",
  "DDIndia.in@SD": "LIVETV_LIVETVCHANNEL_DD_INDIA",
  "DDMeghalaya.in@SD": "LIVETV_LIVETVCHANNEL_DD_SHILLONG",
  "DDSports.in@HD": "LIVETV_LIVETVCHANNEL_DD_SPORTS_HD",
  "DDUrdu.in@SD": "LIVETV_LIVETVCHANNEL_DD_URDU",
  "HistoryTV18.in@HD": "LIVETV_LIVETVCHANNEL_HISTORY_TV18_HD",
  "HornbillTV.in@SD": "LIVETV_LIVETVCHANNEL_HORNBILL",
  "IndiaAhead.in@SD": "LIVETV_LIVETVCHANNEL_INDIA_AHEAD",
  "MoviesNow.in@HD": "LIVETV_LIVETVCHANNEL_MOVIES_NOW_HD",
  "NDTV24x7.in@SD": "LIVETV_LIVETVCHANNEL_NDTV_24X7",
  "NDTVGoodTimes.in@SD": "LIVETV_LIVETVCHANNEL_GOOD_TIMES",
  "NDTVProfit.in@SD": "LIVETV_LIVETVCHANNEL_NDTV_PROFIT_PRIME",
  "News18AssamNorthEast.in@SD": "LIVETV_LIVETVCHANNEL_NEWS18_ASSAM_NORTHSYMHYPEAST",
  "NickJr.in@SD": "LIVETV_LIVETVCHANNEL_NICK_JUNIOR",
  "NortheastLive.in@HD": "LIVETV_LIVETVCHANNEL_NORTH_EAST_LIVE",
  "RTIndia.in@HD": "LIVETV_LIVETVCHANNEL_RT",
  "SansadTV1.in@HD": "LIVETV_LIVETVCHANNEL_SANSAD_TV_SYMHYP_1_HD",
  "SansadTV1.in@SD": "LIVETV_LIVETVCHANNEL_SANSAD_TV",
  "SansadTV2.in@HD": "LIVETV_LIVETVCHANNEL_SANSAD_TV_HD",
  "SansadTV2.in@SD": "LIVETV_LIVETVCHANNEL_SANSAD_TV_SYMHYP_RAJYA_SABHA",
  "Travelxp.in@HD": "LIVETV_LIVETVCHANNEL_TRAVELXP"
});
const airtelDemandSiteIDs = new Set(Object.values(AIRTEL_REVIEWED_DEMAND_SITE_IDS));
export const AIRTEL_DEMAND_SOURCES = Object.freeze(Object.fromEntries(
  Object.entries(AIRTEL_REVIEWED_DEMAND_SITE_IDS).map(([xmltvChannelID, siteID]) => [xmltvChannelID,
    Object.freeze({
      site: "airtelxstream.in",
      host: "epg.airtel.tv",
      sourceID: "iptv-org:grabber:airtelxstream.in",
      sourcePriority: 35,
      xmltvChannelID,
      siteID,
      languageCodes: Object.freeze(["en"]),
      directoryName: "Airtel Xstream"
    })
  ])
));
export function isReviewedAirtelDemandKey(publicKey) {
  return typeof publicKey === "string" && Object.hasOwn(AIRTEL_DEMAND_SOURCES, publicKey);
}
export const AIRTEL_MOVIES_NOW_DEMAND_SOURCE = AIRTEL_DEMAND_SOURCES[TATA_PLAY_DEMAND_SOURCE.xmltvChannelID];
const HOSTS = Object.freeze({
  "raw.githubusercontent.com": ["ijmh", "i.mjh.nz"],
  "api.skyone.co.nz": ["sky", "sky.co.nz"],
  "backend.tvguide.com": ["tvguide", "tvguide.com", "tvguide-artwork"],
  [TATA_PLAY_DEMAND_SOURCE.host]: ["tataplay"],
  [AIRTEL_MOVIES_NOW_DEMAND_SOURCE.host]: ["airtel"],
  ...reviewedScheduleDemandKindsByHost
});
export const BULK_ADAPTER_LIMITS = Object.freeze({
  maxTotalRequests: 32, maxRequestsPerHost: 32, maxConcurrentRequests: 1,
  minimumRequestStartSpacingMilliseconds: 1_000, requestTimeoutMilliseconds: 10_000,
  maxDurationMilliseconds: 45 * 60_000,
  maxResponseCompressedBytes: 16 * MIB, maxResponseDecompressedBytes: 64 * MIB,
  maxTotalDecodedBytes: 256 * MIB
});
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const error = (code) => new Error(code);
function positive(value, maximum = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value > 0 && value <= maximum;
}
function destination({ url, method = "GET", headers = {}, body, host, kind }) {
  let parsed;
  try { parsed = new URL(url); } catch { throw error("bulk_destination_rejected"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash
    || (parsed.port && parsed.port !== "443") || parsed.hostname !== host
    || !Object.hasOwn(HOSTS, host) || !HOSTS[host].includes(kind)) throw error("bulk_destination_rejected");
  const verb = String(method).toUpperCase();
  const names = Object.keys(headers).map((name) => name.toLowerCase());
  if (names.some((name) => ["authorization", "cookie", "proxy-authorization", "x-api-key", "x-auth-token",
    "host", "content-length", "transfer-encoding"].includes(name))) {
    throw error("bulk_credentials_rejected");
  }
  if (Object.entries(headers).some(([name, value]) => !/^[a-z0-9-]+$/iu.test(name)
    || typeof value !== "string" || /[\r\n\0]/u.test(value))) throw error("bulk_headers_invalid");
  if (host === "raw.githubusercontent.com") {
    if (!/^\/matthuisman\/i\.mjh\.nz\/master\/[A-Za-z0-9_/-]+\.xml(?:\.gz)?$/u.test(parsed.pathname)
      || parsed.search || verb !== "GET" || body !== undefined) throw error("bulk_request_shape_rejected");
    const path = parsed.pathname.slice("/matthuisman/i.mjh.nz/master/".length).replace(/\.xml(?:\.gz)?$/u, "");
    if (path.includes("//") || EXCLUDED_BASE_EPG_PATHS.has(path)) throw error("bulk_base_source_excluded");
  } else if (host === "api.skyone.co.nz") {
    if (parsed.pathname !== "/exp/graph" || parsed.search || verb !== "POST"
      || typeof body !== "string" || Buffer.byteLength(body) > 64 * 1024) throw error("bulk_request_shape_rejected");
    let data;
    try { data = JSON.parse(body); } catch { throw error("bulk_request_shape_rejected"); }
    if (!data || typeof data.query !== "string" || !data.query.trim()) throw error("bulk_request_shape_rejected");
  } else if (host === TATA_PLAY_DEMAND_SOURCE.host) {
    if (parsed.pathname !== "/content-detail/pub/api/v2/channels/schedule" || verb !== "POST"
      || !/^\?date=\d{2}-\d{2}-\d{4}$/u.test(parsed.search)
      || body !== JSON.stringify({ id: TATA_PLAY_DEMAND_SOURCE.siteID })) {
      throw error("bulk_request_shape_rejected");
    }
  } else if (host === AIRTEL_MOVIES_NOW_DEMAND_SOURCE.host) {
    const query = /^\?channelId=([A-Z0-9_]+)&startTime=(\d{13})&endTime=(\d{13})$/u.exec(parsed.search);
    if (parsed.pathname !== "/app/v2/content/channel/epg" || verb !== "GET" || body !== undefined
      || !airtelDemandSiteIDs.has(query?.[1])
      || Number(query[3]) - Number(query[2]) !== DAY) throw error("bulk_request_shape_rejected");
  } else if (Object.hasOwn(reviewedScheduleDemandKindsByHost, host)) {
    if (!allowsReviewedScheduleDemandRequest(parsed, kind, verb, body)) throw error("bulk_request_shape_rejected");
  } else {
    const schedulePath = parsed.pathname === "/tvschedules/tvguide/9100001138/web"
      && [...parsed.searchParams.keys()].sort().join(",") === "duration,start"
      && parsed.searchParams.get("duration") === "240"
      && /^\d{1,12}$/u.test(parsed.searchParams.get("start") ?? "");
    const programmeDetailPath = /^\/tvschedules\/tvguide\/programdetails\/\d{1,12}\/web$/u.test(parsed.pathname)
      && !parsed.search;
    const allowedPath = kind === "tvguide-artwork" ? programmeDetailPath : schedulePath;
    if (!allowedPath || verb !== "GET" || body !== undefined) {
      throw error("bulk_request_shape_rejected");
    }
  }
  const outgoingHeaders = { ...Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])),
    "accept-encoding": "gzip" };
  if (Object.hasOwn(reviewedScheduleDemandKindsByHost, host)) outgoingHeaders["user-agent"] = "VocalTV EPG";
  const requestBody = body === undefined ? undefined : Buffer.from(body, "utf8");
  if (requestBody !== undefined) outgoingHeaders["content-length"] = String(requestBody.byteLength);
  return { url: parsed, method: verb, headers: outgoingHeaders, body: requestBody, host };
}

/** Raw HTTPS only: one in-flight request, fixed destinations, no redirects or
 * automatic decoding. Counters include the rejected over-limit chunk itself. */
export function makeIptvOrgRawTransport({ limits = {}, now = Date.now } = {}) {
  const cap = { ...BULK_ADAPTER_LIMITS, ...limits };
  if (!positive(cap.maxTotalRequests, 1024) || cap.maxConcurrentRequests !== 1
    || !positive(cap.minimumRequestStartSpacingMilliseconds) || cap.minimumRequestStartSpacingMilliseconds < 1000
    || !positive(cap.requestTimeoutMilliseconds, 45_000) || !positive(cap.maxDurationMilliseconds, 45 * 60_000)
    || !positive(cap.maxResponseCompressedBytes, 16 * MIB) || !positive(cap.maxResponseDecompressedBytes, 64 * MIB)
    || !positive(cap.maxTotalDecodedBytes, 256 * MIB)) throw error("bulk_limits_invalid");
  const hostLimits = cap.maxRequestsPerHost;
  const entries = Object.entries(hostLimits ?? {});
  if (typeof hostLimits === "number" ? !positive(hostLimits, 1024)
    : !entries.length || entries.some(([host, limit]) => !Object.hasOwn(HOSTS, host) || !positive(limit, 1024))) {
    throw error("bulk_limits_invalid");
  }
  const startedAt = Number(now());
  let lastStart = -Infinity, tail = Promise.resolve();
  const metrics = { requestAttempts: 0, rawResponseBytes: 0, decodedResponseBytes: 0,
    reservedBytes: 0, unknownFailedResponseBytesUpperBound: 0,
    redirectResponses: 0, requestsByHost: {}, statusCodes: [], errorCodes: [] };
  const request = (input) => {
    let target;
    try { target = destination(input); } catch (failure) { return Promise.reject(failure); }
    const hostLimit = typeof hostLimits === "number" ? hostLimits
      : Object.hasOwn(hostLimits, target.host) && hostLimits[target.host];
    if (!positive(hostLimit, 1024)) return Promise.reject(error("bulk_host_request_limit"));
    const task = tail.then(async () => {
      const beforeWait = Number(now());
      const delay = Math.max(0, lastStart + cap.minimumRequestStartSpacingMilliseconds - beforeWait);
      if (!Number.isFinite(beforeWait) || beforeWait - startedAt + delay >= cap.maxDurationMilliseconds) {
        throw error("bulk_duration_limit");
      }
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const clock = Number(now());
      if (!Number.isFinite(clock) || clock - startedAt >= cap.maxDurationMilliseconds) throw error("bulk_duration_limit");
      if (metrics.requestAttempts >= cap.maxTotalRequests) throw error("bulk_request_limit");
      if ((metrics.requestsByHost[target.host] ?? 0) >= hostLimit) throw error("bulk_host_request_limit");
      const remaining = cap.maxTotalDecodedBytes - metrics.decodedResponseBytes
        - metrics.unknownFailedResponseBytesUpperBound - metrics.reservedBytes;
      if (remaining <= 0) throw error("bulk_total_byte_limit");
      const reservation = Math.min(cap.maxResponseDecompressedBytes, remaining);
      metrics.reservedBytes += reservation;
      lastStart = clock;
      metrics.requestAttempts++;
      metrics.requestsByHost[target.host] = (metrics.requestsByHost[target.host] ?? 0) + 1;
      return new Promise((resolve, reject) => {
        let req, response, decoder, timer, declaredLength, responseStatus = 0, statusFailureCode = "bulk_http_status_rejected";
        let settled = false, rawBytes = 0, decodedBytes = 0, captureBody = true;
        const chunks = [];
        const fail = (code) => {
          if (settled) return;
          settled = true; clearTimeout(timer); metrics.errorCodes.push(code);
          metrics.reservedBytes -= reservation;
          // A failed/unread transfer may have delivered unobservable decoded
          // bytes. Preserve its full admitted upper bound instead of freeing
          // the unmeasured remainder for another request.
          metrics.unknownFailedResponseBytesUpperBound += Math.max(0, reservation - decodedBytes);
          chunks.length = 0; response?.destroy(); decoder?.destroy(); req?.destroy();
          reject(Object.assign(error(code), { statusCode: responseStatus }));
        };
        const accept = (chunk) => {
          decodedBytes += chunk.length; metrics.decodedResponseBytes += chunk.length;
          if (settled) return;
          const errorBody = responseStatus !== 200;
          const perResponseDecodedCap = errorBody ? Math.min(MAX_ERROR_BODY_BYTES, cap.maxResponseDecompressedBytes) : cap.maxResponseDecompressedBytes;
          const responseLimitCode = errorBody ? "bulk_error_body_byte_limit" : "bulk_decoded_byte_limit";
          if (decodedBytes > perResponseDecodedCap) { fail(responseLimitCode); return; }
          if (decodedBytes > reservation || metrics.decodedResponseBytes
            + metrics.unknownFailedResponseBytesUpperBound > cap.maxTotalDecodedBytes) { fail("bulk_total_byte_limit"); return; }
          if (captureBody) chunks.push(Buffer.from(chunk));
        };
        const finish = () => {
          if (settled) return;
          settled = true; clearTimeout(timer); metrics.reservedBytes -= reservation;
          if (responseStatus !== 200) {
            metrics.errorCodes.push(statusFailureCode);
            chunks.length = 0;
            reject(Object.assign(error(statusFailureCode), { statusCode: responseStatus }));
            return;
          }
          const body = Buffer.concat(chunks); chunks.length = 0;
          resolve({ body, status: responseStatus, rawBytes, decodedBytes, sha256: digest(body) });
        };
        try {
          req = https.request(target.url, { method: target.method, headers: target.headers, agent: false }, (res) => {
            response = res;
            responseStatus = Number(res.statusCode); metrics.statusCodes.push(responseStatus);
            captureBody = responseStatus === 200;
            if (responseStatus >= 300 && responseStatus < 400) {
              metrics.redirectResponses++;
              statusFailureCode = "bulk_redirect_rejected";
            }
            res.on("error", () => fail("bulk_response_error"));
            res.on("aborted", () => fail("bulk_response_aborted"));
            const length = res.headers["content-length"];
            if (length !== undefined && (typeof length !== "string" || !/^\d+$/u.test(length)
              || !Number.isSafeInteger(Number(length)))) { fail("bulk_content_length_invalid"); return; }
            declaredLength = length === undefined ? undefined : Number(length);
            const errorBody = responseStatus !== 200;
            const maxRawBytes = errorBody ? Math.min(MAX_ERROR_BODY_BYTES, cap.maxResponseCompressedBytes) : cap.maxResponseCompressedBytes;
            if (declaredLength !== undefined && declaredLength > maxRawBytes) {
              fail(errorBody ? "bulk_error_body_byte_limit" : "bulk_compressed_byte_limit"); return;
            }
            if (responseStatus !== 200 && statusFailureCode !== "bulk_redirect_rejected") {
              statusFailureCode = "bulk_http_status_rejected";
            }
            const encoding = String(res.headers["content-encoding"] ?? "identity").toLowerCase();
            if (!["identity", "gzip", "x-gzip"].includes(encoding)) { fail("bulk_encoding_rejected"); return; }
            // An XMLTV .gz file may return a plain error page for non-200
            // statuses. Only successful file responses infer gzip from path.
            const compressed = encoding !== "identity" || (responseStatus === 200 && target.url.pathname.endsWith(".gz"));
            if (declaredLength !== undefined && !compressed && declaredLength > reservation) {
              fail("bulk_total_byte_limit"); return;
            }
            if (compressed) {
              decoder = createGunzip();
              decoder.on("data", accept); decoder.on("end", finish);
              decoder.on("error", () => fail("bulk_gzip_invalid"));
              decoder.on("drain", () => { if (!settled) res.resume(); });
            }
            res.on("data", (chunk) => {
              rawBytes += chunk.length; metrics.rawResponseBytes += chunk.length;
              if (settled) return;
              const errorBody = responseStatus !== 200;
              const maxRawBytes = errorBody ? Math.min(MAX_ERROR_BODY_BYTES, cap.maxResponseCompressedBytes) : cap.maxResponseCompressedBytes;
              if (rawBytes > maxRawBytes) {
                fail(errorBody ? "bulk_error_body_byte_limit" : "bulk_compressed_byte_limit"); return;
              }
              if (decoder) { if (!decoder.write(chunk)) res.pause(); }
              else accept(chunk);
            });
            res.on("end", () => {
              if (settled) return;
              if (declaredLength !== undefined && rawBytes !== declaredLength) { fail("bulk_response_truncated"); return; }
              if (decoder) decoder.end(); else finish();
            });
            res.on("close", () => { if (res.complete === false) fail("bulk_response_truncated"); });
          });
          req.on("error", () => fail("bulk_network_error"));
          if (settled) { req.destroy(); return; }
          timer = setTimeout(() => fail("bulk_request_timeout"), Math.min(cap.requestTimeoutMilliseconds,
            Math.max(1, cap.maxDurationMilliseconds - (clock - startedAt))));
          req.end(target.body);
        } catch { fail("bulk_network_error"); }
      });
    });
    tail = task.catch(() => undefined);
    return task;
  };
  return { request, summary: () => structuredClone(metrics) };
}

function milliseconds(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Date.parse(value);
  if (value && typeof value.valueOf === "function") return Number(value.valueOf());
  return NaN;
}
export function boundedProgrammeDescription(value) {
  if (typeof value !== "string") return "";
  return value.slice(0, 4_096)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffe\uffff\p{Surrogate}]/gu, "")
    .trim().normalize("NFC").slice(0, 1_024).replace(/\p{Surrogate}$/u, "").trimEnd();
}

function textCandidate(value) {
  if (typeof value === "string") return { value, language: "" };
  if (!value || typeof value !== "object") return null;
  return { value: value.value, language: typeof value.lang === "string" ? value.lang : "" };
}

function programmeDescriptionDetails(item, preferredLanguage = "") {
  if (!item || typeof item !== "object") return { value: "", source: "none" };
  const descriptions = Array.isArray(item.descriptions) ? item.descriptions.slice(0, 64)
    : item.descriptions == null ? [] : [item.descriptions];
  const candidates = [item.description, ...descriptions].map(textCandidate).filter(Boolean)
    .filter(candidate => typeof candidate.value === "string")
    .map(candidate => ({ language: candidate.language, value: boundedProgrammeDescription(candidate.value) }))
    .filter(candidate => candidate.value);
  const preferred = typeof preferredLanguage === "string" ? preferredLanguage.toLowerCase() : "";
  const selected = preferred
    ? candidates.find(candidate => candidate.language.toLowerCase() === preferred) ?? candidates[0]
    : candidates[0];
  if (selected) return { value: selected.value, source: "description" };

  const subtitles = [item.sub_title, item.subTitle].map(textCandidate).filter(Boolean)
    .filter(candidate => typeof candidate.value === "string")
    .map(candidate => ({ language: candidate.language, value: boundedProgrammeDescription(candidate.value) }))
    .filter(candidate => candidate.value);
  const subtitle = preferred
    ? subtitles.find(candidate => candidate.language.toLowerCase() === preferred) ?? subtitles[0]
    : subtitles[0];
  if (!subtitle) return { value: "", source: "none" };
  const title = typeof item.title === "string" ? boundedProgrammeDescription(item.title) : "";
  const normalize = value => value.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();
  return normalize(title) === normalize(subtitle.value)
    ? { value: "", source: "none" }
    : { value: subtitle.value, source: "subtitle" };
}

/** Prefer direct descriptions, then use a bounded direct event sub-title only as fallback. */
export function programmeDescription(item, preferredLanguage = "") {
  return programmeDescriptionDetails(item, preferredLanguage).value;
}

/** Keep only a direct, credential-free provider artwork URL accepted by native XMLTV ingestion. */
export function normalizeProgrammeArtworkURL(value) {
  if (typeof value !== "string" || !value || value !== value.trim()
    || Buffer.byteLength(value) > 2_048 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return "";
  try {
    const url = new URL(value);
    if (url.search) {
      const query = [...url.searchParams.entries()];
      const seen = new Set();
      if (url.hostname.toLowerCase() !== "images.pluto.tv" || url.hash
        || query.length === 0 || query.length > PLUTO_IMAGE_QUERY_KEYS.size) return "";
      for (const [key, item] of query) {
        if (!PLUTO_IMAGE_QUERY_KEYS.has(key) || seen.has(key) || item.length > 32
          || /[\u0000-\u001f\u007f-\u009f]/u.test(item)) return "";
        seen.add(key);
      }
      // Pluto appends only image resize/format hints to public tile URLs.
      // The path serves the original image directly, so discard those hints
      // and publish the credential-free, query-free URL accepted by XMLTV.
      url.search = "";
    }
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password
      || url.search || url.hash || url.href.includes("?") || url.href.includes("#")
      || Buffer.byteLength(url.href) > 2_048) return "";
    return url.href;
  } catch { return ""; }
}

function imageArtworkCandidate(value, fallbackType = "") {
  if (typeof value === "string") return { value, type: fallbackType };
  if (!value || typeof value !== "object") return null;
  return {
    value: value.value ?? value.src ?? value.url,
    type: typeof value.type === "string" && value.type ? value.type : fallbackType
  };
}

// The pinned Pluto parser maps episode.series.tile to a programme icon.
// Its other icons can be provider branding. Mirror native XMLTV admission
// for series originals only, retaining no query or credential material.
function plutoSeriesOriginal(value) {
  if (typeof value !== "string" || !/^https:\/\/images\.pluto\.tv\/series\/[a-fA-F0-9]{24}\/[a-zA-Z0-9_-]+\.jpg(?:\?[^#\s]+)?$/u.test(value)
    || !normalizeProgrammeArtworkURL(value)) return "";
  const url = new URL(value);
  for (const [key, option] of url.searchParams) {
    if (key === "fill" && ["blur", "gradient", "solid"].includes(option)) continue;
    if (key === "fit" && ["clamp", "clip", "crop", "fill", "fillmax", "max", "min", "scale"].includes(option)) continue;
    if (key === "fm" && ["avif", "jpg", "pjpg", "png", "webp"].includes(option)) continue;
    if (/^[0-9]+$/u.test(option) && (key === "q" ? Number(option) <= 100
      : ["w", "h"].includes(key) && Number(option) >= 1 && Number(option) <= 8192)) continue;
    return "";
  }
  return url.origin + url.pathname;
}

/** Select direct provider programme art without allowing channel or nested metadata logos. */
function programmeArtworkSelection(item, { includeProgrammeIcons = false, plutoSeriesOnly = false } = {}) {
  if (!item || typeof item !== "object") return { url: "", priority: 0 };
  let selected = "", selectedPriority = 0;
  const consider = (value, priority) => {
    if (priority <= selectedPriority) return;
    const safe = normalizeProgrammeArtworkURL(value);
    if (!safe) return;
    selected = safe;
    selectedPriority = priority;
  };
  // A generic previously selected URL carries no type proof. Let an explicit
  // provider poster field replace it when both describe the same airing.
  consider(item.artworkURL, item.artworkType === "poster" ? 5 : item.artworkType === "backdrop" ? 4
    : item.artworkType === "still" ? 3 : 2);
  consider(item.poster, 5);
  consider(item.boxCoverImage, 5);

  const images = Array.isArray(item.images) ? item.images.slice(0, 64)
    : item.images == null ? [] : [item.images];
  const singularImage = Array.isArray(item.image) ? item.image.slice(0, 64)
    : item.image == null ? [] : [item.image];
  for (const candidate of [...images, ...singularImage]) {
    const image = imageArtworkCandidate(candidate);
    if (!image) continue;
    const type = typeof image.type === "string" ? image.type.trim().toLowerCase() : "";
    const priority = type === "poster" ? 5 : type === "backdrop" ? 4
      : type === "still" ? 3 : type === "" ? 2 : 0;
    consider(image.value, priority);
  }
  if (includeProgrammeIcons || plutoSeriesOnly) {
    const icons = Array.isArray(item.icons) ? item.icons.slice(0, 64)
      : item.icons == null ? [] : [item.icons];
    const singularIcon = Array.isArray(item.icon) ? item.icon.slice(0, 64)
      : item.icon == null ? [] : [item.icon];
    for (const candidate of [...icons, ...singularIcon]) {
      const icon = imageArtworkCandidate(candidate);
      if (icon) consider(plutoSeriesOnly ? plutoSeriesOriginal(icon.value) : icon.value, 1);
    }
  }
  return { url: selected, priority: selectedPriority };
}

export function programmeArtworkURL(item, options = {}) {
  return programmeArtworkSelection(item, options).url;
}

function artworkFields({ url, priority }) {
  if (!url) return {};
  const artworkType = ["still", "backdrop", "poster"][priority - 3];
  return artworkType ? { artworkURL: url, artworkType } : { artworkURL: url };
}

export function programmeArtworkFields(item, options = {}) {
  return artworkFields(programmeArtworkSelection(item, options));
}

export function normalizeAdapterProgrammes(programmes, window, language = "",
  { includeDescriptions = false, includeProgrammeIcons = false } = {}) {
  if (!Array.isArray(programmes) || programmes.length > 10_000) throw error("bulk_programme_count_limit");
  const start = window?.startMilliseconds ?? -Infinity, end = window?.endMilliseconds ?? Infinity;
  if (!(end > start)) throw error("bulk_window_invalid");
  const output = [], seen = new Map(), descriptionSources = new Map(), artworkPriorities = new Map();
  for (const item of programmes) {
    const title = typeof item?.title === "string" ? item.title.trim().normalize("NFC") : "";
    const first = milliseconds(item?.startMilliseconds ?? item?.start), last = milliseconds(item?.endMilliseconds ?? item?.stop);
    if (!title || title.length > 256 || /[\u0000-\u001f\u007f-\u009f]/u.test(title)
      || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last <= first || last - first > DAY
      || last <= start || first >= end) continue;
    const lang = typeof item.language === "string" ? item.language : language;
    if (typeof lang !== "string" || lang.length > 16 || /[\u0000-\u001f\u007f-\u009f]/u.test(lang)) continue;
    const key = JSON.stringify([first, last, title, lang]);
    const synopsis = includeDescriptions
      ? programmeDescriptionDetails(item, lang || language) : { value: "", source: "none" };
    const description = synopsis.value;
    const artwork = programmeArtworkSelection(item, { includeProgrammeIcons });
    const existing = seen.get(key);
    if (existing) {
      const previousDescriptionSource = descriptionSources.get(key);
      if (description && (!existing.description
        || synopsis.source === "description" && previousDescriptionSource === "subtitle")) {
        existing.description = description;
        descriptionSources.set(key, synopsis.source);
      }
      if (artwork.url && artwork.priority > (artworkPriorities.get(key) ?? 0)) {
        Object.assign(existing, artworkFields(artwork));
        artworkPriorities.set(key, artwork.priority);
      }
      continue;
    }
    const row = { startMilliseconds: first, endMilliseconds: last, title, language: lang };
    if (description) row.description = description;
    if (description) descriptionSources.set(key, synopsis.source);
    Object.assign(row, artworkFields(artwork));
    seen.set(key, row);
    artworkPriorities.set(key, artwork.priority);
    output.push(row);
    if (output.length > 200) throw error("bulk_programme_count_limit");
  }
  return output.sort((a, b) => a.startMilliseconds - b.startMilliseconds || a.endMilliseconds - b.endMilliseconds
    || a.title.localeCompare(b.title));
}

function parsePinned(configParser, rawText, channels, dayjsDate, candidates, site, options) {
  if (typeof configParser !== "function" || typeof rawText !== "string" || Buffer.byteLength(rawText) > 64 * MIB
    || !Array.isArray(candidates) || candidates.length > 4096) throw error("bulk_parser_input_invalid");
  const available = channels instanceof Map ? [...channels.values()] : channels;
  if (!Array.isArray(available) || available.length > 100_000) throw error("bulk_channels_invalid");
  const byTuple = new Map();
  for (const channel of available) {
    if (!channel || (channel.site !== undefined && channel.site !== site)) continue;
    const key = JSON.stringify([channel.site_id, channel.xmltv_id]);
    const rows = byTuple.get(key) ?? []; rows.push(channel); byTuple.set(key, rows);
  }
  const start = Number(dayjsDate?.valueOf());
  const targetWindow = options?.targetWindow;
  if (!Number.isSafeInteger(start) || start < 0
    || (targetWindow === undefined ? start % DAY !== 0
      : start % 1_000 !== 0 || targetWindow.startMilliseconds !== start
        || targetWindow.endMilliseconds !== start + DAY)) throw error("bulk_window_invalid");
  const window = { startMilliseconds: start, endMilliseconds: start + DAY }, output = new Map();
  for (const candidate of candidates) {
    if (candidate.site !== site || typeof candidate.siteID !== "string" || typeof candidate.xmltvChannelID !== "string"
      || output.has(candidate.xmltvChannelID)) throw error("bulk_candidate_invalid");
    const matches = byTuple.get(JSON.stringify([candidate.siteID, candidate.xmltvChannelID])) ?? [];
    if (matches.length !== 1) { output.set(candidate.xmltvChannelID, []); continue; }
    const channel = matches[0], programmes = [];
    const dates = site === "i.mjh.nz"
      ? [dayjsDate.add(-1, "day").add(-1, "millisecond"), dayjsDate.add(-1, "millisecond")]
      : [dayjsDate];
    for (const date of dates) {
      let parsed;
      try { parsed = configParser({ content: rawText, channel, date }); }
      catch { throw error("bulk_adapter_parse_failed"); }
      if (!Array.isArray(parsed)) throw error("bulk_adapter_parser_invalid");
      if (parsed.length + programmes.length > 10_000) throw error("bulk_programme_count_limit");
      const sourceID = site === "i.mjh.nz" ? channel.site_id.split("#").slice(1).join("#") : channel.site_id;
      programmes.push(...parsed.filter((item) => item?.channel === undefined || item.channel === sourceID));
    }
    output.set(candidate.xmltvChannelID, normalizeAdapterProgrammes(programmes, window, channel.lang ?? "", options));
  }
  return output;
}
export const parseIjmhResponse = (configParser, rawText, channels, dayjsDate, candidates, options) =>
  parsePinned(configParser, rawText, channels, dayjsDate, candidates, "i.mjh.nz", options);
export const parseSkyNZResponse = (configParser, rawText, channels, dayjsDate, candidates, options) =>
  parsePinned(configParser, rawText, channels, dayjsDate, candidates, "sky.co.nz", options);

function parseTvGuideScheduleJSON(rawJson) {
  let value = rawJson;
  if (typeof value === "string") {
    if (Buffer.byteLength(value) > 64 * MIB) throw error("bulk_parser_input_invalid");
    try { value = JSON.parse(value); } catch { throw error("bulk_adapter_parse_failed"); }
  }
  if (!Array.isArray(value?.data?.items) || value.data.items.length > 10_000) {
    throw error("bulk_parser_input_invalid");
  }
  return value;
}

export function tvGuideProgrammeDetailsURL(programID) {
  const id = String(programID ?? "");
  if (!/^\d{1,12}$/u.test(id)) throw error("bulk_candidate_invalid");
  return `https://backend.tvguide.com/tvschedules/tvguide/programdetails/${id}/web`;
}

/** Return exact schedule-to-detail identities from a provider response.
 * The provider's programDetails URL is deliberately ignored; the numeric ID
 * is revalidated and placed into the fixed reviewed TVGuide route. */
export function tvGuideProgrammeDetailsTargets(rawJson, candidate, window) {
  if (candidate?.site !== "tvguide.com" || typeof candidate.siteID !== "string"
    || typeof candidate.xmltvChannelID !== "string") throw error("bulk_candidate_invalid");
  const start = window?.startMilliseconds ?? -Infinity;
  const end = window?.endMilliseconds ?? Infinity;
  if (!(end > start)) throw error("bulk_window_invalid");
  const value = parseTvGuideScheduleJSON(rawJson);
  const targets = new Map();
  let count = 0;
  for (const item of value.data.items) {
    if (String(item?.channel?.sourceId) !== candidate.siteID || !Array.isArray(item.programSchedules)) continue;
    for (const programme of item.programSchedules) {
      if (++count > 10_000) throw error("bulk_programme_count_limit");
      const programID = String(programme?.programId ?? "");
      const title = typeof programme?.title === "string" ? programme.title.trim().normalize("NFC") : "";
      const first = Number(programme?.startTime) * 1000;
      const last = Number(programme?.endTime) * 1000;
      if (!/^\d{1,12}$/u.test(programID) || !title || title.length > 256
        || /[\u0000-\u001f\u007f-\u009f]/u.test(title)
        || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last <= first || last - first > DAY
        || last <= start || first >= end) continue;
      const airingKey = JSON.stringify([first, last, title]);
      const key = JSON.stringify([programID, airingKey]);
      if (!targets.has(key)) targets.set(key, { programID, title, startMilliseconds: first,
        endMilliseconds: last, airingKey });
    }
  }
  if (targets.size > 200) throw error("bulk_programme_count_limit");
  return [...targets.values()].sort((a, b) => a.startMilliseconds - b.startMilliseconds
    || a.endMilliseconds - b.endMilliseconds || a.programID.localeCompare(b.programID));
}

/** Convert only an exact TVGuide programme detail record's typed catalog art.
 * `bucketPath` is provider metadata, not a URL; the fixed TVGuide image route
 * supplies the host and path prefix after the schedule program ID is proved. */
export function tvGuideProgrammeArtwork(rawJson, expectedProgramID) {
  const expected = String(expectedProgramID ?? "");
  if (!/^\d{1,12}$/u.test(expected)) return;
  let value = rawJson;
  if (typeof value === "string") {
    if (Buffer.byteLength(value) > 4 * MIB) return;
    try { value = JSON.parse(value); } catch { return; }
  }
  const item = value?.data?.item;
  if (!item || String(item.id) !== expected || !Array.isArray(item.images) || item.images.length > 64) return;
  let selected = null;
  for (const image of item.images) {
    if (!image || typeof image !== "object" || image.bucketType !== "catalog"
      || typeof image.bucketPath !== "string" || image.bucketPath.length > 512
      || image.bucketPath !== image.bucketPath.trim()
      || !/^\/provider\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+){1,3}\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:jpe?g|png|webp)$/iu.test(image.bucketPath)) {
      continue;
    }
    const typeName = [image.imageType?.typeName, image.imageType?.providerTypeName]
      .filter(value => typeof value === "string").join(" ").toLowerCase();
    if (/logo|placeholder|default|headshot/u.test(typeName)) continue;
    const priority = /poster/u.test(typeName) ? 5
      : /backdrop|background|banner/u.test(typeName) ? 4
      : /still|episode/u.test(typeName) ? 3 : 0;
    if (priority === 0) continue;
    const url = normalizeProgrammeArtworkURL(`https://www.tvguide.com/a/img/catalog${image.bucketPath}`);
    if (!url) continue;
    const width = Number(image.width), height = Number(image.height);
    const portrait = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > width;
    const ratioDistance = portrait ? Math.abs(width / height - 0.68) : Number.POSITIVE_INFINITY;
    const candidate = { url, priority, portrait, ratioDistance };
    if (!selected || candidate.priority > selected.priority
      || candidate.priority === selected.priority && candidate.priority === 5
        && (candidate.portrait && !selected.portrait
          || candidate.portrait === selected.portrait && candidate.ratioDistance < selected.ratioDistance)) {
      selected = candidate;
    }
  }
  return selected ? artworkFields(selected) : undefined;
}

export function tvGuideScheduleUrls(dayStartMs, { rollingWindow = false } = {}) {
  if (!Number.isSafeInteger(dayStartMs) || dayStartMs < 0
    || dayStartMs % (rollingWindow ? 1_000 : DAY) !== 0) throw error("bulk_window_invalid");
  return Array.from({ length: 6 }, (_, index) =>
    `https://backend.tvguide.com/tvschedules/tvguide/9100001138/web?start=${dayStartMs / 1000 + index * 240 * 60}&duration=240`);
}
export function parseTvGuideScheduleResponse(rawJson, candidates, options) {
  const value = parseTvGuideScheduleJSON(rawJson);
  if (!Array.isArray(candidates) || candidates.length > 4096) throw error("bulk_parser_input_invalid");
  const output = new Map();
  for (const candidate of candidates) {
    if (candidate.site !== "tvguide.com" || typeof candidate.siteID !== "string"
      || typeof candidate.xmltvChannelID !== "string" || output.has(candidate.xmltvChannelID)) throw error("bulk_candidate_invalid");
    const items = value.data.items.filter((item) => String(item?.channel?.sourceId) === candidate.siteID);
    const programmes = [];
    for (const item of items) {
      if (!Array.isArray(item.programSchedules)) continue;
      if (item.programSchedules.length + programmes.length > 10_000) throw error("bulk_programme_count_limit");
      for (const programme of item.programSchedules) {
        programmes.push({ title: programme.title, description: programme.description,
          descriptions: programme.descriptions, sub_title: programme.sub_title, subTitle: programme.subTitle,
          image: programme.image, images: programme.images,
          icon: programme.icon, icons: programme.icons,
          start: Number(programme.startTime) * 1000,
          stop: Number(programme.endTime) * 1000, language: "en" });
      }
    }
    output.set(candidate.xmltvChannelID, normalizeAdapterProgrammes(programmes, undefined, "", options));
  }
  return output;
}
