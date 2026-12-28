/**
 * trusted-item-author.ts (#16364, #16365)
 *
 * Fonte única de "quem pode ABRIR issue/PR que as automações trabalham
 * sozinhas". Complementa `trusted-comment-author.ts` (#9632), que filtra
 * comentários: aqui o alvo é o autor do item (título, corpo, diff).
 *
 * Confiável = `author_association` ∈ {OWNER, MEMBER, COLLABORATOR} OU o bot
 * dos workflows deste repo (`github-actions[bot]`, tipo `Bot`; o GitHub o
 * reporta como `CONTRIBUTOR`). Campo ausente = NÃO confiável (fail-closed).
 * Levantamento de autores (issues e PRs de 08 a 12/2026): só `vjpixel`
 * (OWNER) e `github-actions[bot]`.
 *
 * Para issue de autor sem vínculo, um colaborador aceita o item aplicando a
 * label `AUTHOR_ACCEPTED_LABEL` (label só pode ser aplicada por quem tem
 * permissão no repo; nenhum template a aplica).
 *
 * `gh issue list` não expõe a associação, então a leitura é REST, uma chamada
 * paginada por repo (nunca uma por issue).
 */
import { TRUSTED_AUTHOR_ASSOCIATIONS } from "./trusted-comment-author.ts";
import { readGhRetryingTimeout } from "./shared/gh-run.ts";

/** Label com que um colaborador aceita uma issue de autor sem vínculo. */
export const AUTHOR_ACCEPTED_LABEL = "autor-aceito";

/** Bot dos workflows deste repo. Login com colchetes não é registrável por usuário. */
export const TRUSTED_BOT_LOGIN = "github-actions[bot]";

export interface ItemAuthor {
  authorAssociation: string | null;
  login: string | null;
  /** `user.type` do REST (`User`, `Bot`, ...). */
  type: string | null;
}

export function isTrustedItemAuthor(author: ItemAuthor | null | undefined): boolean {
  if (!author) return false;
  if (author.type === "Bot" && author.login === TRUSTED_BOT_LOGIN) return true;
  return typeof author.authorAssociation === "string" && TRUSTED_AUTHOR_ASSOCIATIONS.includes(author.authorAssociation);
}

/** Autor de um item REST de issue/PR (`author_association` + `user`). Pura, nunca lança. */
export function itemAuthorFromRest(node: unknown): ItemAuthor {
  const n = (node ?? {}) as { author_association?: unknown; user?: { login?: unknown; type?: unknown } | null };
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return { authorAssociation: str(n.author_association), login: str(n.user?.login), type: str(n.user?.type) };
}

/** Filtro jq equivalente a `isTrustedItemAuthor`, para quem lista pelo REST em
 * shell (`continuo-pr-review.sh` repete o literal; paridade travada por teste). */
export const TRUSTED_ITEM_AUTHOR_JQ_SELECT =
  'select((.author_association // "") as $a | $a == "OWNER" or $a == "MEMBER" or $a == "COLLABORATOR" or (.user.login == "github-actions[bot]" and .user.type == "Bot"))';

/** Executor de `gh` injetável. `timeoutMs` é o teto que o executor deve usar:
 * é o valor citado na mensagem de timeout. */
export type GhApiRun = (
  args: string[],
  timeoutMs: number,
) => { status: number | null; stdout: string; stderr?: string; error?: Error; errorCode?: string };

/** #17019 — teto e tentativas da leitura paginada. Default: 60 s, 2 tentativas. */
export interface ItemListOptions {
  timeoutMs?: number;
  attempts?: number;
}

const ITEMS_JQ = ".[] | {number, author_association, user: {login: .user.login, type: .user.type}, head_repo: .head.repo.full_name, base_repo: .base.repo.full_name} | @json";

function runItemList(
  path: string,
  run: GhApiRun,
  opts: ItemListOptions = {},
): { items: Array<Record<string, unknown>> } | { error: string } {
  const { result: r, failure } = readGhRetryingTimeout(
    (timeoutMs) => run(["api", "--paginate", path, "--jq", ITEMS_JQ], timeoutMs),
    opts.timeoutMs,
    opts.attempts,
  );
  if (failure) return { error: `gh api ${path}: ${failure}` };
  if (r.error) return { error: `gh não pôde ser executado: ${r.error.message}` };
  if (r.status !== 0) return { error: `gh api ${path} saiu com status ${r.status}: ${(r.stderr ?? "").trim()}` };
  try {
    const items = r.stdout
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => {
        const item = JSON.parse(l) as Record<string, unknown>;
        if (typeof item?.number !== "number") throw new Error("item sem number");
        return item;
      });
    return { items };
  } catch (e) {
    return { error: `JSON malformado de gh api ${path}: ${(e as Error).message}` };
  }
}

