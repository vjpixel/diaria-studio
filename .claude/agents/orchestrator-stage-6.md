---
name: orchestrator-stage-6
description: Detalhe da Etapa 6 (agendamento — gate humano + Schedule Kit + auto-reporter) do orchestrator diar.ia.br. Lido pelo orchestrator principal durante a execucao — nao e um subagente invocavel diretamente.
---

> Este arquivo e referenciado por `orchestrator.md` via `@see`. Nao executar diretamente.

---

## Etapa 6 — Agendamento (gate humano) — #1694

Stage 6 e o **gate final do pipeline**. Apresenta ao editor a parada única (revisão visual do e-mail de teste + resumo de agendamento — rascunho Kit, social agendado, achados do review, avisos de invariantes que persistiram após tentativa de correção automática, #8205), recebe a confirmacao e executa o Schedule do Kit. Termina com o auto-reporter (sem gate próprio, #8205).

Interacao humana SO neste stage (alem do Stage 4) — e dentro dele, **uma única parada** (§6c), não mais (#8205).

> **Fusao 5+6 (#7983, 11/09/2026).** O caminho NORMAL de chegada aqui e a continuacao direta do `orchestrator-stage-5.md` na MESMA sessao — nao uma invocacao nova. `/diaria-6-agendamento` continua valendo como porta de RETOMADA (a sessao morreu depois do dispatch, o editor saiu e voltou horas depois, ou e retry do agendamento); nos dois casos este playbook e identico, porque tudo que ele consome vem de arquivo. A fronteira que NAO mudou e a do #6171 (pos-gate 4): o Stage 5 continua comecando sempre em sessao nova.

**`{EDITION_DIR}` (#2463/#3025):** diretorio REAL da edicao no disco — pode ser o layout flat legado OU o nested novo, dependendo de quando a edicao foi criada. Resolver **uma vez**, logo apos ter `{AAMMDD}`, e usar em todo path abaixo — nunca montar `data/editions/` + `{AAMMDD}` a mao:
```bash
EDITION_DIR=$(npx tsx scripts/lib/find-current-edition.ts --resolve {AAMMDD})
```

**Comandos de registro encadeados (#14039):** `log-event.ts` e `update-stage-status.ts` vão no MESMO Bash do comando que reportam, nunca num turno próprio, com o exit do comando principal guardado (`; rc=$?`) e devolvido no fim (`(exit $rc)`). Forma completa, níveis por exit, `--details` com o JSON do stdout e as exceções sempre standalone (`edition-lock.ts`, `session-registry.ts` e os demais alvos do `inject-session-id.mjs`): seção "Comandos de registro encadeados" de `orchestrator-stage-5.md`, que vale igual aqui com `--stage 6`.

### Pre-condicao: sentinel Stage 5

**Rodar SEMPRE, inclusive vindo do Stage 5 na mesma sessao (#7983).** O `assert` le o sentinel do DISCO, nunca a memoria da sessao — quando a fusao encadeou ate aqui, o §5h acabou de escrever o arquivo e o assert sai `0` em milissegundos. Pular o check porque "acabei de rodar o Stage 5" e exatamente o tipo de atalho que a fusao NAO autoriza: e ele que pega dispatch parcial (canal que falhou depois do sentinel) e backend errado (exit `2`, #7963).

**`assertSentinel` compara contra os `outputs` GRAVADOS pelo §5h da Stage 5** (não um path fixo) — então este `assert` já lê o caminho certo automaticamente. `--outputs` aqui é só o valor a comparar se o sentinel ficar ausente/corrompido (ver exit `2` abaixo) — informar o esperado:

```bash
npx tsx scripts/pipeline-sentinel.ts assert \
  --edition {AAMMDD} --step 5 \
  --outputs "_internal/newsletter-kit-published.json" --sync-hint
```

Exit code handling:
- `0` → continuar.
- `1` → **FATAL:** "Etapa 5 (Publicacao): sentinel ausente nesta maquina. Se a Etapa 5 rodou em outra maquina, aguardar o sync do OneDrive (repassar a linha `[aviso]` do stderr, #11729: traz a idade do arquivo mais recente da edicao); se nao, re-rodar `/diaria-5-publicacao {AAMMDD}` antes de continuar." Parar.
- `2` → **FATAL:** `newsletter-kit-published.json` ausente. "Re-rodar Etapa 5." Parar.
- `3` → logar warn, continuar.
- `4` → sentinel do Stage 5 presente mas malformado (#14133/#14221: JSON ilegível ou campos inválidos). **Não é o exit 4 do `stale-edition-guard.ts`** ("outra máquina à frente"): nada de rodar o guard. Halt banner `render-halt-banner.ts --stage "6 — Agendamento" --reason "sentinel do Stage 5 ilegível: {linha [error] do stderr}" --action "conferir {EDITION_DIR}/_internal/.step-5-done.json e aguardar o sync; se seguir inválido depois do sync (ou o [error] apontar campo inválido, não JSON ilegível), o editor confirma e re-roda `/diaria-5-publicacao {AAMMDD}` para regravar o sentinel"`. Nunca re-rodar a etapa anterior por conta própria. Parar.

### 6a. Pre-requisitos

**Marcar Stage 6 `running` no inicio (#1783) e logar o inicio, num Bash so (#14039):**
```bash
npx tsx scripts/update-stage-status.ts --edition-dir {EDITION_DIR}/ --stage 6 --status running; rc=$?
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator --level info --message 'etapa 6 agendamento started'
(exit $rc)
```

- Ler `_internal/newsletter-kit-published.json` → extrair `broadcast_id` (equivalente a `post_id`), `subject` (equivalente a `title`), `status`. Não há `draft_url`/`test_email_sent_at` neste schema — usar `_internal/05-edition-url.txt` (mesmo arquivo, ver §5c-1-kit) no lugar de `draft_url` onde o resumo do gate (§6b) citar um link pro editor conferir. `review_status`/`review_attempts`/`review_reason`/`review_final_issues` vêm de `_internal/05-review-kit.json` (gravado por `record-kit-review.ts` no fim do §5f, #9594). **Arquivo ausente/inválido NÃO é "review ok"** — é o review que não rodou (edição 261005): rodar `npx tsx scripts/check-invariants.ts --stage 5 --rule stage-5-review-completed --edition-dir {EDITION_DIR}/` (sai `0` mesmo com violação — é `warning`) e, se o JSON trouxer a violação, o `{review_status_block}` do gate (§6c) vira `⚠ review automático NÃO rodou na Etapa 5 ({mensagem da violação}) — conferir o e-mail de teste com atenção redobrada`. Nunca rodar o `review-test-email` aqui pra "completar" — a parada única do §6c já pede a revisão visual.
- Ler `_internal/06-social-published.json` → extrair: horarios agendados dos 3 posts LinkedIn e 3 posts Facebook (`scheduled_at` por destaque).
- Ler `_internal/06-verify-dispatch.json` (se existir) → extrair quaisquer warnings de verificacao.
- Ler horario default de agendamento: 06:00 BRT da DATA DA EDIÇÃO (`{AAMMDD}`) — **nunca** "amanhã" pelo relógio de agora (#8207: Etapa 6 rodada depois da meia-noite BRT com "amanhã" contado pelo relógio agendou a edição 260917 um dia atrasado no Kit e na Brevo diária). `scripts/resolve-edition-scheduled-at.ts` é o ÚNICO lugar que faz essa conta — usar o MESMO comando aqui e no ramo `sim HH:MM` do §6c abaixo:
  ```bash
  npx tsx scripts/resolve-edition-scheduled-at.ts --aammdd {AAMMDD}
  ```
  **Exit 2 (#11689): horário já passou ou está a <15 min.** Stdout vazio; stderr traz `next_viable=… next_viable_brt=HH:MM` (30 min de folga) ou `next_viable=none` quando não resta horário no dia da edição (virou a meia-noite BRT ou a edição já passou). Nunca trocar o horário sozinho; tratamento no gate em §6c e no `--no-gates` logo abaixo.
- **Ler `_internal/brevo-diaria-published.json` (#5772), se existir** → extrair `campaign_id`, `status`. Ausente = canal Brevo pulado/falhou na Etapa 5 (`--skip brevo`, config ausente, store ausente) — nada a agendar aqui, pular §6d-brevo abaixo sem erro.

**Timestamps (#716):** Timestamps apresentados ao editor usam BRT (America/Sao_Paulo, UTC-3) — formato `HH:MM (BRT)`. ISO UTC apenas em logs/JSON internos.

### 6b. Montar resumo de agendamento

Compor o resumo que sera exibido no gate único de §6c — inclui o pedido de revisão visual do e-mail de teste (#8205) mais todo o contexto que antes tinha parada própria:

- **Revisão visual do e-mail de teste (#8205):** `{test_email}` de `publishing.newsletter.test_email` em `platform.config.json`; assunto `[teste] {title}` (Kit, fallback `--send-test`), ou `{title}` sem prefixo (Kit, teste pela UI — `test_mode: "ui"`, #10395).
- **Newsletter Kit:**
  - Link: `_internal/05-edition-url.txt`.
  - Test email: `test_sent_at` de `newsletter-kit-published.json`, formatado em BRT.
  - Status do review: se `review_status === "ok"` em `05-review-kit.json` (`KitReviewRecord`) → `✓ review ok`; se `review_status: "inconclusive"` → `⚠ review inconclusivo ({review_reason})` (desde #8902, `review_reason` distingue `mcp_unavailable` — conector Gmail indisponível/renomeado, checagem automática ficou OFF, ver #7279 — de `not_found_timeout`/`truncated_fetch` — Gmail respondeu, email só não foi localizado/veio truncado; `ui_test_not_marked` (#10395, só Kit) → `⚠ teste pela UI não registrado: o e-mail pode nunca ter saído`; ausência de `review_reason` em edições pré-#8902 → mostrar só `⚠ review inconclusivo`); se issues → listar.
- **Social agendado:** horarios LinkedIn + Facebook por destaque (D1/D2/D3).
- **Achados do review-test-email** (se `review_final_issues` nao vazio ou `review_status !== "ok"`) **+ achados dos lints determinísticos `lint-test-email-*`** que o `review-test-email` já roda internamente (link tracking, structure, encoding, image freshness — ver `.claude/agents/review-test-email.md`) **+ `issues[]` de `_internal/lint-size-{AAMMDD}.json`** (gravado no §5f passo 0 do Stage 5 mesmo quando o agente não é despachado — inclui o alarme `delivered_size_near_clip`, e-mail acima de 95 KB, perto do corte de 102 KB do Gmail, #9823).
- **Broadcast real ainda em rascunho depois do teste pela UI (#10465):** rodar `npx tsx scripts/publish-newsletter-kit.ts {EDITION_DIR}/ --verify-ui-test-draft` ANTES do gate e de qualquer Schedule — só leitura, nunca grava nada; não se aplica sozinho (exit 0, `checked: false`) sem teste pela UI ou com `status: "scheduled"` no estado. Rede de segurança pro caso em que o Stage 5 pulou o `--mark-ui-test-sent` (clique errado na UI) e ninguém releu o broadcast. **Exit 11 → halt banner (`render-halt-banner.ts`, motivo "broadcast Kit {id} saiu do rascunho durante o teste pela UI", ação "conferir no Kit se a edição foi enviada/agendada para a base") e parar a Etapa 6, sem gate nem Schedule**; exit 12 → aviso destacado no gate de §6c ("não deu pra confirmar que o broadcast Kit segue em rascunho — conferir na UI antes do ok"); exit 0 segue.
- **Rascunho Kit defasado (#9428):** rodar `npx tsx scripts/check-invariants.ts --stage 6 --rule kit-draft-fresh --edition-dir {EDITION_DIR}/` (sai `0` mesmo com violação — é `warning`). Se o JSON trouxer violação `kit-draft-fresh`, o editor mexeu em `02-reviewed.md`/`01-eia.md`/`06-public-images.json` depois do publish e o rascunho/e-mail de teste estão com o conteúdo velho: incluir a mensagem como **aviso destacado** no gate de §6c, com o caminho de correção que a própria mensagem já traz com o path real (#10411): preferido `npx tsx scripts/publish-newsletter-kit.ts {EDITION_DIR}/ --draft-only-for-ui-test` (idempotente — PATCH do mesmo broadcast, sem broadcast de teste) + "Send test email" → "Send preview" na UI do rascunho no Kit (mesma proibição do §5c-1-kit do Stage 5: nunca Send/Schedule/Continue) + `--mark-ui-test-sent --at {ISO capturado antes do clique}`; fallback só sem Chrome: `--send-test` (cria broadcast de teste descartável e troca `test_mode` pra `"broadcast"`). Se a mensagem disser que o broadcast já saiu, só registrar. Não re-publicar sozinho; nunca um 2º gate.
- **Clarice não rodou (#12257):** se `_internal/02-clarice-pending.json` existe (`npx tsx scripts/clarice-pending.ts status --edition-dir {EDITION_DIR}/`, `pending: true`), **aviso destacado** no gate de §6c: `⚠ newsletter sem a revisão da Clarice ({marker.reason}; última tentativa: {marker.last_outcome ?? "nenhuma"})`. Em `--no-gates` o gate 4 foi auto-aprovado e este é o último ponto antes do Schedule. O sinal `clarice_pending_at_publish` de `collect-edition-signals.ts` (§6b-1) registra o caso para o auto-reporter.
- **Vídeo do D1 pode não abrir (#12598):** rodar `npx tsx scripts/check-video-before-publish.ts {AAMMDD} --edition-dir {EDITION_DIR}` (só leitura; depois da Etapa 5 concluída sai `0`, salvo `no-video-stale`). Com `status: "no-video-stale"` (exit 3, #12805: a edição foi marcada sem vídeo depois da Etapa 5, sem re-render, e o convite do vídeo segue no HTML), **parar antes do Schedule** com halt banner (`render-halt-banner.ts`, #737) trazendo o `warning` do JSON, que lista o upload em modo newsletter e o re-render a rodar; o Schedule só depois de rodar os dois e o check sair `0`. Com `status: "link-may-not-open"`, **aviso destacado** no gate de §6c com o `warning` do JSON: o link do vídeo já está no D1, mas o registro do upload diz que o vídeo está privado, sem estado confirmado ou agendado depois do D1 — publicar ou agendar no YouTube Studio antes do horário. Qualquer outro status: omitir a linha.
- **Brevo diária (#5772):** se `_internal/brevo-diaria-published.json` existe, `campaign_id` + status atual ("rascunho pronto pra agendar"). Se ausente, omitir esta linha (canal pulado/falhou na Etapa 5).

### 6b2. Pedidos editoriais registrados — aceitos direto, sem gate (#4966, #8205)

**Antes de ler a lista, derivar os pedidos do diff (#5731).** Compara os snapshots com o estado atual e acrescenta em `editor-requests.jsonl` o que mudou depois do Stage 4. Roda em qualquer modo, inclusive `--no-gates`, e re-rodar não duplica:
```bash
npx tsx scripts/derive-editor-requests.ts derive-stage6 --edition {AAMMDD}
```
Exit `0` = derivação concluída (contagem no stdout); `!=0` = logar warn, não bloquear.

Ler `{EDITION_DIR}/_internal/editor-requests.jsonl` (escrito ao longo da edicao via `npx tsx scripts/log-editor-request.ts`, ver `.claude/agents/orchestrator.md` secao "Pedidos editoriais do editor"). **Se o arquivo nao existir ou estiver vazio, pular esta secao inteira** — nada a revisar.

**Desde #8205 (17/09/2026): aceitar a lista como registrada, sempre, em QUALQUER modo (interativo ou `--no-gates`)** — a revisão visual do e-mail de teste em §6c é a única parada desta skill; um 2º gate só pra confirmar entradas que o próprio editor já registrou ao longo da edição (via `log-editor-request.ts`, tipicamente no gate do Stage 4) não passa em nenhum dos 4 critérios de "Perguntar é exceção" do CLAUDE.md. Logar a origem, mesmo espírito de `_internal/05-publish-consent.json`:
```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator --level info \
  --message "editor requests aceitos sem gate (#8205)" \
  --details '{"source":"accepted_no_gate","count":{N}}'
```

A lista (resumida a ~80 chars por entrada, `[{stage}] {request_type} · {target} — "{description}" ({resolution})`) entra como contexto informativo dentro do gate único de §6c — não como pergunta separada. Prosseguir para §6c.

### 6b-replies. 2ª passada de §0-replies — respostas chegadas depois do Passo 1b (#9792)

O prazo do concurso "ache o erro" é "antes do envio da edição seguinte", então chegam replies o dia inteiro — e o Passo 1b de `/diaria-edicao` (§0-replies) captura uma vez só, no início da edição. Esta 2ª passada roda aqui, perto do envio, antes do gate de §6c.

**Condição:** mesma do Passo 1b — só com o editor presente (sem `--no-gates`/`auto_approve`) e com Gmail MCP disponível. Fora disso, logar o skip com as mesmas mensagens de `buildRepliesSkipLogArgs()` (`scripts/lib/replies-skip-log.ts` — `"0-replies skipped: Gmail MCP unavailable"` / `"0-replies skipped: headless --no-gates"`), trocando só `--stage 0` por `--stage 6`, e seguir — nunca em silêncio, nunca bloqueia.

Seguir os passos 1-5 de `.claude/agents/orchestrator-stage-0-replies.md` § "0-replies" (#14030) com os ajustes abaixo:

0. **Pré-triagem antes de `FULL_CONTENT` (#16119).** Incluir estas regras no prompt do subagente de captura (§0-replies 1b), junto dos caminhos dos dois registros: `captured-replies.json` e `captured-replies-late.json`. A busca paginada e a conferência ficam no subagente; o top-level não repete a busca para conferir.
   - Ler os registros e calcular, por `thread_id`, a maior `date` capturada (comparar instantes, não strings). Comparar com a data da mensagem mais recente **do leitor**, nunca com a última atividade da thread: `SENT`, rascunho e resposta do editor não tornam a reply nova. Só abrir `get_thread` em `FULL_CONTENT` quando houver mensagem do leitor mais nova que a `date` já capturada, ou quando a thread ainda não constar dos registros. Igual ou anterior: pular como `já processada`. O `--exclude-captured` do passo 2 continua como defesa posterior.
   - Usar os metadados da busca (`from`, `to`, `subject`, data e ID da mensagem do leitor). Se a busca não trouxer esses headers/datas por mensagem, obter apenas metadados/headers pelo conector quando disponível. **Metadados ausentes, ambíguos, data inválida ou registro ilegível: não presumir repetição nem ruído**; abrir `FULL_CONTENT` para resolver e aplicar o filtro. Registrar essa limitação no resumo. Arquivo de registro ausente significa nenhuma captura naquele arquivo.
   - Não abrir ruído comprovado pelos headers: remetente automático ou do próprio editor segundo `AUTOMATED_FROM_RE`, `extractEmail` e `isEditorAddress` de `scripts/filter-subscriber-replies.ts` (comparar o endereço, nunca o display-name); ou destinatário fora de `DEDICATED_SUBSCRIBER_REPLY_ADDRESSES` **sem nenhuma das exceções abaixo**. Examinar mensagens do leitor, não descartar a thread inteira porque a última mensagem é do editor. Não inventar blacklist de domínios comerciais, nem classificar por snippet, tamanho ou impressão sobre o assunto.
   - **Preservar Brevo e Clarice na caixa pessoal.** Para destinatário em `CAMPAIGN_REPLY_TO_ADDRESSES`, manter quando `normalizeSubject(subject)` casar um assunto enviado coletado pelas mesmas fontes de `campaign-reply-subjects.ts` usadas pelo filtro (Brevo diária, onboarding, Kit e `--campaign-subjects`, quando fornecido). Manter também `isClariceNewsReply({to, subject})`: assunto normalizado contendo `CLARICE_NEWS_SUBJECT` fora dos destinatários dedicados, inclusive na caixa pessoal. Na dúvida sobre cobertura/obtenção dos assuntos de campanha, abrir e deixar o filtro decidir; nunca descartar só porque chegou à caixa pessoal. O filtro do passo 3 segue sendo a autoridade final, inclusive para a triagem Clarice e os avisos de remetentes relevantes descartados por `to` (#9167); incluir esses avisos também para candidatos excluídos na pré-triagem, sem precisar abrir corpos.
   - **Resumo verificável:** além da contagem gravada, caminho e estado de `list_drafts`, devolver **cada thread não aberta** em uma linha compacta `{thread_id} | {domínio do remetente} | {motivo}` (`já processada`, `remetente automático/editor` ou `destinatário fora das regras, sem exceção de campanha/Clarice`). Domínio desconhecido: `desconhecido`; na repetição, incluir a data do leitor e a data capturada que justificam o skip. Informar totais de encontradas, abertas e não abertas, conciliando a busca inteira, inclusive quando nenhuma reply for nova. Sem corpos, citações ou listagem bruta da busca; levar essa lista compacta ao gate de §6c. Não gravar threads não abertas na captura nem no ledger.

1. Gravar a captura desta passada em `{EDITION_DIR}/_internal/captured-replies-late-pass.json` (sobrescrito a cada execução; nunca sobrescrever `captured-replies.json` do Passo 1b nem o ledger `captured-replies-late.json`).
2. Filtrar (passo 3) excluindo o que o Passo 1b E execuções anteriores deste Stage 6 já processaram (mesma `thread_id` + `date`) — re-executar o Stage 6 (ex.: retomada via `/diaria-6-agendamento`) não pode rascunhar de novo as replies tardias da execução anterior:
   ```bash
   npx tsx scripts/filter-subscriber-replies.ts --in {EDITION_DIR}/_internal/captured-replies-late-pass.json \
     --exclude-captured {EDITION_DIR}/_internal/captured-replies.json,{EDITION_DIR}/_internal/captured-replies-late.json
   ```
   **Só DEPOIS do passo 4 (draft + sorteio) concluído**, registrar a passada no ledger (#9807 — nunca na hora do filtro: se a sessão cair entre o filtro e o draft, a reply constaria como processada e a retomada a perderia em silêncio):
   ```bash
   npx tsx scripts/filter-subscriber-replies.ts --in {EDITION_DIR}/_internal/captured-replies-late-pass.json \
     --record-processed {EDITION_DIR}/_internal/captured-replies-late.json --thread-ids {THREAD_IDS_TRATADOS}
   ```
   `{THREAD_IDS_TRATADOS}` = os `thread_id` cujo passo 4 terminou de fato (draft criado), separados por vírgula — **sempre**, nunca omitido (#9813): sem `--thread-ids` o script grava a passada inteira, e uma reply cujo `create_draft` falhou entraria no ledger e seria pulada em silêncio na retomada. Nenhuma reply tratada → não rodar o comando (lista vazia é erro de uso). A que ficou de fora volta na retomada. Reprocessar gera no máximo um rascunho duplicado (desfazível; a alocação de número é idempotente por ciclo+email+edição), perder a reply não tem desfazer.

Os rascunhos criados (com número do sorteio quando alocado) entram como contexto informativo no gate único de §6c, junto com as linhas agregadas do passo 5 de §0-replies (inclusive a de `result.clariceReplies` e os pedidos de saída nomeados, #12947) e `result.alreadyProcessedCount` (`{N} thread(s) já processada(s) no Passo 1b`). Nunca um gate próprio.

### 6b-site. Checar o PR da página do site aberto no Stage 5 — roda ANTES do gate (#6202 → #8221 → #10160)

**Desde o #10160 o PR da página é aberto no INÍCIO da Etapa 5 (§5b-site do `orchestrator-stage-5.md`, `--no-wait-merge`)** — o dispatch não espera o merge; CI (~12min) e review andaram enquanto newsletter/social/Brevo saíam. Aqui o Stage 6 só CONFERE o estado e mostra no gate; quem trava o fim da etapa no merge é §6c-site (antes do Schedule) + o invariante `site-page-pr-merged` (no sentinel). Trade-off do #8221 inalterado: a página pode ir ao ar mesmo que o editor responda `abortar` no gate de §6c (o waiter e esta checagem mergeiam com CI verde).

Sem este passo o acervo do site fica congelado e a página `/p/{slug}` — destino do link de WhatsApp do e-mail e de campanha paga (#7575) — dá 404 no envio.

**1. Estado registrado pelo Stage 5.** Ler `_internal/site-page-published.json`. Se `published === true` (PR aberto/mergeado no §5b-site), NÃO republicar — pular pro passo 3 (que manda de volta pro passo 2 se a página estiver defasada, exit `5`).

**2. Fallback — só se o arquivo estiver ausente, com `published !== true`, ou se o passo 3 / §6c-site devolver exit `5`** (edição despachada antes do #10160, §5b-site falhou, ou página DEFASADA — #10190: o D1 ou os insumos da página mudaram depois do §5b-site): publicar aqui, igual ao Stage 5. `--slug-from-d1` no lugar de `--slug` (`seoSlug` do título do D1, mesmo de `deriveEditionUrl`, #7420). `--sitemap` é obrigatório (#6454 — sem ela sitemap/home ficam congelados). **Republicação com slug novo limpa o slug velho sozinha (#10194):** o script lê o slug/PR anterior do state, grava o PR velho em `_internal/site-page-superseded.json` (o waiter dele desiste do merge), fecha o PR velho se aberto (`gh pr close` sem `--delete-branch`, #8158 — só a branch remota sai, fail-soft), tira a `<loc>` velha do sitemap e, se o PR velho já mergeou, remove `p/{slug-velho}` no mesmo commit do PR novo. Nada a fazer à mão; avisos saem no log. **Exit `5` com reason `02-reviewed.md mudou` (#11954):** o editor mexeu no corpo do `.md` depois da publicação e `newsletter-final.html` (fonte da página) não foi regerado — o Kit lê o `.md` direto. Re-renderizar ANTES de republicar, senão a página sai de novo com o texto antigo:

```bash
npx tsx scripts/render-newsletter-html.ts {EDITION_DIR} --format html --out {EDITION_DIR}/_internal/newsletter-draft.html
npx tsx scripts/substitute-image-urls.ts --html {EDITION_DIR}/_internal/newsletter-draft.html --images {EDITION_DIR}/06-public-images.json --out {EDITION_DIR}/_internal/newsletter-final.html
```

```bash
npx tsx scripts/publish-edition-site-page.ts \
  --edition-dir {EDITION_DIR} \
  {--slug {slug_atual_do_get_post} | --slug-from-d1 pro Kit} \
  --sitemap workers/site/public/sitemap.xml --no-wait-merge; rc=$?
npx tsx scripts/reconcile-site-sitemap.ts
case $rc in 0|2) lvl=info ;; *) lvl=warn ;; esac  # {info se 0/2, warn se 3/4/5}
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator --level "$lvl" --message "site-page stage6 fallback publish: exit $rc"
(exit $rc)
```
Um Bash so (#14039): o exit que volta e o do `publish-edition-site-page.ts`.

**A home NÃO passa a mostrar esta edição agora, e isso é o comportamento correto (#7686).** `buildHomeFeed` descarta entrada de sitemap cuja `<lastmod>` (= data de ENVIO) ainda não chegou, em BRT — então o `index.html` regenerado neste commit sai SEM a edição que você acabou de publicar. Quem a faz aparecer é o workflow `.github/workflows/regen-home.yml`, às 06:00 BRT, junto do envio real. Decisão do editor (08/09/2026): a página `/p/{slug}` pode ficar pronta antes, sem problema; só a HOME espera. **Não "corrija" isso** — antes do #7686 a home anunciava a edição ~9h antes de qualquer assinante recebê-la, e a home é destino de campanha paga (#7575). Se a home amanhecer sem a edição do dia, o culpado é o workflow das 06:00 ter falhado, nunca o filtro: checar `gh run list --workflow=regen-home.yml`.

**Mesmo corte, e mesmo motivo, no índice `/archive` — reconciliado no CI pelo #8688.** O `<loc>` da edição entra no `sitemap.xml` neste passo (véspera do envio), mas a LINHA dela no índice paginado (`workers/site/public/archive/*`) só chega no regen das 06:00 BRT — mesma assimetria da home, um passo acima. Até o #8688 isso derrubava o CI do PR aberto por este próprio passo: `test/site-archive-index-8353.test.ts` ("cada edição do sitemap é linkada por exatamente 1 página do índice") reprovava toda edição nesse intervalo. O teste agora ignora, ao checar "faltando", qualquer edição cuja data editorial (BRT) seja posterior a hoje — `checkArchiveIndexLinkConsistency`/`resolveEditorialDate` em `scripts/lib/site-archive-index.ts`/`site-home-page.ts`. Se o CI de um PR de §6b-site vier vermelho nesse teste mesmo assim, o problema é outro (edição com data PASSADA sem link é falha real) — não reverta o teste, investigue a data resolvida da edição.

**`reconcile-site-sitemap.ts` roda SEMPRE, logo depois (#7578)** — aditivo, idempotente, sai `0` quando não há o que fazer. Garante que toda página em `workers/site/public/p/` tenha `<loc>` no `sitemap.xml` e regenera a home. Página fora do sitemap é invisível no buscador **e** em `arquivo.diar.ia.br` (cujo acervo DERIVA do sitemap do apex em request-time, sem fonte própria) — foi assim que 5 edições ficaram órfãs entre 28/08 e 03/09/2026, respondendo 200 sem ninguém chegar nelas.

| exit | significado | ação |
|---|---|---|
| `0` | página escrita e branch `site-publish/{slug}` publicada com PR aberto/reusado/mergeado (`git commit` + `push` da branch + `gh pr create`/reuso, mecanismo detalhado abaixo) — desde o #8158 o script tenta mergear sozinho quando CI fica verde | seguir |
| `2` | edição sem `newsletter-final.html` — arquivo ainda não existe, nada a publicar | seguir, logar info |
| `3` | escrita, commit, push ou `gh pr create` falhou (inclui checkout DIVERGENTE de `origin/master` — #7287: o guard compara COMMIT, não nome de branch; um checkout numa branch de nome qualquer cujo HEAD bata com `origin/master` passa normalmente) | **logar warn e seguir** |
| `4` | artefato PRESENTE mas inválido (html/título vazio, `--slug` ausente e sem `post_url`) — bug num stage anterior. Desde #7420, `--slug` sempre basta (não depende de `05-published.json`) | **logar warn e seguir** (nunca silencioso — não é o mesmo caso benigno do `2`) |
| `5` | GUARD (#6202): `buildArchivePageHtml` recusou por merge tag não resolvida (`UnresolvedMergeTagError`, guard do #6210/#6256) — não é a tag padrão do voto (`{{email}}`, essa é sanitizada antes do guard rodar), é uma tag DESCONHECIDA. Nada escrito/commitado | **logar warn e seguir** (fail-soft; a edição segue normal, só o site não ganha página nova até a tag ser tratada) |

**Fail-soft do SCRIPT, inalterado:** nenhum exit do publicador lança nem interrompe esta seção; no `3` nada fica no checkout compartilhado (desde o #11673 a página, o sitemap e a home são gerados no worktree temporário de publicação, que sai junto), e re-rodar o script regera tudo. O script grava `_internal/site-page-published.json` (`{ code, slug, published, reason, prUrl, prNumber, status, merged, mergeBlocker, checked_at }`) a CADA chamada (#7283) — a visibilidade não depende de `log-event.ts`. O invariante `site-page-published` (§6g, `severity: error` desde #7578) acusa `published !== true`. Mecanismo de branch+PR, auto-merge (#8158) e waiter em background (#9593, log em `_internal/site-page-merge-waiter.log`): `docs/site-page-publish-mechanism.md`.

**3. Estado vivo do PR — determinístico, nunca prosa (#573).** Mergeia na hora se o CI já estiver verde (regra do #5251), sem esperar:
```bash
npx tsx scripts/check-site-page-pr-gate.ts --edition-dir {EDITION_DIR}
```
Exit: `0` MERGED · `3` CI ainda rodando · `1` CI vermelho/conflito/PR fechado · `2` `gh` falhou (estado desconhecido) · `4` sem PR registrado (o fallback do passo 2 falhou) · `5` página DEFASADA (#10190: `state.slug` ≠ slug do D1 atual, ou `sourceDigest` ≠ insumos atuais — o e-mail linkaria `/p/{slug-novo}` com a página em `/p/{slug-velho}`) → rodar o passo 2 e repetir este passo, uma vez. **`--expected-slug {slug}`** em toda chamada da trava sempre que o passo 2 publicou com `--slug {slug}` explícito (Beehiiv); sem ele o slug esperado é o `seoSlug` do D1 atual. Guardar `SITE_PUBLISH_OK` (`published === true` no state file, relido AGORA — o waiter pode tê-lo reescrito), `SITE_PR_GATE` (o JSON impresso: `kind`, `prNumber`, `reason`) e o `mergeBlocker`/`prUrl` do state para o gate de §6c. **Segue para §6c em qualquer resultado** — nenhum exit bloqueia esta seção; a trava é §6c-site.

### 6c. GATE HUMANO — parada única: revisão do e-mail de teste + agendamento (#8205)

**A revisão visual do e-mail de teste pelo editor é a ÚNICA parada de `/diaria-5-publicacao` (decisão do editor, 17/09/2026, #8205).** Tudo que antes tinha ponto de parada próprio — pedidos editoriais (§6b2), auto-reporter (§6b abaixo) — entra como CONTEXTO deste gate, nunca como pergunta separada. **O PR da página do site foi aberto no início da Etapa 5 (§5b-site, #10160) e conferido em §6b-site** — não é um ponto de parada; o estado do PR entra como linha do gate, e o merge trava o Schedule logo depois (§6c-site).

**Se `--no-gates` (`auto_approve = true`):** pular o gate, usar o default de §6a (06:00 BRT da data da edição, via `resolve-edition-scheduled-at.ts` — nunca "amanhã" contado a partir do relógio) — mesmo horário serve a newsletter Kit e a Brevo diária (#5772, se a campanha existir). Logar:
```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator --level warn \
  --message "Stage 6 auto-agendado via --no-gates: {scheduled_at_iso}" \
  --details '{"source":"auto_approve","scheduled_at":"{scheduled_at_iso}"}'
```
**`--no-gates` e exit 2 do resolver (#11689):** sem editor pra escolher outro horário, NÃO agendar nem inventar horário: renderizar halt banner (`render-halt-banner.ts --stage "6 — Agendamento" --reason "scheduled_at já passou ou a <15 min ({next_viable_brt ou 'sem horário viável no dia da edição'})" --action "rodar /diaria-6-agendamento {AAMMDD} com editor presente e responder 'ok HH:MM'"`), `log-event.ts --level error` e encerrar o Stage 6 sem sentinel. Qualquer outro exit ≠ 0 do resolver (exit 1) também halta.

Prosseguir direto para §6c-site (trava do PR do site, #10160) e só então §6d-kit (executar Schedule).

**Post pessoal vjpixel: APOSENTADO (#11398, pedido do editor 27/10/2026).** O 4º post (USE MELHOR, `## um`) não sai mais no LinkedIn PESSOAL do editor — nem automático (`publish-linkedin-personal.ts --arm`, antigo §6d-pessoal) nem por lembrete manual no gate. O Stage 6 **não** roda `resolve-post-pixel.ts` nem `publish-linkedin-personal.ts --check`/`--arm`, e o gate de §6c não tem bloco de lembrete do post pessoal. A página diar.ia.br segue recebendo o 4º post normalmente (Stage 5). Trava: `test/stage6-sem-linkedin-pessoal-11398.test.ts`.

**Marcador de `gate_at` (#8866) — fail-soft, nunca bloqueia.** Imediatamente antes de apresentar o gate único, gravar o timestamp de apresentação (usado por `pipeline_ms` — tempo do pipeline até o gate, excluindo a espera pela resposta do editor):
```bash
npx tsx scripts/update-stage-status.ts --edition-dir {EDITION_DIR}/ --stage 6 --status running --gate-at "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
```
Erro do comando = ignorar e seguir.

**Se modo interativo:** apresentar o gate único. `{test_email}` vem de `publishing.newsletter.test_email` em `platform.config.json`:

```
✉️  REVISE O E-MAIL DE TESTE — Edicao {AAMMDD}

Confira o e-mail de teste na sua caixa ({test_email}, assunto "[teste] {title}"
ou "{title}" sem prefixo, se o teste foi pela UI do Kit).

Newsletter (link):     {edition_url}
Test email:            {test_sent_at} ✓
Review automatico (review-test-email + lint-test-email-*): {review_status_block — "✓ sem achados" | lista de review_final_issues/unfixed_issues}
{"⚠ Publicação da página do site falhou (código {code}, motivo {reason}) — a edição não vai pro acervo até re-rodar publish-edition-site-page.ts e mergear o PR. " + prUrl se houver, SÓ se SITE_PUBLISH_OK === false}
{"Site: PR #" + SITE_PR_GATE.prNumber + " " + (kind merged → "MERGED ✓" | pending → "CI rodando — §6c-site espera até 9min antes do Schedule" | blocked/cannot-verify → "⛔ " + reason + " — o Schedule NÃO sai sem o merge (#10160)"), SÓ se o state tiver PR}
{"📋 Pedidos editoriais aceitos: " + resumo de §6b2, SÓ se o arquivo existia}
{"⚠ Vídeo do D1 pode não abrir para o leitor: " + warning, SÓ se check-video-before-publish devolveu link-may-not-open (§6b, #12598)}

Social agendado:
  LinkedIn  D1 {hh:mm BRT} · D2 {hh:mm BRT} · D3 {hh:mm BRT} · UM {hh:mm BRT, se o 4º post saiu — #9568}
  Facebook  D1 {hh:mm BRT} · D2 {hh:mm BRT} · D3 {hh:mm BRT} · UM {hh:mm BRT, se o 4º post saiu}

{bloco Brevo diária, SÓ se _internal/brevo-diaria-published.json existir:}
Brevo diária (rascunho, campaign_id {campaign_id}): agenda junto com a newsletter no mesmo horário abaixo (#5772)

  ok           → agenda para 06:00 BRT do dia da edição (default)
  ok HH:MM     → agenda para {horario informado} BRT do dia da edição
  abortar      → nao agenda nada; rascunhos permanecem, sentinel nao escrito
  Qualquer outra entrada → repetir (fail-closed)
```

Aguardar resposta do editor. Interpretar — **`{AAMMDD}` (a data da edição), nunca "amanhã" pelo relógio (#8207)**: os dois ramos usam o MESMO comando de §6a, só variando `--hhmm` — `ok` (sem horario, default 06:00 BRT) → `scheduled_at` = `npx tsx scripts/resolve-edition-scheduled-at.ts --aammdd {AAMMDD}`; `ok HH:MM` (validar HH 0-23, MM 0-59) → `... --aammdd {AAMMDD} --hhmm {HH:MM}`.
  **Horário no passado (#11689):** o resolver sai com exit 2 (stdout vazio, stderr `next_viable=… next_viable_brt=HH:MM`) quando o horário já passou ou está a <15 min. Nunca agendar nem trocar o horário sozinho: exibir o aviso no gate ("{HH:MM} BRT de {AAMMDD} já passou; próximo viável {next_viable_brt} BRT"), oferecer `ok {next_viable_brt}` e repetir o gate. **`next_viable=none`** (não resta horário no dia da edição: passou da meia-noite BRT ou a edição já passou): NÃO oferecer `ok HH:MM`, só `abortar` ou — sob pedido explícito do editor de outro dia — `--allow-other-date`. A defesa final dos 3 agendadores (Kit, Brevo, Kit diária) recusa só `--scheduled-at` de fato passado ou com margem <2 min (exit 6/6/5, sem override), roda também com `--edition-dir` de nome irreconhecível e vem DEPOIS do atalho idempotente (re-rodar um agendamento já feito segue sucesso). A margem do gate é maior (15 min) de propósito: os 3 canais agendam em sequência e um gate raspando o limite deixaria agendamento parcial entre canais. Exit 6/5 por passado nos agendadores: bloqueia, voltar ao gate (nunca retry cego). **Retry de agendamento parcial (ex.: Kit agendado, Brevo falhou com exit 3):** NÃO re-resolver o horário (o resolver sairia com exit 2 se o horário combinado já estiver perto/passado e o gate ofereceria outro, divergindo os canais); reusar o ISO já gravado no state do canal que agendou (`scheduled_at` em `_internal/*-published.json`) e passá-lo direto a `--scheduled-at` — o atalho idempotente dos agendadores vem ANTES do guard de passado. O mesmo vale pro resume do `--no-gates` depois de agendado.
- `abortar` → logar warn, NAO escrever sentinel, encerrar Stage 6. Editor pode re-rodar `/diaria-6-agendamento {AAMMDD}` depois.
- Qualquer outra coisa → exibir o gate novamente (fail-closed).

**Um único `scheduled_at` serve todos os canais (newsletter Kit; Brevo diária)** — decisão do editor: o gate não pergunta o horário mais de uma vez. Se algum canal não existir (`_internal/brevo-diaria-published.json` ausente), o bloco correspondente nunca aparece e a seção de agendamento daquele canal (abaixo) é pulada sem erro.

Logar resposta:
```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator --level info \
  --message "gate 6 response: {ok HH:MM|abortar}" \
  --details '{"response":"{resposta}","scheduled_at":"{scheduled_at_iso}"}'
```

### 6c-site. TRAVA — PR da página do site MERGED antes do Schedule (#10160)

**Roda logo após o `ok`/`ok HH:MM` do gate (ou direto no `--no-gates`), ANTES de qualquer Schedule (§6d-kit/§6d-brevo).** `abortar` não chega aqui. A Etapa 6 NÃO termina, nem grava `.step-6-done.json`, sem o PR do site mergeado — sem o merge, `/p/{slug}` dá 404 no envio. Checagem determinística (#573), nunca a prosa do agente:
```bash
npx tsx scripts/check-site-page-pr-gate.ts --edition-dir {EDITION_DIR} --wait-ms 540000
```
- `0` (MERGED — já estava, ou o CI ficou verde e o script mergeou com `--squash --match-head-commit` sob o merge lock, regra do #5251) → seguir pro Schedule.
- `3` (CI ainda rodando após 9min) → rodar o MESMO comando de novo (o job `test` leva ~12min); ainda `3` na 3ª vez → halt banner abaixo, motivo "CI do PR do site não convergiu".
- `5` (página DEFASADA, #10190) → re-rodar o fallback do §6b-site passo 2 (republica com o slug/conteúdo atuais; slug novo fecha o PR antigo e limpa o acervo sozinho, #10194) e repetir este comando; ainda `5` depois disso → tratar como `1`.
- `1` (CI vermelho, conflito, PR fechado, merge recusado), `2` (`gh` falhou — desconhecido NUNCA vira mergeado) ou `4` (sem PR registrado: re-rodar o fallback do §6b-site passo 2 e repetir — **exceto** com `code: 5` no state, guard de merge tag desconhecida: o fallback falha igual, ir direto pro halt) → **halt**, sem agendar nada:
```bash
npx tsx scripts/render-halt-banner.ts --stage "6 — Agendamento" --reason "PR da página do site não mergeado: {reason do JSON}" --action "corrija o CI/conflito (gh pr view {prNumber}) e responda 'retry' (re-roda §6c-site), 'bypass {motivo}' (agenda a newsletter sem a página, #10191) ou 'abort'"
```
**Bypass (#10191) — a newsletter não deixa de sair por causa da página.** Resposta `bypass {motivo}` (ex.: CI vermelho alheio à página, flake, guard de merge tag) → rodar a trava com `--bypass-reason "{motivo}"` (+ `--expected-slug` se aplicável), que grava `prGateBypass` no state e sai `0`; seguir pro Schedule e listar no resumo final "página do site NÃO mergeada (bypass: {motivo}) — /p/{slug} pode dar 404 até o merge". Exit ≠ 0 com `--bypass-reason` = o registro falhou: halt de novo, o bypass não valeu. **`--no-gates` (#10191, sem editor pra responder `retry`):** esgotadas as tentativas acima (3× `3`, `5` persistente, `1`/`2`/`4`), NÃO haltar — rodar a trava com `--bypass-reason "--no-gates: {reason do JSON}"`, logar `warn` (`log-event.ts --stage 6 --message "site-page pr gate bypass (--no-gates): {reason}"`) e seguir pro Schedule. Premissa: newsletter não enviada é perda irreversível do dia. **A recuperação automática da página só vale pra `pending`/`blocked` (#10196)** — ali o waiter em background do #9593 segue tentando o merge até as 06:00 e o editor recebe o alerta dele. Com `stale` persistente (exit `5` depois do fallback — causa provável: o post saiu com `--slug` explícito e alguma chamada da trava esqueceu `--expected-slug`), NENHUM processo vai publicar a página certa: o waiter só mergeia o PR do slug que ele conhece. (`no-pr`, exit `4`, segue o caminho comum — log `warn`, sem issue/e-mail: é o veredito do bypass previsto do guard de merge tag.) A trava trata o `stale` à parte sozinha — grava `prGateBypass.unrecoverable: true`, loga `error` e dispara `notifyEditor` urgente (issue P1 + e-mail) dizendo que `/p/{slug-do-email}` não tem página — e o JSON sai com `"unrecoverable": true`; nesse caso o log do playbook é `--level error` (não `warn`) e o resumo final lista "página do site SEM publicação para o link do e-mail (bypass {veredito}) — republicar à mão antes das 06:00".

Backstop mecânico: o invariante `site-page-pr-merged` (`STAGE_6_RULES`, `severity: error`) faz `pipeline-sentinel.ts write --step 6` recusar o sentinel enquanto o PR registrado não estiver MERGED — pular este passo não fecha a etapa. Com `prGateBypass` gravado pela trava, ele e `site-page-published` caem pra `warning` (o bypass já foi a decisão; o sentinel não pede um 2º).

### 6d-kit. Executar Schedule do Kit (#464)

Não há clique manual: o script faz o PATCH direto. Confirmar o
horário com o editor antes de rodar (mesmo horário default calculado em
§6a: 06:00 BRT do dia da edição).

```bash
npx tsx scripts/schedule-newsletter-kit.ts \
  --edition-dir {EDITION_DIR}/ \
  --scheduled-at {scheduled_at_iso}
```

O script faz PATCH `/broadcasts/{id}` (`send_at`) e só declara sucesso depois de um GET de verificação confirmar o `send_at` de volta — mesmo padrão de `schedule-daily-brevo.ts` (§6d-brevo). Um broadcast Kit `completed` (já disparado) é **imutável** — sem retry automático além do já embutido em `kitFetch`.

Exit codes:
| Exit | Significado | Ação |
|------|-------------|------|
| `0` | Agendado e verificado. | Confirmar ao editor: "Agendado para {scheduled_at} ✓ (broadcast_id {id})". Seguir para §6d-brevo, §6e-nextags e §6f. |
| `3` | `_internal/newsletter-kit-published.json` ausente/sem `broadcast_id`. | Etapa 5 não rodou o publisher Kit pra esta edição — voltar pro Stage 5 antes de continuar (não há o que agendar). |
| `4` | PATCH falhou (erro de API). | Logar erro com o `reason` do JSON de stdout; **bloqueia** o Stage 6 (diferente do Brevo em §6d-brevo — aqui é o ÚNICO canal de newsletter, não um secundário) — investigar antes de retry manual. |
| `5` | GET pós-PATCH não confirma o agendamento. | Mesmo tratamento do exit 4 — bloqueia, investigar antes de retry. |
| `6` | `--scheduled-at` recusado: (a) diverge da data da edição (#8207), ou (b) horário já passou / a <2 min de agora (#11689, defesa final; o gate usa 15 min). | Bloqueia. Motivo (b): NÃO é bug — voltar ao gate de §6c e escolher horário futuro (nunca retry cego). Motivo (a): investigar como `{scheduled_at_iso}` divergiu. Retry manual intencional (editor pediu explicitamente outro dia) usa `--allow-other-date`, nunca por padrão. |
| `7` | Audiência não confirmada (#10437): com `kit.diaria_exclusion_segment` ligado, segmento não resolvido ou o broadcast relido (antes ou depois do PATCH) sem o filtro do segmento; com ele desligado, contatos `kit-sem-abertura:` já movidos pra Brevo. Nada é agendado pra base inteira no lugar. Se o broadcast JÁ estava agendado, o script tenta desagendar (`send_at: null` + releitura). | **Bloqueia sempre** — nunca apresentar o Stage 6 como concluído. **Se o `reason` contiver `DESAGENDE` (o desfazer falhou ou não foi confirmado — o broadcast pode continuar agendado pra audiência errada):** halt banner (`render-halt-banner.ts --stage "6 — Agendamento" --reason "broadcast Kit {id} segue agendado com audiência divergente e o desagendamento automático falhou" --action "DESAGENDAR À MÃO no Kit AGORA (app.kit.com/campaigns/{id}) e responder 'retry' ou 'abort'"`) e aguardar o editor. Sem `DESAGENDE`: halt banner com o `reason` do JSON — conferir o segmento/config antes de qualquer retry, nunca desligar a flag pra destravar. |
| `8` | Rede ou Kit indisponível ao listar os segmentos (#13982, JSON com `reason_kind: "network"`): sem resposta HTTP depois de 6 tentativas espaçadas (backoff 5/15/30/60/60 s, timeout de 15 s cada, até ~4 min), ou 5xx/429 persistente. Mesma recusa do 7: nada foi agendado e nada vai pra base inteira. | **Bloqueia**, mas é transitório: NÃO conferir segmento/config. Halt banner (`render-halt-banner.ts --stage "6 — Agendamento" --reason "rede/Kit indisponível ao confirmar o segmento (exit 8)" --action "aguardar alguns minutos e responder 'retry' para repetir o mesmo comando, ou 'abort'"`). Se o horário escolhido ficar a <15 min, voltar ao gate de §6c. Nunca desligar a flag pra destravar. |

```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator \
  --level {info se exit 0, error se 3/4/5/6/7/8} \
  --message "newsletter kit stage6 schedule: exit {code}" \
  --details '{json de saída do script}'
```
Este log vai no MESMO Bash do `schedule-newsletter-kit.ts` (#14039): `out=$(npx tsx scripts/schedule-newsletter-kit.ts ...); rc=$?; echo "$out"`, o nível por `case $rc`, `--details "$out"` e `(exit $rc)` no fim, para a tabela acima ler o exit do script.

**Guard refresh-dedup apos schedule confirmado:** rodar `/diaria-refresh-dedup`.

#### §6d-kit-social-retry — backstop de Threads/X (#7405, neutralizado pelo #7420)

**Histórico:** `{edition_url}` costumava vir do `public_url`
do broadcast (só ganhava slug depois do broadcast sair de `"draft"`),
quebrando Threads/X (únicos 2 canais com o link INLINE no texto) na Etapa 5.
**Corrigido em #7420:** `publish-newsletter-kit.ts` agora grava
`05-edition-url.txt` com `deriveEditionUrl(d1.title)` — URL PRÓPRIA
(`https://diar.ia.br/p/{seoSlug(d1Title)}`, `diar.ia.br` é nosso desde o
cutover #467 — a mesma que o bloco WhatsApp já crava no e-mail), derivada só
do título, sem chamada de rede. **Threads/X já saem certos na Etapa 5**;
este passo virou backstop pra edições legadas.

Rodar mesmo assim (idempotente, sem custo — o script recusa sobrescrever uma
URL própria já resolvida, `reason:"already_own_domain"`):

```bash
npx tsx scripts/kit-refresh-social-edition-url.ts --edition-dir {EDITION_DIR}/
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator --level {info se ok:true, error se ok:false} --message "kit-refresh-social-edition-url stage6: {resolved/reason}" --details '{json}'
```
Os dois no mesmo Bash (#14039): `out=$(npx tsx scripts/kit-refresh-social-edition-url.ts ...); rc=$?; echo "$out"`; nível `error` se `"ok":false` no `$out` (`case "$out" in *'"ok":false'*) lvl=error ;; *) lvl=info ;; esac`), `--details "$out"`, `(exit $rc)`.

`resolved:false` (`already_own_domain` — caminho feliz desde o #7420 —,
`no_slug_yet`/`already_resolved` — só edições pré-#7420) →
nada a fazer, seguir (sem retry adicional — evita loop). `ok:false` (code 3/4)
→ logar erro, não bloqueia. **Só `resolved:true`** (só alcançável em edição
legada pré-#7420, arquivos regravados) → re-dispatchar os 2 canais:

1. **Threads** (idempotente, `--skip-existing` default só pula
   `draft`/`scheduled`/`published`): `npx tsx scripts/publish-threads.ts
   --edition-dir {EDITION_DIR}/ --schedule`
2. **Twitter/X via Buffer MCP** — mesmo mecanismo do §5c-3b em
   `orchestrator-stage-5.md` (só a sessão do agente alcança): rodar
   `prep-twitter-posts.ts` de novo e, pra cada `posts` ainda sem entrada
   `scheduled`/`published`/`draft` pra `platform:"twitter"` + `destaque`,
   chamar `create_post` como em §5c-3b passo 2 **e gravar via
   `append-twitter-published.ts` (passo 3) logo em seguida** — sem isso o
   dedup não tem o que ler numa 2ª invocação, risco de duplicar post no X.

Fail-soft nos 2 — nunca bloqueia o resto do Stage 6. Seguir pra §6d-brevo/§6e-nextags/§6f.

### 6d-brevo. Agendar campanha Brevo diária (#5772)

**Roda SÓ se `_internal/brevo-diaria-published.json` existir** (lido em §6a) — canal pulado/falhou na Etapa 5 (`--skip brevo`, config ausente, store ausente) significa nada a agendar aqui; pular esta seção inteira sem erro. Usa o MESMO `scheduled_at` confirmado em §6c para a newsletter principal (Kit) — decisão do editor, #5772: um único gate, um único horário para todos os canais.

```bash
npx tsx scripts/schedule-daily-brevo.ts \
  --edition-dir {EDITION_DIR}/ \
  --scheduled-at {scheduled_at_iso}
```

O script faz PUT `/emailCampaigns/{id}` (`scheduledAt`) e SÓ declara sucesso depois de um GET de verificação confirmar o `scheduledAt` de volta — mesmo padrão de `schedule-newsletter-kit.ts` (§6d-kit). **Semanal dividida (#11286):** quando a Etapa 5 criou também a campanha de TERÇA (`terca_campaign_id` no estado), o mesmo comando agenda ela 24h depois da de segunda (cota do dia de terça, PUT + GET) e devolve `terca` no JSON; exit 3/4/5 com a segunda já agendada significa que só a de terça falhou — re-rodar o mesmo comando pula a de segunda e tenta só a de terça. Uma campanha Brevo agendada é **imutável** — não há re-tentativa automática além do retry HTTP já embutido em `brevoPut`/`brevoGetCampaign`.

Exit codes:
| Exit | Significado | Ação |
|------|-------------|------|
| `0` | Agendado e verificado. | Confirmar ao editor: "Brevo diária agendado para {scheduled_at} ✓ (campaign_id {id})". Se o JSON trouxer `terca` (semanal dividida segunda/terça, #11286), acrescentar: "+ metade de terça agendada para {terca.scheduledAt} ✓ (campaign_id {terca.campaignId})". |
| `2` | Nenhuma campanha registrada (já esperado se o canal foi pulado/falhou na Etapa 5). | Não é erro — seguir sem mencionar no resumo, ou mencionar como "canal Brevo não participou desta edição" se `_internal/brevo-diaria-published.json` de fato não existia. |
| `3` | PUT falhou (erro de API). | Logar warn com o `reason` do JSON de stdout; **não bloqueia** o resto do Stage 6 (a newsletter Kit já agendada é o que importa, #5772 fail-soft) — avisar o editor que o Brevo precisa de retry manual (`npx tsx scripts/schedule-daily-brevo.ts --edition-dir {EDITION_DIR}/ --scheduled-at {scheduled_at_iso}`). |
| `4` | GET pós-PUT não confirma o agendamento. | Mesmo tratamento do exit 3 — warn, não bloqueia, sugerir retry manual. |
| `5` | **Cota da CONTA Brevo insuficiente pro tamanho da campanha (#6146).** O plano free tem 300 e-mails/dia num balde ÚNICO (transacional + marketing) — outro processo pode ter gastado a cota mesmo com a FILA folgada (`daily_send_cap`). Também cobre falha de leitura da cota, que degrada pra "não agenda". | Warn, **não bloqueia** o resto do Stage 6 (mesmo fail-soft dos exits 3/4). **Mas comunicar ao editor com destaque, não como warn de rodapé:** foi exatamente este cenário que derrubou o canal por ~12h em silêncio em 260825 — campanha criada, agendada, e a Brevo marcou `suspended` com `sent: 0`. **NÃO sugerir retry cego** (diferente do 3/4): repetir o comando falha igual enquanto a cota não virar. O guard mede o dia UTC do ENVIO; se o envio é amanhã, a Brevo nem aceita consultar aquele dia (HTTP 400) e o veredito passa de graça — nesse caso o sinal útil é o aviso de TRANSBORDO no stderr. Conferir o consumo antes de qualquer retry (`scripts/lib/brevo-account-quota.ts`). |
| `6` | `--scheduled-at` recusado: (a) diverge da data da edição (#8207), ou (b) horário já passou / a <2 min de agora (#11689, defesa final; o gate usa 15 min). | Bloqueia (diferente do fail-soft dos exits 3/4/5 — isto é o mesmo bug que atrasou a edição 260917, nunca tratar como falha de API). Motivo (b) (horário passado): não é bug, voltar ao gate de §6c. Motivo (a): investigar como `{scheduled_at_iso}` divergiu antes de qualquer retry. Retry manual intencional (editor pediu explicitamente outro dia) usa `--allow-other-date`, nunca por padrão. |

```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator \
  --level {info se exit 0, warn se 3/4/5, error se 6, info se 2} \
  --message "brevo-diaria stage6 schedule: exit {code}" \
  --details '{json de saída do script}'
```
Mesmo Bash do `schedule-daily-brevo.ts` (#14039), na forma do §6d-kit: `out=$(...); rc=$?; echo "$out"`, log, `(exit $rc)`.

### 6d-pessoal. (aposentado, #11398)

Não arma mais nada. O post pessoal do LinkedIn (4º post no perfil vjpixel, #9568) foi desligado a pedido do editor em 27/10/2026 — ver a nota antes do gate de §6c. Intenção já armada por edição anterior (`_internal/06-linkedin-personal.json`) não é disparada: a task `Diaria-LinkedIn-Personal` não roda mais o `--fire-due` e a `-Catchup` está `enabled: false` em `scripts/lib/scheduled-tasks.ts`.

### 6e-nextags. Link da edição na NexTags (opcional, #14918, #14980)

Só depois do §6d-kit (exit 0) e do §6d-brevo.

```bash
npx tsx scripts/nextags-set-edition.ts --edition-dir {EDITION_DIR} --apply
```

O script só grava com o Kit agendado e a página mergeada; senão `skipped`. Sai 0, nunca é halt. Citar o `skipped` só com `[nextags] AVISO`. Ver `docs/nextags-ai-integracao.md`.

### 6f. Escrever sentinel de conclusao

**Desde #7963, mesmo gate mecânico do §5h** — `write --step 6` também recusa (exit 1, sem bypass) `--outputs` com o artefato legado `05-published.json`:

```bash
npx tsx scripts/pipeline-sentinel.ts write \
  --edition {AAMMDD} --step 6 \
  --outputs "_internal/newsletter-kit-published.json"
```

Sentinel ausente = Stage 6 incompleto para fins de resume. Falha → logar warn, nao bloquear auto-reporter. **O `write` NAO exige `_internal/edition-report.html` (#9822)** — a regra `edition-report-exists` e `postDispatchOnly` (o report so nasce em 6b-6, depois deste passo); quem exige o report e o `--status done` de 6b-7.

**NAO marcar Stage 6 `done` aqui (#2800).** `blockReasonForMarkingStageDone` (stage 6) exige
`_internal/edition-report.html`, que so e gerado no passo 6b-6 (Etapa 6b — Auto-reporter,
ABAIXO neste arquivo). Chamar `update-stage-status --stage 6 --status done` neste ponto
sempre bloqueia (exit 1, doc nao gravado) porque o report ainda nao existe — a causa-raiz
do bug em que a barra de status ficava presa em `running` apos a edicao ja ter concluido
de fato. O `--status done` correto fica no passo **6b-7**, apos o report ser escrito.

### 6g. Check invariants Stage 6

```bash
npx tsx scripts/check-invariants.ts --stage 6 --phase pre-dispatch --edition-dir {EDITION_DIR}/
```

`--phase pre-dispatch` pula so `edition-report-exists` (#9822 — o report ainda nao existe aqui; 6b-7 o exige). Exit 1 = logar warn (nao bloquear auto-reporter). Sempre pós-hoc, nunca interativo (#8205 — a parada única do pipeline é §6c, nenhuma regra aqui espera resposta do editor): `site-page-published` (#7283) lê `_internal/site-page-published.json` e acusa `severity: error` quando `published !== true` — se falhou, já apareceu como aviso destacado no gate de §6c (§6b-site, #8221) e o editor seguiu ciente; `severity: error` marca a falha como digna de destaque no relatório/dashboard (usado por `docs/editorial-invariants.md`/Studio) além disso, mas **não é um 2º gate**: a regra irmã `site-sitemap-no-orphans` (#7578) segue o mesmo padrão, acusando página em `workers/site/public/p/` sem entrada no `sitemap.xml` (órfã, invisível no buscador e em `arquivo.diar.ia.br`).

### 6h. Purga automatica de votos do editor no leaderboard (#3032)

Apos o Schedule confirmado (§6d-kit), purgar do leaderboard do "É IA?" os votos das 2
contas do editor (`pixel@memelab.com.br` + `vjpixel@gmail.com`) — ele vota durante a
curadoria/teste pra setar/conferir o gabarito, e esses votos NAO devem competir no
ranking publico. Reusa a mesma logica de `/diaria-remover-votos-pixel`
(`scripts/purge-leaderboard.ts`), agora automatico e sem gate: acao determinística e
hardcoded (2 emails fixos → blast radius baixo), idempotente (re-rodar numa conta ja
limpa e no-op).

**Escopo:** so votos `diaria` (default do script, sem `--brand`). O mensal (Clarice)
usa `--brand clarice` e fica FORA deste auto-run diario — nao tocar.

**Checar a auth do KV antes de rodar (#11253).** `purge-leaderboard.ts` tem dois backends e escolhe sozinho:
wrangler logado via OAuth (Neo; `check-wrangler-auth.ts`, env sanitizado, #6900/#2265) ou, sem esse login, a
API REST do KV com `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (servidor `300`, que nao tem navegador
pra `wrangler login`). O pre-check usa a MESMA escolha que a purga vai usar — nunca `npx wrangler whoami`
cru (valida identidade errada, #6900) nem `check-wrangler-auth.ts` sozinho (reprova o `300`, que tem o caminho REST):
```bash
npx tsx scripts/purge-leaderboard.ts --check-auth --edition-dir {EDITION_DIR}/ --expect-emails pixel@memelab.com.br,vjpixel@gmail.com
```
- **Exit 0** (imprime `[purge] kv backend: wrangler|rest — {motivo}`; o probe leu E gravou no namespace e
  `ADMIN_SECRET` existe) → prosseguir com a purga abaixo (o `{backend}` ja fica no arquivo de estado, #11311).
- **Exit != 0, OU timeout** (sem backend, probe de leitura/escrita falhou, ou falta `ADMIN_SECRET`) → **degradar
  pra warn e SEGUIR sem a purga:** nao chamar `--execute` (nem tentar de novo), logar o warn abaixo e passar pra 6b
  (o motivo — 1a linha `[purge]` do stderr — ja fica no arquivo de estado). §6d-kit NAO e reaberto. Nao tentar `wrangler login` nem pedir credencial.
  ```bash
  npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator --level warn \
    --message "purga de votos do editor pulada: pre-check --check-auth falhou" \
    --details '{"reason":"purge_precheck_failed","detail":"{1a linha [purge] do stderr do --check-auth}"}'
  ```

**Se autenticado, rodar a purga (execute direto — mesma justificativa de
`/diaria-remover-votos-pixel`: sem gate, sem dry-run previo):**
```bash
npx tsx scripts/purge-leaderboard.ts --email pixel@memelab.com.br --execute --edition-dir {EDITION_DIR}/
npx tsx scripts/purge-leaderboard.ts --email vjpixel@gmail.com --execute --edition-dir {EDITION_DIR}/
```

**Estado em arquivo, não em memória (#11311).** Com `--edition-dir` (nunca omitir), o próprio script grava em `{EDITION_DIR}/_internal/leaderboard-purge.json` o pré-check (zera a rodada) e cada `--execute` (`{status: ok|pendente, backend, motivo, at, keys_deleted, check_auth, emails}`), com "não concluiu" gravado antes de começar — timeout/kill no meio fica PENDENTE. O Resumo final lê esse arquivo.

Cada execucao imprime `[purge] done — {N} keys apagadas, {M} snapshots invalidados.`
(ou `[purge] nada pra apagar` se a conta ja estava limpa — trate como `{N}=0`). Somar
o `{N}` das 2 chamadas e logar a contagem total pra auditoria:
```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator --level info \
  --message "purga de votos do editor concluida: {total_keys} keys apagadas" \
  --details '{"emails":["pixel@memelab.com.br","vjpixel@gmail.com"],"keys_deleted":{total_keys}}'
```

Falha de um dos 2 comandos (exit != 0 — erro de rede/KV, ou o `[purge] ERRO` da purga do DO ScoreCounter) → logar warn com o motivo e seguir (e-mail e motivo já ficam no arquivo de estado); nunca bloquear o restante do Stage 6 por causa desta purga.

---

## Etapa 6b — Auto-reporter (#57 / #79)

Auto-reporter roda **no Stage 6** (move do Stage 5). Reflete o estado final agendado da edicao.

### 6b-0. Validar social published (#272)

```bash
npx tsx scripts/validate-social-published.ts {EDITION_DIR}/
```
Se exit != 0, incluir no relatorio do gate antes de seguir. Nao bloqueia o pipeline.

### 6b-1. Coletar sinais

```bash
npx tsx scripts/collect-edition-signals.ts --edition-dir {EDITION_DIR}/
```
Script grava `{edition_dir}/_internal/issues-draft.json`. Inclui o handoff da 1ª sessão (`_internal/session-1-handoff.json`, #9374) como signal `session1_handoff`: é o único caminho pelo qual problemas das Etapas 1–4 (halts, MCP caindo, reclamações do editor no gate 4) chegam ao auto-reporter desta sessão.

- **Se `{EDITION_DIR}/error.md` existir (#507):** passar o conteudo ao `auto-reporter` como contexto.

### 6b-2. Avaliar output

Se `signals_count === 0`, logar info e pular auto-reporter.

### 6b-3. Sempre rodar, sem gate (#1502, #8205)

Auto-reporter roda em **todos os modos** (interativo, `auto_approve`) e **sempre sem gate** — cria/comenta issues diretamente (#8205). E o unico mecanismo de observabilidade pos-edicao; a única parada do Stage 6 é §6c.

### 6b-4. Disparar auto-reporter

Se ha sinais, disparar agent `auto-reporter` via `Agent` com `edition_dir` e `repo: "vjpixel/diaria-studio"`. **`edition_dir` vai como caminho absoluto (#15196)**: `realpath {EDITION_DIR}`.

### 6b-5. Logar resultado

```
✓ Auto-reporter completo.
   {reported_count}/{signals_total} sinais reportados, {issues_created} novas issues criadas, {issues_commented} issues comentadas.
```

### 6b-6. Gerar report HTML — pre-requisito pra fechar o Stage 6 (#1510)

**Nao e o ultimo passo do pipeline (#3457)** — esta geracao existe so pra satisfazer
`blockReasonForMarkingStageDone` (stage 6), que exige `_internal/edition-report.html`
presente antes de aceitar `--status done` (ver 6b-7). Como o Stage 6 ainda esta `running`
neste ponto, a linha do stage 6 na propria tabela do report sai sem duracao medida — este
arquivo e descartavel, nao e o rascunho final. **`--no-email` (#4478) continua aceita
aqui por historico, mas virou no-op desde o #7960 (item 4 da #7957)** — `registerReport`
(chamado de dentro de `writeReportFile`) nunca mais dispara e-mail de notificacao por
default (relatorio de edicao e "Studio /relatorios, sem e-mail" na tabela de severidade
do editor); antes disso a flag suprimia o disparo so nesta chamada "descartavel" pra nao
duplicar o aviso que 6b-8 mandava no fim do pipeline. O registro em `index.jsonl`
continua acontecendo normalmente, com ou sem a flag:

```bash
npx tsx scripts/send-edition-report.ts \
  --edition {AAMMDD} \
  --edition-dir {EDITION_DIR}/ \
  --out {EDITION_DIR}/_internal/edition-report.html \
  --no-email
```

### 6b-7. Marcar Stage 6 `done` (#2800) — fecha o timer da edicao

So agora `_internal/edition-report.html` existe (escrito em 6b-6) —
`blockReasonForMarkingStageDone` para o stage 6 exige esse arquivo (+ `scheduled_at` em
`newsletter-kit-published.json`, ja setado em §6d-kit) — entao rodar o `--status done` AQUI (e nao em 6f)
e a transicao tem sucesso. **Isto fecha o timer da edicao (#3457)** — o `end` e
auto-carimbado agora, ANTES de qualquer trabalho de montar/enviar o rascunho de e-mail
(6b-8), pra que o tempo desse envio nao va pra dentro da duracao do Stage 6:

**Capturar custo/tokens reais (#3441) no mesmo Bash (#14039)** — o exit que volta e o do `update-stage-status`:
```bash
npx tsx scripts/update-stage-status.ts --edition-dir {EDITION_DIR}/ --stage 6 --status done; rc=$?
npx tsx scripts/capture-stage-usage.ts --edition-dir {EDITION_DIR}/ --stage 6
# #9594 — backstop do Stage 5 (mesma sessão em /diaria-5-publicacao): só
# captura se a row do Stage 5 ainda está sem custo; senão imprime
# {"source":"skipped","reason":"already_captured"} e não toca nada.
npx tsx scripts/capture-stage-usage.ts --edition-dir {EDITION_DIR}/ --stage 5 --if-missing
(exit $rc)
```

Falha (exit != 0) → logar warn com o motivo impresso pelo script; nao bloquear o resto do
fluxo (relatorio ainda vai ser enviado em 6b-8). Se isso acontecer, a barra de status pode
ficar presa em `running` ate reconciliacao (ver `reconcileZombieRunningRows` em
`scripts/overnight-statusline.ts`, que detecta `.step-6-done.json` presente + row `running`
e corrige a exibicao sem escrita).

`capture-stage-usage.ts` sai com exit 0 mesmo quando nao capturou nada — ler o JSON de
stdout: se `"source":"unavailable"`, logar warn (mesmo padrao do sentinel acima — #5475):
`npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 6 --agent orchestrator --level warn --message 'stage_usage_capture_unavailable' --details '{"reason":"<reason do stdout>"}'`.
Nao bloquear.

### 6b-8. Regenerar o report + registrar na superfície do Studio (#1510, #3457, #3714) — ULTIMO passo do pipeline

Com o Stage 6 ja `done` (timer fechado em 6b-7), regenerar `edition-report.html`: a linha do Stage 6 na tabela tem `end`/duracao carimbados, entao a duracao total reflete o processamento real (Schedule, verificacao, purga de leaderboard, auto-reporter) em vez de ficar subcontada (#3457 — o report antigo era gerado ANTES do timer fechar). Ultima acao do pipeline inteiro:

```bash
npx tsx scripts/send-edition-report.ts \
  --edition {AAMMDD} \
  --edition-dir {EDITION_DIR}/ \
  --out {EDITION_DIR}/_internal/edition-report.html
```

**#3714 (decisão do editor, 260720 — substitui o antigo draft de Gmail, não soma a ele):**
o comando acima já registra o relatório na superfície de Relatórios do Studio
(`scripts/lib/reports-registry.ts::registerReport`, chamado de dentro de
`writeReportFile` — file-based, fail-soft, nunca depende do `npm run studio` estar no ar) e
imprime o summary JSON em stderr com o campo `studio_report_url`. Ler esse campo do JSON e
usar essa URL no "Resumo final" (abaixo) como o link do relatório — **NÃO criar mais draft
via `mcp__claude_ai_Gmail__create_draft` aqui** (o invariante #1579 antigo — enviar
`edition-report.html` LITERAL via Gmail — foi removido junto com o call site; o arquivo
REGENERADO nesta etapa agora só alimenta o registro no Studio, não o antigo draft narrativo
de e-mail — ver a nota #4478 logo abaixo sobre o novo aviso leve de notificação, #4475).

**Sem `--no-email` aqui — irrelevante desde o #7960 (item 4 da #7957).** Ate o #7960 esta
era a chamada final do pipeline e a UNICA que devia notificar o editor por e-mail (#4475);
desde entao `registerReport` nunca mais dispara esse e-mail por default (relatorio de
edicao virou "Studio /relatorios, sem e-mail" na tabela de severidade do editor) — a
ausencia da flag aqui deixou de ter efeito distinto de tê-la.

**Falha nao bloqueia** — logar warn e seguir (o registro no Studio já é fail-soft por
construção; esta nota cobre falha do próprio `send-edition-report.ts`, ex: edition-dir
inacessível).

### 6b-9. Checagem de staleness dos hubs temáticos (#4924 item 5)

Informacional, **nunca bloqueia** (após 6b-8): `npx tsx scripts/hub-staleness-check.ts`.

Audita `data/beehiiv-cache/posts/*.json` contra `scripts/lib/hubs/*-sources.generated.json`: edição confirmada que casa `HUB_KEYWORD_PATTERNS` fora do dataset → imprime lista + comandos de regen. **Fail-soft** (`local`, #2643) — sem cache (cloud): stdout vazio, exit 0.

Stdout vazio → omitir do resumo. Não-vazio → colar o bloco literal sob `⚠ Hubs temáticos defasados` — informacional, editor decide (regen nunca é automático, #4924 item 2; **nunca rodar os comandos automaticamente**).

---

## Resumo final (apos auto-reporter + relatorio)

Apos auto-reporter, apresentar resumo consolidado da edicao. **Nao enumerar as issues do auto-reporter (#1825)** — so a contagem. Parte pulada → bloco de retomada explicito.

**#9374:** incluir a linha impressa por `npx tsx scripts/session-handoff.ts summary --edition-dir {EDITION_DIR}/` (o que a 1ª sessão registrou das Etapas 1–4 — ou que ela não registrou nada). Esta sessão não tem outra fonte sobre o que deu errado antes do gate 4.

**#3714:** incluir `Relatório: {studio_report_url}` (summary JSON de 6b-8; é o link primário do relatório). Se vier `null` (fail-soft), reportar `Relatório: só local (_internal/edition-report.html) — registro no Studio falhou, ver warn acima` em vez de omitir.

**#4924:** 6b-9 imprimiu algo → incluir `⚠ Hubs temáticos defasados` após a linha do Relatório. Stdout vazio → omitir (sem afirmar "hubs em dia").

**#11253/#11311:** incluir SEMPRE, literal, a linha impressa por `npx tsx scripts/lib/leaderboard-purge-state.ts --edition-dir {EDITION_DIR}/ --summary` — lê `_internal/leaderboard-purge.json` (gravado pelo §6h) e devolve `Purga de votos do editor: {N} keys apagadas ({backend})` ou `⚠ Purga de votos do editor: PENDENTE — {motivo} (rodar /diaria-remover-votos-pixel)`; arquivo ausente (o §6h nem rodou) ou ilegível também sai PENDENTE. Nunca substituir pela memória da sessão nem só pelo warn do run-log (os votos seguem no ranking público).

**#5772:** `_internal/brevo-diaria-published.json` existia em §6a → incluir `Brevo diária: agendado para {scheduled_at} ✓` (exit 0) ou `Brevo diária: agendamento falhou — {reason}, ver run-log` (exit 3/4/5; no 5, o `reason` já indica cota esgotada, #6146). Arquivo nunca existiu (canal pulado/falhou na Etapa 5) → omitir a linha por completo — não afirmar "Brevo diária: pulado".

Se nenhum stage foi pulado, omitir esse bloco — so listar outputs e metricas finais.
