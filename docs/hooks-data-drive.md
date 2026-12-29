# Hooks síncronos e `data/` no Google Drive (#17681, #17142)

`data/` é link para o Google Drive. No Zen, a abertura de um arquivo ali já não voltou (pilha de kernel em #17142), e um hook síncrono preso nisso trava a sessão. A regra para hook novo ou alterado: **gravação que não decide nada vai para um filho destacado** (`persistHookRunLog`/`spawnDetachedNode`, `.claude/hooks/lib/hook-run-log.mjs`).

Sob o test runner (`NODE_TEST_CONTEXT`, `DIARIA_TEST_SUITE=1`) a gravação fica no próprio processo. `test/hooks-no-drive-before-response-17681.test.ts` remove essas marcas e reprova o hook convertido que abrir `data/`.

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

O beacon tem teto de 16 gravações em voo por máquina (marcadores em `os.tmpdir()/diaria-beacon-inflight`): com o Drive travado, os filhos presos não se acumulam sem limite. Acima do teto o heartbeat é pulado.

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
| `notify-continuo-askuserquestion` | AskUserQuestion | registro `continuo`, `data/.credentials.json` | nada (manda e-mail) | não avisa |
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
