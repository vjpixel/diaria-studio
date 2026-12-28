/**
 * lgpd-forget-ledger.ts (#16384) — registro dos pedidos de exclusão (LGPD) que
 * vale para todos os stores, e o guard que os caminhos de reimportação
 * consultam.
 *
 * O registro (`data/lgpd/forget-ledger.jsonl`, append-only, 1 pedido por
 * linha) guarda o mínimo: HMAC-SHA256 do e-mail normalizado, nunca o e-mail.
 * Chave: `LGPD_FORGET_KEY` se definida, senão `POLL_SECRET` (o mesmo segredo
 * que já assina os tokens de leitor). Cada linha leva o `key_id` da chave que a
 * gerou: chave ausente ou trocada faz o guard LANÇAR, em vez de deixar de
 * reconhecer quem pediu exclusão. Antes de rotacionar o `POLL_SECRET`, grave o
 * valor antigo em `LGPD_FORGET_KEY` (docs/pedido-de-exclusao-lgpd.md).
 *
 * Normalização declarada: sem espaços nas pontas, minúsculas; em
 * gmail.com/googlemail.com os pontos e o `+alias` são ignorados (mesma caixa,
 * `canonicalize-gmail.ts`). Nos demais domínios o `+alias` é outro endereço:
 * cada um entra no pedido separadamente.
 *
 * #17524: o 1º pedido grava também um sinal fora da pasta do registro
 * (`forgetSignalPath`). Sinal presente com registro ausente (sync que não
 * chegou) LANÇA; sem os dois, o guard é vazio.
 *
 * É distinto do ledger da Clarice (`lib/clarice-forget.ts`, #13573), que guarda
 * o e-mail porque o store dela mantém a linha suprimida.
 */

import { createHmac } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./atomic-write.ts";
import { canonicalizeGmail, extractEmail } from "./canonicalize-gmail.ts";
import { loadProjectEnv } from "./env-loader.ts";
import { conflictCopiesOf } from "./sync-conflict-copy.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const FORGET_LEDGER_RELATIVE = "lgpd/forget-ledger.jsonl";

/** `LGPD_FORGET_LEDGER_PATH` existe para teste. */
export function defaultForgetLedgerPath(): string {
  return process.env.LGPD_FORGET_LEDGER_PATH || resolve(ROOT, "data", FORGET_LEDGER_RELATIVE);
}

export function normalizeForgetEmail(email: string): string {
  // Extrai antes: o valor pode vir como `Nome <email>`, e o hash já gravado não pode mudar.
  return canonicalizeGmail(extractEmail(email.trim().toLowerCase()));
}

/**
 * Endereços num texto, inclusive com trechos percent-encoded (`%40`, `%2E`) ou
 * em escape JSON (`\u0040`). O apóstrofo é parte do endereço (`d'ana@`).
 */
