---
name: diaria-clarice-novos
description: Fecha o laço cadastro novo no Stripe → verificação MillionVerifier → campanha disparada na hora com a edição mensal mais recente da Clarice. Roda sozinha 2x/dia (09:00 e 18:00 BRT, tasks `Diaria-Clarice-Novos`/`Diaria-Clarice-Novos-Tarde`); esta skill é o caminho MANUAL/ad-hoc, mesmo orquestrador, sem gate humano (#4347).
---

# /diaria-clarice-novos [--since YYYY-MM-DD] [--dry-run] [--force] [--subject '…'] [--confirm]

Fecha o laço operacional que a issue #4347 identificou: cadastro novo no Stripe não virava envio sozinho. Desde o #4941, o fluxo (delta Stripe → MV → grupo `novos` → campanha → disparo imediato) roda **automaticamente 2x por dia, às 09:00 e 18:00 BRT** (#5447) via as tasks agendadas `Diaria-Clarice-Novos`/`Diaria-Clarice-Novos-Tarde` — esta skill é o caminho **manual/ad-hoc** (rodar fora do horário, com `--dry-run` numa máquina nova, ou com `--force`/`--confirm`/`--subject` depois de um abort que precisa de decisão explícita do editor).

**Os dois caminhos rodam o MESMO código — `scripts/clarice-novos-run.ts`.** Até o #4941, os 7 passos abaixo eram prosa que o LLM executava manualmente (extraindo valor do JSON de um passo e injetando no próximo). Isso não dava pra automatizar numa task sem editor presente — julgamento não-determinístico no caminho de um envio de e-mail real e irreversível contraria a regra do #573. `clarice-novos-run.ts` é esse *glue* em código: os guards da tabela abaixo, a resolução de `{CICLO_ENVIO}`/`{KEY}`/`{CICLO_MENSAL}`, e a decisão sucesso/vazio/incerto/abort são TODOS determinísticos e testados (`test/clarice-novos-run.test.ts`). Esta skill nunca reimplementa o fluxo — apenas invoca:

```bash
npx tsx scripts/clarice-novos-run.ts [--since YYYY-MM-DD] [--dry-run] [--force] [--subject '…'] [--confirm]
```

**Regime de execução — sem gate humano (D6).** Decisão travada do editor (#4347): os guards determinísticos da tabela abaixo são a **ÚNICA trava.** Cada um deles **ABORTA**, nunca só avisa, fora de `--dry-run`. O guard D4 de semáforo foi removido explicitamente do caminho `clarice-novos` no #5660; a decisão consciente é deixar este fluxo enviar mesmo quando o dashboard de entregabilidade estiver vermelho. `--dry-run` roda os Passos 0-3 (delta Stripe em preview, MV pulado — custo real nunca gasto sem intenção — e o grupo `novos` construído com `--dry-run`) e para, sem criar lista/campanha nem enviar nada. É o modo recomendado pra 1ª invocação numa máquina nova.

| Guard | Onde | Condição de abort |
|---|---|---|
| Teto de tamanho (D13) | `clarice-build-segment.ts --group novos` | grupo selecionado > 500 contatos → **auto-fatiamento (#5922)**: sobe o TOPO 500 da ordem canônica e o excedente fica pra próxima rodada (`deferred_by_cap` no summary + nota no relatório). `--force` (repassado por `clarice-novos-run.ts`) envia TUDO. |
| Queued/sent | `clarice-build-segment.ts` (todos os grupos) | falha ao consultar campanhas comprometidas na Brevo → aborta fora de `--dry-run`. |
| HTML | `clarice-novos-resolve-cycle.ts` | nenhum ciclo com preview pronto → aborta. |
| É IA? | `clarice-novos-resolve-cycle.ts` / `checkEiaGuard` no `--send-now` | gabarito não gravado pro ciclo resolvido → aborta. |
| Atividade divergente (#4621) | `clarice-novos-resolve-cycle.ts` | fallback (D3) diverge por MAIS de 1 ciclo mensal do ciclo mais recente com atividade real em `data/clarice-subscribers/` → aborta. `--subject "Assunto explícito"` destrava conscientemente. |
| Crédito Brevo | `clarice-import-waves.ts --execute` | import incompleto/reconciliação falha → aborta antes do `--create` (já embutido no próprio `--execute`, #4577). |
| Custo MV (D8) | `verify-emails-mv.ts --since` | recorte > 500 e-mails a verificar sem `--confirm` (repassado por `clarice-novos-run.ts`) → aborta sem gastar crédito. |

Falha de MCP/ferramenta em qualquer passo → o sub-script falha com exit ≠ 0, `clarice-novos-run.ts` aborta e grava o motivo no relatório (nunca stall silencioso, regra global do projeto #738).

**Status pós-envio conhecidos (`--send-now`) — não são guards de abort, são exit codes do GET-verify (#4364, exit code do orquestrador revisado no #5743).** Além dos guards acima (que sempre abortam), o disparo em si tem 3 desfechos possíveis, propagados por `clarice-novos-run.ts` como o próprio exit code do orquestrador: `0` = confirmado (`sent`), `--finalize` gravado; `1` = erro duro ANTES da seleção ser gravada (sub-script falhou); `4` = erro DEPOIS da seleção gravada no `sent-or-queued.json` (import, `--create`, `--send-test`, guard antes do POST, POST `sendNow` recusado): os contatos ficam presos na campanha da key, nenhuma rodada seguinte os reseleciona, e o relatório diz como disparar a mesma key (#13098); `105` = queda de rede antes da seleção, a unit tenta de novo em 15 min (#13017); `3` = incerto (`isTerminalSendStatus` não bateu — inclui o `in_review` da Brevo, revisão automática de compliance/anti-abuso da plataforma, ou GET-verify sem confirmar status terminal dentro da janela de retry). No `3`, `--finalize` NUNCA é chamado (não declara como enviado algo não confirmado) — a rodada de amanhã reconcilia sozinha (idempotente por key/campanha, `--send-now` de novo é seguro). **#5743:** o exit code do orquestrador pra este caso é `3`, não `2` — o sub-script (`clarice-schedule-group.ts --send-now`) internamente ainda usa exit 2 pra sinalizar "incerto" (contrato inalterado), mas `clarice-novos-run.ts` remapeia sua PRÓPRIA saída pra `3` porque as tasks systemd (`Diaria-Clarice-Novos`/`-Tarde`) declaram `SuccessExitStatus=3` — sem isso, um disparo bem-sucedido com GET-verify apenas lento marcava a unit como `failed` e disparava alarme automático sobre um não-evento.

**Semáforo D4 e o alarme #5405 foram aposentados no caminho `novos` (#5660).** `clarice-novos-run.ts` não chama mais `clarice-check-semaphore.ts`, então o `exit 3` de semáforo deixou de existir; o valor 3 e o `SuccessExitStatus=3` das units hoje significam só o disparo incerto do parágrafo acima (#5743). O mecanismo de semáforo continua vivo para os demais fluxos (rampa/dashboard). O alarme dedicado `Diaria-Clarice-Novos-Abort-Alarm` foi removido do registro e seu script permanece como no-op explicitamente dormente, para não interpretar um `semaphore-red` histórico como uma nova ocorrência.

**Zero elegíveis** em qualquer ponto (delta vazio, grupo `novos` vazio) → sai limpo, grava relatório "0 contatos", **exit 0** (não é erro).

---

## Kill switch — `data/clarice-novos-enabled.json` (#4941 E3)

A task diária `Diaria-Clarice-Novos` checa este toggle ANTES de qualquer chamada Stripe/MV/Brevo — **default `enabled: false`** quando o arquivo não existe (lado seguro: o que está do outro lado é envio de e-mail real e irreversível sem gate humano). Armar a task **nunca** liga a automação sozinha.

```bash
npx tsx scripts/lib/clarice-novos-enabled.ts                # imprime "enabled" ou "disabled"
npx tsx scripts/lib/clarice-novos-enabled.ts --set enabled --reason '...'   # libera o disparo automático diário
npx tsx scripts/lib/clarice-novos-enabled.ts --set disabled --reason '...'  # pausa (substitui "não rodar a skill de novo")
```

**Isto substitui, pra a rotina automática, o kill switch antigo que dependia de invocação manual** — pausar continua sendo trivial (uma linha de comando, sem terminal na máquina exigido — futuramente um botão no Studio), mas agora precisa ser explícito, porque a task roda sozinha 2x por dia (09:00 e 18:00, #5447). Se `Diaria-Clarice-Guardrail-Alarm` disparar depois de uma rodada `novos`, a remediação é `--set disabled` até investigar.

---

## Conferência opcional do HTML antes das 09:00 — `clarice-novos-preflight.ts` (#10157)

O `cloudflare-preview.html` que o envio lê fica em `data/monthly/{ciclo}/_internal/` (Google Drive, fora do git). Quando ele é regenerado numa máquina (ajuste no `draft.md`), a task roda no `300` e lê a cópia que o sync tiver entregado até ali; se o sync atrasar, o envio sai com a versão antiga sem erro nem aviso. Depois de regenerar o HTML, rode no **servidor**, antes do disparo:

```bash
npx tsx scripts/clarice-novos-preflight.ts --expect "Garantir meu ingresso" --expect-sha <sha256 da máquina onde gerou>
```

Opcionais: `--cycle 2609-10` (o default resolve o ciclo pelo mesmo `resolveLatestMonthlyCycleFromDisk` do `clarice-novos-resolve-cycle.ts`), `--newer-than <ISO>` (mtime mínimo), `--baseline <html anterior>` (lista título, destaques, caixas e legendas que mudaram), `--compare-last-sent` (lê `GET /api/campaigns` do dashboard e avisa se o assunto ou o ciclo mudaram desde a última campanha `novos` enviada), `--html <caminho>` (conferir outro arquivo, por exemplo a cópia local, para obter o sha256 de referência), `--json`.

**Sem efeito colateral:** não envia, não grava state, não chama Brevo/Stripe/MV; a única rede possível é a leitura do dashboard com `--compare-last-sent`, que é fail-soft. Imprime `mtime`, tamanho e sha256 do arquivo e confere: imagens `<img>` (pelo menos uma, todas em `/img/` do KV), nenhuma seta `→`/`←`, pelo menos um link com `utm_source=clarice`, e cada `--expect`. **Exit 0** = ok; **exit 1** = arquivo ausente, desatualizado (marcador ausente, sha256 diferente, mtime anterior ao `--newer-than`), sem imagem, imagem fora do KV, seta ou sem link `utm_source=clarice`. A última linha do stdout está pronta para colar no relatório. Exit 1 aqui não pausa a task: para segurar o envio enquanto o sync não chega, use o kill switch acima.

## Frase do "quero": fora do 1º envio do ciclo (#10179)

A frase *Se você quiser receber essa newsletter com prioridade, responda a este e-mail dizendo "quero".* fica no `draft.md` e no `cloudflare-preview.html` do ciclo, mas o `htmlContent` de cada campanha sai por envio: **1º envio do ciclo sem a frase; 2º, 3º e seguintes com a frase**. Quem aplica é `clarice-schedule-group.ts` no `--create`/`--update-html` (`scripts/lib/clarice-quero-phrase.ts`), então vale igual para `novos` e para a rampa `d{N}` do `clarice-envio-run.ts`. O índice do envio é a ordem das ondas em `segments/group-campaigns.json` do ciclo que de fato saíram (`status` `sent`/`scheduled` ou `sendNowAcceptedAt` gravado), mais a onda atual; rascunho que nunca foi disparado não ocupa posição (#10189). `novos-*` e `d{N}-*` contam juntas: um `novos` que saiu antes da `d1` é o 1º envio. Células `-A`/`-B`/`-C`/`-H{HH}`/`-VA`/`-VB` da mesma onda contam como um envio só. Onda montada fora desse script não entra na contagem: nesse caso, passe `--envio-index N` ao `clarice-schedule-group.ts`. `clarice-reapply-scheduled-html.ts` aplica a mesma regra a cada campanha agendada que reaplica. O índice e o resultado ficam gravados na campanha (`envioIndex`, `queroIncluded`) e o relatório da rodada diz se a frase entrou. Não edite o draft à mão para tirar ou repor a frase.

---

## Passos (o que `clarice-novos-run.ts` faz — referência, não script pra copiar à mão)

Passo 0 — Preflight: exec-mode local, 3 env vars (`STRIPE_API_KEY`/`BREVO_CLARICE_API_KEY`/`MILLION_VERIFIER_API_KEY`), reingestão se `isDerivedStale()`.

Passo 1 — `clarice-stripe-delta.ts --execute [--since]` → `since` efetivo lido do resumo JSON → `clarice-build-db.ts`.

Resolução de `{CICLO_ENVIO}`: `mostRecentActiveClariceCycle` (mesmo sinal do guard #4621) — ciclo mais recente com atividade real em `data/clarice-subscribers/`. Determinístico; se nenhum ciclo tiver atividade (base sem histórico), aborta em vez de chutar.

Passo 2 — `verify-emails-mv.ts --since {SINCE} --cycle {CICLO_ENVIO} [--confirm]` → `clarice-build-db.ts` de novo (reingestão, #4362). Pulado inteiro em `--dry-run` (custo real).

Passo 3 — `clarice-build-segment.ts --group novos --since {SINCE} --cycle {CICLO_ENVIO} [--dry-run] [--force]`. Sem `--hold juridico` desde #10104 (decisão do editor, 13/10/2026): a reserva do cohort jurídico (#4542) deixou de ser aplicada e o orquestrador não confere mais `hold` no resumo. O antigo guard D4 não participa mais deste caminho (#5660).

Passo 4 (a `{KEY}` vem do Passo 3a, antes da seleção, #17687: `clarice-novos-resolve-key.ts --cycle {CICLO_ENVIO} --date {AAMMDD}`; fora de `--dry-run`) — `clarice-resolve-folder.ts --name "Clarice novos"` → `clarice-import-waves.ts --cycle {CICLO_ENVIO} --group novos --key {KEY} --label "Novos {DD/MM}" --folder-id {N} --execute` (a espera do processo assíncrono + reconciliação de contagem já é interna ao `--execute`, #4577 — o orquestrador não faz polling extra).

Passo 5 — `clarice-novos-resolve-cycle.ts [--subject]` → `{CICLO_MENSAL}`/`{ASSUNTO}` → `clarice-schedule-group.ts --cycle {CICLO_ENVIO} [--content-cycle {CICLO_MENSAL}] --group novos --key {KEY} --subject '{ASSUNTO}' --create`. `--content-cycle` só quando os dois ciclos divergem.

Passo 6 — `clarice-novos-html-state.ts --cycle {CICLO_MENSAL}` (nunca `--content-cycle` aqui, #4365) → `--send-test` condicional (D12) → `--send-now` → checa exit code (0/3/4, ver acima) → `--finalize --list-id --campaign-id --sent-count` (os IDs vêm do resumo JSON do próprio `--send-now`).

Passo 7 — Relatório sempre gravado (`data/clarice-subscribers/novos-reports/{id}.md`) e registrado via `registerReport({kind: "clarice-novos", ...})` (superfície `/relatorios` do Studio, #3714 — sem notificação por e-mail desde o #7960/item 4 da #7957: o editor lê no Studio, não mais por e-mail) — **inclusive nos caminhos de abort/pausado/vazio**, não só no sucesso. Uma rodada agendada que aborta em silêncio seria indistinguível de uma que não rodou.

---

## Notas operacionais

- **Cadência**: automática, 2x/dia, 09:00 + 18:00 BRT (`Diaria-Clarice-Novos`/`Diaria-Clarice-Novos-Tarde`, #5447 — antes 11:00+15:00 do #5140/#5185, antes 17:00 do #4941) — supera a antiga "~4×/semana manual" do #4347. Invocação manual continua disponível pra qualquer horário fora do padrão.
- **1 máquina só armada** (decisão do editor, #4941 E4) — `data/` é link pro Google Drive; duas máquinas armadas na mesma janela de sync poderiam resolver a mesma `--key` e criar 2 campanhas. Sem lock novo pra isso — se for armar numa 2ª máquina, desarmar a 1ª antes.
- **Idempotência de campanha**: `--key novos-{AAMMDD}`, ou o maior sufixo do dia mais um se a rotina já rodou (`clarice-novos-resolve-key.ts`, que também conta as cópias de conflito de `group-campaigns.json`, #17687). A key sai antes de o Passo 3 gravar a seleção: arquivo ou cópia ilegível aborta (exit 1) sem prender contato; sem contato novo, só avisa. `--create` é idempotente por key (pula se já criada).
- **Sync do Brevo é 1×/dia (08:30)** — quem fecha o furo de `sends_count` defasado é o guard queued/sent (`fetchSentCampaignListIds`), não a cadência. Nunca pular esse guard mesmo que pareça redundante numa rodada específica.
