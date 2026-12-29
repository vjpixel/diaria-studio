---
name: diaria-overnight-v2
description: "Piloto da #16653: versão curta do /diaria-overnight, para comparar com a atual. Briefing único com o editor e depois a fila até o merge, sem perguntas. Uso — `/diaria-overnight-v2 [--dry-run] [--bugs] [--priority P0,P1,P2,P3] [--agendado]`."
disable-model-invocation: true
model: claude-sonnet-5-6
effort: medium
---

# /diaria-overnight-v2

**Leia `context/rodadas/nucleo.md` inteiro antes de qualquer outra coisa.** Ele
manda em início, fila, despacho, CI, merge e fechamento. Aqui está só o que é
próprio do overnight.

**Objetivo:** o editor sai; você resolve a fila elegível sozinho, até ela secar.
**Pronto quando:** nenhuma issue elegível sem status terminal, nada em voo,
relatório registrado, claims soltas e registro encerrado.

`{K}` = `overnight`. Teto de **10 worktrees** por onda. Plano em `data/overnight/`.
Marcadores, branches e registro são os mesmos do `/diaria-overnight`: os hooks
valem sem mudança. Não rodar junto com a skill atual: estraga a comparação.

A cadeia noturna (`scripts/overnight/run-nightly-chain.ts`) continua chamando a
skill atual. Esta só roda quando alguém a invoca.

## Argumentos

- `--dry-run`: até a tabela da fila, **sem nenhum efeito externo**. Os passos 4 e 5 só listam. Pular o `sync-issue-labels` do início; nada leva `--apply`; nenhuma label, rota, comentário, claim, fixer, review, merge ou pergunta. Encerrar com `overnight-session-marker.ts --end` e `session-registry.ts end`.
- `--bugs`: só issue com label `bug`. `--priority P0,P1`: só essas. Valem também para issue nova no meio da rodada. Gravar `bugs_only` e `priority_filter` no plano.
- `--agendado`: ver "Modo agendado". Só pela flag; nunca inferir pela falta de terminal.

## Regra 1: nenhuma pergunta depois do briefing

Do `--phase autonomous` até o fim: sem `AskUserQuestion`, sem pergunta em texto,
sem pedido de permissão, sem halt que espera resposta. Mensagem só informa.

- Issue ambígua: `pulada`, motivo `ambigua`, comentário com o que falta decidir. Se é trade-off, rotear com `--track overnight --motivo trade-off`: a pergunta entra no próximo briefing.
- Halt: imprimir o banner para registro e seguir com o que não depende da causa. Falha que não se recupera (autenticação, rede fora por mais de 30 min, registro de sessões indisponível): soltar o que der, escrever o relatório antecipado sem review consolidado e encerrar.
- O editor falou no meio: responder curto e continuar na mesma volta.

## Fase 0: briefing, com o editor presente

1. Núcleo, seção 1. Depois do registro: `npx tsx scripts/overnight-session-marker.ts --start`.
2. `npx tsx scripts/lib/check-watchdog-armed.ts`. Só avisa: não armado, citar no relatório e seguir.
3. **Sonda do modelo.** O modelo do frontmatter só é certo no primeiro turno. Rodar `sleep 1` em segundo plano, encerrar o turno e, quando ele voltar, `npx tsx scripts/lib/effective-model-probe.ts`.
   - 0: seguir.
   - 1: erro, halt (o editor ainda está presente).
   - 2: o par diverge. Pedir ao editor `/model` com o par do frontmatter e sondar de novo.
   - 3: ainda é o turno da invocação, repetir o passo.
