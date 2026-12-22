/**
 * issue-comments.ts (#16197) — leitura de comentários de issue pelo REST,
 * extraída de `scripts/read-issue-thread.ts` para que módulos de `scripts/lib`
 * (ex.: `alarm-issues.ts`) a reusem sem importar de `scripts/` (lib-boundary).
 * Formato: `GET /repos/{owner}/{repo}/issues/{n}/comments`
 * (https://docs.github.com/en/rest/issues/comments).
 */

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export interface ThreadComment {
  author: string;
  authorAssociation: string;
  createdAt: string;
  body: string;
}

/** jq que reduz cada comentário a uma linha JSON compacta (uma por comentário, todas as páginas). */
export const COMMENTS_JQ =
  ".[] | {author: (.user.login // \"\"), authorAssociation: (.author_association // \"\"), createdAt: (.created_at // \"\"), body: (.body // \"\")}";

/** Parse da saída do `--paginate --jq COMMENTS_JQ`: uma linha JSON por comentário. Lança em linha inválida. */
export function parseCommentLines(stdout: string): ThreadComment[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => {
      const c = JSON.parse(l) as Record<string, unknown>;
      return {
        author: str(c.author),
        authorAssociation: str(c.authorAssociation),
        createdAt: str(c.createdAt),
        body: str(c.body),
      };
    });
}

