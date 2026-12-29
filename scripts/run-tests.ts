/**
 * run-tests.ts (#6495)
 *
 * Wrapper em torno de `node --import tsx --test`. Em vez de deixar o runner
 * nativo descobrir os arquivos de teste sozinho (a chamada `node --import tsx
 * --test`, sem paths, dispara a varredura recursiva assíncrona embutida do
 * Node), este script enumera os arquivos de forma SÍNCRONA e determinística
 * (`listTestFiles`, mesma função usada pelo guard `assert-test-discovery.ts`)
 * e passa a lista já resolvida — caminhos absolutos, ordem estável — como
 * argumentos explícitos.
 *
 * Motivação (#6495): 3/3 falhas consecutivas em CI (Ubuntu/GH Actions, nunca
 * reproduzido localmente — inclusive em Linux com Node 24 idêntico ao da CI)
 * com `Error [ERR_MODULE_NOT_FOUND] ... imported from
 * {cwd-do-projeto}/` apontando pra um arquivo de teste (`test/token-usage-
 * summary.test.ts`, PR #6480) que genuinamente existia no commit testado.
 *
 * Investigação: a hipótese inicial (issue #6495) era um `process.chdir()`
 * concorrente — 3 arquivos do repo usam `process.chdir()` em testes async
 * (`test/git-sync.test.ts`, `test/clarice-2798-observability.test.ts`,
 * `test/pr-create-review-hook.test.ts`) — corrompendo a resolução relativa
 * de OUTRO arquivo de teste rodando na mesma janela. Essa hipótese foi
 * TESTADA E DESCARTADA: reproduzido localmente (Linux, Node 24.19.0, mesma
 * versão da CI) um sandbox com ~60 arquivos de teste concorrentes, um deles
 * fazendo `process.chdir()` para um tmpdir e segurando por 800ms — todos os
 * `process.cwd()` capturados no module-load e no corpo do `test()` de TODOS
 * os arquivos batem com o cwd original do projeto, em qualquer combinação de
 * `--test-concurrency` e `--test-isolation` testada (`process` — o default —
 * e `none`). O default de isolamento por processo (`--test-isolation=process`)
 * já impede esse tipo de vazamento entre arquivos: cada arquivo roda num
 * child process próprio, então `process.chdir()` num deles não é visível
 * para os outros.
 *
 * ## CAUSA RAIZ ENCONTRADA (#7736, 09/09/2026) — leia isto antes do resto
 *
 * O parágrafo abaixo especulava uma corrida na descoberta assíncrona do
 * `node --test`. **Estava errado.** A causa real foi provada em 09/09/2026
 * (#7736, corrigida na PR #7785): `test/task-runner.test.ts` chamava
 * `runScheduledTask()` sem injetar `syncCode`, e o default do parâmetro
 * opcional é o `syncCode()` REAL de `./git-sync.ts` — que rodava
 * `git checkout master` + `merge --ff-only origin/master` **na raiz do repo,
 * no meio do `npm test`**. A árvore de trabalho saía do merge ref da PR e
 * virava `master`; todo teste que rodasse DEPOIS disso lia a versão da base.
 *
 * Isso explica os sintomas: o arquivo "que genuinamente existia no commit
 * testado" era um arquivo ADICIONADO pela PR — inexistente em `master`,
 * portanto sumido do disco após o checkout. O #6783 registrou o mesmo padrão
 * 2× ("sempre em arquivo recém-criado", "batch 8 de ~9-10" — ou seja, tarde,
 * depois do checkout) e foi fechado por este achado.
 *
 * **Por que não reproduzia localmente** (medido em 09/09/2026, não deduzido —
 * a 1ª versão desta nota dizia "porque localmente se roda o arquivo isolado",
 * o que estava ERRADO: o #6495 relata explicitamente ter rodado a suíte
 * COMPLETA localmente, e `task-runner.test.ts` já existia havia ~3 semanas).
 * O discriminante é o estado do HEAD:
 *
 *   - **Local, sobre o branch `master`:** `git checkout master` é no-op e o
 *     `merge --ff-only origin/master` só avança o branch. Nenhum arquivo
 *     desaparece — não existe arquivo que só a PR tenha. Verificado: HEAD
 *     avançou, árvore limpa, sem sintoma.
 *   - **CI, sobre `refs/pull/N/merge` DESTACADO:** o mesmo `checkout master`
 *     ABANDONA o merge ref, e todo arquivo adicionado pela PR some do disco.
 *     Verificado: rodar só `task-runner.test.ts` num clone destacado move o
 *     HEAD para `master`.
 *
 * Ou seja, o discriminante nunca foi "suíte inteira vs. arquivo isolado" — é
 * "HEAD destacado num merge ref vs. HEAD sobre um branch". Sobre a
 * determinismo: dentro de uma run de CI o checkout acontece sempre, mas o
 * conjunto de arquivos AFETADOS depende de quais rodam depois dele, então o
 * efeito observado varia entre PRs (o #7736 fala em "intermitência" por isso).
 *
 * A mitigação abaixo (lista explícita de arquivos + retry) permanece: ela é
 * defensável por si e cobre outras causas de I/O do runner. Mas NÃO é mais a
 * explicação do #6495 — o guard que de fato fecha isso é
 * `test/task-runner-tree-guard-7736.test.ts`, que reprova se a suíte mover o
 * HEAD.
 *
 * ---
 *
 * Especulação original, preservada por honestidade histórica (e porque a
 * mitigação foi desenhada a partir dela):
 *
 * A causa raiz exata (provavelmente uma condição de corrida no mecanismo de
 * descoberta *assíncrona* embutido do `node --test` — que resolve cada
 * especificador de arquivo descoberto em runtime contra `process.cwd()` no
 * momento da importação, e não num instante fixo e único — combinada com a
 * pressão de I/O mais alta do runner compartilhado do GH Actions, que este
 * repo não conseguiu replicar num ambiente de desenvolvimento com recursos
 * dedicados) **não foi confirmada com certeza determinística**. Isto
 * implementa a mitigação que a própria issue #6495 autoriza como aceitável
 * nesse cenário: eliminar a dependência da descoberta implícita/assíncrona
 * do runner, substituindo por uma lista de arquivos explícita e resolvida de
 * uma vez só, ANTES de qualquer processo de teste subir. Se a causa real for
 * outra (ex.: um glitch de filesystem do runner da CI em torno de um arquivo
 * recém-criado pelo `actions/checkout`), isto não resolve a causa, mas muda
 * o mecanismo de resolução de módulo por completo — o `import()` que falhou
 * na CI resolvia um especificador relativo contra um `parentURL` de
 * diretório (`imported from {cwd}/`); aqui, cada arquivo é um path absoluto
 * já resolvido no processo pai, nunca precisando desse tipo de resolução.
 *
 * NÃO usa argv com todos os ~1400 arquivos numa única invocação de `node
 * --test` — o command-line do Windows (`CreateProcessW`) tem um teto de
 * ~32767 caracteres, e caminhos absolutos * ~1400 arquivos estoura essa
 * margem em máquinas de desenvolvimento (o editor roda localmente no
 * Windows, ver `CLAUDE.md`). Em vez disso, os arquivos são despachados em
 * BATCHES de tamanho fixo (`BATCH_SIZE`), cada um bem dentro do limite em
 * qualquer profundidade de path razoável; dentro de cada batch o `node
 * --test` ainda paraleliza normalmente (concorrência default do runner).
 * **Desde o #6877, o caminho de PRODUÇÃO (CLI) roda os batches em
 * PARALELO** — vários processos worker concorrentes, ver a seção
 * "#6877 — paralelismo de batches" mais abaixo no arquivo; a versão
 * sequencial descrita aqui (um batch de cada vez) é `runTestBatches`, ainda
 * usada como fallback e como a função que os testes deste módulo exercitam
 * diretamente. O exit code final é 1 se qualquer batch falhar; todos os
 * batches rodam até o fim (mesmo após uma falha) para reportar o quadro
 * completo, igual ao comportamento nativo de `node --test` sobre múltiplos
 * arquivos.
 *
 * Args extras de CLI (`npm test -- --test-name-pattern X --update-snapshots`,
 * usado por `test/orchestrator-prompt.test.ts` e `test/ds-golden-*.test.ts`
 * pra regravar goldens) são repassados a TODOS os batches — funciona porque
 * `--test-name-pattern` filtra por nome de teste, não por arquivo, e roda
 * igual em cada invocação.
 *
 * ## Retry de `ERR_MODULE_NOT_FOUND` (#6495)
 *
 * A mitigação acima (descoberta explícita, síncrona, ANTES de qualquer
 * processo filho) não eliminou o flake — reincidiu 2× DEPOIS de estar em
 * vigor (PR #6480 antes dela existir; PR #6782, `test/track-quality-
 * report.test.ts`, DEPOIS, no head sha que já tinha `run-tests.ts`). A
 * investigação ao vivo (#6495, comentário 260830) descartou a hipótese que
 * motivou a mitigação original (descoberta assíncrona do `node --test`
 * nativo) — o arquivo é encontrado pelo processo PAI (senão não seria
 * passado como argumento) e falha no `import()` do processo FILHO. Restou
 * um padrão: as únicas 2 ocorrências reais foram sempre em arquivo de teste
 * NOVO, adicionado pelo próprio PR.
 *
 * **ATUALIZAÇÃO (#7736, 09/09/2026): a "hipótese líder" que este parágrafo
 * registrava — glitch de filesystem do `actions/checkout` — foi DERRUBADA.**
 * Ver "CAUSA RAIZ ENCONTRADA" no topo deste arquivo: era
 * `task-runner.test.ts` rodando `git checkout master` na raiz do repo no meio
 * da suíte, o que faz exatamente o arquivo "adicionado pelo próprio PR" sumir
 * do disco. O padrão que esta seção observou estava certo; a explicação, não.
 * NÃO leia o texto abaixo como diagnóstico vigente — ele é mantido só porque
 * foi o que justificou a mitigação.
 *
 * Enquanto a causa raiz exata não é isolada, este wrapper aplica a
 * mitigação PRAGMÁTICA autorizada pela própria issue: é um erro de
 * INFRAESTRUTURA do runner, não um teste real falhando (o sumário do
 * `node:test` mostra `fail 0` — nenhuma asserção quebrou, só o `import()`
 * de um arquivo que existe) — então um retry automático do batch específico
 * é seguro. Critério de `shouldRetryBatch` — os DOIS precisam ser
 * verdadeiros:
 *   1. o batch falhou (`status !== 0`);
 *   2. o stdout/stderr combinado contém `ERR_MODULE_NOT_FOUND`.
 *
 * **Havia um 3º critério (`fail 0` no sumário do `node:test`) e ele foi
 * REMOVIDO no #6857 — ver o docblock de `shouldRetryBatch` para a medição
 * que o derrubou.** Este parágrafo o descrevia como vigente até o #6783
 * (03/09/2026), afirmando que o retry "não mascara falha de teste real
 * porque só dispara quando o `node:test` confirma zero falhas". Essa
 * garantia deixou de valer no #6857 e o texto continuou aqui — quem lesse
 * este bloco (o primeiro do arquivo a explicar o retry) sairia com uma
 * garantia de segurança que o código não dá mais.
 *
 * O que de fato protege hoje, sem o `fail 0`: (a) `ERR_MODULE_NOT_FOUND` é
 * sempre o filho falhando ao resolver um import que o PAI já confirmou
 * existir, nunca uma asserção quebrada; e (b) **só UM retry por batch** —
 * se o 2º run falhar de novo, o batch conta como falha definitiva. Uma
 * falha de teste REAL e determinística no mesmo batch reprova nas duas
 * corridas — e a falha PASSA ADIANTE, não é escondida. O resíduo honesto é o caso estreito de uma falha real
 * que seja ELA MESMA intermitente e caia justo no batch que teve o crash de
 * módulo — aí o retry pode escondê-la. Risco aceito e agora escrito, em vez
 * de negado por um critério que não existe mais.
 *
 * **Marcador contável (#6783).** Quando o retry dispara, sai no stderr uma
 * linha própria antes da mensagem humana:
 *
 *     RUN_TESTS_MODULE_FLAKE batch={label} arquivos={N} modulo={caminho}
 *
 * A #6783 registrou o 2º data point do flake e pediu mais dados. O gargalo
 * nunca foi o flake ser raro — era cada ocorrência exigir que alguém
 * reparasse num log de CI e escrevesse uma issue à mão; foi assim que se
 * chegou a 2 em meses. Com o marcador, contar vira:
 *
 *     gh run list --workflow=ci.yml --limit 50 --json databaseId -q '.[].databaseId' \
 *       | while read -r id; do gh run view "$id" --log 2>/dev/null \
 *           | grep -c RUN_TESTS_MODULE_FLAKE; done
 *
 * O MÓDULO que falhou sai junto porque é o dado que separa as hipóteses: as
 * ocorrências conhecidas foram sempre em arquivo NOVO do próprio PR, e é
 * isso que sustenta a hipótese líder (glitch do `actions/checkout` em torno
 * de arquivo recém-materializado). Frequência medida vale mais que a 3ª
 * anedota.
 *
 * Efeito colateral necessário: `stdio` deixou de ser `"inherit"` e passou a
 * ser capturado (`"pipe"`) — só assim dá pra inspecionar o output ANTES de
 * decidir se retry. Pra não perder a visibilidade de progresso do `npm test`
 * (útil localmente e no log da CI), o buffer capturado é escrito em
 * `process.stdout`/`process.stderr` logo após cada batch terminar — a
 * saída para de ser char-a-char em tempo real e passa a ser por BATCH
 * (ainda long antes do fim de todos os batches, só não intercalada dentro
 * de um único batch), troca aceitável pelo ganho de poder decidir o retry.
 *
 * ## #6822 — hang silencioso vira VERDE FALSO (defeito distinto do #6495)
 *
 * Medido ao vivo 2×: (a) PR #6782, 3/3 tentativas de CI travando ~5-7min em
 * `test/alarm-issues.test.ts` sem `ERR_MODULE_NOT_FOUND` no log — sintoma de
 * hang (promise pendente / chamada sem timeout), não de crash de módulo; (b)
 * PR #6830 (`d559013d`), MESMA assinatura de hang, mas o job `test` saiu
 * `conclusion: success` **apesar de 2 `assert.equal(11, 12)` genuinamente
 * quebrados** em `test/use-melhor-curation.test.ts` — arquivo que nunca
 * chegou a rodar porque o batch morreu antes, e o exit code não-zero desse
 * batch se perdeu no caminho.
 *
 * Duas lacunas concretas, ambas fechadas abaixo:
 *
 * 1. **Nenhum timeout por batch.** `spawnSync` sem `timeout` bloqueia o
 *    processo pai indefinidamente se o `node --test` do batch travar — nada
 *    força o kill, e o único motivo dos hangs observados terem terminado
 *    (~5-7min depois, sem nenhuma linha de log no meio) foi algum mecanismo
 *    fora deste script (provavelmente do próprio runner do GH Actions).
 *    Agora `runOne` passa `timeout: batchTimeoutMs` (default
 *    `DEFAULT_BATCH_TIMEOUT_MS`, generoso vs. a duração normal observada de
 *    um batch — ~40-90s) + `killSignal: "SIGKILL"` (garante que o processo
 *    trave morre de verdade, nunca ignora SIGTERM). Antes de despachar cada
 *    batch, a lista de arquivos candidatos é logada (`stdout.write`) — não
 *    identifica qual arquivo exato travou (o `node --test` roda o batch
 *    inteiro numa única invocação), mas reduz o universo de suspeitos pra
 *    bisecção manual (#6822, ainda em aberto como Defeito B).
 *
 * 2. **Resultado ausente contava como bom.** O agregador só olhava
 *    `result.status`. Se o batch morre (kill por timeout/sinal externo) OU
 *    termina sem imprimir o sumário final do `node:test` (`# fail N` / `ℹ
 *    fail N` — ver `FAIL_SUMMARY_RE`), isso agora é FALHA DURA,
 *    independente do que `status` diga — nunca mais um "não sei" vira
 *    "passou". `runTestBatches` também soma quantos arquivos tiveram um
 *    sumário genuíno confirmado (`completedFiles`) e compara contra
 *    `files.length` (a mesma contagem que `scripts/assert-test-discovery.ts`,
 *    o `pretest`, produz via `listTestFiles` compartilhado) — cobertura
 *    incompleta é reportada e força `exitCode = 1`, mesmo que cada batch
 *    individualmente já tenha marcado sua própria falha (defesa em
 *    profundidade, não o único caminho pra pegar o caso).
 *
 * Investigação adicional pedida pela issue: `process.exit(...)` era chamado
 * imediatamente após `runTestBatches` retornar, sem esperar o flush do
 * último `stdout.write`/`stderr.write` — em pipes não-TTY (o caso da CI),
 * escritas grandes do Node podem ser assíncronas, e `process.exit()`
 * síncrono pode truncar a cauda do buffer antes dela sair. Não é a causa
 * comprovada do gap de vários minutos (o gap é tempo real de hang, não
 * output pendente), mas é um bug real e independente — corrigido trocando
 * `process.exit(code)` por `process.exitCode = code` (deixa o processo
 * sair naturalmente depois do event loop drenar as escritas pendentes, sem
 * segurar a saída se não houver mais nenhum handle ativo).
 *
 * ## #7337 — sumário AGREGADO, distinto do sumário nativo por batch
 *
 * Achado ao vivo na PR #7333 (03/09/2026, mesma rodada dos #7250/#7294/
 * #7285/#7320 — "resumo que afirma saúde sem ter medido o conjunto todo"):
 * cada batch imprime o próprio sumário `node:test` (`ℹ fail N`/`# fail N`),
 * e só o do ÚLTIMO batch fica visível no rodapé do log. Quando um batch
 * ANTERIOR falha e o último passa, o rodapé mostra `fail 0` seguido de
 * `exit code 1` — o exit code está certo, mas o número que qualquer leitor
 * vê primeiro mente por ESCOPO (é verdade só pro último batch), não por
 * bug. Enganou 2 sessões independentes que leram esse rodapé e concluíram
 * "a falha está fora do node:test" — as duas hipóteses derivadas dessa
 * premissa estavam erradas.
 *
 * `processChunkedBatches` agora soma `pass`/`fail` de TODOS os batches
 * (`totalPass`/`totalFail`) e mantém `failedBatches` — o rótulo de cada
 * batch que terminou como falha, com ou sem sumário reconhecível
 * (`formatAggregateSummary` formata a linha final). `runTestBatches`
 * imprime essa linha sempre, no caminho feliz e no de falha — é a única
 * linha do log garantida a refletir a rodada inteira, nunca só o último
 * batch impresso. O caminho paralelo (`runTestBatchesParallel`) soma o
 * mesmo agregado de TODOS os workers antes de imprimir — sem isso, o
 * problema de origem continuaria, só que multiplicado por worker em vez de
 * por batch sequencial.
 *
 * ## #8549 — o `RESUMO AGREGADO` do #7337 ainda podia mentir, por STREAM
 *
 * O #7337 (acima) resolveu "só o sumário do último BATCH fica visível" —
 * mas deixou passar uma 2ª forma do mesmo engano, achada ao vivo em duas
 * PRs distintas (#8545, #8546, overnight 260920b, sempre `fail 0`/`exit 1`
 * no rodapé, com o nome do "último teste" mudando a cada run): o
 * `RESUMO AGREGADO` do caminho PARALELO (`runTestBatchesParallel`) ia pra
 * `process.stderr`, enquanto TODO o ruído de cada batch — incluindo o
 * sumário CRU `ℹ tests/suites/pass/fail` que o `node:test` imprime sozinho
 * ao fim de cada batch, via `emit()` em `processChunkedBatches` — vai pra
 * `process.stdout`. `stdout` e `stderr` são streams/fds INDEPENDENTES, sem
 * ordenação garantida entre si quando um consumidor externo (log do GH
 * Actions, terminal) as intercala por ordem de CHEGADA. Investigado ao vivo
 * via `gh api .../actions/jobs/{id}/logs` do run que reprovou o #8545: o
 * `RESUMO AGREGADO` correto (`fail 1`, nomeando o batch culpado) já estava
 * no log ~20 mil linhas e ~0,8s ANTES do fim real — só que `stdout`, com
 * volume MUITO maior (dezenas de workers concorrentes escrevendo o output
 * verboso de milhares de testes), ainda tinha bytes em trânsito bem depois
 * de `stderr` (quase sem tráfego) já ter drenado. O ÚLTIMO bloco visível no
 * log acabava sendo o sumário CRU de QUALQUER batch que por acaso fosse o
 * último a terminar de drenar seu `stdout` — quase sempre um batch SAUDÁVEL
 * (`fail 0`, a maioria passa), porque não há relação nenhuma entre "qual
 * batch tem o resultado certo" e "qual batch termina de imprimir por
 * último" quando workers concorrem pelo mesmo pipe. Isso também explica por
 * que "o teste que aparece por último muda a cada run" (comentário do
 * editor na issue): é literalmente aleatório, depende de qual worker vence
 * a corrida de I/O daquela execução — nunca foi sobre QUAL teste, porque
 * não há teste nenhum "vazando" nada.
 *
 * O exit code SEMPRE esteve certo (o #7337 já garantia isso via
 * `finalizeExitCode`); só a última linha VISÍVEL enganava, por estar na
 * stream errada. Fix: a linha final de `runTestBatchesParallel` (e o
 * argumento de stream que `finalizeExitCode` usa nesse caminho) passou de
 * `process.stderr` pra `process.stdout` — a MESMA stream que carrega todo
 * o ruído dos workers. Isso não é só "trocar de canal por estética": streams
 * `Writable` do Node enfileiram escritas em ordem FIFO estrita, e
 * `runWorker` só resolve a Promise no evento `'close'` (#7430) — que só
 * dispara depois que TODA escrita daquele worker no `stdout` compartilhado
 * já foi ENFILEIRADA (mesmo que ainda não fisicamente drenada pro SO).
 * Como `Promise.all` espera todos os workers fecharem antes da linha final
 * ser escrita, escrevê-la na MESMA stream garante — por construção, não por
 * timing — que ela sai depois de tudo mais. Ver o teste "REGRESSÃO (#8549)"
 * em `test/run-tests.test.ts`, que reusa o fixture de drenagem do #7430
 * pra provar a propriedade estrutural (mesma stream ⇒ ordem correta); a
 * reprodução do timing exato sob carga real de CI (múltiplos workers
 * disputando o mesmo pipe do SO) não é praticável num teste rápido — risco
 * aceito e documentado, não fingido como coberto.
 */
