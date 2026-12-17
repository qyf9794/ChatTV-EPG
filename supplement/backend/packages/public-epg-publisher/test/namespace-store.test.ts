import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ExpandedPublicEPGObjectStore, SupplementPublicEPGObjectStore } from "../src/namespace-store.js";
import { LocalObjectStore } from "../src/local-store.js";
import type { RetentionObjectStore } from "../src/encoding.js";
const metadata = { contentType: "application/json" as const, cacheControl: "no-store" };
const bytes = (value: string) => new TextEncoder().encode(value);

for (const namespace of ["v2", "v3"] as const) test(`${namespace} store isolates artifacts, state, leases, CAS and retention from other publications`, async () => {
  const root = await mkdtemp(join(tmpdir(), "epg-expanded-store-"));
  try {
    const base = new LocalObjectStore(root), expanded = namespace === "v3" ? new SupplementPublicEPGObjectStore(base) : new ExpandedPublicEPGObjectStore(base);
    assert.equal(expanded.publicationNamespace, namespace);
    const suffixes = ["current.json", "publisher-state.json", "publisher/lease.json", "objects/" + "a".repeat(64) + ".xml.gz", "publisher/source-cache/source/body"];
    for (const suffix of suffixes) {
      await base.put("public-epg/v1/" + suffix, bytes("legacy"), metadata);
      await base.put(`public-epg/${namespace === "v3" ? "v2" : "v3"}/` + suffix, bytes("other"), metadata);
      await expanded.put("public-epg/v1/" + suffix, bytes("expanded"), metadata);
      assert.deepEqual(await expanded.get("public-epg/v1/" + suffix), bytes("expanded"));
      assert.deepEqual(await base.get(`public-epg/${namespace}/` + suffix), bytes("expanded"));
      assert.deepEqual(await base.get("public-epg/v1/" + suffix), bytes("legacy"));
    }
    const key = "public-epg/v1/current.json", prior = await expanded.getWithETag(key, 1024);
    assert.ok(prior);
    await expanded.putConditional(key, bytes("replacement"), metadata, { ifMatch: prior.etag });
    await assert.rejects(expanded.putConditional(key, bytes("stale"), metadata, { ifMatch: prior.etag }), /r2_precondition_failed/u);
    assert.deepEqual(await base.get(key), bytes("legacy"));
    const page = await expanded.list("public-epg/v1/");
    assert.deepEqual(new Set(page.objects.map((object) => object.key)), new Set(suffixes.map((suffix) => "public-epg/v1/" + suffix)));
    await expanded.delete(page.objects.map((object) => object.key));
    assert.equal((await expanded.list("public-epg/v1/")).objects.length, 0);
    assert.equal((await base.list("public-epg/v1/")).objects.length, suffixes.length);
    for (const suffix of suffixes) {
      assert.deepEqual(await base.get("public-epg/v1/" + suffix), bytes("legacy"));
      assert.deepEqual(await base.get(`public-epg/${namespace === "v3" ? "v2" : "v3"}/` + suffix), bytes("other"));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("expanded mapping rejects foreign/traversal keys before delete I/O", async () => {
  const calls: string[] = [];
  const base = { delete: async (keys: string[]) => { calls.push(...keys); } } as unknown as RetentionObjectStore;
  const expanded = new ExpandedPublicEPGObjectStore(base);
  for (const key of ["public-epg/v2/current.json", "public-epg/v1/../v2/current.json", "private/current.json", "public-epg/v1//current.json"]) {
    assert.throws(() => expanded.get(key), /expanded_store_key_invalid/u);
  }
  assert.throws(() => expanded.delete(["public-epg/v1/current.json", "public-epg/v2/current.json"]), /expanded_store_key_invalid/u);
  assert.deepEqual(calls, []);
  await assert.rejects(expanded.list("public-epg/v2/"), /expanded_store_namespace_invalid/u);
});

test("expanded listings preserve opaque cursors and reject foreign namespace results", async () => {
  const calls: [string, string | undefined][] = [];
  let foreign = false;
  const base = { list: async (prefix: string, cursor?: string) => {
    calls.push([prefix, cursor]);
    return { objects: [{ key: (foreign ? "public-epg/v1/" : "public-epg/v2/") + "current.json", bytes: 4, lastModified: 1 }], cursor: "opaque-provider-cursor" };
  } } as unknown as RetentionObjectStore;
  const expanded = new ExpandedPublicEPGObjectStore(base), page = await expanded.list("public-epg/v1/");
  assert.equal(page.objects[0]?.key, "public-epg/v1/current.json");
  await expanded.list("public-epg/v1/", page.cursor);
  assert.deepEqual(calls, [["public-epg/v2/", undefined], ["public-epg/v2/", "opaque-provider-cursor"]]);
  foreign = true;
  await assert.rejects(expanded.list("public-epg/v1/"), /expanded_store_listing_invalid/u);
});
