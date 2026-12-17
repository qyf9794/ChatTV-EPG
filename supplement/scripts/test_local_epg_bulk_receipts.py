#!/usr/bin/env python3
"""Offline tests for programme receipt identity and regional batching."""
import gzip
import io
import json
from pathlib import Path
import tempfile
import unittest

from assemble_local_epg_bulk_stage import (
    BoundedGuideStream, bounded_description, complete_shared_guide_row, date, digest, iptvx_groups, onet_groups,
    programme_interval_rows, programme_metadata_with_priority,
    programme, programme_groups, programme_metadata, tvireland_groups, tvpassport_groups,
)
from collect_local_epg_bulk_receipts import next_starhub_request, regional_plan, shared_guide_plan, single_guide_plan


class BulkReceiptsTest(unittest.TestCase):
    def test_rtm_rejects_a_different_channel_and_uses_the_declared_clock(self):
        site = "rtmklik.rtm.gov.my"
        event = {"dateTimeStart": "2026-11-17T00:12:00", "dateTimeEnd": "2026-11-17T00:30:00",
                 "programTitle": "Guide"}
        body = {"channelId": 5, "timezone": 8, "schedule": [event]}
        self.assertEqual(list(programme_groups(site, "7", body)), [])
        self.assertEqual(list(programme_groups(site, "5", body)), [("5", [event])])
        self.assertEqual(programme(site, event),
                         (date("2026-11-16T16:12:00Z"), date("2026-11-16T16:30:00Z"), "Guide"))

    def test_starhub_continuation_retains_batch_and_requires_a_verified_page(self):
        site = "starhubtvplus.com"
        receipt = {"site": site, "key": "batch-7", "parseable": True, "nextPage": 2}
        route = "/v3.1/epg/schedules?in_channel_id=one%2Ctwo&page=1"
        self.assertEqual(next_starhub_request(receipt, route),
                         (site, "batch-7-page-2", route[:-1] + "2"))
        self.assertIsNone(next_starhub_request({**receipt, "nextPage": 3}, route))
        data = {"page": {"current": 1}, "resources": [{"channel_id": "one"}]}
        self.assertEqual(list(programme_groups(site, "batch-7-page-2", data)), [])

    def test_shared_completion_preserves_exact_existing_intervals_and_window(self):
        def ms(stamp):
            return int(date(stamp).timestamp() * 1000)
        a, b, c = [ms(f"2026-11-16T{hour:02d}:00:00Z") for hour in (1, 2, 3)]
        original = {"startMilliseconds": b, "endMilliseconds": c, "title": "Existing", "language": "en"}
        row = {"programmeIntervals": [original], "languageCodes": ["en"], "windowStartUTC": "2026-11-16T00:00:00Z",
               "windowEndUTC": "2026-11-17T00:00:00Z", "responseAttribution": "shared-bulk",
               "requestCount": 1, "decodedResponseBytes": 10, "responseStatusCodes": [200],
               "sourceRevision": "old", "collectedAtUTC": "2026-11-16T00:00:00Z"}
        receipt = {"day": {"digest": "new", "bytes": 20, "retrievedUTC": "2026-11-16T01:00:00Z"}}
        intervals = {
            (a, b, "New"): {"startMilliseconds": a, "endMilliseconds": b, "title": "New",
                             "artworkURL": "https://images.example/new-poster.jpg", "_artworkType": "poster",
                             "_artworkPriority": 5},
            (b, c, "Conflicting"): {"startMilliseconds": b, "endMilliseconds": c, "title": "Conflicting"},
        }
        self.assertEqual(complete_shared_guide_row(row, intervals, receipt), 1)
        self.assertEqual(row["programmeIntervals"][1], original)
        self.assertEqual(row["programmeIntervals"][0], {
            "startMilliseconds": a, "endMilliseconds": b, "title": "New", "language": "en",
            "artworkURL": "https://images.example/new-poster.jpg", "artworkType": "poster",
        })
        self.assertEqual(row["windowStartUTC"], "2026-11-16T00:00:00Z")
        self.assertEqual(row["requestCount"], 2)

    def test_single_guide_slots_require_station_day_and_an_observed_next_start(self):
        def entry(stamp, name):
            return {"item": {"@type": "BroadcastEvent", "startDate": stamp, "name": name}}
        document = {"@type": "ItemList", "itemListElement": [
            entry("2026-11-17T09:00:00+01:00", "First"), entry("2026-11-17T10:00:00+01:00", "Second"),
        ]}
        key = digest(b"example-123|2026-11-17")[:32]
        raw = ('<link rel="canonical" href="https://programtv.onet.pl/program-tv/example-123?dzien=1">'
               f'<script type="application/ld+json">{json.dumps(document)}</script>').encode()
        [(station, events)] = list(onet_groups(raw, key))
        self.assertEqual(station, "example-123")
        self.assertEqual(events, [(date("2026-11-17T08:00:00Z"), date("2026-11-17T09:00:00Z"), "First")])
        self.assertEqual(list(onet_groups(raw.replace(b"example-123", b"example-456"), key)), [])

        def link(station, tm, name):
            return (f'<a href="https://www.tvireland.ie/tv/listings/programme?cid={station}'
                    f'&amp;tm=2026-11-17+{tm}%3A00%3A00">{name}</a>')
        page = ('<select id="dateselected"><option selected value="2026-11-17">Date</option></select>'
                + link(42, "09", "First") + link(43, "10", "Wrong station") + link(42, "11", "Next")).encode()
        [(station, events)] = list(tvireland_groups(page, digest(b"42/example|2026-11-17")[:32], {"42/example"}))
        self.assertEqual(station, "42/example")
        self.assertEqual(events, [(date("2026-11-17T09:00:00Z"), date("2026-11-17T11:00:00Z"), "First")])

    def test_archive_only_admits_exact_unique_declared_channels_in_window(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "guide.gz"
            slots = "".join(
                f'<programme channel="{channel}" start="20261116001500 +0000" stop="20261116014500 +0000">'
                '<title>Current</title>'
                + ('<desc>Original &amp; exact synopsis</desc><icon src="https://images.example/programme.jpg"/>'
                   if channel == "ok" else '<icon src="https://images.example/poster.jpg?token=private"/>')
                + '</programme>' for channel in ("ok", "duplicate", "undeclared", "unwanted")
            )
            data = ('<tv><channel id="ok"><icon src="https://images.example/channel-logo.jpg"/></channel>'
                    '<channel id="duplicate"/><channel id="duplicate"/>'
                    f'{slots}</tv>')
            path.write_bytes(gzip.compress(data.encode()))
            [(channel, intervals)] = list(iptvx_groups(
                path, {"ok", "duplicate", "undeclared"}, date("2026-11-16T01:00:00Z"), date("2026-11-17T01:00:00Z"),
            ))
            self.assertEqual(channel, "ok")
            self.assertEqual(intervals, [{
                "startMilliseconds": int(date("2026-11-16T00:15:00Z").timestamp() * 1000),
                "endMilliseconds": int(date("2026-11-16T01:45:00Z").timestamp() * 1000),
                "title": "Current", "description": "Original & exact synopsis",
                "artworkURL": "https://images.example/programme.jpg"
            }])
            with self.assertRaisesRegex(ValueError, "decoded public guide"):
                BoundedGuideStream(io.BytesIO(b"<tv/>"), decoded_limit=4).read(256)

    def test_swiss_and_base_xmltv_merges_keep_explicit_poster_over_earlier_still(self):
        start = "20261204010000 +0000"
        stop = "20261204030000 +0000"
        xml = ('<tv><channel id="film@SD"/>'
               f'<programme channel="film@SD" start="{start}" stop="{stop}">'
               '<title>Exact Film</title><image type="still">https://images.example/still.jpg</image>'
               '<image type="poster">https://images.example/poster.jpg</image></programme>'
               f'<programme channel="film@SD" start="{start}" stop="{stop}">'
               '<title>Exact Film</title><image type="still">https://images.example/later-still.jpg</image>'
               '</programme>'
               f'<programme channel="film@SD" start="{start}" stop="{stop}">'
               '<title>Exact Film</title><image type="poster">https://images.example/later-poster.jpg</image>'
               '</programme></tv>').encode()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "guide.xml.gz"
            path.write_bytes(gzip.compress(xml))
            [(channel, intervals)] = list(iptvx_groups(
                path, {"film@SD"}, date("2026-12-04T02:00:00Z"), date("2026-12-04T04:00:00Z")
            ))
        self.assertEqual(channel, "film@SD")
        self.assertEqual(intervals[0]["artworkURL"], "https://images.example/poster.jpg")
        self.assertNotIn("_artworkType", intervals[0])
        self.assertNotIn("_artworkPriority", intervals[0])
        exported = programme_interval_rows({(intervals[0]["startMilliseconds"],
                                             intervals[0]["endMilliseconds"], "Exact Film"): intervals[0]}, "en")
        self.assertEqual(exported[0]["artworkURL"], "https://images.example/poster.jpg")
        self.assertEqual(exported[0]["artworkType"], "poster")
        self.assertNotIn("_artworkPriority", exported[0])

    def test_schedule_metadata_accepts_only_bounded_direct_synopsis_and_safe_programme_images(self):
        description, artwork = programme_metadata({
            "description": "Public synopsis & details", "icon": "https://images.example/programme-icon.jpg",
            "logo": "https://images.example/channel-logo.jpg",
            "ratings": [{"icons": [{"src": "https://images.example/rating.png"}]}],
        })
        self.assertEqual(description, "Public synopsis & details")
        self.assertEqual(artwork, "https://images.example/programme-icon.jpg")
        self.assertEqual(programme_metadata({
            "synopsis": "News synopsis", "icon": "https://images.example/poster.jpg?token=private",
            "logo": "https://images.example/channel-logo.jpg",
        }), ("News synopsis", ""))
        self.assertEqual(programme_metadata_with_priority({
            "artworkURL": "https://images.example/poster.jpg", "artworkType": "poster",
            "icon": "https://images.example/icon.jpg",
        }), ("", "https://images.example/poster.jpg", 5))
        self.assertEqual(programme_metadata({
            "artworkURL": "https://images.example/unknown.jpg", "artworkType": "thumbnail",
        }), ("", ""))
        self.assertEqual(programme_metadata({"artworkType": "poster"}), ("", ""))
        self.assertEqual(len(bounded_description("a" * 1023 + "🎬").encode("utf-16-le")) // 2, 1023)

    def test_assembled_v4_programme_rows_keep_direct_fields_and_drop_unsafe_art(self):
        rows = programme_interval_rows({
            (1000, 2000, "Film"): {
                "startMilliseconds": 1000, "endMilliseconds": 2000, "title": "Film",
                "description": "Feature synopsis", "artworkURL": "https://images.example/film.jpg",
                "artworkType": "poster",
            },
            (2000, 3000, "News"): {
                "startMilliseconds": 2000, "endMilliseconds": 3000, "title": "News",
                "description": "News synopsis", "artworkURL": "https://images.example/news.jpg?token=private",
                "logo": "https://images.example/channel-logo.jpg",
            },
        }, "en")
        self.assertEqual(rows, [
            {"startMilliseconds": 1000, "endMilliseconds": 2000, "title": "Film", "language": "en",
             "description": "Feature synopsis", "artworkURL": "https://images.example/film.jpg",
             "artworkType": "poster"},
            {"startMilliseconds": 2000, "endMilliseconds": 3000, "title": "News", "language": "en",
             "description": "News synopsis"},
        ])

    def test_stage_projection_rejects_unknown_and_orphan_artwork_type_hints(self):
        base = {"startMilliseconds": 1000, "endMilliseconds": 2000, "title": "Film"}
        for item in (
            {**base, "artworkURL": "https://images.example/film.jpg", "artworkType": "thumbnail"},
            {**base, "artworkURL": "https://images.example/film.jpg", "artworkType": None},
            {**base, "artworkType": "poster"},
            {**base, "artworkURL": "https://images.example/film.jpg", "artworkType": "image"},
        ):
            with self.assertRaisesRegex(ValueError, "programme_artwork_type_invalid"):
                programme_interval_rows({(1000, 2000, "Film"): item}, "en")

    def test_rthk_clock_is_bound_to_the_station_local_day_and_epoch(self):
        doc = {"result": [{"type": "tv", "key": "22", "data": (
            '<div class="timetable" id="tabledtt22_20261116"><div class="showWrap" '
            'data-cate-id="programme_22_1794843000"><div class="timeRow">23:30-00:10</div>'
            '<div><span class="showTit" title="Last Show"></span></div></div></div>'
        )}]}
        [(station, events)] = list(programme_groups("rthk.hk", "20261116-en", doc))
        self.assertEqual(station, "22")
        [event] = events
        self.assertEqual(programme("rthk.hk", event),
                         (date("2026-11-16T15:30:00Z"), date("2026-11-16T16:10:00Z"), "Last Show"))
        self.assertEqual(list(programme_groups("rthk.hk", "20261117-en", doc)), [])
        self.assertIsNone(programme("rthk.hk", {**event, "stamp": event["stamp"] + 60}))

    def test_shared_guide_plan_reuses_the_archive_and_groups_provider_ids(self):
        ids = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"]
        rows = [{"site": "epg.iptvx.one"}] * 2 + [{"site": "starhubtvplus.com", "siteID": item} for item in ids]
        requests = list(shared_guide_plan(date("2026-11-16T14:00:00Z"), rows))
        self.assertEqual(len(requests), 2)
        self.assertEqual(requests[0][:2], ("epg.iptvx.one", "archive"))
        self.assertIn(ids[0] + "%2C" + ids[1], requests[1][2])

    def test_station_page_is_bound_to_receipt_path_date_and_timezone(self):
        station, day = "sample-national/42", "2026-11-16"
        part_id = digest(f"{station}|{day}".encode())[:32]
        event = '<div class="list-group-item" data-st="2026-11-16 18:30:00" data-duration="30" data-showname="News"></div>'
        raw = (f'<meta property="og:url" content="https://www.tvpassport.com/tv-listings/stations/{station}/{day}">'
               '<select id="timezone_selector"><option value="America/New_York" selected></option></select>'
               f'{event}<div class="station-listings">{event}</div>').encode()
        [(route, events)] = list(tvpassport_groups(raw, part_id, day))
        self.assertEqual(route, station)
        self.assertEqual(len(events), 1)
        self.assertEqual(programme("tvpassport.com", events[0]), (
            date("2026-11-16T23:30:00Z"), date("2026-11-17T00:00:00Z"), "News",
        ))
        self.assertEqual(list(tvpassport_groups(raw.replace(b"/42/", b"/43/"), part_id, day)), [])
        self.assertEqual(list(tvpassport_groups(raw, part_id, "2026-11-17")), [])
        self.assertEqual(list(tvpassport_groups(raw.replace(b"America/New_York", b"Unknown/Zone"), part_id, day)), [])

    def test_single_channel_payload_does_not_admit_another_channels_event(self):
        doc = {"programGuide": {"123": [{"channelId": "456"}, {"channelId": "123"}]}}
        self.assertEqual(list(programme_groups("airtelxstream.in", "123", doc)), [("123", [{"channelId": "123"}])])
        self.assertEqual(list(programme_groups("airtelxstream.in", "456", doc)), [])

    def test_regional_slots_are_shared_and_use_market_day(self):
        start = date("2026-11-16T22:30:00Z")
        requests = list(regional_plan(start, [
            {"site": "dstv.com"}, {"site": "dstv.com"},
            {"site": "horizon.tv"}, {"site": "horizon.tv"},
        ]))
        self.assertEqual([key for site, key, _ in requests if site == "dstv.com"], [
            "zaf-2026-11-17", "zaf-2026-11-18",
        ])
        self.assertEqual([key for site, key, _ in requests if site == "horizon.tv"], [
            "2026-11-16-4", "2026-11-17-1", "2026-11-17-2", "2026-11-17-3", "2026-11-17-4",
        ])

    def test_single_plan_uses_one_exact_path_and_refuses_traversal(self):
        rows = [
            {"site": "tvpassport.com", "xmltvChannelID": identity, "siteID": path}
            for identity, path in [("a@b", "test/123"), ("a@b", "test/234"), ("c@d", "../bad/345")]
        ]
        plan = list(single_guide_plan(date("2026-11-16T22:30:00Z"), rows, "tvpassport.com"))
        self.assertEqual(plan, [("tvpassport.com", digest(b"test/123|2026-11-16")[:32],
                                "/tv-listings/stations/test/123/2026-11-16")])


if __name__ == "__main__":
    unittest.main()
