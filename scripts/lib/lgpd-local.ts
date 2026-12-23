/**
 * lgpd-local.ts (#16384) — os stores em `data/`: SQLite (Clarice e diária, e
 * suas cópias), arquivos de texto e a varredura do que sobrou.
 */

import { chmodSync, closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { renameWithRetry } from "./atomic-write.ts";
import { openClariceDb, recomputeDerived } from "./clarice-db.ts";
import { forgetBrevoTargets, forgetInStore, readForgetLedger } from "./clarice-forget.ts";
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
}

export function mentions(subject: Subject, text: string): boolean {
  // `\n` colado ao endereço num texto ainda serializado não é parte dele.
  return emailsIn(text.replace(/\\[nrtbf]/g, " ")).some((e) => subject.keys.has(normalizeForgetEmail(e)));
}

export type StoreStatus = "ok" | "nada" | "retido" | "nao_verificado" | "falhou";
export interface StoreResult {
  status: StoreStatus;
  detail: string;
}

function openSqlite(path: string, readOnly = false): DatabaseSync {
  const { DatabaseSync: Ctor } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSync };
  const db = new Ctor(path, { readOnly });
  db.exec("PRAGMA busy_timeout = 10000"); // task agendada escrevendo no mesmo banco
  return db;
}
const openRead = (path: string) => openSqlite(path, true);

/** `x.db`, `x.db.conflict1`, `x.db.backup-…`, `x-safeBackup-0001.db`; nunca -wal/-shm. */
function dbFiles(dir: string, stem: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => {
      const name = basename(f);
      return name.startsWith(stem) && name.includes(".db") && !/-(wal|shm|journal)$/.test(name);
    })
    .map((f) => join(dir, f));
}

// ── SQLite da diária ──────────────────────────────────────────────────────

interface DiariaHit {
  ids: Set<number>;
  emails: Set<string>;
  kitIds: Set<string>;
}

function findInDiaria(db: DatabaseSync, subject: Subject): DiariaHit {
  const hit: DiariaHit = { ids: new Set(), emails: new Set(), kitIds: new Set() };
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
      found += hit.ids.size;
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
  return { status: "ok", detail: `${found} assinante(s) ${execute ? "minimizado(s)" : "a minimizar"} em ${files.length} arquivo(s)` };
}

// ── SQLite da Clarice ─────────────────────────────────────────────────────

const clariceDbPath = (dataDir: string) => join(dataDir, "clarice-subscribers/clarice-users.db");

function clariceRows(db: DatabaseSync, email: string): string[] {
  const key = normalizeForgetEmail(email);
  return forgetBrevoTargets(db, email).filter(
    (t) => normalizeForgetEmail(t) === key && db.prepare("SELECT 1 FROM clarice_users WHERE email = ?").get(t) !== undefined,
  );
}

/** Descoberta (somente leitura): variantes de endereço e ids do Kit nos stores locais. */
export function discoverSubject(dataDir: string, subject: Subject): string[] {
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
  each(clariceDbPath(dataDir), (db) => {
    for (const email of [...subject.emails]) for (const row of clariceRows(db, email)) subject.emails.add(row.toLowerCase());
  });
  each(join(dataDir, "diaria-subscribers/diaria-subscribers.db"), (db) => {
    const hit = findInDiaria(db, subject);
    for (const e of hit.emails) subject.emails.add(e);
    for (const id of hit.kitIds) subject.kitIds.add(id);
  });
  return problems;
}

/**
 * Store da Clarice, reaproveitando o #13573: só grava o pedido (que leva o
 * e-mail) quando a pessoa está no store ou existe na Brevo da Clarice.
 */
