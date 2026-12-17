import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { grabberStageXML } from "./grabber-stage.js";
import { LocalObjectStore } from "./local-store.js";
import { ExpandedPublicEPGObjectStore } from "./namespace-store.js";
import { runPublisher } from "./publish.js";
import { r2StoreFromEnvironment } from "./s3-store.js";

let close = () => {};
try {
  const args = process.argv.slice(2);
  if ((args.length !== 2 && args.length !== 4) || args[0] !== "--stage-file"
    || (args.length === 4 && args[2] !== "--local-store")) throw new Error("publisher_arguments_invalid");
  const roster = readFileSync(new URL("../../../tools/public-epg-grabber-pilot/legacy-v2-candidates.json", import.meta.url));
  const grabberXML = grabberStageXML(readFileSync(resolve(args[1]!)), roster);
  const base = args.length === 4 ? new LocalObjectStore(resolve(args[3]!)) : r2StoreFromEnvironment();
  if ("close" in base) close = () => base.close();
  const result = await runPublisher({
    store: new ExpandedPublicEPGObjectStore(base), grabberXML,
    onProgress: (progress) => process.stdout.write(JSON.stringify({ progress: true, ...progress }) + "\n")
  });
  process.stdout.write(JSON.stringify({ ok: true, namespace: "v2", ...result }) + "\n");
} catch (error) {
  const reason = error instanceof Error && /^[a-z0-9_:-]{1,80}$/iu.test(error.message)
    ? error.message : "expanded_publisher_failed";
  process.stderr.write(JSON.stringify({ ok: false, error: reason }) + "\n");
  process.exitCode = 1;
} finally { close(); }
