import test from "node:test";
import assert from "node:assert/strict";
import { grabberStageXML } from "../src/grabber-stage.js";
import { parseXMLTV } from "../src/xmltv.js";
import { runPublisher, loadCurrent } from "../src/publish.js";
import { ExpandedPublicEPGObjectStore } from "../src/namespace-store.js";
import { MemoryObjectStore, FixedPublicUpstream } from "./fixtures.js";
import { PUBLIC_EPG_CURRENT_KEY, publicSourceLocalXMLTVChannelID } from "@vocaltv/public-epg-contract";
import { sha256 } from "../src/encoding.js";

const now = Date.parse("2026-10-01T12:00:00Z");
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
function stage() {
  return {
    schemaVersion: 1, collectionStatus: "success", candidateTotal: 1, processedCount: 1, upstreamRepository: "iptv-org/epg",
    upstreamCommit: "3feb97ea3c6b1d5e8eaee468e55ff29392c74269",
    rows: [{
      schemaVersion: 1, sourceID: "iptv-org:grabber:pluto.tv", sourceSite: "pluto.tv", site: "pluto.tv", siteID: "fixture-news",
      externalIdentity: { provider: "iptv-org", channelID: "news", feedID: "en" },
      xmltvChannelID: "news@en", sourceRevision: "a".repeat(64), displayNames: ["News & Events"],
      collectedAtUTC: "2026-10-01T11:59:00Z", windowStartUTC: "2026-10-01T00:00:00Z", windowEndUTC: "2026-10-02T00:00:00Z",
      programmeIntervals: [{ title: "News <next>", language: "en",
        startMilliseconds: Date.parse("2026-10-01T23:30:00Z"), endMilliseconds: Date.parse("2026-10-02T01:00:00Z") }]
    }]
  };
}
function roster() {
  const value = stage();
  return { upstreamRepository: value.upstreamRepository, upstreamCommit: value.upstreamCommit,
    candidates: value.rows };
}
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

test("the internal programme JSON publisher accepts 20 MiB and rejects one byte over", () => {
  const payload = Buffer.from(encode(stage()));
  const stageWithLength = (size: number) => {
    const result = Buffer.alloc(size, 32);
    payload.copy(result);
    return result;
  };
  const rosterBytes = encode(roster());
  const limit = 20 * 1024 * 1024;
  assert.deepEqual(grabberStageXML(stageWithLength(limit), rosterBytes, now),
    grabberStageXML(payload, rosterBytes, now));
  assert.throws(() => grabberStageXML(stageWithLength(limit + 1), rosterBytes, now),
    /grabber_stage_size_invalid/u);
});

test("local XMLTV reprojection retains the original source and requires its exact map path", () => {
  const value = stage();
  const projected = {
    ...value.rows[0], sourceID: "public-f052ed19cc993c717cc4e430",
    sourceSite: "i.mjh.nz", site: "i.mjh.nz", siteID: "SamsungTVPlus/us#fixture-news",
    responseAttribution: "shared-bulk", requestCount: 1, responseStatusCodes: [200],
    unknownFailedResponseBytesUpperBound: 0
  };
  const approved = { ...roster(), candidates: [{
    ...projected, channelPath: "sites/i.mjh.nz/i.mjh.nz_samsung.channels.xml"
  }] };
  const input = { ...value, rows: [projected] };
  assert.throws(() => grabberStageXML(encode(input), encode(approved), now), /grabber_row_invalid/u);
  const options = { localBulkAcceptance: true };
  assert.deepEqual([...grabberStageXML(encode(input), encode(approved), now, options).keys()],
    [projected.sourceID]);
  const wrongPath = { ...projected, siteID: "SamsungTVPlus/in#fixture-news" };
  const wrongApproval = { ...approved, candidates: [{ ...approved.candidates[0], siteID: wrongPath.siteID }] };
  assert.throws(() => grabberStageXML(encode({ ...value, rows: [wrongPath] }), encode(wrongApproval), now, options),
    /bulk_stage_proof_invalid/u);
});

