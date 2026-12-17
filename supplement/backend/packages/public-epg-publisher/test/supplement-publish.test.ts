import { grabberStageXML } from "../src/grabber-stage.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PUBLIC_EPG_CURRENT_KEY, PUBLIC_EPG_PREFIX, PUBLIC_EPG_PUBLISHER_STATE_KEY,
  publicSourceLocalXMLTVChannelID, type PublicProgrammeChannel, type PublicEpgSupplementManifest } from "@vocaltv/public-epg-contract";
import { runSupplementPublisher, loadSupplementCurrent, validateSupplementGraph } from "../src/supplement-publish.js";
import { SupplementPublicEPGObjectStore, ExpandedPublicEPGObjectStore } from "../src/namespace-store.js";
import { MemoryObjectStore } from "./fixtures.js";
import { PUBLISHER_RUN_LIMITS, runPublisher } from "../src/publish.js";
import { getVerifiedJSON, putImmutable, jsonBytes } from "../src/encoding.js";
import { readRoutedDirectory, writeRoutedDirectory, programmeRecords, programmeNameRecords } from "../src/index-builder.js";
import { publicEpgGrabberSources } from "../src/sources.js";
import { RETENTION_LIMITS, runRetention } from "../src/retention.js";
import { LocalObjectStore } from "../src/local-store.js";

const now = Date.parse("2026-10-01T12:00:00Z");
function input(title = "News <next>") {
  const stage = {
    schemaVersion: 1, collectionStatus: "success", candidateTotal: 1, processedCount: 1,
    upstreamRepository: "iptv-org/epg", upstreamCommit: "3feb97ea3c6b1d5e8eaee468e55ff29392c74269",
    rows: [{ schemaVersion: 1, sourceID: "iptv-org:grabber:pluto.tv", sourceSite: "pluto.tv", site: "pluto.tv", siteID: "fixture-news",
      externalIdentity: { provider: "iptv-org", channelID: "news", feedID: "en" }, xmltvChannelID: "news@en",
      sourceRevision: "a".repeat(64), displayNames: ["News & Events"], collectedAtUTC: "2026-10-01T11:59:00Z",
      windowStartUTC: "2026-10-01T00:00:00Z", windowEndUTC: "2026-10-02T00:00:00Z",
      programmeIntervals: [{ title, language: "en", startMilliseconds: Date.parse("2026-10-01T23:30:00Z"),
        endMilliseconds: Date.parse("2026-10-02T01:00:00Z") }] }]
  };
  return { stageBytes: jsonBytes(stage), rosterBytes: jsonBytes({ upstreamRepository: stage.upstreamRepository,
    upstreamCommit: stage.upstreamCommit, candidates: stage.rows }), now: () => new Date(now), leaseClock: () => now };
}
const physical = (key: string) => key.replace("public-epg/v1/", "public-epg/v3/");
const metadata = { contentType: "application/json" as const, cacheControl: "no-store" };

test("bulk acceptance rejects a nonlocal publisher before reading stage or store", async () => {
  await assert.rejects(runSupplementPublisher({
    ...input(),
    store: new SupplementPublicEPGObjectStore(new MemoryObjectStore()),
    stageBytes: new Uint8Array(),
    localBulkAcceptance: true
  }), /bulk_acceptance_requires_local_store/u);
});
const sourceLocalMarkets = [
  { market: "us", channelPath: "sites/pluto.tv/pluto.tv_us.channels.xml", blankRowsScanned: 221 },
  { market: "ca", channelPath: "sites/pluto.tv/pluto.tv_ca.channels.xml", blankRowsScanned: 187 },
  { market: "uk", channelPath: "sites/pluto.tv/pluto.tv_uk.channels.xml", blankRowsScanned: 102 },
  { market: "dk", channelPath: "sites/pluto.tv/pluto.tv_dk.channels.xml", blankRowsScanned: 210 },
  { market: "no", channelPath: "sites/pluto.tv/pluto.tv_no.channels.xml", blankRowsScanned: 167 },
  { market: "se", channelPath: "sites/pluto.tv/pluto.tv_se.channels.xml", blankRowsScanned: 181 },
  { market: "es", channelPath: "sites/pluto.tv/pluto.tv_es.channels.xml", blankRowsScanned: 104 },
  { market: "it", channelPath: "sites/pluto.tv/pluto.tv_it.channels.xml", blankRowsScanned: 81 }
] as const;

