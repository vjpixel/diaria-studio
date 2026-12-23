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
  parse,
  parseAllDocuments,
  Scalar,
  visit,
} from "yaml";
import { findSecrets, redactSecrets } from "../../.claude/hooks/lib/secret-patterns.mjs";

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
  "passphrase",
  "passwd",
  "credentials",
];

export const SENSITIVE_KEY_SUFFIXES: readonly string[] = [
  "token", "secret", "key", "password", "passphrase", "passwd", "credentials", "credential",
];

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

/** Nomes curtos, que também abrem seção ou nomeiam um modo (`auth: oauth`). */
const WEAK_KEY = /(?:^|_)(?:pass|pwd|auth)$/;
const AUTH_MODE =
  /^(none|off|on|basic|bearer|oauth2?|oauth[_-](external|pkce|device([_-]?code)?)|device[_-]?code|external([_-]process)?|oidc|saml|keyring|keychain|aws[_-]sdk|api[_-]?key|token|auto|jwt|sso|default|required|optional|disabled|enabled)$/i;

/** `pwd` também é diretório de trabalho: caminho absoluto de sistema não é senha. */
const WORKDIR_NAME = /^(?:old)?pwd$/;
const SYSTEM_PATH = /^(?:~|\/(?:home|root|usr|var|opt|etc|tmp|srv|mnt|Users))(?:\/[\w.@-]+)*\/?$/;

/** Sufixo de ambiente ou versão, ignorado no nome (`api_key_prod`, `token_v2`). */
const VARIANT_SUFFIX = /(?:_(?:prod|production|dev|staging|stage|test|live|old|new|backup|bak|v?\d+))+$/;

/**
 * `scalar`: o valor é sempre segredo; `collection` (plural): contagem fica
 * legível; `weak`: só o valor solto é segredo, coleção é percorrida.
 */
type KeyKind = "scalar" | "collection" | "weak" | null;

/** `API key`, `api-key` e `password_hash` casam como `api_key` e `password`. */
function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/_hash$/, "");
}

function makeKeyClassifier(sensitiveKeys: readonly string[]) {
  const exact = new Set([...sensitiveKeys, ...HEADER_KEYS].map(normalizeKey));
  return (key: string): KeyKind => {
    const name = normalizeKey(key).replace(VARIANT_SUFFIX, "");
    if (exact.has(name) || SENSITIVE_KEY_SUFFIXES.some((s) => name.endsWith(s))) return "scalar";
    if (WEAK_KEY.test(name)) return "weak";
    return SENSITIVE_KEY_SUFFIXES.some((s) => name.endsWith(`${s}s`)) ? "collection" : null;
  };
}

type Classify = ReturnType<typeof makeKeyClassifier>;

/** Vazio e booleano não são segredo; sob plural, nem número (`max_tokens: 100`). */
function isSecretScalar(kind: KeyKind, value: unknown, name = ""): boolean {
  if (kind === null || value === null || value === undefined || value === "" || typeof value === "boolean") return false;
  if (kind === "weak") {
    if (WORKDIR_NAME.test(normalizeKey(name)) && SYSTEM_PATH.test(String(value))) return false;
    return !AUTH_MODE.test(String(value));
  }
  return !(kind === "collection" && /^\d+$/.test(String(value)));
}

const unsafe = (why: string) => new UnsafeRedactionError(`não é seguro redigir este arquivo (${why}), recusando eco`);