test("single-source public guide proof stays local and rejects failures and oversized bodies", () => {
  const value = stage();
  const site = "tvpassport.com";
  const projected = {
    ...value.rows[0], sourceID: `iptv-org:grabber:${site}`, sourceSite: site, site, siteID: "fixture-news/123",
    responseAttribution: "single-public-guide", requestCount: 1, responseStatusCodes: [200],
    decodedResponseBytes: 512, unknownFailedResponseBytesUpperBound: 0
  };
  const approved = encode({ ...roster(), candidates: [{
    ...projected, channelPath: `sites/${site}/${site}.channels.xml`
  }] });
  const input = (row: typeof projected) => encode({ ...value, rows: [row] });
  const options = { localBulkAcceptance: true };
  assert.throws(() => grabberStageXML(input(projected), approved, now), /grabber_row_invalid/u);
  assert.deepEqual([...grabberStageXML(input(projected), approved, now, options).keys()], [projected.sourceID]);
  assert.throws(() => grabberStageXML(input({ ...projected, decodedResponseBytes: 512 * 1024 + 1 }), approved, now, options),
    /bulk_stage_proof_invalid/u);
  assert.throws(() => grabberStageXML(input({ ...projected, responseStatusCodes: [302] }), approved, now, options),
    /bulk_stage_proof_invalid/u);
});

function sourceLocalRoster() {
  const canonical = stage();
  let routeIndex = 0;
  const sourceLocalCandidates = sourceLocalMarkets.flatMap(({ market, channelPath, blankRowsScanned }) =>
    Array.from({ length: blankRowsScanned }, () => {
      const identity = { provider: "pluto.tv", market, siteID: (routeIndex++).toString(16).padStart(24, "0") } as const;
      return {
        sourceID: "iptv-org:grabber:pluto.tv", sourcePriority: 19, site: "pluto.tv", channelPath,
        siteID: identity.siteID, xmltvChannelID: publicSourceLocalXMLTVChannelID(identity), upstreamXMLTVID: "",
        sourceLocalIdentity: identity, languageCodes: [], categoryIDs: []
      };
    }));
  return {
    upstreamRepository: "iptv-org/epg", upstreamCommit: canonical.upstreamCommit,
    candidates: canonical.rows, sourceLocalCandidates,
    sourceLocalAudit: {
      generatorVersion: 2, policy: "all-valid-blank-xmltv-id-rows-from-eight-pinned-pluto-market-files",
      maxCandidates: 1536, markets: sourceLocalMarkets.map(({ market, channelPath, blankRowsScanned }) => ({
        market, channelPath, blankRowsScanned, invalidSiteIDRows: 0,
        sourceLocalCandidatesAvailable: blankRowsScanned, selectedCandidates: blankRowsScanned, omittedCandidates: 0
      })),
      blankRowsScanned: 1253, invalidSiteIDRows: 0, sourceLocalCandidatesAvailable: 1253,
      selectedCandidates: 1253, omittedCandidates: 0,
      categories: "unclassified; no public category relation is declared for blank rows"
    }
  };
}
function sourceLocalProbe(candidate: ReturnType<typeof sourceLocalRoster>["sourceLocalCandidates"][number]) {
  return {
    schemaVersion: 1, collectionStatus: "success", candidateTotal: 1, processedCount: 1,
    upstreamRepository: "iptv-org/epg", upstreamCommit: "3feb97ea3c6b1d5e8eaee468e55ff29392c74269",
    scope: { kind: "source-local-probe", xmltvChannelID: candidate.xmltvChannelID },
    rows: [{
      schemaVersion: 1, sourceID: candidate.sourceID, sourceSite: "pluto.tv", site: "pluto.tv", siteID: candidate.siteID,
      sourceLocalIdentity: candidate.sourceLocalIdentity, xmltvChannelID: candidate.xmltvChannelID,
      sourceRevision: "b".repeat(64), displayNames: ["Probe Channel"], collectedAtUTC: "2026-10-01T11:59:00Z",
      windowStartUTC: "2026-10-01T00:00:00Z", windowEndUTC: "2026-10-02T00:00:00Z",
      languageCodes: [], categoryIDs: [], responseIdentityMatched: true, requestCount: 1,
      responseStatusCodes: [200], decodedResponseBytes: 512, unknownFailedResponseBytesUpperBound: 0,
      programmeIntervals: [{ title: "Probe Programme", language: "", startMilliseconds: Date.parse("2026-10-01T11:00:00Z"),
        endMilliseconds: Date.parse("2026-10-01T12:00:00Z") }]
    }]
  };
}