function sourceLocalCandidates() {
  let routeIndex = 1;
  return sourceLocalMarkets.flatMap(({ market, channelPath, blankRowsScanned }) =>
    Array.from({ length: blankRowsScanned }, () => {
      const identity = { provider: "pluto.tv", market, siteID: (routeIndex++).toString(16).padStart(24, "0") } as const;
      return {
        sourceID: "iptv-org:grabber:pluto.tv", sourcePriority: 19, site: "pluto.tv", channelPath,
        siteID: identity.siteID, xmltvChannelID: publicSourceLocalXMLTVChannelID(identity), upstreamXMLTVID: "",
        sourceLocalIdentity: identity, languageCodes: [], categoryIDs: []
      };
    }));
}

function sourceLocalStageRow(candidate: ReturnType<typeof sourceLocalCandidates>[number], index: number) {
  return {
    schemaVersion: 1, sourceID: candidate.sourceID, sourceSite: "pluto.tv", site: "pluto.tv", siteID: candidate.siteID,
    sourceLocalIdentity: candidate.sourceLocalIdentity, xmltvChannelID: candidate.xmltvChannelID,
    sourceRevision: (index + 1).toString(16).padStart(64, "0"), displayNames: [`Local Probe ${index + 1}`],
    collectedAtUTC: "2026-10-01T11:59:00Z", windowStartUTC: "2026-10-01T00:00:00Z", windowEndUTC: "2026-10-02T00:00:00Z",
    languageCodes: [], categoryIDs: [], responseIdentityMatched: true, requestCount: 1,
    responseStatusCodes: [200], decodedResponseBytes: 128, unknownFailedResponseBytesUpperBound: 0,
    programmeIntervals: [{ title: `Local Probe Programme ${index + 1}`, language: "",
      startMilliseconds: Date.parse("2026-10-01T11:00:00Z"), endMilliseconds: Date.parse("2026-10-01T12:00:00Z") }]
  };
}

function sourceLocalAudit() {
  const sourceLocalCandidatesAvailable = sourceLocalMarkets.reduce((count, market) => count + market.blankRowsScanned, 0);
  return {
    generatorVersion: 2, policy: "all-valid-blank-xmltv-id-rows-from-eight-pinned-pluto-market-files",
    maxCandidates: 1536,
    markets: sourceLocalMarkets.map(({ market, channelPath, blankRowsScanned }) => ({ market, channelPath,
      blankRowsScanned, invalidSiteIDRows: 0, sourceLocalCandidatesAvailable: blankRowsScanned,
      selectedCandidates: blankRowsScanned, omittedCandidates: 0 })),
    blankRowsScanned: sourceLocalCandidatesAvailable, invalidSiteIDRows: 0,
    sourceLocalCandidatesAvailable, selectedCandidates: sourceLocalCandidatesAvailable, omittedCandidates: 0,
    categories: "unclassified; no public category relation is declared for blank rows"
  };
}

function sourceLocalProbeInput() {
  const canonicalInput = input();
  const candidates = sourceLocalCandidates();
  const candidate = candidates[0]!;
  const key = candidate.xmltvChannelID;
  const stage = {
    schemaVersion: 1, collectionStatus: "success", candidateTotal: 1, processedCount: 1,
    upstreamRepository: "iptv-org/epg", upstreamCommit: "3feb97ea3c6b1d5e8eaee468e55ff29392c74269",
    scope: { kind: "source-local-probe", xmltvChannelID: key },
    rows: [sourceLocalStageRow(candidate, 0)]
  };
  const roster = {
    upstreamRepository: "iptv-org/epg", upstreamCommit: "3feb97ea3c6b1d5e8eaee468e55ff29392c74269",
    candidates: JSON.parse(new TextDecoder().decode(canonicalInput.rosterBytes)).candidates,
    sourceLocalCandidates: candidates,
    sourceLocalAudit: sourceLocalAudit()
  };
  return { key, stageBytes: jsonBytes(stage), rosterBytes: jsonBytes(roster), now: () => new Date(now), leaseClock: () => now };
}

