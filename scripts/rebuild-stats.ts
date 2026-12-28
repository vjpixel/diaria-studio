#!/usr/bin/env tsx
/**
 * rebuild-stats.ts (#1757)
 *
 * Reconstrói o counter `stats:{edition}` do Worker `poll` a partir das keys
 * `vote:{edition}:{email}` (source of truth). Conserta o drift que acontece
 * quando votos são deletados FORA do `purge-leaderboard.ts` (ex: deleção
 * manual via `wrangler kv key delete`) — a deleção tira a vote key mas NÃO
 * decrementa o counter agregado, deixando `/stats` (e o "X% acertaram" da
 * newsletter) inflado.
 *
 * O `/stats` fica com o maior total entre o KV e o DO `StatsCounter`, então
 * `--execute` também grava o agregado no DO (#17331, exige ADMIN_SECRET).
 *
 * Caso real (260603): editor votou pra testar + deletou; counters
 * `stats:260601`/`stats:260602` ficaram inflados (14/9) vs votos reais (8/7),
 * publicando 44% quando o real era 57%.
 *
 * Uso:
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
 *     npx tsx scripts/rebuild-stats.ts --edition 260602            # dry-run
 *     npx tsx scripts/rebuild-stats.ts --edition 260602 --execute  # grava
 *   `--brand clarice|web` para os votos das outras marcas (default diaria).
 *
 * Dry-run é o default — mostra current vs rebuilt sem escrever.
 *
 * Exit codes:
 *   0 = OK (counter já batia, ou foi reconstruído com --execute)
 *   1 = drift detectado em dry-run (current != rebuilt) — rode com --execute
 *   2 = erro de uso (env/args ausentes) ou contador do DO não acertado
 */

