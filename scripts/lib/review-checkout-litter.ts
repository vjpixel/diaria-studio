/**
 * Arquivo deixado no checkout principal durante o review consolidado (#15379).
 *
 * O revisor da Fase 1.5 (1.5/1.5b/1.5c do overnight, Fase 1.5 do develop) roda
 * SEM `isolation: worktree`, com o cwd no checkout principal compartilhado.
 * Na rodada 261212c o review 1.5b gravou `scripts/lib/.tmp-old-archive-15376.ts`
 * (cópia da versão antiga de um arquivo, para comparar) dentro da árvore; o
 * guard de `rm` do #6971 barrou a limpeza do coordenador e o arquivo ficou
 * órfão. A regra de dispatch (item 39 de `context/overnight-coordinator-rules.md`)
 * manda o revisor escrever temporário só no scratchpad; este módulo é a
 * conferência mecânica: foto do `git status --porcelain` antes do dispatch e
 * comparação depois.
 *
 * Funções puras; o I/O (git, arquivo da foto) fica em
 * `scripts/check-review-checkout-litter.ts`.
 */

export interface PorcelainEntry {
  /** Caminho relativo à raiz do checkout, como o git imprime (sem aspas, `-z`). */
  path: string;
  /** Os 2 caracteres XY do porcelain v1 (`??` = untracked). */
  status: string;
}

/**
 * Lê a saída de `git status --porcelain=v1 -z --untracked-files=all`.
 * Cada registro é `XY caminho\0`; em rename/cópia (`R`/`C` em X ou Y) vem um
 * segundo campo com o caminho de origem, que é descartado. Registro malformado
 * (menos de 4 caracteres) é ignorado.
 */
export function parsePorcelainZ(raw: string): PorcelainEntry[] {
  const fields = raw.split("\0");
  const out: PorcelainEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i];
    if (rec.length < 4) continue;
    const status = rec.slice(0, 2);
    out.push({ status, path: rec.slice(3) });
    if (/[RC]/.test(status)) i++; // pula o caminho de origem
  }
  return out;
}

/**
 * Entradas que apareceram (ou mudaram de status) entre a foto de antes e a de
 * depois. Sujeira que já existia com o mesmo status não conta: é de outra
 * sessão ou anterior ao review. Ordenado por caminho.
 */
export function findNewLitter(before: PorcelainEntry[], after: PorcelainEntry[]): PorcelainEntry[] {
  const prev = new Map(before.map((e) => [e.path, e.status]));
  return after
    .filter((e) => prev.get(e.path) !== e.status)
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Valida o JSON da foto gravada por `snapshot`; lança com mensagem legível. */
export function parseSnapshot(text: string): { repo: string; entries: PorcelainEntry[] } {
  const data = JSON.parse(text) as unknown;
  if (!data || typeof data !== "object") throw new Error("foto não é um objeto JSON");
  const { repo, entries } = data as { repo?: unknown; entries?: unknown };
  if (typeof repo !== "string" || !Array.isArray(entries)) {
    throw new Error("foto sem `repo` (string) ou `entries` (array)");
  }
  for (const e of entries) {
    if (!e || typeof e.path !== "string" || typeof e.status !== "string") {
      throw new Error("entrada da foto sem `path`/`status`");
    }
  }
  return { repo, entries: entries as PorcelainEntry[] };
}
