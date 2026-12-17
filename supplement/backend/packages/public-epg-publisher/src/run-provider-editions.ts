import { readFile, writeFile } from "node:fs/promises";
import { auditedPlutoItaly, collectPlutoItaly, collectRakutenItaly } from "./provider-editions.js";

try {
  const output = process.argv[2];
  const provider = process.argv[3] ?? "rakuten";
  if (!output || provider !== "rakuten" && provider !== "pluto"
    || provider === "pluto" && (process.argv.length !== 5 || !process.argv[4])) throw new Error("edition_output_invalid");
  const stage = provider === "rakuten" ? await collectRakutenItaly()
    : await collectPlutoItaly(auditedPlutoItaly(JSON.parse(await readFile(process.argv[4]!, "utf8"))));
  await writeFile(output, JSON.stringify(stage), { flag: "wx" });
  process.stdout.write(JSON.stringify({ ok: true, editions: stage.editions.length }) + "\n");
} catch {
  process.stderr.write(JSON.stringify({ ok: false, error: "edition_collection_invalid_or_unavailable" }) + "\n");
  process.exitCode = 1;
}
