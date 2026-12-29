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
import { GOOGLE_CREDENTIALS_FILE, resolveSecretFile } from "./lib/secret-files.ts";
import { searchThreadIds } from "./fetch-newsletter-threads.ts";
import {
  buildRepliesSearchQuery,
  findUncoveredSenderAddresses,
  KNOWN_NEWSLETTER_REPLY_ADDRESSES,
} from "./lib/newsletter-reply-addresses.ts";
import { canonicalizeGmail, parseFromAddress } from "./lib/canonicalize-gmail.ts";
import {
  isAutomatedAddress,
  isEditorAddress,
  OUTLOOK_HEADER_SOURCE,
  stripQuotedAndSignature,
  stripSignature,
} from "./filter-subscriber-replies.ts";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { stripHtml } from "./lib/strip-html.ts";
import type { GmailMessagePart } from "./lib/schemas/gmail.ts";
refuseDryRunEntrypoint(import.meta.url, "capture-subscriber-replies.ts"); // #17821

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
  /** Há texto do leitor abaixo/intercalado na citação, ou nada antes dela. */
  text_after_quote?: boolean;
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
  /^[ \t]*(?:em|no dia|on)[ \t][^\n]*\d[^\n]*(?:\n(?=[ \t]*\S)[^\n]*){0,3}?\b(?:escreveu|wrote)[^\S\n]*:[^\S\n]*$/gim,
  /^[ \t]*-{2,}[ \t]*(?:original message|mensagem original)[ \t]*-{2,}/gim,
  // Bloco do Outlook (PT/EN, com ou sem `*`).
  new RegExp(OUTLOOK_HEADER_SOURCE, "gim"),
];

/**
 * "Em 2020 ... ele escreveu:" é texto do leitor: a atribuição de citação traz
 * também endereço, hora ou `<...>`.
 */
const ATTRIBUTION_EVIDENCE = /@|\b\d{1,2}:\d{2}\b|<[^<>\n]+>/;

export const TEXT_AFTER_QUOTE_LABEL = "[texto abaixo ou intercalado na citação]";

export interface SplitReply {
  /** Corpo de uma mensagem sozinha: texto novo do leitor seguido da atribuição. */
  body: string;
  /** Só o texto do leitor, sem a atribuição. */
  own: string;
  marker: string;
  textAfterQuote: boolean;
}

export function splitReply(raw: string, opts: { fromHtml?: boolean } = {}): SplitReply {
  const text = raw.replace(/\r\n?/g, "\n");
  let end = Infinity;
  let start = Infinity;
  let attribution = false;
  for (const [i, re] of QUOTE_MARKERS.entries()) {
    // Só o 1º marcador (atribuição) pede evidência extra.
    const m = [...text.matchAll(re)].find((x) => i > 0 || ATTRIBUTION_EVIDENCE.test(x[0]));
    if (m && m.index < start) {
      start = m.index;
      end = m.index + m[0].length;
      attribution = i === 0;
    }
  }
  if (end === Infinity) return { body: text.trim(), own: text.trim(), marker: "", textAfterQuote: false };
  const before = text.slice(0, start).trim();
  const marker = text.slice(start, end).trim();
  // Só dá para separar o texto do leitor quando a citação da atribuição, em
  // text/plain, começa em `>`. Outlook, "Mensagem original" e HTML: corte simples.
  const tail = text.slice(end).split("\n").slice(1);
  const plainAttribution = attribution && !opts.fromHtml;
  const quoted = (l: string): boolean => /^\s*>/.test(l);
  const prefixed = plainAttribution && quoted(tail.find((l) => l.trim()) ?? "");
  const extra = prefixed ? tail.filter((l) => l.trim() && !quoted(l)) : [];
  if (extra.length === 0) {
    // Na dúvida (há `>` adiante, mas a citação não começa nele), o gate confere.
    const doubt = plainAttribution && !prefixed && tail.some(quoted);
    return {
      body: text.slice(0, end).trim(),
      own: before,
      marker,
      textAfterQuote: doubt || !stripQuotedAndSignature(before),
    };
  }
  // Antes da atribuição, para o filtro (que corta nela e na assinatura) não perder.
  const own = [stripSignature(before), TEXT_AFTER_QUOTE_LABEL, ...extra].filter(Boolean).join("\n");
  return { body: `${own}\n${marker}`, own, marker, textAfterQuote: true };
}

export function cutAtQuote(body: string): string {
  return splitReply(body).body;
}

