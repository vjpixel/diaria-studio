#!/usr/bin/env node
/**
 * scripts/publish-manual-de-bolso.ts (#14545)
 *
 * Publica o **Manual de Bolso** do mês atrás do gate de apoio R$ 25+, no mesmo
 * Worker da Retrospectiva (`workers/retrospectiva`; decisão do editor de
 * 01/12/2026: o guia fica atrás do gate de apoio, como a Retrospectiva, e não
 * mais no Drive por link). Grava no KV `ARTICLES`, nesta ordem:
 *
 *   - `manual-de-bolso:AAMM:pdf`  → o PDF, em base64
 *   - `manual-de-bolso:AAMM`      → o HTML do guia (o mesmo da produção)
 *
 * O PDF sobe ANTES: o HTML servido já traz o link do PDF, e um upload de PDF
 * que falhasse depois do HTML deixaria o guia no ar com o link quebrado.
 *
 * e confere por releitura que o KV guardou exatamente o que foi enviado (o 2xx
 * do upload não é prova). URL pública: `retrospectiva.diar.ia.br/manual-de-bolso/AAMM`.
 *
 * NÃO faz deploy de Worker (só KV) e NÃO mexe na allowlist: quem pode ler é
 * decidido por `build-apoiador-allowlist.ts --manual-de-bolso --push`.
 *
 * Uso:
 *   npx tsx scripts/publish-manual-de-bolso.ts --aamm 2612 --dir data/manual-de-bolso/2612-guia-de-prompts          # dry-run
 *   npx tsx scripts/publish-manual-de-bolso.ts --aamm 2612 --dir data/manual-de-bolso/2612-guia-de-prompts --push
 *   npx tsx scripts/publish-manual-de-bolso.ts --aamm 2612 --check       # só lê: as 2 chaves estão no KV?
 *
 * A pasta precisa ter exatamente 1 `.html` e 1 `.pdf` (a saída do `gerar.py`).
 *
 * `--check` (read-only) sai 0 com as duas chaves presentes, 1 com alguma ausente.
 *
 * Exit: 0 ok (dry-run ou push conferido) · 1 erro de execução/releitura
 * divergente · 2 entrada inválida (AAMM, pasta, arquivos).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { uploadTextToWorkerKV, getTextFromWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { readRetrospectivaNamespaceId } from "./lib/shared/retrospectiva-kv-namespaces.ts";
import {
  manualDeBolsoKvKey,
  manualDeBolsoUrl,
  parseManualDeBolsoAamm,
} from "./lib/shared/manual-de-bolso.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG = "[publish-manual-de-bolso]";

export class ManualDeBolsoInputError extends Error {}

/**
 * Pura: escolhe o HTML e o PDF da pasta. Exatamente um de cada; `desktop.ini` e
 * afins são ignorados por extensão. Mais de um é erro, nunca "o primeiro":
 * publicar a versão errada do guia é pior que parar.
 *
 * @pure
 */
export function pickManualDeBolsoFiles(fileNames: readonly string[]): { html: string; pdf: string } {
  const html = fileNames.filter((f) => extname(f).toLowerCase() === ".html");
  const pdf = fileNames.filter((f) => extname(f).toLowerCase() === ".pdf");
  if (html.length !== 1) {
    throw new ManualDeBolsoInputError(
      `a pasta precisa ter exatamente 1 arquivo .html (achei ${html.length}: ${html.join(", ") || "nenhum"})`,
    );
  }
  if (pdf.length !== 1) {
    throw new ManualDeBolsoInputError(
      `a pasta precisa ter exatamente 1 arquivo .pdf (achei ${pdf.length}: ${pdf.join(", ") || "nenhum"})`,
    );
  }
  return { html: html[0], pdf: pdf[0] };
}

export interface ManualDeBolsoUpload {
  key: string;
  value: string;
  contentType: string;
  /** Tamanho do arquivo de origem, em bytes (para o log). */
  sourceBytes: number;
}

/**
 * Pura: monta as duas gravações do KV e valida o conteúdo. O HTML precisa de
 * `</body>` (o Worker injeta ali o link do PDF) e o PDF precisa começar com a
 * assinatura `%PDF-`.
 *
 * @pure
 */
export function planManualDeBolsoUpload(aamm: string, html: string, pdf: Uint8Array): ManualDeBolsoUpload[] {
  if (!parseManualDeBolsoAamm(aamm)) {
    throw new ManualDeBolsoInputError(`--aamm inválido: "${aamm}" (esperado AAMM, ex. 2612)`);
  }
  if (!/<\/body\s*>/i.test(html)) {
    throw new ManualDeBolsoInputError("o HTML do guia não tem </body> (é o documento completo gerado pelo gerar.py?)");
  }
  const head = Buffer.from(pdf.subarray(0, 5)).toString("latin1");
  if (head !== "%PDF-") {
    throw new ManualDeBolsoInputError("o arquivo .pdf não começa com a assinatura %PDF- (arquivo corrompido ou errado)");
  }
  // Ordem = ordem de upload: PDF primeiro (ver cabeçalho).
  return [
    {
      key: manualDeBolsoKvKey(aamm, "pdf"),
      value: Buffer.from(pdf).toString("base64"),
      contentType: "text/plain; charset=utf-8",
      sourceBytes: pdf.byteLength,
    },
    {
      key: manualDeBolsoKvKey(aamm, "html"),
      value: html,
      contentType: "text/html; charset=utf-8",
      sourceBytes: Buffer.byteLength(html, "utf-8"),
    },
  ];
}