const unquote = (value: string): string => value.replace(/^(["'])(.*)\1,?$/, "$2");

/**
 * `nome: valor` escrito dentro de um texto (YAML ou JSON num bloco). Valor que
 * segue em outras linhas ou abre coleção não dá pra delimitar: recusa.
 */
function redactColonPairs(text: string, classify: Classify, matched: Set<string>): string {
  const redactValue = (name: string, value: string): boolean => {
    const bare = unquote(value.trim());
    if (bare.startsWith(REDACTED) || /^(true|false|null|~)?$/i.test(bare)) return false;
    if (!isSecretScalar(classify(name), bare, name)) return false;
    matched.add(name);
    return true;
  };
  return text
    .replace(
      /^([ \t]*(?:#[ \t]*)?(?:-[ \t]+)?)(["']?)([A-Za-z_][\w.-]*)\2([ \t]*:)(?=[ \t"']|$)([ \t]*)(.*)$/gm,
      (all: string, lead: string, q: string, name: string, colon: string, gap: string, value: string, offset: number) => {
        const kind = classify(name);
        if (kind === null) return all;
        if (kind === "weak" && (!value.trim() || /^[[{]/.test(value))) return all;
        if (/^[|>][+-]?\d*[ \t]*$/.test(value) || /^[[{](?![{\]}])/.test(value)) throw unsafe("valor sensível em várias partes dentro de texto");
        if (!value.trim()) {
          const next = text.slice(offset + all.length).match(/^\n([ \t]*)(\S.*)/);
          if (next && next[1].length > lead.length && /^(- |[\w.-]+:([ \t]|$)|\S+$)/.test(next[2])) {
            throw unsafe("valor sensível na linha seguinte dentro de texto");
          }
          return all;
        }
        return redactValue(name, value) ? `${lead}${q}${name}${q}${colon}${gap || " "}${REDACTED}` : all;
      },
    )
    .replace(
      /([{,][ \t]*)(["']?)([A-Za-z_][\w.-]*)\2([ \t]*:[ \t]*)("(?:\\.|[^"\\\n])*"|'[^'\n]*'|[^\s,{}[\]"']+|[[{])/g,
      (all: string, lead: string, q: string, name: string, colon: string, value: string) => {
        if (classify(name) === null) return all;
        if (value === "[" || value === "{") {
          if (classify(name) === "weak") return all;
          throw unsafe("coleção sensível dentro de texto");
        }
        return redactValue(name, value) ? `${lead}${q}${name}${q}${colon}"${REDACTED}"` : all;
      },
    )
    // No meio da frase (`use api_key: …`), só valor com cara de segredo.
    .replace(
      /(?<![\w./-])([A-Za-z_][\w.-]*)(:[ \t]*)(["'`]?)([^\s,;(){}[\]<>"'`]+)/g,
      (all: string, name: string, colon: string, q: string, value: string) =>
        looksSecret(value) && redactValue(name, value) ? `${name}${colon}${q}${REDACTED}` : all,
    );
}

/** `Ctrl+K`, `Cmd+Shift+P`: atalho de teclado, não valor. */
const KEY_SHORTCUT = /^(?:(?:ctrl|cmd|alt|shift|meta|super|option)\+)+(?:[a-z0-9]|f\d{1,2}|enter|tab|esc|space|delete|backspace)[.!?]?$/i;

/** Seis caracteres ou mais, com dígito, caixa alternada ou símbolo; `$VAR` e `NOME_DE_VAR` são referência. */
const looksSecret = (value: string): boolean =>
  value.length >= 6 && !value.startsWith("$") && !/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+\.?$/.test(value) &&
  !KEY_SHORTCUT.test(value) && /\d|[a-z][A-Z]|[+=!@#%^&*]/.test(value);

/** Par nome/valor num objeto JSON ou YAML solto no meio de um texto. */
function redactInlinePairs(text: string, classify: Classify, matched: Set<string>): string {
  return text.replace(/\{[^{}]*\}/g, (all) => {
    let data: unknown;
    try {
      data = parse(all, { logLevel: "error" });
    } catch {
      return all;
    }
    if (data === null || typeof data !== "object" || !pairKind(Object.entries(data), classify)) return all;
    const redacted = JSON.stringify(redactData(data, classify, matched));
    return redacted === JSON.stringify(data) ? all : redacted;
  });
}

/** Credencial dentro de um texto: `NOME=valor`, `--flag valor`, cabeçalho, URL, prefixo conhecido. */
function redactString(text: string, classify: Classify, matched: Set<string>): string {
  const assignment = (all: string, lead: string, name: string, eq: string, value: string): string => {
    if (value.startsWith(REDACTED) || !isSecretScalar(classify(name), value, name)) return all;
    matched.add(name);
    return `${lead}${name}${eq}${REDACTED}`;
  };
  const rules = text
    .replace(/^([ \t]*(?:#[ \t]*)?(?:export[ \t]+)?)([A-Za-z_][\w.-]*)([ \t]*=[ \t]*)(.+)$/gm, assignment)
    .replace(/()([A-Za-z_][\w.-]*)(=)("[^"\n]*"|'[^'\n]*'|[^\s"';&]+)/g, assignment)
    // Valor pode começar com hífen; só outra flag bem formada (ou `--`) fica de fora.
    .replace(/((?<![\w-])--?)([A-Za-z][\w-]*)([ \t]+)("[^"\n]*"|'[^'\n]*'|(?!(?:--(?:[a-z][a-z0-9-]*)?|-[A-Za-z])(?:[=\s"';&|<>]|$))[^\s"';&|<>]+)/gm, assignment)
    .replace(
      /\b((?:proxy-)?authorization|(?:set-)?cookie|(?:x-[\w-]*?)?api-key|x-[\w-]*?(?:token|secret|key|auth))([ \t]*:[ \t]*)(?!["']?<redacted>)[^\n"']+/gi,
      (_, name, sep) => {
        matched.add(name);
        return `${name}${sep}${REDACTED}`;
      },
    )
    .replace(/\b(Bearer)[ \t]+[A-Za-z0-9._~+/=-]{8,}/g, (_, scheme) => {
      matched.add(scheme);
      return `${scheme} ${REDACTED}`;
    })
    .replace(/(:\/\/[^/\s:@]*:)(?!<redacted>)[^/\s@]+@/g, (_, lead) => {
      matched.add("url");
      return `${lead}${REDACTED}@`;
    })
    // Só o usuário costuma ser um token; `git@` e os esquemas de SSH ficam.
    .replace(/(?<![\w+.-])(?!(?:ssh|sftp|git\+ssh):)([a-z][\w+.-]*:\/\/)(?!git@|<redacted>)[^/\s:@?#"']+@/gi, (_, lead) => {
      matched.add("url");
      return `${lead}${REDACTED}@`;
    });
  const out = redactColonPairs(redactInlinePairs(rules, classify, matched), classify, matched);
  for (const provider of findSecrets(out)) matched.add(provider);
  const redacted = redactSecrets(out);
  assertNoStructuredSecret(redacted, classify);
  return redacted;
}

/** Texto que é, ele mesmo, YAML/JSON com segredo que as regras de texto não pegaram. */
function assertNoStructuredSecret(text: string, classify: Classify): void {
  if (!/[:[]/.test(text)) return;
  let data: unknown;
  try {
    data = parse(text, { logLevel: "error" });
  } catch {
    return; // prosa: valem só as regras de texto
  }
  if (data === null || typeof data !== "object") return;
  // Em prosa, "Use max_tokens: 100 quando pedirem" também parseia: nome com espaço não conta aqui.
  const strict: Classify = (key) => (/\s/.test(key) ? null : classify(key));
  if (JSON.stringify(redactData(data, strict, new Set())) !== JSON.stringify(data)) {
    throw unsafe("segredo em YAML ou JSON dentro de um texto");
  }
}

/** Chaves que dão o NOME de um par `{ name: X_TOKEN, value: … }`, e as do valor. */
const PAIR_NAME_KEYS = ["name", "key", "env", "var", "variable", "id"];
const PAIR_VALUE_KEYS = ["value", "val"];

/** Tipo de segredo do par nome/valor, pelo conteúdo da chave de nome. */
function pairKind(entries: ReadonlyArray<readonly [string, unknown]>, classify: Classify): KeyKind {
  for (const [key, value] of entries) {
    if (!PAIR_NAME_KEYS.includes(key.toLowerCase()) || typeof value !== "string") continue;
    const kind = classify(value);
    if (kind) return kind;
  }
  return null;
}

/** `--api-key` numa lista de argumentos: o tipo do segredo no item seguinte. */
function flagKind(item: unknown, classify: Classify): KeyKind {
  const flag = typeof item === "string" ? item.match(/^--?([A-Za-z][\w-]*)$/) : null;
  return flag ? classify(flag[1]) : null;
}

const isFlag = (item: unknown): boolean => typeof item === "string" && /^-(?:-(?:[a-z][a-z0-9-]*(?:=.*)?)?|[A-Za-z])$/.test(item);

/** Redige um valor já parseado (JSON, ou YAML dentro de texto). */
function redactData(value: unknown, classify: Classify, matched: Set<string>): unknown {
  if (typeof value === "string") return redactString(value, classify, matched);
  if (Array.isArray(value)) {
    return value.map((item, i) => {
      const kind = i > 0 ? flagKind(value[i - 1], classify) : null;
      if (kind === null || isFlag(item) || (typeof item !== "object" && !isSecretScalar(kind, item))) {
        return redactData(item, classify, matched);
      }
      matched.add(String(value[i - 1]));
      return REDACTED;
    });
  }
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value);
  const named = pairKind(entries, classify);
  return Object.fromEntries(
    entries.map(([key, v]) => {
      const kind = classify(key) ?? (PAIR_VALUE_KEYS.includes(key.toLowerCase()) ? named : null);
      const secret =
        v !== null && typeof v === "object"
          ? kind !== null && kind !== "weak" && Object.keys(v).length > 0
          : isSecretScalar(kind, v, key);
      if (!secret) return [key, redactData(v, classify, matched)];
      matched.add(key);
      return [key, REDACTED];
    }),
  );
}

function redactJson(text: string, classify: Classify): RedactionResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new UnsafeRedactionError("JSON ilegível — sem como redigir, recusando eco");
  }
  const matched = new Set<string>();
  const redacted = JSON.stringify(redactData(data, classify, matched), null, 2) + (text.endsWith("\n") ? "\n" : "");
  return { redacted, matchedKeys: [...matched] };
}

/** Redige um documento YAML já parseado, no lugar. */
function redactYamlDocument(doc: Document, classify: Classify, matched: Set<string>): void {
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

  const resolved = (node: unknown): unknown => (isAlias(node) ? node.resolve(doc) : node);
  const plain = (node: unknown): unknown => {
    const target = resolved(node);
    return isScalar(target) ? target.value : target;
  };
  const keyName = (pair: Pair): string => {
    const key = resolved(pair.key);
    if (!isScalar(key)) throw unsafe("chave que não é texto");
    return String(key.value);
  };
  const isSecretNode = (kind: KeyKind, node: unknown, name = ""): boolean => {
    if (kind === null) return false;
    // Nome curto (`auth: *x`) pode abrir seção: vale o que o alias aponta.
    const target = kind === "weak" ? resolved(node) : node;
    if (target === undefined || isAlias(target)) return true;
    if (isCollection(target)) return kind !== "weak" && target.items.length > 0;
    return isScalar(target) && isSecretScalar(kind, target.value, name);
  };
  const replace = (node: unknown): Scalar => {
    redactAliasTargets(node);
    const replacement = new Scalar(REDACTED);
    if (isScalar(node) || isCollection(node)) replacement.anchor = node.anchor;
    return replacement;
  };

  const walkPair = (pair: Pair, named: KeyKind): void => {
    const name = keyName(pair);
    const kind = classify(name) ?? (PAIR_VALUE_KEYS.includes(name.toLowerCase()) ? named : null);
    if (!isSecretNode(kind, pair.value, name)) return walk(pair.value);
    pair.value = replace(pair.value);
    matched.add(name);
  };

  const walk = (node: unknown): void => {
    if (isScalar(node)) {
      if (typeof node.value === "string") node.value = redactString(node.value, classify, matched);
      return;
    }
    if (!isCollection(node)) return;
    const items = node.items as unknown[];
    // O nome do par é lido antes: `key: X_TOKEN` é redigido ao ser visitado.
    const named = pairKind(
      items.filter(isPair).map((pair) => [keyName(pair), plain(pair.value)] as const),
      classify,
    );
    let previous: unknown = null;
    items.forEach((item, i) => {
      if (isPair(item)) return walkPair(item, named);
      const flag = previous;
      const kind = flagKind(flag, classify);
      previous = plain(item);
      if (!isSecretNode(kind, item) || isFlag(previous)) return walk(item);
      items[i] = replace(item);
      matched.add(String(flag));
    });
  };

  walk(doc.contents);
}

/** Comentário não entra na cópia: pode guardar uma chave antiga (#16564). */
function stripComments(doc: Document): void {
  doc.comment = null;
  doc.commentBefore = null;
  visit(doc, (_, node) => {
    if (isNode(node)) {
      node.comment = null;
      node.commentBefore = null;
    }
  });
}

/**
 * Redige valores sensíveis num texto de config, pela árvore (JSON ou YAML),
 * nunca linha a linha. O que não parseia ou não dá pra redigir LANÇA
 * `UnsafeRedactionError` — o eco nunca afirma estar redigido sem estar
 * (#6817, #16431). O YAML é sempre reserializado, sem comentários.
 */
export function redactConfigText(
  text: string,
  sensitiveKeys: readonly string[] = DEFAULT_SENSITIVE_CONFIG_KEYS,
  format: ConfigFormat = /^\s*[[{]/.test(text) ? "json" : "yaml",
): RedactionResult {
  const source = text.replace(/\r\n?/g, "\n");
  const classify = makeKeyClassifier(sensitiveKeys);
  const result = format === "json" ? redactJson(source, classify) : redactYaml(source, classify);
  // Última conferência, com os padrões do pre-push: chave, âncora, tag.
  if (findSecrets(result.redacted).length > 0) throw unsafe("sobrou valor com formato de credencial");
  return result;
}

function redactYaml(source: string, classify: Classify): RedactionResult {
  const matched = new Set<string>();
  try {
    const parsed = parseAllDocuments(source);
    const docs = Array.isArray(parsed) ? parsed : [];
    for (const doc of docs) {
      if (doc.errors.length > 0) throw new UnsafeRedactionError("YAML ilegível — sem como redigir, recusando eco");
      stripComments(doc);
      redactYamlDocument(doc, classify, matched);
    }
    const out = docs.map((doc) => doc.toString({ lineWidth: 0 })).join("");
    return { redacted: source.endsWith("\n") ? out : out.replace(/\n$/, ""), matchedKeys: [...matched] };
  } catch (e) {
    if (e instanceof UnsafeRedactionError) throw e;
    // a mensagem do parser cita trechos do arquivo: não repassar
    throw new UnsafeRedactionError("YAML que não dá pra redigir com segurança, recusando eco");
  }
}
