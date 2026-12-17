#!/usr/bin/env python3
"""Project bounded public EPG receipts onto exact pinned Channel+Feed keys."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import gzip
import hashlib
from html.parser import HTMLParser
import io
import json
from pathlib import Path
import re
import subprocess
import unicodedata
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

SITES = (
    "freeview.co.uk", "virgintvgo.virginmedia.com", "tv.blue.ch",
    "singtel.com", "tv.sfr.fr", "watchyour.tv",
    "ziggogo.tv", "teliatv.ee", "watch.whaletvplus.com", "xumo.tv",
    "dstv.com", "horizon.tv", "airtelxstream.in", "tvpassport.com",
    "epg.iptvx.one", "orangetv.orange.es", "programacion.tcc.com.uy", "rthk.hk",
    "starhubtvplus.com", "gigatv.3bbtv.co.th",
    "zee5.com", "programtv.onet.pl", "tvireland.ie", "maxstream.tv", "rtmklik.rtm.gov.my",
)
BASE_XMLTV_MAPS = {
    "SamsungTVPlus/us": ("samsung", "public-f052ed19cc993c717cc4e430", 2),
    "PlutoTV/us": ("pluto", "public-5f12e5943977c123ae609757", 4),
    "Plex/us": ("plex", "public-13cbe88267f4e89209d9c142", 5),
    "au/Sydney/epg": ("au", "public-68cf04206c85720419d2d391", 6),
}
MAP_SUFFIXES = {
    "teliatv.ee": ("_en", "_et", "_ru"),
    "dstv.com": ("_za",),
    "rthk.hk": ("_en",),
    "starhubtvplus.com": ("_en",),
}
PUBLIC_ID = re.compile(r"[A-Za-z0-9._-]{1,128}@[A-Za-z0-9._-]{1,128}\Z")
PART_ID = re.compile(r"[a-zA-Z0-9_-]{1,60}\Z")
PIN = "3feb97ea3c6b1d5e8eaee468e55ff29392c74269"
UTC = timezone.utc
MAX_PART_BYTES = 16 * 1024**2
MAX_TOTAL_BYTES = 108 * 1024**2
MAX_IPTVX_COMPRESSED_BYTES = 48 * 1024**2
MAX_IPTVX_DECODED_BYTES = 512 * 1024**2


def read_json(path, limit):
    if path.stat().st_size > limit:
        raise ValueError("JSON input exceeds its byte limit")
    return json.loads(path.read_bytes())


def date(value, zone=None):
    value = re.sub(r"([+-]\d{2})(\d{2})$", r"\1:\2", value.replace("Z", "+00:00"))
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        if zone is None:
            raise ValueError("programme time lacks timezone")
        parsed = parsed.replace(tzinfo=zone)
    return parsed


def digest(body):
    return hashlib.sha256(body).hexdigest()


def text(value):
    if not isinstance(value, str):
        return ""
    cleaned = unicodedata.normalize("NFC", value)
    cleaned = "".join(" " if unicodedata.category(char) == "Cc" else char for char in cleaned)
    return " ".join(cleaned.split())[:256]


def bounded_description(value):
    if not isinstance(value, str):
        return ""
    cleaned = unicodedata.normalize("NFC", value[:4096])
    cleaned = "".join(char for char in cleaned
                      if char not in "\x00\x01\x02\x03\x04\x05\x06\x07\x08\x0b\x0c"
                      "\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f"
                      "\x7f\x80\x81\x82\x83\x84\x85\x86\x87\x88\x89\x8a\x8b\x8c\x8d\x8e\x8f"
                      "\x90\x91\x92\x93\x94\x95\x96\x97\x98\x99\x9a\x9b\x9c\x9d\x9e\x9f\ufffe\uffff"
                      if not 0xD800 <= ord(char) <= 0xDFFF)
    result, units = [], 0
    for char in cleaned.strip():
        width = 2 if ord(char) > 0xFFFF else 1
        if units + width > 1024:
            break
        result.append(char)
        units += width
    return "".join(result).rstrip()


def safe_programme_artwork_url(value):
    if (not isinstance(value, str) or not value or value != value.strip()
            or len(value.encode("utf-8", "surrogatepass")) > 2048
            or any(ord(char) < 0x20 or 0x7f <= ord(char) <= 0x9f for char in value)
            or any(0xd800 <= ord(char) <= 0xdfff for char in value)
            or "?" in value or "#" in value):
        return ""
    try:
        url = urlsplit(value)
        if (url.scheme.lower() != "https" or not url.hostname or url.username or url.password
                or any(char.isspace() for char in url.netloc)):
            return ""
        _ = url.port
    except ValueError:
        return ""
    return value


PROGRAMME_ARTWORK_TYPES = frozenset(("poster", "backdrop", "still"))
PROGRAMME_ARTWORK_PRIORITIES = {"poster": 5, "backdrop": 4, "still": 3}
PROGRAMME_ARTWORK_TYPE_BY_PRIORITY = {priority: artwork_type
                                     for artwork_type, priority in PROGRAMME_ARTWORK_PRIORITIES.items()}


def staged_artwork_type(item, artwork_url):
    declared_type = any(key in item for key in ("artworkType", "_artworkType"))
    candidates = [item[key] for key in ("artworkType", "_artworkType") if key in item]
    trusted_type = getattr(item, "_trusted_artwork_type", None)
    if trusted_type is not None:
        candidates.append(trusted_type)
    artwork_type = candidates[0] if candidates else None
    if any(value != artwork_type for value in candidates[1:]):
        raise ValueError("programme_artwork_type_invalid")
    raw_priority = item.get("_artworkPriority", getattr(item, "_trusted_artwork_priority", None))
    priority_type = None
    if raw_priority is not None:
        if type(raw_priority) is not int or not 0 <= raw_priority <= 5:
            raise ValueError("programme_artwork_type_invalid")
        priority_type = PROGRAMME_ARTWORK_TYPE_BY_PRIORITY.get(raw_priority)
    if declared_type and (not isinstance(artwork_type, str) or artwork_type not in PROGRAMME_ARTWORK_TYPES):
        raise ValueError("programme_artwork_type_invalid")
    if artwork_type is not None and (not isinstance(artwork_type, str)
                                     or artwork_type not in PROGRAMME_ARTWORK_TYPES):
        raise ValueError("programme_artwork_type_invalid")
    if artwork_type is not None and priority_type is not None and artwork_type != priority_type:
        raise ValueError("programme_artwork_type_invalid")
    artwork_type = artwork_type or priority_type
    if artwork_type is not None and not artwork_url:
        raise ValueError("programme_artwork_type_invalid")
    return artwork_type


def valid_staged_programme_artwork(item):
    if not isinstance(item, dict):
        return False
    artwork_url = safe_programme_artwork_url(item.get("artworkURL"))
    if "artworkURL" in item and (not artwork_url or artwork_url != item["artworkURL"]):
        return False
    try:
        staged_artwork_type(item, artwork_url)
    except ValueError:
        return False
    return True


def _image_candidate(value, fallback_type=""):
    if isinstance(value, str):
        return value, fallback_type
    if not isinstance(value, dict):
        return "", ""
    image_type = value.get("type") if isinstance(value.get("type"), str) and value.get("type") else fallback_type
    return value.get("value") or value.get("src") or value.get("url") or "", image_type


def programme_artwork_selection(event):
    if not isinstance(event, dict):
        return "", 0
    selected, selected_priority = "", 0

    def consider(value, priority):
        nonlocal selected, selected_priority
        if priority <= selected_priority:
            return
        safe = safe_programme_artwork_url(value)
        if safe:
            selected, selected_priority = safe, priority

    # A generic preselected URL carries no type proof. An explicit poster
    # field or typed poster on the same airing must be allowed to replace it.
    if "artworkType" in event:
        artwork_type = event.get("artworkType")
        if isinstance(artwork_type, str) and artwork_type in PROGRAMME_ARTWORK_TYPES:
            consider(event.get("artworkURL"), PROGRAMME_ARTWORK_PRIORITIES[artwork_type])
    else:
        consider(event.get("artworkURL"), 2)
    poster, _ = _image_candidate(event.get("poster"), "poster")
    consider(poster, 5)
    for field in ("images", "image"):
        raw = event.get(field)
        values = raw[:64] if isinstance(raw, list) else [] if raw is None else [raw]
        for value in values:
            image, kind = _image_candidate(value)
            kind = kind.strip().lower() if isinstance(kind, str) else ""
            priority = PROGRAMME_ARTWORK_PRIORITIES.get(kind, 2 if not kind else 0)
            consider(image, priority)
    for field in ("icons", "icon"):
        raw = event.get(field)
        values = raw[:64] if isinstance(raw, list) else [] if raw is None else [raw]
        for value in values:
            image, _ = _image_candidate(value)
            consider(image, 1)
    return selected, selected_priority


def programme_artwork(event):
    return programme_artwork_selection(event)[0]


class _NormalizedProgramme(dict):
    __slots__ = ("_trusted_artwork_priority", "_trusted_artwork_type")

    def __init__(self, value):
        self._trusted_artwork_priority = value.get("_artworkPriority", 0)
        self._trusted_artwork_type = value.get("_artworkType")
        super().__init__((key, item) for key, item in value.items()
                         if key not in ("_artworkPriority", "_artworkType"))


def programme_metadata(event):
    description, artwork, _ = programme_metadata_with_priority(event)
    return description, artwork


def programme_metadata_with_priority(event):
    if not isinstance(event, dict):
        return "", "", 0
    description = ""
    for field in ("description", "desc", "synopsis", "summary"):
        values = event.get(field)
        values = values[:64] if isinstance(values, list) else [] if values is None else [values]
        for value in values:
            if isinstance(value, dict):
                value = value.get("value")
            candidate = bounded_description(value)
            if candidate:
                description = candidate
                break
        if description:
            break
    artwork, priority = programme_artwork_selection(event)
    trusted_priority = getattr(event, "_trusted_artwork_priority", 0)
    if artwork and isinstance(trusted_priority, int) and 0 <= trusted_priority <= 5:
        priority = max(priority, trusted_priority)
    return description, artwork, priority


def merge_interval(intervals, start_ms, end_ms, title, description="", artwork_url="", artwork_priority=0):
    key = (start_ms, end_ms, title)
    item = intervals.get(key)
    if item is None:
        item = {"startMilliseconds": start_ms, "endMilliseconds": end_ms, "title": title}
        if description:
            item["description"] = description
        if artwork_url:
            item["artworkURL"] = artwork_url
            item["_artworkPriority"] = artwork_priority
        intervals[key] = item
    else:
        if not item.get("description") and description:
            item["description"] = description
        existing_priority = item.get("_artworkPriority", 2 if item.get("artworkURL") else 0)
        if artwork_url and (not item.get("artworkURL") or artwork_priority > existing_priority):
            item["artworkURL"] = artwork_url
            item["_artworkPriority"] = artwork_priority


def interval_records(intervals):
    if isinstance(intervals, dict):
        return list(intervals.values())
    records = []
    for item in intervals:
        if isinstance(item, dict):
            records.append(item)
        elif isinstance(item, (tuple, list)) and len(item) >= 3:
            start, end, title = item[:3]
            records.append({"startMilliseconds": start, "endMilliseconds": end, "title": title})
    return records


def programme_interval_rows(intervals, language):
    rows = []
    for item in sorted(interval_records(intervals),
                       key=lambda value: (value["startMilliseconds"], value["endMilliseconds"], value["title"])):
        interval = {"startMilliseconds": item["startMilliseconds"], "endMilliseconds": item["endMilliseconds"],
                    "title": item["title"], "language": language}
        description = bounded_description(item.get("description"))
        artwork_url = safe_programme_artwork_url(item.get("artworkURL"))
        artwork_type = staged_artwork_type(item, artwork_url)
        if description:
            interval["description"] = description
        if artwork_url:
            interval["artworkURL"] = artwork_url
        if artwork_type:
            interval["artworkType"] = artwork_type
        rows.append(interval)
    return rows


def xmltv_programme_metadata_with_priority(event, include_programme_icons=True):
    description = bounded_description(event.findtext("desc", ""))
    images = []
    for image in event.findall("image"):
        images.append({"value": image.get("src") or (image.text or "").strip(), "type": image.get("type", "")})
    icons = [icon.get("src", "") for icon in event.findall("icon")] if include_programme_icons else []
    artwork_url, artwork_priority = programme_artwork_selection({"images": images, "icons": icons})
    return description, artwork_url, artwork_priority


def xmltv_programme_metadata(event, include_programme_icons=True):
    description, artwork_url, _ = xmltv_programme_metadata_with_priority(
        event, include_programme_icons=include_programme_icons
    )
    return description, artwork_url


def iso(value):
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def pinned_candidates(checkout, targets, include_base=False):
    maps = [(site, suffix, f"iptv-org:grabber:{site}", priority, None)
            for priority, site in enumerate(SITES, 23) for suffix in MAP_SUFFIXES.get(site, ("",))]
    if include_base:
        maps.extend(("i.mjh.nz", "_" + map_name, source_id, priority, site_path)
                    for site_path, (map_name, source_id, priority) in BASE_XMLTV_MAPS.items())
    for site, suffix, source_id, priority, origin_path in maps:
        path = f"sites/{site}/{site}{suffix}.channels.xml"
        raw = subprocess.check_output(["git", "-C", str(checkout), "show", f"{PIN}:{path}"])
        records = [(item.attrib, item.text) for item in ElementTree.fromstring(raw).iter("channel")
                   if item.get("site") == site]
        keys_for_id = defaultdict(set)
        keys_for_station = defaultdict(set)
        for attrs, _ in records:
            keys_for_id[attrs["site_id"]].add(attrs["xmltv_id"])
            if site == "tvireland.ie":
                keys_for_station[attrs["site_id"].split("/", 1)[0]].add(attrs["xmltv_id"])
        for attrs, name in records:
            key, site_id = attrs["xmltv_id"], attrs["site_id"]
            if key not in targets or not PUBLIC_ID.fullmatch(key) or len(keys_for_id[site_id]) != 1:
                continue
            if site == "tvireland.ie" and len(keys_for_station[site_id.split("/", 1)[0]]) != 1:
                continue
            if origin_path and (site_id.count("#") != 1 or not site_id.startswith(origin_path + "#")):
                continue
            channel, feed = key.split("@")
            yield {
                "sourceID": source_id, "sourcePriority": priority,
                "site": site, "siteID": site_id, "channelPath": path, "xmltvChannelID": key,
                "externalIdentity": {"provider": "iptv-org", "channelID": channel, "feedID": feed},
                "languageCodes": [attrs["lang"]], "categoryIDs": [], "publicName": text(name) or key,
            }


def programme_groups(site, part_id, document):
    if site == "freeview.co.uk":
        network = part_id.split("-", 1)[0]
        for channel in document["data"]["programs"]:
            yield f'{network}#{channel["service_id"]}', channel.get("events", [])
    elif site in ("virgintvgo.virginmedia.com", "ziggogo.tv"):
        for channel in document["entries"]:
            yield str(channel["channelId"]), channel.get("events", [])
    elif site == "tv.blue.ch":
        for channel in document["Nodes"]["Items"]:
            if channel.get("Kind") == "Channel" and channel.get("Content"):
                items = (channel["Content"].get("Nodes") or {}).get("Items", [])
                yield str(channel["Identifier"]), [item for item in items if item.get("Kind") == "Broadcast"]
    elif site == "singtel.com":
        for site_id, events in document.items():
            yield site_id, [event for event in events if str(event.get("channelid")) == site_id]
    elif site == "tv.sfr.fr":
        yield from document["epg"].items()
    elif site == "watchyour.tv":
        for channel in document:
            yield str(channel["id"]), channel.get("shows", [])
    elif site == "teliatv.ee":
        details = document["relations"]["programmes"]
        for channel_id, events in document["categoryItems"].items():
            events_with_time = []
            for event in events:
                related = event.get("related", {}).get("programmeIds") or []
                schedule = details.get(str(related[0])) if related else None
                if schedule and str(schedule.get("channelId")) == channel_id:
                    events_with_time.append({**event, **schedule})
            yield f"{part_id}#{channel_id}", events_with_time
    elif site == "watch.whaletvplus.com":
        for channel in document["data"]:
            yield str(channel["chlId"]), channel.get("ptList", [])
    elif site == "xumo.tv":
        assets = document["assets"]
        offset = part_id.rsplit("-", 1)[-1]
        for channel in document["channels"]:
            yield f'{offset}#{channel["channelId"]}', [
                {**assets.get(event["assetId"], {}), **event} for event in channel.get("schedule", [])
            ]
    elif site == "dstv.com" and re.fullmatch(r"zaf-\d{4}-\d{2}-\d{2}", part_id):
        for channel in document["Channels"]:
            yield f'zaf#{channel["Number"]}', channel.get("Programmes", [])
    elif site == "horizon.tv":
        prefix = "lgi-obolite-sk-prod-master:"
        for channel in document["entries"]:
            if isinstance(channel.get("o"), str) and channel["o"].startswith(prefix):
                yield channel["o"].removeprefix(prefix), channel.get("l", [])
    elif site == "airtelxstream.in":
        if part_id == "bulk":
            for channel in document["data"]:
                yield str(channel["channelId"]), channel.get("epgList", [])
        else:
            events = document["programGuide"].get(part_id)
            if isinstance(events, list):
                yield part_id, [event for event in events if str(event.get("channelId")) == part_id]
    elif site == "orangetv.orange.es":
        for channel in document:
            yield str(channel["channelExternalId"]), channel["programs"]
    elif site == "programacion.tcc.com.uy":
        for channel in document["results"]:
            yield str(channel["id"]), channel["events"]
    elif site == "rthk.hk":
        if not re.fullmatch(r"\d{8}-en", part_id):
            return
        for channel in document["result"]:
            station = str(channel["key"])
            if channel.get("type") != "tv" or not re.fullmatch(r"\d{1,6}", station):
                continue
            page = RTHKSchedule(station, part_id[:8])
            page.feed(channel["data"])
            page.close()
            if page.matched_day:
                yield station, page.events
    elif site == "starhubtvplus.com":
        continuation = re.fullmatch(r"batch-\d+-page-(\d+)", part_id)
        if continuation and document["page"]["current"] != int(continuation[1]):
            return
        events_by_id = defaultdict(list)
        for event in document["resources"]:
            if channel := event.get("channel_id"):
                events_by_id[channel].append(event)
        yield from events_by_id.items()
    elif site == "gigatv.3bbtv.co.th" and re.fullmatch(r"\d{1,6}", part_id):
        yield part_id, [event for event in document if str(event.get("channelID")) == part_id]
    elif site == "zee5.com":
        for channel in document["items"]:
            sid = channel["id"]
            yield sid, [item for item in channel["items"] if item.get("channel", {}).get("id") == sid]
    elif site == "maxstream.tv":
        yield part_id, [event for day in document["data"] for event in day["metadata"]
                        if event.get("parentId") == part_id]
    elif site == "rtmklik.rtm.gov.my":
        # The response declares the channel ID and local UTC offset.
        if str(document.get("channelId")) == part_id and document.get("timezone") == 8:
            yield part_id, document["schedule"]


class RTHKSchedule(HTMLParser):
    """Read the public timetable clock labels within an exact station/day element."""
    def __init__(self, station, day):
        super().__init__()
        self.station = station
        self.day = day
        self.matched_day = False
        self.depth = 0
        self.table_depth = None
        self.row_depth = None
        self.clock_depth = None
        self.event = None
        self.events = []

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        classes = (attrs.get("class") or "").split()
        if tag == "div":
            self.depth += 1
            if "timetable" in classes and attrs.get("id") == f"tabledtt{self.station}_{self.day}":
                self.matched_day = True
                self.table_depth = self.depth
            elif self.table_depth is not None and "showWrap" in classes:
                match = re.fullmatch(rf"programme_{self.station}_(\d{{10}})", attrs.get("data-cate-id") or "")
                if match:
                    self.row_depth = self.depth
                    self.event = {"day": self.day, "clock": "", "title": "", "stamp": int(match[1])}
            elif self.event is not None and "timeRow" in classes and self.clock_depth is None:
                self.clock_depth = self.depth
        if self.event is not None and "showTit" in classes and attrs.get("title"):
            self.event["title"] = attrs["title"]

    def handle_data(self, value):
        if self.clock_depth is not None:
            self.event["clock"] += value

    def handle_endtag(self, tag):
        if tag == "div":
            if self.depth == self.clock_depth:
                self.clock_depth = None
            if self.depth == self.row_depth:
                self.events.append(self.event)
                self.event = None
                self.row_depth = None
            if self.depth == self.table_depth:
                self.table_depth = None
            self.depth -= 1


class TVPassportPage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.canonical = []
        self.zones = []
        self.in_timezone_select = False
        self.div_depth = 0
        self.listings_depth = None
        self.events = []

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "meta" and attrs.get("property") == "og:url":
            self.canonical.append(attrs.get("content", ""))
        if tag == "select":
            self.in_timezone_select = attrs.get("id") == "timezone_selector"
        elif tag == "option" and self.in_timezone_select and "selected" in attrs:
            self.zones.append(attrs.get("value", ""))
        if tag == "div":
            self.div_depth += 1
            classes = (attrs.get("class") or "").split()
            if "station-listings" in classes and self.listings_depth is None:
                self.listings_depth = self.div_depth
            if self.listings_depth is not None and "list-group-item" in classes and "data-st" in attrs:
                self.events.append(attrs)

    def handle_endtag(self, tag):
        if tag == "select":
            self.in_timezone_select = False
        elif tag == "div":
            if self.div_depth == self.listings_depth:
                self.listings_depth = None
            self.div_depth -= 1


def tvpassport_groups(raw, part_id, guide_date):
    if not isinstance(guide_date, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", guide_date):
        return
    page = TVPassportPage()
    page.feed(raw.decode("utf-8"))
    page.close()
    if len(page.canonical) != 1 or len(page.zones) != 1:
        return
    url = urlsplit(page.canonical[0])
    route = re.fullmatch(r"/tv-listings/stations/([a-zA-Z0-9._/-]{1,150}/\d{1,7})/(\d{4}-\d{2}-\d{2})/?", url.path)
    if url.scheme != "https" or url.netloc != "www.tvpassport.com" or url.query or url.fragment or not route:
        return
    station, actual_date = route.groups()
    if ".." in station or actual_date != guide_date or digest(f"{station}|{guide_date}".encode())[:32] != part_id:
        return
    try:
        zone = ZoneInfo(page.zones[0])
    except (ValueError, ZoneInfoNotFoundError):
        return
    yield station, [{**event, "zone": zone} for event in page.events]


def adjacent_guide_intervals(starts):
    """Use the next published start to close an interval on a channel timetable."""
    titles = {}
    for start, title in starts:
        title = text(title)
        if not title or (start in titles and titles[start] != title):
            return []
        titles[start] = title
    ordered = sorted(titles.items())
    return [(start, stop, title) for (start, title), (stop, _) in zip(ordered, ordered[1:])
            if timedelta(0) < stop - start <= timedelta(hours=12)]


class OnetGuidePage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.links = []
        self.scripts = []
        self.in_structured_data = False

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "link" and attrs.get("rel") == "canonical":
            self.links.append(attrs.get("href"))
        if tag == "script":
            self.in_structured_data = attrs.get("type") == "application/ld+json"

    def handle_data(self, value):
        if self.in_structured_data:
            self.scripts.append(value)

    def handle_endtag(self, tag):
        if tag == "script":
            self.in_structured_data = False


def onet_groups(raw, part_id):
    page = OnetGuidePage()
    page.feed(raw.decode("utf-8"))
    page.close()
    if len(page.links) != 1:
        return
    url = urlsplit(page.links[0])
    match = re.fullmatch(r"/program-tv/([A-Za-z0-9_,.-]{1,120})", url.path)
    if (url.scheme != "https" or url.netloc != "programtv.onet.pl" or url.fragment or not match
            or url.query not in ("", "dzien=0", "dzien=1")):
        return
    station = match[1]
    lists = [data["itemListElement"] for data in map(json.loads, page.scripts)
             if isinstance(data, dict) and data.get("@type") == "ItemList"]
    if len(lists) != 1:
        return
    rows = [row["item"] for row in lists[0] if row.get("item", {}).get("@type") == "BroadcastEvent"]
    starts = [(date(row["startDate"]), row["name"]) for row in rows]
    if not starts:
        return
    warsaw = ZoneInfo("Europe/Warsaw")
    day = min(start.astimezone(warsaw).date() for start, _ in starts)
    if digest(f"{station}|{day}".encode())[:32] != part_id:
        return
    if all(start.astimezone(warsaw).date() in (day, day + timedelta(days=1)) for start, _ in starts):
        yield station, adjacent_guide_intervals(starts)


class TVIrelandPage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.date_options = []
        self.events = []
        self.in_day_select = False
        self.link = None

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "select":
            self.in_day_select = attrs.get("id") == "dateselected"
        elif tag == "option" and self.in_day_select and "selected" in attrs:
            self.date_options.append(attrs.get("value"))
        elif tag == "a":
            url = urlsplit(attrs.get("href") or "")
            if url.scheme == "https" and url.netloc == "www.tvireland.ie" and url.path == "/tv/listings/programme":
                query = parse_qs(url.query)
                if len(query.get("cid", [])) == len(query.get("tm", [])) == 1:
                    self.link = (query["cid"][0], query["tm"][0], [])

    def handle_data(self, value):
        if self.link:
            self.link[2].append(value)

    def handle_endtag(self, tag):
        if tag == "select":
            self.in_day_select = False
        elif tag == "a" and self.link:
            station, start, chunks = self.link
            self.events.append((station, start, "".join(chunks)))
            self.link = None


def tvireland_groups(raw, part_id, wanted):
    if raw.startswith(b"\x1f\x8b"):
        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
            raw = BoundedGuideStream(stream, MAX_PART_BYTES).read(MAX_PART_BYTES + 1)
    page = TVIrelandPage()
    page.feed(raw.decode("utf-8"))
    page.close()
    if len(page.date_options) != 1:
        return
    day = datetime.strptime(page.date_options[0], "%Y-%m-%d").date()
    matches = [station for station in wanted if digest(f"{station}|{day}".encode())[:32] == part_id]
    if len(matches) != 1:
        return
    station = matches[0]
    zone = ZoneInfo("Europe/Dublin")
    starts = []
    for raw_id, raw_start, title in page.events:
        if raw_id != station.split("/", 1)[0]:
            continue
        start = datetime.strptime(raw_start, "%Y-%m-%d %H:%M:%S").replace(tzinfo=zone)
        if start.date() not in (day, day + timedelta(days=1)) or start.utcoffset() != start.replace(fold=1).utcoffset():
            continue
        starts.append((start.astimezone(UTC), title))
    yield station, adjacent_guide_intervals(starts)


def programme(site, event):
    if site == "freeview.co.uk":
        match = re.fullmatch(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", event["duration"])
        if not match:
            return None
        h, m, s = (int(value or 0) for value in match.groups())
        start = date(event["start_time"])
        return start, start + timedelta(hours=h, minutes=m, seconds=s), event["main_title"]
    if site in ("virgintvgo.virginmedia.com", "ziggogo.tv"):
        if event.get("isPlaceHolder"):
            return None
        return datetime.fromtimestamp(event["startTime"], UTC), datetime.fromtimestamp(event["endTime"], UTC), event["title"]
    if site == "tv.blue.ch":
        if len(event["Availabilities"]) != 1 or event["Content"]["Description"]["Title"] == "Sendepause":
            return None
        availability = event["Availabilities"][0]
        return date(availability["AvailabilityStart"]), date(availability["AvailabilityEnd"]), event["Content"]["Description"]["Title"]
    if site == "singtel.com":
        start = date(event["startDateTime"], ZoneInfo("Asia/Singapore"))
        return start, start + timedelta(seconds=int(event["duration"])), event["program"]["title"]
    if site == "tv.sfr.fr":
        return datetime.fromtimestamp(event["startDate"] / 1000, UTC), datetime.fromtimestamp(event["endDate"] / 1000, UTC), event["title"]
    if site == "watchyour.tv":
        start = datetime.fromtimestamp(int(event["tms"]), UTC)
        return start, start + timedelta(minutes=int(event["duration"])), event["name"]
    if site == "teliatv.ee":
        return date(event["startAt"]), date(event["endAt"]), event["name"]
    if site == "watch.whaletvplus.com":
        return unix_millis(event["prgStm"]), unix_millis(event["prgEtm"]), event["prgTitle"]
    if site == "xumo.tv":
        return date(event["start"]), date(event["end"]), event["title"]
    if site == "dstv.com":
        zone = ZoneInfo("Africa/Johannesburg")
        return date(event["StartTime"], zone), date(event["EndTime"], zone), event["Title"]
    if site == "horizon.tv":
        return unix_millis(event["s"]), unix_millis(event["e"]), event["t"]
    if site == "airtelxstream.in":
        return unix_millis(event["startTime"]), unix_millis(event["endTime"]), event["title"]
    if site == "tvpassport.com":
        start = date(event["data-st"], event["zone"])
        if start.replace(fold=1).utcoffset() != start.utcoffset():
            return None
        start = start.astimezone(UTC)
        title = event["data-showname"]
        if title in ("Movie", "Cinéma") and event.get("data-episodetitle"):
            title = event["data-episodetitle"]
        return start, start + timedelta(minutes=int(event["data-duration"])), title
    if site == "epg.iptvx.one":
        if not isinstance(event, dict) or not all(key in event for key in
                                                   ("startMilliseconds", "endMilliseconds", "title")):
            return None
        return (datetime.fromtimestamp(event["startMilliseconds"] / 1000, UTC),
                datetime.fromtimestamp(event["endMilliseconds"] / 1000, UTC), event["title"])
    if site in ("programtv.onet.pl", "tvireland.ie"):
        return event
    if site == "zee5.com":
        return date(event["start_time"]), date(event["end_time"]), event["title"]
    if site == "maxstream.tv":
        return date(event["startTime"]), date(event["endTime"]), event["tvProgram"]
    if site == "rtmklik.rtm.gov.my":
        zone = ZoneInfo("Asia/Kuala_Lumpur")
        return (date(event["dateTimeStart"], zone), date(event["dateTimeEnd"], zone),
                event.get("scheduleProgramTitle") or event["programTitle"])
    if site == "orangetv.orange.es":
        return unix_millis(event["startDate"]), unix_millis(event["endDate"]), event["name"]
    if site == "programacion.tcc.com.uy":
        title = next((item.get("title") for item in event["localized"]
                      if item.get("language") == "es" and item.get("title")), event.get("original_title"))
        return date(event["emission_start"]), date(event["emission_end"]), title
    if site == "starhubtvplus.com":
        return (datetime.fromtimestamp(event["start"], UTC), datetime.fromtimestamp(event["end"], UTC),
                event.get("serie_title") or event["title"])
    if site == "gigatv.3bbtv.co.th":
        zone = ZoneInfo("Asia/Bangkok")
        return date(event["startTime"], zone), date(event["endTime"], zone), event["programName"]
    if site == "rthk.hk":
        clock = re.fullmatch(r"(\d{2}):(\d{2})\s*-\s*(\d{2}):(\d{2})", event["clock"].strip())
        if not clock:
            return None
        hour, minute, stop_hour, stop_minute = map(int, clock.groups())
        if not (hour < 24 and minute < 60 and stop_minute < 60 and (stop_hour < 24 or (stop_hour, stop_minute) == (24, 0))):
            return None
        day = datetime.strptime(event["day"], "%Y%m%d").replace(tzinfo=ZoneInfo("Asia/Hong_Kong"))
        start = day + timedelta(hours=hour, minutes=minute)
        stop = day + timedelta(hours=stop_hour, minutes=stop_minute)
        if stop < start:
            stop += timedelta(days=1)
        if int(start.timestamp()) != event["stamp"]:
            return None
        return start, stop, event["title"]
    raise ValueError("unregistered source")


def unix_millis(value):
    return datetime.fromtimestamp(int(value) / 1000, UTC)


class BoundedGuideStream:
    def __init__(self, stream, decoded_limit):
        self.stream = stream
        self.remaining = decoded_limit

    def read(self, count):
        data = self.stream.read(min(count, self.remaining + 1))
        self.remaining -= len(data)
        if self.remaining < 0:
            raise ValueError("decoded public guide exceeds its byte limit")
        return data


def iptvx_groups(path, wanted, start, end):
    declarations = Counter()
    events_by_id = defaultdict(dict)
    with gzip.open(path, "rb") as stream:
        depth = 0
        for action, element in ElementTree.iterparse(BoundedGuideStream(stream, MAX_IPTVX_DECODED_BYTES),
                                                     events=("start", "end")):
            if action == "start":
                depth += 1
                if depth == 1:
                    root = element
                    if root.tag != "tv":
                        raise ValueError("invalid XMLTV root")
                continue
            if depth == 2:
                if element.tag == "channel" and element.get("id") in wanted:
                    declarations[element.get("id")] += 1
                channel = element.get("channel")
                if element.tag == "programme" and channel in wanted and len(events_by_id[channel]) <= 200:
                    try:
                        a, b = (datetime.strptime(element.get(key, ""), "%Y%m%d%H%M%S %z")
                                for key in ("start", "stop"))
                        title = text(element.findtext("title"))
                        if title and a < end and b > start and timedelta(0) < b - a <= timedelta(days=1):
                            description, artwork_url, artwork_priority = xmltv_programme_metadata_with_priority(element)
                            merge_interval(events_by_id[channel], int(a.timestamp() * 1000),
                                           int(b.timestamp() * 1000), title, description, artwork_url,
                                           artwork_priority)
                    except (TypeError, ValueError):
                        pass
                root.remove(element)
            depth -= 1
    for channel, events in events_by_id.items():
        if declarations[channel] == 1:
            yield channel, [_NormalizedProgramme(event) for event in events.values()]


def file_digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(256 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


def base_xmltv_evidence(root, candidates, start, end, evidence):
    for source_path in BASE_XMLTV_MAPS:
        path = root / (source_path.replace("/", "-") + ".xml.gz")
        if not path.exists():
            continue
        if not 0 < path.stat().st_size <= MAX_PART_BYTES:
            raise ValueError("original XMLTV exceeds compressed limit")
        with gzip.open(path, "rb") as stream:
            raw = stream.read(96 * 1024**2 + 1)
        if len(raw) > 96 * 1024**2:
            raise ValueError("original XMLTV exceeds decoded limit")
        tree = ElementTree.fromstring(raw)
        if tree.tag != "tv":
            raise ValueError("invalid XMLTV root")
        declarations = Counter(row.get("id") for row in tree.iterfind("channel"))
        ids = {candidate["siteID"].split("#", 1)[1] for candidate in candidates
               if candidate["site"] == "i.mjh.nz" and candidate["siteID"].startswith(source_path + "#")}
        witness = {"bytes": len(raw), "digest": digest(path.read_bytes()),
                   "retrievedUTC": datetime.fromtimestamp(path.stat().st_mtime, UTC).isoformat()}
        for event in tree.iterfind("programme"):
            xmltv_id = event.get("channel")
            if xmltv_id not in ids or declarations[xmltv_id] != 1:
                continue
            try:
                a, b = (datetime.strptime(event.get(key, ""), "%Y%m%d%H%M%S %z") for key in ("start", "stop"))
                title = text(event.findtext("title", ""))
                if title and a < end and b > start and timedelta(0) < b - a <= timedelta(days=1):
                    intervals, receipts = evidence[("i.mjh.nz", f"{source_path}#{xmltv_id}")]
                    description, artwork_url, artwork_priority = xmltv_programme_metadata_with_priority(
                        event, include_programme_icons=source_path != "PlutoTV/us")
                    merge_interval(intervals, int(a.timestamp() * 1000), int(b.timestamp() * 1000),
                                   title, description, artwork_url, artwork_priority)
                    receipts[source_path] = witness
            except (ValueError, TypeError):
                continue


def rows_from_receipts(roots, candidates, start, end):
    if len(roots) > 4:
        raise ValueError("too many receipt directories")
    wanted = {(r["site"], r["siteID"]) for r in candidates}
    receipts = []
    for root in roots:
        parts = read_json(root / "receipts.json", 256 * 1024)
        if not isinstance(parts, list) or len(parts) > 64:
            raise ValueError("invalid receipt count")
        receipts.extend((root, part) for part in parts)
    by_candidate = defaultdict(lambda: [{}, {}])
    seen = set()
    total = 0
    seen_exact = Counter()
    part_status = Counter()
    for root, part in receipts:
        site, part_id = part["site"], part["key"]
        if site not in SITES or (site, part_id) == ("watch.whaletvplus.com", "session"):
            continue
        if not PART_ID.fullmatch(part_id) or (site, part_id) in seen:
            raise ValueError("invalid or duplicate receipt ID")
        seen.add((site, part_id))
        if part.get("status") != 200 or part.get("curlCode") != 0 or not part.get("parseable"):
            part_status[(site, "request_failed")] += 1
            continue
        path = root / f"{site}-{part_id}.body"
        size = path.stat().st_size
        archive = (site, part_id) == ("epg.iptvx.one", "archive")
        part_limit = MAX_IPTVX_COMPRESSED_BYTES if archive else MAX_PART_BYTES
        if size != part["bytes"] or not 0 < size <= part_limit or total + size > MAX_TOTAL_BYTES:
            raise ValueError("EPG receipt exceeds limits")
        total += size
        raw = None if archive else path.read_bytes()
        if (file_digest(path) if archive else digest(raw)) != part["digest"]:
            raise ValueError("EPG receipt hash mismatch")
        groups = defaultdict(list)
        try:
            if archive:
                identities = iptvx_groups(path, {sid for source, sid in wanted if source == site}, start, end)
            elif site == "tvpassport.com":
                identities = tvpassport_groups(raw, part_id, part.get("guideDate"))
            elif site == "programtv.onet.pl":
                identities = onet_groups(raw, part_id)
            elif site == "tvireland.ie":
                identities = tvireland_groups(raw, part_id, {sid for source, sid in wanted if source == site})
            else:
                identities = programme_groups(site, part_id, json.loads(raw))
            for site_id, events in identities:
                if (site, site_id) in wanted:
                    groups[site_id].append(events)
        except (KeyError, TypeError, ValueError, AttributeError, OSError, EOFError, ElementTree.ParseError):
            part_status[(site, "invalid_payload")] += 1
            continue
        part_status[(site, "parsed")] += 1
        for site_id, matches in groups.items():
            if len(matches) != 1 or not isinstance(matches[0], list):
                continue
            seen_exact[site] += 1
            intervals, provenance = by_candidate[(site, site_id)]
            count_before = len(intervals)
            for event in matches[0]:
                try:
                    result = programme(site, event)
                    if result is None:
                        continue
                    a, b, title = result
                    title = text(title)
                    if title and a < end and b > start and timedelta(0) < b - a <= timedelta(days=1):
                        description, artwork_url, artwork_priority = programme_metadata_with_priority(event)
                        merge_interval(intervals, int(a.timestamp() * 1000), int(b.timestamp() * 1000),
                                       title, description, artwork_url, artwork_priority)
                except (KeyError, TypeError, ValueError, OverflowError, AttributeError):
                    continue
            if len(intervals) > count_before:
                provenance[part_id] = part
    return by_candidate, seen_exact, part_status


def coverage_rank(intervals, reference, priority):
    window_end = reference + 86_400_000
    records = interval_records(intervals)
    now_next = any(item["startMilliseconds"] <= reference < item["endMilliseconds"] for item in records) \
        and any(item["startMilliseconds"] > reference for item in records)
    covered = 0
    last_end = reference
    for item in sorted(records, key=lambda value: (value["startMilliseconds"], value["endMilliseconds"], value["title"])):
        start, end = item["startMilliseconds"], item["endMilliseconds"]
        clipped_end = min(end, window_end)
        covered += max(0, clipped_end - max(last_end, start))
        last_end = max(last_end, clipped_end)
    return now_next, covered, -priority


def complete_shared_guide_row(row, intervals, parts):
    """Append a missing shared response to its original source and window."""
    existing = row["programmeIntervals"]
    occupied = {(item["startMilliseconds"], item["endMilliseconds"]) for item in existing}
    start = int(date(row["windowStartUTC"]).timestamp() * 1000)
    end = int(date(row["windowEndUTC"]).timestamp() * 1000)
    language = row["languageCodes"][0]
    added = []
    for item in sorted(interval_records(intervals),
                       key=lambda value: (value["startMilliseconds"], value["endMilliseconds"], value["title"])):
        a, b, title = item["startMilliseconds"], item["endMilliseconds"], item["title"]
        if b > start and a < end and (a, b) not in occupied:
            interval = {"startMilliseconds": a, "endMilliseconds": b, "title": title, "language": language}
            if item.get("description"):
                interval["description"] = item["description"]
            artwork_url = safe_programme_artwork_url(item.get("artworkURL"))
            artwork_type = staged_artwork_type(item, artwork_url)
            if artwork_url:
                interval["artworkURL"] = artwork_url
            if artwork_type:
                interval["artworkType"] = artwork_type
            added.append(interval)
            occupied.add((a, b))
    if not added:
        return 0
    if row["responseAttribution"] != "shared-bulk" or len(existing) + len(added) > 200 or row["requestCount"] + len(parts) > 8:
        raise ValueError("supplemental shared guide receipt exceeds existing row limits")
    collected = max(date(row["collectedAtUTC"]), *(date(part["retrievedUTC"]) for part in parts.values()))
    proofs = [row["sourceRevision"], *(part["digest"] for part in parts.values())]
    row.update(
        programmeIntervals=sorted(existing + added, key=lambda item: (item["startMilliseconds"], item["endMilliseconds"], item["title"])),
        collectedAtUTC=iso(collected),
        requestCount=row["requestCount"] + len(parts),
        decodedResponseBytes=row["decodedResponseBytes"] + sum(part["bytes"] for part in parts.values()),
        responseStatusCodes=row["responseStatusCodes"] + [200] * len(parts),
        sourceRevision=digest("\n".join(sorted(proofs)).encode()),
    )
    return len(added)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("upstream", "receipts-dir", "targets-json", "baseline-stage", "baseline-roster", "output-dir"):
        parser.add_argument("--" + arg, type=Path, required=True)
    parser.add_argument("--reference-utc", required=True)
    parser.add_argument("--base-xmltv-dir", type=Path)
    parser.add_argument("--additional-receipts-dir", type=Path, action="append", default=[])
    parser.add_argument("--complete-shared-site", action="append",
                        choices=("programacion.tcc.com.uy", "starhubtvplus.com"), default=[])
    args = parser.parse_args()
    start = date(args.reference_utc)
    end = start + timedelta(days=1)
    targets = set(read_json(args.targets_json, 256 * 1024))
    if not targets or len(targets) > 1_000 or not all(isinstance(key, str) and PUBLIC_ID.fullmatch(key) for key in targets):
        raise ValueError("invalid public Channel+Feed targets")
    roster = read_json(args.baseline_roster, 2 * 1024**2)
    stage = read_json(args.baseline_stage, 16 * 1024**2)
    if roster["upstreamCommit"] != PIN or stage["upstreamCommit"] != PIN:
        raise ValueError("baseline pinned revision mismatch")
    reserved = {row["xmltvChannelID"] for row in roster["candidates"] + roster.get("sourceLocalCandidates", [])}
    candidates = list(pinned_candidates(args.upstream, targets - reserved, include_base=args.base_xmltv_dir is not None))
    shared_rows = [row for row in stage["rows"] if row["site"] in args.complete_shared_site]
    evidence, exact_matches, statuses = rows_from_receipts(
        [args.receipts_dir, *args.additional_receipts_dir], candidates + shared_rows, start, end,
    )
    if args.base_xmltv_dir:
        base_xmltv_evidence(args.base_xmltv_dir, candidates, start, end, evidence)
    accepted = {}
    accepted_by_site = defaultdict(set)
    reference = int(start.timestamp() * 1000)
    for candidate in candidates:
        site, key = candidate["site"], candidate["xmltvChannelID"]
        intervals, parts = evidence[(site, candidate["siteID"])]
        if not 0 < len(intervals) <= 200 or not 0 < len(parts) <= 8:
            continue
        accepted_by_site[site].add(key)
        rank = coverage_rank(intervals, reference, candidate["sourcePriority"])
        if key not in accepted or rank > accepted[key][0]:
            accepted[key] = (rank, candidate, intervals, parts)
    completed_rows, completed_intervals = Counter(), Counter()
    for row in shared_rows:
        site = row["site"]
        intervals, parts = evidence[(site, row["siteID"])]
        added = complete_shared_guide_row(row, intervals, parts)
        if added:
            completed_rows[site] += 1
            completed_intervals[site] += added
    if not accepted and not completed_rows:
        raise ValueError("no verified bulk programmes")
    new_rows, chosen_sites = [], Counter()
    for _, candidate, intervals, parts in sorted(accepted.values(), key=lambda value: value[1]["xmltvChannelID"]):
        row = {key: value for key, value in candidate.items() if key not in ("publicName", "channelPath", "sourcePriority")}
        roster["candidates"].append({key: value for key, value in candidate.items() if key != "publicName"})
        part_values = list(parts.values())
        language = candidate["languageCodes"][0]
        row.update(
            schemaVersion=1, sourceSite=candidate["site"], displayNames=[candidate["publicName"]],
            displayNameLanguages=[language], priorityPools=[], windowStartUTC=iso(start), windowEndUTC=iso(end),
            collectedAtUTC=iso(max(date(item["retrievedUTC"]) for item in part_values)),
            programmeIntervals=programme_interval_rows(intervals, language),
            requestCount=len(parts), decodedResponseBytes=sum(item["bytes"] for item in part_values),
            unknownFailedResponseBytesUpperBound=0, responseStatusCodes=[200] * len(parts),
            sourceRevision=digest("\n".join(sorted(item["digest"] for item in part_values)).encode()),
            responseAttribution=("single-public-guide" if candidate["site"] in
                                 ("tvpassport.com", "gigatv.3bbtv.co.th", "programtv.onet.pl", "tvireland.ie",
                                  "maxstream.tv", "rtmklik.rtm.gov.my") or (
                candidate["site"] == "airtelxstream.in" and "bulk" not in parts
            ) else "shared-bulk"),
        )
        new_rows.append(row)
        chosen_sites[candidate["site"]] += 1
    stage.pop("scope", None)
    stage["rows"].extend(new_rows)
    stage.update(collectionStatus="budgeted", integrationStatus="local_bulk_acceptance_only",
                 candidateTotal=stage["candidateTotal"] + len(new_rows), processedCount=stage["processedCount"] + len(new_rows))
    roster["audit"]["candidateCount"] = len(roster["candidates"])
    report = {
        "targetMembers": len(targets), "candidateMembers": len({r["xmltvChannelID"] for r in candidates}),
        "newAcceptedMembers": len(new_rows), "programmeIntervals": sum(len(row["programmeIntervals"]) for row in new_rows),
        "publishedRows": len(stage["rows"]), "siteDistinctAccepted": {site: len(keys) for site, keys in accepted_by_site.items()},
        "chosenSites": dict(chosen_sites), "matchedReceiptGroups": dict(exact_matches),
        "completedExistingRows": dict(completed_rows), "completedExistingIntervals": dict(completed_intervals),
        "siteReceiptCounts": {f"{site}:{status}": n for (site, status), n in statuses.items()},
        "referenceUTC": iso(start),
    }
    args.output_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name, value in (("bulk-stage.json", stage), ("bulk-roster.json", roster), ("projection-report.json", report)):
        path = args.output_dir / name
        with path.open("w", encoding="utf-8") as file:
            json.dump(value, file, ensure_ascii=False, separators=(",", ":"))
        path.chmod(0o600)
    print(json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    main()