export function runClariceStore(dataDir: string, subject: Subject, execute: boolean, inBrevoClarice: boolean): StoreResult {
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
/** Formatos que o comando não sabe abrir: aparecem como não verificados. */
const OPAQUE_FORMATS = new Set(["zip", "xlsx", "pdf"]);
const MAX_TEXT_BYTES = 300 * 1024 * 1024;
const MAX_REMOVED_LINES = 20;
const MAX_REMOVED_CHARS = 64 * 1024;

const isGzip = (b: Buffer) => b[0] === 0x1f && b[1] === 0x8b;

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

/** Registros de um CSV. Aspas só abrem no início do campo; sem fechamento, lança. */
function csvRecords(text: string): string[] {
  const header = text.split("\n", 1)[0];
  const delimiter = [",", ";", "\t"].sort((a, b) => header.split(b).length - header.split(a).length)[0];
  const out: string[] = [];
  let start = 0;
  let quoted = false;
  let fieldStart = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') i++;
        else quoted = false;
      }
      continue;
    }
    if (c === '"' && fieldStart) quoted = true;
    else if (c === "\n") {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
    fieldStart = c === delimiter || c === "\n";
  }
  if (quoted) throw new Error("aspas sem fechamento no CSV; limpar à mão");
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** Campo de identidade: chave com "email" no nome e valor igual ao endereço. */
function isAddress(subject: Subject, value: unknown): boolean {
  return typeof value === "string" && subject.keys.has(normalizeForgetEmail(decodeEmail(value.trim())));
}

function isRecord(subject: Subject, node: unknown): boolean {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  return Object.entries(node).some(([k, v]) => /e-?mail/i.test(k) && isAddress(subject, v));
}

/** Endereço em texto livre vira token: o registro pode ser de outra pessoa. */
function tokenize(subject: Subject, text: string): string {
  return replaceEmails(text, (e, raw) => (subject.keys.has(normalizeForgetEmail(e)) ? subject.token(e) : raw));
}

function scrubJson(subject: Subject, node: unknown): unknown {
  if (typeof node === "string") return tokenize(subject, node);
  if (Array.isArray(node)) {
    return node.filter((v) => !isAddress(subject, v) && !isRecord(subject, v)).map((v) => scrubJson(subject, v));
  }
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([k, v]) => !isAddress(subject, k) && !isRecord(subject, v))
      .map(([k, v]) => [tokenize(subject, k), scrubJson(subject, v)]),
  );
}

const dropped = (subject: Subject, node: unknown) => isAddress(subject, node) || isRecord(subject, node);

