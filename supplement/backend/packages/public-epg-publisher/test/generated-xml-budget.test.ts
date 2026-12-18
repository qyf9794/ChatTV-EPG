import test from "node:test";
import assert from "node:assert/strict";
import { checkGeneratedXMLPartitionBudget, partitionGeneratedChannelXML, boundGeneratedXML, MAX_SOURCE_XML_BYTES, XML_HEADER, XML_FOOTER } from "../src/generated-xml-budget.js";
import { mergeEditionXML } from "../src/provider-editions.js";
import { publicEpgGrabberSources } from "../src/sources.js";
import { buildPartitionedSupplementIndex } from "../src/supplement-publish.js";
import { MemoryObjectStore } from "./fixtures.js";

const header = '<programme channel="one" start="20261217230000 +0000" stop="20261218000000 +0000"><title>Title</title>';
const artworkAndEnd = '<icon src="https://images.example.com/image.jpg"/></programme>';
const make = (description: string) => header + description + artworkAndEnd;
const content = (body: string) => XML_HEADER + body + XML_FOOTER;
const bytes = (text: string) => Buffer.from(text, "utf8");

test("serialized UTF-8 overflow removes the largest description only, preserving mandatory markup", () => {
  const small = "<desc>简介</desc>", big = "<desc>" + "劇&amp;".repeat(400) + "</desc>";
  const padding = " ".repeat(MAX_SOURCE_XML_BYTES - bytes(content(make(small) + make("") + make(""))).length);
  const expected = content(padding + make(small) + make("") + make(""));
  assert.equal(bytes(expected).length, MAX_SOURCE_XML_BYTES);
  const result = boundGeneratedXML("fixture", content(padding + make(small) + make(big) + make("")));
  assert.equal(Buffer.from(result.xml).toString(), expected);
  assert.deepEqual(result.adjustment, { sourceID: "fixture",
    originalBytes: MAX_SOURCE_XML_BYTES + bytes(big).length,
    bytes: MAX_SOURCE_XML_BYTES, descriptionsOmitted: 1 });
  assert.equal(boundGeneratedXML("fixture", expected).adjustment, undefined);
  assert.throws(() => boundGeneratedXML("fixture", expected.replace(small, " ".repeat(bytes(small).length)) + " "), /grabber_xml_size_invalid: fixture; essentialBytes=16777217/u);
});

test("two individually bounded editions still fit after their generated XML is merged", () => {
  const oldDescription = "<desc>" + "&apos;".repeat(600) + "</desc>";
  const plutoArtwork = '<icon src="https://images.example.com/italy.jpg"/></programme>';
  const italy = header.replace('channel="one"', 'channel="source-local:pluto.tv:it:italy"') + "<desc>Italy</desc>" + plutoArtwork;
  const pad = " ".repeat(MAX_SOURCE_XML_BYTES - bytes(content(make(oldDescription))).length);
  const base = bytes(content(pad + make(oldDescription)));
  const edition = bytes(content(italy));
  assert.equal(base.byteLength, MAX_SOURCE_XML_BYTES);
  const result = mergeEditionXML(base, edition);
  assert.equal(Buffer.from(result.xml).toString(), content(pad + make("") + italy));
  assert.equal(result.adjustment?.descriptionsOmitted, 1);
  assert.ok(result.xml.byteLength <= MAX_SOURCE_XML_BYTES);
});

test("generic partitions keep an entire channel, including descriptions and artwork, within each input cap", () => {
  const programme = (id: string) => make("<desc>Original &amp; Italiano</desc>").replace('channel="one"', `channel="${id}"`);
  const rows = ["one", "two", "three"].map(id => ({
    channel: `<channel id="${id}"><display-name>${id}</display-name></channel>`, programmes: [programme(id)]
  }));
  const limit = Buffer.byteLength(content(rows[2]!.channel + rows[2]!.programmes[0]!));
  const parts = partitionGeneratedChannelXML(rows, limit);
  assert.deepEqual(parts.map(p => Buffer.from(p).toString()),
    rows.map(row => content(row.channel + row.programmes[0]!)));
  assert.ok(parts.every(p => p.byteLength <= limit));
  assert.throws(() => partitionGeneratedChannelXML(rows, limit - 1), /supplement_generated_xml_channel_budget/u);
  assert.throws(() => checkGeneratedXMLPartitionBudget(Array(9).fill(parts[0]), limit), /supplement_generated_xml_partition_budget/u);
});

test("a single source cannot publish the same channel from two generated XML partitions", async () => {
  const source = publicEpgGrabberSources.find(value => value.id === "iptv-org:grabber:pluto.tv")!;
  const xml = bytes(content('<channel id="one"><display-name>One</display-name></channel>' + make("<desc>One</desc>")));
  await assert.rejects(buildPartitionedSupplementIndex(new MemoryObjectStore(), source,
    [xml, xml], "a".repeat(64), [], async () => {}), /supplement_generated_xml_duplicate_channel/u);
});
