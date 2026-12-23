/**
 * apoia-se-gmail-drain.ts (#3859 metade 1; promessas #3912)
 *
 * Drena notificações de "novo apoio" da apoia.se direto do Gmail pessoal
 * (mesmo mecanismo REST não-MCP de `scripts/inbox-drain.ts` — `gFetch` +
 * `~/.config/diaria/.credentials.json`, ver `scripts/google-auth.ts`). Desbloqueia a
 * metade 1 da issue #3859: o bloqueio original ("studio-server headless sem
 * acesso a Gmail") era falso — o projeto já tem esse caminho REST funcionando
 * pro inbox editorial, e ele independe de qualquer MCP.
 *
 * Query Gmail confirmada ao vivo (260722): `from:noreply@apoia.se subject:"novo
 * apoio"` — deliberadamente NÃO `from:apoia.se` sozinho, que também casaria
 * e-mails de marketing/suporte de `comunidade@apoia.se` (ruído, não
 * notificação de pagamento).
 *
 * Corpo (text/plain) da notificação tem a linha:
 *   {NOME} <{email}> acabou de apoiar sua campanha diar.ia.br com o valor de *R${valor}* !
 * (os asteriscos são markdown do template da apoia.se/Brevo — `*R$25*` — não
 * fazem parte do valor). **#4171:** a posição do asterisco não é garantida —
 * ver nota abaixo sobre promessa, cujo corpo real veio com `R$ *{valor}*`
 * (asterisco DEPOIS do `R$`, não antes) — os dois parsers toleram asterisco
 * dos dois lados do `R$` por precaução, não só o lado confirmado ao vivo.
 *
 * **Promessas (#3912):** a apoia.se também manda um e-mail distinto quando um
 * apoiador PROMETE (mas ainda não pagou) — subject "Você tem uma nova
 * promessa de apoiador! :D", corpo com a linha (formato CONFIRMADO ao vivo em
 * 260727, #4171 — a versão anterior desta docstring documentava
 * `R${valor}` sem asterisco, formato inferido por analogia e nunca checado
 * contra um e-mail real; o parser rejeitava silenciosamente todo e-mail real
 * de promessa até o fix de #4171):
 *   {NOME} <{email}> recém prometeu um apoio de R$ *{valor}* para sua campanha diar.ia.br.
 * A query abaixo casa AMBOS os templates (`OR` de subject) numa única busca —
 * cada mensagem é tentada primeiro contra `parseApoioNotificationEmail`
 * (confirmado) e, se não bater, contra `parsePromessaEmail` (promessa).
 * Promessa vira contato PENDENTE (não "apoiando" — quem decide isso é sempre
 * `checkBacker`, ver `scripts/lib/apoios-data.ts::importPendingApoiadoresFromGmail`)
 * pra que o próximo force-refresh tenha a chance de confirmar a conversão
 * mesmo quando a apoia.se NÃO reenvia um e-mail de "novo apoio" (caso
 * comprovado: Rui, 260722 — promessa converteu em pagamento sem 2º e-mail).
 *
 * Cursor: `data/apoia-se/gmail-drain-cursor.json` — MESMO formato de
 * `data/inbox-cursor.json`: `{ last_drain_iso: string | null }`. Cursor
 * separado do inbox editorial — são drains independentes, de queries e
 * propósitos diferentes. Único cursor pras 2 famílias de notificação (mesma
 * busca cobre ambas).
 *
 * **Thread não lida segura o cursor (#16428):** `last_drain_iso` só avança
 * numa rodada que leu todas as threads. Enquanto houver falha, o cursor guarda
 * o id das mensagens já processadas (para não processar em dobro) e o id das
 * threads que falharam (relidas mesmo se saírem da 1ª página da busca). Falha
 * que se repete aparece em `failed_threads` no resultado, com a contagem.
 * Exceção: 404 no `threads/{id}` é definitivo (thread apagada). O id vai para
 * `gone_thread_ids` no cursor, sai uma única vez em `gone_threads` no resultado
 * e não segura o cursor.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gFetch } from "./google-auth.ts";
import { parseGmailThread, parseGmailThreadsList } from "./schemas/gmail.ts";
import { isAuthExpiredError } from "../inbox-drain.ts";

const GMAIL_API = "https://www.googleapis.com/gmail/v1/users/me";

/** Query Gmail default — ver rationale no cabeçalho do módulo. Casa AMBOS os
 * templates (confirmado + promessa, #3912) numa única busca. */
