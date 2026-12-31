---
name: diaria-mensal
description: Gera o digest mensal da diar.ia.br — 3 narrativas temáticas dos destaques do mês (Brasil garantido) + Use Melhor e Radar por cliques. Etapas 0-5 espelhando a diária (#2795), gate único na Etapa 4. Uso — `/diaria-mensal --cycle YYMM-MM [--no-gate]` ou legado `/diaria-mensal YYMM`.
---

# /diaria-mensal

Produz uma edição **mensal** da diar.ia.br consolidando os destaques publicados nas edições diárias do mês escolhido.

## Argumentos

- `--cycle {conteúdo}-{envio}` = ciclo no formato `YYMM-MM` (ex: `--cycle 2605-06` = conteúdo de maio, enviado em junho). **Formato preferido** (#1962 — elimina ambiguidade entre mês do conteúdo e mês do envio).

  Compat: `$1` = mês no formato `YYMM` (ex: `2605`). O ciclo é derivado automaticamente com aviso (envio = conteúdo + 1). Manter a compat enquanto pastas históricas ainda existirem no formato antigo.

  **Se não passar nenhum dos dois (#5321, "Perguntar é exceção"): default — assumir o ciclo corrente** (conteúdo = mês calendário anterior a `today()`, envio = mês calendário de `today()` — mesma convenção do exemplo acima: rodando em junho, `--cycle 2605-06`) e imprimir banner: `Ciclo não informado — assumindo {ciclo_atual}. Passe --cycle YYMM-MM para outro.` Nunca inferir a partir da edição mais recente em `data/monthly/` (podia estar parada há meses) — sempre calcular a partir de `today()`.

- `--no-gate` (opcional) = pular o gate humano da Etapa 4 (#5321 — desde essa issue é o único gate que resta; 1, 2, 3 e 5 já avançam sozinhas por padrão). Auto-aprova e prossegue direto ao final.

**Variável interna `$CYCLE`:** após resolver o ciclo (pelo `--cycle` passado ou pela derivação do `YYMM` legado), usar `$CYCLE` como o rótulo do ciclo em todos os comandos abaixo. Ex: `CYCLE=2605-06`. O `$1` legado (YYMM) mapeia a `YYMM=${CYCLE:0:4}` quando necessário.

## Etapa 0 — Preflight

Espelha o papel do Stage 0 da diária (setup + checks pré-edição, #2795) — sem gate, sem checkpoint (roda sempre, não é skippável por natureza).

- `KIT_API_KEY` disponível (env/Doppler): a coleta (`fetch-monthly-posts.ts`) e os cliques (`kit-clicks-enrich.ts`) leem o Kit pela API REST. O backend de leitura é `platform.config.json → publishing.newsletter.read_backend` (default `"kit"` desde o #11225); a Beehiiv é só arquivo histórico e não entra no preflight (#11787).
- `context/audience-profile.md`, `context/editorial-rules.md`, `context/templates/newsletter-monthly.md` existem e não são placeholders.

**`data/editions/{AAMMDD}/` local é preferido, não obrigatório.** `collect-monthly.ts` parseia o `02-reviewed.md` de cada edição presente em disco (modo local, #2791) e cai pro raw-post só nas edições que faltarem.

## Resume check global (checkpoints unificados com a diária, #2795)

Cada etapa 1-5 grava, ao aprovar seu gate, um checkpoint `_internal/.step-N-done.json` — o MESMO formato de sentinel do diário (`scripts/lib/pipeline-state.ts`), só que sob `data/monthly/{ciclo}/` em vez de `data/editions/{AAMMDD}/` (via `--dir`, #2795). Antes de iniciar, checar de baixo para cima:

```bash
npx tsx scripts/pipeline-sentinel.ts assert --edition $CYCLE --step N --dir "data/monthly/$CYCLE" --outputs "arquivo1,arquivo2"
```

- exit 0 → sentinel presente + outputs íntegros → etapa N completa, pular.
- exit 3 → sentinel AUSENTE mas outputs em disco (ciclo legado, anterior ao #2795 — retrocompat) → tratar como completa (WARN, nunca bloqueia um ciclo antigo).
- exit 1/2 → etapa incompleta → executar.

Ordem de checagem (mais avançada primeiro):

- Etapa 5: `--step 5 --outputs "_internal/05-published.json"` completo → pipeline mensal já concluído (nada a fazer). Se incompleto, a Etapa 5 tem seu PRÓPRIO resume check de granularidade fina (`_internal/05-published.json` existe com `status: "test_sent"` → pular 5a-5c, ir direto ao gate — ver seção da Etapa 5, não duplicado aqui).
- Etapa 4: `--step 4 --outputs "_internal/04-fact-check.json"` → pular para Etapa 5.
- Etapa 3: `--step 3 --outputs "04-d1-2x1.jpg,01-eia.md"` → pular para Etapa 4.
- Etapa 2: `--step 2 --outputs "draft.md"` → pular para Etapa 3.
- Etapa 1: `--step 1 --outputs "prioritized.md"` → pular para Etapa 2.
- Nenhum sentinel nem output em disco → começar pela Etapa 1.

Ao final de cada etapa — 1, 2, 3 e 5 gravam sozinhas (#5321, sem pausar); só a Etapa 4 pausa pro gate humano, e só ali `retry`/`editar` volta pro topo em vez de gravar — o checkpoint:

```bash
npx tsx scripts/pipeline-sentinel.ts write --edition $CYCLE --step N --dir "data/monthly/$CYCLE" --outputs "arquivo1,arquivo2"
```

---

## Etapa 1 — Coleta e Análise

### 1a. Coleta (Kit, `fetch-monthly-posts.ts`)

**Resume check (#400):**
```bash
RAW_POSTS=$(ls data/monthly/$CYCLE/raw-posts/*.txt 2>/dev/null | wc -l)
# Compat: se pasta nova ausente, tentar legada YYMM=${CYCLE:0:4}
[ "$RAW_POSTS" = "0" ] && RAW_POSTS=$(ls data/monthly/${CYCLE:0:4}/raw-posts/*.txt 2>/dev/null | wc -l)
RAW_DESTAQUES=$(test -f data/monthly/$CYCLE/_internal/raw-destaques.json && echo "yes" || \
                test -f data/monthly/${CYCLE:0:4}/_internal/raw-destaques.json && echo "yes" || echo "no")
```
- `RAW_POSTS > 0` e `RAW_DESTAQUES = yes` → pular 1a e 1b.
- `RAW_POSTS > 0` e `RAW_DESTAQUES = no` → pular 1a, executar 1b.
- `RAW_POSTS = 0` → executar 1a e 1b (mesmo que `_internal/raw-destaques.json` exista — pode ser de run anterior via fallback local, #400).

**Coleta (script, #403/#11787):** a coleta é REST pelo backend de leitura (`publishing.newsletter.read_backend`, Kit desde o #11225), sem MCP:
```bash
npx tsx scripts/fetch-monthly-posts.ts --cycle $CYCLE
```
Grava `data/monthly/$CYCLE/raw-posts/post_{id8}_{AAMMDD}.txt` por broadcast do mês (pula os que já existem, resume). Os raw-posts são obrigatórios mesmo quando `collect-monthly.ts` parseia tudo em modo local: é deles que `kit-clicks-enrich.ts` tira a lista de broadcasts e que `monthly-click-sections.ts` (1d) tira as edições do mês. Sem raw-posts, o enrich devolve lista vazia e a 1d aborta, com o parse OK.

Se `posts_found = 0`, abortar. `posts_with_html_fallback` conta só os posts gravados como HTML bruto (conversão sem nenhum destaque) e deve ficar em 0 num ciclo Kit desde o #11817. Valor acima de 0 é sinal de template novo que o conversor não reconhece: ler os warnings do post. Não trava nada enquanto as edições estiverem em `data/editions/` (o parse vem do `02-reviewed.md`, modo local); só a edição sem pasta local depende do raw-post e pode sair com 0 destaques (warning do `collect-monthly.ts`).

**Cliques (antes da 1d):** `npx tsx scripts/kit-clicks-enrich.ts --cycle $CYCLE` (lista derivada dos raw-posts).

**Parse:**
```bash
npx tsx scripts/collect-monthly.ts --cycle $CYCLE
```
Se `destaques_count < 3`, abortar.

**Sinal Brasil (#9552):** o script pergunta ao Jev (pergunta Brasil do #8416) sobre cada destaque e decide `is_brazil` por `brazil_p >= 0,5`; grava `brazil_p`, `brazil_signals` e `brazil_regex_signals` (o que o regex teria dito) por destaque e o resumo `brazil_jev` no topo de `raw-destaques.json`. Sem `TYPESAFE_API_KEY` ou com a API fora, cai no `detectBrazil()` de sempre (warn no run-log, `brazil_jev.reason` diz o motivo) — nunca aborta. No gate da Etapa 4, citar quais destaques saíram marcados Brasil e os que o Jev inverteu (`brazil_jev.changed`). Se `brazil_jev.auth_error` for `true` (#9562 — key revogada, só os itens do cache responderam), avisar no gate que a `TYPESAFE_API_KEY` foi recusada (`brazil_jev.detail`), mesmo com `applied: true`.

### 1b. Scoring mensal

**Resume check:** verificar se todos os destaques em `_internal/raw-destaques.json` já têm o campo `score` não-nulo. Se sim, pular.

```bash
MONTHLY_INTERNAL=$(npx tsx -e "import { monthlyDir as d } from './scripts/lib/monthly-paths.ts'; console.log(d('$CYCLE') + '/_internal')" 2>/dev/null || echo "data/monthly/$CYCLE/_internal")
npx tsx scripts/validate-agent-output.ts --kind monthly-scores --file "$MONTHLY_INTERNAL/raw-destaques.json"
```

Se sair `missing:N`, disparar `scorer-monthly` via `Agent`:
- `raw_path = data/monthly/$CYCLE/_internal/raw-destaques.json`
- `out_path = data/monthly/$CYCLE/_internal/raw-destaques.json`

O scorer sobrescreve o arquivo adicionando `score` a cada destaque. Depois dele, rodar o mesmo comando de novo: exit ≠ 0 (JSON inválido) ou `missing:N` = redisparar o scorer 1x; persistindo, halt banner (#16362: o agente não tem Bash para validar o próprio output).

### 1c. Análise temática

Disparar `analyst-monthly` via `Agent`:
- `raw_path = data/monthly/$CYCLE/_internal/raw-destaques.json`
- `out_path = data/monthly/$CYCLE/prioritized.md`
- `yymm = ${CYCLE:0:4}`

### 1d. Seções por cliques (Use Melhor + Radar) — #1901/#1902

Após o analista, rodar o ranking determinístico por cliques, que substitui o bloco `## Outras Notícias` do `prioritized.md` por `## Use Melhor` (3 tutoriais mais clicados) + `## Radar` (7 links mais clicados, fora dos Destaques e do Use Melhor):

```bash
npx tsx scripts/monthly-click-sections.ts --cycle $CYCLE
```

Fontes: per-link click data em `data/beehiiv-cache/posts/*.json` (arquivo histórico; o `beehiiv-clicks-enricher` que o enriquecia foi aposentado no #11225) ou, pra edições publicadas via Kit (#6186 — a diária trocou pro Kit em 26/08/2026 #6114 e voltou pro Beehiiv no mesmo dia #6491; não presumir qual backend está ativo agora, `platform.config.json` é quem decide), `data/kit-cache/posts/kit_*.json` (enriquecido via `npx tsx scripts/kit-clicks-enrich.ts --cycle $CYCLE` — REST direto, `scripts/lib/kit-client.ts::getBroadcastClicks`; substitui o agent `kit-clicks-enricher`/MCP, aposentado no #7600 depois do downgrade do plano Kit pro free ter derrubado `mcp__kit__*` atrás de um gate de plano pago) — `monthly-click-sections.ts` detecta qual dos dois caches tem o arquivo pra cada edição, sem flag manual, e um mês pode legitimamente misturar os dois backends. Além disso, seções publicadas em `data/editions/{AAMMDD}/02-reviewed.md`.

**Use Melhor emprestado (#1568):** se as edições diárias do mês forem anteriores à criação da seção Use Melhor (ex.: meses até ~maio/2026), não há tutoriais-fonte no próprio mês. Nesse caso, emprestar a 1ª semana do mês seguinte (que já tem a seção) via `--use-melhor-source AAMMDD:prefix,...` (o `prefix` é o id curto do post no Beehiiv). Essas edições precisam já ter clicks no cache (o `beehiiv-clicks-enricher` foi aposentado no #11225; edição antiga da Beehiiv sem clicks por link não é mais enriquecida, e o Use Melhor emprestado sai com o que o cache tiver). Ex. para o digest de maio (ciclo 2605-06):
```bash
npx tsx scripts/monthly-click-sections.ts --cycle 2605-06 \
  --use-melhor-source 260601:32c6c918,260602:d7adab86,260603:e8b02883,260604:a2fe05de
```

Output: `_internal/monthly-clicks.json` + patch em `prioritized.md`. Warning (não bloqueia) se Use Melhor < 3 ou Radar < 7 candidatos.

**Tamanho do Use Melhor configurável (#2792):** default é top-3 fixo. Se o editor pedir outro número no gate da Etapa 1, re-rodar com `--use-melhor-count N` (ex.: 5 tutoriais). Se o editor pedir por threshold ("todos com ≥N cliques" — inclui empate na fronteira, sem cortar arbitrariamente por posição), usar `--use-melhor-min-clicks N` em vez disso — tem precedência sobre `--use-melhor-count` se as duas forem passadas juntas (warning avisa qual foi ignorada). Ex.:
```bash
npx tsx scripts/monthly-click-sections.ts --cycle $CYCLE --use-melhor-min-clicks 6
```

### Checkpoint Etapa 1 (#5321 — deixou de ser gate interativo)

Antes do #5321, cada etapa 1-5 parava num gate `sim/editar/retry`. Espelhando a diária (só Stage 4 revisão e Stage 6 agendamento gateiam), a partir daqui **só a Etapa 4 (Revisão consolidada) pausa pra aprovação humana** — 1, 2, 3 e 5 avançam sozinhas, anunciando o resultado num banner em vez de perguntar.

Drive sync push: `npx tsx scripts/drive-sync.ts --mode push --edition-dir data/monthly/$CYCLE/ --stage 1 --files prioritized.md` (warning se falhar, nunca bloqueia).

**Conflito e cache do drive-sync (#16422), vale para todo push/pull desta skill:** warning `CONFLICT:` de arquivo "sem registro no cache desta máquina" significa que ele não foi enviado e que o Drive pode ter uma versão editada; mostrar a mensagem ao editor, que traz o comando, e nunca rodar `--on-conflict force` sem o ok dele. Saída `drive_cache_unreadable` é cache corrompido: nada foi sincronizado; repassar a mensagem ao editor.

Imprimir banner e seguir direto — sem esperar resposta:
```
D1: {tema} ({N} artigos)
D2: {tema} ({N} artigos)
D3: {tema} ({N} artigos)
Use Melhor: {N} tutoriais (mais clicados)
Radar: {N} links (mais clicados)

Etapa 1 concluída — avançando para Etapa 2 (Escrita). O editor revisa tudo isso
junto no gate consolidado da Etapa 4; pra ajustar antes disso, edite
prioritized.md e peça "reroda a Etapa 1" a qualquer momento.
```

Gravar o checkpoint (#2795) imediatamente, sem esperar aprovação:
```bash
npx tsx scripts/pipeline-sentinel.ts write --edition $CYCLE --step 1 --dir "data/monthly/$CYCLE" --outputs "prioritized.md"
```

---

## Etapa 2 — Escrita

### 2a. Seleção do É IA? do recap (fonte autoritativa, resolvida cedo — #2904, follow-up de #2869)

Resolver a edição-desafio do mês **antes** de disparar o `writer-monthly` — assim o texto do É IA? (passo 8 do agente) nasce já reconciliado com a mesma seleção autoritativa que a Etapa 3 usa pra compor a imagem, em vez de arriscar reescrever manualmente no gate:

```bash
SEL_JSON="data/monthly/$CYCLE/_internal/02-eia-selection.json"
npx tsx scripts/select-eia-edition.ts --month ${CYCLE:0:4} --cycle $CYCLE --out-json $SEL_JSON >/dev/null
```

Grava `$SEL_JSON` com o `EiaSelectionResult` completo (`edition`, `selection: "criterion"|"fallback_last"`, `pct_correct`, `total_votes`, `reason`, `fetch_errors` — schema de `scripts/select-eia-edition.ts`). Nunca bloqueia: `select-eia-edition.ts` sempre grava algo mesmo em fallback (#2869). A Etapa 3 reusa este mesmo arquivo (não recalcula) pra garantir que texto e imagem do É IA? apontem pra a MESMA edição.

### 2a-2. CLARICE — TUTORIAL do Doc "Laboratório Clarice" (#11836)

1. Ler o Doc pelo conector: `mcp__claude_ai_Google_Docs__read_doc` com documentId `1KiuwIGyUP3JDhxoCPxV_EgWINWc-osIsSZ_Y1ZCjIIY`. Gravar o resultado em `data/monthly/$CYCLE/_internal/clarice-laboratorio.json` (o JSON como veio) ou em `.txt` (texto, com `[HEADING_N] ` antes de cada heading).
2. Escolher e registrar:
   ```bash
   npx tsx scripts/clarice-tutorial-next.ts --cycle $CYCLE \
     --doc-json data/monthly/$CYCLE/_internal/clarice-laboratorio.json \
     --record --out data/monthly/$CYCLE/_internal/clarice-tutorial.json
   ```
   (`--doc-text` no lugar de `--doc-json` se gravou texto.) O script devolve o primeiro tutorial ainda não usado (ordem do Doc) segundo `data/monthly/clarice-tutorial-log.json` (fora do git; `data/` sincroniza entre as máquinas) e grava a entrada do ciclo no log, depois de gravar o `--out`. Rodar de novo no mesmo ciclo devolve o mesmo tutorial, sem avançar a sequência. Toda entrada do log é conferida por número E título contra o Doc.
3. **Fail-soft, nunca bloqueia a mensal.** Fora do `kind: "tutorial"`, não passar `clarice_tutorial_path`: o writer emite o placeholder e o gate 4 avisa (4e). Guardar o motivo em `CLARICE_TUTORIAL_STATUS` e, em `exit 1`, a linha do stderr (`clarice-tutorial-next [reason]: ...`) em `CLARICE_TUTORIAL_DETAIL`:
   - `ok`: `kind: "tutorial"`.
   - `conector-indisponivel`: o `read_doc` falhou.
   - `esgotado` / `fora-da-lista`: o `kind` do stdout (exit 0).
   - `exit 1` → o `reason` do stdout: `doc-invalido` (estrutura do Doc mudou), `log-ausente` (o log não existe: nunca recomeça do #1), `log-invalido` (log malformado), `log-diverge-do-doc` (entrada do log não bate com o Doc: Doc reordenado ou reescrito), `io` (leitura/escrita), `uso` (bug de invocação).

Disparar `writer-monthly` via `Agent`:
- `prioritized_path = data/monthly/$CYCLE/prioritized.md`
- `raw_path = data/monthly/$CYCLE/_internal/raw-destaques.json`
- `out_path = data/monthly/$CYCLE/draft.md`
- `yymm = ${CYCLE:0:4}`
- `eia_selection_path = data/monthly/$CYCLE/_internal/02-eia-selection.json` (#2904 — seleção autoritativa do É IA?, gerada no passo 2a acima; substitui a instrução stale de ler `poll_id` de `eia-used.json`)
- `clarice_tutorial_path = data/monthly/$CYCLE/_internal/clarice-tutorial.json` — só quando o passo 2a-2 terminou com `kind: "tutorial"` (#11836); senão omitir, e o writer emite o placeholder.

O agente escreve `draft.md` + gera `_internal/02-d1-prompt.md` (prompt Van Gogh impasto do D1 para Etapa 3).

### 2a-3. Vídeo do mês (#12081, #14708)

```bash
npx tsx scripts/monthly-video-do-mes.ts --cycle $CYCLE
```

Mede na YouTube Data API as views dos horizontais do D1 das edições do mês e põe a seção `**VÍDEO DO MÊS**` logo antes do `**DESTAQUE 1`, depois do resumo (#14708, modelo do "Principal vídeo da semana" da Stack): título do vídeo linkado + descrição de 1 a 3 frases (até 280 caracteres, salvo 1ª frase mais longa, que entra inteira) tirada do 1º parágrafo do D1 da edição do vídeo. Registro em `_internal/video-do-mes.json`. Idempotente: re-rodar com o mesmo vídeo não toca a seção (nem a descrição reescrita pelo editor); se o mais visto mudou, troca a seção. Draft antigo com a linha "O vídeo mais assistido do mês…" no PARA ENCERRAR (#12081) perde a linha na mesma rodada. Fail-soft (exit 0): sem credencial do YouTube ou sem vídeo no mês, o draft fica sem a seção. O editor pode editar ou apagar a seção no gate da Etapa 4. Com a seção no draft, o injetor da Clarice News (`clarice-video-do-mes.ts --inject`, #12092) não injeta nada e sai `[ok]`: a seção do render substitui o bloco dele.

### 2a-4. Box de produto entre D2 e D3 (#14703)

```bash
npx tsx scripts/monthly-produto-box.ts --cycle $CYCLE
```

Põe o box `**DIVULGAÇÃO**` de produto nosso entre o D2 e o D3, com o texto do snippet de `platform.config.json` → `monthly_produto_box.snippet` (`data/snippets/`). Troca um `**CADASTRO**` antigo no slot (#12040; o convite à diária fica no APRESENTAÇÃO e no PARA ENCERRAR) e mantém um `**DIVULGAÇÃO**` que já esteja lá; `--force` troca pelo snippet atual. Registro em `_internal/produto-box.json` com cupom, preço, `expires:` do snippet e a data de envio do ciclo. Cupom que vence antes do envio é aviso (exit 0) que o lint repete no gate 4. **Exit 1** (sem `monthly_produto_box.snippet`, snippet ausente ou com link sem destino): o draft fica sem o box e o lint (2b/4c) reprova; escolher o produto do ciclo (snippet + chave no config) e rodar de novo. Nunca escrever o box à mão a partir de memória.

### 2a-5. Ferramenta de imagem no PARA ENCERRAR (#14723)

```bash
npx tsx scripts/monthly-image-tool-credit.ts --cycle $CYCLE --fresh
```

`--fresh` (#17964): o `draft.md` acabou de ser escrito pelo `writer-monthly` (inclusive Etapa 2 refeita), então o registro da rodada anterior é ignorado e regravado. Só rodar logo depois do writer: sobre um draft já revisado pelo editor, `--fresh` desfaz a edição dele.

O parágrafo de ferramentas vem do snippet `encerramento-social-apoio.md` com o nome da ferramenta de imagem fixo ("Gemini para criar imagens"). O passo troca esse nome (e o marcador `{{IMAGE_TOOL}}`) pelo gerador real, só dentro do `PARA ENCERRAR`: sidecars `_internal/04-d{N}-generator.json` quando existem, senão `platform.config.json` → `image_generator`, a mesma resolução do render (#10826). Assim o draft do gate diz o mesmo que o e-mail. Idempotente, sempre exit 0; roda de novo no 4a, já com os sidecars da Etapa 3. O passo registra o que escreveu (`_internal/image-tool-credit.json`) e preserva o nome que o editor mudou (#17957).

### 2b. Lint de chars

```bash
npx tsx scripts/lint-monthly-draft.ts --cycle $CYCLE
```

Emite warnings (não bloqueia) se D1 > 1.500 ou D2/D3 > 1.200 chars. **Guardrail crítico (#2794, exit 1 — bloqueia):** o script também simula o render final e falha se algum label de seção não for reconhecido ou se a sonda de imagens produzir menos de 3 `<img>` para os 3 destaques — sinal de que o draft sairia sem imagem em produção (causa raiz do ciclo 2606-07: writer-monthly emitiu labels sem negrito). Se isso disparar, NÃO prosseguir — corrigir o draft (reforçar `**negrito**` nos labels) e re-rodar o lint antes de seguir pra Etapa 2c.

Se o label corrigido nesta passagem inicial for o do PARA ENCERRAR, repetir o 2a-5 (`npx tsx scripts/monthly-image-tool-credit.ts --cycle $CYCLE --fresh`) antes do 2c, para registrar o crédito antes da revisão do editor (#17968). Na volta pelo 4c sem o writer reescrever o draft, não usar `--fresh`: preservar a edição do editor e levar o aviso ao gate.

### 2b-2. Lint de densidade de referência (#5926)

```bash
npx tsx scripts/lint-density.ts --file data/monthly/$CYCLE/draft.md
```

Mede densidade de referência (frases longas, nomes próprios no corpo, siglas, stats soltos). Advisory por padrão (exit 0, warning no output). Ver `context/artigo-especial.md` pro guia de como reduzir cada métrica. A linha final fixa `"o mecanismo aparece num EXEMPLO concreto, ou só é explicado?"` é impressa sempre — não é métrica automática, é pergunta obrigatória do editor antes de publicar.

### 2c. Humanizador

Invocar skill humanizador in-place no `draft.md`:

```
Skill("humanizador", "Leia data/monthly/$CYCLE/draft.md, humanize o texto removendo marcas de IA em português, calibrando a voz com data/past-editions-recent.md como referência, e salve o resultado no mesmo arquivo.")
```

Se falhar: warning, seguir com o arquivo original (não bloqueia).

### 2d. Clarice

**Nunca mandar o draft inteiro numa chamada só (#11812):** o cliente MCP corta em 30s e o draft mensal inteiro estoura esse teto (01/11/2026). O draft vai em blocos, todas as seções incluídas (APRESENTAÇÃO, destaques, USE MELHOR, RADAR, rodapé), sem tirar URLs à mão.

1. Dividir em blocos de até 2.500 chars (`CLARICE_MCP_CHUNK_MAX_CHARS`):
```bash
npx tsx scripts/clarice-mcp-chunks.ts split \
  --in data/monthly/$CYCLE/draft.md \
  --out-dir data/monthly/$CYCLE/_internal/clarice-chunks
```
   O stdout lista os blocos a enviar (`send`), cada um com `file` e `suggestionsFile`, e a sonda de erro conhecido (`probe`: `probe.md` → `probe.suggestions.json`, #15042).
2. Para cada bloco, **um de cada vez** (nunca em paralelo, #4952): ler o `file`, chamar `mcp__clarice__correct_text` com esse conteúdo e gravar a resposta (array de `{from, to, ...}`) em `suggestionsFile` via `Write` com `JSON.stringify(sugestoes, null, 2)`. Bloco que estourar o tempo ou der erro: seguir para o próximo sem gravar o arquivo (o merge registra o bloco em `missing_chunks`). Se for repetido, `split --max-chars 1500` divide mais fino. Depois dos blocos, a sonda do mesmo jeito: `probe.md` pelo MCP, resposta em `probe.suggestions.json` (sem ela, 0 sugestões em tudo passaria como texto sem erro; regra do #14849).
3. Juntar e aplicar (apply no próprio bloco, âncora única por bloco; o ruído de quebra de parágrafo e resto de código do #11798 é recusado sozinho):
```bash
npx tsx scripts/clarice-mcp-chunks.ts merge \
  --in data/monthly/$CYCLE/draft.md \
  --out-dir data/monthly/$CYCLE/_internal/clarice-chunks \
  --out data/monthly/$CYCLE/draft.md \
  --suggestions-out data/monthly/$CYCLE/_internal/02-clarice-suggestions.json \
  --report data/monthly/$CYCLE/_internal/02-clarice-report.json
```
   Não re-aplicar `02-clarice-suggestions.json` com `clarice-apply.ts` no texto inteiro: âncora única no bloco pode ser ambígua no texto todo. Exit 3 = o `draft.md` mudou depois do split: refazer os passos 1-3. Exit 4 = sem a resposta da sonda: mandar `probe.md` e rodar o merge de novo (se a chamada da sonda falhar, é o MCP fora do ar, abaixo). Exit 5 = a sonda voltou com 0 sugestões: a Clarice respondeu sem revisar, nada foi gravado; warning ao editor e seguir com o arquivo original.

Se o MCP falhar em todos os blocos, ou `clarice-mcp-chunks.ts` falhar: warning, seguir com o arquivo original (não bloqueia).

### 2d-2. Registro do crédito de ferramentas depois da revisão automática (#17964)

```bash
npx tsx scripts/monthly-image-tool-credit.ts --cycle $CYCLE --record
```

Sempre antes do push ao Drive: o humanizador (2c) e a Clarice (2d) podem mudar o texto em volta do nome da ferramenta, e sem atualizar o registro o 4a trataria isso como edição do editor. `--record` só regrava `_internal/image-tool-credit.json`, nunca o `draft.md`.

`--record` só vale na passagem que veio do 2a-5 (#17966). Na volta à Etapa 2 pelo 4c, sem o writer reescrever o draft, pular este passo: depois do 4a o script recusa, para não tratar a edição do editor como texto gerado.

### Checkpoint Etapa 2 (#5321 — deixou de ser gate interativo)

Drive sync push: `npx tsx scripts/drive-sync.ts --mode push --edition-dir data/monthly/$CYCLE/ --stage 2 --files draft.md,_internal/02-d1-prompt.md,_internal/02-chosen-subject.txt` — **warning se falhar, nunca bloqueia**. (`02-chosen-subject.txt` só existe se um subject já foi escolhido; `02-d1-prompt.md` só existe se o writer tiver gerado o prompt de imagem.)

Drive sync pull antes de seguir (o editor pode ter editado no Drive após o push): `--mode pull --files draft.md` — idem, warning se falhar.

**Subject: 1 só, sem escolha (#14710)** — o `writer-monthly` gera um assunto único no formato `diar.ia.br | {ângulo}`, sem mês nem ano (#14709), e o `lint-monthly-draft.ts` falha se vier mais de 1 opção, mês + ano ou mais de 70 chars. Não há teste de assunto. Imprimir banner e seguir:
```
📄 draft.md gerado.
Subject: {assunto}

Etapa 2 concluída — avançando para Etapa 3 (Imagens). Pra trocar o subject,
diga o novo texto a qualquer momento antes da Etapa 5 (a troca reescreve
02-chosen-subject.txt e reaplica o invariante do ASSUNTO abaixo).
```

**Ao fixar o subject** (o do writer, ou o texto novo do editor, que segue o mesmo formato sem mês nem ano), salvar a linha completa em `data/monthly/$CYCLE/_internal/02-chosen-subject.txt`:
```bash
MONTHLY_DIR="data/monthly/$CYCLE"
npx tsx scripts/monthly-save-chosen-subject.ts --dir "$MONTHLY_DIR"
```
Isso salva o texto completo (ex: `diar.ia.br | 30 milhões de empregos em risco`). Qualquer reescrita posterior restaura exatamente essa linha no ASSUNTO.

**Invariante do ASSUNTO:** qualquer passo posterior que modifique `draft.md` (humanizador, Clarice, ajustes de formato) deve usar `Edit` (substituição pontual), nunca `Write` (overwrite completo). Se `Write` for inevitável, ler `02-chosen-subject.txt` antes e restaurar o ASSUNTO correto imediatamente após. O ASSUNTO escolhido pelo editor nunca pode ser sobrescrito silenciosamente.

Gravar o checkpoint (#2795) imediatamente, sem esperar aprovação:
```bash
npx tsx scripts/pipeline-sentinel.ts write --edition $CYCLE --step 2 --dir "data/monthly/$CYCLE" --outputs "draft.md"
```

---

## Etapa 3 — Imagens

**Resume check:** `04-d1-2x1.jpg` e `01-eia.md` existem → pular Etapa 3, ir para Etapa 4 (Revisão consolidada).

Disparar **em paralelo** (mesma mensagem):

**Destaques D1/D2/D3 — todas 2x1 (#1916):** uma chamada por destaque que tiver
prompt. `--ratio 2x1` força o formato wide pra todos (≠ da diária):
```bash
for D in d1 d2 d3; do
  P="data/monthly/$CYCLE/_internal/02-$D-prompt.md"
  [ -f "$P" ] && npx tsx scripts/image-generate.ts \
    --editorial "$P" --out-dir data/monthly/$CYCLE/ --destaque $D --ratio 2x1
done
```
Se um `02-d{N}-prompt.md` não existir, pular esse destaque (aviso, não bloquear).
Saída: `04-d1-2x1.jpg`, `04-d2-2x1.jpg`, `04-d3-2x1.jpg` (sem crop 1x1 desde o #12226).

**É IA? mensal (#1912, rastreabilidade + no-silent-fallback #2869, resolvido
cedo na Etapa 2a — #2904):** a edição-desafio já foi selecionada no passo 2a
(antes do `writer-monthly` escrever o draft) — reusar o mesmo
`_internal/02-eia-selection.json` aqui garante que a imagem composta bata com
o texto que o writer já escreveu, em vez de recalcular e arriscar divergir
(ex: novos votos chegando entre a Etapa 2 e a Etapa 3). Só recalcular se o
arquivo estiver ausente (ciclo iniciado antes de #2904, ou Etapa 3 rodada
isolada via `--only 3` sem passar pela 2a). A tabela de candidatos, quando
recalculado, vai pro stderr (auditoria).
```bash
SEL_JSON="data/monthly/$CYCLE/_internal/02-eia-selection.json"
if [ ! -f "$SEL_JSON" ]; then
  npx tsx scripts/select-eia-edition.ts --month ${CYCLE:0:4} --cycle $CYCLE --out-json $SEL_JSON >/dev/null
fi
EAI_EDITION=$(npx tsx scripts/json-field.ts --file "$SEL_JSON" --get edition)
SEL_SELECTION=$(npx tsx scripts/json-field.ts --file "$SEL_JSON" --get selection)
SEL_PCT=$(npx tsx scripts/json-field.ts --file "$SEL_JSON" --get pct_correct)
```
**Caminho PADRÃO (#6881 item 5): reusar o É IA? já gerado e aprovado da edição
diária, nunca gerar do zero quando a edição já tem os 3 arquivos.** A edição
`$EAI_EDITION` já passou pelo Stage 3 diário — o mesmo par de imagens A/B já
foi composto, aprovado no gate e enviado; regerar via `eia-compose.ts` refaz
uma geração de imagem pra produzir, na prática, quase a mesma imagem, e
corre o risco real de `IMAGE_SAFETY` bloquear a geração sem motivo editorial
(achado ao vivo, gate do ciclo 2608-09 — a correção manual foi copiar os
arquivos já existentes em vez de insistir na geração). Só cai pra
`eia-compose.ts` (geração nova) quando a edição diária não tem os 3 arquivos
— ciclo antigo arquivado sem essas imagens, ou edge-case do
`select-eia-edition.ts`.
```bash
DAILY_EIA_DIR="data/editions/${EAI_EDITION:0:4}/$EAI_EDITION"  # layout nested {AAMM}/{AAMMDD}
if [ -f "$DAILY_EIA_DIR/01-eia.md" ] && [ -f "$DAILY_EIA_DIR/01-eia-A.jpg" ] && [ -f "$DAILY_EIA_DIR/01-eia-B.jpg" ]; then
  echo "[etapa-3] Reusando É IA? já aprovado da edição diária $EAI_EDITION (evita gerar imagem nova)."
  npx tsx scripts/lib/mensal/monthly-eia-copy.ts "$DAILY_EIA_DIR/01-eia.md" "data/monthly/$CYCLE/01-eia.md"  # #11790: remove "Resultado da última edição" da diária
  cp "$DAILY_EIA_DIR/01-eia-A.jpg" "data/monthly/$CYCLE/01-eia-A.jpg"
  cp "$DAILY_EIA_DIR/01-eia-B.jpg" "data/monthly/$CYCLE/01-eia-B.jpg"
  mkdir -p "data/monthly/$CYCLE/_internal"
  [ -f "$DAILY_EIA_DIR/_internal/01-eia-meta.json" ] && cp "$DAILY_EIA_DIR/_internal/01-eia-meta.json" "data/monthly/$CYCLE/_internal/01-eia-meta.json"
else
  npx tsx scripts/eia-compose.ts --edition $EAI_EDITION --out-dir data/monthly/$CYCLE/ \
    --selection $SEL_SELECTION --pct-correct $SEL_PCT
fi
```
Se nem o reuso nem `eia-compose.ts` produzirem imagem (edição diária sem os 3
arquivos E geração falhando — sem imagem elegível/`IMAGE_SAFETY`), registrar
warn e seguir — É IA? é opcional. `$SEL_JSON` fica em `_internal/` (não sobe
pro Drive — #959) e é a fonte pro item de aviso no Checkpoint Etapa 3 abaixo.

### 3c. Preview local via `serve-preview.ts` (#3546 — substitui Claude Artifacts)

Com as imagens prontas, renderizar o HTML da edição no design real (`draftToEmail`,
mesmo template do Brevo) e servir LOCALMENTE pro editor revisar no Chrome antes
do Brevo. Sobe as imagens do É IA?/destaques/livros pro KV do poll (produção
real, inalterado — ver nota abaixo) e mescla a legenda do `01-eia.md`:
```bash
npx tsx scripts/monthly-preview-cloudflare.ts --cycle $CYCLE
```
Grava o HTML em `data/monthly/$CYCLE/_internal/cloudflare-preview.html` (nome do
arquivo mantido por compat — não sobe mais pra Cloudflare, só as imagens continuam
lá) e o manifest `_internal/public-images.json` (url pública → filename local por
imagem — usado só pelo embed abaixo, #3392). Falha = warning, não bloqueia. Requer
`CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_WORKERS_TOKEN` (só pras imagens — produção
real, fora do escopo de #3214/#3546).

**Frase do "quero" (#10179):** o HTML gravado aqui mantém a frase *Se você quiser receber essa newsletter com prioridade, responda a este e-mail dizendo "quero".* da APRESENTAÇÃO. Quem decide por envio é `clarice-schedule-group.ts`: o 1º envio Clarice do ciclo sai sem a frase e o 2º, 3º e seguintes saem com ela (`scripts/lib/clarice-quero-phrase.ts`; regra completa em `.claude/skills/diaria-clarice-novos/SKILL.md`). Não retirar a frase do `draft.md` à mão.

**Gerar a variante com imagens embutidas antes de servir** — #1914 tinha migrado
esse preview de Cloudflare pra Claude Artifact (elimina cota de Workers KV pro
HTML), mas Artifacts rodam sob CSP estrita que bloqueia imagem remota (só
`data:` URI) — mesma regressão descoberta e corrigida no diário em 260712
(#3214/#3370), reproduzida e corrigida aqui em #3392. #3546 elimina o Artifact
também (servidor local não tem CSP nenhuma, e nem depende de rede pra imagem),
mas a variante embedded continua necessária — `cloudflare-preview.html`
referencia imagens em `eia.diar.ia.br` (#3904 — domínio de marca), e servir standalone (sem
depender do Worker estar no ar) é o ponto do preview local. Reusa
`scripts/embed-images-base64.ts` (mesmo script do diário, já testado — ver
`.claude/agents/orchestrator-stage-4.md` §4b step 2b):
```bash
npx tsx scripts/embed-images-base64.ts \
  --html data/monthly/$CYCLE/_internal/cloudflare-preview.html \
  --images data/monthly/$CYCLE/_internal/public-images.json \
  --edition-dir data/monthly/$CYCLE \
  --out data/monthly/$CYCLE/_internal/cloudflare-preview-embedded.html
```
`missing` no stdout = imagem sem arquivo local (mantém URL remota, não bloqueia) — logar warn se não-vazio (exit code 1 é só sinal de falha PARCIAL, não fatal — não abortar a etapa por causa dele). Servir a partir de `cloudflare-preview-embedded.html` (NUNCA `cloudflare-preview.html` diretamente — esse fica intacto com URLs reais, análogo ao `newsletter-final.html` do diário).

**Servir localmente via `serve-preview.ts` (#3546).** Diferente do Artifact (URL
hospedada pela infra da Anthropic, sobrevive entre sessões), um servidor local é
um PROCESSO desta sessão — não sobrevive a um resume em sessão nova. Por isso o
padrão aqui é sempre "encerrar o servidor anterior (best-effort — o PID pode já
estar morto, de uma sessão passada) → subir um novo", nunca tentar reusar a
mesma URL entre sessões:
```bash
OLD_PID=$(npx tsx scripts/json-field.ts --file "data/monthly/$CYCLE/_internal/preview-server-url.json" --get preview_url_pid)
[ -n "$OLD_PID" ] && npx tsx scripts/serve-preview.ts --stop-pid "$OLD_PID"

npx tsx scripts/serve-preview.ts \
  --file data/monthly/$CYCLE/_internal/cloudflare-preview-embedded.html --port 0 --watch --edition $CYCLE --detach \
  --persist-to data/monthly/$CYCLE/_internal/preview-server-url.json --field preview_url
```
**`--detach` não é opcional, e o comando roda em FOREGROUND — NUNCA com
`run_in_background: true` nem `&` (#9686, mesmo bug do Stage 4 diário #9678).**
O harness mata background task no teto de tempo (2h no máximo) — num gate
longo o link `127.0.0.1` morria com o editor ainda revisando. Com `--detach` o
servidor sobe num processo desanexado e o comando SAI em ~1-2s imprimindo o
JSON do filho; o servidor vive até o teardown da Etapa 4e (`--stop-pid`) ou,
se ele nunca rodar, até o idle-exit/TTL (#9700). Se o editor disser que o link
não abre (ou antes de reapresentar o gate), re-servir sob demanda — idempotente,
reusa o servidor se ainda estiver vivo:
```bash
npx tsx scripts/serve-preview.ts --ensure --file data/monthly/$CYCLE/_internal/cloudflare-preview-embedded.html --port 0 --watch --edition $CYCLE --persist-to data/monthly/$CYCLE/_internal/preview-server-url.json --field preview_url
```
Ler `preview_url` (e
`preview_url_pid`, pra teardown) de `preview-server-url.json`. Em modo `local`
(`scripts/lib/exec-mode.ts`), pode-se navegar o Chrome do editor pra essa URL:
`mcp__claude-in-chrome__tabs_context_mcp` (obter/criar o `tabId` do grupo MCP)
→ `mcp__claude-in-chrome__navigate` com esse `tabId` e `url: {preview_url}`;
em `cloud`, só logar a URL — sem navegação (sem Chrome do editor na sessão).

**#3700 — persistir o `tabId` usado**, no mesmo JSON, pra o teardown da Etapa 4e
conseguir fechar a aba (não só matar o servidor — sem isso a aba fica órfã
apontando pro loopback morto e o "Continuar de onde parei" do Chrome a reabre a
cada restart):
```bash
npx tsx scripts/json-field.ts --file "data/monthly/$CYCLE/_internal/preview-server-url.json" --set preview_url_tab_id --value {tab_id}
```

### Checkpoint Etapa 3 (#5321 — deixou de ser gate interativo)

Drive sync push: `04-d1-2x1.jpg,01-eia-A.jpg,01-eia-B.jpg` (o `04-d1-1x1.jpg` saiu no #12226 — deixou de ser gerado).

**Aviso de fallback (#2869):** ler `$SEL_JSON` (`_internal/02-eia-selection.json`).
Se `selection == "criterion"`, o texto do banner traz uma linha de confirmação
com o `pct_correct`. Se `selection == "fallback_last"` (ou o arquivo estiver
ausente por falha do script), o banner traz um item de **aviso explícito** com
o `reason` do JSON, e **este aviso é repetido no resumo consolidado da Etapa 4
(4e)** — não é um detalhe que se perde por não haver mais parada aqui. O
editor pode responder `trocar-eia AAMMDD` a qualquer momento (aqui ou já na
Etapa 4) pra apontar manualmente outra edição do mês (regravar
`_internal/01-eia-meta.json` com `selection: "manual"` antes de seguir).

Imprimir banner e seguir direto para a Etapa 4 — sem esperar resposta:
```
📸 D1: data/monthly/$CYCLE/04-d1-2x1.jpg
🤔 É IA? A: data/monthly/$CYCLE/01-eia-A.jpg
🤔 É IA? B: data/monthly/$CYCLE/01-eia-B.jpg
🌐 Preview (local): {preview_url}

[se selection == "criterion"]
✓ É IA? do recap: edição {EAI_EDITION} — {pct_correct}% acertaram (critério: mais dividida do mês).

[se selection == "fallback_last"]
⚠️ É IA? do recap: NENHUMA edição do mês teve poll elegível — usando o último dia ({EAI_EDITION}) por fallback, não pelo critério de mais dividida. Motivo: {reason}
   Responda "trocar-eia AAMMDD" pra escolher outra edição manualmente.

Etapa 3 concluída — avançando para Etapa 4 (Revisão consolidada), que roda o
preview de novo (fresco) e é onde a aprovação humana de fato acontece.
```

Este era um gate de checagem rápida das imagens em si — a revisão CONSOLIDADA (draft completo + lint + fact-check) acontece na Etapa 4 a seguir, que roda o preview de novo. Com #5321, essa redundância vira o motivo de a Etapa 3 não pausar mais: a Etapa 4 já é o ponto único de aprovação.

Gravar o checkpoint (#2795) imediatamente, sem esperar aprovação:
```bash
npx tsx scripts/pipeline-sentinel.ts write --edition $CYCLE --step 3 --dir "data/monthly/$CYCLE" --outputs "04-d1-2x1.jpg,01-eia.md"
```

---

## Etapa 4 — Revisão consolidada (#2793)

Espelha o Stage 4 da diária (gate humano pré-publicação, #1694): antes de criar a campanha Brevo, monta um **pré-render COMPLETO** da edição (mesmo HTML que vai pro Brevo — imagens D1/D2/D3 2:1 + É IA? A/B + todas as seções) e um resumo consolidado (lint + fact-check), com aprovação humana explícita. Resolve o gap do ciclo 2606-07 (#2793): antes desta etapa, o gate da Escrita (Etapa 2) mostrava `draft.md` cru — placeholders `[...]` do É IA?, sem imagens, sem preview — e o preview Cloudflare (Etapa 3) era acessório, não o artefato central de aprovação.

**Resume check:** `_internal/04-fact-check.json` existe → pular para Etapa 5 (ou, se ausente mas `_internal/05-published.json` já existe com `status: "test_sent"`, idem — ciclo legado que pulou a Etapa 4 antes dela existir, #2795 retrocompat).

### 4a. Drive sync pull

Pull do `draft.md` antes de renderizar (editor pode ter editado no Drive após a Etapa 2):

```bash
npx tsx scripts/drive-sync.ts --mode pull --edition-dir data/monthly/$CYCLE/ --stage 4 --files draft.md
```

Warning se falhar, nunca bloqueia.

Depois do pull, realinhar o crédito da ferramenta de imagem com o gerador que de fato fez as imagens na Etapa 3 (#14723, mesmo passo do 2a-5):

```bash
npx tsx scripts/monthly-image-tool-credit.ts --cycle $CYCLE
```

Guardar os avisos `[image-tool-credit] aviso:` do 4a e das novas execuções após regenerar imagem para o resumo do 4e (`IMAGE_TOOL_CREDIT_WARNINGS`); vale só a lista da última execução (substitui a anterior, não soma), e uma volta que não roda o 4a (ex.: `retry`, 4b→4c) mantém a anterior (#17968).

### 4b. Pré-render completo (reusa Etapa 3c)

Re-roda o preview — idempotente, garante que o HTML reflita o `draft.md` mais recente (pull do 4a) e as imagens definitivas da Etapa 3:

```bash
npx tsx scripts/monthly-preview-cloudflare.ts --cycle $CYCLE
```

Esse é o MESMO `draftToEmail` que gera o email real — o preview mostra o É IA? com a legenda de `01-eia.md` já mesclada (não o placeholder `[...]` que aparece no `draft.md` cru) e as imagens D1/D2/D3 2:1 embutidas via `<img>`, não só referenciadas por path. Se falhar (Cloudflare indisponível pras imagens): warning, seguir sem preview — mas sinalizar isso claramente no resumo do gate (4e) já que o "artefato principal" fica ausente.

**Regenerar a variante com imagens embutidas (#3546, mesmo script da Etapa 3c) e re-servir localmente antes do gate:**
```bash
npx tsx scripts/embed-images-base64.ts \
  --html data/monthly/$CYCLE/_internal/cloudflare-preview.html \
  --images data/monthly/$CYCLE/_internal/public-images.json \
  --edition-dir data/monthly/$CYCLE \
  --out data/monthly/$CYCLE/_internal/cloudflare-preview-embedded.html
```
`missing` no stdout = imagem sem arquivo local (mantém URL remota, não bloqueia) — logar warn se não-vazio (exit code 1 é só sinal de falha PARCIAL, não fatal — não abortar a etapa por causa dele).

**Re-servir localmente (#3546)** — mesmo padrão stop-old → serve-new da Etapa 3c (o conteúdo pode ter mudado desde 3c — `draft.md` editado no Drive/local, pull do 4a — então o servidor de lá fica STALE):
```bash
OLD_PID=$(npx tsx scripts/json-field.ts --file "data/monthly/$CYCLE/_internal/preview-server-url.json" --get preview_url_pid)
[ -n "$OLD_PID" ] && npx tsx scripts/serve-preview.ts --stop-pid "$OLD_PID"

npx tsx scripts/serve-preview.ts \
  --file data/monthly/$CYCLE/_internal/cloudflare-preview-embedded.html --port 0 --watch --edition $CYCLE --detach \
  --persist-to data/monthly/$CYCLE/_internal/preview-server-url.json --field preview_url
```
Rodar em foreground com `--detach` (nunca em background nem com `&`, #9686 — mesmo motivo da Etapa 3c; o `--ensure` de lá vale também pra re-servir o gate desta etapa). Ler `preview_url` novo de `preview-server-url.json` pra popular `{preview_url}` no resumo do gate (4e) — diferente do Artifact, a URL muda a cada re-render (porta efêmera nova), nunca fica igual entre 3c e 4b.

**Checar `livros_promo` no manifest (#7862).** `monthly-preview-cloudflare.ts` já loga `warn: 04-livros-promo.jpg ausente` no stderr quando a captura (Chrome, roda só no `neo`) não rodou pro ciclo — mas esse warning saía só no log do script, DEPOIS do ponto em que o editor aprovaria o gate, então passava batido (2 ciclos seguidos, 2607-08 e 2608-09). Extrair pro banner do gate (4e) em vez de deixar só no log:
```bash
LIVROS_PROMO_PRESENT=$(npx tsx scripts/json-field.ts --file "data/monthly/$CYCLE/_internal/public-images.json" --get images.livros_promo --truthy)
LIVROS_IN_DRAFT=$(grep -cE '^\**LIVROS\**\s*$' data/monthly/$CYCLE/draft.md)
```
`LIVROS_PROMO_PRESENT=0` alimenta o item de aviso do resumo consolidado (4e) — nunca bloqueia (o box degrada com elegância pra só-texto, título/descrição/link intactos, sem `<img>` quebrado). Desde o #12040 o slot do `**LIVROS**` deixou de ter livro (hoje é o box de produto, #14703): o aviso só vale quando `LIVROS_IN_DRAFT` > 0 (ciclo antigo ou box colado à mão).

### 4c. Lint do draft (sumarizado)

```bash
npx tsx scripts/lint-monthly-draft.ts --cycle $CYCLE
```

Exit 1 = **guardrail crítico (#2794) disparou** (labels de seção não reconhecidos ou sonda de imagem < 3 `<img>`; desde o #14703 também box de produto ausente entre D2 e D3 ou com link sem destino, que se resolve rodando de novo o 2a-4) — NÃO prosseguir pro gate; voltar pra Etapa 2 e corrigar o draft (reforçar `**negrito**` nos labels), re-rodar 2b→2c→2d→4a→4b→4c→4c-3 (sem o 2d-2: `--record` só vale na passagem que veio do 2a-5, #17966; se o `writer-monthly` reescrever o draft, aí é a passagem do 2a-5, com 2a-5 e 2d-2). Exit 0 = ok (warnings de char-limit, se houver, são advisory — incluir no resumo do gate).

### 4c-2. Lint de densidade de referência (#5926)

```bash
npx tsx scripts/lint-density.ts --file data/monthly/$CYCLE/draft.md
```

Mesmo chamado da 2b-2. Resultado sumarizado no resumo do gate (4e): N frases > 30 palavras, N nomes próprios no corpo, N siglas, N stats — cada um com seu teto escalado. Advisory por padrão; `--strict` bloqueia (exit 1). Ver `context/artigo-especial.md` pro guia de redução.

### 4c-3. Guard de tag de afiliado Amazon (#8059)

```bash
npx tsx scripts/validate-amazon-affiliate-tags.ts data/monthly/$CYCLE/draft.md --audience diaria
```

**GATE-BLOCKING** quando exit 1 — mesmo guard do Stage 4 da diária (`.claude/agents/orchestrator-stage-4.md` §4c.2), aplicado aqui porque `_internal/cloudflare-preview.html` gerado por ESTA etapa (4b) é o MESMO HTML que os scripts `clarice-schedule-*`/`clarice-reapply-scheduled-html.ts`/`clarice-cta-ab-setup.ts` reusam como conteúdo de envio Clarice (reescrevendo a tag pra `claricenews-20` no caminho deles) — link Amazon sem `tag=`, com a tag da OUTRA audiência, ou atrás de encurtador (`amzn.to`/`link.amazon`/`amzlinks.in`) precisa ser pego AQUI, antes do HTML nascer, não só no lado do envio Clarice. Exit 1 → NÃO montar o gate ainda; corrigir o link na fonte (seed/snippet) e re-rodar 4b→4c→4c-2→4c-3 antes de seguir.

### 4d. Fact-check dos claims

Disparar `fact-checker` via `Agent` em modo mensal (#2793):

```
Agent({
  subagent_type: "fact-checker",
  prompt: "
    newsletter_path: data/monthly/$CYCLE/draft.md
    mode: monthly
    out_path: data/monthly/$CYCLE/_internal/04-fact-check.json
  "
})
```

Sem `social_path`/`approved_json_path` (não existem no mensal — o fact-checker extrai as URLs de fonte diretamente dos links ancorados dentro de cada `DESTAQUE N`, ver `.claude/agents/fact-checker.md` § Modo mensal). Sem auto-bloqueio — resultado vai pro resumo do gate (4e).

### 4e. Resumo consolidado + gate humano (pulado com `--no-gate`)

Apresentar ao editor:

```
📋 Revisão consolidada — diar.ia.br Mensal {YYMM}

🌐 Preview completo (local): {preview_url}

Lint (scripts/lint-monthly-draft.ts):
  Guardrail de render: {N} seções reconhecidas, {N}/3 <img> na sonda — OK
  D1: {chars} / 1.500 {✓|⚠}
  D2: {chars} / 1.200 {✓|⚠}
  D3: {chars} / 1.200 {✓|⚠}
  Box de produto entre D2 e D3 (#14703): {snippet de _internal/produto-box.json}{, cupom X, preço Y, válido até Z}
  [se o lint imprimiu "⚠  box de produto: ..." — cupom/oferta vence antes do envio]
  ⚠️ {aviso do lint}: trocar o snippet ou a oferta antes de enviar.

[se IMAGE_TOOL_CREDIT_WARNINGS não estiver vazio — #17968]
⚠️ Crédito das ferramentas: {avisos do image-tool-credit}. Conferir e decidir o crédito no PARA ENCERRAR antes de aprovar (nome editado é preservado; registro ilegível só resolve marcadores).

Guard de tag Amazon (scripts/validate-amazon-affiliate-tags.ts --audience diaria, #8059):
  {N} issue(s) — {✓ se 0, senão listar url + tipo}

Lint de densidade (scripts/lint-density.ts #5926):
  Palavras: {N} ({mult}× base)
  Frases > 30 palavras: {N} / {teto} {✓|⚠} (maior: {N} pal.)
  Nomes próprios no corpo: {N} / {teto} {✓|⚠} ({exemplos})
  Siglas em caixa alta: {N} / {teto} {✓|⚠} ({exemplos})
  Stats soltas: {N} / {teto} {✓|⚠} ({exemplos})

Fact-check (_internal/04-fact-check.json):
  {total} claims verificados — {sustained} sustentados, {attention_items} pedem atenção
  {listar DIVERGENT + superlativos não-sustentados, se houver}

[se Etapa 3 sinalizou selection == "fallback_last" — #5321, aviso repetido aqui já que a Etapa 3 não pausa mais]
⚠️ É IA? do recap: NENHUMA edição do mês teve poll elegível — usando o último dia ({EAI_EDITION}) por fallback. Motivo: {reason}. Responda "trocar-eia AAMMDD" pra escolher outra edição manualmente.

[se LIVROS_IN_DRAFT > 0 e LIVROS_PROMO_PRESENT != "1" — #7862, #12040]
⚠️ Box LIVROS sem imagem — 04-livros-promo.jpg ausente/não capturado neste ciclo (`scripts/capture-livros-promo.ts`, requer Chrome, roda só no `neo`). O box sai só-texto (título/descrição/link intactos, sem `<img>` quebrado) — nunca bloqueia o envio. Rodar a captura manualmente antes do gate se quiser a imagem neste ciclo.

[se CLARICE_TUTORIAL_STATUS == "ok" — #11836]
CLARICE — TUTORIAL: tutorial #{numero} "{titulo}" do Doc "Laboratório Clarice"
    (primeiro ainda não usado, ordem do Doc). O log JÁ foi gravado na Etapa 2
    (data/monthly/clarice-tutorial-log.json). Conferir no preview. Para trocar,
    editar o draft E a entrada do ciclo {CYCLE} nesse log (número + título do
    tutorial novo), senão a próxima mensal pula o tutorial errado.

[se CLARICE_TUTORIAL_STATUS == "fora-da-lista"]
⚠️  CLARICE — TUTORIAL: o ciclo {CYCLE} já está no log com "{entry.titulo}",
    fora do Doc "Laboratório Clarice"; escrever esse texto no draft no lugar do
    placeholder (o log não muda).

[se CLARICE_TUTORIAL_STATUS não é "ok" nem "fora-da-lista"]
⚠️  Seção CLARICE — TUTORIAL é PLACEHOLDER ([Placeholder — inserir aqui...]),
    motivo: {CLARICE_TUTORIAL_STATUS}{, CLARICE_TUTORIAL_DETAIL se exit 1}.
    O que fazer, por motivo:
    - conector-indisponivel / io: reconectar e rodar o passo 2a-2 de novo, ou
      preencher à mão com o primeiro tutorial ainda não usado (ordem do Doc
      "Laboratório Clarice", id 1KiuwIGyUP3JDhxoCPxV_EgWINWc-osIsSZ_Y1ZCjIIY)
      e acrescentar a entrada do ciclo em data/monthly/clarice-tutorial-log.json.
    - doc-invalido: a estrutura do Doc mudou (o stderr diz onde); corrigir o
      Doc ou o parser (scripts/lib/mensal/clarice-tutorial.ts).
    - log-ausente: data/monthly/clarice-tutorial-log.json sumiu; restaurar
      (data/ sincroniza entre as máquinas). Nunca recriar vazio: a sequência
      recomeçaria do #1, que já saiu.
    - log-invalido / log-diverge-do-doc: corrigir a entrada apontada no stderr
      (log malformado, ou Doc reordenado/reescrito) e rodar o 2a-2 de novo.
    - esgotado: os tutoriais do Doc acabaram; escrever um novo no Doc ou
      decidir o conteúdo.
    O preview acima mostra o placeholder literal. (CLARICE — DIVULGAÇÃO é texto fixo desde #11788.)

Aprovar? sim / editar / retry
```

- `editar` → editor edita `draft.md` local/Drive; re-rodar 4a→4b→4c→4c-3→4d após confirmação (4b já encerra o servidor de preview anterior e sobe um novo — sem teardown manual aqui).
- `retry` → re-rodar 4b→4c→4c-3→4d (mesmo draft, novo preview/lint/fact-check — útil se só o preview falhou em 4b; mesmo stop-old→serve-new de 4b).
- Imagem de destaque regerada a pedido do editor → rodar `npx tsx scripts/monthly-image-tool-credit.ts --cycle $CYCLE` antes de refazer o 4b (#17957: o render não corrige o crédito).

Após aprovação (`sim`), encerrar o servidor de preview local (#3546 — Etapa 5 não precisa dele, publica direto no Brevo) E a aba do Chrome (#3700 — mesma causa raiz do diário: `--stop-pid` só mata o processo, nunca a aba que `navigate` abriu, e ela fica órfã apontando pro loopback morto até o Chrome a reabrir num "Continuar de onde parei"), e gravar o checkpoint (#2795):

Em modo `local`, fechar a aba ANTES de matar o processo (best-effort, nunca bloqueante):
1. `mcp__claude-in-chrome__tabs_context_mcp` — listar as abas do grupo MCP atual.
2. Para a aba cujo `tabId` bata com `preview_url_tab_id` (`preview-server-url.json`), OU cuja URL aponte pra `127.0.0.1` **excluindo explicitamente a porta `4174` (porta fixa default do Studio, `scripts/studio-ui/server.ts` — excluir sempre, mesmo sem Studio rodando nesta sessão; nunca varrer `127.0.0.1` sem esse filtro, #3727)** (fallback — pega aba de um `retry`/`editar` anterior sem `tabId` persistido; os preview servers do próprio pipeline usam porta efêmera OS-assigned via `serve-preview.ts --port 0`, nunca `4174`, então a exclusão nunca esconde uma aba de preview legítima): (a) **página-cortina** — `mcp__claude-in-chrome__navigate` com `url: "about:blank"` nesse `tabId`; (b) `mcp__claude-in-chrome__tabs_close_mcp` nesse `tabId`.
3. Nenhuma aba encontrada, ou MCP indisponível: pular sem erro. Em `cloud`: pular inteiramente.

   **Exceção consciente ao #738 (CLAUDE.md)** — #3732: o `claude-in-chrome` indisponível/desconectado AQUI (só neste passo de teardown pós-gate, nunca no fluxo principal da Etapa 4) não renderiza halt banner nem aguarda resposta. Racional: o gate humano já foi respondido (`sim` — o editor já aprovou) antes deste passo rodar; falhar a limpeza de uma aba órfã não deveria reverter ou travar uma aprovação que o editor já deu. O #738 nunca listou este passo de teardown como dependente do Chrome MCP. Mesmo padrão de exceção documentada já usado pro Gmail MCP no relatório final de `/diaria-overnight` (`.claude/skills/diaria-overnight/SKILL.md`, regra 4 da seção de relatório) e pro teardown equivalente do orchestrator diário (`.claude/agents/orchestrator-stage-4.md`, §4d) — não citar esta exceção como precedente fora deste passo específico de teardown.

```bash
PID=$(npx tsx scripts/json-field.ts --file "data/monthly/$CYCLE/_internal/preview-server-url.json" --get preview_url_pid)
[ -n "$PID" ] && npx tsx scripts/serve-preview.ts --stop-pid "$PID"

npx tsx scripts/pipeline-sentinel.ts write --edition $CYCLE --step 4 --dir "data/monthly/$CYCLE" --outputs "_internal/04-fact-check.json"
```

---

## Etapa 5 — Publicação Brevo

**Resume check:** `_internal/05-published.json` existe com `status: "test_sent"` → pular para o gate.

### 5-pre. Push do mapa de seção/título pro KV do dashboard (#4405)

Antes de publicar (qualquer um dos 2 fluxos abaixo — legado 5a-5d ou canônico `clarice-schedule-sends`, ver "Fluxo multi-campanha" mais abaixo), empurrar o `prioritized.md` já aprovado pro KV do worker `clarice-dashboard` — sem isso, a coluna "Seção"/"Conteúdo" das tabelas de link fica sem dado pra este ciclo até alguém lembrar de rodar `--all` manualmente (RC4 do #4405):

```bash
npx tsx scripts/push-link-sections-kv.ts --cycle $CYCLE
npx tsx scripts/push-link-titles-kv.ts --cycle $CYCLE
```

**Fail-soft: warning, nunca bloqueia.** Requer `CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_WORKERS_TOKEN` no env (label `local`) — se ausentes ou se a chamada falhar por qualquer motivo (rede, permissão), registrar warning e seguir a Etapa 5 normalmente; o editor pode rodar os 2 comandos manualmente depois.

### 5a. Drive sync pull

Pull do `draft.md` antes de converter (editor pode ter editado no Drive após Etapa 4):

```bash
npx tsx scripts/drive-sync.ts --mode pull --edition-dir data/monthly/$CYCLE/ --stage 5 --files draft.md
```

Warning se falhar, nunca bloqueia.

### 5b. Verificar pré-requisitos do Brevo

Antes de rodar o script, verificar se `brevo_monthly.list_id` e `brevo_monthly.sender_email` estão preenchidos:

```bash
npx tsx scripts/check-brevo-monthly-config.ts
```

Se falhar com `ERRO: campos não configurados`, apresentar ao editor:

```
⛔ Publicação Brevo bloqueada: {campos} não configurados em platform.config.json.

Para desbloquear, complete a configuração da conta Brevo (#653):
  1. Criar lista de contatos no painel Brevo → copiar o ID numérico
  2. Verificar o email remetente no painel Brevo
  3. Preencher em platform.config.json → brevo_monthly: { list_id: <ID>, sender_email: "<email>" }
  4. Garantir que BREVO_CLARICE_API_KEY está definido no .env

Alternativa manual: abrir https://app.brevo.com e criar a campanha manualmente colando draft.md.
```

Encerrar Etapa 5 (não é bloqueio de pipeline — editor pode publicar manualmente).

### 5c. Criar campanha e enviar email de teste

```bash
npx tsx scripts/publish-monthly.ts --cycle $CYCLE --send-test
```

O script:
- Converte `draft.md` para HTML de email
- Usa o subject de `_internal/02-chosen-subject.txt` (se existir) ou o assunto do bloco ASSUNTO (1º item numerado, em draft antigo de 3 opções)
- Cria campanha Brevo como rascunho
- Envia email de teste para `platform.config.json → brevo_monthly.test_email`
- Salva `_internal/05-published.json`

Se o script falhar com erro de API:
- Verificar que `BREVO_CLARICE_API_KEY` está definido e é válido
- Se `list_id` ou `sender_email` ainda nulos: ver mensagem de bloqueio acima
- Se erro HTTP 4xx da API Brevo: exibir mensagem completa ao editor e encerrar (não retry)

### 5d. Revisar email de teste

**Antes de despachar, buscar o e-mail (#17795): o `review-test-email` não tem shell nem Gmail, só lê arquivo.** Grave o subject de `_internal/05-published.json` em `data/monthly/$CYCLE/_internal/arg-email-title.txt` (Write) e rode (já espera 20 s antes de buscar):

```bash
npx tsx scripts/fetch-test-email.ts --edition-dir data/monthly/$CYCLE/ --platform brevo \
  --title-file data/monthly/$CYCLE/_internal/arg-email-title.txt \
  --sent-after {test_sent_at de _internal/05-published.json}
```

- Exit 0 → `email_file` e `email_subject` saem do JSON.
- Exit 4 (Gmail REST indisponível) → buscar no top-level pelo conector Gmail (prefixo por `scripts/resolve-mcp-connector.ts --connector gmail`; `subject:"{subject}" newer_than:1d`, `FULL_CONTENT`, parte `text/html`) e gravar o corpo em `data/monthly/$CYCLE/_internal/.email-body.tmp` (Write); `email_subject` é o assunto da thread achada, nunca o esperado.
- Exit 3, qualquer outro exit, ou sem conector → **não despachar**: avisar no banner `⚠ e-mail de teste NÃO revisado` com o motivo. Nunca tratar como "sem achados".

```
Agent({
  subagent_type: "review-test-email",
  prompt: "
    edition_title: {subject de _internal/05-published.json}
    edition_dir: data/monthly/$CYCLE/
    attempt: 1
    platform: brevo
    email_file: {email_file}
    email_subject: {email_subject}
  "
})
```

O agente lê o arquivo e verifica a estrutura mensal. Retorno `inconclusive` vai ao banner como `⚠ e-mail de teste NÃO revisado`.

Se `review-test-email` retornar `issues` não-vazias, exibir ao editor junto com o banner abaixo.

### Checkpoint Etapa 5 (#5321 — deixou de ser gate interativo)

A campanha Brevo criada aqui é **rascunho** e o único envio real que este passo faz é o e-mail de teste (`{test_email}`, caixa do próprio editor) — o envio de verdade pra lista de contatos da Clarice é um passo **manual, fora do pipeline** (item 3 abaixo). Como não há ação irreversível pra terceiros neste ponto (critério 1 do rubrico "Perguntar é exceção", CLAUDE.md), este passo mirra o Stage 5 automático da diária: encerra o pipeline mensal sem pausar.

Ler `_internal/05-published.json` e imprimir banner:

```
📧 Campanha Brevo criada e email de teste enviado.

Assunto: {subject}
Preview: {preview_text}
Dashboard: {brevo_dashboard_url}
Teste enviado para: {test_email}

{se issues do review-test-email → listar aqui}

Próximos passos manuais (Etapa Clarice):
  1. Abrir o dashboard Brevo acima
  2. Conferir que renderizaram automaticamente (#1916/#1918): imagens 2x1 de
     D1/D2/D3, imagens do É IA?, e os boxes "Desconto exclusivo" + "Clarice
     Lab" (tutorial, #14704; vêm do draft, não precisam mais ser preenchidos/adicionados à mão)
  3. Revisar e enviar para a lista de contatos da Clarice — ação manual do
     editor no dashboard Brevo, fora deste pipeline.

Pipeline mensal encerrado. Pra regenerar a campanha (nova, a anterior fica
como rascunho no Brevo), peça "regenera a campanha Brevo" a qualquer momento.
```

Gravar o checkpoint final (#2795) imediatamente, sem esperar aprovação:
```bash
npx tsx scripts/pipeline-sentinel.ts write --edition $CYCLE --step 5 --dir "data/monthly/$CYCLE" --outputs "_internal/05-published.json"
```

---

## Outputs

Todos em `data/monthly/{ciclo}/` (ex: `data/monthly/2605-06/`):

- `_internal/raw-destaques.json` — coleta bruta (Etapa 1)
- `_internal/monthly-clicks.json` — ranking por cliques Use Melhor + Radar (Etapa 1d)
- `prioritized.md` — destaques aprovados + Use Melhor + Radar (Etapa 1)
- `_internal/clarice-laboratorio.{json,txt}` + `_internal/clarice-tutorial.json` — Doc "Laboratório Clarice" lido pelo conector e o tutorial escolhido do ciclo (Etapa 2a-2, #11836)
- `draft.md` — texto final (Etapa 2)
- `_internal/02-d1-prompt.md` — prompt imagem D1 (Etapa 2)
- `04-d1-2x1.jpg` — imagem D1 (Etapa 3; sem 1x1 desde o #12226)
- `01-eia.md` + `01-eia-A.jpg` + `01-eia-B.jpg` — É IA? novo (Etapa 3)
- `_internal/cloudflare-preview.html` — pré-render completo com URLs reais (Etapa 4)
- `_internal/public-images.json` — manifest url pública → filename local, input do embed base64 (Etapa 3/4, #3392)
- `_internal/cloudflare-preview-embedded.html` — variante com imagens embutidas em base64, servida localmente via `serve-preview.ts` no gate (Etapa 3/4, #3546 — CSP fix original #3392 espelhando o diário #3370)
- `_internal/preview-server-url.json` — URL + PID do servidor de preview local corrente (Etapa 3/4, #3546 — efêmero, não sobrevive entre sessões)
- `_internal/04-fact-check.json` — claims verificados (Etapa 4)
- `_internal/.step-N-done.json` (N=1..5) — checkpoints de conclusão por etapa, mesmo formato do diário (#2795)
- `_internal/05-published.json` — campanha Brevo criada (Etapa 5)
- `_internal/apoiadores-kit-preview.html` + `_internal/beehiiv-apoiadores-state.json` (nome residual do fluxo Beehiiv original, conteúdo channel-agnostic) — variante Kit pra apoiadores Mantenedor/Patrono (#4482 produto; canal Kit desde #7633, Brevo entre #4572/#4593 e #7633; opcional, fora da sequência 0-5 — gerados por `/diaria-mensal-apoiadores`, skill separada desde #4521, ver seção do envio extra abaixo)

## Notas

- **Apenas manual** — sem agendamento automático.
- **Publicação final é responsabilidade da Clarice** — o pipeline cria o rascunho, eles preenchem as seções de divulgação e enviam para a lista deles.
- **Brevo list_id e sender_email** precisam estar configurados em `platform.config.json → brevo_monthly` (#653). Se nulos, Etapa 5 exibe instruções e encerra sem bloquear.
- **Retrocompat de ciclos legados (#2795):** ciclos processados antes desta renumeração não têm `_internal/.step-N-done.json` nem `_internal/04-fact-check.json`. O resume check (acima) degrada graciosamente: sentinel ausente + output legado em disco (`draft.md`, `04-d1-2x1.jpg`, etc.) → tratado como etapa completa via fallback exit 3 do `pipeline-sentinel.ts assert`; sentinel ausente + Etapa 4 nunca tendo rodado (ciclo pré-#2793) → a ausência de `_internal/04-fact-check.json` faz a Etapa 4 rodar normalmente antes da Etapa 5 (idempotente e não-destrutivo — só produz um preview/lint/fact-check novos sobre o `draft.md`/imagens já existentes).

## Fluxo multi-campanha Clarice (canônico — #2009)

O fluxo `clarice-build-edition-sends → clarice-split-cells → clarice-schedule-sends` é o caminho **canônico** para ciclos com múltiplos envios (S1 A/B/C + S2/S3). O `publish-monthly.ts` (Etapa 5 acima) é o fluxo legado e será removido em release futuro.

**Não pular a "5-pre" acima** (push do mapa de seção/título pro KV, #4405) mesmo seguindo este fluxo em vez do legado 5a-5d — os 2 comandos (`push-link-sections-kv.ts`/`push-link-titles-kv.ts`) são independentes de qual script cria a campanha, só dependem do `prioritized.md` do ciclo.

**Passo obrigatório antes do `clarice-schedule-sends --schedule`**: setar o gabarito do É IA?:

```bash
npx tsx scripts/close-poll.ts --brand clarice --cycle $CYCLE --edition $CYCLE --answer A|B
```

`--edition` é o **ciclo** (o mesmo `$CYCLE`, ex: `2610-11`), nunca a data AAMMDD da edição diária selecionada pelo É IA? mensal: o Worker grava o gabarito da brand clarice sob o ciclo e recusa AAMMDD (#4157), e o `close-poll.ts` recusa antes da rede (#11809). `--answer` é obrigatório com `--brand clarice`: pegue o `ai_side` de `data/editions/{AAMMDD}/_internal/01-eia-meta.json` da edição diária de onde saiu a imagem do É IA? mensal.

Este comando grava `data/monthly/$CYCLE/_internal/.close-poll-clarice.json`. Sem ele, `clarice-schedule-sends --schedule` falhará com:

```
❌  ERRO: gabarito É IA? não setado para o ciclo {cycle}.
```

Para pular a verificação (não recomendado): `clarice-schedule-sends --schedule --skip-eia-guard`.

**Test-loop no fluxo multi-campanha**: usar `clarice-schedule-sends --send-test` antes do `--schedule`. Envia test email das células `d01-A/B/C` (S1) ou `d08` (S2/S3) para `brevo_monthly.test_email`. Disparar `review-test-email` via Agent após (mesmo fluxo da Etapa 5d acima).

---

## Envio extra Kit — apoiadores Mantenedor/Patrono (#4482 produto, canal Kit desde #7633, skill própria desde #4521)

Canal SEPARADO do envio Clarice/Brevo acima (lista Brevo dedicada, não a
`brevo_monthly` do envio canônico) — mesmo `draft.md`, audiência e
plataforma diferentes. **Migrado pra skill própria, separada de
`/diaria-mensal`** (#4521, decisão "skill manual separada, não uma etapa
nova dentro de /diaria-mensal" — o editor decide o timing independente do
ciclo 0-5 acima):

```
/diaria-mensal-apoiadores --cycle $CYCLE
```

**Desde #9474 a skill fecha o loop inteiro de divulgação da Retrospectiva**
(página `retrospectiva.diar.ia.br/{AAMM}` no ar + e-mail + apoia.se + LinkedIn
+ box no slot 2), com gate único e state por
canal. Nenhuma etapa 0-5 deste skill publica a página — quem publica é o Passo
3 de lá (`build-article-page.ts --push`).

Ver `.claude/skills/diaria-mensal-apoiadores/SKILL.md` para o fluxo completo
(render via `scripts/lib/mensal/monthly-apoiadores-kit-render.ts` com UTM
próprio `APOIADORES_KIT_UTM_PROFILE`, publicação via
`scripts/publish-monthly-apoiadores-kit.ts` — cria o broadcast Kit real,
agendado por padrão no 1º sábado do mês 06:00 BRT (regra em
`lib/mensal/monthly-send-schedule.ts`; com audiência confirmada já marca o
ciclo como `sent`), rascunho só com `--draft` ou se faltar <24h — NÃO rodar
"só pra preparar o rascunho" (#9513) —, idempotência/dedup do envio via
`scripts/lib/mensal/monthly-apoiadores-state.ts`, e o passo-a-passo de
publicação manual). **#7633 (260908): canal migrado de Brevo pra Kit** — o
backend da newsletter virou `"kit"` (#7388) e a base inteira migrou (#7386),
então manter um 2º ESP vivo só pra este envio era manutenção sem
contrapartida. **Correção do #7655:** a Brevo NÃO era um canal natimorto —
enviou o ciclo 2607-08 em 04/08/2026 (campanha 12, lista 8, 10 entregues,
4 aberturas únicas, 2 cliques), e o state local só dizia o contrário porque
`--mark-sent` nunca foi rodado depois do envio manual pela UI. Audiência =
TAG dedicada (`platform.config.json` → `kit_apoiadores.audience_tag`),
convergida com quem tem nível Mantenedor/Patrono por
`scripts/sync-apoio-mensal-tag-kit.ts` — **tag e não segmento** porque a
membresia de segmento do Kit não é legível pela API (`segment_id` é ignorado
em silêncio nas leituras), então segmento seria enviar sem poder conferir a
audiência. Os scripts `*-apoiadores-brevo.ts` e a chave `brevo_apoiadores`
saíram do repo no #14049 (registro do envio de 04/08 em
`docs/brevo-apoiadores-registro.md`). O canal ORIGINAL era Beehiiv, mas o
mecanismo de audiência multi-segmento ("Include and exclude segments") ficou
bloqueado atrás do plano Scale (workspace é Launch/free, confirmado ao vivo
no #4572/260804). **#7121 (260902): `scripts/render-monthly-beehiiv.ts`
foi removido** (sem consumidor de runtime — `readPublicImages`/`EXPECTED_IMAGE_KEYS`/
`missingImageKeys`, canal-agnósticas, migraram pra `scripts/render-monthly-apoiadores-brevo.ts` e, desde o #14049, moram em `scripts/lib/mensal/monthly-public-images.ts`);
`scripts/lib/mensal/monthly-draft-filter.ts` continua no repo, mas perdeu
`draftToEmailBeehiiv`/`BEEHIIV_UTM_PROFILE` (idem, sem consumidor) — o que
sobra (`filterDraftForApoiadores`/`isClariceOnlySection`/`stripRecomendacaoDiariaBlock`)
NÃO é órfão: é reusado sem modificação pelo render Kit (e antes pelo render Brevo).

Resumo das decisões de produto (issue #4482, sessão develop 260802b/260803,
não reabertas pela migração de canal): cadência = envio EXTRA num dia sem
edição diária pesada; segmento = só Mantenedor/Patrono (nunca a base
inteira, nunca reativação de inativos); seções `CLARICE — *`/`APRESENTAÇÃO`
removidas sem substituição (espaço reservado fica vazio — decisão mantida
pela skill nova, não reaberta).

Sem gate/checkpoint próprio no esquema `_internal/.step-N-done.json` deste
arquivo — este envio é opcional e roda fora da sequência 0-5 do ciclo, numa
skill separada.
