/**
 * clarice-unsub-backfill.ts — CLI do reparo one-shot do `unsubscribed`
 * espúrio gravado pelo bug do #14414 (#14452). Lógica em
 * `scripts/lib/clarice-unsub-backfill.ts`.
 *
 * Três modos, do mais barato ao que escreve:
 *
 *   npx tsx scripts/clarice-unsub-backfill.ts
 *       Só o store, sem rede: quantos contatos têm `unsubscribed=1` sem
 *       `email_blacklisted` (o teto do estrago) e quantos deles estão hoje
 *       com `send_eligible=0`.
 *
 *   npx tsx scripts/clarice-unsub-backfill.ts --check [--limit N]
 *       Relê cada candidato na Brevo (`GET /contacts/{email}`, só leitura,
 *       balde de `/v3/contacts` de 36.000 req/h) e conta quantos não têm sinal
 *       real de descadastro. Não grava nada. É a medição que a issue pede.
 *
 *   npx tsx scripts/clarice-unsub-backfill.ts --apply [--limit N]
 *       Igual ao --check, e zera `unsubscribed` dos que não têm sinal real,
 *       seguido de `recomputeDerived` (send_eligible/priority_points).
 *
 * Saída: JSON com contagens no stdout (sem e-mails). Exit 0 no sucesso, 1 em
 * erro de configuração ou lote abortado por rate limit (o que já foi decidido
 * até ali é gravado no --apply; rodar de novo retoma, porque os reparados
 * deixam de ser candidatos).
 */

import { loadProjectEnv } from "./lib/env-loader.ts";
import { brevoGetWithNetworkRetry, BrevoRateLimitError } from "./lib/brevo-client.ts";
import { openClariceDb, DEFAULT_DB_PATH } from "./lib/clarice-db.ts";
import { runUnsubBackfill } from "./lib/clarice-unsub-backfill.ts";
import { findUnknownFlags, getArg, getIntArg, hasFlag, isMainModule } from "./lib/cli-args.ts";

const KNOWN_FLAGS = ["db", "check", "apply", "limit", "concurrency"] as const;

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const unknown = findUnknownFlags(argv, KNOWN_FLAGS);
  if (unknown.length > 0) {
    console.error(`❌ flag desconhecida: ${unknown.join(", ")} (aceitas: ${KNOWN_FLAGS.map((f) => `--${f}`).join(" ")})`);
    return 1;
  }
  const apply = hasFlag(argv, "apply");
  const check = apply || hasFlag(argv, "check");
  const dbPath = getArg(argv, "db") || DEFAULT_DB_PATH;
  const limit = getIntArg(argv, "limit", { min: 1 }) ?? 0;
  const concurrency = getIntArg(argv, "concurrency", { min: 1 }) ?? 4;

  let apiKey = "";
  if (check) {
    loadProjectEnv();
    apiKey = process.env.BREVO_CLARICE_API_KEY ?? "";
    if (!apiKey) {
      console.error("❌ BREVO_CLARICE_API_KEY ausente no env (necessária para --check/--apply).");
      return 1;
    }
  }

  const db = openClariceDb(dbPath);
  try {
    const report = await runUnsubBackfill({
      db,
      fetchContact: check
        ? (email) => brevoGetWithNetworkRetry(apiKey, `/contacts/${encodeURIComponent(email)}`)
        : undefined,
      apply,
      concurrency,
      limit,
      isFatal: (e) => e instanceof BrevoRateLimitError,
    });
    console.log(JSON.stringify({ db: dbPath, ...report }, null, 2));
    if (report.aborted) {
      console.error(`⚠️  lote abortado: ${report.aborted}`);
      return 1;
    }
    return 0;
  } finally {
    db.close();
  }
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`[clarice-unsub-backfill] erro fatal: ${(e as Error).message}\n`);
      process.exitCode = 1;
    },
  );
}
