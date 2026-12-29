#!/usr/bin/env node
/**
 * scripts/apoiador-nucleo-desde.ts (#15950)
 *
 * Espalha o início de cada pessoa no Núcleo (`nucleoStartedOn` de
 * `data/apoios/contacts.jsonl`, o marco da caneca, #14546) para o KV
 * `ARTIGOS_APOIO_NIVEL`, na chave `apoiodesde:{sha256(email)}` (valor
 * `AAAA-MM-DD`), uma por e-mail do contato. É de onde a página
 * `apoiador.diar.ia.br` tira a contagem de meses da Hora Prática e da caneca
 * (`scripts/lib/shared/apoiador-meses.ts`): o Worker não lê o `data/`.
 *
 * Quem pediu exclusão (LGPD, #16499) não é gravado, e a chave que já existia é
 * apagada. Fora isso, só ADICIONA e sobrescreve: a chave de quem saiu do Núcleo fica,
 * mas a página só mostra a contagem para quem o nível (`apoio:{hash}`) diz que
 * é Núcleo, então a sobra é inerte. O prefixo `apoiodesde:` não começa com
 * `apoio:`, de modo que o `sync-artigos-apoio-kv.ts`, que lista e apaga esse
 * prefixo, nunca as vê.
 *
 * Quem não tem `nucleoStartedOn` no CRM não ganha chave, e a página não mostra
 * contagem (nunca um número inventado). O início de quem entrou depois do
 * lançamento é cadastrado no painel de Apoios (a API da apoia.se não informa).
 *
 * Uso:
 *   npx tsx scripts/apoiador-nucleo-desde.ts           # dry-run: lista o que gravaria
 *   npx tsx scripts/apoiador-nucleo-desde.ts --push
 *
 * Env (só no --push): CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKERS_TOKEN.
 * Exit: 0 ok · 1 falha em alguma chave / erro fatal · 2 guard (namespace).
 */
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { loadContacts, normalizeEmailList } from "./lib/apoio-contacts-store.ts";
import { putTextToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { apagarChaveKv, separarContatosEsquecidos } from "./lib/apoiador-esquecidos.ts";
import { apoioDesdeKvKey, parseApoioDesde } from "./lib/shared/apoiador-meses.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[apoiador-nucleo-desde]";
const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);

export class ApoiadorNucleoDesdeError extends Error {}

export interface NucleoDesdeRow {
  email: string;
  desde: string;
}

/**
 * Pure: uma linha por e-mail de cada contato com `nucleoStartedOn` válido. Se o
 * mesmo e-mail aparece em 2 contatos, vence a data MAIS ANTIGA (a contagem
 * nunca encolhe por causa de um cadastro duplicado).
 */
export function selectNucleoDesdeRows(
  contacts: ReadonlyArray<{ emails: string[]; nucleoStartedOn?: string }>,
): NucleoDesdeRow[] {
  const porEmail = new Map<string, string>();
  for (const c of contacts) {
    const desde = parseApoioDesde(c.nucleoStartedOn);
    if (!desde) continue;
    for (const email of normalizeEmailList(c.emails)) {
      const atual = porEmail.get(email);
      if (!atual || desde < atual) porEmail.set(email, desde);
    }
  }
  return [...porEmail].map(([email, desde]) => ({ email, desde }));
}

/** Lê o id do binding `ARTIGOS_APOIO_NIVEL` de `workers/apoiador/wrangler.toml`. */
export function readApoioNivelNamespaceId(toml: string): string | undefined {
  const m = toml.match(/binding\s*=\s*"ARTIGOS_APOIO_NIVEL"\s*\r?\n\s*id\s*=\s*"([^"]+)"/);
  if (!m || m[1].startsWith("PLACEHOLDER")) return undefined;
  return m[1];
}

export interface NucleoDesdeDeps {
  put: (key: string, value: string) => Promise<void>;
}

export interface NucleoDesdeRunResult {
  written: number;
  failed: number;
}

/** I/O via deps: grava cada chave; uma falha não interrompe as outras. */
export async function writeNucleoDesde(
  rows: readonly NucleoDesdeRow[],
  deps: NucleoDesdeDeps,
  logFn: (msg: string) => void = log,
): Promise<NucleoDesdeRunResult> {
  let written = 0;
  let failed = 0;
  for (const r of rows) {
    try {
      await deps.put(await apoioDesdeKvKey(r.email), r.desde);
      written++;
    } catch (e) {
      failed++;
      logFn(`FALHA em ${r.email}: ${(e as Error).message}`);
    }
  }
  return { written, failed };
}

export async function main(rootDir: string = ROOT): Promise<void> {
  loadProjectEnv(rootDir);
  const push = hasFlag(process.argv.slice(2), "push");
  const lgpd = separarContatosEsquecidos(loadContacts(rootDir));
  if (lgpd.emails.length > 0) log(`${lgpd.emails.length} e-mail(s) fora por LGPD (pediram exclusão de dados).`);
  const rows = selectNucleoDesdeRows(lgpd.kept);
  log(`${rows.length} e-mail(s) com início no Núcleo registrado.`);
  for (const r of rows) log(`  ${r.email} desde ${r.desde}`);
  if (!push) {
    log("dry-run (default) — nada gravado. Use --push para gravar.");
    return;
  }
  const namespaceId = readApoioNivelNamespaceId(readFileSync(resolve(rootDir, "workers", "apoiador", "wrangler.toml"), "utf8"));
  if (!namespaceId) throw new ApoiadorNucleoDesdeError("namespace ARTIGOS_APOIO_NIVEL não resolvido em workers/apoiador/wrangler.toml.");
  // O prefixo nunca é varrido por outro sync: a remoção é daqui.
  let naoApagadas = 0;
  let causa = "";
  for (const email of normalizeEmailList(lgpd.emails)) {
    try {
      await apagarChaveKv(await apoioDesdeKvKey(email), { kvNamespaceId: namespaceId });
    } catch (e) {
      naoApagadas++;
      causa = (e as Error).message;
    }
  }
  if (naoApagadas > 0) log(`FALHA ao apagar ${naoApagadas} chave(s) de quem pediu exclusão: ${causa}`);
  const result = await writeNucleoDesde(rows, {
    put: (key, value) => putTextToWorkerKV(key, value, { kvNamespaceId: namespaceId }),
  });
  log(`concluído: ${result.written} gravada(s), ${result.failed} falha(s).`);
  if (result.failed > 0 || naoApagadas > 0) process.exitCode = 1;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "apoiador-nucleo-desde.ts", ["push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const guard = e instanceof ApoiadorNucleoDesdeError;
    process.stderr.write(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`);
    process.exit(guard ? 2 : 1);
  });
}
