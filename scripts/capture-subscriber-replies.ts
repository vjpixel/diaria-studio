/**
 * capture-subscriber-replies.ts (#16363)
 *
 * Captura das respostas de assinantes do §0-replies por script (Gmail REST,
 * mesmo OAuth do inbox), no lugar do subagente que abria cada thread pelo
 * conector. Nenhum modelo lê o corpo das mensagens nesta etapa: texto de
 * leitor é dado não confiável, e quem abria a thread tinha todas as
 * ferramentas, envio inclusive.
 *
 * Grava o mesmo contrato que `filter-subscriber-replies.ts` consome. Não filtra
 * nada (#16110): toda thread da busca é gravada. O stdout é só o resumo
 * (contagens e domínios), nunca corpo nem nome de remetente.
 *
 * Uso:
 *   npx tsx scripts/capture-subscriber-replies.ts --out {EDITION_DIR}/_internal/captured-replies.json
 *     [--skip-processed a.json,b.json]   # 2ª passada (Stage 6, #16119)
 *
 * Exit: 0 ok · 1 erro de API/credencial/argumento · 3 credencial de outra
 * caixa (a busca voltaria vazia sem erro).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gFetch } from "./google-auth.ts";
import { extractTextPart, searchThreadIds } from "./fetch-newsletter-threads.ts";
import { buildRepliesSearchQuery, KNOWN_NEWSLETTER_REPLY_ADDRESSES } from "./lib/newsletter-reply-addresses.ts";
import { canonicalizeGmail, parseFromAddress } from "./lib/canonicalize-gmail.ts";
import { isEditorAddress } from "./filter-subscriber-replies.ts";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import { stripHtml } from "./lib/strip-html.ts";
import type { GmailMessagePart } from "./lib/schemas/gmail.ts";

const GMAIL_API = "https://www.googleapis.com/gmail/v1/users/me";
export const EXIT_WRONG_MAILBOX = 3;

export type GmailRequest = <T>(path: string) => Promise<T>;

interface RestMessage {
  id: string;
  internalDate?: string;
  labelIds?: string[];
  snippet?: string;
  payload?: GmailMessagePart & { headers?: Array<{ name: string; value: string }> };
}

export type CapturedReplyThread = {
  thread_id: string;
  message_id: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  body: string;
  view: "FULL_CONTENT";
  snippet: string;
  body_truncated?: boolean;
  alreadyRepliedByEditor: boolean;
  hasPendingDraft?: boolean;
};

export interface SkippedThread {
  thread_id: string;
  sender_domain: string;
  date: string;
  captured_date: string;
}

/**
 * Onde a citação começa. O corte fica DEPOIS do marcador (a linha de atribuição
 * permanece: a triagem da Clarice corta nela).
 */
const QUOTE_MARKERS: RegExp[] = [
  // "Em …, … <x@y> escreveu:" / "On … wrote:", quebrada em até 3 linhas.
  /^[ \t]*(?:em|on)[ \t][^\n]*\d[^\n]*(?:\n(?=[ \t]*\S)[^\n]*){0,3}?\b(?:escreveu|wrote)[ \t]*:/gim,
  /^[ \t]*-{2,}[ \t]*(?:original message|mensagem original)[ \t]*-{2,}/gim,
  // Bloco do Outlook: De: … Enviado:
  /^[ \t]*(?:de|from)[ \t]*:[^\n]*\n(?:[ \t]*[^\n:]{1,30}:[^\n]*\n){0,4}?[ \t]*(?:enviad[ao]|sent)[ \t]*:/gim,
];

/**
 * "Em 2020 ... ele escreveu:" é texto do leitor: a atribuição de citação traz
 * também endereço, hora ou `<...>`.
 */
const ATTRIBUTION_EVIDENCE = /@|\b\d{1,2}:\d{2}\b|<[^<>\n]+>/;

