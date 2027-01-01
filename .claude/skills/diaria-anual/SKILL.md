---
name: diaria-anual
description: Gera a retrospectiva ANUAL da diar.ia.br a partir das edições diárias de 12-13 meses (3 a 7 temas e previsões), 2x por ano — aniversário (agosto) e janeiro. Etapas 0-6, gate na Etapa 4, envio EXTRA pelo Kit (#7569). Uso — `/diaria-anual [--tipo aniversario|janeiro] [--desde YYMM] [--ate YYMM] [--no-gate]`.
---

## Agenda de divulgação ciente da grade (#10819)

Esta regra substitui as menções abaixo a horários fixos de divulgação: os
horários antigos são preferências para posts NOVOS. Reusar o planner de
`scripts/divulgacao-slot-planner.ts` (2h entre posts da mesma conta, picos
07–09/12–14/18–21 BRT como palpite geral, sem dados por conta; janela 06–22).
A grade lê os stores diários (incluindo Reels/Shorts e collab do Instagram)
e GET /list do Worker, os agendados direto no Facebook (Graph API
`scheduled_posts`, por página habilitada) e a fila do X no Buffer
(`BUFFER_ACCESS_TOKEN`); cada fonte tem timeout de 10s e é fail-soft com
aviso. Stage 5 segue fixo conforme #10305. Não reagendar posts já registrados.
Mostrar os horários efetivos por conta e as premissas no gate; respeitar
avisos de grade incompleta. Não afirmar que todas as redes saem juntas.

`prep-annual-social.ts` gera `social-slots-linkedin.json`,
`social-slots-instagram.json`, `social-slots-threads.json`,
`social-slots-facebook.json` e `social-slots-x.json` em `_internal/` de cada
lote, além do arquivo comum `social-slots.json` (horário de referência). O `plan.json`
contém `plannedSlots` por rede; conferir o store contra esses horários.
O preparo recusa lote que já tenha publicação/agendamento: retomar pelos
arquivos existentes, sem refazer o plano. Os dias e a ordem da série continuam
os mesmos; o horário pode variar por conta/dia para respeitar a grade.


# /diaria-anual

Produz a edição **anual** da diar.ia.br: uma retrospectiva dos últimos 12 meses (13 na primeira rodada), escrita a partir das edições **diárias** publicadas no período.

## Argumentos

- `--tipo aniversario|janeiro` — define a janela default e se há bloco de aniversário.
  - `aniversario` → ago(N-1) a jul(N), **com** bloco de aniversário.
  - `janeiro` → jan(N-1) a dez(N-1), **sem** esse bloco.
  - Omitido: derivado do mês corrente (08 → `aniversario`, 01 → `janeiro`); em qualquer outro mês assume a rodada mais recente e **imprime banner** — nunca pergunta (#5321).
- `--desde YYMM` / `--ate YYMM` — sobrescrevem a janela. Vencem o default do tipo, inclusive um sozinho.
- `--no-gate` — pula o gate da Etapa 4.

**A janela pode não ter 12 meses.** A 1ª rodada cobre 13 (`--desde 2508 --ate 2608`, o primeiro ano inteiro do projeto: a primeira edição é de 27/08/2025). Todo texto que cite o período tem que usar o `label` da janela resolvida, nunca "os últimos 12 meses" fixo.

Diretório de trabalho: `data/annual/{AAAA}-{tipo}/` — o `AAAA` é o ano que a retrospectiva **fecha**, não o do envio (a rodada de janeiro/2027 cobre 2026 e mora em `2026-janeiro/`).

## O que a anual NÃO tem

Sem Use Melhor, sem Radar, sem "É IA?" e sem "O que mudou" (decisão do editor, 07/09/2026). Nenhuma etapa aqui chama `monthly-click-sections.ts`, `select-eia-edition.ts`, `eia-compose.ts` ou `close-poll.ts`. Se alguma dessas seções aparecer no draft, `lint-annual-draft.ts` reprova.

## Resume check

Cada etapa grava `_internal/.step-N-done.json` (mesmo formato da diária/mensal, `scripts/lib/pipeline-state.ts`). Antes de começar, checar de baixo para cima:

```bash
npx tsx scripts/pipeline-sentinel.ts assert --edition $SLUG --step N --dir "data/annual/$SLUG" --outputs "arquivo1,arquivo2"
```

- Etapa 6: `--outputs "social/06-scheduled.json"` → pipeline concluído.
- Etapa 5: `--outputs "_internal/05-published.json"` → pular pra 6.
- Etapa 4: `--outputs "_internal/04-fact-check.json"` → pular pra 5.
- Etapa 3: `--outputs "04-d1-2x1.jpg"` → pular pra 4.
- Etapa 2: `--outputs "draft.md"` → pular pra 3.
- Etapa 1: `--outputs "prioritized.md"` → pular pra 2.

Ao fim de cada etapa (1, 2, 3 e 5 sem pausar; a 4 e a 6 pausam no gate):

```bash
npx tsx scripts/pipeline-sentinel.ts write --edition $SLUG --step N --dir "data/annual/$SLUG" --outputs "..."
```

---

## Etapa 0 — Preflight

- `context/templates/newsletter-anual.md` e `context/editorial-rules.md` existem e não são placeholder.
- O cache de edições cobre a janela: `data/beehiiv-cache/posts/` (histórico) e `data/kit-cache/broadcasts/` (do cutover de 04/09/2026 em diante). A Etapa 1 acusa mês vazio — **mês sem edição nenhuma é sinal de cache faltando, não de mês sem newsletter**.

Sem gate, sem checkpoint.

---

## Etapa 1 — Coleta e análise

### 1a. Coleta

```bash
npx tsx scripts/collect-annual.ts --tipo $TIPO --desde $DESDE --ate $ATE
```

Resolve a janela, lê os dois caches, extrai os destaques de cada edição diária e agrupa por mês. Grava `_internal/raw-destaques.json` e `_internal/01-collect-report.json` (edições e destaques por mês + fonte usada).

O `$SLUG` sai daqui — o script o imprime no stdout (`slug`).

**Sinal Brasil (#9552):** a coleta pergunta ao Jev (pergunta Brasil do #8416) sobre cada destaque e decide `is_brazil` por `brazil_p >= 0,5`, gravando `brazil_p`/`brazil_signals`/`brazil_regex_signals` por destaque e `brazil_jev` no relatório. Sem `TYPESAFE_API_KEY` ou com a API fora, fica o `detectBrazil()` de sempre (warn no run-log) — nunca aborta. Se `brazil_jev.auth_error` for `true` (#9562 — key revogada, só os itens do cache responderam), avisar no gate que a `TYPESAFE_API_KEY` foi recusada (`brazil_jev.detail`), mesmo com `applied: true`.

**Ler o relatório antes de seguir.** Um mês com `destaques_found: 0` significa cache faltando ou formato não reconhecido, e a retrospectiva sairia com um buraco. Medição de referência da 1ª rodada (07/09/2026): ~270 edições e ~670 destaques, com os 13 meses populados e cobertura de 60–100% por mês. **Esses números crescem** — o cache de edições continua recebendo arquivos novos —, então use-os como ordem de grandeza, não como valor esperado: o que importa é nenhum mês estar zerado.

### 1b. Scoring por mês

Disparar `scorer-monthly` (o mesmo agente da mensal — rubrico mecânico, sem julgamento holístico) **em paralelo, um por mês**, cada um recebendo só os destaques daquele mês. São 12-13 chamadas concorrentes; mandar os ~670 destaques num prompt só não cabe.

Cada instância devolve os destaques do seu mês com `score` (0–100). Fundir de volta em `_internal/raw-destaques.json` e conferir (#16362): `npx tsx scripts/validate-agent-output.ts --kind monthly-scores --file {dir do ciclo}/_internal/raw-destaques.json` tem de imprimir `scored`; exit 1 ou `missing:N` = redisparar o scorer dos meses que faltam.

### 1c. Top-K por mês

```bash
npx tsx scripts/collect-annual.ts --tipo $TIPO --desde $DESDE --ate $ATE --select-top-k
```

Corta o top-K de **cada mês** (default `platform.config.json` → `annual.top_k_per_month`, hoje 10; `--top-k` sobrescreve), nunca globalmente: o mês de estreia tem 3 edições e o mês mais cheio tem 30+ — um corte global apagaria o começo da história. Grava `_internal/01-selected.json` **sem tocar no pool**, então trocar o K é re-rodar só este passo.

O script avisa se ainda houver destaque sem score — nesse caso o corte vira ordem de leitura em vez de mérito, e o passo 1b não rodou.

### 1d. Análise temática

Disparar `analyst-anual` via `Agent`:
- `raw_path = data/annual/$SLUG/_internal/01-selected.json`
- `out_path = data/annual/$SLUG/prioritized.md`
- `tipo`, `window_label`

Ele propõe **N temas (3–7) com justificativa do N** e as previsões.

### Checkpoint

Sem gate. Banner:

```
Janela: {label} ({N} meses)
Temas propostos: {N} — {lista}
Destaques analisados: {N} de {total} coletados
Meses vazios: {nenhum|lista}

Etapa 1 concluída — seguindo para a Etapa 2 (Escrita). O editor revisa tudo no
gate consolidado da Etapa 4; para ajustar antes, edite prioritized.md e peça
"reroda a Etapa 1".
```

---

## Etapa 2 — Escrita

Disparar `writer-anual` via `Agent` com `prioritized_path`, `raw_path`, `report_path`, `out_path`, `tipo`, `window_label` e `counts`.

O `counts` (bloco de aniversário) já vem apurado no relatório da Etapa 1 — `_internal/01-collect-report.json` → `counts`, com `edicoes_diarias`, `digests_mensais`, `artigos_especiais` e `especiais_ano_aproximado`. **Não conte por `readdirSync` na mão:** `data/monthly/` e `data/artigo-especial/` acumulam desde sempre, e a partir da 2ª rodada anual isso publicaria um número maior que o do período, com o texto ao lado dizendo "no período".

Se `especiais_ano_aproximado` for `true`, a janela não cobre anos inteiros e a contagem de especiais é por ANO (o diretório deles não guarda mês) — pode incluir um especial de fora da janela. Nesse caso, confira à mão antes de o número entrar no texto.

Depois:

```bash
npx tsx scripts/lint-annual-draft.ts --slug $SLUG
npx tsx scripts/lint-density.ts --file data/annual/$SLUG/draft.md
```

Exit 1 do primeiro = falha crítica (label não reconhecido, N fora de 3–7, seção proibida, tema que sairia sem imagem). **Não seguir** — corrigir o draft e re-rodar.

Depois: `Skill("humanizador", ...)` in-place no `draft.md`, e Clarice (`mcp__clarice__correct_text` + `scripts/clarice-apply.ts`). Falha em qualquer um dos dois: warning, segue.

**Subject: default opção 1** (#5321). Gravar a linha completa em `_internal/02-chosen-subject.txt`. **Invariante do ASSUNTO:** qualquer passo posterior que mexa no `draft.md` usa `Edit`, nunca `Write` cego; se `Write` for inevitável, restaurar o assunto logo depois.

Banner com as 3 opções (marcando a assumida) e segue.

---

## Etapa 3 — Imagens

Uma imagem 2:1 por tema — **N variável, não 3**:

```bash
for P in data/annual/$SLUG/_internal/02-d*-prompt.md; do
  N=$(basename "$P" | sed -E 's/02-d([0-9]+)-prompt\.md/\1/')
  npx tsx scripts/image-generate.ts --editorial "$P" --out-dir data/annual/$SLUG/ --destaque "d$N" --ratio 2x1
done
```

Sem "É IA?". Prompt sem resolução em pixels e sem Noite Estrelada (regra invariável).

```bash
npx tsx scripts/upload-annual-images-public.ts --slug $SLUG
```

Sobe as N imagens (N = número real de temas, não fixo) e grava `_internal/public-images.json` (URL pública → nome do arquivo local) — é o mapa que a Etapa 5 usa para achar `04-d{N}-2x1.jpg`.

---

## Etapa 4 — Revisão consolidada (gate único)

### 4a. Pré-render + preview local

```bash
npx tsx scripts/publish-annual-kit.ts --slug $SLUG --dry-run
npx tsx scripts/embed-images-base64.ts \
  --html data/annual/$SLUG/_internal/04-preview.html \
  --images data/annual/$SLUG/_internal/public-images.json \
  --edition-dir data/annual/$SLUG \
  --out data/annual/$SLUG/_internal/04-preview-embedded.html
```

Servir com `scripts/serve-preview.ts` no padrão stop-old → serve-new da mensal, **em foreground com `--detach` — nunca `run_in_background: true` nem `&`** (#9686, mesmo bug do Stage 4 diário #9678: o harness mata a background task no teto de tempo e o link morre com o editor ainda revisando; com `--detach` o comando sai em ~1-2s e o servidor vive até o `--stop-pid` do teardown ou, se ele nunca rodar, até o idle-exit/TTL do #9700), e persistir o `tabId` para o teardown:
```bash
npx tsx scripts/serve-preview.ts \
  --file data/annual/$SLUG/_internal/04-preview-embedded.html --port 0 --watch --edition $SLUG --detach \
  --persist-to data/annual/$SLUG/_internal/preview-server-url.json --field preview_url
```
Se o editor disser que o link não abre (ou antes de reapresentar o gate), re-servir sob demanda — idempotente, reusa o servidor se ainda estiver vivo:
```bash
npx tsx scripts/serve-preview.ts --ensure --file data/annual/$SLUG/_internal/04-preview-embedded.html --port 0 --watch --edition $SLUG --persist-to data/annual/$SLUG/_internal/preview-server-url.json --field preview_url
```

### 4b. Lints

```bash
npx tsx scripts/lint-annual-draft.ts --slug $SLUG
npx tsx scripts/lint-density.ts --file data/annual/$SLUG/draft.md
```

### 4c. Fact-check

`fact-checker` em modo mensal sobre o `draft.md`, `out_path = _internal/04-fact-check.json`.

**As PREVISÕES ficam fora do fact-check** — elas são extrapolação declarada do próprio período, sem fonte externa a verificar. Dizer isso no resumo do gate, para não parecer que a verificação passou por elas.

### 4d. Resumo + gate humano

```
📋 Revisão consolidada — diar.ia.br Anual {window_label}

🌐 Preview completo (local): {preview_url}

Janela: {label} — {N} meses ({total} edições, {total} destaques coletados)
Temas: {N} — {lista dos títulos}
Justificativa do N (analyst-anual): {resumo de 1 linha}

Lint (lint-annual-draft.ts):
  Render: {N} <img> para {N} temas — OK
  Tema 1: {chars} / 1.500 {✓|⚠}
  ...
  Previsões: {chars} / 2.000 {✓|⚠}

Lint de densidade: {resumo}

Fact-check: {total} claims — {sustained} sustentados, {atenção} pedem atenção
  (as PREVISÕES não são verificadas: extrapolação do período, sem fonte externa)

Confirma o N de {N} temas e aprova? sim / editar / retry
```

- `editar` → editor mexe no `draft.md`; re-rodar 4a→4c.
- `retry` → re-rodar 4a→4c com o mesmo draft.

Após `sim`: encerrar o preview (matar o PID e fechar a aba — excluindo sempre a porta 4174 do Studio, #3727) e gravar o checkpoint.

---

## Etapa 5 — Publicação

### 5a. Página pública — antes do e-mail e dos posts (#16526)

A página em `retrospectiva.diar.ia.br` não sai de nenhum outro passo: o e-mail e os posts não a publicam.

```bash
npx tsx scripts/build-annual-page.ts --slug $SLUG --push
```

Grava a edição completa e o trecho no KV do Worker `retrospectiva` (sem deploy; exige `CLOUDFLARE_ACCOUNT_ID` e `CLOUDFLARE_WORKERS_TOKEN`). O path sai do slug: `AAAA-aniversario` → `/aniversarioAAAA`, `AAAA-janeiro` → `/AAAA` (o ano coberto). O script imprime a URL.

Conferir no ar, com essa URL:

```bash
MARCADOR=''  # copiar o id="..." da linha "trava: ... a página sem credencial traz ..." impressa pelo push
curl -sS -A "diaria-studio/anual" "$URL_PUBLICA" | grep -c "${MARCADOR:?copie o marcador da linha trava do push}"
```

Tem de dar `1`. **HTTP 200 sozinho não prova nada:** sem trecho no KV o Worker também responde 200, com a tela de apoio ou de cadastro sem trecho. Exit ≠ 0 no push, push sem a linha `trava:`, `AVISO: trecho NÃO publicado` ou `0` na conferência (esperar 1 minuto e repetir uma vez, o KV propaga com atraso): **parar aqui**, sem e-mail e sem posts, corrigir e repetir o 5a. Editou o `draft.md` depois? Repetir o 5a.

Com a página no ar, acrescentar o path em `RETROSPECTIVAS_PUBLICADAS` (`scripts/lib/shared/retrospectiva-index.ts`) por PR, para ela entrar no sitemap e no índice (vale após o deploy dos Workers); isso não segura o 5b.

### 5b. E-mail

**Página só para apoiadores (`trava: apoio` no 5a):** fora do `--dry-run`, `publish-annual-kit.ts` recusa com exit 4, sem tocar o Kit (#18171), e não se contorna. Em `2026-janeiro` o e-mail é o modo curto da #18120. Enquanto ele não existir, a skill **para depois do 5a** (inclusive com `--no-gate`): não rodar os comandos abaixo, não gravar o checkpoint da Etapa 5, não ir à Etapa 6, e avisar que falta a #18120. A retomada volta à Etapa 5. Só o `--dry-run` (4a) roda.

```bash
npx tsx scripts/publish-annual-kit.ts --slug $SLUG
npx tsx scripts/publish-annual-kit.ts --slug $SLUG --send-test
```

Cria o broadcast na base própria **como rascunho** (`send_at: null`) e dispara o test email por um broadcast descartável escopado à tag `diaria-test-email`. Idempotente: uma segunda invocação atualiza o mesmo `broadcast_id` em vez de criar um 2º rascunho.

O lint roda de novo aqui — o draft pode ter mudado depois do gate.

**O disparo real é ação humana.** Esta skill não agenda nem envia: o editor abre o rascunho no Kit e dispara. É envio **extra** — a edição diária do dia sai normalmente.

Banner com `broadcast_id`, `public_url` e o lembrete de que o envio ainda não aconteceu. Segue para a Etapa 6 na mesma sessão.

---

## Etapa 6 — Mídias sociais

Cada tema vira um post, e as previsões viram mais um (N+1 posts), em todos os canais sociais da diária: **LinkedIn (página), Facebook, Instagram, Threads e X**, mais um post pessoal opcional no LinkedIn do editor. Mesmo desenho da publicação social da `/diaria-5-publicacao` (#6610), reaproveitando os mesmos publicadores **sem modificá-los**: `prep-annual-social.ts` monta, para cada dia de publicação, um diretório com a forma de uma edição diária (`social/{AAMMDD}/`), e os scripts da diária rodam sobre ele.

**Todo post se apresenta como parte da retrospectiva de aniversário** (decisão do editor, 12/09/2026) — o leitor que cai num post solto no feed precisa saber que ele é um capítulo de algo maior.

### 6a. Textos

Disparar um `Agent` (`subagent_type: "adhoc-opus-low"` — agent dedicado com `claude-opus-5-6`/`low` no frontmatter, #8941/#9081; o Agent tool não aceita `effort`) que lê `draft.md` e escreve `data/annual/$SLUG/social/03-social.md` seguindo as regras de `.claude/agents/social-writer.md` (§3a) e `.claude/agents/social-curto.md`, com as adaptações da anual:

- **`# Social`** — uma seção por post: `## t1` … `## tN` (N = temas do draft, na ordem do draft) e `## previsoes`. Exatamente 3 parágrafos, cada um até ~260 caracteres (1 slide de carrossel por parágrafo), 1 trecho em `**negrito**` por parágrafo, bloco de até 5 hashtags no fim, sem URL e sem CTA de canal (os publicadores injetam a linha de cada rede).
- **Abertura fixa, num parágrafo só dela, antes dos 3 parágrafos:** `Retrospectiva de 1 ano da diar.ia.br, parte {i} de {N+1}: {tema em poucas palavras}.` — a série tem N+1 partes, as previsões são a última (`…, parte {N+1} de {N+1}: as previsões.`); numerar só os temas ("de N") fazia a série parecer ter um post a menos (editor, 12/09/2026).
- **Post das previsões: uma previsão por linha, numeradas** (`1)`, `2)`, …), duas por parágrafo, fechando com a ressalva de que são tendências do período e podem errar. Numeral com `)` e não com `.`: o carrossel quebra o slide em fronteira de sentença (`. `), e `1.` viraria um ponto de corte. Negrito com o ponto final FORA (`**…**.`), senão a fronteira entre as duas previsões do slide some e elas saem num bloco só. Em rodada de janeiro, `Retrospectiva de {ano} da diar.ia.br`. Parágrafo separado por decisão do editor (12/09/2026); ela fica na legenda e sai do carrossel.
- **Números só os que estão no `draft.md`** (#1711) — os posts resumem a edição, não trazem apuração nova.
- **`# Curto`** — mesmas chaves, ≤280 caracteres ponderados (URL = 23), abrindo com `Retrospectiva de 1 ano da diar.ia.br ({i}/{N+1}):` e fechando com `Mais em {URL pública da retrospectiva}` + 1–2 hashtags. **Aqui a URL vai escrita por extenso**, não o placeholder `{edition_url}`: esses diretórios não são edição diária, e o `resolve-edition-url.ts` apontaria para outra coisa.
- **`# Capas`** — mesmas chaves, uma linha cada: o título da capa, **ligado à série de 1 ano e dizendo de onde o tema saiu e aonde chegou**, mesmo que fique mais longo (ex.: "Em um ano, o dano da IA passou de processo isolado a categoria de risco"); previsões sem "depois de um ano" ("Cinco previsões para os próximos meses") — decisões do editor, 12/09/2026.
- **`# Slides`** (opcional) — mesmas chaves: texto dos 3 slides do carrossel (parágrafos separados por linha em branco) quando ele não sai da legenda. Usado nas previsões: na legenda são uma lista contínua, uma por linha, com a ressalva em parágrafo próprio; no carrossel, duas por slide. Sem ele a capa usa o título narrativo do tema, que foi escrito para a edição e não se liga à série quando aparece solto no feed (decisão do editor, 12/09/2026). Acima do título a capa leva, sozinha, só o nome da série — "Retrospectiva de aniversário" (janeiro: "Retrospectiva {ano}"), via `_internal/social-cover.json` gravado pelo `prep-annual-social.ts` — **sem "tema i de N" e sem data** (decisões do editor, 12/09/2026). A frase de abertura "Retrospectiva de 1 ano da diar.ia.br, tema i de N: …" fica na legenda, mas sai do 1º slide de texto do carrossel (`slide_prefix` no mesmo arquivo), para não repetir a capa.
- **`# Pixel`** → `## post_pixel` (opcional) — post pessoal do editor, regras do §3b de `social-writer.md` (primeira pessoa, link `linkedin.com/company/diar.ia.br` no meio do texto, sem pergunta no fim). Publicação manual.

Conferir tamanhos antes de seguir — parágrafo acima do teto quebra a geração do carrossel.

### 6b. Imagem das previsões

A Etapa 3 gera uma imagem por tema, nenhuma para as previsões. Escrever o prompt em `data/annual/$SLUG/social/_internal/02-previsoes-prompt.md`, no mesmo formato dos `_internal/02-d{N}-prompt.md` do `writer-anual` (uma cena concreta que traduza as previsões, Van Gogh impasto, 2:1, sem resolução em pixels, sem Noite Estrelada), e gerar:

```bash
npx tsx scripts/image-generate.ts --editorial data/annual/$SLUG/social/_internal/02-previsoes-prompt.md \
  --out-dir data/annual/$SLUG/social/_img-previsoes/ --destaque d1 --ratio 2x1
cp data/annual/$SLUG/social/_img-previsoes/04-d1-2x1.jpg data/annual/$SLUG/social/previsoes-2x1.jpg
```

### 6c. Dias de publicação + imagens de feed

```bash
npx tsx scripts/prep-annual-social.ts --slug $SLUG [--start AAMMDD] [--time HH:MM]
```

**Um post por dia, em dias seguidos, sempre no mesmo horário** (decisão do editor, 12/09/2026): a partir de `--start` (default: amanhã, Brasília), às `--time` (default 09:30, `ANNUAL_SOCIAL_DEFAULT_TIME` — era 09:00 até 25/11/2026; com a grade fixa do #10305, Use Melhor 09:00, D2 12:00, D1 18:00, D3 21:00, o 09:00 caía no minuto do Use Melhor na página do LinkedIn), na ordem dos temas, previsões no último dia. A série fecha em N+1 dias; começar no dia do envio da edição aproveita o e-mail ainda fresco.

Os publicadores só aceitam diretório com 2–3 destaques, então o script agrupa os posts em **lotes** de 2–3 (6 temas + previsões → 3/2/2) — o lote é só a unidade de arquivo. A data e a hora de cada post ficam em `_internal/social-slots.json` do lote, e os publicadores as leem quando rodam com `DIARIA_SOCIAL_SLOTS_FILE` apontando para ele (`compute-social-schedule.ts`; sem a variável, a diária segue a grade de sempre). Grava também `social/plan.json` e, por lote, `02-reviewed.md`, `03-social.md` (`## d1..d3`) e as imagens 2:1 — a do tema sai pelo índice da URL em `public-images.json`, que continua certo mesmo se o editor reordenou os temas.

Para cada lote do plano:

```bash
npx tsx scripts/gen-social-card-4x5.ts --edition-dir data/annual/$SLUG/social/$LOTE
npx tsx scripts/gen-carousel-cards.ts --edition-dir data/annual/$SLUG/social/$LOTE --force
```

A capa 4:5 leva o título do tema e a categoria `RETROSPECTIVA DE ANIVERSÁRIO`; o carrossel sai com capa, os 3 parágrafos e o fecho.

### 6d. Gate humano

Publicar um artefato de revisão (via `artifact-design`) com, por dia: horário de cada post, a capa e os slides, o texto de feed e o curto. Perguntar `sim / editar / retry`. `editar` → o editor mexe em `social/03-social.md` e re-roda 6c. Com `--no-gate`, segue direto.

### 6e. Agendamento

Para cada lote do plano, na ordem — **cada publicador com `DIARIA_SOCIAL_SLOTS_FILE` na própria linha** (prefixo de comando, nunca `export`: fica escopado ao processo e não sobra no shell). Sem ela, os posts caem na grade da diária (data do lote, hoje D1 18:00 / D2 12:00 / D3 21:00). O arquivo (`{"edition": "AAMMDD", "slots": {...}}`) só vale para a edição que nomeia, então mesmo esquecido não mexe em outra edição:

```bash
D=data/annual/$SLUG/social/$LOTE
npx tsx scripts/upload-images-public.ts --edition-dir $D/ --mode social
DIARIA_SOCIAL_SLOTS_FILE=$D/_internal/social-slots-linkedin.json npx tsx scripts/publish-linkedin.ts  --edition-dir $D --schedule
DIARIA_SOCIAL_SLOTS_FILE=$D/_internal/social-slots-facebook.json npx tsx scripts/publish-facebook.ts  --edition-dir $D --schedule
DIARIA_SOCIAL_SLOTS_FILE=$D/_internal/social-slots-instagram.json npx tsx scripts/publish-instagram.ts --edition-dir $D --schedule
DIARIA_SOCIAL_SLOTS_FILE=$D/_internal/social-slots-threads.json npx tsx scripts/publish-threads.ts   --edition-dir $D --schedule
DIARIA_SOCIAL_SLOTS_FILE=$D/_internal/social-slots-x.json npx tsx scripts/prep-twitter-posts.ts --edition-dir $D
```

Cada publicador imprime `[compute-schedule] slot explícito para …` por post; ausência dessa linha significa que o post caiu na grade da diária. Conferir no `06-social-published.json` de cada lote que o `scheduled_at` de cada post bate com o slot do `plan.json` (dia e hora) antes de relatar.

X: para cada post que `prep-twitter-posts.ts` devolver, seguir os passos 2 e 3 do 5c-3b de `.claude/agents/orchestrator-stage-5.md`: `mcp__claude_ai_Buffer__create_post` com `mode: "customScheduled"` e o `dueAt` dele, e gravar cada resultado com `append-twitter-published.ts --published-path {published_path}`, inclusive `send_unknown`. O `to_check` do prep e todo envio ambíguo seguem `docs/x-send-unknown.md` antes de qualquer repetição (#16735). O `06-social-published.json` de cada dia é o registro de idempotência: re-rodar pula o que já foi agendado ou está em `send_unknown`.

Validar o estado dos canais antes de relatar (#573): LinkedIn, Facebook e Threads com `scripts/lib/publish-state.ts`, que não cobre Instagram nem X; Instagram pelo `06-social-published.json` que o publicador grava (`send_unknown` → seguir o aviso dele) e X pelo mesmo arquivo mais `list_posts`. Depois gravar o resumo em `social/06-scheduled.json` (dia, post, canal, `scheduled_at`, status). O `post_pixel`, se houver, fica para o editor publicar à mão no perfil pessoal, no mesmo dia do 1º post.

Banner final: tabela dia × post × canal com horário e status, mais o que falhou e o comando de retry.

---

## Fronteira de contexto

Esta skill não encadeia para nenhuma outra (#5578). Ao terminar a Etapa 6, escrever o sentinel, apresentar o resumo e parar.