export const APOIA_SE_GMAIL_QUERY =
  'from:noreply@apoia.se (subject:"novo apoio" OR subject:"nova promessa")';

// ---------------------------------------------------------------------------
// Parse (pure) — testável sem I/O
// ---------------------------------------------------------------------------

export interface ApoioNotification {
  name: string;
  email: string;
  value: number;
}

/**
 * Template novo (#15698, desde 16/11/2026): `{NOME} ({email}) acabou de
 * apoiar a sua campanha diar.ia.br com R$ {valor}. Parabéns!` — email entre
 * parênteses, "a sua", valor sem "o valor de" nem asteriscos. Os dois
 * formatos são aceitos.
 *
 * `{NOME} <{email}> acabou de apoiar sua campanha diar.ia.br com o valor de
 * *R${valor}* !` — não-ganancioso no nome ([^\n<>]+?) pra não engolir o `<`
 * do email; asterisco tolerado dos DOIS LADOS do `R$` (antes E logo depois,
 * antes do dígito) — #4171: o parser irmão de promessa só tolerava asterisco
 * ANTES do `R$` e quebrou contra o template real, que tem o asterisco DEPOIS;
 * aplicando a mesma tolerância aqui por precaução, não porque este template
 * já tenha sido visto variar. Vírgula decimal (`R$25,50`) é aceita e
 * normalizada pra ponto.
 */
const APOIO_LINE_RE =
  /([^\n<>()]+?)\s*(?:<\s*([^\s<>]+@[^\s<>]+)\s*>|\(\s*([^\s<>()]+@[^\s<>()]+)\s*\))\s*acabou de apoiar (?:a )?sua campanha diar\.ia\.br com (?:o valor de\s*)?\*?\s*R\$\s*\*?\s*(\d+(?:[.,]\d+)?)\s*\*?\s*[!.]?/i;

/**
 * Parseia o corpo text/plain de uma notificação "novo apoio" da apoia.se.
 * Retorna `null` se o corpo não bate com o padrão esperado (email de
 * marketing/suporte de comunidade@apoia.se que escapou da query, corpo vazio,
 * template mudou, etc.) — nunca lança.
 */
export function parseApoioNotificationEmail(bodyText: string): ApoioNotification | null {
  if (!bodyText) return null;
  const m = APOIO_LINE_RE.exec(bodyText);
  if (!m) return null;
  const name = m[1].trim();
  const email = (m[2] ?? m[3] ?? "").trim().toLowerCase();
  const value = Number(m[4].replace(",", "."));
  if (!name || !email || !Number.isFinite(value)) return null;
  return { name, email, value };
}

/** Mesmo shape de `ApoioNotification` (name/email/value) — promessa NUNCA
 * afirma pagamento, só quem prometeu e quanto (#3912). */
export type PromessaNotification = ApoioNotification;

/**
 * Template novo (#15698): `{NOME} ({email}) acabou de prometer um apoio de
 * R$ {valor} por mês para a sua campanha diar.ia.br.` — aceito junto do
 * antigo.
 *
 * `{NOME} <{email}> recém prometeu um apoio de R$ *{valor}*` — mesma
 * tolerância de template do parser de apoio confirmado, com asterisco tolerado
 * dos DOIS LADOS do `R$` (#4171: o corpo real confirmado ao vivo em 260727
 * tem o asterisco DEPOIS do `R$`, envolvendo só o número — `R$ *10*` — não
 * antes; a regex anterior só tolerava asterisco antes do `R$` e retornava
 * `null` pra todo e-mail real de promessa, silenciosamente, desde que a
 * feature #3912 foi entregue). Vírgula decimal normalizada. "recém"/"recem"
 * (sem acento) ambos casam.
 */
const PROMESSA_LINE_RE =
  /([^\n<>()]+?)\s*(?:<\s*([^\s<>]+@[^\s<>]+)\s*>|\(\s*([^\s<>()]+@[^\s<>()]+)\s*\))\s*(?:rec[eé]m prometeu|acabou de prometer) um apoio de\s*\*?\s*R\$\s*\*?\s*(\d+(?:[.,]\d+)?)\s*\*?/i;

/**
 * Parseia o corpo text/plain de uma notificação "nova promessa" da apoia.se
 * (#3912). Retorna `null` se o corpo não bate com o padrão esperado — nunca
 * lança. Promessa é intencionalmente NÃO tratada como pagamento confirmado:
 * ver `importPendingApoiadoresFromGmail` em `apoios-data.ts`.
 */