export function cutAtQuote(body: string): string {
  const text = body.replace(/\r\n?/g, "\n");
  let end = Infinity;
  let start = Infinity;
  for (const [i, re] of QUOTE_MARKERS.entries()) {
    // Só o 1º marcador (atribuição) pede evidência extra.
    const m = [...text.matchAll(re)].find((x) => i > 0 || ATTRIBUTION_EVIDENCE.test(x[0]));
    if (m && m.index < start) {
      start = m.index;
      end = m.index + m[0].length;
    }
  }
  return (end === Infinity ? text : text.slice(0, end)).trim();
}

function header(msg: RestMessage, name: string): string {
  return msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function htmlText(part: GmailMessagePart): string {
  if (part.mimeType === "text/html" && part.body?.data) {
    return stripHtml(Buffer.from(part.body.data, "base64url").toString("utf8"));
  }
  for (const child of part.parts ?? []) {
    const text = htmlText(child);
    if (text) return text;
  }
  return "";
}

function isoDate(msg: RestMessage): string {
  const ms = Number(msg.internalDate);
  return msg.internalDate && Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

/**
 * `From` do editor ou do projeto, sem `SENT`: o editor escrevendo de outro
 * endereço chega na INBOX. Header ambíguo nunca conta (#16426).
 */
function isOwnSender(msg: RestMessage): boolean {
  const { address, untrusted } = parseFromAddress(header(msg, "From"));
  if (untrusted) return false;
  const canon = canonicalizeGmail(address);
  return isEditorAddress(address) || KNOWN_NEWSLETTER_REPLY_ADDRESSES.some((a) => canonicalizeGmail(a) === canon);
}

/**
 * Converte uma thread REST no registro capturado. A mensagem é a mais recente do
 * LEITOR (nem enviada, nem rascunho, nem de endereço do editor/projeto); sem
 * nenhuma, a mais recente não-rascunho.
 */
export function toCapturedThread(
  thread: { id: string; messages?: RestMessage[] },
  draftThreadIds: ReadonlySet<string> | null,
): CapturedReplyThread | null {
  const sorted = [...(thread.messages ?? [])].sort(
    (a, b) => (Number(a.internalDate) || 0) - (Number(b.internalDate) || 0),
  );
  const nonDraft = sorted.filter((m) => !m.labelIds?.includes("DRAFT"));
  const msg =
    nonDraft.filter((m) => !m.labelIds?.includes("SENT") && !isOwnSender(m)).at(-1) ?? nonDraft.at(-1);
  if (!msg) return null;
  // Resposta do editor por outro endereço, DEPOIS da do leitor, também é respondida
  // (antes dela pode ser a própria edição recebida pelo editor).
  const answeredElsewhere = nonDraft.slice(nonDraft.indexOf(msg) + 1).some(isOwnSender);
  const raw = msg.payload ? extractTextPart(msg.payload) || htmlText(msg.payload) : "";
  return {
    thread_id: thread.id,
    message_id: msg.id,
    from: header(msg, "From"),
    to: header(msg, "To"),
    subject: header(msg, "Subject"),
    date: isoDate(msg),
    body: cutAtQuote(raw),
    view: "FULL_CONTENT",
    snippet: msg.snippet ?? "",
    // Corpo grande vem como anexo (sem `data`): não fingir que veio inteiro.
    ...(raw ? {} : { body_truncated: true }),
    alreadyRepliedByEditor: answeredElsewhere || sorted.some((m) => m.labelIds?.includes("SENT")),
    ...(draftThreadIds ? { hasPendingDraft: draftThreadIds.has(thread.id) } : {}),
  };
}

/** Maior `date` já capturada por thread, lida dos registros anteriores. */
export function capturedDates(records: ReadonlyArray<{ thread_id?: string; date?: string }>): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of records) {
    const ms = Date.parse(r.date ?? "");
    if (!r.thread_id || !Number.isFinite(ms)) continue;
    out.set(r.thread_id, Math.max(ms, out.get(r.thread_id) ?? 0));
  }
  return out;
}

