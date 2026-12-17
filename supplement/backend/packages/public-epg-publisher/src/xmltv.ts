import { SaxesParser } from "saxes";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";

export type FixedEpgSource = {
  id: string;
  publicURL: string;
  maximumCompressedBytes: number;
  maximumDecompressedBytes: number;
};

export type XMLTVChannel = { id: string; names: string[]; languages: string[] };
export type XMLTVProgramme = {
  xmltvChannelID: string;
  start: number;
  end: number;
  title: string;
  description: string | null;
  categories: string[];
  language: string | null;
  /** Direct programme artwork only; channel logos are never promoted here. */
  artworkURL?: string;
  /** Artwork source/type retained for public poster selection. */
  artworkType?: "icon" | "image" | "poster" | "backdrop" | "still";
  /** Bounded, direct descriptive XMLTV values. Private and unknown XML is excluded. */
  programmeDetails?: Record<string, ProgrammeDetail[]>;
  deduplicationKey: string;
};
type ProgrammeDetail = { text: string; qualifier?: string };

const DIRECT_DETAIL_FIELDS = new Set([
  "sub-title", "original-title", "date", "episode-num", "keyword", "country",
  "language", "orig-language", "length"
]);
const CREDIT_DETAIL_FIELDS = new Set([
  "director", "actor", "writer", "adapter", "producer", "composer", "editor",
  "presenter", "commentator", "guest"
]);
const SERIALIZED_DETAIL_FIELDS = new Set([
  ...DIRECT_DETAIL_FIELDS, ...CREDIT_DETAIL_FIELDS, "rating", "star-rating"
]);
const MAX_DETAIL_VALUES_PER_KEY = 16;
const MAX_DETAIL_VALUES = 72;
const MAX_DETAIL_VALUE_BYTES = 1_024;
const MAX_DETAIL_TOTAL_BYTES = 8_192;
const ARTWORK_TYPES = ["icon", "image", "still", "backdrop", "poster"] as const;

export function artworkRank(item: Pick<XMLTVProgramme, "artworkType" | "artworkURL">): number {
  return item.artworkURL ? ARTWORK_TYPES.indexOf(item.artworkType ?? "icon") + 1 : 0;
}

/** Match the native artwork admission rule before retaining public source icons. */
export function safeProgrammeArtworkURL(value: unknown): string | null {
  if (typeof value !== "string" || !value || value !== value.trim()
    || new TextEncoder().encode(value).byteLength > 2_048
    || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password
      || url.hash || value.includes("#") || /[\s\\]/u.test(value)
      || new TextEncoder().encode(url.href).byteLength > 2_048) return null;
    if (value.includes("?")) {
      // Match the native Pluto series rule: only rendering options on a stable
      // public image are removable. Never normalize auth or arbitrary URLs.
      if (url.hostname !== "images.pluto.tv" || url.port
        || !/^\/series\/[a-fA-F0-9]{24}\/[a-zA-Z0-9_-]+\.jpg$/u.test(url.pathname)) return null;
      const allowedDimensions = (n: string, lo: number, hi: number) =>
        /^\d{1,5}$/u.test(n) && Number(n) >= lo && Number(n) <= hi;
      const entries = [...url.searchParams];
      if (!entries.length || new Set(entries.map(([key]) => key)).size !== entries.length
        || !entries.every(([key, v]) => {
          switch (key) {
            case "fill": return ["blur", "gradient", "solid"].includes(v);
            case "fit": return ["clamp", "clip", "crop", "fill", "fillmax", "max", "min", "scale"].includes(v);
            case "fm": return ["avif", "jpg", "pjpg", "png", "webp"].includes(v);
            case "h":
            case "w": return allowedDimensions(v, 1, 8192);
            case "q": return allowedDimensions(v, 0, 100);
            default: return false;
          }
        })) return null;
      url.search = "";
    }
    return url.href;
  } catch { return null; }
}

function text(value: unknown, maximum: number): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").slice(0, maximum);
}

function xmlEscape(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
}