import { spawnSync, fork, type ChildProcess, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { fileURLToPath } from "node:url";
import { availableParallelism, constants as osConstants, setPriority } from "node:os";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { useRunTmpDir } from "./lib/run-tmpdir.ts";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { listTestFiles } from "./assert-test-discovery.ts";
import { isMainModule, getArg, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { withTestSuiteBarrier } from "./lib/test-suite-preload.mjs";
refuseDryRunEntrypoint(import.meta.url, "run-tests.ts"); // #17821

/** Batches de 150 arquivos: bem abaixo do teto de ~32767 chars do Windows
 *  mesmo com paths absolutos longos (150 × ~150 chars ≈ 22.500), com folga
 *  suficiente pra não precisar recalibrar a cada arquivo novo no repo. */
export const BATCH_SIZE = 150;

/** #6877 (achado ao vivo, escrevendo o teste de integração real deste
 *  módulo): `node:test` marca o processo em que está rodando com
 *  `NODE_TEST_CONTEXT`/`NODE_TEST_WORKER_ID` (env vars internas do próprio
 *  Node) — `spawnSync`/`fork` herdam `process.env` por padrão, então um
 *  processo que já roda DENTRO de um `node --test` (ex: este próprio módulo
 *  sendo exercitado por `test/run-tests.test.ts`, ou qualquer wrapper de CI
 *  que algum dia rode `npm test` a partir de um contexto de teste já ativo)
 *  propaga essas vars pro GRANDCHILD que `runOne`/`bisectHangingBatch`
 *  disparam (`node --test <batch>`) — o Node detecta a marca herdada e
 *  imprime `"run() is being called recursively within a test file. skipping
 *  running files."`, e o batch/sub-lista sai sem rodar NENHUM teste (sumário
 *  ausente, tratado corretamente como falha pelo #6822 — mas silenciosa na
 *  causa: sem isto, alguém vendo "sem sumário" ia procurar hang, não
 *  herança de env). Nunca acontece no caminho de produção normal (`npm test`
 *  não roda dentro de outro `node --test`), mas o teste de integração real
 *  do #6877 (que precisa rodar `node --test` de dentro da própria suíte pra
 *  provar o `fork()`) expôs exatamente esse cenário — corrigido na fonte
 *  (nunca propagar a marca), não contornado só no teste. */
export function cleanChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { NODE_TEST_CONTEXT: _ctx, NODE_TEST_WORKER_ID: _wid, ...rest } = env;
  return rest;
}

/** #16506: variável de credencial, por SEGMENTO do nome (`GIT_AUTHOR_NAME` e
 *  `SSH_AUTH_SOCK` não casam). Os nomes exatos cobrem credencial sem segmento
 *  revelador no nome. */
const CREDENTIAL_SEGMENT_RE = /(^|_)(KEY|APIKEY|TOKEN|SECRET|PASS|PAT|PASSWORD|PASSWD|PWD_SECRET|COOKIE|CREDENTIAL|CREDENTIALS|DSN|WEBHOOK)(_|$)/i;
const CREDENTIAL_NAMES = new Set([
  "GOOGLE_ADS_SERVICE_ACCOUNT_JSON",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLIENT_ID",
  "APOIA_SE_API_SECRET",
  "MAKE_LINKEDIN_WEBHOOK_URL",
]);

export function isCredentialEnvName(name: string): boolean {
  // `GIT_CONFIG_KEY_n` é o NOME de uma opção do git: tirar só ele e deixar
  // `GIT_CONFIG_COUNT`/`VALUE_n` faz todo `git` sair 128.
  if (/^GIT_CONFIG_KEY_\d+$/.test(name)) return false;
  return CREDENTIAL_NAMES.has(name) || CREDENTIAL_SEGMENT_RE.test(name);
}

/** #16506: ambiente dos processos de teste — `cleanChildEnv` sem credencial
 *  nenhuma e com a barreira da suíte (marca, `.env` fora, preload de rede e
 *  `data/`, diretório de segredos e cache de token vazios). Máquina com `.env` carregado no shell roda como a CI. */
export function suiteChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(cleanChildEnv(env)).filter(([name]) => !isCredentialEnvName(name)));
  // #17776: a suíte rodada dentro da cadeia noturna não pode anotar no registro de falhas dela.
  delete kept.DIARIA_DOTENV_FAILURE_FILE;
  delete kept.DIARIA_DOTENV_WORKTREES;
  return withTestSuiteBarrier(kept);
}

/** #7753: `SpawnSyncOptions` do `@types/node` não declara `detached` (só
 *  `SpawnOptions`, o tipo do `spawn` assíncrono, tem esse campo) — mas o
 *  runtime do Node HONRA `detached: true` em `spawnSync` de qualquer forma
 *  (mesma chamada `uv_spawn` por baixo dos dois; confirmado ao vivo:
 *  `spawnSync` com `detached: true` torna o processo líder de um novo grupo
 *  POSIX igual ao `spawn` assíncrono). Este alias só existe pra passar o
 *  campo pelo type-checker sem `as any` — atribuir a uma variável tipada
 *  (em vez de um objeto literal inline) evita o "excess property check" do
 *  TS sem enfraquecer o resto da tipagem de `SpawnSyncOptions`. */
type SpawnSyncOptionsDetached = SpawnSyncOptionsWithStringEncoding & { detached?: boolean };

/** #7934: opções de isolamento de processo pro `spawnSync` de cada batch.
 *
 *  `detached` só fora do Windows. No POSIX ele é o que torna o batch líder
 *  de um grupo de processos, e é o grupo que o `killProcessTree` mata (#7753).
 *  No Windows não existe grupo POSIX: `killProcessTree` usa `taskkill /T`,
 *  que segue a árvore por PID, e `detached` só tira o console herdado do
 *  filho. Sem console, o batch e cada neto do `--test-isolation=process`
 *  alocavam um console PRÓPRIO e visível — a fila de janelas de terminal que
 *  o editor via a cada `npm test`.
 *
 *  `windowsHide` em todo spawn: filho que precisar criar console cria sem
 *  janela, e os netos herdam esse console escondido. No-op fora do Windows. */
export function batchSpawnIsolation(platform: NodeJS.Platform = process.platform): { detached: boolean; windowsHide: true } {
  return { detached: platform !== "win32", windowsHide: true };
}

/** #7753: `spawnSync` com `timeout`+`killSignal` manda o sinal só para o
 *  processo FILHO direto (`node --test <batch>`) — mas o runner nativo roda
 *  com `--test-isolation=process` (default), ou seja 1 processo NETO por
 *  arquivo do batch. O SIGKILL do timeout mata o pai; os netos sobrevivem,
 *  são reparentados pro `init`/`systemd --user` e ficam rodando pra sempre
 *  (medido ao vivo: 11 órfãos de ~4,7 dias, `load average` 2,6× o número de
 *  cores). Este helper mata a ÁRVORE inteira, não só o PID isolado —
 *  chamado depois de `spawn(...)` sempre que `runOne`/`bisectHangingBatch`
 *  passam `detached: true` (o que os torna líder de um novo grupo de
 *  processos POSIX; os netos herdam esse mesmo pgid por padrão, então
 *  `-pid` alcança todos eles).
 *
 *  POSIX: `process.kill(-pid, signal)` — pid negativo é a convenção do
 *  kernel pra "grupo de processos inteiro", não um PID isolado.
 *  Windows: não existe grupo de processo POSIX — `detached` só cria um
 *  console group próprio. Usa `taskkill /T /F /PID <pid>` (mata a árvore
 *  inteira), **sempre por PID, nunca por nome de imagem** (`node.exe` de
 *  outra sessão morreria junto — ver #6982).
 *
 *  Idempotente/best-effort: se o grupo já não existe mais (processo já
 *  reaped, sem netos, ou já matamos antes), o erro (ESRCH no POSIX; exit
 *  code não-zero do `taskkill`, ex: "not found") é engolido — o objetivo é
 *  garantir que não sobrou nada, não provar que havia algo pra matar. */
export function killProcessTree(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    } catch {
      // best-effort — ver docstring acima.
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH (grupo já não existe) ou EPERM — best-effort, ver docstring acima.
  }
}

/** #7753: `true` quando o `result` de um `spawn(...)` indica que o processo
 *  foi morto pelo mecanismo de timeout — via `error.code === "ETIMEDOUT"`
 *  (`spawnSync` reporta assim na maioria das plataformas, #6833 P3) OU via
 *  `result.signal` batendo com o `killSignal` configurado (caminho que
 *  `spawnSync` também usa em algumas combinações de SO/versão do Node).
 *  Extraído pra decidir, num único lugar, quando vale a pena chamar
 *  `killProcessTree` — nunca depois de um batch que terminou normalmente. */
export function wasKilledByTimeout(result: ReturnType<typeof spawnSync>, killSignal: NodeJS.Signals): boolean {
  const timedOut = Boolean(result.error) && (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const killedBySignal = result.signal === killSignal;
  return timedOut || killedBySignal;
}

/** #7875: prioridade de CPU da suíte. **NÃO reduz concorrência** — reduzir
 *  foi MEDIDO e reprovou (ver a tabela em `docs/run-tests-concurrency.md`):
 *  cair de 80 pra 40 processos em voo deixou a rodada 2,5× mais lenta e fez
 *  4 batches estourarem `DEFAULT_BATCH_TIMEOUT_MS`. A suíte é pesada em I/O,
 *  então o oversubscribe compra sobreposição real; o problema nunca foi o
 *  NÚMERO de processos, e sim eles disputarem CPU de igual pra igual com o
 *  trabalho interativo do editor.
 *
 *  Prioridade resolve exatamente isso e só isso: a suíte continua usando a
 *  máquina inteira quando ela está ociosa (zero custo de wall clock), mas
 *  qualquer coisa interativa — terminal, editor, browser — preempta. É a
 *  diferença entre "100% de CPU" (esperado numa suíte) e "máquina travada"
 *  (o que o editor relatou).
 *
 *  #7934: fora do CI a concorrência passou a ter teto mesmo assim, por
 *  escolha do editor e não por desempenho — ver `resolveConcurrencyPlan`.
 *
 *  Escape hatch: `RUN_TESTS_PRIORITY=normal` desliga; `low` desce mais.
 *  Fail-soft — `setPriority` lança EACCES/EPERM em alguns ambientes (sandbox,
 *  container sem CAP_SYS_NICE) e isso nunca pode derrubar a suíte. */
export function resolvePriority(raw: string | undefined): number | null {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "normal":
      return null; // desligado — mantém a prioridade herdada
    case "low":
      return osConstants.priority.PRIORITY_LOW;
    case "":
    case "below-normal":
      return osConstants.priority.PRIORITY_BELOW_NORMAL;
    default:
      return osConstants.priority.PRIORITY_BELOW_NORMAL;
  }
}

