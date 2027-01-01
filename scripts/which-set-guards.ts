/**
 * scripts/which-set-guards.ts (#7056)
 *
 * Responde, de forma DETERMINÍSTICA, "dado este diff, quais GUARDS DE
 * CONJUNTO precisam rodar antes do push?" — mapa executável em vez de
 * memória/prosa.
 *
 * ## Por que existe
 *
 * `master` ficou vermelho em `c8fcdc9b` (PR #7038, #7030) com os 8 checks do
 * PR verdes no momento do merge. O PR converteu `workers/artigos` de assets
 * estáticos para scripted worker — isso fez o worker passar a ser MEMBRO de
 * dois guards que varrem `workers/*` inteiro
 * (`test/workers-observability-guard.test.ts`,
 * `test/worker-bundle-node-only-imports.test.ts`), e ele não satisfazia o
 * que os dois exigem. A disciplina local de #2959 ("rode só os arquivos de
 * teste AFETADOS") não pegou isso: nenhum dos dois arquivos de teste foi
 * TOCADO pelo diff — o diff mudou QUEM ENTRA na varredura deles, não o
 * comportamento de um arquivo com teste próprio. Esse buraco só aparece no
 * CI completo, ou seja, depois do merge.
 *
 * Este módulo é a Direção 1 da issue #7056: um script que, dado
 * `git diff --name-only`, aponta os guards de CONJUNTO cujo veredito pode
 * ter mudado — pra rodar ao lado do ratchet de typecheck + testes afetados
 * (`context/overnight-dispatch-rules.md` item 4), sem depender de lembrar a
 * lista.
 *
 * ## O que é um "guard de conjunto"
 *
 * Um teste que itera sobre uma COLEÇÃO inteira (workers, hubs, seeds, tasks
 * agendadas, imports de `scripts/lib/`) e cujo veredito pode mudar quando
 * QUALQUER membro dela muda — mesmo que o arquivo de teste em si nunca seja
 * tocado. Levantamento inicial da issue (#7056), não necessariamente
 * exaustivo — ver `SET_GUARDS` abaixo.
 *
 * ## Contrato
 *
 * `matchingSetGuards` é PURO (recebe os paths, não consulta git nem disco) —
 * testável sem repo. O CLI é quem chama `git diff --name-only`, mesmo padrão
 * de `scripts/lib/sensitive-path-guard.ts` (#6277), de quem este módulo reusa
 * o motor de glob (`matchesGlob`) em vez de duplicá-lo.
 *
 * Uso:
 *   npx tsx scripts/which-set-guards.ts                    # commits contra origin/master (fallback master)
 *                                                          # + staged, não staged e não rastreados
 *   npx tsx scripts/which-set-guards.ts --base master      # só o que está commitado
 *   npx tsx scripts/which-set-guards.ts --files a.ts,b.ts
 *   npx tsx scripts/which-set-guards.ts --json
 *
 * Sempre exit 0 quando a pergunta pôde ser respondida (a resposta é o texto/
 * JSON, não o exit code — este script é informativo, não um gate que falha o
 * build; quem decide rodar os testes listados é quem o invoca). Exit 1 só
 * quando não deu pra responder (git falhou, argumento inválido) — mesmo
 * padrão de `sensitive-path-guard.ts`.
 */

import { execFileSync } from "node:child_process";
import { matchesGlob } from "./lib/sensitive-path-guard.ts";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import { ORCHESTRATOR_FILES, orchestratorFileRepoPath } from "./lib/orchestrator-files.ts";

/**
 * Um guard de conjunto: o(s) arquivo(s) de teste que cobrem a varredura, os
 * padrões de path (subconjunto de glob de `matchesGlob` — `*`, `**`, `{a,b}`)
 * que sinalizam "um membro do conjunto pode ter mudado", e a razão pela qual
 * o guard não aparece na disciplina padrão de "só os testes afetados".
 */