export function parsePromessaEmail(bodyText: string): PromessaNotification | null {
  if (!bodyText) return null;
  const m = PROMESSA_LINE_RE.exec(bodyText);
  if (!m) return null;
  const name = m[1].trim();
  const email = (m[2] ?? m[3] ?? "").trim().toLowerCase();
  const value = Number(m[4].replace(",", "."));
  if (!name || !email || !Number.isFinite(value)) return null;
  return { name, email, value };
}

// ---------------------------------------------------------------------------
// Cursor I/O — mesmo formato/tratamento de clock-drift de inbox-drain.ts
// ---------------------------------------------------------------------------

export interface GmailDrainCursor {
  last_drain_iso: string | null;
  /** #16428: mensagens já processadas enquanto o cursor está retido. */
  processed_message_ids?: string[];
  /** #16428: threads não lidas, com o nº de rodadas seguidas em que falharam. */
  failed_threads?: FailedThread[];
  /** #16428: threads que deram 404 (apagadas) — não são mais lidas nem avisadas. */
  gone_thread_ids?: string[];
}

export interface FailedThread {
  id: string;
  attempts: number;
}

export function gmailDrainCursorPath(rootDir: string): string {
  return resolve(rootDir, "data", "apoia-se", "gmail-drain-cursor.json");
}

export function loadGmailDrainCursor(rootDir: string): GmailDrainCursor {
  const path = gmailDrainCursorPath(rootDir);
  if (!existsSync(path)) return { last_drain_iso: null };
  try {
    const cursor = JSON.parse(readFileSync(path, "utf-8")) as GmailDrainCursor;
    // Mesmo guard de clock-drift de inbox-drain.ts::loadCursor (#441): cursor
    // no futuro travaria o drain silenciosamente.
    if (cursor.last_drain_iso && cursor.last_drain_iso > new Date().toISOString()) {
      return { last_drain_iso: null };
    }
    return cursor;
  } catch {
    return { last_drain_iso: null };
  }
}

export function saveGmailDrainCursor(rootDir: string, cursor: GmailDrainCursor): void {
  const path = gmailDrainCursorPath(rootDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cursor, null, 2), "utf-8");
}

// ---------------------------------------------------------------------------
// Quarentena de mensagens não-parseadas (#4171)
// ---------------------------------------------------------------------------
//
// O cursor avança mesmo quando uma mensagem não bate nenhum dos 2
// templates (decisão do coordenador, #4171: travar o cursor numa mensagem
// cronicamente não-parseável congelaria o drain inteiro para sempre — pior
// failure mode que perder 1 mensagem). A mitigação é registrar o messageId
// aqui para reprocessamento MANUAL explícito depois (não há replay
// automático). Append-only, 1 linha JSON por mensagem — mesmo padrão de
// `data/run-log.jsonl`.

export interface UnparsedQuarantineEntry {
  messageId: string;
  threadId: string;
  /** ISO do envelope Gmail (`internalDate`) — mesma fonte de `receivedAtIso`
   * em `DrainedPromessa`. */
  receivedAtIso: string;
  /** Primeiros ~200 chars do corpo text/plain — só o suficiente pra
   * diagnóstico manual (identificar se o template mudou de novo); nunca o
   * corpo inteiro (evita inflar o arquivo e reter mais PII que o necessário). */
  bodySnippet: string;
}

export function unparsedQuarantinePath(rootDir: string): string {
  return resolve(rootDir, "data", "apoia-se", "unparsed-quarantine.jsonl");
}

export function appendUnparsedQuarantine(rootDir: string, entry: UnparsedQuarantineEntry): void {
  const path = unparsedQuarantinePath(rootDir);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf-8");
}

// ---------------------------------------------------------------------------
// Gmail REST helpers (subconjunto de inbox-drain.ts — corpo text/plain só)
// ---------------------------------------------------------------------------

function decodeBase64Url(str: string): string {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(b64, "base64").toString("utf8");
}

interface TextBodyPart {
  mimeType: string;
  body?: { data?: string };
  parts?: TextBodyPart[];
}

function extractTextBody(part: TextBodyPart): string {
  if (part.mimeType === "text/plain" && part.body?.data) {
    return decodeBase64Url(part.body.data);
  }
  if (part.parts) {
    for (const child of part.parts) {
      const text = extractTextBody(child);
      if (text) return text;
    }
  }
  return "";
}

class GmailApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function gmailRequest<T>(path: string, gmailFetch: typeof gFetch): Promise<T> {
  const res = await gmailFetch(`${GMAIL_API}/${path}`);
  if (!res.ok) {
    const body = await res.text();
    throw new GmailApiError(res.status, `Gmail API error (${res.status}) at ${path}: ${body}`);
  }
  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// Drain
// ---------------------------------------------------------------------------

export interface DrainApoiaSeOptions {
  /** Injetável pra testes — evita chamada de rede real (mesmo formato de
   * `gFetch`: `(url, options?) => Promise<Response>`). Default: `gFetch`. */
  gmailFetch?: typeof gFetch;
  query?: string;
}

/** Promessa drenada + o timestamp (ISO) da mensagem — o timestamp vem do
 * envelope Gmail (`internalDate`), não do corpo, por isso é anexado aqui e
 * não faz parte de `PromessaNotification` (que só cobre o parse puro do
 * corpo). #3912. */
export interface DrainedPromessa extends PromessaNotification {
  receivedAtIso: string;
}

export interface DrainApoiaSeResult {
  notifications: ApoioNotification[];
  /** Promessas de apoio (ainda não pagas) drenadas na mesma busca (#3912) —
   * opcional pra manter compat com mocks/fixtures existentes que só conhecem
   * `notifications`; ausente é tratado como `[]` pelo caller. */
  promessas?: DrainedPromessa[];
  most_recent_iso: string | null;
  /** `true` quando a busca de threads falhou — cursor NÃO avança (mesma
   * disciplina de inbox-drain.ts #668, reprocessa na próxima tentativa). */
  skipped: boolean;
  reason?: string;
  /** #1973: distingue OAuth expirado (reconhecível, ação clara) de falha
   * transiente — mesmo `isAuthExpiredError` de inbox-drain.ts. */
  auth_expired?: boolean;
  /** Threads que falharam ao carregar (parse/rede) — fail-soft por thread,
   * não derruba o drain inteiro, mas segura o cursor (#16428). */
  errors?: number;
  /** #16428: quais falharam e há quantas rodadas seguidas. Ausente sem falha. */
  failed_threads?: FailedThread[];
  /** #16428: threads que deram 404 NESTA rodada (aviso único). */
  gone_threads?: string[];
  /** #4171: mensagens que casaram a QUERY (subject "novo apoio"/"nova
   * promessa") mas não bateram nenhum dos 2 parsers de corpo — nunca eram
   * contadas antes (o bug-driver desta issue: uma promessa real sumiu sem
   * deixar rastro). O cursor avança por cima delas mesmo assim (ver
   * cabeçalho da seção "Quarentena" acima) — o messageId de cada uma vai pra
   * `unparsed-quarantine.jsonl` pra reprocessamento manual. Ausente (não `0`)
   * quando nenhuma — mesma convenção de `errors`. */
  unparsed?: number;
}

/**
 * Busca + parseia notificações de "novo apoio" novas desde o cursor. Nunca
 * lança — falha de busca (rede, auth) vira `skipped: true` com `reason`;
 * falha de thread individual é contada em `errors`, listada em `failed_threads`
 * e pulada, sem avançar o cursor (#16428). Mensagem que casa a query mas não bate
 * nenhum dos 2 templates de corpo é contada em `unparsed` e seu messageId vai
 * pra `unparsed-quarantine.jsonl` (#4171) — o cursor avança por cima dela do
 * mesmo jeito (ver comentário na seção "Quarentena" acima pro rationale).
 */
export async function drainApoiaSeNotifications(
  rootDir: string,
  opts: DrainApoiaSeOptions = {},
): Promise<DrainApoiaSeResult> {
  const gmailFetch = opts.gmailFetch ?? gFetch;
  const query = opts.query ?? APOIA_SE_GMAIL_QUERY;
  const cursor = loadGmailDrainCursor(rootDir);
  const lastDrain = cursor.last_drain_iso;

  let threads: Array<{ id: string }>;
  try {
    const params = new URLSearchParams({ q: query, maxResults: "50" });
    const raw = await gmailRequest<unknown>(`threads?${params}`, gmailFetch);
    threads = parseGmailThreadsList(raw).threads ?? [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const authExpired = isAuthExpiredError(msg);
    return {
      notifications: [],
      most_recent_iso: null,
      skipped: true,
      reason: authExpired ? "auth_expired" : "search_failed",
      ...(authExpired ? { auth_expired: true } : {}),
    };
  }

  const notifications: ApoioNotification[] = [];
  const promessas: DrainedPromessa[] = [];
  let mostRecentIso: string | null = null;
  let unparsed = 0;
  const processed = new Set(cursor.processed_message_ids ?? []);
  const previousAttempts = new Map((cursor.failed_threads ?? []).map((t) => [t.id, t.attempts]));
  const failedThreads: FailedThread[] = [];
  const gone = new Set(cursor.gone_thread_ids ?? []);
  const newlyGone: string[] = [];
  // Thread que falhou antes é relida mesmo se já não vier na busca.
  const threadIds = new Set([...threads.map((t) => t.id), ...previousAttempts.keys()]);

  for (const threadId of threadIds) {
    if (gone.has(threadId)) continue;
    let full;
    try {
      const raw = await gmailRequest<unknown>(`threads/${threadId}?format=full`, gmailFetch);
      full = parseGmailThread(raw);
    } catch (err) {
      // Só o 404 da própria thread é definitivo; 401/403/429/5xx e rede retêm.
      if (err instanceof GmailApiError && err.status === 404) {
        gone.add(threadId);
        newlyGone.push(threadId);
        console.error(`[apoia-se-gmail-drain] thread ${threadId} não existe mais (404) — deixa de ser lida.`);
        continue;
      }
      const attempts = (previousAttempts.get(threadId) ?? 0) + 1;
      failedThreads.push({ id: threadId, attempts });
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[apoia-se-gmail-drain] thread ${threadId} não lida (${attempts}ª rodada seguida): ${msg.slice(0, 200)}`);
      continue;
    }

    for (const msg of full.messages) {
      const dateMs = parseInt(msg.internalDate, 10);
      const iso = new Date(dateMs).toISOString();
      if (lastDrain && iso <= lastDrain) continue;
      if (!mostRecentIso || iso > mostRecentIso) mostRecentIso = iso;
      // Já entrou numa rodada em que o cursor ficou retido (#16428).
      if (processed.has(msg.id)) continue;
      processed.add(msg.id);

      const body = extractTextBody(msg.payload);
      const parsed = parseApoioNotificationEmail(body);
      if (parsed) {
        notifications.push(parsed);
        continue;
      }
      // Não bateu com "novo apoio" confirmado — tenta promessa (#3912) antes
      // de descartar a mensagem.
      const promessa = parsePromessaEmail(body);
      if (promessa) {
        promessas.push({ ...promessa, receivedAtIso: iso });
        continue;
      }
      // #4171: casou a query (subject "novo apoio"/"nova promessa") mas não
      // bateu NENHUM dos 2 templates de corpo — antes deste fix, sumia sem
      // deixar rastro (nem erro, nem contador, nem log) e o cursor avançava
      // por cima dela do mesmo jeito, tornando a perda permanente. Continua
      // avançando o cursor (decisão do coordenador: travar aqui congelaria o
      // drain inteiro pra sempre se uma mensagem for cronicamente
      // não-parseável), mas agora fica contada E em quarentena pra
      // reprocessamento manual.
      unparsed += 1;
      appendUnparsedQuarantine(rootDir, {
        messageId: msg.id,
        // `threadId` (do loop externo, o mesmo id usado pra buscar
        // `threads/{id}?format=full`) — não `msg.threadId`, que é opcional
        // no schema e nem sempre vem preenchido no payload da mensagem.
        threadId,
        receivedAtIso: iso,
        bodySnippet: body.slice(0, 200),
      });
    }
  }

  saveGmailDrainCursor(rootDir, {
    ...(failedThreads.length > 0
      ? { last_drain_iso: lastDrain, processed_message_ids: [...processed], failed_threads: failedThreads }
      : { last_drain_iso: mostRecentIso ?? lastDrain }),
    ...(gone.size > 0 ? { gone_thread_ids: [...gone] } : {}),
  });

  return {
    notifications,
    ...(promessas.length > 0 ? { promessas } : {}),
    most_recent_iso: mostRecentIso,
    skipped: false,
    ...(failedThreads.length > 0 ? { errors: failedThreads.length, failed_threads: failedThreads } : {}),
    ...(newlyGone.length > 0 ? { gone_threads: newlyGone } : {}),
    ...(unparsed > 0 ? { unparsed } : {}),
  };
}
