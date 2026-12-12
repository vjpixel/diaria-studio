/**
 * scripts/aula-delegue/inscritos.ts (#15346)
 *
 * Gera a página "Inscritos da aula de 17/12": lê o form da aula no Kit dos
 * cursos (reusa `fetchKitCursosInscritos`, #15273), marca quem está no grupo
 * do WhatsApp (mapa em `data/`, fora do git) e preenche o `template.html`.
 * Substitui o par `kit-form.mjs` + `build.mjs` do scratchpad.
 *
 * Uso (raiz do diaria-studio):
 *   doppler run -- npx tsx scripts/aula-delegue/inscritos.ts [flags]
 *
 *   --form ID        form do Kit dos cursos (default: o único de kit_cursos.utm_forms)
 *   --grupo PATH     mapa do grupo do WhatsApp (default: data/aula-delegue/grupo-whatsapp.json)
 *   --sem-grupo      gera a página sem o mapa (todo mundo "fora do grupo")
 *   --template PATH  default: scripts/aula-delegue/template.html
 *   --out PATH       default: data/aula-delegue/inscritos.html (só data/ ou fora do repo: dado pessoal)
 *   --de-json PATH   usa um payload salvo de list-kit-cursos-inscritos.ts em vez da API
 *
 * Exit: 0 ok; 1 erro (key, API, arquivo); 2 argumento inválido.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "../lib/cli-args.ts";
import { loadProjectEnv } from "../lib/env-loader.ts";
import {
  DEFAULTS,
  chavesOrfasDoGrupo,
  parseGrupoWhatsapp,
  parseInscritosArgs,
  renderInscritosHtml,
  toContatos,
  type InscritosArgs,
} from "../lib/aula-delegue.ts";
import { fetchKitCursosInscritos, resolveInscritosOutPath, type InscritosPayload } from "../lib/kit-cursos-inscritos.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Lê o mapa do grupo. Ausente sem `--sem-grupo` é erro: a página diria que ninguém entrou. */
export function loadGrupo(args: Pick<InscritosArgs, "grupo" | "semGrupo">, root = ROOT): Record<string, boolean> {
  if (args.semGrupo) return {};
  const path = resolve(root, args.grupo ?? DEFAULTS.grupo);
  if (!existsSync(path)) {
    throw new Error(
      `mapa do grupo do WhatsApp não encontrado em ${path}. Crie a partir de scripts/aula-delegue/grupo-whatsapp.example.json ou passe --sem-grupo.`,
    );
  }
  return parseGrupoWhatsapp(JSON.parse(readFileSync(path, "utf8")));
}

export async function runInscritos(args: InscritosArgs, root = ROOT): Promise<string> {
  // Valida destino e mapa antes da API: recusa não gasta requisição.
  const outPath = resolveInscritosOutPath(args.out ?? DEFAULTS.inscritosHtml, root);
  const grupo = loadGrupo(args, root);
  const template = readFileSync(resolve(root, args.template ?? DEFAULTS.template), "utf8");
  const payload: InscritosPayload = args.deJson
    ? (JSON.parse(readFileSync(resolve(root, args.deJson), "utf8")) as InscritosPayload)
    : await fetchKitCursosInscritos({ formId: args.formId });
  const contatos = toContatos(payload);
  const html = renderInscritosHtml(template, contatos, grupo, new Date());
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, html);
  const noGrupo = contatos.filter((c) => grupo[c.id]).length;
  const orfas = chavesOrfasDoGrupo(grupo, contatos);
  if (orfas.length) {
    process.stderr.write(`[aula-delegue/inscritos] AVISO: ${orfas.length} chave(s) do mapa do grupo não casam com nenhum inscrito: ${orfas.join(", ")}\n`);
  }
  process.stderr.write(`[aula-delegue/inscritos] ${contatos.length} inscritos, ${noGrupo} no grupo → ${outPath}\n`);
  return outPath;
}

async function main(): Promise<void> {
  let args: InscritosArgs;
  try {
    args = parseInscritosArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[aula-delegue/inscritos] ${(e as Error).message}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(
      "Uso: doppler run -- npx tsx scripts/aula-delegue/inscritos.ts [--form ID] [--grupo PATH | --sem-grupo] [--template PATH] [--out PATH] [--de-json PATH]\n",
    );
    return;
  }
  loadProjectEnv();
  await runInscritos(args);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[aula-delegue/inscritos] ERRO: ${(err as Error).message ?? String(err)}\n`);
    process.exitCode = 1;
  });
}
