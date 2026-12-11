/**
 * list-kit-cursos-inscritos.ts (#15273)
 *
 * Lista os inscritos de um form da conta Kit dos CURSOS pela API v4
 * (`KIT_CURSOS_API_KEY`), nunca pelo conector MCP do Kit, e imprime o JSON
 * que a página de inscritos consome (nome, e-mail, WhatsApp, data, origem,
 * estado). "Atualize a página de inscritos" = rodar este comando e publicar
 * o JSON.
 *
 * Uso:
 *   npx tsx scripts/list-kit-cursos-inscritos.ts [--form ID] [--out data/caminho.json]
 *
 *   --form ID   form do Kit dos cursos. Omitido: o único form de
 *               `platform.config.json` → `kit_cursos.utm_forms`.
 *   --out PATH  grava o JSON em PATH em vez do stdout. Dentro do repo só
 *               aceita `data/` (fora do git): a lista tem dado pessoal.
 *
 * Exit: 0 ok; 1 erro (key ausente, config inválida, API, `--out` recusado);
 * 2 argumento inválido.
 */

import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { findUnknownFlags, isMainModule } from "./lib/cli-args.ts";
import { fetchKitCursosInscritos, resolveInscritosOutPath } from "./lib/kit-cursos-inscritos.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KNOWN_FLAGS = ["form", "out", "help"] as const;

export interface ListInscritosArgs {
  formId?: number;
  out?: string;
  help: boolean;
}

/** @pure */
export function parseListInscritosArgs(argv: string[]): ListInscritosArgs {
  const unknown = findUnknownFlags(argv, KNOWN_FLAGS);
  if (unknown.length > 0) throw new Error(`flag desconhecida: ${unknown.join(", ")}`);
  const value = (flag: string): string | undefined => {
    const eq = argv.find((a) => a.startsWith(`${flag}=`));
    if (eq !== undefined) return eq.slice(flag.length + 1);
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} exige um valor`);
    return v;
  };
  const formRaw = value("--form");
  let formId: number | undefined;
  if (formRaw !== undefined) {
    if (!/^[1-9]\d*$/.test(formRaw)) throw new Error(`--form deve ser o id numérico do form (recebido: ${formRaw})`);
    formId = Number(formRaw);
  }
  return { formId, out: value("--out"), help: argv.includes("--help") };
}

async function main(): Promise<void> {
  let args: ListInscritosArgs;
  try {
    args = parseListInscritosArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[list-kit-cursos-inscritos] ${(e as Error).message}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write("Uso: npx tsx scripts/list-kit-cursos-inscritos.ts [--form ID] [--out data/caminho.json]\n");
    return;
  }
  // Valida o destino antes de chamar a API: recusa não gasta requisição.
  const outPath = args.out !== undefined ? resolveInscritosOutPath(args.out, ROOT) : null;
  const payload = await fetchKitCursosInscritos({ formId: args.formId });
  const json = JSON.stringify(payload, null, 2) + "\n";
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, json);
    process.stderr.write(
      `[list-kit-cursos-inscritos] form ${payload.form_id} (${payload.label}): ${payload.total} inscritos → ${outPath}\n`,
    );
  } else {
    process.stdout.write(json);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[list-kit-cursos-inscritos] ERRO: ${(err as Error).message ?? String(err)}\n`);
    // #9911: exitCode, não process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
    process.exitCode = 1;
  });
}
