/**
 * scripts/lib/diff-line-stats.ts (#7112, fatia comum de #7113/#7115)
 *
 * Helper PURO compartilhado: parseia `git diff --numstat` e deriva a razão
 * adição:remoção de um diff. Extraído porque #7113 (medir a razão por
 * rodada autônoma) e #7115 (exigir que PR grande declare o que remove) as
 * duas precisam da MESMA aritmética — em vez de cada issue duplicar o
 * parser/cálculo, este módulo é a fonte única.
 *
 * `getDiffLineStats` é a única função com I/O (spawna `git`); todo o resto
 * é puro (string/número → string/número), testável com fixture sintética
 * sem precisar de um repo git real — exatamente o requisito de teste de
 * #7113 ("dado sintético; sem bater em git real").
 */
import { spawnSync } from "node:child_process";
import { gitEnv } from "./git-env.ts";

export interface DiffLineStats {
  /** Arquivos tocados (inclui binários, que não contam pra added/removed). */
  files: number;
  added: number;
  removed: number;
}

const LOCKFILE_PATH = /(^|\/)package-lock\.json$/;

/**
 * Parseia a saída de `git diff --numstat` (formato `{added}\t{removed}\t{path}`
 * por linha; arquivo binário vem como `-\t-\t{path}`, tratado como 0/0 mas
 * ainda soma em `files`). Linhas vazias são ignoradas.
 *
 * `excludeLockfiles` (#17368): `package-lock.json` conta em `files`, mas não em
 * added/removed. É saída do npm, e o bot que o regenera não declara remoção.
 */
export function parseNumstat(output: string, opts: { excludeLockfiles?: boolean } = {}): DiffLineStats {
  let added = 0;
  let removed = 0;
  let files = 0;
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [addedStr, removedStr, path] = parts;
    files += 1;
    if (opts.excludeLockfiles && LOCKFILE_PATH.test(path)) continue;
    if (addedStr !== "-") added += Number.parseInt(addedStr, 10) || 0;
    if (removedStr !== "-") removed += Number.parseInt(removedStr, 10) || 0;
  }
  return { files, added, removed };
}

/**
 * Razão adição:remoção (`added / removed`). `null` quando `removed === 0`
 * (razão indefinida — "sem remoções", nunca `Infinity` silencioso que
 * quebra formatação/comparação a jusante).
 */
export function diffRatio(added: number, removed: number): number | null {
  if (removed <= 0) return null;
  return added / removed;
}

/** Líquido de linhas (`added - removed`) — pode ser negativo (PR que remove mais do que adiciona). */
export function diffNet(added: number, removed: number): number {
  return added - removed;
}

/**
 * Formata a razão pra exibição humana (relatório/issue). `null` com
 * `added > 0` vira `"sem remoções"` (não "Infinity:1"); `null` com
 * `added === 0` vira `"0:0"` (diff vazio).
 */
export function formatRatio(ratio: number | null, added: number): string {
  if (ratio === null) return added > 0 ? "sem remoções" : "0:0";
  return `${ratio.toFixed(1)}:1`;
}

/**
 * I/O: roda `git diff --numstat {baseRef}..{headRef}` e parseia o
 * resultado. Lança se o `git` falhar (refs inexistentes, não é um repo)
 * — o caller decide como degradar (ver `measure-round-diff-stats.ts` e
 * `check-pr-removal-declaration.ts`).
 *
 * `mergeBase: true` (#9403) usa a forma de 3 pontos (`base...head`): o diff
 * vai do MERGE-BASE entre os dois refs até `head`, ou seja, só o que o
 * branch introduziu. É o que um gate de PR precisa — com 2 pontos, quando o
 * master avançou depois da criação do branch, o diff inclui (invertido)
 * tudo que o master ganhou e o branch não tem, inflando a contagem (PR
 * +10/−7 reportada como "+1114").
 */
export function getDiffLineStats(
  baseRef: string,
  headRef: string,
  opts: { cwd?: string; spawnFn?: typeof spawnSync; mergeBase?: boolean; excludeLockfiles?: boolean } = {},
): DiffLineStats {
  const spawnFn = opts.spawnFn ?? spawnSync;
  const range = `${baseRef}${opts.mergeBase ? "..." : ".."}${headRef}`;
  const r = spawnFn("git", ["diff", "--numstat", range], {
    encoding: "utf8",
    cwd: opts.cwd,
    env: gitEnv(),
  });
  if (r.status !== 0) {
    throw new Error(`git diff --numstat ${range} falhou: ${r.stderr || `exit ${r.status}`}`);
  }
  return parseNumstat(r.stdout ?? "", opts);
}

/**
 * I/O (#13606): soma o diff de cada commit em `shas` (`git show --numstat`),
 * ignorando qualquer outro commit do intervalo da rodada. Squash-merge é
 * commit de 1 pai, então o `show` é o diff da PR inteira. Lista vazia = zero.
 *
 * SHA repetido conta uma vez só (#13672): no trem de merge várias PRs saem
 * num commit só, e as skills mandam achar o SHA por PR — sem dedup o mesmo
 * commit seria somado N vezes, inflando razão e linhas/dia do `--check-alarm`.
 */
export function getOwnCommitsDiffStats(
  shas: string[],
  opts: { cwd?: string; spawnFn?: typeof spawnSync } = {},
): DiffLineStats {
  const spawnFn = opts.spawnFn ?? spawnSync;
  const total: DiffLineStats = { files: 0, added: 0, removed: 0 };
  for (const sha of new Set(shas)) {
    const r = spawnFn("git", ["show", "--numstat", "--format=", sha], { encoding: "utf8", cwd: opts.cwd });
    if (r.status !== 0) {
      throw new Error(`git show --numstat ${sha} falhou: ${r.stderr || `exit ${r.status}`}`);
    }
    const s = parseNumstat(r.stdout ?? "");
    total.files += s.files;
    total.added += s.added;
    total.removed += s.removed;
  }
  return total;
}

export type AncestryVerdict = "ancestor" | "not-ancestor" | "error";

/**
 * I/O (#10422): `git merge-base --is-ancestor {baseRef} {headRef}`.
 * Exit 0 = `baseRef` é ancestral de `headRef`; exit 1 sem stderr = não é;
 * qualquer outro resultado (ref inexistente, não é repo) = `error`, nunca
 * confundido com "não é ancestral". `detail` traz o stderr do git.
 *
 * Por que importa: `git diff base..head` com `head` ATRÁS de `base` não
 * falha — devolve o diff invertido (o que o checkout local ainda não tem
 * aparece como remoção). Achado 261018: checkout 34 commits atrás da base,
 * +595/−7573 persistido como rodada real.
 */
export function checkIsAncestor(
  baseRef: string,
  headRef: string,
  opts: { cwd?: string; spawnFn?: typeof spawnSync } = {},
): { verdict: AncestryVerdict; detail: string } {
  const spawnFn = opts.spawnFn ?? spawnSync;
  const r = spawnFn("git", ["merge-base", "--is-ancestor", baseRef, headRef], {
    encoding: "utf8",
    cwd: opts.cwd,
  });
  const detail = String(r.stderr ?? "").trim();
  if (r.status === 0) return { verdict: "ancestor", detail };
  if (r.status === 1 && !detail) return { verdict: "not-ancestor", detail };
  return { verdict: "error", detail: detail || `exit ${r.status}` };
}
