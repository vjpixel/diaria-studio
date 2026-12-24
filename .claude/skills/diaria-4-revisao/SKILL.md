---
name: diaria-4-revisao
description: Roda a Etapa 4 (revisão editorial assistida — pré-render HTML + resumo consolidado + gate humano pré-publicação). Uso — `/diaria-4-revisao AAMMDD`.
---

# /diaria-4-revisao

Dispara a Etapa 4 da pipeline diar.ia.br: **Revisão editorial assistida**. Monta um resumo consolidado da edição final (destaques + títulos + links verificados + lints + imagens + social preview) e apresenta num gate humano. Aprovado → Etapa 5 (Publicação) pode ser disparada.

## Argumentos

- `$1` = data da edição no formato `AAMMDD` (ex: `260418`).
- `--no-gates` (opcional, #5738) = auto-aprova o gate deste stage. Existe para o runner AGENDADO (`scripts/edicao-agendada/run-scheduled-edicao.ts`), que desde o #5738 invoca uma skill `/diaria-N-*` por sessão em modo `--print`: sem esta flag o gate seria apresentado e ninguém responderia, queimando os turnos da sessão sem escrever sentinela. Equivale ao `auto_approve = true` que `/diaria-edicao` já setava internamente para os Stages 1-3 (pre-gate mode, #1523). **Nunca alcança publicação** — Stages 5/6 não estão em `STAGE_PLAN` e o runner nunca os invoca.
- `--pre-gate-only` (opcional, #14034) = roda só §4a–§4c (pré-render, lints, fact-check, resumo) e para antes do gate, gravando `_internal/04-pregate-summary.md` e o marcador de `scripts/lib/stage4-pregate.ts`. Existe para o spawn headless de `run-edition-stages.ts --stage4-pre-gate`, chamado pelo `/diaria-edicao`; a sessão do editor abre já no gate. Setar `pre_gate_only = true` e seguir as regras desse modo no topo de `orchestrator-stage-4.md`. **Não aprova o gate:** nunca escreve `.step-4-done.json`. Não combinar com `--no-gates`.

**Abertura no gate (#14034):** sem `--no-gates` e sem `--pre-gate-only`, a sessão começa pelo `stage4-pregate.ts check` descrito no topo de `orchestrator-stage-4.md`; se o pré-gate headless já rodou para o conteúdo atual, vai direto ao gate.

Se não passar data, rodar `npx tsx scripts/lib/find-current-edition.ts --stage 4` e parsear `candidates[]` do JSON de saída (#583):
  - **Se `candidates.length === 1`**: assumir essa edição. Logar info: `Assumindo edição em curso: {AAMMDD}`.
  - **Se `candidates.length === 0`**: erro. `Nenhuma edição com Stage 3 aprovado e Stage 4 incompleto. Rode /diaria-3-imagens primeiro ou passe AAMMDD explicitamente.`
  - **Se `candidates.length >= 2`**: default (#5321) — assumir a mais recente (`candidates[candidates.length - 1]`, lista vem ordenada ascendente) e imprimir banner: `Múltiplas edições em curso: {lista}. Assumindo a mais recente: {AAMMDD}. Passe AAMMDD explicitamente para outra.` Editor pode interromper se errado.

**`{EDITION_DIR}` (#2463/#3024):** diretório REAL da edição no disco — pode ser o layout flat legado OU o nested novo, dependendo de quando a edição foi criada. Resolver **uma vez** logo após ter `{AAMMDD}`, e usar em todo path abaixo que hoje aparece como `data/editions/{AAMMDD}/`:
```bash
EDITION_DIR=$(npx tsx scripts/lib/find-current-edition.ts --resolve {AAMMDD})
```

## Pré-requisitos

- Etapas 1–3 completas: `02-reviewed.md`, `03-social.md`, `01-eia.md` + `01-eia-A.jpg` + `01-eia-B.jpg`, `04-d{1,2,3}*.jpg`

## Passo -1 — Task tracking setup (#904)

**Defensive cleanup**: varrer `TaskList()` e marcar como `completed` qualquer task `in_progress` de Stages anteriores. Em seguida, criar tasks: `Stage 4a — pre-render técnico`, `Stage 4b — resumo consolidado`, `Stage 4c — gate humano`. Marcar `completed` quando cada passo retornar. **No-op se TaskCreate/TaskUpdate não estiver disponível**.

## O que faz

Você (top-level Claude Code) **lê `.claude/agents/orchestrator-stage-4.md` (pré-gate, §4a–§4c) como playbook e executa diretamente; ao chegar no gate, lê `.claude/agents/orchestrator-stage-4-gate.md` (§4d–§4e e fronteira pós-gate, #14033) e, no loop `ajustar`, consulta o cartão `context/stage-4-gate-receitas.md` em vez de reler os playbooks**. As etapas são:

### Etapa 4a. Pré-requisitos + sync

Verificar sentinel Stage 3, marcar Stage 4 `running`, sync pull.

### Etapa 4b. Pré-render técnico

- capture-livros-promo (screenshot, opcional)
- upload-images-public (newsletter + social)
- Pre-render newsletter HTML (`context/publishers/newsletter-prerender.md` §1.1-1.4, #14048)
- Pre-render social preview HTML
- close-poll (set gabarito)
- check-invariants --stage 4

### Etapa 4c. Resumo consolidado + gate humano (#1694)

Coleta destaques (D1/D2/D3 com títulos e URLs), verifica acessibilidade, roda lints (`validate-lancamentos.ts`, `lint-newsletter-md.ts`), lista imagens e social hooks. Apresenta ao editor num gate visual limpo com link para newsletter HTML preview + social preview.

Respostas aceitas: `sim` (aprovar), `editar` (halt para edição local/Studio, re-rodar), `ajustar` (edição inline no chat, volta ao gate), `abortar` (encerrar sem sentinel).

**Reordenação/swap de destaques dentro do `ajustar` usa SEMPRE `npx tsx scripts/reorder-destaques.ts` — nunca rename manual de `04-d{N}-*` em `data/` (#8679).** Ver `.claude/agents/orchestrator-stage-4-gate.md` §4d.1 passo 4 para o fluxo completo (post_pixel, ratio de imagem) e o porquê: `data/` sincroniza por Google Drive, e um rename manual em rodízio pode ser silenciosamente descartado pelo provedor de sync minutos depois.

**Mover item ENTRE seções do pool (ex.: RADAR → USE MELHOR) usa `npx tsx scripts/move-pool-item.ts --edition-dir {EDITION_DIR} --url-file {EDITION_DIR}/_internal/arg-move-url.txt --to {lancamento|radar|use_melhor|video}` (#9680; a URL vai no arquivo com Write, nunca na linha de comando, #16732)** — atualiza `02-reviewed.md`, `01-approved.json` e `01-approved-capped.json` (senão `url-bucket` reprova) e a contagem da intro, e tira o "(N min)" de quem entra ou sai do USE MELHOR (#14718). Seguir o `next_steps` do JSON — inclusive a re-seleção do 4º post `## um` quando o item escolhido saiu do USE MELHOR. **Remover item do pool (corte, não mudança de seção) usa `npx tsx scripts/remove-pool-item.ts --edition-dir {EDITION_DIR} --url-file {EDITION_DIR}/_internal/arg-remove-url.txt` (#10598)** — tira o item de `02-reviewed.md`, recalcula a intro "selecionei os N" e remove a seção que ficar vazia; `01-approved.json` fica intacto de propósito (#8121 `approved-item-removal`).

Com `--no-gates` (ou `auto_approve = true`): pular o gate, ir direto ao sentinel.

### Etapa 4d. Escrever sentinel de conclusão

```bash
# #12188: re-audita o intake de newsletters antes do sentinel (edição de link no gate muda o fingerprint)
npx tsx scripts/audit-newsletter-intake.ts --edition {AAMMDD} --edition-dir {EDITION_DIR}
npx tsx scripts/pipeline-sentinel.ts write \
  --edition {AAMMDD} --step 4 \
  --outputs "02-reviewed.md,03-social.md"
npx tsx scripts/update-stage-status.ts --edition-dir {EDITION_DIR}/ --stage 4 --status done
```

## Output

- `_internal/.step-4-done.json` — sentinel de conclusão da Revisão
- `_internal/newsletter-final.html` — HTML pré-renderizado pronto para Stage 5
- `_internal/05-social-preview.json` — URL do social preview (com hash)
- `06-public-images.json` — URLs públicas das imagens

## Próximo passo

Após aprovação, numa sessão nova cada: `/diaria-video-roteiro {AAMMDD}` (antes de gravar, #12750), `/diaria-video-montagem {AAMMDD}` e `/diaria-publica {AAMMDD}` (vídeo, Etapas 5 e 6, #12591; o nome antigo `/diaria-publica-video` segue como alias, #12620). A Etapa 5 não publica sem o link do vídeo no D1 (#12588); sem vídeo no dia, marcar a edição com `set-d1-no-video.ts {AAMMDD}` e rodar `/diaria-5-publicacao {AAMMDD}`.

## Notas

- Para rodar como parte do pipeline completo, use `/diaria-edicao`.
- Resume-aware: re-rodar detecta sentinel e pula pré-render já concluído.
