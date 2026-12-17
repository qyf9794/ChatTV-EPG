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
