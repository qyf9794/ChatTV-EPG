import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { validateRecoveryStage } from "../src/validate-recovery-stage.js";

const roster = JSON.parse(readFileSync(new URL("../../../tools/public-epg-grabber-pilot/legacy-v2-candidates.json", import.meta.url), "utf8")) as {
  upstreamRepository: string;
  upstreamCommit: string;
  candidates: Record<string, unknown>[];
};
const now = Date.parse("2026-11-15T00:30:00Z");
const collectedAtUTC = "2026-11-15T00:10:00Z";
const startUTC = "2026-11-15T00:00:00.000Z";
const endUTC = "2026-11-16T00:00:00.000Z";
const metadataDigest = "c".repeat(64);
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

function fixtures() {
  const candidate = roster.candidates[0]!;
  const identity = structuredClone(candidate.externalIdentity) as Record<string, unknown>;
  const row = {
    schemaVersion: 1,
    sourceID: candidate.sourceID,
    sourceSite: candidate.site,
    site: candidate.site,
    siteID: candidate.siteID,
    externalIdentity: identity,
    xmltvChannelID: candidate.xmltvChannelID,
    sourceRevision: "a".repeat(64),
    displayNames: ["Fixture public channel"],
    collectedAtUTC,
    windowStartUTC: startUTC,
    windowEndUTC: endUTC,
    programmeIntervals: [{
      title: "Fixture programme",
      language: "en",
      startMilliseconds: now + 60_000,
      endMilliseconds: now + 30 * 60_000
    }]
  };
  const stage = {
    schemaVersion: 1,
    stagingOnly: true,
    collectionStatus: "success",
    coverageStatus: "partial",
    candidateTotal: 500,
    processedCount: 500,
    productionManifestWritten: false,
    productionPointerChanged: false,
    upstreamRepository: roster.upstreamRepository,
    upstreamCommit: roster.upstreamCommit,
    metadataDigest,
    targetWindowUTC: { start: startUTC, end: endUTC },
    rows: [row]
  };
  const report = {
    schemaVersion: 1,
    status: "success",
    collectionStatus: "success",
    coverageStatus: "partial",
    mode: "priority",
    stagingOnly: true,
    productionManifestWritten: false,
    productionPointerChanged: false,
    upstreamRepository: roster.upstreamRepository,
    upstreamCommit: roster.upstreamCommit,
    metadataDigest,
    collection: {
      candidateTotal: 500,
      processedCount: 500,
      acceptedChannelFeeds: 1,
      unavailableChannelFeeds: 499,
      queueCompleted: true
    },
    collectedAtUTC,
    targetWindowUTC: { start: startUTC, end: endUTC },
    network: { requestAttempts: 500, decodedResponseBytes: 1024 },
    channels: [{
      sourceID: row.sourceID,
      xmltvChannelID: row.xmltvChannelID,
      sourceRevision: row.sourceRevision,
      externalIdentity: structuredClone(identity),
      programmeCount: 1
    }],
    rejectedOrDeferred: Array.from({ length: 499 }, () => ({ errorCode: "fixture_unavailable" }))
  };
  return { stage, report, row, roster: { ...roster, candidates: roster.candidates }, identity };
}

function validate(value = fixtures(), at = now) {
  return validateRecoveryStage(encode(value.stage), encode(value.report), encode(value.roster), at);
}

test("recovery accepts a fresh partial stage only after exact roster, report and XML validation", () => {
  const result = validate();
  assert.equal(result.candidateTotal, 500);
  assert.equal(result.processedCount, 500);
  assert.equal(result.acceptedRows, 1);
  assert.equal(result.programmeIntervals, 1);
  assert.equal(result.coverageStatus, "partial");
  assert.equal(result.stageAgeMilliseconds, 20 * 60_000);
  assert.equal(result.sourceCount, 1);
  assert.ok(Number.isSafeInteger(result.xmlBytes) && result.xmlBytes > 0);
});

test("recovery rejects mismatched, incomplete, production-written and stale reports", () => {
  const cases = [
    (v: ReturnType<typeof fixtures>) => { v.stage.processedCount = 499; },
    (v: ReturnType<typeof fixtures>) => { v.stage.collectionStatus = "incomplete"; },
    (v: ReturnType<typeof fixtures>) => { v.report.mode = "pilot"; },
    (v: ReturnType<typeof fixtures>) => { v.report.productionPointerChanged = true; },
    (v: ReturnType<typeof fixtures>) => { v.report.metadataDigest = "d".repeat(64); },
    (v: ReturnType<typeof fixtures>) => { v.report.collection.acceptedChannelFeeds = 2; },
    (v: ReturnType<typeof fixtures>) => { v.report.collection.queueCompleted = false; },
    (v: ReturnType<typeof fixtures>) => { v.report.channels[0]!.sourceRevision = "b".repeat(64); },
    (v: ReturnType<typeof fixtures>) => { v.stage.rows[0]!.siteID = "unapproved-site"; },
    (v: ReturnType<typeof fixtures>) => { v.stage.targetWindowUTC.end = "2026-11-15T12:00:00Z"; },
    (v: ReturnType<typeof fixtures>) => { v.report.network.decodedResponseBytes = 128 * 1024 * 1024 + 1; }
  ];
  for (const mutate of cases) {
    const value = fixtures(); mutate(value);
    assert.throws(() => validate(value), /(?:recovery_|grabber_)/u);
  }
  const stale = fixtures();
  stale.report.collectedAtUTC = "2026-11-13T00:00:00Z";
  assert.throws(() => validate(stale), /recovery_report_stale/u);
});

test("recovery rejects a report and stage with different exact channel/feed membership", () => {
  const value = fixtures();
  value.report.channels[0]!.xmltvChannelID = "other-channel@feed";
  assert.throws(() => validate(value), /recovery_report_identity_mismatch/u);
});


test("historical v2 recovery keeps its exact original 500-candidate roster", () => {
  const bytes = readFileSync(new URL("../../../tools/public-epg-grabber-pilot/legacy-v2-candidates.json", import.meta.url));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), "6475841143e7e294556154ef66ba6c2043ee664e5772eda5aa53a20998ffc17b");
  assert.equal(roster.candidates.length, 500);
  assert.deepEqual([...new Set(roster.candidates.map((row) => row.sourceID))].sort(),
    ["iptv-org:grabber:pluto.tv", "iptv-org:grabber:tv.cctv.com"]);
});
