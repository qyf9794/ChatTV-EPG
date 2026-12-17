import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetedObjectStore, PUBLISHER_RUN_LIMITS } from "../src/publish.js";
import { MemoryObjectStore } from "./fixtures.js";
import { putImmutable, sha256, getVerifiedJSON } from "../src/encoding.js";
import { createStagedArtifactStore } from "../src/staged-artifact-store.js";

const metadata = { contentType: "application/json" as const, cacheControl: "no-store" };
const payload = new TextEncoder().encode('{"value":42}');

test("local graph construction drains immutable uploads before any mutable commit", async () => {
  const raw = new MemoryObjectStore();
  const remote = new BudgetedObjectStore(raw, PUBLISHER_RUN_LIMITS);
  remote.installImmutableInventory(new Set());
  const staged = await createStagedArtifactStore(remote);
  try {
    const ref = await putImmutable(staged.store, "json", payload);
    assert.equal(raw.objects.size, 0);
    assert.deepEqual(await getVerifiedJSON(staged.store, ref, 128), { value: 42 });
    assert.equal(remote.usage.r2Gets, 0);
    await staged.store.putConditional("public-epg/v1/current.json", new Uint8Array([1]), metadata, { ifNoneMatch: "*" });
    assert.ok(raw.objects.has(ref.key));
    assert.equal(sha256((await raw.get(ref.key))!), ref.sha256);
    assert.ok(raw.objects.has("public-epg/v1/current.json"));
    assert.equal(remote.usage.r2Puts, 2);
  } finally { await staged.close(); remote.closeCache(); }
});

test("failed immutable upload latches failure and prevents checkpoint and pointer writes", async () => {
  const raw = new MemoryObjectStore();
  const original = raw.putConditional.bind(raw);
  raw.putConditional = async (key, ...rest) => {
    if (key.includes("/objects/")) throw new Error("r2_put_failed:500");
    return original(key, ...rest);
  };
  const remote = new BudgetedObjectStore(raw, PUBLISHER_RUN_LIMITS, undefined, 1);
  remote.installImmutableInventory(new Set());
  const staged = await createStagedArtifactStore(remote);
  try {
    await putImmutable(staged.store, "json", payload);
    await assert.rejects(staged.store.putConditional("public-epg/v1/publisher-state.json", payload,
      metadata, { ifNoneMatch: "*" }), /r2_put_failed/);
    await assert.rejects(staged.store.putConditional("public-epg/v1/current.json", payload,
      metadata, { ifNoneMatch: "*" }), /r2_put_failed/);
    assert.equal(raw.objects.has("public-epg/v1/current.json"), false);
    assert.equal(raw.objects.has("public-epg/v1/publisher-state.json"), false);
  } finally { await staged.close(); remote.closeCache(); }
});

test("a stale missing-object inventory still verifies identical creation races", async () => {
  const raw = new MemoryObjectStore();
  const remote = new BudgetedObjectStore(raw, PUBLISHER_RUN_LIMITS);
  remote.installImmutableInventory(new Set());
  const staged = await createStagedArtifactStore(remote);
  try {
    const ref = await putImmutable(staged.store, "json", payload);
    const body = await staged.store.get(ref.key, ref.compressedBytes);
    assert.ok(body);
    await raw.put(ref.key, body, metadata);
    await staged.flush();
    assert.equal(remote.usage.r2Gets, 1);
    assert.equal(remote.usage.r2Puts, 1);
  } finally { await staged.close(); remote.closeCache(); }
});

test("a corrupt racing object never permits publishing a pointer", async () => {
  const raw = new MemoryObjectStore();
  const remote = new BudgetedObjectStore(raw, PUBLISHER_RUN_LIMITS);
  remote.installImmutableInventory(new Set());
  const staged = await createStagedArtifactStore(remote);
  try {
    const ref = await putImmutable(staged.store, "json", payload);
    await raw.put(ref.key, new Uint8Array(ref.compressedBytes).fill(1), metadata);
    await assert.rejects(staged.store.putConditional("public-epg/v1/current.json", payload,
      metadata, { ifNoneMatch: "*" }), /staging_creation_race_invalid/);
    assert.equal(raw.objects.has("public-epg/v1/current.json"), false);
  } finally { await staged.close(); remote.closeCache(); }
});

test("one source checkpoint drains concurrent source staging without rejecting its work", async () => {
  const raw = new MemoryObjectStore();
  const original = raw.putConditional.bind(raw);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let first = true;
  raw.putConditional = async (key, ...rest) => {
    if (key.includes("/objects/") && first) { first = false; entered(); await gate; }
    return original(key, ...rest);
  };
  const remote = new BudgetedObjectStore(raw, PUBLISHER_RUN_LIMITS);
  remote.installImmutableInventory(new Set());
  const staged = await createStagedArtifactStore(remote);
  try {
    const one = await putImmutable(staged.store, "json", payload);
    const checkpoint = staged.store.putConditional("public-epg/v1/publisher/checkpoint.json", payload,
      metadata, { ifNoneMatch: "*" });
    await started;
    const two = await putImmutable(staged.store, "json", new TextEncoder().encode('{"value":43}'));
    release(); await checkpoint;
    assert.ok(raw.objects.has(one.key)); assert.ok(raw.objects.has(two.key));
  } finally { release(); await staged.close(); remote.closeCache(); }
});


test("local object and byte ceilings are independent of physical PUT budgets", async () => {
  for (const kind of ["objects", "bytes"] as const) {
    const raw = new MemoryObjectStore();
    const remote = new BudgetedObjectStore(raw, PUBLISHER_RUN_LIMITS);
    remote.installImmutableInventory(new Set());
    const staged = await createStagedArtifactStore(remote, kind === "bytes" ? 1 : 512 * 1024 * 1024,
      kind === "objects" ? 1 : 50_000);
    try {
      if (kind === "objects") await putImmutable(staged.store, "json", payload);
      await assert.rejects(putImmutable(staged.store, "json", new TextEncoder().encode('{"different":true}')),
        /publisher_staging_budget_exceeded/u);
      await assert.rejects(staged.store.putConditional("public-epg/v1/current.json", payload, metadata, { ifNoneMatch: "*" }),
        /publisher_staging_budget_exceeded/u);
      assert.equal(remote.usage.r2Puts, 0);
      assert.equal(raw.objects.size, 0);
    } finally { await staged.close(); remote.closeCache(); }
  }
  const raw = new MemoryObjectStore();
  const remote = new BudgetedObjectStore(raw, { ...PUBLISHER_RUN_LIMITS, maxR2PutRequests: 1 });
  remote.installImmutableInventory(new Set());
  const staged = await createStagedArtifactStore(remote);
  try {
    await putImmutable(staged.store, "json", payload);
    await putImmutable(staged.store, "json", new TextEncoder().encode('{"different":true}'));
    assert.equal(staged.stagedObjectCount(), 2);
    assert.equal(remote.usage.r2Puts, 0);
    await assert.rejects(staged.flush(), /publisher_r2_write_budget_exceeded/u);
    assert.equal(remote.usage.r2Puts, 1);
    assert.equal(raw.activeImmutablePuts, 0);
  } finally { await staged.close(); remote.closeCache(); }
});
