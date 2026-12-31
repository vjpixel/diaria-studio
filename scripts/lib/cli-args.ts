/**
 * cli-args.ts — parser de argumentos CLI compartilhado.
 * Substitui o pattern args[args.indexOf(flag)+1] que retorna args[0] quando flag ausente.
 */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { recordScriptUsage } from "./script-usage.ts";

export interface ParsedArgs {
  /** Flags booleanas presentes (ex: --force → flags.has("force")) */
  flags: Set<string>;
  /** Pares --key value (ex: --edition-dir foo → values["edition-dir"] = "foo") */
  values: Record<string, string>;
  /** Argumentos posicionais (sem --) */
  positional: string[];
}

/**
 * Parseia argv (process.argv.slice(2)) separando flags booleanas,
 * pares key-value e posicionais.
 *
 * Regra: `--key` seguido de valor que não começa com `--` → values["key"] = valor.
 * `--key` seguido de outro `--key` ou fim do array → flags.add("key").
 *
 * Suporta também a sintaxe `--key=valor` (#4272): quando o token contém `=`,
 * splita na PRIMEIRA ocorrência — `values["key"] = valor` mesmo que `valor`
 * comece com `--` ou contenha outros `=` (ex: `--key=a=b` → value `"a=b"`).
 * `--key=` (sem nada após o `=`) produz `values["key"] = ""` — é um valor
 * vazio explícito, não um `flags.add`. Antes desta mudança, um token
 * `--key=valor` produzia a chave garbled literal `"key=valor"` — nunca
 * reconhecida por nenhum caller (nem em `flags` nem em `values["key"]`) —
 * então suportar `=` é aditivo: não altera o comportamento de nenhum caller
 * existente, só passa a reconhecer uma sintaxe que antes caía fora do radar.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const flags = new Set<string>();
  const values: Record<string, string> = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const key = arg.slice(2, eqIdx);
      values[key] = arg.slice(eqIdx + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values[key] = next;
      i++;
    } else {
      flags.add(key);
    }
  }

  return { flags, values, positional };
}

/**
 * Atalho: retorna values[key] ?? "" (never returns args[0] quando key ausente).
 *
 * @deprecated (#4573) Colapsa "flag ausente" e "flag presente mas vazia/sem
 * valor" no mesmo sentinela `""` — 3 incidentes de produção já nasceram desse
 * colapso (#4476/#4496, #4542/#4564, #4568; ver issue #4573 pro histórico
 * completo). **Ainda legítimo** pra flag de TEXTO LIVRE onde `""` é um
 * "sem preferência" genuinamente aceitável (ex: `--label`, `--subject` com
 * fallback explícito). **Nunca** pra flag NUMÉRICA (`Number(getArg(...))`/
 * `parseInt(getArg(...))` sem proteção — barrado por `test/getarg-numeric-guard-4573.test.ts`)
 * nem pra flag OBRIGATÓRIA-quando-presente. Use `getIntArg` (numérica,
 * `undefined` quando ausente, lança em valor inválido) ou `getStringArg`
 * (texto obrigatório-quando-presente) nesses dois casos. Migração dos 118
 * call sites existentes é INCREMENTAL, sob demanda quando o arquivo for
 * tocado por outro motivo — não numa varredura única (decisão do editor,
 * #4573).
 */
export function getArg(argv: string[], key: string): string {
  return parseArgs(argv).values[key] ?? "";
}

/** Arquivo `arg-*` mais velho que isto é sobra de um uso anterior. */
const ARG_FILE_MAX_AGE_MS = 30 * 60 * 1000;

export class FileArgError extends Error {}

// Origem por ocorrência, fora dos tokens: `--key=-h` digitado diretamente
// continua inválido. Apenas o array devolvido por readFileArgs leva a origem.
// Consumidores com subcomando devem separá-lo ANTES de expandir: copiar ou
// fatiar o array perde a origem e mantém o guard conservador para valor direto.
const fileArgTokens = new WeakMap<readonly string[], ReadonlySet<number>>();

