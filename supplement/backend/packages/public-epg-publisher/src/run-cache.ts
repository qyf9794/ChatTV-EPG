import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Run-owned public bytes only. Large bodies do not evict small graph nodes.
 * Disk receipts are hints, never a substitute for consumer hash/schema checks. */
export class PublisherRunCache {
  private readonly memory = new Map<string, Uint8Array>();
  private readonly disk = new Map<string, { path: string; bytes: number; digest: string }>();
  private memoryBytes = 0;
  private diskBytes = 0;
  private directory: string | null = null;
  constructor(private readonly memoryLimit = 128 * 1024 * 1024,
    private readonly diskLimit = 512 * 1024 * 1024,
    private readonly smallObjectLimit = 64 * 1024) {}

  get(key: string, maximumBytes: number): Uint8Array | null {
    const bytes = this.memory.get(key);
    if (bytes) {
      if (bytes.byteLength > maximumBytes) return null;
      this.memory.delete(key); this.memory.set(key, bytes);
      return new Uint8Array(bytes);
    }
    const receipt = this.disk.get(key);
    if (!receipt || receipt.bytes > maximumBytes) return null;
    try {
      const value = readFileSync(receipt.path);
      if (value.byteLength === receipt.bytes && this.digest(value) === receipt.digest) return new Uint8Array(value);
    } catch { /* A lost local hint falls back to the authoritative object store. */ }
    this.disk.delete(key); this.diskBytes -= receipt.bytes;
    try { rmSync(receipt.path, { force: true }); } catch { /* run cleanup owns the directory */ }
    return null;
  }

  put(key: string, value: Uint8Array): void {
    if (this.memory.has(key) || this.disk.has(key)) return;
    if (value.byteLength <= this.smallObjectLimit && value.byteLength <= this.memoryLimit) {
      while (this.memoryBytes + value.byteLength > this.memoryLimit) {
        const oldest = this.memory.entries().next().value;
        if (!oldest) break;
        this.memory.delete(oldest[0]); this.memoryBytes -= oldest[1].byteLength;
      }
      this.memory.set(key, new Uint8Array(value)); this.memoryBytes += value.byteLength;
    } else if (value.byteLength <= this.diskLimit - this.diskBytes) {
      try {
        this.directory ??= mkdtempSync(join(tmpdir(), "public-epg-run-cache-"));
        const path = join(this.directory, this.digest(new TextEncoder().encode(key)));
        writeFileSync(path, value, { mode: 0o600, flag: "wx" });
        this.disk.set(key, { path, bytes: value.byteLength, digest: this.digest(value) });
        this.diskBytes += value.byteLength;
      } catch { /* Cache pressure cannot prevent authoritative publication. */ }
    }
  }

  close(): void {
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
    this.directory = null; this.memory.clear(); this.disk.clear();
    this.memoryBytes = 0; this.diskBytes = 0;
  }

  private digest(value: Uint8Array): string {
    return createHash("sha256").update(value).digest("hex");
  }
}