/**
 * Pura: aviso quando o nome da pasta começa com outro AAMM (ex.: `--aamm 2701`
 * apontando para `2612-guia-de-prompts`). Aviso, não erro: a pasta pode ter
 * nome livre, mas o descompasso costuma ser engano de mês.
 *
 * @pure
 */
export function folderMonthMismatch(aamm: string, dir: string): string | null {
  const prefix = /^(\d{4})-/.exec(basename(dir.replace(/[\\/]+$/, "")))?.[1];
  if (!prefix || prefix === aamm) return null;
  return `a pasta começa com ${prefix}, mas --aamm é ${aamm}; confira o mês antes do --push`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const aamm = getStringArg(argv, "aamm", { example: "2612" });
  if (hasFlag(argv, "check")) {
    if (!aamm || !parseManualDeBolsoAamm(aamm)) throw new ManualDeBolsoInputError(`--aamm inválido: "${aamm ?? ""}"`);
    loadProjectEnv(REPO_ROOT);
    const kvNamespaceId = readRetrospectivaNamespaceId("ARTICLES");
    const presentes: Record<string, boolean> = {};
    for (const formato of ["html", "pdf"] as const) {
      const key = manualDeBolsoKvKey(aamm, formato);
      presentes[key] = (await getTextFromWorkerKV(key, { kvNamespaceId })) !== null;
    }
    console.log(JSON.stringify({ aamm, url: manualDeBolsoUrl(aamm), presentes }));
    if (Object.values(presentes).some((p) => !p)) process.exit(1);
    return;
  }
  const dirArg = getStringArg(argv, "dir", { example: "data/manual-de-bolso/2612-guia-de-prompts" });
  if (!aamm || !dirArg) {
    throw new ManualDeBolsoInputError("uso: --aamm AAMM --dir <pasta do guia> [--push]");
  }
  const dir = resolve(REPO_ROOT, dirArg);
  if (!existsSync(dir)) throw new ManualDeBolsoInputError(`pasta não encontrada: ${dir}`);

  const mismatch = folderMonthMismatch(aamm, dir);
  if (mismatch) console.error(`${LOG} AVISO: ${mismatch}`);

  const files = pickManualDeBolsoFiles(readdirSync(dir));
  const html = readFileSync(join(dir, files.html), "utf-8");
  const pdf = new Uint8Array(readFileSync(join(dir, files.pdf)));
  const uploads = planManualDeBolsoUpload(aamm, html, pdf);

  for (const u of uploads) {
    console.error(`${LOG} ${u.key} ← ${u.sourceBytes} bytes (${u.value.length} no KV)`);
  }
  console.error(`${LOG} URL: ${manualDeBolsoUrl(aamm)} (PDF: ${manualDeBolsoUrl(aamm, "pdf")})`);

  if (!hasFlag(argv, "push")) {
    console.error(`${LOG} dry-run — nada gravado. Use --push para publicar no KV ARTICLES.`);
    return;
  }

  loadProjectEnv(REPO_ROOT);
  const kvNamespaceId = readRetrospectivaNamespaceId("ARTICLES");
  for (const u of uploads) {
    await uploadTextToWorkerKV(u.value, u.key, { kvNamespaceId, contentType: u.contentType });
  }
  // Releitura: o 2xx do upload não prova o que ficou gravado.
  const divergentes: string[] = [];
  for (const u of uploads) {
    let lido: string | null;
    try {
      lido = await getTextFromWorkerKV(u.key, { kvNamespaceId });
    } catch (e) {
      divergentes.push(`${u.key} (releitura falhou: ${(e as Error).message})`);
      continue;
    }
    if (lido !== u.value) divergentes.push(`${u.key} (lido ${lido === null ? "ausente" : `${lido.length} chars`})`);
  }
  if (divergentes.length > 0) {
    console.error(`${LOG} ERRO: releitura do KV não bate com o enviado: ${divergentes.join("; ")}`);
    process.exit(1);
    return;
  }
  console.error(`${LOG} publicado e conferido por releitura. ${manualDeBolsoUrl(aamm)}`);
  console.log(JSON.stringify({ aamm, url: manualDeBolsoUrl(aamm), pdf_url: manualDeBolsoUrl(aamm, "pdf"), keys: uploads.map((u) => u.key) }));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const input = e instanceof ManualDeBolsoInputError;
    console.error(`${LOG} ${input ? "ERRO" : "erro fatal"}: ${(e as Error).message}`);
    process.exit(input ? 2 : 1);
  });
}