/** Conteúdo de um arquivo de argumento, sem BOM nem quebra final. */
function readArgFile(key: string, path: string): string {
  let value: string;
  let ageMs: number;
  try {
    value = readFileSync(path, "utf8");
    ageMs = Date.now() - statSync(path).mtimeMs;
  } catch (e) {
    throw new FileArgError(`--${key}-file: não consegui ler ${path} (${(e as NodeJS.ErrnoException).code ?? "erro"}).`);
  }
  value = value.replace(/^\uFEFF/, "").replace(/[\r\n]+$/, "");
  if (!value.trim()) throw new FileArgError(`--${key}-file: ${path} está vazio.`);
  if (basename(path).startsWith("arg-") && ageMs > ARG_FILE_MAX_AGE_MS) {
    throw new FileArgError(`--${key}-file: ${path} foi gravado há mais de 30 minutos; grave de novo.`);
  }
  return value;
}

/**
 * Como `expandFileArgs`, mas lança `FileArgError` em vez de sair. Com
 * `fallback`, arquivo que não serve vira o texto devolvido por ele.
 */
export function readFileArgs(
  argv: readonly string[],
  keys: readonly string[],
  fallback?: (key: string, path: string) => string,
): string[] {
  const out: string[] = [];
  const fileTokens = new Set<number>();
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([^=]+?)-file(?:=(.*))?$/);
    if (!m || !keys.includes(m[1])) {
      out.push(argv[i]);
      continue;
    }
    const [, key, inline] = m;
    let path: string | undefined = inline;
    if (path === undefined && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) path = argv[++i];
    const both = argv.some((a) => a === `--${key}` || a.startsWith(`--${key}=`));
    if (both && fallback) continue; // o valor direto vale
    let value: string;
    try {
      if (!path) throw new FileArgError(`--${key}-file exige o caminho de um arquivo.`);
      if (both) throw new FileArgError(`--${key} e --${key}-file juntos: passe só um.`);
      value = readArgFile(key, path);
    } catch (e) {
      if (!fallback || !(e instanceof FileArgError)) throw e;
      value = fallback(key, path || "não informado");
    }
    // Um hífen também confundiria consumidores de findUnknownFlags.
    fileTokens.add(out.length);
    if (value.startsWith("-")) out.push(`--${key}=${value}`);
    else out.push(`--${key}`, value);
  }
  fileArgTokens.set(out, fileTokens);
  return out;
}

/**
 * #16732: troca `--<key>-file <caminho>` por `--<key> <conteúdo do arquivo>`,
 * só para as chaves listadas. Texto de terceiro (título, URL, assunto) entra
 * por arquivo gravado com Write, sem passar pelo shell. Arquivo que não serve é
 * erro de uso: mensagem no stderr e exit 2.
 */
export function expandFileArgs(argv: readonly string[], keys: readonly string[]): string[] {
  try {
    return readFileArgs(argv, keys);
  } catch (e) {
    if (!(e instanceof FileArgError)) throw e;
    console.error(e.message);
    process.exit(2);
  }
}

/** Atalho: retorna true se --flag está presente. */
export function hasFlag(argv: string[], flag: string): boolean {
  return parseArgs(argv).flags.has(flag);
}

