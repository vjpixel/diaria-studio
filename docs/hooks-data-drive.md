# Hooks síncronos e `data/` no Google Drive (#17681, #17142)

`data/` é link para o Google Drive. No Zen, a abertura de um arquivo ali já não voltou (pilha de kernel em #17142), e um hook síncrono preso nisso trava a sessão. A regra para hook novo ou alterado: **gravação que não decide nada vai para um filho destacado** (`persistHookRunLog`/`spawnDetachedNode`, `.claude/hooks/lib/hook-run-log.mjs`).

Sob o test runner (`NODE_TEST_CONTEXT`, `DIARIA_TEST_SUITE=1`) a gravação fica no próprio processo. `test/hooks-no-drive-before-response-17681.test.ts` tira essas marcas do hook e reprova o convertido que abrir `data/`. A marca da suíte vai vazia, não ausente: a barreira (#16506) a repõe em filho sem a variável.

## O que já não abre `data/` antes de responder

| Hook (evento) | Lê | Grava | Quem consome |
|---|---|---|---|
| `session-beacon` (PreToolUse) | no filho: `data/sessions/*.json`, `data/session-lifecycle.*.jsonl` | no filho: o registro da sessão; em falha, `run-log` | `session-registry` (claims, conflitos, sessão ativa), guards de merge e de checkout, `cleanup-merged-worktrees`, Studio, outras máquinas |
| `block-pr-create-orchestrator-snapshot-stale` (PreToolUse) | nada | no filho: `run-log` | Studio (`run-log-tail`), `/diaria-log` |
| `block-pr-create-tsc-failure` (PreToolUse) | nada | no filho: `run-log` | idem |
| `block-pr-create-preflight` (PreToolUse) | nada no processo do hook (ver abaixo) | no filho: `run-log` | idem |
| `pr-create-review` (PostToolUse), só o registro | ver abaixo | no filho: `run-log` | idem, métricas de effort |
| todo bloqueio (`logHookBlock`, #16655) | nada | no filho: `run-log` | rotina de limpeza de hooks |

`appendHookRunLog` (usado por `block-gh-pr-merge-subagent`, `require-writer-context-reads`, `consume-merge-grant-on-merge` e `session-beacon`) também grava pelo filho.

Custo do beacon (#14599): o filho só é lançado quando há o que gravar. Sem caminho nem verbo, com a mesma branch e a menos de `MIN_WRITE_INTERVAL_MS` do último lançamento (carimbo por sessão em `os.tmpdir()/diaria-beacon-stamp`), a chamada não cria processo. Chamada com arquivo ou com `git`/`gh` que muda estado sempre lança.

## Teto, confirmação e estado local

Tudo em `os.tmpdir()`:

- **Teto.** Até 16 filhos em voo por máquina para o beacon (`diaria-beacon-inflight`) e outros 16 para o run-log (`diaria-runlog-inflight`). O marcador guarda o pid do filho e só é recolhido com o filho morto (a idade, 7 dias, é reserva contra reuso de pid). Filho do beacon e do run-log grava direto, sem lançar outro processo. Spawn só conta quando devolve pid.
- **Run-log que não subiu (#17719).** No teto ou com o spawn falhando, a linha vai para `diaria-runlog-spool` (um arquivo por linha, até 200 de 8 KB, só o dono lê). O próximo filho que gravar a recolhe, tomando cada uma por rename. Linha sem destino por 7 dias é descartada.
- **Commit que não subiu (#17719).** Um `git commit` cujo lançamento não subiu fica pendente no estado e segue no próximo, sem limpar o que foi editado depois. Se o relógio recuar para antes do commit, a marca é descartada, sem tolerância, e o filho ignora a que estiver à frente dele: o arquivo segue como não commitado.
- **Confirmação.** O filho do beacon grava o instante do lançamento que escreveu (`diaria-beacon-confirm/<sessão>-<hash do checkout>`). O hook guarda em `diaria-beacon-stamp/<sessão>-<hash do checkout>` os caminhos ainda não confirmados e os manda junto no lançamento seguinte; o anterior a um `git commit` vai só como tocado, nunca de volta a `dirty_paths`. Cada lançamento leva até ~16 mil bytes de caminhos; o resto fica pendente. `data/` com alvo ausente não confirma. Duas tentativas sem confirmação (a segunda há mais de 30 s), a primeira há mais de 10 min, viram `systemMessage`, repetido no máximo a cada 10 min. É também o que denuncia um Windows que mate o filho junto com o hook.
- **Limpeza.** O filho apaga estado de sessão com mais de 7 dias, no máximo uma vez por dia.
- **`cwd` dentro de `data/`.** O beacon reconhece por texto (o link e o alvo dele) e não sobe a árvore a partir dali. Com o `cwd` no repo, nem o link é lido; fora dele, lê só a entrada do link, no disco local.
- **Relógio.** `lastHeartbeat` ou confirmação mais de 60 s à frente de quem lê não seguram o freio, o relógio, o reenvio nem o aviso.

**Consequência para os guards.** Uma coordenadora viva cujo heartbeat fica parado por 90 min (`SOFT_STALE_MS`), por exemplo com o Drive travado, deixa de contar como ativa em `block-gh-pr-merge-subagent` e `block-branch-checkout-main`. O aviso de falta de confirmação aparece bem antes.

## O que ainda abre `data/` antes de responder

Todos decidem algo com o que leem. Mover a leitura para um processo à parte não resolve, porque o hook teria de esperá-lo.

| Hook (evento) | Quando | Lê | Grava | Se não ler, hoje |
|---|---|---|---|---|
| `block-gh-pr-merge-subagent` | comando de merge | `data/sessions/` (rodadas, concessões, merge lock, lifecycle) | `run-log` (no filho) | bloqueia ou avisa conforme a sonda do diretório |
| `block-branch-checkout-main` | troca de branch | registros de sessão coordenadora | nada | libera |
| `block-unsafe-shared-checkout-ops` | `rm` e git destrutivo | registro da própria sessão | nada | trata a sujeira como alheia (bloqueia) |
| `block-worktree-alien-commit` | `git commit` em worktree | `data/sessions/.worktree-claims/` | nada | ver o docblock do hook |
| `block-askuserquestion-overnight-autonomous` | AskUserQuestion | `data/overnight/.active-session-*.json` (marcador da rodada) | nada | libera |
| `deny-permission-overnight-autonomous` (PermissionRequest) | pedido de permissão | os mesmos marcadores | nada | não nega |
| `block-text-question-overnight-autonomous` (Stop) | fim de turno | os mesmos marcadores | nada | não devolve o turno |
| `pr-create-review` (PostToolUse) | `gh pr create` | marcadores da rodada (effort do review) | `run-log` (no filho) | effort pelo tamanho do diff |
| `block-pr-create-preflight` | `gh pr create` | pelo filho esperado `check-pr-create-preflight.ts`: `data/sessions/` | nada | avisa |
| `notify-continuo-askuserquestion` | AskUserQuestion | registro `continuo` (a credencial mora em `~/.config/diaria/.credentials.json`; `data/` só por compatibilidade, #16377) | nada (manda e-mail) | não avisa |
| `require-writer-context-reads` (PreToolUse Write) | subagente writer | existência dos arquivos de contexto em `data/` | `run-log` (no filho) | não exige |
| `subagent-review-registry-start`/`-stop` | subagente revisor | `data/sessions/subagent-reviews/` | o registro do revisor | não registra |
| `block-dispatch-dictated-attribution` | dispatch de subagente (`Agent`/`Task`) | `data/sessions/` e marcadores de `data/overnight/` (há rodada desta sessão?) | `run-log` do bloqueio (no filho) | ver `hasOwnActiveRound` em `scripts/lib/dispatch-round-tmp.mjs` |
| `block-gh-comment-secrets` | `gh` com `--body-file` | o arquivo de corpo, se estiver em `data/` | nada | recusa |

`consume-merge-grant-on-merge` é `async` em `.claude/settings.json` (#17672): ninguém espera por ele.

`notify-continuo-askuserquestion` não decide nada e poderia ir para um filho; ficou porque o envio do e-mail só se confere numa sessão `continuo` de verdade.

## Desenho do resto (não implementado)

Espelho local mantido por um processo à parte:

1. um sincronizador por máquina (lançado destacado, nunca esperado) copia `data/sessions/`, `data/sessions/.worktree-claims/` e os marcadores de `data/overnight/` para um diretório local, com o instante da última cópia completa;
2. o guard lê o espelho. Espelho ausente ou velho conta como "não consegui ler", e cada guard mantém o comportamento da última coluna da tabela. Quem hoje libera sem estado (checkout, AskUserQuestion) não pode receber um espelho atrasado sem prazo: uma claim ou um marcador novo ficaria invisível e o guard ficaria mais permissivo;
3. a escrita continua em `data/`, no formato atual, para Zen, Neo, `300` e sessões com código antigo seguirem lendo;
4. para claims e concessões, o D1 (`.claude/hooks/lib/d1-locks.mjs`) já guarda locks e concessões e tem prazo de rede, ao contrário da abertura de arquivo.

O ponto a resolver antes é o item 2: qual idade de espelho cada guard aceita.

## Limites conhecidos

- Filho que trava já com o `.lock` do registro (`writeJsonAtomicWithCas`) o segura enquanto existir: dono vivo no mesmo host não é quebrado por idade (`isLockOrphan`). A sessão segue, mas `claim-issue`, `grant-merge` e `heartbeat` no mesmo registro esgotam a espera.
- `Edit a.ts` seguido de `git commit`: se o filho do Edit grava por último, `a.ts` volta a `dirty_paths` até o próximo commit; um commit atrasado também não limpa os caminhos anteriores a ele. Efeito: falso conflito.
- `Write foo` seguido logo de `rm foo` ou `git checkout -- foo`: `block-unsafe-shared-checkout-ops` pode ler o registro antes de o filho gravar e tratar `foo` como alheio. Bloqueio indevido e intermitente, para o lado restritivo.
- A checagem do teto (listar, contar, gravar) não é atômica: hooks simultâneos podem passar um pouco de 16, e uma rajada legítima acima disso perde heartbeat com a mensagem de gravações presas em `data/`.
- O evento vai por argv ao filho e fica visível no `ps` a outro usuário local por instantes; `logSuppressedReviewInstruction` inclui até 500 caracteres do comando.
- Hooks paralelos da mesma sessão disputam o arquivo de estado: um caminho pendente pode perder o reenvio (o job dele já saiu).
- O alvo do link `data/` é lido um nível só; um `cwd` que chegue a `data/` por outro link não é reconhecido.
- O run-log guardado no tmpdir se perde se o tmpdir for limpo antes de outro filho gravar. Com o spool cheio, a linha nova é descartada sem mensagem. Um filho morto entre gravar e apagar a linha tomada faz o próximo gravá-la de novo.
- Um filho lento que leva o commit pendente e só grava depois de o relógio recuar e voltar a passar do instante do commit ainda pode limpar o que foi editado durante o recuo.
- Relógio atrasado em quem lê faz um `lastHeartbeat` legítimo parecer futuro além da tolerância.
