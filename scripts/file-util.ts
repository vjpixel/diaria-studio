/**
 * file-util.ts (#16362) — operações de arquivo que os playbooks faziam com
 * `node -e` (fora do allow list desde o #16362).
 *
 *   npx tsx scripts/file-util.ts --realpath <path>             → caminho real (junction resolvida)
 *   npx tsx scripts/file-util.ts --decode-base64 <in> --out <out>
 */

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "file-util.ts"); // #17821

export function decodeBase64File(input: string, out: string): void {
  writeFileSync(out, Buffer.from(readFileSync(input, "utf8").replace(/\s+/g, ""), "base64"));
}

if (isMainModule(import.meta.url)) {
  const { values } = parseArgs(process.argv.slice(2));
  if (values.realpath) process.stdout.write(realpathSync.native(values.realpath));
  else if (values["decode-base64"] && values.out) decodeBase64File(values["decode-base64"], values.out);
  else {
    console.error("uso: file-util.ts --realpath <path> | --decode-base64 <in> --out <out>");
    process.exit(1);
  }
}