export interface SetGuardRule {
  readonly id: string;
  readonly description: string;
  readonly testFiles: readonly string[];
  readonly triggerPatterns: readonly string[];
  readonly reason: string;
}

/**
 * Todo `.ts` em qualquer profundidade de um diretório. Dois patterns porque
 * `dir/**\/*.ts` no `matchesGlob` exige ao menos um subdiretório (vira
 * `dir/.*\/[^/]*\.ts`): o arquivo solto na raiz (`scripts/foo.ts`) precisa do
 * `dir/*.ts` (#14215 — `scripts/` ganhou subdiretórios como
 * `scripts/publish-shorts/` e `scripts/lib/shared/`, e as varreduras abaixo
 * descem em todos eles).
 */
function tsAnyDepth(dir: string): readonly string[] {
  return [`${dir}/*.ts`, `${dir}/**/*.ts`];
}

/**
 * #15679: testes que importam `test/_helpers/stage{01,2,4}-playbook.ts` e leem o
 * playbook por helper, sem citar o caminho. Gerada por varredura de imports; o
 * teste `which-set-guards.test.ts` reprova a lista defasada do disco.
 */
const PLAYBOOK_READER_TESTS: readonly string[] = [
  "test/8682-playbook-script-exists.test.ts",
  "test/beehiiv-backend-removed-11225.test.ts",
  "test/beehiiv-playbook-exit-codes.test.ts",
  "test/card-crop-review-rerun-12109.test.ts",
  "test/clarice-factcheck-guard-12329.test.ts",
  "test/clarice-unavailable-12257.test.ts",
  "test/edition-lock-10309.test.ts",
  "test/generic-study-feedback-9673.test.ts",
  "test/orchestrator-prompt.test.ts",
  "test/orchestrator-stage-4-clarice-filter-11886.test.ts",
  "test/orchestrator-stage-4-same-fact-warnings-9216.test.ts",
  "test/orchestrator-stage-4-sentinel-exit1-10263.test.ts",
  "test/playbook-stage4-guard-factcheck-11712-11685.test.ts",
  "test/pool-sources-gate-13884.test.ts",
  "test/propose-intentional-error-candidate-wired-8592.test.ts",
  "test/research-reviewer-out-path.test.ts",
  "test/skill-snapshot-name-drift-7191.test.ts",
  "test/skill-stage2-social-source-text-paths-10058.test.ts",
  "test/skill-stage2-writer-pool-parity-13952.test.ts",
  "test/social-curto-source-text-9808.test.ts",
  "test/social-newsletter-alignment-9881.test.ts",
  "test/social-tic-reaudit-4505.test.ts",
  "test/stage01-playbook-split-14030.test.ts",
  "test/stage0-chrome-preflight-14108.test.ts",
  "test/stage2-playbook-split-14113.test.ts",
  "test/stage2-playbook-strip-emdashes-9379.test.ts",
  "test/stage4-cascade-card-after-native-14081.test.ts",
  "test/stage4-gate-recipes-flags-14033.test.ts",
  "test/stage4-intro-count-sync-12594.test.ts",
  "test/stage4-lock-order-regen-plan-10354-10346.test.ts",
  "test/stage4-preview-detached-9678.test.ts",
  "test/stage4-preview-watch-wired.test.ts",
  "test/stage-playbook-byte-budget-14033.test.ts",
  "test/stale-edition-guard-11690.test.ts",
  "test/starry-night-followups-10325.test.ts",
  "test/use-melhor-post-list-9789.test.ts",
  "test/use-melhor-source-text-prompts-9871.test.ts",
  "test/video-before-publish-10943.test.ts",
  "test/writer-inputs-record-9648.test.ts",
  "test/writer-prompt.test.ts",
];

/**
 * Levantamento inicial (#7056), não exaustivo — ver docstring do módulo.
 * Adicionar aqui quando um guard novo varrer um conjunto (workers, hubs,
 * seeds, tasks, etc.) em vez de cobrir 1 arquivo.
 */
