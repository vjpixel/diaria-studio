/**
 * lgpd-local.ts (#16384) — os stores em `data/`: SQLite (Clarice e diária, e
 * suas cópias), arquivos de texto e a varredura do que sobrou.
 */

import { isUtf8 } from "node:buffer";
import { chmodSync, closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { renameWithRetry } from "./atomic-write.ts";
import { openClariceDb, recomputeDerived } from "./clarice-db.ts";
import { archiveText, isArchiveFormat } from "./lgpd-archive.ts";
import { normalizeBuyerEmail } from "./shared/hotmart-vendas.ts";
import { assertNotRealDataDb } from "./test-context-guard.ts";
import {
  forgetBrevoTargets,
  forgetInStore,
  ledgerHasForget,
  readForgetLedger,
  removeForgetFromLedger,
  removeForgetFromStore,
  storeHasForget,
} from "./clarice-forget.ts";
import { decodeEmail, emailsIn, maskEmail, normalizeForgetEmail, redactEmails, replaceEmails } from "./lgpd-forget-ledger.ts";
import { LGPD_STORES, MASK_RUN_LOG, storeSpec } from "./lgpd-stores.ts";

export interface Subject {
  /** Endereços conhecidos da pessoa (informados e variantes achadas). Cresce na descoberta. */
  emails: Set<string>;
  /** Ids de assinante do Kit (para as chaves dos webhooks). */
  kitIds: Set<string>;
  keys: Set<string>;
  /** Assinantes do Kit (diária) cancelados nesta execução. */
  kitCancelledNow: Set<string>;
  /** `lgpd:<hash>` — substitui o endereço onde um identificador é obrigatório. */
  token: (email: string) => string;
  /** O que já se sabe de cada arquivo, para não relê-lo na mesma execução. */
  scans?: Map<string, Scan>;
}

export function mentions(subject: Subject, text: string): boolean {
  return emailsIn(text).some((e) => subject.keys.has(normalizeForgetEmail(e)));
}

/** `conferir` = tratado, falta olhar à mão o que o comando não sabe abrir. */
export type StoreStatus = "ok" | "nada" | "retido" | "conferir" | "nao_verificado" | "falhou";
export interface StoreResult {
  status: StoreStatus;
  detail: string;
  /** Algum registro ou arquivo da pessoa apareceu, num resultado que não é `ok`. */
  found?: boolean;
}

export type Progress = (line: string) => void;

function openSqlite(path: string, readOnly = false): DatabaseSync {
  const { DatabaseSync: Ctor } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSync };
  assertNotRealDataDb(path);
  const db = new Ctor(path, { readOnly });
  db.exec("PRAGMA busy_timeout = 10000"); // task agendada escrevendo no mesmo banco
  return db;
}
const openRead = (path: string) => openSqlite(path, true);

/** Caminho como aparece no relatório: relativo a `data/`, com `/` em qualquer sistema, sem endereço. */
const shownPath = (dataDir: string, file: string) => redactEmails(relative(dataDir, file).split(sep).join("/"));

/** `x.db`, `x.db.conflict1`, `x.db.backup-…`, `x-safeBackup-0001.db`; nunca -wal/-shm. */
function dbFiles(dir: string, stem: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => {
      const name = basename(f);
      return name.startsWith(stem) && name.includes(".db") && !/-(wal|shm|journal)$|\.gz$/.test(name);
    })
    .map((f) => join(dir, f));
}

// ── SQLite da diária ──────────────────────────────────────────────────────

interface DiariaHit {
  ids: Set<number>;
  emails: Set<string>;
  kitIds: Set<string>;
  /** Eventos de webhook da pessoa sem `subscriber_id`. */
  orphanEvents: number;
}

function findInDiaria(db: DatabaseSync, subject: Subject): DiariaHit {
  const hit: DiariaHit = { ids: new Set(), emails: new Set(), kitIds: new Set(), orphanEvents: 0 };
  const rows = db.prepare("SELECT subscriber_id AS id, platform, external_id, email FROM identity_alias").all() as Array<{
    id: number;
    platform: string;
    external_id: string | null;
    email: string | null;
  }>;
  const take = (value: string | null) => {
    for (const e of emailsIn(value ?? "")) if (subject.keys.has(normalizeForgetEmail(e))) hit.emails.add(e.toLowerCase());
  };
  for (const r of rows) {
    if (!mentions(subject, `${r.email ?? ""} ${r.external_id ?? ""}`)) continue;
    hit.ids.add(r.id);
    take(r.email);
    take(r.external_id);
  }
  for (const r of rows) {
    if (hit.ids.has(r.id) && r.platform === "kit" && /^\d+$/.test(r.external_id ?? "")) hit.kitIds.add(r.external_id!);
  }
  const webhooks = db.prepare("SELECT subscriber_id AS id, kit_subscriber_id AS kit, email FROM kit_webhook_event").all() as Array<{
    id: number | null;
    kit: string;
    email: string | null;
  }>;
  for (const w of webhooks) {
    if (!mentions(subject, w.email ?? "") && !(w.id != null && hit.ids.has(w.id))) continue;
    if (w.id != null) hit.ids.add(w.id);
    else hit.orphanEvents++;
    hit.kitIds.add(w.kit);
    take(w.email);
  }
  return hit;
}

