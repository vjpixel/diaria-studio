---
name: orchestrator-stage-4-gate
description: Continuação de orchestrator-stage-4.md (#14033) — gate humano da Etapa 4 (§4d resumo consolidado e loop sim/editar/ajustar/abortar, §4d.1 ajustar, §4d.1a cascata, §4d.1b troca de destaque, §4e sentinel, fronteira pós-gate). Lido pelo orchestrator principal durante a execução — não é um subagente invocável diretamente.
---

> Continuação de `.claude/agents/orchestrator-stage-4.md` (pré-condição, §4a–§4c), separada no #14033. Não executar diretamente. Ler este arquivo inteiro UMA vez, ao chegar no §4d (em `auto_approve` também: o §4e e a fronteira pós-gate estão aqui). Os placeholders (`{EDITION_DIR}`, `{AAMMDD}`, `auto_approve`) e as seções citadas como §4b/§4c são as do arquivo de pré-gate.
>
> **Durante o loop `ajustar`, consultar primeiro o cartão `context/stage-4-gate-receitas.md`** (comando e flags exatos por tipo de pedido do editor) e voltar a este arquivo só na seção que o cartão cita. Em divergência, este arquivo vence o cartão.
>
> **Casos raros e prosa detalhada (#14929)** — doc editável, fallback comando a comando da re-humanização, troca de destaque passo a passo, re-revisão de crop, histórico — vivem em `context/orchestrator-stage-4-fallback.md`. Ler só a seção citada por um ponteiro `→ fallback §...` quando aquele caso acontecer.

---
### 4d. Gate humano (#1694)

**#6444 — consumir decisão já tomada via painel do Studio (`/revisao`) antes de montar o resumo.** Desde #6447 o painel cobre a revisão item-a-item (destaques, títulos, lints, preview, fact-check) com botão "Aprovar gate". Checar antes de montar o resumo:
```bash
npx tsx scripts/lib/stage4-decision.ts --edition-dir {EDITION_DIR} --read --content-files "02-reviewed.md,03-social.md"
```
Parsear `{usable, reason?, decision}` do stdout. `usable: true` (os dois arquivos com o mesmo sha256 que o painel mostrou no clique, #14134, sem mudança depois de `decided_at`) = resposta `sim` já dada: pular o resumo completo e o loop `sim/editar/ajustar/abortar`, logar `npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 4 --agent orchestrator --level info --message "gate revisao response: sim (via painel Studio, decided_at={decided_at})"`, apresentar só o `clarice_unavailable_block` do JSON, se vier (#15163, warn já logado), e `✅ Gate aprovado via painel do Studio (/revisao) em {decided_at} — seguindo para Publicação (Etapa 5).` e ir direto pro teardown do branch `sim` + §4e. `reason: "absent"` = fluxo normal. `reason: "stale"` = **nunca consumir**: warn `gate_painel_decision_stale` e fluxo normal. Falha do comando = `usable: false` (fail-soft, nunca bloquear o gate).

**GATE HUMANO — RESUMO CONSOLIDADO (#1694):**

**Sessão aberta no gate pelo pré-gate headless (#14034):** os blocos que o §4c produz (`{violations_block}`, `{fact_check_block}`, `{social_critic_block}`, `{box_click_report_block}`, `{late_refresh_block}`, `{newsletter_consensus_block}`, `{newsletter_intake_block}`, veredictos e títulos dos destaques, hooks sociais) vêm das seções de `{EDITION_DIR}/_internal/04-pregate-summary.md` na 1ª apresentação. Os blocos marcados abaixo como "rodado a cada apresentação" seguem sendo rodados aqui. Remetentes novos (`pending_senders`) listados no resumo: fazer aqui a pergunta em lote de `context/newsletter-intake-gate.md`.

**Ler `{whatsapp_url}`/`{meta_description_suggestion}` do disco antes de montar o resumo (#5414)** — não confiar em variável de sessão, um corte de contexto entre §4c e aqui não pode fazer esses dois valores desaparecerem do gate:
```bash
npx tsx scripts/lib/stage4-capture-state.ts --edition-dir {EDITION_DIR} --read
```
Extrair `whatsappUrl` e `metaDescriptionSuggestion` do JSON retornado. Se `whatsappUrl` vier `null` (nunca computado — §4c.1b não rodou), mostrar `⚠️ URL do WhatsApp indisponível`. Se `metaDescriptionSuggestion` vier `null`, mostrar `⚠️ sugestão indisponível` (mesmo texto que já vale pra string vazia — os dois casos renderizam igual no gate, só a causa muda).

**Garantir os dois previews vivos + os dois Artifacts antes de CADA apresentação do gate (#9678) — fail-soft, nunca bloqueia.** Re-servir sob demanda é idempotente: `--ensure` reusa o servidor persistido se o PID está vivo E a URL responde, senão sobe outro desanexado e regrava URL/PID no mesmo JSON. Rodar em foreground, os dois (a 1ª apresentação, cada re-apresentação após `ajustar`, e também sempre que o editor disser que um link `127.0.0.1` não abre):
```bash
npx tsx scripts/serve-preview.ts --ensure --file {EDITION_DIR}/_internal/newsletter-final-embedded.html --port 0 --watch --edition {AAMMDD} --persist-to {EDITION_DIR}/_internal/04-newsletter-url.json --field newsletter_url
npx tsx scripts/serve-preview.ts --ensure --file {EDITION_DIR}/_internal/social-preview-embedded.html --port 0 --watch --edition {AAMMDD} --persist-to {EDITION_DIR}/_internal/05-social-preview.json --field social_preview_url
```
Re-ler `newsletter_url`/`social_preview_url` desses JSONs (a URL muda quando houve re-serve). Em seguida conferir `newsletter_artifact_url` (`04-newsletter-url.json`) e `social_artifact_url` (`05-social-preview.json`): qualquer um ausente/vazio → publicar AGORA o Artifact faltante (§4b step 2b/3, mesmo `title`, com o `file_path` resolvido pelo realpath de lá, #15018) antes de apresentar — o gate sai com os dois Artifacts, nunca com um só. Falha da tool `Artifact` continua warning-only.

**Doc editável durante o gate (#9964, export único desde #10078) — só se `_internal/04-docs-gate.json` tem `doc_url`** (sem doc, o default desde #14116, pular). A cada apresentação, sem conector e sem export, rodar `npx tsx scripts/stage4-docs-sync.ts status --edition-dir {EDITION_DIR}` e montar a linha do doc. `puxar doc`, `atualizar doc`, exits do `apply` (0 puxou, 1 conflito, 2/3 falha) e conflitos doc × repositório: → fallback §4d Doc editável. Nunca resolver conflito sozinho. Exit 2/3 de `puxar doc` → warn `docs_gate_sync_falhou` e linha `⚠️ Doc: sync falhou — edições do doc NÃO foram puxadas` no gate.

**Marcador de apresentação do gate (#7982, minutos de toque) — fail-soft, nunca bloqueia.** Logo antes de CADA apresentação do resumo (a 1ª e cada re-apresentação após `ajustar`), rodar `npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 4 --agent orchestrator --level info --message "gate revisao: apresentado"`. Junto com o `gate revisao response: ...` abaixo, é o que `scripts/derive-touch-minutes.ts` usa pra derivar minutos de edição/sign-off por edição. Erro do comando = ignorar e seguir.

**Blocos de newsletter (#14917), antes de CADA apresentação:** gravar o resumo montado em `_internal/04-gate-presentation.md` e rodar `npx tsx scripts/lib/stage4-newsletter-blocks.ts check --edition-dir {EDITION_DIR}`. Exit 1: colar os blocos do `render` e repetir. Ver `context/newsletter-intake-gate.md`. **Banner da Clarice (#15133):** com ela pendente, o `render` traz `{clarice_unavailable_block}` (literal, no topo); sem ele o `check` sai 1. Loga `warn` `gate_clarice_unavailable`. Não bloqueia.

**Marcador de `gate_at` (#8866) — fail-soft, nunca bloqueia.** Junto com o marcador acima, gravar/atualizar `gate_at` do Stage 4 (usado por `pipeline_ms` — tempo do pipeline até o gate, excluindo a espera pela resposta do editor):
```bash
npx tsx scripts/update-stage-status.ts --edition-dir {EDITION_DIR}/ --stage 4 --status running --gate-at "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
```
Chamada idempotente — a 1ª apresentação vence (`update-stage-status.ts` nunca sobrescreve um `gate_at` já gravado), então repetir a cada re-apresentação após `ajustar` não estica a métrica com tempo de iteração do editor. Erro do comando = ignorar e seguir.

Apresentar ao editor numa visualização limpa:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📋 REVISÃO EDITORIAL — Edição {AAMMDD}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

{clarice_unavailable_block}

{generic_study_questions_block}

{editorial_domain_questions_block}
{newsletter_consensus_block}
{newsletter_intake_block}
📰 Newsletter HTML:   {newsletter_url}   | 🎨 Artifact: {newsletter_artifact_url}
📱 Social preview:   {social_url}   | 🎨 Artifact: {social_artifact_url}
📝 Doc editável: {doc_url} — edições entram no sim
📲 WhatsApp (dentro do D1): {whatsapp_url}
   ⚠️ URL prevista — só é garantida se o slug do post na Beehiiv bater com
   isso no Stage 6 (o post ainda não existe agora). Ver #4570.

🔎 Meta description sugerida (D1, #5101): "{meta_description_suggestion}"
   Cole no campo de SEO description da Beehiiv SE ele existir separado do
   preview text (não confirmado — ver docs/seo-notes.md). O preview text
   atual (preheader do e-mail) segue sobre D2/D3 — trocá-lo é decisão sua.

✍️ Nota do dia: {editor_note_line}

━━━ DESTAQUES ━━━━━━━━━━━━━━━━━━━━━━

D1  "{título_d1}"  [{verify_verdict_d1}]
    {url_d1}

D2  "{título_d2}"  [{verify_verdict_d2}]
    {url_d2}

D3  "{título_d3}"  [{verify_verdict_d3}]
    {url_d3}

━━━ SOCIAL (6 posts) ━━━━━━━━━━━━━━━━

LinkedIn  D1  "{hook_d1_linkedin}"
LinkedIn  D2  "{hook_d2_linkedin}"
LinkedIn  D3  "{hook_d3_linkedin}"
Facebook  D1  "{hook_d1_facebook}"
Facebook  D2  "{hook_d2_facebook}"
Facebook  D3  "{hook_d3_facebook}"
{use_melhor_post_block}

━━━ IMAGENS ━━━━━━━━━━━━━━━━━━━━━━━━

✓ D1 cover 2:1    04-d1-2x1.jpg ({size_kb} KB)   {d1_video_invite_line}
✓ D2 hero 2:1     04-d2-2x1.jpg ({size_kb} KB)
✓ D3 hero 2:1     04-d3-2x1.jpg ({size_kb} KB)
✓ D{N} card 4:5   04-d{N}-4x5.jpg ({size_kb} KB)
✓ É IA? A         01-eia-A.jpg
✓ É IA? B         01-eia-B.jpg

━━━ LINTS ━━━━━━━━━━━━━━━━━━━━━━━━━━

{violations_block ou "✅ Nenhuma violação detectada"}

{fact_check_block}

{social_critic_block}

━━━ BOXES DE DIVULGAÇÃO ━━━━━━━━━━━━

{box_click_report_block}

━━━ SAIU DEPOIS DA PESQUISA ━━━━━━━━━

{late_refresh_block}
{youtube_titles_block}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Aprovar e prosseguir para Publicação (Etapa 5)?{generic_study_reminder_line}

  sim     → segue para o vídeo e a publicação (/diaria-video-roteiro, /diaria-video-montagem, /diaria-publica)
  editar  → halt; editor edita localmente (ou via Studio) → responde "sim" quando pronto
  ajustar → editor dita a mudança no chat (inclui "sem vídeo", #12946); orchestrator aplica e re-apresenta o resumo
  abortar → encerra sem publicar (sentinel não escrito)
  doc     → cria o doc editável e re-apresenta (#14116)
  Qualquer outra resposta → repetir prompt (fail-closed)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

Regras de apresentação:
- `{verify_verdict}` = `✅ acessível` / `⚠️ inacessível` / `⏱ timeout`. `{d1_video_invite_line}` (#12946) = stdout de `npx tsx scripts/d1-video-invite-status.ts --edition-dir {EDITION_DIR}`, rodado a cada apresentação (o D1 pode ter sido trocado num `ajustar`): diz se o D1 sai com o convite "Clique para assistir meus comentários" (`04-d1-2x1-play.jpg`) e, com o convite ligado, oferece "sem vídeo". Resposta `sem vídeo` (ou "não vai ter vídeo hoje"): rodar, na ordem, os `no_video_steps` de `npx tsx scripts/d1-video-invite-status.ts --edition-dir {EDITION_DIR} --json` — `set-d1-no-video.ts`, upload em modo newsletter e o re-render de §4b steps 1-3 com re-publicação do Artifact — e re-apresentar o resumo; não é aprovação do gate. Erro do comando = omitir a linha e seguir.
- `{editor_note_line}` (#15721) = `set-editor-note.ts --show`; sem nota, 2 ou 3 perguntas tiradas dos destaques. `nota: ...` grava, não aprova. Nunca inventar nem segurar o gate: → fallback §4d nota do dia.
- `{violations_block}` = uma linha por violation com ❌ (crítico) ou ⚠️ (warning) + mensagem.
- `{fact_check_block}` = saída do `formatGateSummary` de `scripts/run-fact-checker.ts --input-json` (§4c.6). Se fact-checker falhou ou `fact-check.json` não existe: `⚠️ Fact-check indisponível — verificar manualmente antes de publicar.` **Nunca bloquear o gate por ausência/indisponibilidade do fact-check** (exit 1) — decisão final é sempre do editor. **Exceção (#4361):** claims `NOT_FOUND_IN_SOURCE` não-superlativos SÃO gate-blocking (exit 2 de `--check-blocking`, ver §4c.6) — o gate não deve nem ser montado enquanto esses claims não forem resolvidos (ver ação em §4c.6). Exit 1 DEFASADO: §4c.6.
- `{use_melhor_post_block}` (#9568) = stdout de `npx tsx scripts/select-use-melhor-post.ts --edition-dir {EDITION_DIR}/ --status`, a cada apresentação. `use_melhor_time` `null` → `4º post desligado (use_melhor_time não definido)`, sem ação; linhas `⚠️` são aviso visível. **Exceção #12898: item escolhido fora do USE MELHOR final ou reescrita pendente bloqueiam o gate** (invariante `use-melhor-post-item-rendered`, inclusive com `--no-gates`): `refresh-use-melhor-post.ts --edition-dir {EDITION_DIR}/` (#10469) e os passos que ele lista, até o `--done` (→ fallback §4d use_melhor_post_block). Erro do comando = omitir a linha.
- `{social_critic_block}` = stdout de `scripts/run-social-critic.ts --input-json` (§4c.6d) — só presente quando `social_critic_pass.enabled === true`; string vazia (linha omitida) quando desabilitado (exit 2) ou indisponível. Nunca bloqueia o gate.
- `{box_click_report_block}` = stdout de `scripts/box-click-report.ts` (§4c.7) — nunca bloqueia o gate (ver tratamento de exit code em §4c.7).
- Títulos dos posts sociais: primeira linha não-vazia de cada post no `03-social.md` (o "hook").
- Se pré-render falhou em algum passo (newsletter HTML, social HTML), indicar `⚠️ preview indisponível` com motivo. `{newsletter_artifact_url}`/`{social_artifact_url}` (#6003) = URL da tool `Artifact` (§4b step 2b/3, re-publicada a cada re-render/`ajustar`), lida de `04-newsletter-url.json`/`05-social-preview.json` — aditivo ao preview local, pra revisão fora do terminal e fallback quando o loopback cai, nunca bloqueia. Os dois são publicados sempre (#9678, ver "Garantir os dois previews vivos" acima); se a tool `Artifact` falhou, mostrar `⚠️ Artifact indisponível` no lugar da URL — nunca omitir o campo em silêncio.
- `{doc_url}` (#9964): sem doc (default, #14116) → a linha vira `📝 Doc editável: responda doc para criar`; `doc` = §4b step 3b. Com doc, os avisos da linha (`files_changed_since_doc`, `pending_conflict`, `sync_disabled`, indisponível): → fallback §4d Doc editável. Nunca omitir a linha em silêncio.
- `{whatsapp_url}` (#4570) e `{meta_description_suggestion}` (#5101) = `whatsappUrl`/`metaDescriptionSuggestion` de `stage4-capture-state.json` (§4c.1b/§4c.1c). Informativos, nunca bloqueiam; sugestão vazia → `⚠️ sugestão indisponível`.
- `{generic_study_questions_block}` (#9673) = stdout de `npx tsx scripts/generic-study-gate-feedback.ts --edition-dir {EDITION_DIR} --questions`, a cada apresentação: uma pergunta EXPLÍCITA por item 🔎, no TOPO (`N. Concorda que "<título>" sairia do destaque? responda "N sim" ou "N não"`); `{generic_study_reminder_line}` = ` ❓ Responda também as perguntas do topo no formato "N sim"/"N não" — o sim do gate não conta.`. Stdout vazio → omitir as duas. **Só conta como resposta 🔎 um sim/não ligado a um índice ou item; o `sim`/`editar`/`ajustar`/`abortar` do gate NUNCA vira `--answers`.** Gravar assim que a resposta chega: `npx tsx scripts/generic-study-gate-feedback.ts --edition-dir {EDITION_DIR} --record --answers "N=sim"` (ou `N=nao`). Silêncio = `nao_lido`; não inferir resposta de manter/tirar o item, não perguntar de novo nem segurar o gate.
- `{editorial_domain_questions_block}` (#9787) = stdout de `npx tsx scripts/editorial-domain-cuts.ts --questions --edition {AAMMDD}`, a cada apresentação; vazio → omitir; nunca bloqueia. **Só conta como resposta** `dominio=retirar`/`dominio=manter` explícito; silêncio = não decidido. Gravar assim que chega: `npx tsx scripts/editorial-domain-cuts.ts --record --edition {AAMMDD} --answers "dominio=retirar,outro=manter" --open-apply-issue`. **Nunca** rodar `--apply-to-code` no checkout compartilhado durante a edição (→ fallback §4d perguntas do topo).

Logar a resposta:
```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 4 --agent orchestrator --level info \
  --message "gate revisao response: {sim|editar|ajustar|abortar}"
```

**"sim" com doc editável (#9964):** se `_internal/04-docs-gate.json` tem `doc_url` e o `status` diz `sync_enabled` (vale também para a aprovação via painel do Studio, #6444), o último `apply` roda ANTES do teardown e do sentinel §4e: → fallback §4d "sim" com doc editável (atalho `read` → `apply --no-edits --final`; senão export + `apply --final`). Exit 1 (conflito), exit 2/3 e conector indisponível BLOQUEIAM a aprovação até o editor resolver ou escolher `aprovar sem as edições do doc`.

**Teardown dos preview servers locais (#3546) e das abas do Chrome (#3700) — rodar em QUALQUER branch TERMINAL do gate (`sim`, `editar`, `abortar`); NUNCA em `ajustar`** (que já encerra→re-serve a cada re-render nos passos de §4d.1, mantendo o gate vivo com um preview atual):

Em modo `local`, fechar as abas ANTES de matar os processos. Causa raiz da #3700: `--stop-pid` só derruba o processo do servidor — nunca a aba do Chrome que `navigate` abriu em §4b. Sem fechar a aba, ela sobrevive apontando pro loopback morto e o "Continuar de onde parei" do Chrome a reabre a cada restart. Passos (best-effort, nunca bloqueante):
1. `mcp__claude-in-chrome__tabs_context_mcp` — listar as abas do grupo MCP atual.
2. Para cada aba cujo `tabId` bata com `newsletter_url_tab_id` (`04-newsletter-url.json`) ou `social_preview_url_tab_id` (`05-social-preview.json`), OU cuja URL aponte pra `127.0.0.1` **excluindo explicitamente a porta `4174` (porta fixa default do Studio, `scripts/studio-ui/server.ts` — excluir sempre, mesmo sem Studio rodando nesta sessão; nunca varrer `127.0.0.1` sem esse filtro, #3727)** (fallback — pega aba de um re-serve anterior sem `tabId` persistido, ex: fluxo `ajustar` de §4d.1; os preview servers do próprio pipeline usam porta efêmera OS-assigned via `serve-preview.ts --port 0`, nunca `4174`, então a exclusão nunca esconde uma aba de preview legítima): (a) **página-cortina** — `mcp__claude-in-chrome__navigate` com `url: "about:blank"` nesse `tabId`, garante que o session restore não reabra o loopback morto mesmo se o close falhar; (b) `mcp__claude-in-chrome__tabs_close_mcp` nesse `tabId`.
3. Nenhuma aba encontrada, ou MCP indisponível/aba já fechada pelo editor: pular sem erro. Em `cloud`: pular inteiramente (nenhuma aba foi aberta em §4b).

   **Exceção consciente ao #738 (#3732):** só neste teardown pós-gate, `claude-in-chrome` indisponível não renderiza halt banner nem aguarda resposta: o gate já foi respondido (→ fallback §4d teardown). Não citar como precedente fora daqui.

```bash
NEWS_PID=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('{EDITION_DIR}/_internal/04-newsletter-url.json','utf8')).newsletter_url_pid||'')}catch(e){}")
[ -n "$NEWS_PID" ] && npx tsx scripts/serve-preview.ts --stop-pid "$NEWS_PID"
SOCIAL_PID=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('{EDITION_DIR}/_internal/05-social-preview.json','utf8')).social_preview_url_pid||'')}catch(e){}")
[ -n "$SOCIAL_PID" ] && npx tsx scripts/serve-preview.ts --stop-pid "$SOCIAL_PID"
```
Best-effort: `--stop-pid` com PID morto não é fatal; nunca bloquear o encerramento por isso nem pelo fechamento de aba (passos 1-3). **Artifacts (#6003) não fazem parte deste teardown**: sobrevivem à sessão.

**"editar":** rodar o teardown acima, depois `update-stage-status --stage 4 --status pending`, liberar a trava (`edition-lock.ts release`, #10326) + halt banner. NÃO escrever sentinel. Editor edita localmente (ou via Studio) e re-roda quando pronto (um novo preview local é servido do zero na próxima passada por §4b). Adequado para revisões longas ou fora do terminal.

**"ajustar":** ver §4d.1 abaixo — edição inline no chat, orchestrator aplica e volta ao gate. Adequado para tweaks rápidos. **Não** rodar o teardown aqui.

**"abortar":** rodar o teardown acima, logar warn `"gate_revisao_abortado"`, liberar a trava (`edition-lock.ts release`, #10326), encerrar sem sentinel.

### 4d.1 — Edição inline ("ajustar") (#1694)

O editor dita a mudança em linguagem natural (ex: "muda o título do D2 para X", "tira o link do D3", "troca lança por apresenta no corpo do D1").

**Fast path para ajuste de TEXTO simples (#8123 Fatia 2).** Pedido de palavra, frase, título, link ou remoção de item (nunca troca/reordenação de destaque, nunca mudança de código/config — esses caem no fluxo completo abaixo, passos 3/4): aplicar a `Edit` cirúrgica do passo 2 **primeiro**, sem reler esta seção do zero nem rodar nenhum check antes. Responder ao editor só **"aplicado" + o trecho alterado (antes→depois)** — não o resumo consolidado de §4d, que só volta a pedido explícito ou na re-apresentação do gate após a aprovação. Meta: ≤2 chamadas de ferramenta entre o pedido e o preview atualizado (hoje 11-27). Os passos 2 (xml check), 3/4 (cascata de título/reorder, quando aplicável), 5 (log) e 6 (re-humanização + lints) continuam **obrigatórios e sem exceção** — só deixam de bloquear a resposta imediata, rodando logo em seguida, não antes dela (ver mecanismo de background/coalescing abaixo). Um achado bloqueante nesses passos tardios (xml artifact, tic-lint, fact-check) nunca invalida o "aplicado" ou o preview já mostrado — só impede aceitar `sim` no gate até resolvido (passo 7 exige os passos 2-6 já verdes antes de re-apresentar).
**Checagens determinísticas em background + coalescing (#8123 Fatia 3).** `scripts/stage4-post-edit-checks.ts` roda numa invocação os checks read-only dos passos 2/4/6.7/6.8 (xml, tic-lints, `post_pixel-matches-d1`, `check-invariants --stage 4`, `validate-lancamentos`, `validate-domain-diversity`, selo do humanizador) como varredura PARALELA e REDUNDANTE: **as chamadas síncronas dos passos 2/4/6.7 continuam rodando**. Dispatch logo após o passo 2 e qualquer escrita de cascata: `Bash("npx tsx scripts/stage4-post-edit-checks.ts --edition-dir {EDITION_DIR}/", run_in_background: true)`, só se `npx tsx scripts/stage4-post-edit-checks.ts --edition-dir {EDITION_DIR}/ --check-lock` sair exit 0. Coalescing: relançar só se o `inputs_hash` do relatório divergir do atual. Achado → `{violations_block}` (`gate_blocking: true` → ❌). **No `sim`, confirmar relatório com `inputs_hash` == hash atual; se não bater, rodar de novo e esperar (síncrono); `gate_blocking: true` pendente = não aceitar `sim`.** Detalhe: → fallback §4d.1 background.
**Instrumentação de timing por ajuste (#8123 Fatia 5).** Capturar `{requested_at}` ao receber o pedido, `{edited_at}` após a `Edit` do passo 2, `{preview_served_at}` quando o preview reflete a mudança, e contar `{tool_calls}`; o passo 5 loga com `log-stage4-adjust-timing.ts` (→ fallback §4d.1 timing).

**Cascatas com preview progressivo (#8123 Fatia 4).** Troca de título, mudança de quem ocupa o D1 e reordenação que muda o D1 disparam uma cascata (imagem + carrossel + social do destaque): o TEXTO é servido primeiro e a cascata roda depois, em background, com `scripts/stage4-cascade-status.ts` — **§4d.1a**. Adicionar/remover item de destaque é edição de TEXTO pura (fast path, sem cascata).

**Pesquisa nova (passo 0) é síncrona:** o `discovery-searcher` é `Agent` e bloqueia o turno até voltar (por quê: `docs/orchestrator-stage-narrative-history.md#stage-4-pesquisa-nova-sincrona`).

**Pedido de dedup da edição (#15127):** rodar os DOIS (#15691), nunca busca à mão. (1) `npx tsx scripts/check-invariants.ts --preset dedup --edition-dir {EDITION_DIR}/`: exit 1 = achado (`violations[]`, todas warning; #15209), 2 = falha do comando. O preset só cobre os casos das heurísticas conhecidas; exit 0 não é "nada". (2) Passada de leitura, obrigatória antes de dizer ao editor que não há repetição: `npx tsx scripts/dedup-candidate-pairs.ts --edition-dir {EDITION_DIR}/` lista os pares candidatos (cada item × últimas 5 edições e × a própria edição, EN e PT); ler cada par por assunto e julgar, o script não decide. Achados ao editor; corte no passo 2 (pool) / passo 4 (destaque D1-D3).

**Mudar a DATA da edição (produzida com o AAMMDD errado): `npx tsx scripts/redate-edition.ts --from {antiga} --to {nova}` (#15129), nunca renomear a pasta à mão.** Sem `--apply` só imprime o plano; com ele limpa o gabarito do É IA? da data antiga no KV, troca a data nos arquivos e renomeia a pasta. `--apply` exige `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` (ou `--skip-kv`, limpando o KV depois). Exit 3 = há voto na data antiga, nada aplicado: decidir sobre os votos com o editor e rodar de novo. Depois do apply, `{AAMMDD}` e `{EDITION_DIR}` passam a ser os novos; seguir os passos que ele imprime (pré-render, `close-poll.ts` da data nova).

**Fluxo:**

0. **Pedido de PESQUISA NOVA, não edição de texto (#4990)** — conteúdo ainda inexistente (ex.: "busca mais 2 tutoriais pro USE MELHOR"): melhor esforço com 1-2 `discovery-searcher` e integração cirúrgica, e **sempre** registrar com `npx tsx scripts/check-pending-research.ts --write --edition-dir {EDITION_DIR}/ --bucket {use_melhor|radar|lancamento|video} --request "{o que o editor pediu}"` (→ fallback §4d.1 passo 0, inclusive o `--resolve` quando o editor desiste).

1. **Arquivos já estão localmente atualizados** — sem round-trip externo antes de editar (o Studio grava direto no arquivo local).
2. **Aplicar edição cirúrgica** em `02-reviewed.md` seguindo #495: substituições linha-a-linha mínimas via `Edit` com `old_string` mínimo. Nunca substituir blocos grandes. O USE MELHOR não mostra tempo estimado (#14718): ao mover/adicionar item ali, não escrever "(N min)". **Item que ENTROU no pool neste ajuste** (pesquisa nova do passo 0, sugestão do refresh tardio §4c.9, destaque rebaixado, link colado pelo editor), depois de integrado em `01-approved.json`: `npx tsx scripts/refresh-destaque-sources.ts --edition-dir {EDITION_DIR}/ --pool-sources` (#13884) — baixa a página de cada item de pool que ainda não tem texto em `_internal/pool-sources/` (reusa o que já foi lido, sem rede) e lista em stderr/`pool_sources.unread[]` o que não pôde ser lido, com o motivo; o invariante `source-not-read` do gate passa a acusá-lo pelo motivo do download. Fail-soft: exit ≠ 0 é log-only, segue o ajuste.

   **Verificar vazamento de tag XML imediatamente após a edição (#4077, #4636)** — **GATE-BLOCKING**. Esta chamada isolada continua rodando aqui, sem mudança — ela é o que garante a checagem ANTES do passo 3 seguinte, uma garantia que a rodada assíncrona de `stage4-post-edit-checks.ts` (#8123 Fatia 3, ver nota acima de "Fluxo:") não dá sozinha. O mesmo check também sai coberto por aquela rodada (redundante de propósito — cobre o caso em que o passo 3/4/6 grava uma tag nova depois deste ponto):
   ```bash
   npx tsx scripts/lint-newsletter-md.ts --check no-xml-artifacts --md {EDITION_DIR}/02-reviewed.md
   ```
   Exit 1 = remover a tag manualmente (`Edit` cirúrgico) e re-rodar até exit 0 antes de seguir pro passo 3 (→ fallback §4d.1 passo 2).
   **Cortar ou mover item do POOL (não destaque) usa script, nunca `Edit` à mão em `02-reviewed.md` (#10674).** Mover ENTRE seções (ex.: RADAR → USE MELHOR): `npx tsx scripts/move-pool-item.ts --edition-dir {EDITION_DIR} --url {url} --to {lancamento|radar|use_melhor|video}` (#9680) — atualiza `02-reviewed.md`, `01-approved.json` e `01-approved-capped.json` (senão `url-bucket` reprova) e a contagem da intro, e tira o "(N min)" de quem entra ou sai do USE MELHOR (#14718); seguir o `next_steps` do JSON, inclusive a re-seleção do 4º post `## um` quando o item escolhido saiu do USE MELHOR. Remover (corte, não mudança de seção): `npx tsx scripts/remove-pool-item.ts --edition-dir {EDITION_DIR} --url {url}` (#10598) — tira o item de `02-reviewed.md`, recalcula a intro "selecionei os N" e remove a seção que ficar vazia; `01-approved.json` fica intacto de propósito (#8121 `approved-item-removal`). Depois, o check `no-xml-artifacts` acima e os passos 5-6 seguem valendo. **Trocar o item do 4º post (`## um`) para outro item do USE MELHOR (#13849):** `npx tsx scripts/refresh-use-melhor-post.ts --edition-dir {EDITION_DIR}/ --url {url do item}` e seguir NA ORDEM o plano que ele imprime, até o `--done`; URL fora do USE MELHOR = exit 2 (mover o item antes); nunca escrever `use-melhor-post.json` à mão (→ fallback §4d.1 passo 2). **Tirar o 4º post só desta edição ("social sem o Use Melhor", #14956):** `npx tsx scripts/skip-use-melhor-post.ts --edition-dir {EDITION_DIR}/ [--reason "<motivo>"]` — backup em `_internal/_forensic/`, tira os `## um`, as chaves `um_carousel_*`, move slides e carimbo, refaz o selo e grava `editor_off` (o Stage 5 não despacha o `um`); depois re-renderizar o preview (passo 6.9). Nunca à mão.
3. **Cascata de título (crítico):** se a mudança alterar um TÍTULO de destaque:
   - Edição de **link** ou retoque de palavra no corpo (sem mudar título) não cascateia — só re-render do HTML basta. **Reescrita do LEAD/ângulo de um destaque cascateia o social mesmo sem trocar o título (#9820)** — §4d.1a com `--pieces social,carousel` (inclui o `# Curto`); os invariantes `social-not-behind-reviewed` e `social-humanizer-seal-fresh` decidem na dúvida e o sentinel os recusa. **Editor pediu manter a arte do carrossel (#11210, #11214):** `_internal/carousel-keep-art.json` → fallback §4d.1 passo 3 (nunca inferir a exceção só para passar um check).
   - Mudança de TÍTULO **abre uma cascata** (imagem + carrossel + social do D{N} afetado, regenerados em background enquanto o texto já está no preview) — seguir **§4d.1a** abaixo, passos a-f. Não regenerar imagem/social inline aqui. **O re-serve do preview LOCAL (`serve-preview.ts`, #3546) acontece no passo b de §4d.1a** — nunca substituído pelo Artifact, que continua só aditivo (#6003).

4. **Reordenação/swap de destaques (#2145 — post_pixel stale):** se a mudança reordenar os destaques (ex: troca D1↔D3) ou trocar qual destaque ocupa a posição D1:
   - **`npx tsx scripts/reorder-destaques.ts --edition {AAMMDD} --new-order {permutação}` é o ÚNICO caminho pra reordenar/trocar destaques — NUNCA renomear/mover `04-d{N}-*` (ou qualquer arquivo da edição) manualmente dentro de `data/` (#8679).** O script propaga a troca de forma verificada pelos JSONs, MDs, carimbos e caches da edição e invalida as chaves afetadas de `06-public-images.json` (re-upload via `upload-images-public.ts`); `--dry-run` mostra o plano. Rodar ANTES dos passos abaixo (→ fallback §4d.1 passo 4).
   - **Promover item do pool a destaque numa edição de 2 destaques: `npx tsx scripts/promote-to-destaque.ts --edition-dir {EDITION_DIR} --url {url do item} --position {1|2|3}` (#8757)** — desloca os artefatos e deixa o slot novo vazio; seguir `next_steps`. Com 3 destaques ele recusa: promover é SUBSTITUIR (#3369).
   - **Edição JÁ com 3 destaques:** substituir por item DO POOL = `swap-destaque.ts`, **§4d.1b**. Substituir 1-3 destaques por URL NOVA, fora de qualquer bucket (ex.: "inclua X como D1"): `npx tsx scripts/swap-destaques.ts --edition {AAMMDD} --edition-dir {EDITION_DIR} --d{N}-url {url} --d{N}-title "{título}" [--demote-to {bucket}] [--drop]` (#8995), seguindo o `next_steps` NA ORDEM (`refresh-destaque-sources.ts`, writer-destaque, splice do social, só então `refresh-social-hash.ts`; o `social-hash-fresh` acusar até o splice é esperado). **D1 trocado em edição sem vídeo (#12946):** rodar o `set-d1-no-video.ts` do `next_steps` ainda no gate, antes do upload (→ fallback §4d.1 passo 4 promover e trocar).
   - **Trocar só o LINK/fonte de um destaque (mesma história, texto reescrito ou não — ex.: g1 → The Next Web): `npx tsx scripts/swap-destaque-link.ts --edition {AAMMDD} --edition-dir {EDITION_DIR} --destaque d{N} --url {url nova}` (#5458, #11671), nunca editar só o link em `02-reviewed.md`.** O script atualiza `01-approved*.json` e re-baixa `_internal/fact-check-sources/` para a URL nova; o `fact-check.json` anterior fica DEFASADO (carimbo `content_hash`) — re-rodar o fact-checker (§4c.6). Se o link já foi trocado à mão, o pré-download do `run-fact-checker.ts` acusa `Link de destaque trocado à mão` com o comando exato.
   - **`## post_pixel` só em edição ANTIGA (aposentado na #9568):** se `03-social.md` o tiver, avisar o editor e re-sincronizar com o D1 atual pelo lint `post_pixel-matches-d1` (→ fallback §4d.1 passo 4 post_pixel). Edição nova pula direto pro ratio de imagem.
   - **Ratio de imagem (#8123 Fatia 4):** D1 usa 2:1 (`04-d1-2x1.jpg`), D2/D3 usam 1:1 — se a reordenação muda QUEM ocupa o slot D1 (não só a ordem de exibição, mas o destaque que antes era D2/D3 assumindo D1, ou vice-versa), a imagem do(s) destaque(s) que trocou(aram) de slot precisa ser regenerada no ratio novo. Mesma cascata de imagem/carrossel do passo 3 — seguir **§4d.1a** para cada destaque cujo slot mudou (o social normalmente NÃO muda de conteúdo numa reordenação pura, só o `post_pixel` acima — não incluir `social` nas `--pieces` da cascata a menos que o texto do `## d{N}` também tenha sido editado).

### 4d.1a — Cascata em background com preview progressivo (#8123 Fatia 4)

Acionada pelos passos 3 e 4 acima sempre que título, imagem ou social de um destaque D{N} ficam desatualizados. Objetivo: o texto já editado aparece no preview em ~10s; imagem/carrossel/social regeneram depois, sem bloquear.

**a. Declarar a cascata** — antes de qualquer regeneração, registrar quais peças ficaram stale:
   ```bash
   npx tsx scripts/stage4-cascade-status.ts --edition-dir {EDITION_DIR}/ --start \
     --highlight d{N} --pieces image,carousel,social --reason "{descrição curta — ex: título alterado}"
   ```
   Omitir `social` de `--pieces` quando só a imagem precisa regenerar (caso do passo 4, reordenação sem mudança de texto). Omitir `carousel` se o destaque não tem carrossel elegível nesta edição (ex: sem texto social ainda).

**b. Re-renderizar e servir o TEXTO imediatamente** — mesmo passo já existente (§4b step 2b/2c/§4c.6b: `render-newsletter-html.ts` → `embed-images-base64.ts` → `serve-preview.ts`), usando a imagem/social ATUAIS (ainda não regenerados) — não esperar nada da cascata. Antes de servir, injetar o banner "regenerando" no HTML embedded:
   ```bash
   npx tsx scripts/stage4-cascade-status.ts --edition-dir {EDITION_DIR}/ --apply-badge \
     --html {EDITION_DIR}/_internal/newsletter-final-embedded.html
   ```
   (Chamar de novo com `--html {EDITION_DIR}/_internal/social-preview-embedded.html` se `social` também está na cascata e o social HTML já foi re-renderizado nesta rodada — senão o passo `f` abaixo já cobre isso quando `social-writer` terminar.) Re-servir (`serve-preview.ts --watch`, já fixado na Fatia 1) e re-publicar o Artifact (`{newsletter_artifact_url}`/`{social_artifact_url}`, #6003) — mesmo padrão do passo 3 pré-#8123.

**c. Responder ao editor** — mesma disciplina do fast path da Fatia 2: "aplicado" + o trecho alterado, com uma linha extra avisando que imagem/social do D{N} estão regenerando em segundo plano (o preview já reflete isso via badge).

**d. Disparar a regeneração de imagem/carrossel em background** — scripts puros, genuinamente não-bloqueantes via `Bash(..., run_in_background: true)` (sintaxe atual — #8898, achado ao vivo na edição 260928: a sintaxe antiga `--edition {AAMMDD} --highlight d{N}` é recusada pelo script atual, custou uma rodada perdida ao trocar os 3 destaques no gate):
   ```bash
   npx tsx scripts/image-generate.ts --editorial {EDITION_DIR}/_internal/02-d{N}-prompt.md --out-dir {EDITION_DIR}/ --destaque d{N} --keep-4x5-nativo   # run_in_background: true — #14036: roda junto com o 4x5 abaixo; sem a flag, o 2x1 regerado apaga o nativo que o 4x5 está gravando
   npx tsx scripts/image-generate.ts --editorial {EDITION_DIR}/_internal/02-d{N}-prompt.md --out-dir {EDITION_DIR}/ --destaque d{N} --ratio 4x5 --force && npx tsx scripts/gen-social-card-4x5.ts --edition-dir {EDITION_DIR}/ --destaque d{N}   # run_in_background: true — UM comando só (#14081): o card 4:5 (capa do carrossel do Instagram) compõe só depois do nativo 4:5 novo sair com exit 0; em paralelo, sairia com a arte velha ou o fallback 2:1
   npx tsx scripts/gen-carousel-cards.ts --edition-dir {EDITION_DIR}/       # run_in_background: true, só se "carousel" está na cascata
   ```
   Ao terminar CADA um (via notificação do Monitor tool ou checagem de exit code quando o turno seguinte inspeciona o resultado), marcar a peça e re-render/re-servir o HTML afetado (o watcher da Fatia 1 reflete a escrita em disco sozinho — não precisa de ação do editor):
   ```bash
   npx tsx scripts/stage4-cascade-status.ts --edition-dir {EDITION_DIR}/ --mark \
     --highlight d{N} --piece image --state done   # ou --state error se o script saiu != 0
   ```
   Depois de marcar, re-rodar §4b steps 1-3 (render → embed, sobrescrevendo o arquivo servido) e reaplicar o badge com as peças ainda pendentes — **nunca parar/reiniciar o `serve-preview.ts`**, o watcher reflete a escrita. **Imagem regerada ou card 4:5 recomposto:** re-revisão de crop (`run-image-crop-reviewer.ts` + `Agent("image-crop-reviewer")` + persist, ou `--only d{N}:4x5`) e plano de regeneração por Noite Estrelada (`--estilo-regen-plan`, `--estilo-regen-reset dN` quando a arte foi trocada à mão) → fallback §4d.1a passo d.

   **Card 4:5 recomposto sem arte nova (troca de título, #12109).** Com `crop_review_rerun` no JSON do `gen-social-card-4x5.ts`, antes de aceitar `sim`: `discover_command` (`--only d{N}:4x5`) → `Agent("image-crop-reviewer", ...)` com os `pairs` e o `out_path` impressos; no modo `--only`, o stdout explicita que os `pairs` seguem no prompt e que `out_path` é o arquivo de saída do subagente, `_internal/04-crop-review.only.json`, nunca o veredito principal (o persist recusa com exit 1) → `persist_command` → `--estilo-regen-plan` → `check-invariants --stage 4`. Com `full_review_required: true` (veredito persistido ilegível), revisão COMPLETA: descoberta sem `--only`, TODOS os pares, `out_path` principal. Nunca recarimbar o md5 à mão.

**e. Dispatchar `social-writer` quando `social` está na cascata** — Agent call depois de `c`, passando `source_text_paths` (`_internal/fact-check-sources/d{N}.txt` quando o manifest marca `ok`) e `newsletter_md_path = {EDITION_DIR}/02-reviewed.md` (#9794); o `social-curto` re-despachado recebe os mesmos `source_text_paths` (#9808) e o MESMO `newsletter_md_path` (#9881). Re-disparo do `## um` (#9871): `use_melhor_post_path` + `source_text_paths = {"um": "{EDITION_DIR}/{item.source_text_path}"}`. O prompt manda ler `context/editorial-rules.md` antes de escrever. Ao retornar, integrar `## d{N}` E `## d{N}-cards` (#12094) com `npx tsx scripts/splice-social-sections.ts --edition-dir {EDITION_DIR} --destaque d{N}` (#13431; nunca colar à mão; exit 1 = nada gravado). Detalhe (tmps, `{quebra}`): → fallback §4d.1a passo e. Marcar a peça, re-humanizar SCOPED (passo 6, seções `main_d{N}` e `main_d{N}-cards`), re-render/re-embed/re-servir o social preview:
   ```bash
   npx tsx scripts/stage4-cascade-status.ts --edition-dir {EDITION_DIR}/ --mark \
     --highlight d{N} --piece social --state done   # ou error
   ```

**f. Cascata resolvida** — quando `--status` reporta `pending: false` (exit 0), remover o estado (o badge já não aparece na próxima re-renderização de qualquer forma, mas `--clear` evita um `--apply-badge` futuro reler um JSON obsoleto):
   ```bash
   npx tsx scripts/stage4-cascade-status.ts --edition-dir {EDITION_DIR}/ --clear
   ```

**Gate de aprovação:** antes de aceitar `sim` em §4d, `npx tsx scripts/stage4-cascade-status.ts --edition-dir {EDITION_DIR}/ --status` — exit 1 (`pending: true`: ao menos UM destaque com peça pendente; o estado é um mapa por destaque, #8783) = **esperar** (síncrono) até resolver. Erro do script = fail-soft, tratar como nada pendente (→ fallback §4d.1a gate de aprovação).

### 4d.1b — Promover item do pool a destaque SUBSTITUINDO um existente (edição já com 3 destaques, #8784)

Cenário: reestruturação que não é reorder puro nem inserção (ex.: "demove D1 pra D2, demove D3 pro RADAR, promove estes 2 itens do RADAR a D1 e D3"). Com 3 destaques, promover é SUBSTITUIR (#3369). **Usar o script (#9601):** `npx tsx scripts/swap-destaque.ts --edition {AAMMDD} --edition-dir {EDITION_DIR} --promote {bucket}:{idx} --demote d{N} [--demote-to {bucket}] [--drop]`, uma chamada por slot trocado, e seguir NA ORDEM o `md_updates`/`rerenders_needed`/`next_steps` do JSON. **Antes de executar uma troca, ler a seção inteira (→ fallback §4d.1b):** o que o script faz e o caminho manual (i-iii), o `refresh-destaque-sources.ts --pool-sources` antes do `writer-destaque`, o prompt de re-disparo com os 4 arquivos de contexto, o `verify-agent-outputs.ts` antes de integrar, a poda para 1 título, o social por `splice-social-sections.ts`, a imagem pela cascata §4d.1a (a 2:1 e depois a arte nativa 4:5 com `--ratio 4x5 --force` encadeada ao `gen-social-card-4x5.ts --destaque d{N}`, como no `next_steps`; só a 2:1 deixa o card 4:5 recortado dela, #14955), o erro intencional, `--finalize-titulo`, `--restore` e uma cascata por slot trocado. Obrigatório nos dois caminhos: depois de promover (i+ii) e ANTES de dispatchar `writer-destaque`/`fact-checker`, `npx tsx scripts/refresh-destaque-sources.ts --edition-dir {EDITION_DIR}/ --pool-sources` (#9102, #13884). URL nova, fora do pool: `swap-destaques.ts` (§4d.1 passo 4).

5. **Logar:**
   ```bash
   npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 4 --agent orchestrator --level info \
     --message "gate revisao: ajustar inline aplicado ({descrição curta})"
   ```
   **Em seguida, OBRIGATORIAMENTE (fail-soft, #7982), no MESMO passo:** `npx tsx scripts/log-stage4-adjust-timing.ts --edition {AAMMDD} --requested-at {requested_at} --edited-at {edited_at} --preview-served-at {preview_served_at} --calls {tool_calls} --description "{descrição curta}"` (timestamps de "Instrumentação de timing por ajuste", topo de §4d.1). Erro/exit 2 = ignorar, nunca bloqueia o gate.

6. **Re-humanizar SCOPED e gravar sentinel se `03-social.md` foi tocado (#2279/#2290/#2373, re-humanização scoped #3446):** qualquer ajuste que altere `03-social.md` (reorder de destaques, edição de post social inline) dispara re-humanização — mas **só das seções de fato alteradas**, não do arquivo inteiro. Re-humanizar tudo a cada ajuste era o 2º maior ofensor de tokens do pipeline (~600 linhas de prompt do humanizador por invocação completa × 2-4 ajustes/edição, #3379).

   **6.0 — Atalho da edição pequena: `--reseal-surgical` (#13929, #14095).** Quando a mudança em `03-social.md` é uma correção pequena com autor conhecido (o editor digitou ou pediu a redação exata: verbo, número, nome, link; ou um ajuste mecânico do pipeline, como encurtar um `# Curto` para o `curto-x-weight`), refazer o selo sem rodar o humanizador:
      ```bash
      npx tsx scripts/check-humanizer-social.ts --reseal-surgical --edition-dir {EDITION_DIR}/ --reason "editor trocou X por Y em main_d2"
      ```
      Exit 0 (`{ ok, changed_sections }`) já gravou prova, selo, snapshot pós-humanizador e hash: pular para os lints do passo 6.7 e o `--check` final (exit 0). Exit 1 (`RECUSADO: ...`) não grava nada: seguir 6.1 (o `prepare` do composto abaixo). O script recusa sozinho seção adicionada/removida/reordenada, mais de 3 seções, trecho contínuo acima de 25% da seção ou de 400 caracteres, selo sem cards e seção já revisada pela Clarice sem pendência (a prova da Clarice nunca é fabricada para texto novo; a pendência de `--record-clarice-pending` é preservada). **O reseal registra a nova redação como provada pelo humanizador sem ele ter rodado** (o `--provenance` mostra `humanizador sim`; o motivo fica só em `_internal/.humanizer-run.json` e no selo); por isso **não usar** para texto escrito por LLM no gate (redispatch do `social-writer`, cascata §4d.1a, troca de destaque §4d.1b, reescrita de lead/ângulo, frase nova do agente), nem para remover tique de IA apontado pelos lints: esses vão pelo fluxo SCOPED/FULL-FILE abaixo, mesmo quando pequenos.

   **Caminho padrão (fora do 6.0): comando composto em 3 chamadas (#14116, receita K do cartão).** Os passos determinísticos de 6.1-6.8 rodam por `scripts/stage4-social-reseal.ts`, cada chamada com uma linha JSON e o exit do passo que recusou; o texto dos passos abaixo segue valendo como semântica de cada exit e como fallback, comando a comando:
      - `npx tsx scripts/stage4-social-reseal.ts prepare --edition-dir {EDITION_DIR}/` = 6.1 + snapshot de 6.2/6.2'. `state: sealed` = nada a re-humanizar; `flow` (`scoped`/`full-file`) e `changed_sections` decidem o fluxo.
      - Skill humanizador (6.3 ou 6.2'), depois `npx tsx scripts/stage4-social-reseal.ts after-humanizer --edition-dir {EDITION_DIR}/ --sections {changed_sections join vírgula}` (sem `--sections` no full-file) = `no-unanchored-opening`, snapshot pós-humanizador, `--record-run --step humanizador` e o verify de 6.4. **Nunca passar `--note`** (#14286): desde o #14285 o composto recusa (exit 6, nada roda), porque nota não prova o humanizador (#11609/#13933). Exit 2 = registro recusado. Se foi a Skill que devolveu todo o escopo idêntico: re-rodar a Skill nas seções UMA vez; se ela manteve de novo a seção (de fato, não por falha), o resto sai do composto, nesta ordem (#14286): (1) Clarice na seção e `--record-run --step clarice` (sem sugestões: `--note "Clarice sem sugestões"`); (2) `npx tsx scripts/check-humanizer-social.ts --write --bypass-reason "humanizador re-rodou e manteve {seção} no Stage 4" --unproven-ok "humanizador rodou e manteve o texto" --unproven-ok-section {seção} --edition-dir {EDITION_DIR}/` (6.6); (3) os 7 lints de 6.7 e o `--check` de 6.8 à mão, que o `seal` não roda nesse caminho; (4) 6.9; exit 3 = alvo não tocado (6.4); exit 7 = verify sem veredito (erro de I/O em `verify_error`): corrigir e repetir, sem re-humanizar; `scope_warning` = `unexpectedChanges` (logar e seguir).
      - Clarice por seção (passo da Clarice em 6.3), depois `npx tsx scripts/stage4-social-reseal.ts seal --edition-dir {EDITION_DIR}/ --sections {seções} --reason "humanizador re-rodou (...) após ajuste {descrição} no Stage 4" [--clarice-no-suggestions | --clarice-pending "{exit e motivo}"]` = registro da Clarice, 6.6, os 7 lints de 6.7 e 6.8. Exit 2 = registro da Clarice recusado; 3 = `--write` recusou (exit 3/4/5 do filho em `steps`, ver 6.6); 4 = lint GATE-BLOCKING de 6.7; 5 = `--check` final ≠ 0; 8 = o último `after-humanizer` saiu 3/7 em seção do selo (`unproven_sections`, #15262): re-rodar Skill e `after-humanizer`, ou, seção mantida de fato, `--unproven-ok "{motivo}"` no `seal`; `warnings` = lints informativos que acusaram algo (resumo do gate). Depois, 6.9.

   **Semântica de cada passo do composto (6.1-6.9: escopo SCOPED/FULL-FILE, regra da 1ª frase #13427, 6.6 `--unproven-ok`, re-publish do Artifact em 6.9; #15205): → fallback §4d.1 passo 6.** 6.7 lints (GATE-BLOCKING `no-xml-artifacts`, `no-antithesis-reveal`, `no-trailing-editorial-hook`): exit 1 = reescrever cirurgicamente (#495) e re-rodar até 0. Clarice por seção: `npx tsx scripts/clarice-filter.ts --edition-dir {EDITION_DIR} --suggestions {...}.json --out {...}-filtrado.json`, aplicar só o filtrado (`fact_check_protected` vai ao gate, #12329); fora do ar (#13848) = `--clarice-pending` no `seal`, nunca `--unproven-ok`.

7. **Voltar ao §4d** (re-apresentar o resumo consolidado atualizado) — **antes de re-apresentar, logar de novo o marcador `gate revisao: apresentado` (ver "Marcador de apresentação do gate" em §4d, #7982)** — loop até o editor responder `sim` ou `abortar`. `ajustar` pode ser repetido N vezes. Se `03-social.md` foi tocado neste ajuste E `social_critic_pass.enabled === true` (§4c.6d), re-rodar o critic pass sobre o estado atual antes de re-apresentar (mesmos passos de §4c.6d: dispatch do agente `social-critic` + `--input-json`, sobrescrevendo `_internal/social-critic.json`) — o achado de uma rodada anterior pode não valer mais (texto mudou) e um tique novo pode ter entrado justamente por este ajuste. **Se o ajuste mudou a CONTAGEM de itens visíveis** (adicionou/removeu/promoveu item de qualquer seção), rodar `npx tsx scripts/sync-coverage-line.ts --edition-dir {EDITION_DIR}/` antes de voltar ao §4d (#8992, fail-soft — exit ≠ 0 é log-only) — sem isso a linha "selecionei os N mais relevantes" fica desatualizada a cada iteração.

**Distinção `editar` vs `ajustar`:**
- `editar`: edição fora do fluxo de chat (local ou via Studio) — adequado para revisões longas, múltiplas seções, ou quando o editor não está no terminal.
- `ajustar`: inline no chat — adequado para tweaks rápidos (título, palavra, link), orchestrator aplica na hora.
- Ambos voltam ao gate; `sim` só depois de aprovação explícita.

### 4e. Escrever sentinel de conclusão (#978, adaptado de #1694)

**Após aprovação do gate** (ou imediatamente em `auto_approve = true` após §4b):

**Doc editável (#9964):** conferir mecanicamente `npx tsx scripts/stage4-docs-sync.ts check --edition-dir {EDITION_DIR}`. Exit 0 → seguir (sem doc ou sync desativado também saem 0). Exit ≠ 0 → **não escrever o sentinel**: rodar agora o ramo "sim" com doc editável (→ fallback §4d "sim" com doc editável; é o caminho do fast path do Studio) e conferir de novo.

**Teardown dos preview servers locais (#3546) e das abas do Chrome (#3700)** — rodar aqui também no caminho `auto_approve = true` (gate pulado inteiramente, mas os servidores/abas de §4b sobem do mesmo jeito no pré-render). Se o editor já respondeu `sim` no gate humano, o teardown (fechamento de aba incluído — mesmo procedimento de §4d, passos 1-3) já rodou em §4d — idempotente, seguro repetir (mesmo bloco):
```bash
NEWS_PID=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('{EDITION_DIR}/_internal/04-newsletter-url.json','utf8')).newsletter_url_pid||'')}catch(e){}")
[ -n "$NEWS_PID" ] && npx tsx scripts/serve-preview.ts --stop-pid "$NEWS_PID"
SOCIAL_PID=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('{EDITION_DIR}/_internal/05-social-preview.json','utf8')).social_preview_url_pid||'')}catch(e){}")
[ -n "$SOCIAL_PID" ] && npx tsx scripts/serve-preview.ts --stop-pid "$SOCIAL_PID"
```

**Contagem da intro pelo conteúdo FINAL (#12594) — antes da revalidação abaixo, em TODA aprovação (`sim`, fast-path do painel do Studio #6444, `auto_approve`).** Rodar `npx tsx scripts/sync-intro-count.ts --md {EDITION_DIR}/02-reviewed.md`; com `"changed": true` no JSON, re-rodar o pré-render (`render-newsletter-html.ts` + `substitute-image-urls.ts`, comandos em fallback §4c.6b) antes do sentinel, senão ele recusa por `newsletter-html-not-behind-reviewed`. Exit ≠ 0 = logar warn e seguir. **Revalidação final do erro intencional, GATE-BLOCKING (#7243)** — edições feitas depois do §4b step 5 (loop `ajustar`, Studio + fast-path do painel) ficam fora daquela checagem (incidente 260902: → fallback §4e). Re-rodar só esta regra contra o `02-reviewed.md` atual, em qualquer caminho — **inclusive em `auto_approve = true`**:
```bash
npx tsx scripts/check-invariants.ts --stage 4 --rule intentional-error-present-in-final --edition-dir {EDITION_DIR}/
```
Exit 1 (violação `error` — o item com `wrong_value` sumiu do texto): **NÃO escrever o sentinel abaixo.** Dois caminhos, pelo mesmo motivo que o fact-check `NOT_FOUND_IN_SOURCE` (exit 2, §4c.6 acima) já distingue:
- **Gate interativo (`auto_approve = false`):** apresentar a violação ao editor com as duas saídas: (a) replantar o erro com `npx tsx scripts/replant-intentional-error.ts --edition-dir {EDITION_DIR}/` (`--entity`/`--section` para a escolha do editor, `--dry-run` só mostra; exit 1 = replantar à mão), ou (b) declarar `{"no_error": true}` em `_internal/intentional-error.json`. Repetir a checagem até exit 0. Depois de qualquer replant ou edição de `02-reviewed.md`, re-rodar o pre-render (`render-newsletter-html.ts` + `substitute-image-urls.ts`, → fallback §4c.6b) ANTES do sentinel, senão ele recusa por `newsletter-html-not-behind-reviewed` (#10263). Detalhe: → fallback §4e.
- **`auto_approve = true` (não há editor no gate):** parar com halt banner (#738) `npx tsx scripts/render-halt-banner.ts --stage "4 — Revisão" --reason "intentional-error-present-in-final: item com wrong_value sumiu de 02-reviewed.md (provável poda editorial)" --action "replante o erro em outro item (scripts/replant-intentional-error.ts) OU declare {\"no_error\": true} em _internal/intentional-error.json, depois re-rode /diaria-4-revisao"`. **Nunca prosseguir pra Etapa 5 sozinho neste caso.**

Exit 0 (inclui o caso `wrong_value` ausente/placeholder — vira só warning, não bloqueia; ver docstring de `checkIntentionalErrorPresentInFinal`) = seguir normalmente, em qualquer modo. **Registrar a resposta às perguntas 🔎 de estudo/case genérico (#9673)** — em TODA aprovação (`sim`, painel do Studio, `auto_approve`): `npx tsx scripts/generic-study-gate-feedback.ts --edition-dir {EDITION_DIR} --record [--answers "1=sim,2=nao"]`. `--answers` só com o que o editor RESPONDEU explicitamente ligado a índice/item (índice = número da pergunta; o `sim` de aprovação do gate NUNCA entra) e que ainda não foi gravado na hora; sem resposta (inclui `--no-gates`) → chamar SEM `--answers`, e o item fica `nao_lido`; o painel do Studio (`/revisao`) mostra a mesma pergunta com sim/não por item e grava cada clique no mesmo arquivo — resposta já gravada é preservada por este registro. Nunca derivar resposta de ele ter mantido ou tirado o item. Exit 1 = `--answers` mal formado, corrigir e repetir; outra falha = logar warn e seguir. **Re-auditar o intake de newsletters imediatamente antes do sentinel (#12188)**, em TODA aprovação (`sim`, fast-path do painel do Studio #6444, `auto_approve`): `npx tsx scripts/audit-newsletter-intake.ts --edition {AAMMDD} --edition-dir {EDITION_DIR}` (sem `--require-scores`; exit ≠ 0 = logar warn e seguir, o sentinel decide pelos invariantes). Edição de link no gate (move/remove de item, troca de link no doc) muda o fingerprint, e sem isso o invariante `newsletter-intake` recusaria o sentinel por "Intake desatualizado".

```bash
npx tsx scripts/pipeline-sentinel.ts write \
  --edition {AAMMDD} --step 4 \
  --outputs "02-reviewed.md,03-social.md"
```

**Marcar Stage 4 `done` AQUI (#1783):**
```bash
npx tsx scripts/update-stage-status.ts --edition-dir {EDITION_DIR}/ --stage 4 --status done
```
Liberar a trava da edição (#10309, standalone, exit ≠ 0 é log-only): `npx tsx scripts/edition-lock.ts release --edition-dir {EDITION_DIR} --complete-stage 4`. O tombstone preserva o sinal de conclusão até o sentinel sincronizar nos outros hosts.

**Derivar pedidos editoriais do diff (#5731).** No gate de aprovação (`sim` ou `auto_approve`), derivar os pedidos comparando snapshots pós-Stage 2 vs estado atual:
```bash
npx tsx scripts/derive-editor-requests.ts derive-stage4 --edition {AAMMDD}
```
Exit code handling: `0` = derivação concluída (contagem no stdout); `!=0` = logar warn, não bloquear.

**Capturar custo/tokens reais (#3441):**
```bash
npx tsx scripts/capture-stage-usage.ts --edition-dir {EDITION_DIR}/ --stage 4
```

- **Handoff da 1ª sessão (#9374)** — o Stage 6 roda numa sessão nova sem este contexto. Antes do sentinel, registrar via `session-handoff.ts add` (`orchestrator.md` §"Handoff da 1ª sessão") o que das Etapas 0–4 ainda não foi registrado (halts, MCP que caiu, retries manuais, reclamações do editor no gate sobre o que a pipeline produziu). O `close` (que distingue "nada aconteceu" de "ninguém registrou") é MECÂNICO: o `pipeline-sentinel.ts write --step 4` acima já fecha o handoff, criando-o vazio se nada foi registrado — por isso os `add` vêm ANTES do sentinel (um `add` depois dele ainda é lido pelo Stage 6, só não muda o `closed_at`). Manual, se preciso: `npx tsx scripts/session-handoff.ts close --edition-dir {EDITION_DIR}/` (exit != 0 → logar warn, não bloquear). **Sentinel `pipeline-sentinel.ts write --step 4` com exit 1 (recusa por invariante, ex.: `newsletter-html-not-behind-reviewed`, `social-not-behind-reviewed`) NUNCA é warn (#10263):** não marcar o Stage 4 `done`; voltar ao gate (re-render/pre-render conforme o invariante citado no stderr, depois repetir o sentinel). Exit 1 também sai em falha de I/O, então distinguir pelo stderr: `NÃO escrito` (ou linhas `❌ [regra]`) = recusa por invariante, volta ao gate; `falha ao escrever sentinel` = I/O, único caso que vira warn e não bloqueia.
- Ler o JSON de stdout do `capture-stage-usage.ts` acima: se `"source":"unavailable"`, logar warn (mesmo padrão do sentinel — #5475): `npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 4 --agent orchestrator --level warn --message 'stage_usage_capture_unavailable' --details '{"reason":"<reason do stdout>"}'`. Não bloquear.
- O sentinel de Stage 4 garante que resume-aware (Stage 0b) detecta que a Revisão completou — ver "Fluxo pós-gate — fronteira de contexto (#6171)" abaixo para o que acontece depois (a sessão PARA, nunca segue direto para a Etapa 5).

---

## Fluxo pós-gate — fronteira de contexto (#6171)

**PARE aqui SEMPRE, independente de como este playbook foi lido** (`/diaria-4-revisao` standalone OU `/diaria-edicao`/`orchestrator.md`). Escreva o sentinel, apresente o resumo, e instrua o próximo comando — **nunca leia `orchestrator-stage-5.md` nesta mesma sessão**, nem mesmo vindo de `/diaria-edicao`.

**Por quê (#6171):** as Etapas 5 e 6 herdariam o contexto inteiro do gate e o releriam a cada chamada de tool; sessão nova = contexto limpo, e o editor digitando o próximo comando é a ação explícita que a Etapa 5 exige. Stage 5 nunca é spawnado headless (`STAGE_PLAN` de `scripts/lib/edition-stage-runner.ts` exclui os Stages 5/6). Medição e histórico: `docs/orchestrator-stage-narrative-history.md#stage-4-fronteira-pos-gate-6171`.

**O que apresentar ao editor**, após o sentinel escrito:

```
Stage 4 aprovado — edição {AAMMDD}.

O pré-render já deixou tudo pronto para a Etapa 5 (HTML final, preview social,
imagens públicas, gabarito do É IA?) — nada disso precisa ser refeito.

Próximos passos (#10943, #11208, #12591, #12750), nesta ordem — abra uma sessão NOVA para cada um, nenhum encadeia no seguinte:
  1. /diaria-video-roteiro {AAMMDD} (roteiro de fala do vídeo do D1, antes de gravar)
  2. /diaria-video-montagem {AAMMDD} (depois de gravar o vídeo do D1; monta o XML do Premiere)
  3. /diaria-publica {AAMMDD}{ --skip "{skip_channels}" se --skip foi passado a /diaria-edicao} (depois de exportar do Premiere para {AAMMDD}/Final/: horizontal, depois as Etapas 5 e 6 na mesma sessão, depois o vertical)

A Etapa 5 não publica sem o link do vídeo no D1 (#12588). Sem vídeo hoje: npx tsx scripts/set-d1-no-video.ts {AAMMDD}
(depois o upload em modo newsletter e o re-render do HTML) e /diaria-5-publicacao {AAMMDD}{ --skip "{skip_channels}" se --skip foi passado a /diaria-edicao}.

Isso mantém o contexto desta revisão fora da Publicação/Agendamento (#6171) — o `/diaria-publica` (era `/diaria-publica-video`, que segue como alias, #12620) cobre o vídeo e as Etapas 5 e 6 nessa sessão nova e retoma sozinho dos arquivos em disco (#5578).
```

Isto vale mesmo em `auto_approve = true` (`--no-gates`): o pré-render já rodou, o sentinel já foi escrito, e a mensagem acima ainda é o que a sessão imprime antes de encerrar — `--no-gates` pula a CONFIRMAÇÃO do gate, não a fronteira de contexto pós-gate. **Vídeo antes da Etapa 5 (#10943, editor 22/10/2026; obrigatório desde #12588):** o vídeo é gravado depois deste gate (o D1 só está final aqui); o `/diaria-publica` sobe o horizontal, grava `_internal/05-video-url.txt` e segue para as Etapas 5 e 6 na mesma sessão (#12591), então o link entra no D1 de X, Threads e Facebook na criação (#10772, #10858). Esta sessão só IMPRIME a sequência, nunca roda nenhuma das skills (#5578).
