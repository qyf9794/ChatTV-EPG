import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { MAX_STAGE_BYTES } from "./grabber-stage.js";
import { LocalObjectStore } from "./local-store.js";
import { SupplementPublicEPGObjectStore } from "./namespace-store.js";
import { prepareSupplementXML, runSupplementPublisher } from "./supplement-publish.js";
import { r2StoreFromEnvironment } from "./s3-store.js";

let close = () => {};
let result: Awaited<ReturnType<typeof runSupplementPublisher>> | undefined;
let failure: string | undefined;
let transportCleanupError: string | null = null;
try {
  const args = process.argv.slice(2);
  let stageFile: string | undefined;
  let localStorePath: string | undefined;
  let sourceLocalProbeCandidateKey: string | undefined;
  let sourceLocalCacheAssembly = false;
  let localBulkRosterPath: string | undefined;
  let extendedV4RosterPath: string | undefined;
  let publishProviderEditions = false;
  let rakutenStageFile: string | undefined;
  let plutoItalyStageFile: string | undefined;
  for (let index = 0; index < args.length;) {
    const flag = args[index]!;
    if (flag === "--provider-editions-v5") {
      if (publishProviderEditions) throw new Error("publisher_arguments_invalid");
      publishProviderEditions = true;
      index++;
      continue;
    }
    if (flag === "--source-local-cache-assembly") {
      if (sourceLocalCacheAssembly) throw new Error("publisher_arguments_invalid");
      sourceLocalCacheAssembly = true;
      index++;
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error("publisher_arguments_invalid");
    if (flag === "--stage-file" && stageFile === undefined) stageFile = value;
    else if (flag === "--local-bulk-roster" && localBulkRosterPath === undefined) localBulkRosterPath = value;
    else if (flag === "--pluto-italy-stage-file" && plutoItalyStageFile === undefined) plutoItalyStageFile = value;
    else if (flag === "--rakuten-stage-file" && rakutenStageFile === undefined) rakutenStageFile = value;
    else if (flag === "--extended-v4-roster" && extendedV4RosterPath === undefined) extendedV4RosterPath = value;
    else if (flag === "--local-store" && localStorePath === undefined) localStorePath = value;
    else if (flag === "--source-local-probe-candidate-key" && sourceLocalProbeCandidateKey === undefined) {
      sourceLocalProbeCandidateKey = value;
    } else throw new Error("publisher_arguments_invalid");
    index += 2;
  }
  if (!stageFile || publishProviderEditions && extendedV4RosterPath === undefined || (rakutenStageFile || plutoItalyStageFile) && !publishProviderEditions) throw new Error("publisher_arguments_invalid");
  if (extendedV4RosterPath !== undefined
    && (localBulkRosterPath !== undefined || sourceLocalProbeCandidateKey !== undefined || sourceLocalCacheAssembly)) {
    throw new Error("extended_v4_scope_invalid");
  }
  if (localBulkRosterPath !== undefined && (localStorePath === undefined
    || sourceLocalProbeCandidateKey !== undefined || sourceLocalCacheAssembly)) {
    throw new Error("bulk_acceptance_requires_local_store");
  }
  if (sourceLocalCacheAssembly && localStorePath === undefined) {
    throw new Error("supplement_source_local_cache_assembly_requires_local_store");
  }
  if (sourceLocalProbeCandidateKey !== undefined && localStorePath === undefined) {
    throw new Error("supplement_source_local_probe_requires_local_store");
  }
  if (sourceLocalCacheAssembly && sourceLocalProbeCandidateKey !== undefined) {
    throw new Error("supplement_source_local_cache_assembly_scope_invalid");
  }
  const path = resolve(stageFile);
  if (statSync(path).size > MAX_STAGE_BYTES) throw new Error("grabber_stage_size_invalid");
  const stageBytes = readFileSync(path);
  const rosterFile = extendedV4RosterPath ?? localBulkRosterPath
    ?? new URL("../../../tools/public-epg-grabber-pilot/priority-candidates.json", import.meta.url);
  if (statSync(rosterFile).size > 2 * 1024 * 1024) throw new Error("grabber_roster_size_invalid");
  const rosterBytes = readFileSync(rosterFile);
  const readEdition = (path: string | undefined, name: string) => {
    if (path === undefined) return undefined;
    if (statSync(path).size > 4 * 1024 * 1024) throw new Error(name);
    return readFileSync(path);
  };
  const rakutenStageBytes = readEdition(rakutenStageFile, "rakuten_stage_size");
  const plutoItalyStageBytes = readEdition(plutoItalyStageFile, "pluto_italy_stage_size");
  const namespace = extendedV4RosterPath === undefined ? "v3" : publishProviderEditions ? "v5" : "v4";
  const inputs = { stageBytes, rosterBytes, rakutenStageBytes, plutoItalyStageBytes,
    localBulkAcceptance: localBulkRosterPath !== undefined, sourceLocalProbeCandidateKey, sourceLocalCacheAssembly };
  // Validate the final provider merge, not just intermediate files, before creating the production transport.
  const { partitionedSourceBytes } = prepareSupplementXML(inputs, namespace, Date.now(), localStorePath !== undefined);
  if (partitionedSourceBytes.length) process.stdout.write(JSON.stringify({ partitionedSourceBytes }) + "\n");
  const base = localStorePath !== undefined ? new LocalObjectStore(resolve(localStorePath)) : r2StoreFromEnvironment();
  if ("close" in base) close = () => base.close();
  result = await runSupplementPublisher({ store: new SupplementPublicEPGObjectStore(base, namespace), ...inputs,
    onProgress: (progress) => process.stdout.write(JSON.stringify({ progress: true, ...progress }) + "\n") });
} catch (error) {
  failure = error instanceof Error && /^[a-z0-9_:-]{1,80}$/iu.test(error.message)
    ? error.message : "supplement_publisher_failed";
  process.exitCode = 1;
} finally {
  try { close(); } catch { transportCleanupError = "supplement_transport_cleanup_failed"; }
}
if (result) process.stdout.write(JSON.stringify({ ok: true, ...result,
  maintenanceCompleted: result.maintenanceCompleted && transportCleanupError === null,
  transportCleanupCompleted: transportCleanupError === null, transportCleanupError }) + "\n");
else process.stderr.write(JSON.stringify({ ok: false, error: failure ?? "supplement_publisher_failed",
  transportCleanupCompleted: transportCleanupError === null, transportCleanupError }) + "\n");
