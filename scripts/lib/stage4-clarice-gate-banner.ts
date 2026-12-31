/**
 * stage4-clarice-gate-banner.ts (#15133)
 *
 * Aviso forte no gate da Etapa 4 quando a Clarice não revisou a edição.
 *
 * **O que aconteceu na 261209.** A Clarice respondeu sem revisar (sonda de
 * erro conhecido com 0 sugestões, `probe_empty`, #14849). O Stage 2 seguiu
 * com o texto humanizado e gravou as pendências (marcador
 * `_internal/02-clarice-pending.json` da newsletter, #12257, e
 * `--record-clarice-pending` do social, #13848). Os invariantes
 * `clarice-pending` e `social-clarice-pending` levaram o aviso ao gate como
 * mais uma linha da lista de warnings, e newsletter e social foram aprovados
 * sem a revisão sem que isso ficasse claro.
 *
 * **Decisão do editor (briefing overnight 261209b, comentário `decisao-editor`
 * na #15133):** aviso forte, sem bloquear. Banner destacado no resumo
 * consolidado do gate + registro no run-log com nível `warn`; o editor aprova
 * normalmente.
 *
 * **Como entra.** O bloco `{clarice_unavailable_block}` é um dos blocos de
 * cópia literal de `stage4-newsletter-blocks.ts`: o `write` do pré-gate o
 * injeta no resumo, o `render` o imprime e o `check` da apresentação exige
 * cada linha dele no texto apresentado (exit 1 se faltou) e registra o
 * `warn` `gate_clarice_unavailable` no run-log. Clarice em dia = bloco vazio,
 * sem exigência e sem log. A fonte é a MESMA dos invariantes (as funções são
 * importadas, não reimplementadas), então banner e lista de warnings nunca
 * divergem sobre o que está pendente.
 *
 * **Caminhos sem `check` (#15163).** O fast-path do painel `/revisao`
 * (`stage4-decision.ts --read` usável) e o `--no-gates` pulam o resumo:
 * `recordClariceGateUnavailable` grava o mesmo `warn` com `details.via` e
 * devolve o banner (CLI `record --via painel|auto_approve`); o painel do
 * Studio mostra o banner no topo (`studio-gate.ts` → `rv-gate.js`).
 *
 * **Rede do sentinel (#15170).** No `--no-gates` o `record` dependia de a
 * sessão seguir a prosa do playbook. Todo caminho que grava o warn (o `check`
 * da apresentação e o `record`) deixa o marcador
 * `_internal/04-clarice-gate-warned.json`; o `pipeline-sentinel.ts write
 * --step 4` chama `ensureClariceGateWarnedOnSentinel`, que grava o warn
 * (`via: sentinel`) e imprime o banner quando a Clarice está pendente e
 * nenhum caminho gravou antes.
 *
 * CLI:
 *   npx tsx scripts/lib/stage4-clarice-gate-banner.ts record --edition-dir DIR --via auto_approve [--edition AAMMDD]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { isMainModule, refuseDryRunEntrypoint } from "./cli-args.ts";
import { logEvent, type RunLogEvent } from "./run-log.ts";
import type { InvariantViolation } from "./invariant-checks/types.ts";
import { checkClaricePending } from "./invariant-checks/stage-4/edicao.ts";
import { checkSocialClaricePending } from "./invariant-checks/stage-4/social.ts";
import { loadProjectEnvForCli } from "./env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "lib/stage4-clarice-gate-banner.ts"); // #17821

/** Nome do placeholder no template do gate e da seção no resumo do pré-gate. */
export const CLARICE_GATE_PLACEHOLDER = "clarice_unavailable_block" as const;

/** Linha de abertura e de fechamento do banner. */
export const CLARICE_BANNER_TITLE = "🟠🟠🟠  AVISO: A CLARICE NÃO REVISOU ESTA EDIÇÃO  🟠🟠🟠";
export const CLARICE_BANNER_RULE = "🟠".repeat(24);

/**
 * Pendências da Clarice na edição, newsletter primeiro. Cada função é
 * fail-soft por construção (arquivo ausente = sem pendência); um erro
 * inesperado de leitura vira uma pendência com o motivo, para o banner nunca
 * sumir em silêncio por causa de um marcador ilegível.
 */
