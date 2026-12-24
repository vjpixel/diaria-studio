/**
 * gmail-reply.ts (#16663)
 *
 * Responde uma conversa do Gmail por um alias de envio (ex.: o do domínio diar.ia.br)
 * sem navegador. O conector do Gmail não tem campo de remetente.
 *
 * Armadilha: o Gmail troca em silêncio um `From` que não é alias verificado
 * pelo endereço principal. Por isso nada é enviado sem reler o rascunho.
 *
 * Contrato (developers.google.com/workspace/gmail/api):
 * - guides/threads: conversa exige `threadId`, `References`/`In-Reply-To`
 *   (RFC 2822) e o mesmo assunto.
 * - guides/drafts: `drafts.send` apaga o rascunho e cria mensagem nova (id
 *   novo) com o rótulo SENT.
 * - reference/rest/v1/users.drafts/list: o `message` de cada rascunho traz só
 *   `id` e `threadId`. É daí que saem os rascunhos da conversa; a referência de
 *   `users.threads` não garante que ela os devolva.
 * - reference/rest/v1/users.messages/get: `format=metadata` traz id, rótulos e
 *   cabeçalhos. É de onde sai o `From` do que foi enviado.
 * - reference/rest/v1/users.drafts, users.messages, users.threads,
 *   users.settings.sendAs: o escopo `gmail.modify`, já pedido por
 *   `oauth-setup.ts`, cobre todas as chamadas daqui.
 */

import { base64UrlEncode } from "./gmail-send.ts";
import type { gFetch } from "./google-auth.ts";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

export interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string };
  parts?: GmailPart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: GmailPart;
}

export class GmailReplyError extends Error {
  /** `true`: a mensagem saiu ou pode ter saído; conferir antes de repetir. */
  readonly maybeSent: boolean;
  constructor(message: string, maybeSent = false) {
    super(message);
    this.name = "GmailReplyError";
    this.maybeSent = maybeSent;
  }
}

export function header(msg: GmailMessage, name: string): string {
  const h = msg.payload?.headers?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return (h?.value ?? "").replace(/\r?\n[ \t]+/g, " ").replace(/[\r\n]+/g, " ").trim();
}

/** Endereços (minúsculos) de um cabeçalho de lista (From/To/Reply-To). */
export function addresses(value: string): string[] {
  return value
    .replace(/"(?:[^"\\]|\\.)*"/g, "")
    .split(",")
    .map((p) => (p.match(/<([^<>]*)>/)?.[1] ?? p).trim().toLowerCase())
    .filter((p) => p.includes("@"));
}

/** Decodifica encoded-words (RFC 2047); texto já decodificado passa intacto. */
export function decodeWords(value: string): string {
  return value
    .replace(/(\?=)\s+(?==\?)/g, "$1")
    .replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_m, enc: string, data: string) => {
      if (enc.toLowerCase() === "b") return Buffer.from(data, "base64").toString("utf-8");
      const bytes = data
        .replace(/_/g, " ")
        .replace(/=([0-9A-F]{2})/gi, (_x, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      return Buffer.from(bytes, "latin1").toString("utf-8");
    });
}

/** ASCII passa como está; o resto vira encoded-words de até 75 caracteres. */
export function encodeHeaderText(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const chunks: string[] = [""];
  for (const ch of value) {
    if (Buffer.byteLength(chunks[chunks.length - 1] + ch) > 45) chunks.push("");
    chunks[chunks.length - 1] += ch;
  }
  return chunks.map((c) => `=?UTF-8?B?${Buffer.from(c).toString("base64")}?=`).join("\r\n ");
}

