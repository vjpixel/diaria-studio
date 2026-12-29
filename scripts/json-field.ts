/**
 * json-field.ts (#16362) — lê ou grava um campo de um JSON, no lugar dos
 * `node -e` que os playbooks usavam (fora do allow list desde o #16362).
 *
 *   npx tsx scripts/json-field.ts --file f.json --get a.b [--default x] [--truthy]
 *   ... | npx tsx scripts/json-field.ts --file - --get destaques.length
 *   npx tsx scripts/json-field.ts --file f.json --set a.b --value 123
 *
 * `--get`: imprime o valor sem quebra de linha (objeto sai como JSON; `null`
 * sai `null`). Arquivo ilegível ou campo ausente: imprime `--default` (vazio),
 * exit 0 — o mesmo do `try/catch` que substitui. `--truthy` imprime `1` ou `0`.
 * `--set`: `--value` é lido como JSON e, se não for, como string. Falha de
 * leitura sai exit 1 (nunca recria o arquivo). `--set` recusa caminho
 * protegido do harness (#16431); `--get` continua livre.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { isProtectedPath } from "./lib/protected-path-bash-write.mjs";
refuseDryRunEntrypoint(import.meta.url, "json-field.ts"); // #17821

export function getField(data: unknown, path: string): unknown {
  let cur: unknown = data;
  for (const key of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    if (!Object.hasOwn(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

export function setField(data: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split(".");
  if (keys.some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) {
    throw new Error(`campo não permitido: ${path}`);
  }
  let cur = data;
  for (const key of keys.slice(0, -1)) {
    if (typeof cur[key] !== "object" || cur[key] === null) cur[key] = {};
    cur = cur[key] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]] = value;
}

function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function main(): void {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const file = values.file;
  if (!file || (!values.get && !values.set) || (values.set && values.value === undefined)) {
    console.error("uso: json-field.ts --file <f|-> (--get a.b [--default x] [--truthy] | --set a.b --value v)");
    process.exit(1);
  }
  const read = (): unknown => JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
  if (values.set) {
    if (file !== "-" && isProtectedPath(file, process.cwd())) {
      console.error(`json-field: ${file} é caminho protegido; --set recusado (#12009)`);
      process.exit(1);
    }
    const data = read() as Record<string, unknown>;
    setField(data, values.set, parseValue(values.value));
    writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
    return;
  }
  let value: unknown;
  try {
    value = getField(read(), values.get);
  } catch {
    value = undefined;
  }
  if (flags.has("truthy")) process.stdout.write(value ? "1" : "0");
  else if (value === undefined) process.stdout.write(values.default ?? "");
  else process.stdout.write(typeof value === "object" ? JSON.stringify(value) : String(value));
}

if (isMainModule(import.meta.url)) main();
