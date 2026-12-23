/**
 * scripts/lib/hermes-config-writer.ts (#6817 item 3)
 *
 * Miolo PURO do "verbo único" pra escrever config de runtime do Hermes
 * (`~/.hermes/config.yaml`, `cron/jobs.json`, perfis) — mesmo padrão de
 * `scripts/route-issue.ts` (#5969 Fase 1, citado explicitamente na issue):
 * uma chamada, um veredito, validação pós-escrita. O CLI que faz I/O é
 * `scripts/write-hermes-config.ts`; este módulo só decide nomes de arquivo
 * e transforma texto — nunca toca disco nem spawna processo.
 *
 * ## Por que existe
 *
 * A issue nomeia o padrão de falha: editar `config.yaml` na unha dentro de
 * um tick autônomo, sem backup nem validação, é como o histórico de
 * `config.yaml.bak-*` "informal" ao lado do arquivo vivo nasceu — convenção
 * ad-hoc, nunca um mecanismo. O verbo formaliza:
 *
 *   1. backup automático ANTES de escrever (nome com motivo + data —
 *      `buildBackupFileName`);
 *   2. validação (comando externo, `hermes config`/parse — o CLI decide
 *      QUAL comando; este módulo não conhece o binário `hermes`);
 *   3. smoke probe (comando externo também — ex: `hermes -z "OK" -m
 *      <modelo>`);
 *   4. revert automático em 1 comando se validação/probe falhar — o CLI
 *      restaura o backup; `planRevert` só decide QUAL backup (explícito ou
 *      o mais recente pelo prefixo);
 *   5. eco redigido pro snapshot do fork (`~/hermes-agent/config/hermes-
 *      home/`) — `redactConfigText` faz a redação, o CLI decide se o
 *      destino passa pela allowlist de raízes antes de escrever.
 *
 * ## Redação do snapshot — blacklist de chave, não allowlist de campo
 *
 * Diferente do leitor de `sessions.json` (#6817 item 2, `hermes-session-
 * status.ts`), que a decisão do editor fixou como allowlist de SAÍDA, o eco
 * de `config.yaml` segue o precedente JÁ em produção no fork: o commit
 * `3ca1040ad` (mencionado no corpo da issue) versiona `config/hermes-home/
 * config.yaml` com `dashboard.basic_auth.password_hash` redigido à mão —
 * blacklist de NOME DE CHAVE. A distinção da decisão de 03/09/2026 era
 * especificamente sobre COMO ler `sessions.json` (estrutura desconhecida,
 * campos de credencial sem padrão de nome fixo); `config.yaml` é o oposto —
 * schema conhecido, um punhado de chaves sensíveis identificáveis por nome
 * — então reusar o padrão já validado em produção (blacklist de chave) é
 * consistente, não uma contradição da decisão. `DEFAULT_SENSITIVE_CONFIG_KEYS`
 * é AMPLIADA quando um nome novo de chave sensível aparecer — igual
 * `redact_secrets_in_file` em `claude-delegate.sh` já opera.
 */

import {
  type Alias,
  type Document,
  isAlias,
  isCollection,
  isNode,
  isPair,
  isScalar,
  type Pair,
  parseAllDocuments,
  Scalar,
  visit,
} from "yaml";

/** Chaves cujo VALOR é substituído por `<redacted>` na saída de
 * `redactConfigText`, independente de indentação/aninhamento — casamento é
 * pelo nome da chave, nunca pelo caminho completo (schema desconhecido a
 * priori). Além desta lista, chave que TERMINA em um `SENSITIVE_KEY_SUFFIXES`
 * também é redigida (#16431). */
export const DEFAULT_SENSITIVE_CONFIG_KEYS: readonly string[] = [
  "password_hash",
  "password",
  "token",
  "api_key",
  "apikey",
  "secret",
  "auth_token",
];

export const SENSITIVE_KEY_SUFFIXES: readonly string[] = ["token", "secret", "key", "password"];

/** Sanitiza `motivo` pra um trecho de nome de arquivo seguro — minúsculas,
 * `[^a-z0-9]` vira `-`, hífens repetidos colapsam, sem hífen nas pontas.
 * `motivo` vazio (ou só caracteres não-alfanuméricos) vira `"sem-motivo"` —
 * nunca produz um nome de backup com um segmento vazio (`config.yaml.bak--
 * 20260904`), que seria ambíguo de parsear de volta. */
