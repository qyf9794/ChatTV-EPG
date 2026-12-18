export const MAX_SOURCE_XML_BYTES = 16 * 1024 * 1024;
export const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?><tv>';
export const XML_FOOTER = "</tv>";

export type XMLBudgetAdjustment = {
  sourceID: string; originalBytes: number; bytes: number; descriptionsOmitted: number;
};

/** Only for the publisher's own escaped XML, never arbitrary upstream XML.
 * The generators serialize desc as an unadorned tag with no child markup. */
export function boundGeneratedXML(sourceID: string, body: string): {
  xml: Uint8Array; adjustment?: XMLBudgetAdjustment;
} {
  const encoder = new TextEncoder();
  const full = encoder.encode(body);
  const originalBytes = full.byteLength;
  if (originalBytes <= MAX_SOURCE_XML_BYTES) return { xml: full };
  const candidates = Array.from(body.matchAll(/<desc>[^<]*<\/desc>/gu), (tag) => ({
    start: tag.index, end: tag.index + tag[0].length, bytes: encoder.encode(tag[0]).byteLength
  }));
  candidates.sort((a, b) => b.bytes - a.bytes || a.start - b.start);
  let bytes = originalBytes;
  let count = 0;
  while (bytes > MAX_SOURCE_XML_BYTES && count < candidates.length) bytes -= candidates[count++]!.bytes;
  if (bytes > MAX_SOURCE_XML_BYTES) {
    throw new Error(`grabber_xml_size_invalid: ${sourceID}; essentialBytes=${bytes}; limit=${MAX_SOURCE_XML_BYTES}`);
  }
  const omitted = candidates.slice(0, count).sort((a, b) => a.start - b.start);
  const retained: string[] = [];
  let start = 0;
  for (const tag of omitted) {
    retained.push(body.slice(start, tag.start));
    start = tag.end;
  }
  retained.push(body.slice(start));
  const xml = encoder.encode(retained.join(""));
  if (xml.byteLength !== bytes) throw new Error("grabber_xml_size_invalid");
  return { xml, adjustment: { sourceID, originalBytes, bytes, descriptionsOmitted: count } };
}


export type GeneratedChannelXML = { channel: string; programmes: string[] };
export const MAX_GENERATED_SOURCE_XML_BYTES = 64 * 1024 * 1024;
export const MAX_GENERATED_SOURCE_XML_PARTS = 8;

export function checkGeneratedXMLPartitionBudget(parts: readonly Uint8Array[], maximumPartBytes = MAX_SOURCE_XML_BYTES): void {
  if (!parts.length || parts.length > MAX_GENERATED_SOURCE_XML_PARTS
    || parts.some((part) => !part.byteLength || part.byteLength > maximumPartBytes)
    || parts.reduce((total, part) => total + part.byteLength, 0) > MAX_GENERATED_SOURCE_XML_BYTES) {
    throw new Error("supplement_generated_xml_partition_budget");
  }
}

/** Whole channels are partitioned deterministically. This is only for already
 * validated generated supplement markup; public HTTP and client shard caps do not change. */
export function partitionGeneratedChannelXML(rows: readonly GeneratedChannelXML[], maximumPartBytes = MAX_SOURCE_XML_BYTES): Uint8Array[] {
  const encoder = new TextEncoder(), overhead = encoder.encode(XML_HEADER + XML_FOOTER).byteLength;
  const result: Uint8Array[] = [];
  let channels: string[] = [], programmes: string[] = [], bytes = overhead, total = 0;
  const flush = () => {
    if (!channels.length) return;
    const xml = encoder.encode(XML_HEADER + channels.join("") + programmes.join("") + XML_FOOTER);
    total += xml.byteLength;
    if (xml.byteLength !== bytes || result.length >= MAX_GENERATED_SOURCE_XML_PARTS || total > MAX_GENERATED_SOURCE_XML_BYTES) {
      throw new Error("supplement_generated_xml_partition_budget");
    }
    result.push(xml);
    channels = []; programmes = []; bytes = overhead;
  };
  for (const row of rows) {
    const shows = row.programmes.join("");
    const size = encoder.encode(row.channel + shows).byteLength;
    if (size + overhead > maximumPartBytes) throw new Error("supplement_generated_xml_channel_budget");
    if (bytes + size > maximumPartBytes) flush();
    channels.push(row.channel); programmes.push(shows); bytes += size;
  }
  flush();
  checkGeneratedXMLPartitionBudget(result, maximumPartBytes);
  return result;
}