const CODE = "(?:2[bde7]|5f|3[0-9]|4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a])";
const ESC = `(?:%|\\\\u00)${CODE}`;
const LOCAL = `(?:[\\p{L}\\p{N}._+'-]|${ESC})`;
const LABEL = `(?:[\\p{L}\\p{N}-]|(?:%|\\\\u00)(?:2d|3[0-9]|4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a]))`;
const EMAIL_IN_TEXT_RE = new RegExp(`${LOCAL}+(?:@|%40|\\\\u0040)${LABEL}+(?:(?:\\.|%2e|\\\\u002e)${LABEL}+)+`, "giu");
const LEADING_QUOTES_RE = /^(?:'|%27|\\u0027)+/i;

export function decodeEmail(found: string): string {
  return found.replace(/(?:%|\\u00)([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Resto de um escape colado antes do endereço (`\n`, `\u003c`, `%20`), que não é parte dele. */
const GLUED_AFTER_BACKSLASH_RE = /^(?:u00(?:0a|0d|20|22|2c|3c|3d|3e)|[nrtbf])/i;
const GLUED_AFTER_PERCENT_RE = /^(?:0a|0d|20|22|2c|3c|3d|3e)/i;

/** Separa o que veio colado (escape e apóstrofos) do endereço em si. */
function splitMatch(found: string, before: string): [string, string] {
  const glued = before === "\\" ? GLUED_AFTER_BACKSLASH_RE : before === "%" ? GLUED_AFTER_PERCENT_RE : null;
  let cut = glued?.exec(found)?.[0].length ?? 0;
  cut += LEADING_QUOTES_RE.exec(found.slice(cut))?.[0].length ?? 0;
  return [found.slice(0, cut), found.slice(cut)];
}

const AT_RE = /@|%40|\\u0040/g;

/**
 * Ocorrências do extrator, olhando só em volta de cada `@`: a expressão é
 * quadrática num trecho longo sem ele, e `data/` tem arquivos grandes.
 * 400 antes e 800 depois cobrem parte local e domínio máximos, mesmo escapados.
 */
function emailMatches(text: string): { index: number; found: string }[] {
  const out: { index: number; found: string }[] = [];
  let from = 0;
  let to = -1;
  const flush = () => {
    if (to < 0) return;
    for (const m of text.slice(from, to).matchAll(EMAIL_IN_TEXT_RE)) out.push({ index: from + m.index, found: m[0] });
  };
  for (const at of text.matchAll(AT_RE)) {
    const start = Math.max(0, at.index - 400);
    if (start > to) {
      flush();
      from = start;
    }
    to = Math.min(text.length, at.index + 800);
  }
  flush();
  return out;
}

/** Troca todo endereço do texto pelo que `fn` devolver. */
export function replaceEmails(text: string, fn: (email: string, raw: string) => string): string {
  let out = "";
  let last = 0;
  for (const { index, found } of emailMatches(text)) {
    const [prefix, raw] = splitMatch(found, text.charAt(index - 1));
    out += text.slice(last, index) + prefix + fn(decodeEmail(raw), raw);
    last = index + found.length;
  }
  return out + text.slice(last);
}

export function emailsIn(text: string): string[] {
  return emailMatches(text).map((m) => decodeEmail(splitMatch(m.found, text.charAt(m.index - 1))[1]));
}

export function maskEmail(email: string): string {
  const [local, domain = ""] = email.split("@");
  return `${local.slice(0, 1)}***@${domain.slice(0, 1)}***`;
}

/** Mascara qualquer endereço de um texto que vai para o console. */
export function redactEmails(text: string): string {
  return replaceEmails(text, (email) => maskEmail(email));
}

export function forgetKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.LGPD_FORGET_KEY?.trim() || env.POLL_SECRET?.trim() || null;
}

function hmac(key: string, message: string): string {
  return createHmac("sha256", key).update(message).digest("hex");
}

export function hashForgetEmail(email: string, key: string): string {
  return hmac(key, `lgpd-forget:v1:${normalizeForgetEmail(email)}`);
}

function keyId(key: string): string {
  return hmac(key, "lgpd-forget:key-id").slice(0, 8);
}

interface LedgerEntry {
  v: 1;
  hash: string;
  key_id: string;
  requested_at: string;
  source: string;
}

const ledgerFiles = (path: string) => [path, ...conflictCopiesOf(path).map((c) => c.path)];

/** Só `ENOENT` é ausência: registro ilegível não pode virar "ninguém pediu exclusão". */
function readIfPresent(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

/** `data/lgpd/forget-ledger.jsonl` → `data/lgpd-forget-ledger-existe.json`:
 * um nível acima, para não sumir junto com a pasta. Sem dado pessoal. */
export function forgetSignalPath(ledgerPath: string): string {
  return `${dirname(ledgerPath)}-${basename(ledgerPath, extname(ledgerPath))}-existe.json`;
}

/** Só `ENOENT` é ausência, como em `readIfPresent`. */
function fileExists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

function assertLedgerNotLost(path: string): void {
  const signal = forgetSignalPath(path);
  // O sync pode renomear o sinal como faz com o registro (`.conflict1`/`.conflict2`).
  if (!ledgerFiles(signal).some(fileExists) || ledgerFiles(path).some(fileExists)) return;
  throw new Error(
    `o registro de exclusões (LGPD) sumiu: ${signal} diz que ele existe e ${path} não está nesta máquina. ` +
      "Confira se o Drive sincronizou antes de seguir (docs/pedido-de-exclusao-lgpd.md)",
  );
}

/** Conteúdo constante: duas máquinas gravando não divergem. */
function writeForgetSignal(path: string): void {
  try {
    writeFileSync(forgetSignalPath(path), JSON.stringify({ v: 1 }) + "\n", { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
}

/** Principal + cópias de conflito do sync. Linha inválida LANÇA: pular seria esquecer um pedido. */
function readEntries(path: string): LedgerEntry[] {
  assertLedgerNotLost(path);
  const entries: LedgerEntry[] = [];
  for (const file of ledgerFiles(path)) {
    readIfPresent(file)
      .split(/\r?\n/)
      .forEach((line, i) => {
        if (!line.trim()) return;
        let o: Partial<LedgerEntry> | null = null;
        try {
          o = JSON.parse(line) as Partial<LedgerEntry>;
        } catch {
          /* tratado abaixo */
        }
        if (!o || typeof o.hash !== "string" || typeof o.key_id !== "string") {
          throw new Error(`linha ${i + 1} inválida no registro de exclusões ${file}; corrija antes de seguir`);
        }
        entries.push(o as LedgerEntry);
      });
  }
  return entries;
}

export interface ForgetGuard {
  size: number;
  isForgotten: (email: string) => boolean;
  /** Identificador sem PII que substitui o endereço (`lgpd:<hash curto>`). */
  tokenFor: (email: string) => string;
}

const EMPTY_GUARD: ForgetGuard = { size: 0, isForgotten: () => false, tokenFor: () => "lgpd:?" };

/** Sem registro nem sinal = guard vazio. Registro sumido ou sem a chave certa, LANÇA. */
export function loadForgetGuard(path: string = defaultForgetLedgerPath()): ForgetGuard {
  const entries = readEntries(path);
  if (entries.length === 0) return EMPTY_GUARD;
  if (!forgetKeyFromEnv()) loadProjectEnv();
  const key = forgetKeyFromEnv();
  if (!key) {
    throw new Error("há pedidos de exclusão registrados e nem LGPD_FORGET_KEY nem POLL_SECRET estão no ambiente");
  }
  const id = keyId(key);
  if (entries.some((e) => e.key_id !== id)) {
    throw new Error(
      "o registro de exclusões foi gravado com outra chave; defina LGPD_FORGET_KEY com o valor antigo " +
        "(docs/pedido-de-exclusao-lgpd.md)",
    );
  }
  const hashes = new Set(entries.map((e) => e.hash));
  return {
    size: hashes.size,
    isForgotten: (email) => hashes.has(hashForgetEmail(email, key)),
    tokenFor: (email) => `lgpd:${hashForgetEmail(email, key).slice(0, 16)}`,
  };
}

/** Lança se o endereço pediu exclusão. Para os pontos que criam contato em ESP. */
export function assertNotForgotten(email: string, where: string, guard: ForgetGuard = loadForgetGuard()): void {
  if (guard.isForgotten(email)) {
    throw new Error(`${where}: ${maskEmail(email)} pediu exclusão de dados (LGPD); contato não recriado`);
  }
}

/**
 * #16499: separa quem pediu exclusão, antes de um envio ou de uma importação.
 * Só carrega o registro havendo item. Registro ilegível LANÇA: o envio não sai.
 */
export function splitForgotten<T>(
  items: readonly T[],
  emailOf: (item: T) => string,
  loadGuard: () => ForgetGuard = loadForgetGuard,
): { kept: T[]; forgotten: T[] } {
  if (items.length === 0) return { kept: [], forgotten: [] };
  const guard = loadGuard();
  const kept: T[] = [];
  const forgotten: T[] = [];
  for (const item of items) (guard.isForgotten(emailOf(item)) ? forgotten : kept).push(item);
  return { kept, forgotten };
}

/** Última barreira antes de um lote sair: recusa o lote inteiro, sem citar endereço. */
export function assertNoneForgotten(emails: readonly string[], where: string, loadGuard?: () => ForgetGuard, hint?: string): void {
  const n = splitForgotten(emails, (e) => e, loadGuard).forgotten.length;
  if (n > 0) throw new Error(`${where}: ${n} destinatário(s) pediram exclusão de dados (LGPD); nada foi enviado${hint ? `. ${hint}` : ""}`);
}

/** Só leitura: há pedido para o endereço? Outra chave LANÇA, como na retirada. */
export function hasForgetRequest(path: string, email: string, key: string): boolean {
  const hash = hashForgetEmail(email, key);
  const id = keyId(key);
  const entries = readEntries(path);
  if (entries.some((e) => e.key_id !== id)) {
    throw new Error("o registro de exclusões foi gravado com outra chave; defina LGPD_FORGET_KEY com o valor antigo");
  }
  return entries.some((e) => e.hash === hash);
}

/** Acrescenta o pedido ao registro. Idempotente. Devolve `true` se escreveu. */
export function appendForgetRequest(
  path: string,
  email: string,
  key: string,
  requestedAt: string,
  source: string,
): boolean {
  const hash = hashForgetEmail(email, key);
  const id = keyId(key);
  const entries = readEntries(path);
  if (entries.some((e) => e.key_id !== id)) {
    throw new Error("o registro de exclusões foi gravado com outra chave; nada foi acrescentado");
  }
  const isNew = !entries.some((e) => e.hash === hash);
  if (isNew) {
    mkdirSync(dirname(path), { recursive: true });
    const entry: LedgerEntry = { v: 1, hash, key_id: id, requested_at: requestedAt, source };
    appendFileSync(path, JSON.stringify(entry) + "\n", "utf8");
  }
  // Depois do registro: sinal sem registro pararia os envios. Repetir o pedido repõe o sinal.
  writeForgetSignal(path);
  return isNew;
}

/** Desfaz o pedido (quem pediu voltou a se cadastrar). Devolve quantas linhas saíram. */
export function removeForgetRequest(path: string, email: string, key: string): number {
  const hash = hashForgetEmail(email, key);
  const id = keyId(key);
  // Com outra chave o hash não bate: "não há pedido" seria falso.
  if (readEntries(path).some((e) => e.key_id !== id)) {
    throw new Error("o registro de exclusões foi gravado com outra chave; defina LGPD_FORGET_KEY com o valor antigo");
  }
  let removed = 0;
  for (const file of ledgerFiles(path)) {
    const lines = readIfPresent(file).split(/\r?\n/).filter((l) => l.trim());
    const kept = lines.filter((l) => (JSON.parse(l) as LedgerEntry).hash !== hash);
    if (kept.length === lines.length) continue;
    removed += lines.length - kept.length;
    writeFileAtomic(file, kept.map((l) => l + "\n").join(""));
  }
  return removed;
}
