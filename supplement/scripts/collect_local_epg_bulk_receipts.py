#!/usr/bin/env python3
"""Collect public guide pages for the local bulk EPG acceptance, with a fixed request budget."""
import argparse
from collections import Counter, deque
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import subprocess
import time
from urllib.parse import urlencode
from zoneinfo import ZoneInfo

from assemble_local_epg_bulk_stage import (
    MAX_IPTVX_COMPRESSED_BYTES, MAX_PART_BYTES, MAX_TOTAL_BYTES, PUBLIC_ID, UTC, date, digest,
    file_digest, pinned_candidates, read_json,
    tvpassport_groups,
)

MAX_REQUESTS = 48
HOSTS = {
    "freeview.co.uk": "www.freeview.co.uk",
    "virgintvgo.virginmedia.com": "staticqbr-prod-gb.gnp.cloud.virgintvgo.virginmedia.com",
    "tv.blue.ch": "services.sg101.prd.sctv.ch",
    "singtel.com": "www.singtel.com",
    "tv.sfr.fr": "static-cdn.tv.sfr.net",
    "watchyour.tv": "www.watchyour.tv",
    "dstv.com": "www.dstv.com",
    "horizon.tv": "legacy-static.oesp.horizon.tv",
    "airtelxstream.in": "epg.airtel.tv",
    "tvpassport.com": "www.tvpassport.com",
    "epg.iptvx.one": "iptvx.one",
    "orangetv.orange.es": "epg.orangetv.orange.es",
    "programacion.tcc.com.uy": "www.tccvivo.com.uy",
    "rthk.hk": "www.rthk.hk",
    "starhubtvplus.com": "waf-starhub-metadata-api-p001.sh-ifs.com",
    "gigatv.3bbtv.co.th": "gigatv.3bbtv.co.th",
    "zee5.com": "gwapi.zee5.com",
    "programtv.onet.pl": "programtv.onet.pl",
    "tvireland.ie": "www.tvireland.ie",
    "maxstream.tv": "vmp.maxstream.tv",
    "rtmklik.rtm.gov.my": "rtm.glueapi.io",
}
MAX_STARHUB_PAGES = 4
GUIDE_USER_AGENT = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                    "AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36")


