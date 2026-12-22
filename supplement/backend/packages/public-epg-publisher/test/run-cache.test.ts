import assert from "node:assert/strict";
import { test } from "node:test";
import { PublisherRunCache } from "../src/run-cache.js";
import { BudgetedObjectStore, PUBLISHER_RUN_LIMITS } from "../src/publish.js";
import { MemoryObjectStore } from "./fixtures.js";
import { assertStorageHeadroom } from "../src/storage-budget.js";
import { putImmutable, sha256 } from "../src/encoding.js";

test("large public bodies use run-owned disk and cannot crowd small graph LRU", () => {
  const cache = new PublisherRunCache(8, 32, 4);
  try {
    cache.put("raw", new Uint8Array(24).fill(7));
    cache.put("first", new Uint8Array([1, 1, 1, 1]));
    cache.put("second", new Uint8Array([2, 2, 2, 2]));
    assert.ok(cache.get("first", 4));
    cache.put("third", new Uint8Array([3, 3, 3, 3]));
    assert.equal(cache.get("second", 4), null);
    assert.deepEqual(cache.get("raw", 24), new Uint8Array(24).fill(7));
    assert.equal(cache.get("raw", 23), null);
    const copy = cache.get("first", 4)!; copy[0] = 9;
    assert.equal(cache.get("first", 4)![0], 1);
    cache.put("over-disk-limit", new Uint8Array(10));
    assert.equal(cache.get("over-disk-limit", 10), null);
  } finally { cache.close(); }
  assert.equal(cache.get("raw", 24), null);
});

test("complete storage inventory removes cold GET probes and records confirmed writes", async () => {
  const base = new MemoryObjectStore();
  const store = new BudgetedObjectStore(base, PUBLISHER_RUN_LIMITS);
  try {
    await assertStorageHeadroom(store, 1024, async () => {}, (keys) => store.installImmutableInventory(keys));
    const ref = await putImmutable(store, "json", new TextEncoder().encode('{"example":1}'));
    assert.equal(store.usage.r2Gets, 0);
    assert.equal(store.usage.r2Puts, 1);
    assert.equal(store.isKnownMissingImmutableObject(ref.key), false);
    assert.equal(store.isKnownMissingImmutableObject("public-epg/v1/current.json"), false);
    assert.equal(store.isKnownMissingImmutableObject("private/objects/file"), false);
    assert.equal(sha256((await base.get(ref.key))!), ref.sha256);
  } finally { store.closeCache(); }
});

test("incomplete inventory never authorizes skipping a read", async () => {
  const base = new MemoryObjectStore();
  base.list = async () => { throw new Error("listing failed"); };
  const store = new BudgetedObjectStore(base, PUBLISHER_RUN_LIMITS);
  try {
    await assert.rejects(assertStorageHeadroom(store, 1024, async () => {},
      (keys) => store.installImmutableInventory(keys)), /listing failed/);
    assert.equal(store.isKnownMissingImmutableObject("public-epg/v1/objects/" + "a".repeat(64) + ".json.gz"), false);
  } finally { store.closeCache(); }
});

test("transient R2 reads retry within the original GET budget, including ETag reads", async () => {
  const base = new MemoryObjectStore();
  const store = new BudgetedObjectStore(base, { ...PUBLISHER_RUN_LIMITS, maxR2GetRequests: 5 });
  let calls = 0;
  const read = async () => {
    if (++calls % 2) throw new Error("r2_get_failed:500:InternalError");
    return null;
  };
  base.get = read;
  base.getWithETag = read;
  try {
    assert.equal(await store.get("missing"), null);
    assert.equal(await store.getWithETag("state", 1024), null);
    await assert.rejects(store.get("missing"), /publisher_r2_get_budget_exceeded/);
    assert.equal(calls, 5);
    assert.equal(store.usage.r2Gets, 5);
  } finally { store.closeCache(); }
});

test("R2 GET retries are bounded and permanent errors fail immediately", async () => {
  const base = new MemoryObjectStore();
  const store = new BudgetedObjectStore(base, PUBLISHER_RUN_LIMITS);
  try {
    base.get = async () => { throw new Error("r2_get_failed:503:SlowDown"); };
    await assert.rejects(store.get("missing"), /503:SlowDown/);
    assert.equal(store.usage.r2Gets, 3);
    base.get = async () => { throw new Error("r2_get_failed:403:AccessDenied"); };
    await assert.rejects(store.get("missing"), /403:AccessDenied/);
    assert.equal(store.usage.r2Gets, 4);
  } finally { store.closeCache(); }
});