/** #7875: aplica `resolvePriority` ao processo atual, best-effort. Exportada
 *  pra teste; o CLI chama uma vez, antes de qualquer fork/spawn. */
export function lowerOwnPriority(env: NodeJS.ProcessEnv = process.env): boolean {
  const target = resolvePriority(env.RUN_TESTS_PRIORITY);
  if (target === null) return false;
  try {
    setPriority(0, target);
    return true;
  } catch {
    // Sem permissão pra renice (container sem CAP_SYS_NICE, política de SO):
    // seguir em prioridade normal é degradação aceitável — a suíte roda
    // igual, só não cede CPU. Derrubar a rodada por isso seria pior.
    return false;
  }
}

/** #7934: processos de teste em voo por CPU, fora do CI, somando todos os
 *  workers — o regime anterior era `4 × (nCPU-1)`. Decisão do editor
 *  (10/09/2026): prefere a suíte local mais lenta a ela ocupar a máquina
 *  inteira, principalmente no Zenbook e no 300, que têm bem menos núcleos que
 *  o Neo. `0.5` e não `1`: medido no Neo, 1 processo por núcleo ainda deixava
 *  a CPU em 78% de média (86% no regime antigo) — a suíte é I/O-bound, então
 *  só abaixo de 1 por núcleo sobra CPU de fato. */
export const LOCAL_PROCS_PER_CPU = 0.5;

export interface ConcurrencyPlan {
  /** `--test-concurrency` de cada worker; `null` = não passar a flag (default do Node). */
  perWorker: number | null;
  /** Multiplicador do teto de tempo do batch — mesma razão em que a concorrência caiu. */
  timeoutScale: number;
  /** Processos de teste em voo somando os workers, pro log. */
  total: number | null;
}

/** #7934: quantos processos de teste cada worker pode rodar ao mesmo tempo.
 *
 *  O #7875 mediu que cortar a concorrência pela metade estourou os batches
 *  contra o teto FIXO de 300 s. O teto do batch agora escala na mesma razão
 *  (`timeoutScale`): o batch pode demorar mais, mas não é morto por isso.
 *
 *  - `CI` definido e sem `RUN_TESTS_MAX_PROCS` → nada muda (runner dedicado,
 *    ninguém usando a máquina).
 *  - `RUN_TESTS_MAX_PROCS=N` → teto explícito, vale inclusive no CI.
 *  - `--test-concurrency` já nos args → quem chamou decidiu; nada muda.
 *  - Default local → `LOCAL_PROCS_PER_CPU × nCPU`, dividido entre os workers.
 *
 *  O default do Node, com `--test-isolation=process`, é `nCPU - 1` por
 *  `node --test`. Teto que não fica abaixo disso não muda nada e devolve o
 *  plano vazio. */
export function resolveConcurrencyPlan(
  env: NodeJS.ProcessEnv,
  cpus: number,
  workers: number,
  extraArgs: readonly string[] = [],
): ConcurrencyPlan {
  const none: ConcurrencyPlan = { perWorker: null, timeoutScale: 1, total: null };
  if (extraArgs.some((a) => a.startsWith("--test-concurrency"))) return none;
  const safeCpus = Number.isFinite(cpus) && cpus > 0 ? Math.floor(cpus) : 1;
  const safeWorkers = Number.isFinite(workers) && workers > 0 ? Math.floor(workers) : 1;
  const explicit = Number((env.RUN_TESTS_MAX_PROCS ?? "").trim());
  let total: number;
  if (Number.isFinite(explicit) && explicit > 0) {
    total = Math.floor(explicit);
  } else if (env.CI && env.CI.trim().toLowerCase() !== "false" && env.CI.trim() !== "0") {
    return none;
  } else {
    total = Math.max(1, Math.floor(LOCAL_PROCS_PER_CPU * safeCpus));
  }
  const perWorker = Math.max(1, Math.floor(total / safeWorkers));
  const nodeDefault = Math.max(1, safeCpus - 1);
  if (perWorker >= nodeDefault) return none;
  return { perWorker, timeoutScale: nodeDefault / perWorker, total: perWorker * safeWorkers };
}

/** Pure: parte uma lista em batches de tamanho `size` (último pode ser menor). */
export function chunk<T>(items: T[], size: number): T[][] {
  if (size <= 0) throw new Error(`chunk: size deve ser > 0, recebeu ${size}`);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * #14003 — shard da suíte entre vários runners do CI.
 *
 * O `ci.yml` roda o `npm test` em N jobs de `matrix`; cada job passa
 * `RUN_TESTS_SHARD_INDEX` (1..N) e `RUN_TESTS_SHARD_TOTAL` (N), e este
 * script roda só a fatia daquele índice. A partição é por HASH do caminho
 * relativo do arquivo (separador `/`), não pela posição na lista: um arquivo
 * novo só cai num shard e não desloca os outros, e a fatia de um arquivo é a
 * mesma em qualquer máquina ou checkout. Cada arquivo cai em exatamente um
 * shard (a função é total: todo hash tem um resto `mod N`), então a união
 * das N fatias é a suíte inteira, sem sobreposição. O preço é o balanceamento
 * só aproximado por contagem de arquivos, não por tempo.
 *
 * Sem as duas variáveis, roda a suíte inteira (uso local e `weekly-e2e.yml`).
 * Só uma das duas, valor não inteiro ou índice fora de 1..N é erro: um shard
 * mal configurado que rodasse tudo, ou nada, em silêncio é exatamente a
 * classe do #6991 (gate verde sem a cobertura que diz ter).
 */
export interface ShardSpec {
  /** 1-based. */
  index: number;
  total: number;
}

const SHARD_INT_RE = /^\d+$/;

/** Pure: lê o shard do ambiente. `null` = sem shard (suíte inteira).
 *  Lança em configuração parcial ou inválida. */
export function parseShardSpec(env: NodeJS.ProcessEnv = process.env): ShardSpec | null {
  const rawIndex = env.RUN_TESTS_SHARD_INDEX?.trim() ?? "";
  const rawTotal = env.RUN_TESTS_SHARD_TOTAL?.trim() ?? "";
  if (rawIndex === "" && rawTotal === "") return null;
  if (rawIndex === "" || rawTotal === "") {
    throw new Error(
      `RUN_TESTS_SHARD_INDEX e RUN_TESTS_SHARD_TOTAL vão juntos (recebido INDEX=${JSON.stringify(rawIndex)}, TOTAL=${JSON.stringify(rawTotal)}) (#14003)`,
    );
  }
  if (!SHARD_INT_RE.test(rawIndex) || !SHARD_INT_RE.test(rawTotal)) {
    throw new Error(`shard inválido: INDEX=${rawIndex} TOTAL=${rawTotal} — os dois precisam ser inteiros (#14003)`);
  }
  const index = Number(rawIndex);
  const total = Number(rawTotal);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`shard inválido: INDEX=${index} fora de 1..${total} (#14003)`);
  }
  return { index, total };
}

/** Pure: shard (1-based) de um caminho relativo, estável por hash. */
export function shardOfPath(relPath: string, total: number): number {
  if (!Number.isInteger(total) || total < 1) throw new Error(`shardOfPath: total deve ser inteiro >= 1, recebeu ${total}`);
  // `\` → `/`: o `relative()` do Windows usa `\`, e o hash tem que dar o
  // mesmo shard nas duas plataformas.
  const normalized = relPath.replace(/\\/g, "/");
  const digest = createHash("sha1").update(normalized).digest();
  return (digest.readUInt32BE(0) % total) + 1;
}

/** Pure: filtra `files` (absolutos, sob `root`) para a fatia de `spec`,
 *  preservando a ordem original. `spec` nulo devolve a lista inteira. */
export function selectShardFiles(files: string[], root: string, spec: ShardSpec | null): string[] {
  if (spec === null) return files;
  return files.filter((f) => shardOfPath(relative(root, f), spec.total) === spec.index);
}

export interface RunTestsOptions {
  /** Arquivos de teste já resolvidos (paths absolutos). */
  files: string[];
  /** Args extras repassados a cada invocação de `node --test` (ex: `--test-name-pattern`). */
  extraArgs?: string[];
  /** Tamanho do batch — default `BATCH_SIZE`. */
  batchSize?: number;
  /** Injeção de dependência pra teste — default `child_process.spawnSync`. */
  spawn?: typeof spawnSync;
  /** Injeção de saída pra teste — default `process.stdout`/`process.stderr`. */
  stdout?: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
  /** #6822: teto de tempo por batch (ms) — default `DEFAULT_BATCH_TIMEOUT_MS`. */
  batchTimeoutMs?: number;
  /** #6822 (Defeito B): teto por rodada de bisecção (ms) — default
   *  `DEFAULT_BISECT_TIMEOUT_MS`. */
  bisectTimeoutMs?: number;
  /** #6822 (Defeito B): orçamento total de bisecção (ms) — default
   *  `DEFAULT_BISECT_BUDGET_MS`. `0` desliga a bisecção inteiramente
   *  (volta ao comportamento anterior: só a lista crua do batch). */
  bisectBudgetMs?: number;
  /** #7736: espera (ms) antes do retry de `shouldRetryBatch` — default
   *  `DEFAULT_RETRY_DELAY_MS`. `0` desliga a espera (retry imediato). */
  retryDelayMs?: number;
  /** #7736: injeção de dependência pra teste — default `sleepSync`. */
  sleepFn?: (ms: number) => void;
}

/** #6822: teto por batch — bem acima da duração normal observada (~40-90s
 *  por batch de 150 arquivos), mas finito: sem isso, um batch travado
 *  bloqueia `spawnSync` (e portanto o processo pai inteiro) indefinidamente.
 *  Overridável via `RUN_TESTS_BATCH_TIMEOUT_MS` (ms) sem precisar editar
 *  código — útil pra apertar o teto ao bissecar o Defeito B (#6822). */
export const DEFAULT_BATCH_TIMEOUT_MS = (() => {
  const raw = process.env.RUN_TESTS_BATCH_TIMEOUT_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5 * 60 * 1000;
})();

/** Casa a assinatura de erro do #6495 — nunca uma falha de teste real, é o
 *  `import()` do processo filho do `node --test` falhando pra um arquivo
 *  que o processo PAI já confirmou existir (foi ele quem enumerou e passou
 *  como argumento). */
const ERR_MODULE_NOT_FOUND_RE = /ERR_MODULE_NOT_FOUND/;

/** #7736: assinatura COLATERAL do mesmo evento que `ERR_MODULE_NOT_FOUND_RE`
 *  captura — medida ao vivo na PR #7735 (mesma run, mesmo batch): um arquivo
 *  `.test.ts` que outro teste enumerou via `readdirSync` (ex:
 *  `spawn-npx-windows-guard.test.ts`, que varre `test/` inteiro) e tentou
 *  ler em seguida com `readFileSync`/`open` deu `ENOENT` — um dirent listado
 *  e ilegível logo depois só se explica pelo arquivo ter sumido do disco
 *  DURANTE a run (ver issue #7736, comentário "a evidência unifica os dois
 *  sintomas"). Diferente de `ERR_MODULE_NOT_FOUND_RE`, que só pega o
 *  processo filho falhando ao IMPORTAR um arquivo do próprio batch, esta
 *  assinatura pega um teste QUALQUER (mesmo de outro batch) tropeçando no
 *  mesmo desaparecimento ao LER um `.test.ts` como dado (não como módulo).
 *  Precisa da frase completa do erro de `fs` do Node MAIS um path entre
 *  aspas terminando em `.test.ts` — não casa com fixtures que só mencionam
 *  "ENOENT" ou nomes de arquivo `.test.ts` fora desse formato exato
 *  (checado contra a suíte inteira antes de aplicar: nenhum teste hoje
 *  produz essa frase completa como fixture). */
const VANISHED_TEST_FILE_RE = /ENOENT:\s*no such file or directory,\s*open\s+'([^']*\.test\.ts)'/;

/** Casa a linha de sumário final do `node:test` — reporter `spec` (local,
 *  TTY) usa prefixo `ℹ`; reporter `tap` (CI, sem TTY) usa `#`. Pega a
 *  ÚLTIMA ocorrência de `fail N` ancorada em início/fim de linha — nunca a
 *  palavra "fail" solta no NOME de um teste individual. */
const FAIL_SUMMARY_RE = /^(?:ℹ|#)\s*fail\s+(\d+)\s*$/gim;

/** Pure: extrai a contagem `fail N` do sumário final do `node:test` no
 *  output combinado de um batch. `null` quando nenhum sumário reconhecível
 *  é encontrado (formato de reporter inesperado — trata como "não sei",
 *  nunca como fail 0). */
export function parseFailCount(output: string): number | null {
  FAIL_SUMMARY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let last: number | null = null;
  while ((match = FAIL_SUMMARY_RE.exec(output)) !== null) {
    last = Number(match[1]);
  }
  return last;
}

/** Pure (#6822): `true` só quando o output contém um sumário final
 *  reconhecível do `node:test` (mesma regra de `parseFailCount` — `null`
 *  vira `false`). Um batch sem isso NUNCA terminou de rodar de verdade,
 *  mesmo que `status` volte 0 — ver "Defeito A" na docstring do módulo. */
export function hasTestSummary(output: string): boolean {
  return parseFailCount(output) !== null;
}

/** Casa a linha `pass N` do sumário final do `node:test` — mesma forma de
 *  `FAIL_SUMMARY_RE` (reporter `spec` usa `ℹ`, `tap` usa `#`). #7337: usada
 *  junto com `parseFailCount` para compor o sumário AGREGADO de todos os
 *  batches — sem isto, só dava pra somar falhas, não o total de testes que
 *  de fato passaram. */
const PASS_SUMMARY_RE = /^(?:ℹ|#)\s*pass\s+(\d+)\s*$/gim;

/** Pure: extrai a contagem `pass N` do sumário final do `node:test`, mesma
 *  regra/limitações de `parseFailCount` (última ocorrência ancorada em
 *  início/fim de linha; `null` quando não reconhecido). */
export function parsePassCount(output: string): number | null {
  PASS_SUMMARY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let last: number | null = null;
  while ((match = PASS_SUMMARY_RE.exec(output)) !== null) {
    last = Number(match[1]);
  }
  return last;
}

/** #12848: um arquivo de teste cujo PROCESSO morreu fora do fluxo do
 *  node:test (SIGSEGV de código nativo, SIGKILL do OOM killer,
 *  `process.exit` perdido, `process.exitCode` setado) aparece no reporter
 *  `spec` só como `'test failed'` na linha 1:1 do arquivo, sem sinal nem
 *  código de saída. O reporter `tap` traz os dois campos (`exitCode`,
 *  `signal`) no bloco YAML do `not ok` do arquivo, com `failureType:
 *  'testCodeFailure'`. Por isso cada batch roda com um 2º reporter `tap`
 *  gravando num arquivo temporário (a saída do `spec` no stdout fica
 *  idêntica), e este parser extrai dali o que o `spec` descarta. */
export interface FileExitDiagnostic {
  /** Caminho do arquivo de teste (do campo `location`, sem `:linha:coluna`). */
  file: string;
  exitCode: number | null;
  signal: string | null;
}

/** Marcador estável e greppável da linha de diagnóstico (#12848). */
export const FILE_EXIT_MARKER = "RUN_TESTS_FILE_EXIT";

/** Pure: valor escalar YAML do jeito que o reporter `tap` do node:test o
 *  escreve (`~` = null, string entre aspas simples com `''` de escape, ou
 *  número cru). */
function parseTapYamlScalar(raw: string): string | number | null {
  const v = raw.trim();
  if (v === "~" || v === "null" || v === "") return null;
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1).replace(/''/g, "'");
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) return v.slice(1, -1);
  if (/^-?\d+$/.test(v)) return Number(v);
  return v;
}