/** #17747: scripts cujo ensaio tem outro nome; a recusa cita o nome. */
export const REHEARSAL_HINTS: Record<string, string> = {
  "clarice-envio-run.ts": "--plan-only",
  "run-merge-train.ts": "scripts/plan-merge-train.ts (só mostra o plano)",
  "build-conteudo-autentico-jsonld.ts": "--check",
  "build-cursos-page.ts": "--check",
  "build-entity-page.ts": "--check",
  "build-hub-divulgacao-box.ts": "--check",
  "build-hub-page.ts": "--check",
  "build-livros-page.ts": "--check",
  "check-coordinator-territory.ts": "--check",
  "generate-arquivo-titles.ts": "--check",
  "list-invariants.ts": "--check",
  "reconcile-overnight-report.ts": "--check",
  "reconcile-site-sitemap.ts": "--check",
  "refresh-destaque-sources.ts": "--check",
  "resolve-review-threads.ts": "--check",
  "setup-data-permission.ts": "--check",
  "sync-coverage-line.ts": "--check",
  "voto-tema-marcar-revisado.ts": "--check",
  "weekly-feed-post-review.ts": "--check",
  "meta-publicos-remove-cancelados.ts": "rodar sem --write (o padrão só lê; --write é o que remove)",
  "stage4-cascade-status.ts": "--status (--start, --mark, --clear e --apply-badge é que gravam)",
  "extract-hub-facts.ts": "rodar sem --out (só imprime)",
  "fetch-source-text.ts": "rodar sem --out (só imprime)",
  "send-edition-report.ts": "rodar sem --out (só imprime o HTML)",
};

/**
 * #17292: recusa `--dry-run` num script que a ignoraria e escreveria de verdade.
 * Sem `effectFlags`, o script não lê a flag e qualquer `--dry-run`
 * (ou `--dry-run=…`) é recusada; quem tem modo sem efeito entra em
 * `REHEARSAL_HINTS`, para a mensagem apontar qual. Com `effectFlags`, o ensaio é o default e só a
 * combinação com uma dessas flags de escrita é recusada. Imprime o motivo e
 * devolve `true`; o caller sai com exit != 0 antes de credencial ou API.
 */
export function refuseDryRun(
  argv: readonly string[],
  script: string,
  effectFlags?: readonly string[],
  err: (s: string) => void = (s) => console.error(s),
): boolean {
  const has = (flag: string) => argv.some((a) => a === `--${flag}` || a.startsWith(`--${flag}=`));
  if (!has("dry-run")) return false;
  if (effectFlags === undefined) {
    const rehearsal = REHEARSAL_HINTS[script];
    err(`[${script}] --dry-run recusado: este script ${rehearsal ? `não aceita essa flag, o ensaio é ${rehearsal}` : "não aceita essa flag (o cabeçalho do script diz se há como rodar sem efeito)"}. Nada foi feito (#17292).`);
    return true;
  }
  const effect = effectFlags.find(has);
  if (effect === undefined) return false;
  err(`[${script}] --dry-run recusado junto de --${effect}: o script escreveria de verdade. Passe só uma das duas. Nada foi feito (#17292).`);
  return true;
}

/**
 * #17821: `refuseDryRun` para o topo do módulo, logo depois dos imports: quando
 * `importMetaUrl` é o entrypoint, sai 2 antes de qualquer efeito; importado,
 * não faz nada. `beforeSeparator`: em wrapper, o que vem depois de `--` é do
 * comando filho e não é conferido.
 */
export function refuseDryRunEntrypoint(importMetaUrl: string, script: string, opts: { beforeSeparator?: boolean } = {}): void {
  if (!isEntrypoint(importMetaUrl)) return;
  let argv = process.argv.slice(2);
  if (opts.beforeSeparator && argv.includes("--")) argv = argv.slice(0, argv.indexOf("--"));
  if (refuseDryRun(argv, script)) process.exit(2);
}

/**
 * #17300: para script COM ensaio. `--dry-run=1` e `--dry-run valor` vão para
 * `values`, não para `flags`, e `hasFlag` responde false: o script escreveria de
 * verdade. Recusa as duas formas em vez de adivinhar o que o valor quis dizer
 * (`--dry-run=false`, ou o caminho da edição engolido como valor).
 */
export function refuseDryRunValue(
  argv: readonly string[],
  script: string,
  err: (s: string) => void = (s) => console.error(s),
): boolean {
  if (parseArgs([...argv]).values["dry-run"] === undefined && !argv.some((a) => a.startsWith("--dry-run="))) return false;
  err(`[${script}] --dry-run recusado com valor: passe só --dry-run, depois dos argumentos posicionais. Nada foi feito (#17300).`);
  return true;
}

