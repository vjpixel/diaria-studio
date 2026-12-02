# Par de tasks diárias: envio automático da rampa Clarice

Issue: [#5027](https://github.com/vjpixel/diaria-studio/issues/5027) (arme das tasks agendadas — depende de [#5026](https://github.com/vjpixel/diaria-studio/issues/5026), orquestrador, e [#5025](https://github.com/vjpixel/diaria-studio/issues/5025), motor de decisão).

## O que o par faz

Um script de setup, **DUAS tasks indivisíveis** (decisão do editor 260811 — armar uma sem a outra é uma configuração que ninguém quer):

- **`Diaria-Clarice-Envio`** — diária **19:10 BRT** (19:00 até o #5826). Unit `diaria-clarice-envio` (systemd) → `npx tsx scripts/clarice-envio-run.ts`. Levanta o risco de ISP fresco (freio = últimos 3 dias de envio; acelerador = 30 dias corridos — nunca abertura, ver #5025), planeja o volume da onda de amanhã e AGENDA a campanha pras 06:00 BRT (09:00 UTC) do dia seguinte.
- **`Diaria-Clarice-Envio-Guard`** — diária **05:00 BRT**. Unit `diaria-clarice-envio-guard` (systemd) → `npx tsx scripts/clarice-envio-guard.ts`. Relê o risco com ~11h de dado fresco (bounce/unsub/spam da onda que saiu ontem de manhã) e **cancela** (`status: suspended`) a onda pendente de hoje se o freio virou STOP entre 19:10 e 05:00. Escopo desta 1ª versão: cancela, não recria uma onda menor — ver docstring de `clarice-envio-guard.ts`. **#5220:** os pré-requisitos (`clarice-plan-wave`/`clarice-envio-risk`) retentam falha TRANSITÓRIA (503/rate-limit, orçamento menor que o par das 19:10 — pior caso ~20min) antes de cair num FALLBACK que lê o ÚLTIMO freio conhecido (gravado por `clarice-envio-run.ts`) em vez de simplesmente abortar sem reavaliar nada — ver "Retry e fallback do guard" abaixo.
- **`Diaria-Clarice-Envio-Guard-Alarm`** — diária **06:15 BRT** (#5220). Unit `diaria-clarice-envio-guard-alarm` → `npx tsx scripts/clarice-envio-guard-alarm.ts`. Alarme PRÓPRIO do guard — lê só a família `envio-{aammdd}-guard-*` (nunca compete com o relatório do run das 19:10 por "mais recente"), e alarma sempre que o guard não conseguiu reavaliar o freio com dado fresco (retry esgotado + fallback, cancelamento incompleto, erro duro) ou nem rodou. Detalhes: `docs/clarice-envio-guard-alarm-setup.md`.

`clarice-envio-run.ts`/`clarice-envio-guard.ts` são o *glue* determinístico que substitui os 8 passos em prosa de `.claude/skills/diaria-clarice-envio/SKILL.md` (mesmo padrão do #4941/`clarice-novos-run.ts`) — a skill manual passa a só invocar o mesmo orquestrador, nunca reimplementar.

## Kill switch — `data/clarice-envio-enabled.json` (compartilhado pelas DUAS tasks)

**Default `enabled: true`** quando o arquivo não existe — **INVERSO** do `clarice-novos-enabled.ts`. Decisão explícita do editor ("ligada desde o início"): a rampa Clarice já roda hoje manualmente todo dia; a automação substitui um trabalho que já acontece, não estreia um canal novo. Arquivo **corrompido/ilegível** é tratado como `disabled` (é sinal de problema, não de intenção — ver docstring de `clarice-envio-enabled.ts` pro racional completo e o risco aceito desse default invertido).

```bash
npx tsx scripts/lib/clarice-envio-enabled.ts --set disabled --reason "..."  # pausa o par inteiro
npx tsx scripts/lib/clarice-envio-enabled.ts --set enabled --reason "..."   # religa
npx tsx scripts/lib/clarice-envio-enabled.ts                 # imprime "enabled"/"disabled"
```

`--reason` é obrigatório desde o #10105: toda troca grava `machine`, `sessionId` (quando parte de uma sessão do Claude Code) e `reason` no arquivo, e emite evento em `data/run-log.jsonl`. O relatório de cada rodada mostra a proveniência; toggle ligado **sem** esses campos (escrito antes do #10105 ou à mão) vira aviso. O mesmo vale para `clarice-novos-enabled.ts`.

Alarme decisão×toggle (#10105): o relatório de cada rodada também cruza os toggles (`clarice-envio-enabled` e `clarice-novos-enabled`) com as decisões vigentes do editor em issues abertas — marcador `decisao-editor` com `estado_esperado` (`scripts/lib/decision-state-drift.ts`). Toggle em estado diferente do que a decisão manda (ligado contra decisão de pausa, ou desligado contra decisão de religar) vira linha `DECISÃO CONTRADITA`; o aviso não bloqueia a onda. Desde o #10142 o alarme roda **antes** do kill switch, então aparece também no relatório pausado (`envio-{AAMMDD}-paused`), e roda igualmente no runner `clarice-novos-run.ts` (relatório `novos-*`, pausado ou não). Se o `gh` falhar, o relatório diz que o alarme não rodou. Conferência avulsa: `npx tsx scripts/check-decision-state-drift.ts [--issues N,M]`. Desde o #10210 a task de alarme (`clarice-envio-alarm.ts`, 20:30) também roda o cruzamento e abre issue por decisão contradita (achado de estado, `develop-track`, e-mail sob `urgent_only`) — antes a rodada enviava contra a decisão e o único sinal era a linha no relatório.

## Parada durável por fila insuficiente — `data/clarice-envio-halt.json` (#10096)

Quando a rodada para por fila insuficiente (regra 260811), a parada fica gravada: as rodadas agendadas seguintes saem com relatório `envio-{aammdd}-fila-insuficiente-pendente`, sem tocar Brevo/MV, até o editor decidir. `--volume N` (caminho manual) passa pela parada mas não a limpa. Passados `CLARICE_ENVIO_HALT_MAX_AGE_DAYS` (3) dias, ou se o ciclo esperado pelo calendário mudar desde a parada, o relatório vira `envio-{aammdd}-fila-insuficiente-vencida` — continua sem enviar, mas a task de alarme dispara (#10118).

```bash
npx tsx scripts/lib/clarice-envio-halt.ts                        # mostra a parada (ou "no-halt")
npx tsx scripts/lib/clarice-envio-halt.ts --clear --reason "..."  # retoma a automação
npx tsx scripts/lib/clarice-envio-halt.ts --accept-base --reason "..."  # aceita base baixa da rampa (#10114)
```

Se gravar a parada falhar (disco, permissão, sync), o relatório sai `envio-{aammdd}-fila-insuficiente-halt-write-failed` e a task de alarme dispara (#10115).

A base da rampa (`baseVolumeFromLastSendDay`) só conta ondas da rampa (`grupo:dN-*`) desde o #10096 — envios do `clarice-novos` (`grupo:novos-*`) nunca viram a base. Ondas residuais de uma parada também saem com nome `dN`, então desde o #10114 a base é comparada com o pico dos 7 dias de rampa anteriores (`detectRampBaseCollapse`): abaixo de 25% do pico, a rodada agendada não agenda nada e sai `envio-{aammdd}-base-colapsada` (alarme, uma issue enquanto durar). Saídas: `--accept-base` (grava `data/clarice-envio-base-ack.json`; dias de rampa anteriores ao aceite deixam de contar pro pico) ou `/diaria-clarice-envio --volume N` com N ≥ 25% do pico — abaixo disso a onda vira a nova base e a próxima rodada agendada recolapsa (#10209). O colapso fica gravado em `data/clarice-envio-base-collapse.json` (apagado quando uma rodada calcula a proposta sem colapso, ou pelo `--accept-base`), e é desse arquivo que o alarme lê — dias `-paused`/sem relatório não fecham a issue. Corte por crédito Brevo (`cappedBy: "credit"`) é redução deliberada: a rodada registra o dia em `data/clarice-envio-credit-caps.json` e o guard trata o corte como novo patamar, não como resíduo (#10209).

Achados que só o editor decide — parada vencida, base colapsada, parada não gravada, decisão contradita — saem com severidade `urgente` (e-mail também sob `email_policy: "urgent_only"`) e label `develop-track`, fora da fila autônoma (#10208).

## Estado do teste A/B/C de assunto — `data/clarice-abc-state.json` (#5055)

**Default `aberto`** quando o arquivo não existe: a recomendação A/B/C é recalculada a cada rodada a partir dos cliques do ciclo (`recommendAbcAction`), como sempre foi. Encerrar o teste **grava a decisão**, e a partir daí nenhum recálculo a desfaz.

```bash
npx tsx scripts/lib/clarice-abc-state.ts                                    # imprime o estado atual
npx tsx scripts/lib/clarice-abc-state.ts --close --subject "Assunto vencedor" \
  [--winner A|B|C] [--rationale "por que"]                                  # encerra e trava o assunto
npx tsx scripts/lib/clarice-abc-state.ts --reopen --confirm                 # reabre (exige as DUAS flags)
```

Por que existe: antes do #5055 não havia onde registrar "o teste acabou". O único gancho era o flag `--locked-subject` de `clarice-plan-wave.ts`, que vale por invocação e que o orquestrador da task **não repassava** — então a task de 19:00 recalculava tudo todo dia e, se o p-valor voltasse a passar de 0,05, **reabria o teste sozinha**. Foi o que aconteceu com a onda de 12/08/2026, planejada com 3 assuntos depois de o editor já ter encerrado o teste.

Dois efeitos ao encerrar, não um:

1. a onda sai como **célula única** (`--no-cells`), com o assunto travado;
2. o **passo de volume volta a valer**. Com o teste aberto, a ressalva de poder baixo (#4559) entra em `caveats` e `clarice-envio-run.ts` zera o passo — um laço que se auto-alimenta (base pequena → poder baixo → passo zerado → base nunca cresce). Teste encerrado não tem poder pra ser baixo, então não há ressalva e nada zera o passo. (O passo em si é fixo, `FIXED_DAILY_STEP`, desde #6888 — este mecanismo de zerar por ressalva é independente disso e continua valendo.)

Leituras possíveis do arquivo:

| estado do arquivo | resultado | avisa |
|---|---|---|
| ausente | `aberto` (recalcula) | não |
| válido | o valor gravado | não |
| ilegível / `encerrado` sem `subject` | `aberto` (recalcula) | **sim** |

O fail-soft aponta pra `aberto` — o inverso do kill switch acima, e de propósito: aqui o lado seguro é voltar a recalcular (chato, mas conhecido), nunca confiar num assunto corrompido e mandá-lo pra milhares de pessoas. Por isso um `encerrado` sem `subject` não-vazio é rejeitado.

**Guard de divergência, nos dois sentidos.** Há duas leituras do arquivo por rodada — o planejador lê cedo e assa a decisão no JSON; o orquestrador lê de novo segundos depois. Se elas discordarem, a rodada **aborta** em vez de agendar:

- estado diz `encerrado` mas o planejador **não** aplicou a trava (devolveu `continuar` **ou** `iniciar`) → abortar, senão sairiam 3 assuntos depois de o teste ter sido encerrado. O caso `iniciar` importa mais do que parece: é o que o cálculo devolve quando o ciclo ainda não tem 2 células amostradas, ou seja, o estado normal no começo de todo ciclo — sem o guard nessa ordem, a divergência sairia como a pausa rotineira "precisa do editor", indistinguível de operação normal;
- o planejador travou o assunto mas o estado agora diz `aberto` (um `--reopen` concorrente caiu no meio da rodada) → abortar, senão o assunto recém-destravado seria reusado por inferência.

Divergência é bug (arquivo mudou no meio da rodada, ilegível de um lado só, script defasado), não estado normal — por isso é erro duro e não pausa limpa.

## Estado do teste de HORÁRIO — `data/clarice-hour-test.json` (#5140)

Dimensão **separada** do A/B/C de assunto acima. Testa a hora de disparo da onda: hoje 06:00 BRT, herdado e nunca testado. A análise da #5140 indica que esse horário é ruim para os dois objetivos de conversão do e-mail, porque a decisão não acontece na leitura (mediana do clique 7,6h, p75 37,9h) e, quando acontece, cai em horário comercial — 06:00 põe a janela de ação imediata em 06h–10h, o trecho mais morto da curva de compra.

**Default `inativo`** quando o arquivo não existe: a onda sai como sempre, num horário só. Fail-soft de estado corrompido também aponta para `inativo` — o custo de não testar hoje é um dia a menos de amostra; o de dividir errado é uma onda real mal formada.

```bash
npx tsx scripts/lib/clarice-hour-test.ts                          # imprime o estado
npx tsx scripts/lib/clarice-hour-test.ts --start --hours 6,10     # inicia (2 braços)
npx tsx scripts/lib/clarice-hour-test.ts --close --winner 10 \
  --rationale "clique +2pp, p<0,05"                               # encerra com veredito
npx tsx scripts/lib/clarice-hour-test.ts --close --winner none \
  --rationale "sem significância em 7 dias"                       # encerra sem veredito
```

**Pré-condição: o A/B/C de assunto tem que estar travado.** As duas dimensões dividem a MESMA onda. Com o teste de assunto aberto, `clarice-envio-run.ts` **pula** o de horário e avisa no relatório, em vez de produzir 3×N células pequenas demais com os dois efeitos confundidos.

**Por que sufixo próprio (`H06`/`H10`) e não `A`/`B`:**

1. `parseAbcAudienceCampaign` (dashboard) casa `([ABC])\b`. Reusar `A`/`B` faria o painel exibir o teste de horário rotulado como teste de **assunto** — passaria a afirmar algo falso sobre o que está sendo medido.
2. `clarice-abc-state.json` precisa continuar `encerrado`. Reabri-lo devolve a ressalva de poder baixo do #4559, que **zera o passo de volume** (fixo, `FIXED_DAILY_STEP`, desde #6888) — o laço "base pequena → poder baixo → passo zerado → base nunca cresce" descrito acima. Um teste de horário que congela o volume da rampa como efeito colateral mediria a coisa errada com a base errada.

**Faixa suportada: 00:00–20:00 BRT.** A partir de 21:00 BRT o horário cai no dia seguinte em UTC, e `brtHourToUtcHourSameDay` **lança** em vez de montar o ISO no dia errado — o modo de falha seria uma campanha agendada 24h antes do pretendido, visível só depois do disparo. A janela útil do teste é diurna de qualquer forma.

**Leitura do resultado:** cada braço é uma campanha Brevo distinta (`Clarice {ciclo} d{N}-{dia}-H06 — hora 06:00 BRT`), então as métricas saem por campanha na lista do painel. Uma seção dedicada de comparação no dashboard **ainda não existe** — é o passo seguinte da #5140.

## Retry e fallback do guard (#5220)

Antes do #5220, `clarice-envio-guard.ts` chamava `clarice-plan-wave` e `clarice-envio-risk` como pré-requisitos e QUALQUER falha (inclusive um 503/rate-limit transitório do dashboard, na janela 05:00–06:00) abortava a rodada ANTES de reavaliar o freio — a onda já agendada disparava às 06:00 sem checagem nenhuma, e o guard existia mas não fazia nada. Dois mecanismos fecham esse buraco:

1. **Retry com backoff**, mesmo padrão do `clarice-envio-run.ts` (#5058), com um orçamento MENOR — o guard roda dentro da janela 05:00→06:00 do MESMO dia, não tem as ~11h de folga do par das 19:10. `GUARD_TRANSIENT_RETRY_BUDGET` em `clarice-envio-guard.ts`: 3 tentativas, fallback de 30s (quando o `retryAfterSecs` não veio), teto de 10min por espera — pior caso ~20min de espera total, com folga franca na janela de 1h. `clarice-envio-risk.ts` ganhou o mesmo sinal tipado de falha transitória (`TransientDashboardError`, exit code 3 + JSON no stdout) que `clarice-plan-wave.ts` já tinha desde o #5058 — os dois batem no mesmo dashboard e podem sofrer o mesmo rate limit; a classe compartilhada mora em `scripts/lib/transient-dashboard-error.ts`.
2. **Fallback fail-closed com exceção** (decisão do editor, 13/08/2026), se o retry esgotar (ou a falha for estrutural): lê o ÚLTIMO freio conhecido, gravado por `clarice-envio-run.ts` (19:10 de ontem) num sidecar JSON — `data/clarice-subscribers/envio-reports/envio-{aammdd}-brake.json` (`scripts/lib/clarice-envio-last-brake.ts`) — NUNCA reconsultando a Brevo, que é justamente a fonte que já falhou.
   - freio da noite era `"ok"` → deixa a onda seguir pro disparo das 06:00 SEM alteração, mas **alarma** (`Diaria-Clarice-Envio-Guard-Alarm`, abaixo) — "deixar passar" é uma aposta, não uma confirmação com dado fresco.
   - freio da noite era `"hold"`, `"stop"`, ausente, ou ilegível → suspende a(s) onda(s) pendente(s) por precaução (mesmo mecanismo de cancelamento do caminho normal, `cancelPendingWaves`), derivando a lista de ondas pendentes DIRETO do registro local (`group-campaigns.json`, não de `proposal.state.waves` — que pode ser justamente o dado que faltou se foi `clarice-plan-wave.ts` que falhou).

`reportId` ganha sufixos próprios pra este caminho — `-guard-prereq-fallback-deixou-passar`, `-guard-prereq-fallback-cancelou-{ausente|nao-ok}`, `-guard-prereq-fallback-cancelamento-incompleto-{ausente|nao-ok}`, `-guard-prereq-falhou-sem-pendencia` — nenhum deles é tratado como "ok" por `Diaria-Clarice-Envio-Guard-Alarm`, mesmo quando o fallback "funcionou" (deixou passar OU suspendeu com sucesso): o guard não conseguiu fazer o trabalho FRESCO que existe pra fazer, e isso é sempre digno de atenção do editor. **#5698** — o sufixo final (`ausente` vs `nao-ok`) distingue "nenhum snapshot foi encontrado" (nunca gravado, ou ilegível) de "o freio da noite foi MEDIDO como stop/hold" — as duas ainda suspendem (fail-closed, decisão inalterada), mas a mensagem/`reportId` deixam claro qual evidência motivou a suspensão em vez de colapsar as duas na mesma leitura.

## Guards de pré-condição (não são o kill switch — os dois convivem)

- `clarice-users.db` ausente (junction `data/` ainda não montou) → task `Diaria-Clarice-Envio` aborta ANTES de tocar Brevo.
- `Diaria-Clarice-Envio-Guard` **não** tem esse guard de propósito — se ele precisar do store, o próprio script decide como tratar a ausência (é a rede de segurança do par; um guard de pré-condição que aborta a rodada suprimiria justamente a checagem que pode segurar um disparo ruim).
- Ciclo divergente do calendário, `.step-4-done.json` ausente, lock detido, blockers estruturais (crédito não consultado, `/diaria-clarice-novos` nunca rodou, etc.) — todos guards INTERNOS de `clarice-envio-run.ts`, documentados na tabela do cabeçalho de `.claude/skills/diaria-clarice-envio/SKILL.md`.

## Trava de concorrência

`scripts/lib/clarice-envio-lock.ts` — lock por CICLO em `data/clarice-subscribers/{cycle}/.envio-run.lock`, compartilhado pelas duas tasks E pela invocação manual da skill (que delega pro mesmo script). Detecção de abandono: lock mais velho que 30min é tratado como órfão e substituído.

## Log

`data/clarice-subscribers/.envio-run.log` (task das 19:10) e `.envio-guard.log` (task das 05:00) — append-only, gerados pelo runner declarativo (`scripts/lib/task-runner.ts`).

## Relatório por rodada

Toda invocação (sucesso, pausada, ciclo não pronto, fila insuficiente, sem volume, abortada por qualquer guard) grava relatório em `data/clarice-subscribers/envio-reports/{id}.md` e registra na superfície `/relatorios` do Studio (`data/reports/index.jsonl`, `kind: "clarice-envio"`) — sem notificação por e-mail desde o #7960/item 4 da #7957 (`registerReport`; o editor lê no Studio, não mais por e-mail — reverte a decisão anterior do #4708). Uma rodada agendada que aborta em silêncio ficaria indistinguível de uma que não rodou; por isso o registro acontece em TODOS os caminhos, não só no sucesso.

## Setup (ação local one-time do editor)

`local` — precisa do junction `data/` (OneDrive) + `BREVO_CLARICE_API_KEY`. O antigo par de `.ps1` do Windows (`scripts\setup-clarice-envio-schedule.ps1`) foi removido no #5115 (cutover final) — via de arme é só systemd.

**Linux (systemd, via o registro declarativo `scripts/lib/scheduled-tasks.ts`, épica #4798) — gera e arma cada task do par:**

```bash
npx tsx scripts/setup-systemd-timers.ts --task Diaria-Clarice-Envio
npx tsx scripts/setup-systemd-timers.ts --task Diaria-Clarice-Envio-Guard
npx tsx scripts/setup-systemd-timers.ts --task Diaria-Clarice-Envio-Guard-Alarm
npx tsx scripts/arm-systemd-timers.ts --task Diaria-Clarice-Envio
npx tsx scripts/arm-systemd-timers.ts --task Diaria-Clarice-Envio-Guard
npx tsx scripts/arm-systemd-timers.ts --task Diaria-Clarice-Envio-Guard-Alarm
```

Confirmar: `systemctl --user list-timers | grep clarice-envio` deve listar as três, com o próximo disparo em `America/Sao_Paulo` (19:10, 05:00 e 06:15 BRT respectivamente — `setup-systemd-timers.ts` já embute o fuso no `OnCalendar`, confirmado ao vivo na geração desta issue). `Diaria-Clarice-Envio-Guard-Alarm` é INDEPENDENTE do par (não é indivisível com as outras duas, decisão do #5220) — pode ser armada/desarmada sozinha sem afetar o kill switch nem o funcionamento do par; ver `docs/clarice-envio-guard-alarm-setup.md` pro detalhe do próprio alarme.

## Armar em UMA máquina só

`data/` é junction do OneDrive sincronizada entre máquinas. Duas máquinas armadas resolvem o mesmo dia na mesma janela de latência de sync e podem agendar a MESMA onda duas vezes — envio duplicado real, num domínio que é do **parceiro** (`clarice.ai`). Sem lock cross-máquina pra isso (o lock de `clarice-envio-lock.ts` é por processo/arquivo local, não distribuído) — se for armar numa 2ª máquina, desarme a 1ª antes.

**Máquina escolhida pelo editor (260811): `300`** — mesma máquina do sync das 08:30 (`Diaria-Clarice-Sync`) e do `Diaria-Clarice-Novos` das 09:00 (#5447, antes 11:00 do #5140, antes 17:00), o que elimina o atraso do OneDrive na leitura do store pra este par e mantém as três tasks Clarice na mesma máquina.

**Ordem relativa a `Diaria-Clarice-Novos` (09:00 + 18:00 desde o #5447, antes 11:00+15:00 do #5140/#5185):** de propósito, a 19:10 roda DEPOIS das DUAS rodadas do dia — os cadastros novos já entraram no store antes do planejamento da onda. Desde o #5410 (16/08/2026), `isNovos` e `isRampWarm` PARTICIONAM a fila de 1º envio (`segmentRampWarm` corta por `readNovosCutoff()`) em vez de um ser subconjunto do outro — a exclusão não depende mais da campanha do `novos` ter assentado em `sent` na Brevo antes das 19:10. `novosFreshness` (guard interno de `clarice-envio-run.ts`) confirma isso a cada rodada.

## Teste A/B de conteúdo (caixa) por ciclo (#9308)

Opcional, por ciclo: `data/monthly/{ciclo}/_internal/ab-test.json` =
`{"label":"caixa","arms":{"a":"_internal/cloudflare-preview-caixa-a.html","b":"_internal/cloudflare-preview-caixa-b.html"}}`
(paths relativos ao dir do ciclo). Presente → `clarice-envio-run.ts` divide cada onda 50/50 (estratificado, `--variant-cells`) em duas listas/campanhas `{onda}-VA`/`{onda}-VB`, mesmo assunto e mesmo horário; `clarice-schedule-group.ts` envia o HTML do braço pela key (reescrita/guard de tag Amazon aplicados aos dois). Ausente → comportamento de sempre. Exige o A/B/C de assunto travado e o teste de horário inativo (senão a rodada aborta). Sufixo `V*` (não `-A/-B`) pra o painel não ler como teste de assunto. `clarice-schedule-sends.ts`/`clarice-reapply-scheduled-html.ts` (HTML único) abortam enquanto o arquivo existir; keys sem sufixo de variante (ex: `clarice-novos`) recebem o `cloudflare-preview.html` default. Braço ausente ou HTMLs idênticos abortam a rodada antes de criar qualquer lista. Leitura do resultado é manual nesta v1 (o painel não agrupa VA×VB): cliques por campanha `-VA`/`-VB` na Brevo + `utm_content` de cada caixa na página. Lógica: `scripts/lib/clarice-ab-test.ts`.

## Teto de 300 listas da conta Brevo (#9532)

A conta Brevo da Clarice cria no máximo 300 listas (`POST /contacts/lists` → 405 "list creation limit"), e cada onda/`novos` cria lista nova. `scripts/clarice-consolidate-lists.ts` libera espaço. O dry-run (default) imprime o plano, inclusive os nomes fora da allowlist. `--apply [--limit N]` só toca listas que cumprem tudo isto: alvo de campanha `sent`/`archive` há mais de `clarice_list_history.min_age_days` (piso 45), ciclo mensal já fechado, nome na allowlist de listas de campanha, e nenhuma campanha não-terminal referenciando como alvo ou exclusão (re-checado ao vivo a cada 25 listas). Para cada uma: contagem fresca == membros baixados → snapshot local (`data/clarice-subscribers/list-archive/{id}.json`, relido por conteúdo) → add dos membros à lista de histórico `clarice-historico-envios` (confirmado) → marcador `consolidated_at` no config (antes do 1º DELETE) → só então `DELETE`. Resultado por lista em JSONL, na hora.

Pré-condições do `--apply` (todas obrigatórias, senão recusa sem tocar nada): `list_id` preenchido; o id que o guard lê é o mesmo do script (`--config` não vale com `--apply`); `platform.config.json` sem mudança não commitada; `origin/master` com o mesmo `list_id`; `data/` existente no `--root`; a lista se chama `clarice-historico-envios`. Depois da rodada, commite o `consolidated_at`.

O guard por contato (#7406/#3682) não perde o histórico porque `fetchQueuedAndCommittedCampaignListIds` soma `clarice_list_history.list_id` ao Set `committed` (nunca ao `queued`). O bloco `clarice_list_history` é obrigatório: ausente ou malformado, **todo consumidor do guard lança** (plan-wave, build-segment, schedule-ramp, weekly-send-plan-audience, cohort-order-dryrun). Com `consolidated_at` presente, `list_id: null` é rejeitado. Lista apagada: `clarice-plan-wave` recupera o nome pelo snapshot (atribuição de ciclo); a auditoria `audit-wave-no-duplicate-sends` avisa quando há snapshot na janela auditada; o dashboard `brevo-dashboard` (Worker, sem acesso a `data/`) pode mostrar campanha antiga sem nome de lista.
