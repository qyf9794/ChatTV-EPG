import { createHash } from "node:crypto";
import { FREEVIEW_REVIEWED_CHANNELS, FREEVIEW_REVIEWED_REGION } from "./freeview-demand-routes.mjs";
import { GIGATV_REVIEWED_CHANNELS } from "./gigatv-demand-routes.mjs";
import { TVPASSPORT_REVIEWED_CHANNELS } from "./tvpassport-demand-routes.mjs";

const DAY_MS = 86_400_000;
const HKT_OFFSET_MS = 8 * 3_600_000;
const gigaTvIDs = new Set(Object.values(GIGATV_REVIEWED_CHANNELS));
const tvPassportIDs = new Set(Object.values(TVPASSPORT_REVIEWED_CHANNELS));

function exactDay(text) {
  if (typeof text !== "string" || !/^\d{8}$/u.test(text)) return false;
  const iso = `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  const instant = Date.parse(`${iso}T00:00:00.000Z`);
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === iso;
}

export function publicEPGDemandRouteID(publicKey, site, siteID) {
  if (typeof publicKey !== "string" || typeof site !== "string" || typeof siteID !== "string") {
    throw Error("epg_demand_route_invalid");
  }
  return createHash("sha256").update(`vocaltv-public-epg-route-v1\n${publicKey}\n${site}\n${siteID}`).digest("hex");
}

const reviewedAdapters = new Map([
  ["rthk.hk", {
    host: "www.rthk.hk", priority: 40, maxBytes: 1_048_576,
    channels: {
      "RTHKTV31.hk@SD": "31", "RTHKTV32.hk@SD": "32", "RTHKTV33.hk@SD": "33", "RTHKTV34.hk@SD": "34"
    },
    language: "en",
    label: id => `RTHK TV ${id}`,
    pathAllowed: url => !url.search && exactDay(/^\/timetable\/main_timetable\/(\d{8})$/u.exec(url.pathname)?.[1])
  }],
  ["horizon.tv", {
    host: "legacy-static.oesp.horizon.tv", priority: 34, maxBytes: 1_048_576,
    channels: {
      "360TuneBox.nl@SD": "10200", "AMCEurope.uk@CzechRepublic": "10024", "FastFunBox.nl@SD": "10130",
      "FightBox.nl@SD": "10128", "JimJam.hu@SD": "10087", "MinimaxCEE.cz@SD": "10085",
      "NickJr.cz@SD": "10089", "SorozatPlus.hu@SD": "10155"
    },
    language: "sk",
    label: () => "Horizon TV",
    pathAllowed: url => !url.search
      && exactDay(/^\/oesp\/v4\/SK\/slk\/web\/programschedules\/(\d{8})\/[1-4]$/u.exec(url.pathname)?.[1])
  }],
  ["tvpassport.com", {
    host: "www.tvpassport.com", priority: 36, maxBytes: 512 * 1024,
    channels: TVPASSPORT_REVIEWED_CHANNELS,
    language: "en",
    label: () => "TV Passport",
    pathAllowed: url => {
      const match = /^\/tv-listings\/stations\/(.+\/\d{1,7})\/(\d{4}-\d{2}-\d{2})$/u.exec(url.pathname);
      return !url.search && !!match && tvPassportIDs.has(match[1]) && exactDay(match[2].replaceAll("-", ""));
    }
  }],
  ["freeview.co.uk", {
    host: "www.freeview.co.uk", priority: 23, maxBytes: 3 * 1_048_576, maxRequests: 1,
    channels: FREEVIEW_REVIEWED_CHANNELS,
    language: "en",
    label: () => "Freeview",
    pathAllowed: url => {
      const query = /^\?nid=(\d{5})&start=(\d{10})$/u.exec(url.search);
      return url.pathname === "/api/tv-guide" && !!query && query[1] === FREEVIEW_REVIEWED_REGION
        && Number(query[2]) % (DAY_MS / 1_000) === 0;
    }
  }],
  ["gigatv.3bbtv.co.th", {
    host: "gigatv.3bbtv.co.th", priority: 42, maxBytes: 512 * 1_024, maxRequests: 1,
    channels: GIGATV_REVIEWED_CHANNELS,
    language: "th",
    label: () => "GigaTV",
    pathAllowed: url => !url.search && gigaTvIDs.has(
      /^\/wp-content\/themes\/changwattana\/epg\/(\d{1,6})\.json$/u.exec(url.pathname)?.[1])
  }]
]);

const routesByKey = new Map();
for (const [site, adapter] of reviewedAdapters) {
  for (const [xmltvChannelID, siteID] of Object.entries(adapter.channels)) {
    const sourceID = `iptv-org:grabber:${site}`;
    const route = Object.freeze({ site, siteID, xmltvChannelID, sourceID, sourcePriority: adapter.priority,
      host: adapter.host, languageCodes: Object.freeze([adapter.language]), directoryName: adapter.label(siteID) });
    routesByKey.set(xmltvChannelID, [...(routesByKey.get(xmltvChannelID) ?? []), route]);
  }
}
for (const routes of routesByKey.values()) Object.freeze(routes);
const noRoutes = Object.freeze([]);

export const reviewedScheduleDemandHosts = Object.freeze(Object.fromEntries(
  [...reviewedAdapters].map(([site, adapter]) => [`iptv-org:grabber:${site}`, adapter.host])));
export const reviewedScheduleDemandKindsByHost = Object.freeze(Object.fromEntries(
  [...reviewedAdapters].map(([site, adapter]) => [adapter.host, Object.freeze([site])])));

export function reviewedScheduleDemandRoutes(publicKey) {
  return routesByKey.get(publicKey) ?? noRoutes;
}

export function isReviewedScheduleDemandRoute(publicKey, sourceID, routeID) {
  return reviewedScheduleDemandRoutes(publicKey).some(route => route.sourceID === sourceID
    && publicEPGDemandRouteID(publicKey, route.site, route.siteID) === routeID);
}

export function reviewedScheduleDemandLimits(site) {
  const adapter = reviewedAdapters.get(site);
  if (!adapter) return undefined;
  const maxRequests = adapter.maxRequests ?? 2;
  return { maxTotalRequests: maxRequests, maxRequestsPerHost: { [adapter.host]: maxRequests },
    maxDurationMilliseconds: 15_000, requestTimeoutMilliseconds: 7_000, maxResponseCompressedBytes: adapter.maxBytes,
    maxResponseDecompressedBytes: adapter.maxBytes, maxTotalDecodedBytes: maxRequests * adapter.maxBytes };
}

export function allowsReviewedScheduleDemandRequest(url, kind, method, body) {
  const adapter = reviewedAdapters.get(kind);
  return !!adapter && adapter.host === url.hostname && method === "GET" && body === undefined
    && adapter.pathAllowed(url);
}

export function hongKongScheduleDay(instant) {
  return new Date(instant + HKT_OFFSET_MS).toISOString().slice(0, 10).replaceAll("-", "");
}

export function hongKongScheduleMidnight(day) {
  if (!exactDay(day)) throw Error("epg_date_invalid");
  return Date.parse(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T00:00:00.000+08:00`);
}

export const demandScheduleDayMilliseconds = DAY_MS;