export function textToHtml(text: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // O link sai do texto cru e só depois cada pedaço é escapado: escapar antes
  // cola o `&gt;` de `<https://…>` na URL.
  const url = /(https?:\/\/[^\s<>"“”«»]*[^\s<>"“”«»'‘’.,;:!?)\]])/;
  const paragraphs = text
    .trim()
    .split(/\n{2,}/)
    .map((p) => {
      // Com o grupo de captura, os índices ímpares do split são as URLs.
      const linked = p
        .split(new RegExp(url, "g"))
        .map((s, i) => (i % 2 ? `<a href="${esc(s)}">${esc(s)}</a>` : esc(s)))
        .join("");
      return `<p>${linked.replace(/\n/g, "<br>")}</p>`;
    });
  return `<div dir="ltr">${paragraphs.join("")}</div>`;
}

export interface ReplyPlan {
  threadId: string;
  from: string;
  fromName: string;
  to: string[];
  subject: string;
  inReplyTo: string;
  references: string;
  text: string;
}

export function buildPlan(
  original: GmailMessage,
  from: { email: string; name: string },
  ownAddresses: string[],
  body: string,
): ReplyPlan {
  if (original.labelIds?.includes("DRAFT")) throw new GmailReplyError("a mensagem indicada é um rascunho");
  const inReplyTo = header(original, "Message-ID");
  if (!inReplyTo) throw new GmailReplyError("a mensagem original não tem Message-ID; sem ele a resposta não encadeia");
  const to = addresses(header(original, "Reply-To") || header(original, "From"));
  if (!to.length) throw new GmailReplyError("não achei o destinatário na mensagem original");
  if (to.some((a) => ownAddresses.includes(a)))
    throw new GmailReplyError("a mensagem indicada é sua; passe o id da mensagem recebida");
  // Também barra a leitura errada de nome sem aspas com vírgula e `@`.
  if (to.length > 1)
    throw new GmailReplyError(`a resposta iria para mais de um destinatário (${to.join(", ")}); responda pelo Gmail`);
  const subject = decodeWords(header(original, "Subject"));
  const previous = header(original, "References") || header(original, "In-Reply-To");
  const text = body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!text) throw new GmailReplyError("o arquivo de texto está vazio");
  return {
    threadId: original.threadId,
    from: from.email.toLowerCase(),
    fromName: from.name,
    to,
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    inReplyTo,
    references: previous ? `${previous} ${inReplyTo}` : inReplyTo,
    text,
  };
}

// Texto puro sozinho chega com as linhas cortadas pelo transporte do alias;
// por isso vai também em HTML.
export function buildReplyMime(plan: ReplyPlan): string {
  const boundary = "diaria-gmail-reply";
  const b64 = (s: string) =>
    Buffer.from(s.replace(/\n/g, "\r\n")).toString("base64").replace(/.{76}/g, "$&\r\n");
  const part = (type: string, content: string) => [
    `--${boundary}`,
    `Content-Type: ${type}; charset=utf-8`,
    "Content-Transfer-Encoding: base64",
    "",
    b64(content),
  ];
  const fromHeader = plan.fromName
    ? `${/^[A-Za-z0-9 ]+$/.test(plan.fromName) ? plan.fromName : /^[\x20-\x7e]+$/.test(plan.fromName) ? `"${plan.fromName.replace(/["\\]/g, "\\$&")}"` : encodeHeaderText(plan.fromName)} <${plan.from}>`
    : plan.from;
  return [
    `From: ${fromHeader}`,
    `To: ${plan.to.join(", ")}`,
    `Subject: ${encodeHeaderText(plan.subject)}`,
    `In-Reply-To: ${plan.inReplyTo}`,
    `References: ${plan.references.split(/\s+/).join("\r\n ")}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    ...part("text/plain", plan.text),
    ...part("text/html", textToHtml(plan.text)),
    `--${boundary}--`,
  ].join("\r\n");
}

function partText(part: GmailPart | undefined, mimeType: string): string {
  if (!part) return "";
  const own = part.mimeType === mimeType && part.body?.data ? Buffer.from(part.body.data, "base64url").toString("utf-8") : "";
  return own + (part.parts ?? []).map((p) => partText(p, mimeType)).join("");
}

const hasAttachment = (part: GmailPart | undefined): boolean =>
  !!part && (!!part.filename || (part.parts ?? []).some(hasAttachment));

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** O que no rascunho relido diverge do pedido (vazio = confere). */
export function draftProblems(msg: GmailMessage, plan: ReplyPlan): string[] {
  const problems: string[] = [];
  const from = addresses(header(msg, "From"));
  if (from.length !== 1 || from[0] !== plan.from)
    problems.push(`remetente é ${from.join(", ") || "(vazio)"}, pedido ${plan.from}`);
  const to = addresses(header(msg, "To"));
  if ([...to].sort().join() !== [...plan.to].sort().join()) problems.push("destinatário diferente");
  if (header(msg, "Cc") || header(msg, "Bcc")) problems.push("tem Cc ou Bcc");
  if (msg.threadId !== plan.threadId) problems.push("está fora da conversa");
  if (header(msg, "In-Reply-To") !== plan.inReplyTo) problems.push("In-Reply-To diferente");
  if (squash(decodeWords(header(msg, "Subject"))) !== squash(plan.subject)) problems.push("assunto diferente");
  if (squash(partText(msg.payload, "text/plain")) !== squash(plan.text)) problems.push("texto diferente do arquivo");
  if (squash(partText(msg.payload, "text/html")) !== squash(textToHtml(plan.text))) problems.push("HTML diferente do arquivo");
  if (hasAttachment(msg.payload)) problems.push("tem anexo");
  return problems;
}

export interface ReplyOptions {
  messageId: string;
  body: string;
  from: string;
  send: boolean;
  /** Rascunho revisado. Obrigatório com `send`: o envio nunca cria rascunho. */
  draftId?: string;
}

export interface ReplyResult {
  status: "draft-created" | "draft-exists" | "sent";
  draftId?: string;
  messageId?: string;
  to: string[];
  from: string;
  subject: string;
}

export interface ReplyDeps {
  fetch: typeof gFetch;
  sleep?: (ms: number) => Promise<void>;
}

export async function replyInThread(opts: ReplyOptions, deps: ReplyDeps): Promise<ReplyResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const call = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const res = await deps.fetch(API + path, init);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new GmailReplyError(`Gmail API ${init?.method ?? "GET"} ${path.split("?")[0]} falhou (${res.status}): ${text.slice(0, 300)}`);
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  };
  const post = <T>(path: string, body: unknown) =>
    call<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const listAll = async <T>(path: string, field: string): Promise<T[]> => {
    const out: T[] = [];
    let page = "";
    do {
      const sep = path.includes("?") ? "&" : "?";
      const r = await call<Record<string, unknown>>(`${path}${page ? `${sep}pageToken=${page}` : ""}`);
      out.push(...((r[field] as T[] | undefined) ?? []));
      page = (r.nextPageToken as string | undefined) ?? "";
    } while (page);
    return out;
  };

  const wanted = opts.from.trim().toLowerCase();
  const { sendAs } = await call<{
    sendAs: { sendAsEmail: string; displayName?: string; isPrimary?: boolean; verificationStatus?: string }[];
  }>("/settings/sendAs");
  const alias = sendAs.find((s) => s.sendAsEmail.toLowerCase() === wanted);
  if (!alias || !(alias.isPrimary || alias.verificationStatus === "accepted"))
    throw new GmailReplyError(`${wanted} não é remetente verificado nesta conta do Gmail`);

  const original = await call<GmailMessage>(`/messages/${encodeURIComponent(opts.messageId)}?format=full`);
  const plan = buildPlan(
    original,
    { email: wanted, name: alias.displayName ?? "" },
    sendAs.map((s) => s.sendAsEmail.toLowerCase()),
    opts.body,
  );

  const thread = async () =>
    (await call<{ messages?: GmailMessage[] }>(`/threads/${plan.threadId}?format=full`)).messages ?? [];
  const isReplySent = (m: GmailMessage) => !!m.labelIds?.includes("SENT") && header(m, "In-Reply-To") === plan.inReplyTo;
  // Conversa + Enviados: pega também uma cópia que tenha saído fora da conversa.
  const sentReplies = async (): Promise<string[]> => {
    const messages = await thread();
    const ids = new Set(messages.filter(isReplySent).map((m) => m.id));
    const after = Math.floor(Number(original.internalDate ?? 0) / 1000);
    const q = encodeURIComponent(`in:sent to:${plan.to[0]} after:${after}`);
    for (const { id } of await listAll<{ id: string }>(`/messages?q=${q}`, "messages")) {
      if (ids.has(id) || messages.some((m) => m.id === id)) continue;
      if (isReplySent(await call<GmailMessage>(`/messages/${id}?format=metadata`))) ids.add(id);
    }
    return [...ids];
  };

  const before = await sentReplies();
  if (before.length)
    throw new GmailReplyError(`esta mensagem já foi respondida (Enviados: ${before.join(", ")}); nada criado nem enviado`);

  const base = { to: plan.to, from: plan.from, subject: plan.subject };
  const drafts = (await listAll<{ id: string; message?: { threadId?: string } }>("/drafts", "drafts")).filter(
    (d) => d.message?.threadId === plan.threadId,
  );
  if (drafts.length > 1)
    throw new GmailReplyError(
      `há mais de um rascunho nesta conversa (${drafts.map((d) => d.id).join(", ")}); deixe só um`,
    );
  const existing = drafts[0]?.id;
  if (opts.send) {
    if (!opts.draftId) throw new GmailReplyError("o envio exige o id do rascunho revisado; rode antes sem --send");
    if (existing !== opts.draftId)
      throw new GmailReplyError(
        `o rascunho ${opts.draftId} não está nesta conversa (${existing ? `há ${existing}` : "não há rascunho"}); nada enviado`,
      );
  }

  const draftId =
    existing ??
    (
      await post<{ id: string }>("/drafts", {
        message: { threadId: plan.threadId, raw: base64UrlEncode(buildReplyMime(plan)) },
      })
    ).id;

  const reread = await call<{ message: GmailMessage }>(`/drafts/${encodeURIComponent(draftId)}?format=full`);
  const problems = draftProblems(reread.message, plan);
  if (problems.length) {
    const list = problems.join("; ");
    if (existing)
      throw new GmailReplyError(
        `já há um rascunho nesta conversa que não bate com o pedido (${list}). ` +
          "Não mexi nele: apague-o ou envie pelo Gmail.",
      );
    // Só apaga o que esta execução criou, para não sobrar rascunho errado.
    try {
      await call(`/drafts/${draftId}`, { method: "DELETE" });
    } catch (e) {
      throw new GmailReplyError(
        `o rascunho criado não confere (${list}); nada foi enviado, mas não consegui apagá-lo ` +
          `(${(e as Error).message}). Apague o rascunho ${draftId} no Gmail.`,
      );
    }
    throw new GmailReplyError(`o rascunho criado não confere (${list}); apaguei e nada foi enviado`);
  }

  if (!opts.send) return { status: existing ? "draft-exists" : "draft-created", draftId, ...base };

  let sentId = "";
  let sendError = "";
  try {
    sentId = (await post<GmailMessage>("/drafts/send", { id: draftId })).id;
  } catch (e) {
    // Timeout ou 5xx não diz se saiu: quem responde são os Enviados.
    sendError = (e as Error).message;
  }
  let after: string[] = [];
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) await sleep(2000);
      after = await sentReplies();
      if (after.length) break;
    }
  } catch (e) {
    throw new GmailReplyError(
      `não consegui conferir os Enviados (${(e as Error).message})${sendError ? `; o envio também falhou: ${sendError}` : ""}. Confira no Gmail antes de repetir.`,
      true,
    );
  }
  if (after.length > 1) throw new GmailReplyError(`saiu mais de uma vez: ${after.join(", ")}`, true);
  if (!after.length)
    throw new GmailReplyError(
      `${sendError ? `o envio falhou (${sendError})` : `a API devolveu a mensagem ${sentId}`} e ela não aparece nos Enviados. Confira no Gmail antes de repetir.`,
      true,
    );
  // O rascunho conferido não garante o remetente do que saiu.
  let sentFrom: string[];
  try {
    sentFrom = addresses(header(await call<GmailMessage>(`/messages/${after[0]}?format=metadata`), "From"));
  } catch (e) {
    throw new GmailReplyError(
      `saiu (${after[0]}), mas não consegui conferir o remetente (${(e as Error).message}). Confira no Gmail; não repita.`,
      true,
    );
  }
  if (sentFrom.length !== 1 || sentFrom[0] !== plan.from)
    throw new GmailReplyError(
      `saiu (${after[0]}) com o remetente ${sentFrom.join(", ") || "(vazio)"}, pedido ${plan.from}. Não repita.`,
      true,
    );
  return { status: "sent", messageId: after[0], ...base };
}