function minimizeDiaria(db: DatabaseSync, subject: Subject, hit: DiariaHit): void {
  const scrub = (v: string | null) =>
    v == null ? v : replaceEmails(v, (e, raw) => (subject.keys.has(normalizeForgetEmail(e)) ? subject.token(e) : raw));
  db.exec("PRAGMA secure_delete = ON");
  db.exec("BEGIN");
  for (const id of hit.ids) {
    const aliases = db.prepare("SELECT id, external_id FROM identity_alias WHERE subscriber_id = ?").all(id) as Array<{
      id: number;
      external_id: string | null;
    }>;
    for (const a of aliases) {
      db.prepare("UPDATE OR REPLACE identity_alias SET email = NULL, external_id = ? WHERE id = ?").run(scrub(a.external_id), a.id);
    }
    db.prepare("DELETE FROM subscriber_attribute WHERE subscriber_id = ?").run(id);
    db.prepare("UPDATE kit_webhook_event SET email = NULL, url = NULL WHERE subscriber_id = ?").run(id);
    const events = db.prepare("SELECT id, external_event_id, url FROM event WHERE subscriber_id = ?").all(id) as Array<{
      id: number;
      external_event_id: string;
      url: string | null;
    }>;
    for (const e of events) {
      db.prepare("UPDATE OR REPLACE event SET external_event_id = ?, url = ? WHERE id = ?").run(scrub(e.external_event_id), scrub(e.url), e.id);
    }
  }
  // Webhooks sem subscriber_id resolvido.
  for (const email of hit.emails) db.prepare("UPDATE kit_webhook_event SET email = NULL, url = NULL WHERE lower(email) = ?").run(email);
  db.exec("COMMIT");
  db.exec("VACUUM");
}

export function runDiariaStore(dataDir: string, subject: Subject, execute: boolean): StoreResult {
  const files = dbFiles(join(dataDir, "diaria-subscribers"), "diaria-subscribers");
  if (files.length === 0) return { status: "nao_verificado", detail: "store não encontrado" };
  const errors: string[] = [];
  let found = 0;
  for (const file of files) {
    try {
      const reader = openRead(file);
      let hit: DiariaHit;
      try {
        hit = findInDiaria(reader, subject);
      } finally {
        reader.close();
      }
      found += hit.ids.size + hit.orphanEvents;
      if (!execute || (hit.ids.size === 0 && hit.emails.size === 0)) continue;
      const db = openSqlite(file);
      try {
        minimizeDiaria(db, subject, hit);
      } finally {
        db.close();
      }
    } catch (e) {
      errors.push(`${basename(file)}: ${(e as Error).message}`);
    }
  }
  if (errors.length > 0) return { status: "falhou", detail: errors.join("; ") };
  if (found === 0) return { status: "nada", detail: `${files.length} arquivo(s) sem registro` };
  return { status: "ok", detail: `${found} registro(s) de assinante ou evento ${execute ? "minimizado(s)" : "a minimizar"} em ${files.length} arquivo(s)` };
}

// ── SQLite da Clarice ─────────────────────────────────────────────────────

const clariceDbPath = (dataDir: string) => join(dataDir, "clarice-subscribers/clarice-users.db");

function clariceRows(db: DatabaseSync, email: string): string[] {
  const key = normalizeForgetEmail(email);
  return forgetBrevoTargets(db, email).filter(
    (t) => normalizeForgetEmail(t) === key && db.prepare("SELECT 1 FROM clarice_users WHERE email = ?").get(t) !== undefined,
  );
}

/**
 * #16499: retira a pessoa da lista de esquecimento da Clarice (store, cópias e
 * ledger). Devolve quantos pedidos saíram. Store antes do ledger: falha no meio
 * deixa o pedido no ledger, que o rebuild reimporta, e repetir conclui.
 */
export function removeClariceForget(dataDir: string, emails: Iterable<string>): number {
  const list = [...emails];
  let removed = 0;
  const inStores = new Set<string>();
  for (const file of dbFiles(join(dataDir, "clarice-subscribers"), "clarice-users")) {
    const db = openClariceDb(file);
    try {
      for (const e of list) if (removeForgetFromStore(db, e) > 0) inStores.add(e);
    } finally {
      db.close();
    }
  }
  const ledger = join(dataDir, "clarice-subscribers/forget-requests.jsonl");
  for (const e of list) if (removeForgetFromLedger(ledger, e) > 0 || inStores.has(e)) removed++;
  return removed;
}

/** Simulação da retirada: de quantos endereços há pedido na lista da Clarice. Só leitura. */
export function previewClariceForget(dataDir: string, emails: Iterable<string>): number {
  const list = [...emails];
  const found = new Set<string>();
  for (const file of dbFiles(join(dataDir, "clarice-subscribers"), "clarice-users")) {
    const db = openRead(file);
    try {
      for (const e of list) if (storeHasForget(db, e)) found.add(e);
    } finally {
      db.close();
    }
  }
  const ledger = join(dataDir, "clarice-subscribers/forget-requests.jsonl");
  for (const e of list) if (ledgerHasForget(ledger, e)) found.add(e);
  return found.size;
}

