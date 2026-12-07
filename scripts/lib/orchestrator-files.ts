/**
 * scripts/lib/orchestrator-files.ts (#7277)
 *
 * Lista canônica dos arquivos que compõem o playbook do orchestrator
 * (`.claude/agents/orchestrator*.md`) — basenames relativos a
 * `.claude/agents/`. Fonte única, puxada por dois consumidores que
 * precisam concordar sem duplicar o glob:
 *
 *   - `test/orchestrator-prompt.test.ts` (#634 frente C) — snapshot de
 *     conteúdo, detecta remoção acidental de seção/invariante.
 *   - `scripts/which-set-guards.ts` (SET_GUARDS, #7056/#7277) — mapeia
 *     "editar QUALQUER um destes arquivos" pro guard de snapshot acima, sem
 *     que o subagente precise saber de cor que `orchestrator-stage-*.md`
 *     dispara `test/orchestrator-prompt.test.ts`.
 *
 * Antes do #7277, `which-set-guards.ts` não tinha NENHUMA entrada cobrindo
 * este conjunto — o guard existia (#634) mas `which-set-guards --files
 * .claude/agents/orchestrator-stage-4.md` respondia "nenhum guard afetado",
 * o que já derrubou master 1x (PR #7271) e é o padrão documentado no #6767.
 * Extrair a lista pra cá (em vez de o script importar direto do arquivo de
 * teste, que registraria suites de `node:test` como efeito colateral do
 * import) fecha o gap sem duplicar o array em dois lugares.
 */

/** Basenames sob `.claude/agents/`, na mesma ordem/cobertura que
 * `test/orchestrator-prompt.test.ts` já mantinha inline antes do #7277. */
export const ORCHESTRATOR_FILES = [
  "orchestrator.md",
  "orchestrator-stage-0-preflight.md",
  // #14030: prosa de fallback do runner e §0-replies fora do caminho padrão.
  "orchestrator-stage-0-fallback.md",
  "orchestrator-stage-0-replies.md",
  "orchestrator-stage-1-research.md",
  "orchestrator-stage-1-fallback.md",
  "orchestrator-stage-2.md",
  // #14113: prosa de fallback do runner da Etapa 2 fora do caminho padrão.
  "orchestrator-stage-2-fallback.md",
  "orchestrator-stage-3.md",
  "orchestrator-stage-4.md",
  // #14033: §4d–§4e (gate humano + sentinel) separados do pré-gate.
  "orchestrator-stage-4-gate.md",
  // #14929: prosa rara do Stage 4, lida só por ponteiro. Mora em context/
  // (ORCHESTRATOR_FILE_DIRS), não em .claude/agents/.
  "orchestrator-stage-4-fallback.md",
  "orchestrator-stage-5.md",
  "orchestrator-stage-6.md",
] as const;

/**
 * Diretório (relativo à raiz do repo) dos arquivos de ORCHESTRATOR_FILES que
 * não moram em `.claude/agents/` (#14929). O fallback do Stage 4 fica em
 * `context/` para não virar um agent listado no prompt de toda sessão.
 */
export const ORCHESTRATOR_FILE_DIRS: Readonly<Record<string, string>> = {
  "orchestrator-stage-4-fallback.md": "context",
};

/** Caminho relativo à raiz do repo (com `/`) de um item de ORCHESTRATOR_FILES. */
export function orchestratorFileRepoPath(file: string): string {
  return `${ORCHESTRATOR_FILE_DIRS[file] ?? ".claude/agents"}/${file}`;
}