function header(msg: RestMessage, name: string): string {
  return msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function isAttachment(part: GmailMessagePart): boolean {
  const disposition = part.headers?.find((h) => h.name.toLowerCase() === "content-disposition")?.value ?? "";
  return Boolean(part.filename) || /^\s*attachment/i.test(disposition) || part.mimeType === "message/rfc822";
}

/** Todas as partes `mime` que não são anexo, na ordem; `missing` = parte sem `data` (veio como anexo da API). */
function textParts(part: GmailMessagePart, mime: string): { texts: string[]; missing: boolean } {
  const out = { texts: [] as string[], missing: false };
  const walk = (p: GmailMessagePart): void => {
    if (isAttachment(p)) return;
    if (p.mimeType === mime) {
      if (p.body?.data) out.texts.push(Buffer.from(p.body.data, "base64url").toString("utf8"));
      else if (p.body?.attachmentId) out.missing = true;
    }
    for (const child of p.parts ?? []) walk(child);
  };
  walk(part);
  return out;
}

/** text/plain; só com espaços (ou ausente), o HTML sem tags. */
function messageText(msg: RestMessage): { raw: string; truncated: boolean; fromHtml: boolean } {
  if (!msg.payload) return { raw: "", truncated: true, fromHtml: false };
  const plain = textParts(msg.payload, "text/plain");
  let raw = plain.texts.join("\n");
  let missing = plain.missing;
  const fromHtml = !raw.trim();
  if (fromHtml) {
    const html = textParts(msg.payload, "text/html");
    raw = html.texts.map((t) => stripHtml(t)).join("\n");
    missing ||= html.missing;
  }
  return { raw, truncated: missing || !raw.trim(), fromHtml };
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

function senderOf(msg: RestMessage): string {
  return canonicalizeGmail(parseFromAddress(header(msg, "From")).address);
}

/** Aviso automático (mailer-daemon, no-reply). Header ambíguo nunca conta (#16426). */
function isAutomatedSender(msg: RestMessage): boolean {
  const { address, untrusted } = parseFromAddress(header(msg, "From"));
  return !untrusted && isAutomatedAddress(address);
}

/**
 * Converte uma thread REST no registro capturado. Junta as mensagens do LEITOR
 * posteriores à última do editor (o mesmo remetente da mais recente); já
 * respondida, fica só a mais recente do leitor. Rascunho, lixeira e spam não
 * contam; `null` quando nada sobra.
 */
export function toCapturedThread(
  thread: { id: string; messages?: RestMessage[] },
  draftThreadIds: ReadonlySet<string> | null,
): CapturedReplyThread | null {
  const usable = [...(thread.messages ?? [])]
    .sort((a, b) => (Number(a.internalDate) || 0) - (Number(b.internalDate) || 0))
    .filter((m) => !m.labelIds?.some((l) => l === "DRAFT" || l === "TRASH" || l === "SPAM"));
  const isEditor = (m: RestMessage): boolean => Boolean(m.labelIds?.includes("SENT")) || isOwnSender(m);
  const readers = usable.filter((m) => !isEditor(m) && !isAutomatedSender(m));
  const msg = readers.at(-1) ?? usable.at(-1);
  if (!msg) return null;
  const at = usable.indexOf(msg);
  // Resposta do editor por outro endereço, DEPOIS da do leitor, também é respondida
  // (antes dela pode ser a própria edição recebida pelo editor).
  const answered =
    Boolean(msg.labelIds?.includes("SENT")) || usable.slice(at + 1).some(isEditor);
  const lastEditor = usable.map(isEditor).lastIndexOf(true);
  const fresh = readers.filter((m) => usable.indexOf(m) > lastEditor && senderOf(m) === senderOf(msg));
  const group = fresh.length ? fresh : [msg];
  const texts = group.map(messageText);
  const parts = texts.map((t) => splitReply(t.raw, { fromHtml: t.fromHtml }));
  const last = parts[parts.length - 1];
  // Juntas, cada anterior passa pelo mesmo corte do filtro (senão ele cortaria
  // as seguintes) e só a atribuição da última fica.
  const body =
    parts.length === 1
      ? last.body
      : [...parts.slice(0, -1).map((p) => stripQuotedAndSignature(p.own)), last.own, last.marker]
          .filter(Boolean)
          .join("\n\n");
  return {
    thread_id: thread.id,
    message_id: msg.id,
    from: header(msg, "From"),
    to: header(msg, "To"),
    subject: header(msg, "Subject"),
    date: isoDate(msg),
    body,
    view: "FULL_CONTENT",
    snippet: msg.snippet ?? "",
    // Corpo grande vem como anexo (sem `data`): não fingir que veio inteiro.
    ...(texts.some((t) => t.truncated) ? { body_truncated: true } : {}),
    ...(parts.some((p) => p.textAfterQuote) ? { text_after_quote: true } : {}),
    alreadyRepliedByEditor: answered,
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
  const tokens = new Set<string>();
  for (;;) {
    const page = await request<{ drafts?: Array<{ message?: { threadId?: string } }>; nextPageToken?: string }>(
      `drafts?${params}`,
    );
    for (const d of page.drafts ?? []) if (d.message?.threadId) ids.add(d.message.threadId);
    if (!page.nextPageToken) return ids;
    // Lista incompleta não pode virar "sem rascunho".
    if (tokens.has(page.nextPageToken)) throw new Error("Gmail repetiu pageToken em drafts.list");
    tokens.add(page.nextPageToken);
    params.set("pageToken", page.nextPageToken);
  }
}

export async function captureReplies(opts: {
  request: GmailRequest;
  processed?: ReadonlyArray<{ thread_id?: string; date?: string }>;
  query?: string;
}): Promise<{
  threads: CapturedReplyThread[];
  skipped: SkippedThread[];
  unreadable: string[];
  draftOnly: string[];
  found: number;
  draftsError: string | null;
}> {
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
  const unreadable: string[] = [];
  const draftOnly: string[] = [];
  for (const id of ids) {
    const rest = await request<{ id: string; messages?: RestMessage[] }>(`threads/${id}?format=full`);
    const t = toCapturedThread(rest, drafts);
    if (!t) {
      const all = rest.messages ?? [];
      (all.length && all.every((m) => m.labelIds?.includes("DRAFT")) ? draftOnly : unreadable).push(id);
      continue;
    }
    const prev = seen.get(t.thread_id);
    // Data ausente/inválida dos dois lados: grava (nunca presumir repetição).
    if (prev !== undefined && Date.parse(t.date) <= prev) {
      skipped.push({
        thread_id: t.thread_id,
        sender_domain: parseFromAddress(t.from).address.split("@")[1]?.toLowerCase() || "desconhecido",
        date: t.date,
        captured_date: new Date(prev).toISOString(),
      });
      continue;
    }
    threads.push(t);
  }
  return { threads, skipped, unreadable, draftOnly, found: ids.length, draftsError };
}

/** Onde a resposta de cada canal do config chega (`reply_to`, senão `sender_email`) e a busca não cobre. */
export function uncoveredReplyAddresses(config: Record<string, unknown>): string[] {
  return findUncoveredSenderAddresses(
    Object.values(config).map((v) => {
      const channel = v as { sender_email?: string; reply_to?: string } | null;
      return channel?.sender_email ? (channel.reply_to ?? channel.sender_email) : undefined;
    }),
  );
}

const defaultRequest: GmailRequest = async <T>(path: string): Promise<T> => {
  const res = await gFetch(`${GMAIL_API}/${path}`);
  if (!res.ok) throw new Error(`Gmail API error (${res.status}) at /${path.split("?")[0]}`);
  return (await res.json()) as T;
};

/** Aviso de caixa errada, com o caminho da credencial desta máquina (#16491). */
export function wrongMailboxMessage(credentialsPath: string = resolveSecretFile(GOOGLE_CREDENTIALS_FILE)): string {
  return `[capture-subscriber-replies] a credencial de ${credentialsPath} é de outra caixa que não a de inbox.editor_personal_email — nada capturado.`;
}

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
    console.error(wrongMailboxMessage());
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
  const uncovered = uncoveredReplyAddresses(config as Record<string, unknown>);
  if (uncovered.length) {
    console.error(
      `[capture-subscriber-replies] endereço de resposta fora da busca (KNOWN_NEWSLETTER_REPLY_ADDRESSES): ${uncovered.join(", ")}`,
    );
  }
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result.threads, null, 2) + "\n", "utf8");
  console.log(
    JSON.stringify({
      out: values.out,
      found: result.found,
      written: result.threads.length,
      skipped: result.skipped,
      unreadable: result.unreadable,
      draft_only: result.draftOnly,
      text_after_quote: result.threads.filter((t) => t.text_after_quote).map((t) => t.thread_id),
      uncovered_senders: uncovered,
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
