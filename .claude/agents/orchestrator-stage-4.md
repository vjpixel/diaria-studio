---
name: orchestrator-stage-4
description: Detalhe da Etapa 4 (revisão editorial assistida — resumo consolidado + gate humano pré-publicação) do orchestrator diar.ia.br. Lido pelo orchestrator principal durante a execução — não é um subagente invocável diretamente.
---

> Este arquivo é referenciado por `orchestrator.md` via `@see`. Não executar diretamente.
>
> **Casos raros e prosa detalhada (#14929):** histórico, justificativas longas, ramos de exit pouco frequentes, o catálogo de checks e o fallback comando a comando vivem em `context/orchestrator-stage-4-fallback.md`. Não ler no caminho normal: ler só a seção citada por um ponteiro `→ fallback §...` quando aquele caso acontecer.

---

## Etapa 4 — Revisão editorial assistida (#1694)

Antes de publicar, o orchestrator monta um **resumo consolidado da edição final** e apresenta ao editor num gate humano explícito. Aprovado → segue para Etapa 5 (Publicação). O pre-render técnico (HTML + imagens + upload + close-poll, o antigo §4a-pre-gate) ocorre neste stage, tornando a revisão visual e completa.

**`--no-gates` behavior:** quando `auto_approve = true` (via `--no-gates`), o orchestrator executa o pré-render completo e pula **apenas o gate humano** — o resumo é gerado mas não apresentado. Aviso da Clarice sem o `check` do gate (#15163): `npx tsx scripts/lib/stage4-clarice-gate-banner.ts record --edition-dir {EDITION_DIR} --via auto_approve` (pulado, o `pipeline-sentinel.ts write --step 4` grava com `via: sentinel`, #15170). Segue para o §4e em `orchestrator-stage-4-gate.md` (obrigatório) e para na fronteira pós-gate (#6171).

**Pré-gate headless (`pre_gate_only = true`, via `--pre-gate-only`, #14034).** É o spawn `claude -p` que o `/diaria-edicao` faz com `run-edition-stages.ts --stage4-pre-gate`. Nesse modo, ler ANTES de qualquer passo `context/orchestrator-stage-4-fallback.md` §Pré-gate headless, e seguir de lá: roda §4a–§4c como no modo com editor, pula o que só existe na sessão interativa, para no bloqueio que pede o editor, faz o snapshot logo depois do §4c.6c (`stage4-pregate.ts snapshot`) e termina SEMPRE no passo final (`04-pregate-summary.md`, `stage4-pregate.ts write`, `edition-lock.ts release`). Nesse modo `auto_approve = false`; nada de `--headless true` nos lints; bloqueio (fact-check exit 2 persistente, DEFASADO repetido, invariante que pausa, halt) vai em `--blocking`; nunca auto-aprovar nem contornar. **Nunca** ler `orchestrator-stage-4-gate.md`, apresentar o gate, escrever `.step-4-done.json` nem rodar `update-stage-status.ts --status done`.

**Abertura no gate (#14034) — sessão com editor (`auto_approve = false`, sem `pre_gate_only`), ANTES da pré-condição abaixo.** Rodar `npx tsx scripts/lib/stage4-pregate.ts check --edition-dir {EDITION_DIR}`:
- **exit 0 (`usable: true`)** — o pré-gate headless já fez §4a–§4c para o conteúdo atual. Não reexecutar §4a–§4c. Fazer só: o guard #11690 e a trava do §4a (`stale-edition-guard.ts`, `edition-lock.ts acquire`, mesmas regras de exit); nada do §4b step 3b (o doc do Claude Docs só nasce com a resposta `doc` no gate, #14116); ler `{EDITION_DIR}/_internal/04-pregate-summary.md` (é a fonte dos blocos do resumo, no lugar das variáveis de sessão); e seguir para `orchestrator-stage-4-gate.md` §4d, que já re-serve os previews, publica os Artifacts que faltam e roda os blocos recalculados a cada apresentação. Em `ajustar`, recomputar os blocos afetados como hoje (o resumo do disco vale para a 1ª apresentação).
- **exit 1** — seguir o fluxo inline abaixo desde a pré-condição. Com `reason: "blocked"`, mostrar antes `⚠️ Pré-gate headless parou: {blocking}` e tratar o bloqueio no passo do §4c correspondente. `absent` (pré-gate não rodou ou falhou), `stale` (conteúdo mudou depois dele), `corrupt` e `summary_missing` seguem o fluxo inline sem aviso extra.

**`{EDITION_DIR}` (#2463/#3025):** diretório REAL da edição no disco — pode ser o layout flat legado OU o nested novo, dependendo de quando a edição foi criada. Resolver **uma vez**, logo após ter `{AAMMDD}`, e usar em todo path abaixo — nunca montar `data/editions/` + `{AAMMDD}` à mão:
```bash
EDITION_DIR=$(npx tsx scripts/lib/find-current-edition.ts --resolve {AAMMDD})
```

### Pré-condição: sentinel Stage 3

<!-- outputs must match the `write` call at the end of orchestrator-stage-3.md §Escrever sentinel de conclusão do Stage 3 -->

**#2316: 2-destaque editions** — antes de rodar o sentinel, verificar quantos destaques a edição tem:
```bash
npx tsx scripts/extract-destaques.ts {EDITION_DIR}/02-reviewed.md 2>/dev/null | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')); process.stdout.write(String(d.destaques.length))"
```
Se 2 destaques: usar `--outputs` sem `04-d3-*.jpg` (os arquivos D3 não existem). Se 3 destaques: comando padrão abaixo.

**3 destaques (padrão):**
```bash
npx tsx scripts/pipeline-sentinel.ts assert \
  --edition {AAMMDD} --step 3 \
  --outputs "01-eia.md,04-d1-2x1.jpg,04-d2-2x1.jpg,04-d3-2x1.jpg"
```

**2 destaques:**
```bash
npx tsx scripts/pipeline-sentinel.ts assert \
  --edition {AAMMDD} --step 3 \
  --outputs "01-eia.md,04-d1-2x1.jpg,04-d2-2x1.jpg"
```

Exit code handling:
- `0` → continuar.
- `1` ou `2` → **ANTES do FATAL (#11712):** rodar `npx tsx scripts/stale-edition-guard.ts check --edition-dir {EDITION_DIR} --step 3` (com `--outputs-missing` no exit 2). Guard exit 4 ou qualquer exit ≠ 0 → halt banner de data/ defasado, sem mandar re-rodar a Etapa 3 (→ fallback §Pré-condição). Guard exit 0 → **FATAL:** exit 1 = "Etapa 3 não completou (sentinel ausente). Re-rodar `/diaria-3-imagens {AAMMDD}` antes de continuar."; exit 2 = "Outputs do Stage 3 ausentes. Re-rodar Etapa 3." Parar.
- `3` → logar warn (`npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 4 --agent orchestrator --level warn --message "stage3_sentinel_missing_legacy"`), continuar.
- `4` → sentinel do Stage 3 presente mas malformado (#14133/#14221; `_internal/.step-3-done.json` ilegível). Não é o exit 4 do `stale-edition-guard.ts`: nada de rodar o guard; halt banner e parar, nunca re-rodar a etapa anterior por conta própria (→ fallback §Pré-condição exit 4).

### 4a. Pré-requisitos + sync

**Guard de data/ defasado (#11690) — ANTES da trava e de qualquer escrita, se o sentinel do Stage 4 estiver ausente** (re-run por sentinel ausente): rodar `npx tsx scripts/stale-edition-guard.ts check --edition-dir {EDITION_DIR} --step 4`. Exit 0 → seguir. **Qualquer exit ≠ 0 do guard** (4 = outra máquina à frente; 2, crash) é halt, nunca "sem sinais" → NÃO escrever nada em `data/` e halt banner `render-halt-banner.ts --stage "4 — Revisão" --reason "data/ possivelmente defasado (outra máquina à frente)" --action "aguardar o sync do OneDrive e re-rodar; se a outra sessão morreu, o editor confirma e re-roda o guard com --force"`. Esse halt não libera a trava nem apaga o tombstone; `--force` só com confirmação do editor (→ fallback §4a guard).

**Trava da edição entre sessões (#10309)** — antes de qualquer escrita em `{EDITION_DIR}` (inclusive o `update-stage-status.ts --status running` abaixo, #10354), rodar STANDALONE (o hook injeta `--session-id`; encadeado sai exit 2): `npx tsx scripts/edition-lock.ts acquire --edition-dir {EDITION_DIR} --stage 4`. Re-rodar o mesmo comando a cada volta ao §4d (antes de re-apresentar) e antes de processar `ajustar`/`sim`. Exit 0 → seguir (com `action` `took_stale`/`taken_over`, avisar `ℹ️ Sessão assumiu a edição {AAMMDD} de {previous.session_id} ({previous.host}, heartbeat há {N} min)`). **Exit 3 = outra sessão viva nesta edição:** NÃO escrever nada; mostrar `⚠️ Edição {AAMMDD} em uso por outra sessão ({session_id} em {host}, heartbeat há {N} min) — duas sessões no mesmo gate sobrescrevem as edições uma da outra` e oferecer `assumir` (re-rodar com `--force`) ou `abortar`; em `auto_approve`, warn `edition_lock_held_by_other` + halt banner. Exit 4 (`stale_other_host`) = mesmo halt do guard acima (override `acquire --force`). Exit 2 → warn e seguir. **Liberar em todo ramo terminal (#10326):** `editar`, `abortar` e ANTES de qualquer halt banner deste stage (exceto o do exit 3 e o halt do guard #11690, que não escreve nada) rodar standalone `npx tsx scripts/edition-lock.ts release --edition-dir {EDITION_DIR}` (exit ≠ 0 é log-only); `retry` re-roda o `acquire`. Detalhe: → fallback §4a trava.

**Marcar Stage 4 `running` no início (#1783) — só DEPOIS do `acquire` acima com exit 0 (#10354; exit 3 não carimba nada).** Garante o `start` pra que o `done` do §4i feche a duração no relatório. Sem `--start` — auto-carimbo (#1789) preserva o original em resume:
```bash
npx tsx scripts/update-stage-status.ts --edition-dir {EDITION_DIR}/ --stage 4 --status running
```

**⚠️ MCP fail-fast (#738):** Durante qualquer passo desta etapa, se um `<system-reminder>` do runtime indicar que um MCP ficou offline, **parar imediatamente**, logar via:
```bash
npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 4 --agent orchestrator \
  --level warn --message "mcp_disconnect: {server_name}" \
  --details '{"server":"{server_name}","kind":"mcp_disconnect"}'
```
E renderizar halt banner pra alertar o editor (#737):
```bash
npx tsx scripts/render-halt-banner.ts \
  --stage "4 — Revisão" \
  --reason "mcp__{server_name} desconectado" \
  --action "responda 'retry' para continuar ou 'abort' para encerrar Etapa 4"
```
**Timestamps (#716):** Timestamps apresentados ao editor usam BRT (America/Sao_Paulo, UTC-3) — formato `HH:MM (BRT)`. ISO UTC apenas em logs/JSON internos.

- Logar início: `npx tsx scripts/log-event.ts --edition {AAMMDD} --stage 4 --agent orchestrator --level info --message 'etapa 4 revisao started'`
- **Clarice pendente (#12257) — logo aqui, ANTES do pré-render, do fact-check e dos lints:** se `_internal/02-clarice-pending.json` existir, rodar `npx tsx scripts/clarice-pending.ts resume --edition-dir {EDITION_DIR}/ --edition {AAMMDD}` com a Bash tool em `timeout: 600000`. Exit **0** = seguir; **13** e **8** = Clarice com achado ou recusada por mexer no erro intencional: levar ao gate; **2/3/4/5/6**, **10** e **12** = nada aplicado, seguir o Stage 4 com a pendência e levar o motivo (`reason`/stderr) ao gate; **7** = rodar de novo; **9** = rodar à mão os `hard_failures` antes do gate; **11** = halt banner com o stderr. Sugestões retidas pela proteção do fact-check (`protectedSuggestions`) vão ao gate. Sem Clarice aplicada, o invariante `clarice-pending` (§4c.2b) leva o aviso ao gate. Detalhe de cada exit, `--retry-now` e `--accept-intentional-error-change`: → fallback §4a Clarice pendente.
### 4b. Pré-render técnico
**Antes dos invariantes**, executar integralmente `context/newsletter-intake-gate.md` (#12188): auditoria, scores completos e decisão em lote de remetentes; repetir após ajustes. `{newsletter_consensus_block}` (#14498, `_internal/newsletter-consensus-gate.md`) e `{newsletter_intake_block}` (#14917, `_internal/newsletter-intake-gate-block.md`) entram no resumo como cópia literal do arquivo (`scripts/lib/stage4-newsletter-blocks.ts render`); informativos, nunca bloqueiam nem promovem sozinhos. O §4d confere a presença deles antes de cada apresentação (→ fallback §4b intake).
**Pré-render completo sempre roda** (independente de `auto_approve`) — garante que `newsletter-final.html` e previews estejam prontos pra revisão e pra publicação. Com `--no-gates` o gate é pulado, mas o pré-render nunca é. **Contagem da intro derivada do conteúdo, ANTES do pré-render (#12594):** `npx tsx scripts/sync-intro-count.ts --md {EDITION_DIR}/02-reviewed.md` reescreve o N de "selecionei os N mais relevantes" com a contagem real (`countSelectedItems`: destaques + USE MELHOR + LANÇAMENTOS + RADAR + VÍDEOS, sem É IA?, boxes nem rodapé), sem tocar o resto da linha. Fail-soft: exit ≠ 0 = logar warn e seguir (o invariante `intro-count-consistent` do step 5 acusa o que sobrar). Caso 261109: intro com 12, rascunho com 13 itens.

0. **capture-livros-promo — ANTES do upload (#2071).** Re-captura o screenshot da página de livros se o conteúdo mudou (md5 diferente):
   ```bash
   npx tsx scripts/capture-livros-promo.ts --edition-dir {EDITION_DIR}/
   ```
   Exit code handling: `0` = imagem nova em `04-livros-promo.jpg`; `2` = md5 igual, nada a fazer; `1` = falha — logar warn + continuar (asset opcional).

1. **upload-images-public — TODOS modos** (cobre pre-render completo):
   ```bash
   npx tsx scripts/upload-images-public.ts --edition-dir {EDITION_DIR}/ --mode newsletter
   npx tsx scripts/upload-images-public.ts --edition-dir {EDITION_DIR}/ --mode social
   ```

2. Pre-render do newsletter HTML — seguir steps 1.1-1.3 do `context/publishers/newsletter-prerender.md` (#14048; extract-destaques, upload-images-public, render-newsletter-html + substitute-image-urls). Output: `_internal/newsletter-final.html`.

   **Exit codes de `substitute-image-urls.ts` (#2316, #2335):**

   | Exit | Significado | Ação |
   |------|-------------|------|
   | `0` | Sucesso | Continuar |
   | `1` | Erro de args (CLI) | Verificar comando; abortar |
   | `2` | Placeholders não resolvidas | Abortar — verificar `06-public-images.json` e fluxo de upload |
   | `3` | **HTML stale** — `newsletter-draft.html` mais antigo que `02-reviewed.md` | Re-rodar `render-newsletter-html.ts` primeiro, depois re-rodar `substitute-image-urls.ts`. **Não é fatal** — não tratar como falha de pipeline. |
   > **Exit 3 (#2316):** mensagem stderr: `[substitute-image-urls] ERRO: HTML de input está desatualizado`. Ação: re-renderizar e re-substituir. Ver `newsletter-prerender.md` §1.3 para o exit-code table completo (inclui o exit 4, merge tag de ESP no HTML neutro, #13568: abortar).

2a-kit. **Render de MEDIÇÃO do canal Kit (#6506) — sempre roda.** `npx tsx scripts/render-kit-html-preview.ts {EDITION_DIR}/` gera `_internal/newsletter-final-kit.html`, que o invariante `kit-html-too-large` mede (clipping de 102 KB do Gmail). Zero rede. Exit 1 → logar warn e continuar.

2b. **Servir preview LOCALMENTE via `serve-preview.ts` (#3546 — substitui o Worker Cloudflare no caminho de REVISÃO).** Serve o HTML LOCALMENTE (loopback, `http://127.0.0.1:{porta}/...`) com imagens embutidas em `data:` URI via `embed-images-base64.ts` (por que nem Worker nem Artifact: `docs/orchestrator-stage-narrative-history.md#stage-4-preview-local-3546`). **Nunca chamar `upload-html-public.ts` neste passo** — esse script fica reservado ao upload REAL que a Etapa 5 refaz independentemente no dispatch (`docs/archive/beehiiv-playbook.md` §5.2 Fase 3, registro histórico, sobre `newsletter-final.html` intacto, sem a variante embedded).

    Gerar a variante embedded (`newsletter-final.html` fica intacto, com a merge tag de identidade do voto — `{{poll_token}}`, #4487; era `{{email}}` — preservada pro paste real da Etapa 5):
    ```bash
    npx tsx scripts/embed-images-base64.ts --require-all-embedded \
      --html {EDITION_DIR}/_internal/newsletter-final.html \
      --images {EDITION_DIR}/06-public-images.json \
      --edition-dir {EDITION_DIR}/ \
      --out {EDITION_DIR}/_internal/newsletter-final-embedded.html
    ```
    `missing` indica arquivo local ausente; `remaining_remote` lista os src HTTP(S) restantes (#13928). Exit 1 bloqueia servir/republicar esse preview: corrigir os arquivos ausentes ou re-renderizar o HTML com o `06-public-images.json` atual (especialmente após regenerar/upload de imagens), embutir novamente e só seguir com exit 0. A mesma regra vale nos passos de re-serve abaixo.

    Servir localmente em background (porta efêmera) e persistir `{newsletter_url}` + PID (pra teardown em §4e):
    ```bash
    npx tsx scripts/serve-preview.ts \
      --file {EDITION_DIR}/_internal/newsletter-final-embedded.html --port 0 --watch --edition {AAMMDD} \
      --persist-to {EDITION_DIR}/_internal/04-newsletter-url.json --field newsletter_url --detach
    ```
    **`--watch` e `--detach` são obrigatórios e o comando roda em FOREGROUND — NUNCA com `run_in_background: true` nem `&` (#8123, #9678).** O `--detach` sobe o servidor desanexado e sai em ~1-2 s com o JSON do filho; ler `newsletter_url` (e `newsletter_url_pid`, pro teardown) de `04-newsletter-url.json` para `{newsletter_url}`. Em modo `local`, pode-se navegar o Chrome do editor para a URL; se navegar, persistir o `tabId` (→ fallback §4b step 2b). Em `cloud`, só logar a URL.

    **Publicar a variante embedded como Artifact em paralelo ao preview local (#6003), nunca no lugar dele — SEMPRE, e SEMPRE os DOIS (newsletter aqui + social no step 3), #9678:** `Artifact(file_path: "{newsletter_embedded_realpath}", title: "Newsletter {AAMMDD}", description: "Preview da edição diária para revisão", favicon: "📰")` e persistir a URL como `newsletter_artifact_url` em `04-newsletter-url.json`: `node -e "const p='{EDITION_DIR}/_internal/04-newsletter-url.json';const j=JSON.parse(require('fs').readFileSync(p,'utf8'));j.newsletter_artifact_url='{artifact_url}';require('fs').writeFileSync(p,JSON.stringify(j,null,2));"`. Falha da tool é warning-only: seguir com o campo vazio. **`file_path` é sempre o caminho REAL (#15018):** `data/` é junção/symlink para o Drive e a tool `Artifact` recusa o caminho que passa por ela. Resolver antes de cada publicação e usar a saída como `file_path`: `node -e "process.stdout.write(require('fs').realpathSync.native(process.argv[1]))" {EDITION_DIR}/_internal/newsletter-final-embedded.html` → `{newsletter_embedded_realpath}` (no step 3, o mesmo comando sobre `{EDITION_DIR}/_internal/social-preview-embedded.html` → `{social_embedded_realpath}`).

3. Pre-render do social preview HTML + servir localmente (mesmo padrão do step 2b acima):
   ```bash
   npx tsx scripts/probe-instagram-comment-scope.ts --edition-dir {EDITION_DIR}/  # #11750: só leitura, fail-soft — o token do Worker comenta? grava _internal/instagram-comment-scope.json; sem prova, preview do 4º post do Instagram mostra a linha da bio (igual ao publish)
   # #1800: --images é OBRIGATÓRIO — sem ele o preview sai sem imagens.
   npx tsx scripts/render-social-html.ts --md {EDITION_DIR}/03-social.md --out {EDITION_DIR}/_internal/social-preview.html --images {EDITION_DIR}/06-public-images.json

   # Variante embedded (data: URI) — mesmo script/motivo do step 2b.
   npx tsx scripts/embed-images-base64.ts --require-all-embedded \
     --html {EDITION_DIR}/_internal/social-preview.html \
     --images {EDITION_DIR}/06-public-images.json \
     --edition-dir {EDITION_DIR}/ \
     --out {EDITION_DIR}/_internal/social-preview-embedded.html

   # Servir localmente em background, persistir social_preview_url + PID.
   npx tsx scripts/serve-preview.ts \
     --file {EDITION_DIR}/_internal/social-preview-embedded.html --port 0 --watch --edition {AAMMDD} \
     --persist-to {EDITION_DIR}/_internal/05-social-preview.json --field social_preview_url --detach
   ```
   Se o Chrome do editor for navegado para `{social_url}`, persistir `social_preview_url_tab_id` em `05-social-preview.json` (#3700). **Artifact obrigatório, o par do da newsletter (#9678):** `Artifact(file_path: "{social_embedded_realpath}", title: "Social {AAMMDD}", description: "Preview dos posts sociais para revisão", favicon: "📱")` e persistir a URL como `social_artifact_url` em `05-social-preview.json` (mesmo `node -e` do step 2b, trocando arquivo e campo). Warning-only.

3b. **Doc editável no Claude Docs (#9964) — SÓ A PEDIDO DO EDITOR desde o #14116.** Na preparação do gate a criação NÃO roda. `auto_approve = true` (`--no-gates`): nunca criar; se `_internal/04-docs-gate.json` já tem `doc_url` de sessão anterior, rodar `npx tsx scripts/stage4-docs-sync.ts disable --edition-dir {EDITION_DIR} --reason "auto_approve"` (senão o `check` do §4e trava). Resposta `doc` no gate (§4d), resume com `doc_url` já gravado, sync desligado ou religar: → fallback §4b step 3b (render, criação pelo conector, `set-url`, fail-soft).

4. close-poll (set gabarito — idempotente):
   ```bash
   npx tsx scripts/close-poll.ts --edition {AAMMDD}
   ```

5. **Pre-dispatch invariants (#1007 Fase 1).** (A medição do tempo do USE MELHOR, `refresh-use-melhor-tempo.ts`, foi aposentada no #14718: o USE MELHOR não mostra mais tempo estimado.) ANTES, re-auditar o intake de newsletters logo antes dos invariantes (#12188; o invariante `newsletter-intake` compara o hash de conteúdo das entradas): `npx tsx scripts/audit-newsletter-intake.ts --edition {AAMMDD} --edition-dir {EDITION_DIR}`. Depois: Validar que `06-public-images.json` está populado e env vars críticas estão setadas:
   ```bash
   npx tsx scripts/check-invariants.ts --stage 4 --edition-dir {EDITION_DIR}/
   ```
   Exit 1 = pausar com violations no stderr; o editor corrige e re-roda. Warning nunca pausa e vai para o `{violations_block}` do gate (§4d); error segue o conserto da própria mensagem do invariante. O que cada invariante acusa (crop, Noite Estrelada, card 4:5, carrossel, render warnings, `max-content-items`, erro intencional): → fallback §4b step 5. **Esta chamada roda ANTES do editor ver o gate; §4e re-roda `intentional-error-present-in-final` logo antes do sentinel (#7243).**

  - **`image-starry-night-detected` (#10312), `source-not-read` (#12258, #13884) e `paywall-destaque-conditions` (#12537) têm tratamento próprio, interativo e em `auto_approve`:** quando acusarem, antes de agir ler → fallback §4b step 5. Nunca registrar aceite (`ack-source-not-read.ts`) sem a resposta do editor; em `auto_approve` o exit 1 para a edição com halt banner, nunca segue para a Etapa 5. Antes do halt (#10346) por `image-starry-night-detected`: se a mensagem sugerir `--estilo-regen-plan`, rodar o loop do plano (§4d.1a) e re-rodar os invariantes; halt só se o erro persistir.
  - **Snapshot pós-Stage 4 pre-render para derivação de pedidos editoriais (#5731).** Após o pre-render completo e validação de invariantes, criar snapshots dos HTMLs finais para permitir derivação determinística posterior de mudanças no pré-render:
    ```bash
    npx tsx scripts/derive-editor-requests.ts snapshot-stage4 --edition {AAMMDD}
    ```
    Exit code handling: `0` = snapshots criados; `!=0` = logar warn, não bloquear.

### 4c. Montar resumo consolidado da edição

Coletar e organizar todas as informações da edição final para apresentar ao editor. **Reusar os validate-*/lint-* existentes** para gerar o relatório — nada novo aqui, apenas consolidação.

**4c.1 — Destaques + títulos + links:**
- Ler `_internal/01-approved.json` para os destaques aprovados (D1, D2, D3) com `url`, `category`, `score`.
- Ler `02-reviewed.md` para extrair os títulos escolhidos (1 por destaque após poda) e os URLs no corpo final.
- Verificar acessibilidade dos 3 URLs principais (simples HEAD request, ~3s). **#5585: o script só aceita argumentos posicionais** (`<urls.json | url1,url2,...> [out.json] [--bodies-dir ...] [...]`) — `--urls`/`--out` NÃO existem e quebram o parser (o valor de `--urls` cai malformado como positional); `/dev/null` também não funciona no Windows/Git Bash, usar um path real de scratch:
  ```bash
  npx tsx scripts/verify-accessibility.ts "{url1},{url2},{url3}" "{EDITION_DIR}/_internal/verify-accessibility-4c1.json"
  ```
  Capturar `verify_verdict` (accessible/inaccessible/timeout) para cada URL. Inacessível = mostrar ⚠️ no resumo mas não bloquear.

**4c.1b — URL prevista do bloco WhatsApp (#4570):** computar a URL EXATA que já está baked-in no HTML do bloco WhatsApp (dentro do D1, #5152), pra conferência do editor ANTES de aprovar — ela depende de `seoSlug(título_d1)` bater com o slug real do post, o que só é possível de garantir no Stage 6 (post ainda não existe aqui), então esta linha é só PREVISÃO/conferência visual:
  ```bash
  npx tsx scripts/stage4-d1-previews.ts --edition-dir {EDITION_DIR} --edition {AAMMDD}
  ```
  O script (#15195) lê o D1 de `02-reviewed.md` e imprime UMA linha JSON com `whatsapp_url` (`buildWhatsappEditionUrl`) e `meta_description_suggestion` (usada no §4c.1c, sem rodar de novo). Exit 1 = `02-reviewed.md` ausente ou sem DESTAQUE 1: o valor fica indisponível, nunca vazio em silêncio. Nunca `npx tsx -e` multilinha: no Windows (`npx.cmd`) sai 0 sem executar nada.
  Capturar `whatsapp_url` como `{whatsapp_url}` e **persistir em disco (#5414)** — um corte de contexto entre este passo e o gate (§4d) não pode perder o valor:
  ```bash
  npx tsx scripts/lib/stage4-capture-state.ts --edition-dir {EDITION_DIR} --whatsapp-url "{whatsapp_url}"
  ```
  Incluído no gate (§4d), que lê de volta deste arquivo. Se o editor mudar o título do D1 via "ajustar" (§4d.1), recomputar E regravar antes de re-apresentar o gate (mesma cascata de re-render já disparada pela mudança de título).

**4c.1c — Sugestão de meta description do D1 (#5101 item 2).** A sugestão (`buildMetaDescriptionSuggestion`, pura, determinística, sem LLM) já sai no campo `meta_description_suggestion` da linha JSON do `stage4-d1-previews.ts` do §4c.1b (#15195), lida do corpo do D1 em `02-reviewed.md`.
  Capturar como `{meta_description_suggestion}` e **persistir em disco (#5414)**, mesmo motivo do §4c.1b acima:
  ```bash
  npx tsx scripts/lib/stage4-capture-state.ts --edition-dir {EDITION_DIR} --meta-description-suggestion "{meta_description_suggestion}"
  ```
  (String vazia é valor legítimo: gravar.) Incluído no gate (§4d), que lê de volta deste arquivo. Informativo: trocar o preview text em produção é decisão do editor (→ fallback §4c.1c). Vazio → `⚠️ sugestão indisponível`, sem bloquear.

**4c.2 + 4c.2b num processo só (#14599) — caminho normal:**
```bash
npx tsx scripts/stage-4-checks-run.ts --edition-dir {EDITION_DIR}
```
Roda, na ordem e com os argumentos dos comandos avulsos abaixo, os 9 passos de §4c.2 e §4c.2b (`validate-lancamentos`, `domain-diversity`, `amazon-affiliate-tags`, `newsletter-lint`, `erro-intencional-placeholder`, `intentional-error-flagged`, `social-lint`, `humanizer-check`, `humanizer-provenance`), cada um com o mesmo código do script avulso no mesmo processo. Com `--no-gates`, acrescentar `--headless` (vira o `--headless true` do `intentional-error-flagged`). JSON no stdout: `{ code, partial, only?, steps: [{ id, exit, status, json | stdout, stderr }], fixes: [{ id, exit, action }], gateNotes }`; `exit`, `json` e `stderr` de cada passo são os do comando avulso, e a regra de cada falha continua a desta seção e de §4c.2b, indexada pelo `id`. Codes:
- `0` → nenhum passo GATE-BLOCKING falhou. `gateNotes` (warn-only dos agregadores, `⚠️` do stderr de passo que passou, como não-produto do `validate-lancamentos` e categoria do erro intencional, tics de IA do exit 2 do humanizador, linhas da proveniência do social com ⚠️ nas seções `NÃO`/`PENDENTE`/aceita sem prova) vai ao resumo do gate e ao `{violations_block}`.
- `3` → **GATE-BLOCKING:** NÃO montar o gate. `fixes[]` traz os `id` (no `humanizer-check`, exit 1 ou 2 como em §4c.2b); corrigir pela regra do `id` e re-rodar só esses passos com `--only id,id`, até `0`.
- `1`, runner ausente ou saída que não é JSON → fallback: rodar os comandos avulsos abaixo, um por um (`--spawn` refaz o runner com um processo por passo, para diagnóstico).

**`--only` é parcial (`partial: true`):** o `code` dele vale só para os passos pedidos e o `gateNotes` sai incompleto. A ÚLTIMA execução antes de montar o gate é sempre o runner COMPLETO (sem `--only`); só o `code: 0` dela libera o gate, e só os `gateNotes` dela vão ao resumo.

**O runner não substitui os passos incondicionais desta seção.** No caminho normal continuam obrigatórios, logo depois do runner: os avisos de recorrência dos invariantes do Stage 4 (`fact-recurrence`, `story-twice-in-edition`, `theme-cross-source-repeat`, `study-source-recurrence`, `story-continuation`) e a leitura de `same_fact_warnings`, `_internal/01-same-fact-removed.json`, `_internal/01-same-fact-demoted.json` e `_internal/01-generic-study-demoted.json` (com o `{generic_study_questions_block}`), descritos no parágrafo do agregador abaixo. "Fallback" ali vale só para os comandos do bloco `bash`.

**4c.2 — Lints consolidados (comandos avulsos: fallback do runner e debug de um check):**
```bash
npx tsx scripts/validate-lancamentos.ts {EDITION_DIR}/02-reviewed.md
npx tsx scripts/validate-domain-diversity.ts {EDITION_DIR}/02-reviewed.md
npx tsx scripts/validate-amazon-affiliate-tags.ts {EDITION_DIR}/02-reviewed.md --audience diaria
npx tsx scripts/lint-newsletter-md.ts --stage 4 --json --edition-dir {EDITION_DIR}
```
(#5416) O último comando é o agregador de `lint-newsletter-md.ts`: JSON `{ stage: 4, passed, checks: [{ id, source_issue, severity, ok, result }] }`; `passed` já reflete "nenhum `gate-blocking` falhou". Para cada `checks[]` com `ok:false`: `gate-blocking` → ❌ e **ler a entrada do `id` no catálogo** (→ fallback §4c.2, rationale e ação por check) antes de corrigir; `warn-only` → ⚠️ no `{violations_block}`, nunca bloqueia. `url-bucket`, `md-exists`, `erro-intencional-placeholder` e `intentional-error-flagged` têm invocação própria (fallback §4c.2). Avisos de recorrência dos invariantes do Stage 4 vão ao `{violations_block}`, warn-only, o editor decide o corte e nada é removido sozinho: `fact-recurrence` (#11083), `story-twice-in-edition` e `theme-cross-source-repeat` (#11496; mensagem sem 🚨 = ⚠️ conferência, #11517) e `study-source-recurrence` (#11763) como 🚨; `story-continuation` (#11897) como ℹ️. **Passo incondicional — `same_fact_warnings` (#9216, resíduo do #9100), WARN-ONLY, roda sempre (não é check do agregador, não depende de nenhum `id` falhar):** com Stage 1 em `--no-gates` o `🚨 MESMO FATO` do gate 1 não aparece; ler `_internal/01-highlight-theme-check.json` (campo `same_fact_warnings`; ausente/ilegível = ignorar) e listar como 🚨 no `{violations_block}` os itens cujo `item_url` ainda está em `02-reviewed.md` (item_title + matched_edition + matched_title). Nunca bloqueia. **Desde #9386**, ler também `_internal/01-same-fact-removed.json` (campo `removed[]`; ausente = ignorar): itens de RADAR/LANÇAMENTOS que o Stage 1 em `--no-gates` REMOVEU do pool por MESMO FATO — listar como 🗑️ no `{violations_block}` (bucket + title + matched_edition + matched_title), para o editor reverter se for follow-up legítimo. **#13844:** o mesmo log inclui remoções contra os destaques finais da edição (`scope: "current-edition"`), também em USE MELHOR e no modo com gate 1. Apresentar todas; se o editor pedir restauração, recolocar `removed[].item` integralmente no bucket indicado do approved e reinserir o item na seção correspondente de `02-reviewed.md` antes de regenerar a prévia. Nunca reaplicar a remoção após essa decisão no gate 4. **Desde #9100**, ler também `_internal/01-same-fact-demoted.json` (campos `demoted[]` e `kept[]`; ausente = ignorar): `demoted[]` lista como ⬇️ no `{violations_block}` os candidatos REBAIXADOS do destaque no Stage 1 por repetirem fato dos D1–D3 recentes (title + from_rank + bucket + match.matched_edition + match.matched_title) — seguem no pool, o editor pode promovê-los de volta; `kept[]` lista como 🚨 os repetidos que ficaram no destaque por falta de substituto. Item que já sai como ⬇️ (URL em `demoted[]`) não ganha também o 🚨 do `same_fact_warnings` — um aviso por item. **Desde #9462**, ler também `_internal/01-generic-study-demoted.json` (campos `applied`, `demoted[]`, `kept[]`; ausente/ilegível = ignorar): com `applied: true`, listar cada `demoted[]` como ⬇️ ESTUDO/CASE GENÉRICO no `{violations_block}` (title + from_rank + bucket + signals + replaced_by) — saiu do destaque no Stage 1 e segue no pool, o editor promove de volta se houver fato novo; `kept[]` como ⚠️ (genérico que ficou por falta de substituto ou por ser o único negativo). Com `applied: false` (flag desligada, modo sombra), `demoted[]` NÃO vai para o `{violations_block}`: vira a pergunta explícita sim/não por item no TOPO do gate (`{generic_study_questions_block}`, §4d, #9673) — perdida no meio dos avisos o editor não responde. Nunca bloqueia.

`validate-domain-diversity.ts` (#5735) e `validate-amazon-affiliate-tags.ts --audience diaria` (#8059): **GATE-BLOCKING** quando exit 1 — NÃO montar o gate; ler o `stderr` e corrigir (excedente de domínio; link Amazon sem `tag=`, com tag de outra audiência ou encurtado) antes de re-rodar até exit 0 (→ fallback §4c.2).

`erro-intencional-placeholder` e `intentional-error-flagged` (#2078, #3489, #5566): fora do agregador. Se o Stage 2 deixou passar, rodar os dois aqui, **GATE-BLOCKING**, antes de montar o gate:
```bash
npx tsx scripts/lint-newsletter-md.ts --check erro-intencional-placeholder --md {EDITION_DIR}/02-reviewed.md
npx tsx scripts/lint-newsletter-md.ts --check intentional-error-flagged --md {EDITION_DIR}/02-reviewed.md [--headless true]
```
`--headless true` com `--no-gates` (#8897). Exit 1 em qualquer um = placeholder pendente: antes de PROPOR um candidato, aplicar `context/editorial-rules.md` §10 e o "Filtro de segurança ao PROPOR candidatos" (#3808) de `orchestrator-stage-2.md` (→ fallback §4c.2: formato da proposta, re-rodar até exit 0).

Demais `id` do agregador — GATE-BLOCKING: `secondary-items-have-summary`, `secondary-item-coherence` (aspas; reticência fabricada é warn-only), `no-untranslated-summary`, `video-links-are-youtube`, `section-links-resolve`, `no-xml-artifacts`, `banned-lexicon`, `orphan-box-in-gap`; WARN-ONLY: `snippet-staleness` (e `agradecimento-hardcoded`), `title-publisher-suffix`, `title-trailing-period`, `no-trailing-ellipsis`, `pool-summary-quality`, `mid-sentence-ellipsis`, `radar-summary-matches-title`, `title-mentions-ia`, `stacked-intro-callouts` (o agregador o reporta como `gate-blocking`: vale o `severity` do JSON). Rationale, ação e formato de exibição de cada um: → fallback §4c.2.

**Erro intencional ainda placeholder ao montar o gate (#5566):** se algum dos 5 campos de `_internal/intentional-error.json` ainda contém `{PREENCHER}`, o Stage 2 pulou a declaração. Antes de propor um candidato, → fallback §4c.2 erro intencional placeholder (`propose-intentional-error-candidate.ts` primeiro; com `candidate: null`, `--list-recent` e `--check-wrong`/`--check-correct` antes de montar à mão; 2 regras + 3 diretrizes; nunca tratar histórico ilegível como "sem repetição"). Preencher os campos antes de aprovar o gate.

**4c.2b — Lint social + consistência post_pixel + sentinel humanizador (#2145, #2279)** (no runner de §4c.2: passos `social-lint`, `humanizer-check` e `humanizer-provenance`; os comandos abaixo são o fallback):
```bash
npx tsx scripts/lint-social-md.ts --stage 4 --json --edition-dir {EDITION_DIR}
```
(#5416) Agregador de `lint-social-md.ts`: mesmo JSON do §4c.2. Todos os `id` deste stage são `gate-blocking`: cada `checks[]` com `ok:false` é ❌ e não deixa aprovar (`sim`) até o lint ficar verde. `id`s: `post_pixel-matches-d1` (#1861), `no-xml-artifacts` (#4118), `banned-lexicon` (#7260), `curto-x-weight` (#10180: o mesmo cálculo é invariante do Stage 4 e o sentinel recusa post do `# Curto` acima de 280; encurtar só aquele post e regravar o selo), `no-antithesis-reveal` (#2526) e `no-trailing-editorial-hook` (#2658). Rationale e ação de cada um: → fallback §4c.2b.

**Guard determinístico do humanizador social (#2279, #2529):**
```bash
npx tsx scripts/check-humanizer-social.ts --check --edition-dir {EDITION_DIR}/
```
Exit code handling:
- `0` → humanizador rodou e `03-social.md` não foi editado depois. Continuar.
- `1` → **GATE-BLOCKING:** sentinel ausente — humanizador não rodou no social ou sentinel não foi gravado. Ação: re-rodar humanizador, depois `--write`, antes de aprovar.
- `2` → **GATE-BLOCKING:** `03-social.md` foi editado/reordenado após humanização (hash diverge — caso real: edição inline em §4d.1 ou reorder de destaques).

  **#2529:** no exit 2 o guard roda `lintAntithesisReveal` sozinho. Stderr com `⚠️  TICS DE IA DETECTADOS` → incluir os tics no `{violations_block}` como `⚠️ Social editado pós-humanizador acusa tics de IA (lista abaixo) — considere re-humanizar`; só `ℹ️  Lint de tics: nenhum tic detectado` → informar ao editor. Informativo; o bloqueio dos tiques vem dos lints explícitos de §4c.2b (→ fallback §4c.2b).

  **Re-selar ou re-humanizar antes de aprovar** (exit 2, com ou sem tics) — **§4d.1 passo 6** (`orchestrator-stage-4-gate.md`; receita K): correção pequena do editor/pipeline usa `--reseal-surgical` (passo 6.0, #13929); o resto, SCOPED/FULL-FILE (#3446). O `{ legacy, changed_sections }` do `--check` acima serve direto.

**Proveniência do social no resumo do gate (#11534):** a cada apresentação, rodar `npx tsx scripts/check-humanizer-social.ts --provenance --edition-dir {EDITION_DIR}/` e incluir as linhas do stderr no resumo; seção com `NÃO`, `PENDENTE` ou `aceita sem prova (--unproven-ok)` vai como ⚠️ nomeando a seção. **Clarice pendente** (invariantes `clarice-pending` da newsletter, #12257, e `social-clarice-pending`, #13848, warnings): o banner `{clarice_unavailable_block}` no topo do resumo (#15133, cópia literal do `render` de `stage4-newsletter-blocks.ts`, conferida pelo `check`), com o desfecho do `resume` de §4a; o editor decide entre aprovar sem a Clarice ou esperar a API. Não rodar o `resume` aqui; "Esperar a API" = voltar ao §4a, `resume` de novo (`--retry-now` se a última tentativa foi há menos de 20 min) e, com exit 0/13, refazer do §4b em diante (→ fallback §4c.2b proveniência).

**4c.3 — Imagens geradas:**
- Listar `04-d1-2x1.jpg`, `04-d2-2x1.jpg`, `04-d3-2x1.jpg` e os cards `04-d{N}-4x5.jpg` com tamanhos (bytes; o 1:1 deixou de ser gerado no #12226) e, por destaque, quantos dos 4 slides do carrossel do Instagram existem (`04-d{N}-carousel-{p1,p2,p3,cta}-4x5.jpg`, #6005 Parte B) — são 12 imagens por edição de 3 destaques que, sem esta linha, o editor só veria depois de publicadas (#6064 item 3). Formato sugerido: `d1: 4/4 · d2: 4/4 · d3: 4/4 (capa = 04-d{N}-4x5.jpg)`; contagem parcial significa que aquele destaque publica como post single-image (carga tudo-ou-nada, `resolveCarouselImageUrls`) — cruzar com o warning `carousel-upload-incomplete` do `{violations_block}`.
- URL pública no Worker KV: `{newsletter_url}` (capturada em §4b step 2b).

**4c.4 — Social preview:**
- Social preview URL: `{social_url}` (de `_internal/05-social-preview.json`).
- Ler `03-social.md` para exibir os títulos dos 3 textos genéricos (d1/d2/d3, #3991 — texto único LinkedIn/Facebook/Instagram) + `## um` (4º post, #9568; `post_pixel` só em edição antiga) em tabela.

**4c.5 — Diffs vs fonte (#1694 — novo no Stage 4):**
- Comparar os títulos finais em `02-reviewed.md` com os títulos originais em `_internal/01-approved.json` para mostrar se houve mudança editorial.
- Informativo — sem bloqueio.

**4c.6 — Fact-check de claims (#2455):**

Disparar o subagente `fact-checker` em paralelo com (ou logo após) os lints acima:

```bash
# 1. Validar pré-condições e obter parâmetros para o subagente:
npx tsx scripts/run-fact-checker.ts --edition-dir {EDITION_DIR}/
```

Em seguida, despachar o subagente `fact-checker` via Agent tool com os parâmetros:
```
Agent("fact-checker", {
  newsletter_path: "{EDITION_DIR}/02-reviewed.md",
  social_path: "{EDITION_DIR}/03-social.md",
  approved_json_path: "{EDITION_DIR}/_internal/01-approved.json",
  out_path: "{EDITION_DIR}/_internal/fact-check.json"
})
```

**Escopo (#14035): seguir o que o passo 1 imprime.** `COMPLETO`: dispatch acima. `PARCIAL`: dispatch com `units: [lista]` e `out_path` `_internal/fact-check.partial.json`; passo 2 com `--merge-partial`; `recusado` (exit 4 do composto): passo 1 com `--full`, refazer completo. `NENHUMA`: só o passo 2. Contrato: `docs/fact-check-incremental.md`.

**Write com ENOENT (#5083):** o subagente pode gravar o JSON no scratchpad dele; passar o path reportado em `--copy-from` no passo 2. **Erro de API/rede no dispatch do Agent (#8996):** 1 retry automático do mesmo dispatch; falhou de novo, montar a mensagem com `npx tsx scripts/run-fact-checker.ts --unavailable-message --reason "{erro}" --network-error` (não-bloqueante; → fallback §4c.6).

Após o subagente concluir, o passo 2 é um comando composto (#14116): numa chamada, `run-fact-checker.ts --input-json … --check-blocking` (#4361; formata o gate summary), o autofix de §4c.6b e as re-checagens de §4c.6c. Uma linha JSON no stdout: `fact_check.summary` (seção do gate) e `.stderr`, `autofix`, `rerender` (`newsletter`/`social`), `checks[]`.
```bash
# 2. Check-blocking + autofix + re-checagens pós-autofix:
npx tsx scripts/stage4-factcheck-post.ts --edition-dir {EDITION_DIR}/ [--merge-partial] [--copy-from {path}]
```

**Exit code handling** (o composto devolve um exit por desfecho; os comandos individuais citados nesta seção seguem válidos como fallback):
- `0` → incluir `fact_check.summary` na seção `━━━ FACT-CHECK` do gate e seguir para §4c.6b.
- `2` → **GATE-BLOCKING (#4361):** claim `NOT_FOUND_IN_SOURCE` não-superlativo. **NÃO montar o gate ainda.** Ler os claims no stderr, reescrever/remover o claim de `02-reviewed.md`/`03-social.md` ou registrar outra fonte da mesma história com `npx tsx scripts/add-destaque-source.ts --edition-dir {EDITION_DIR}/ --destaque N --url {URL}` (nunca editar `d{N}.txt` à mão, #11531), e re-rodar o fact-checker até o composto sair `0` ou `1`.
- `3` (`FACT-CHECK DEFASADO (#11685)` em `fact_check.stderr`) → **NÃO montar o gate ainda:** re-despachar o `fact-checker` **uma única vez** e rodar o passo 2 de novo; ainda exit 3 → gate com `⚠️ Fact-check defasado — verificar manualmente antes de publicar.` no lugar do bloco.
- `1` (demais casos) → `⚠️ Fact-check indisponível: {motivo do stderr}` no gate. **Não bloquear.**
- `4` → `--merge-partial` recusado (#14035): passo 1 com `--full` e refazer completo.
- `5` → o autofix quebrou uma re-checagem de §4c.6c.
- `7` → autofix ilegível ou falhou depois de gravar (#14174): bloqueia; re-rodar o autofix, conferir o diff.

Detalhe de cada exit e do carimbo DEFASADO (#11671): → fallback §4c.6. **`auto_approve = true`:** executar normalmente, pular só a apresentação; exit 2, ou exit 3 que persiste depois do re-despacho, → halt banner, nunca seguir para a Etapa 5.

**4c.6b — Auto-fix de DIVERGENT determinístico (#2598, estendido a social em #3224):**

O composto do passo 2 (§4c.6) já aplicou as correções automáticas de claims `DIVERGENT` com `suggested_fix` (`apply-factcheck-autofix.ts --edition-dir {EDITION_DIR}/`, mesmo script, só que rodado por ele): o desfecho está em `autofix` do JSON e em `_internal/fact-check-autofix.json`. `autofix.code` = `1` com o composto em exit 0 → logar warn; seguir sem auto-fix (não bloqueia o gate).

**Re-render obrigatório quando o autofix mudou texto:** `rerender.newsletter` (`applied > 0`, #2617) → re-renderizar `newsletter-final.html` e o preview de medição do Kit, re-servir o preview local (stop-old → embed → serve-new, com `--detach` em foreground) e re-publicar o Artifact ANTES de montar o gate; `rerender.social` (`social_modified === true`, #3224) → o mesmo para o social preview. Comandos exatos: → fallback §4c.6b. O autofix regrava sozinho o selo do humanizador; `humanizer-social-check` de `checks[]` ≠ 0 → tratar como o exit 2 de §4c.2b. **Resíduo (#9400):** `summary.social_residual > 0` → listar as seções de `entries[].social_residual_sections` no gate.

**4c.6c — Re-validar lints estruturais pós-autofix (#3306):**

O composto do passo 2 (§4c.6) re-roda SOMENTE os lints do arquivo que o autofix tocou (`callout-placement` na newsletter; `post_pixel-matches-d1`, `linkedin-page-link`, `platform-headers-unicos`, `no-antithesis-reveal`, `no-trailing-editorial-hook` no social) e devolve cada um em `checks[]`. Exit `0` → continuar. **Exit `5` → GATE-BLOCKING, também em `auto_approve`:** NÃO montar o gate; corrigir cirurgicamente (#495) o que a correção quebrou, re-rodar o lint até `0`, re-humanizar e re-selar se tocou o social, re-renderizar (→ fallback §4c.6c).

**O que é auto-corrigido:** só claims `DIVERGENT` com `suggested_fix`, scoped ao bloco do destaque, nunca superlativo, nunca `NOT_FOUND_IN_SOURCE`, nunca o destaque do erro intencional declarado (→ fallback §4c.6b).

**No gate:** apresentar como "já corrigido (diff X→Y) — confirme ou reverta". Se `fact-check-autofix.json` mostra `summary.applied > 0`, incluir bloco no gate (antes do `{fact_check_block}`):

```
━━━ FACT-CHECK AUTO-CORRIGIDO (#2598/#3224) ━━━━━
  ✅ {N} correção(ões) aplicada(s) automaticamente:
    D{N} [{tipo}] "{texto_original}" → "{suggested_fix}" ({arquivo(s)})
  Para reverter: editar o arquivo e usar a opção "ajustar" no gate.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

**Resíduo (#9400), independente de `applied`/`social_modified`:** se `summary.social_residual > 0`, mostrar no gate (mesmo sem nenhuma correção aplicada) a linha `⚠ Claim ainda presente com outra redação em 03-social.md: {seções} — corrigir à mão` para cada entry com `social_residual_sections`. Em `--no-gates`, registrar essas seções no relatório da edição.

`{arquivo(s)}` = `entry.files_modified.join(", ")` — `newsletter`, `social`, ou `newsletter, social`. Isso já deixa explícito no gate quando uma correção social foi aplicada, sem bloco separado — se `social_modified === true`, acrescentar uma linha informativa: `📱 Social também corrigido — preview social republicado.`

**4c.6d — Critic pass social opcional (#4505 item 3):** `npx tsx scripts/run-social-critic.ts --edition-dir {EDITION_DIR}/`. Exit `2` (desabilitado; `social_critic_pass.enabled` tem default `false`) → pular sem log nem menção no gate; exit `1` → logar warn e pular; exit `0` → `Agent("social-critic", {...})` e formatação em `{social_critic_block}` (→ fallback §4c.6d). Warning-only, nunca bloqueia, inclusive em `auto_approve`.

**4c.7 — Boxes de divulgação: o que foi aplicado + ranking de apoio (#4354/#4626):**

**#4626 — a seleção dos slots 1/2/3 já ACONTECEU no Stage 2** (`resolveBoxesForEdition` dentro de `stitch-newsletter.ts`, automática por padrão — ver §2 de `orchestrator-stage-2.md`). Este passo só EXIBE o que foi decidido, não decide nada aqui. Ler `_internal/box-selection.json` (gravado pelo Stage 2; ausente em edições retomadas de um checkpoint anterior ao #4626 — nesse caso, pular esta exibição sem erro) e montar 1 linha por slot:

- `mode: "auto"` → `Slot N: {nome do snippet} — auto-selecionado (score {score}, {editionsAppeared} edições{, tendência de queda se trend.declining}).`
- `mode: "pinned"` → `Slot N: {file} — pinado manualmente (boxes_divulgacao_auto.pinned_slots).`
- `mode: "scheduled-pin"` (#14334) → `Slot N: {file} — pin com data marcada (boxes_divulgacao_auto.scheduled_pins).` Os `exclude_files` desse pin não saem em outro slot desta edição.
- `mode: "fallback-no-candidates"` → `Slot N: {file} — mantido (sem dado suficiente pra seleção automática ainda).` · `mode: "fallback-ineligible"` (#9155) → `Slot N: vazio — fallback {rejectedFile} recusado ({rejectReason}: audiencia = outro canal, evento/duplicado = repete outro slot).`
- `mode: "disabled"` com `file` preenchido → `Slot N: {file} — seleção automática desligada (boxes_divulgacao_auto.enabled=false).` · `mode: "disabled"` com `file: null` (#9195) → slot INATIVO nesta edição, não automação desligada: slot 2 → `Slot 2: inativo nesta edição (sem D3).` (edição de 2 destaques, #9175); slot 3 → `Slot 3: eliminado (#6748).` Nunca imprimir `null` nem "seleção automática desligada" nesse caso.

Rodar também `scripts/box-click-report.ts` — ranking bruto de cliques por box nas últimas edições (contexto adicional, mesmo sem decidir nada):

```bash
npx tsx scripts/box-click-report.ts --last 20
```

Incluir os dois na seção `━━━ BOXES DE DIVULGAÇÃO` do gate (§4d): primeiro o aplicado (`box-selection.json`), depois o ranking. Informativo, nunca bloqueia; override do editor = editar o box em `02-reviewed.md`. Falha do `box-click-report.ts` ou `box-selection.json` ilegível → `⚠️ Recomendação de boxes indisponível: {motivo}.` e seguir (→ fallback §4c.7).

**4c.8 — REMOVIDO (#7402).** Nada a exibir aqui (histórico: `docs/orchestrator-stage-narrative-history.md#stage-4-4c8-rampa-gmail-removida`).

**4c.9 — Refresh tardio (#9370) — informativo, nunca bloqueia, nunca altera a edição.** Por último em §4c: `npx tsx scripts/late-refresh-candidates.ts --edition-dir {EDITION_DIR}/` → stdout = `{late_refresh_block}` (relatório em `_internal/04-late-refresh.json`; exit ≠ 0 = `⚠️ Refresh tardio indisponível`). Incluir algo é decisão do editor (`ajustar`, ou §4d.1b se for destaque). **4c.10 — Títulos do D1 no YouTube (#12552) — informativo, nunca altera título:** `npx tsx scripts/youtube-title-research.ts --edition-dir {EDITION_DIR}/ --approved {EDITION_DIR}/_internal/01-approved.json --gate-block --refresh-if-stale` → `{youtube_titles_block}` (exit ≠ 0 = `⚠️ Pesquisa de títulos no YouTube indisponível`); re-rodar depois de um `ajustar` que trocou o D1 (→ fallback §4c.9/§4c.10).

### 4d em diante — gate humano e sentinel (arquivo próprio, #14033)

O gate humano (§4d), o loop `ajustar` (§4d.1, §4d.1a, §4d.1b), o sentinel (§4e) e a fronteira de contexto pós-gate vivem em **`.claude/agents/orchestrator-stage-4-gate.md`**. Ao terminar o §4c, **ler esse arquivo inteiro antes de montar o resumo do gate**. Vale também em `auto_approve = true` (`--no-gates`): o gate não é apresentado, mas o §4e (teardown, contagem da intro, revalidação do erro intencional, sentinel, `done`, release da trava) e a mensagem da fronteira pós-gate estão lá e são obrigatórios.

Durante o loop do gate, para achar o comando de um pedido do editor (trocar link, cortar ou mover item, reordenar, trocar destaque, reescrever social, refazer fact-check), consultar o cartão **`context/stage-4-gate-receitas.md`** em vez de reler os playbooks. O cartão cita a seção do arquivo do gate onde está a regra completa; quando os dois divergirem, vale o playbook.
