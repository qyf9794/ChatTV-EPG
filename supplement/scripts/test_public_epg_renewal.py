#!/usr/bin/env python3
"""Disposable offline acceptance for fixed-roster automatic EPG collection."""
from datetime import timedelta
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import renew_public_epg_v4 as renewal


NOW = renewal.date("2026-11-18T02:00:00Z")


def candidate(key="one", site_id="1"):
    return {"sourceID": "iptv-org:grabber:watchyour.tv", "sourcePriority": 28,
            "site": "watchyour.tv", "siteID": site_id, "channelPath": "fixed-public-map",
            "xmltvChannelID": key + "@SD", "externalIdentity": {"provider": "iptv-org", "channelID": key, "feedID": "SD"},
            "languageCodes": ["en"], "categoryIDs": []}


def covered_row(c):
    ms = int(NOW.timestamp() * 1000)
    intervals = {(ms - 3600_000, ms + 3600_000, "Current"), (ms + 3600_000, ms + 24 * 3600_000, "Next")}
    return renewal.make_row(c, "Public fixture", intervals,
                            {"bulk": {"digest": "a" * 64, "bytes": 100, "retrievedUTC": renewal.iso(NOW)}}, NOW)


class RenewalTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.core = {"candidates": [], "sourceLocalCandidates": [], "audit": {"candidateCount": 0}}
        self.core_stage = self.root / "core.json"
        renewal.write_json(self.core_stage, {"collectionStatus": "success", "upstreamCommit": renewal.PIN,
                                           "rows": [], "candidateTotal": 0, "processedCount": 0})

    def run_probe(self, candidates, fetch=None, now=NOW, cache_only=False):
        roster = {**self.core, "candidates": candidates}
        with patch.object(renewal, "fixed_roster", return_value=(self.core, roster, candidates,
                          {r["xmltvChannelID"]: "Public fixture" for r in candidates})), \
             patch.object(renewal.collector, "fetch", side_effect=fetch or AssertionError("unexpected request")), \
             patch.object(renewal.time, "sleep"):
            return renewal.renew(self.root, self.core_stage, self.root / "cache", self.root / "out", now,
                                 observed_clock=lambda: now + timedelta(minutes=2), cache_only=cache_only)

    def test_oversize_expanded_output_preserves_airings_artwork_and_input(self):
        row = covered_row(candidate())
        first, second = row["programmeIntervals"]
        first["artworkURL"] = "https://example.com/poster.jpg"
        first["artworkType"] = "poster"
        second["description"] = "short"
        value = {"rows": [row]}
        initial = renewal.encode_json(value)
        first["description"] = '節目🎬" ' * 60
        full = renewal.encode_json(value)
        unchanged, sizes = renewal.encode_programme_handoff(value, len(full), "expanded_stage")
        self.assertEqual((unchanged, sizes["descriptionsOmitted"]), (full, 0))
        with patch.object(renewal, "MAX_HANDOFF_BYTES", len(initial)):
            sizes = renewal.write_json(self.root / "stage.json", value, "expanded_stage")
        self.assertEqual((self.root / "stage.json").read_bytes(), initial)
        self.assertEqual(sizes["descriptionsOmitted"], 1)
        self.assertEqual(renewal.encode_json(value), full)
        with self.assertRaisesRegex(ValueError, "renewal_expanded_stage_size_invalid:[0-9]+:1"):
            renewal.encode_programme_handoff(value, 1, "expanded_stage")

    def test_handoff_defers_short_cache_without_losing_fresh_rows(self):
        old, current = candidate(), candidate("two", "2")
        old_row = covered_row(old)
        old_row["windowEndUTC"] = renewal.iso(NOW + timedelta(minutes=20))
        old_row["windowStartUTC"] = renewal.iso(NOW - timedelta(hours=23, minutes=40))
        renewal.write_json(self.root / "cache/extended.json",
                           {"schemaVersion": 2, "rows": [old_row, covered_row(current)], "attempts": {}})
        self.run_probe([old, current], cache_only=True)
        stage = json.loads((self.root / "out/stage.json").read_bytes())
        self.assertEqual(stage["deferredCandidateKeys"], [old["xmltvChannelID"]])
        self.assertEqual(stage["rows"], [covered_row(current)])

    def test_coverage_requires_actual_fresh_interval_union(self):
        c = candidate()
        r = covered_row(c)
        self.assertTrue(renewal.covers_horizon(r, NOW))
        self.assertFalse(renewal.covers_horizon(r, NOW - timedelta(seconds=1)))
        self.assertFalse(renewal.covers_horizon(r, NOW + timedelta(hours=7)))
        r["programmeIntervals"][1]["startMilliseconds"] += 1
        self.assertFalse(renewal.covers_horizon(r, NOW))

    def test_covered_snapshot_makes_zero_upstream_requests(self):
        c = candidate()
        renewal.write_json(self.root / "cache/extended.json", {"rows": [covered_row(c)], "attempts": {}})
        result = self.run_probe([c])
        self.assertEqual(result["extendedRequestAttempts"], 0)
        self.assertEqual(result["extendedSnapshotSkipped"], 1)
        self.assertEqual(result["extendedRows"], 1)

    def body_fetch(self, channels):
        def fetch(root, site, key, path, cap, start):
            ms = int(NOW.timestamp())
            raw = json.dumps([{"id": c["siteID"], "shows": [
                {"tms": str(ms - 3600), "duration": "120", "name": "Current"},
                {"tms": str(ms + 3600), "duration": "1380", "name": "Next"}]} for c in channels]).encode()
            (root / f"{site}-{key}.body").write_bytes(raw)
            return {"site": site, "key": key, "status": 200, "curlCode": 0, "bytes": len(raw),
                    "parseable": True, "digest": renewal.digest(raw), "retrievedUTC": renewal.iso(NOW)}
        return fetch

    def test_one_batch_fills_two_gaps_then_warm_pass_does_not_grab(self):
        cs = [candidate(), candidate("two", "2")]
        result = self.run_probe(cs, self.body_fetch(cs))
        self.assertEqual(result["extendedRequestAttempts"], 1)
        self.assertEqual(result["extendedFreshRows"], 2)
        second = self.run_probe(cs, now=NOW + timedelta(minutes=1))
        self.assertEqual(second["extendedRequestAttempts"], 0)
        self.assertEqual(second["extendedRows"], 2)

    def test_v4_renewal_stage_and_warm_cache_retain_only_direct_programme_fields(self):
        c = candidate()

        def fetch(root, site, key, path, cap, start):
            ms = int(NOW.timestamp())
            raw = json.dumps([{"id": c["siteID"], "shows": [
                {"tms": str(ms - 3600), "duration": "120", "name": "Movie schedule",
                 "description": "Original film & <synopsis>", "icon": "https://images.example/movie-icon.jpg",
                 "artworkURL": "https://images.example/movie-poster.jpg", "artworkType": "poster",
                 "logo": "https://images.example/channel-logo.jpg"},
                {"tms": str(ms + 3600), "duration": "1380", "name": "News schedule",
                 "synopsis": "Current news synopsis", "icon": "https://images.example/news.jpg?token=private",
                 "logo": "https://images.example/channel-logo.jpg"},
            ]}]).encode()
            (root / f"{site}-{key}.body").write_bytes(raw)
            return {"site": site, "key": key, "status": 200, "curlCode": 0, "bytes": len(raw),
                    "parseable": True, "digest": renewal.digest(raw), "retrievedUTC": renewal.iso(NOW)}

        result = self.run_probe([c], fetch)
        self.assertEqual(result["extendedFreshRows"], 1)
        stage_row = json.loads((self.root / "out/stage.json").read_bytes())["rows"][0]
        movie, news = stage_row["programmeIntervals"]
        self.assertEqual(movie["description"], "Original film & <synopsis>")
        self.assertEqual(movie["artworkURL"], "https://images.example/movie-poster.jpg")
        self.assertEqual(movie["artworkType"], "poster")
        self.assertEqual(news["description"], "Current news synopsis")
        self.assertNotIn("artworkURL", news, "unsafe artwork is omitted and the channel logo is never promoted")

        warm = self.run_probe([c], now=NOW + timedelta(minutes=1), cache_only=True)
        self.assertEqual(warm["extendedRequestAttempts"], 0)
        warm_row = json.loads((self.root / "out/stage.json").read_bytes())["rows"][0]
        self.assertEqual(warm_row["programmeIntervals"], stage_row["programmeIntervals"])

    def test_missing_batch_member_is_deferred_not_falsely_unavailable(self):
        cs = [candidate(), candidate("two", "2")]
        result = self.run_probe(cs, self.body_fetch(cs[:1]))
        self.assertEqual(result["extendedFreshRows"], 1)
        stage = json.loads((self.root / "out/stage.json").read_bytes())
        self.assertEqual(stage["deferredCandidateKeys"], ["two@SD"])
        self.assertEqual(stage["processedCount"], 1)

    def test_cache_only_rebuild_retains_partial_programmes_without_provider_requests(self):
        c = candidate()
        row = covered_row(c)
        row["programmeIntervals"][1]["endMilliseconds"] = int((NOW + timedelta(hours=2)).timestamp() * 1000)
        renewal.write_json(self.root / "cache/extended.json", {"schemaVersion": 2, "rows": [row], "attempts": {}})
        result = self.run_probe([c], cache_only=True)
        self.assertEqual(result["extendedRequestAttempts"], 0)
        self.assertEqual(result["extendedRows"], 1)
        self.assertEqual(result["deferredCount"], 1)
        stage = json.loads((self.root / "out/stage.json").read_bytes())
        self.assertEqual(stage["rows"][0]["collectedAtUTC"], row["collectedAtUTC"])

    def test_new_receipt_after_collection_start_is_not_misclassified_as_future(self):
        c = candidate()
        original = self.body_fetch([c])
        def later(*args):
            receipt = original(*args)
            receipt["retrievedUTC"] = renewal.iso(NOW + timedelta(minutes=1))
            return receipt
        result = self.run_probe([c], later)
        self.assertEqual(result["extendedFreshRows"], 1)
        stage = json.loads((self.root / "out/stage.json").read_bytes())
        self.assertEqual(stage["rows"][0]["collectedAtUTC"], renewal.iso(NOW + timedelta(minutes=1)))
        self.assertEqual(stage["rows"][0]["windowStartUTC"], renewal.iso(NOW))

    def test_failed_source_cools_down_and_keeps_still_valid_rows(self):
        c = candidate()
        row = covered_row(c)
        row["collectedAtUTC"] = renewal.iso(NOW - timedelta(hours=7))
        renewal.write_json(self.root / "cache/extended.json", {"rows": [row], "attempts": {}})
        def failed(root, site, key, path, cap, start):
            return {"site": site, "key": key, "status": 403, "curlCode": 0, "bytes": 0,
                    "retrievedUTC": renewal.iso(NOW)}
        result = self.run_probe([c], failed)
        self.assertEqual(result["extendedRows"], 1)
        self.assertGreater(result["extendedBudgetChargedBytes"], 0)
        second = self.run_probe([c], now=NOW + timedelta(minutes=1))
        self.assertEqual(second["extendedRequestAttempts"], 0)

    def test_changed_identity_and_expired_window_cannot_satisfy_coverage(self):
        c = candidate()
        r = covered_row(c)
        self.assertFalse(renewal.usable_row(r, candidate("other", "2"), NOW))
        r["windowEndUTC"] = renewal.iso(NOW)
        self.assertFalse(renewal.usable_row(r, c, NOW))

    def test_cache_accepts_typed_and_legacy_artwork_but_rejects_unknown_or_orphan_hints(self):
        c = candidate()
        row = covered_row(c)
        programme = row["programmeIntervals"][0]
        programme.update(artworkURL="https://images.example/poster.jpg", artworkType="poster")
        self.assertTrue(renewal.usable_row(row, c, NOW))

        legacy = json.loads(json.dumps(row))
        legacy["programmeIntervals"][0].pop("artworkType")
        self.assertTrue(renewal.usable_row(legacy, c, NOW))

        unknown = json.loads(json.dumps(row))
        unknown["programmeIntervals"][0]["artworkType"] = "thumbnail"
        self.assertFalse(renewal.usable_row(unknown, c, NOW))

        null_type = json.loads(json.dumps(row))
        null_type["programmeIntervals"][0]["artworkType"] = None
        self.assertFalse(renewal.usable_row(null_type, c, NOW))

        unsupported = json.loads(json.dumps(row))
        unsupported["programmeIntervals"][0]["artworkType"] = "image"
        self.assertFalse(renewal.usable_row(unsupported, c, NOW))

        orphan = json.loads(json.dumps(row))
        orphan["programmeIntervals"][0].pop("artworkURL")
        self.assertFalse(renewal.usable_row(orphan, c, NOW))

    def test_first_version_discarded_success_does_not_suppress_repaired_projection(self):
        c = candidate()
        request = next(renewal.extra_plan(NOW, [c]))
        renewal.write_json(self.root / "cache/extended.json", {"schemaVersion": 1, "rows": [],
            "attempts": {renewal.request_key(request): {"at": renewal.iso(NOW), "day": NOW.date().isoformat(),
                "until": renewal.iso(NOW + timedelta(hours=6)), "failures": 0}}})
        result = self.run_probe([c], self.body_fetch([c]))
        self.assertEqual(result["extendedRequestAttempts"], 1)
        self.assertEqual(result["extendedFreshRows"], 1)
        self.assertEqual(json.loads((self.root / "cache/extended.json").read_bytes())["schemaVersion"], 2)

    def orange_candidates(self):
        roster = json.loads((renewal.PRESETS / "expanded-candidates.json").read_bytes())
        return sorted((c for c in roster["candidates"] if c["site"] == renewal.ORANGE_SITE),
                      key=lambda c: c["siteID"])

    def test_nautical_current_and_next_replace_only_due_orange_slots(self):
        candidates = json.loads((renewal.PRESETS / "expanded-candidates.json").read_bytes())["candidates"]
        for instant in ("2026-12-23T11:00:00Z", "2026-12-23T15:05:00Z", "2026-07-10T14:05:00Z"):
            now = renewal.date(instant)
            current = "2" if now.hour == 11 else "3"
            requests = list(renewal.extra_plan(now, candidates))
            active = next(r for r in requests if r[0] == renewal.ORANGE_SITE and
                          r[1] == f"{now:%Y%m%d}-{current}")
            attempts = {renewal.request_key(active): {"at": renewal.iso(now - timedelta(hours=9))}}
            before = renewal.ordered_plan(requests, attempts, now)
            after = renewal.renewal_plan(now, candidates, attempts)
            self.assertCountEqual(before, after)
            self.assertTrue(all(a == b or a[0] == b[0] == renewal.ORANGE_SITE for a, b in zip(before, after)))
            orange = [r for r in after if r[0] == renewal.ORANGE_SITE]
            self.assertNotEqual(next(r for r in before if r[0] == renewal.ORANGE_SITE), active)
            self.assertEqual(orange[0], active)
            self.assertGreater(orange[1][1], active[1])
            attempts[renewal.request_key(active)].update(until=renewal.iso(now + timedelta(hours=1)), failures=1)
            self.assertEqual(renewal.renewal_plan(now, candidates, attempts).index(active), before.index(active))

    def test_nautical_contiguous_extension_keeps_cache_age_and_rejects_gaps(self):
        _, channel = self.orange_candidates()
        old = covered_row(channel)
        new = covered_row(channel)
        old["programmeIntervals"] = old["programmeIntervals"][:1]
        new["programmeIntervals"] = new["programmeIntervals"][1:]
        new["collectedAtUTC"] = renewal.iso(NOW + timedelta(minutes=2))
        result = renewal.extend_nautical(old, new)
        self.assertEqual(result["programmeIntervals"], covered_row(channel)["programmeIntervals"])
        self.assertEqual(result["requestCount"], 2)
        for key in ("windowStartUTC", "windowEndUTC", "collectedAtUTC"):
            self.assertEqual(result[key], old[key])
        new["programmeIntervals"][0]["startMilliseconds"] += 1000
        self.assertIs(renewal.extend_nautical(old, new), old)

    def test_nautical_future_only_receipt_stays_deferred_and_sibling_plan_is_unchanged(self):
        sibling, target = self.orange_candidates()
        plan = list(renewal.extra_plan(NOW, [sibling]))
        attempts = {renewal.request_key(plan[0]): {"at": renewal.iso(NOW)}}
        self.assertEqual(renewal.renewal_plan(NOW, [sibling], attempts),
                         renewal.ordered_plan(plan, attempts, NOW))
        future = int(NOW.timestamp() * 1000) + 12 * 3600_000
        evidence = {(target["site"], target["siteID"]): ({(future, future + 3600_000, "Later")},
                    {"bulk": {"digest": "b" * 64, "bytes": 100, "retrievedUTC": renewal.iso(NOW)}})}
        with patch.object(renewal, "rows_from_receipts", return_value=(evidence, {}, {})):
            result = self.run_probe([target], self.body_fetch([target]))
        self.assertEqual(result["extendedFreshRows"], 0)
        stage = json.loads((self.root / "out/stage.json").read_bytes())
        self.assertEqual(stage["deferredCandidateKeys"], [target["xmltvChannelID"]])
        self.assertEqual(stage["rows"][0]["programmeIntervals"][0]["title"], "Later")

    def test_nautical_refresh_does_not_replace_fresh_fightbox(self):
        sibling, target = self.orange_candidates()
        prior = covered_row(sibling)
        renewal.write_json(self.root / "cache/extended.json", {"schemaVersion": 2, "rows": [prior]})
        def fetch(root, site, key, path, cap, start):
            raw = json.dumps([{"channelExternalId": c["siteID"], "programs": [{
                "startDate": int(start.timestamp() * 1000), "endDate": int(start.timestamp() * 1000) + 3600000,
                "name": "New guide"}]} for c in (sibling, target)]).encode()
            (root / f"{site}-{key}.body").write_bytes(raw)
            return {"site": site, "key": key, "status": 200, "curlCode": 0, "bytes": len(raw),
                    "parseable": True, "digest": renewal.digest(raw), "retrievedUTC": renewal.iso(start)}
        with patch.object(renewal, "MAX_BATCH_REQUESTS", 1):
            result = self.run_probe([sibling, target], fetch)
        self.assertEqual(result["extendedRequestAttempts"], 1)
        rows = {r["siteID"]: r for r in json.loads((self.root / "out/stage.json").read_bytes())["rows"]}
        self.assertEqual(rows["1091"], prior)
        self.assertEqual(rows["11128"]["programmeIntervals"][0]["title"], "New guide")

    def test_blue_current_batches_survive_rotation_and_still_respect_cooldown(self):
        candidates = json.loads((renewal.PRESETS / "expanded-candidates.json").read_bytes())["candidates"]
        plan = list(renewal.extra_plan(NOW, candidates))
        today = [r for r in plan if r[0] == "tv.blue.ch" and r[1].startswith(NOW.strftime("%Y%m%d-"))]
        self.assertEqual(len(today), 2)
        attempts = {renewal.request_key(r): {"at": renewal.iso(NOW)} for r in today}
        self.assertEqual(renewal.ordered_plan(plan, attempts, NOW)[:2], today)
        blue = [c for c in candidates if c["site"] == "tv.blue.ch"]
        renewal.write_json(self.root / "cache/extended.json", {"schemaVersion": 2, "rows": [],
                           "hostCooldowns": {"tv.blue.ch": renewal.iso(NOW + timedelta(hours=1))}})
        self.assertEqual(self.run_probe(blue)["extendedRequestAttempts"], 0)

    def test_future_only_response_keeps_current_cached_airing_deferred(self):
        c = candidate()
        cached = covered_row(c)
        cached["programmeIntervals"] = cached["programmeIntervals"][:1]
        renewal.write_json(self.root / "cache/extended.json", {"schemaVersion": 2, "rows": [cached]})
        future = int(NOW.timestamp() * 1000) + 12 * 3600_000
        evidence = {(c["site"], c["siteID"]): ({(future, future + 3600_000, "Tomorrow")},
                    {"bulk": {"digest": "b" * 64, "bytes": 100, "retrievedUTC": renewal.iso(NOW)}})}
        with patch.object(renewal, "rows_from_receipts", return_value=(evidence, {}, {})):
            result = self.run_probe([c], self.body_fetch([c]))
        self.assertEqual(result["extendedFreshRows"], 0)
        stage = json.loads((self.root / "out/stage.json").read_bytes())
        self.assertEqual(stage["rows"], [cached])
        self.assertEqual(stage["deferredCandidateKeys"], [c["xmltvChannelID"]])

    def test_request_rotation_prefers_unattempted_paths(self):
        requests = [("watchyour.tv", str(i), "/fixed/" + str(i)) for i in range(5)]
        attempted = {renewal.request_key(r): {"at": renewal.iso(NOW)} for r in requests[:2]}
        self.assertEqual(renewal.ordered_plan(requests, attempted)[:3], requests[2:])

    def test_migration_retains_failed_request_and_host_backoff_without_network(self):
        c = candidate()
        other = {**candidate("two", "2"), "site": "tv.sfr.fr", "sourceID": "iptv-org:grabber:tv.sfr.fr"}
        request = next(renewal.extra_plan(NOW, [c]))
        until = renewal.iso(NOW + timedelta(hours=6))
        host_until = renewal.iso(NOW + timedelta(hours=1))
        renewal.write_json(self.root / "cache/extended.json", {"schemaVersion": 1, "rows": [],
            "attempts": {renewal.request_key(request): {"at": renewal.iso(NOW), "until": until, "failures": 3}},
            "hostCooldowns": {"tv.sfr.fr": host_until}})
        result = self.run_probe([c, other])
        self.assertEqual(result["extendedRequestAttempts"], 0)
        saved = json.loads((self.root / "cache/extended.json").read_bytes())
        self.assertEqual(saved["attempts"][renewal.request_key(request)]["until"], until)
        self.assertEqual(saved["attempts"][renewal.request_key(request)]["failures"], 3)
        self.assertEqual(saved["hostCooldowns"]["tv.sfr.fr"], host_until)

    def test_global_and_host_limits_apply_across_batch_paths(self):
        c = candidate()
        requests = [("watchyour.tv", str(i), "/fixed/" + str(i)) for i in range(100)]
        def empty(root, site, key, path, cap, start):
            raw = b"[]"
            (root / f"{site}-{key}.body").write_bytes(raw)
            return {"site": site, "key": key, "status": 200, "curlCode": 0, "bytes": 2,
                    "parseable": True, "digest": renewal.digest(raw), "retrievedUTC": renewal.iso(NOW)}
        with patch.object(renewal, "extra_plan", return_value=requests):
            result = self.run_probe([c], empty)
        self.assertEqual(result["extendedRequestAttempts"], renewal.MAX_HOST_REQUESTS)
        self.assertLessEqual(result["extendedRequestAttempts"], renewal.MAX_REQUESTS)

    def test_v3_projection_cannot_include_foreign_market_or_expanded_sources(self):
        locals_ = [{"xmltvChannelID": f"source-local:pluto.tv:{market}:{i}", "sourceLocalIdentity": {"market": market}}
                   for market in ("us", "ca") for i in range(18)]
        core = {"candidates": [{"xmltvChannelID": "core@SD"}], "sourceLocalCandidates": locals_}
        stage = {"rows": core["candidates"] + locals_ + [{"xmltvChannelID": "extra@SD"}],
                 "deferredCandidateKeys": [locals_[0]["xmltvChannelID"], locals_[-1]["xmltvChannelID"]]}
        result = renewal.project_released_v3(stage, core)
        self.assertEqual(result["candidateTotal"], 17)
        self.assertEqual(result["processedCount"], 16)
        self.assertEqual(len(result["rows"]), 17)
        self.assertEqual(result["deferredCandidateKeys"], [locals_[0]["xmltvChannelID"]])

    def test_fixed_plan_covers_all_previous_extended_provider_types(self):
        extra = json.loads((renewal.PRESETS / "expanded-candidates.json").read_bytes())["candidates"]
        planned = list(renewal.extra_plan(NOW, extra))
        self.assertEqual({r["site"] for r in extra}, {r[0] for r in planned})

    def test_extension_is_bound_to_the_reviewed_complete_public_roster(self):
        raw = (renewal.PRESETS / "expanded-candidates.json").read_bytes()
        extra = renewal.validate_extension_preset(raw)
        self.assertEqual(len(extra["candidates"]), 364)
        self.assertEqual(len({r["sourceID"] for r in extra["candidates"]}), 28)
        extra["candidates"].pop()
        with self.assertRaisesRegex(ValueError, "digest_invalid"):
            renewal.validate_extension_preset(json.dumps(extra).encode())

    def test_released_and_expanded_projection_fail_independently(self):
        output = self.root / "out"
        with patch.object(renewal, "fixed_roster", side_effect=ValueError("broken expanded roster")):
            renewal.release_v3(self.core_stage, output)
        self.assertTrue((output / "released-v3-stage.json").exists())
        with patch.object(renewal, "project_released_v3", side_effect=ValueError("broken v3")), \
             patch.object(renewal, "fixed_roster", return_value=(self.core, self.core, [], {})):
            renewal.renew(self.root, self.core_stage, self.root / "cache", output,
                          cache_only=True, expanded_only=True)
        self.assertTrue((output / "stage.json").exists())

    def test_publish_matrix_invokes_one_writer_and_propagates_its_failure(self):
        workflow = (renewal.ROOT.parent / ".github/workflows/public-epg-supplement-renew.yml").read_text()
        block = workflow.split("      - name: Publish selected snapshot", 1)[1]
        script = block.split("        run: |\n", 1)[1].split("        env:", 1)[0]
        stub = self.root / "pnpm"
        stub.write_text('#!/bin/bash\nprintf "%s\\n" "$@"\nif [[ "$NAMESPACE" == v3 ]]; then exit 17; fi\n')
        stub.chmod(0o755)
        output = self.root / "epg-auto/output"
        output.mkdir(parents=True)
        for name in ("pluto-it.json", "rakuten-it.json"):
            (output / name).touch()
        for version in ("v3", "v4", "v5"):
            result = subprocess.run(["bash", "-e", "-c", script], capture_output=True, text=True,
                                    env={**os.environ, "NAMESPACE": version, "RUNNER_TEMP": str(self.root),
                                         "PATH": str(self.root) + os.pathsep + os.environ["PATH"]})
            self.assertEqual(result.returncode, 17 if version == "v3" else 0)
            self.assertEqual(result.stdout.count("src/run-supplement.ts"), 1)
            self.assertEqual("released-v3-stage.json" in result.stdout, version == "v3")
            self.assertEqual("--extended-v4-roster" in result.stdout, version != "v3")
            for flag in ("--provider-editions-v5", "--pluto-italy-stage-file", "--rakuten-stage-file"):
                self.assertEqual(flag in result.stdout, version == "v5")

    def test_workflow_keeps_collection_secret_free_and_serializes_legacy_collector(self):
        workflow = (renewal.ROOT.parent / ".github/workflows/public-epg-supplement-renew.yml").read_text()
        collect = workflow.split("  collect:", 1)[1].split("  publish:", 1)[0]
        self.assertNotIn("secrets.", collect)
        self.assertIn("group: public-epg-grabber-pilot", workflow)
        self.assertIn("group: public-epg-expanded-${{ matrix.namespace }}", workflow)
        self.assertIn("PUBLIC_EPG_SUPPLEMENT_SCHEDULE_ENABLED", workflow)
        self.assertIn("default: stage-only", workflow)
        publish = workflow.split("  publish:", 1)[1]
        self.assertIn("fail-fast: false", publish)
        self.assertIn("""'["v3","v4","v5"]' || '["v3","v4"]'""", publish)
        self.assertIn("needs.collect.outputs[matrix.namespace]", publish)
        self.assertNotIn("continue-on-error", publish)
        self.assertIn("--expanded-only", collect)
        self.assertIn("--v3-only", collect)
        preflight, writer = publish.split("      - name: Publish selected snapshot", 1)
        self.assertNotIn("secrets.", preflight)
        self.assertIn("prepareSupplementXML(input, namespace, Date.now())", preflight)
        self.assertIn('if (namespace === "v5")', preflight)
        self.assertEqual(writer.count("src/run-supplement.ts"), 1)
        self.assertIn("EPG_PUBLISHER_R2_BUCKET", writer)
        self.assertIn("required_public_edition_airings_missing", preflight)
        self.assertIn('readOptional("pluto-it.json")', preflight)
        self.assertIn('readOptional("rakuten-it.json")', preflight)
        self.assertNotIn("--released-v3", collect)
        self.assertIn("released-v3-stage.json", workflow)
        self.assertIn("fail-on-cache-miss: true", workflow)
        self.assertIn("--rolling-window", workflow)
        self.assertIn("--cache-only", workflow)
        self.assertIn("--seed-cache-file", workflow)

    def test_workflow_core_arguments_preserve_spaces_and_explicit_cache_only(self):
        workflow = (renewal.ROOT.parent / ".github/workflows/public-epg-supplement-renew.yml").read_text()
        step = workflow.split("      - name: Collect bounded core sources once for v3 and v4\n", 1)[1]
        block = step.split("      - name: Grab only fixed-roster extended snapshot gaps", 1)[0]
        commands = "\n".join(line[10:] for line in block.split("        run: |\n", 1)[1].splitlines())
        bin_dir = self.root / "stub bin"
        bin_dir.mkdir()
        capture = self.root / "argv.json"
        stub = bin_dir / "node"
        stub.write_text(f"#!{sys.executable}\nimport json,os,sys\nopen(os.environ['CAPTURE'],'w').write(json.dumps(sys.argv[1:]))\n")
        stub.chmod(0o755)
        runner = self.root / "runner temp"
        latest = runner / "epg-auto/latest/core.json"
        latest.parent.mkdir(parents=True)
        latest.write_text("{}")
        env = {**os.environ, "PATH": str(bin_dir) + os.pathsep + os.environ["PATH"],
               "RUNNER_TEMP": str(runner), "GITHUB_WORKSPACE": str(self.root / "work space"),
               "CACHE_ONLY": "true", "CAPTURE": str(capture)}
        subprocess.run(["bash", "-c", commands], check=True, env=env, capture_output=True)
        argv = json.loads(capture.read_text())
        self.assertEqual(argv[-3:], ["--seed-cache-file", str(latest), "--cache-only"])
        self.assertEqual(argv[argv.index("--upstream-dir") + 1], str(self.root / "work space/.pilot-upstream"))
        latest.unlink()
        env["CACHE_ONLY"] = "false"
        subprocess.run(["bash", "-c", commands], check=True, env=env, capture_output=True)
        argv = json.loads(capture.read_text())
        self.assertNotIn("--seed-cache-file", argv)
        self.assertNotIn("--cache-only", argv)


if __name__ == "__main__":
    unittest.main()
