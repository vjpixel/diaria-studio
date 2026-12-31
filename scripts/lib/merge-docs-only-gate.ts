/**
 * merge-docs-only-gate.ts (#18017)
 *
 * Decide se uma PR que só mexe em docs ou comentários pode mergear SEM repetir
 * a CI quando a `master` andou desde a base validada (decisão do editor,
 * 31/12/2026). Lógica sem `git`/`gh`: o I/O fica em
 * `scripts/check-merge-without-ci-rerun.ts`.
 *
 * Risco aceito pelo editor: um teste que lê docs (ou o texto-fonte, comentários
 * incluídos) pode quebrar na `master`, porque a combinação nunca rodou junta.
 *
 * Dispensa só a repetição da CI. Threads de review, PR retida, claims, merge
 * lock e `--match-head-commit` seguem valendo.
 *
 * Fail-closed: o que não se prova não dispensa.
 *
 * **O que conta como doc** (lista fechada, `isDocPath`): `docs/**\/*.md` e o
 * `README.md` da raiz. Fora, por serem prompt ou regra executada: `.claude/**`,
 * `context/**` e qualquer `SKILL.md`, `CLAUDE.md` ou `AGENTS.md`.
 *
 * **Código só-comentário**: `.ts .mts .cts .js .mjs .cjs` modificado (nunca
 * criado, apagado ou com modo trocado), fora de `.claude/` e `context/`, cujas
 * duas versões têm a mesma sequência de tokens (scanner do TypeScript, com
 * strings, templates e regex delimitados pela AST) e as mesmas quebras de linha
 * entre tokens (ASI). Espaço dentro da linha e linha em branco não contam.
 * Qualquer mudança a partir de um comentário com diretiva ou marcador, até o
 * token seguinte, recusa.
 */
import * as ts from "typescript/ast";
import { createScanner } from "typescript/ast/scanner";
import { parseSource } from "./ts-ast.ts";

/** Entrada de `git diff --raw --no-renames`: renomeação chega como `D` + `A`. */
export interface DiffEntry {
  path: string;
  status: string;
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
}

export type Proof = { ok: true; kind: "doc" | "comment-only" } | { ok: false; reason: string };

const PROMPT_DIRS = [".claude/", "context/"];
const PROMPT_BASENAMES = new Set(["skill.md", "claude.md", "agents.md"]);
const CODE_RE = /\.(ts|mts|cts|js|mjs|cjs)$/;
const REGULAR_MODES = new Set(["100644", "100755"]);

function isPromptPath(path: string): boolean {
  const lower = path.toLowerCase();
  return PROMPT_DIRS.some((d) => lower.startsWith(d)) || PROMPT_BASENAMES.has(lower.slice(lower.lastIndexOf("/") + 1));
}

export function isDocPath(path: string): boolean {
  if (isPromptPath(path)) return false;
  return path === "README.md" || (path.startsWith("docs/") && path.endsWith(".md"));
}

/**
 * Diretivas de ferramenta e marcadores que guards/testes leem em comentário.
 * `@palavra:` e `@palavra-composta` são genéricos (`@uso-manual:`,
 * `@one-off-validity:` e os que vierem): recusar demais é o lado aceito.
 */
const DIRECTIVE_RE =
  /@[a-z][a-z0-9_-]*:|@[a-z0-9]+(?:-[a-z0-9]+)+\b|\b(?:removal-declaration|no-regression-test)\s*:|@ts-|eslint|oxlint|biome-ignore|prettier-ignore|\b(?:c8|v8|istanbul)\s+ignore|node:coverage|\bknip\b|[@#]__[A-Z_]+__|source(?:Mapping)?URL|<reference|<amd|@jsx|vite-ignore|webpack[A-Z]|@(?:public|internal|beta|alias|lintignore)\b|<!--|\b[a-z0-9]+(?:-[a-z0-9]+)*-(?:ok|allow|ignore|exempt|skip|intentional|disable)\b|\b[a-z0-9]+-safe:/i;
/** Em JS, JSDoc (`@type`, `@param`) é lido pelo type checker. */
const JS_DIRECTIVE_RE = /@[a-z]/i;

const COMMENT_RE = /\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\//g;
const LINE_BREAK_RE = /[\n\r\u2028\u2029]/;

const ATOMIC_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
]);

export interface Fingerprint {
  tokens: string[];
  directives: string[];
}

/** O parser leu o arquivo, mas não dá para comparar: recusa, não é erro da ferramenta. */
class NotComparable extends Error {}

/**
 * Tokens (com marca de quebra de linha) e diretivas. Lança `NotComparable` se o
 * scanner se perder; erro de `parse` (processo do parser) passa direto.
 */
