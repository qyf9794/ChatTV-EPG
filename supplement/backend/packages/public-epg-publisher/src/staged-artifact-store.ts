import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapBounded } from "./bounded.js";
import { sha256, hasIdenticalStoredObject, runBoundedArtifactIO, registerArtifactIOAlias,
  type ObjectMetadata, type VerifiedArtifact } from "./encoding.js";
import type { BudgetedObjectStore } from "./publish.js";

const immutable = (key: string) => /^public-epg\/v1\/(objects\/[a-f0-9]{64}\.(json|xml)\.gz|manifests\/[a-f0-9]{64}\.json|source-names\/[a-f0-9]{64}\.json|publisher\/source-cache\/[A-Za-z0-9._-]{1,160}\/[a-f0-9]{64}\.body)$/u.test(key);
type Receipt = { path: string; bytes: number; digest: string; metadata: ObjectMetadata };

/** Deterministic construction is local; every mutable commit drains and verifies
 * its immutable dependency uploads first. Lease operations use the underlying
 * heartbeat store directly, so they can never be queued behind local staging. */
export async function createStagedArtifactStore(remote: BudgetedObjectStore,
  maximumBytes = 512 * 1024 * 1024, maximumObjects = 50_000) {
  // Local construction has its own bounded disk/object allowance. Physical
  // PUT budgets are charged only at flush, so warm delta reuse remains possible.
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 512 * 1024 * 1024
    || !Number.isSafeInteger(maximumObjects) || maximumObjects < 1 || maximumObjects > 50_000) {
    throw new Error("staging_budget_invalid");
  }
  const directory = await mkdtemp(join(tmpdir(), "public-epg-graph-stage-"));
  const records = new Map<string, Receipt>();
  const pending = new Map<string, Receipt>();
  const proofs = new Map<string, VerifiedArtifact>();
  const writes = new Map<string, Promise<string>>();
  let bytes = 0, objects = 0, closed = false, failure: unknown, failed = false;
  let flight: Promise<void> | null = null;
  const guard = () => {
    if (closed) throw new Error("staging_store_closed");
    if (failed) throw failure;
  };
  const read = async (receipt: Receipt, maximum: number) => {
    if (receipt.bytes > maximum) throw new Error("staging_object_size_invalid");
    const value = await readFile(receipt.path);
    if (value.byteLength !== receipt.bytes || sha256(value) !== receipt.digest) {
      throw new Error("staging_object_hash_invalid");
    }
    return new Uint8Array(value);
  };
  const flush = async (): Promise<void> => {
    guard();
    if (flight) return flight;
    flight = (async () => {
      while (writes.size || pending.size) {
        const localWrites = await Promise.allSettled([...writes.values()]);
        const localFailure = localWrites.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (localFailure) throw localFailure.reason;
        const batch = [...pending.entries()];
        await mapBounded(batch, 8, async ([key, receipt]) => {
          const value = await read(receipt, receipt.bytes);
          if (!await hasIdenticalStoredObject(remote, key, value)) {
            try {
              await runBoundedArtifactIO(remote, () => remote.putConditional(key, value,
                receipt.metadata, { ifNoneMatch: "*" }));
            } catch (error) {
              if (!(error instanceof Error) || error.message !== "r2_precondition_failed") throw error;
              const existing = await runBoundedArtifactIO(remote, () => remote.get(key, value.byteLength));
              if (!existing || existing.byteLength !== value.byteLength || sha256(existing) !== receipt.digest
                || existing.some((byte, index) => byte !== value[index])) throw new Error("staging_creation_race_invalid");
            }
          }
          pending.delete(key);
        });
      }
    })().catch((error: unknown) => { failed = true; failure = error; throw error; })
      .finally(() => { flight = null; });
    return flight;
  };
  const stage = async (key: string, value: Uint8Array, metadata: ObjectMetadata): Promise<string> => {
    guard();
    const digest = sha256(value), prior = records.get(key);
    if (prior) {
      const existing = await read(prior, value.byteLength);
      if (prior.digest !== digest || existing.some((byte, index) => byte !== value[index])) {
        throw new Error("immutable_object_hash_mismatch");
      }
      return `"${digest}"`;
    }
    if (objects >= maximumObjects
      || bytes + value.byteLength > maximumBytes) throw new Error("publisher_staging_budget_exceeded");
    bytes += value.byteLength;
    objects += 1;
    const receipt: Receipt = { path: join(directory, sha256(key)), bytes: value.byteLength, digest, metadata };
    await writeFile(receipt.path, value, { mode: 0o600, flag: "wx" });
    records.set(key, receipt); pending.set(key, receipt);
    return `"${digest}"`;
  };
  const store = new Proxy(remote, {
    get(target, key) {
      if (key === "get") return async (name: string, maximum = 64 * 1024 * 1024) => {
        guard();
        const local = records.get(name);
        return local ? read(local, maximum) : target.get(name, maximum);
      };
      if (key === "isKnownMissingImmutableObject") return (name: string) =>
        !records.has(name) && !writes.has(name) && target.isKnownMissingImmutableObject(name);
      if (key === "hasVerifiedArtifact") return (name: string, proof: VerifiedArtifact) => {
        const own = proofs.get(name);
        return own ? own.storedSha256 === proof.storedSha256 && own.storedBytes === proof.storedBytes
          && own.rawSha256 === proof.rawSha256 && own.rawBytes === proof.rawBytes : target.hasVerifiedArtifact(name, proof);
      };
      // A local construction receipt is not a remote ACK. Keep the proof maps
      // separate so flush cannot mistake an unuploaded artifact for remote data.
      if (key === "markVerifiedArtifact") return (name: string, proof: VerifiedArtifact) => { proofs.set(name, proof); };
      if (key === "putConditional") return async (name: string, value: Uint8Array,
        metadata: ObjectMetadata, condition: { ifMatch: string } | { ifNoneMatch: "*" }) => {
        guard();
        if (immutable(name) && "ifNoneMatch" in condition) {
          const existing = writes.get(name);
          if (existing) {
            await existing;
            return stage(name, value, metadata);
          }
          const task = stage(name, value, metadata);
          writes.set(name, task);
          try { return await task; }
          catch (error) { failed = true; failure = error; throw error; }
          finally { writes.delete(name); }
        }
        await flush();
        return target.putConditional(name, value, metadata, condition);
      };
      if (key === "put") return async (name: string, value: Uint8Array, metadata: ObjectMetadata) => {
        await flush(); return target.put(name, value, metadata);
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  registerArtifactIOAlias(store, remote);
  return {
    store, flush,
    stagedObjectCount: () => records.size,
    stagedBytes: () => bytes,
    close: async () => {
      closed = true;
      if (flight) await flight.catch(() => undefined);
      await Promise.allSettled(writes.values());
      records.clear(); pending.clear(); proofs.clear();
      await rm(directory, { recursive: true, force: true });
    }
  };
}