/** Descoberta (somente leitura): variantes de endereço e ids do Kit nos stores locais. */
export function discoverSubject(dataDir: string, subject: Subject, progress?: Progress): string[] {
  const problems: string[] = [];
  const each = (file: string, fn: (db: DatabaseSync) => void) => {
    if (!existsSync(file)) return;
    try {
      const db = openRead(file);
      try {
        fn(db);
      } finally {
        db.close();
      }
    } catch (e) {
      problems.push(`${basename(file)}: ${(e as Error).message}`);
    }
  };
  // Cópias também: variante ou id do Kit que só ficou numa cópia precisa ser procurado no remoto.
  for (const file of dbFiles(join(dataDir, "clarice-subscribers"), "clarice-users")) {
    each(file, (db) => {
      for (const email of [...subject.emails]) for (const row of clariceRows(db, email)) subject.emails.add(row.toLowerCase());
    });
  }
  for (const file of dbFiles(join(dataDir, "diaria-subscribers"), "diaria-subscribers")) {
    each(file, (db) => {
      const hit = findInDiaria(db, subject);
      for (const e of hit.emails) subject.emails.add(e);
      for (const id of hit.kitIds) subject.kitIds.add(id);
    });
  }
  // Variante que só está em arquivo também precisa ser procurada no remoto.
  const files = new Set<string>();
  for (const spec of LGPD_STORES.filter((s) => s.paths)) {
    for (const root of storePaths(dataDir, spec.id)) {
      for (const file of walk(root, (p) => hasOwnHandler(p) || PURE_MEDIA_RE.test(p))) files.add(file);
    }
  }
  eachWithProgress([...files], progress, (file) => {
    try {
      scanFile(file, subject, (found) => {
        for (const e of found) subject.emails.add(e.toLowerCase());
      });
    } catch (e) {
      problems.push(`${shownPath(dataDir, file)}: ${(e as Error).message}`);
    }
  });
  return problems;
}

function eachWithProgress(files: string[], progress: Progress | undefined, fn: (file: string) => void): void {
  files.forEach((file, i) => {
    if (i > 0 && i % 2000 === 0) progress?.(`${i} de ${files.length} arquivos lidos`);
    fn(file);
  });
}

/**
 * Store da Clarice, reaproveitando o #13573: só grava o pedido (que leva o
 * e-mail) quando a pessoa está no store ou existe na Brevo da Clarice.
 */
export function runClariceStore(
  dataDir: string,
  subject: Subject,
  { execute, inBrevoClarice }: { execute: boolean; inBrevoClarice: boolean },
): StoreResult {
  const path = clariceDbPath(dataDir);
  if (!existsSync(path)) return { status: "nao_verificado", detail: "store não encontrado" };
  const copies = dbFiles(join(dataDir, "clarice-subscribers"), "clarice-users").filter((f) => f !== path);
  const targets = new Set<string>();
  const failed: string[] = [];
  // Cópias também: a pessoa pode ter saído do store atual e seguir numa antiga.
  for (const file of [path, ...copies]) {
    try {
      const reader = openRead(file);
      try {
        for (const email of subject.emails) for (const row of clariceRows(reader, email)) targets.add(row);
      } finally {
        reader.close();
      }
    } catch (e) {
      if (file === path) throw e;
      failed.push(`${basename(file)}: ${(e as Error).message}`);
    }
  }
  if (targets.size === 0 && inBrevoClarice) for (const e of subject.emails) targets.add(e);
  if (targets.size === 0 && failed.length === 0) return { status: "nada", detail: "sem registro" };
  if (!execute && failed.length === 0) return { status: "ok", detail: `${targets.size} linha(s) a minimizar` };
  if (!execute) return { status: "falhou", detail: `cópias do store: ${failed.join("; ")}` };
  const ledger = join(dataDir, "clarice-subscribers/forget-requests.jsonl");
  const requestedAt = new Date().toISOString();
  const db = openClariceDb(path);
  try {
    readForgetLedger(ledger); // ledger ilegível lança antes de qualquer escrita
    for (const email of targets) forgetInStore(db, { email, requestedAt, source: "lgpd-forget" }, ledger);
    recomputeDerived(db);
  } finally {
    db.close();
  }
  for (const copy of copies) {
    try {
      const c = openClariceDb(copy);
      try {
        for (const email of targets) forgetInStore(c, { email, requestedAt, source: "lgpd-forget" }, null);
      } finally {
        c.close();
      }
    } catch (e) {
      failed.push(`${basename(copy)}: ${(e as Error).message}`);
    }
  }
  if (failed.length > 0) return { status: "falhou", detail: `cópias do store: ${failed.join("; ")}` };
  return { status: "ok", detail: `${targets.size} linha(s) minimizada(s), ${copies.length} cópia(s) do store` };
}

// ── arquivos de texto ─────────────────────────────────────────────────────

/** Sufixos de cópia (`.conflict1`, `.backup-…`, `.bak…`) e `.gz` não mudam o formato. */
function baseFormat(name: string): string {
  const clean = name.replace(/(\.conflict\d+|\.bak[^/]*|\.backup[^/]*|\.gz)+$/i, "");
  return clean.slice(clean.lastIndexOf(".") + 1).toLowerCase();
}

