---
name: orchestrator-stage-5
description: Detalhe da Etapa 5 (publicacao auto — rascunho Kit + social agendado) do orchestrator diar.ia.br. ZERO interacao humana. Lido pelo orchestrator principal durante a execucao — nao e um subagente invocavel diretamente.
---

> Este arquivo e referenciado por `orchestrator.md` via `@see`. Nao executar diretamente.

---

## Etapa 5 — Publicacao (auto, ZERO interacao) — #38 / #1694

Stage 5 e **dispatch puro** — sem gate proprio. O gate de revisao editorial esta no Stage 4; o gate de agendamento esta no Stage 6 (Agendamento).

> **Fusao 5+6 (#7983, 11/09/2026).** Desde esta issue o Stage 5 e o Stage 6 rodam numa INVOCACAO SO: ao terminar este playbook, continue lendo `orchestrator-stage-6.md` na mesma sessao (ver §"Resumo apos Stage 5" no fim deste arquivo). Os dois stages seguem SEPARADOS em tudo que e estado — numeracao, sentinels, invariants, `find-current-edition --stage 5|6`, statusline, Studio; o que foi fundido e so o ponto de entrada. `/diaria-6-agendamento` continua existindo como porta de RETOMADA (sessao morreu depois do dispatch, ou retry do agendamento).

Primeiro abre o PR da pagina do site (§5b-site, #10160 — sem esperar o merge). Depois, quatro acoes em paralelo: (1) criar o rascunho da newsletter no Kit + enviar test email + rodar loop review; (2) LinkedIn agendado; (3) **Facebook AGENDADO** (`--schedule`); (4) **canal Brevo diária** (`brevo_diaria`) — cria a campanha como RASCUNHO (#5772), agendamento fica pro Stage 6, mesma divisão da newsletter. Desde o #14037 o Brevo roda em background (lançado no §5c-pre-brevo, juntado no §5g-ter) e os 4 publishers sociais rodam concorrentes num só Bash (`publish-social-concurrent.ts`, §5c-3): chamadas Bash na mesma mensagem rodam em série, não em paralelo.

**Beehiiv = só arquivo histórico (#11225, decisão do editor 27/10/2026).** A conta segue ativa (posts, site, estatísticas, assinantes arquivados), mas não envia nada desde #7388 e o pipeline não depende dela: conector Beehiiv fora do ar nunca bloqueia este stage. O envio da newsletter é só Kit: o ramo `publishing.newsletter.backend` e o canal paralelo Kit diária saíram no #11225.

**PARA antes do Schedule da newsletter** — ela fica como RASCUNHO com test email enviado e o loop review concluido. O Schedule NAO acontece no Stage 5 — e responsabilidade do Stage 6.

Output: `newsletter-kit-published.json` (broadcast_id + test_sent_at + status) + `06-social-published.json` (social dispatched). Sentinel `.step-5-done.json`.

LinkedIn nao usa Chrome — Cloudflare Worker enfileira em KV e dispara Make webhook no horario agendado (#971).

**`{EDITION_DIR}` (#2463/#3025):** diretorio REAL da edicao no disco — pode ser o layout flat legado OU o nested novo, dependendo de quando a edicao foi criada. Resolver **uma vez**, logo apos ter `{AAMMDD}`, e usar em todo path abaixo — nunca montar `data/editions/` + `{AAMMDD}` a mao:
```bash
EDITION_DIR=$(npx tsx scripts/lib/find-current-edition.ts --resolve {AAMMDD})
```

**`CHROME_MCP` (#5414):** ler o sinal de saude do Claude in Chrome MCP apurado pelo Stage 0, do disco em vez de memoria de sessao (este stage roda com frequencia como sessao nova via `/diaria-5-publicacao`):
```bash
npx tsx scripts/lib/preflight-state.ts --edition-dir {EDITION_DIR} --read
```
Extrair `chromeMcp` do JSON retornado. **A newsletter nao depende do Chrome** — `chromeMcp === false` so troca o teste pela UI do Kit pelo fallback `--send-test` (§5c-1-kit).

### Comandos de registro encadeados (#14039) — vale para as Etapas 5 e 6

`log-event.ts` e `update-stage-status.ts` nao ganham turno proprio: vao no MESMO Bash do comando que reportam (ou do passo vizinho, quando abrem ou fecham o stage). Cada turno a mais rele o contexto inteiro (media de ~262k tokens de cache por turno na edicao 261123). O registro nunca engole o exit do comando principal: guardar o codigo logo depois dele e devolve-lo no fim com `(exit $rc)`, que e o exit que o Bash reporta e que a tabela de exits do passo le.

```bash
npx tsx scripts/{comando}.ts {args}; rc=$?
case $rc in 0) lvl=info ;; *) lvl=warn ;; esac
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level "$lvl" --message "{comando}: exit $rc"
(exit $rc)
```

- **Nivel por exit:** o `case` traduz a regra `{info se ..., warn se ...}` de cada passo (ex.: `0|2) lvl=info`).
- **`--details` com o JSON do stdout:** `out=$(npx tsx scripts/{comando}.ts {args}); rc=$?; echo "$out"` e `--details "$out"` no log (o `log-event.ts` guarda como texto o que nao for JSON). O `echo` mantem a saida visivel para a decisao do passo.
- **Sempre standalone, nunca encadeado:** `edition-lock.ts`, `session-registry.ts` e os demais alvos de `.claude/hooks/inject-session-id.mjs` (o hook so injeta `--session-id` em comando sem `&&`/`;`/`|`; encadeado sai exit 2). Por isso a trava fica fora dos blocos encadeados abaixo.
- **Log que depende de interpretar a saida** (somar contagens, escolher o caso de uma tabela, ler `source` do JSON) fica no turno da decisao, junto do proximo comando desse turno quando houver um, nunca num turno so dele.

### Pre-condicao: sentinel Stage 4

<!-- outputs must match the `write` call at the end of orchestrator-stage-4-gate.md §4e (sentinel de conclusao do Stage 4, #14033) -->
```bash
npx tsx scripts/pipeline-sentinel.ts assert \
  --edition {AAMMDD} --step 4 \
  --outputs "02-reviewed.md,03-social.md" --sync-hint --wait-seconds 180
```

`--sync-hint` (#11729): com sentinel ausente, o comando imprime no stderr uma linha `[aviso]` com "possível defasagem de sync do Drive" (bisync do 300 / Drive for desktop, #12837) e a idade do arquivo mais recente da edição nesta máquina. A mensagem do exit `1` abaixo repassa essa linha ao editor. `--wait-seconds 180` (#13851): com o sentinel ausente (ou presente com outputs ausentes), o comando relê a cada 30 s por até 3 min, logando `[aguardando]` no stderr, e só então decide o exit. Na edição 261123 o gate foi aprovado no `300` três minutos antes de a Etapa 5 rodar no Neo, e a espera resolve esse caso sozinha. Rodar com `timeout: 240000` no Bash (o default de 120 s corta a espera). Sentinel presente sai 0 na hora, sem esperar. Edição legada (anterior ao corte do #1216, sem sentinel e com os outputs em disco) também espera a janela inteira antes do exit `3`.

Exit code handling:
- **Sem exit code** (o Bash moveu o comando para background ou devolveu antes do fim) → aguardar a conclusão e ler o exit code; nunca prosseguir nem tratar como `0` ou `1` enquanto ele não sair.
- `0` → continuar.
- `1` → **ANTES do FATAL (#11690):** rodar `npx tsx scripts/stale-edition-guard.ts check --edition-dir {EDITION_DIR} --step 4 --caller-stage 5`; exit 4 com TODOS os `signals` do JSON do stdout de `kind` `prev_gate_in_transit` (#13867: sentinel 4 ausente + atividade recente, sem outro sinal) → halt banner com `--reason`/`--action` = a mensagem do stderr do guard, repassada como está (aguardar o sync se o gate foi aprovado em outra máquina; concluir `/diaria-4-revisao {AAMMDD}` se não foi) — nunca o banner fixo abaixo. Demais exit 4 (outra máquina à frente, data/ defasado) → halt banner "data/ possivelmente defasado, aguardar o sync do Drive" (saída se a outra sessão morreu ou sentinel/outputs foram removidos de propósito: o editor confirma e re-roda o guard com `--force`) e NÃO mandar re-rodar `/diaria-4-revisao`. Qualquer outro exit ≠ 0 (2, crash) = mesmo halt. Exit 0 → **FATAL:** "Etapa 4 (Revisao): sentinel ausente nesta maquina depois de 3 min de espera. 1) Se o gate foi aprovado em outra maquina, aguardar o sync do Drive (ver a linha `[aviso]`) e re-rodar a Etapa 5. 2) So se o editor confirmar que o gate nao foi aprovado em lugar nenhum: re-rodar `/diaria-4-revisao {AAMMDD}`." Nunca re-rodar a Etapa 4 por conta propria. Parar.
- `2` → **ANTES do FATAL (#11690):** rodar `npx tsx scripts/stale-edition-guard.ts check --edition-dir {EDITION_DIR} --step 4 --caller-stage 5 --outputs-missing`; exit 4 → halt banner "data/ possivelmente defasado, aguardar o sync do Drive" (saída: editor confirma e re-roda o guard com `--force`) e NÃO recomendar re-rodar Stage 4. Qualquer outro exit ≠ 0 (2, crash) = mesmo halt. Exit 0 → **FATAL:** "Outputs do Stage 4 ausentes. Re-rodar Etapa 4." Parar.
- `3` → logar warn (`npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level warn --message "stage4_sentinel_missing_legacy"`), continuar.
- `4` → sentinel do Stage 4 presente mas malformado (#14133/#14221: JSON ilegível ou campos inválidos, ainda assim depois dos 180 s de espera). **Não é o exit 4 do `stale-edition-guard.ts`** ("outra máquina à frente"): nada de rodar o guard. Halt banner `render-halt-banner.ts --stage "5 — Publicacao" --reason "sentinel do Stage 4 ilegível: {linha [error] do stderr}" --action "conferir {EDITION_DIR}/_internal/.step-4-done.json e aguardar o sync; se seguir inválido depois do sync (ou o [error] apontar campo inválido, não JSON ilegível), o editor confirma e re-roda `/diaria-4-revisao {AAMMDD}` para regravar o sentinel"`. Nunca re-rodar a etapa anterior por conta própria. Parar.
- `64` → erro de uso de `--wait-seconds`/`--poll-seconds` (linha `[error] --wait-seconds`/`--poll-seconds` no stderr), nunca gate: corrigir o comando e re-rodar.

### Trava da edicao + frescor entre hosts (#11698) — ANTES de qualquer escrita

`data/` sincroniza por OneDrive: o sentinel do Stage 4 pode chegar antes da versao aprovada de `02-reviewed.md`/`03-social.md` (que existem em todo host desde a Etapa 2), e duas sessoes em hosts diferentes podem rodar a Etapa 5 da mesma edicao. Os 3 comandos abaixo rodam nesta ordem, **antes** do `update-stage-status --status running` do §5a (que ja escreve na edicao), cada um STANDALONE (o hook so injeta `--session-id` em comando sem `&&`/`;`/`|`). **Fail-closed: qualquer exit != 0 dos tres e halt — nunca seguir como "sem sinais", e nada e despachado.** O halt usa `render-halt-banner.ts --stage "5 — Publicacao"` com o stderr do comando no `--reason` e a acao indicada; estes halts NAO liberam a trava (ou ela nao e desta sessao, ou ainda nao foi adquirida). `--force` em qualquer dos tres so com confirmacao explicita do editor, nunca por conta propria.
1. `npx tsx scripts/stale-edition-guard.ts check --edition-dir {EDITION_DIR} --step 5 --edition {AAMMDD}` — exit 4 = outra maquina parece a frente: sentinel do Stage 6 ja presente aqui (gravado neste host ou sincronizado de outro), trava viva/vencida de OUTRO host no Stage 5+, tombstone de conclusao do Stage 5 de outro host com o sentinel 5 ainda nao sincronizado aqui, ou tombstone de interrupcao do Stage 5 de outro host solto ha menos de 6 h. Acao: "aguardar o sync do OneDrive e re-rodar /diaria-5-publicacao {AAMMDD}; se a outra sessao morreu ou a Etapa 5 precisa mesmo rodar de novo aqui, o editor confirma e re-roda o guard com --force".
2. `npx tsx scripts/stage5-freshness.ts check --edition-dir {EDITION_DIR} --edition {AAMMDD}` — compara `02-reviewed.md`/`03-social.md` com o `output_hashes` (sha256) gravado pelo `pipeline-sentinel.ts write --step 4`; em `03-social.md` a URL que o §5c-2 resolveu volta a `{edition_url}` antes, entao a retomada passa; com `_internal/05-edition-url.transition.json` presente (troca de URL do `kit-refresh-social-edition-url.ts` interrompida, #11751) aceita tambem a reversao pela URL `to` do marcador. Exit 4 lista cada problema com `kind` e a acao do tipo (stderr): `sentinel_missing`/`sentinel_unreadable`/`absent`/`empty` = sync em transito, aguardar e re-rodar; `no_hash` (sentinel gravado depois do corte por codigo defasado) = atualizar o codigo no host que aprovou e re-rodar a Etapa 4; `diverged` = aguardar o sync ou, se o editor ajustou depois do gate de proposito, `--force` com a confirmacao dele (ou re-rodar a Etapa 4); `sentinel_malformed`/`edition_url_invalid` = corrigir o arquivo citado. Usar a acao do stderr no `--action` do banner. `--force` vale para qualquer tipo e fica no run-log. Sentinel do Stage 4 anterior ao corte (`verification: "unverified_legacy"`) sai 0 com aviso: levar ao resumo final ("frescor nao conferido: sentinel legado").
3. `npx tsx scripts/edition-lock.ts acquire --edition-dir {EDITION_DIR} --stage 5` — exit 0 segue (`took_stale`/`taken_over` no JSON: avisar `ℹ️ Sessao assumiu a edicao {AAMMDD} de {previous.session_id} ({previous.host}, heartbeat ha {N} min)`). Exit 3 = outra sessao viva nesta edicao (Etapa 5 em dobro despacharia duas vezes); 4 = trava vencida de OUTRO host (data/ possivelmente defasado); 2 = `--session-id` ausente (re-rodar standalone; persistindo, halt). Override: `acquire --force`. **Renovacao** (mesmo comando, nos pontos marcados abaixo: §5c, §5f, §5h): exit 3/4 = halt SEM liberar (a trava nao e mais desta sessao); exit 2 ou crash = liberar (release abaixo) e halt.

**Limite conhecido:** a trava e um arquivo em `data/`, sincronizado pelo mesmo OneDrive; dois hosts que adquirem dentro da janela de sync recebem `acquired` os dois, e a trava vence 45 min depois da ultima renovacao, inclusive no meio do Stage 5 (por isso as renovacoes). O que cobre esse caso e o frescor por hash (passo 2) e o tombstone de conclusao do §5h (o passo 1 do outro host acusa a Etapa 5 ja concluida aqui).

**Liberar a trava em todo ramo terminal depois do acquire (#10326):** antes de QUALQUER halt, pausa ou FATAL deste stage a partir daqui (MCP fail-fast, staleness, invariants, poll, upload de imagens, header duplicado, exit 13 do Kit etc.), rodar standalone `npx tsx scripts/edition-lock.ts release --edition-dir {EDITION_DIR}` (exit != 0 e log-only). Grava tombstone de interrupcao (#11713), que o passo 1 do outro host le por ate 6 h. Quem voltar com `retry` re-roda o passo 3. A conclusao normal libera no §5h com `--complete-stage 5`.

### 5a. Pre-requisitos + sync

**Marcar Stage 5 `running` no inicio (#1783) e logar o inicio, num Bash so (#14039).** Garante o `start` pra que o `done` do §5h feche a duracao no relatorio. Sem `--start` — auto-carimbo (#1789) preserva o original em resume:
```bash
npx tsx scripts/update-stage-status.ts --edition-dir {EDITION_DIR}/ --stage 5 --status running; rc=$?
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level info --message 'etapa 5 publicacao started'
(exit $rc)
```

**⚠️ MCP fail-fast (#738):** Durante qualquer passo desta etapa, se um `<system-reminder>` do runtime indicar que claude-in-chrome ou gmail MCP ficou offline, **parar imediatamente** (a Beehiiv nao entra, #11225: so arquivo historico — desconexao dela e warn, nunca halt), logar via:
```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator \
  --level warn --message "mcp_disconnect: {server_name}" \
  --details '{"server":"{server_name}","kind":"mcp_disconnect"}'
```
E renderizar halt banner pra alertar o editor (#737):
```bash
npx tsx scripts/render-halt-banner.ts \
  --stage "5 — Publicacao" \
  --reason "mcp__{server_name} desconectado (verifique extensao Chrome + login)" \
  --action "responda 'retry' para continuar ou 'abort' para encerrar Etapa 5"
```
Ao reconectar (MCP voltar a responder), logar:
```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator \
  --level info --message "mcp_reconnect: {server_name}" \
  --details '{"server":"{server_name}","kind":"mcp_reconnect"}'
```
Nunca aguardar passivamente. Este stage depende de gmail (review-test-email) e, so quando o teste do Kit vai pela UI, de claude-in-chrome. Disconnect de qualquer um exige acao explicita do editor. Os logs persistem em `data/run-log.jsonl` para auditoria pelo `collect-edition-signals.ts` (#759).
**Timestamps (#716):** Timestamps apresentados ao editor usam BRT (America/Sao_Paulo, UTC-3) — formato `HH:MM (BRT)`. ISO UTC apenas em logs/JSON internos.

- O log de inicio (`etapa 5 publicacao started`) ja saiu no mesmo Bash do `update-stage-status --status running` acima (#14039).
- (Edicoes antigas pre-#192 usam `01-eia-real.jpg`/`01-eia-ia.jpg`.)
- **Staleness check (#120):**
  ```bash
  npx tsx scripts/check-staleness.ts --edition-dir {EDITION_DIR}/ --stage 6
  ```
  (mantem `--stage 6` por compat com o config existente — o check valida downstreams do Stage 3/4 vs `02-reviewed.md`). Exit code 0 = ok. Exit code 1 = pausar com a mensagem de re-run de Stage 3/4.
- Verificar pre-requisitos: `02-reviewed.md`, `01-eia.md`, `01-eia-A.jpg` + `01-eia-B.jpg` (ou legacy `01-eia-real.jpg` + `01-eia-ia.jpg` em edicoes pre-#192), `03-social.md`, `04-d1-2x1.jpg`, `04-d2-2x1.jpg`, `04-d3-2x1.jpg` (sem 1:1 desde o #12226) e os cards `04-d{N}-4x5.jpg`. Se algum faltar, pausar e instruir qual stage re-rodar.
- **Pre-dispatch invariants (#1007 Fase 1).** Validar que `06-public-images.json` esta populado e env vars criticas (`DIARIA_LINKEDIN_CRON_URL`, `DIARIA_LINKEDIN_CRON_TOKEN`, `FACEBOOK_PAGE_ID`, `FACEBOOK_PAGE_ACCESS_TOKEN`) estao setadas. `INSTAGRAM_BUSINESS_ACCOUNT_ID` + `INSTAGRAM_ACCESS_TOKEN` sao checadas como **warning** (#49 — ausencia pula Instagram, nao bloqueia os demais canais). Falha (error) = abort imediato — evita DLQ recurrence (histórico: `docs/orchestrator-stage-narrative-history.md#stage-5-dlq-incident`). **`--phase pre-dispatch` obrigatorio aqui (#4516)** — sem essa flag, `social-published-complete`/`step-5-sentinel-exists` (regras `postDispatchOnly`, so podem passar DEPOIS que o dispatch ja rodou) retornam `error` SEMPRE neste ponto, mesmo com env vars/imagens 100% corretas, e travariam a Etapa 5 na 1a tentativa se lidas ao pe da letra ("error = abort imediato"):
  ```bash
  npx tsx scripts/check-invariants.ts --stage 5 --phase pre-dispatch --edition-dir {EDITION_DIR}/
  ```
  Exit 1 = pausar com violations no stderr. Editor corrige (rodar `upload-images-public.ts` se imagens faltam, configurar env vars) e re-roda.

  **`pending-research-unresolved` (#4990) — WARNING explícito, nunca pausa.** Se a lista de violations incluir essa regra, é o sinal de que o editor pediu pesquisa nova (USE MELHOR ou outro bucket) no gate do Stage 4 e ela ainda não foi integrada — ver marker `_internal/pending-research.json` (`scripts/lib/pending-research.ts`, escrito por `orchestrator-stage-4-gate.md` §4d.1 passo 0). Diferente das demais violations desta seção (que o editor corrige e re-roda), esta é sempre logada e sempre segue no dispatch — o objetivo é só garantir que a lacuna NUNCA fique silenciosa (histórico: `docs/orchestrator-stage-narrative-history.md#stage-5-pending-research-incident`). Ação obrigatória quando aparecer:
  ```bash
  npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level warn \
    --message "pending-research-unresolved: pesquisa pedida no gate Stage 4 ainda nao integrada" \
    --details '{"kind":"pending_research_unresolved"}'
  ```
  Incluir a mesma mensagem (bucket + pedido original, do texto da violation) como linha explícita no resumo final "Publicação dispatchada" (§ "Resumo apos Stage 5" no fim deste arquivo) — ex: `⚠️ Pesquisa pendente: {bucket} — "{pedido}" (pedida {timestamp}) — seção pode ter saído incompleta.`

  **`clarice-pending-at-publish` (#12257) — WARNING explícito, nunca pausa.** A newsletter vai sair sem a revisão da Clarice: o Stage 2 seguiu sem ela (`clarice-pending.ts skip`) e o `resume` do §4a do Stage 4 não a aplicou. No fluxo interativo o editor já decidiu isso no gate 4. Em `auto_approve`/`--no-gates` ninguém decidiu ao vivo, e por isso este aviso é o banner, não um halt (halt aqui travaria a rodada headless por uma escolha que o modo sem gates já delega). Logar `npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level warn --message "clarice-pending-at-publish: newsletter sem revisao da Clarice" --details '{"kind":"clarice_pending_at_publish"}'`, renderizar `npx tsx scripts/render-halt-banner.ts --stage "5 — Publicação" --reason "newsletter sai sem a revisão da Clarice (marcador _internal/02-clarice-pending.json)" --action "seguindo o dispatch (#12257); o editor vê o aviso no resumo e no gate do Stage 6"` e pôr a linha `⚠️ Clarice não rodou na newsletter ({motivo})` no resumo final "Publicação dispatchada". Seguir o dispatch.

### 5a-poll-preflight. Gate de poll ANTES do envio — SEMPRE (#1803)

**Roda em TODO entry path, antes de qualquer pre-render/dispatch.** Resolve o P1 #1803: num resume direto pro Stage 5, o passo de poll do Stage 0 (§0d.bis `maintain-valid-editions`) nao roda e o "E IA?" quebra ao vivo (410) pra todos os subscribers — silenciosamente. Como esta no inicio do Stage 5, **um resume sempre o atravessa**. O script faz FIX idempotente (maintain, warn-only) → VERIFY (smoke-test, **gate duro**), bloqueando o envio antes da newsletter sair — nao depois. **#1186:** `inject-poll-sig` foi removido — modo merge-tag, sem sig HMAC.

```bash
npx tsx scripts/preflight-poll-dispatch.ts --edition {AAMMDD}
```

Exit code handling:
- `0` → poll pronto. Prosseguir pro dispatch.
- `1` → **FATAL:** o proprio script ja renderizou o halt banner (motivo + acao). **NAO enviar a newsletter.** Editor corrige (tipicamente `add-valid-edition.ts --edition {AAMMDD}`) e re-roda Etapa 5.

### 5b. Confirmar modo de publicacao por canal (#336 — invertido em #1326)

**INVARIANTE (#1326): Default = tudo automatico.** Stage 5 e dispatch puro — sem gate interativo (o gate de revisao ja ocorreu no Stage 4 e o gate de agendamento ocorre no Stage 6).

Casos:
- `auto_approve = true` (skill chamada com `--no-gates`) → tudo auto, registrar consent.
- Skill chamada com `--skip {canal[,canal...]}` → canais listados ficam manual, resto auto.
- Modo interativo → usar default auto (sem gate interativo no Stage 5).

**Auto-approve path (`auto_approve = true`):**

```bash
npx tsx scripts/build-publish-consent.ts --edition {AAMMDD} --auto-approve; rc=$?
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level warn \
  --message "Etapa 5 auto-approved via --no-gates: canais dispatchados sem confirmacao por canal" \
  --details '{"channels":["newsletter","linkedin","facebook","instagram","threads","brevo"]}'
(exit $rc)
```

**Skip flag path (`--skip newsletter,facebook`, etc):**

```bash
npx tsx scripts/build-publish-consent.ts --edition {AAMMDD} --skip "{lista-de-canais}"
```

**Default auto (sem flags, modo interativo):** Stage 5 e dispatch puro — sem gate.

```bash
npx tsx scripts/build-publish-consent.ts --edition {AAMMDD} --default-auto; rc=$?
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level info \
  --message "Stage 5 dispatch auto (sem gate — Stage 4 revisao aprovado)" \
  --details '{"source":"default_auto","channels":["newsletter","linkedin","facebook","instagram","threads","brevo"]}'
(exit $rc)
```


### 5b-site. PR da pagina do site — PRIMEIRA acao do dispatch, sem esperar o merge (#10160)

**Antes de qualquer publisher (newsletter, social, Brevo) e independente de `--skip`** — o site nao e canal de consent. Era §6b-site; subiu pra ca porque e o passo mais lento (abre o PR, CI de ~12min, merge) e no fim travava a sessao. Agora ele so ABRE o PR (worktree isolado, `site-publish/{slug}`, mecanismo em `docs/site-page-publish-mechanism.md`) e devolve na hora: com `--no-wait-merge` o script faz 1 poll e, CI pendente, entrega o merge ao waiter em background (#9593). O resto da Etapa 5 roda enquanto CI e review andam. O slug sai de `--slug-from-d1` (`seoSlug` do titulo do D1, o mesmo link de WhatsApp que o pre-render do Stage 4 ja cravou no e-mail). So depende de `_internal/newsletter-final.html` (Stage 4):
```bash
npx tsx scripts/publish-edition-site-page.ts --edition-dir {EDITION_DIR} --slug-from-d1 --sitemap workers/site/public/sitemap.xml --no-wait-merge; rc=$?
npx tsx scripts/reconcile-site-sitemap.ts
case $rc in 0|2) lvl=info ;; *) lvl=warn ;; esac  # {info se 0/2, warn se 3/4/5}
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level "$lvl" --message "site-page stage5 PR: exit $rc"
(exit $rc)
```
Um Bash so (#14039): o exit que volta e o do `publish-edition-site-page.ts`.
O script grava em `_internal/site-page-published.json` o registro que o Stage 6 le: `prNumber`, `prUrl`, `status` (`open` | `merged` | `none`), `published`, `code`. **Nada aqui espera o merge e nenhum exit para a Etapa 5** (tabela de exits em `orchestrator-stage-6.md` §6b-site) — falha vira warn e segue; o Stage 6 re-roda a publicacao como fallback e TRAVA o fim da Etapa 6 no merge (§6c-site + invariante `site-page-pr-merged`).

### 5b-youtube. Link do video do D1: so leitura (#10659, #12588)

**Desde o #12588 (decisao do editor, 10/11/2026) a Etapa 5 nunca busca nem sobe video.** Quem sobe o horizontal e so o `/diaria-publica` (Parte A, depois do "pode publicar" do #11741), que desde o #12591 segue na mesma sessao para esta Etapa 5. O 2o caminho de upload que vivia aqui (upload automatico do Drive, `awaiting-link`, o hold do marcador de confirmacao pendente) causou o #11297, o #12122 (a 261104 subiu o horizontal antes do "pode publicar", com a capa intermediaria) e o #12287. A falta do link normalmente nao chega ate aqui: o pre-requisito do Passo 0b do `/diaria-5-publicacao` (`check-video-before-publish.ts`, exit 3) para a Etapa 5 antes do dispatch. Este passo e a 2a barreira, mecanica, com a MESMA decisao (`assessVideoBeforePublish`), para o caso de o Passo 0b ter sido pulado.

**Antes do dispatch social (5c-3)**, em TODA execucao da Etapa 5 com escopo `all` (default) ou `social` — nunca em `/diaria-5-publicacao newsletter`. **Consent:** `consent.youtube` em `_internal/05-publish-consent.json` igual a `"auto"` ou ausente (ausente = auto) exige o link; `"manual"` (`--skip youtube`) e `"skipped"` (`none`) dispensam a exigencia e, sem link gravado, registram `consent-off`. Mesma regra de `youtubeUploadEnabled` em `scripts/lib/publish-consent.ts`. Um link ja gravado vai para o D1 mesmo com `--skip youtube` (os publishers nao leem o consent): `--skip youtube` dispensa o pre-requisito, nao apaga o link. Para tirar o video de uma edicao, `set-d1-no-video.ts` (o marcador vence a URL tambem nos posts, `readD1VideoUrlForPosts`).
```bash
npx tsx scripts/stage5-youtube.ts {AAMMDD} --edition-dir {EDITION_DIR}
```
**Um comando so (#10659, 261026: o passo em dois comandos foi pulado sem ninguem notar).** `stage5-youtube.ts` le a pasta da edicao e grava SEMPRE `_internal/05-youtube-step.json` (`outcome`, `d1_link`, `blocking`, `detail`) + o `log-event` do passo. As flags do upload antigo foram removidas (exit 2). A invariante `youtube-step-ran` (§5i) acusa a edicao com consent auto sem esse registro. Rodar SEMPRE. **Exit:** `0` = seguir para o 5c-3; **`3` = PARAR antes do dispatch social**: liberar a trava (`edition-lock.ts release`, como em todo halt deste stage) e `render-halt-banner.ts --stage "5 — Publicacao" --reason "D1 sem o link do video" --action "{detail do JSON}"`; qualquer outro exit != 0 = mesmo halt com o stderr. A newsletter ja virou rascunho no Kit (reversivel, o Schedule e do Stage 6). Precedencia (primeira que casa) e `outcome`:
- `no-video-marked` → `_internal/no-video.json` (#11125, vence a URL): o D1 sai com o hero puro, por decisao do editor.
- `no-video-stale` (exit 3, #12618) → marcada sem video, mas o convite ainda esta em `06-public-images.json` (`d1_play`) ou em `_internal/newsletter-final.html`: rodar o upload em modo newsletter e o re-render que o `detail` traz.
- `already-published` → `_internal/05-video-url.txt` com link do YouTube (lido pelo `parseD1VideoUrlFile`, #11297): o 5c-3 poe o link no D1 de X, Threads e Facebook. Com `video_may_not_open: true` (#12598, nivel warn) o registro do upload diz que o video pode nao abrir no horario do D1 (privado, nao confirmado, agendado depois): so aviso, repetir o `detail` no resumo; o gate da Etapa 6 repete.
- `needs-editor` (exit 3) → o arquivo do link existe mas nao e link do YouTube: corrigir com `link-video-d1.ts {AAMMDD} --save --video-url URL`.
- `consent-off` → `--skip youtube`/`none` sem link gravado.
- `missing-link` (exit 3) → nem link nem marcador nem `--skip youtube`. O `detail` traz as saidas e, com `_internal/05-youtube-pending-approval.json` presente, cita o plano do horizontal a espera do "pode publicar" (#12122, informativo desde o #12588).

Com `.step-5-done.json` ja presente (retry de canal depois da Etapa 5 concluida), `needs-editor`/`missing-link` nao bloqueiam (`blocking: false`, exit 0): a 1a rodada ja decidiu o video. `no-video-stale` bloqueia mesmo assim (exit 3, #12805): o marcador sem video foi aplicado depois da Etapa 5, sem re-render, e o convite do video segue na edicao; rodar o que o `detail` traz antes do retry.

**Resumo** (autoridade sobre o link do D1): uma linha "YouTube:" com o `outcome` e "link no D1: sim" ou "nao" (`d1_link`) com o `detail`. O `log-event` do passo ja sai do `stage5-youtube.ts` (nao logar de novo). O upload, a legenda, o podcast e a tela final sao do `/diaria-publica` Parte A, que os relata; o vertical segue na Parte B dela, depois das Etapas 5 e 6 (#12591).

### 5c-pre. Upload de imagens publicas (#999 fix — pre-requisito do dispatch)

**ANTES** do dispatch paralelo, se LinkedIn ou Facebook automatico foram autorizados em 5b, rodar upload-images-public.ts pra popular o cache `06-public-images.json` com URLs Cloudflare KV (d1/d2/d3 vao pro KV desde #2147):

```bash
npx tsx scripts/upload-images-public.ts --edition-dir {EDITION_DIR}/ --mode social
```

**Carrossel do 4º post defasado é regerado aqui (#10834).** Se o `## um` mudou depois do Stage 3, o proprio upload regera o carrossel (`refreshStaleUseMelhorCarousel` em `gen-carousel-cards.ts`) antes de subir os slides — nao rodar `gen-carousel-cards.ts` a mao. O JSON de saida traz `use_melhor_carousel.status`: `regenerated` → seguir; `skipped`/`failed` → o 4º post vai ser pulado no LinkedIn/Instagram/Facebook — levar o `reason` pra linha "4º post" do resumo abaixo (nunca silencioso). Com `use_melhor_carousel.cause: "font_missing"` (#10879 — Georgia ausente nesta maquina, caso do servidor 300) a linha diz isso com todas as letras e leva o conserto do warning (regerar numa maquina com Georgia + re-subir), nunca so "falhou". Nao e halt: o 4º post e fail-soft; o gate do Stage 4 ja acusa o caso pela invariante `use-melhor-carousel-stale`.

**Fail-loud:** se exit != 0, **halt** Stage 5 com banner:
```bash
npx tsx scripts/render-halt-banner.ts \
  --stage "5 — Publicacao" \
  --reason "upload-images-public.ts falhou: upload de d1/d2/d3 pro Cloudflare KV nao completou" \
  --action "verifique CLOUDFLARE_API_TOKEN + platform.config.json poll.kv_namespace_id + tente novamente, ou pule LinkedIn/FB automatico em 5b"
```

Skip apenas se editor selecionou "manual" em **ambos** LinkedIn e Facebook em 5b.

### 5c-pre-brevo. Brevo diária em background (#14037)

**So se `consent.brevo === "auto"`** (#5772) e o escopo incluir social (`all`/`social`, nunca `/diaria-5-publicacao newsletter`), logo depois do §5c-pre (o Brevo usa o `06-public-images.json` que ele grava) e antes do §5c, gerar o id deste lancamento e lancar o dispatch Brevo com **`run_in_background: true`** no Bash:

```bash
node -e "console.log('brevo-' + new Date().toISOString())"
```

O valor impresso e o `{BREVO_LAUNCH_ID}`, passado igual ao dispatch e ao join do §5g-ter (cada lancamento tem o proprio registro, `_internal/05-brevo-stage5/{launch_id}.json`; o join so le o deste lancamento, e um `done` de rodada anterior da mesma edicao nao conta como sucesso):

```bash
npx tsx scripts/brevo-diaria-stage5-dispatch.ts --edition-dir {EDITION_DIR}/ --launch-id {BREVO_LAUNCH_ID}
```

Ele leva 300 a 450 s (mediana ~408 s nas 6 edicoes desde 13/11) e nao depende de `{edition_url}`; em background ele corre junto com a newsletter, o dispatch social, o X via Buffer e o review do e-mail de teste, e o resultado e juntado no §5g-ter. O script grava `running` (pid + host) e depois `done` (exit code + o mesmo JSON do stdout) no registro do lancamento (`scripts/lib/brevo-stage5-background.ts`), e cada sub-script grava o proprio pid em `{launch_id}.worker.json` (so e "processo morto" quando nem o dispatch nem o worker estao vivos); a notificacao do harness quando ele termina nao precisa de acao, o join le o registro. Se o registro `running` nao puder ser gravado, o dispatch nao inicia (JSON `failed`, step `record`, exit 1). **Outro lancamento ainda ativo, ou o mesmo launch-id com o processo anterior vivo** (`running` ha menos de 30 min E, neste host, dispatch ou worker vivo; o `.worker.json` e apagado ao fim de cada lancamento; host = `lockHostId()`, hostname + namespace de PID): o dispatch recusa iniciar, JSON `{status: "busy", active_launch_id, active_reason, ...}`, **exit 5** — nao lancar outro; usar o `active_launch_id` como `{BREVO_LAUNCH_ID}` no join. **Acima do teto de 30 min o `running` antigo continua barrando ate se provar terminado (#14096):** neste host, dispatch e worker mortos, ou pid vivo rodando outro programa (pid reciclado) liberam; pid vivo ainda rodando o dispatch Brevo barra sempre (sairia um 2º rascunho, porque o `brevo-diaria-published.json` so e gravado no fim); registro de outro host, ou pid vivo com comando ilegivel (fora do Linux), barra ate o editor conferir o processo e o painel Brevo e mandar re-rodar com `--force`. Lock do registro que nao sai = JSON `failed`, step `lock`, exit 1, nada rodou. Nada mais muda: continua criando so o RASCUNHO, com a mesma idempotencia (`brevo-diaria-published.json`) e o mesmo fail-soft. **Concorrencia com o Kit:** o pool "inactive do Kit" do Brevo (#8192) le a API do Kit e tambem GRAVA tags de assinante nela (`envio-brevo`, `frio`/`suprimido`, conforme os passos ligados no config, `brevo-diaria-run.ts` Passos 3c-3e) enquanto o §5c cria o broadcast e manda o teste; as escritas sao em assinantes, nao no broadcast, e o cliente Kit (`scripts/lib/kit-client.ts`) refaz 429 respeitando `Retry-After`; um aviso do pool continua chegando em `warnings` (fail-soft, como antes).

**Join antes de QUALQUER halt depois deste ponto.** Do §5c-pre-brevo em diante, todo halt banner do Stage 5 (falha do Kit, do social, da trava, de invariant) e precedido do join do §5g-ter com o mesmo `{BREVO_LAUNCH_ID}`, e o status do Brevo entra no `--reason` do banner: parar a sessao com o Brevo rodando deixaria o rascunho sem dono e a proxima rodada recusaria lancar (busy). Se o join sair 4 (ainda rodando), repetir dentro do teto; `timeout` entra no banner como mais uma falha.

### 5c. Dispatch newsletter — primeiro, antes do social (#2454)

**Renovar a trava antes do dispatch (#11698):** rodar de novo, standalone, `npx tsx scripts/edition-lock.ts acquire --edition-dir {EDITION_DIR} --stage 5` (renova o heartbeat, TTL 45 min, e acusa outra sessao que tenha assumido a edicao desde o inicio do stage). Tratamento da **Renovacao** (passo 3 de "Trava da edicao + frescor entre hosts"); qualquer exit != 0 = halt sem despachar.

**So dispatchar se o canal foi autorizado em 5b.** Canal manual fica com `status: pending_manual`.

**ORDEM OBRIGATORIA (#2454): newsletter ANTES do social.** `{edition_url}` e gravada em `_internal/05-edition-url.txt` pelo passo da newsletter — `publish-newsletter-kit.ts` grava `https://diar.ia.br/p/{seoSlug(titulo do D1)}` (#7420, a pagina propria do site, publicada por `publish-edition-site-page.ts` no §5b-site; nunca o `public_url` do broadcast Kit; backstop `resolve-edition-url.ts` no 5c-2). Na era Beehiiv ela vinha do slug do draft — por isso a ordem nasceu. O passo 5c-2 (abaixo) reescreve `03-social.md` inteiro substituindo `{edition_url}` — inclusive dentro do `## post_pixel`. **#3646:** o dispatch de Stage 5 (`publish-linkedin.ts`/`publish-facebook.ts`) em si nao consome mais `{edition_url}` pra nada — o main post do LinkedIn nao carrega URL (#595) e o `comment_diaria` que antes precisava dela foi aposentado (#3627). Os consumidores reais de `05-edition-url.txt` sao o `# Curto` (X/Threads, inclusive o `## um` do 4º post, #9568), o `## um` no Facebook (linha com o permalink no lugar do CTA de assinatura) e no Instagram (comentario com o permalink logo depois do `media_publish`, fail-soft, #11724) e o `## post_pixel` de edicoes ANTIGAS (aposentado na #9568; o post pessoal inteiro saiu do Stage 6 na #11398). Disparo em paralelo causava fallback silencioso pra `https://diar.ia.br` (raiz) quando `05-edition-url.txt` ainda nao existia. A partir de #2454, o fluxo e sequencial: rascunho da newsletter → resolve URL → dispatch social.

**Passo 5c-1-kit: Newsletter Kit (#464).**

`scripts/publish-newsletter-kit.ts` cria/atualiza o draft via Kit broadcasts API. O e-mail de teste tem dois caminhos (#10395, avaliação dos 5 caminhos na #10307):

- **Preferido — "Send test email" da UI do Kit (Claude in Chrome disponível, máquina do editor).** Testa o PRÓPRIO broadcast real, ainda rascunho, sem broadcast descartável (que vira `completed` e não se apaga mais). (1) `npx tsx scripts/publish-newsletter-kit.ts {EDITION_DIR}/ --draft-only-for-ui-test` — o estado ganha `test_mode: "ui"` e `ui_test_url` (`https://app.kit.com/campaigns/{broadcast_id}/draft`); (2) capturar o horário ANTES do clique: `node -e "console.log(new Date().toISOString())"` (nunca `date` com `TZ` no Git Bash); (3) no Claude in Chrome, abrir `ui_test_url` → ícone de olho (Preview) → **Send test email** → **Send preview** para o e-mail do editor (`publishing.newsletter.test_email`). **PROIBIDO neste passo (#10410): clicar em Send, Schedule, Continue, Publish ou qualquer botão de envio/agendamento do broadcast.** `ui_test_url` é o broadcast REAL da edição, já com o `subscriber_filter` de produção (base inteira, ou o segmento `kit.diaria_exclusion_segment.segment_id` quando ele está ligado — #10437) e `public: true` — um desses botões manda (ou agenda) a edição pra todo mundo, irreversível. Só os 3 cliques acima (Preview → Send test email → Send preview); se a UI mostrar qualquer outro caminho, tela inesperada ou o botão não for inequivocamente o de teste, parar sem clicar e cair no fallback `--send-test` abaixo; (4) só com o envio confirmado na UI, `npx tsx scripts/publish-newsletter-kit.ts {EDITION_DIR}/ --mark-ui-test-sent --at {ISO do passo 2}` (grava `status: "test_sent"` + `test_sent_at`, a âncora do `--sent-after` do §5f). Antes de gravar, ele RELÊ o broadcast no Kit (`GET /v4/broadcasts/{id}`, só leitura, #10410) e recusa marcar se ele não estiver em rascunho (`status` != `draft`, `send_at` ou `published_at` preenchidos) — **exit 11 = a edição pode ter sido enviada/agendada pela UI: halt banner (`render-halt-banner.ts`, motivo "broadcast Kit {id} saiu do rascunho durante o teste pela UI", ação "conferir no Kit se a edição foi enviada/agendada para a base") e parar o Stage 5, nunca seguir pro §5f nem pro Stage 6**; exit 12 = a releitura falhou (rede/credencial) — conferir na UI do Kit que o broadcast segue em rascunho e re-rodar o `--mark-ui-test-sent` (nada foi gravado). (5) **Sempre que o passo 1 rodou, com ou sem o passo 4 (#10465)** — inclusive se o clique falhou, a UI foi abandonada no meio ou o agente pulou o `--mark-ui-test-sent` — `npx tsx scripts/publish-newsletter-kit.ts {EDITION_DIR}/ --verify-ui-test-draft` (SÓ LEITURA: relê o broadcast real com a mesma checagem do passo 4, sem `--at` e sem gravar nada; resumo JSON no stdout): exit 0 segue (`checked: false` = não se aplica); **exit 11 = mesmo halt banner do passo 4, parar o Stage 5**; vale também depois do fallback `--send-test` (#10538: o `ui_test_url` gravado no passo 1 sobrevive ao fallback e mantém a releitura ligada — é justamente o cenário de "tela inesperada", em que um clique errado pode ter atingido o broadcast real); exit 12 = conferir na UI do Kit que o broadcast segue em rascunho antes de seguir pro §5f. O e-mail chega SEM o prefixo `[teste]` — o `fetch-test-email.ts` acha pela query sem prefixo. Volume 1-2/dia na conta logada do editor: dentro da política de ToS do CLAUDE.md.
- **Fallback — `npx tsx scripts/publish-newsletter-kit.ts {EDITION_DIR}/ --send-test`** (Chrome indisponível, ex.: servidor `300`, ou falha na UI antes do passo 4; re-rodar depois do `--draft-only-for-ui-test` é seguro, mesmo `broadcast_id`). Cria um broadcast descartável na tag `diaria-test-email`, com `[teste]` no assunto — consumidores de `list_broadcasts` o reconhecem por `isKitTestBroadcast()` (`scripts/lib/shared/kit-test-broadcast.ts`).

O script já grava `_internal/newsletter-kit-published.json` (idempotente — reusa o mesmo `broadcast_id` numa 2ª invocação) e `_internal/05-edition-url.txt` (`https://diar.ia.br/p/{slug do título do D1}`, derivado do título do D1 desde #7420 — nunca do `public_url` do broadcast Kit; consumido pelo dispatch social no Passo 5c-3 e pelo `post_pixel` do Stage 6). Exit codes: `1` uso/erro genérico; `7` assunto vazio (`content.title` ausente em `02-reviewed.md`); `8` o HTML Kit ainda menciona a Beehiiv (crédito de plataforma não substituído, #6195) — corrigir o render e re-rodar; `10` o PATCH do draft zerou o `send_at` de um broadcast já agendado e o reagendamento de defesa também falhou (#8208) — **intervenção manual: conferir no Kit o agendamento do broadcast real antes de qualquer outra coisa**; `11`/`12` só nos modos de teste pela UI (ver acima); `13` audiência não confirmada (#10437) — com `kit.diaria_exclusion_segment` ligado, o segmento não foi achado na conta ou a releitura do broadcast não mostrou o filtro do segmento (draft novo é apagado; broadcast já agendado é DESAGENDADO); com ele desligado, o store da Brevo tem contatos `kit-sem-abertura:` movidos. **Bloqueante:** halt banner com o `reason` do stdout — nada foi pra base inteira no lugar, e a saída é conferir o segmento/config, nunca desligar a flag pra destravar.

Se o script sair com código != 0, tratar como falha do dispatch newsletter
— não prosseguir pro
Schedule (Stage 6) sem investigar; **não** existe modo "fix" automático
pra este caminho (ver nota no Passo 5f abaixo) — qualquer problema de
conteúdo precisa ser corrigido em `02-reviewed.md` e o script re-rodado
(idempotente, `updateBroadcast` no mesmo `broadcast_id`). Corrigir `02-reviewed.md`
muda o hash aprovado: numa sessao nova o frescor (#11698) trava — re-rodar a
Etapa 4 (regrava o hash) ou `stage5-freshness.ts --force` com confirmacao do editor.

**Nenhum dos dois caminhos de teste (Send test da UI ou `--send-test`) é o review — eles só ENVIAM o e-mail (#9594, #10395).** O loop do §5f (`review-test-email` com `platform: "kit"`) roda TAMBÉM neste backend, depois do dispatch social, e termina SEMPRE em `npx tsx scripts/record-kit-review.ts` (ver §5f). Na edição 261005 o §5f foi pulado no Kit e nada acusou; desde o #9594 o invariante `stage-5-review-completed` (§5i) dá warning sem `_internal/05-review-kit.json`, e o gate do Stage 6 avisa o editor.

**Passo 5c-2: Guard anti-placeholder (#2454, nao-fatal desde #3277).**

**SO APOS o draft Kit retornar** (passo 5c-1-kit completo), verificar que `05-edition-url.txt` existe. Se o arquivo foi gravado pelo script Kit (§5c-1-kit), apenas rodar o guard de validacao — sem re-escrever o arquivo:

```bash
# #7420: se ausente, gravar agora. deriveEditionUrl(title) = https://diar.ia.br/p/{seoSlug(title)}
# é URL PRÓPRIA (diar.ia.br é nosso desde o cutover #467, não domínio de
# terceiro) — a mesma que publish-newsletter-kit.ts grava no caminho feliz,
# e a mesma que buildWhatsappEditionUrl crava no corpo do e-mail. Este bloco só existe
# como backstop pro caso raro do arquivo não ter sido gravado no passo
# anterior (5c-1-kit).
if [ ! -f {EDITION_DIR}/_internal/05-edition-url.txt ]; then
  npx tsx scripts/resolve-edition-url.ts --edition-dir {EDITION_DIR}/ --title "{titulo_d1}"
fi
```

Prosseguir pro guard anti-placeholder abaixo de qualquer forma (ele já tolera `{edition_url}` sobrevivendo como placeholder — é WARNING não-bloqueante, ver comentário do script).

```bash
# Guard anti-placeholder (write-then-validate, #3223; nao-fatal, #3277): reescreve
# 03-social.md substituindo {edition_url} pela URL real e SO ENTAO valida — se sobrar
# algum placeholder {snake_case} nao-resolvido (que nao seja deferred), AVISA
# (stderr + data/run-log.jsonl nivel warn) mas NAO bloqueia o dispatch.
# Nota: {outros_count} e DEFERRED (resolvido por publish-linkedin no dispatch) — nao rejeitado aqui.
EDITION_URL="$(cat {EDITION_DIR}/_internal/05-edition-url.txt)"
npx tsx scripts/resolve-edition-url.ts --edition-dir {EDITION_DIR}/ --edition-url "${EDITION_URL}" --validate-social
```

Exit code do guard:
- `0` → **sempre** (#3277 — o guard nao bloqueia mais o dispatch). `{edition_url}` resolvido e ja substituido em 03-social.md (o script reescreve o arquivo); prosseguir pro dispatch do social em qualquer caso.
- Se o guard imprimir `AVISO (#3277 guard anti-placeholder — não-fatal)` no stdout/stderr, um placeholder `{snake_case}` diferente de `{edition_url}`/`{outros_count}` sobreviveu a substituicao — **isso NAO bloqueia o dispatch** (prosseguir normalmente pro passo 5c-3). O caso e ambiguo (pode ser bug real do writer/stitch, pode ser prosa legitima citando um exemplo entre chaves) — mencionar o aviso no resumo pro editor (ex: no relatorio da edicao) para revisao humana posterior; o evento tambem fica persistido em `data/run-log.jsonl` (nivel warn, agent `resolve-edition-url`) e pode ser inspecionado depois via `/diaria-log {edicao} warn`.

**Passo 5c-3: Dispatch social — APOS a URL estar resolvida.**

**Precondicao defensiva (#3388) — header de plataforma unico.** Antes de dispatchar, rodar (barato, backstop mesmo se a variante do fluxo mudar e pular o lint do fim do Stage 2):
```bash
npx tsx scripts/lint-social-md.ts --check platform-headers-unicos --md {EDITION_DIR}/03-social.md
```
Exit 1 = `# Social` (#3991 — ou, em edicao legado, `# LinkedIn`/`# Facebook`) aparece mais de 1 vez em `03-social.md` — **halt** Stage 5 (nao dispatchar `publish-linkedin.ts`/`publish-facebook.ts`/`publish-instagram.ts`, que vao falhar com "Destaque nao encontrado" pros 3 destaques):
```bash
npx tsx scripts/render-halt-banner.ts \
  --stage "5 — Publicacao" \
  --reason "03-social.md tem header de plataforma duplicado (# Social, ou # LinkedIn/# Facebook em edicao legado, aparece >1x) — os publishers vao parsear so ate o 2o header e reportar destaque nao encontrado" \
  --action "remova o header duplicado em {EDITION_DIR}/03-social.md (ver linhas no output do lint) e rode novamente"
```
Corrigir `03-social.md` muda o hash aprovado: numa sessao nova, re-rodar a Etapa 4 ou `stage5-freshness.ts --force` com confirmacao do editor (#11698).

**Rodar os 4 publishers sociais concorrentes num so Bash** (so apos o guard acima E o passo 5c-2 retornarem exit 0; #14037):

```bash
npx tsx scripts/publish-social-concurrent.ts --edition-dir {EDITION_DIR}/
```

Rodar com `timeout: 600000` no Bash. **Varias chamadas Bash na mesma mensagem NAO rodam em paralelo** — o harness as executa em serie (medido na 261123: 35 a 52 s do fim do Facebook ao fim do Threads); por isso o paralelismo mora no script, nao na mensagem. O wrapper roda, cada um como processo proprio e ao mesmo tempo (um canal que falha nao derruba os outros), exatamente os comandos 1-4 abaixo, so para os canais com `"auto"` em `_internal/05-publish-consent.json` (canal `manual`/`skipped` sai como `dispatched: false` com o motivo; pedido explicitamente em `--channels` sem consent `auto`, ele entra em `requested_not_dispatched` e o exit sai 1). Nada do publisher muda: idempotencia de resume, store `06-social-published.json` sob o lock de `social-published-store.ts` (#918) e o exit code de cada um. O stderr de cada filho aparece ao vivo com o prefixo `[canal]`; o stdout final e UM JSON `{run_id, results: [{channel, dispatched, pid, exit_code, output, log, output_error?, spawn_error?}], failed_channels, requested_not_dispatched, wall_ms}`. Canal que sai 0 sem JSON final parseavel (`output_error`) conta como falha: o resumo nao teria o que ler. **`results[i].output` e o JSON que o publisher imprimia** (`summary`, `posts`, `use_melhor`, `pages`): ler DALI tudo o que as notas abaixo mandam ler "do JSON de saida". `exit_code` de cada canal preserva o significado do publisher (Instagram/Threads `2` = Worker nao configurado; `0` com env local ausente = skip gracioso). Exit do wrapper: `0` todos os despachados sairam 0; `1` algum canal saiu != 0 ou nao iniciou (`failed_channels`, tratar canal a canal como antes, sem re-rodar os que deram certo — retry de um canal: `--channels {canal}`); `2` consent ausente/ilegivel, argumento invalido, ou lock/progresso indisponivel (#14096: timeout do lock, inclusive `.lock` de outro host chegando pela sync do `data/`, `EACCES`/`ENOSPC`; stdout `{status: "failed", step: "lock", dispatched: false, reason}`), **nada despachado** — halt banner com o stderr (antes, o join do Brevo, ver §5c-pre-brevo); `5` canal desta rodada ainda rodando de uma rodada anterior (pid vivo no progresso deste host, ou progresso `running` de outro host gravado ha menos de 15 min), **nada despachado** — esperar o processo terminar e reler o progresso, nunca re-rodar por cima. **Progresso em disco:** `_internal/05-social-concurrent.json` e regravado quando cada filho inicia e quando termina (`run_id`, `host`, `state: running|done|interrupted`, `running: [{channel, pid}]`, `results` com o mesmo `output` e o `run_id` de cada um, `pending`, `failed_channels`). Retry com `--channels` faz merge: os canais fora da rodada mantem o resultado anterior; canal que a rodada anterior deixou em `running`/`pending` sem resultado (wrapper morto, `interrupted`) aparece como falha pendente (`output_error` com o `run_id` dela), e canal desta rodada que nao rodou por consent nao apaga a falha anterior. A checagem de canal ocupado e o inicio dos filhos rodam sob o lock do progresso, com os pids ja gravados, e o host e o `lockHostId()` (hostname + namespace de PID, o mesmo do Brevo). SIGINT/SIGTERM sao repassados aos filhos pelo PID; o wrapper espera ate 5 s eles sairem, grava `interrupted` e sai 130/143. **Se o Bash voltar sem o JSON final** (wrapper morto por timeout, sessao interrompida): ler `_internal/05-social-concurrent.json` e montar o resumo pelos `results`; canal em `running` com o pid ainda vivo esta rodando (esperar, nao re-rodar: o wrapper recusa com exit 5); canal em `pending`/`running` com o pid morto tem o estado real em `_internal/06-social-published.json` — so re-rodar com `--channels {canal}` os que ficaram sem entry ou com `failed` (o resume pula o que ja foi agendado). Os comandos que ele roda, e o que cada canal faz:

1. `npx tsx scripts/publish-facebook.ts --edition-dir {EDITION_DIR}/ --schedule` (rodado pelo wrapper) — passa `--schedule` para **agendar** (NAO imediato). Usa mesmos horarios do LinkedIn via `compute-social-schedule.ts`. **Multi-pagina (#10458):** publica em cada pagina HABILITADA de `publishing.social.facebook.pages` (hoje so `diaria`; `memelab` desligada). O JSON de saida traz `pages: [{slug, status: "dispatched"|"missing_credentials"|"disabled", missing?, scheduled?, draft?, failed?}]` — ler DALI pro resumo do Stage 5 (nao parsear stderr): toda pagina com `status: "missing_credentials"` vira **WARNING** no resumo, nomeando a pagina e as env vars de `missing` (`⚠️ Facebook[{slug}]: pagina habilitada sem credencial (faltam: {missing})`) — as outras paginas seguem, nao bloqueia o canal; `disabled` nao aparece (pulada sem ruido). Exit 1 so quando NENHUMA pagina habilitada tem credencial.
2. `npx tsx scripts/publish-linkedin.ts --edition-dir {EDITION_DIR}/ --schedule` (rodado pelo wrapper) — Worker queue + Make webhook x 3. Le `_internal/05-edition-url.txt` para substituir `{edition_url}` (ja existe do passo 5c-1). **Documento PDF e o formato padrao do LinkedIn (#12584):** com os 5 slides do destaque no cache (`resolveCarouselImageUrls`), D1/D2/D3 e o 4o post USE MELHOR (`um`, #13847, slides `um_carousel_*`) saem como documento PDF pelo Worker (API direta, `fireLinkedInDocument`), com fallback documento → carrossel de imagens → imagem unica; cada entry de `06-social-published.json` traz `format: document|carousel|single_image` e, no fallback, `document_fallback_reason` (`pdf_failed:*`/`document_rejected:*` abrem alarme ao editor; `carousel_incomplete`/`make_now_route`/`opt_out` nao). Falha ambigua do Worker (5xx/timeout) no documento vira `failed`, sem publicar outro formato por cima (#11106) — conferir a fila antes de re-rodar. Opt-out: `--linkedin-format image`. O `um` tambem vai com chave idempotente fixa (`linkedin-daily:{AAMMDD}:um:main`, #13847): repostar com `--no-skip-existing` cai na mesma entry do Worker, igual aos D1-D3 (#12661) — para um post novo, limpar a entry da fila antes ou usar outra chave.
3. `npx tsx scripts/publish-instagram.ts --edition-dir {EDITION_DIR}/ --schedule` (rodado pelo wrapper) — passa `--schedule` para **agendar** (NAO imediato, #3944 Parte A — antes deste fix o Instagram publicava tudo junto no instante do dispatch). Enfileira no MESMO Worker `diaria-linkedin-cron` do LinkedIn (`channel: "instagram"`, #3817/#3818), que dispara nos mesmos horarios (d1 18:00/d2 12:00/d3 21:00 BRT via `compute-social-schedule.ts`) rodando os 2 passos da Graph API (container → media_publish) no MOMENTO do disparo. **Requer `INSTAGRAM_ACCESS_TOKEN` + `INSTAGRAM_BUSINESS_ACCOUNT_ID` como secrets do Worker** (nao mais consumidos localmente pelo script pra publicar — a Graph API roda dentro do Worker no momento do disparo) e `_internal/06-public-images.json` populado (gerado no 5c-pre). **Carrossel de 5 slides (#6005 Parte B):** quando os 5 slides do destaque estao no cache (`resolveCarouselImageUrls`), o script manda `image_urls` (capa→p1→p2→p3→cta) em vez de `image_url` unico — o Worker ja despacha pro caminho carrossel (`fireInstagramCarousel`, #4153, antes usado so pelo semanal). Qualquer slide faltando cai pro post single-image de sempre, sem bloquear o canal. Dois modos de falha distintos: (a) se `DIARIA_LINKEDIN_CRON_URL`/`DIARIA_LINKEDIN_CRON_TOKEN` (Worker) nao estiverem setados no env local, o script **aborta com exit 2** (`--schedule` nao tem fallback de fire-now — sem Worker nao ha como agendar); (b) se as env vars locais `INSTAGRAM_BUSINESS_ACCOUNT_ID`/`INSTAGRAM_ACCESS_TOKEN` nao estiverem setadas (checadas incondicionalmente pelo script, mesmo em modo `--schedule`), o script **encerra com exit 0** (skip gracioso) — nao bloqueia os outros canais nem mascara violations de consent de LinkedIn/Facebook (#2486).
4. `npx tsx scripts/publish-threads.ts --edition-dir {EDITION_DIR}/ --schedule` (rodado pelo wrapper) — passa `--schedule` para **agendar** (NAO imediato, #3944 Parte B — antes deste fix o Threads publicava na hora do dispatch). Enfileira no MESMO Worker `diaria-linkedin-cron` do LinkedIn/Instagram (`channel: "threads"`, #3944 Parte B), que dispara nos mesmos horarios (d1 18:00/d2 12:00/d3 21:00 BRT via `compute-social-schedule.ts`) rodando os 2 passos da Threads API (container → threads_publish) no MOMENTO do disparo. **Suporta so posts de 1 chunk (≤500 chars)** — chunking agendado (thread multi-post via reply_to_id) nao e implementado no Worker (risco de duplicar posts em retry automatico); textos maiores falham no enqueue com `status: "failed"` e motivo claro, sem abortar os demais destaques — publique esse destaque manualmente sem `--schedule` ou encurte o texto. **Requer `THREADS_ACCESS_TOKEN` + `THREADS_USER_ID` como secrets do Worker** (nao mais consumidos localmente pelo script pra publicar — a Threads API roda dentro do Worker no momento do disparo). Dois modos de falha distintos: (a) se `DIARIA_LINKEDIN_CRON_URL`/`DIARIA_LINKEDIN_CRON_TOKEN` (Worker) nao estiverem setados no env local, o script **aborta com exit 2** (`--schedule` nao tem fallback de fire-now — sem Worker nao ha como agendar); (b) se as env vars locais `THREADS_ACCESS_TOKEN`/`THREADS_USER_ID` nao estiverem setadas (checadas incondicionalmente pelo script, mesmo em modo `--schedule`), o script **encerra com exit 0** (skip gracioso) — nao bloqueia os outros canais nem mascara violations de consent de LinkedIn/Facebook (#2486, mesmo padrao do Instagram).
5. **Brevo diária NAO roda neste passo desde o #14037**: ja foi lancado em background no §5c-pre-brevo (canal Brevo diária, segmento Pending, reativação; NAO depende de `{edition_url}`) e o resultado e juntado no §5g-ter, antes do sentinel. Contrato do canal, lido do JSON do join (inalterado desde o #5772): **Desde #6793 "Faixa A" item 7 (30/08/2026, freio de volume removido): NÃO passa mais `--max-add` a `brevo-diaria-run.ts` — o backfill preenche todos os candidatos elegíveis da rodada, sem teto diário.** `stage5_target_total`/a fórmula antiga (`N = max(0, stage5_target_total - total_atual)`) seguem computados só pra log/observabilidade. Cria **só o RASCUNHO** (Passos 1-7 de `/diaria-brevo-diaria`, SEM Passo 8/agendamento — isso é Stage 6, §6d-brevo). Imprime JSON `{status: "ok"|"already_done"|"skipped"|"failed", ...}` em stdout — **fail-soft: qualquer status ≠ `"ok"`/`"already_done"` é WARNING** (`npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level warn --message "brevo-diaria stage5 dispatch: {status}" --details '{json de saída}'`), nunca aborta os demais canais; `"already_done"` é caminho feliz de resume, logar `info`. **Pool Kit inactive (#8192):** `status: "ok"` com `warnings` não-vazio significa que a campanha saiu mas o pool "inactive do Kit há ≥72h" falhou nesta rodada (Kit fora do ar, MV) — logar `warn` com os `warnings` no `--details`, sem bloquear nada. **`skipped` semanal (#13981):** sem `warnings`, `info`; com `warnings` (`--apply` diário da task 05:30), `warn` e avisos na linha "Brevo diária" do resumo.

Aguardar todos retornarem antes de prosseguir: o wrapper volta quando os 4 canais terminam; o Brevo segue em background ate o join do §5g-ter.

**Lembrete (#5514): qualquer link `diar.ia.br` montado à mão (fora dos scripts automatizados acima, ex: copy de campanha ad-hoc) precisa de `utm_source`+`utm_campaign` — ver o cabeçalho de `scripts/lib/shared/utm-registry.ts` e rodar `npx tsx scripts/check-utm-coverage.ts --text "..."` antes de publicar. Os posts automatizados desta etapa (destaque → artigo original) não são afetados — o link que carrega UTM de marca é o de inscrição/campanha, não o do artigo fonte.**

**Passo 5c-3b: Twitter/X via Buffer MCP (#3994, revisado 260726, revertido em #4103 260727).** A X deixou de ter free tier proprio (pay-per-usage direto, ~$0.20/post com link) — a publicacao passou a ir via **Buffer** (plano Free, $0), alcancavel so de dentro da sessao de agente (MCP `claude_ai_Buffer`), nao de um script Bash puro. Por isso este passo NAO entra no dispatch paralelo acima — e conduzido pelo orchestrator diretamente:

1. `Bash("npx tsx scripts/prep-twitter-posts.ts --edition-dir {EDITION_DIR}/")` — le `publishing.social.twitter` de `platform.config.json` (gate `enabled`) e a secao `# Curto` de `03-social.md` (texto unico compartilhado com Threads, #3992) — **sem fallback**: destaque ausente na secao ou texto >280 chars entra em `skipped`, nunca improvisa texto nem trunca em silencio. Retorna JSON `{enabled, published_path, posts: [{destaque, text, dueAt, imageUrl, altText, images, videoReply}], skipped, skipped_image}` — `dueAt` (#4103) ja vem calculado pelo MESMO `compute-social-schedule.ts` usado por `publish-facebook.ts`/`publish-linkedin.ts`/`publish-instagram.ts`/`publish-threads.ts` (fallback_schedule/timezone unico de `platform.config.json`), nunca recalculado a parte. **`images` (#8056) e a lista preferencial pro dispatch** — ate 4 imagens (`TWITTER_IMAGE_LIMIT`): quando o carrossel de 5 slides do destaque esta completo em `06-public-images.json`, sao a CAPA + os 3 slides de PARAGRAFO, nessa ordem (so o CTA e descartado, #8202 — o #8056 descartava tambem a capa); sem carrossel completo, cai pro fallback de 1 imagem so (hero `d{N}_4x5`/`2x1`). `imageUrl`/`altText` (singular, #4264) continuam preenchidos com a 1a entry de `images`, mantidos so por compatibilidade — usar `images`, nao eles, no passo 2. Quando `images` vem vazio, o motivo entra em `skipped_image` (post continua saindo, so texto — X sem imagem e pior que X nenhum, nunca vira um `skipped` de verdade). Se `enabled: false` ou `posts` vazio, **pular os passos 2-3** (nada a publicar).
2. **Para cada item de `posts`**, chamar `mcp__claude_ai_Buffer__create_post` (#11564, 261029: o conector Buffer atual expoe `create_post`, `edit_post`, `get_post`, `list_posts`, `delete_post`, `list_channels`, `get_channel`, `get_account` — NAO expoe `execute_mutation`/`execute_query`; o schema de `create_post` tipa `assets` como array e aceitou 4 imagens por post na edicao 261029). O `execute_mutation` que o #8056 (260912) mandava usar so vale num conector que ainda o exponha: se o ToolSearch nao o encontrar, ele nao existe nesta sessao. Campos: `channelId` = `publishing.social.twitter.buffer_channel_id` de `platform.config.json`, `text` = o texto extraido, `mode: "customScheduled"`, `dueAt` = `posts[i].dueAt` (ja calculado no passo 1), `schedulingType: "automatic"`. **Quando `posts[i].images` nao esta vazio**, incluir `assets: [...]` com 1 entry `{ image: { url, metadata: { altText } } }` por imagem de `images` (1 a 4 entries, NUNCA só a 1a) — mesma arte que Facebook/Instagram/LinkedIn levam para esse destaque, so que possivelmente varias. Quando `images` esta vazio (ver `skipped_image` do passo 1), omitir `assets` e postar so texto, sem abortar o destaque. **Resposta com o link do video (#12762):** quando `posts[i].videoReply` vem preenchido (so no D1, quando o link do video nao coube no texto nem sem as hashtags, #11402), a MESMA chamada `create_post` do D1 leva `metadata: { twitter: { thread: [ { text: posts[i].text, assets: [...] }, { text: posts[i].videoReply.text } ] } }` — 1o item = o post (mesmas imagens de `assets`, e o `text` de fora igual ao do 1o item, como o schema pede), 2o item = a resposta com o link. Nenhum post separado, nenhum passo depois: o dono da resposta e este passo. `videoReply` nulo/ausente = post simples, sem `thread`. Se `create_post` recusar a thread, repetir o D1 sem `metadata.twitter.thread` (o link nunca derruba o post do D1, #10772) e citar no resumo do Stage 5 a resposta que ficou de fora, com o erro real. **Nao usar `addToQueue`** (decisao do editor #4103 — reverte tentativa anterior; caso real que motivou a reversão: `docs/orchestrator-stage-narrative-history.md#stage-5-buffer-queue-caso-real`). **Nao usar `shareNow`** tambem — o agendamento explicito via `dueAt` e o unico dono do cronograma. Se `create_post` rejeitar o array (`expected array, received string`, a armadilha do #8056) e o conector expuser `execute_mutation`, repetir a MESMA chamada como mutation GraphQL `createPost` por ele; sem `execute_mutation`, ou se ele tambem falhar, NAO repostar so-texto como fallback silencioso — registrar `failed` (passo 3) com o erro real e seguir pros demais destaques.
3. **Apos cada chamada**, gravar o resultado com `Bash("npx tsx scripts/append-twitter-published.ts --published-path {published_path} --destaque {d} --status {published|scheduled|draft|failed} [--url {url}] --buffer-post-id {id} --scheduled-at {dueAt}")` (usar `--reason` em vez de `--url`/`--buffer-post-id`/`--scheduled-at` se a chamada retornar erro) — `{published_path}` vem do output do passo 1, `{dueAt}` e o mesmo valor de `posts[i].dueAt` passado no passo 2. **`--url` so quando o Buffer devolveu a URL real do tweet (#11692):** `create_post` em `customScheduled` devolve so o `id` — omitir `--url` (grava `url: null`, `verify-twitter-posts.ts` preenche com o `externalLink` apos o envio); o script recusa placeholder.

Erro na chamada para um destaque nao aborta os demais — best-effort, mesmo padrao dos outros canais social (#2486).

**Passo 5c-3e: TikTok — carrosseis via Buffer MCP (#14859).** Mesmo molde do X (5c-3b), conduzido pelo orchestrator, fora do dispatch paralelo:

1. `Bash("npx tsx scripts/prep-tiktok-posts.ts --edition-dir {EDITION_DIR}/")` — devolve `{enabled, reason?, channel_id, published_path, posts: [{destaque, text, title, dueAt, images}], skipped, use_melhor, notes?}`. `enabled: false` (`publishing.social.tiktok.enabled=false`, `--skip tiktok` no consent, canal ausente) ou `posts` vazio → pular os passos 2-3 e levar o `reason`/`skipped` ao resumo. O script ja aplica: slides tudo-ou-nada de `06-public-images.json` (faltando slide, o destaque vai para `skipped` com o motivo e entry `skipped` no store, sem fallback de imagem unica; arquivo ausente e arquivo ilegivel tem motivos distintos), legenda do `## dN` de `# Social` sem "link da bio" (#13709), `dueAt` da grade compartilhada, desvio SO do TikTok quando o post cai a menos de 2 h do vertical no TikTok (mesmo canal da Buffer, #10819; as outras redes nao mudam, linha em `notes`), retomada (entry ja `scheduled`/`published`/`draft`/`send_unknown` nao volta; um `skipped` com `already …` e essa retomada, nao pulo) e o teto de fila do plano free: post a mais de 36 h do agora e ADIADO, com entry `skipped` de `reason: "deferred_lead: …"` no store e WARN no run-log; rodar o prep de novo depois do horario que o `reason` traz (`dueAt − 36 h`). `use_melhor` traz o status do 4º post (`ready`/`skip`/`off`) para o resumo do 4º post (5c-3c).
2. **Para cada item de `posts`**, `mcp__claude_ai_Buffer__create_post` com `channelId` = `channel_id`, `text` = `posts[i].text` (sem editar: as quebras de linha ja vem normalizadas), `mode: "customScheduled"`, `dueAt` = `posts[i].dueAt`, `schedulingType: "automatic"`, `assets` = 1 entry `{ image: { url } }` por item de `images`, na ordem, e `metadata: { tiktok: { title: posts[i].title } }`. **Sem `isAiGenerated`** (a Buffer so aceita em video, Fase 0 da #14859). Nunca `shareNow`/`addToQueue`. Recusa EXPLICITA da Buffer (erro na resposta, inclusive fila cheia do plano free) = `failed` com o erro real, sem repostar so-texto. Erro de transporte ou chamada sem resposta (timeout, desconexao do MCP) = `send_unknown`: o post pode existir na Buffer.
3. **Apos cada chamada**, `Bash("npx tsx scripts/append-tiktok-published.ts --published-path {published_path} --destaque {d} --status scheduled --buffer-post-id {id} --scheduled-at {dueAt}")`, ou `--status failed --reason "{erro}"` (recusa explicita), ou `--status send_unknown --reason "{erro de transporte}"` (ambiguo). `send_unknown` NAO e repostado na retomada: antes, conferir com `mcp__claude_ai_Buffer__list_posts` no canal se o post existe e regravar como `scheduled` (com o id achado) ou `failed`. **Nunca `published` pelo `status` da Buffer:** ele fica em `sending` com o post ja no ar; `published` so com `--url` do link publico do POST no TikTok (`externalLink` do `get_post`, regra em `classifyTikTokBufferPost`; link de perfil nao conta).

Erro num destaque nao aborta os demais. Carrossel semanal no TikTok: fora deste passo (pendencia da #14859).

**Passo 5c-3c: 4º post — item USE MELHOR (`## um`, #9568).** Nao e um passo a parte: os MESMOS comandos de 5c-3 (`publish-linkedin.ts`, `publish-facebook.ts`, `publish-instagram.ts`, `publish-threads.ts`), o `prep-twitter-posts.ts` de 5c-3b e o `prep-tiktok-posts.ts` de 5c-3e ja despacham o 4º post depois de D1/D2/D3, quando `publishing.social.use_melhor_time` esta definido (09:00 BRT desde 25/11/2026, decisao do editor ao fim do teste rotativo do #10305; era 07:45). Plano unico em `scripts/lib/use-melhor-dispatch.ts` (`planUseMelhorDispatch`): item selecionado no Stage 2 (`_internal/use-melhor-post.json`) e re-conferido contra o `02-reviewed.md` final; agendado por `computeScheduledAt({ destaque: "um" })` no mesmo slot nas 5 redes; entries gravadas em `06-social-published.json` com `destaque: "um"`.
- **Texto:** `## um` de `# Social` (LinkedIn pagina/Facebook/Instagram, com a linha de CTA de cada canal) e `## um` de `# Curto` (X/Threads). Todo link do projeto (link da edicao, CTA do Facebook) ganha `utm_content=usemelhor` por cima do UTM do canal (`applyUseMelhorUtmToText`).
- **Imagens:** carrossel tipografico de N slides (capa → p1..pN → CTA, `04-um-carousel-*-4x5.jpg`, chaves `um_carousel_{slot}` em `06-public-images.json` — o `upload-images-public.ts --mode social` de 5c-pre ja sobe, mas SO os slots de carimbo do Stage 3 em dia com o texto atual de `## um`). **Carimbo defasado/ausente = nem a capa vale** (a arte pode ser de outro texto/item). Por canal, com carimbo em dia: Instagram/Facebook/Threads mandam o carrossel inteiro quando TODOS os slides subiram; faltando slide → Instagram e Facebook caem pra capa unica, Threads pra so-texto. X leva capa + slides de paragrafo (ate 4, sem o CTA) ou so a capa. TikTok leva o carrossel inteiro ou nada (sem capa unica, sem so-texto: o post de fotos exige imagem). LinkedIn pagina leva so a capa (mesmo formato single-image dos destaques). **Capa ausente/defasada:** pula o 4º post so na LinkedIn pagina e no Instagram; Facebook so pula se faltar TAMBEM o carrossel (com carimbo defasado, pula); Threads e X saem so com texto.
- **Fail-soft (tudo-ou-nada POR REDE):** slot desligado, item ausente/mudou no gate, `02-reviewed.md`/JSON aprovado ilegiveis (re-verificacao impossivel → falha FECHADA), `## um` ausente/vazio na secao do canal, imagem obrigatoria do canal ausente → o 4º post e PULADO naquele canal, sem gravar `failed` e sem tocar D1/D2/D3. Saida degradada (carrossel incompleto/defasado → capa/so-texto) sai com `WARN .../um: 4º post (USE MELHOR) degradado — {motivo}`. Niveis de log: `WARN ... pulado` (stderr + `data/run-log.jsonl`) pra pulo inesperado; linha `info` so no stdout (sem run-log) pra feature desligada (`off`) ou `_internal/use-melhor-post.json` ausente (o gate do Stage 4 ja avisou). Erro de AGENDAMENTO (`schedule_error`) e de dispatch (rede/Worker) gravam `failed`, igual aos destaques.
- **Resumo por canal:** o JSON de saida de `publish-linkedin.ts`/`publish-facebook.ts`/`publish-instagram.ts`/`publish-threads.ts` e os de `prep-twitter-posts.ts` e `prep-tiktok-posts.ts` trazem `use_melhor: { status: "ready"|"skip"|"off", reason? }`. Ler DALI pro resumo abaixo e pro gate do Stage 6 (nao re-derivar). No X, o plano `off`/`skip` aparece so em `use_melhor` (nunca em `skipped`); pulo por texto/limite/schedule aparece em `skipped` E em `use_melhor`.
- **Re-execucao (resume):** entry `um` ja `scheduled`/`draft`/`published` em `06-social-published.json` nao e despachada de novo; `failed` e retentada. `publish-facebook.ts --reschedule` NAO re-alinha o `um` (mantem o agendamento original, linha `SKIP facebook/um (reschedule)`).
- **Worker `linkedin-cron`:** aceita `destaque: "um"` desde este PR (`QUEUE_DESTAQUE_RE`) — o DEPLOY do Worker e manual e precisa ter rodado antes da 1ª edicao com o 4º post ligado; sem ele LinkedIn/Instagram/Threads recebem 400 no enqueue do `um` (vira `failed` naquele canal, D1-D3 intactos).

**Passo 5c-3d: grade fixa de horarios (#10305).** O teste rotativo rodou de 20/10 a 20/11/2026 e foi encerrado em 25/11/2026 (decisao do editor): `publishing.social.rotation.enabled` e `false` e `computeScheduledAt` usa sempre os horarios fixos, iguais nas 5 redes — `use_melhor_time` 09:00 (so quando o 4º post sai; sem ele o dia tem 3 posts) e `fallback_schedule` D2 12:00, D1 18:00, D3 21:00. A ordem do dia e um → D2 → D1 → D3: e a grade decidida, nao bug. Nao ha registro de dia a gravar (`data/social-schedule-rotation.jsonl` fica como historico do teste; os publicadores so gravam com a rotacao ligada). O horario REAL de cada canal continua sendo o `scheduled_at` de `06-social-published.json`: se o Stage 5 rodar tarde, o past-slot guard desloca o post pro espacamento fixo (+15/+25/+35/+45 min), e o desvio do vertical (#12748, `clearedDailyPostTimes`) move o post que cair a menos de 2 h do horario do vertical nas mesmas contas.
- **LinkedIn PESSOAL (vjpixel): não sai mais (#11398, 27/10/2026).** O 4º post (`## um`) vai só para a página diar.ia.br; nem automático nem lembrete manual no Stage 6.

**LinkedIn route — Worker queue + fallback Make (#887):** `publish-linkedin.ts` prefere o Cloudflare Worker `diaria-linkedin-cron` quando `cloudflare_worker_url` + `DIARIA_LINKEDIN_CRON_TOKEN` estao configurados E `scheduled_at` e futuro. Se o Worker falhar todos os retries (503, KV down, deploy quebrado), o script cai automaticamente em `postToMakeWebhook` — Make posta **imediatamente** (ignora `scheduled_at`). Entry resultante traz `status: "draft"` (post live, sem agendamento futuro) + `fallback_used: true` + `fallback_reason` para auditoria.

`publish-linkedin.ts` grava direto em `06-social-published.json` via store atomica (#918).

### 5f. Loop de review do email de teste (apos newsletter retornar)

Antes do loop, renovar a trava (**Renovacao**, #11698): standalone `npx tsx scripts/edition-lock.ts acquire --edition-dir {EDITION_DIR} --stage 5`.

> NOTA: este loop **nao bloqueia social** — `publish-facebook.ts` e `publish-linkedin.ts` ja completaram em 5c. O loop so toca o draft Kit (newsletter).

**Passar `platform: "kit"` pro `review-test-email` (#464)** (Processo Kit da seção "Roteamento por plataforma" do agente). **Tratamento no passo 5 abaixo:** `publish-newsletter-kit.ts` não tem modo `fix` (não há automação de browser pra reaplicar issues via DOM — o conteúdo vem inteiramente de `02-reviewed.md`). Se `kept` não estiver vazio na tentativa 1, **não disparar re-fix automático** — logar warn `"review-test-email (kit) encontrou {N} problemas — sem fix automático neste backend (#464), seguindo pro Schedule"` e sair do loop direto com `review_status: "issues_unfixable"` (sem tentativa 2). O filtro de falso-positivos (4.5) roda igual. **`_internal/newsletter-kit-published.json` não tem os campos `review_completed`/`review_status`/`review_attempts`/`review_final_issues`** (schema `KitNewsletterPublished` não os inclui) — registrar o resultado da revisão via `npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level {info se ok, warn se inconclusive/issues_unfixable} --message "review-test-email (kit): {review_status}" --details '{"attempts":N,"issues":[...]}'` em vez disso e, **OBRIGATORIAMENTE (#9594), gravar o resultado por edição:** `npx tsx scripts/record-kit-review.ts --edition-dir {EDITION_DIR}/ --status {ok|inconclusive|issues_unfixable} --attempts {N} [--reason {mcp_unavailable|not_found_timeout|truncated_fetch|ui_test_not_marked}] [--issues-json '[...]'] --email-file {EDITION_DIR}/_internal/.email-body.tmp` (#10243: confere em TS que o `wrong_value` do erro intencional está no e-mail entregue; `--status ok` com `missing` é recusado — o agente alucinou o texto correto na 261015; grava `_internal/05-review-kit.json`). Vale para TODA saída do loop, inclusive `inconclusive` sem despachar o agente (passo 0) — aí com `--attempts 0` (#9885; o script só aceita 0 com `--status inconclusive`). É desse arquivo que o invariante `stage-5-review-completed` (§5i) e o gate do Stage 6 (§6b) leem — sem ele os dois acusam "review automático NÃO rodou" (o run-log sozinho não bastava: na edição 261005 o loop foi pulado e o gate mostrou "review automático" sem dado). **O `record-kit-review.ts` e o `log-event.ts` vão num Bash so (#14039), nessa ordem, com o exit do `record-kit-review.ts` devolvido no fim** (`record-kit-review.ts ...; rc=$?`, log, `(exit $rc)`): exit != 0 dele e recusa do registro, e nao pode sumir atras do exit 0 do log.

- **Verificacao e correcao — NAO-BLOQUEANTE (#3839, decisao do editor 260721):**
  > O loop tenta **1 verificacao**, sem fix automatico. Se o test email nao confirmar, **loga warning e segue pro Schedule** (Stage 6) em vez de travar a Etapa 5.

  ```typescript
  // #2047 / #2061: declarar UMA vez ANTES do loop — evita re-fetch do mesmo URL
  const linkCheckCache = new Map<string, boolean>();
  ```

  Tentativa unica (`attempt` = 1):

  0. **Pré-buscar o e-mail de teste no top-level (#9000).** **Caminho preferido (#9886) — sem o corpo passar pelo contexto:** `npx tsx scripts/fetch-test-email.ts --edition-dir {EDITION_DIR}/ --platform kit --title "{edition_title}" --sent-after {ISO}` (`{ISO}` = `test_sent_at` de `_internal/newsletter-kit-published.json`, omitir se ausente — sem ele, reexecução no mesmo dia lê o teste anterior, #9901; desde o #10411 o script já usa esse `test_sent_at` como default quando a flag é omitida, e com `test_mode: "ui"` tenta a query sem prefixo primeiro — passar a flag continua valendo e vence o default; gravado tanto pelo `--send-test` quanto pelo `--mark-ui-test-sent --at` do caminho da UI (#10395), cujo `--at` é capturado ANTES do clique — o e-mail da UI chega SEM `[teste]` e é achado pela query sem prefixo; Gmail REST com `data/.credentials.json`, sem MCP; já espera o que falta dos 20s/15s contados do envio (`test_sent_at`/`--sent-after`; sem âncora, os 20s/15s inteiros, #14117), busca com as queries abaixo, grava `_internal/.email-body.tmp` e `_internal/lint-size-{AAMMDD}.json`, devolve só um resumo JSON). Exit 0 → passar `email_file`/`email_subject` do JSON ao agente no passo 1 e pular (a)-(e); exit 3 → `inconclusive` com `reason: "not_found_timeout"` (agente não despachado); exit 5 (#10395: estado com `test_mode: "ui"` sem `test_sent_at` — o `--mark-ui-test-sent` não rodou) → antes de qualquer outra coisa, `npx tsx scripts/publish-newsletter-kit.ts {EDITION_DIR}/ --verify-ui-test-draft` (só leitura, #10465 — o passo 4 do §5c-1-kit foi pulado, então nada releu o broadcast real): **exit 11 → halt banner do §5c-1-kit e parar o Stage 5**; exit 0/12 → `inconclusive` com `reason: "ui_test_not_marked"`, agente não despachado, e o gate do Stage 6 mostra "teste pela UI não registrado: o e-mail pode nunca ter saído"; exit 4 (Gmail REST indisponível) → seguir o caminho MCP abaixo. O conector Gmail pode estar exposto sob prefixo UUID (`mcp__<uuid>__search_threads`), fora da allowlist `tools:` do `review-test-email` — só o top-level enxerga o prefixo real. **Resolver o prefixo de forma determinística (#9823), nunca "de olho":** `ToolSearch` com query `search_threads get_thread list_labels create_label` (max_results 20), colar TODOS os nomes devolvidos em `npx tsx scripts/resolve-mcp-connector.ts --connector gmail --tools "{nomes}"` — exit 0 → usar `tools.search_threads`/`tools.get_thread` do JSON (carregar com `ToolSearch` no `select` impresso); exit 1/3 → é o caso `mcp_unavailable` abaixo. Fazer AQUI: (a) `Bash("sleep 20")`; (b) `search_threads` com a query do agente — `subject:"[teste] {edition_title}" from:news.diar.ia.br newer_than:1d` (fallback sem `[teste] `; com `test_mode: "ui"` a ordem inverte — sem prefixo primeiro — e mensagens com `internalDate` anterior a `test_sent_at` são descartadas, #10395); (c) `get_thread` com `messageFormat: "FULL_CONTENT"`, preferir a parte `text/html`; (d) gravar o corpo em `{edition_dir}/_internal/.email-body.tmp` (Write) e guardar o assunto da thread; (e) rodar JÁ AQUI `npx tsx scripts/lint-test-email-size.ts --size-estimate {sizeEstimate} --email-file {edition_dir}/_internal/.email-body.tmp --out {edition_dir}/_internal/lint-size-{AAMMDD}.json` (+ `--html-bytes` se a parte `text/html` expuser o tamanho) — o alarme `delivered_size_near_clip` (>95 KB, #9823) sai no gate 6 mesmo se o agente não for despachado. Se achar: passar `email_file` (esse path) e `email_subject` ao agente no passo 1. Se nenhuma tool Gmail existir sob qualquer prefixo, ou a busca não achar em 30s: NÃO despachar o agente — tratar como `inconclusive` no passo 3 (`reason: "mcp_unavailable"` se as tools não existem, `"not_found_timeout"` se não achou).
  1. **Verificar email de teste.** Disparar `review-test-email` passando `platform: "kit"`, `test_email`, `edition_title`, `edition_dir`, `attempt`, `email_file` e `email_subject` (do passo 0).
  3. **Se retornar `status: "inconclusive"` (#1212 — fail-closed, causas possíveis distinguidas pelo campo `reason` desde o #8902: `"mcp_unavailable"` = conector Gmail desconectado/exposto sob outro prefixo, tools nunca chamadas; `"not_found_timeout"`/`"truncated_fetch"` = Gmail respondeu mas o email não foi localizado/veio truncado em 30s; `"ui_test_not_marked"` = teste pela UI sem `--mark-ui-test-sent`, #10395)**: logar warn incluindo o `reason` explicitamente — `"test email nao confirmado na tentativa {attempt} (reason: {reason}) — nao bloqueando Stage 5 (#3839). Editor deve verificar visualmente ou usar Schedule direto (workaround conhecido)."` Se `reason === "mcp_unavailable"`, acrescentar ao log `"conector Gmail parece renomeado/desconectado — ver #7279; a checagem automatica ficou OFF, nao e so ausencia de email"` (é o sinal que faltava no achado do #8902: sem isso, "inconclusive" por MCP indisponível e por email-que-não-chegou eram indistinguíveis no log). **Sair do loop imediatamente** (nunca retry). Gravar `review_status: "inconclusive"` e `review_reason: {reason}`. NAO marcar `review_completed: true`. **Fallback determinístico (#8635):** rodar `npx tsx scripts/lint-local-newsletter-html.ts --edition-dir {EDITION_DIR}/ --platform kit` (lints de estrutura/encoding sobre o HTML final LOCAL — nunca bloqueia) e levar os issues ao resumo do gate do Stage 6 rotulados "HTML local, não o e-mail entregue".
  4. Se `issues` estiver vazio E `status: "ok"`: **sair do loop** (caminho feliz — sem mudanca).
  4.5. **Filtrar falso-positivos (#1421, #2013, #2047)**:
     ```typescript
     import { filterAgentIssues } from "scripts/lib/agent-issue-validator.ts";
     const htmlLocal = readFileSync(`{edition_dir}/_internal/newsletter-final.html`, "utf8");
     const { kept, dropped } = await filterAgentIssues(issues, htmlLocal, edition_date, fetch, linkCheckCache);
     for (const d of dropped) logar info `"dropped FP: ${d.issue} — ${d.reason}"`;
     ```
     Se `kept.length === 0` E `dropped.length > 0`: todos eram FPs — **sair do loop** sem fix-mode.
  5. Se `kept` nao estiver vazio: **sem fix automatico** (ver acima) — logar warn e gravar `review_status: "issues_unfixable"`. **Sair do loop** (#3839, decisao editor 260721: o loop nao e gate duro).

- **Gravar resultado da revisao via `record-kit-review.ts` (obrigatorio, ver acima).**
  O resumo para o Stage 6 deve incluir AMBOS `review_final_issues` e `unfixed_issues` (#1212): se `review_final_issues` nao vazio OU `unfixed_issues` nao vazio, listar ambos no bloco de status passado para o gate do Stage 6.
  **Revisao nao concluida NUNCA bloqueia o Stage 5** (#3839) — `review_status` terminal (`"inconclusive"` ou `"issues_unfixable"`) e um resultado valido e esperado, nao um erro do orchestrator. O gate humano do Stage 6 (`orchestrator-stage-6.md`) ja trata ambos os status como warning nao-bloqueante (`⚠ review inconclusivo` / issues listados) — nao precisa de mudanca adicional la.

### 5f-bis. Verify dispatch — confirma destinos reais (#917)

**Roda APENAS se houve dispatch de social.**

```bash
npx tsx scripts/verify-stage-4-dispatch.ts --edition-dir {EDITION_DIR}/
```

O script verifica Facebook via Graph API e LinkedIn via Worker KV. Persiste relatorio em `_internal/06-verify-dispatch.json`.

Exit codes:
- `0` → tudo verificado, prosseguir normal.
- `1` → ao menos 1 post nao confirmado. Logar warn e PROSSEGUIR pro Stage 6 com o relatorio registrado.
- `2` → erro de input. Logar warn, prosseguir sem o bloco.

### 5f-ter. Render social preview HTML (#1545)

```bash
npx tsx scripts/render-social-html.ts \
  --md {EDITION_DIR}/03-social.md \
  --out {EDITION_DIR}/_internal/social-preview.html \
  --images {EDITION_DIR}/06-public-images.json
```

Re-upload pro Worker Cloudflare (#3420 — Worker-hosted, revertido de Claude Artifacts/#3214: CSP do Artifact bloqueava imagem remota, mesmo problema do Stage 4 §4b step 3) — reflete qualquer resolução de URL que só existe pós-dispatch (ex: `{edition_url}`):

```bash
npx tsx scripts/upload-html-public.ts --edition {AAMMDD}-social \
  --html {EDITION_DIR}/_internal/social-preview.html --persist-to {EDITION_DIR}/_internal/05-social-preview.json --field social_preview_url
```

Falha nao bloqueia — logar warn e prosseguir.

### 5g. Fechar poll E IA? (#465, #1044, #1367)

Apos dispatch completo (newsletter + social), registrar a resposta correta no Worker de votacao:

```bash
if ! npx tsx scripts/close-poll.ts --edition {AAMMDD}; then
  npx tsx scripts/render-halt-banner.ts --stage "5 — Publicacao" \
    --reason "close-poll falhou (ADMIN_SECRET ausente, network, ou Worker rejeitou)" \
    --action "rode `npx tsx scripts/close-poll.ts --edition {AAMMDD}` manualmente ate exit 0, depois retome Stage 5h (sentinel)"
  exit 1
fi
```

O script `close-poll.ts` faz **sanity check automatico** apos o POST /admin/correct:
- GET /stats?edition={AAMMDD}
- Confirma `correct_answer` retornado == answer registrado
- Grava marker `_internal/.close-poll-done.json`

### 5g-bis. Smoke test do voto — belt-and-suspenders (#1366, #1803)

> O gate autoritativo de poll e o **§5a-poll-preflight**. Este passo pos-close-poll e redundante no caminho feliz.

```bash
npx tsx scripts/smoke-test-vote.ts --edition {AAMMDD}  # exit 2 (410/403) ou 3 (net) = halt obrigatorio
```

### 5g-ter. Juntar o Brevo diária lançado em background (#14037)

**So se o §5c-pre-brevo lancou o dispatch.** Antes da renovacao da trava e do sentinel do §5h (o Stage 6 agenda a campanha a partir do `brevo-diaria-published.json`, entao ela precisa estar resolvida aqui):

```bash
npx tsx scripts/brevo-diaria-stage5-join.ts --edition-dir {EDITION_DIR}/ --launch-id {BREVO_LAUNCH_ID}
```

Rodar com `timeout: 600000` no Bash (o join espera ate 540 s por chamada, relendo o registro a cada 5 s). O stdout e UM JSON: o mesmo do dispatch (`{status: "ok"|"already_done"|"skipped"|"failed", ...}`, contrato do item 5 do §5c-3) mais `join`. **Teto total: 30 min desde o `started_at` gravado no registro** (`--max-total-minutes`); passou disso com o processo ainda rodando, o join sai `join: "timeout"` (exit 1), entao re-rodar nunca vira loop. Tratamento:
- Exit `0` (`ok`/`already_done`/`skipped`) e exit `1` com `join: "done"` (`status: "failed"`): seguir o item 5 do §5c-3 (log `info`/`warn`, `warnings` do pool Kit) e levar o status a linha "Brevo diária" do resumo.
- Exit `4` (`join: "still_running"`, processo vivo, dentro do teto): rodar o join de novo, com o mesmo `{BREVO_LAUNCH_ID}`. Nao seguir para o §5h com o Brevo rodando.
- Exit `6` (`join: "other_active"`): o registro deste lancamento nao existe e ha exatamente um outro lancamento `running` na edicao (o deste saiu busy). **Nunca e WARNING-e-segue:** trocar o `{BREVO_LAUNCH_ID}` pelo `active_launch_id` do JSON e rodar o join de novo, com o mesmo tratamento desta lista; o sentinel do §5h so e gravado depois que esse join der `done`, `timeout` (halt) ou `process_died`.
- Exit `1` com `join: "timeout"`: **falha do canal Brevo — halt banner** (`npx tsx scripts/render-halt-banner.ts --stage "5 — Publicacao" --reason "Brevo diária em background passou do teto de 30 min: {reason do JSON}" --action "conferir o processo (pid do JSON; matar so por PID, nunca por nome) e o painel Brevo; responda 'retry' para re-rodar o dispatch com um launch-id novo, ou 'seguir' para continuar sem o Brevo"`) e aguardar o editor. Log `warn` com o JSON. No `retry`, o dispatch novo sai `busy` (exit 5) enquanto o pid antigo ainda roda o Brevo (#14096): nao insistir, juntar o `active_launch_id` ou voltar ao editor com o `active_reason`; `--force` so quando o `active_reason` pedir e o editor confirmar que o processo antigo morreu.
- Exit `1` com `join: "process_died"` ou `"invalid"`, e exit `3` (`join: "not_launched"`, registro deste lancamento ausente; outros lancamentos da edicao aparecem so em `other_launches` e nunca contam como resultado deste. Se o dispatch deste lancamento saiu busy (exit 5), juntar o `active_launch_id` em vez deste): WARNING com o `reason` (log `warn`, `--message "brevo-diaria stage5 join: {join}"`, `--details` com o JSON), nunca aborta os demais canais. Antes de qualquer re-execucao do dispatch, conferir no painel Brevo se o rascunho da edicao ja existe (o `reason` diz isso); a re-execucao e idempotente pelo `brevo-diaria-published.json` e leva um launch-id novo.

### 5h. Escrever sentinel de conclusao (#978)

No inicio, renovar a trava (**Renovacao**, #11698): standalone `npx tsx scripts/edition-lock.ts acquire --edition-dir {EDITION_DIR} --stage 5`.

**Sempre** ao fim do Stage 5 — mesmo se publicacao foi manual ou algum canal ficou `pending_manual`:

`--outputs` referencia o artefato que o passo 5c-1-kit escreveu — `assertSentinel` (Stage 6, pré-condição) checa exatamente os paths gravados aqui. **Gate mecânico (#7963):** `pipeline-sentinel.ts write --step 5` recusa (exit 1, SEM `--bypass-reason`) gravar o sentinel se `--outputs` citar o artefato legado `05-published.json`:

```bash
npx tsx scripts/pipeline-sentinel.ts write \
  --edition {AAMMDD} --step 5 \
  --outputs "_internal/newsletter-kit-published.json"
```

**Liberar a trava com tombstone de conclusao (#11698), logo depois do sentinel** (standalone, exit != 0 e log-only): `npx tsx scripts/edition-lock.ts release --edition-dir {EDITION_DIR} --complete-stage 5`. O tombstone fica no lugar da trava ate o `.step-5-done.json` sincronizar nos outros hosts, e o guard do inicio deste stage acusa la uma Etapa 5 ja concluida aqui. **Limite:** a Etapa 6, que segue nesta mesma sessao (#7983), roda sem trava propria.

**Marcar Stage 5 `done` AQUI (#1783).** Este e o mark-done canônico do Stage 5 é o §5i — acontece **antes** do Stage 6. Auto-carimbo de `end` via #1789:

**Capturar custo/tokens reais (#3441) no mesmo Bash (#14039):**

```bash
npx tsx scripts/update-stage-status.ts --edition-dir {EDITION_DIR}/ --stage 5 --status done; rc=$?
npx tsx scripts/capture-stage-usage.ts --edition-dir {EDITION_DIR}/ --stage 5
(exit $rc)
```
O exit que volta e o do `update-stage-status`; o JSON de stdout do `capture-stage-usage.ts` sai na mesma saida.

- Falha do sentinel → logar warn. Nao bloquear.
- Ler o JSON de stdout do `capture-stage-usage.ts` acima: se `"source":"unavailable"`, logar warn (mesmo padrão do sentinel — #5475): `npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 5 --agent orchestrator --level warn --message 'stage_usage_capture_unavailable' --details '{"reason":"<reason do stdout>"}'`. Nao bloquear. **Rodar o `capture-stage-usage.ts --stage 5` acima SEMPRE, inclusive no backend Kit (#9594)** — na edição 261005 ele não rodou e o `stage-usage-captured` acusou no §5i. Backstop: o §6b-7 do Stage 6 re-captura o Stage 5 quando ele ainda está sem custo (mesma sessão, `/diaria-5-publicacao` cobre 5+6).

### 5i. Pos-publicacao invariants (#1007 Fase 1)

Antes de prosseguir pro Stage 6, validar que (a) sentinel `_internal/.step-5-done.json` foi escrito, (b) `_internal/06-social-published.json` tem `posts[]` nao-vazio sem entries `failed`. **SEM `--phase pre-dispatch` aqui (#4516)** — diferente de §5a, este passo roda DEPOIS do dispatch completo, entao o conjunto completo de 16 regras (incluindo `social-published-complete`/`step-5-sentinel-exists`) e o que se quer validar:

```bash
npx tsx scripts/check-invariants.ts --stage 5 --edition-dir {EDITION_DIR}/
```

Exit 1 = logar warn (nao bloquear Stage 6).

---

## Resumo apos Stage 5 (entrada do Stage 6 — MESMA sessao)

Apresentar resumo para o editor saber que dispatch completou e que o gate de agendamento vem a seguir:

```
Publicacao dispatchada — edicao {AAMMDD}
  Site: PR {prUrl} aberto ({status} — merge trava o fim do Stage 6, #10160) (ou "falhou — {reason}, Stage 6 re-roda")
  Newsletter: rascunho criado + test email enviado — review {status}
  LinkedIn: agendado x 3 (+1 do 4º post USE MELHOR, #9568 — `use_melhor` da saida: "ready" → horario da entry um; "skip"/"off" → "4º post pulado — {reason}")
  Facebook: agendado x 3 (+1 do 4º post, idem)
  Instagram: agendado x 3 (+1 carrossel do 4º post) (ou "env vars ausentes — pular" se nao configurado)
  4º post (USE MELHOR): saiu em {canais com use_melhor "ready"}; pulado em {canal}: {reason} (#10834 — uma linha por canal pulado, incluindo X; carrossel nao regerado no 5c-pre entra aqui com o `use_melhor_carousel.reason`. Omitir a linha so com o 4º post "off")
  Threads: agendado x N (ou "env vars ausentes — pular" se nao configurado; destaques >500 chars ficam de fora, ver failed em 06-social-published.json)
  TikTok: carrossel agendado x N via Buffer (#14859; ou "desligado — {reason}"; destaque em `skipped` com o motivo, ex. slide ausente)
  Brevo diária: rascunho criado (campaign_id {N}, addedActual {N} — #6793: sem teto de max-add desde o item 7) — agendamento no Stage 6 (ou "pulado — {motivo}" se status skipped/failed, #5772; + `warnings`, se houver, #13981)

Proximo passo (MESMA sessao) → gate de agendamento
(agendamento newsletter + Brevo diária + auto-reporter)
```

**CONTINUE nesta mesma sessao: leia `orchestrator-stage-6.md` e execute o Stage 6 em seguida (#7983).** Esta e a unica transicao de stage do pipeline diario que encadeia sozinha — o Stage 5 e o Stage 6 foram fundidos numa invocacao so por decisao do editor (11/09/2026). Nao imprima "rode /diaria-6-agendamento" como se fosse o proximo passo do editor: o proximo passo e SEU, agora, e o unico ponto de parada e o gate humano de §6c.

**O que NAO mudou:** o gate de §6c continua onde estava (e um dos dois gates de projeto do CLAUDE.md, criterio 1 — irreversivel pra terceiros); os dois sentinels (`.step-5-done.json` e `.step-6-done.json`) continuam separados, cada um escrito no fim do seu stage; os invariants de Stage 5 e de Stage 6 continuam rodando separados; e a fronteira de contexto pos-gate 4 (#6171, `orchestrator-stage-4-gate.md` §"Fluxo pos-gate") continua intacta — este playbook segue sendo SEMPRE lido a partir de uma sessao nova, nunca como continuacao do Stage 4.

**Se a sessao morrer entre o dispatch e o gate** (ou o editor sair e voltar horas depois — aconteceu em 5 das 18 edicoes medidas antes da fusao): `/diaria-6-agendamento {AAMMDD}` continua existindo exatamente pra isso, como porta de RETOMADA. O sentinel `.step-5-done.json` ja esta escrito, entao ela retoma direto no gate.

**#4990 — se `pending-research-unresolved` apareceu em §5a, incluir SEMPRE esta linha** (nunca omitir por brevidade — é justamente o aviso que faltava no incidente original):

```
⚠️ Pesquisa pendente: {bucket} — "{pedido}" (pedida {timestamp})
   Secao pode ter publicado incompleta/ausente. Ver _internal/pending-research.json.
```