/** Render only the allowlisted descriptive fields accepted by parseXMLTV. */
export function programmeDetailsMarkup(details?: Record<string, ProgrammeDetail[]>): string {
  if (!details) return "";
  let result = "";
  let totalValues = 0;
  let totalBytes = 0;
  const creditParts: string[] = [];
  for (const [key, rawValues] of Object.entries(details)) {
    if (!SERIALIZED_DETAIL_FIELDS.has(key) || !Array.isArray(rawValues)) continue;
    const attribute = key === "actor" ? "role" : key === "length" ? "units"
      : ["episode-num", "rating", "star-rating"].includes(key) ? "system" : "";
    for (const item of rawValues.slice(0, MAX_DETAIL_VALUES_PER_KEY)) {
      const clean = text(item?.text, MAX_DETAIL_VALUE_BYTES);
      const qualifier = attribute ? text(item?.qualifier, 96) : "";
      const bytes = Buffer.byteLength(clean) + Buffer.byteLength(qualifier);
      if (!clean || bytes > MAX_DETAIL_VALUE_BYTES
        || totalValues >= MAX_DETAIL_VALUES || totalBytes + bytes > MAX_DETAIL_TOTAL_BYTES) continue;
      totalValues += 1;
      totalBytes += bytes;
      const attributes = qualifier ? ` ${attribute}="${xmlEscape(qualifier)}"` : "";
      const escaped = xmlEscape(clean);
      const content = key === "rating" || key === "star-rating" ? `<value>${escaped}</value>` : escaped;
      const markup = `<${key}${attributes}>${content}</${key}>`;
      if (CREDIT_DETAIL_FIELDS.has(key)) creditParts.push(markup);
      else result += markup;
    }
  }
  if (creditParts.length) result += `<credits>${creditParts.join("")}</credits>`;
  return result;
}

/** Serialize admitted public programme artwork without losing typed poster priority. */
export function programmeArtworkMarkup(programme: Pick<XMLTVProgramme, "artworkURL" | "artworkType">): string {
  const artworkURL = safeProgrammeArtworkURL(programme.artworkURL);
  if (!artworkURL) return "";
  const encoded = xmlEscape(artworkURL);
  switch (programme.artworkType) {
    case "poster":
    case "backdrop":
    case "still": return `<image type="${programme.artworkType}">${encoded}</image>`;
    // Native readers retain a generic direct source image through the XMLTV icon element.
    case "image":
    case "icon":
    default: return `<icon src="${encoded}"/>`;
  }
}

function sameProgrammeTitle(left: string, right: string): boolean {
  const normalize = (value: string): string => value.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();
  return normalize(left) === normalize(right);
}

function xmltvChannelID(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 256 || value !== value.trim()
    || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return "";
  return value;
}

export function parseXmltvDate(value: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2})(\d{2}))?$/u.exec(value.trim());
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, sign, offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText), month = Number(monthText), day = Number(dayText);
  const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
  const local = Date.UTC(year, month - 1, day, hour, minute, second);
  const roundTrip = new Date(local);
  if (roundTrip.getUTCFullYear() !== year || roundTrip.getUTCMonth() !== month - 1 || roundTrip.getUTCDate() !== day) return null;
  if (!sign) return local;
  const offsetHour = Number(offsetHourText), offsetMinute = Number(offsetMinuteText);
  if (offsetHour > 23 || offsetMinute > 59) return null;
  const offset = (offsetHour * 60 + offsetMinute) * 60_000 * (sign === "+" ? 1 : -1);
  return local - offset;
}