const TEXT_FORMATS = new Set(["csv", "tsv", "json", "jsonl", "txt", "md", "log", "html"]);
const MAX_TEXT_BYTES = 300 * 1024 * 1024;
const MAX_REMOVED_LINES = 20;
/** Uma pessoa aparece em poucas linhas de um CSV; mais que isso pede olhar humano. */
const MAX_REMOVED_RECORDS = 100;
const MAX_REMOVED_CHARS = 64 * 1024;

const isGzip = (b: Buffer) => b[0] === 0x1f && b[1] === 0x8b;
const plain = (b: Buffer) => (isGzip(b) ? gunzipSync(b) : b);
const isUtf16 = (b: Buffer) => (b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff);

/** Para regravar: byte fora do UTF-8 viraria U+FFFD sem aviso. */
function decodeStrict(content: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain(content));
  } catch {
    throw new Error("arquivo que não é UTF-8 (ou gzip corrompido); limpar à mão");
  }
}

/** Conteúdo codificado ou compactado: busca de texto não prova nada, mesmo num arquivo sem byte nulo. */
const CLOSED_FORMATS = new Set(
  "pdf zip xlsx xlsm xls docx doc pptx ppt ods odt odp tar tgz 7z rar bz2 xz zst br db sqlite".split(" "),
);

export interface Scan {
  size: number;
  mtimeMs: number;
  /** `false` = binário, PDF, UTF-16 ou grande demais: o comando não lê. */
  text: boolean;
  /** A pessoa aparece; `undefined` = só a busca por trecho responde. */
  hit?: boolean;
}

/** Texto a examinar, ou `null` quando o arquivo não se lê como texto. */
function textContent(file: string, size: number): string | null {
  const format = baseFormat(basename(file));
  // ZIP e TAR: só leitura (o formato fora de TEXT_FORMATS nunca é reescrito).
  if (isArchiveFormat(format)) {
    return size > MAX_TEXT_BYTES ? null : archiveText(format, readFileSync(file), MAX_TEXT_BYTES, PURE_MEDIA_RE, CLOSED_FORMATS);
  }
  if (CLOSED_FORMATS.has(format)) return null;
  if (TEXT_FORMATS.has(format)) {
    const content = plain(readFileSync(file));
    return isUtf16(content) ? null : content.toString("utf8");
  }
  if (size > MAX_TEXT_BYTES) return null;
  // Extensão desconhecida: é texto se for UTF-8 válido sem byte nulo.
  let content: Buffer = readFileSync(file);
  if (isGzip(content)) {
    try {
      content = gunzipSync(content);
    } catch {
      return null;
    }
  }
  return isUtf8(content) && !content.includes(0) ? content.toString("utf8") : null;
}

const CHUNK_BYTES = 4 * 1024 * 1024;
/** Maior que um endereço com parte local e domínio máximos, mesmo escapados. */
const CHUNK_OVERLAP = 1600;

/** Blocos sobrepostos em latin1 (um byte por caractere), para o que não cabe ou não se lê como texto. */
function someChunk(path: string, fn: (text: string) => boolean): boolean {
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(CHUNK_BYTES);
    let tail = "";
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) return false;
      const text = tail + chunk.toString("latin1", 0, n);
      if (fn(text)) return true;
      tail = text.slice(-CHUNK_OVERLAP);
    }
  } finally {
    closeSync(fd);
  }
}

function startsGzip(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const magic = Buffer.alloc(2);
    return readSync(fd, magic, 0, 2, 0) === 2 && isGzip(magic);
  } finally {
    closeSync(fd);
  }
}

