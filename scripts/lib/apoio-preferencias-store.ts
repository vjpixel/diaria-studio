/**
 * scripts/lib/apoio-preferencias-store.ts (#14537, fatia 1)
 *
 * I/O do store de preferências dos e-mails do apoio: lê o bloco de config do
 * piloto e as escolhas gravadas no KV (`apoiopref:{sha256(email)}`), e devolve
 * aos `sync-apoio-*-tag-kit.ts` o conjunto de hashes com opt-out para o
 * e-mail daquele sync. As decisões puras estão em
 * `scripts/lib/shared/apoio-preferencias.ts`.
 *
 * ## Falha de leitura derruba o sync (de propósito)
 *
 * Com o piloto ligado, um sync que não conseguiu ler o store e seguisse em
 * frente recolocaria na tag quem pediu para sair, que é o defeito que a issue
 * existe para evitar. Por isso `loadSyncOptOut` lança, e o CLI sai com
 * erro sem tocar no Kit. Com o piloto desligado o store nem é lido, e os
 * syncs seguem como antes.
 *
 * Um registro lido mas ILEGÍVEL (#16428) não derruba o sync: conta como
 * opt-out de todos os e-mails daquele hash até alguém conferir a chave.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getTextFromWorkerKV, listWorkerKVKeys, type CloudflareKVConfig } from "./cloudflare-kv-upload.ts";
import {
  APOIO_PREF_RECORD_PREFIX,
  KIT_PREF_TOKEN_FIELD,
  appendApoioPrefFooter,
  countOptOutsByKind,
  hashFromPrefRecordKey,
  parsePrefRecord,
  resolveApoioPreferenciasConfig,
  type ApoioEmailKind,
  type ApoioPrefRecord,
  type ApoioPreferenciasConfig,
} from "./shared/apoio-preferencias.ts";

/** Mesmo namespace físico `POLL` que a votação de tema reusa
 *  (`voto-tema-channel.ts`, `workers/artigos/wrangler.toml`): já está ligado
 *  ao Worker `diaria-artigos`, onde a página vai morar, sem namespace novo
 *  para provisionar. */
// Leitura na chamada: o `.env` do CLI só entra depois dos imports (#18076). `||`: o `.env.example` traz a chave em branco.
export function resolveApoioPrefKvConfig(): CloudflareKVConfig {
  return { kvNamespaceId: process.env.POLL_KV_NAMESPACE_ID?.trim() || "72784da4ae39444481eb422ebac357c6" };
}

export class ApoioPreferenciasError extends Error {}

/** Lê e valida `platform.config.json` → `apoio_preferencias`. Config inválida
 *  lança: melhor parar o sync do que adivinhar quem está no piloto. */
export function loadApoioPreferenciasConfig(rootDir: string): ApoioPreferenciasConfig {
  const path = resolve(rootDir, "platform.config.json");
  const raw = existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as { apoio_preferencias?: unknown }).apoio_preferencias
    : undefined;
  const result = resolveApoioPreferenciasConfig(raw);
  if (!result.ok) throw new ApoioPreferenciasError(result.reason);
  return result.config;
}

export interface PrefStoreDeps {
  listKeys: (prefix: string) => Promise<string[]>;
  getText: (key: string) => Promise<string | null>;
}

export function defaultPrefStoreDeps(cfg: CloudflareKVConfig = resolveApoioPrefKvConfig()): PrefStoreDeps {
  return {
    listKeys: (prefix) => listWorkerKVKeys(prefix, cfg),
    getText: (key) => getTextFromWorkerKV(key, cfg),
  };
}

export interface PrefStoreSnapshot {
  /** hash do e-mail → registro válido. */
  records: Map<string, ApoioPrefRecord>;
  /** Chaves cujo valor não é um registro válido (ou sumiu entre o list e o
   *  get). Não derrubam a leitura, mas o caller avisa: alguém precisa
   *  conferir cada uma. */
  invalid: string[];
  /** #16428: hashes com valor presente e ilegível; contam como opt-out. */
  unreadable: Set<string>;
}

/** I/O: lê todas as escolhas gravadas. */
export async function readPrefStore(deps: PrefStoreDeps): Promise<PrefStoreSnapshot> {
  const records = new Map<string, ApoioPrefRecord>();
  const invalid: string[] = [];
  const unreadable = new Set<string>();
  for (const key of await deps.listKeys(APOIO_PREF_RECORD_PREFIX)) {
    const hash = hashFromPrefRecordKey(key);
    if (!hash) {
      invalid.push(key);
      continue;
    }
    const raw = await deps.getText(key); // erro de leitura lança
    const record = parsePrefRecord(raw);
    if (!record) {
      invalid.push(key);
      if (raw !== null) unreadable.add(hash); // null = chave apagada: sem escolha
      continue;
    }
    records.set(hash, record);
  }
  return { records, invalid, unreadable };
}

/** Pure: hashes com opt-out para um e-mail (registro ilegível conta, #16428). */
export function optOutHashesFor(snapshot: PrefStoreSnapshot, kind: ApoioEmailKind): Set<string> {
  const out = new Set<string>(snapshot.unreadable);
  for (const [hash, r] of snapshot.records) if (r.optouts.includes(kind)) out.add(hash);
  return out;
}

export interface SyncOptOut {
  kind: ApoioEmailKind;
  hashes: ReadonlySet<string>;
}