/**
 * Retorna os tokens do argv que parecem flag (começam com `-`) mas não estão na
 * lista `known` (nomes SEM os hífens, ex: `["task", "verify"]`). Aceita
 * `--nome` e `--nome=valor`; `-h` só se `"h"` estiver em `known`. Serve pra
 * scripts com efeito colateral real (armar timers) recusarem typo de flag em
 * vez de cair em silêncio no default (#11058). Tokens que não começam com `-`
 * (valores de `--flag valor`) são ignorados.
 */
export function findUnknownFlags(argv: string[], known: readonly string[]): string[] {
  const knownSet = new Set(known);
  const unknown: string[] = [];
  for (const a of argv) {
    if (!a.startsWith("-") || a === "-" || a === "--") continue;
    const name = a.replace(/^-{1,2}/, "").split("=")[0];
    if (!knownSet.has(name)) unknown.push(a);
  }
  return unknown;
}

/**
 * Contrato de linha de comando de um script com efeito real (alarme que manda
 * e-mail ou abre/fecha issue), validado por `resolveCliAction` ANTES de
 * qualquer I/O (#12503, generaliza o `resolveMetricsHealthCliAction` da #12476).
 * Nomes SEM os hífens. `help`/`h` entram sozinhos — não listar.
 */
export interface CliSpec {
  /** Caminho do script, só pro texto de uso (ex: `scripts/tmp-disk-alarm.ts`). */
  script: string;
  /** Flags sem valor (ex: `dry-run`, `json`). */
  booleans?: readonly string[];
  /** Flags que exigem valor (`--flag valor` ou `--flag=valor`). */
  values?: readonly string[];
  /** Subconjunto de `values` que precisa ser número finito e ≥ 0. */
  numeric?: readonly string[];
  /** Texto de uso próprio; sem ele, `formatCliUsage` monta um a partir das listas. */
  usage?: string;
  /**
   * Exit code do argv inválido em `applyCliAction` (default 1, #12503). Os
   * entrypoints da Stack usam 2, o código de "guard, nada rodou" deles (#15395).
   */
  errorExit?: 1 | 2;
  /**
   * Aceita UM argumento posicional que passe no teste (ex.: YYMM legado). Sem
   * ele, qualquer posicional é recusado.
   */
  positional?: (value: string) => boolean;
}

export type CliAction =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "run" };

/** Texto de uso do `--help` (e do erro de argv) de um `CliSpec`. */
export function formatCliUsage(spec: CliSpec): string {
  if (spec.usage) return spec.usage;
  const parts = [
    ...(spec.booleans ?? []).map((b) => `[--${b}]`),
    ...(spec.values ?? []).map((v) => `[--${v} <valor>]`),
    "[--help | -h]",
  ];
  const lines = [`uso: npx tsx ${spec.script} ${parts.join(" ")}`];
  if ((spec.booleans ?? []).includes("dry-run")) {
    lines.push("", "Sem --dry-run roda o modo REAL (e-mail e/ou issues do alarme).");
  }
  lines.push(
    `Flag desconhecida, argumento solto ou flag sem o valor esperado sai ${spec.errorExit ?? 1} sem rodar nada (#12503).`,
  );
  return lines.join("\n");
}

/**
 * #12503 — decide, antes de qualquer I/O, se o argv autoriza rodar. Sem isto,
 * `--help` ou um typo (`--dryrun`) era ignorado em silêncio e o script caía no
 * modo REAL (e-mail ao editor + issues do alarme). Regras (as da #12476):
 *   - flag desconhecida → `error` (vence o help: `--bogus --help` recusa);
 *   - `--` sozinho → `error`, mesmo com `--help` (#17343);
 *   - `--help`/`-h` → `help` (imprimir uso, sair 0);
 *   - argumento posicional solto → `error`;
 *   - flag booleana com valor → `error` (`--dry-run foo` faria `parseArgs`
 *     engolir `foo` como valor e `hasFlag("dry-run")` virar false = modo real);
 *   - flag de valor sem valor, com valor vazio, ou com valor que parece flag
 *     (`--to -h`) → `error`, exceto texto vindo de `readFileArgs` (#16834);
 *     em `numeric`, valor não-numérico ou negativo → `error` mesmo via arquivo;
 *   - resto → `run`.
 * `argv` é `process.argv.slice(2)` — nunca o `process.argv` inteiro (o caminho
 * do node e do script viram posicionais).
 * @pure
 */
