/**
 * scripts/lib/weekly-cleanup.ts (#16655)
 *
 * Parte pura da limpeza semanal (`scripts/weekly-cleanup.ts`): rodízio,
 * candidatos, prompt, limites da PR e ambiente do `claude` filho.
 */

/**
 * Rodízio. Falta o passo "hooks que nunca disparam": os bloqueios já vão ao
 * `run-log` (`hook_block`, `.claude/hooks/lib/hook-block-log.mjs`), mas sem 60
 * dias desse dado não há o que propor (#16655).
 */
export const CLEANUP_STEPS = ["codigo-morto", "scripts", "regras", "worktrees"] as const;
export type CleanupStep = (typeof CLEANUP_STEPS)[number];

export const BRANCH_PREFIX = "overnight/limpeza-semanal-";
/** Começo do título das PRs da rotina; identifica a PR mesmo fora da branch pedida. */
export const TITLE_PREFIX = "[limpeza-semanal]";
export const MAX_DELETIONS = 500;
export const CLEANUP_MODEL = "claude-sonnet-5-6";
export const CLEANUP_EFFORT = "medium";
/** Lista de candidatos no prompt: o teto de 500 linhas não comporta mais que isto. */
export const MAX_CANDIDATES = 60;

/** Segunda-feira 2024-01-01, em dias desde a época. */
const ANCHOR_DAY = Date.UTC(2024, 0, 1) / 86_400_000;

/** Data civil em America/Sao_Paulo, `AAAA-MM-DD`. */
export function brtDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now);
}

/** Segunda-feira (BRT) da semana de `now`, `AAAA-MM-DD`. */
export function weekStart(now: Date): string {
  const day = Date.parse(`${brtDate(now)}T00:00:00Z`) / 86_400_000;
  const monday = day - ((((day - ANCHOR_DAY) % 7) + 7) % 7);
  return new Date(monday * 86_400_000).toISOString().slice(0, 10);
}

export function stepForDate(now: Date): CleanupStep {
  const week = (Date.parse(`${weekStart(now)}T00:00:00Z`) / 86_400_000 - ANCHOR_DAY) / 7;
  const n = CLEANUP_STEPS.length;
  return CLEANUP_STEPS[((week % n) + n) % n];
}

export function branchFor(now: Date): string {
  return `${BRANCH_PREFIX}${brtDate(now).replace(/-/g, "").slice(2)}`;
}

/**
 * Caminhos de `scripts/`, `test/`, `docs/` e `context/` citados em `source` que
 * não existem. Só caminho literal: molde (`{X}`, `*`) não casa.
 */
