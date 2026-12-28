/**
 * purge-vote-stats.ts (#11253 review A2)
 *
 * Apaga os `vote:{edition}:{email}` de uma purga e ajusta `stats:{edition}`
 * SÓ pelos votos que foram de fato apagados.
 *
 * Antes, `purge-leaderboard.ts` decrementava todos os `stats:*` primeiro e só
 * depois apagava os votos. Se um DELETE falhasse no meio, o voto ficava no KV
 * com o stats já decrementado; re-rodar a purga (o próprio script sugere re-
 * rodar) achava o voto de novo e decrementava uma 2ª vez.
 *
 * Agora a ordem é: ler o voto → apagar → acumular o delta. Uma falha de
 * DELETE interrompe os deletes, os stats são ajustados pelo que já saiu e o
 * erro é relançado. Re-rodar depois disso não desconta duas vezes: os votos
 * apagados não são mais encontrados, e os que ficaram ainda não foram
 * descontados.
 *
 * Com `sync` (#17331), cada edição vai primeiro ao Worker, que desconta no DO
 * e no KV; se ele falhar (ou sem `sync`), o KV é descontado aqui.
 *
 * Antes do primeiro DELETE de um voto da edição entra a pendência
 * `stats-do-pending` (#17399), retirada só com o desconto confirmado: processo
 * morto no meio deixa a marca, que a próxima purga acusa com o
 * `rebuild-stats.ts`. Sem gravar a marca, o voto não é apagado.
 *
 * Risco residual, assumido: se a leitura ou o PUT de um `stats:*` falhar
 * DEPOIS dos votos dele já apagados, aquele stats fica alto (conta votos que
 * não existem mais) e re-rodar não corrige — os votos já não estão lá para
 * gerar o delta. É o erro do lado inofensivo (stats de votação de uma edição,
 * não o leaderboard). As demais edições seguem sendo ajustadas, e no fim sai
 * UM erro listando cada chave que falhou com o valor-alvo (ou o desconto, se
 * a leitura falhou), pro operador ajustar à mão. A pendência dessa edição fica.
 */

import { randomUUID } from "node:crypto";
import type { KvOps } from "./cloudflare-kv-rest.ts";
import { isValidVoteEditionFormat, type Brand } from "./shared/poll-core.ts";
import { recoveryCommand, statsDoPendingKey, type StatsTotals } from "./stats-do-resync.ts";

export type VoteStatsOps = Pick<KvOps, "get" | "put" | "delete">;

interface VoteRecord { choice?: "A" | "B"; correct?: boolean | null }
type StatsRecord = StatsTotals;

export interface DeleteVotesResult {
  /** Chaves de voto apagadas (inclui as que já não existiam). */
  deleted: string[];
  /** `stats:{edition}` reescritos. */
  statsAdjusted: string[];
}

/**
 * @param voteKeys chaves `{bp}vote:{edição}:{email}` a apagar.
 * @param bp       prefixo de marca (`""`, `"clarice:"`, `"web:"`).
 * @param sync     desconta a edição no Worker; `true` = DO e KV resolvidos. Não deve lançar.
 */