/**
 * O que um `sync-apoio-*-tag-kit.ts` passa ao runner: `undefined` com o
 * piloto desligado (comportamento de antes, store não é lido); com o piloto
 * ligado, os hashes com opt-out para `kind`. Erro de leitura do store lança.
 */
export async function loadSyncOptOut(
  rootDir: string,
  kind: ApoioEmailKind,
  log: (msg: string) => void,
  deps?: PrefStoreDeps,
): Promise<SyncOptOut | undefined> {
  const config = loadApoioPreferenciasConfig(rootDir);
  if (!config.enabled) {
    log(`preferências do apoio: piloto desligado (apoio_preferencias.enabled = false), opt-outs não lidos.`);
    return undefined;
  }
  const snapshot = await readPrefStoreOrRefuse(
    deps,
    "sem o store, quem pediu para não receber este e-mail voltaria para a tag.",
    log,
  );
  const hashes = optOutHashesFor(snapshot, kind);
  // #17315: com o resumo semanal desligado, quem tinha marcado o resumo não
  // pode ficar sem nada: o opt-out da diária dele não vale enquanto a chave
  // estiver desligada. O registro no KV não muda.
  if (kind === "diaria" && !config.semanal.enabled) {
    let devolvidos = 0;
    for (const h of optInHashesFor(snapshot, "semanal")) if (hashes.delete(h)) devolvidos++;
    if (devolvidos > 0) log(`resumo semanal desligado: ${devolvidos} que o tinha(m) marcado volta(m) à diária.`);
  }
  log(`preferências do apoio: ${hashes.size} opt-out(s) para "${kind}" (${snapshot.records.size} registro(s) lidos).`);
  return { kind, hashes };
}

/** Pure: hashes que MARCARAM um e-mail opt-in (#17315). Registro ilegível não
 *  conta: sem escolha legível, a pessoa não pediu. */
export function optInHashesFor(snapshot: PrefStoreSnapshot, kind: ApoioEmailKind): Set<string> {
  const out = new Set<string>();
  for (const [hash, r] of snapshot.records) if (r.optins?.includes(kind)) out.add(hash);
  return out;
}

/** Como `loadSyncOptOut`, para um kind opt-in (#17315): os hashes que marcaram.
 *  O chamador confere a chave do e-mail antes; erro de leitura lança. */
export async function loadSyncOptIn(
  kind: ApoioEmailKind,
  log: (msg: string) => void,
  deps?: PrefStoreDeps,
): Promise<SyncOptOut & { registros: number }> {
  const snapshot = await readPrefStoreOrRefuse(deps, "sem o store, a tag seria esvaziada por engano.", log);
  const hashes = optInHashesFor(snapshot, kind);
  log(`preferências do apoio: ${hashes.size} marcaram "${kind}" (${snapshot.records.size} registro(s) lidos).`);
  return { kind, hashes, registros: snapshot.records.size };
}

async function readPrefStoreOrRefuse(
  deps: PrefStoreDeps | undefined,
  consequencia: string,
  log: (msg: string) => void,
): Promise<PrefStoreSnapshot> {
  let snapshot: PrefStoreSnapshot;
  try {
    snapshot = await readPrefStore(deps ?? defaultPrefStoreDeps());
  } catch (e) {
    throw new ApoioPreferenciasError(
      `não consegui ler as preferências do apoio no KV (${(e as Error).message}). Recusando o sync: ${consequencia}`,
    );
  }
  if (snapshot.invalid.length > 0) {
    log(
      `AVISO: ${snapshot.invalid.length} registro(s) de preferência ilegível(is). Quem tem valor gravado e ` +
        `ilegível (${snapshot.unreadable.size}) conta como opt-out até alguém conferir; corrija ou apague no KV: ` +
        snapshot.invalid.join(", "),
    );
  }
  return snapshot;
}

/**
 * O que os publicadores dos e-mails do apoio chamam logo depois de montar o
 * HTML (#14537, fatia 2): com o piloto ligado, acrescenta o link da página de
 * preferências no rodapé (`appendApoioPrefFooter`, visível só para quem tem
 * `pref_token` no Kit); desligado, devolve o HTML intacto. Config inválida
 * lança `ApoioPreferenciasError`, como nos syncs.
 */
export function withApoioPrefFooter(rootDir: string, html: string, log: (msg: string) => void): string {
  const config = loadApoioPreferenciasConfig(rootDir);
  const { html: out, placement } = appendApoioPrefFooter(html, config);
  if (config.enabled) {
    log(
      placement === "skipped"
        ? "preferências do apoio: o HTML já tem o link de preferências, nada acrescentado."
        : `preferências do apoio: link no rodapé (${placement}), visível só para quem tem ${config.paginaApoiador ? "apoiador_token ou pref_token" : KIT_PREF_TOKEN_FIELD}.`,
    );
  }
  return out;
}

/** Contagem de opt-outs por e-mail (a medição da issue), com os registros
 *  ilegíveis à parte. Só leitura do KV. */
export async function readOptOutReport(
  deps: PrefStoreDeps,
): Promise<{ total: number; porEmail: Record<ApoioEmailKind, number>; invalid: string[]; optinsSemanal?: number }> {
  const snapshot = await readPrefStore(deps);
  const optinsSemanal = optInHashesFor(snapshot, "semanal").size;
  return {
    ...(optinsSemanal > 0 ? { optinsSemanal } : {}),
    total: snapshot.records.size,
    porEmail: countOptOutsByKind([...snapshot.records.values()]),
    invalid: snapshot.invalid,
  };
}
