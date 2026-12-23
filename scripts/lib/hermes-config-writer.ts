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

/**
 * Chave sensível com valor MULTI-LINHA (block scalar `|`/`>`, aspas ou coleção
 * aberta, continuação indentada, item de lista composto): a redação line-based
 * deixaria o valor nas linhas seguintes enquanto `matchedKeys` reportaria
 * sucesso. Fail loud é a única opção segura sem um parser YAML.
 */
export class UnsafeMultilineSecretError extends UnsafeRedactionError {
  constructor(
    readonly key: string,
    readonly lineNumber: number,
  ) {
    super(`não é seguro redigir valor multi-linha da chave "${key}" (linha ${lineNumber}) — recusando eco`);
    this.name = "UnsafeMultilineSecretError";
  }
}

export type ConfigFormat = "yaml" | "json";

/** Formato pelo nome do arquivo; `null` = desconhecido, sem cópia (#16431). */
export function configFormatFromPath(path: string): ConfigFormat | null {
  if (/\.ya?ml$/i.test(path)) return "yaml";
  if (/\.json$/i.test(path)) return "json";
  return null;
}

/** Indicador de block/folded scalar YAML: `|`, `>`, com chomping/indentação e comentário. */
const BLOCK_SCALAR_INDICATOR = /^[|>][+-]?\d*[+-]?(\s+#.*)?$/;

/** `prefixo` (indentação e `- ` de lista), aspas, chave, resto. */
const YAML_KEY_LINE = /^(\s*(?:-\s+)*)(["']?)([A-Za-z0-9_.-]+)\2\s*:(.*)$/;

const YAML_SEQUENCE_ITEM = /^(\s*)-(\s+|$)(.*)$/;

function isNoise(line: string): boolean {
  const t = line.trim();
  return t.length === 0 || t.startsWith("#");
}

function leadingWhitespace(line: string): string {
  return /^(\s*)/.exec(line)?.[1] ?? "";
}

/** Índice da próxima linha com conteúdo depois de `fromIndex`, ou -1. */
function nextContentLine(lines: readonly string[], fromIndex: number): number {
  for (let i = fromIndex + 1; i < lines.length; i++) {
    if (!isNoise(lines[i])) return i;
  }
  return -1;
}

function makeKeyMatcher(sensitiveKeys: readonly string[]) {
  const exact = new Map(sensitiveKeys.map((k) => [k.toLowerCase(), k]));
  return {
    /** Nome a reportar quando o valor da chave é sempre segredo; `null` se não é. */
    scalar(key: string): string | null {
      const lower = key.toLowerCase();
      return exact.get(lower) ?? (SENSITIVE_KEY_SUFFIXES.some((s) => lower.endsWith(s)) ? key : null);
    },
    /** Plural (`api_keys`, `tokens`): só coleção é segredo (`max_tokens: 100` não). */
    collection(key: string): string | null {
      return SENSITIVE_KEY_SUFFIXES.some((s) => key.toLowerCase().endsWith(`${s}s`)) ? key : null;
    },
  };
}

type KeyMatcher = ReturnType<typeof makeKeyMatcher>;

function redactJson(text: string, match: KeyMatcher): RedactionResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new UnsafeRedactionError("JSON ilegível — sem como redigir, recusando eco");
  }
  const matched = new Set<string>();
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => {
        const name =
          match.scalar(key) ?? (v !== null && typeof v === "object" ? match.collection(key) : null);
        if (name === null || v === null || v === "" || typeof v === "boolean") return [key, walk(v)];
        matched.add(name);
        return [key, "<redacted>"];
      }),
    );
  };
  const redacted = JSON.stringify(walk(data), null, 2) + (text.endsWith("\n") ? "\n" : "");
  return { redacted, matchedKeys: [...matched] };
}