/** Variantes do endereço em binário ou em arquivo grande demais, para o remoto procurá-las também. */
function variantsInBytes(file: string, size: number, subject: Subject): string[] {
  const found = new Set<string>();
  const collect = (text: string): boolean => {
    for (const raw of emailsIn(text)) {
      // Em binário os campos vêm colados: a pontuação da frente não é do endereço.
      for (const e of [raw, raw.replace(/^[+'._-]+/, "")]) if (subject.keys.has(normalizeForgetEmail(e))) found.add(e);
    }
    return false;
  };
  if (size <= MAX_TEXT_BYTES && startsGzip(file)) {
    try {
      collect(gunzipSync(readFileSync(file), { maxOutputLength: MAX_TEXT_BYTES }).toString("latin1"));
      return [...found];
    } catch {
      /* não descompacta: segue nos bytes crus */
    }
  }
  someChunk(file, collect);
  return [...found];
}

/**
 * Classifica o arquivo e procura a pessoa, uma leitura por execução: enquanto
 * tamanho e `mtime` não mudam, o resultado vale. `onFound` só roda numa leitura.
 */
function scanFile(file: string, subject: Subject, onFound?: (emails: string[]) => void): Scan {
  const { size, mtimeMs } = statSync(file);
  const cache = (subject.scans ??= new Map());
  const known = cache.get(file);
  if (known && known.size === size && known.mtimeMs === mtimeMs) return known;
  let scan: Scan;
  if (size > MAX_TEXT_BYTES && TEXT_FORMATS.has(baseFormat(basename(file)))) {
    const found = variantsInBytes(file, size, subject);
    if (found.length > 0) onFound?.(found);
    scan = { size, mtimeMs, text: true };
  } else {
    const content = textContent(file, size);
    if (content === null && onFound) {
      const variants = variantsInBytes(file, size, subject);
      if (variants.length > 0) onFound(variants);
    }
    let candidates = content === null ? [] : emailsIn(content);
    // Formato desconhecido: pontuação colada não esconde o endereço (`+endereço` numa linha de diff).
    const unknown = !TEXT_FORMATS.has(baseFormat(basename(file)));
    if (unknown) candidates = candidates.flatMap((e) => [e, e.replace(/^[+'._-]+/, "")]);
    const found = candidates.filter((e) => subject.keys.has(normalizeForgetEmail(e)));
    if (found.length > 0) onFound?.(found);
    let hit = found.length > 0;
    // E o trecho também conta (endereço colado a outro texto): nada ali é reescrito, só pede conferência.
    if (!hit && unknown && content !== null) {
      const lower = content.toLowerCase();
      hit = [...subject.keys].some((k) => lower.includes(k) || lower.includes(k.replace("@", "%40")));
    }
    scan = { size, mtimeMs, text: content !== null, hit: content === null ? undefined : hit };
  }
  cache.set(file, scan);
  return scan;
}

/** Arquivo que o comando não lê (mídia pura e vazio não contam). */
const isClosed = (file: string, subject: Subject) =>
  !PURE_MEDIA_RE.test(file) && statSync(file).size > 0 && !scanFile(file, subject).text;

/** Os dois grupos da conferência manual, sempre com a lista completa. */
function manualGroups(byHand: string[], unread: string[]): string[] {
  const groups: string[] = [];
  if (byHand.length > 0) groups.push(`arquivo com o endereço que precisa de mão (${byHand.length}): ${byHand.join(", ")}`);
  if (unread.length > 0) groups.push(`formato que não consigo ler (${unread.length} arquivos, sempre os mesmos): ${unread.join(", ")}`);
  return groups;
}

/**
 * Reescreve o arquivo por `transform`, preservando o modo. Se ele mudou entre a
 * leitura e o `rename` (task agendada escrevendo), tenta de novo. `null` = nada a mudar.
 */
export function rewriteFile(path: string, transform: (content: Buffer) => Buffer | null, attempts = 3): void {
  for (let i = 0; i < attempts; i++) {
    const before = statSync(path);
    const next = transform(readFileSync(path));
    if (next === null) return;
    const tmp = `${path}.lgpd-tmp-${process.pid}`;
    try {
      writeFileSync(tmp, next, { mode: before.mode });
      chmodSync(tmp, before.mode);
      const now = statSync(path);
      if (now.size === before.size && now.mtimeMs === before.mtimeMs) {
        renameWithRetry(tmp, path);
        return;
      }
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  throw new Error("arquivo mudando durante a limpeza; rode fora do horário das tasks");
}

interface CsvRecord {
  /** Campos crus (com as aspas), sem o separador. */
  fields: string[];
  eol: string;
}

/** Registros de um CSV. Aspas só abrem no início do campo; sem fechamento, lança. */
function parseCsv(text: string): { delimiter: string; records: CsvRecord[] } {
  const header = text.split("\n", 1)[0];
  const delimiter = [",", ";", "\t"].sort((a, b) => header.split(b).length - header.split(a).length)[0];
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') i++;
        else quoted = false;
      }
      continue;
    }
    if (c === '"' && i === start) quoted = true;
    else if (c === delimiter || c === "\n") {
      const crlf = c === "\n" && i > start && text[i - 1] === "\r";
      fields.push(text.slice(start, crlf ? i - 1 : i));
      start = i + 1;
      if (c === "\n") {
        records.push({ fields, eol: crlf ? "\r\n" : "\n" });
        fields = [];
      }
    }
  }
  if (quoted) throw new Error("aspas sem fechamento no CSV; limpar à mão");
  if (start < text.length || fields.length > 0) records.push({ fields: [...fields, text.slice(start)], eol: "" });
  return { delimiter, records };
}

const fieldValue = (raw: string) => (raw.length > 1 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).replace(/""/g, '"') : raw);

/** Endereço de outra parte do registro (afiliado, indicador). */
const OTHER_PARTY_RE = /afili|affil|referr|indica/i;

/** Coluna ou chave que identifica o DONO do registro. */
const isEmailName = (name: string) => /e-?mail|^(address|from|remetente)$/i.test(name) && !OTHER_PARTY_RE.test(name);

/** Uma limpeza: quantos registros saíram e se sobrou registro da pessoa só com token. */
interface Scrub {
  subject: Subject;
  removed: number;
  review: boolean;
}

function countRemoval(scrub: Scrub): void {
  if (++scrub.removed > MAX_REMOVED_RECORDS) throw new Error(`mais de ${MAX_REMOVED_RECORDS} registros a remover; limpar à mão`);
}

/**
 * A linha sai quando a coluna de e-mail é da pessoa (sem coluna reconhecível,
 * quando um campo inteiro é o endereço). Nas outras colunas o endereço vira token.
 */
function scrubCsv(scrub: Scrub, text: string): string {
  const { subject } = scrub;
  const { delimiter, records } = parseCsv(text);
  const head = records[0]?.fields.map(fieldValue) ?? [];
  // Sem cabeçalho, a primeira linha já é dado.
  const columns = head.some((h) => emailsIn(h).length > 0) ? [] : head.flatMap((h, i) => (isEmailName(h) ? [i] : []));
  const out = records.map(({ fields, eol }) => {
    if (!fields.some((f) => mentions(subject, f))) return fields.join(delimiter) + eol;
    const owner = columns.length > 0 ? columns.map((i) => fields[i] ?? "") : fields;
    if (!owner.some((f) => isAddress(subject, fieldValue(f)))) {
      if (fields.some((f, i) => isAddress(subject, fieldValue(f)) && !OTHER_PARTY_RE.test(head[i] ?? ""))) scrub.review = true;
      return fields.map((f) => tokenize(subject, f)).join(delimiter) + eol;
    }
    const record = fields.join(delimiter);
    if (record.length > MAX_REMOVED_CHARS || record.split("\n").length > MAX_REMOVED_LINES) {
      throw new Error("registro a remover grande demais; limpar à mão");
    }
    countRemoval(scrub);
    return "";
  });
  return out.join("");
}

/** Campo de identidade: chave com "email" no nome e valor igual ao endereço. */
function isAddress(subject: Subject, value: unknown): boolean {
  if (typeof value !== "string") return false;
  const whole = decodeEmail(value.trim());
  const email = /<([^<>]+)>$/.exec(whole)?.[1] ?? whole; // "Nome <endereço>"
  // `normalizeForgetEmail` extrai o endereço de um texto: aqui só vale o campo inteiro.
  return !/\s/.test(email) && subject.keys.has(normalizeForgetEmail(email));
}

function isRecord(subject: Subject, node: unknown): boolean {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  return Object.entries(node).some(([k, v]) => isEmailName(k) && isAddress(subject, v));
}

/** Endereço em texto livre vira token: o registro pode ser de outra pessoa. */
function tokenize(subject: Subject, text: string): string {
  return replaceEmails(text, (e, raw) => (subject.keys.has(normalizeForgetEmail(e)) ? subject.token(e) : raw));
}

function scrubJson(scrub: Scrub, node: unknown): unknown {
  const { subject } = scrub;
  if (typeof node === "string") return tokenize(subject, node);
  const keep = (gone: boolean) => {
    if (gone) countRemoval(scrub);
    return !gone;
  };
  if (Array.isArray(node)) {
    return node.filter((v) => keep(isAddress(subject, v) || isRecord(subject, v))).map((v) => scrubJson(scrub, v));
  }
  if (!node || typeof node !== "object") return node;
  const entries = Object.entries(node).filter(([k, v]) => keep(isAddress(subject, k) || isRecord(subject, v)));
  if (entries.some(([k, v]) => isAddress(subject, v) && !OTHER_PARTY_RE.test(k))) scrub.review = true;
  return Object.fromEntries(entries.map(([k, v]) => [tokenize(subject, k), scrubJson(scrub, v)]));
}

const dropped = (subject: Subject, node: unknown) => isAddress(subject, node) || isRecord(subject, node);
const hasNested = (node: unknown) => !!node && typeof node === "object" && Object.values(node).some((v) => !!v && typeof v === "object");

/** Regravar arredondaria em silêncio um inteiro acima de 2^53 (id de plataforma). */
function assertSafeNumbers(json: string): void {
  const bare = json.replace(/"(?:\\.|[^"\\]+)*"/g, '""');
  for (const [n] of bare.matchAll(/(?<![\d.eE+-])-?\d{16,}(?![\d.eE])/g)) {
    if (!Number.isSafeInteger(Number(n))) throw new Error("inteiro grande demais para regravar; limpar à mão");
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // A mensagem do parser cita trechos do arquivo: não repassar.
    throw new Error("JSON inválido; limpar à mão");
  }
}

const JSON_SCRIPT_RE = /(<script\b[^>]*\btype\s*=\s*["']?application\/json\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi;

/** HTML: os blocos JSON são limpos como JSON; endereço fora deles vira token e pede conferência. */
function scrubHtml(scrub: Scrub, text: string): string {
  const { subject } = scrub;
  const blocks: string[] = [];
  const shell = text.replace(JSON_SCRIPT_RE, (whole, open: string, body: string, close: string) => {
    let block = whole;
    if (mentions(subject, body)) {
      const parsed = parseJson(body);
      assertSafeNumbers(body);
      block = open + JSON.stringify(dropped(subject, parsed) ? {} : scrubJson(scrub, parsed)).replace(/</g, "\\u003c") + close;
    }
    return `\0${blocks.push(block) - 1}\0`;
  });
  if (mentions(subject, shell)) scrub.review = true;
  return tokenize(subject, shell).replace(/\0(\d+)\0/g, (_, i: string) => blocks[Number(i)]);
}

/** Remove a pessoa do conteúdo, por formato. `flags.review` sai `true` se algo pede conferência. */
export function scrubText(subject: Subject, format: string, text: string, flags?: { review: boolean }): string {
  const scrub: Scrub = { subject, removed: 0, review: false };
  const out = scrubByFormat(scrub, format, text);
  if (flags) flags.review ||= scrub.review;
  return out;
}

function scrubByFormat(scrub: Scrub, format: string, text: string): string {
  const { subject } = scrub;
  if (format === "json") {
    const parsed = parseJson(text);
    assertSafeNumbers(text);
    // O objeto do topo só sai inteiro se não carregar listas ou mapas de terceiros.
    const whole = dropped(subject, parsed) && !hasNested(parsed);
    const cleaned = whole ? {} : scrubJson(scrub, parsed);
    return JSON.stringify(cleaned, null, text.includes("\n") ? 2 : undefined) + (text.endsWith("\n") ? "\n" : "");
  }
  if (format === "jsonl") {
    return text
      .split(/(?<=\n)/)
      .map((line) => {
        if (!mentions(subject, line)) return line;
        const eol = /\r?\n$/.exec(line)?.[0] ?? "";
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          scrub.review = true;
          return tokenize(subject, line);
        }
        assertSafeNumbers(line);
        if (!dropped(subject, parsed)) return JSON.stringify(scrubJson(scrub, parsed)) + eol;
        countRemoval(scrub);
        return "";
      })
      .join("");
  }
  if (format === "csv" || format === "tsv") return scrubCsv(scrub, text);
  if (format === "html") return scrubHtml(scrub, text);
  // Texto e log: a linha só da pessoa sai; a que cita mais alguém fica, com token.
  return text
    .split(/(?<=\n)/)
    .map((line) => {
      if (!mentions(subject, line)) return line;
      return emailsIn(line).every((e) => subject.keys.has(normalizeForgetEmail(e))) ? "" : tokenize(subject, line);
    })
    .join("");
}

function walk(path: string, skip: (p: string) => boolean): string[] {
  if (!existsSync(path) || skip(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((n) => walk(join(path, n), skip));
}

/** Os SQLite têm tratamento próprio; os ledgers guardam o pedido. */
function hasOwnHandler(path: string): boolean {
  const name = basename(path);
  return (/\.db([.-]|$)/.test(name) && !/\.gz$/i.test(name)) || /^forget-(requests|ledger)\b/.test(name);
}

/** Caminhos de um store; `nome-*` casa arquivos na raiz de `data/`. */
function storePaths(dataDir: string, id: string): string[] {
  return storeSpec(id).paths!.flatMap((p) =>
    p.endsWith("*")
      ? readdirSync(dataDir).filter((n) => n.startsWith(p.slice(0, -1))).map((n) => join(dataDir, n))
      : [join(dataDir, p)],
  );
}

export function runDataFiles(dataDir: string, subject: Subject, execute: boolean): StoreResult {
  if (!existsSync(dataDir)) return { status: "nao_verificado", detail: "data/ ausente" };
  const done: string[] = [];
  const errors: string[] = [];
  const byHand: string[] = [];
  const unread: string[] = [];
  let inText = 0;
  for (const root of storePaths(dataDir, "arquivos-data")) {
    for (const file of walk(root, hasOwnHandler)) {
      const format = baseFormat(basename(file));
      const name = shownPath(dataDir, file);
      try {
        if (isClosed(file, subject)) {
          if (fileMentions(file, subject)) byHand.push(`${name} (possível menção em binário)`);
          else unread.push(name);
          continue;
        }
        if (PURE_MEDIA_RE.test(file) || statSync(file).size === 0) continue;
        if (TEXT_FORMATS.has(format) && statSync(file).size > MAX_TEXT_BYTES) throw new Error("arquivo grande demais para reescrever");
        if (!scanFile(file, subject).hit) continue;
        // Texto de formato que o comando não sabe reescrever.
        if (!TEXT_FORMATS.has(format)) {
          byHand.push(name);
          inText++;
          continue;
        }
        const flags = { review: false };
        const clean = (content: Buffer): Buffer | null => {
          const text = decodeStrict(content);
          if (!mentions(subject, text)) return null;
          // Apagar uma variante que o remoto não procurou deixaria o contato lá.
          if (emailsIn(text).some((e) => subject.keys.has(normalizeForgetEmail(e)) && !subject.emails.has(e.toLowerCase()))) {
            throw new Error("variante de endereço não vista na descoberta; rode de novo");
          }
          const cleaned = scrubText(subject, format, text, flags);
          if (mentions(subject, cleaned)) throw new Error("sobrou referência; limpar à mão");
          return isGzip(content) ? gzipSync(cleaned) : Buffer.from(cleaned, "utf8");
        };
        // No dry-run a limpeza roda sem gravar: a falha aparece antes de apagar o remoto.
        if (execute) rewriteFile(file, clean);
        else clean(readFileSync(file));
        done.push(name);
        if (flags.review) byHand.push(`${name} (sobrou o registro, com o endereço trocado)`);
      } catch (e) {
        errors.push(`${name}: ${(e as Error).message}`);
      }
    }
  }
  if (errors.length > 0) return { status: "falhou", detail: errors.join("; ") };
  const cleanedDetail = done.length ? `${done.length} arquivo(s) ${execute ? "limpo(s)" : "a limpar"}: ${done.join(", ")}` : "";
  const groups = manualGroups(byHand, unread);
  if (groups.length > 0) {
    const detail = [cleanedDetail, ...groups].filter(Boolean).join("; ");
    return { status: "conferir", detail, found: done.length > 0 || inText > 0 };
  }
  return done.length === 0 ? { status: "nada", detail: "sem registro" } : { status: "ok", detail: cleanedDetail };
}

/** Store retido: nada muda; diz em quantos arquivos a pessoa aparece. */
export function findRetained(dataDir: string, subject: Subject, id: string, progress?: Progress): number {
  const files = (storeSpec(id).paths ? storePaths(dataDir, id) : []).flatMap((root) => walk(root, (p) => MEDIA_RE.test(p)));
  let count = 0;
  // O espelho de vendas da Hotmart guarda só o SHA-256 do e-mail, como o Worker o calcula.
  const hashes =
    id === "hotmart-vendas"
      ? [...subject.emails].flatMap((e) => {
          const norm = normalizeBuyerEmail(e);
          return norm ? [createHash("sha256").update(norm).digest("hex")] : [];
        })
      : [];
  eachWithProgress(files, progress, (file) => {
    if (fileMentions(file, subject) || (hashes.length > 0 && someChunk(file, (t) => hashes.some((h) => t.includes(h))))) count++;
  });
  return count;
}

/** `run-log`: só avisa; com `mask`, troca o endereço por máscara. */
export function runRunLog(dataDir: string, subject: Subject, execute: boolean, mask: boolean = MASK_RUN_LOG): StoreResult & { found: boolean } {
  const found: string[] = [];
  for (const root of storePaths(dataDir, "run-log")) {
    for (const file of walk(root, () => false)) {
      if (!fileMentions(file, subject)) continue;
      found.push(shownPath(dataDir, file));
      if (!mask || !execute) continue;
      rewriteFile(file, (content) => {
        const text = replaceEmails(decodeStrict(content), (e, raw) => (subject.keys.has(normalizeForgetEmail(e)) ? maskEmail(e) : raw));
        return isGzip(content) ? gzipSync(text) : Buffer.from(text, "utf8");
      });
    }
  }
  if (found.length === 0) return { status: "nada", detail: "não aparece", found: false };
  const what = mask && execute ? "mascarado(s)" : "não alterado(s)";
  return { status: "retido", detail: `a pessoa aparece em ${found.length} arquivo(s), ${what}: ${found.join(", ")}`, found: true };
}

/** Busca no texto (inclusive `.gz`) pelo endereço inteiro; em binário, por trecho, em blocos. */
function fileMentions(path: string, subject: Subject): boolean {
  const { text, hit } = scanFile(path, subject);
  if (text && hit !== undefined) return hit;
  const needles = [...subject.emails].flatMap((e) => [e, e.replace("@", "%40")]);
  return someChunk(path, (chunk) => {
    const lower = chunk.toLowerCase();
    return needles.some((x) => lower.includes(x));
  });
}

const PURE_MEDIA_RE = /\.(jpe?g|png|webp|gif|mp4|mov|mp3|wav|m4a|ttf|woff2?)$/i;
const MEDIA_RE = new RegExp(`${PURE_MEDIA_RE.source}|\\.pdf$`, "i");

/** A linha suprimida do store da Clarice fica, de propósito. `rel` é relativo a `data/`. */
export function isSuppressedClariceStore(rel: string): boolean {
  const path = rel.replace(/\\/g, "/"); // no Windows `relative` devolve barra invertida
  return path.startsWith("clarice-subscribers/") && /^clarice-users\.db(?!.*\.gz$)/.test(path.slice(path.lastIndexOf("/") + 1));
}

/**
 * O que ainda cita a pessoa em `data/` depois da execução, fora do que é retido
 * de propósito. Pega store que ninguém declarou.
 */
export function runResidual(dataDir: string, subject: Subject, progress?: Progress): StoreResult {
  if (!existsSync(dataDir)) return { status: "nao_verificado", detail: "data/ ausente" };
  const kept = new Set(LGPD_STORES.filter((s) => s.action === "reter").flatMap((s) => s.paths ?? []).map((p) => join(dataDir, p)));
  const skip = (p: string) =>
    kept.has(p) ||
    PURE_MEDIA_RE.test(p) ||
    /^forget-(requests|ledger)\b/.test(basename(p)) ||
    isSuppressedClariceStore(relative(dataDir, p));
  const left: string[] = [];
  const errors: string[] = [];
  const maybe: string[] = [];
  const byHand: string[] = [];
  const unread: string[] = [];
  // data/ é symlink para o Drive: listar os filhos segue o link.
  eachWithProgress(walk(dataDir, skip), progress, (file) => {
    const name = shownPath(dataDir, file);
    try {
      const ownHandler = hasOwnHandler(file);
      const closed = !ownHandler && isClosed(file, subject);
      if (!fileMentions(file, subject)) {
        if (closed) unread.push(name);
        return;
      }
      // Em binário os campos vêm colados: o trecho pode ser de outro endereço.
      const rewritable = TEXT_FORMATS.has(baseFormat(basename(file)));
      if (closed || (ownHandler && !rewritable)) maybe.push(name);
      else (rewritable ? left : byHand).push(name);
    } catch (e) {
      errors.push(`${name}: ${(e as Error).message}`);
    }
  });
  const groups = manualGroups(byHand, unread);
  if (left.length > 0) {
    return { status: "falhou", detail: [`sobrou em ${left.length} arquivo(s): ${left.join(", ")}`, ...groups].join("; ") };
  }
  if (maybe.length > 0) errors.push(`possível menção em binário, conferir à mão: ${maybe.join(", ")}`);
  if (errors.length > 0) return { status: "nao_verificado", detail: [...errors, ...groups].join("; ") };
  if (groups.length > 0) return { status: "conferir", detail: groups.join("; "), found: byHand.length > 0 };
  return { status: "nada", detail: "nada sobrou fora do que é retido" };
}