export function resolveCliAction(argv: readonly string[], spec: CliSpec): CliAction {
  const list = [...argv];
  const booleans = [...(spec.booleans ?? []), "help", "h"];
  const values = spec.values ?? [];
  const numeric = new Set(spec.numeric ?? []);

  // Tokens consumidos como VALOR de uma flag de valor (`--flag valor`, mesma
  // regra de `parseArgs`: o próximo token que não começa com `--`) não são
  // flags. Sem isto, `--limiar -5` saía "flag desconhecida: -5" e `--to -h`
  // virava help (#12502).
  const valueSet = new Set<string>(values);
  const flagTokens: string[] = [];
  const valueTokenIndexes = new Map<string, number>();
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    flagTokens.push(a);
    if (a.startsWith("--")) valueTokenIndexes.set(a.slice(2).split("=")[0], i);
    if (a.startsWith("--") && !a.includes("=") && valueSet.has(a.slice(2))) {
      const next = list[i + 1];
      if (next !== undefined && !next.startsWith("--")) i++;
    }
  }

  const unknown = findUnknownFlags(flagTokens, [...booleans, ...values]);
  if (unknown.length > 0) {
    return { kind: "error", message: `flag(s) desconhecida(s): ${unknown.join(", ")}` };
  }
  // #17343: `parseArgs` lê o `--` como flag de nome vazio e guarda o token
  // seguinte como valor dela, que ninguém confere.
  if (flagTokens.includes("--")) {
    return { kind: "error", message: "argumento(s) inesperado(s): --" };
  }
  // #17809: `--h` era aceito como booleano e o script rodava de verdade.
  if (["-h", "--h", "--help"].some((h) => flagTokens.includes(h))) return { kind: "help" };

  const parsed = parseArgs(list);
  const extra = [...parsed.positional];
  const accepted = spec.positional ? extra.findIndex(spec.positional) : -1;
  if (accepted !== -1) extra.splice(accepted, 1);
  if (extra.length > 0) {
    return { kind: "error", message: `argumento(s) inesperado(s): ${extra.join(", ")}` };
  }
  for (const flag of booleans) {
    if (flag in parsed.values) {
      return { kind: "error", message: `--${flag} não aceita valor (recebido "${parsed.values[flag]}")` };
    }
  }
  for (const flag of values) {
    const value = parsed.values[flag];
    if (parsed.flags.has(flag) || value === "") {
      return { kind: "error", message: `--${flag} exige um valor` };
    }
    if (value === undefined) continue;
    if (numeric.has(flag)) {
      const n = Number(value);
      if (value.trim() === "" || !Number.isFinite(n) || n < 0) {
        return { kind: "error", message: `--${flag} deve ser um número não-negativo (recebido "${value}")` };
      }
    } else if (value.startsWith("-") && !fileArgTokens.get(argv)?.has(valueTokenIndexes.get(flag)!)) {
      return { kind: "error", message: `--${flag} exige um valor (recebido "${value}", que parece uma flag)` };
    }
  }
  return { kind: "run" };
}

/**
 * Lado de efeito de `resolveCliAction`, pro topo do `main()` de um alarme:
 * `help` imprime o uso e devolve 0; `error` imprime a mensagem + uso em stderr
 * e devolve `spec.errorExit` (default 1); `run` devolve `null` (seguir). Não chama `process.exit` — o
 * caller decide (`return code` ou `process.exitCode = code; return`).
 */
