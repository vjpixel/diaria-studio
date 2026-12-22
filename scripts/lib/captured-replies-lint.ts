/**
 * #16110: lint do `_internal/captured-replies.json` (captura do §0-replies).
 *
 * Na 261222 o subagente de captura leu a maioria das threads em view MINIMAL e
 * gravou o corpo de uma assinante incompleto. O filtro (`filter-subscriber-replies.ts`)
 * decidia sobre um texto que não era o da resposta, e nada acusava. Este lint é
 * puro e fica fora do filtro: aponta o que a captura gravou de errado, thread a
 * thread, para o `main()` do filtro avisar e para o gate nomear.
 *
 * O que ele NÃO faz: decidir se a thread é resposta de assinante (isso é do
 * filtro) nem tocar o arquivo.
 */

export type CapturedLintCode =
  | "missing_thread_id"
  | "body_empty"
  | "view_not_full"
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
  /** Trecho que o Gmail devolve na busca/MINIMAL; o corpo capturado não pode ser menor que ele. */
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

/** `true` quando a view declarada não é a completa. Ausente = captura legada, não acusa. */
function isNonFullView(view: unknown): boolean {
  if (typeof view !== "string" || !view.trim()) return false;
  return !/^full(_content)?$/i.test(view.trim());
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
      const snippet = typeof t.snippet === "string" ? normalizeSpace(t.snippet.replace(/\u2026\s*$/, "")) : "";
      if (t.body_truncated === true) {
        push("body_truncated", "captura marcou body_truncated");
      } else if (TRUNCATION_MARKER_RE.test(body)) {
        push("body_truncated", "corpo termina em marcador de corte");
      } else if (snippet && normBody.length < snippet.length) {
        push("body_truncated", `corpo (${normBody.length} caracteres) menor que o snippet da thread (${snippet.length})`);
      }
    }
    if (isNonFullView(t.view)) {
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
    `⚠️  captured-replies.json: ${byIndex.size} de ${threads.length} thread(s) com captura suspeita (#16110) — reler em FULL_CONTENT antes de confiar no filtro:`,
  ];
  for (const [index, list] of byIndex) {
    const t = threads[index] ?? {};
    lines.push(
      `   - ${t.from ?? "?"} — "${String(t.subject ?? "").slice(0, 60)}" [${list.map((i) => i.code).join(", ")}] ${list.map((i) => i.message).join("; ")}`,
    );
  }
  return lines;
}