export function slugifyMotivo(motivo: string): string {
  const slug = motivo
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "sem-motivo";
}

/** Máximo tamanho do slug do motivo no nome do arquivo de backup (#7543).
 * O filesystem tem limite de 255 bytes por nome — o nome inteiro
 * (`<basename>.bak-<slug>-<timestamp>`) precisa caber, e o slug é só um
 * identificador pra distinguir backups, não o registro do motivo. 60
 * caracteres bastam pra isso e deixam ~160 de margem. */
export const BACKUP_NAME_MAX_SLUG = 60;

/** Sufixo do sidecar que guarda a razão COMPLETA ao lado do backup (#7543). */
export const REASON_SIDE_SUFFIX = ".reason";

/** Retorno de `buildBackupFileName`: o nome do arquivo (slug truncado) e a
 * razão completa, que o CLI grava num sidecar `.reason` ao lado do backup.
 * O nome de arquivo é identificador, não registro — separar os dois evita
 * o aperto em que a mesma informação servia de tanto identificador quanto
 * de rastro, e o filesystem só aceita tanto no identificador (#7543). */
export interface BackupName {
  readonly fileName: string;
  readonly reason: string;
}

/**
 * Monta o nome do arquivo de backup: `<basename>.bak-<slug>-<data>`, com o
 * slug do motivo truncado em `BACKUP_NAME_MAX_SLUG` (#7543 — razões
 * longas, que são o uso esperado do `--reason`, geravam `ENAMETOOLONG`).
 * A razão COMPLETA é devolvida em `reason` (não truncada) — o caller a
 * grava num sidecar `.reason` ao lado do backup.
 *
 * `dateStr` é injetado pelo caller (nunca `new Date()` aqui — função pura,
 * testável sem mockar relógio) e deve já vir formatado pra ordenar
 * lexicograficamente (`YYYYMMDDTHHMMSSZ`, ver `formatBackupTimestamp`).
 */
export function buildBackupFileName(basename: string, motivo: string, dateStr: string): BackupName {
  const slug = slugifyMotivo(motivo).slice(0, BACKUP_NAME_MAX_SLUG).replace(/-+$/, "");
  return { fileName: `${basename}.bak-${slug}-${dateStr}`, reason: motivo };
}

/** Formata um `Date` pro timestamp usado em `buildBackupFileName` — dígitos
 * + `T`/`Z` literais (separadores ISO removidos, ex: `20260904T040832Z`),
 * ordena lexicograficamente igual a cronologicamente. Pura (recebe o
 * `Date`, não lê o relógio). */
export function formatBackupTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * Dado o basename do arquivo de config e a lista de nomes na mesma pasta
 * (já resolvida pelo caller via `readdirSync` — este módulo não toca
 * disco), devolve o nome de backup mais recente (ordem lexicográfica —
 * válida porque `formatBackupTimestamp` produz timestamps que ordenam
 * assim) ou `undefined` se não houver nenhum. Usado pelo modo `--revert`
 * sem `--backup` explícito.
 */
export function findMostRecentBackup(basename: string, filesInDir: readonly string[]): string | undefined {
  const prefix = `${basename}.bak-`;
  // Sidecar `.reason` (#7543) também começa pelo prefixo (`<basename>.bak-
  // <slug>-<timestamp>.reason`) — filtra pra não devolvê-lo como backup
  // (o `--revert` leria o sidecar de texto como se fosse o config).
  const candidates = filesInDir.filter(
    (f) => f.startsWith(prefix) && !f.endsWith(REASON_SIDE_SUFFIX),
  );
  if (candidates.length === 0) return undefined;
  // NÃO ordenar pela string do nome inteiro: `<motivo>` vem ANTES do
  // timestamp no nome (`<basename>.bak-<motivo>-<data>`), então ordenar
  // pelo nome completo ordena por MOTIVO primeiro (alfabético) — um backup
  // "a-..." de HOJE perderia pra um "b-..." de ONTEM. `slugifyMotivo` nunca
  // deixa hífen nas pontas e `formatBackupTimestamp` nunca produz hífen —
  // então o timestamp é sempre o trecho depois do ÚLTIMO `-` do nome.
  const withTimestamp = candidates.map((f) => ({ file: f, timestamp: f.slice(f.lastIndexOf("-") + 1) }));
  withTimestamp.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  return withTimestamp[withTimestamp.length - 1].file;
}