test("source-local stage probe selects one typed candidate from the complete roster", () => {
  const approved = sourceLocalRoster(), selected = approved.sourceLocalCandidates[0]!;
  const scoped = sourceLocalProbe(selected);
  const xml = grabberStageXML(encode(scoped), encode(approved), now, {
    sourceLocalProbeCandidateKey: selected.xmltvChannelID
  }).get("iptv-org:grabber:pluto.tv")!;
  const channels = parseXMLTV(xml, () => {});
  assert.deepEqual([...channels.keys()], [selected.xmltvChannelID]);
  assert.throws(() => grabberStageXML(encode(scoped), encode(approved), now), /grabber_stage_invalid/u);
  const wrongScope = structuredClone(scoped);
  wrongScope.scope.xmltvChannelID = approved.sourceLocalCandidates[1]!.xmltvChannelID;
  assert.throws(() => grabberStageXML(encode(wrongScope), encode(approved), now, {
    sourceLocalProbeCandidateKey: selected.xmltvChannelID
  }), /grabber_source_local_probe_scope_invalid/u);
});

test("source-local roster pins all eight market paths, counts, and globally unique route IDs", () => {
  const approved = sourceLocalRoster();
  assert.equal(approved.sourceLocalCandidates.length, 1253);
  assert.deepEqual([...new Set(approved.sourceLocalCandidates.map((candidate) => candidate.sourceLocalIdentity.market))],
    sourceLocalMarkets.map(({ market }) => market));
  const selected = approved.sourceLocalCandidates[0]!;
  const scoped = sourceLocalProbe(selected);
  const pathSpoof = structuredClone(approved);
  pathSpoof.sourceLocalCandidates[0]!.channelPath = "sites/pluto.tv/pluto.tv_es.channels.xml";
  assert.throws(() => grabberStageXML(encode(scoped), encode(pathSpoof), now, {
    sourceLocalProbeCandidateKey: selected.xmltvChannelID
  }), /grabber_source_local_roster_invalid/u);
  const duplicateAcrossMarkets = structuredClone(approved);
  const duplicate = duplicateAcrossMarkets.sourceLocalCandidates[221]!;
  duplicate.siteID = selected.siteID;
  duplicate.sourceLocalIdentity = { ...duplicate.sourceLocalIdentity, siteID: selected.siteID };
  duplicate.xmltvChannelID = publicSourceLocalXMLTVChannelID(duplicate.sourceLocalIdentity);
  assert.throws(() => grabberStageXML(encode(scoped), encode(duplicateAcrossMarkets), now, {
    sourceLocalProbeCandidateKey: selected.xmltvChannelID
  }), /grabber_source_local_roster_invalid/u);
  const wrongAudit = structuredClone(approved);
  wrongAudit.sourceLocalAudit.markets[0]!.invalidSiteIDRows = 1;
  assert.throws(() => grabberStageXML(encode(scoped), encode(wrongAudit), now, {
    sourceLocalProbeCandidateKey: selected.xmltvChannelID
  }), /grabber_source_local_roster_invalid/u);
});

test("local cache assembly records every approved key without claiming uncollected rows absent", () => {
  const approved = sourceLocalRoster();
  const baselineRow = stage().rows[0]!;
  const probeRow = sourceLocalProbe(approved.sourceLocalCandidates[0]!).rows[0]!;
  const baselineStageSHA256 = "a".repeat(64);
  const probeStageSHA256 = "b".repeat(64);
  const allCandidates = [...approved.candidates, ...approved.sourceLocalCandidates];
  const candidateDispositions = allCandidates.map((candidate) => {
    if (candidate.xmltvChannelID === baselineRow.xmltvChannelID) {
      return { xmltvChannelID: candidate.xmltvChannelID, outcome: "cached_baseline", evidenceSHA256: baselineStageSHA256 };
    }
    if (candidate.xmltvChannelID === probeRow.xmltvChannelID) {
      return { xmltvChannelID: candidate.xmltvChannelID, outcome: "probe_accepted", evidenceSHA256: probeStageSHA256 };
    }
    return { xmltvChannelID: candidate.xmltvChannelID, outcome: "not_collected" };
  }).sort((a, b) => a.xmltvChannelID.localeCompare(b.xmltvChannelID));
  const composite = {
    schemaVersion: 1, collectionStatus: "cache-assembled", candidateTotal: allCandidates.length,
    processedCount: allCandidates.length, upstreamRepository: "iptv-org/epg",
    upstreamCommit: "3feb97ea3c6b1d5e8eaee468e55ff29392c74269",
    scope: { kind: "source-local-cache-assembly", schemaVersion: 1, pinnedRosterSHA256: sha256(encode(approved)),
      baselineStageSHA256, baselineMaxAgeLimitSeconds: 24 * 60 * 60, candidateDispositions },
    rows: [baselineRow, probeRow]
  };
  const xml = grabberStageXML(encode(composite), encode(approved), now, { sourceLocalCacheAssembly: true })
    .get("iptv-org:grabber:pluto.tv")!;
  assert.deepEqual([...parseXMLTV(xml, () => {}).keys()].sort(), [baselineRow.xmltvChannelID, probeRow.xmltvChannelID].sort());
  assert.throws(() => grabberStageXML(encode(composite), encode(approved), now), /grabber_source_local_cache_assembly_scope_invalid/u);
  const missingDisposition = structuredClone(composite);
  missingDisposition.scope.candidateDispositions.pop();
  assert.throws(() => grabberStageXML(encode(missingDisposition), encode(approved), now, { sourceLocalCacheAssembly: true }),
    /grabber_source_local_cache_assembly_invalid/u);
  const falselyUncollected = structuredClone(composite);
  const probeDisposition = falselyUncollected.scope.candidateDispositions.find((entry) => entry.xmltvChannelID === probeRow.xmltvChannelID)!;
  probeDisposition.outcome = "not_collected";
  delete probeDisposition.evidenceSHA256;
  assert.throws(() => grabberStageXML(encode(falselyUncollected), encode(approved), now, { sourceLocalCacheAssembly: true }),
    /grabber_source_local_cache_assembly_invalid/u);
});

