import {
  PUBLIC_EPG_CURRENT_KEY, PUBLIC_EPG_PREFIX, PUBLIC_EPG_LIMITS, PUBLIC_EPG_PUBLISHER_STATE_KEY,
  identityKey, programmeIdentityKey, validCurrentPointer, validSupplementManifest,
  validSupplementIdentity, validPublicProgrammeChannel, publicEpgSourcePriority,
  parsePublicSourceLocalXMLTVChannelID,
  type CurrentPointer, type PublicEpgSupplementManifest, type PublicEpgSourceStatus,
  type PublicProgrammeChannel, type ProgrammePartRef, type PublicSupplementIdentity
} from "@vocaltv/public-epg-contract";
import { grabberStagePublication } from "./grabber-stage.js";
import { PLUTO_SOURCE_ID, RAKUTEN_SOURCE_ID, auditedPlutoItaly, providerEditionXMLParts } from "./provider-editions.js";
import { publicEpgGrabberSources, publicEpgLocalBulkSources, publicEpgProviderEditionSources } from "./sources.js";
import type { ChannelSeed } from "./identity.js";
import { buildSourceIndex, reprojectSourceIndex, type GeneratedSourceIndex } from "./programmes.js";
import { checkGeneratedXMLPartitionBudget, MAX_SOURCE_XML_BYTES } from "./generated-xml-budget.js";
import { programmeRecords, programmeNameRecords, writeRoutedDirectory, readRoutedDirectory } from "./index-builder.js";
import { getVerifiedBytes, sha256, stableJSON, jsonBytes, registerArtifactIOAlias, type RetentionObjectStore } from "./encoding.js";
import { BudgetedObjectStore, PublishLease, PUBLISHER_RUN_LIMITS, publicationLeaseHeartbeat,
  putImmutableRaw, type PublisherProgress, type PublisherRunLimits } from "./publish.js";
import { createStagedArtifactStore } from "./staged-artifact-store.js";
import { assertStorageHeadroom } from "./storage-budget.js";
import { mapBounded } from "./bounded.js";
import { runRetention } from "./retention.js";

type Current = { pointer: CurrentPointer; etag: string; manifest: PublicEpgSupplementManifest };
const parse = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
const SOURCE_LOCAL_XMLTV_PREFIX = "source-local:";

/** Source-local programme rows live in programmeRoot only. A reserved key is
 * valid only for its declared adapter and may never acquire external identity. */
function isSourceLocalProgrammeChannel(channel: PublicProgrammeChannel): boolean {
  const identity = parsePublicSourceLocalXMLTVChannelID(channel.xmltvChannelID);
  if (!identity) {
    if (channel.xmltvChannelID.startsWith(SOURCE_LOCAL_XMLTV_PREFIX)) throw new Error("supplement_programme_graph_invalid");
    return false;
  }
  if (channel.sourceID !== "iptv-org:grabber:" + identity.provider
    || channel.sourcePriority !== publicEpgSourcePriority(channel.sourceID)
    || channel.externalIdentity !== undefined) throw new Error("supplement_programme_graph_invalid");
  return true;
}

export async function loadSupplementCurrent(store: RetentionObjectStore): Promise<Current | null> {
  const value = await store.getWithETag(PUBLIC_EPG_CURRENT_KEY, 1024);
  if (!value) return null;
  const pointer = parse(value.value);
  if (!validCurrentPointer(pointer)) throw new Error("supplement_pointer_invalid");
  const body = await store.get(pointer.manifestKey, 32 * 1024);
  if (!body || sha256(body) !== pointer.manifestSha256) throw new Error("supplement_manifest_hash_invalid");
  const manifest = parse(body);
  if (!validSupplementManifest(manifest) || manifest.revision !== pointer.revision) throw new Error("supplement_manifest_invalid");
  return { pointer, etag: value.etag, manifest };
}