/** Remove a pessoa do conteúdo, por formato. */
export function scrubText(subject: Subject, format: string, text: string): string {
  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A mensagem do parser cita trechos do arquivo: não repassar.
      throw new Error("JSON inválido; limpar à mão");
    }
    const cleaned = dropped(subject, parsed) ? {} : scrubJson(subject, parsed);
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
          return tokenize(subject, line);
        }
        return dropped(subject, parsed) ? "" : JSON.stringify(scrubJson(subject, parsed)) + eol;
      })
      .join("");
  }
  const csv = format === "csv" || format === "tsv";
  return (csv ? csvRecords(text) : text.split(/(?<=\n)/))
    .filter((record) => {
      if (!mentions(subject, record)) return true;
      if (record.length > MAX_REMOVED_CHARS || record.split("\n").length > MAX_REMOVED_LINES) {
        throw new Error("registro a remover grande demais; limpar à mão");
      }
      return false;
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
  return /\.db([.-]|$)/.test(name) || /^forget-(requests|ledger)\b/.test(name);
}

/** Caminhos de um store; `nome-*` casa arquivos na raiz de `data/`. */
function storePaths(dataDir: string, id: string): string[] {
  return storeSpec(id).paths!.flatMap((p) =>
    p.endsWith("*")
      ? readdirSync(dataDir).filter((n) => n.startsWith(p.slice(0, -1))).map((n) => join(dataDir, n))
      : [join(dataDir, p)],
  );
}

/** Conteúdo como texto, descomprimindo `.gz`. */
function asText(content: Buffer): string {
  return (isGzip(content) ? gunzipSync(content) : content).toString("utf8");
}

export function runDataFiles(dataDir: string, subject: Subject, execute: boolean): StoreResult {
  if (!existsSync(dataDir)) return { status: "nao_verificado", detail: "data/ ausente" };
  const done: string[] = [];
  const errors: string[] = [];
  const opaque: string[] = [];
  for (const root of storePaths(dataDir, "arquivos-data")) {
    for (const file of walk(root, hasOwnHandler)) {
      const format = baseFormat(basename(file));
      const name = redactEmails(relative(dataDir, file));
      if (OPAQUE_FORMATS.has(format)) opaque.push(name);
      if (!TEXT_FORMATS.has(format)) continue;
      try {
        if (statSync(file).size > MAX_TEXT_BYTES) throw new Error("arquivo grande demais para reescrever");
        if (!mentions(subject, asText(readFileSync(file)))) continue;
        done.push(name);
        if (!execute) continue;
        rewriteFile(file, (content) => {
          const text = asText(content);
          if (!mentions(subject, text)) return null;
          const cleaned = scrubText(subject, format, text);
          if (mentions(subject, cleaned)) throw new Error("sobrou referência; limpar à mão");
          return isGzip(content) ? gzipSync(cleaned) : Buffer.from(cleaned, "utf8");
        });
      } catch (e) {
        errors.push(`${name}: ${(e as Error).message}`);
      }
    }
  }
  if (errors.length > 0) return { status: "falhou", detail: errors.join("; ") };
  const cleanedDetail = done.length ? `${done.length} arquivo(s) ${execute ? "limpo(s)" : "a limpar"}: ${done.join(", ")}` : "";
  if (opaque.length > 0) {
    return { status: "nao_verificado", detail: `${cleanedDetail ? `${cleanedDetail}; ` : ""}não lidos, conferir à mão: ${opaque.join(", ")}` };
  }
  return done.length === 0 ? { status: "nada", detail: "sem registro" } : { status: "ok", detail: cleanedDetail };
}

/** `run-log`: só avisa; com `mask`, troca o endereço por máscara. */
export function runRunLog(dataDir: string, subject: Subject, execute: boolean, mask: boolean = MASK_RUN_LOG): StoreResult & { found: boolean } {
  const found: string[] = [];
  for (const root of storePaths(dataDir, "run-log")) {
    for (const file of walk(root, () => false)) {
      if (!fileMentions(file, subject)) continue;
      found.push(redactEmails(relative(dataDir, file)));
      if (!mask || !execute) continue;
      rewriteFile(file, (content) => {
        const text = replaceEmails(asText(content), (e, raw) => (subject.keys.has(normalizeForgetEmail(e)) ? maskEmail(e) : raw));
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
  if (TEXT_FORMATS.has(baseFormat(basename(path))) && statSync(path).size <= MAX_TEXT_BYTES) {
    return mentions(subject, asText(readFileSync(path)));
  }
  const needles = [...subject.emails].flatMap((e) => [e, e.replace("@", "%40")]);
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(4 * 1024 * 1024);
    let tail = "";
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) return false;
      const text = tail + chunk.toString("latin1", 0, n).toLowerCase();
      if (needles.some((x) => text.includes(x))) return true;
      tail = text.slice(-320);
    }
  } finally {
    closeSync(fd);
  }
}

const MEDIA_RE = /\.(jpe?g|png|webp|gif|mp4|mov|mp3|wav|m4a|pdf|zip|ttf|woff2?)$/i;

/**
 * O que ainda cita a pessoa em `data/` depois da execução, fora do que é retido
 * de propósito. Pega store que ninguém declarou.
 */
export function runResidual(dataDir: string, subject: Subject): StoreResult {
  if (!existsSync(dataDir)) return { status: "nao_verificado", detail: "data/ ausente" };
  const retained = LGPD_STORES.filter((s) => s.action === "reter").flatMap((s) => s.paths ?? []);
  const kept = new Set([...retained, "lgpd", "auditoria-seguranca"].map((p) => join(dataDir, p)));
  const skip = (p: string) =>
    kept.has(p) || MEDIA_RE.test(p) || /^(clarice-users\.db|forget-(requests|ledger)\b)/.test(basename(p));
  const left: string[] = [];
  const errors: string[] = [];
  const maybe: string[] = [];
  // data/ é symlink para o Drive: listar os filhos segue o link.
  for (const file of walk(dataDir, skip)) {
    try {
      // Em binário os campos vêm colados: o trecho pode ser de outro endereço.
      if (fileMentions(file, subject)) {
        (TEXT_FORMATS.has(baseFormat(basename(file))) ? left : maybe).push(redactEmails(relative(dataDir, file)));
      }
    } catch (e) {
      errors.push(`${redactEmails(relative(dataDir, file))}: ${(e as Error).message}`);
    }
  }
  if (left.length > 0) return { status: "falhou", detail: `sobrou em ${left.length} arquivo(s): ${left.join(", ")}` };
  if (maybe.length > 0) errors.push(`possível menção em binário, conferir à mão: ${maybe.join(", ")}`);
  if (errors.length > 0) return { status: "nao_verificado", detail: errors.join("; ") };
  return { status: "nada", detail: "nada sobrou fora do que é retido" };
}