import "dotenv/config";
import { parseArgs as parseArgsLib, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
// #3297: isValidVoteEditionFormat é a mesma validação (AAMMDD legado OU ciclo
// Clarice YYMM-MM) usada pelo Worker `poll` em handleVote/handleStats — este
// script tinha sua PRÓPRIA cópia divergente do regex (só `/^\d{6}$/`, mais
// estrita), que rejeitava silenciosamente edições de ciclo válidas em vez de
// processá-las. `lib.ts` não depende de runtime Cloudflare (mesmo padrão já
// usado por scripts/migrate-nickname-index.ts).
import { isValidVoteEditionFormat, type Brand } from "./lib/shared/poll-core.ts";
import { createKvRestOps, type KvOps } from "./lib/cloudflare-kv-rest.ts";
import { resyncStatsDo, type StatsResyncTarget } from "./lib/stats-do-resync.ts";
import { dohFetch } from "./lib/doh-fetch.ts";
import { DIARIA_EIA_URL } from "./lib/canonical-urls.ts";

export interface VoteRecord {
  choice: "A" | "B";
  ts?: string;
  correct: boolean | null;
}

export interface StatsRecord {
  total: number;
  voted_a: number;
  voted_b: number;
  correct_count: number;
}

/**
 * Pure (#1757): reconstrói o StatsRecord a partir da lista de votos reais.
 * `total` = nº de votos (1 por email/edição, já que vote keys são deduped no
 * Worker). `correct_count` só conta `correct === true` (votos antes do gabarito
 * têm `correct: null` e não somam). Exportada pra teste.
 */
export function computeStatsFromVotes(votes: VoteRecord[]): StatsRecord {
  const stats: StatsRecord = { total: 0, voted_a: 0, voted_b: 0, correct_count: 0 };
  for (const v of votes) {
    stats.total += 1;
    if (v.choice === "A") stats.voted_a += 1;
    else if (v.choice === "B") stats.voted_b += 1;
    if (v.correct === true) stats.correct_count += 1;
  }
  return stats;
}

/** Pure: compara dois StatsRecord campo a campo. Exportada pra teste. */
export function statsEqual(a: StatsRecord, b: StatsRecord): boolean {
  return (
    a.total === b.total &&
    a.voted_a === b.voted_a &&
    a.voted_b === b.voted_b &&
    a.correct_count === b.correct_count
  );
}

const NAMESPACE_ID = "72784da4ae39444481eb422ebac357c6"; // POLL namespace

function parseArgs(argv: string[]): { edition: string | null; brand: Brand | null; execute: boolean } {
  // #2834: extração via parseArgs canônico; caller (mainCli) valida `edition`
  // contra isValidVoteEditionFormat logo em seguida — qualquer divergência de
  // borda (ex: "--edition" sem valor seguido de "--execute") resulta em
  // `edition` inválido de qualquer forma, com o mesmo erro de uso do parser
  // anterior.
  const { values, flags } = parseArgsLib(argv);
  const rawBrand = values["brand"] ?? (flags.has("brand") ? "" : "diaria");
  const brand = rawBrand === "diaria" || rawBrand === "clarice" || rawBrand === "web" ? rawBrand : null;
  return { edition: values["edition"] ?? null, brand, execute: flags.has("execute") };
}

/**
 * Pure (#3297): valida o `--edition` recebido. Antes usava uma cópia inline
 * `/^\d{6}$/` (só AAMMDD legado) DIVERGENTE de `isValidVoteEditionFormat` (o
 * Worker `poll` aceita AAMMDD OU ciclo Clarice `YYMM-MM`) — um operador
 * rodando `rebuild-stats.ts --edition 2605-06` pra reconstruir o counter de
 * uma edição de ciclo válida era rejeitado silenciosamente com "Uso: ...",
 * mesmo a edição existindo de fato no KV sob esse identificador. Exportada
 * pra teste.
 */
export function isValidRebuildStatsEdition(edition: string | null): edition is string {
  return typeof edition === "string" && isValidVoteEditionFormat(edition);
}

export interface RebuildStatsDeps {
  edition: string;
  brand: Brand;
  execute: boolean;
  ops: Pick<KvOps, "list" | "get" | "put">;
  /** Obrigatório com `execute`: acerta o DO `StatsCounter` (#17331). */
  doTarget: Omit<StatsResyncTarget, "put"> | null;
}

/** Exit codes do cabeçalho. Erro de KV propaga como exceção. */
export async function rebuildStats({ edition, brand, execute, ops, doTarget }: RebuildStatsDeps): Promise<number> {
  const bp = brand === "diaria" ? "" : `${brand}:`;
  const voteKeys = await ops.list(`${bp}vote:${edition}:`);

  const votes: VoteRecord[] = [];
  for (const key of voteKeys) {
    const raw = await ops.get(key);
    if (raw === null) continue;
    try {
      votes.push(JSON.parse(raw) as VoteRecord);
    } catch {
      console.error(`[skip] ${key} parse error`);
    }
  }

  const rebuilt = computeStatsFromVotes(votes);

  const sKey = `${bp}stats:${edition}`;
  const raw = await ops.get(sKey);
  const current: StatsRecord | null = raw ? (JSON.parse(raw) as StatsRecord) : null;

  console.log(`[rebuild-stats] edição ${edition}: ${voteKeys.length} vote keys reais`);
  console.log(`  current : ${current ? JSON.stringify(current) : "(ausente)"}`);
  console.log(`  rebuilt : ${JSON.stringify(rebuilt)}`);

  const matches = current !== null && statsEqual(current, rebuilt);
  if (!execute) {
    if (matches) {
      console.log("[rebuild-stats] KV já bate. O contador do DO só é regravado com --execute.");
      return 0;
    }
    console.log("[rebuild-stats] DRIFT detectado — rode com --execute pra reconstruir.");
    return 1;
  }

  if (!matches) {
    await ops.put(sKey, JSON.stringify(rebuilt));
    console.log(`[rebuild-stats] ${sKey} reconstruído → ${JSON.stringify(rebuilt)}`);
  }

  // Sempre, mesmo com o KV batendo: o DO pode ter ficado com o total antigo.
  const failure = await resyncStatsDo(brand, edition, rebuilt, { ...doTarget!, put: ops.put });
  if (failure) {
    console.error(`[rebuild-stats] ERRO: ${failure}. Rodar de novo depois de corrigir.`);
    return 2;
  }
  console.log("[rebuild-stats] contador do DO acertado.");
  return 0;
}

async function mainCli(): Promise<number> {
  const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
  const API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
  if (!ACCOUNT_ID || !API_TOKEN) {
    console.error("Erro: CLOUDFLARE_ACCOUNT_ID e CLOUDFLARE_API_TOKEN obrigatórios no env");
    return 2;
  }
  const { edition, brand, execute } = parseArgs(process.argv.slice(2));
  if (!isValidRebuildStatsEdition(edition) || brand === null) {
    console.error("Uso: rebuild-stats.ts --edition AAMMDD|YYMM-MM [--brand diaria|clarice|web] [--execute]");
    return 2;
  }
  const secret = process.env.ADMIN_SECRET ?? process.env.POLL_ADMIN_SECRET;
  if (execute && !secret) {
    console.error("Erro: ADMIN_SECRET (ou POLL_ADMIN_SECRET) obrigatório com --execute (acerta o contador do DO)");
    return 2;
  }

  return rebuildStats({
    edition,
    brand,
    execute,
    ops: createKvRestOps({ accountId: ACCOUNT_ID, token: API_TOKEN, namespaceId: NAMESPACE_ID }),
    doTarget: secret
      ? { secret, workerUrl: process.env.POLL_WORKER_URL ?? DIARIA_EIA_URL, fetchFn: dohFetch }
      : null,
  });
}

if (isMainModule(import.meta.url)) {
  // #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
  runCli(mainCli);
}