export function applyCliAction(
  argv: readonly string[],
  spec: CliSpec,
  io: { out: (s: string) => void; err: (s: string) => void } = {
    out: (s) => console.log(s),
    err: (s) => console.error(s),
  },
): 0 | 1 | 2 | null {
  const action = resolveCliAction(argv, spec);
  if (action.kind === "run") return null;
  const usage = formatCliUsage(spec);
  if (action.kind === "help") {
    io.out(usage);
    return 0;
  }
  io.err(`[${spec.script}] ${action.message}`);
  io.err(usage);
  return spec.errorExit ?? 1;
}

/**
 * Atalho tipado — retorna `--key` como inteiro, ou `undefined` quando a flag
 * está genuinamente AUSENTE. Diferente de `getArg` (que colapsa
 * ausente/inválido/zero no mesmo sentinela `""`, por design — ver docstring
 * acima), `getIntArg` LANÇA quando a flag foi passada mas o valor não é um
 * inteiro válido, em vez de degradar silenciosamente pra um default (#4497).
 *
 * Motivação (achado ao vivo #4476/#4496, 260802): `verify-pending-emails-mv.ts`
 * tinha `getArg(...) !== undefined` (sempre true, `getArg` nunca retorna
 * undefined) seguido de `Number("") === 0` — uma rodada real que devia
 * processar 625 e-mails processou 0, sem erro. O fix local virou
 * `parseLimitArg` naquele arquivo; `getIntArg` generaliza o mesmo padrão
 * (já validado em produção) pra qualquer flag numérica em qualquer script.
 *
 * Regras — usa `parseArgs` (não `getArg`) internamente, porque só `parseArgs`
 * distingue "ausente" (`undefined`) de "presente com valor inválido/vazio":
 *   - flag ausente → `undefined` (caller decide o default).
 *   - `--key` sem valor (fim do argv, ou seguido de outra `--flag`) → lança.
 *   - `--key=` ou `--key ""` (valor vazio explícito, sintaxe `=` do #4272) → lança.
 *   - valor não-inteiro (`--key abc`) → lança.
 *   - valor inteiro abaixo de `opts.min` (default 0 — não-negativo) → lança.
 *
 * @param opts.min valor mínimo aceito, inclusive. Default 0. Passe um `min`
 *   maior (ex: 1) pra flags que não fazem sentido como zero (ex: tamanho de
 *   lote, top-N).
 */
/**
 * Irmão de `getIntArg` pra flags de TEXTO cujo valor é obrigatório quando a
 * flag aparece (#4542). Mesma motivação e mesmas regras — `getArg` colapsa
 * "ausente" e "presente mas quebrada" no mesmo `""`, e um caller que trate
 * `""` como "não pediu" degrada em silêncio exatamente no erro de digitação
 * mais provável.
 *
 * Achado que motivou este helper (review do PR #4564): `--hold` lido via
 * `getArg` transformava `--hold` (sem valor), `--hold --dry-run` e `--hold=`
 * em "nenhuma reserva pedida" — o script saía 0 e gravava o segmento inteiro
 * que o operador tinha acabado de pedir pra segurar, sem nada no stdout, no
 * stderr ou no resumo JSON denunciando que a reserva foi descartada.
 *
 * Regras:
 *   - flag ausente → `undefined` (caller decide o default).
 *   - `--key` sem valor (fim do argv, ou seguido de outra `--flag`) → lança.
 *   - `--key=` ou `--key ""` (valor vazio explícito) → lança.
 *   - `--key` REPETIDA → lança. `parseArgs` guarda um valor por chave (último
 *     vence), então `--hold a --hold b` descartaria `a` em silêncio. Rejeitar
 *     é melhor que acumular aqui: acumular mudaria a semântica de toda flag
 *     que já usa `parseArgs`, e a sintaxe sancionada pra múltiplos valores é
 *     a lista por vírgula (`--key a,b`).
 *
 * @param opts.example valor de exemplo usado nas mensagens de erro.
 */