/** Redige os itens escalares da lista que começa em `start` (sob `key`). */
function redactSequence(lines: string[], start: number, keyIndent: number, key: string): void {
  const itemIndent = leadingWhitespace(lines[start]).length;
  for (let i = start; i !== -1; i = nextContentLine(lines, i)) {
    const indent = leadingWhitespace(lines[i]).length;
    const item = YAML_SEQUENCE_ITEM.exec(lines[i]);
    if (indent < itemIndent || (indent === itemIndent && !item && indent <= keyIndent)) return;
    const value = item?.[3].trim() ?? "";
    // item composto (mapa, sublista, bloco) ou continuação: não dá pra redigir por linha
    if (!item || indent !== itemIndent || value === "" || /^(-\s|[|>{[])/.test(value) || YAML_KEY_LINE.test(value)) {
      throw new UnsafeMultilineSecretError(key, i + 1);
    }
    lines[i] = `${item[1]}- <redacted>`;
  }
}

/** Valor escalar que não termina na própria linha (aspas ou coleção aberta). */
function isUnterminated(value: string): boolean {
  const open = value[0];
  if (open === '"' || open === "'") {
    return !new RegExp(`^${open}(?:\\\\.|[^${open}\\\\]|'')*${open}(\\s+#.*)?$`).test(value);
  }
  if (open === "{" || open === "[") return !/[}\]](\s+#.*)?$/.test(value);
  return false;
}

/**
 * Redige valores de chaves sensíveis num texto de config. JSON é parseado; YAML
 * é line-based (o repo não tem parser YAML como dependência). Formato que não
 * dá pra redigir com segurança LANÇA `UnsafeRedactionError` — o eco nunca
 * afirma estar redigido sem estar (#6817, #16431):
 *
 *   - block/folded scalar, aspas/coleção aberta ou continuação indentada;
 *   - item de lista composto sob chave sensível;
 *   - chave sensível dentro de mapa inline (`{api_key: x}`).
 *
 * Sub-chave sob chave sensível SEM valor na linha (`token:` seguido de
 * `  value: abc`) passa intacta: só é redigida se o NOME dela for sensível.
 */
export function redactConfigText(
  text: string,
  sensitiveKeys: readonly string[] = DEFAULT_SENSITIVE_CONFIG_KEYS,
  format: ConfigFormat = /^\s*[[{]/.test(text) ? "json" : "yaml",
): RedactionResult {
  const match = makeKeyMatcher(sensitiveKeys);
  if (format === "json") return redactJson(text, match);

  const matched = new Set<string>();
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (isNoise(line)) continue;

    // mapa inline: as chaves de dentro não passam pela regra por linha
    const flow = /(?:^\s*(?:-\s+)+|:\s+)(?:[&!]\S*\s+)*([[{].*)$/.exec(line)?.[1];
    for (const inner of flow?.matchAll(/[{,[]\s*["']?([A-Za-z0-9_.-]+)["']?\s*:/g) ?? []) {
      const name = match.scalar(inner[1]);
      if (name !== null) throw new UnsafeMultilineSecretError(name, idx + 1);
    }

    const m = YAML_KEY_LINE.exec(line);
    if (!m) continue;
    const [, prefix, quote, key, rest] = m;
    const scalarName = match.scalar(key);
    const name = scalarName ?? match.collection(key);
    if (name === null) continue;
    // âncora, tag e comentário não são o valor
    const value = rest.trim().replace(/^(?:[&!]\S*(?:\s+|$))+/, "").replace(/^#.*$/, "");
    const next = nextContentLine(lines, idx);
    const nextIndent = next === -1 ? -1 : leadingWhitespace(lines[next]).length;

    if (value === "") {
      if (next === -1) continue;
      if (YAML_SEQUENCE_ITEM.test(lines[next]) && nextIndent >= prefix.length) {
        // plural com itens compostos (`keys:` de mapas): as chaves de cada item se redigem por si
        if (scalarName === null && YAML_KEY_LINE.test(lines[next])) continue;
        redactSequence(lines, next, prefix.length, name);
        matched.add(name);
      } else if (nextIndent > prefix.length && !YAML_KEY_LINE.test(lines[next])) {
        throw new UnsafeMultilineSecretError(name, idx + 1);
      }
      continue;
    }

    if (scalarName === null && !/^[[{|>]/.test(value)) continue; // plural com escalar
    if (BLOCK_SCALAR_INDICATOR.test(value) || isUnterminated(value) || nextIndent > prefix.length) {
      throw new UnsafeMultilineSecretError(name, idx + 1);
    }
    matched.add(name);
    lines[idx] = `${prefix}${quote}${key}${quote}: <redacted>`;
  }
  return { redacted: lines.join("\n"), matchedKeys: [...matched] };
}