const TAP_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v" };

/** Desfaz o escape do reporter `tap` do Node (`\\` → `\`, `\#` → `#`,
 *  `\n` → quebra de linha…), aplicado a nomes e a `location` (#13738): no
 *  Windows o caminho saía com a barra dobrada (`C:\\Users\\…`) e nunca batia
 *  com o arquivo do batch. */
function unescapeTapText(s: string): string {
  return s.replace(/\\(.)/g, (_, c: string) => TAP_ESCAPES[c] ?? c);
}

/** Pure (#12848): extrai do output do reporter `tap` os `not ok` cujo
 *  processo do arquivo morreu — `failureType: 'testCodeFailure'` com
 *  `exitCode` ou `signal` não-nulo. Falha comum de asserção também tem
 *  `failureType: 'testCodeFailure'`, mas sem esses dois campos, e fica de
 *  fora. Só lê as chaves do nível do bloco YAML (mesma indentação do
 *  `---`), nunca chaves aninhadas de um `error`/`stack` multilinha. TAP
 *  truncado (batch morto no meio) devolve o que der para ler. */
export function parseTapFileExits(tap: string): FileExitDiagnostic[] {
  const lines = tap.split(/\r?\n/);
  const out: FileExitDiagnostic[] = [];
  for (let i = 0; i < lines.length; i++) {
    const notOk = /^(\s*)not ok \d+(?: - (.*))?$/.exec(lines[i]);
    if (!notOk) continue;
    const open = /^(\s*)---\s*$/.exec(lines[i + 1] ?? "");
    if (!open) continue;
    const indent = open[1];
    const fields = new Map<string, string | number | null>();
    let j = i + 2;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (line.trimEnd() === `${indent}...`) break;
      const kv = /^(\s*)([A-Za-z_]\w*):(?:\s(.*))?$/.exec(line);
      if (kv && kv[1] === indent) fields.set(kv[2], parseTapYamlScalar(kv[3] ?? ""));
    }
    i = j;
    if (fields.get("failureType") !== "testCodeFailure") continue;
    const exitCodeRaw = fields.get("exitCode");
    const signalRaw = fields.get("signal");
    const exitCode = typeof exitCodeRaw === "number" ? exitCodeRaw : null;
    const signal = typeof signalRaw === "string" ? signalRaw : null;
    if (exitCode === null && signal === null) continue;
    const location = fields.get("location");
    const file =
      typeof location === "string" && location
        ? unescapeTapText(location.replace(/:\d+:\d+$/, ""))
        : unescapeTapText((notOk[2] ?? "(arquivo não identificado)").trim());
    out.push({ file, exitCode, signal });
  }
  return out;
}

/** Pure (#12848): uma linha por arquivo morto, com marcador greppável. */
export function formatFileExitDiagnostics(label: string, exits: FileExitDiagnostic[]): string {
  return exits
    .map(
      (e) =>
        `${FILE_EXIT_MARKER} batch=${label} arquivo=${e.file} signal=${e.signal ?? "null"} exitCode=${e.exitCode ?? "null"}\n` +
        `run-tests: ${label} — o processo do arquivo ${e.file} morreu fora do node:test ` +
        (e.signal ? `por sinal ${e.signal}` : `com exit code ${e.exitCode}`) +
        ` (o reporter spec mostra só 'test failed', #12848).\n`,
    )
    .join("");
}

/** Pure (#12848): flags de reporter do batch. Quem chamou já escolheu um
 *  reporter (`--test-reporter` nos args extras) → nada é acrescentado, a
 *  escolha dele vale como antes. Senão, repete EXPLICITAMENTE o reporter
 *  default do node:test no stdout (passar qualquer `--test-reporter`
 *  desliga o default implícito) e acrescenta o `tap` no arquivo. Default
 *  num filho com stdout em pipe: `spec` desde o Node 23, `tap` antes. */
export function fileExitReporterArgs(
  extraArgs: readonly string[],
  tapPath: string,
  nodeMajor: number = Number(process.versions.node.split(".")[0]),
): string[] {
  if (extraArgs.some((a) => a === "--test-reporter" || a.startsWith("--test-reporter=") || a.startsWith("--test-reporter-destination"))) {
    return [];
  }
  const stdoutReporter = nodeMajor >= 23 ? "spec" : "tap";
  return [
    `--test-reporter=${stdoutReporter}`,
    "--test-reporter-destination=stdout",
    "--test-reporter=tap",
    `--test-reporter-destination=${tapPath}`,
  ];
}

/** Pure: decide se um batch que falhou merece 1 retry — critérios do #6495,
 *  alargados pelo #6857 e pelo #7736. Precisam ser verdadeiros: status != 0
 *  e (`ERR_MODULE_NOT_FOUND` OU a assinatura colateral de arquivo `.test.ts`
 *  sumido — `VANISHED_TEST_FILE_RE`) presente no output combinado.
 *
 *  #6857 (achado ao vivo 31/08/2026, PR #6855, 2 tentativas consecutivas,
 *  mesmo arquivo nas duas): a versão original também exigia `fail 0` no
 *  sumário — a leitura de que o crash SEMPRE zera a contagem de falhas do
 *  batch. Falso: quando o `ERR_MODULE_NOT_FOUND` acontece no MEIO do batch
 *  (outros arquivos já rodaram e concluíram antes do crash), o node:test
 *  soma esse próprio crash como 1 falha no sumário (`ℹ fail 1`), então
 *  `fail 0` nunca bate e o retry não disparava — CI ficava vermelho por
 *  infra, exigindo `gh run rerun --failed` manual toda vez. A assinatura
 *  `ERR_MODULE_NOT_FOUND` sozinha já é suficiente: é sempre o processo
 *  filho falhando ao resolver um import de um arquivo que o PAI já
 *  confirmou existir (ele quem enumerou e passou como argumento) — nunca
 *  uma asserção de teste real, então não faz sentido gatear por `fail`.
 *
 *  #7736 (achado ao vivo 09/09/2026, PR #7735): o mesmo evento de fundo
 *  (arquivo tocado pela PR sumindo/revertendo DURANTE a run — mecanismo
 *  ainda não confirmado, ver a issue) também aparece como um teste
 *  QUALQUER falhando com `ENOENT` ao LER (não importar) um `.test.ts` que
 *  ele mesmo enumerou momentos antes — sem `ERR_MODULE_NOT_FOUND` nenhum
 *  nesse batch específico, porque o arquivo não é um módulo sendo
 *  importado, é dado sendo lido. `VANISHED_TEST_FILE_RE` cobre esse caso
 *  colateral. Confiança MÉDIA, não alta — a causa raiz do #7736 segue sob
 *  investigação (ver PR #7758, instrumentação de estado da árvore); esta é
 *  a mitigação mais provável documentada na issue, não uma correção
 *  confirmada. Risco aceito: uma falha REAL e determinística nesse formato
 *  exato de mensagem (nenhuma conhecida hoje na suíte, checado ao aplicar
 *  este regex) seria mascarada por 1 retry — mesmo risco residual que o
 *  `ERR_MODULE_NOT_FOUND` já aceita acima. */
export function shouldRetryBatch(output: string, status: number | null): boolean {
  if ((status ?? 1) === 0) return false;
  return ERR_MODULE_NOT_FOUND_RE.test(output) || VANISHED_TEST_FILE_RE.test(output);
}

/** #7736: espera curta ANTES do retry de `shouldRetryBatch` — o retry
 *  imediato já existia (#6495) e, medido ao vivo na PR #7735, falhou de
 *  novo 2 de 3 vezes com o mesmo sintoma, sem nenhuma mudança de código
 *  entre as tentativas ("é corrida, não defeito determinístico" — comentário
 *  da issue). Se o evento de fundo for uma janela de tempo genuína (glitch
 *  de filesystem do runner em torno de `actions/checkout`, ou qualquer outra
 *  coisa que se autocorrija — a issue segue sem confirmar qual), um retry
 *  disparado no MESMO instante que o primeiro falhou tem chance real de
 *  cair na mesma janela; dar um respiro aumenta a chance do retry acontecer
 *  DEPOIS dela fechar. Overridável via `RUN_TESTS_RETRY_DELAY_MS` (ms);
 *  `0` desliga a espera (volta ao retry imediato de sempre). Default 2s —
 *  pequeno o bastante pra não pesar no wall-clock do CI mesmo se disparar
 *  em vários batches, grande o bastante pra não ser ruído perto da duração
 *  normal de um batch (~40-90s). Confiança BAIXA de que isto move a agulha
 *  — é a mitigação mais barata e menos arriscada disponível enquanto a
 *  causa raiz não é confirmada (ver PR #7758), não uma correção. */
export const DEFAULT_RETRY_DELAY_MS = (() => {
  const raw = process.env.RUN_TESTS_RETRY_DELAY_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 2000;
})();

/** Pausa síncrona real via `Atomics.wait` sobre um `SharedArrayBuffer` —
 *  mesmo idioma já usado em `scripts/lib/task-runner.ts` (`sleepSync`) e
 *  `scripts/lib/file-lock.ts`. Necessário aqui porque `processChunkedBatches`
 *  é síncrono de ponta a ponta (usa `spawnSync`), então não há como usar
 *  `await`/Promise sem reescrever a cadeia de chamada inteira. Injetável via
 *  `sleepFn` nas opções pra testes não pagarem o tempo real de espera. */
export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** #6822 (Defeito B): teto por RODADA de bisecção — bem menor que
 *  `batchTimeoutMs` de propósito, porque uma sub-lista de N/2 arquivos deve
 *  rodar em fração do tempo normal de um batch saudável (~40-90s pra 150
 *  arquivos). Overridável via `RUN_TESTS_BISECT_TIMEOUT_MS`. Uma sub-lista
 *  perto do teto por ser genuinamente lenta (não travada) pode aparecer como
 *  falso positivo — por isso o resultado da bisecção é sempre rotulado
 *  "candidato", nunca "causa comprovada" (ver `BisectResult`). */
export const DEFAULT_BISECT_TIMEOUT_MS = (() => {
  const raw = process.env.RUN_TESTS_BISECT_TIMEOUT_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 90 * 1000;
})();

/** #6822 (Defeito B): orçamento TOTAL de tempo pra bisecção inteira de um
 *  batch travado — sem isso, um batch onde CADA arquivo trava sozinho (caso
 *  patológico, nunca observado, mas não impossível) recursaria até 2N-1
 *  spawns e multiplicaria o próprio hang que está tentando diagnosticar.
 *  Overridável via `RUN_TESTS_BISECT_BUDGET_MS`. */
export const DEFAULT_BISECT_BUDGET_MS = (() => {
  const raw = process.env.RUN_TESTS_BISECT_BUDGET_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10 * 60 * 1000;
})();

/** Resultado de `bisectHangingBatch` — three-way, nunca colapsa incerteza em
 *  "limpo" ou "culpado":
 *   - `clean`: rodou com sumário válido dentro do `subTimeoutMs` reduzido —
 *     não reproduziu o problema quando isolado deste jeito.
 *   - `hanging`: já não deu pra reduzir mais (lista de 1) e AINDA ASSIM não
 *     produziu sumário — candidato forte, mas rotulado "candidato" no
 *     output porque um arquivo genuinamente lento sozinho pode bater o
 *     mesmo sintoma sem ser bug de hang.
 *   - `inconclusive`: a bisecção não terminou de isolar (orçamento total
 *     estourou antes) — pode ser reflexo de CONTENÇÃO DE RECURSO entre
 *     arquivos concorrentes (o hang só se manifesta com vizinhos certos
 *     rodando ao mesmo tempo, e bissecar reduz a concorrência junto com o
 *     tamanho da lista) — nunca reportar como "limpo" só por falta de
 *     tempo pra confirmar. */
export interface BisectResult {
  clean: string[];
  hanging: string[];
  inconclusive: string[];
}

/** #6822 (Defeito B): re-roda recursivamente metades cada vez menores do
 *  batch que travou, com um teto de tempo bem mais curto por rodada, até
 *  isolar o(s) arquivo(s) que reproduzem o hang sozinhos — ou esgotar o
 *  orçamento total tentando. Só é chamado no caminho de FALHA (batch morto
 *  por timeout/sinal, spawn com ETIMEDOUT, ou sem sumário do node:test) —
 *  nunca no caminho feliz, então o custo extra só existe quando já há CI
 *  vermelho de qualquer forma. `deadline` (epoch ms) é injetável pra teste
 *  determinístico; default é `Date.now() + budgetMs` na 1ª chamada. */