export const SET_GUARDS: readonly SetGuardRule[] = [
  {
    id: "agent-spawn-env",
    description: "arquivo de scripts/ que abre claude, agy ou codex filtra o ambiente ou está nas exceções (#17774)",
    testFiles: ["test/agent-spawn-env-guard-17774.test.ts"],
    triggerPatterns: ["scripts/**"],
    reason: "varre scripts/ inteiro: um ponto novo que abre um CLI de modelo muda o veredito sem tocar o teste",
  },
  {
    id: "unknown-flags-ratchet",
    description: "script de scripts/ que escreve recusa flag desconhecida; lista de exceções só encolhe (#16789)",
    testFiles: ["test/unknown-flags-ratchet-16789.test.ts"],
    triggerPatterns: ["scripts/**"],
    reason: "varre scripts/ inteiro: script novo, ou escrita nova num script antigo, muda o veredito sem tocar o teste",
  },
  {
    id: "safe-fetch-scan",
    description: "arquivo de scripts/ que toca a rede usa safe-fetch ou está na fixture de destino fixo (#16379)",
    testFiles: ["test/safe-fetch-scan-16379.test.ts"],
    triggerPatterns: ["scripts/**"],
    reason: "varre scripts/ inteiro: arquivo novo (ou fetch novo num arquivo sem rede) muda o veredito sem tocar o teste",
  },
  {
    id: "workers-observability-guard",
    description:
      "todo worker com main= + rota pública (custom_domain) precisa de [observability] enabled=true (#5920)",
    testFiles: ["test/workers-observability-guard.test.ts"],
    triggerPatterns: ["workers/*/wrangler.toml"],
    reason:
      "varre TODO workers/*/wrangler.toml pra decidir violação — editar/criar o wrangler.toml de UM worker " +
      "(ex: dar main= a um worker antes static-only) muda o veredito sobre TODOS, mas o teste em si nunca é tocado",
  },
  {
    id: "worker-bundle-node-only-imports",
    description:
      "nenhum worker pode alcançar fileURLToPath(import.meta.url) no bundle — varre a partir do entrypoint " +
      "de cada worker (#4318)",
    testFiles: ["test/worker-bundle-node-only-imports.test.ts"],
    triggerPatterns: ["workers/*/wrangler.toml", "workers/*/src/**"],
    reason:
      "converter um worker de static assets pra scripted (ganhar main=/src/index.ts) muda QUEM entra na " +
      "varredura — o próprio incidente de origem desta issue (#7030/PR #7038). ESCOPO HONESTO: não cobre " +
      "editar um arquivo em scripts/lib/** que já É reachable por um worker EXISTENTE (o incidente original " +
      "do #4318) — isso exigiria conhecer o grafo de imports pra saber quais scripts/lib/** afetam qual " +
      "worker, o que este mapa por PADRÃO DE PATH não calcula; cobrir só quando o CONJUNTO de workers muda " +
      "(entra/converte um worker) é o recorte deliberado desta issue",
  },
  {
    id: "hub-page-drift",
    description:
      "assets committed workers/arquivo/src/hubs/*.generated.ts + índice precisam refletir o conteúdo/meta " +
      "atuais (#4558/#4790/#5256)",
    testFiles: ["test/hub-page-drift.test.ts", "test/hub-index-page-drift.test.ts"],
    triggerPatterns: [
      "scripts/lib/hubs/**",
      "workers/arquivo/src/hubs/**",
      "scripts/build-hub-page.ts",
      "scripts/lib/shared/hub-page.ts",
      "scripts/lib/shared/hub-index-page.ts",
    ],
    reason:
      "editar o conteúdo/meta de um hub sem regenerar o .generated.ts correspondente (npx tsx " +
      "scripts/build-hub-page.ts --all) só aparece no CI completo — nenhum teste de arquivo isolado cobre",
  },
  {
    id: "seed-html-sync",
    description: "seed de cursos/livros mudou sem o HTML gerado correspondente no mesmo diff (#3105)",
    testFiles: ["test/check-seed-html-sync.test.ts"],
    triggerPatterns: ["seed/courses/**", "seed/books/**"],
    reason:
      "o teste cobre a lógica pura do check (findDriftedPairs); o sintoma real (seed sem HTML) só aparece " +
      "comparando os DOIS lados do par no mesmo diff, que é exatamente o que este mapa recalcula",
  },
  {
    id: "scheduled-tasks",
    description:
      "registro declarativo de tasks agendadas — estrutura interna + drift contra " +
      "docs/scheduled-tasks-registry.md (#4805/#5408/#4819)",
    testFiles: [
      "test/scheduled-tasks.test.ts",
      "test/scheduled-tasks-drift.test.ts",
      "test/scheduled-tasks-4819.test.ts",
      // #14121: forma do split tabela/lógica + nomes das tasks.
      "test/scheduled-tasks-table-split-14121.test.ts",
      // #12736: apêndice A do mapa de dependências do data/ sincronizado.
      "test/onedrive-dependencias-inventario-12736.test.ts",
    ],
    triggerPatterns: [
      "scripts/lib/scheduled-tasks.ts",
      "scripts/lib/scheduled-tasks-table.ts",
      "docs/scheduled-tasks-registry.md",
      "docs/onedrive-dependencias-cloudflare.md",
    ],
    reason:
      "adicionar/remover/renomear uma task no registro varre o array SCHEDULED_TASKS inteiro contra o doc — " +
      "nenhum teste de arquivo isolado cobre a task nova",
  },
  {
    id: "lib-boundary",
    description: "fronteira shared/diaria/mensal + lib→studio-ui dentro de scripts/lib (#2747)",
    testFiles: ["test/lib-boundary.test.ts"],
    triggerPatterns: ["scripts/lib/**", "scripts/studio-ui/**"],
    reason:
      "qualquer import novo dentro de scripts/lib/** pode cruzar a fronteira proibida — o teste varre TODOS " +
      "os imports do diretório inteiro a cada rodada, não só o arquivo tocado",
  },
  {
    id: "orchestrator-prompt-snapshot",
    description:
      "hash por playbook de .claude/agents/orchestrator*.md contra o snapshot committed (#634 frente C, #9709)",
    testFiles: ["test/orchestrator-prompt.test.ts"],
    // Basenames de ORCHESTRATOR_FILES (scripts/lib/orchestrator-files.ts, fonte
    // única compartilhada com o teste — #7277) viram patterns exatos sob
    // .claude/agents/. Path exato, não glob "orchestrator*.md": o array é a
    // lista real que o hash cobre, e um arquivo novo em .claude/agents/ que
    // comece com "orchestrator" mas NÃO esteja no array ainda não entra no
    // hash — apontar o guard pra ele seria um falso positivo.
    // #14929: o fallback do Stage 4 mora em context/ (orchestratorFileRepoPath).
    triggerPatterns: ORCHESTRATOR_FILES.map((f) => orchestratorFileRepoPath(f)),
    reason:
      "which-set-guards --files .claude/agents/orchestrator-stage-4.md respondia 'nenhum guard afetado' " +
      "(#7277) — o hash agregado do teste muda quando QUALQUER arquivo do conjunto muda, mas nenhum deles " +
      "isoladamente é 'o' arquivo de teste tocado, então a disciplina de #2959 não pegava. Já derrubou master " +
      "1x (PR #7271, #6767). Rodar com NODE_TEST_SNAPSHOTS=1 quando a mudança for intencional (ver docstring " +
      "de test/orchestrator-prompt.test.ts) — formatReport() não passa a env var, só nomeia o teste a rodar.",
  },
  {
    id: "stage-playbook-readers-15679",
    description:
      "testes que leem os playbooks de stage por helper (test/_helpers/stage{01,2,4}-playbook.ts) e o teto de " +
      "bytes por playbook (#9216, #14033)",
    testFiles: PLAYBOOK_READER_TESTS,
    triggerPatterns: [
      ...ORCHESTRATOR_FILES.map((f) => orchestratorFileRepoPath(f)),
      "test/_helpers/stage01-playbook.ts",
      "test/_helpers/stage2-playbook.ts",
      "test/_helpers/stage4-playbook.ts",
    ],
    reason:
      "a PR #15670 (#14599) editou orchestrator-stage-4.md, rodou os testes que CITAM o caminho e caiu em 2 " +
      "shards do CI: os testes leem o playbook por readStage4TurnPlaybook (e afins), sem citar o path, e o " +
      "stage-playbook-byte-budget-14033 soma bytes do conjunto (51.004 contra o teto de 48.500). Um grep pelo " +
      "nome do arquivo não os acha. test/which-set-guards.test.ts confere a lista contra os imports do disco",
  },
  // #14215: os 7 abaixo derrubaram ~10 ciclos de dev-fixer (medição da #14120)
  // porque o implementador não os rodava antes do push. O gatilho de cada um
  // tem a MESMA abrangência da varredura do teste (o diretório que ele percorre,
  // em qualquer profundidade), nunca uma lista de arquivos conhecidos.
  {
    id: "process-exit-fetch-guard-9911",
    description: "script em scripts/ que usa fetch não pode sair por process.exit() — usa runCli (#9911)",
    testFiles: ["test/process-exit-fetch-guard-9911.test.ts"],
    triggerPatterns: tsAnyDepth("scripts"),
    reason:
      "scanProcessExitAfterFetch percorre todo .ts de scripts/ (subdiretórios inclusos) e confere a ALLOWLIST " +
      "contra o disco — um script novo com fetch + process.exit, ou um que deixou de violar (ALLOWLIST velha), " +
      "muda o veredito sem tocar o teste",
  },
  {
    id: "fetch-body-cancel-9991",
    description:
      "script que sai por runCli/process.exitCode não descarta corpo de fetch sem cancelar (#9991/#10022)",
    testFiles: ["test/fetch-body-cancel-9991.test.ts"],
    triggerPatterns: tsAnyDepth("scripts"),
    reason:
      "scanUnconsumedBodyInExitCodeScripts percorre todo .ts de scripts/ fora de scripts/lib/ (o scanner em si " +
      "mora em scripts/lib/process-exit-fetch-scan.ts, por isso o gatilho cobre scripts/ inteiro) — um " +
      "`if (!res.ok) return` novo em qualquer script reprova o guard",
  },
  {
    id: "spawn-npx-windows-guard",
    description: 'spawn/spawnSync de "npx" sem shell: quebra no Windows — usar test/_helpers/spawn-npx.ts',
    testFiles: ["test/spawn-npx-windows-guard.test.ts"],
    // workers/ não tem .ts solto na raiz (todo worker é um subdiretório), e o
    // higiene do teste reprova pattern que não casa com nenhum arquivo real.
    triggerPatterns: [...tsAnyDepth("test"), ...tsAnyDepth("scripts"), "workers/**/*.ts"],
    reason:
      "varre todo .ts de test/, scripts/ e workers/ (fora de node_modules) — qualquer chamada nova de " +
      'spawn("npx", ...) em qualquer arquivo reprova, e o arquivo de teste nunca é tocado',
  },
  {
    id: "getarg-nullish-fallback-11472",
    description: 'getArg de cli-args.ts devolve "" quando a flag falta — `getArg(...) ?? default` nunca usa o default (#11472)',
    testFiles: ["test/getarg-nullish-fallback-11472.test.ts"],
    triggerPatterns: tsAnyDepth("scripts"),
    reason:
      "percorre recursivamente todo .ts de scripts/ que importa getArg de cli-args.ts — um script novo com " +
      "`getArg(...) ?? x` (inline ou via variável) reprova sem tocar o teste",
  },
  {
    id: "fake-gh-safety-guard-11487",
    description:
      "teste que monta gh falso na frente do PATH herdado precisa do helper test/_helpers/fake-gh.ts (#11487)",
    testFiles: ["test/fake-gh-safety-guard-11487.test.ts"],
    triggerPatterns: tsAnyDepth("test"),
    reason:
      "varre todo .ts de test/ (subdiretórios inclusos) atrás de gh falso sem o helper — um teste novo que " +
      "prepende o PATH herdado reprova, e é justamente o arquivo novo, não o guard, que aparece no diff",
  },
  {
    id: "worker-robots-txt-guard-4777",
    description: "todo Worker com host público (custom_domain) serve /robots.txt próprio (#4777)",
    testFiles: ["test/worker-robots-txt-guard-4777.test.ts"],
    triggerPatterns: [
      "workers/*/wrangler.toml",
      "workers/*/public/robots.txt",
      "workers/*/src/**",
      "scripts/lib/worker-public-hosts.ts",
      "scripts/lib/shared/robots-txt.ts",
    ],
    reason:
      "discoverWorkerPublicHosts lê o wrangler.toml de TODO worker (EXPECTED_HOSTS trava o conjunto) e, por host, " +
      "public/robots.txt ou o dispatch da rota em src/ — dar custom_domain a um worker, ou mexer no roteamento " +
      "do src/, muda o veredito sem tocar o teste",
  },
  {
    id: "workers-deploy-workflow-coverage",
    description:
      "todo worker tem deploy-{worker}.yml cujo on.push.paths cobre o próprio dir e todo módulo importado de fora " +
      "(#5531/#7117/#7118/#10637)",
    testFiles: ["test/workers-deploy-workflow-coverage.test.ts"],
    triggerPatterns: [
      "workers/*/wrangler.{toml,jsonc}",
      "workers/*/package.json",
      "package-lock.json",
      ".github/workflows/*.{yml,yaml}",
      "workers/**/*.ts",
      ...tsAnyDepth("scripts"),
    ],
    reason:
      "descobre os workers pelo wrangler, confere workflows e lockfile raiz, e calcula o fecho de imports a " +
      "partir do main de cada worker — um import novo de scripts/** no fecho de um worker precisa entrar no " +
      "paths: do deploy, e é o arquivo de scripts/, não o teste nem o workflow, que aparece no diff",
  },
];

