import { PUBLIC_EPG_PREFIX } from "@vocaltv/public-epg-contract";
import type { ObjectMetadata, RetentionObjectStore } from "./encoding.js";

export const EXPANDED_PUBLIC_EPG_PREFIX = "public-epg/v2/";

/** Keep publisher descriptors logically v1 while isolating every physical
 * object, mutable lease, CAS pointer and retention operation from old clients. */
export class ExpandedPublicEPGObjectStore implements RetentionObjectStore {
  constructor(private readonly base: RetentionObjectStore,
    readonly publicationNamespace: "v2" | "v3" | "v4" | "v5" = "v2") {}

  get localOnly(): boolean {
    return (this.base as RetentionObjectStore & { localOnly?: unknown }).localOnly === true;
  }

  private get physicalPrefix(): string { return `public-epg/${this.publicationNamespace}/`; }

  private physicalKey(key: string): string {
    if (!key.startsWith(PUBLIC_EPG_PREFIX)
      || !/^public-epg\/v1\/[A-Za-z0-9._/-]{1,512}$/u.test(key)
      || key.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error("expanded_store_key_invalid");
    }
    return this.physicalPrefix + key.slice(PUBLIC_EPG_PREFIX.length);
  }

  private logicalKey(key: string): string {
    if (!key.startsWith(this.physicalPrefix)) throw new Error("expanded_store_listing_invalid");
    const logical = PUBLIC_EPG_PREFIX + key.slice(this.physicalPrefix.length);
    if (this.physicalKey(logical) !== key) throw new Error("expanded_store_listing_invalid");
    return logical;
  }

  get(key: string, maximumBytes?: number) {
    return this.base.get(this.physicalKey(key), maximumBytes);
  }

  getWithETag(key: string, maximumBytes: number) {
    return this.base.getWithETag(this.physicalKey(key), maximumBytes);
  }

  put(key: string, value: Uint8Array, metadata: ObjectMetadata) {
    return this.base.put(this.physicalKey(key), value, metadata);
  }

  putConditional(key: string, value: Uint8Array, metadata: ObjectMetadata,
    condition: { ifMatch: string } | { ifNoneMatch: "*" }) {
    return this.base.putConditional(this.physicalKey(key), value, metadata, condition);
  }

  async list(prefix: string, cursor?: string) {
    if (prefix !== PUBLIC_EPG_PREFIX) throw new Error("expanded_store_namespace_invalid");
    // A cursor is provider-owned (R2 token or LocalObjectStore physical key).
    // Pass it back unchanged; only object names are logical publisher inputs.
    const page = await this.base.list(this.physicalPrefix, cursor);
    return { objects: page.objects.map((object) => ({ ...object, key: this.logicalKey(object.key) })),
      ...(page.cursor === undefined ? {} : { cursor: page.cursor }) };
  }

  delete(keys: string[]) {
    if (!keys.length || keys.length > 1000) throw new Error("expanded_store_namespace_invalid");
    const physical = keys.map((key) => this.physicalKey(key));
    return this.base.delete(physical);
  }
}

export class SupplementPublicEPGObjectStore extends ExpandedPublicEPGObjectStore {
  constructor(base: RetentionObjectStore, namespace: "v3" | "v4" | "v5" = "v3") { super(base, namespace); }
}