export function bisectHangingBatch(
  batch: string[],
  spawn: typeof spawnSync,
  extraArgs: string[],
  subTimeoutMs: number,
  deadline: number,
): BisectResult {
  if (batch.length === 0) return { clean: [], hanging: [], inconclusive: [] };
  if (Date.now() >= deadline) {
    return { clean: [], hanging: [], inconclusive: [...batch] };
  }
  const bisectSpawnOpts: SpawnSyncOptionsDetached = {
    encoding: "utf8",
    stdio: ["inherit", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
    timeout: subTimeoutMs,
    killSignal: "SIGKILL",
    // #7753: líder de um novo grupo de processos — ver docstring de
    // `killProcessTree`, chamada logo abaixo pra alcançar os netos do
    // `--test-isolation=process` que o SIGKILL do timeout, sozinho, não mata.
    // #7934: só no POSIX; no Windows `detached` abria uma janela por batch.
    ...batchSpawnIsolation(),
    env: suiteChildEnv(),
  };
  const result = spawn(process.execPath, ["--import", "tsx", "--test", ...extraArgs, ...batch], bisectSpawnOpts);
  const spawnTimedOut = Boolean(result.error) && (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const killedBySignal = Boolean(result.signal);
  if (spawnTimedOut || killedBySignal) killProcessTree(result.pid, "SIGKILL");
  const out = result.stdout ? String(result.stdout) : "";
  const err = result.stderr ? String(result.stderr) : "";
  const combined = `${out}\n${err}`;
  const noSummary = !result.error && !hasTestSummary(combined);
  const reproducedHere = spawnTimedOut || killedBySignal || noSummary;
  if (!reproducedHere) {
    // Sumário válido dentro do teto reduzido: esta sub-lista não reproduziu
    // o sintoma isolada — todo mundo aqui volta como "clean".
    return { clean: [...batch], hanging: [], inconclusive: [] };
  }
  if (batch.length === 1) {
    return { clean: [], hanging: [...batch], inconclusive: [] };
  }
  const mid = Math.ceil(batch.length / 2);
  const left = bisectHangingBatch(batch.slice(0, mid), spawn, extraArgs, subTimeoutMs, deadline);
  const right = bisectHangingBatch(batch.slice(mid), spawn, extraArgs, subTimeoutMs, deadline);
  return {
    clean: [...left.clean, ...right.clean],
    hanging: [...left.hanging, ...right.hanging],
    inconclusive: [...left.inconclusive, ...right.inconclusive],
  };
}

/** Formata o resultado de `bisectHangingBatch` pra uma linha de log —
 *  centraliza a mensagem pros 3 call sites de `processChunkedBatches`
 *  (#6877: extraída de `runTestBatches`, mesmos 3 call sites — spawn
 *  ETIMEDOUT, morte por sinal, sem sumário) que hoje só imprimem a lista
 *  crua do batch inteiro. */
export function formatBisectResult(result: BisectResult): string {
  const parts: string[] = [];
  if (result.hanging.length > 0) {
    parts.push(`candidato(s) forte(s) ao hang (travou mesmo isolado): ${result.hanging.join(", ")}`);
  }
  if (result.inconclusive.length > 0) {
    parts.push(
      `não isolado (orçamento de bisecção esgotado — pode ser contenção de recurso entre arquivos concorrentes, não travamento de 1 arquivo sozinho): ${result.inconclusive.join(", ")}`,
    );
  }
  if (parts.length === 0) {
    return "bisecção não reproduziu o hang em nenhuma sub-lista isolada — sintoma pode depender de concorrência/ordem que a bisecção não preserva.";
  }
  return parts.join(" | ");
}

/** Subconjunto de `RunTestsOptions` que `processChunkedBatches` precisa —
 *  tudo MENOS `files`/`batchSize` (o caller já fez o `chunk`). Extraído pro
 *  #6877: o mesmo processamento sequencial de uma lista de batches roda
 *  tanto no caminho single-process (`runTestBatches`, batches = TODOS)
 *  quanto dentro de cada worker do caminho paralelo (batches = só a fatia
 *  daquele worker) — sem duplicar a lógica de retry/timeout/bisecção. */
export interface ProcessChunkedBatchesOptions {
  extraArgs?: string[];
  spawn?: typeof spawnSync;
  stdout?: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
  batchTimeoutMs?: number;
  bisectTimeoutMs?: number;
  bisectBudgetMs?: number;
  /** #7736: espera (ms) antes do retry de `shouldRetryBatch` — default
   *  `DEFAULT_RETRY_DELAY_MS`. */
  retryDelayMs?: number;
  /** #7736: injeção de dependência pra teste — default `sleepSync`. */
  sleepFn?: (ms: number) => void;
  /** #6877: rótulo do batch no log inclui "grupo N" quando rodando dentro
   *  de um worker paralelo (só pra legibilidade do log combinado — não
   *  afeta nenhuma decisão). `undefined` no caminho single-process
   *  (comportamento idêntico ao de antes do #6877). */
  labelPrefix?: string;
  /** #12848: grava um 2º reporter `tap` por batch num arquivo temporário e,
   *  quando o batch falha, imprime `exitCode`/`signal` de cada arquivo cujo
   *  processo morreu (ver `parseTapFileExits`). Default: ligado com o
   *  `spawnSync` real, desligado com `spawn` injetado (os fakes dos testes
   *  leem `args.slice(3)` como o batch e não escrevem TAP nenhum). */
  fileExitDiagnostics?: boolean;
}

export interface ProcessChunkedBatchesResult {
  exitCode: number;
  /** Quantos arquivos tiveram um sumário GENUÍNO do node:test confirmado
   *  (batch terminou de rodar, passou ou falhou — os dois contam). Comparado
   *  pelo CALLER contra o total esperado — este função não conhece o total
   *  geral quando roda só a fatia de um worker. */
  completedFiles: number;
  /** #7337: soma de `pass N` de todo batch que produziu um sumário válido
   *  do node:test (batches sem sumário — timeout, sinal, spawn error — não
   *  contribuem, porque não há contagem confiável pra somar). */
  totalPass: number;
  /** #7337: soma de `fail N` de todo batch que produziu um sumário válido. */
  totalFail: number;
  /** #7337: rótulo (mesmo texto usado no log, ex: "batch 3/10") de cada
   *  batch que terminou como falha — inclusive quando não há sumário
   *  (timeout/sinal/spawn error/cobertura ausente). É esta lista, agregada
   *  ao final da rodada, que resolve o problema de origem: o sumário nativo
   *  do node:test só reflete o ÚLTIMO batch impresso, então um batch
   *  anterior que falhou fica invisível se o último passar. */
  failedBatches: string[];
}

/** Processa uma lista JÁ CHUNKADA de batches, sequencialmente — mesma lógica
 *  de retry (#6495/#6857), timeout+SIGKILL e bisecção de hang (#6822) que
 *  `runTestBatches` sempre teve, agora reutilizável pelo caminho paralelo do
 *  #6877 (cada worker chama isto só com a sua fatia de batches). NÃO faz o
 *  check final de `completedFiles === total esperado` — isso é
 *  responsabilidade do CALLER, que é quem sabe o total (a fatia de um
 *  worker sozinho nunca bate com `files.length` inteiro). */
export function processChunkedBatches(
  batches: string[][],
  opts: ProcessChunkedBatchesOptions = {},
): ProcessChunkedBatchesResult {
  const {
    extraArgs = [],
    spawn = spawnSync,
    stdout = process.stdout,
    stderr = process.stderr,
    batchTimeoutMs = DEFAULT_BATCH_TIMEOUT_MS,
    bisectTimeoutMs = DEFAULT_BISECT_TIMEOUT_MS,
    bisectBudgetMs = DEFAULT_BISECT_BUDGET_MS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    sleepFn = sleepSync,
    labelPrefix,
  } = opts;
  const fileExitDiagnostics = opts.fileExitDiagnostics ?? spawn === spawnSync;
  /** #12848: arquivos TAP criados pelas tentativas do batch corrente; o
   *  último é o da tentativa cujo `result` vale. Apagados ao fim de cada
   *  batch. */
  let tapPaths: string[] = [];
  let tapSeq = 0;
  /** #6822 (Defeito B): tenta isolar o(s) arquivo(s) culpado(s) de um batch
   *  que não produziu sumário — só roda se houver orçamento (`bisectBudgetMs
   *  > 0`); escreve o resultado formatado em `stderr` como uma linha extra,
   *  sem alterar `exitCode` (a falha do batch já foi decidida pelo caller).
   *  Isolado numa closure porque os 3 call sites (e o retry do #7387)
   *  dividem o mesmo SALDO de orçamento por CHAMADA (não por batch — não vale
   *  a pena dar orçamento cheio de novo pra cada ocorrência dentro da mesma
   *  rodada de CI/worker). */
  //
  // #14816: o orçamento é um SALDO consumido só pelo tempo gasto em
  // retry/bisecção, não um prazo contado do início da chamada. Com o prazo
  // (`Date.now() + bisectBudgetMs` fixado aqui), o 1º batch que estourava o
  // próprio teto já encontrava o orçamento vencido sempre que `batchTimeoutMs`
  // ≥ `bisectBudgetMs` — no CI, 900s (já escalado, #7934) contra 600s —, e o
  // retry do #7387 nunca rodava: "falha ao spawnar" com 0 testes falhos, só
  // destravado por rerun manual (PR #14779, run 47352867952). O saldo é a
  // mesma conta que `computeWorkerTimeoutMs` já faz (soma dos tetos dos
  // batches + `bisectBudgetMs` inteiro pro diagnóstico), então o teto do
  // worker continua valendo.
  let bisectBudgetLeftMs = Math.max(0, bisectBudgetMs);
  const spendBisectBudget = <T>(fn: () => T): T => {
    const t0 = Date.now();
    try {
      return fn();
    } finally {
      bisectBudgetLeftMs = Math.max(0, bisectBudgetLeftMs - (Date.now() - t0));
    }
  };
  const tryBisect = (batch: string[]): string => {
    if (bisectBudgetMs <= 0) {
      return `candidatos ao hang (bisecção desligada — RUN_TESTS_BISECT_BUDGET_MS=0): ${batch.join(", ")}`;
    }
    const result = spendBisectBudget(() => bisectHangingBatch(batch, spawn, extraArgs, bisectTimeoutMs, Date.now() + bisectBudgetLeftMs));
    return formatBisectResult(result);
  };
  let exitCode = 0;
  let completedFiles = 0;
  // #7337: agregação distinta do sumário nativo do node:test — este arquivo
  // já rodava vários batches, mas nada somava pass/fail entre eles nem
  // nomeava quais falharam ao final; quem lesse só o rodapé do log via o
  // sumário do ÚLTIMO batch, que mente por escopo (não por bug) quando um
  // batch anterior falhou e o último passou.
  let totalPass = 0;
  let totalFail = 0;
  const failedBatches: string[] = [];

  // #7387: aceita um teto de tempo OPCIONAL distinto de `batchTimeoutMs` —
  // usado só pelo retry de spawn ETIMEDOUT abaixo, pra caber dentro do
  // orçamento de bisecção já reservado (nunca soma tempo novo ao teto do
  // worker, ver `computeWorkerTimeoutMs`). Sem argumento, comportamento
  // idêntico ao de sempre.
  const runOne = (batch: string[], timeoutMs: number = batchTimeoutMs) => {
    const spawnOpts: SpawnSyncOptionsDetached = {
      encoding: "utf8",
      stdio: ["inherit", "pipe", "pipe"],
      // Review #6807 (P1, confiança alta): sem isto, o default de 1 MB do
      // Node estoura fácil com BATCH_SIZE=150 e 200+ console.log já na
      // suíte — o spawn falha com result.error ANTES do retry (#6495) ter
      // chance de rodar, transformando um batch 100% verde num falso
      // "falha ao spawnar". maxBuffer generoso (não Infinity — string de
      // tamanho ilimitado ainda pode estourar heap em runner com pouca
      // RAM); 256 MB é folga larga sobre qualquer batch observado até hoje.
      maxBuffer: 256 * 1024 * 1024,
      // #6822: sem isto, um batch travado (hang sem crash, ver docstring do
      // módulo) bloqueia `spawnSync` — e portanto o processo pai — pra
      // sempre. SIGKILL (não o SIGTERM default) porque um processo já preso
      // numa promise pendente pode ignorar SIGTERM.
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      // #7753: líder de um novo grupo de processos — sem isto, o SIGKILL
      // do timeout acima alcança só este processo direto (`node --test`),
      // nunca os netos que `--test-isolation=process` (default do runner
      // nativo) spawna — 1 por arquivo do batch. Ver docstring de
      // `killProcessTree`, chamada logo abaixo.
      // #7934: só no POSIX; no Windows `detached` abria uma janela por batch.
      ...batchSpawnIsolation(),
      // #6877 — ver docstring de `cleanChildEnv`: nunca propagar
      // NODE_TEST_CONTEXT/NODE_TEST_WORKER_ID herdados (processo pai já
      // rodando dentro de outro `node --test`) pro batch, senão o `--test`
      // deste grandchild se recusa a rodar ("run() called recursively").
      env: suiteChildEnv(),
    };
    let reporterArgs: string[] = [];
    if (fileExitDiagnostics) {
      const tapPath = join(tmpdir(), `run-tests-12848-${process.pid}-${Date.now()}-${tapSeq++}.tap`);
      reporterArgs = fileExitReporterArgs(extraArgs, tapPath);
      if (reporterArgs.length > 0) tapPaths.push(tapPath);
    }
    const result = spawn(process.execPath, ["--import", "tsx", "--test", ...extraArgs, ...reporterArgs, ...batch], spawnOpts);
    // #7753: batch morto por timeout (ETIMEDOUT no spawn, ou `result.signal`
    // batendo com o killSignal) — mata o GRUPO inteiro, não só este PID,
    // pra não vazar os netos do runner. Best-effort/idempotente (ver
    // docstring de `killProcessTree`) — nunca dispara em batch saudável.
    if (wasKilledByTimeout(result, "SIGKILL")) {
      killProcessTree(result.pid, "SIGKILL");
    }
    return result;
  };

  /** `spawn` está tipado como `typeof spawnSync` (assinatura genérica) —
   *  na prática, com `encoding: "utf8"` sempre passado em `runOne`, o
   *  runtime devolve `string`, mas o TS não estreita o overload através da
   *  variável injetada. `String(...)` normaliza sem custo (já é string em
   *  produção; só formaliza o tipo). */
  const toText = (v: string | Buffer | null | undefined): string => (v ? String(v) : "");

  const emit = (result: ReturnType<typeof spawnSync>) => {
    const out = toText(result.stdout);
    const err = toText(result.stderr);
    if (out) stdout.write(out);
    if (err) stderr.write(err);
  };

  /** #12848: lê o TAP da última tentativa do batch e imprime exitCode/signal
   *  de cada arquivo cujo processo morreu. Best-effort: TAP ausente ou
   *  ilegível não muda nada além de não haver linha extra. */
  const reportFileExits = (label: string): void => {
    const tapPath = tapPaths[tapPaths.length - 1];
    if (!tapPath) return;
    let tap = "";
    try {
      tap = readFileSync(tapPath, "utf8");
    } catch {
      return;
    }
    const exits = parseTapFileExits(tap);
    if (exits.length > 0) stderr.write(`\n${formatFileExitDiagnostics(label, exits)}`);
  };

  const processBatch = (batch: string[], idx: number): void => {
    const label = labelPrefix ? `${labelPrefix} batch ${idx + 1}/${batches.length}` : `batch ${idx + 1}/${batches.length}`;
    // #6822 (Defeito B, instrumentação): loga os candidatos ANTES de
    // despachar — se este batch travar, o próximo hang já sai com o
    // universo de arquivos suspeitos no log, sem precisar esperar o
    // arquivo aparecer no output (que é justamente o que não acontece
    // quando o batch trava).
    stdout.write(`\nrun-tests: despachando ${label} (${batch.length} arquivos): ${batch.join(", ")}\n`);

    let result = runOne(batch);
    if (result.error) {
      // Review #6833 (P2, confiança alta): antes deste fix, `emit(result)`
      // só rodava DEPOIS deste branch — descartando qualquer stdout/stderr
      // parcial que o batch tenha produzido antes de `spawnSync` matá-lo
      // (confirmado ao vivo: um `ETIMEDOUT` ainda vem com o output emitido
      // até o momento do kill). Esse parcial é justamente o dado mais
      // valioso pra bissecar o Defeito B — reduz o universo de suspeitos do
      // batch inteiro pro(s) arquivo(s) cujo output já apareceu antes do
      // corte. Emitir ANTES de decidir a mensagem de erro preserva isso.
      emit(result);
      // Review #6833 (P3, confiança alta): checar `error.code` (propriedade
      // estruturada e estável do Node) em vez de regex sobre `error.message`
      // (string livre — `"spawnSync <path> ETIMEDOUT"` embute o path
      // resolvido do executável, formato não-contratual entre versões).
      const isTimeout = (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
      // #7387 (achado ao vivo: ≥5 PRs na mesma rodada overnight 260903,
      // recorrência confirmada via #7416/#7455) — spawnSync ETIMEDOUT sempre
      // resolvido por 1 `gh run rerun --failed` manual, nunca uma falha de
      // teste real reproduzida na bisecção. Mesma assinatura de "erro de
      // infra do runner, não de teste" que #6495/#6857 já tratam pra
      // ERR_MODULE_NOT_FOUND — 1 retry automático da RODADA INTEIRA antes de
      // declarar falha dura, evitando o rerun manual quando é timing/
      // contenção transiente. Orçamento vem do MESMO saldo que a
      // bisecção usaria (`bisectBudgetLeftMs`, #14816; nunca soma tempo novo ao teto do worker —
      // `computeWorkerTimeoutMs` já reserva `bisectBudgetMs` pro pior caso de
      // diagnóstico de um batch travado; isto só troca "gastar tudo
      // bissecando" por "gastar um retry primeiro, bissecar só se ele também
      // falhar"). Sem orçamento sobrando (`bisectBudgetMs` já esgotado por
      // batches anteriores do mesmo grupo): pula direto pro caminho antigo.
      const remainingBudgetMs = isTimeout ? bisectBudgetLeftMs : 0;
      if (isTimeout && remainingBudgetMs > 1000) {
        const retryTimeoutMs = Math.min(batchTimeoutMs, remainingBudgetMs);
        stderr.write(
          `\nrun-tests: ${label} spawn ETIMEDOUT (${batchTimeoutMs}ms) — retentando UMA vez com teto de ${retryTimeoutMs}ms (#7387/#14816, erro de infra do runner, não de teste) antes de bissecar...\n`,
        );
        const retry = spendBisectBudget(() => runOne(batch, retryTimeoutMs));
        if (!retry.error) {
          // Retry limpo: segue o fluxo normal abaixo (emit + checks de
          // status/sinal/sumário) como se tivesse sido a única tentativa.
          result = retry;
        } else {
          emit(retry);
          // #11447: sempre pelo `stderr` injetado, nunca `console.error` —
          // ver o comentário do branch `else` logo abaixo.
          stderr.write(
            `\nrun-tests: falha ao spawnar ${label} (${batch.length} arquivos) mesmo após retry: ${retry.error.message} (timeout de ${batchTimeoutMs}ms — ${tryBisect(batch)})\n`,
          );
          exitCode = 1;
          failedBatches.push(`${label} (falha ao spawnar, retry esgotado)`);
          return;
        }
      } else {
        const suffix = isTimeout
          ? ` (timeout de ${batchTimeoutMs}ms — ${tryBisect(batch)})`
          : "";
        // #11447: `stderr` injetado, nunca `console.error`. O `console.error`
        // ignorava o sink que o teste passa e escrevia as mensagens dos
        // FIXTURES de test/run-tests.test.ts ("falha ao spawnar ... /hang.test.ts
        // ETIMEDOUT") no log real do CI, onde se confundiam com um travamento
        // de verdade da suíte (PR #11407).
        stderr.write(
          `\nrun-tests: falha ao spawnar ${label} (${batch.length} arquivos): ${result.error.message}${suffix}\n`,
        );
        exitCode = 1;
        failedBatches.push(`${label} (falha ao spawnar)`);
        return;
      }
    }
    emit(result);

    if ((result.status ?? 1) !== 0) {
      const combined = `${toText(result.stdout)}\n${toText(result.stderr)}`;
      if (shouldRetryBatch(combined, result.status)) {
        // #6783: marcador estável e greppável — rationale e comando de
        // contagem no docblock de topo, seção "Retry de ERR_MODULE_NOT_FOUND".
        // #7736: culprit também tenta a assinatura colateral (ENOENT ao LER
        // um .test.ts) quando não há `Cannot find module` — ver
        // VANISHED_TEST_FILE_RE.
        const culprit =
          /Cannot find module '?([^'\s]+)'?/.exec(combined)?.[1] ??
          VANISHED_TEST_FILE_RE.exec(combined)?.[1] ??
          "(arquivo não identificado no output)";
        stderr.write(
          `\nRUN_TESTS_MODULE_FLAKE batch=${label} arquivos=${batch.length} modulo=${culprit}\n` +
            `run-tests: ${label} com ERR_MODULE_NOT_FOUND/arquivo .test.ts sumido (#6495/#6857/#7736, erro de infra do runner, não de teste) — aguardando ${retryDelayMs}ms antes de retentar UMA vez (${batch.length} arquivos)...\n`,
        );
        sleepFn(retryDelayMs);
        const retry = runOne(batch);
        if (retry.error) {
          // Review #6833: mesmo fix do branch acima — emitir o parcial antes
          // de reportar o erro do retry.
          emit(retry);
          stderr.write(`\nrun-tests: falha ao spawnar retry do ${label}: ${retry.error.message}\n`); // #11447
          exitCode = 1;
          failedBatches.push(`${label} (falha ao spawnar retry)`);
          return;
        }
        emit(retry);
        result = retry;
      }
    }

    // #12848: antes das mensagens de falha do batch, a causa por arquivo
    // (exitCode/signal) que o reporter spec descarta. Só em batch que falhou:
    // no caminho verde a saída fica idêntica à de antes.
    if (result.signal || (result.status ?? 1) !== 0) reportFileExits(label);

    // #6822 — Defeito A: batch morto por timeout/sinal externo (spawnSync
    // seta `signal` quando mata o processo) é falha dura, sempre — nunca
    // deixa um `status` ambíguo (às vezes null, às vezes um código
    // acidental da plataforma) escapar como sucesso.
    if (result.signal) {
      stderr.write(
        `\nrun-tests: ${label} MORTO por sinal ${result.signal} (timeout de ${batchTimeoutMs}ms atingido, ou kill externo) — travou antes de emitir o sumário do node:test. Arquivos candidatos ao hang (não sabemos qual exatamente, dentro deste batch): ${batch.join(", ")}. Bissecando pra isolar o(s) arquivo(s)...\n`,
      );
      stderr.write(`run-tests: ${label} bisecção: ${tryBisect(batch)}\n`);
      exitCode = 1;
      failedBatches.push(`${label} (morto por sinal)`);
      return;
    }

    // #6822 — Defeito A, o achado central da escalada: um batch cujo output
    // não contém o sumário final do node:test NUNCA terminou de rodar de
    // verdade, mesmo que `status` volte 0 (medido ao vivo: PR #6830 saiu
    // `success` com 2 asserções quebradas porque o arquivo que continha
    // essas asserções nunca chegou a rodar). Resultado ausente é sempre
    // falha — nunca "não sei, deve estar ok".
    const combinedFinal = `${toText(result.stdout)}\n${toText(result.stderr)}`;
    if (!hasTestSummary(combinedFinal)) {
      stderr.write(
        `\nrun-tests: ${label} (${batch.length} arquivos) NÃO produziu sumário reconhecível do node:test ("# fail N"/"ℹ fail N") — tratando como FALHA independente do exit status (${result.status}). A suíte pode ter travado no meio deste batch sem emitir o resultado final. Bissecando pra isolar o(s) arquivo(s)...\n`,
      );
      stderr.write(`run-tests: ${label} bisecção: ${tryBisect(batch)}\n`);
      exitCode = 1;
      failedBatches.push(`${label} (sem sumário)`);
      return;
    }

    // Sumário genuíno presente: o batch de fato terminou de rodar (passou
    // ou falhou de verdade — os dois casos contam como "completou").
    completedFiles += batch.length;
    // #7337: soma pass/fail deste batch no agregado da rodada inteira —
    // acontece aqui, incondicional a `status`, porque um batch que falha
    // ainda tem uma contagem `pass`/`fail` válida (é justamente o caso que
    // engana quando só o sumário do ÚLTIMO batch é visível).
    totalPass += parsePassCount(combinedFinal) ?? 0;
    totalFail += parseFailCount(combinedFinal) ?? 0;
    const status = result.status ?? 1;
    if (status !== 0) {
      // #7094 — o exit code aqui SEMPRE esteve certo (filho saiu não-zero =>
      // vermelho, direção segura). O defeito era o SILÊNCIO: esta era a única
      // atribuição de `exitCode = 1` do arquivo sem nenhuma escrita, então o
      // log terminava com `ℹ fail 0` seguido de `exit code 1` e nada entre os
      // dois. Os dois caminhos vizinhos — batch sem sumário (acima) e
      // cobertura parcial (#6822) — já gritam e nomeiam; este calava.
      //
      // Sumário válido com `fail 0` + status não-zero significa que o
      // node:test saiu não-zero SEM contabilizar falha: unhandled rejection
      // depois do sumário, `process.exitCode` setado por algum arquivo de
      // teste, ou erro de escrita em stdout. O tail do stderr é o que
      // distingue esses casos — sem ele, a leitura fica "CI mentiu" e o
      // reflexo vira re-run, que é como vermelho legítimo vira "flake".
      const failCount = parseFailCount(combinedFinal);
      const tail = toText(result.stderr).trimEnd().split("\n").slice(-12).join("\n");
      stderr.write(
        `\nrun-tests: ${label} terminou com sumário VÁLIDO (fail ${failCount ?? "?"}) mas exit status ${status} — ` +
          `o node:test saiu não-zero SEM contabilizar falha (unhandled rejection após o sumário, ` +
          `process.exitCode setado por um arquivo de teste, ou erro de escrita em stdout). ` +
          `O vermelho está CORRETO; a causa apenas não aparece na contagem de falhas.\n` +
          (tail ? `run-tests: ${label} últimas linhas do stderr:\n${tail}\n` : ""),
      );
      exitCode = 1;
      failedBatches.push(label);
    }
  };

  batches.forEach((batch, idx) => {
    tapPaths = [];
    try {
      processBatch(batch, idx);
    } finally {
      for (const p of tapPaths) {
        try {
          rmSync(p, { force: true });
        } catch {
          // best-effort: arquivo temporário no tmpdir do SO
        }
      }
    }
  });

  return { exitCode, completedFiles, totalPass, totalFail, failedBatches };
}

/** #7337: sumário AGREGADO da rodada inteira — deliberadamente distinto da
 *  linha `ℹ fail N`/`# fail N` que o `node:test` imprime POR BATCH. Quando
 *  um batch anterior falha e o último batch passa, o rodapé do log só
 *  mostra o sumário do último — `fail 0` seguido de `exit code 1`, que
 *  enganou 2 sessões independentes na PR #7333. Esta linha soma pass/fail de
 *  TODOS os batches e nomeia explicitamente quais falharam, pra nunca mais
 *  depender de qual sumário calhou de ser o último impresso. Pura — só
 *  formata, não decide `exitCode` (isso continua sendo `finalizeExitCode`). */
export function formatAggregateSummary(
  result: Pick<ProcessChunkedBatchesResult, "totalPass" | "totalFail" | "failedBatches">,
  batchCount: number,
): string {
  const { totalPass, totalFail, failedBatches } = result;
  const header = `run-tests: RESUMO AGREGADO (todos os ${batchCount} batch(es)) — pass ${totalPass}, fail ${totalFail}`;
  if (failedBatches.length === 0) {
    return `${header} — nenhum batch falhou.`;
  }
  return `${header} — ${failedBatches.length}/${batchCount} batch(es) FALHARAM: ${failedBatches.join(", ")}`;
}

/** Roda `node --import tsx --test <batch...>` em batches sequenciais, num
 *  processo só (comportamento idêntico ao de antes do #6877 — usado pelos
 *  testes existentes deste arquivo, e como fallback do caminho paralelo
 *  quando `workerCount <= 1`). Retorna o exit code agregado (0 só se TODOS
 *  os batches saírem 0 E a cobertura bater com `files.length`). */
export function runTestBatches(opts: RunTestsOptions): number {
  const { files, batchSize = BATCH_SIZE, stderr = process.stderr } = opts;
  if (files.length === 0) {
    // Sem arquivos: deixa o guard `assert-test-discovery.ts` (pretest) ser
    // quem falha alto nesse caso — este wrapper não duplica esse julgamento.
    return 0;
  }
  const batches = chunk(files, batchSize);
  const result = processChunkedBatches(batches, opts);
  // #7337: sempre imprime o agregado, mesmo no caminho feliz — é a única
  // linha do log que garante refletir TODOS os batches, não só o último.
  stderr.write(`\n${formatAggregateSummary(result, batches.length)}\n`);
  return finalizeExitCode(result.exitCode, result.completedFiles, files.length, stderr);
}

/** #6822: confronta o que de fato completou contra o que deveria ter rodado
 *  (`totalFiles`, a mesma contagem que `listTestFiles` produz pro pretest
 *  `assert-test-discovery.ts`). Defesa em profundidade — cada batch
 *  problemático já marca sua própria falha, mas este check final é o que a
 *  issue original pediu explicitamente: nunca deixar cobertura parcial sair
 *  0. Extraído pro #6877: o caminho paralelo faz o MESMO check, mas somando
 *  `completedFiles` de TODOS os workers antes de comparar — nunca por
 *  worker isolado (a fatia de 1 worker nunca bate com o total geral). */
export function finalizeExitCode(
  exitCode: number,
  completedFiles: number,
  totalFiles: number,
  stderr: { write(chunk: string): unknown } = process.stderr,
): number {
  if (completedFiles !== totalFiles) {
    stderr.write(
      `\nrun-tests: cobertura incompleta — ${completedFiles}/${totalFiles} arquivos *.test.ts confirmados via sumário do node:test (mesma contagem que scripts/assert-test-discovery.ts, o pretest, produz via listTestFiles). ${
        totalFiles - completedFiles
      } arquivo(s) nunca produziram um resultado válido — pelo menos 1 batch/worker travou ou falhou ao terminar. Nunca sai 0 com cobertura parcial (#6822).\n`,
    );
    return 1;
  }
  return exitCode;
}

// ─────────────────────────────────────────────────────────────────────────
// #6877 — paralelismo de batches
// ─────────────────────────────────────────────────────────────────────────
//
// Medição da issue: em 12 runs de CI (7 sucessos + 5 falhas), a soma dos
// `duration_ms` que o próprio `node:test` reporta por batch bate com a
// duração do step inteiro (diff <1%) — não é hang (#6822 continua dona
// dessa pergunta, separada), é custo SEQUENCIAL genuíno: 10 batches de
// ~150 arquivos cada, um de cada vez, ~444s de trabalho real.
//
// Caminho escolhido (opção 1 da issue — "paralelismo dentro do runner"):
// processo pai divide os batches (já chunkados por `BATCH_SIZE`, mesma
// regra de sempre) em `workerCount` grupos e usa `child_process.fork` pra
// rodar cada grupo num PROCESSO Node separado — não `worker_threads`.
// Correção de uma alegação anterior deste comentário (achado do review da
// PR #6909, P3): `worker_threads` TAMBÉM têm heap/isolate V8 próprios e
// conseguem paralelismo real de CPU — não é essa a razão da escolha. A
// razão real é REUSO: o script já é um executável CLI que se re-invoca via
// `spawnSync(process.execPath, [...])` pra cada BATCH; `fork()` estende o
// MESMO padrão (processo re-invoca a si mesmo, `node --import tsx`, IPC
// automático) pro nível de GRUPO, sem precisar de um segundo mecanismo de
// carregamento de módulo/comunicação (`worker_threads` exigiria adaptar
// como `tsx` registra o loader dentro de uma thread, e um canal
// `postMessage`/`SharedArrayBuffer` novo em vez do IPC de `fork` que já
// serve). Processos separados também isolam falhas de verdade — um worker
// que crasha (SIGSEGV, OOM) nunca derruba os outros nem o pai, o que um
// worker_thread quebrando PODE fazer dependendo do tipo de erro. A lógica
// de retry/timeout/bisecção existente (`processChunkedBatches`, extraída
// acima) roda IDÊNTICA nos dois caminhos — replicar essa mesma lógica em N
// processos via `fork()` foi a mudança que preservou 100% dela sem reescrita.
//
// Cada worker é uma re-invocação deste MESMO script com `--worker <payload>`
// — o payload (grupo de batches + config) vai por ARQUIVO temporário, nunca
// por argv (razão original do próprio batching: o teto de ~32767 chars do
// `CreateProcessW` do Windows; um grupo pode ter várias centenas de
// arquivos, argv de novo seria arriscado). Comunicação do resultado de
// volta ao pai é por IPC (`fork` estabelece o canal automaticamente,
// `process.send`/`on("message")`) — nunca por parsing de stdout (frágil
// com múltiplos workers escrevendo ao mesmo tempo).
//
// Cuidados que a issue pediu, endereçados:
//   - Guard de sumário (#6833/#6822) nunca regride: `processChunkedBatches`
//     é a MESMA função nos dois caminhos, sem bifurcação de lógica.
//   - Worker que morre/crasha SEM mandar o `message` de resultado conta como
//     falha dura, `completedFiles` fica em 0 pra aquele grupo — mesmo
//     princípio do #6822 ("resultado ausente nunca é sucesso"), agora
//     também no nível de worker, não só de batch.
//   - `finalizeExitCode` (extraído acima) faz o mesmo check de cobertura
//     completa, agora somando `completedFiles` de TODOS os workers antes de
//     comparar com o total — nunca por worker isolado.
//   - Testes que dependem de recurso compartilhado sob concorrência: fora
//     de escopo consertar aqui (a issue já avisa) — se aparecer flake novo,
//     a causa provável é essa, tratado em issue própria.

/** Pura: distribui `batches` em `groupCount` grupos por ROUND-ROBIN (item i
 *  vai pro grupo `i % groupCount`) — não contíguo. Batches têm duração
 *  parecida entre si (mesmo `BATCH_SIZE`), mas qualquer ponto sistematicamente
 *  mais lento do repo (ex: um arquivo pesado que sempre cai no mesmo batch,
 *  já aconteceu com `alarm-issues.test.ts` no #6822) fica espalhado entre
 *  workers diferentes em vez de concentrado num grupo contíguo só — reduz a
 *  chance de UM worker carregar desproporcionalmente mais trabalho que os
 *  outros. Grupos vazios (mais workers que batches) são removidos do
 *  resultado — nunca faz sentido pagar overhead de `fork()` pra um grupo
 *  sem nada pra processar. */
export function splitIntoWorkerGroups<T>(batches: T[], groupCount: number): T[][] {
  if (groupCount <= 0) throw new Error(`splitIntoWorkerGroups: groupCount deve ser > 0, recebeu ${groupCount}`);
  const groups: T[][] = Array.from({ length: groupCount }, () => []);
  batches.forEach((batch, i) => {
    groups[i % groupCount].push(batch);
  });
  return groups.filter((g) => g.length > 0);
}

/** Payload que o processo PAI escreve num arquivo temporário e o WORKER lê —
 *  nunca passado via argv (mesma razão do teto do Windows que motivou o
 *  batching original). */
interface WorkerPayload {
  batches: string[][];
  extraArgs: string[];
  batchTimeoutMs: number;
  bisectTimeoutMs: number;
  bisectBudgetMs: number;
  /** #7736: mesmo valor que o pai resolveu (CLI/env) — threaded explicitamente
   *  em vez de deixar cada worker re-derivar do próprio env, mesmo padrão dos
   *  outros timeouts acima. */
  retryDelayMs: number;
  /** Rótulo pro log combinado (ex: "grupo 1/4") — só legibilidade. */
  label: string;
}

/** Resultado que o WORKER manda de volta ao pai via IPC (`process.send`).
 *  #7337: carrega `totalPass`/`totalFail`/`failedBatches` também — o
 *  sumário agregado do caminho paralelo precisa somar esses campos de
 *  TODOS os workers, igual ao caminho sequencial faz por batch. */
interface WorkerResult {
  exitCode: number;
  completedFiles: number;
  totalPass: number;
  totalFail: number;
  failedBatches: string[];
}

/** Default de workers concorrentes — min(4, CPUs disponíveis), nunca mais
 *  que o hardware tem (oversubscrever CPU move o gargalo de I/O sequencial
 *  pra contenção de scheduler, sem ganho real). `4` é o teto porque o ganho
 *  marginal do 5º worker em diante é pequeno frente ao overhead de spawnar
 *  mais um processo Node (~100-200ms de startup do V8/tsx cada) pra um job
 *  de ~8min total. Overridável via `RUN_TESTS_WORKERS` (`1` desliga o
 *  paralelismo inteiro — cai no caminho single-process de sempre). */
export const DEFAULT_WORKER_COUNT = (() => {
  const raw = process.env.RUN_TESTS_WORKERS;
  const parsed = raw ? Number(raw) : NaN;
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  try {
    return Math.max(1, Math.min(4, availableParallelism()));
  } catch {
    // `availableParallelism` pode lançar em sandbox/container restrito —
    // fail-soft pro caminho single-process (workerCount=1 desliga o
    // paralelismo em `runTestBatchesParallel`, nunca lança).
    return 1;
  }
})();

/** Margem fixa somada ao teto do worker (ver `runWorker`) além da soma dos
 *  timeouts de cada batch e do orçamento de bisecção — cobre overhead de
 *  startup do processo (V8/tsx) e do I/O de leitura do payload, nunca zero
 *  (#6822: teto sempre finito, nunca "confiar que os batches internos
 *  bastam"). */
const WORKER_TIMEOUT_MARGIN_MS = 2 * 60 * 1000;

/** Pure (#6939): calcula o teto de tempo do worker — extraída de `runWorker`
 *  pra ser testável de forma determinística, sem precisar de um worker real
 *  dormindo minutos. Soma os timeouts de TODOS os batches do grupo (pior
 *  caso: todos travam em sequência) + o orçamento de bisecção (pior caso: a
 *  última chamada a `tryBisect`, dentro de `processChunkedBatches`, gasta o
 *  orçamento inteiro) + a margem fixa de startup. Ver docstring de
 *  `runWorker` pro cenário de falha que motivou incluir `bisectBudgetMs`
 *  aqui — antes do #6939 ele não entrava nesta conta. */
export function computeWorkerTimeoutMs(payload: Pick<WorkerPayload, "batches" | "batchTimeoutMs" | "bisectBudgetMs">): number {
  return payload.batches.length * payload.batchTimeoutMs + payload.bisectBudgetMs + WORKER_TIMEOUT_MARGIN_MS;
}

/** #7448: guarda de idempotência pro listener de erro do DESTINO do pipe
 *  (`process.stdout`/`process.stderr`, ou o stream mock injetado em teste) —
 *  ver o porquê no comentário dentro de `pipeWorkerStream`. `WeakSet` não
 *  impede GC do stream quando não há mais referências. */
const destinationErrorLoggersAttached = new WeakSet<NodeJS.WritableStream>();

/** #7448: encana um stream do worker (`child.stdout`/`child.stderr`) pro
 *  stream correspondente do processo pai (`process.stdout`/`process.stderr`),
 *  logando qualquer `error` — tanto na ORIGEM (o stream do child) quanto no
 *  DESTINO do pipe (o stream do pai). São eventos distintos: `.pipe()`
 *  propaga 'error' do destino separadamente do 'error' da origem, e sem um
 *  listener no destino um erro de escrita (ex: EPIPE no stdout do processo
 *  pai) vira uma exceção não tratada (stack cru, sem a mensagem diagnóstica
 *  que todo outro caminho de falha deste arquivo tem) em vez de um log
 *  limpo. Isto é a hipótese remanescente do flake #7430 ("fail:0 + exit 1"
 *  sem causa visível no stderr) — instrumentação de diagnóstico, não
 *  corrige a causa raiz (se for essa mesmo): torna a hipótese verificável
 *  na próxima ocorrência. Extraído como função pura/exportada pra ser
 *  testável com streams mock (produção sempre chama com
 *  `child.stdout`/`process.stdout` reais).
 *
 *  #7448 (achado do review da PR #7472, P2 confiança alta): o DESTINO
 *  (`process.stdout`/`process.stderr`) é COMPARTILHADO por todos os workers
 *  concorrentes (`runTestBatchesParallel` despacha até `DEFAULT_WORKER_COUNT`
 *  ao mesmo tempo, cada um chamando `runWorker` → esta função). Anexar um
 *  listener de erro no destino A CADA CHAMADA faria um único erro de
 *  escrita (ex: 1 EPIPE) disparar em TODOS os listeners acumulados — cada
 *  um "culpando" o `label` do SEU worker, produzindo N linhas de log
 *  atribuindo o mesmo erro a N workers diferentes (todos exceto no máximo
 *  1 estariam errados). Por isso o listener no DESTINO é anexado UMA ÚNICA
 *  VEZ por objeto de stream (guarda `destinationErrorLoggersAttached`),
 *  nunca por worker — a mensagem não atribui o erro a nenhum worker
 *  específico (não dá pra saber qual, de forma correta, numa escrita
 *  intercalada), só confirma que HOUVE erro de escrita no destino
 *  compartilhado. O listener na ORIGEM continua por chamada/por worker —
 *  `child.stdout` é exclusivo de cada processo filho, então a atribuição
 *  ali É correta.
 *
 *  #7430 (causa raiz identificada, não só instrumentada): `.pipe()` do Node
 *  chama `destination.end()` por padrão (`{ end: true }`) quando a ORIGEM
 *  emite `'end'` — ou seja, assim que UM worker termina e seu `child.stdout`
 *  fecha, o pipe encerra `process.stdout`/`process.stderr` do processo ATUAL
 *  inteiro. Isso é inofensivo quando `destination` é exclusiva do worker,
 *  mas aqui `destination` é sempre `process.stdout`/`process.stderr` —
 *  singleton do processo, ainda em uso por QUALQUER escrita futura (outro
 *  worker concorrente ainda rodando, o próprio `node:test` reportando o
 *  resultado deste arquivo de teste, ou qualquer `console.log` posterior).
 *  Uma vez `.end()`ado, escrever nesse stream lança
 *  `ERR_STREAM_WRITE_AFTER_END`/dispara `'error'` no stream — e como o
 *  encerramento acontece de forma assíncrona (drenagem do pipe, não o
 *  retorno síncrono da chamada), o efeito aparece DEPOIS da asserção do
 *  teste já ter passado: o sumário do `node:test` sai com `fail 0`
 *  (nenhuma asserção quebrou) mas uma escrita subsequente nesse stream já
 *  fechado derruba o processo com exit não-zero — exatamente a assinatura
 *  do flake #7430 (`pass N, fail 0, exit 1`), sem exigir nenhum vazamento
 *  de `process.exitCode` entre processos (isolamento de processo por
 *  `fork()` continua intacto e nunca foi a causa). Passar `{ end: false }`
 *  pro `.pipe()` evita que o fim de UM worker feche o stream compartilhado —
 *  cada worker só some da escrita quando seu `child.stdout`/`stderr`
 *  termina, sem nunca chamar `.end()` no destino. */
export function pipeWorkerStream(
  source: NodeJS.ReadableStream | null | undefined,
  destination: NodeJS.WritableStream,
  streamName: string,
  label: string,
): void {
  source?.on("error", (err: Error) => {
    console.error(`run-tests: erro no stream ${streamName} do worker (${label}): ${err.message}`);
  });
  // #7430: `{ end: false }` — nunca deixar o fim de UM worker encerrar o
  // stream compartilhado (`process.stdout`/`process.stderr`), ver docstring
  // acima. Sem isto, `.pipe()` chama `destination.end()` no `'end'` da
  // origem por padrão, quebrando qualquer escrita posterior de outro
  // worker/do próprio `node:test`.
  source?.pipe(destination, { end: false });
  if (!destinationErrorLoggersAttached.has(destination)) {
    destinationErrorLoggersAttached.add(destination);
    destination.on("error", (err: Error) => {
      console.error(
        `run-tests: erro de escrita em ${streamName} no DESTINO compartilhado por todos os workers (não dá pra atribuir a um worker específico): ${err.message}`,
      );
    });
  }
}

/** Roda um único worker (processo `fork`ado) até o fim — resolve com o
 *  `WorkerResult` recebido via IPC, ou com `{exitCode:1, completedFiles:0}`
 *  se o processo morrer sem mandar mensagem (crash, OOM, kill externo, OU
 *  timeout deste nível — nunca deixa "resultado ausente" virar sucesso,
 *  mesmo princípio do #6822 aplicado ao nível de worker).
 *
 *  Teto de tempo PRÓPRIO deste nível (`fork()` não tem timeout nativo,
 *  diferente de `spawnSync`) — achado do review da PR #6909 (P2, confiança
 *  média): cada BATCH dentro do worker já tem `batchTimeoutMs`+SIGKILL
 *  (dentro de `processChunkedBatches`), mas nada limitava o WORKER inteiro
 *  se ele travasse fora de um `spawnSync` (ex: lendo o payload, entre
 *  batches) — teto = soma dos timeouts de todos os batches do grupo mais
 *  uma margem fixa de startup, nunca infinito.
 *
 *  #6939: a conta acima esquecia o `bisectBudgetMs` — `processChunkedBatches`
 *  roda DENTRO deste worker e pode gastar até esse orçamento inteiro (default
 *  10min, `DEFAULT_BISECT_BUDGET_MS`) numa única chamada a `tryBisect` quando
 *  um batch do grupo trava (Defeito A/B do #6822). Sem somar esse tempo, o
 *  teto do worker estourava e matava (`SIGKILL`) o processo NO MEIO da
 *  bisecção — perdendo o diagnóstico que o #6822 existe pra produzir E
 *  descartando os resultados de batches saudáveis já concluídos no mesmo
 *  grupo (o worker morre sem IPC, `runWorker` devolve
 *  `{exitCode:1, completedFiles:0}` pro grupo inteiro).
 *
 *  stdout/stderr do worker são encanados pro processo pai em tempo real
 *  (`pipe`, forwarded) — múltiplos workers escrevendo ao mesmo tempo
 *  interlaçam no log combinado; tradeoff aceito da opção 1 da issue
 *  (paralelismo dentro de UM processo/job de CI, não shards separados —
 *  decisão nossa ao escolher essa opção, a issue em si não discute
 *  interlaçamento de log explicitamente). Listener de `error` nos streams
 *  (achado do review, P3): sem ele, um erro de stream (ex: EPIPE) derrubaria
 *  o processo PAI inteiro sem a mensagem diagnóstica que todo outro caminho
 *  de falha deste arquivo tem.
 *
 *  #7430: resolve a Promise no evento `'close'`, nunca no `'exit'`. Node
 *  emite `'exit'` assim que o processo termina, mas só emite `'close'`
 *  DEPOIS que os streams stdio do filho (`child.stdout`/`child.stderr`)
 *  também fecharam — ou seja, depois que tudo que o filho escreveu já foi
 *  lido pela origem do pipe (`pipeWorkerStream`). Resolver em `'exit'`
 *  deixava uma janela onde a Promise resolvia (e o worker de nível 1 podia
 *  considerar o grupo completo) enquanto o `child.stdout`/`child.stderr`
 *  ainda tinha bytes em trânsito — no caso de 3 níveis de aninhamento que
 *  motiva esta issue (`test/run-tests.test.ts`, ELE MESMO um dos arquivos
 *  de um batch real, roda `runTestBatchesParallel` de novo com `fork()`
 *  genuíno pros seus próprios testes de integração), esse é exatamente o
 *  worker de nível 1 que hospeda os testes deste arquivo — fechar cedo
 *  demais é a janela de corrida que a hipótese remanescente do #7430
 *  (comentário de 260914) aponta como candidata. `'close'` fecha essa
 *  janela: a mensagem via IPC (`'message'`) só é aceita como resultado
 *  FINAL depois que os stdio do processo já drenaram por completo, nunca
 *  antes — sem exigir nenhum vazamento de `process.exitCode` entre
 *  processos (isolamento de processo por `fork()` nunca foi a causa,
 *  descartado no comentário de 260904). `'close'` sempre dispara depois de
 *  `'exit'` (ou no lugar dele, se o processo nunca chegou a rodar) — nunca
 *  fica pendurado esperando um evento que não vem. */
function runWorker(payload: WorkerPayload, scriptPath: string, payloadPath: string): Promise<WorkerResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    // #7430: o resultado do IPC é só CAPTURADO aqui — a Promise só resolve
    // de fato no handler de `'close'` abaixo, depois que os stdio do filho
    // já terminaram de drenar. Ver docstring da função.
    let receivedResult: WorkerResult | null = null;
    const settle = (result: WorkerResult) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    const child: ChildProcess = fork(scriptPath, ["--worker", payloadPath], {
      execArgv: ["--import", "tsx"],
      stdio: ["inherit", "pipe", "pipe", "ipc"],
    });
    pipeWorkerStream(child.stdout, process.stdout, "stdout", payload.label);
    pipeWorkerStream(child.stderr, process.stderr, "stderr", payload.label);

    const workerTimeoutMs = computeWorkerTimeoutMs(payload);
    const timer = setTimeout(() => {
      console.error(
        `run-tests: worker (${payload.label}) excedeu o teto de ${workerTimeoutMs}ms sem completar — matando (SIGKILL) e tratando como falha dura.`,
      );
      child.kill("SIGKILL");
      settle({ exitCode: 1, completedFiles: 0, totalPass: 0, totalFail: 0, failedBatches: [`${payload.label} (timeout do worker)`] });
    }, workerTimeoutMs);
    timer.unref?.();

    child.on("message", (msg: unknown) => {
      const m = msg as Partial<WorkerResult> | null;
      if (m && typeof m.exitCode === "number" && typeof m.completedFiles === "number") {
        receivedResult = {
          exitCode: m.exitCode,
          completedFiles: m.completedFiles,
          totalPass: typeof m.totalPass === "number" ? m.totalPass : 0,
          totalFail: typeof m.totalFail === "number" ? m.totalFail : 0,
          failedBatches: Array.isArray(m.failedBatches) ? m.failedBatches : [],
        };
      }
    });
    // #7430: era `child.on("exit", ...)` — trocado por `"close"` (ver
    // docstring acima). `clearTimeout` só evita o timer disparar depois que
    // já temos um desfecho real; não protege contra dupla-resolução (a
    // guarda `settled` em `settle` já cobre isso).
    child.on("close", () => {
      clearTimeout(timer);
      if (receivedResult) {
        settle(receivedResult);
      } else {
        if (!settled) {
          console.error(
            `run-tests: worker (${payload.label}) terminou SEM enviar resultado via IPC (crash, OOM, ou kill externo antes de completar) — tratando como falha dura, 0 arquivos completados neste grupo.`,
          );
        }
        settle({ exitCode: 1, completedFiles: 0, totalPass: 0, totalFail: 0, failedBatches: [`${payload.label} (worker terminou sem enviar resultado)`] });
      }
    });
    child.on("error", (err) => {
      console.error(`run-tests: falha ao iniciar worker (${payload.label}): ${err.message}`);
      clearTimeout(timer);
      settle({ exitCode: 1, completedFiles: 0, totalPass: 0, totalFail: 0, failedBatches: [`${payload.label} (falha ao iniciar worker)`] });
    });
  });
}