4. **PRs abertas de rodadas anteriores.** As de branch `overnight/` passam pelo gate extra e pelo gate de merge (núcleo, seção 5): só entra PR com CI verde e fora de draft, e draft nunca é promovido. A que falha vai ao briefing, sem comentário repetido a cada rodada. Prefixo de branch não prova origem. As demais, inclusive draft de rodada anterior, viram pergunta no briefing. Nunca mergear PR que a skill não criou, salvo o passo 5 e o `orphanAction` do núcleo, os dois pelo gate extra.
5. **PR `continuo/*` sem review independente** (só do studio): `npx tsx scripts/check-pr-review-authenticity.ts --pr N`. 1 ou 2: assumir. 0 ou 3: não tocar. Ao assumir, o gate extra inteiro (`sensitive-path-guard.ts` com `--json`, review independente) e o gate de merge do núcleo. Achado de confiança alta: não mergear, comentar. Gravar `continuo_pickups: [{pr, verdict}]` e citar no relatório.
6. Núcleo, seção 2. **Issue que o track já exclui** (`execTrack` diferente de `overnight`): gravar `status: "fora-da-rodada-por-track"`, `in_round: false` e `exec_track_painel`. Não é `pulada`: sem comentário, sem label e sem nova rota, porque não houve veredito novo. Fica no plano. Nas outras, `in_round: true` = entrou no trabalho da rodada (`elegivel` e `precisa-resposta`, mesmo que depois vire `pulada`); `false` = excluída já nesta triagem. Classificar:

| Classe | Quando | O que fazer |
|---|---|---|
| `elegivel` | direção clara, nada a perguntar | entra na fila |
| `precisa-resposta` | uma pergunta objetiva resolve, ou tem `trade-off-real` | vai ao briefing |
| bloqueio externo | depende de conta, credencial ou outra issue | `pulada`, `bloqueio-externo` ou `bloqueio-execucao`, rotear |
| `requer-sessao-local` | exige editor, outra máquina, ou é `.claude/` no agendado | `pulada`, rotear `develop` |
| `sem-direcao-acionavel` | nem uma pergunta resolve | `pulada`, rotear `fora-de-rodada --motivo sem-direcao` |
| `not-this-week` | adiada | `pulada`; com data, rotear `agendada`; sem data, `bloqueada --motivo not-this-week` |
| `fora-do-escopo` | filtro da invocação, ou unidade que mexeria em muitos lugares de uma vez e pede aprovação do diff antes | `pulada`, rotear `develop` no segundo caso |

7. **Tabela da fila**, impressa antes de perguntar: `#N`, prioridade, classe, título e motivo. Marcar `painel diz {track}` quando a sua classe diverge do `execTrack`, e `candidata claude-dir` quando o fetch apontar.
8. **Briefing único.** `AskUserQuestion` com até 4 perguntas por chamada e quantas chamadas precisar, dizendo antes quantas são no total. Cada pergunta traz a opção recomendada primeiro, com o motivo, e "decido depois". Perguntar só o que o editor precisa decidir; o que tem resposta documentada se decide. Junto:
   - "Incluir toda a fila desbloqueada nesta rodada?" grava `loop_estendido`. `true`: esgotada a fila do briefing, trabalhar também toda issue aberta sem bloqueio, inclusive análise e `P3`. `false`: só a fila do briefing e as novas com direção clara. Dispensar a pergunta se não muda o trabalho (`false`).
   - Pedir os números do `/usage` (janela de 5 h e semanal) para `uso_inicio`, e o que mais vai rodar na conta durante a noite.

   Resposta: registrar e rotear como no núcleo. Pede trabalho: a issue vira `elegivel`. "Não fazer": `--track fora-de-rodada --motivo decisao`, com a razão citando a decisão ("decisão do editor em {data}: ..."), e fechar; no plano, `pulada`, `fechada-durante-a-sessao`. "Decido depois": `pulada`, `sem-resposta`, sem comentário; a label de trade-off fica.
9. Gravar `briefing` no plano: `asked`, `reason` (`asked`, `dry-run`, `sem-editor-presente`, `agendado-desassistido`, `sem-precisa-resposta` ou `desconhecido`), `precisa_resposta_count`, `loop_estendido_asked`, `batch_approval_asked: false`; e `batch_approval: "autonomous"`. `npx tsx scripts/check-overnight-plan-briefing.ts --plan {plano}`: 1, corrigir o campo.
10. Compor unidades e a ordem: P0, P1, P2, P3. Gravar em `issues[]` cada issue com `number` (ou `ref`), `priority`, `status`, `in_round`, `batch`, `source`, `motivo`. Inicializar `findings_depth: 0`, `rescans_done: 0`, `stall_events: []`, `resume_state: null`, `waves: []`.
11. `npx tsx scripts/overnight-session-marker.ts --phase autonomous`. Recusou por falta de sonda: fazer a sonda. `--accept-divergent-model` só com o editor tendo aceitado agora. Dizer ao editor que ele pode sair.