def plan(start, candidates):
    ids = {site: set() for site in HOSTS}
    for candidate in candidates:
        if candidate["site"] in ids:
            ids[candidate["site"]].add(candidate["siteID"])
    midnight = start.replace(hour=0, minute=0, second=0, microsecond=0)
    tomorrow = midnight + timedelta(days=1)
    end = start + timedelta(days=1)
    if ids["virgintvgo.virginmedia.com"]:
        segment = midnight + timedelta(hours=6 * (start.hour // 6))
        while segment < end:
            yield "virgintvgo.virginmedia.com", segment.strftime("%Y%m%d%H"), (
                "/eng/web/epg-service-lite/gb/en/events/segments/" + segment.strftime("%Y%m%d%H") + "0000")
            segment += timedelta(hours=6)

    regions = Counter(value.split("#", 1)[0] for value in ids["freeview.co.uk"])
    valid_regions = [region for region, _ in sorted(regions.items(), key=lambda item: (-item[1], item[0]))
                     if re.fullmatch(r"\d{5}", region) and 64257 <= int(region) <= 64425]
    if valid_regions:
        # Get all relevant regions today, with tomorrow's largest group first.
        top = valid_regions[0]
        yield "freeview.co.uk", top, f"/api/tv-guide?nid={top}&start={int(midnight.timestamp())}"
        yield "freeview.co.uk", top + "-next", f"/api/tv-guide?nid={top}&start={int(tomorrow.timestamp())}"
    if ids["singtel.com"]:
        singapore = ZoneInfo("Asia/Singapore")
        for day in (start.astimezone(singapore), end.astimezone(singapore)):
            yield "singtel.com", day.strftime("%Y%m%d"), "/etc/singtel/public/tv/epg-parsed-data/" + day.strftime("%d%m%Y") + ".json"
    if ids["watchyour.tv"]:
        yield "watchyour.tv", "bulk", "/guide.json"
    if ids["tv.sfr.fr"]:
        for day in (midnight, tomorrow):
            yield "tv.sfr.fr", day.strftime("%Y%m%d"), "/data/epg/gen8/guide_web_" + day.strftime("%Y%m%d") + ".json"

    swiss = sorted(site_id for site_id in ids["tv.blue.ch"] if re.fullmatch(r"[A-Za-z0-9_-]{1,80}", site_id))
    for index in range(0, len(swiss), 16):
        batch = ",".join(swiss[index:index + 16])
        for day in (midnight, tomorrow):
            first, last = day.strftime("%Y%m%d%H%M"), (day + timedelta(days=1)).strftime("%Y%m%d%H%M")
            yield "tv.blue.ch", f'{day:%Y%m%d}-{index // 16}', (
                f"/catalog/tv/channels/list/(ids={batch};start={first};end={last};level=normal)")
    for region in valid_regions[1:]:
        yield "freeview.co.uk", region, f"/api/tv-guide?nid={region}&start={int(midnight.timestamp())}"


def regional_plan(start, candidates):
    sites = {row["site"] for row in candidates}
    end = start + timedelta(days=1)
    if "dstv.com" in sites:
        zone = ZoneInfo("Africa/Johannesburg")
        for day in (start.astimezone(zone).date(), end.astimezone(zone).date()):
            yield "dstv.com", f"zaf-{day}", "/umbraco/api/TvGuide/GetProgrammes?" + urlencode({
                "d": day, "country": "zaf",
            })
    if "horizon.tv" in sites:
        zone = ZoneInfo("Europe/Bratislava")
        local = start.astimezone(zone)
        cursor = local.replace(hour=(local.hour // 6) * 6, minute=0, second=0, microsecond=0)
        while cursor.astimezone(UTC) < end:
            slot = 1 + cursor.hour // 6
            yield "horizon.tv", f"{cursor:%Y-%m-%d}-{slot}", f"/oesp/v4/SK/slk/web/programschedules/{cursor:%Y%m%d}/{slot}"
            cursor += timedelta(hours=6)


def shared_guide_plan(start, candidates, provider_now=None):
    provider_now = provider_now or datetime.now(UTC)
    sites = {row["site"] for row in candidates}
    end = start + timedelta(days=1)
    if "epg.iptvx.one" in sites:
        yield "epg.iptvx.one", "archive", "/epg/epg_noarch.xml.gz"
    if "orangetv.orange.es" in sites:
        cursor = start.replace(hour=(start.hour // 8) * 8, minute=0, second=0, microsecond=0)
        while cursor < end:
            slot = 1 + cursor.hour // 8
            yield "orangetv.orange.es", f"{cursor:%Y%m%d}-{slot}", (
                f"/epg/SmartTV_Android/1_PRO/{cursor:%Y%m%d}_8h_{slot}.json"
            )
            cursor += timedelta(hours=8)
    if "programacion.tcc.com.uy" in sites:
        midnight = start.replace(hour=0, minute=0, second=0, microsecond=0)
        for day in (midnight, midnight + timedelta(days=1)):
            yield "programacion.tcc.com.uy", day.strftime("%Y%m%d"), (
                "/api/v1/navigation_filter/1575/filter/?" + urlencode({
                    "cable_operator": 1, "emission_start": day.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "emission_end": (day + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ"), "format": "json",
                })
            )
    if "rthk.hk" in sites:
        local = ZoneInfo("Asia/Hong_Kong")
        for day in (start.astimezone(local), end.astimezone(local)):
            yield "rthk.hk", day.strftime("%Y%m%d-en"), f"/timetable/main_timetable/{day:%Y%m%d}"
    starhub_ids = sorted({row["siteID"] for row in candidates
                          if row["site"] == "starhubtvplus.com"
                          and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", row["siteID"])})
    for index in range(0, len(starhub_ids), 2):
        yield "starhubtvplus.com", f"batch-{index // 2}", "/v3.1/epg/schedules?" + urlencode({
            "locale": "en_US", "locale_default": "en_US", "device": 1,
            "in_channel_id": ",".join(starhub_ids[index:index + 2]),
            "gt_end": int(start.timestamp()) - 3600, "lt_start": int(end.timestamp()), "limit": 100, "page": 1,
        })
    zee_ids = sorted({row["siteID"] for row in candidates if row["site"] == "zee5.com"
                      and re.fullmatch(r"[A-Za-z0-9_-]{1,80}", row["siteID"])})
    india = ZoneInfo("Asia/Kolkata")
    provider_today = provider_now.astimezone(india).date()
    local_day = start.astimezone(india).date()
    for index in range(0, len(zee_ids), 4):
        for day in (local_day, local_day + timedelta(days=1)):
            offset = (day - provider_today).days
            if -7 <= offset <= 7:
                yield "zee5.com", f"{day:%Y%m%d}-{index // 4}", "/v1/epg?" + urlencode({
                    "channels": ",".join(zee_ids[index:index + 4]), "start": offset, "end": offset, "page_size": 500,
                })


def single_guide_plan(start, candidates, site, provider_now=None):
    provider_now = provider_now or datetime.now(UTC)
    # Choose at most one exact path per Channel+Feed, after reverse-map validation.
    route_by_identity = {}
    for row in sorted(candidates, key=lambda row: (row["xmltvChannelID"], row["siteID"])):
        if row["site"] != site:
            continue
        route = row["siteID"]
        if site == "airtelxstream.in":
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,60}", route) or route == "bulk":
                continue
        elif site == "gigatv.3bbtv.co.th":
            if not re.fullmatch(r"\d{1,6}", route):
                continue
        elif site == "maxstream.tv":
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,60}", route):
                continue
        elif site == "rtmklik.rtm.gov.my":
            if not re.fullmatch(r"\d{1,6}", route):
                continue
        elif site == "programtv.onet.pl":
            if not re.fullmatch(r"[A-Za-z0-9_,.-]{1,120}", route) or ".." in route:
                continue
        elif site == "tvireland.ie":
            if not re.fullmatch(r"[0-9]{1,6}/[A-Za-z0-9_-]{1,100}", route):
                continue
        elif not re.fullmatch(r"[A-Za-z0-9._/-]{1,150}/\d{1,7}", route) or ".." in route:
            continue
        route_by_identity.setdefault(row["xmltvChannelID"], route)
    for route in sorted(set(route_by_identity.values())):
        if site == "airtelxstream.in":
            millis = lambda date: int(date.timestamp() * 1000)
            query = urlencode({
                "channelId": route,
                "startTime": millis(start - timedelta(hours=1)),
                "endTime": millis(start + timedelta(days=1)),
            })
            yield site, route, "/app/v2/content/channel/epg?" + query
        elif site == "gigatv.3bbtv.co.th":
            yield site, route, f"/wp-content/themes/changwattana/epg/{route}.json"
        elif site == "maxstream.tv":
            yield site, route, f"/api/v3/videos/{route}/schedules"
        elif site == "rtmklik.rtm.gov.my":
            days = {"dateStart": start.date(), "dateEnd": (start + timedelta(days=1)).date(), "timezone": 0}
            yield site, route, f"/v3/epg/{route}/ChannelSchedule?" + urlencode(days)
        elif site in ("programtv.onet.pl", "tvireland.ie"):
            zone = ZoneInfo("Europe/Warsaw" if site == "programtv.onet.pl" else "Europe/Dublin")
            first_day = start.astimezone(zone).date()
            for day in (first_day, first_day + timedelta(days=1)):
                key = digest(f"{route}|{day}".encode())[:32]
                if site == "tvireland.ie":
                    yield site, key, f"/tv/listings/channel/{route}?dt={day}"
                else:
                    diff = (day - provider_now.astimezone(zone).date()).days
                    if diff in (0, 1):
                        yield site, key, f"/program-tv/{route}?dzien={diff}"
        else:
            day = start.date().isoformat()
            key = digest(f"{route}|{day}".encode())[:32]
            yield site, key, f"/tv-listings/stations/{route}/{day}"


def fetch(root, site, key, path, cap, start):
    body = root / f"{site}-{key}.body"
    archive = site == "epg.iptvx.one"
    command = ["curl", "--disable", "--http1.1", "--no-progress-meter",
               "--max-filesize", str(cap), "--connect-timeout", "8",
               "--max-time", "45" if archive or site == "programacion.tcc.com.uy" else "22",
               "--proto", "=https", "--silent", "--show-error", "--output", str(body),
               "--write-out", "%{http_code}", "--user-agent", GUIDE_USER_AGENT]
    if not archive:
        command += ["--compressed"]
    if site == "airtelxstream.in":
        command += ["--referer", "https://www.airtelxstream.in/"]
    if site == "dstv.com":
        command += ["--header", "Accept: application/json"]
    if site == "rthk.hk":
        command += ["--cookie", "lang=en"]
    if site == "zee5.com":
        command += ["--referer", "https://www.zee5.com/"]
    result = subprocess.run(command + ["https://" + HOSTS[site] + path], capture_output=True)
    size = body.stat().st_size if body.exists() else 0
    code = int(result.stdout) if re.fullmatch(rb"\d{3}", result.stdout) else 0
    entry = {"site": site, "key": key, "bytes": size, "status": code, "curlCode": result.returncode,
             "retrievedUTC": datetime.now(UTC).isoformat()}
    if site == "tvpassport.com":
        entry["guideDate"] = start.date().isoformat()
    if code == 200 and result.returncode == 0 and 0 < size <= cap:
        if archive:
            with body.open("rb") as stream:
                is_gzip = stream.read(2) == b"\x1f\x8b"
            if is_gzip:
                entry.update(parseable=True, digest=file_digest(body))
        else:
            data = body.read_bytes()
            try:
                if site == "tvpassport.com":
                    valid = bool(list(tvpassport_groups(data, key, entry["guideDate"])))
                elif site in ("programtv.onet.pl", "tvireland.ie"):
                    valid = bool(data)
                else:
                    document = json.loads(data)
                    valid = site != "airtelxstream.in" or isinstance(document["programGuide"].get(key), list)
                    if site == "starhubtvplus.com":
                        page = document["page"]
                        requested = int(path.rsplit("page=", 1)[-1])
                        valid = valid and page["current"] == requested and isinstance(page["total"], int)
                        if valid and requested < min(page["total"], MAX_STARHUB_PAGES):
                            entry["nextPage"] = requested + 1
                if valid:
                    entry.update(parseable=True, digest=digest(data))
            except (KeyError, ValueError, TypeError, AttributeError):
                pass
    if not entry.get("parseable"):
        body.unlink(missing_ok=True)
    return entry


def next_starhub_request(receipt, path):
    page = receipt.get("nextPage")
    batch = re.fullmatch(r"(batch-\d+)(?:-page-(\d+))?", receipt["key"])
    if receipt["site"] != "starhubtvplus.com" or not receipt.get("parseable") or not batch:
        return None
    current = int(batch[2] or 1)
    if page != current + 1 or page > MAX_STARHUB_PAGES or not path.endswith(f"&page={current}"):
        return None
    return receipt["site"], f"{batch[1]}-page-{page}", path.rsplit("=", 1)[0] + f"={page}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream", type=Path, required=True)
    parser.add_argument("--targets-json", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--reference-utc", required=True)
    single_profiles = {"airtel-single": "airtelxstream.in", "tvpassport-single": "tvpassport.com",
                       "gigatv-single": "gigatv.3bbtv.co.th", "onet-single": "programtv.onet.pl",
                       "tvireland-single": "tvireland.ie", "maxstream-single": "maxstream.tv",
                       "rtm-single": "rtmklik.rtm.gov.my"}
    parser.add_argument("--profile", choices=("initial-batch", "regional-batch", "shared-guide", *single_profiles),
                        default="initial-batch")
    parser.add_argument("--plan-only", action="store_true")
    args = parser.parse_args()
    start = date(args.reference_utc).astimezone(UTC)
    targets = set(read_json(args.targets_json, 256 * 1024))
    if not 0 < len(targets) <= 1_000 or not all(isinstance(key, str) and PUBLIC_ID.fullmatch(key) for key in targets):
        raise ValueError("invalid public Channel+Feed targets")
    candidates = list(pinned_candidates(args.upstream, targets))
    if args.profile == "regional-batch":
        requests = list(regional_plan(start, candidates))
    elif args.profile == "shared-guide":
        requests = list(shared_guide_plan(start, candidates))
    elif args.profile in single_profiles:
        requests = list(single_guide_plan(start, candidates, single_profiles[args.profile]))[:MAX_REQUESTS]
    else:
        requests = list(plan(start, candidates))
    if args.plan_only:
        print(json.dumps({"planned": len(requests), "bySite": dict(Counter(site for site, _, _ in requests))}))
        return
    root = args.output_dir
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    plan_path = root / "plan.json"
    plan_digest = digest(json.dumps([start.isoformat(), requests]).encode())
    receipts_path = root / "receipts.json"
    if plan_path.exists():
        if read_json(plan_path, 4096) != plan_digest:
            raise ValueError("receipt directory already belongs to another collection plan")
    elif receipts_path.exists():
        raise ValueError("receipt directory does not have a collection plan")
    else:
        plan_path.write_text(json.dumps(plan_digest))
    receipts = read_json(receipts_path, 256 * 1024) if receipts_path.exists() else []
    completed = {(r["site"], r["key"]): r for r in receipts}
    stopped = {r["site"] for r in receipts if r["status"] in (401, 403, 429, 503)}
    used = sum(r["bytes"] for r in receipts)
    pending = deque(requests)
    while pending:
        site, key, path = pending.popleft()
        cap = {"freeview.co.uk": 3 * 1024**2, "airtelxstream.in": 1024**2,
               "tvpassport.com": 512 * 1024, "gigatv.3bbtv.co.th": 512 * 1024,
               "programtv.onet.pl": 512 * 1024, "tvireland.ie": 512 * 1024,
               "maxstream.tv": 512 * 1024,
               "rtmklik.rtm.gov.my": 512 * 1024,
               "dstv.com": 8 * 1024**2, "horizon.tv": 8 * 1024**2,
               "epg.iptvx.one": MAX_IPTVX_COMPRESSED_BYTES}.get(site, MAX_PART_BYTES)
        if len(receipts) >= MAX_REQUESTS:
            break
        if site in stopped or used + cap > MAX_TOTAL_BYTES:
            continue
        if (site, key) in completed:
            if next_request := next_starhub_request(completed[site, key], path):
                pending.appendleft(next_request)
            continue
        before = time.monotonic()
        receipt = fetch(root, site, key, path, cap, start)
        receipts.append(receipt)
        if next_request := next_starhub_request(receipt, path):
            pending.appendleft(next_request)
        used += receipt["bytes"]
        if receipt["status"] in (401, 403, 429, 503) or receipt["bytes"] > cap:
            stopped.add(site)
        temporary = receipts_path.with_suffix(".tmp")
        temporary.write_text(json.dumps(receipts))
        temporary.replace(receipts_path)
        delay = 5 if site == "programtv.onet.pl" else 1
        time.sleep(max(0, delay - (time.monotonic() - before)))
    print(json.dumps({"attempts": len(receipts), "bytes": used,
                      "parsed": sum(bool(r.get("parseable")) for r in receipts)}))


if __name__ == "__main__":
    os.umask(0o077)
    main()
