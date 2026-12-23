/**
 * #16110: lint do `_internal/captured-replies.json` (captura do §0-replies).
 *
 * Na 261222 o subagente de captura leu a maioria das threads em view MINIMAL e
 * gravou o corpo de uma assinante incompleto. O filtro (`filter-subscriber-replies.ts`)
 * decidia sobre um texto que não era o da resposta, e nada acusava. Este lint é
 * puro e fica fora do filtro: aponta o que a captura gravou de errado, thread a
 * thread, para o `main()` do filtro avisar e para o gate nomear.
 *
 * Contrato com o playbook do §0-replies (a prosa vive aqui, não no playbook):
 *  - o subagente de captura não filtra nada: grava TODA thread da busca;
 *  - lê em FULL_CONTENT e grava `view`; `view` ausente é `view_missing` (só o `--in` do
 *    filtro chama o lint, edições antigas lidas por `collectPriorRespondentEmails` não);
 *  - `snippet` é o da MENSAGEM do leitor (`message_id`), nunca o da thread nem de outra
 *    mensagem; vem com a citação e entidades HTML, e só o texto novo dele é comparado ao corpo;
 *  - corpo que não veio inteiro leva `body_truncated: true`.
 *
 * O que ele NÃO faz: decidir se a thread é resposta de assinante (isso é do
 * filtro) nem tocar o arquivo.
 */

export type CapturedLintCode =
  | "missing_thread_id"
  | "body_empty"
  | "view_not_full"
  | "view_missing"
  | "body_truncated";

export interface CapturedLintIssue {
  /** Posição da thread no array de entrada. */
  index: number;
  thread_id: string | null;
  code: CapturedLintCode;
  message: string;
}

/** Forma mínima lida pelo lint (a `CapturedReply` do filtro é compatível). */
export interface LintableCapturedThread {
  thread_id?: string;
  body?: string;
  /** View do `get_thread` usada na captura: o playbook exige `FULL_CONTENT`. */
  view?: string;
  /** Snippet da mensagem do leitor (a de `message_id`), não o da thread: o texto novo dele tem de estar no corpo capturado. */
  snippet?: string;
  /** Marca explícita de corte, escrita pelo subagente de captura. */
  body_truncated?: boolean;
  [k: string]: unknown;
}

/** Marcador de corte no FIM do corpo: `[truncated]`, `[...]`, `[…]`, `[corpo cortado …]`. */
const TRUNCATION_MARKER_RE = /\[\s*(?:\.{3}|\u2026|truncated|truncado|corpo cortado)[^\]]*\]\s*$/i;

function normalizeSpace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** `true` quando a view declarada não é a completa (`view` ausente é outro código: `view_missing`). */
function isNonFullView(view: unknown): boolean {
  if (typeof view !== "string" || !view.trim()) return false;
  return !/^full(_content)?$/i.test(view.trim());
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

/** Dias abreviados/inteiros (PT e EN) que abrem a data da linha de atribuição. */
const WEEKDAY = "(?:seg|ter|qua|qui|sex|s[áa]b|dom|mon|tue|wed|thu|fri|sat|sun)[a-zá]*\\.?";
/**
 * Onde a citação começa num snippet de UMA linha: "Em seg., 21 de dez. de 2026 às 06:01, diar.ia…" (o snippet
 * pode terminar antes do "escreveu:"), "On Mon, …", "No dia 21/12…", "De: x Enviado: y" (Outlook).
 * `stripQuotedAndSignature` do filtro é por linha e não serve aqui.
 */
const SNIPPET_QUOTE_START_RE = new RegExp(
  `(?:^|\\s)(?:em|no dia|on)\\s+(?:${WEEKDAY},?|\\d{1,2}(?:\\s+de\\s|[/.-]\\d))|(?:^|\\s)(?:de|from):\\s.{0,200}?(?:enviado|sent):|-----\\s*(?:original message|mensagem original)`,
  "i",
);

/** Texto novo do leitor no snippet: entidades decodificadas, cortado onde a citação começa, sem a reticência final. */
export function newTextOfSnippet(snippet: string): string {
  const flat = normalizeSpace(decodeHtmlEntities(snippet).replace(/\u2026\s*$/, ""));
  const m = SNIPPET_QUOTE_START_RE.exec(flat);
  return (m ? flat.slice(0, m.index) : flat).trim();
}

export function lintCapturedReplies(threads: readonly LintableCapturedThread[]): CapturedLintIssue[] {
  const issues: CapturedLintIssue[] = [];
  threads.forEach((t, index) => {
    const thread_id = typeof t.thread_id === "string" && t.thread_id ? t.thread_id : null;
    const push = (code: CapturedLintCode, message: string): void => {
      issues.push({ index, thread_id, code, message });
    };
    if (!thread_id) push("missing_thread_id", "thread sem thread_id (sem identidade, não dá para auditar nem excluir em 2ª passada)");
    const body = typeof t.body === "string" ? t.body : "";
    if (!body.trim()) {
      push("body_empty", "corpo vazio ou ausente");
    } else {
      const normBody = normalizeSpace(body);
      const snippet = typeof t.snippet === "string" ? newTextOfSnippet(t.snippet) : "";
      if (t.body_truncated === true) {
        push("body_truncated", "captura marcou body_truncated");
      } else if (TRUNCATION_MARKER_RE.test(body)) {
        push("body_truncated", "corpo termina em marcador de corte");
      } else if (snippet && !normalizeSpace(decodeHtmlEntities(body)).includes(snippet)) {
        push("body_truncated", `o texto novo do snippet da mensagem não está no corpo capturado (${normBody.length} caracteres)`);
      }
    }
    if (typeof t.view !== "string" || !t.view.trim()) {
      push("view_missing", "captura sem o campo view: não dá para provar que a thread foi lida em FULL_CONTENT");
    } else if (isNonFullView(t.view)) {
      push("view_not_full", `thread lida em view ${String(t.view)}, não FULL_CONTENT`);
    }
  });
  return issues;
}

/** Linhas de stderr, uma por thread com problema (códigos juntos). */
export function formatCapturedLintReport(
  threads: readonly (LintableCapturedThread & { from?: string; subject?: string })[],
  issues: readonly CapturedLintIssue[],
): string[] {
  if (issues.length === 0) return [];
  const byIndex = new Map<number, CapturedLintIssue[]>();
  for (const i of issues) byIndex.set(i.index, [...(byIndex.get(i.index) ?? []), i]);
  const lines = [
    `⚠️  captured-replies.json: ${byIndex.size} de ${threads.length} thread(s) com captura suspeita (#16110) — conferir a thread no Gmail antes de confiar no filtro (não reler a thread inteira pelo conector, #15197):`,
  ];
  for (const [index, list] of byIndex) {
    const t = threads[index] ?? {};
    lines.push(
      `   - ${t.from ?? "?"} — "${String(t.subject ?? "").slice(0, 60)}" [${list.map((i) => i.code).join(", ")}] ${list.map((i) => i.message).join("; ")}`,
    );
  }
  return lines;
}