function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Um guard cujo(s) padrão(ões) casaram com >=1 path mudado, e quais. */
export interface SetGuardHit {
  readonly ruleId: string;
  readonly description: string;
  readonly testFiles: readonly string[];
  readonly reason: string;
  readonly matchedPaths: readonly string[];
}

export interface SetGuardReport {
  readonly triggered: boolean;
  readonly hits: readonly SetGuardHit[];
  /** `testFiles` de todos os hits, deduplicado — pronto pra colar num `npm run test:file --`. */
  readonly testFilesToRun: readonly string[];
}

/**
 * Classifica um conjunto de paths alterados contra `SET_GUARDS`. PURO — não
 * consulta git, não lê disco. Paths vazios/whitespace são ignorados (saída
 * comum de `git diff --name-only`).
 */
export function matchingSetGuards(paths: readonly string[]): SetGuardReport {
  const normalized = paths.map(normalizePath).filter(Boolean);
  const hits: SetGuardHit[] = [];
  const testFilesSet = new Set<string>();
  for (const rule of SET_GUARDS) {
    const matchedPaths = normalized.filter((p) =>
      rule.triggerPatterns.some((pattern) => matchesGlob(p, pattern)),
    );
    if (matchedPaths.length === 0) continue;
    hits.push({
      ruleId: rule.id,
      description: rule.description,
      testFiles: rule.testFiles,
      reason: rule.reason,
      matchedPaths,
    });
    for (const f of rule.testFiles) testFilesSet.add(f);
  }
  return { triggered: hits.length > 0, hits, testFilesToRun: [...testFilesSet] };
}