function repoPath(repo: string | undefined): string {
  return `repos/${repo ?? "{owner}/{repo}"}`;
}

/**
 * Autor de todo item ABERTO do repo (issues e PRs), numa chamada paginada.
 * `error` = a leitura falhou (o caller segue o próprio caminho de erro; nunca
 * virar "fila inteira sem vínculo"). Item ausente do mapa com leitura ok =
 * campo ausente, ou seja, não confiável.
 */
export function fetchOpenItemAuthors(
  repo: string | undefined,
  run: GhApiRun,
  opts?: ItemListOptions,
): { authors: Map<number, ItemAuthor> } | { error: string } {
  const res = runItemList(`${repoPath(repo)}/issues?state=open&sort=created&direction=asc&per_page=100`, run, opts);
  if ("error" in res) return res;
  return { authors: new Map(res.items.map((i) => [i.number as number, itemAuthorFromRest(i)])) };
}

/**
 * Números das PRs abertas que podem seguir sem humano: branch no próprio repo
 * E autor confiável. PR de fork, de repo apagado ou sem os campos fica fora.
 */
export function fetchTrustedOpenPrNumbers(
  repo: string | undefined,
  run: GhApiRun,
): { trusted: Set<number> } | { error: string } {
  const res = runItemList(`${repoPath(repo)}/pulls?state=open&sort=created&direction=asc&per_page=100`, run);
  if ("error" in res) return res;
  const trusted = res.items.filter(
    (i) => typeof i.head_repo === "string" && i.head_repo === i.base_repo && isTrustedItemAuthor(itemAuthorFromRest(i)),
  );
  return { trusted: new Set(trusted.map((i) => i.number as number)) };
}

// ─── Itens listados pelo `gh pr list` / `gh issue list` (#16481) ──────────────
// Esses comandos não devolvem `authorAssociation` (gh 2.46 do `300`), só
// `author: {login, is_bot}` e, na PR, `isCrossRepository`. Formato conferido em
// resposta real: dono `{"login":"vjpixel","is_bot":false}`; bots
// `{"login":"app/github-actions","is_bot":true}` e `app/dependabot` (o login com
// `/` não é registrável por usuário).

/** Conta do dono do repo, a única pessoa que abre issue/PR aqui hoje. */
export const REPO_OWNER_LOGIN = "vjpixel";

/** Autor do `--json author` é o dono ou o bot do Actions. Campo ausente = não. */
export function isTrustedCliAuthor(author: unknown): boolean {
  const a = (author ?? {}) as { login?: unknown; is_bot?: unknown };
  if (a.login === "app/github-actions") return isTrustedItemAuthor({ authorAssociation: null, login: TRUSTED_BOT_LOGIN, type: "Bot" });
  return a.login === REPO_OWNER_LOGIN && a.is_bot !== true;
}

/** Branch da PR no próprio repo. Campo ausente conta como fork (fail-closed). */
export function isSameRepoPr(pr: unknown): boolean {
  return (pr as { isCrossRepository?: unknown } | null | undefined)?.isCrossRepository === false;
}

/** PR do próprio repo E de autor confiável (`--json isCrossRepository,author`). */
export function isTrustedListedPr(pr: unknown): boolean {
  return isSameRepoPr(pr) && isTrustedCliAuthor((pr as { author?: unknown }).author);
}

/** Onde o dependabot já é aceito (trem de merge, título em alarme). */
export function isSameRepoDependabotPr(pr: unknown): boolean {
  return isSameRepoPr(pr) && (pr as { author?: { login?: unknown } | null }).author?.login === "app/dependabot";
}

/** Título de PR copiável para texto público (issue/e-mail de alarme). */
export function publicPrTitle(pr: { title?: unknown; isCrossRepository?: unknown; author?: unknown }): string {
  if (!isTrustedListedPr(pr) && !isSameRepoDependabotPr(pr)) return "(título omitido: autor sem vínculo)";
  return typeof pr.title === "string" ? pr.title : "";
}
