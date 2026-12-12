# Corte do contexto fixo nos spawns headless (#14930)

Toda sessão de Claude Code carrega, antes da 1ª resposta, as definições dos
conectores claude.ai e dos plugins sincronizados da conta. O app desktop do
editor usa esses conectores (decisão do #14042: nada sai do app sem ele dizer
qual). Os spawns headless do 300 não usam a maioria deles, e o custo se repete
em todo turno. Esta página registra o mecanismo, o que foi aplicado e a
medição.

## Mecanismo (doc oficial conferida em 06/12/2026, Claude Code 2.1.332)

| Alvo | Como desligar só no spawn | Fonte |
|---|---|---|
| Conectores claude.ai (todos) | `ENABLE_CLAUDEAI_MCP_SERVERS=false` no env do filho | code.claude.com/docs/en/mcp, "Disable claude.ai connectors" |
| Conector claude.ai específico | `--settings '{"deniedMcpServers":[{"serverName":"claude.ai X"}]}'` | mesma página; o CLI avisa no stderr `blocked by enterprise policy`, é esperado |
| Plugins sincronizados da conta (`marketing`, `adobe-for-creativity`) | `--settings '{"enabledPlugins":{"<nome>@synced":false}}'` | code.claude.com/docs/en/plugins/loading, fonte `flag` |

As três formas valem só para aquele processo: nada é gravado em
`~/.claude/settings.json`, em `.claude/settings.json` nem na conta claude.ai.
O app desktop recebe os conectores por outro caminho (servidores in-process
entregues pelo próprio app) e não é afetado por nenhuma delas.

`--strict-mcp-config` não serve aqui: ele descarta também o `.mcp.json`
(Clarice e Kit), de que a edição precisa.

## O que foi aplicado

Código em `scripts/lib/headless-context-trim.ts`.

| Spawn | Conectores claude.ai | Plugins sincronizados | Guard do 1º turno |
|---|---|---|---|
| Overnight agendado (`scripts/overnight/run-nightly-chain.ts`) | todos off (env) | off | sim, linha no log da cadeia |
| Review diário da mesma cadeia | todos off (env) | inalterado | não |
| Stages 1-4 da edição (`scripts/lib/edition-stage-runner.ts`: `/diaria-edicao` e a edição agendada, hoje cancelada, ver `scheduled-edicao-setup.md`) | só Granola, Cornélia e Meta Ads negados | off | não (ver limites) |
| `/diaria-continuo` pelo Hermes (`hermes/scripts/claude-delegate.sh`, os dois elos `claude -p`, e `hermes/scripts/continuo-pr-review.sh`), desde o #14950 | todos off (`ENABLE_CLAUDEAI_MCP_SERVERS=false` só no spawn) | off (`--settings` de `hermes/scripts/lib/headless-context-trim.sh`) | não |

Os stages da edição mantêm Gmail (Stage 0 usa `mcp__claude_ai_Gmail__*`),
Google Drive, Beehiiv, Buffer e os demais: a lista de negados é só o que o
editor apontou no comentário de 06/12 da #14930. Os nomes de plugin saem de
`~/.claude/plugins/synced/*/manifest.json` (formato interno do CLI, lido de
forma tolerante) unidos à lista conhecida; um plugin que a organização marca
como obrigatório carrega mesmo assim.

## Medição (06/12/2026, 300, assinatura claude.ai)

