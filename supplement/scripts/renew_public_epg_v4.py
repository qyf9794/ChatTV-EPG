#!/usr/bin/env python3
"""Renew a fixed public roster; never accepts user catalogues or subscription URLs."""
import argparse
from collections import Counter, deque
from copy import deepcopy
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import subprocess
import time
from urllib.parse import urlencode
from zoneinfo import ZoneInfo
from xml.etree import ElementTree

import collect_local_epg_bulk_receipts as collector
from assemble_local_epg_bulk_stage import (
    BASE_XMLTV_MAPS, PIN, UTC, base_xmltv_evidence, bounded_description, date, digest, interval_records, iso,
    read_json, rows_from_receipts, safe_programme_artwork_url, staged_artwork_type,
    valid_staged_programme_artwork,
)

ROOT = Path(__file__).resolve().parents[1]
PRESETS = ROOT / "backend/tools/public-epg-grabber-pilot"
EXTENSION_SHA256 = "bc0133dda6740ea496f929ce78b204bc012a03d7dac5f374993da9246fdc4bfe"
VERIFIED_ROSTER_SHA256 = "153ceb794c2ac0f02d6979061de6a842ed8d3fe9de49dc1aecf4fff994e2934d"
EXTENSION_SOURCE_IDS = frozenset("iptv-org:grabber:" + site for site in (
    "airtelxstream.in", "dstv.com", "epg.iptvx.one", "freeview.co.uk", "gigatv.3bbtv.co.th", "horizon.tv",
    "maxstream.tv", "orangetv.orange.es", "programacion.tcc.com.uy", "programtv.onet.pl", "rthk.hk",
    "rtmklik.rtm.gov.my", "singtel.com", "starhubtvplus.com", "teliatv.ee", "tv.blue.ch", "tv.sfr.fr",
    "tvireland.ie", "tvpassport.com", "virgintvgo.virginmedia.com", "watch.whaletvplus.com", "watchyour.tv",
    "xumo.tv", "zee5.com", "ziggogo.tv",
)) | frozenset(("public-5f12e5943977c123ae609757", "public-68cf04206c85720419d2d391",
                 "public-f052ed19cc993c717cc4e430"))
MAX_REQUESTS = 48
MAX_BYTES = 108 * 1024**2
MAX_SECONDS = 25 * 60
MAX_HOST_REQUESTS = 16
MAX_BATCH_REQUESTS = 36
REUSE_HOURS = 6
SINGLE_SITES = {"airtelxstream.in", "tvpassport.com", "gigatv.3bbtv.co.th", "programtv.onet.pl",
                "tvireland.ie", "maxstream.tv", "rtmklik.rtm.gov.my"}
EXTRA_HOSTS = {
    "ziggogo.tv": "staticqbr-prod-nl.gnp.cloud.ziggogo.tv",
    "teliatv.ee": "api.teliatv.ee",
    "watch.whaletvplus.com": "rlaxx.zeasn.tv",
    "xumo.tv": "valencia-app-mds.xumo.com",
    "i.mjh.nz": "raw.githubusercontent.com",
}
collector.HOSTS.update(EXTRA_HOSTS)


# Match the core collector and publisher on the programme-only handoff.
MAX_HANDOFF_BYTES = 32 * 1024**2
MAX_OTHER_JSON_BYTES = 16 * 1024**2


def encode_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def encode_programme_handoff(value, maximum_bytes, label):
    """Preserve the complete schedule/identity/artwork graph within its byte budget."""
    encoded = encode_json(value)
    original_bytes = len(encoded)
    omitted = 0
    if original_bytes > maximum_bytes:
        projected = deepcopy(value)
        optional = [(len(encode_json({"description": item["description"]})) - 1, item)
                    for row in projected["rows"] for item in row["programmeIntervals"]
                    if isinstance(item.get("description"), str)]
        estimated = original_bytes
        for saving, item in sorted(optional, key=lambda pair: -pair[0]):
            if estimated <= maximum_bytes:
                break
            del item["description"]
            estimated -= saving
            omitted += 1
        encoded = encode_json(projected)
    if len(encoded) > maximum_bytes:
        raise ValueError(f"renewal_{label}_size_invalid:{len(encoded)}:{maximum_bytes}")
    return encoded, {"bytes": len(encoded), "originalBytes": original_bytes, "descriptionsOmitted": omitted}