export function getStringArg(
  argv: string[],
  key: string,
  opts: { example?: string } = {},
): string | undefined {
  const exemplo = opts.example ?? "valor";
  const ocorrencias = argv.filter((a) => a === `--${key}` || a.startsWith(`--${key}=`)).length;
  if (ocorrencias > 1) {
    throw new Error(
      `--${key} foi passada ${ocorrencias}× — só o último valor valeria e os anteriores seriam ` +
        `descartados em silêncio. Passe uma lista separada por vírgula (ex: "--${key} ${exemplo}").`,
    );
  }
  const parsed = parseArgs(argv);
  if (parsed.flags.has(key)) {
    throw new Error(`--${key} foi passado sem valor (ex: "--${key} ${exemplo}") — omita a flag pra não usá-la.`);
  }
  const raw = parsed.values[key];
  if (raw === undefined) return undefined;
  if (raw.trim() === "") {
    throw new Error(
      `--${key} foi passado com valor vazio (ex: "--${key}=" ou "--${key} ''") — omita a flag pra não usá-la, ou passe um valor válido.`,
    );
  }
  return raw;
}

export function getIntArg(
  argv: string[],
  key: string,
  opts: { min?: number; max?: number; maxContext?: string } = {},
): number | undefined {
  const min = opts.min ?? 0;
  const max = opts.max;
  const parsed = parseArgs(argv);
  if (parsed.flags.has(key)) {
    throw new Error(`--${key} foi passado sem valor (ex: "--${key} 50") — omita a flag pra usar o default.`);
  }
  const raw = parsed.values[key];
  if (raw === undefined) return undefined;
  if (raw.trim() === "") {
    throw new Error(
      `--${key} foi passado com valor vazio (ex: "--${key}=" ou "--${key} ''") — omita a flag pra usar o default, ou passe um inteiro válido.`,
    );
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(
      `--${key} deve ser um inteiro ${min === 0 ? "não-negativo" : `≥ ${min}`}, recebido "${raw}".`,
    );
  }
  if (max !== undefined && value > max) {
    // #6850: mensagem base sempre genérica — o helper é usado por vários
    // chamadores, não só o que passa slot (#6748). Contexto
    // específico (ex: "slot N é o último válido, #6748") entra via
    // `opts.maxContext`, nunca hardcoded aqui — um chamador futuro que use
    // `max` pra outra coisa (--limit, --max-add, --batch-size) não deve ver
    // vocabulário de "slot" que não tem relação com o argumento dele.
    const context = opts.maxContext ? ` (${opts.maxContext})` : "";
    throw new Error(`--${key} deve ser ≤ ${max}${context}, recebido "${raw}".`);
  }
  return value;
}

/**
 * Variante "flat" — retorna Record<string, string> direto (sem separar
 * flags/values/positional). Regra: `--key` seguido de um elemento que NÃO
 * começa com `--` consome esse elemento como valor; `--key` no fim do array,
 * ou seguido de outro `--flag`, é ignorado (não vira flag booleana nem
 * engole a flag seguinte).
 *
 * #14304: até aqui o próximo elemento era consumido mesmo começando com
 * `--`. Os chamadores que leem flags booleanas à parte
 * (`process.argv.includes("--force")`) perdiam a flag de valor que viesse
 * logo depois: `--force --sd-prompt-text "x"` fazia `out.force =
 * "--sd-prompt-text"` e o texto virava token solto (eia-compose), e
 * `--dry-run --platform linkedin` deixava `platform` sem valor, ou seja
 * "all" (delete-test-schedules). Mesma classe do #5995.
 *
 * Flag de valor passada sem valor (`--platform --dry-run`) agora some do
 * resultado em vez de receber "--dry-run": quem precisa recusar esse caso
 * usa `assertSimpleArgValues`.
 *
 * #2834: era duplicada byte-a-byte (a menos de nome de variável local) em
 * 21 scripts. Para flags booleanas use `hasFlag`/`argv.includes`, ou o
 * `parseArgs`, que separa flags de values.
 */
export function parseArgsSimple(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && a.includes("=")) {
      out[a.slice(2, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
    } else if (a.startsWith("--") && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      out[a.slice(2)] = argv[i + 1];
      i++;
    }
  }
  return out;
}

