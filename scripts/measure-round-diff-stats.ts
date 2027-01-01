#!/usr/bin/env npx tsx
/**
 * scripts/measure-round-diff-stats.ts (#7113)
 *
 * @one-off-validity: permanente motivo="métrica operacional contínua — mede o diff de CADA rodada autônoma pra sempre, não uma sonda pontual; nome bate com o padrão measure-* por coincidência de vocabulário, não por ser efêmero (ver #7114)"
 *
 * Roda no fim de toda rodada `/diaria-overnight`/`/diaria-develop`/
 * `/diaria-continuo` (Fase 2 — compilação do relatório, mesmo ponto onde
 * `check-overnight-token-instrumentation.ts` já roda): calcula o diff
 * `git diff --numstat {base}..{head}` da rodada inteira e persiste o
 * resultado em `data/run-log.jsonl` (evento `round_diff_stats`, ver
 * `scripts/lib/round-diff-stats.ts`) e em
 * `data/round-diff-stats/{máquina}.jsonl`, que sincroniza entre máquinas
 * (o run-log não sincroniza, #18194).
 *
 * `{base}` é o commit-base da rodada — o coordenador grava isso no início
 * da Fase 0/1 (ex: `git rev-parse HEAD` antes do 1º dispatch); `{head}` é o
 * HEAD atual no momento da medição (default). Não é o diff de 1 PR — é o
 * diff acumulado de TODOS os merges da rodada.
 *
 * `--session-kind` aceita `overnight`, `develop`, `continuo` ou `interactive`
 * (#7292, defeito 1 — sessão interativa coordenada, protocolo de
 * `docs/coordenacao-merges.md`, passou a poder se declarar; antes só as 3
 * skills automatizadas emitiam, e a série de 7d media só metade do
 * trabalho real do repo).
 *
 * Uso:
 *   npx tsx scripts/measure-round-diff-stats.ts --base <sha> --session-kind overnight
 *   npx tsx scripts/measure-round-diff-stats.ts --base <sha> --head <sha> --session-kind develop --edition 260902
 *   npx tsx scripts/measure-round-diff-stats.ts --base <sha> --session-kind continuo --dry-run
 *   npx tsx scripts/measure-round-diff-stats.ts --base <sha> --session-kind interactive
 *
 * `--own-shas a,b,c` (#13606): mede só a soma dos diffs desses commits (os
 * `merged_sha` do plano da sessão), não `base..head` inteiro — que inclui os
 * merges de sessões concorrentes (ex: overnight do 300 durante um develop) e
 * os atribui à rodada. Lista vazia (`--own-shas ""`) é recusada sem persistir
 * evento (#15893). Sem a flag, mantém o diff `base..head` de sempre.
 *
 * `--plan data/overnight/AAMMDDx/plan.json` ou `--prs 12,34` (#15940) derivam
 * os SHAs próprios sozinhos: `mergeCommit` da PR, ou o commit `trem(#6300)` de
 * `base..head` que cita o número (PR do trem fica fechada sem `mergeCommit`).
 * `--plan` mede as PRs do estúdio com `timeline.merged`. PR sem SHA resolvido
 * recusa (exit 1, nada persistido). Soma-se a `--own-shas` explícito.
 *
 * Medição repetida da mesma rodada (mesmo `--session-kind` + `--base`) substitui
 * a anterior: as séries seguem append-only, o `round-diff-stats-report` fica com
 * a mais recente por rodada (#15940).
 *
 * `--dry-run` calcula e imprime, mas NÃO grava nada.
 *
 * Falha ALTA (exit 1) se `--base`/`--session-kind` faltarem ou o `git diff`
 * falhar — refs de rodada são sempre locais (nunca dependem de rede/API
 * externa), então não há degradação fail-soft aqui: se não dá pra calcular,
 * é um erro real de uso do comando, não uma condição externa indisponível.
 *
 * Sem `--head`, faz `git fetch origin` e mede contra `origin/master` quando
 * HEAD está atrás dele (#13425 — senão a rodada vira `+0/-0` falso); se o
 * fetch falha e HEAD está atrás do `origin/master` local, recusa.
 *
 * Também falha ALTA (exit 1, nada persistido, inclusive em `--dry-run`)
 * quando `--base` não é ancestral de `--head` (#10422) — o diff sairia
 * invertido. Ver o comentário no ponto da checagem.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { getArg, hasFlag, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { checkIsAncestor, getDiffLineStats, getOwnCommitsDiffStats } from "./lib/diff-line-stats.ts";
import { logEvent } from "./lib/run-log.ts";
import { appendSharedRoundDiffStats } from "./lib/round-diff-stats-store.ts";
import { readPlanJson } from "./lib/plan-safe-backup.ts";
import { deriveOwnShas, mergedStudioPrsFromPlan, parsePrList } from "./lib/round-own-shas.ts";
import {
  buildRoundDiffStatsRecord,
  buildRoundDiffStatsRunLogEvent,
  isValidRoundSessionKind,
  VALID_ROUND_SESSION_KINDS,
} from "./lib/round-diff-stats.ts";
import { resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts";

const LOG_PREFIX = "[measure-round-diff-stats]";
const REMOTE_HEAD = "origin/master";

/**
 * #13425: sem `--head` explícito, o HEAD do checkout pode estar parado na
 * própria base (ff recusado por sujeira de outra sessão) ou atrás do que a
 * rodada mergeou — `base..HEAD` daria `+0/-0` falso. Faz `git fetch origin`
 * e, se HEAD é ancestral ESTRITO de `origin/master`, mede contra ele. Se o
 * fetch falha e o `origin/master` local (possivelmente defasado) está à
 * frente de HEAD, recusa em vez de gravar zero falso; fetch falho sem nada à
 * frente só avisa.
 */