Fila vazia: relatório curto, `--end` do marcador e `end` do registro.

## Fase 1: autônoma

Repetir até a fila secar:

1. **Colisão com a edição.** Antes de cada onda, `npx tsx scripts/lib/find-current-edition.ts --stage 2` (repetir com 3, 4 e 5) e arquivo novo em `data/editions/` de hoje ou amanhã. Edição em curso: terminar só a unidade corrente, gravar `preempted_by: "edicao_editorial"`, `preempted_at`, `preempted_pending`, e ir à Fase 2 (review consolidado) e depois à Fase 3. Disco e memória, pelos guards do núcleo, também preemptam: `"disco"` na hora; `"memoria"` depois de 6 medições baixas seguidas sem nada em voo.
2. **Onda.** Núcleo, seção 3. Depois do claim: `npx tsx scripts/record-overnight-wave.ts --plan {plano} --units "A,B;C" --deferred N --open-pr-slots S`. `;` separa unidades, `,` separa issues do lote. 1: acima do teto ou onda inválida, recompor. Ele já grava o custo do coordenador por onda.
3. **Despacho, review e merge.** Núcleo, seções 4 e 5. Merge serial; o resto em paralelo. No `--fleet-review` do registro, `skipped: review leve do coordenador`.
4. **Eventos**, com `npx tsx scripts/log-event.ts --edition {rodada} --agent overnight --level info --message {evento} --details {json}`: `dispatch`, `pr_opened`, `ci_green` (exige `pr`; o script confere o gate e recusa se não estiver verde), `merged`, `pulada`, `draft`, `preempted`. O mesmo horário vai em `timeline` da issue. É o que o watchdog lê.
5. **A cada 3 ondas:** `npx tsx scripts/lib/effective-model-probe.ts --midround`. Divergiu: citar no relatório, sem parar.
6. **Fila parece vazia:** `npx tsx scripts/check-overnight-fila-convergence-gate.ts --plan {plano}` e `npx tsx scripts/check-block-staleness.ts --plan {plano}`. 1: classificar as issues novas (`source: "mid-round"`) ou reavaliar o bloqueio caducado, e voltar ao passo 1. "Não verificado" não é fila vazia: tentar de novo. O gate de convergência já soma `rescans_done`: não somar à mão. Nenhum número encerra a rodada, nem hora do dia.
7. **Issue pulada por exigir sessão com editor:** `npx tsx scripts/check-skipped-develop-track.ts --plan {plano}`. 1: rotear as listadas para `develop`.

Achado desta rodada (`session-finding` criada depois de `started_at`) não entra na
fila principal: é da Fase 2.

### Silêncio não é progresso

- Ao despachar, retomar ou começar a esperar CI: armar **um** timer, `sleep 1200` com `run_in_background`, parando o anterior com `TaskStop`. Nunca `ScheduleWakeup`, que reabre a skill.
- Ao acordar, por qualquer motivo: conferir primeiro o gate de cada PR em espera e o estado de cada unidade. Falta de notificação não quer dizer "ainda rodando". `SendMessage` que voltou "queued" não garante aviso: conferir.
- 45 min sem avanço numa unidade, ou 3 notificações iguais seguidas: gravar em `stall_events` (`at`, `reason`, `resumed_at: null`), evento `stall_detected`, banner informativo, e agir: retomar, trocar o agente ou pular a unidade. Ao voltar, preencher `resumed_at`.
- O watchdog externo (`scripts/overnight-watchdog.ts`) é rede, não substitui o timer.

## Fase 2: review consolidado e achados

Núcleo, seção 7, com a fila seca e nenhuma PR não-draft aberta. No máximo duas
mini-rodadas de achados:

