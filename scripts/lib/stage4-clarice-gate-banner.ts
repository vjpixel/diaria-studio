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
 */

import type { InvariantViolation } from "./invariant-checks/types.ts";
import { checkClaricePending } from "./invariant-checks/stage-4/edicao.ts";
import { checkSocialClaricePending } from "./invariant-checks/stage-4/social.ts";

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
