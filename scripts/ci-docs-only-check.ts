/**
 * scripts/ci-docs-only-check.ts (#16376)
 *
 * Diz se uma PR é só de docs, pela mesma regra do `paths-ignore` de `ci.yml`
 * (que não roda nesse caso). `.github/workflows/ci-docs-only.yml` usa o
 * resultado para publicar o check `test` no lugar. Roda com `node` puro, sem
 * `npm ci`: só built-ins.
 *
 * Uso (no workflow): `gh api .../pulls/N/files --paginate --jq ...` no stdin,
 * um JSON `[filename, previous_filename|null]` por linha; grava
 * `docs_only=true|false` em `$GITHUB_OUTPUT`.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Cópia do `paths-ignore` de `ci.yml`; `test/ci-docs-only-16376.test.ts` trava a igualdade. */
export const DOCS_PATTERNS: ReadonlyArray<readonly [glob: string, re: RegExp]> = [
  ["CLAUDE.md", /^CLAUDE\.md$/],
  ["**/*.md", /\.md$/],
  ["docs/**", /^docs\//],
  ["**/.claude/skills/**", /(^|\/)\.claude\/skills\//],
  ["**/*.mdx", /\.mdx$/],
];

export function isDocsPath(path: string): boolean {
  return DOCS_PATTERNS.some(([, re]) => re.test(path));
}

/** Rename conta os dois nomes: mover código para `.md` não é PR de docs. */
export function isDocsOnly(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every(isDocsPath);
}

export function parseFileLines(input: string): string[] {
  return input
    .split("\n")
    .filter((l) => l.trim() !== "")
    .flatMap((l) => (JSON.parse(l) as (string | null)[]).filter((p): p is string => typeof p === "string"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const docsOnly = isDocsOnly(parseFileLines(readFileSync(0, "utf8")));
  console.log(`docs_only=${docsOnly}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `docs_only=${docsOnly}\n`);
}