function identitiesFromProgrammes(channels: readonly PublicProgrammeChannel[]): PublicSupplementIdentity[] {
  const entries = new Map<string, PublicSupplementIdentity>();
  for (const channel of channels) {
    if (isSourceLocalProgrammeChannel(channel)) continue;
    const identity = channel.externalIdentity;
    if (!identity) throw new Error("supplement_identity_not_proven");
    const key = identityKey(identity);
    const entry = entries.get(key) ?? { channelID: identity.channelID, feedID: identity.feedID, relations: [] };
    entry.relations.push({ sourceID: channel.sourceID, xmltvChannelID: channel.xmltvChannelID });
    entries.set(key, entry);
  }
  return [...entries.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, entry]) => {
    entry.relations.sort((a, b) => (publicEpgSourcePriority(a.sourceID)! - publicEpgSourcePriority(b.sourceID)!)
      || a.xmltvChannelID.localeCompare(b.xmltvChannelID));
    if (!validSupplementIdentity(entry)) throw new Error("supplement_identity_invalid");
    return entry;
  });
}

/** Validate the complete exact-identity/name/programme graph, including every
 * distinct XML part. No provider calls or inference enter this operation. */
export async function validateSupplementGraph(store: RetentionObjectStore,
  manifest: PublicEpgSupplementManifest, limits: PublisherRunLimits): Promise<PublicProgrammeChannel[]> {
  if (!validSupplementManifest(manifest)) throw new Error("supplement_manifest_invalid");
  // Every descendant must remain in the logical immutable object namespace;
  // the outer v3 store maps that complete namespace to isolated physical keys.
  const graphStore = new Proxy(store, {
    get(target, key) {
      if (key === "get") return async (name: string, maximum?: number) => {
        const match = /^public-epg\/v1\/objects\/([a-f0-9]{64})\.(json|xml)\.gz$/u.exec(name);
        if (!match) throw new Error("supplement_artifact_key_invalid");
        const bytes = await target.get(name, maximum);
        if (bytes && sha256(bytes) !== match[1]) throw new Error("supplement_artifact_key_invalid");
        return bytes;
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  registerArtifactIOAlias(graphStore, store);
  const programmes = await readRoutedDirectory<PublicProgrammeChannel>(graphStore, manifest.programmeRoot,
    "programme", limits.maxR2GetRequests, limits.maxR2GetBytes);
  const statuses = new Map(manifest.sources.map((source) => [source.sourceID, source]));
  const tuples = new Set<string>();
  for (const { hash, value } of programmes) {
    const status = statuses.get(value.sourceID);
    const sourceLocal = validPublicProgrammeChannel(value) && isSourceLocalProgrammeChannel(value);
    if (!validPublicProgrammeChannel(value) || !status || status.status === "unavailable"
      || value.sourceRevision !== status.sourceRevision
      || (!sourceLocal && (!value.externalIdentity
        || value.xmltvChannelID !== value.externalIdentity.channelID + (value.externalIdentity.feedID === null ? "" : "@" + value.externalIdentity.feedID)))
      || value.sourcePriority !== publicEpgSourcePriority(value.sourceID)
      || hash !== sha256(programmeIdentityKey(value)) || tuples.has(programmeIdentityKey(value))) {
      throw new Error("supplement_programme_graph_invalid");
    }
    tuples.add(programmeIdentityKey(value));
  }
  const channels = programmes.map((entry) => entry.value);
  if (!channels.length || manifest.sources.some((source) => source.status !== "unavailable"
    && !channels.some((channel) => channel.sourceID === source.sourceID))) {
    throw new Error("supplement_source_graph_incomplete");
  }
  const identities = await readRoutedDirectory<PublicSupplementIdentity>(graphStore, manifest.identityRoot,
    "identity", limits.maxR2GetRequests, limits.maxR2GetBytes);
  if (identities.some(({ hash, value }) => !validSupplementIdentity(value) || hash !== sha256(identityKey(value)))
    || stableJSON(identities.map((entry) => entry.value).sort((a, b) => identityKey(a).localeCompare(identityKey(b))))
      !== stableJSON(identitiesFromProgrammes(channels))) throw new Error("supplement_identity_graph_invalid");
  const names = await readRoutedDirectory(graphStore, manifest.programmeNameRoot,
    "programme-names", limits.maxR2GetRequests, limits.maxR2GetBytes);
  const ordered = <T extends { hash: string }>(rows: T[]) => [...rows].sort((a, b) => a.hash.localeCompare(b.hash));
  if (stableJSON(ordered(names)) !== stableJSON(ordered(programmeNameRecords(channels.filter((channel) => !isSourceLocalProgrammeChannel(channel)))))) {
    throw new Error("supplement_name_graph_invalid");
  }
  const parts = new Map<string, ProgrammePartRef>();
  for (const channel of channels) for (const day of channel.days) for (const part of day.parts) {
    const prior = parts.get(part.key);
    if (prior && (prior.sha256 !== part.sha256 || prior.bytes !== part.bytes
      || prior.compressedBytes !== part.compressedBytes || prior.xmlSha256 !== part.xmlSha256)) {
      throw new Error("supplement_xml_descriptor_conflict");
    }
    parts.set(part.key, part);
  }
  await mapBounded([...parts.values()], 8, async (part) => {
    const xml = await getVerifiedBytes(graphStore, part, PUBLIC_EPG_LIMITS.maxUncompressedShardBytes);
    if (sha256(xml) !== part.xmlSha256) throw new Error("supplement_xml_hash_invalid");
  });
  return channels;
}

/** The release preflight and the credentialed publisher validate the same final XML. */
export function prepareSupplementXML(options: {
  stageBytes: Uint8Array;
  rosterBytes: Uint8Array;
  rakutenStageBytes?: Uint8Array;
  plutoItalyStageBytes?: Uint8Array;
  localBulkAcceptance?: boolean;
  sourceLocalProbeCandidateKey?: string;
  sourceLocalCacheAssembly?: boolean;
}, namespace: "v3" | "v4" | "v5", now: number, localOnly = false) {
  const extended = namespace !== "v3";
  const releasedV3 = !extended && !localOnly;
  const generatedPartLimits = new Map([...publicEpgGrabberSources, ...publicEpgLocalBulkSources, ...publicEpgProviderEditionSources]
    .map((source) => [source.id, supplementPartBytes(source)]));
  const partLimit = (sourceID: string) => generatedPartLimits.get(sourceID)!;
  const { partitionedSources: xmlPartsBySource, validUntil } = grabberStagePublication(options.stageBytes, options.rosterBytes, now, {
    independentWindows: extended,
    generatedPartLimits,
    omitPlutoItaly: namespace === "v4" || namespace === "v5" && (!localOnly || !!options.plutoItalyStageBytes),
    localBulkAcceptance: extended || options.localBulkAcceptance === true,
    releasedV3,
    ...(options.sourceLocalProbeCandidateKey !== undefined
      ? { sourceLocalProbeCandidateKey: options.sourceLocalProbeCandidateKey } : {}),
    ...(options.sourceLocalCacheAssembly === true ? { sourceLocalCacheAssembly: true } : {})
  });
  if (options.rakutenStageBytes) {
    if (namespace !== "v5" || !validUntil) throw new Error("rakuten_stage_requires_v5");
    xmlPartsBySource.set(RAKUTEN_SOURCE_ID, providerEditionXMLParts(options.rakutenStageBytes, now,
      Date.parse(validUntil), partLimit(RAKUTEN_SOURCE_ID)));
  }
  if (options.plutoItalyStageBytes) {
    if (namespace !== "v5" || !validUntil) throw new Error("pluto_italy_stage_requires_v5");
    const parts = [...(xmlPartsBySource.get(PLUTO_SOURCE_ID) ?? []),
      ...providerEditionXMLParts(options.plutoItalyStageBytes, now, Date.parse(validUntil),
        partLimit(PLUTO_SOURCE_ID), auditedPlutoItaly(parse(options.rosterBytes)))];
    checkGeneratedXMLPartitionBudget(parts, partLimit(PLUTO_SOURCE_ID));
    xmlPartsBySource.set(PLUTO_SOURCE_ID, parts);
  }
  const partitionedSourceBytes = [...xmlPartsBySource].flatMap(([sourceID, parts]) =>
    parts.length > 1 ? [{ sourceID, parts: parts.map((part) => part.byteLength) }] : []);
  const totalBytes = [...xmlPartsBySource.values()].flat().reduce((sum, part) => sum + part.byteLength, 0);
  if (totalBytes > 160 * 1024 * 1024) throw new Error("supplement_generated_xml_aggregate_budget");
  return { xmlPartsBySource, validUntil, partitionedSourceBytes };
}

function supplementPartBytes(source: Parameters<typeof buildSourceIndex>[1]) {
  return Math.min(MAX_SOURCE_XML_BYTES, source.maximumCompressedBytes, source.maximumDecompressedBytes);
}

export async function buildPartitionedSupplementIndex(
  store: Parameters<typeof buildSourceIndex>[0], source: Parameters<typeof buildSourceIndex>[1],
  parts: readonly Uint8Array[], revision: string, seeds: readonly ChannelSeed[],
  heartbeat: () => Promise<unknown>
): Promise<GeneratedSourceIndex> {
  if (parts.length === 1) return await buildSourceIndex(store, source, parts[0]!, revision, seeds);
  checkGeneratedXMLPartitionBudget(parts, supplementPartBytes(source));
  const combined: GeneratedSourceIndex = {
    sourceID: source.id, sourceRevision: revision, entries: [], programmeCount: 0,
    shardCount: 0, declaredXMLTVChannelIDs: []
  };
  const keys = new Set<string>();
  for (const xml of parts) {
    await heartbeat();
    const index = await buildSourceIndex(store, source, xml, revision, []);
    for (const entry of index.entries) {
      if (keys.has(entry.xmltvChannelID)) throw new Error("supplement_generated_xml_duplicate_channel");
      keys.add(entry.xmltvChannelID);
      combined.entries.push(entry);
    }
    combined.declaredXMLTVChannelIDs!.push(...index.declaredXMLTVChannelIDs!);
    combined.programmeCount += index.programmeCount;
    combined.shardCount += index.shardCount;
  }
  if (combined.programmeCount > 1_000_000) throw new Error("source_programme_count_exceeded");
  // Recompute identity matches globally. Splitting the input must not hide an
  // ambiguity between identities in different files or alter the public IDs.
  return reprojectSourceIndex(combined, seeds)!;
}

/** Only staged public collection is consumed. This entry point has no HTTP
 * transport and therefore cannot refresh any of the eighteen base providers. */
export async function runSupplementPublisher(options: {
  store: RetentionObjectStore;
  stageBytes: Uint8Array;
  rosterBytes: Uint8Array;
  rakutenStageBytes?: Uint8Array;
  plutoItalyStageBytes?: Uint8Array;
  /** A single source-local probe is authorized only for an explicitly local store. */
  sourceLocalProbeCandidateKey?: string;
  /** A partial cache assembly is an offline acceptance fixture, never a remote collector stage. */
  sourceLocalCacheAssembly?: boolean;
  /** Expanded manifests are incompatible with released v3 clients. Keep them in the local pilot. */
  localBulkAcceptance?: boolean;
  now?: () => Date;
  leaseClock?: () => number;
  budgets?: Partial<PublisherRunLimits>;
  onProgress?: (progress: PublisherProgress) => void;
}) {
  const started = Date.now(), now = (options.now ?? (() => new Date()))().toISOString();
  const namespace = (options.store as { publicationNamespace?: string }).publicationNamespace;
  if (namespace !== "v3" && namespace !== "v4" && namespace !== "v5") {
    throw new Error("supplement_requires_isolated_namespace");
  }
  const localOnly = (options.store as { localOnly?: unknown }).localOnly === true;
  const extended = namespace !== "v3";
  const releasedV3 = !extended && !localOnly;
  if (options.localBulkAcceptance && !localOnly) {
    throw new Error("bulk_acceptance_requires_local_store");
  }
  if (options.sourceLocalCacheAssembly === true
    && (options.store as { localOnly?: unknown }).localOnly !== true) {
    throw new Error("supplement_source_local_cache_assembly_requires_local_store");
  }
  if (options.sourceLocalCacheAssembly === true && options.sourceLocalProbeCandidateKey !== undefined) {
    throw new Error("supplement_source_local_cache_assembly_scope_invalid");
  }
  if (options.sourceLocalProbeCandidateKey !== undefined
    && ((options.store as { localOnly?: unknown }).localOnly !== true
      || typeof options.sourceLocalProbeCandidateKey !== "string"
      || !parsePublicSourceLocalXMLTVChannelID(options.sourceLocalProbeCandidateKey))) {
    throw new Error("supplement_source_local_probe_requires_local_store");
  }
  const { xmlPartsBySource, validUntil } = prepareSupplementXML(options, namespace, Date.parse(now), localOnly);
  const stage = parse(options.stageBytes) as { rows: Array<{
    externalIdentity?: ChannelSeed["identity"]; xmltvChannelID: string; displayNames: string[];
  }> };
  const seeds: ChannelSeed[] = stage.rows.flatMap((row) => {
    const sourceLocal = parsePublicSourceLocalXMLTVChannelID(row.xmltvChannelID);
    if (sourceLocal || row.xmltvChannelID.startsWith(SOURCE_LOCAL_XMLTV_PREFIX)) return [];
    if (!row.externalIdentity) throw new Error("supplement_identity_not_proven");
    return [{
    identity: row.externalIdentity, canonicalName: row.displayNames[0]!, feedName: null,
    name: row.displayNames[0]!, aliases: row.displayNames.slice(1), metadataNameAliases: [],
    languages: [], broadcastAreas: [], timezones: [], country: null, categoryIDs: [], channelLanguages: []
    }];
  });
  const limits = { ...PUBLISHER_RUN_LIMITS, ...options.budgets };
  const budgeted = new BudgetedObjectStore(options.store, limits, options.onProgress);
  const clock = options.leaseClock ?? Date.now, acquiredAt = clock();
  let lease: PublishLease;
  try { lease = await PublishLease.acquire(budgeted, acquiredAt); }
  catch (error) { try { budgeted.closeCache(); } catch {} throw error; }
  const heartbeat = publicationLeaseHeartbeat(budgeted, lease, clock, acquiredAt);
  let staging: Awaited<ReturnType<typeof createStagedArtifactStore>> | undefined;
  let cleanupDone = false;
  const cleanup = async () => {
    cleanupDone = true;
    const failures: string[] = [];
    try { await staging?.close(); } catch { failures.push("supplement_staging_cleanup_failed"); }
    try { await heartbeat.release(); } catch { failures.push("supplement_lease_cleanup_failed"); }
    try { budgeted.closeCache(); } catch { failures.push("supplement_cache_cleanup_failed"); }
    return { cleanupCompleted: failures.length === 0, cleanupErrors: failures };
  };
  const phaseMilliseconds: Record<string, number> = {};
  let phaseAt = Date.now();
  const phase = (name: string) => { phaseMilliseconds[name] = Date.now() - phaseAt; phaseAt = Date.now(); };
  try {
    staging = await createStagedArtifactStore(heartbeat.store);
    const store = staging.store;
    budgeted.report("publisher", { limits });
    const current = await loadSupplementCurrent(store);
    if (current && (current.manifest.validUntil !== undefined) !== extended) {
      throw new Error("supplement_namespace_expiry_invalid");
    }
    const rawState = await store.getWithETag(PUBLIC_EPG_PUBLISHER_STATE_KEY, 4096);
    let previousPointers: CurrentPointer[] = [];
    let lastRetentionAt = 0, retentionPending = false;
    if (rawState) {
      const state = parse(rawState.value) as { schemaVersion?: number; previousPointers?: unknown[]; lastRetentionAt?: number; retentionPending?: boolean };
      if (!state || typeof state !== "object" || Array.isArray(state)
        || state.schemaVersion !== 1 || !Array.isArray(state.previousPointers) || state.previousPointers.length > 1
        || !state.previousPointers.every(validCurrentPointer) || !Number.isSafeInteger(state.lastRetentionAt)
        || Number(state.lastRetentionAt) < 0 || (state.retentionPending !== undefined && typeof state.retentionPending !== "boolean")) throw new Error("supplement_state_invalid");
      previousPointers = state.previousPointers as CurrentPointer[]; lastRetentionAt = state.lastRetentionAt!;
      retentionPending = state.retentionPending === true;
    }
    await assertStorageHeadroom(store, limits.maxR2PutBytes, heartbeat.renew, (keys) => store.installImmutableInventory(keys));
    phase("loadAndInventory");
    const priorChannels = current ? await validateSupplementGraph(store, current.manifest, limits) : [];
    if (releasedV3 && priorChannels.some(channel => {
      const identity = parsePublicSourceLocalXMLTVChannelID(channel.xmltvChannelID);
      return identity !== null && identity.market !== "us";
    })) throw new Error("released_v3_incompatible_prior_market");
    if (namespace === "v4" && priorChannels.some((channel) =>
      parsePublicSourceLocalXMLTVChannelID(channel.xmltvChannelID)?.market === "it")) {
      throw new Error("legacy_v4_incompatible_prior_market");
    }
    phase("validatePrior");
    const channels: PublicProgrammeChannel[] = [];
    const statuses: PublicEpgSourceStatus[] = [];
    let parsedSources = 0, reusedSources = 0;
    const activeSources = extended || options.localBulkAcceptance
      ? [...publicEpgGrabberSources, ...publicEpgLocalBulkSources.filter((source) => xmlPartsBySource.has(source.id)
        || current?.manifest.sources.some((prior) => prior.sourceID === source.id)),
        ...(namespace === "v5" ? publicEpgProviderEditionSources : [])]
      : publicEpgGrabberSources;
    for (const source of activeSources) {
      await heartbeat.renew();
      const parts = xmlPartsBySource.get(source.id);
      const priorStatus = current?.manifest.sources.find((status) => status.sourceID === source.id);
      const old = priorChannels.filter((channel) => channel.sourceID === source.id);
      if (!parts) {
        // Older v4 XML may contain boundary-crossing programmes. Never
        // extend its previous receipt fence when this source did not renew.
        const priorCoversPublication = !validUntil || (current?.manifest.validUntil !== undefined
          && Date.parse(current.manifest.validUntil) >= Date.parse(validUntil));
        if (priorCoversPublication && old.length && priorStatus?.sourceRevision) {
          channels.push(...old); statuses.push({ ...priorStatus, status: "stale" }); reusedSources++;
        } else statuses.push({ sourceID: source.id, sourceRevision: null, status: "unavailable", lastGoodAt: null });
        continue;
      }
      const revision = parts.length === 1 ? sha256(parts[0]!)
        : sha256(stableJSON({ generatedXMLParts: parts.map((part) => sha256(part)) }));
      if (old.length && priorStatus?.sourceRevision === revision) {
        channels.push(...old); statuses.push({ ...priorStatus, status: "ready" }); reusedSources++;
      } else {
        const index = await buildPartitionedSupplementIndex(store, source, parts, revision, seeds, () => heartbeat.renew());
        if (index.entries.some((entry) => !isSourceLocalProgrammeChannel(entry) && !entry.externalIdentity)) {
          throw new Error("supplement_identity_not_proven");
        }
        channels.push(...index.entries);
        statuses.push({ sourceID: source.id, sourceRevision: revision, status: "ready", lastGoodAt: now }); parsedSources++;
      }
    }
    if (!channels.length) throw new Error("supplement_programmes_missing");
    statuses.sort((a, b) => a.sourceID.localeCompare(b.sourceID));
    phase("sourceConstruction");
    const identities = identitiesFromProgrammes(channels);
    const identityRoot = await writeRoutedDirectory(store, "identity", identities.map((value) => ({ hash: sha256(identityKey(value)), value })));
    const programmeRoot = await writeRoutedDirectory(store, "programme", programmeRecords(channels));
    const canonicalNameChannels = channels.filter((channel) => !isSourceLocalProgrammeChannel(channel));
    const programmeNameRoot = await writeRoutedDirectory(store, "programme-names", programmeNameRecords(canonicalNameChannels));
    phase("indexConstruction");
    const revision = sha256(stableJSON({ generatorVersion: 1, identityRoot, programmeRoot, programmeNameRoot,
      sources: statuses.map(({ lastGoodAt: _, ...status }) => status),
      ...(validUntil ? { validUntil } : {}) }));
    const unchanged = current?.manifest.revision === revision
      && stableJSON(current.manifest.sources) === stableJSON(statuses);
    const manifest: PublicEpgSupplementManifest = {
      schemaVersion: 3, publicationKind: "programme-supplement", revision,
      generatedAt: unchanged ? current.manifest.generatedAt : now,
      ...(validUntil ? { validUntil } : {}),
      previousRevision: current ? unchanged ? current.manifest.previousRevision : current.manifest.revision : null,
      sources: statuses, identityRoot, programmeRoot, programmeNameRoot
    };
    await validateSupplementGraph(store, manifest, limits);
    phase("validateConstructedGraph");
    const manifestBytes = jsonBytes(manifest), digest = sha256(manifestBytes);
    if (manifestBytes.byteLength > 32 * 1024) throw new Error("supplement_manifest_budget_exceeded");
    const pointer: CurrentPointer = { schemaVersion: 1, revision,
      manifestKey: `${PUBLIC_EPG_PREFIX}manifests/${digest}.json`, manifestSha256: digest };
    await putImmutableRaw(store, pointer.manifestKey, manifestBytes,
      { contentType: "application/json", cacheControl: "public, max-age=31536000, immutable" });
    await staging.flush();
    phase("uploadDelta");
    await heartbeat.renew();
    const published = current?.pointer.manifestSha256 !== digest;
    const retained = published ? (current ? [current.pointer] : []) : previousPointers;
    const retentionDue = published || retentionPending || clock() - lastRetentionAt >= 24 * 60 * 60_000;
    const nextState = { schemaVersion: 1, previousPointers: retained, lastRetentionAt, retentionPending: retentionDue };
    let stateETag = rawState?.etag;
    if (!rawState || stableJSON(parse(rawState.value)) !== stableJSON(nextState)) {
      stateETag = await store.putConditional(PUBLIC_EPG_PUBLISHER_STATE_KEY, jsonBytes(nextState),
        { contentType: "application/json", cacheControl: "private, no-store" },
        rawState ? { ifMatch: rawState.etag } : { ifNoneMatch: "*" });
    }
    if (published) await store.putConditional(PUBLIC_EPG_CURRENT_KEY, jsonBytes(pointer),
      { contentType: "application/json", cacheControl: "no-cache" },
      current ? { ifMatch: current.etag } : { ifNoneMatch: "*" });
    phase("commit");
    let retention: Awaited<ReturnType<typeof runRetention>> | null = null;
    let retentionError: string | null = null;
    try {
      if (retentionDue) {
        retention = await runRetention(store, { pointers: [pointer, ...retained], states: [nextState] },
          heartbeat.renew, clock(), "supplement");
        if (!stateETag) throw new Error("supplement_state_missing");
        await store.putConditional(PUBLIC_EPG_PUBLISHER_STATE_KEY, jsonBytes({ ...nextState, lastRetentionAt: clock(), retentionPending: false }),
          { contentType: "application/json", cacheControl: "private, no-store" }, { ifMatch: stateETag });
      }
    } catch (error) {
      // The graph and pointer have already committed. Preserve that truth and
      // retry maintenance next run; never roll back a possibly newer owner.
      retentionError = error instanceof Error && /^[a-z0-9_:-]{1,80}$/iu.test(error.message)
        ? error.message : "supplement_retention_failed";
    }
    phase("retention");
    const stagedObjects = staging.stagedObjectCount(), stagedBytes = staging.stagedBytes();
    const cleanupStatus = await cleanup();
    return { namespace, revision, published, parsedSources, reusedSources,
      sourceCount: statuses.length, sourceProgrammeChannels: channels.length, exactIdentities: identities.length,
      programmeParts: new Set(channels.flatMap((channel) => channel.days.flatMap((day) => day.parts.map((part) => part.key)))).size,
      stagedObjects, stagedBytes, ...cleanupStatus, maintenanceCompleted: retentionError === null && cleanupStatus.cleanupCompleted, retentionError,
      upstreamRequests: 0, baseSourceRefreshes: 0, phaseMilliseconds, elapsedMilliseconds: Date.now() - started,
      usage: { ...budgeted.usage }, retentionNamespaceBytes: retention?.namespaceBytes ?? null };
  } finally {
    if (!cleanupDone) await cleanup();
  }
}