type BudgetedStage = ReturnType<typeof stage> & { deferredCount?: number; deferredCandidateKeys?: string[] };

test("budgeted full stage names exact deferred candidates and may retain their last-good rows", () => {
  const value = stage() as BudgetedStage;
  value.collectionStatus = "budgeted";
  value.processedCount = 0;
  value.deferredCount = 1;
  value.deferredCandidateKeys = ["news@en"];
  const rosterBytes = encode(roster());
  const xml = grabberStageXML(encode(value), rosterBytes, now).get("iptv-org:grabber:pluto.tv")!;
  assert.equal(parseXMLTV(xml, () => {}).has("news@en"), true);
  for (const mutate of [
    (candidate: BudgetedStage) => { candidate.deferredCount = 2; },
    (candidate: BudgetedStage) => { candidate.deferredCandidateKeys = ["unapproved@en"]; },
    (candidate: BudgetedStage) => { candidate.deferredCandidateKeys = ["news@en", "news@en"]; candidate.deferredCount = 2; },
    (candidate: BudgetedStage) => { candidate.processedCount = 1; }
  ]) {
    const invalid = structuredClone(value); mutate(invalid);
    assert.throws(() => grabberStageXML(encode(invalid), rosterBytes, now), /grabber_stage_(budget_accounting|deferred_candidates)_invalid/u);
  }
});

test("collector XML preserves exact identities and untrimmed cross-midnight intervals", () => {
  const xml = grabberStageXML(encode(stage()), encode(roster()), now).get("iptv-org:grabber:pluto.tv")!;
  const programmes: { start: number; end: number; title: string }[] = [];
  const channels = parseXMLTV(xml, (programme) => programmes.push(programme));
  assert.deepEqual(channels.get("news@en")?.names, ["News & Events"]);
  assert.equal(programmes[0]!.end, Date.parse("2026-10-02T01:00:00Z"));
  assert.equal(programmes[0]!.title, "News <next>");
});