/** `spawn`/`stdout`/`stderr` de `RunTestsOptions` ficam de fora do tipo
 *  PÚBLICO aqui — produção nunca os injeta (o caminho `fork()` não tem como
 *  cruzar uma função `spawn` pela fronteira de processo/IPC; só o payload
 *  JSON atravessa). Achado do review da PR #6909 (P3, confiança alta):
 *  isto é só a fronteira do TIPO, não do runtime — a checagem de excesso de
 *  propriedade do TS não se aplica a uma variável já tipada sendo repassada
 *  (só a literais), então um objeto que TENHA essas chaves em runtime ainda
 *  as propaga corretamente pro fallback sequencial (`runTestBatches(opts)`
 *  quando `workerCount<=1`, que aceita `RunTestsOptions` de verdade) — é
 *  assim que `test/run-tests.test.ts` injeta `spawn` fake nesse caminho
 *  de teste, via cast. **Comportamento diverge deliberadamente entre os
 *  dois caminhos**: o fallback sequencial HONRA um `spawn` injetado (não
 *  tem fork nenhum de por meio); o caminho `fork()` real IGNORA
 *  silenciosamente (funções não atravessam IPC) — por isso os 2 testes de
 *  integração real deste módulo usam `scriptPath` (o único hook que o
 *  caminho paralelo de fato aceita) pra apontar pra um script de teste
 *  real, em vez de tentar injetar `spawn`. */
