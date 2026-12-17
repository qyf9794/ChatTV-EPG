import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SOURCE_LOCAL_UPSTREAM_REPOSITORY = "iptv-org/epg";
export const SOURCE_LOCAL_UPSTREAM_COMMIT = "3feb97ea3c6b1d5e8eaee468e55ff29392c74269";
export const SOURCE_LOCAL_MAX_CANDIDATES = 1536;
export const SOURCE_LOCAL_MARKETS = Object.freeze([
  Object.freeze({ market: "us", channelPath: "sites/pluto.tv/pluto.tv_us.channels.xml" }),
  Object.freeze({ market: "ca", channelPath: "sites/pluto.tv/pluto.tv_ca.channels.xml" }),
  Object.freeze({ market: "uk", channelPath: "sites/pluto.tv/pluto.tv_uk.channels.xml" }),
  Object.freeze({ market: "dk", channelPath: "sites/pluto.tv/pluto.tv_dk.channels.xml" }),
  Object.freeze({ market: "no", channelPath: "sites/pluto.tv/pluto.tv_no.channels.xml" }),
  Object.freeze({ market: "se", channelPath: "sites/pluto.tv/pluto.tv_se.channels.xml" }),
  Object.freeze({ market: "es", channelPath: "sites/pluto.tv/pluto.tv_es.channels.xml" }),
  Object.freeze({ market: "it", channelPath: "sites/pluto.tv/pluto.tv_it.channels.xml" })
]);
const SOURCE_LOCAL_CHANNEL_ID = /^source-local:pluto\.tv:(?:us|ca|uk|dk|no|se|es|it):([a-f0-9]{24})$/u;
const SITE_ID = /^[a-f0-9]{24}$/u;
const LANGUAGE = /^[a-z]{2,3}$/u;

function localChannelID(market, siteID) {
  const value = `source-local:pluto.tv:${market}:${siteID}`;
  if (!SOURCE_LOCAL_CHANNEL_ID.test(value)) throw new Error("source_local_channel_id_invalid");
  return value;
}