test("collector XML retains bounded descriptions and typed direct artwork", () => {
  const value = stage();
  const artworkURL = "https://images.example/programme-poster.jpg";
  Object.assign(value.rows[0]!.programmeIntervals[0]!, {
    description: "Original & <synopsis>", artworkURL
  });
  const xml = grabberStageXML(encode(value), encode(roster()), now).get("iptv-org:grabber:pluto.tv")!;
  const programmes: Array<{ description: string | null; artworkURL?: string; artworkType?: string }> = [];
  parseXMLTV(xml, programme => programmes.push(programme));
  assert.deepEqual(programmes.map(({ description, artworkURL }) => ({ description, artworkURL })), [{
    description: "Original & <synopsis>", artworkURL
  }]);
  assert.equal(programmes[0]!.artworkType, undefined);
  assert.match(new TextDecoder().decode(xml), /<icon src="https:\/\/images\.example\/programme-poster\.jpg"\/>/u);

  for (const artworkType of ["poster", "backdrop", "still"] as const) {
    const typed = stage();
    Object.assign(typed.rows[0]!.programmeIntervals[0]!, { artworkURL, artworkType });
    const typedXML = grabberStageXML(encode(typed), encode(roster()), now).get("iptv-org:grabber:pluto.tv")!;
    const xmlText = new TextDecoder().decode(typedXML);
    assert.ok(xmlText.includes(`<image type="${artworkType}">${artworkURL}</image>`));
    assert.ok(!xmlText.includes(`<icon src="${artworkURL}"/>`));
    const typedProgrammes: Array<{ artworkURL?: string; artworkType?: string }> = [];
    parseXMLTV(typedXML, programme => typedProgrammes.push(programme));
    assert.deepEqual(typedProgrammes.map(({ artworkURL: parsedURL, artworkType: parsedType }) => ({
      artworkURL: parsedURL, artworkType: parsedType
    })), [{ artworkURL, artworkType }]);
  }

  for (const mutate of [
    (item: Record<string, unknown>) => { item.artworkURL = "https://images.example/poster.jpg?token=private"; },
    (item: Record<string, unknown>) => {
      item.artworkURL = artworkURL;
      item.artworkType = "thumbnail";
    },
    (item: Record<string, unknown>) => {
      item.artworkURL = artworkURL;
      item.artworkType = "image";
    },
    (item: Record<string, unknown>) => {
      delete item.artworkURL;
      item.artworkType = "poster";
    },
    (item: Record<string, unknown>) => { item.description = "A".repeat(1_025); },
    (item: Record<string, unknown>) => { item.channelLogo = "https://images.example/channel.png"; }
  ]) {
    const invalid = structuredClone(value);
    mutate(invalid.rows[0]!.programmeIntervals[0]!);
    assert.throws(() => grabberStageXML(encode(invalid), encode(roster()), now), /grabber_programme_invalid/u);
  }
});
test("collector admission rejects stale, duplicate, mismatched and unapproved evidence", () => {
  for (const mutate of [
    (value: ReturnType<typeof stage>) => { value.processedCount = 0; },
    (value: ReturnType<typeof stage>) => { value.collectionStatus = "incomplete"; },
    (value: ReturnType<typeof stage>) => { value.rows[0]!.xmltvChannelID = "other@en"; },
    (value: ReturnType<typeof stage>) => { value.rows[0]!.sourceID = "unapproved"; },
    (value: ReturnType<typeof stage>) => { value.rows[0]!.siteID = "unproven-provider-route"; },
    (value: ReturnType<typeof stage>) => { value.rows[0]!.collectedAtUTC = "2026-09-28T00:00:00Z"; },
    (value: ReturnType<typeof stage>) => { value.rows.push(value.rows[0]!); },
    (value: ReturnType<typeof stage>) => { value.rows[0]!.programmeIntervals[0]!.endMilliseconds = 0; }
  ]) {
    const value = stage(); mutate(value);
    assert.throws(() => grabberStageXML(encode(value), encode(roster()), now), /grabber_/);
  }
});
test("expanded publisher rejects the base namespace before writes", async () => {
  const store = new MemoryObjectStore();
  await assert.rejects(runPublisher({store, grabberXML: grabberStageXML(encode(stage()), encode(roster()), now)}), /grabber_requires_isolated_namespace/);
  assert.equal(store.puts.length, 0);
});
test("expanded publication keeps the legacy pointer intact and never fetches staged sources", async () => {
  const store = new MemoryObjectStore();
  const transport = new FixedPublicUpstream();
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.ok(!String(input).includes("/collector/"));
    return transport.fetch(input, init);
  };
  await runPublisher({store, fetchImpl, now: () => new Date(now)});
  const oldPointer = await store.get(PUBLIC_EPG_CURRENT_KEY);
  const isolated = new ExpandedPublicEPGObjectStore(store);
  const result = await runPublisher({store: isolated, fetchImpl, now: () => new Date(now),
    grabberXML: grabberStageXML(encode(stage()), encode(roster()), now)});
  assert.equal(result.sourceCount, 20);
  assert.deepEqual(await store.get(PUBLIC_EPG_CURRENT_KEY), oldPointer);
  const expanded = await loadCurrent(isolated);
  assert.equal(expanded?.manifest.sources.find((source) => source.sourceID === "iptv-org:grabber:pluto.tv")?.status, "ready");
  assert.ok(result.programmeCount > 0);
  const repeat = await runPublisher({store: isolated, fetchImpl, now: () => new Date(now + 60_000),
    grabberXML: grabberStageXML(encode(stage()), encode(roster()), now)});
  assert.equal(repeat.published, false);
  assert.deepEqual(await store.get(PUBLIC_EPG_CURRENT_KEY), oldPointer);
});
