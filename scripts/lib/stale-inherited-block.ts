/**
 * stale-inherited-block.ts (#15380)
 *
 * Bloqueio herdado de plano/run anterior (`not-this-week`, `bloqueada-externa`...)
 * só vale se a thread não teve atividade confiável DEPOIS da data em que a
 * classificação foi gravada. Caso 261212c: #11237 foi pulada herdando
 * `not-this-week` enquanto a thread mostrava a issue destravada em 11/12.
 * Checar só a label (#5586) não pega: a label pode continuar lá.
 */
import { isTrustedCommentAuthor } from "./trusted-comment-author.ts";

export interface ThreadActivityComment {
  createdAt: string;
  authorAssociation?: string;
  author_association?: string;
}

/**
 * true quando algum comentário de autor confiável (OWNER/MEMBER/COLLABORATOR)
 * é mais recente que `blockDateISO` — o bloqueio herdado deve ser reavaliado.
 * Data de bloqueio ausente/ilegível → true (fail-safe: reler a thread).
 */
export function isInheritedBlockStale(
  blockDateISO: string | null | undefined,
  comments: readonly ThreadActivityComment[],
): boolean {
  const blockMs = blockDateISO ? Date.parse(blockDateISO) : NaN;
  if (Number.isNaN(blockMs)) return true;
  return comments.some((c) => {
    const assoc = c.authorAssociation ?? c.author_association;
    if (!isTrustedCommentAuthor({ author_association: assoc })) return false;
    const ms = Date.parse(c.createdAt);
    return !Number.isNaN(ms) && ms > blockMs;
  });
}
