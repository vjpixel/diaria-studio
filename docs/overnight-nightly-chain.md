# Cadeia noturna: review diário e overnight agendado

Issue: [#10552](https://github.com/vjpixel/diaria-studio/issues/10552)

Todas as noites, às 00:15 BRT, no `300`:

1. `hermes/scripts/opus-daily-diff-review.sh` revisa o diff acumulado do dia e abre as issues `[daily-review]`.
2. Quando o review termina, `/diaria-overnight --agendado` sobe numa sessão `claude --print` e já encontra essas issues na fila.

O passo 2 roda **qualquer que seja o resultado do passo 1**: review limpo, noop, falha ou timeout. O backlog existe de qualquer jeito. O review continua executável sozinho.

## Peças

| Peça | Papel |
|---|---|
| `scripts/overnight/run-nightly-chain.ts` | Runner. Roda o review, depois o overnight, e devolve o exit code da cadeia. |
| Task `Diaria-Nightly-Chain` (`scripts/lib/scheduled-tasks-table.ts`) | Daily 00:15 BRT. Nasceu `enabled: false`; ligada em 20/10/2026. |
| `/diaria-overnight --agendado` (`.claude/skills/diaria-overnight/SKILL.md`, "Modo agendado") | Zero perguntas, loop estendido ligado, sem teto de horário. |
| `briefing.reason: "agendado-desassistido"` (`scripts/lib/overnight-plan-briefing.ts`) | Registro no `plan.json` (#7497). O gate reprova esse `reason` sem `loop_estendido: true`. |

Decisões do editor (19/10/2026, comentários da #10552): horário 00:15, zero perguntas, loop estendido sempre ligado, **sem teto de horário**. O teto das 08:00 que o corpo da issue propunha foi descartado.

## Como o overnight sobe

O runner monta a sessão no molde de `scripts/edicao-agendada/run-scheduled-edicao.ts`:

- Remove `CLAUDE_CLI_STRIPPED_ENV_VARS` do ambiente do `claude`. O unit faz `EnvironmentFile=-.env`, e o `.env` tem `ANTHROPIC_API_KEY`; a sessão autentica sempre pela assinatura claude.ai (#5608/#6714).
- **Nenhuma das duas sessões recebe as chaves do `.env` (#17776).** O ambiente passa por `stageChildEnv` (`scripts/lib/stage-child-env.ts`): variável com nome de credencial fica de fora, salvo `GH_TOKEN`/`GITHUB_TOKEN` (o `gh` não lê `.env`; no `300` o login é o do HOME) e o login do CLI. Cada script de `scripts/` lê o `.env` pelo preload `stage-child-dotenv.mjs`, inclusive script de worktree em `.claude/worktrees/` (`DIARIA_DOTENV_WORKTREES=1`, só a cadeia liga). Comando que não é script de `scripts/` (`wrangler`, `curl`, `node -e`) não recebe chave. Também não leem o `.env`: clone fora de `.claude/worktrees/` (o contorno `~/dw/{N}`), worktree dentro de worktree e `run-heavy.ts`, que repassa o ambiente ao comando que abre. `node_modules` incompleto no checkout principal não derruba nada: o preload avisa, registra `DOTENV_AUSENTE` (exit 10) e o processo segue.
- Abre a sessão já em `--model claude-sonnet-5-6 --effort medium`, o par do #9530 (versão 5.6 desde o #16181).
- Liga `DISABLE_AUTOUPDATER=1` só no processo filho (#6891).
- Liga `CLAUDE_CODE_FORK_SUBAGENT=0` (#15358) e `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=7200000` (#16235, 2h; o padrão é 10 min e mata o subagente em background, com o processo saindo 0). O prompt e a skill pedem `run_in_background: false` em todo `Agent`; o fork mode desligado sozinho não torna o `Agent` síncrono. `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` fica de fora, porque a espera de CI usa Bash em background. O teto não disputa com outro limite: nem o spawn do overnight nem a unit `oneshot` têm timeout.
- Não passa `--no-session-persistence`, porque a Fase 0 lê o próprio transcript (sonda do #9527 e estimativa de tokens). Também não passa `--max-turns`, porque o editor decidiu que a rodada agendada não tem teto.
- Passa `--add-dir=<alvo real de data/>` quando `data/` resolve pra fora do repo (#10569, o mesmo `dataAddDirArgs` do runner da edição, #9086). No `300`, `data` é link pro Google Drive (`/mnt/hd-sata/GoogleDrive-diaria/diaria-studio-data`), e `--permission-mode acceptEdits` só aceita escrita dentro do diretório de trabalho. Sem o flag, o `plan.json` e o `report.md` da rodada seriam negados sem ninguém para aprovar. Clone sem link (`data/` dentro do repo) não recebe o flag.
- Antes de subir, consulta o `session-registry`. Se já existe uma sessão `overnight` ativa, por exemplo uma rodada aberta à mão que ainda não acabou, o overnight é pulado e a cadeia não abre uma segunda rodada.
- O registro da sessão agendada é feito pela própria skill, com `register --kind overnight --unattended` (#7546). O `session_id` é o do processo `claude`, e só o hook `inject-session-id.mjs` o conhece.

O review recebe o diretório do binário `claude` à frente do `PATH`. Sob systemd o `PATH` é o mínimo, sem `~/.npm-global/bin` (#5549), e o script chama `claude` pelo nome. O review tem teto externo de 2h. O próprio script já limita o `claude -p` dele a 90 min.

## Exit codes

| Exit | Significado | Unit |
|---|---|---|
| 0 | Overnight ok (ou pulado por sessão ativa) e review ok/noop | ok |
| 3 | Review falhou ou estourou o tempo, e o overnight rodou | `failed`, de propósito: o `Diaria-Systemd-Failed-Units-Alarm` avisa |
| 5 | 0 PRs com ≥1 unidade implementada, ou contagem final ausente/inválida (`<!-- overnight-delivery: {"implementedUnits":N,"openedPrs":N} -->` no `report.md` desta run, incluindo fila vazia com zeros). Contagem por unidade, incluindo lotes e mini-rodadas; PRs incluem drafts e já mergeados (#11235). | `failed`: `Diaria-Systemd-Failed-Units-Alarm` |
| 4 | Overnight saiu 0 sem gravar `plan.json` nem `report.md` em `data/overnight/*` durante a run: aborto cedo (#10808) | `failed`, de propósito |
| 2 | Overnight falhou: exit ≠ 0 do `claude`, ou evento `result` com `is_error`. O exit original fica no log | `failed` |
| 1 | Binário `claude` não encontrado; nada rodou | `failed` |
| 8 | O overnight rodou sem outro problema, mas o guard do 1º turno achou conector claude.ai ou plugin `@synced` de volta no init (#14950). A issue de alarme é aberta ou reusada na mesma run; contexto acima do teto (ainda estimado) só abre a issue, sem exit 8 (`docs/headless-context-trim.md`, seção "Guard") | `failed`: `Diaria-Systemd-Failed-Units-Alarm` |
| 9 | `gh auth token` falhou no ambiente que o overnight receberia (#17776): o overnight não sobe (`overnight=gh-unauthenticated`), porque sem `gh` ele não lê a fila. Conferir `gh auth status` no usuário da unit | `failed` |
| 10 | Algum script aberto pela cadeia não conseguiu ler o `.env` (ausente, ilegível ou vazio) e rodou sem as chaves (#17776). A linha `.env NÃO CARREGADO` lista os scripts. Qualquer outro desfecho ruim da run vence | `failed` |

Log da task: `data/overnight/.nightly-chain.log` (gravado pelo task-runner só quando o processo termina). Log incremental, linha a linha na hora em que é emitida: `data/overnight/.nightly-chain.live.log` (#10672) — é ele que sobra quando a cadeia morre no meio (reboot, OOM, `systemctl stop`), com o início e o veredito do review já gravados antes de o overnight subir. O caminho dele deriva do `logPath` da task (`x.log` → `x.live.log`), e a cada run o da run anterior vira `.nightly-chain.live.log.prev` (#10699), então o arquivo não cresce sem limite. Saída incremental do `claude --print` do overnight: `data/overnight/.nightly-chain-last-overnight.json` (desde #10699, **JSONL de eventos `stream-json`**, um objeto por linha; o evento `result` contém o resultado final). stdout do review: `.nightly-chain-last-review.log`, no mesmo diretório; stderr dos dois filhos: `.nightly-chain-last-{review,overnight}.stderr.log`. Os filhos escrevem diretamente nesses arquivos durante a execução, preservando uma geração `.prev` quando cada etapa começa. O review também preserva os eventos Claude durante a execução em `data/continuo/last-daily-review-output.jsonl` (com uma geração `.prev`); só um evento `result` sem erro gera o texto usado pelo gate de resumo e avanço do marco. Transcript final do review: `data/continuo/last-daily-review-output.txt`, que é o mesmo arquivo de antes.

O que cada passo deixa no log da cadeia:

- **Review** (#10779): `review: {status} exit=N resumo=… tail=…`. O `noop` só é reconhecido pela linha exata `[daily-review] nada novo desde o último review (…) — noop`, ancorada por linha: o stderr do review carrega o stream-json inteiro, e um diff que contivesse "— noop" num `tool_result` rotulava um review completo como noop. O `tail` descarta os eventos stream-json e corta cada linha em 500 caracteres. A linha `RESUMO-DAILY-REVIEW:` não sai mais no stderr; com status `ok` ela é lida de `last-daily-review-output.txt` e entra como `resumo=`.
- **Overnight** (#10808): `overnight: resultado subtype=… is_error=… turns=N duracao_s=N tail=…`, com as últimas linhas do texto final do `claude`, ou um `AVISO` explícito quando o stream-json não tem evento `result`. Depois, `overnight: rastro {dir}/plan.json` com o que a rodada gravou. Se nenhum `plan.json`/`report.md` em `data/overnight/*` foi modificado desde o início do passo, a linha é `overnight: SEM RASTRO` e a cadeia sai 4: "fila vazia" grava `plan.json` na Fase 0 (e, no modo agendado, um `report.md` curto), então sair sem nada é aborto cedo, que antes aparecia como `overnight=ok`. Com rodadas simultâneas (#18156), o diretório cujo `plan.json` tem `session_id` diferente do `claude` que a cadeia iniciou vira a linha `overnight: rodada concorrente ignorada` e não conta nem como pendência, nem como rastro, nem como entrega. Sem `session_id` de um dos lados (stream sem o id, plano sem o campo ou ilegível, diretório só com `report.md`), o rastro continua cobrado.

## Armar no `300` (passos manuais do editor)

Executado em 20/10/2026 (passos 1 a 3; o rearme do watchdog pós-#10565 incluso). Ordem original:

1. **Ligar a task no registro.** Remover `enabled: false` da entrada `Diaria-Nightly-Chain` em `scripts/lib/scheduled-tasks-table.ts` (PR de uma linha). Sem isso o `setup-systemd-timers.ts` não gera o unit, e o `run-task.ts` pula a execução. Ela nasce desligada para o `Remediate-Never-Armed-Tasks` (#8153) não armá-la sozinho antes do passo 3.
2. **Gerar e armar o timer**, no checkout do `300` já atualizado com o merge:
   - `npx tsx scripts/setup-systemd-timers.ts --task Diaria-Nightly-Chain`
   - `npx tsx scripts/arm-systemd-timers.ts --task Diaria-Nightly-Chain`
   - conferir com `systemctl --user list-timers --all | grep nightly-chain`
3. **Tirar o review do cron fixo das 09:00.** O job Hermes `645d5debb7f0` roda o mesmo `opus-daily-diff-review.sh` às 09:00. Pause-o no mesmo dia do arme (`hermes cron pause 645d5debb7f0`; confirme o verbo com `hermes cron --help` e o estado com `hermes cron list --all`, porque sem `--all` o job pausado não aparece). Pausar em vez de remover preserva o caminho de volta. Se os dois ficarem ligados, nada quebra: o marco `data/continuo/last-daily-review-sha` já avançou à meia-noite e o run das 09:00 sai noop, ou revisa só o que entrou de madrugada.
4. **Decidir o aviso no Telegram.** O job Hermes é `no_agent=True` e entregava no Telegram o resumo do review quando havia problema (findings > 0, issue que falhou, resumo ilegível). Pela cadeia, esse resumo vai pro log da task. As issues `[daily-review]` continuam sendo abertas, e é nelas que o trabalho acontece; só a notificação some. Se o editor quiser mantê-la, o caminho é um job Hermes leve que leia a última linha `RESUMO-DAILY-REVIEW:` de `data/continuo/last-daily-review-output.txt` depois das 00:15. Fica fora deste PR.
5. **Primeira noite.** Na manhã seguinte, conferir `data/overnight/.nightly-chain.log`, o `plan.json` da rodada (`briefing.reason: "agendado-desassistido"`, `loop_estendido: true`) e `systemctl --user status diaria-nightly-chain.service`.

Para desarmar, voltar `enabled: false` (o `run-task.ts` passa a pular) ou `systemctl --user disable --now diaria-nightly-chain.timer`, e despausar o job `645d5debb7f0`.

## Limitações conhecidas

- **Watchdog precisa do rearme pós-#10565.** Desde o #10565 o `Diaria-Overnight-Watchdog` roda 24h (antes, só de 18:00 a 09:00 BRT), então uma rodada agendada que passe das 09:00 continua vigiada. Isso só vale na máquina depois de regerar e recopiar o timer (`docs/overnight-watchdog-setup.md`, "Rearme depois do #10565"); com o timer antigo armado, a rodada fica sem detecção externa de stall entre 09:00 e 18:00.
- **Sem turno de usuário.** Em `claude --print` ninguém digita o próximo turno. O processo espera trabalho em background e dá outro turno ao modelo quando ele termina, mas subagente e Monitor só dentro do teto de espera ociosa (https://code.claude.com/docs/en/headless, "Background tasks at exit", lido em 22/12/2026). O prompt leva a `NO_BACKGROUND_DIRECTIVE` dos stages da edição agendada e a `OVERNIGHT_AGENT_DIRECTIVE`. Se o teto estourar, o `.nightly-chain-last-overnight.stderr.log` tem a linha `Background tasks still running`.
- **Colisão com a edição.** Se uma edição diária estiver em curso, o guard de colisão editorial (Fase 1 passo 1 da skill) encerra a Fase 1 (`preempted_by: edicao_editorial`) e a rodada segue para 1.5 e relatório. Não existe pausa à espera da edição: numa sessão `--print` não há turno seguinte para retomar (#10570).
- **Permissões.** A sessão roda com `--permission-mode acceptEdits`, igual aos stages da edição agendada. Comando Bash fora da allowlist de `.claude/settings.json` é negado, e não há ninguém para aprovar. Se a primeira noite mostrar negações recorrentes no JSON de saída, o conserto é ampliar a allowlist. Prova de 27/10/2026 logo abaixo.
- **Confiança do workspace.** `claude -p` nunca mostra o diálogo de confiança, e a doc diz que as regras `permissions.allow` de `.claude/settings.json` só valem num diretório já confiado (https://code.claude.com/docs/en/permissions, "Project allow rules and workspace trust"). No `300`, `/home/vjpixel/diaria-studio` tem `hasTrustDialogAccepted: true` em `~/.claude.json`, e worktree herda a confiança do checkout principal. Se essa marca sumir (máquina nova, `~/.claude.json` recriado), toda a allowlist do projeto é ignorada, e o único sinal é uma linha `Ignoring N permissions.allow entries ... this workspace has not been trusted` no stderr (`.nightly-chain-last-overnight.stderr.log`). Foi o que aconteceu com o 1º run da prova num clone fora do repo: 38 negações, inclusive `gh pr view` e `node -e`. **Desde o #11383 isso alarma:** antes de subir o `claude`, `run-nightly-chain.ts` e `run-scheduled-edicao.ts` leem `~/.claude.json` (ou `$CLAUDE_CONFIG_DIR/.claude.json`) e procuram a marca no repo ou num ancestral (`scripts/lib/claude-workspace-trust.ts`). Sem ela, ou com o arquivo ausente/ilegível (mensagem própria, `NÃO VERIFICÁVEL`, nunca tratado como confiado), o runner loga o motivo e sai `6` (`EXIT_WORKSPACE_UNTRUSTED`), fora de `successExitCodes`, e o `Diaria-Systemd-Failed-Units-Alarm` avisa. Na cadeia, o review do dia roda antes e o overnight é pulado (`overnight=untrusted-workspace`). Defesa adicional: a linha `this workspace has not been trusted` no stderr da run também vira exit `6` (na edição agendada, só quando o stage falha e a linha sobra no tail). Conserto: abrir `claude` interativo na raiz do repo uma vez e aceitar o diálogo.
- **Auth do CLI fora da assinatura (#11887).** Em 02/11/2026 o `claude` interativo do `300` mostrou "API Usage Billing" sem nenhuma var `ANTHROPIC_*` no ambiente: o filtro `claudeCliEnv` (#5608/#6714) só tira vars, não credencial gravada. Desde o #11887, antes de subir qualquer `claude`, `run-nightly-chain.ts` e `run-scheduled-edicao.ts` rodam `claude auth status --json` com o mesmo ambiente do filho (`scripts/lib/claude-auth-method.ts`). Só `authMethod: claude.ai` (ou `oauth_token` vindo de `CLAUDE_CODE_OAUTH_TOKEN`, sem `ANTHROPIC_AUTH_TOKEN`) passa; `api_key`, `api_key_helper`, `third_party`, provider diferente de `firstParty`, ou sem sessão: o runner loga o motivo e uma linha de evidência sem valores (nomes de var, presença de `primaryApiKey`/`apiKeyHelper`/`env` nos settings) e sai `7` (`EXIT_AUTH_NOT_SUBSCRIPTION`), fora de `successExitCodes`, e o `Diaria-Systemd-Failed-Units-Alarm` avisa. Na cadeia, nem o review nem o overnight sobem (`overnight=auth-not-subscription`). Rótulo de `authMethod` desconhecido (fora dos 6 do CLI 2.1.310, sem `apiKeySource`) bloqueia a cadeia mas, na edição agendada, só alerta (linha `WARN ... reason=auth-unrecognized-method`): um rename do CLI não pode parar a edição do dia. `auth status` que não conclui (binário ausente, timeout, saída sem JSON) só avisa. Diagnóstico à mão: `npx tsx scripts/diagnose-claude-auth.ts` (ambiente cru e do filho, mais a evidência). Conserto: remover a fonte de auth da API e `claude /login` com a assinatura; nunca configurar key nem crédito.
  - **Hipóteses abertas da causa (#11887).** No bundle do CLI 2.1.310, uma fonte de key presente rebaixa o token claude.ai para `none` em `auth status`, então basta uma key gravada para o CLI preferi-la com `.credentials.json` válido. As fontes que o CLI consulta: `ANTHROPIC_API_KEY` aprovada (fica em `customApiKeyResponses.approved` do `~/.claude.json`), `primaryApiKey` no `~/.claude.json` (gravado por `/login` com conta do Console, rótulo `apiKeySource: "/login managed key"`), `apiKeyHelper` em qualquer settings, e o `env` dos settings (`~/.claude/settings.json`, `.claude/settings.local.json`). Conferido em 02/11/2026, depois do `/login`: sem `customApiKeyResponses` no `~/.claude.json` nem nos backups de `~/.claude/backups/` (a via "var aprovada" fica improvável), sem `primaryApiKey` e sem `apiKeyHelper`. O `/login` com a assinatura apaga `primaryApiKey`, então a via "key do Console gravada" não pôde ser descartada: é a hipótese mais provável. A próxima ocorrência sai com o `apiKeySource` na linha do alarme.
  - **Rodadas anteriores.** O evento `init` do stream-json grava `apiKeySource`: `grep -o '"apiKeySource":"[^"]*"' data/overnight/.nightly-chain-last-overnight.json data/overnight/.nightly-chain-last-review.stderr.log`. Em 02/11/2026 os dois últimos (overnight de 01/11, review de 02/11) davam `"none"`: as rodadas agendadas não usaram key.

## Prova da allowlist (#11235)

Rodada em 27/10/2026 no `300`, depois dos PRs #11250, #11267 e #11275, num worktree descartável sob o checkout confiável (`.claude/worktrees/probe-11235-allow`, branch `probe/allow-11235-base`, criado de `origin/master` 67de39c23). Comando, com as variáveis de `CLAUDE_CLI_STRIPPED_ENV_VARS` removidas do ambiente e `DISABLE_AUTOUPDATER=1`:

```
claude --print --permission-mode acceptEdits --model claude-sonnet-5-6 --effort medium \
  --no-session-persistence --output-format stream-json --verbose < prompt.txt
```

O prompt pedia cada comando numa chamada Bash própria, sem reescrever. A coluna "negado" vem do `permission_denials` do evento `result`, não do texto do modelo. Push foi sempre `--dry-run`, e escrita no GitHub só com `--help`. `gh pr merge` ficou fora.

**Antes** é a rodada agendada 261027 (03:23Z, antes do #11250), lida de `.nightly-chain-last-overnight.json` (`.prev` para a 261026). "n/o" = não aparece negado naquele log.

| Comando | Antes (261026/261027) | Depois (prova 27/10) |
|---|---|---|
| `git status`, `rev-parse`, `merge-base`, `log`, `show`, `diff`, `branch --show-current`, `worktree list` | n/o (read-only) | rodou |
| `git fetch origin master` | negado | rodou |
| `git checkout -b <branch> origin/master`, `git checkout <branch>` | n/o | rodou |
| `git pull`, `git checkout master && git pull` | negado | rodou |
| `git add <arquivos>` | negado | rodou |
| `git commit -m` (inclusive multilinha), `git commit -F <arquivo>`, `git commit -F - <<'EOF'` | negado | rodou |
| `git add a && git commit ...` | negado | rodou |
| `git reset --soft HEAD~1` | n/o | rodou |
| `git push --dry-run -u origin <branch>`, `git push --dry-run origin --delete <branch>` | n/o | rodou |
| `git worktree add -b ...`, `git worktree prune` | n/o | rodou |
| `mkdir -p data/overnight/...`, `cp`, `touch`, `wc`, `sed -i`, redirect `> arquivo` no worktree | n/o | rodou (acceptEdits) |
| `npm ci`, `npm ci --prefer-offline`, `npm ci --dry-run` | negado | rodou |
| `npx tsc --noEmit` / `npx tsc --version` (inclusive `2>&1 \| tail`) | negado | rodou |
| `npx tsx --test ...`, `NODE_TEST_SNAPSHOTS=1 npx tsx --test ...` | n/o | rodou |
| `npx tsx scripts/lib/gh-pr-safe-edit.ts`, `scripts/resolve-review-threads.ts --check`, `scripts/gh-pr-review-api.ts list-comments` | n/o | rodou |
| `node -e`, `gh auth status`, `gh pr view/checks/list`, `gh pr create --help`, `gh issue view/list`, `gh issue comment/edit/create --help`, `gh run list`, `gh search issues`, `sleep`, `date` | n/o | rodou |
| `git -C <worktree> add/status/fetch/checkout/log` | negado | **negado** |
| `cd <dir> && git ...` | n/o (`cd <dir> && python3`/`grep` negados) | **negado** |
| `git merge --ff-only origin/master` | n/o | **negado** |
| `node --test`, `node --import tsx --test`, `npx --no-install tsx --test`, `node_modules/.bin/tsx --test` | negado | **negado** |
| `for f in a b; do echo $f; done` (variável não verificável) | n/o | **negado** |
| `gh api ...` cru | n/o | **negado** (de propósito) |
| `python3 - <<'EOF'` (edição por script) | negado | não testado; fora do fluxo, editar é pela ferramenta Edit |

Desde o #16618 os testes rodam por `npm run test:file -- <arquivos>` (coberto pela regra `Bash(npm run *)`), que aplica a barreira da suíte; a linha do `npx tsx --test` na tabela registra a prova, não a forma a usar: hoje ela é barrada pelo hook `block-tsx-test-direct` (#17805) e não tem regra no allow list (#17865).

Nenhuma forma ainda negada é exigida pelo fluxo documentado, por isso a prova não acrescentou regra ao allow list. Na 261027 elas apareceram como contorno depois que a forma canônica foi negada: sem `npm ci`, os subagentes buscavam o `tsx` do checkout principal; sem `git add`, tentavam `git -C`. As formas canônicas estão em `context/overnight-dispatch-rules.md` (item 9), e `test/overnight-agendado-allow-list-11235.test.ts` trava as duas listas (`OVERNIGHT_REQUIRED_BASH_COMMANDS` e `OVERNIGHT_PROBED_DENIED_FORMS`). Desde o #17018, `git -C <próprio worktree> status|diff` somente-leitura é aprovado pelo hook de `PermissionRequest` na fase autônoma, sem regra de allow.

Limites da prova: escrita em `.claude/` não entrou (é a #11255, regra 34 das regras de dispatch). A sessão da prova roda no worktree, sem o `.claude/settings.local.json` do checkout principal (gitignored, com `Bash(npx tsx *)` no `300`), então ela é mais restrita que o coordenador real, não menos. Os subagentes herdam as permissões da sessão do coordenador (medido na prova seguinte, #11383). A confirmação final continua sendo o `report.md` da próxima rodada agendada.

### Subagentes herdam a allowlist (#11383)

O #11235 afirmou a herança sem medir. Medido em 27/10/2026 no `300` (Claude Code 2.1.310): mesmo comando acima, com as variáveis de `CLAUDE_CLI_STRIPPED_ENV_VARS` fora do ambiente, num worktree descartável sob o checkout confiável (`.claude/worktrees/probe-11383-sub`, de `origin/master` c07fe5791, com `npm ci` feito). O prompt mandava o coordenador rodar, um por chamada Bash, Write de um arquivo temporário, `git add`, `git commit -m`, `git fetch origin master`, `npm ci --dry-run` e `npx tsc --version`, e depois disparar UM subagente via Agent (`subagent_type: dev-implementador`, `isolation: worktree`) com a mesma lista.

| Comando | Coordenador | Subagente (`dev-implementador`, worktree próprio) |
|---|---|---|
| Write do arquivo temporário | rodou | rodou |
| `git add <arquivo>` | rodou | rodou |
| `git commit -m "..."` | rodou | rodou |
| `git fetch origin master` | rodou | rodou |
| `npm ci --dry-run` | rodou | rodou |
| `npx tsc --version` | rodou (`Version 5.9.3`) | rodou (`Version 5.9.3`) |

`permission_denials` do evento `result` veio vazio, o stderr veio vazio, e o stream-json (os eventos do subagente chegam com `parent_tool_use_id`) mostra cada `tool_result` do subagente sem erro. O subagente rodou em `.claude/worktrees/agent-<id>`, branch `worktree-agent-<id>`, sem `node_modules`: o `npx tsc` dele achou o `tsc` subindo até o `node_modules` do checkout principal, que é o pai do worktree. Para um comando de leitura isso é inofensivo, mas é a mesma rota pela qual a 261027 acabou usando o `tsx` do checkout principal; o `npm ci` do próprio worktree (item 3 das regras de dispatch) continua obrigatório. Conclusão: na mesma sessão, o subagente não é negado onde o coordenador não é. Nenhum push, nenhum `gh`; os dois worktrees e as duas branches da sonda foram removidos.

Limites: o achado vale para o subagente dedicado com `isolation: worktree`, o formato que o overnight usa. Nenhum comando foi negado ao subagente, então não ficou provado que uma negação dele apareceria no `permission_denials` do coordenador; o stream-json já mostra o erro no `tool_result` do subagente.