export function generateSourceLocalRoster({ channelPaths, parseChannelsXML, readChannelFile }) {
  if (typeof parseChannelsXML !== "function" || typeof readChannelFile !== "function") {
    throw new Error("source_local_roster_inputs_invalid");
  }
  if (channelPaths !== undefined && (!Array.isArray(channelPaths)
    || SOURCE_LOCAL_MARKETS.some(({ channelPath }) => !channelPaths.includes(channelPath)))) {
    throw new Error("source_local_roster_market_paths_required");
  }
  const candidates = [];
  let blankRowsScanned = 0, invalidSiteIDRows = 0;
  const marketAudits = [];
  const siteIDs = new Set();
  const allMarketsBySiteID = new Map();
  for (const { market, channelPath } of SOURCE_LOCAL_MARKETS) {
    const channels = parseChannelsXML(readChannelFile(channelPath));
    if (!Array.isArray(channels) || channels.length > 100_000) throw new Error("source_local_roster_channels_invalid");
    let marketBlankRows = 0, marketValidRows = 0, marketInvalidIDs = 0;
    for (const channel of channels) {
      if (channel?.site === "pluto.tv" && SITE_ID.test(channel.site_id ?? "")) {
        const markets = allMarketsBySiteID.get(channel.site_id) ?? new Set();
        markets.add(market);
        allMarketsBySiteID.set(channel.site_id, markets);
      }
      if (!channel || channel.site !== "pluto.tv" || channel.xmltv_id !== "") continue;
      blankRowsScanned += 1;
      marketBlankRows += 1;
      if (!SITE_ID.test(channel.site_id ?? "")) {
        invalidSiteIDRows += 1;
        marketInvalidIDs += 1;
        continue;
      }
      if (siteIDs.has(channel.site_id)) throw new Error("source_local_roster_ambiguous_site_id");
      siteIDs.add(channel.site_id);
      const language = typeof channel.lang === "string" ? channel.lang.toLowerCase() : "";
      candidates.push({
        sourceID: "iptv-org:grabber:pluto.tv",
        sourcePriority: 19,
        site: "pluto.tv",
        channelPath,
        siteID: channel.site_id,
        xmltvChannelID: localChannelID(market, channel.site_id),
        upstreamXMLTVID: "",
        sourceLocalIdentity: { provider: "pluto.tv", market, siteID: channel.site_id },
        languageCodes: LANGUAGE.test(language) ? [language] : [],
        // The pinned public row has no category relation. Do not infer one from
        // display-name similarity or from any private/local channel group.
        categoryIDs: []
      });
      marketValidRows += 1;
    }
    marketAudits.push({ market, channelPath, blankRowsScanned: marketBlankRows,
      sourceLocalCandidatesAvailable: marketValidRows, selectedCandidates: marketValidRows,
      omittedCandidates: 0, invalidSiteIDRows: marketInvalidIDs });
  }
  if (!candidates.length || candidates.length > SOURCE_LOCAL_MAX_CANDIDATES) {
    throw new Error("source_local_roster_candidate_limit");
  }
  if (candidates.some(row => allMarketsBySiteID.get(row.siteID)?.size !== 1)) {
    throw new Error("source_local_roster_ambiguous_site_id");
  }
  const identities = candidates.map((row) => row.xmltvChannelID);
  if (new Set(identities).size !== identities.length) {
    throw new Error("source_local_roster_duplicate");
  }
  const sourceLocalCandidatesAvailable = candidates.length;
  return {
    audit: {
      generatorVersion: 2,
      policy: "all-valid-blank-xmltv-id-rows-from-eight-pinned-pluto-market-files",
      maxCandidates: SOURCE_LOCAL_MAX_CANDIDATES,
      blankRowsScanned,
      invalidSiteIDRows,
      sourceLocalCandidatesAvailable,
      selectedCandidates: candidates.length,
      omittedCandidates: 0,
      markets: marketAudits,
      categories: "unclassified; no public category relation is declared for blank rows"
    },
    candidates
  };
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--upstream-dir") options.upstreamDir = argv[++index];
    else if (argv[index] === "--write-preset") options.writePreset = true;
    else if (argv[index] === "--check") options.check = true;
    else throw new Error("source_local_roster_argument_invalid");
  }
  if (!options.upstreamDir || options.writePreset === options.check) throw new Error("source_local_roster_argument_missing");
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const options = parseArguments(process.argv.slice(2));
  const upstreamRoot = resolve(options.upstreamDir);
  const actualCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: upstreamRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
  }).trim();
  if (actualCommit !== SOURCE_LOCAL_UPSTREAM_COMMIT) throw new Error("source_local_upstream_revision_mismatch");
  const presetPath = new URL("./priority-candidates.json", import.meta.url);
  const preset = JSON.parse(readFileSync(presetPath, "utf8"));
  if (preset.upstreamRepository !== SOURCE_LOCAL_UPSTREAM_REPOSITORY
    || preset.upstreamCommit !== SOURCE_LOCAL_UPSTREAM_COMMIT) throw new Error("source_local_preset_revision_mismatch");
  const require = createRequire(join(upstreamRoot, "package.json"));
  const { EPGGrabber } = require("epg-grabber");
  const generated = generateSourceLocalRoster({
    parseChannelsXML: EPGGrabber.parseChannelsXML,
    readChannelFile: (path) => readFileSync(join(upstreamRoot, path), "utf8")
  });
  if (options.check) {
    if (JSON.stringify(preset.sourceLocalAudit) !== JSON.stringify(generated.audit)
      || JSON.stringify(preset.sourceLocalCandidates) !== JSON.stringify(generated.candidates)) {
      throw new Error("source_local_roster_out_of_date");
    }
  } else {
    preset.sourceLocalAudit = generated.audit;
    preset.sourceLocalCandidates = generated.candidates;
    const target = fileURLToPath(presetPath);
    const temporary = `${target}.tmp`;
    writeFileSync(temporary, JSON.stringify(preset));
    renameSync(temporary, target);
  }
  process.stdout.write(JSON.stringify({ ok: true, sourceLocalAudit: generated.audit,
    sourceLocalCandidates: generated.candidates.length }) + "\n");
}