export interface RedactionResult {
  readonly redacted: string;
  /** Chaves de `sensitiveKeys` que de fato casaram com ao menos 1 linha —
   * o CLI usa isto pro resumo ("redigiu password_hash, token; api_key não
   * apareceu no arquivo"), útil pra quem revisar o eco confirmar que a
   * redação tocou o que esperava. */
  readonly matchedKeys: readonly string[];
}

/** `redactConfigText` não consegue garantir a redação: o CLI não gera cópia. */
export class UnsafeRedactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeRedactionError";
  }
}

export type ConfigFormat = "yaml" | "json";

/** Formato pelo nome do arquivo; `null` = desconhecido, sem cópia (#16431). */
export function configFormatFromPath(path: string): ConfigFormat | null {
  if (/\.ya?ml$/i.test(path)) return "yaml";
  if (/\.json$/i.test(path)) return "json";
  return null;
}

const REDACTED = "<redacted>";

/** Cabeçalhos cujo valor é credencial. */
const HEADER_KEYS = ["authorization", "proxy_authorization", "cookie", "set_cookie"];

/** `scalar`: o valor é sempre segredo; `collection` (plural): contagem fica legível. */
type KeyKind = "scalar" | "collection" | null;

/** `API key`, `api-key` e `password_hash` casam como `api_key` e `password`. */
function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/_hash$/, "");
}

function makeKeyClassifier(sensitiveKeys: readonly string[]) {
  const exact = new Set([...sensitiveKeys, ...HEADER_KEYS].map(normalizeKey));
  return (key: string): KeyKind => {
    const name = normalizeKey(key);
    if (exact.has(name) || SENSITIVE_KEY_SUFFIXES.some((s) => name.endsWith(s))) return "scalar";
    return SENSITIVE_KEY_SUFFIXES.some((s) => name.endsWith(`${s}s`)) ? "collection" : null;
  };
}

type Classify = ReturnType<typeof makeKeyClassifier>;

/** Vazio e booleano não são segredo; sob plural, nem número (`max_tokens: 100`). */
function isSecretScalar(kind: KeyKind, value: unknown): boolean {
  if (kind === null || value === null || value === undefined || value === "" || typeof value === "boolean") return false;
  return !(kind === "collection" && /^\d+$/.test(String(value)));
}

/** Credencial dentro de um texto: `NOME=valor`, cabeçalho, `Bearer x`, `user:senha@`. */
function redactString(text: string, classify: Classify, matched: Set<string>): string {
  const assignment = (all: string, lead: string, name: string, eq: string, value: string): string => {
    if (value.startsWith(REDACTED) || !isSecretScalar(classify(name), value)) return all;
    matched.add(name);
    return `${lead}${name}${eq}${REDACTED}`;
  };
  return text
    .replace(/^([ \t]*(?:export[ \t]+)?)([A-Za-z_][\w.-]*)([ \t]*=[ \t]*)(.+)$/gm, assignment)
    .replace(/()([A-Za-z_][\w.-]*)(=)("[^"\n]*"|'[^'\n]*'|[^\s"';&]+)/g, assignment)
    .replace(/\b((?:proxy-)?authorization|(?:set-)?cookie)([ \t]*:[ \t]*)(?!<redacted>)[^\n"']+/gi, (_, name, sep) => {
      matched.add(name);
      return `${name}${sep}${REDACTED}`;
    })
    .replace(/\b(Bearer)[ \t]+[A-Za-z0-9._~+/=-]{8,}/g, (_, scheme) => {
      matched.add(scheme);
      return `${scheme} ${REDACTED}`;
    })
    .replace(/(:\/\/[^/\s:@]+:)(?!<redacted>)[^/\s@]+@/g, (_, lead) => {
      matched.add("url");
      return `${lead}${REDACTED}@`;
    });
}

function redactJson(text: string, classify: Classify): RedactionResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new UnsafeRedactionError("JSON ilegível — sem como redigir, recusando eco");
  }
  const matched = new Set<string>();
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return redactString(value, classify, matched);
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => {
        const kind = classify(key);
        const secret =
          v !== null && typeof v === "object" ? kind !== null && Object.keys(v).length > 0 : isSecretScalar(kind, v);
        if (!secret) return [key, walk(v)];
        matched.add(key);
        return [key, REDACTED];
      }),
    );
  };
  const redacted = JSON.stringify(walk(data), null, 2) + (text.endsWith("\n") ? "\n" : "");
  return { redacted, matchedKeys: [...matched] };
}