export function sourceRevision(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function boundedXMLTVBody(source: FixedEpgSource, body: Uint8Array): Uint8Array {
  if (body.byteLength > source.maximumCompressedBytes) throw new Error("source_compressed_size_exceeded");
  let output: Uint8Array = body;
  if (/\.gz(?:$|\?)/iu.test(source.publicURL)) {
    try {
      output = gunzipSync(body, { maxOutputLength: source.maximumDecompressedBytes + 1 });
    } catch {
      throw new Error("source_gzip_invalid_or_oversized");
    }
  }
  if (output.byteLength > source.maximumDecompressedBytes) throw new Error("source_decompressed_size_exceeded");
  return output;
}

export function parseXMLTV(bytes: Uint8Array, onProgramme: (programme: XMLTVProgramme) => void): Map<string, XMLTVChannel> {
  const channels = new Map<string, XMLTVChannel>();
  const parser = new SaxesParser({ xmlns: false });
  let currentChannel: XMLTVChannel | null = null;
  let currentProgramme: Omit<XMLTVProgramme, "deduplicationKey"> | null = null;
  let field: { name: string; language: string | null; value: string; artworkPriority?: number;
    detailKey?: string; qualifier?: string; overflowed?: boolean } | null = null;
  let detailContainer = "";
  let detailSystem = "";
  let detailBytes = 0;
  let detailCount = 0;
  let depth = 0;
  let currentProgrammeDepth = 0;
  let currentProgrammeSubTitle: string | null = null;
  let currentArtworkPriority = 0;
  let rootSeen = false;
  let programmeCount = 0;
  let error: Error | null = null;

  parser.on("opentag", (tag) => {
    const attrs = tag.attributes as Record<string, string>;
    depth += 1;
    if (field) field = null; // Nested markup cannot supply a simple text field.
    if (tag.name === "tv") rootSeen = true;
    if (tag.name === "channel" && depth === 2) {
      const id = xmltvChannelID(attrs.id);
      currentChannel = id ? (channels.get(id) ?? { id, names: [], languages: [] }) : null;
    } else if (tag.name === "programme" && depth === 2) {
      currentProgramme = {
        xmltvChannelID: xmltvChannelID(attrs.channel),
        start: parseXmltvDate(attrs.start ?? "") ?? Number.NaN,
        end: parseXmltvDate(attrs.stop ?? "") ?? Number.NaN,
        title: "",
        description: null,
        categories: [],
        language: null
      };
      currentProgrammeDepth = depth;
      currentProgrammeSubTitle = null;
      currentArtworkPriority = 0;
      detailCount = 0;
      detailBytes = 0;
      detailContainer = "";
    } else if (currentProgramme && tag.name === "icon" && depth === currentProgrammeDepth + 1
      && currentArtworkPriority < 1) {
      const artworkURL = safeProgrammeArtworkURL(attrs.src);
      if (artworkURL) {
        currentProgramme.artworkURL = artworkURL;
        currentArtworkPriority = 1;
      }
    } else if (currentProgramme && tag.name === "image" && depth === currentProgrammeDepth + 1) {
      const type = typeof attrs.type === "string" ? attrs.type.trim().toLowerCase() : "";
      const artworkPriority = type === "poster" ? 5 : type === "backdrop" ? 4
        : type === "still" ? 3 : type === "" ? 2 : 0;
      if (artworkPriority > 0) {
        field = { name: "image", language: null, value: "", artworkPriority };
      }
    } else if (currentChannel && tag.name === "display-name") {
      field = { name: tag.name, language: text(attrs.lang ?? attrs["xml:lang"], 32) || null, value: "" };
    } else if (currentProgramme && depth === currentProgrammeDepth + 1) {
      detailContainer = tag.name;
      detailSystem = text(attrs.system, 40);
      if (DIRECT_DETAIL_FIELDS.has(tag.name) || ["title", "desc", "category"].includes(tag.name)) {
        field = { name: tag.name, language: text(attrs.lang ?? attrs["xml:lang"], 32) || null, value: "",
          detailKey: DIRECT_DETAIL_FIELDS.has(tag.name) ? tag.name : undefined,
          qualifier: tag.name === "length" ? text(attrs.units, 24) : tag.name === "episode-num" ? detailSystem : "" };
      }
    } else if (currentProgramme && depth === currentProgrammeDepth + 2) {
      if (detailContainer === "credits" && CREDIT_DETAIL_FIELDS.has(tag.name)) {
        field = { name: tag.name, language: null, value: "", detailKey: tag.name,
          qualifier: tag.name === "actor" ? text(attrs.role, 96) : "" };
      } else if ((detailContainer === "rating" || detailContainer === "star-rating") && tag.name === "value") {
        field = { name: tag.name, language: null, value: "", detailKey: detailContainer, qualifier: detailSystem };
      }
    }
  });

  const append = (value: string) => {
    if (!field) return;
    const maximum = field.name === "desc" ? 20_000 : field.detailKey ? MAX_DETAIL_VALUE_BYTES
      : field.name === "display-name" ? 256
      : field.name === "image" ? 2_048 : 512;
    const remaining = maximum - field.value.length;
    if (value.length > remaining) field.overflowed = true;
    if (remaining > 0) field.value += value.slice(0, remaining);
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", (tag) => {
    if (field && tag.name === field.name) {
      const value = text(field.value, field.name === "desc" ? 20_000
        : field.detailKey ? MAX_DETAIL_VALUE_BYTES
          : field.name === "display-name" ? 256 : 512);
      if (currentProgramme && field.detailKey && value && !field.overflowed && detailCount < MAX_DETAIL_VALUES) {
        const key = field.detailKey;
        const qualifier = field.qualifier;
        const bytes = Buffer.byteLength(value) + Buffer.byteLength(qualifier ?? "");
        const values = currentProgramme.programmeDetails?.[key] ?? [];
        if (bytes <= MAX_DETAIL_VALUE_BYTES && detailBytes + bytes <= MAX_DETAIL_TOTAL_BYTES
          && values.length < MAX_DETAIL_VALUES_PER_KEY && !values.some(item => item.text === value && item.qualifier === (qualifier || undefined))) {
          values.push(qualifier ? { text: value, qualifier } : { text: value });
          (currentProgramme.programmeDetails ??= {})[key] = values;
          detailCount += 1;
          detailBytes += bytes;
        }
      }
      if (currentChannel && field.name === "display-name" && value) {
        if (!currentChannel.names.includes(value) && currentChannel.names.length < 32) currentChannel.names.push(value);
        if (field.language && !currentChannel.languages.includes(field.language) && currentChannel.languages.length < 32) currentChannel.languages.push(field.language);
      } else if (currentProgramme && field.name === "title" && value && !currentProgramme.title) {
        currentProgramme.title = value;
        currentProgramme.language = field.language;
      } else if (currentProgramme && field.name === "desc" && value && !currentProgramme.description) {
        currentProgramme.description = value;
      } else if (currentProgramme && field.name === "sub-title" && value && !currentProgrammeSubTitle) {
        currentProgrammeSubTitle = value.replace(/\p{Surrogate}$/u, "").trimEnd();
      } else if (currentProgramme && field.name === "category" && value && currentProgramme.categories.length < 16 && !currentProgramme.categories.includes(value)) {
        currentProgramme.categories.push(value);
      } else if (currentProgramme && field.name === "image" && !field.overflowed && field.artworkPriority
        && field.artworkPriority > currentArtworkPriority) {
        const artworkURL = safeProgrammeArtworkURL(field.value.trim());
        if (artworkURL) {
          currentProgramme.artworkURL = artworkURL;
          currentArtworkPriority = field.artworkPriority;
          currentProgramme.artworkType = ARTWORK_TYPES[field.artworkPriority - 1];
        }
      }
      field = null;
    }
    if (depth === currentProgrammeDepth + 1) detailContainer = "";
    if (tag.name === "channel" && depth === 2 && currentChannel) {
      channels.set(currentChannel.id, currentChannel);
      currentChannel = null;
    }
    if (tag.name === "programme" && depth === currentProgrammeDepth && currentProgramme) {
      const item = currentProgramme;
      currentProgramme = null;
      if (!item.description && currentProgrammeSubTitle && !sameProgrammeTitle(item.title, currentProgrammeSubTitle)) {
        item.description = currentProgrammeSubTitle;
      }
      currentProgrammeSubTitle = null;
      if (item.xmltvChannelID && item.title && Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start) {
        const key = createHash("sha256").update(JSON.stringify([
          item.xmltvChannelID, item.start, item.end, item.title, item.description,
          item.categories, item.language
        ])).digest("hex");
        onProgramme({ ...item, deduplicationKey: key });
        programmeCount += 1;
      }
    }
    depth = Math.max(0, depth - 1);
  });
  parser.on("error", (value) => { error = value; });

  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    const chunkSize = 64 * 1024;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      parser.write(decoder.decode(bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize)), { stream: true }));
      if (error) throw new Error("source_xml_invalid");
    }
    parser.write(decoder.decode());
    parser.close();
  } catch {
    throw new Error("source_xml_invalid");
  }
  if (error || !rootSeen || currentChannel || currentProgramme || programmeCount === 0) {
    throw new Error("source_xml_incomplete");
  }
  return channels;
}
