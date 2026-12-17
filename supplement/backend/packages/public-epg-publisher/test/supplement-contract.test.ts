import assert from "node:assert/strict";
import { test } from "node:test";
import { PUBLIC_EPG_GRABBER_SOURCE_REGISTRY, PUBLIC_EPG_LOCAL_BULK_SOURCE_REGISTRY, PUBLIC_EPG_SOURCE_REGISTRY, PUBLIC_EPG_METADATA_SOURCE_IDS,
  validManifest, validSupplementIdentity, validSupplementManifest } from "@vocaltv/public-epg-contract";

const digest = "a".repeat(64);
const ref = () => ({ key: `public-epg/v1/objects/${digest}.json.gz`, sha256: digest,
  bytes: 100, compressedBytes: 80 });
const manifest = () => ({ schemaVersion: 3, publicationKind: "programme-supplement", revision: digest,
  generatedAt: "2026-11-15T00:00:00.000Z", previousRevision: null,
  sources: PUBLIC_EPG_GRABBER_SOURCE_REGISTRY.map(source => ({ sourceID: source.id,
    sourceRevision: null, lastGoodAt: null, status: "unavailable" })),
  identityRoot: ref(), programmeRoot: ref(), programmeNameRoot: ref() });

test("supplement manifest requires the complete fixed registry and bounded logical roots", () => {
  assert.equal(validSupplementManifest(manifest()), true);
  const mutations: Array<(value: any) => void> = [
    value => { value.sources.pop(); },
    value => { value.sources[1] = value.sources[0]; },
    value => { value.sources[0].sourceID = PUBLIC_EPG_SOURCE_REGISTRY[0].id; },
    value => { value.sources[0].status = "ready"; },
    value => { value.sources[0].lastGoodAt = value.generatedAt; },
    value => { value.sources[0].extra = 1; },
    value => { value.publicationKind = "metadata"; },
    value => { value.schemaVersion = 2; },
    value => { value.nameRoot = ref(); },
    value => { value.programmeNameRoot.key = value.programmeNameRoot.key.replace("v1", "v3"); },
    value => { value.programmeRoot.key = value.programmeRoot.key.replace(digest, "b".repeat(64)); },
    value => { value.identityRoot.compressedBytes = 16 * 1024 + 1; },
    value => { value.previousRevision = "unverified"; },
  ];
  for (const mutate of mutations) { const value = manifest(); mutate(value); assert.equal(validSupplementManifest(value), false); }
  for (const status of ["ready", "stale"]) {
    const value: any = manifest();
    Object.assign(value.sources[0], { status, sourceRevision: digest, lastGoodAt: value.generatedAt });
    assert.equal(validSupplementManifest(value), true);
  }
});

test("local bulk supplements add registered sources without replacing any original source", () => {
  const value = manifest();
  const extra = { sourceID: PUBLIC_EPG_LOCAL_BULK_SOURCE_REGISTRY[0].id,
    sourceRevision: null, lastGoodAt: null, status: "unavailable" };
  assert.equal(validSupplementManifest({ ...value, sources: [...value.sources, extra] }), true);
  assert.equal(validSupplementManifest({ ...value, sources: [...value.sources.slice(1), extra] }), false);
  assert.equal(validSupplementManifest({ ...value, sources: [...value.sources, extra, extra] }), false);
});

test("lightweight identity admits only exact registered relations, without metadata authority", () => {
  const identity = () => ({ channelID: "Example.us", feedID: null,
    relations: [{ sourceID: PUBLIC_EPG_GRABBER_SOURCE_REGISTRY[0].id, xmltvChannelID: "example" }] });
  assert.equal(validSupplementIdentity(identity()), true);
  const mutations: Array<(value: any) => void> = [
    value => { value.relations = []; },
    value => { value.relations.push(value.relations[0]); },
    value => { value.relations[0].sourceID = PUBLIC_EPG_SOURCE_REGISTRY[0].id; },
    value => { value.relations[0].xmltvChannelID = "bad\u001fidentity"; },
    value => { value.relations[0].url = "untrusted"; },
    value => { value.channelID = "../unsafe"; },
    value => { value.feedID = ""; },
    value => { value.metadata = {}; },
  ];
  for (const mutate of mutations) { const value = identity(); mutate(value); assert.equal(validSupplementIdentity(value), false); }
});

test("full schema 2 keeps its historical registry when the independent supplement grows", () => {
  const sources = [...PUBLIC_EPG_SOURCE_REGISTRY.map(source => source.id), ...PUBLIC_EPG_METADATA_SOURCE_IDS]
    .map(sourceID => ({ sourceID, sourceRevision: null, lastGoodAt: null, status: "unavailable" }));
  const value = { schemaVersion: 2, revision: digest, generatedAt: "2026-11-15T00:00:00Z",
    previousRevision: null, sources, identityRoot: ref(), nameRoot: ref(), programmeRoot: ref() };
  assert.equal(validManifest(value), true);
  for (const source of PUBLIC_EPG_GRABBER_SOURCE_REGISTRY) {
    const added = { ...value, sources: [...sources,
      { sourceID: source.id, sourceRevision: null, lastGoodAt: null, status: "unavailable" }] };
    assert.equal(validManifest(added), source.priority < 20);
  }
});