/** Redige um documento YAML já parseado, no lugar. */
function redactYamlDocument(doc: Document, classify: Classify, matched: Set<string>): void {
  const unsafe = (why: string) => new UnsafeRedactionError(`não é seguro redigir este YAML (${why}), recusando eco`);

  /** Âncora referida por um valor sensível também guarda o segredo. */
  const redactAliasTargets = (node: unknown): void => {
    const hit = (alias: Alias) => {
      const target = alias.resolve(doc);
      if (!isScalar(target)) throw unsafe("alias para coleção sob chave sensível");
      target.value = REDACTED;
    };
    if (isAlias(node)) hit(node);
    else if (isNode(node)) visit(node, { Alias: (_, alias) => hit(alias) });
  };

  const walkPair = (pair: Pair): void => {
    const key = isAlias(pair.key) ? pair.key.resolve(doc) : pair.key;
    if (!isScalar(key)) throw unsafe("chave que não é texto");
    const name = String(key.value);
    const kind = classify(name);
    const value = pair.value;
    const secret =
      kind !== null &&
      (isAlias(value) || (isCollection(value) ? value.items.length > 0 : isScalar(value) && isSecretScalar(kind, value.value)));
    if (!secret) return walk(value);
    redactAliasTargets(value);
    const replacement = new Scalar(REDACTED);
    if (isScalar(value) || isCollection(value)) replacement.anchor = value.anchor;
    pair.value = replacement;
    matched.add(name);
  };

  const walk = (node: unknown): void => {
    if (isPair(node)) walkPair(node);
    else if (isCollection(node)) node.items.forEach(walk);
    else if (isScalar(node) && typeof node.value === "string") node.value = redactString(node.value, classify, matched);
  };

  walk(doc.contents);
}

/**
 * Redige valores sensíveis num texto de config, pela árvore (JSON ou YAML),
 * nunca linha a linha. O que não parseia ou não dá pra redigir LANÇA
 * `UnsafeRedactionError` — o eco nunca afirma estar redigido sem estar
 * (#6817, #16431). Sem nada a redigir, devolve o texto (com `\n` no lugar de
 * `\r\n`). Comentários são mantidos como estão.
 */
export function redactConfigText(
  text: string,
  sensitiveKeys: readonly string[] = DEFAULT_SENSITIVE_CONFIG_KEYS,
  format: ConfigFormat = /^\s*[[{]/.test(text) ? "json" : "yaml",
): RedactionResult {
  const source = text.replace(/\r\n?/g, "\n");
  const classify = makeKeyClassifier(sensitiveKeys);
  if (format === "json") return redactJson(source, classify);

  const matched = new Set<string>();
  try {
    const parsed = parseAllDocuments(source);
    const docs = Array.isArray(parsed) ? parsed : [];
    for (const doc of docs) {
      if (doc.errors.length > 0) throw new UnsafeRedactionError("YAML ilegível — sem como redigir, recusando eco");
      redactYamlDocument(doc, classify, matched);
    }
    if (matched.size === 0) return { redacted: source, matchedKeys: [] };
    const out = docs.map((doc) => doc.toString({ lineWidth: 0 })).join("");
    return { redacted: source.endsWith("\n") ? out : out.replace(/\n$/, ""), matchedKeys: [...matched] };
  } catch (e) {
    if (e instanceof UnsafeRedactionError) throw e;
    // a mensagem do parser cita trechos do arquivo: não repassar
    throw new UnsafeRedactionError("YAML que não dá pra redigir com segurança, recusando eco");
  }
}
