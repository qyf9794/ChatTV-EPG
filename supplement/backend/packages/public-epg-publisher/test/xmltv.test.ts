import assert from "node:assert/strict";
import { test } from "node:test";
import { parseXMLTV, programmeArtworkMarkup, safeProgrammeArtworkURL } from "../src/xmltv.js";

test("programme artwork admission is bounded credential-free HTTPS without queries or fragments", () => {
  assert.equal(safeProgrammeArtworkURL("https://images.example/posters/film.jpg"),
    "https://images.example/posters/film.jpg");
  const values = [
    "http://images.example/poster.jpg",
    "//images.example/poster.jpg",
    "https://user@images.example/poster.jpg",
    "https://images.example/poster.jpg?size=large",
    "https://images.example/poster.jpg#cover",
    "https://images.example/poster.jpg?",
    "https://images.example/poster.jpg#",
    "https://images.example/" + "p".repeat(2_050) + ".jpg",
    " https://images.example/poster.jpg",
    "https://images.example/poster.jpg\n"
  ];
  for (const value of values) assert.equal(safeProgrammeArtworkURL(value), null, value.slice(0, 80));
});

test("XMLTV accepts only a safe direct programme icon, never a channel or nested icon", () => {
  const xml = [
    "<tv>",
    "<channel id=\"news@en\"><icon src=\"https://images.example/channel-logo.png\"/><display-name>News</display-name></channel>",
    "<programme start=\"20261202090000 +0000\" stop=\"20261202100000 +0000\" channel=\"news@en\">",
    "<title>Direct artwork</title><icon src=\"https://images.example/programme-poster.png\"/>",
    "</programme>",
    "<programme start=\"20261202100000 +0000\" stop=\"20261202110000 +0000\" channel=\"news@en\">",
    "<title>Unsafe artwork</title><icon src=\"https://images.example/poster.png?token=private\"/>",
    "</programme>",
    "<programme start=\"20261202110000 +0000\" stop=\"20261202120000 +0000\" channel=\"news@en\">",
    "<title>Nested image</title><episode-num system=\"onscreen\"><icon src=\"https://images.example/nested.png\"/></episode-num>",
    "</programme>",
    "</tv>"
  ].join("");
  const programmes: Array<{ title: string; artworkURL?: string }> = [];
  const channels = parseXMLTV(new TextEncoder().encode(xml), (programme) => programmes.push(programme));

  assert.deepEqual([...channels.keys()], ["news@en"]);
  assert.deepEqual(programmes.map((programme) => programme.artworkURL), [
    "https://images.example/programme-poster.png", undefined, undefined
  ]);
});

test("only a bounded direct sub-title fills an absent description without changing event identity", () => {
  const programme = (start: string, stop: string, title: string, details: string) =>
    `<programme start="${start} +0000" stop="${stop} +0000" channel="sports@hd">`
    + `<title>${title}</title>${details}</programme>`;
  const xml = "<tv>"
    + programme("20261202090000", "20261202100000", "Rugby final",
      "<sub-title>New Zealand &amp; South Africa &lt;final&gt;</sub-title>")
    + programme("20261202100000", "20261202110000", "Source description wins",
      "<sub-title>Episode name</sub-title><desc>Provider synopsis</desc>")
    + programme("20261202110000", "20261202120000", "Nested metadata",
      "<episode-num><sub-title>nested event detail</sub-title></episode-num>")
    + programme("20261202120000", "20261202130000", "Repeated title", "<sub-title>Repeated title</sub-title>")
    + programme("20261202130000", "20261202140000", "Bounded subtitle",
      `<sub-title>${"x".repeat(1_023)}😀</sub-title>`)
    + "</tv>";
  const parsed: Array<{ title: string; start: number; end: number; description: string | null }> = [];

  parseXMLTV(new TextEncoder().encode(xml), ({ title, start, end, description }) =>
    parsed.push({ title, start, end, description }));

  assert.deepEqual(parsed.map(({ title, description }) => [title, description]), [
    ["Rugby final", "New Zealand & South Africa <final>"],
    ["Source description wins", "Provider synopsis"],
    ["Nested metadata", null],
    ["Repeated title", null],
    ["Bounded subtitle", "x".repeat(1_023)]
  ]);
  assert.deepEqual(parsed.map(({ start, end }) => [start, end]), [
    [Date.parse("2026-12-02T09:00:00Z"), Date.parse("2026-12-02T10:00:00Z")],
    [Date.parse("2026-12-02T10:00:00Z"), Date.parse("2026-12-02T11:00:00Z")],
    [Date.parse("2026-12-02T11:00:00Z"), Date.parse("2026-12-02T12:00:00Z")],
    [Date.parse("2026-12-02T12:00:00Z"), Date.parse("2026-12-02T13:00:00Z")],
    [Date.parse("2026-12-02T13:00:00Z"), Date.parse("2026-12-02T14:00:00Z")]
  ]);
});

test("direct typed programme images use poster, backdrop, still, untyped, then icon priority", () => {
  const xml = [
    "<tv>",
    "<programme start=\"20261202090000 +0000\" stop=\"20261202100000 +0000\" channel=\"news@en\">",
    "<title>Poster priority</title><icon src=\"https://images.example/icon.png\"/>",
    "<image type=\"still\">https://images.example/still.png</image>",
    "<image type=\"backdrop\">https://images.example/backdrop.png</image>",
    "<image type=\"poster\">https://images.example/poster.png</image>",
    "<image type=\"poster\">https://images.example/later-poster.png</image>",
    "</programme>",
    "<programme start=\"20261202100000 +0000\" stop=\"20261202110000 +0000\" channel=\"news@en\">",
    "<title>Untyped priority</title><icon src=\"https://images.example/icon.png\"/>",
    "<image>https://images.example/untyped.png</image>",
    "</programme>",
    "<programme start=\"20261202110000 +0000\" stop=\"20261202120000 +0000\" channel=\"news@en\">",
    "<title>Unsafe poster falls back</title>",
    "<image type=\"poster\">https://images.example/poster.png?token=private</image>",
    "<image type=\"backdrop\">https://images.example/backdrop.png</image>",
    "<ratings><icon src=\"https://images.example/rating.png\"/><image type=\"poster\">https://images.example/nested.png</image></ratings>",
    "</programme>",
    "</tv>"
  ].join("");
  const programmes: Array<{ title: string; artworkURL?: string }> = [];
  parseXMLTV(new TextEncoder().encode(xml), programme => programmes.push(programme));
  assert.deepEqual(programmes.map(programme => programme.artworkURL), [
    "https://images.example/poster.png",
    "https://images.example/untyped.png",
    "https://images.example/backdrop.png"
  ]);
  assert.equal(programmeArtworkMarkup({ artworkURL: programmes[1]!.artworkURL, artworkType: "image" }),
    '<icon src="https://images.example/untyped.png"/>');
});