function fullSourceLocalInput() {
  const canonicalInput = input();
  const canonicalStage = JSON.parse(new TextDecoder().decode(canonicalInput.stageBytes));
  const canonicalRoster = JSON.parse(new TextDecoder().decode(canonicalInput.rosterBytes));
  const localCandidates = sourceLocalCandidates();
  return {
    stageBytes: jsonBytes({ ...canonicalStage, candidateTotal: 1 + localCandidates.length,
      processedCount: 1 + localCandidates.length,
      rows: [...canonicalStage.rows, ...localCandidates.map((candidate, index) => sourceLocalStageRow(candidate, index))] }),
    rosterBytes: jsonBytes({ ...canonicalRoster, sourceLocalCandidates: localCandidates, sourceLocalAudit: sourceLocalAudit() }),
    now: () => new Date(now), leaseClock: () => now
  };
}

test("supplement publication isolates v3 and unchanged input performs zero immutable PUTs", async () => {
  const raw = new MemoryObjectStore();
  const base = new TextEncoder().encode("legacy-base-pointer"), v2 = new TextEncoder().encode("legacy-expanded-pointer");
  await raw.put(PUBLIC_EPG_CURRENT_KEY, base, metadata);
  await raw.put("public-epg/v2/current.json", v2, metadata);
  const store = new SupplementPublicEPGObjectStore(raw);
  const first = await runSupplementPublisher({ store, ...input() });
  assert.equal(first.published, true);
  assert.equal(first.sourceCount, publicEpgGrabberSources.length);
  assert.equal(first.exactIdentities, 1);
  assert.equal(first.upstreamRequests, 0);
  assert.equal(first.baseSourceRefreshes, 0);
  assert.equal(first.maintenanceCompleted, true);
  assert.equal(first.cleanupCompleted, true);
  const current = (await loadSupplementCurrent(store))!;
  const channels = await validateSupplementGraph(store, current.manifest, PUBLISHER_RUN_LIMITS);
  assert.equal(channels.length, 1);
  assert.equal(channels[0]!.days.length, 2);
  const before = raw.puts.length, pointer = await store.get(PUBLIC_EPG_CURRENT_KEY);
  const second = await runSupplementPublisher({ store, ...input() });
  assert.equal(second.published, false);
  assert.equal(second.parsedSources, 0);
  assert.equal(second.reusedSources, 1);
  assert.equal(second.stagedObjects, 0);
  assert.deepEqual(await store.get(PUBLIC_EPG_CURRENT_KEY), pointer);
  assert.equal(raw.puts.slice(before).filter((key) => /\/(objects|manifests|source-names)\//u.test(key)).length, 0);
  assert.deepEqual(await raw.get(PUBLIC_EPG_CURRENT_KEY), base);
  assert.deepEqual(await raw.get("public-epg/v2/current.json"), v2);
});

test("supplement namespace and legacy v2 source registry reject cross-version writes", async () => {
  for (const store of [new MemoryObjectStore(), new ExpandedPublicEPGObjectStore(new MemoryObjectStore())]) {
    await assert.rejects(runSupplementPublisher({ store, ...input() }), /supplement_requires_isolated_namespace/u);
  }
  const raw = new MemoryObjectStore(), v2 = new ExpandedPublicEPGObjectStore(raw);
  await assert.rejects(runPublisher({ store: v2, grabberXML: new Map([["iptv-org:grabber:sky.co.nz", new Uint8Array([1])]]) }),
    /grabber_source_invalid/u);
  assert.equal(raw.puts.length, 0);
});

test("source-local probe publication option requires an explicitly local store marker", async () => {
  const raw = new MemoryObjectStore(), store = new SupplementPublicEPGObjectStore(raw);
  await assert.rejects(runSupplementPublisher({ store, ...input(),
    sourceLocalProbeCandidateKey: publicSourceLocalXMLTVChannelID({ provider: "pluto.tv", market: "us", siteID: "a".repeat(24) })
  }), /supplement_source_local_probe_requires_local_store/u);
  assert.equal(raw.puts.length, 0);
});

test("source-local cache assembly cannot publish through a remote or unmarked store", async () => {
  const raw = new MemoryObjectStore(), store = new SupplementPublicEPGObjectStore(raw);
  await assert.rejects(runSupplementPublisher({ store, ...input(), sourceLocalCacheAssembly: true }),
    /supplement_source_local_cache_assembly_requires_local_store/u);
  assert.equal(raw.puts.length, 0);
});

test("supplement CLI rejects a probe key without local store before opening the stage or R2", () => {
  const packageRoot = process.cwd();
  const cli = join(packageRoot, "../../node_modules/.bin/tsx");
  const result = spawnSync(cli, [resolve(packageRoot, "src/run-supplement.ts"),
    "--stage-file", "/tmp/no-source-local-stage.json", "--source-local-probe-candidate-key",
    publicSourceLocalXMLTVChannelID({ provider: "pluto.tv", market: "us", siteID: "b".repeat(24) })
  ], { cwd: packageRoot, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /supplement_source_local_probe_requires_local_store/u);
});

test("supplement CLI rejects a cache assembly without local store before opening the stage or R2", () => {
  const packageRoot = process.cwd();
  const cli = join(packageRoot, "../../node_modules/.bin/tsx");
  const result = spawnSync(cli, [resolve(packageRoot, "src/run-supplement.ts"),
    "--stage-file", "/tmp/no-source-local-cache-assembly-stage.json", "--source-local-cache-assembly"
  ], { cwd: packageRoot, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /supplement_source_local_cache_assembly_requires_local_store/u);
});

test("local v3 source-local publication writes programmes without identity or name postings", async () => {
  const probe = sourceLocalProbeInput();
  const root = await mkdtemp(join(tmpdir(), "public-epg-source-local-"));
  try {
    const store = new SupplementPublicEPGObjectStore(new LocalObjectStore(root));
    const result = await runSupplementPublisher({ store, ...probe, sourceLocalProbeCandidateKey: probe.key });
    assert.equal(result.published, true);
    assert.equal(result.exactIdentities, 0);
    assert.equal(result.sourceProgrammeChannels, 1);
    const current = (await loadSupplementCurrent(store))!;
    const channels = await validateSupplementGraph(store, current.manifest, PUBLISHER_RUN_LIMITS);
    assert.equal(channels.length, 1);
    assert.equal(channels[0]!.xmltvChannelID, probe.key);
    assert.equal(channels[0]!.externalIdentity, undefined);
    assert.deepEqual(await readRoutedDirectory(store, current.manifest.identityRoot, "identity"), []);
    assert.deepEqual(await readRoutedDirectory(store, current.manifest.programmeNameRoot, "programme-names"), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("full-roster v5 publication retains canonical and source-local programme rows separately", async () => {
  const root = await mkdtemp(join(tmpdir(), "public-epg-mixed-roster-"));
  try {
    const store = new SupplementPublicEPGObjectStore(new LocalObjectStore(root), "v5");
    const result = await runSupplementPublisher({ store, ...fullSourceLocalInput() });
    assert.equal(result.published, true);
    assert.equal(result.exactIdentities, 1);
    assert.equal(result.sourceProgrammeChannels, 1254);
    const current = (await loadSupplementCurrent(store))!;
    const channels = await validateSupplementGraph(store, current.manifest, PUBLISHER_RUN_LIMITS);
    assert.equal(channels.filter((channel) => channel.externalIdentity === undefined).length, 1253);
    assert.equal(channels.find((channel) => channel.externalIdentity)?.xmltvChannelID, "news@en");
    const identities = await readRoutedDirectory(store, current.manifest.identityRoot, "identity");
    assert.equal(identities.length, 1);
    const names = await readRoutedDirectory<{ term: string; candidates: Array<{ xmltvChannelID: string }> }>(
      store, current.manifest.programmeNameRoot, "programme-names");
    assert.deepEqual(names.map(({ value }) => value.term), ["news & events"]);
    assert.deepEqual(names[0]!.value.candidates.map((candidate) => candidate.xmltvChannelID), ["news@en"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extended remote v4 retains other markets without touching the released v3 pointer", async () => {
  const raw = new MemoryObjectStore();
  const v3 = new SupplementPublicEPGObjectStore(raw);
  const existing = await runSupplementPublisher({ store: v3, ...input() });
  const snapshot = await v3.get(PUBLIC_EPG_CURRENT_KEY);
  const expanded = fullSourceLocalInput();
  await assert.rejects(runSupplementPublisher({ store: v3, ...expanded }), /grabber_stage_invalid/u);
  assert.deepEqual(await v3.get(PUBLIC_EPG_CURRENT_KEY), snapshot);

  const v4 = new SupplementPublicEPGObjectStore(raw, "v4");
  const result = await runSupplementPublisher({ store: v4, ...expanded });
  const current = (await loadSupplementCurrent(v4))!;
  assert.equal(result.namespace, "v4");
  assert.equal(result.sourceProgrammeChannels, 1173);
  assert.equal(current.pointer.revision, result.revision);
  assert.ok(current.manifest.validUntil);
  const legacyRows = await validateSupplementGraph(v4, current.manifest, PUBLISHER_RUN_LIMITS);
  assert.ok(legacyRows.every(row => !row.xmltvChannelID.startsWith("source-local:pluto.tv:it:")));
  const v4Pointer = await v4.get(PUBLIC_EPG_CURRENT_KEY);
  const v5 = new SupplementPublicEPGObjectStore(raw, "v5");
  const fixtureNow = expanded.now().getTime(), from = Math.floor(fixtureNow / 3_600_000) * 3_600_000;
  const rakutenStageBytes = jsonBytes({ schemaVersion: 1, provider: "rakuten.tv", market: "it",
    collectedAt: fixtureNow, from, until: from + 86_400_000, editions: [{
      id: "bbc-series-it", title: "Same display title", programmes: [{
        start: fixtureNow - 60_000, end: fixtureNow + 60_000, title: "Rakuten edition", description: "", artwork: null
      }]
    }] });
  await assert.rejects(runSupplementPublisher({ store: v4, ...expanded, rakutenStageBytes }), /rakuten_stage_requires_v5/u);
  const plutoItalyStageBytes = jsonBytes({ schemaVersion: 1, provider: "pluto.tv", market: "it",
    collectedAt: fixtureNow, from, until: from + 86_400_000,
    editions: sourceLocalCandidates().filter(row => row.sourceLocalIdentity.market === "it").map(row => ({
      id: row.siteID, title: "Pluto provider edition", programmes: [{
        start: fixtureNow - 60_000, end: fixtureNow + 60_000, title: "Pluto edition", description: "", artwork: null
      }]
    })) });
  await runSupplementPublisher({ store: v5, ...expanded, rakutenStageBytes, plutoItalyStageBytes });
  const expandedPublication = (await loadSupplementCurrent(v5))!;
  const editionRows = await validateSupplementGraph(v5, expandedPublication.manifest, PUBLISHER_RUN_LIMITS);
  assert.equal(editionRows.filter(row => row.xmltvChannelID.startsWith("source-local:pluto.tv:it:")).length, 81);
  const rakuten = editionRows.find(row => row.xmltvChannelID === "source-local:rakuten.tv:it:bbc-series-it");
  assert.equal(rakuten?.sourceID, "iptv-org:grabber:rakuten.tv");
  assert.equal(rakuten?.externalIdentity, undefined);
  assert.deepEqual(await v4.get(PUBLIC_EPG_CURRENT_KEY), v4Pointer);
  assert.notEqual(result.revision, existing.revision);
  assert.deepEqual(await v3.get(PUBLIC_EPG_CURRENT_KEY), snapshot);
});

test("supplement upload and prior graph corruption failures preserve the current pointer", async () => {
  for (const failure of ["upload", "corrupt"] as const) {
    const raw = new MemoryObjectStore(), store = new SupplementPublicEPGObjectStore(raw);
    await runSupplementPublisher({ store, ...input() });
    const pointer = await store.get(PUBLIC_EPG_CURRENT_KEY);
    if (failure === "upload") raw.failPut = (key) => key.endsWith(".xml.gz");
    else {
      const current = (await loadSupplementCurrent(store))!;
      const channels = await validateSupplementGraph(store, current.manifest, PUBLISHER_RUN_LIMITS);
      raw.objects.get(physical(channels[0]!.days[0]!.parts[0]!.key))!.value[0] ^= 1;
    }
    await assert.rejects(runSupplementPublisher({ store, ...input("Changed programme") }),
      failure === "upload" ? /r2_put_failed/u : /supplement_artifact_key_invalid/u);
    assert.deepEqual(await store.get(PUBLIC_EPG_CURRENT_KEY), pointer);
  }
});

async function replaceProgrammeGraph(store: SupplementPublicEPGObjectStore, manifest: PublicEpgSupplementManifest,
  channels: PublicProgrammeChannel[]) {
  return { ...manifest, programmeRoot: await writeRoutedDirectory(store, "programme", programmeRecords(channels)),
    programmeNameRoot: await writeRoutedDirectory(store, "programme-names", programmeNameRecords(channels)) };
}

test("supplement validates all repeated XML descriptors and exact canonical identities", async () => {
  const raw = new MemoryObjectStore(), store = new SupplementPublicEPGObjectStore(raw);
  await runSupplementPublisher({ store, ...input() });
  const current = (await loadSupplementCurrent(store))!;
  const rows = await readRoutedDirectory<PublicProgrammeChannel>(store, current.manifest.programmeRoot, "programme");
  const channels = rows.map(({ value }) => structuredClone(value));
  assert.equal(channels[0]!.days[0]!.parts[0]!.key, channels[0]!.days[1]!.parts[0]!.key);
  channels[0]!.days[1]!.parts[0]!.xmlSha256 = "b".repeat(64);
  const conflict = await replaceProgrammeGraph(store, current.manifest, channels);
  await assert.rejects(validateSupplementGraph(store, conflict, PUBLISHER_RUN_LIMITS), /supplement_xml_descriptor_conflict/u);
  const mismatch = rows.map(({ value }) => structuredClone(value));
  mismatch[0]!.externalIdentity!.channelID = "wrong-channel";
  const wrongIdentity = await replaceProgrammeGraph(store, current.manifest, mismatch);
  await assert.rejects(validateSupplementGraph(store, wrongIdentity, PUBLISHER_RUN_LIMITS), /supplement_programme_graph_invalid/u);
});

test("source-local programme rows remain in programmeRoot without identity or name promotion", async () => {
  const raw = new MemoryObjectStore(), store = new SupplementPublicEPGObjectStore(raw);
  await runSupplementPublisher({ store, ...input() });
  const current = (await loadSupplementCurrent(store))!;
  const rows = await readRoutedDirectory<PublicProgrammeChannel>(store, current.manifest.programmeRoot, "programme");
  const local = structuredClone(rows[0]!.value);
  local.xmltvChannelID = publicSourceLocalXMLTVChannelID({ provider: "pluto.tv", market: "us", siteID: "c".repeat(24) });
  delete local.externalIdentity;
  const programmeRoot = await writeRoutedDirectory(store, "programme", programmeRecords([local]));
  const identityRoot = await writeRoutedDirectory(store, "identity", []);
  const programmeNameRoot = await writeRoutedDirectory(store, "programme-names", programmeNameRecords([]));
  const validLocalGraph = { ...current.manifest, programmeRoot, identityRoot, programmeNameRoot };
  assert.deepEqual(await validateSupplementGraph(store, validLocalGraph, PUBLISHER_RUN_LIMITS), [local]);

  const forgedNameRoot = await writeRoutedDirectory(store, "programme-names", programmeNameRecords([local]));
  await assert.rejects(validateSupplementGraph(store, { ...validLocalGraph, programmeNameRoot: forgedNameRoot }, PUBLISHER_RUN_LIMITS),
    /supplement_name_graph_invalid/u);
  await assert.rejects(validateSupplementGraph(store, { ...validLocalGraph, identityRoot: current.manifest.identityRoot }, PUBLISHER_RUN_LIMITS),
    /supplement_identity_graph_invalid/u);

  const malformed = structuredClone(local);
  malformed.xmltvChannelID = "source-local:pluto.tv:us:not-a-site-id";
  const malformedRoot = await writeRoutedDirectory(store, "programme", programmeRecords([malformed]));
  await assert.rejects(validateSupplementGraph(store, { ...validLocalGraph, programmeRoot: malformedRoot }, PUBLISHER_RUN_LIMITS),
    /supplement_programme_graph_invalid/u);
  const associated = structuredClone(local);
  associated.externalIdentity = { provider: "iptv-org", channelID: "invented", feedID: null };
  const associatedRoot = await writeRoutedDirectory(store, "programme", programmeRecords([associated]));
  await assert.rejects(validateSupplementGraph(store, { ...validLocalGraph, programmeRoot: associatedRoot }, PUBLISHER_RUN_LIMITS),
    /supplement_programme_graph_invalid/u);
});

test("supplement retention pins its graph, clears only old source checkpoints, and rejects base mode", async () => {
  const raw = new MemoryObjectStore(), store = new SupplementPublicEPGObjectStore(raw);
  await runSupplementPublisher({ store, ...input() });
  const current = (await loadSupplementCurrent(store))!;
  const prefix = PUBLIC_EPG_PREFIX + `publisher/staging/sources/${"a".repeat(64)}/${"b".repeat(64)}/`;
  const expired = prefix + "cold.json", fresh = prefix + "c".repeat(64) + ".json", unrelated = prefix + "other.json";
  for (const key of [expired, fresh, unrelated]) {
    await store.put(key, jsonBytes({ fixture: true }), metadata);
    raw.objects.get(physical(key))!.modifiedAt = key === fresh ? now : now - RETENTION_LIMITS.graceMs - 1;
  }
  await assert.rejects(runRetention(store, { pointers: [current.pointer], states: [{}] }, async () => {}, now),
    /retention_manifest_invalid/u);
  assert.ok(await store.get(expired));
  const swept = await runRetention(store, { pointers: [current.pointer], states: [{}] }, async () => {}, now, "supplement");
  assert.equal(swept.deleted, 1);
  assert.equal(await store.get(expired), null);
  assert.ok(await store.get(fresh)); assert.ok(await store.get(unrelated));
  await validateSupplementGraph(store, current.manifest, PUBLISHER_RUN_LIMITS);
});

test("postcommit retention failure reports committed publication and retries maintenance next run", async () => {
  const raw = new MemoryObjectStore(), store = new SupplementPublicEPGObjectStore(raw);
  const list = raw.list.bind(raw);
  let fail = true;
  raw.list = async (...args) => {
    if (fail && raw.objects.has(physical(PUBLIC_EPG_CURRENT_KEY))) throw new Error("r2_list_failed");
    return list(...args);
  };
  const first = await runSupplementPublisher({ store, ...input() });
  assert.equal(first.published, true);
  assert.equal(first.maintenanceCompleted, false);
  assert.equal(first.retentionError, "r2_list_failed");
  assert.ok(await loadSupplementCurrent(store));
  const state = JSON.parse(new TextDecoder().decode((await store.get(PUBLIC_EPG_PUBLISHER_STATE_KEY))!));
  assert.equal(state.retentionPending, true);
  assert.equal(state.lastRetentionAt, 0);
  fail = false;
  const second = await runSupplementPublisher({ store, ...input() });
  assert.equal(second.published, false);
  assert.equal(second.maintenanceCompleted, true);
  const completed = JSON.parse(new TextDecoder().decode((await store.get(PUBLIC_EPG_PUBLISHER_STATE_KEY))!));
  assert.equal(completed.retentionPending, false);
  assert.equal(completed.lastRetentionAt, now);
});


test("supplement descendants cannot reference coordination keys despite matching bytes", async () => {
  const raw = new MemoryObjectStore(), store = new SupplementPublicEPGObjectStore(raw);
  await runSupplementPublisher({ store, ...input() });
  const current = (await loadSupplementCurrent(store))!;
  const root = await getVerifiedJSON<{ entries: Array<{ ref: { key: string; compressedBytes: number } }> }>(
    store, current.manifest.programmeRoot, 1024 * 1024);
  const child = root.entries[0]!.ref;
  const bytes = (await store.get(child.key, child.compressedBytes))!;
  child.key = PUBLIC_EPG_PREFIX + "publisher/forged-graph.json.gz";
  await store.put(child.key, bytes, metadata);
  const programmeRoot = await putImmutable(store, "json", jsonBytes(root));
  await assert.rejects(validateSupplementGraph(store, { ...current.manifest, programmeRoot }, PUBLISHER_RUN_LIMITS),
    /supplement_artifact_key_invalid/u);
});


test("supplement ready source status requires reachable programme evidence", async () => {
  const raw = new MemoryObjectStore(), store = new SupplementPublicEPGObjectStore(raw);
  await runSupplementPublisher({ store, ...input() });
  const current = (await loadSupplementCurrent(store))!;
  const manifest = structuredClone(current.manifest);
  const source = manifest.sources.find((row) => row.status === "unavailable")!;
  source.status = "ready"; source.sourceRevision = "a".repeat(64); source.lastGoodAt = new Date(now).toISOString();
  await assert.rejects(validateSupplementGraph(store, manifest, PUBLISHER_RUN_LIMITS), /supplement_source_graph_incomplete/u);
});

test("v4 bounds each shorter receipt independently without altering airing times or v3", async () => {
  const store = new SupplementPublicEPGObjectStore(new MemoryObjectStore(), "v4");
  const expanded = fullSourceLocalInput();
  const stage = JSON.parse(new TextDecoder().decode(expanded.stageBytes));
  const short = stage.rows[0];
  short.windowStartUTC = "2026-09-30T14:00:00Z";
  short.windowEndUTC = "2026-10-01T14:00:00Z";
  const airing = (title: string, hour: number) => ({
    title, language: "en", startMilliseconds: now + hour * 3_600_000,
    endMilliseconds: now + (hour + 1) * 3_600_000
  });
  short.programmeIntervals = [airing("Before", 1), airing("Crossing", 1.5)];
  const bytes = jsonBytes(stage);
  const xml = (independentWindows: boolean) => new TextDecoder().decode(grabberStageXML(
    bytes, expanded.rosterBytes, now, { localBulkAcceptance: true, independentWindows }).get(short.sourceID));
  assert.match(xml(true), /stop="20261001140000 \+0000"><title lang="en">Before/u);
  assert.doesNotMatch(xml(true), /Crossing/u);
  assert.match(xml(false), /Crossing/u);
  await runSupplementPublisher({ store, ...expanded, stageBytes: bytes });
  const current = (await loadSupplementCurrent(store))!;
  assert.equal(current.manifest.validUntil, "2026-10-02T00:00:00.000Z");
  short.programmeIntervals[1].artworkURL = "invalid";
  await assert.rejects(runSupplementPublisher({ store, ...expanded, stageBytes: jsonBytes(stage) }),
    /grabber_programme_invalid/u);
  assert.equal((await loadSupplementCurrent(store))!.pointer.revision, current.pointer.revision);
});

test("a missing v4 source cannot inherit a later receipt from another source", async () => {
  const store = new SupplementPublicEPGObjectStore(new MemoryObjectStore(), "v4");
  await runSupplementPublisher({ store, ...input() });
  const next = input();
  const stage = JSON.parse(new TextDecoder().decode(next.stageBytes));
  const row = stage.rows[0];
  Object.assign(row, { sourceID: "iptv-org:grabber:tvguide.com", sourceSite: "tvguide.com",
    site: "tvguide.com", windowStartUTC: "2026-10-01T11:59:00Z", windowEndUTC: "2026-10-02T11:59:00Z" });
  await runSupplementPublisher({ store, ...next, stageBytes: jsonBytes(stage),
    rosterBytes: jsonBytes({ upstreamRepository: stage.upstreamRepository, upstreamCommit: stage.upstreamCommit,
      candidates: stage.rows }) });
  const { manifest } = (await loadSupplementCurrent(store))!;
  assert.equal(manifest.validUntil, "2026-10-02T11:59:00.000Z");
  assert.equal(manifest.sources.find(source => source.sourceID.endsWith(":pluto.tv"))?.status, "unavailable");
  const channels = await validateSupplementGraph(store, manifest, PUBLISHER_RUN_LIMITS);
  assert.deepEqual(channels.map(channel => channel.sourceID), [row.sourceID]);
});