def write_json(path, value, programme_label=None):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    if programme_label:
        encoded, size = encode_programme_handoff(value, MAX_HANDOFF_BYTES, programme_label)
    else:
        encoded, size = encode_json(value), None
    if not programme_label and len(encoded) > MAX_OTHER_JSON_BYTES:
        raise ValueError("renewal_output_size_invalid")
    temporary.write_bytes(encoded)
    temporary.chmod(0o600)
    temporary.replace(path)
    return size


def validate_extension_preset(raw):
    if len(raw) > 1024**2 or digest(raw) != EXTENSION_SHA256:
        raise ValueError("renewal_extension_digest_invalid")
    extra = json.loads(raw)
    if (extra.get("verifiedRosterSHA256") != VERIFIED_ROSTER_SHA256
            or len(extra.get("candidates", [])) != 364
            or {r["sourceID"] for r in extra["candidates"]} != EXTENSION_SOURCE_IDS):
        raise ValueError("renewal_extension_scope_invalid")
    return extra


def fixed_roster(upstream):
    core = read_json(PRESETS / "priority-candidates.json", 2 * 1024**2)
    extra = validate_extension_preset((PRESETS / "expanded-candidates.json").read_bytes())
    actual = subprocess.check_output(["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True).strip()
    if actual != PIN or extra["upstreamCommit"] != PIN or core["upstreamCommit"] != PIN:
        raise ValueError("renewal_upstream_pin_invalid")
    maps, names = {}, {}
    for row in extra["candidates"]:
        path = row["channelPath"]
        if path not in maps:
            raw = subprocess.check_output(["git", "-C", str(upstream), "show", f"{PIN}:{path}"])
            records = list(ElementTree.fromstring(raw).iter("channel"))
            maps[path] = records
        matched = [r for r in maps[path] if r.get("site") == row["site"] and r.get("site_id") == row["siteID"]]
        if not matched or {r.get("xmltv_id") for r in matched} != {row["xmltvChannelID"]}:
            raise ValueError("renewal_exact_map_invalid")
        identity = row["externalIdentity"]
        if row["xmltvChannelID"] != identity["channelID"] + "@" + identity["feedID"]:
            raise ValueError("renewal_exact_identity_invalid")
        names[row["xmltvChannelID"]] = (matched[0].text or "").strip()
    all_keys = [r["xmltvChannelID"] for r in core["candidates"] + core["sourceLocalCandidates"] + extra["candidates"]]
    if len(set(all_keys)) != len(all_keys) or len(all_keys) > 4096:
        raise ValueError("renewal_roster_duplicate")
    roster = {**core, "candidates": core["candidates"] + extra["candidates"],
              "audit": {**core["audit"], "candidateCount": len(core["candidates"]) + len(extra["candidates"])}}
    return core, roster, extra["candidates"], names


def row_matches(row, candidate):
    return all(row.get(key) == candidate.get(key) for key in
               ("sourceID", "site", "siteID", "xmltvChannelID", "externalIdentity", "languageCodes", "categoryIDs"))


def usable_row(row, candidate, now):
    try:
        return (row_matches(row, candidate) and date(row["windowEndUTC"]) > now
                and timedelta(0) <= now - date(row["collectedAtUTC"]) <= timedelta(hours=24)
                and any(p["endMilliseconds"] > now.timestamp() * 1000 for p in row["programmeIntervals"])
                and all(("description" not in p or bounded_description(p["description"]) == p["description"])
                        and valid_staged_programme_artwork(p)
                        and set(p).issubset({"startMilliseconds", "endMilliseconds", "title", "language",
                                             "description", "artworkURL", "artworkType"})
                        for p in row["programmeIntervals"]))
    except (KeyError, TypeError, ValueError):
        return False


def covers_horizon(row, now):
    """Only a fresh actual interval union can suppress an upstream grab."""
    try:
        if not timedelta(0) <= now - date(row["collectedAtUTC"]) < timedelta(hours=REUSE_HOURS):
            return False
        cursor = int(now.timestamp() * 1000)
        end = cursor + REUSE_HOURS * 3_600_000
        if date(row["windowEndUTC"]).timestamp() * 1000 < end:
            return False
        for p in sorted(row["programmeIntervals"], key=lambda p: p["startMilliseconds"]):
            if p["endMilliseconds"] <= cursor:
                continue
            if p["startMilliseconds"] > cursor:
                return False
            cursor = max(cursor, p["endMilliseconds"])
            if cursor >= end:
                return True
        return False
    except (KeyError, TypeError, ValueError):
        return False


def extra_plan(now, candidates):
    yield from collector.plan(now, candidates)
    yield from collector.regional_plan(now, candidates)
    yield from collector.shared_guide_plan(now, candidates, provider_now=now)
    sites = {r["site"] for r in candidates}
    end = now + timedelta(days=1)
    if "ziggogo.tv" in sites:
        cursor = now.replace(hour=(now.hour // 6) * 6, minute=0, second=0, microsecond=0)
        while cursor < end:
            yield "ziggogo.tv", cursor.strftime("%Y%m%d%H"), (
                "/eng/web/epg-service-lite/nl/en/events/segments/" + cursor.strftime("%Y%m%d%H") + "0000")
            cursor += timedelta(hours=6)
    langs = {}
    for row in candidates:
        if row["site"] == "teliatv.ee":
            lang, channel = row["siteID"].split("#")
            langs.setdefault(lang, set()).add(channel)
    for lang, ids in sorted(langs.items()):
        yield "teliatv.ee", lang, f"/dtv-api/3.2/{lang}/epg/guide?" + urlencode({
            "channelIds": ",".join(sorted(ids)), "relations": "programmes",
            "startAt": end.strftime("%Y-%m-%dT%H:%M"), "startAtOp": "lte",
            "endAt": now.strftime("%Y-%m-%dT%H:%M"), "endAtOp": "gt"})
    if "watch.whaletvplus.com" in sites:
        ids = sorted({r["siteID"] for r in candidates if r["site"] == "watch.whaletvplus.com"})
        yield "watch.whaletvplus.com", "bulk", "/livetv/api/device/browser/v1/epg?" + urlencode({
            "channelIds": ",".join(ids), "startTime": int(now.timestamp() * 1000),
            "endTime": int(end.timestamp() * 1000)})
    offsets = sorted({r["siteID"].split("#")[0] for r in candidates if r["site"] == "xumo.tv"})
    for offset in offsets:
        for day in (now, end):
            for slot in range(4):
                yield "xumo.tv", f"{day:%Y%m%d}-{slot}-{offset}", (
                    f"/v2/epg/10006/{day:%Y%m%d}/{slot}.json?f=asset.title&limit=50&offset={offset}")
    paths = {r["siteID"].split("#")[0] for r in candidates if r["sourceID"].startswith("public-")}
    for path in sorted(paths):
        if path not in BASE_XMLTV_MAPS:
            raise ValueError("renewal_base_path_invalid")
        yield "i.mjh.nz", path.replace("/", "-"), f"/matthuisman/i.mjh.nz/master/{path}.xml.gz"
    for site in ("airtelxstream.in", "tvpassport.com", "gigatv.3bbtv.co.th", "programtv.onet.pl",
                 "tvireland.ie", "maxstream.tv", "rtmklik.rtm.gov.my"):
        yield from collector.single_guide_plan(now, candidates, site, provider_now=now)


def ordered_plan(requests, attempts, now=None):
    # Batch first, then oldest attempted path. Paths are fixed public registry data.
    unique = list(dict.fromkeys(requests))
    # A previously attempted calendar path can otherwise fall behind all
    # tomorrow-only paths. Prioritize the two current Blue batches only for
    # missing coverage. The fetch loop still enforces cooldowns and all caps.
    today = now.strftime("%Y%m%d-") if now is not None else None

    def rank(request):
        site, key, _ = request
        current_blue = site == "tv.blue.ch" and today is not None and key.startswith(today)
        return (site in SINGLE_SITES, not current_blue,
                attempts.get(request_key(request), {}).get("at", ""), site, key)

    return sorted(unique, key=rank)


ORANGE_SITE = "orangetv.orange.es"
NAUTICAL_ID = "NauticalChannel.it@SD"


def nautical(candidate):
    return (candidate["site"] == ORANGE_SITE and candidate["siteID"] == "11128"
            and candidate["xmltvChannelID"] == NAUTICAL_ID)


def request_due(previous, now):
    if previous.get("failures") == 0 and previous.get("day") != now.date().isoformat():
        return True
    return not previous.get("until") or date(previous["until"]) <= now


def renewal_plan(now, missing, attempts):
    plan = ordered_plan(extra_plan(now, missing), attempts, now)
    if not any(nautical(c) for c in missing):
        return plan
    # Orange files cover eight hours of Madrid civil time. Yesterday's
    # prefetch can rank today's live file behind a never-seen future date.
    # Permute only eligible Orange positions, keeping every other slot fixed.
    local = now.astimezone(ZoneInfo("Europe/Madrid"))
    current = f"{local:%Y%m%d}-{1 + local.hour // 8}"
    positions = [i for i, r in enumerate(plan) if r[0] == ORANGE_SITE
                 and request_due(attempts.get(request_key(r), {}), now)]
    ranked = sorted((plan[i] for i in positions), key=lambda r: (r[1] < current, r[1]))
    for index, request in zip(positions, ranked):
        plan[index] = request
    return plan


def extend_nautical(prior, incoming):
    """Append only adjoining whole broadcasts, retaining the older receipt fence."""
    count = prior["requestCount"] + incoming["requestCount"]
    if count > 8:
        return prior
    end = int(date(prior["windowEndUTC"]).timestamp() * 1000)
    cursor = max(p["endMilliseconds"] for p in prior["programmeIntervals"])
    tail = []
    for item in incoming["programmeIntervals"]:
        if item["endMilliseconds"] <= cursor:
            continue
        if item["startMilliseconds"] != cursor or item["endMilliseconds"] > end:
            break
        tail.append(item)
        cursor = item["endMilliseconds"]
    if not tail or len(tail) + len(prior["programmeIntervals"]) > 200:
        return prior
    return {**prior, "programmeIntervals": prior["programmeIntervals"] + tail,
            "requestCount": count, "responseStatusCodes": [200] * count,
            "decodedResponseBytes": prior["decodedResponseBytes"] + incoming["decodedResponseBytes"],
            "sourceRevision": digest((prior["sourceRevision"] + "\n" + incoming["sourceRevision"]).encode())}


def airing_now(row, now):
    instant = now.timestamp() * 1000
    return any(p["startMilliseconds"] <= instant < p["endMilliseconds"] for p in row["programmeIntervals"])



def request_key(request):
    return digest(json.dumps(request).encode())


def generic_fetch(root, request, cap, headers=()):
    site, key, path = request
    body = root / f"{site}-{key}.body"
    args = ["curl", "--disable", "--proto", "=https", "--silent", "--show-error",
            "--connect-timeout", "8", "--max-time", "30", "--max-filesize", str(cap),
            "--output", str(body), "--write-out", "%{http_code}"]
    for header in headers:
        args += ["--header", header]
    result = subprocess.run(args + ["https://" + collector.HOSTS[site] + path], capture_output=True)
    size = body.stat().st_size if body.exists() else 0
    status = int(result.stdout) if result.stdout.isdigit() else 0
    receipt = {"site": site, "key": key, "bytes": size, "status": status,
               "curlCode": result.returncode, "retrievedUTC": iso(datetime.now(UTC))}
    if result.returncode == 0 and status == 200 and 0 < size <= cap:
        raw = body.read_bytes()
        try:
            valid = raw.startswith(b"\x1f\x8b") if site == "i.mjh.nz" else isinstance(json.loads(raw), dict)
            if valid:
                receipt.update(parseable=True, digest=digest(raw))
        except ValueError:
            pass
    if not receipt.get("parseable"):
        body.unlink(missing_ok=True)
    return receipt


def public_session_request(upstream):
    raw = subprocess.check_output(["git", "-C", str(upstream), "show",
        f"{PIN}:sites/watch.whaletvplus.com/watch.whaletvplus.com.config.js"], text=True)
    match = re.search(r"const apiToken = '([A-Za-z0-9]{1,128})'", raw)
    if not match:
        raise ValueError("renewal_public_session_config_invalid")
    return ("watch.whaletvplus.com", "session", "/livetv/api/v1/auth/access?" +
            urlencode({"uuid": "1", "apiToken": match[1], "langCode": "en"}))


def make_row(candidate, name, intervals, parts, now):
    row = {k: v for k, v in candidate.items() if k not in ("channelPath", "sourcePriority")}
    language = candidate["languageCodes"][0]
    source_site = candidate["site"]
    single = source_site in {"tvpassport.com", "gigatv.3bbtv.co.th", "programtv.onet.pl", "tvireland.ie",
                             "maxstream.tv", "rtmklik.rtm.gov.my", "airtelxstream.in"}
    programme_intervals = []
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
        programme_intervals.append(interval)
    row.update(schemaVersion=1, sourceSite=source_site, displayNames=[name], displayNameLanguages=[language],
               priorityPools=[], windowStartUTC=iso(now), windowEndUTC=iso(now + timedelta(days=1)),
               collectedAtUTC=iso(max(date(p["retrievedUTC"]) for p in parts.values())),
               programmeIntervals=programme_intervals,
               requestCount=len(parts), decodedResponseBytes=sum(p["bytes"] for p in parts.values()),
               unknownFailedResponseBytesUpperBound=0, responseStatusCodes=[200] * len(parts),
               sourceRevision=digest("\n".join(sorted(p["digest"] for p in parts.values())).encode()),
               responseAttribution="single-public-guide" if single else "shared-bulk")
    return row


def project_released_v3(stage, core):
    allowed = {r["xmltvChannelID"] for r in core["candidates"]}
    allowed.update(r["xmltvChannelID"] for r in
                   [c for c in core["sourceLocalCandidates"] if c["sourceLocalIdentity"]["market"] == "us"][:16])
    deferred = [k for k in stage.get("deferredCandidateKeys", []) if k in allowed]
    result = {**stage, "rows": [r for r in stage["rows"] if r["xmltvChannelID"] in allowed],
              "candidateTotal": len(allowed), "processedCount": len(allowed) - len(deferred),
              "collectionStatus": "budgeted" if deferred else "success"}
    result.pop("deferredCount", None)
    result.pop("deferredCandidateKeys", None)
    if deferred:
        result.update(deferredCount=len(deferred), deferredCandidateKeys=deferred)
    return result


def defer_expiring(stage, cutoff):
    retired = {r["xmltvChannelID"] for r in stage["rows"] if date(r["windowEndUTC"]) <= cutoff}
    if retired:
        pending = sorted(retired.union(stage.get("deferredCandidateKeys", [])))
        stage = {**stage, "rows": [r for r in stage["rows"] if r["xmltvChannelID"] not in retired],
                 "deferredCandidateKeys": pending, "deferredCount": len(pending),
                 "processedCount": stage["candidateTotal"] - len(pending), "collectionStatus": "budgeted"}
    return stage


def release_v3(core_stage_path, output_dir):
    core = read_json(PRESETS / "priority-candidates.json", 2 * 1024**2)
    stage = read_json(core_stage_path, MAX_HANDOFF_BYTES)
    if (core["upstreamCommit"] != PIN or stage["upstreamCommit"] != PIN
            or stage.get("collectionStatus") not in ("success", "budgeted")):
        raise ValueError("renewal_core_stage_incomplete")
    stage = defer_expiring(stage, datetime.now(UTC) + timedelta(minutes=30))
    return write_json(output_dir / "released-v3-stage.json", project_released_v3(stage, core), "released_stage")


def renew(upstream, core_stage_path, cache_dir, output_dir, now=None, observed_clock=None, cache_only=False, expanded_only=False):
    now = (now or datetime.now(UTC)).replace(microsecond=0)
    observed_clock = observed_clock or (lambda: datetime.now(UTC))
    core, roster, candidates, names = fixed_roster(upstream)
    stage = read_json(core_stage_path, MAX_HANDOFF_BYTES)
    if stage.get("collectionStatus") not in ("success", "budgeted") or stage["upstreamCommit"] != PIN:
        raise ValueError("renewal_core_stage_incomplete")
    cache_path = cache_dir / "extended.json"
    saved = read_json(cache_path, MAX_HANDOFF_BYTES) if cache_path.exists() else {}
    saved_rows = {r["xmltvChannelID"]: r for r in saved.get("rows", [])}
    rows = {r["xmltvChannelID"]: saved_rows[r["xmltvChannelID"]] for r in candidates
            if r["xmltvChannelID"] in saved_rows and usable_row(saved_rows[r["xmltvChannelID"]], r, now)}
    missing = [r for r in candidates if not covers_horizon(rows.get(r["xmltvChannelID"], {}), now)]
    attempts = saved.get("attempts", {})
    if saved.get("schemaVersion") == 1:
        # Version 1 compared new receipts to collection start. Its HTTP-success
        # cooldown can exist without installed rows; retain failure backoff but
        # do not let that discarded evidence suppress the repaired projection.
        attempts = {key: value for key, value in attempts.items() if value.get("failures", 0) > 0}
    host_cooldowns = saved.get("hostCooldowns", {})
    output_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    receipts_dir = output_dir / "receipts"
    receipts_dir.mkdir(mode=0o700, exist_ok=True)
    base_dir = output_dir / "base"
    base_dir.mkdir(mode=0o700, exist_ok=True)
    pending = deque(renewal_plan(now, missing, attempts))
    receipts, tried_sites, stopped, host_counts = [], set(), set(), Counter()
    requests, batch_requests, charged_bytes, response_bytes = 0, 0, 0, 0
    started = time.monotonic()
    token = None
    while not cache_only and pending and requests < MAX_REQUESTS and time.monotonic() - started < MAX_SECONDS:
        request = pending.popleft()
        site, key, path = request
        remaining = MAX_SECONDS - (time.monotonic() - started)
        if remaining < (75 if site == "watch.whaletvplus.com" and token is None else 45):
            break
        if site not in SINGLE_SITES and batch_requests >= MAX_BATCH_REQUESTS:
            continue
        previous = attempts.get(request_key(request), {})
        if (site in stopped or (host_cooldowns.get(site) and date(host_cooldowns[site]) > now)
                or not request_due(previous, now)):
            continue
        cap = {"freeview.co.uk": 3 * 1024**2, "airtelxstream.in": 1024**2,
               "tvpassport.com": 512 * 1024, "gigatv.3bbtv.co.th": 512 * 1024,
               "programtv.onet.pl": 512 * 1024, "tvireland.ie": 512 * 1024,
               "maxstream.tv": 512 * 1024, "rtmklik.rtm.gov.my": 512 * 1024,
               "dstv.com": 8 * 1024**2, "horizon.tv": 8 * 1024**2,
               "epg.iptvx.one": collector.MAX_IPTVX_COMPRESSED_BYTES}.get(site, collector.MAX_PART_BYTES)
        auth_reserve = 64 * 1024 if site == "watch.whaletvplus.com" and token is None else 0
        if charged_bytes + cap + auth_reserve > MAX_BYTES or host_counts[site] >= MAX_HOST_REQUESTS:
            continue
        if site == "watch.whaletvplus.com" and token is None:
            auth = public_session_request(upstream)
            receipt = generic_fetch(receipts_dir, auth, 64 * 1024, (
                "Origin: https://watch.whaletvplus.com", "Referer: https://watch.whaletvplus.com/"))
            requests += 1
            batch_requests += 1
            host_counts[site] += 1
            charged_bytes += receipt["bytes"] if receipt.get("parseable") else 64 * 1024
            response_bytes += receipt["bytes"]
            if receipt.get("parseable"):
                try:
                    token = json.loads((receipts_dir / f"{site}-session.body").read_bytes())["data"]["token"]
                    if not isinstance(token, str) or not 0 < len(token) <= 4096 or "\n" in token or "\r" in token:
                        raise ValueError("invalid_public_session")
                except (KeyError, TypeError, ValueError):
                    token = None
            (receipts_dir / f"{site}-session.body").unlink(missing_ok=True)
            if token is None or requests >= MAX_REQUESTS:
                stopped.add(site)
                host_cooldowns[site] = iso(now + timedelta(hours=6))
                continue
        before = time.monotonic()
        if site == "watch.whaletvplus.com":
            receipt = generic_fetch(receipts_dir, request, cap, ("token: " + token,
                "Origin: https://watch.whaletvplus.com", "Referer: https://watch.whaletvplus.com/"))
        elif site in EXTRA_HOSTS:
            receipt = generic_fetch(receipts_dir, request, cap)
        else:
            receipt = collector.fetch(receipts_dir, site, key, path, cap, now)
        requests += 1
        batch_requests += int(site not in SINGLE_SITES)
        host_counts[site] += 1
        response_bytes += receipt["bytes"]
        charged_bytes += receipt["bytes"] if receipt.get("parseable") else cap
        tried_sites.add(site)
        failures = min(6, previous.get("failures", 0) + 1)
        delay = timedelta(hours=6) if receipt.get("parseable") else timedelta(minutes=min(360, 15 * 2**(failures - 1)))
        attempts[request_key(request)] = {"at": iso(now), "until": iso(now + delay),
                                          "day": now.date().isoformat(),
                                          "failures": 0 if receipt.get("parseable") else failures}
        if site == "i.mjh.nz":
            body = receipts_dir / f"{site}-{key}.body"
            if receipt.get("parseable"):
                body.replace(base_dir / f"{key}.xml.gz")
        else:
            receipts.append(receipt)
        if follow := collector.next_starhub_request(receipt, path):
            pending.appendleft(follow)
        if receipt["status"] in (401, 403, 429, 503):
            stopped.add(site)
            host_cooldowns[site] = iso(now + timedelta(hours=1 if receipt["status"] == 503 else 6))
        time.sleep(max(0, (5 if site == "programtv.onet.pl" else 1) - (time.monotonic() - before)))
    write_json(receipts_dir / "receipts.json", receipts)
    evidence, exact_matches, projection_statuses = rows_from_receipts([receipts_dir], candidates, now, now + timedelta(days=1))
    base_xmltv_evidence(base_dir, candidates, now, now + timedelta(days=1), evidence)
    fresh = set()
    for candidate in candidates:
        # A shared Orange response for a missing member must not replace a
        # sibling that already satisfied the six-hour coverage check.
        if candidate["site"] == ORANGE_SITE and candidate not in missing:
            continue
        intervals, parts = evidence[(candidate["site"], candidate["siteID"])]
        if 0 < len(intervals) <= 200 and 0 < len(parts) <= 8:
            row = make_row(candidate, names[candidate["xmltvChannelID"]], intervals, parts, now)
            # Prefer actual current data; never erase a healthy cached row with a past-only response.
            # Retrieval happens after the frozen window start, potentially many
            # minutes later. Freshness must use the observation clock, while
            # programme clipping keeps the original common target window.
            observed = observed_clock()
            key = candidate["xmltvChannelID"]
            if usable_row(row, candidate, observed):
                # A tomorrow-only response must not displace a verified current
                # airing. Keep its original observation and expiry, still deferred.
                prior = rows.get(key)
                if (prior and usable_row(prior, candidate, observed) and airing_now(prior, observed)
                        and not airing_now(row, observed)):
                    if nautical(candidate):
                        rows[key] = extend_nautical(prior, row)
                    continue
                rows[key] = row
                # A successful HTTP response for a later slot is not evidence
                # of a current Nautical airing. Retain it but report the gap.
                if not nautical(candidate) or airing_now(row, observed):
                    fresh.add(key)
    # Collection and handoff to the publisher take time. Retire receipts
    # near expiry from this projection only, with explicit deferred accounting.
    cutoff = observed_clock() + timedelta(minutes=30)
    stage = defer_expiring(stage, cutoff)
    rows = {key: row for key, row in rows.items() if date(row["windowEndUTC"]) > cutoff}
    fresh.intersection_update(rows)
    deferred = set(stage.get("deferredCandidateKeys", []))
    deferred.update(r["xmltvChannelID"] for r in missing
                    if r["xmltvChannelID"] not in fresh)
    total = len(roster["candidates"]) + len(roster["sourceLocalCandidates"])
    combined = {**stage, "rows": stage["rows"] + list(rows.values()), "candidateTotal": total,
                "processedCount": total - len(deferred), "collectionStatus": "budgeted" if deferred else "success",
                "integrationStatus": "automatic_fixed_public_v4_renewal"}
    combined.pop("deferredCount", None)
    combined.pop("deferredCandidateKeys", None)
    if deferred:
        combined.update(deferredCount=len(deferred), deferredCandidateKeys=sorted(deferred))
    attempts = dict(sorted(attempts.items(), key=lambda item: item[1].get("at", ""), reverse=True)[:2048])
    cache_size = write_json(cache_path, {"schemaVersion": 2, "rows": list(rows.values()), "attempts": attempts,
                            "hostCooldowns": {s: until for s, until in host_cooldowns.items() if date(until) > now}}, "extended_cache")
    combined_size = write_json(output_dir / "stage.json", combined, "expanded_stage")
    write_json(output_dir / "roster.json", roster)
    released_size = None if expanded_only else write_json(output_dir / "released-v3-stage.json", project_released_v3(stage, core), "released_stage")
    summary = {"handoff": {"cache": cache_size, "expanded": combined_size, "released": released_size},
               "candidateTotal": total, "rows": len(combined["rows"]), "extendedRows": len(rows),
               "extendedFreshRows": len(fresh), "extendedSnapshotSkipped": len(candidates) - len(missing),
               "extendedRequestAttempts": requests, "extendedResponseBytes": response_bytes,
               "extendedBudgetChargedBytes": charged_bytes, "deferredCount": len(deferred),
               "extendedExactMatched": dict(exact_matches),
               "extendedProjectionStatuses": {f"{site}:{status}": count for (site, status), count in projection_statuses.items()},
               "extendedReceiptStatuses": {f"{site}:{status}": count for (site, status), count in
                    Counter((r["site"], r["status"]) for r in receipts).items()},
               "m3uRequests": 0, "streamRequests": 0, "bySource": dict(Counter(r["sourceID"] for r in combined["rows"]))}
    write_json(output_dir / "summary.json", summary)
    return summary


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream", type=Path)
    parser.add_argument("--cache-dir", type=Path)
    for arg in ("core-stage", "output-dir"):
        parser.add_argument("--" + arg, type=Path, required=True)
    parser.add_argument("--cache-only", action="store_true")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--expanded-only", action="store_true")
    mode.add_argument("--v3-only", action="store_true")
    args = parser.parse_args()
    if not args.v3_only and (args.upstream is None or args.cache_dir is None):
        parser.error("expanded collection requires --upstream and --cache-dir")
    try:
        if args.v3_only:
            print(json.dumps(release_v3(args.core_stage, args.output_dir)))
        else:
            print(json.dumps(renew(args.upstream, args.core_stage, args.cache_dir, args.output_dir,
                                   cache_only=args.cache_only, expanded_only=args.expanded_only)))
    except Exception:
        raise SystemExit("public_epg_renewal_failed")