export function collectClaricePending(editionDir: string): InvariantViolation[] {
  const out: InvariantViolation[] = [];
  for (const [rule, fn] of [
    ["clarice-pending", checkClaricePending],
    ["social-clarice-pending", checkSocialClaricePending],
  ] as const) {
    try {
      out.push(...fn(editionDir));
    } catch (e) {
      out.push({
        rule,
        message: `não deu para ler o estado da Clarice (${(e as Error).message}); conferir antes de aprovar`,
        source_issue: "#15133",
        severity: "warning",
      });
    }
  }
  return out;
}

/** Tira o `⚠️ ` que a mensagem do invariante social já traz (o banner tem o próprio destaque). */
function stripWarnPrefix(message: string): string {
  return message.replace(/^⚠️\s*/u, "");
}

/**
 * Texto do banner. Lista vazia = string vazia (o bloco não aparece e o
 * `check` não exige nada). Cada pendência vira uma linha própria, com o
 * motivo e o comando de retomada que o invariante já monta.
 */
export function renderClariceUnavailableBlock(pending: InvariantViolation[]): string {
  if (pending.length === 0) return "";
  const lines = pending.map((v) => {
    const what = v.rule === "clarice-pending" ? "Newsletter" : "Social";
    return `${what}: ${stripWarnPrefix(v.message)}`;
  });
  return [
    CLARICE_BANNER_RULE,
    CLARICE_BANNER_TITLE,
    ...lines,
    "Aprovar continua liberado (decisão do editor, #15133): o texto segue como saiu do humanizador, sem a revisão da Clarice. Para revisar antes, retomar com o comando acima.",
    CLARICE_BANNER_RULE,
  ].join("\n");
}

/** Bloco pronto para a edição (string vazia com a Clarice em dia). */
export function readClariceGateBlock(editionDir: string): string {
  return renderClariceUnavailableBlock(collectClaricePending(editionDir));
}

/**
 * #15166 — forma de uma linha do banner para o `check` da apresentação.
 *
 * O banner é o único bloco de cópia literal cujo texto varia sem que a
 * pendência mude: traz o `--edition-dir` como foi passado (absoluto ou
 * relativo, com ou sem barra final) e a frase da última tentativa de retomar
 * (`last_attempt_at`, regravada a cada `resume` que falha). Pré-gate e gate,
 * ou duas apresentações separadas por um "esperar a API" que falhou de novo,
 * geravam textos diferentes; o `check` saía 1 e a sessão colava o banner novo
 * ao lado do velho. Aqui as duas partes viram constantes, só para comparar:
 * o banner apresentado continua com o texto completo.
 *
 * Espera a linha já com os espaços colapsados. O caminho pode ter espaço
 * (Google Drive no Windows), então vai até ` --edition AAMMDD` ou até o fim da
 * linha, nunca até o 1º espaço.
 */
export function normalizeClariceBannerLine(line: string): string {
  return line
    .replace(/Última tentativa de retomar em .*?(?=Retomar antes de aprovar:)/u, "")
    .replace(/--edition-dir .+?(?= --edition \d{6}(?!\S)|$)/u, "--edition-dir <DIR>");
}

/**
 * Caminho de aprovação que pula o `check` da apresentação (#15163). `sentinel`
 * (#15170) é a rede do `pipeline-sentinel.ts write --step 4`: o gate fechou
 * sem nenhum caminho ter gravado o aviso antes.
 */
export type ClariceGateVia = "painel" | "auto_approve" | "sentinel";

/** Marcador de "o warn `gate_clarice_unavailable` desta edição já foi gravado" (#15170). */
export const CLARICE_GATE_WARNED_REL = "_internal/04-clarice-gate-warned.json";

/** Identidade de uma pendência (sem motivo nem horário, que mudam a cada retomada). */
function pendingKey(v: InvariantViolation): string {
  // No social a mensagem abre com a seção ("⚠️ d1: ..."); na newsletter há uma pendência só.
  return v.rule === "social-clarice-pending" ? `${v.rule}:${stripWarnPrefix(v.message).split(":")[0]}` : v.rule;
}

/**
 * #15248 — o marcador cobre as pendências atuais? Marcador antigo (sem a lista)
 * conta como coberto; ilegível, não (avisar de novo é o lado seguro).
 */
function markerCoversPending(editionDir: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(resolve(editionDir, CLARICE_GATE_WARNED_REL), "utf8")) as { pending?: unknown };
    if (!Array.isArray(raw.pending)) return true;
    const warned = new Set(raw.pending);
    return collectClaricePending(editionDir).every((v) => warned.has(pendingKey(v)));
  } catch {
    return false;
  }
}

