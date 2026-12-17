import test from "node:test";
import assert from "node:assert/strict";
import { boundGeneratedXML, MAX_SOURCE_XML_BYTES, XML_HEADER, XML_FOOTER } from "../src/generated-xml-budget.js";
import { mergeEditionXML } from "../src/provider-editions.js";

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