export interface RunTestBatchesParallelOptions extends Omit<RunTestsOptions, "spawn" | "stdout" | "stderr"> {
  /** Quantos processos worker concorrentes — default `DEFAULT_WORKER_COUNT`.
   *  `<= 1` (ou batches insuficientes pra valer a pena) cai no caminho
   *  single-process de sempre (`runTestBatches`), sem overhead de fork. */
  workerCount?: number;
  /** Path absoluto DESTE script — usado pra `fork()`. Injetável pra teste;
   *  default resolve via `import.meta.url` no caller de produção. */
  scriptPath?: string;
}

/** Caminho de produção do #6877: divide os batches entre `workerCount`
 *  processos concorrentes. Cai automaticamente no caminho single-process
 *  (`runTestBatches`, comportamento idêntico a antes do #6877) quando
 *  `workerCount <= 1` ou há batches demais pouco pra valer o overhead de
 *  fork (1 batch só). Assíncrona (fork+IPC são inerentemente async) — o
 *  caminho single-process continua 100% síncrono e é o que os testes deste
 *  arquivo exercitam diretamente. */
export async function runTestBatchesParallel(opts: RunTestBatchesParallelOptions): Promise<number> {
  const {
    files,
    extraArgs = [],
    batchSize = BATCH_SIZE,
    batchTimeoutMs = DEFAULT_BATCH_TIMEOUT_MS,
    bisectTimeoutMs = DEFAULT_BISECT_TIMEOUT_MS,
    bisectBudgetMs = DEFAULT_BISECT_BUDGET_MS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    workerCount = DEFAULT_WORKER_COUNT,
    scriptPath = fileURLToPath(import.meta.url),
  } = opts;
  if (files.length === 0) return 0;
  const batches = chunk(files, batchSize);
  if (workerCount <= 1 || batches.length <= 1) {
    // Nada a paralelizar (ou paralelismo desligado) — caminho de sempre.
    return runTestBatches(opts);
  }
  const groups = splitIntoWorkerGroups(batches, workerCount);
  const tmpDir = mkdtempSync(join(tmpdir(), "run-tests-workers-"));
  // Review #6909 (P3, confiança média): escrever TODOS os payloads ANTES de
  // dar fork em qualquer worker — se `writeFileSync` lançar no meio do loop
  // (disco cheio, permissão), a versão anterior (escreve+fork intercalados
  // dentro do MESMO `.map`) já tinha disparado `fork()` pros grupos
  // anteriores, que ficariam órfãos (nunca mortos, nunca aguardados) quando
  // a exceção escapasse do `Promise.all`. Separar em duas fases — escrever
  // tudo, DEPOIS forkar tudo — garante que um erro de escrita nunca deixa
  // processo filho nenhum no ar.
  const payloads = groups.map((groupBatches, i): { payload: WorkerPayload; payloadPath: string } => {
    const label = `grupo ${i + 1}/${groups.length}`;
    const payload: WorkerPayload = {
      batches: groupBatches,
      extraArgs,
      batchTimeoutMs,
      bisectTimeoutMs,
      bisectBudgetMs,
      retryDelayMs,
      label,
    };
    const payloadPath = join(tmpDir, `worker-${i}.json`);
    writeFileSync(payloadPath, JSON.stringify(payload));
    return { payload, payloadPath };
  });
  try {
    const results = await Promise.all(
      payloads.map(({ payload, payloadPath }) => runWorker(payload, scriptPath, payloadPath)),
    );
    const exitCode = results.some((r) => r.exitCode !== 0) ? 1 : 0;
    const completedFiles = results.reduce((sum, r) => sum + r.completedFiles, 0);
    // #7337: agregado do caminho PARALELO — soma pass/fail e junta os
    // rótulos de batch falho de TODOS os workers, mesmo tratamento do
    // caminho sequencial em `runTestBatches`. Sem isto, o caminho paralelo
    // (produção — `RUN_TESTS_WORKERS` > 1) continuaria com o mesmo problema
    // de origem, só que multiplicado por worker em vez de por batch.
    const totalPass = results.reduce((sum, r) => sum + r.totalPass, 0);
    const totalFail = results.reduce((sum, r) => sum + r.totalFail, 0);
    const failedBatches = results.flatMap((r) => r.failedBatches);
    // #8549: escrito em `process.stdout` — NUNCA `process.stderr` — de
    // propósito. `stdout` e `stderr` são streams/fds INDEPENDENTES sem
    // ordenação garantida entre si quando um consumidor externo (log do CI,
    // terminal) intercala os dois. Todo o ruído dos workers (o output cru de
    // cada batch, via `emit()` em `processChunkedBatches`) já vai pra
    // `stdout` (herdado/encanado por `pipeWorkerStream`); se a linha final
    // fosse pra `stderr` (como era antes deste fix), ela podia aparecer no
    // log MUITO antes de todo o backlog de `stdout` terminar de drenar —
    // `stderr` quase não tem tráfego (só diagnósticos ocasionais) e drena
    // quase instantaneamente, enquanto `stdout` carrega o volume pesado de
    // TODOS os workers concorrentes e pode ficar em trânsito por
    // centenas de ms a mais. Resultado medido ao vivo (issue #8549, PR
    // #8545/#8546): o rodapé do log mostrava o sumário CRU de qualquer
    // batch que por acaso fosse o último a terminar de drenar seu PRÓPRIO
    // `stdout` — quase sempre `fail 0` (a maioria dos batches passa) —
    // MESMO quando o `RESUMO AGREGADO` correto (fail > 0, nomeando o batch
    // que falhou) já tinha sido escrito minutos antes, só que numa stream
    // diferente que chegou ao log antes do resto do `stdout` terminar de
    // chegar. O `exit code` sempre esteve certo; só a ÚLTIMA LINHA VISÍVEL
    // mentia por estar na stream errada.
    //
    // A correção: escrever a linha final na MESMA stream (`stdout`) que
    // todo o ruído dos workers usa. Streams `Writable` do Node processam a
    // fila de escritas em ordem FIFO estrita — como `Promise.all` só
    // resolve depois que TODO worker fechou (`runWorker` resolve em
    // `'close'`, nunca antes — #7430), e `'close'` só dispara depois que
    // TODAS as chamadas `write()` daquele worker pro `stdout` compartilhado
    // já foram emitidas (mesmo que ainda não tenham sido fisicamente
    // drenadas pro SO), a chamada abaixo é necessariamente ENFILEIRADA
    // depois de toda escrita de todo worker na MESMA stream — garantindo
    // que os bytes finais saiam por último, sem depender de timing/OS.
    process.stdout.write(`\n${formatAggregateSummary({ totalPass, totalFail, failedBatches }, batches.length)}\n`);
    return finalizeExitCode(exitCode, completedFiles, files.length, process.stdout);
  } finally {
    // Review #6909 (P2, confiança alta): sem o try/catch PRÓPRIO aqui, uma
    // exceção de `rmSync` (Windows EBUSY/EPERM, glitch de FS) dentro do
    // `finally` OBSCURECE o valor já computado no `try` — o processo sairia
    // reportando "erro inesperado no orquestrador paralelo" (via o `.catch`
    // do caller no CLI) em vez do resultado REAL dos testes, mandando quem
    // depura pro lugar errado. Falha de cleanup nunca deve mascarar/
    // sobrescrever um resultado de teste já decidido — só loga e segue.
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch (e) {
      console.error(`run-tests: falha ao limpar diretório temporário ${tmpDir} (não afeta o resultado dos testes): ${(e as Error).message}`);
    }
  }
}