/**
 * #15170 — grava o marcador depois de um warn `gate_clarice_unavailable`
 * (`via` = quem gravou: o `check` da apresentação ou um `ClariceGateVia`).
 * Nunca lança: marcador que não grava só faz o sentinel registrar de novo.
 */
export function markClariceGateWarned(editionDir: string, via: ClariceGateVia | "check", now: Date = new Date()): boolean {
  try {
    const p = resolve(editionDir, CLARICE_GATE_WARNED_REL);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ via, at: now.toISOString(), pending: collectClaricePending(editionDir).map(pendingKey) }) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * #15163 — registra o aviso nos caminhos de aprovação que não passam pelo
 * `check` da apresentação: o fast-path do painel `/revisao` do Studio
 * (`stage4-decision.ts --read` com `usable: true`) e o `--no-gates`
 * (`auto_approve`). Com a Clarice pendente, grava o `warn`
 * `gate_clarice_unavailable` com `details.via` e devolve o banner para a
 * sessão imprimir; em dia, devolve "" e não grava nada. Nunca lança: falha de
 * log vira `logged: false`.
 */
export function recordClariceGateUnavailable(
  editionDir: string,
  via: ClariceGateVia,
  opts: { edition?: string | null; log?: (e: RunLogEvent) => unknown } = {},
): { banner: string; logged: boolean } {
  const banner = readClariceGateBlock(editionDir);
  if (banner === "") return { banner, logged: false };
  const log = opts.log ?? ((e: RunLogEvent) => logEvent(e));
  const b = basename(resolve(editionDir));
  const edition = opts.edition ?? (/^\d{6}$/.test(b) ? b : null);
  try {
    log({
      edition,
      stage: 4,
      agent: "orchestrator",
      level: "warn",
      message: `gate_clarice_unavailable: gate aprovado via ${via} com a Clarice sem revisar a edição (sem o check da apresentação)`,
      details: { via, banner },
    });
    markClariceGateWarned(editionDir, via);
    return { banner, logged: true };
  } catch {
    return { banner, logged: false };
  }
}

/**
 * #15170 — rede do sentinel do Stage 4. Com a Clarice pendente e sem o
 * marcador (nenhum `check` nem `record` gravou o warn nesta edição), ou com
 * pendência que o marcador não lista (#15248), grava o
 * warn com `via: sentinel` e devolve o banner. Só no layout da diária
 * (`02-reviewed.md`). Nunca lança: o aviso não bloqueia o sentinel (#15133).
 */
export function ensureClariceGateWarnedOnSentinel(
  editionDir: string,
  opts: { edition?: string | null; log?: (e: RunLogEvent) => unknown } = {},
): { outcome: "skipped" | "already-warned" | "clean" | "recorded" | "log-failed" | "error"; banner: string } {
  try {
    if (!existsSync(resolve(editionDir, "02-reviewed.md"))) return { outcome: "skipped", banner: "" };
    if (existsSync(resolve(editionDir, CLARICE_GATE_WARNED_REL)) && markerCoversPending(editionDir)) {
      return { outcome: "already-warned", banner: "" };
    }
    const r = recordClariceGateUnavailable(editionDir, "sentinel", opts);
    if (r.banner === "") return { outcome: "clean", banner: "" };
    return { outcome: r.logged ? "recorded" : "log-failed", banner: r.banner };
  } catch {
    return { outcome: "error", banner: "" };
  }
}

const USAGE = "Uso: stage4-clarice-gate-banner.ts record --edition-dir DIR --via painel|auto_approve [--edition AAMMDD]";

/**
 * CLI `record`: imprime o banner (nada com a Clarice em dia) e grava o `warn`.
 * Exit 0 sempre que os argumentos são válidos (o aviso nunca bloqueia, #15133);
 * 2 em uso inválido.
 */
export function main(
  argv: string[],
  out: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
  log?: (e: RunLogEvent) => unknown,
): number {
  const [sub, ...rest] = argv;
  const vals: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const a = rest[i];
    const v = rest[i + 1];
    if (!["--edition-dir", "--via", "--edition"].includes(a) || v === undefined || v.startsWith("--")) {
      err(USAGE);
      return 2;
    }
    vals[a.slice(2)] = v;
  }
  const via = vals["via"];
  if (sub !== "record" || !vals["edition-dir"] || (via !== "painel" && via !== "auto_approve")) {
    err(USAGE);
    return 2;
  }
  const r = recordClariceGateUnavailable(vals["edition-dir"], via, { edition: vals["edition"] ?? null, log });
  if (r.banner !== "") out(r.banner);
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
