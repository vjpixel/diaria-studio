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
`overnight: contexto 1º turno=N tokens (teto 170000) …`. Vira `AVISO (#14930)`
quando o 1º turno passa do teto (`OVERNIGHT_FIRST_TURN_CEILING`: contexto fixo
cortado mais a expansão do `/diaria-overnight`, SKILL.md de ~224 KB), quando
aparece conector `claude.ai …` ou plugin `@synced` no init (o corte regrediu)
ou quando não houve evento para medir. Não muda o desfecho da rodada.

## Limites e resíduo

- Os stages da edição usam `--output-format json`, que só traz o `usage`
  somado da sessão inteira, sem o 1º turno. O guard ficou só no overnight.
- O `/diaria-continuo` roda pelo cron do Hermes, fora deste repo
  (`docs/continuo-consumidor-externo.md`); o corte lá é na skill
  `hermes-diaria-continuo`.
- Ampliar a lista de conectores negados na edição (Make, Trello, Zoom, Stripe
  e outros que o pipeline não referencia) e remover os Gmails duplicados da
  conta são decisões do editor (#14042).