/** Mensagem humana — o comando pronto pra rodar, não só "tem guard afetado". */
export function formatReport(report: SetGuardReport): string {
  if (!report.triggered) {
    return "which-set-guards: nenhum guard de conjunto afetado por este diff.";
  }
  const lines = report.hits.map((hit) => {
    const paths = hit.matchedPaths.map((p) => `      ${p}`).join("\n");
    return (
      `  - ${hit.ruleId}\n` +
      `      ${hit.description}\n` +
      `      por quê: ${hit.reason}\n` +
      `    path(s) que dispararam:\n${paths}`
    );
  });
  return (
    `which-set-guards: ${report.hits.length} guard(s) de conjunto afetado(s):\n${lines.join("\n")}\n\n` +
    `Rode antes do push:\n  npm run test:file -- ${report.testFilesToRun.join(" ")}`
  );
}

function gitPaths(args: readonly string[], cwd?: string): string[] {
  // `-z`: sem ele o git põe aspas e escapes em nome com acento.
  const out = execFileSync("git", [...args, "-z"], { encoding: "utf8", cwd, maxBuffer: 32 * 1024 * 1024 });
  return out.split("\0").filter(Boolean);
}

function changedPathsFromGit(base: string): string[] {
  return gitPaths(["diff", "--name-only", `${base}...HEAD`]);
}