async function listDraftThreadIds(request: GmailRequest): Promise<Set<string>> {
  const ids = new Set<string>();
  const params = new URLSearchParams({ q: "newer_than:30d", maxResults: "100" });
  for (;;) {
    const page = await request<{ drafts?: Array<{ message?: { threadId?: string } }>; nextPageToken?: string }>(
      `drafts?${params}`,
    );
    for (const d of page.drafts ?? []) if (d.message?.threadId) ids.add(d.message.threadId);
    if (!page.nextPageToken || page.nextPageToken === params.get("pageToken")) return ids;
    params.set("pageToken", page.nextPageToken);
  }
}

export async function captureReplies(opts: {
  request: GmailRequest;
  processed?: ReadonlyArray<{ thread_id?: string; date?: string }>;
  query?: string;
}): Promise<{ threads: CapturedReplyThread[]; skipped: SkippedThread[]; found: number; draftsError: string | null }> {
  const { request } = opts;
  const ids = await searchThreadIds(opts.query ?? buildRepliesSearchQuery(), 100, request);
  let drafts: Set<string> | null = null;
  let draftsError: string | null = null;
  try {
    drafts = await listDraftThreadIds(request);
  } catch (e) {
    draftsError = e instanceof Error ? e.message : String(e);
  }
  const seen = capturedDates(opts.processed ?? []);
  const threads: CapturedReplyThread[] = [];
  const skipped: SkippedThread[] = [];
  for (const id of ids) {
    const rest = await request<{ id: string; messages?: RestMessage[] }>(`threads/${id}?format=full`);
    const t = toCapturedThread(rest, drafts);
    if (!t) continue;
    const prev = seen.get(t.thread_id);
    // Data ausente/inválida dos dois lados: grava (nunca presumir repetição).
    if (prev !== undefined && Date.parse(t.date) <= prev) {
      skipped.push({
        thread_id: t.thread_id,
        sender_domain: t.from.match(/@([^\s<>"]+)/)?.[1]?.toLowerCase() ?? "desconhecido",
        date: t.date,
        captured_date: new Date(prev).toISOString(),
      });
      continue;
    }
    threads.push(t);
  }
  return { threads, skipped, found: ids.length, draftsError };
}

const defaultRequest: GmailRequest = async <T>(path: string): Promise<T> => {
  const res = await gFetch(`${GMAIL_API}/${path}`);
  if (!res.ok) throw new Error(`Gmail API error (${res.status}) at /${path.split("?")[0]}`);
  return (await res.json()) as T;
};

async function main(): Promise<void> {
  const { values } = parseArgs(process.argv.slice(2));
  if (!values.out) {
    console.error("uso: capture-subscriber-replies.ts --out <arquivo> [--skip-processed a.json,b.json]");
    process.exit(1);
  }
  const config = JSON.parse(readFileSync("platform.config.json", "utf8")) as {
    inbox?: { editor_personal_email?: string };
  };
  const expected = config.inbox?.editor_personal_email;
  const profile = await defaultRequest<{ emailAddress?: string }>("profile");
  if (expected && canonicalizeGmail(profile.emailAddress ?? "") !== canonicalizeGmail(expected)) {
    console.error(
      "[capture-subscriber-replies] a credencial de data/.credentials.json é de outra caixa que não a de inbox.editor_personal_email — nada capturado.",
    );
    process.exit(EXIT_WRONG_MAILBOX);
  }
  const processed: Array<{ thread_id?: string; date?: string }> = [];
  for (const file of (values["skip-processed"] ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!existsSync(file)) continue;
    try {
      processed.push(...(JSON.parse(readFileSync(file, "utf8")) as typeof processed));
    } catch {
      console.error(`[capture-subscriber-replies] registro ilegível, threads dele serão reabertas: ${file}`);
    }
  }
  const result = await captureReplies({ request: defaultRequest, processed });
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result.threads, null, 2) + "\n", "utf8");
  console.log(
    JSON.stringify({
      out: values.out,
      found: result.found,
      written: result.threads.length,
      skipped: result.skipped,
      drafts_ok: result.draftsError === null,
      body_truncated: result.threads.filter((t) => t.body_truncated).length,
    }),
  );
  if (result.draftsError) console.error(`[capture-subscriber-replies] drafts.list falhou: ${result.draftsError}`);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[capture-subscriber-replies] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