/** Modo worker do CLI — invocado só internamente por `runTestBatchesParallel`
 *  via `fork()`, nunca diretamente por um humano/CI. Lê o payload do
 *  arquivo, processa a fatia de batches com `spawnSync` REAL (não injetado —
 *  produção, não teste), e manda o resultado de volta ao pai via
 *  `process.send`. */
function runAsWorker(payloadPath: string): void {
  const payload = JSON.parse(readFileSync(payloadPath, "utf8")) as WorkerPayload;
  const { exitCode, completedFiles, totalPass, totalFail, failedBatches } = processChunkedBatches(payload.batches, {
    extraArgs: payload.extraArgs,
    batchTimeoutMs: payload.batchTimeoutMs,
    bisectTimeoutMs: payload.bisectTimeoutMs,
    bisectBudgetMs: payload.bisectBudgetMs,
    retryDelayMs: payload.retryDelayMs,
    labelPrefix: payload.label,
  });
  const result: WorkerResult = { exitCode, completedFiles, totalPass, totalFail, failedBatches };
  if (process.send) {
    process.send(result);
  } else {
    // `fork()` sempre estabelece o canal IPC — `process.send` ausente
    // significaria que este processo foi iniciado de outro jeito (nunca
    // deveria acontecer no uso normal). Fail loud, não silencioso.
    console.error("run-tests: modo --worker sem canal IPC (process.send ausente) — inesperado, saindo com falha.");
    process.exitCode = 1;
    return;
  }
  process.exitCode = exitCode;
}

// CLI guard (#cli-guard): só roda como main; importável em testes sem disparar.
if (isMainModule(import.meta.url)) {
  // #7875: cede CPU pro trabalho interativo ANTES de qualquer fork/spawn —
  // toda a árvore de processos da suíte herda daqui (medido: filho de um
  // processo em BELOW_NORMAL nasce em BELOW_NORMAL, tanto no Windows quanto
  // via nice no POSIX). Precisa vir antes do `runAsWorker`/
  // `runTestBatchesParallel` justamente pra que a herança pegue todo mundo.
  lowerOwnPriority();
  const workerPayloadPath = getArg(process.argv.slice(2), "worker");
  if (workerPayloadPath) {
    // #6877: este processo é um WORKER — despachado internamente por
    // `runTestBatchesParallel` via `fork()`, processa só a sua fatia e
    // reporta de volta via IPC. Nunca invocado assim por um humano/CI.
    runAsWorker(workerPayloadPath);
  } else {
    // #16932: workers e testes herdam; antes de qualquer fork/spawn.
    useRunTmpDir();
    const root = fileURLToPath(new URL("..", import.meta.url));
    const allFiles = listTestFiles(root);
    // #14003: no CI cada job da matrix roda só a sua fatia.
    let shard: ShardSpec | null = null;
    try {
      shard = parseShardSpec(process.env);
    } catch (err) {
      console.error(`run-tests: ${(err as Error).message}`);
      process.exit(1);
    }
    const files = selectShardFiles(allFiles, root, shard);
    if (shard !== null) {
      process.stderr.write(`run-tests: shard ${shard.index}/${shard.total} — ${files.length} de ${allFiles.length} arquivos (#14003).\n`);
      if (files.length === 0 && allFiles.length > 0) {
        // Fatia vazia com suíte não vazia: o job sairia verde sem rodar nada.
        console.error(`run-tests: shard ${shard.index}/${shard.total} ficou sem nenhum arquivo — total de shards alto demais? (#14003)`);
        process.exit(1);
      }
    }
    const extraArgs = process.argv.slice(2);
    // #6822: `process.exit(code)` síncrono, chamado logo após o último
    // `stdout.write`/`stderr.write`, pode truncar a cauda do buffer se a
    // escrita ainda não drenou — `process.stdout` é ASSÍNCRONO quando
    // conectado a um pipe não-TTY (o caso normal da CI). `process.exitCode`
    // deixa o processo sair sozinho depois que o event loop esvaziar
    // (inclusive as escritas pendentes e os workers `fork`ados do #6877).
    //
    // #6877: `runTestBatchesParallel` (não mais `runTestBatches` direto)
    // é o caminho de produção — divide em `DEFAULT_WORKER_COUNT` processos
    // concorrentes, com fallback automático pro caminho single-process de
    // sempre quando não há paralelismo a ganhar (`RUN_TESTS_WORKERS=1`,
    // ou 1 batch só). `.catch` nunca deveria disparar (a função só rejeita
    // se `fork()`/IPC lançarem de um jeito não previsto pelos handlers
    // `error`/`exit` de `runWorker`) — mas um wrapper síncrono que decidiu
    // nunca deixar uma rejeição não-tratada sair como crash sem contexto.
    // #7934: teto de processos em voo fora do CI + teto de tempo do batch
    // escalado na mesma razão (ver `resolveConcurrencyPlan`).
    let cpus = 1;
    try {
      cpus = availableParallelism();
    } catch {
      // mesmo fail-soft do `DEFAULT_WORKER_COUNT`
    }
    // Workers que de fato vão rodar: 1 batch só cai no caminho single-process,
    // e nunca há mais grupos que batches (`splitIntoWorkerGroups`).
    const batchCount = Math.ceil(files.length / BATCH_SIZE);
    const workersInUse = batchCount <= 1 ? 1 : Math.min(DEFAULT_WORKER_COUNT, batchCount);
    const plan = resolveConcurrencyPlan(process.env, cpus, workersInUse, extraArgs);
    const batchTimeoutMs = process.env.RUN_TESTS_BATCH_TIMEOUT_MS
      ? DEFAULT_BATCH_TIMEOUT_MS
      : Math.round(DEFAULT_BATCH_TIMEOUT_MS * plan.timeoutScale);
    // A bisecção roda sob o mesmo `--test-concurrency` — escala junto.
    const bisectTimeoutMs = process.env.RUN_TESTS_BISECT_TIMEOUT_MS
      ? DEFAULT_BISECT_TIMEOUT_MS
      : Math.round(DEFAULT_BISECT_TIMEOUT_MS * plan.timeoutScale);
    if (plan.perWorker !== null) {
      process.stderr.write(
        `run-tests: teto de ${plan.total} processos de teste em voo (${workersInUse} workers × ${plan.perWorker}, ${cpus} CPUs); ` +
          `teto por batch ${Math.round(batchTimeoutMs / 1000)}s. RUN_TESTS_MAX_PROCS=N ajusta (#7934).\n`,
      );
    }
    const planArgs = plan.perWorker !== null ? [`--test-concurrency=${plan.perWorker}`] : [];
    runTestBatchesParallel({ files, extraArgs: [...planArgs, ...extraArgs], batchTimeoutMs, bisectTimeoutMs }).then(
      (code) => {
        process.exitCode = code;
      },
      (err: unknown) => {
        console.error(`run-tests: erro inesperado no orquestrador paralelo: ${(err as Error).message}`);
        process.exitCode = 1;
      },
    );
  }
}