export function resolveDefaultHead(cwd: string): { head: string; error?: string } {
  const git = (args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
  const fetch = git(["fetch", "--quiet", "origin"]);
  const fetchOk = fetch.status === 0;
  if (git(["rev-parse", "--verify", "--quiet", REMOTE_HEAD]).status !== 0) {
    if (!fetchOk) console.warn(`${LOG_PREFIX} aviso: git fetch origin falhou e ${REMOTE_HEAD} não existe; medindo contra HEAD.`);
    return { head: "HEAD" };
  }
  const same = git(["rev-parse", "HEAD"]).stdout.trim() === git(["rev-parse", REMOTE_HEAD]).stdout.trim();
  const behind = !same && git(["merge-base", "--is-ancestor", "HEAD", REMOTE_HEAD]).status === 0;
  if (behind && fetchOk) {
    console.warn(`${LOG_PREFIX} aviso: HEAD está atrás de ${REMOTE_HEAD}; medindo contra ${REMOTE_HEAD}.`);
    return { head: REMOTE_HEAD };
  }
  if (behind) {
    return {
      head: "HEAD",
      error: `git fetch origin falhou (${String(fetch.stderr ?? "").trim() || `exit ${fetch.status}`}) e HEAD está atrás de ${REMOTE_HEAD} (local, possivelmente defasado); ` +
        `o diff subestimaria a rodada. Corrija o acesso ao remoto ou passe --head explícito.`,
    };
  }
  if (!fetchOk) console.warn(`${LOG_PREFIX} aviso: git fetch origin falhou; ${REMOTE_HEAD} local pode estar defasado.`);
  return { head: "HEAD" };
}

/** `--plan plan.json` (PRs com timeline.merged) ou `--prs 1,2,3`; exatamente um dos dois. */
export function resolvePrsFromArgs(
  planPath: string,
  prsRaw: string | null,
): { prs: number[] } | { error: string } {
  if (planPath && prsRaw !== null) return { error: "--plan e --prs são exclusivos" };
  let prs: number[];
  if (prsRaw !== null) {
    const parsed = parsePrList(prsRaw);
    if (!parsed) return { error: `--prs inválido: '${prsRaw}' (esperado: números de PR separados por vírgula)` };
    prs = parsed;
  } else {
    const read = readPlanJson(resolve(planPath));
    if (read.status !== "ok") return { error: read.message };
    prs = mergedStudioPrsFromPlan(read.plan);
  }
  if (prs.length === 0) {
    return { error: "nenhuma PR para medir (plano sem timeline.merged / --prs vazio); rodada sem merge pula a medição" };
  }
  return { prs };
}

/** `mergeCommit.oid` da PR, ou `null` (PR fechada pelo trem, não mergeada ou `gh` indisponível). */
function mergeCommitOfPr(pr: number, cwd: string): string | null {
  const r = spawnSync("gh", ["pr", "view", String(pr), "--json", "mergeCommit", "-q", ".mergeCommit.oid"], { cwd, encoding: "utf8" });
  const oid = r.status === 0 ? (r.stdout ?? "").trim() : "";
  return /^[0-9a-f]{40}$/.test(oid) ? oid : null;
}

async function main(): Promise<number | void> {
  if (refuseDryRunValue(process.argv.slice(2), "measure-round-diff-stats")) return 2; // #17711
  const argv = process.argv.slice(2);
  const base = getArg(argv, "base");
  const explicitHead = getArg(argv, "head");
  const sessionKind = getArg(argv, "session-kind");
  const edition = getArg(argv, "edition") || null;
  const dryRun = hasFlag(argv, "dry-run");
  const ownShasGiven = argv.some((a) => a === "--own-shas" || a.startsWith("--own-shas="));
  const ownShasArg = getArg(argv, "own-shas");
  const ownShas = ownShasArg.split(",").map((x) => x.trim()).filter(Boolean);
  const planPath = getArg(argv, "plan");
  const prsGiven = argv.some((a) => a === "--prs" || a.startsWith("--prs="));
  const prsArg = getArg(argv, "prs");
  const derive = Boolean(planPath) || prsGiven;

  if (ownShasGiven && ownShas.length === 0) {
    console.error(`${LOG_PREFIX} --own-shas veio vazio: informe ao menos um SHA; nada persistido.`);
    return 1;
  }
  let derivePrs: number[] = [];
  if (derive) {
    const prs = resolvePrsFromArgs(planPath, prsGiven ? prsArg : null);
    if ("error" in prs) {
      console.error(`${LOG_PREFIX} ${prs.error}; nada persistido.`);
      return 1;
    }
    derivePrs = prs.prs;
  }

  if (!base || !sessionKind) {
    console.error(`${LOG_PREFIX} uso: --base <sha> --session-kind ${VALID_ROUND_SESSION_KINDS.join("|")} [--head <sha>] [--edition AAMMDD] [--dry-run]`);
    return 1;
  }
  if (!isValidRoundSessionKind(sessionKind)) {
    console.error(`${LOG_PREFIX} --session-kind inválido: '${sessionKind}' (esperado: ${VALID_ROUND_SESSION_KINDS.join(", ")})`);
    return 1;
  }

  // #10422: `base` precisa ser ancestral de `head`. Se o checkout local está
  // ATRÁS da base (ex: `git pull` falhou por sujeira de outra sessão), o
  // `git diff base..head` não erra — devolve o diff INVERTIDO, e persistir
  // isso contamina a série de 7d. Escolhido checar ancestralidade em vez de
  // medir contra `origin/master`: `origin/master` local também pode estar
  // defasado (sem fetch) e não é o HEAD que a rodada de fato produziu —
  // a ancestralidade é o invariante que torna `base..head` uma medida válida
  // em qualquer cenário, e recusar é melhor que adivinhar outra ref.
  const cwd = resolve(process.cwd());
  let head = explicitHead || "HEAD";
  if (!explicitHead) {
    const resolved = resolveDefaultHead(cwd);
    if (resolved.error) {
      console.error(`${LOG_PREFIX} recusado, nada persistido: ${resolved.error}`);
      return 1;
    }
    head = resolved.head;
  }
  const ancestry = checkIsAncestor(base, head, { cwd });
  if (ancestry.verdict !== "ancestor") {
    const why =
      ancestry.verdict === "not-ancestor"
        ? `--base ${base} não é ancestral de ${head} — o checkout está atrás da base (ou divergiu); ` +
          `o diff sairia invertido. Atualize o checkout (git fetch && git merge --ff-only) ou passe --head origin/master.`
        : `não foi possível verificar se ${base} é ancestral de ${head}: ${ancestry.detail}`;
    console.error(`${LOG_PREFIX} recusado, nada persistido: ${why}`);
    return 1;
  }

  const allOwn = [...ownShas];
  if (derive) {
    const derived = deriveOwnShas({
      prs: derivePrs,
      mergeCommitOf: (pr) => mergeCommitOfPr(pr, cwd),
      logLines: spawnSync("git", ["log", `${base}..${head}`, "--format=%H %s"], { cwd, encoding: "utf8" }).stdout ?? "",
    });
    if (derived.unresolved.length > 0) {
      console.error(
        `${LOG_PREFIX} recusado, nada persistido: sem mergeCommit nem commit trem(#6300) em ${base}..${head} para a(s) PR(s) ` +
          `${derived.unresolved.map((n) => `#${n}`).join(", ")}; a medição sairia incompleta. ` +
          `Confira se a PR mergeou e se --base/--head cobrem o merge, ou passe --own-shas explícito.`,
      );
      return 1;
    }
    for (const sha of derived.shas) if (!allOwn.includes(sha)) allOwn.push(sha);
    console.log(`${LOG_PREFIX} SHAs próprios derivados de ${derivePrs.map((n) => `#${n}`).join(", ")}: ${derived.shas.join(", ")}`);
  }

  let stats;
  try {
    stats =
      !ownShasGiven && !derive
        ? getDiffLineStats(base, head, { cwd })
        : getOwnCommitsDiffStats(allOwn, { cwd });
  } catch (e) {
    console.error(`${LOG_PREFIX} ${(e as Error).message}`);
    return 1;
  }

  const record = buildRoundDiffStatsRecord({
    sessionKind,
    base,
    head,
    stats,
    ownShas: ownShasGiven || derive ? allOwn : undefined,
  });
  const ratioLabel = record.ratio === null ? "sem remoções" : `${record.ratio.toFixed(1)}:1`;
  console.log(
    `${LOG_PREFIX} ${sessionKind} ${base}..${head}: +${record.added}/-${record.removed} ` +
      `(${record.files} arquivo(s), razão ${ratioLabel}, líquido ${record.net >= 0 ? "+" : ""}${record.net})`,
  );

  if (dryRun) {
    console.log(`${LOG_PREFIX} --dry-run: nada persistido.`);
    return;
  }

  // #17819: o git mede o checkout do cwd; o evento vai pro run-log do principal.
  const root = resolveMainCheckoutRoot(cwd);
  if (logEvent(buildRoundDiffStatsRunLogEvent(record, edition), root)) {
    console.log(`${LOG_PREFIX} evento round_diff_stats persistido em data/run-log.jsonl.`);
  }
  // #18194: o run-log não sincroniza; as outras máquinas leem deste arquivo.
  try {
    const path = appendSharedRoundDiffStats(record, edition, root);
    console.log(`${LOG_PREFIX} medição gravada na série compartilhada: ${path}`);
  } catch (e) {
    console.warn(
      `${LOG_PREFIX} AVISO: não gravei na série compartilhada (${(e as Error).message}); ` +
        `o alarme e as outras máquinas não veem esta rodada.`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error(`${LOG_PREFIX} erro inesperado: ${(e as Error).message}`) });
}