1. Depois do review, `findings_depth` 0: issues `session-finding` com direção clara viram a mini-rodada 1. Antes dela, gravar `minirodada_base_sha_1` e `findings_depth: 1`. O review seguinte cobre só daí em diante.
2. `findings_depth` 1: gravar `review_1_5b_has_p2` e **só depois** `review: "done (depth 1)"`. Há `P2` ou pior: mini-rodada 2, com `minirodada_base_sha_2` e `findings_depth: 2`. Não há: Fase 3.
3. `findings_depth` 2: achado novo fica para a próxima rodada.

Ao fim de cada nível, `review: "done (depth N)"` ou `"skipped: motivo (depth N)"`.
Mini-rodada sem merge: pular o review dela.

## Fase 3: fechamento

Antes do passo 1 do núcleo, parar o timer. Núcleo, seção 8, mais:

- `npx tsx scripts/check-exec-track-coverage.ts --plan {plano}`, junto dos gates. 1: preencher `exec_track_painel` nas listadas e repetir.
- `npx tsx scripts/report-overnight-waves.ts --plan {plano}` entra no relatório. Veredito de voltar o teto a 6: abrir issue propondo a mudança.
- No relatório: `continuo_pickups`, `stall_events`, preempção, contagem de `P2 pulados`, `rescans_done` e as perguntas para o próximo briefing.
- `uso_fim` do piloto: ninguém está presente. Gravar `null` com a hora do fim e deixar, no topo das pendências do editor, "abrir `/usage` e informar os números", com o aviso de que a janela de 5 h pode já ter virado.
- `npx tsx scripts/overnight-session-marker.ts --end`, imediatamente antes do `end` do registro. Vale em toda saída, inclusive antecipada.

## Retomada

`mode: resume` no caminho do plano: reler o `{plano}`, `--start` de novo, sonda,
e `--phase autonomous` antes de qualquer ação, porque o `--start` volta para
briefing. Nenhum campo do plano é zerado (núcleo, seção 1, passo 8). Se
`resume_state` existe, começar pela fase que ele diz. Senão, a tabela. Nela,
`review` só conta se diz `(depth N)` do `findings_depth` atual; de outro nível,
vale como vazio.

| Estado | Próximo passo |
|---|---|
| issue da fila sem status terminal | Fase 1 |
| `findings_depth` 0, `review` vazio | review consolidado |
| `findings_depth` 0, `review` feito ou pulado | Fase 3 |
| `findings_depth` 1 ou 2, `review` vazio, mini-rodada com issue pendente | continuar a mini-rodada |
| `findings_depth` 1 ou 2, `review` vazio, sem pendente | review desse nível |
| `findings_depth` 1, `review` feito, `review_1_5b_has_p2: true` | mini-rodada 2 |
| `findings_depth` 1, `review` feito, sem P2; ou `findings_depth` 2 feito | Fase 3 |

Ao ser interrompida, a rodada grava `resume_state` com `phase`, `pending_issues`
e a hora.

## Modo agendado (`--agendado`)

Diferenças para uma sessão sem editor, de um turno só:

- Registrar com `--unattended`. Nenhuma pergunta, nem o briefing: `precisa-resposta` vira `pulada`, `sem-resposta`, sem comentário e sem mexer em label. `loop_estendido: true` e `reason: "agendado-desassistido"`.
- Sonda direta, com `--allow-invocation-turn`. 1 ou 2: relatório mínimo e encerrar.
- `Agent` com `run_in_background: false`, a onda inteira numa mensagem. O anúncio de PR não chega a tempo: a espera de CI começa no retorno. `Agent` que voltou assíncrono mesmo assim: não despachar de novo, não dar a unidade por concluída e não encerrar a rodada; a sessão reabre com a notificação.
- Issue que só escreve em `.claude/`: `route-issue.ts --track develop --motivo claude-dir`.
- Permissão negada não tem segunda chance: usar as formas `npx tsx scripts/...` e registrar a negação.
- `uso_inicio` e `uso_fim`: `null`.
- **Toda** saída, inclusive fila vazia, halt e preempção, deixa em `report.md` exatamente um marcador, com os totais conferidos (`implementedUnits` conta unidade com código pronto, mesmo sem commit ou PR; `openedPrs`, PR aberta de fato, inclusive draft): `<!-- overnight-delivery: {"implementedUnits":0,"openedPrs":0} -->`.