`claude --print --max-turns 1 --no-session-persistence --output-format
stream-json --verbose -- "Responda apenas: ok"`, no worktree do repo, auth
conferida com `claude auth status` (`authMethod: claude.ai`) e sem nenhuma
var `ANTHROPIC_*` no ambiente (#5608). Contexto do 1º turno = `input_tokens +
cache_creation_input_tokens + cache_read_input_tokens` do 1º evento
`assistant`.

| Configuração | Contexto 1º turno | Ferramentas | Servidores MCP |
|---|---:|---:|---:|
| sem corte | 114.182 | 883 | 42 |
| plugins sincronizados off | 110.880 | 883 | 30 |
| + `Meta Ads` e `Make` negados | 109.237 | 762 | 28 |
| plugins off + conectores claude.ai off (o overnight) | 71.795 | 123 | 4 |

O corte do overnight tira ~42 mil tokens (37%) de cada turno. Na edição o
ganho é menor (~3 mil dos plugins e ~1 a 2 mil por conector negado), porque os
conectores que ela usa ficam. O número difere dos 157 mil da issue porque
aquela medição foi numa sessão interativa (mais skills, memória e mensagens
iniciais); a diferença relativa é a que importa.

Para medir de novo, rodar o mesmo comando com e sem o corte (gasta um turno
curto da assinatura, nunca crédito de API) e comparar o 1º evento
`assistant`.

## Guard

`evaluateFirstTurnContext` lê o `system/init` e o 1º `assistant` do
stream-json do overnight e grava no log da cadeia
`overnight: contexto 1º turno=N tokens (teto 195000) …`. A leitura é da
CABEÇA do stdout persistido (`.nightly-chain-last-overnight.json`,
`defaultReadOvernightStdoutHead`, #15362), nunca do `stdout` em memória, que
é só a cauda de 1 MiB (#10748) e num overnight real começa no meio da sessão. Vira `AVISO (#14930)`
quando o 1º turno passa do teto (`OVERNIGHT_FIRST_TURN_CEILING`: contexto fixo
cortado mais a expansão do `/diaria-overnight`, SKILL.md de ~224 KB), quando
aparece conector `claude.ai …` ou plugin `@synced` no init (o corte regrediu)
ou quando não houve evento para medir. Não muda o desfecho da rodada.

Desde o #14950 o guard também alarma fora do log:

- Cada problema vira um achado de `scripts/lib/alarm-issues.ts`
  (`firstTurnAlarmFindings`, check `overnight-first-turn-context`, fingerprint
  fixo `teto`, `conectores`, `plugins` ou `sem-medicao`, família `estado`,
  labels `bug` + `alarm-acao`, P2). A cadeia reconcilia a issue a cada noite
  (`defaultReconcileFirstTurnAlarm`, estado em
  `data/overnight/first-turn-context-alarm-issues.json`): cria ou reusa a
  issue, e fecha sozinha depois de 2 noites medidas sem o problema. Noite sem
  1º turno ou sem `system/init` não conta como resolução
  (`firstTurnUnmeasuredFingerprints`).
- `conectores` e `plugins` levam a cadeia a sair `8`
  (`EXIT_FIRST_TURN_CONTEXT_ALARM`), fora de `successExitCodes`, para o
  `Diaria-Systemd-Failed-Units-Alarm` avisar: são regressão determinística do
  corte. É a precedência mais baixa: qualquer outro desfecho ruim da run
  (overnight falhou, sem rastro, review falhou) fica com o próprio exit.
- `teto` só abre issue, sem mudar o exit: mesmo calibrado (seção abaixo), o
  1º turno cresce com o SKILL.md do `/diaria-overnight` sem regressão
  nenhuma, e um teto no exit faria a cadeia sair `8` toda noite até alguém
  recalibrar. Passar o `teto` para o exit `8` segue decisão à parte.
- `sem-medicao` só abre issue, sem mudar o exit: é falha do próprio guard,
  não custo medido. Quando a sessão do `claude` falhou (exit ≠ 0, erro de
  spawn, ou exit 0 com evento `result` em `is_error`), o achado nem é criado
  (a falha já sai `2`).

## Limites e resíduo

- Os stages da edição usam `--output-format json`, que só traz o `usage`
  somado da sessão inteira, sem o 1º turno. O guard ficou só no overnight.
- O `/diaria-continuo` roda pelo cron do Hermes, mas os `claude -p` dele
  saem de scripts DESTE repo (`hermes/scripts/claude-delegate.sh` e
  `continuo-pr-review.sh`, ver `docs/continuo-consumidor-externo.md`), onde o
  corte foi aplicado no #14950. O coordenador do contínuo é o agente do
  Hermes, não uma sessão de Claude Code, e não carrega conector claude.ai.
  O `hermes/scripts/opus-daily-diff-review.sh` roda dentro da cadeia
  noturna, que já tira os conectores pelo env (`buildReviewEnv`); os plugins
  dele seguem inalterados.
- **Calibração do teto (#14950, refeita no #15362).** `OVERNIGHT_FIRST_TURN_CEILING`
  era 170 mil, estimado (contexto fixo medido à mão, ~72 mil, mais a expansão
  do `/diaria-overnight`). O #14950 baixou para 130 mil com as linhas
  `contexto 1º turno=` do `.nightly-chain.log` do 300, mas essas linhas não
  mediam o 1º turno: o guard lia a cauda de 1 MiB do stdout (#10748), e num
  overnight de vários MiB a cauda começa no meio da sessão. O sinal estava
  na própria linha (`mcp=0 tools=?`: sem `system/init` na cauda). O alarme
  #15362 (133.394 em 12/12) também era um turno do fim da sessão.

  | noite | linha do log (cauda, errada) | 1º turno real (cabeça do `.json`) |
  |---|---:|---:|
  | 07/12/2026 | 104.546 | não preservado |
  | 08/12/2026 | 100.314 | não preservado |
  | 09/12/2026 | 80.549 | não preservado |
  | 10/12/2026 | 102.178 | 166.392 |
  | 12/12/2026 | 133.394 | 166.863 |

  O 1º turno real é ~166 mil (ferramentas e init iguais nas duas noites:
  `mcp=4 tools=123`, sem conector nem plugin `@synced`), coerente com ~72
  mil de fixo mais o SKILL.md de ~227 KB. Desde o #15362 o guard lê a
  cabeça do arquivo e o teto é 195 mil: ~17% de folga sobre o maior valor
  real, e abaixo dos ~209 mil que o 1º turno teria se o corte regredisse
  (+42 mil, tabela acima). Recalibrar quando o SKILL.md do overnight
  crescer de forma relevante ou a issue `teto` abrir sem regressão;
  registrar a nova medição nesta tabela.
- Ampliar a lista de conectores negados na edição (Make, Trello, Zoom, Stripe
  e outros que o pipeline não referencia) e remover os Gmails duplicados da
  conta são decisões do editor (#14042).