/**
 * #14304: recusa uma flag de valor que apareceu em `argv` sem valor (no fim
 * do array ou seguida de outra `--flag`), caso que `parseArgsSimple` descarta
 * do resultado. Sem isso `--platform --dry-run` cairia no default ("all") em
 * silêncio. Só a forma `--key` separada pode ficar sem valor.
 */
export function assertSimpleArgValues(
  argv: string[],
  parsed: Record<string, string>,
  keys: readonly string[],
): void {
  for (const key of keys) {
    if (argv.includes(`--${key}`) && parsed[key] === undefined) {
      throw new Error(`--${key} foi passado sem valor (ex: "--${key} <valor>").`);
    }
  }
}

/**
 * Variante "flag-as-true" — retorna Record<string, string> onde `--key value`
 * vira values["key"] = valor, e `--key` sem valor seguinte (ou seguido de
 * outro `--flag`) vira values["key"] = "true" (string, não boolean).
 *
 * #2834: era duplicada byte-a-byte em analyze-h4.ts, analyze-scorer-impact.ts,
 * assemble-scored.ts e split-articles-for-scoring.ts.
 */
export function parseArgsWithTrueDefault(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const eq = argv[i].indexOf("=");
      if (eq !== -1) {
        out[argv[i].slice(2, eq)] = argv[i].slice(eq + 1);
        continue;
      }
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      out[key] = val;
    }
  }
  return out;
}

/**
 * Detecta se o módulo atual foi invocado diretamente via CLI (não importado
 * por outro módulo/teste). Uso: `if (isMainModule(import.meta.url)) { main(); }`.
 *
 * #2834: consolida 4 variantes de CLI-guard catalogadas no codebase (~226
 * scripts):
 *   (a) comparação manual de string `file://` com replace de backslash — a
 *       maioria, escrita antes de `fileURLToPath`/`pathToFileURL` serem o
 *       padrão adotado no repo;
 *   (b) `process.argv[1] === fileURLToPath(import.meta.url)`;
 *   (c) `import.meta.url === pathToFileURL(process.argv[1]).href`;
 *   (d) `/\/scripts\/nome-do-arquivo\.ts$/.test(argv1)` — regex de sufixo,
 *       mais permissiva que as outras 3 (casa por final de caminho, não por
 *       igualdade exata).
 * Todas resolvem pro mesmo objetivo prático e são equivalentes sob as formas
 * de invocação usadas neste repo (tsx direto, path absoluto ou relativo, de
 * qualquer cwd) — Node absolutiza `process.argv[1]` do script de entrada de
 * forma consistente com `import.meta.url` em todos os casos verificados
 * (incl. Windows), exceto quando o caminho passa por symlink/junction
 * (#15026, tratado pelo fallback com `realpathSync` abaixo). A variante (d) nunca precisou da leniência extra na
 * prática: sob essas formas de invocação a comparação estrita já é sempre
 * verdadeira quando o sufixo bateria.
 *
 * #16535: quando verdadeira, registra o uso do script (`script-usage.ts`,
 * nunca lança nem escreve na saída).
 */
export function isMainModule(importMetaUrl: string): boolean {
  const main = isEntrypoint(importMetaUrl);
  if (main) recordScriptUsage(importMetaUrl);
  return main;
}

export function isEntrypoint(importMetaUrl: string): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const modulePath = fileURLToPath(importMetaUrl);
  if (modulePath === argv1) return true;
  // #15026: o Node resolve symlinks/junctions do script de entrada ao montar
  // `import.meta.url` (sem `--preserve-symlinks-main`), mas `process.argv[1]`
  // fica com o caminho digitado. Rodado por um caminho que passa por junction
  // (Windows) ou symlink, a comparação estrita dava falso e o script saía 0
  // sem fazer nada. Fallback: comparar os dois caminhos já resolvidos. Só
  // roda quando a estrita falha; caminho inexistente (argv1 de REPL/teste
  // sintético) cai no catch e segue falso.
  try {
    return realpathSync(argv1) === realpathSync(modulePath);
  } catch {
    return false;
  }
}