/** Staged, não staged e não rastreados (sem os ignorados), relativos à raiz do repo. */
function workingTreePaths(): string[] {
  // `ls-files` só enxerga abaixo do cwd: roda na raiz.
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  return [
    ...gitPaths(["diff", "--name-only", "--cached"], root),
    ...gitPaths(["diff", "--name-only"], root),
    ...gitPaths(["ls-files", "--others", "--exclude-standard"], root),
  ];
}

/** `origin/master` preferido, `master` como fallback — mesmo padrão de `resolveBaseRef` em
 * `.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs`. */
function resolveDefaultBase(): string {
  for (const ref of ["origin/master", "master"]) {
    try {
      execFileSync("git", ["rev-parse", "--verify", ref], { encoding: "utf8", stdio: ["ignore", "ignore", "ignore"] });
      return ref;
    } catch {
      // tenta o próximo
    }
  }
  throw new Error(
    "não achei origin/master nem master via `git rev-parse --verify` — passe --base explicitamente ou --files.",
  );
}

function main(): void {
  const { values, flags } = parseArgs(process.argv.slice(2));
  try {
    let paths: string[];
    if (values.files !== undefined) {
      if (values.base !== undefined) {
        throw new Error(
          "--files e --base são mutuamente exclusivos — passar os dois esconde qual venceu. " +
            "Escolha um: --files para uma lista explícita, --base para derivar do git.",
        );
      }
      if (values.files.trim() === "") {
        throw new Error(
          '--files veio vazio. Isso quase sempre é um pipeline que falhou a montante, não "zero arquivos ' +
            'mudaram" — e responder "nenhum guard afetado" sobre um diff não visto é pior que não responder. ' +
            "Se a intenção é mesmo avaliar zero arquivos, não chame o script.",
        );
      }
      paths = values.files.split(",");
    } else if (values.base !== undefined) {
      paths = changedPathsFromGit(values.base);
    } else {
      paths = [...new Set([...changedPathsFromGit(resolveDefaultBase()), ...workingTreePaths()])];
    }
    const report = matchingSetGuards(paths);
    if (flags.has("json")) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(formatReport(report) + "\n");
    }
  } catch (e) {
    process.stderr.write(`which-set-guards: erro — ${(e as Error).message}\n`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