export function findMissingPathRefs(source: string, exists: (path: string) => boolean): string[] {
  const re = /(?<![\w./-])(?:scripts|test|docs|context)\/[\w./-]*\w\.(?:ts|mjs|sh|md|json)(?![\w{*])/g;
  return [...new Set(source.match(re) ?? [])].filter((p) => !exists(p)).sort();
}

export function buildCleanupPrompt(step: CleanupStep, candidates: readonly string[], branch: string): string {
  if (step === "worktrees") throw new Error("o passo worktrees não usa o claude");
  const task: Record<Exclude<CleanupStep, "worktrees">, string> = {
    "codigo-morto": "Código morto: arquivos e exports que só teste usa (detector da #16522).",
    scripts: "Scripts one-off vencidos ou sem chamador.",
    regras:
      "Regras vencidas: trechos de CLAUDE.md, context/ e skills que citam ferramenta, label, arquivo ou teste " +
      "que não existe mais, ou janela de medição já encerrada. A lista abaixo é só a parte detectável por caminho.",
  };
  const shown = candidates.slice(0, MAX_CANDIDATES);
  const extra = candidates.length - shown.length;
  return [
    `Limpeza semanal (#16655). Você está num worktree próprio, na branch ${branch}, sem editor presente.`,
    `Passo desta semana. ${task[step]}`,
    "Candidatos (NÃO são veredito; confira cada um):",
    ...(shown.length ? shown.map((c) => `- ${c}`) : ["- (nenhum detectado mecanicamente)"]),
    ...(extra > 0 ? [`(mais ${extra} fora da lista)`] : []),
    "",
    "Regras:",
    `1. No máximo UMA PR, só de remoção, com até ${MAX_DELETIONS} linhas removidas e saldo de linhas negativo.`,
    "2. Para cada item removido, prove que nada o chama (git grep por nome, import, caminho em string, task, unit, workflow, skill, doc) e escreva a prova no corpo da PR. Na dúvida, não remova.",
    "3. Nunca remova nem enfraqueça hook. Nunca toque em data/. Nunca remova código com consumidor externo (ex.: a infra do continuo, #6059/#6060).",
    "4. Item que exige editar .claude/: não edite; abra UMA issue (label P3) listando os itens, depois de conferir que não há issue aberta igual.",
    "5. Sem nada a remover: termine em silêncio, sem PR, issue ou comentário.",
    "6. Siga context/overnight-dispatch-rules.md: `npx tsc --noEmit` e só os testes afetados, self-review na PR, sem rebase nem push forçado.",
    `7. PR: push de ${branch}, \`gh pr create --draft\` com \`Refs #16655\` no corpo e título começando por "${TITLE_PREFIX}".`,
    "8. NUNCA rode `gh pr merge` nem `gh pr ready`: a PR fica em draft e quem a marca pronta é o runner. Depois do self-review, encerre.",
  ].join("\n");
}

export interface CleanupPr {
  number: number;
  additions: number;
  deletions: number;
  changedFiles: number;
  isDraft: boolean;
  files: { path: string }[];
}

/**
 * Comandos que a sessão não pode rodar: as formas conhecidas de mergear, de
 * marcar a PR como pronta e de executar código ou rede avulsos. Regra de Bash
 * casa o TEXTO do comando: barra o que costuma ser escrito, não é cerca
 * (https://code.claude.com/docs/en/permissions#what-a-bash-rule-doesnt-match).
 */
export const DENIED_COMMANDS: readonly string[] = [
  "gh pr merge*",
  "gh pr ready*",
  "gh pr -R*",
  "gh pr --repo*",
  "gh -R*",
  "gh --repo*",
  "gh api*",
  "git push *master*",
  // Scripts do repo que mergeiam sozinhos.
  ...["run-merge-train", "hubs-weekly-regen", "publish-edition-site-page"].flatMap((s) => [
    `npx tsx *${s}*`,
    `node *${s}*`,
  ]),
  ...["npx tsx", "node"].flatMap((bin) => ["-e", "--eval", "-p", "--print"].map((flag) => `${bin} ${flag}*`)),
  "bash -c*",
  "sh -c*",
  "curl*",
  "wget*",
];

/**
 * `permissions.deny` do spawn. O worktree não herda o `Read(.env)` do projeto
 * para o checkout principal: os caminhos vão absolutos (`//`, raiz do disco).
 * `Read` negado também barra Edit/Write no mesmo caminho.
 */
export function buildDenyRules(root: string, dataRealPath: string | null): string[] {
  const data = [...new Set([`${root}/data`, ...(dataRealPath ? [dataRealPath] : [])])];
  return [
    `Read(/${root}/.env*)`,
    `Edit(/${root}/.env*)`,
    ...data.map((dir) => `Edit(/${dir}/**)`),
    ...DENIED_COMMANDS.map((c) => `Bash(${c})`),
  ];
}

/** Limites conferidos depois da run; lista vazia = PR dentro deles. */
export function checkPrLimits(pr: CleanupPr): string[] {
  const out: string[] = [];
  if (pr.deletions > MAX_DELETIONS) out.push(`${pr.deletions} linhas removidas (teto ${MAX_DELETIONS})`);
  if (pr.additions >= pr.deletions) out.push(`saldo não é negativo (+${pr.additions} -${pr.deletions})`);
  const forbidden = pr.files.map((f) => f.path).filter((p) => /^(data|\.claude)\//.test(p));
  if (forbidden.length) out.push(`toca caminho proibido: ${forbidden.join(", ")}`);
  if (!pr.isDraft) out.push("não está em draft (quem marca pronta é o runner)");
  // O `gh` corta `files` em PR grande: lista incompleta não prova que nada proibido mudou.
  if (pr.changedFiles > pr.files.length) out.push(`só ${pr.files.length} de ${pr.changedFiles} arquivos conferíveis`);
  return out;
}

/**
 * A sessão de limpeza não usa credencial de ESP nem de rede social; a unit
 * carrega o `.env` inteiro, então tudo com cara de segredo sai. Fica o login
 * do próprio CLI e o do `gh`. Aplicar junto de `claudeCliEnv` (#5608).
 */
export function stripSecretEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]);
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => keep.has(k) || !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|SERVICE_ACCOUNT|WEBHOOK/i.test(k)),
  );
}