export async function deleteVotesAndAdjustStats(
  ops: VoteStatsOps,
  voteKeys: readonly string[],
  bp: string,
  log: (line: string) => void = () => {},
  sync?: (edition: string, delta: StatsTotals) => Promise<boolean>,
): Promise<DeleteVotesResult> {
  const deltas = new Map<string, StatsTotals>();
  const deleted: string[] = [];
  const voteRe = new RegExp(`^${bp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}vote:([^:]+):`);
  const brand = (bp === "" ? "diaria" : bp.slice(0, -1)) as Brand;

  /** Valor desta execução por edição; `null` = a marca é de antes (ou não deu pra saber) e fica. */
  const marks = new Map<string, string | null>();
  const mark = async (edition: string) => {
    if (marks.has(edition)) return;
    const key = statsDoPendingKey(brand, edition);
    let previous: string | null = null;
    let unknown = false;
    try {
      previous = await ops.get(key);
    } catch (e) {
      unknown = true;
      console.warn(`[purge] ${key} não lida (${(e as Error).message}): a marca fica depois do desconto`);
    }
    if (previous !== null) {
      marks.set(edition, null);
      return;
    }
    const value = JSON.stringify({
      at: new Date().toISOString(),
      reason: "remoção de votos sem desconto confirmado",
      run: randomUUID(),
    });
    await ops.put(key, value);
    marks.set(edition, unknown ? null : value);
  };
  /** Retira a marca desta execução; a regravada por outro (ex.: falha do DO) fica. Nunca lança. */
  const unmark = async (edition: string) => {
    const own = marks.get(edition);
    if (!own) return;
    const key = statsDoPendingKey(brand, edition);
    try {
      // `null` também apaga: o KV guarda a leitura negativa de antes do PUT por até ~60 s.
      const current = await ops.get(key);
      if (current === null || current === own) await ops.delete(key);
    } catch (e) {
      console.warn(
        `[purge] ${bp}stats:${edition} JÁ foi descontado, mas a pendência ${key} não saiu (${(e as Error).message}). ` +
          `NÃO descontar à mão; rodar: ${recoveryCommand(brand, edition)} (recalcula dos votos e retira a marca)`,
      );
    }
  };

  let deleteFailure: unknown = null;
  try {
    for (const vk of voteKeys) {
      const raw = await ops.get(vk);
      const edition = vk.match(voteRe)?.[1];
      const known = edition !== undefined && isValidVoteEditionFormat(edition);
      let v: VoteRecord | null = null;
      if (known && raw) {
        try { v = JSON.parse(raw) as VoteRecord; } catch { /* apagado sem entrar no desconto */ }
      }
      if (v) await mark(edition!);
      try {
        await ops.delete(vk);
      } catch (e) {
        // O DELETE pode ter valido com a resposta perdida: a marca desta edição fica.
        if (known) marks.set(edition, null);
        throw e;
      }
      deleted.push(vk);
      log(`  [del] ${vk}`);
      if (!known) {
        // Só o trecho da edição: a chave inteira tem o e-mail.
        console.warn(`[purge] voto apagado com edição não reconhecida ("${edition ?? "?"}") — stats não ajustado`);
        continue;
      }
      if (!v) continue;
      const cur = deltas.get(edition) ?? { total: 0, voted_a: 0, voted_b: 0, correct_count: 0 };
      cur.total += 1;
      if (v.choice === "A") cur.voted_a += 1;
      if (v.choice === "B") cur.voted_b += 1;
      if (v.correct === true) cur.correct_count += 1;
      deltas.set(edition, cur);
    }
  } catch (e) {
    deleteFailure = e;
  }

  // Percorre TODAS as edições mesmo se uma falhar: os votos já saíram, então
  // um stats pulado aqui não é recuperável por re-run. As falhas viram um erro
  // único no fim, listando cada chave (com o alvo, quando a leitura deu certo).
  const statsAdjusted: string[] = [];
  const statsFailures: string[] = [];
  log(`\n[purge] ajustando stats:{edition} pra ${deltas.size} edition(s) (só votos apagados)...`);
  for (const [edition, delta] of deltas) {
    const sKey = `${bp}stats:${edition}`;
    // Lido ANTES do sync: se o Worker descontar e a resposta se perder, gravar este alvo não desconta de novo.
    let raw: string | null = null;
    let readError: Error | null = null;
    try {
      raw = await ops.get(sKey);
    } catch (e) {
      readError = e as Error;
    }
    if (sync && (await sync(edition, delta))) {
      statsAdjusted.push(sKey);
      log(`  [adj]  ${sKey} (DO e KV, pelo Worker)`);
      await unmark(edition);
      continue;
    }
    if (readError) {
      statsFailures.push(
        `${sKey}: leitura falhou (${readError.message}) — descontar à mão total-${delta.total} ` +
          `a-${delta.voted_a} b-${delta.voted_b} correct-${delta.correct_count}`,
      );
      continue;
    }
    // Com `sync` falho o DO segue com o total antigo: a marca fica.
    if (!raw) { log(`  [skip] ${sKey} não existe`); if (!sync) await unmark(edition); continue; }
    let s: StatsRecord;
    try { s = JSON.parse(raw) as StatsRecord; } catch { log(`  [skip] ${sKey} parse error`); continue; }
    s.total = Math.max(0, s.total - delta.total);
    s.voted_a = Math.max(0, s.voted_a - delta.voted_a);
    s.voted_b = Math.max(0, s.voted_b - delta.voted_b);
    s.correct_count = Math.max(0, s.correct_count - delta.correct_count);
    try {
      await ops.put(sKey, JSON.stringify(s));
    } catch (e) {
      statsFailures.push(
        `${sKey}: gravação falhou (${(e as Error).message}) — gravar à mão total=${s.total} a=${s.voted_a} ` +
          `b=${s.voted_b} correct=${s.correct_count}`,
      );
      continue;
    }
    statsAdjusted.push(sKey);
    log(`  [adj]  ${sKey} → total=${s.total} a=${s.voted_a} b=${s.voted_b} correct=${s.correct_count}`);
    if (!sync) await unmark(edition);
  }

  if (statsFailures.length > 0) {
    throw new Error(
      `ajuste de ${statsFailures.length} stats:* falhou depois dos votos já apagados — esses stats ficaram ` +
        `altos e re-rodar NÃO corrige (preferir o rebuild-stats.ts --execute da edição ao ajuste à mão, ` +
        `nunca os dois):\n  ${statsFailures.join("\n  ")}`,
      { cause: deleteFailure ?? undefined },
    );
  }
  if (deleteFailure) throw deleteFailure;
  return { deleted, statsAdjusted };
}
