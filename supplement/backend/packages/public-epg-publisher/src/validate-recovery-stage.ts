import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { grabberStageXML } from "./grabber-stage.js";

const UPSTREAM_REPOSITORY = "iptv-org/epg";
const UPSTREAM_COMMIT = "3feb97ea3c6b1d5e8eaee468e55ff29392c74269";
const DAY_MS = 86_400_000;
const MAX_REPORT_BYTES = 4 * 1024 * 1024;
const MAX_NETWORK_REQUESTS = 620;
const MAX_DECODED_RESPONSE_BYTES = 128 * 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function fail(code: string): never { throw new Error(code); }
function parseRecord(bytes: Uint8Array, code: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (record(value)) return value;
  } catch { /* use the stable error below */ }
  return fail(code);
}
function stableIdentity(row: Record<string, unknown>): string {
  if (typeof row.sourceID !== "string" || typeof row.xmltvChannelID !== "string") fail("recovery_identity_invalid");
  return `${row.sourceID}\u001f${row.xmltvChannelID}`;
}
function sameWindow(a: unknown, b: unknown): boolean {
  return record(a) && record(b) && a.start === b.start && a.end === b.end;
}

export function validateRecoveryStage(stageBytes: Uint8Array, reportBytes: Uint8Array, rosterBytes: Uint8Array,
  now = Date.now()) {
  if (reportBytes.byteLength > MAX_REPORT_BYTES) fail("recovery_report_size_invalid");
  const stage = parseRecord(stageBytes, "recovery_stage_json_invalid");
  const report = parseRecord(reportBytes, "recovery_report_json_invalid");
  const collection = report.collection;
  const network = report.network;
  const acceptedChannelFeeds = record(collection) ? collection.acceptedChannelFeeds : null;
  const unavailableChannelFeeds = record(collection) ? collection.unavailableChannelFeeds : null;
  if (!record(collection) || !record(network)
    || stage.schemaVersion !== 1 || report.schemaVersion !== 1
    || stage.collectionStatus !== "success" || report.collectionStatus !== "success" || report.status !== "success"
    || stage.coverageStatus !== report.coverageStatus || !["partial", "complete"].includes(String(stage.coverageStatus))
    || stage.stagingOnly !== true || report.stagingOnly !== true
    || stage.productionManifestWritten !== false || report.productionManifestWritten !== false
    || report.productionPointerChanged !== false
    || report.mode !== "priority" || report.upstreamRepository !== UPSTREAM_REPOSITORY
    || stage.upstreamRepository !== UPSTREAM_REPOSITORY
    || report.upstreamCommit !== UPSTREAM_COMMIT || stage.upstreamCommit !== UPSTREAM_COMMIT
    || report.metadataDigest !== stage.metadataDigest
    || collection.queueCompleted !== true
    || collection.candidateTotal !== 500 || collection.processedCount !== 500
    || stage.candidateTotal !== 500 || stage.processedCount !== 500
    || typeof acceptedChannelFeeds !== "number" || !Number.isSafeInteger(acceptedChannelFeeds)
    || acceptedChannelFeeds < 1 || acceptedChannelFeeds > 500
    || !Array.isArray(stage.rows) || stage.rows.length !== acceptedChannelFeeds
    || !Array.isArray(report.channels) || report.channels.length !== stage.rows.length
    || !Array.isArray(report.rejectedOrDeferred)
    || typeof unavailableChannelFeeds !== "number" || !Number.isSafeInteger(unavailableChannelFeeds)
    || unavailableChannelFeeds + acceptedChannelFeeds !== 500
    || report.rejectedOrDeferred.length !== unavailableChannelFeeds
    || !sameWindow(stage.targetWindowUTC, report.targetWindowUTC)) fail("recovery_stage_report_mismatch");

  const requestAttempts = network.requestAttempts;
  const decodedBytes = network.decodedResponseBytes;
  if (typeof requestAttempts !== "number" || !Number.isSafeInteger(requestAttempts)
    || requestAttempts < 0 || requestAttempts > MAX_NETWORK_REQUESTS
    || typeof decodedBytes !== "number" || !Number.isSafeInteger(decodedBytes)
    || decodedBytes < 0 || decodedBytes > MAX_DECODED_RESPONSE_BYTES) {
    fail("recovery_stage_network_budget_invalid");
  }
  const reportCollectedAt = typeof report.collectedAtUTC === "string" ? Date.parse(report.collectedAtUTC) : NaN;
  if (!Number.isFinite(reportCollectedAt) || reportCollectedAt > now + 60_000 || now - reportCollectedAt > 36 * 60 * 60_000) {
    fail("recovery_report_stale");
  }

  const channelRows = new Map<string, Record<string, unknown>>();
  for (const channel of report.channels) {
    if (!record(channel)) fail("recovery_report_channel_invalid");
    const key = stableIdentity(channel);
    if (channelRows.has(key)) fail("recovery_report_identity_duplicate");
    channelRows.set(key, channel);
  }
  const seen = new Set<string>();
  let programmeIntervals = 0;
  for (const row of stage.rows) {
    if (!record(row) || !Array.isArray(row.programmeIntervals)) fail("recovery_stage_row_invalid");
    const key = stableIdentity(row);
    if (seen.has(key)) fail("recovery_stage_identity_duplicate");
    seen.add(key);
    const channel = channelRows.get(key);
    if (!channel || channel.sourceRevision !== row.sourceRevision
      || channel.programmeCount !== row.programmeIntervals.length
      || !record(channel.externalIdentity) || !record(row.externalIdentity)
      || channel.externalIdentity.provider !== row.externalIdentity.provider
      || channel.externalIdentity.channelID !== row.externalIdentity.channelID
      || channel.externalIdentity.feedID !== row.externalIdentity.feedID) fail("recovery_report_identity_mismatch");
    programmeIntervals += row.programmeIntervals.length;
  }
  if (seen.size !== channelRows.size) fail("recovery_report_identity_mismatch");
  const start = Date.parse(String((stage.targetWindowUTC as Record<string, unknown>).start ?? ""));
  const end = Date.parse(String((stage.targetWindowUTC as Record<string, unknown>).end ?? ""));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start !== DAY_MS || end <= now) {
    fail("recovery_stage_window_invalid");
  }

  // This shared publisher parser enforces freshness, exact roster tuple, row
  // identity and programme-window bounds before any R2 credentials are present.
  const xml = grabberStageXML(stageBytes, rosterBytes, now);
  if (xml.size === 0) fail("recovery_stage_has_no_sources");
  const xmlBytes = [...xml.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);
  return {
    candidateTotal: 500,
    processedCount: 500,
    acceptedRows: stage.rows.length,
    programmeIntervals,
    coverageStatus: stage.coverageStatus,
    stageAgeMilliseconds: now - reportCollectedAt,
    sourceCount: xml.size,
    xmlBytes
  };
}

function requiredPath(name: string): string {
  const value = process.env[name];
  if (!value) fail("recovery_validation_arguments_invalid");
  return value;
}

function main() {
  const stageFile = requiredPath("STAGE_FILE");
  const reportFile = requiredPath("REPORT_FILE");
  // Historical v2 recovery remains pinned to its original two-site 500 roster.
  const rosterFile = new URL("../../../tools/public-epg-grabber-pilot/legacy-v2-candidates.json", import.meta.url);
  if (statSync(stageFile).size > 16 * 1024 * 1024 || statSync(reportFile).size > MAX_REPORT_BYTES
    || statSync(rosterFile).size > 2 * 1024 * 1024) fail("recovery_validation_input_size_invalid");
  const summary = validateRecoveryStage(readFileSync(stageFile), readFileSync(reportFile), readFileSync(rosterFile));
  process.stdout.write(JSON.stringify({ stageValidated: true, ...summary }) + "\n");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main(); }
  catch (error) {
    const reason = error instanceof Error && /^[a-z0-9_:-]{1,80}$/iu.test(error.message)
      ? error.message : "recovery_stage_validation_failed";
    process.stderr.write(JSON.stringify({ stageValidated: false, error: reason }) + "\n");
    process.exitCode = 1;
  }
}