export function fingerprint(path: string, source: string, parse: typeof parseSource = parseSource): Fingerprint {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const sf = parse(path, text);

  // Só o parser sabe se `/` abre uma regex e onde um template recomeça.
  const atomic = new Map<number, number>();
  const visit = (node: ts.Node): void => {
    if (ATOMIC_KINDS.has(node.kind)) {
      const start = node.getStart(sf);
      if (node.end > start) atomic.set(start, node.end);
    }
    node.forEachChild(visit);
  };
  visit(sf);

  const tokens: string[] = [];
  const directives: string[] = [];
  const directiveRes = /\.[mc]?js$/.test(path) ? [DIRECTIVE_RE, JS_DIRECTIVE_RE] : [DIRECTIVE_RE];
  const shebang = /^#![^\n\r]*/.exec(text)?.[0] ?? "";
  if (shebang) tokens.push(shebang);

  const scanner = createScanner(true, undefined, text);
  scanner.resetTokenState(shebang.length);
  let prevEnd = shebang.length;
  let hits = 0;
  for (;;) {
    const kind = scanner.scan();
    const eof = kind === ts.SyntaxKind.EndOfFile;
    const start = eof ? text.length : scanner.getTokenStart();
    const gap = text.slice(prevEnd, start);

    for (const comment of gap.matchAll(COMMENT_RE)) {
      if (!directiveRes.some((re) => re.test(comment[0]))) continue;
      const trailing = prevEnd > 0 && !LINE_BREAK_RE.test(gap.slice(0, comment.index));
      directives.push(`${tokens.length}:${trailing ? "mesma-linha:" : ""}${gap.slice(comment.index)}`);
      break;
    }
    if (eof) break;

    const atomicEnd = atomic.get(start);
    if (atomicEnd === undefined && (kind === ts.SyntaxKind.Unknown || scanner.isUnterminated())) {
      throw new NotComparable(`token não reconhecido na posição ${start}`);
    }
    let end = scanner.getTokenEnd();
    if (atomicEnd !== undefined) {
      hits++;
      end = atomicEnd;
      scanner.resetTokenState(end);
    }
    // Antes do 1º token não há ASI: comentário de cabeçalho novo não conta.
    tokens.push(`${tokens.length > 0 && LINE_BREAK_RE.test(gap) ? "\n" : ""}${text.slice(start, end)}`);
    prevEnd = end;
  }
  if (hits !== atomic.size) throw new NotComparable(`scanner saiu de sincronia com o parser (${hits}/${atomic.size} literais)`);
  return { tokens, directives };
}

const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/** `null` = as duas versões só diferem em comentário sem efeito. Lança se o parser falhar. */
export function commentOnlyRefusal(
  path: string,
  before: string,
  after: string,
  parse: typeof parseSource = parseSource,
): string | null {
  if (!CODE_RE.test(path)) return "linguagem sem parser para provar que só comentário mudou";
  // Byte inválido vira U+FFFD na leitura e dois conteúdos distintos ficariam iguais.
  if (before.includes("\uFFFD") || after.includes("\uFFFD")) return "conteúdo com U+FFFD (encoding duvidoso)";
  let a: Fingerprint;
  let b: Fingerprint;
  try {
    a = fingerprint(path, before, parse);
    b = fingerprint(path, after, parse);
  } catch (e) {
    if (!(e instanceof NotComparable)) throw e;
    return `não foi possível analisar o arquivo: ${e.message}`;
  }
  if (!sameList(a.tokens, b.tokens)) return "o código muda além dos comentários";
  if (!sameList(a.directives, b.directives)) return "muda diretiva ou marcador em comentário";
  return null;
}

/** `readBlob` só é chamado para código modificado. */
export function proveEntry(
  entry: DiffEntry,
  readBlob: (oid: string) => string,
  parse: typeof parseSource = parseSource,
): Proof {
  const no = (reason: string): Proof => ({ ok: false, reason: `${entry.path}: ${reason}` });
  const modes = [entry.oldMode, entry.newMode].filter((m) => m !== "000000");
  if (!modes.every((m) => REGULAR_MODES.has(m))) return no("não é arquivo comum (symlink ou submódulo)");
  if (!["A", "M", "D"].includes(entry.status)) return no(`status de diff não suportado (${entry.status})`);
  if (entry.status === "M" && entry.oldMode !== entry.newMode) return no("modo do arquivo mudou");
  if (isDocPath(entry.path)) return { ok: true, kind: "doc" };
  if (isPromptPath(entry.path)) return no("prompt ou regra executada, não conta como doc");
  if (!CODE_RE.test(entry.path)) return no("não é doc nem código com parser suportado");
  if (entry.status !== "M") return no("arquivo de código criado, apagado ou renomeado");
  const refusal = commentOnlyRefusal(entry.path, readBlob(entry.oldOid), readBlob(entry.newOid), parse);
  return refusal ? no(refusal) : { ok: true, kind: "comment-only" };
}

/**
 * Motivos para NÃO dispensar a partir dos dois diffs; lista vazia = dispensa.
 * `basePaths` = arquivos que mudaram na `master` entre a base validada e a atual,
 * sem detecção de renomeação (os dois nomes aparecem).
 */
export function diffRefusals(
  prEntries: DiffEntry[],
  basePaths: string[],
  readBlob: (oid: string) => string,
  parse: typeof parseSource = parseSource,
): string[] {
  if (prEntries.length === 0) return ["diff da PR vazio: nada para provar"];
  const moved = new Set(basePaths.map((p) => p.toLowerCase()));
  const reasons = prEntries
    .filter((e) => moved.has(e.path.toLowerCase()))
    .map((e) => `${e.path}: também mudou na base desde o SHA validado`);
  for (const entry of prEntries) {
    const proof = proveEntry(entry, readBlob, parse);
    if (!proof.ok) reasons.push(proof.reason);
  }
  return reasons;
}

/** Saída de `git diff --raw -z --no-renames --no-abbrev`. Lança em formato inesperado. */
export function parseRawDiff(out: string): DiffEntry[] {
  const parts = out.split("\0");
  if (parts.pop() !== "" || parts.length % 2 !== 0) throw new Error("saída de git diff --raw truncada");
  const entries: DiffEntry[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])$/.exec(parts[i]);
    if (!m) throw new Error(`linha inesperada de git diff --raw: ${parts[i]}`);
    entries.push({ oldMode: m[1], newMode: m[2], oldOid: m[3], newOid: m[4], status: m[5], path: parts[i + 1] });
  }
  return entries;
}
