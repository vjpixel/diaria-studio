---
name: diaria-retro-semanal
description: DOIS carrosséis semanais — "clicked" (itens mais clicados da semana, publica domingo) e "highlights" (os 5 D1 da semana, publica sábado), com capa e CTA de assinatura, em Instagram, Facebook, Threads, LinkedIn e TikTok. Post social, nunca e-mail; o recap newsletter do LinkedIn é `/diaria-linkedin-semanal`. `--mode both` é o default. Uso — `/diaria-retro-semanal [AAMMDD-do-sabado] [--mode clicked|highlights|both] [--schedule] [--no-gates]`.
disable-model-invocation: true
---

# /diaria-retro-semanal

Monta e agenda DOIS carrosséis semanais de recapitulação do Instagram — issue
#4101, redesenhado pelo #4483, e desdobrado em dois carrosséis distintos pelo
#5330 (260815, briefing do editor). Skill própria (recomendação da issue
#4101, mesma lógica de `/diaria-mensal` ser separada do diário) — invocada
uma vez por semana, logo depois que a edição de sexta é escrita (Stage 2),
não como etapa do pipeline diário.

**Dois carrosséis, dois dias, mesma skill (`--mode`, #5330):**

| Modo | Conteúdo | Seleção | Publica |
|---|---|---|---|
| `highlights` | Os 5 D1 da semana | Ordem cronológica, SEM ranking por clique — não depende de dado de clique nenhum | **Sábado** (o próprio `AAMMDD-do-sabado`), 19:00 |
| `clicked` | Os 5 itens mais clicados da semana (D1/D2/D3/RADAR) | Ranking por taxa de clique verificado, ver `weekly-instagram-select.ts` | **Domingo** seguinte, 19:00 |

**Horário fixo (#10305):** sábado e domingo às 19:00 BRT
(`DEFAULT_WEEKLY_CAROUSEL_TIME`), decisão do editor de 25/11/2026 ao fim do
teste rotativo, que alternava `weekend_candidates` semana a semana. Com
`publishing.social.rotation.enabled: false` não há registro de fim de semana
a gravar; `--time` explícito continua sobrepondo o horário.

**Sem `--mode` explícito, a skill roda os DOIS (#5903)** — ver "Argumentos"
abaixo. `clicked` isolado só é o default de quem chama
`scripts/publish-weekly-social.ts` direto (back-compat, não é o comportamento
da skill).

Motivo dos dias separados: publicar os dois no mesmo dia competiria pelo
mesmo slot de feed do leitor. `DEFAULT_MODE_DAY_OFFSET` em
`scripts/publish-weekly-social.ts` é o parâmetro (`--day-offset` sobrescreve
por invocação, sem editar código). Cada modo é independente (seleção, cache
de card capa/CTA, persisted store e skip-existing nunca colidem entre os
dois, chave `{saturday}-{mode}`).

**`--mode both` (#5349): roda os 2 modos numa única invocação.** Em vez de
invocar a skill 2x na semana, `--mode both` dispara `highlights` e depois
`clicked` dentro da MESMA chamada — cada um com seu próprio agendamento
(sábado/domingo, `DEFAULT_MODE_DAY_OFFSET`), reportando sucesso/falha
independente: uma falha em `clicked` (ex: dado de clique incompleto) não
impede `highlights` de ser agendado, e vice-versa. O processo só sai com
código de erro se PELO MENOS 1 dos 2 modos falhar — o preview/gate humano
(Passos 2-3 abaixo) roda 2x em sequência (uma vez por modo) antes de
qualquer `--schedule`. `--mode clicked`/`--mode highlights` continuam
disponíveis pra quem preferir rodar um de cada vez (ex: só reagendar um dos
dois depois de corrigir algo). **`--day-offset` não compõe com `--mode
both`** (cada modo precisa do seu offset padrão próprio) — passar os dois
juntos aborta cedo com erro explícito; sobrescrever offset exige rodar os
modos separadamente.

**Slide de capa e CTA final (#5330, paleta ajustada na 2ª rodada de review —
#5345):** os dois carrosséis agora têm 7 slides, não 5 — abrem com um card de
apresentação e fecham com um card de CTA convidando a assinar, os dois sem
foto. Paleta CLARA canônica da marca (`COLORS.paper` fundo, `COLORS.ink`
texto, `COLORS.brand` teal de acento — mesma do site/newsletter), não mais um
fundo escuro imitando o overlay dos cards de notícia. **Título em tamanho
FIXO 84px (`WEEKLY_FLAT_CARD_LAYOUT`, #8480, 260919)** — antes era auto-size
que crescia até preencher o card (`fillingFontSize`, 46-148px); texto que não
coubesse a 84px encolhia sozinho, e a política do editor virou a mesma do
carrossel diário (#6078): ABORTAR e pedir reescrita, nunca encolher. Ver
`scripts/lib/weekly-flat-card.ts`. **O CTA final é o MESMO card do carrossel
diário desde 25/10/2026** (pedido do editor): texto, kicker e tamanho (62px,
`DAILY_CAROUSEL_LAYOUT`) vêm de `buildDailyCarouselCtaText` em
`scripts/lib/daily-carousel-card.ts`, fonte única. Os 84px valem só pra capa.

**Os 5 slides do meio são RECOMPOSTOS, não reusados como estão (#5345).**
Antes do #5345, cada card de notícia usava o clamp dinâmico de
`buildOverlaySvg` (44-88px, escalado pelo comprimento do próprio título) —
títulos de comprimento bem diferente publicados em dias diferentes da semana
saíam em tamanhos bem diferentes lado a lado no mesmo carrossel (50-88px numa
semana real, achado ao vivo do editor). O #5330 corrigiu isso computando 1
tamanho único por carrossel (`computeCarouselTitleFontSize`, o MENOR que
coubesse todos os títulos — ainda assim oscilava 62-88 conforme o conjunto
daquela rodada); **desde o #8480 (260919) o tamanho é sempre FIXO
(`WEEKLY_CAROUSEL_NEWS_CARD_SIZE`, 62px)** — `computeCarouselTitleFontSize`
segue existindo (só `--force-font-size` ainda o contorna manualmente) mas
deixou de ser o cálculo padrão. Título que não coubesse no tamanho fixo
ABORTA (`overlayTitleOverflows`) em vez de renderizar cortado — caso real de
item RADAR/USE MELHOR, que não tem o teto de 52 chars dos destaques.
`weekly-carousel-news-card.ts` gera um card
4:5 NOVO pra cada D1/D2/D3 selecionado, nesse tamanho único — a partir da
MESMA arte-base do card diário, mas **o `04-{destaque}-4x5.jpg` já publicado
no feed diário nunca é sobrescrito** (arquivo/upload novo, cacheado por
`{edição}-{destaque}-{hash do título e da categoria}-{fontSize}[-swipe]` em
`data/weekly/{carouselKey}/_internal/06-news-cards.json` — `fontSize` faz
parte da chave de propósito, um re-run com seleção diferente pode legitimamente
mudar o tamanho comum). Item de RADAR (modo `clicked`) também recebe o mesmo
`carouselFontSize` (repassado como `fontSizeOverride` a
`resolveOrGenerateSectionCardUrl` — a padronização visual vale pro
carrossel inteiro) — a diferença é só o MECANISMO de geração/cache: RADAR
usa o caminho sob demanda (#4513, ver abaixo), não o cache
`06-news-cards.json` de `weekly-carousel-news-card.ts` usado por D1/D2/D3.

**Renomeada de `/diaria-semanal` pelo #4483 (260803).** Duas decisões
anteriores da issue #4101 foram SUPERSEDIDAS — releia esta seção antes de
mexer no arquivo, o histórico do #4101 não reflete mais o comportamento
atual:

- **Canal: era só Instagram (#4483), Facebook E Threads voltaram pelo
  #5348, LinkedIn wired pelo #8052 — só X segue de fora.** Motivo do #4483
  pra tirar LinkedIn originalmente: a newsletter semanal do LinkedIn
  (`/diaria-linkedin-semanal`, #4456) passou a cobrir o recap de segunda —
  manter o post de sábado no LinkedIn duplicaria o recap com 2 dias de
  distância, e a newsletter ganha em alcance (notificação + e-mail, fora do
  ranqueamento de feed). **Essa lógica NÃO se aplica a Facebook/Threads/
  LinkedIn-carrossel** — não existe recap semanal nativo equivalente pra
  nenhum dos 3 — nem o editor os resgatou por esse motivo: foi uma decisão
  nova e própria (260815, #5348, "alcance/audiência adicional"; LinkedIn
  destravado pelo #8052 depois que #8050/#8083 resolveram o carrossel via
  API direta). Facebook saiu completo numa 1ª rodada (PR #5360); Threads
  exigiu uma unidade dedicada pra implementar carrossel de imagem com
  polling obrigatório de status no publisher, que não existia; LinkedIn
  ficou bloqueado até o Worker suportar `image_urls` nesse canal (#8050) —
  destravado com API direta (#8083) e finalmente WIRED em `publish-weekly-
  social.ts` pelo #8052, reusando o MESMO texto do Facebook (nenhum
  `formatLinkedInWeekly` foi criado — decisão do editor, briefing 260913b).
  Desde a #12371 (07/11/2026, épica #8055) o LinkedIn não recebe mais o carrossel de
  imagens como formato principal: os mesmos slides saem num documento PDF.
  Ver seção "#5348: expansão pra Facebook e Threads" abaixo pro detalhe
  completo (X nunca foi mencionado de novo).
- **Seleção: por taxa de clique verificado, de qualquer posição elegível
  (D1, D2, D3 ou RADAR)** — era "os 5 D1, sem ranking por clique, sem
  re-scoring". Dados reais de julho/2026 mostraram o D1 perdendo pra outro
  destaque da própria edição com frequência (ver #4483 pra números). **RADAR
  compete desde o #4513** (briefing do editor 260803) — até então ficava de
  fora por uma limitação técnica real: o carrossel do Instagram precisa de um
  card 4:5 com o TÍTULO já embutido na imagem (`gen-social-card-4x5.ts`), e
  só D1/D2/D3 tinham esse card PRÉ-gerado no Stage 3 diário. A solução não
  foi gerar o card preventivamente pra todo item de toda edição (mais caro, a
  maioria nunca seria usada) — é gerar SOB DEMANDA, só quando um item de
  RADAR de fato vence o ranking semanal, dentro do próprio
  `publish-weekly-social.ts` (ver
  `scripts/lib/weekly-instagram-ondemand-card.ts`). Stage 3 da diária
  (`image-generate.ts`) permanece intocado. Ver
  `scripts/lib/weekly-instagram-select.ts` pro detalhe completo (inclusive
  por que o núcleo de ranking É compartilhado com `weekly-linkedin-select.ts`
  desde o #4511). **USE MELHOR também competiu aqui, entre o #4513 (260803) e
  o #5319 (260814) — excluído por decisão do editor: o post semanal é sobre a
  notícia mais clicada da semana, não sobre tutorial/ferramenta. Regra
  permanente — não reabrir sem nova decisão explícita do editor.**
- **Produção sexta/sábado, publicação sábado** — inalterado.
- **Quantidade: continua 5** (comentário 260802 do #4483) — muda a
  DEFINIÇÃO ("os 5 mais clicados", não "1 por edição"), não o número.
  `WEEKLY_EXPECTED_ITEMS` em `scripts/publish-weekly-social.ts` é o
  parâmetro fácil de ajustar se isso mudar depois — não é uma constante
  investigada a fundo, é um default seguro.

## Argumentos

- `AAMMDD-do-sabado` — data do sábado ÂNCORA da semana (segunda a sexta
  anterior). **Se omitido (#5321, "Perguntar é exceção"): default — o
  próximo sábado** (`nextSaturdayAAMMDD()` em `scripts/lib/select-weekly-d1.ts`
  — se hoje já for sábado, resolve pra hoje) — e imprimir banner:
  `AAMMDD-do-sabado não informado — assumindo {AAMMDD} (próximo sábado).
  Passe explicitamente para outra data.` Nunca inferir silenciosamente sem o
  banner. Vale pros dois modos — só a data de AGENDAMENTO muda
  (`highlights` = o próprio sábado, `clicked` = domingo seguinte), a janela
  de conteúdo é a mesma.
- `--mode clicked|highlights|both` — qual dos dois carrosséis rodar (ver
  tabela acima). **Se omitido na invocação da SKILL (#5903, 260821): default
  — `both`, e imprimir banner** `--mode não informado — assumindo both (uso
  semanal normal, os 2 carrosséis). Passe --mode clicked|highlights
  explicitamente para rodar só um dos dois.` — mesmo padrão do
  `AAMMDD-do-sabado` acima, nunca rodar só 1 carrossel em silêncio.
  Achado ao vivo 260821: antes do #5903 esta mesma seção documentava
  "Default `clicked`" pro `--mode` omitido — correto SÓ para quem chama
  `scripts/publish-weekly-social.ts` DIRETO (back-compat de invocações de
  antes do #5330, o script preserva esse default), mas ambíguo pra quem
  invoca a SKILL (`/diaria-retro-semanal`, sem args — o uso normal
  semanal), que seguia o default do script e publicava só metade do
  trabalho da semana sem nenhum aviso. `both` (#5349) roda os 2 modos numa
  única invocação, cada um reportando sucesso/falha independente; o
  preview/gate humano (Passos 2-3 abaixo) roda 2x em sequência (uma vez por
  modo) antes de qualquer `--schedule`. `--mode clicked`/`--mode
  highlights` explícitos continuam disponíveis pra quem quiser rodar um de
  cada vez (ex: só reagendar um dos dois depois de corrigir algo).
  **`--day-offset` não é compatível com `--mode both`** (ver seção acima).
- `--schedule` — sem esta flag, a skill só mostra o PREVIEW (seleção +
  caption + horário planejado) e não agenda nada. Com a flag, agenda de
  verdade pelo Worker queue (`scheduled_at` explícito — nunca envio
  imediato).
- `--no-gates` — pula a confirmação interativa do Passo 3 e já roda com
  `--schedule` (auto-aprova, mesmo padrão de `/diaria-edicao --no-gates`).
- `--force-incomplete-week` — necessário quando a seleção preencheu menos de
  4 dos 5 itens esperados (pool insuficiente de candidatos elegíveis — poucas
  edições na semana e/ou muita exclusão comercial/própria). Sem a flag, o
  script imprime um aviso e ABORTA — não publica um post materialmente
  incompleto em silêncio. Passe a flag só depois de confirmar com o editor
  que a semana curta é legítima (feriado etc.).
- `--force-urls url1,url2,...` (#5905) — override manual da seleção
  algorítmica: lista de URLs separadas por vírgula, na ordem desejada do
  carrossel, substituindo `selectInstagramWeekly`/`selectInstagramHighlights`
  por uma escolha explícita do editor. Cada URL precisa casar com um
  candidato ELEGÍVEL do pool da semana (não-comercial/afiliado/próprio) —
  URL fora do pool ou bloqueada pela mesma exclusão comercial aborta com erro
  nomeando qual. Não compõe com `--mode both` (highlights e clicked têm pools
  de candidatos diferentes — rode os modos separados pra forçar os 2). No
  modo `clicked`, a intro da caption troca automaticamente pra uma frase
  neutra ("Os destaques da semana"), já que "os mais clicados" deixaria de
  ser verdade. Todo o resto do pipeline (imagem, agendamento, persistência)
  roda igual. Uso típico: o editor revisou o ranking completo (grupos de
  empate no preview do Passo 2, ou o ranking inteiro com `--show-ranking`,
  #10388) e discorda do desempate por ruído da seleção automática pra esta
  rodada.
- `--show-ranking` (#10388, só `clicked`) — imprime no preview o ranking
  elegível completo + os excluídos. Os grupos de empate saem sempre, sem
  esta flag.
- `--check-slot` (#10389) — ver Passo 0.
- `--summary-manifest` (#11062) — imprime o insumo do agente
  `weekly-summary-writer` (título, corpo e "Por que isso importa" de cada
  item selecionado + o caminho de `06-summaries.json`) e para. Ver Passo 2c.
- `--allow-why-fallback` (#11062) — aceita agendar sem resumo válido pra
  algum item; esses itens voltam a usar o "Por que isso importa" cru na
  legenda. Sem a flag, `--schedule` aborta. Só com confirmação do editor.

## Pré-requisitos

- As 5 (ou menos) edições da semana precisam ter `data/editions/{AAMMDD}/02-reviewed.md`
  no disco. A issue #4101 aponta o risco de retenção: se `data/editions/{AAMMDD}/`
  for limpo/arquivado antes do sábado, os destaques daquele dia não podem mais
  ser recuperados (o disco é a ÚNICA fonte pra edição de sexta, que ainda não
  foi publicada no Beehiiv no momento da produção).
- **Dois caches de clique, os dois obrigatórios** (só valem no modo
  `clicked` — `highlights` não ranqueia por clique). Ambos populados
  automaticamente no Stage 0 de cada edição diária:
  - `data/kit-cache/broadcasts/*.json` (`scripts/kit-sync.ts`, #7570) — **é
    daqui que vem o clique que conta hoje.** O envio migrou pro Kit em
    04/09/2026 (#7388/#7386) e a Beehiiv ficou com 0 assinantes ativos.
  - `data/beehiiv-cache/posts/*.json` (`scripts/beehiiv-sync.ts`) — arquivo
    histórico, e a única origem que o Passo 1 abaixo consegue enriquecer.

  **A seleção por clique lê os DOIS unificados; o manifest do Passo 1 é
  Beehiiv-only de propósito** — enriquecimento via MCP `list_post_clicks` é
  um conceito que só existe do lado Beehiiv (o Kit é REST comum). Manifest
  vazio **não** significa "sem dado de clique".

  Quando a mesma data tem post nas duas origens (janela de rampa,
  ~260817–260903), **o Kit vence** e o script avisa que o sinal do
  outro canal ficou de fora (#7637 — `matchPostsToWindow` em
  `scripts/lib/shared/click-window-resolution.ts`, compartilhado com
  `/diaria-linkedin-semanal`). Test-send do `review-test-email` nunca
  compete: é descartado por `recipients` abaixo do piso, **não** por
  `public` (edição real da rampa também sai `public: false`). Broadcast Kit
  cujas stats ainda não foram agregadas (`kit-sync.ts` rodou logo depois do
  envio) também fica de fora — sem `recipients` não dá pra distinguir edição
  de teste, então a data cai no warning de "sem dados de clique" e volta ao
  re-rodar o sync.
- Credenciais Instagram/Threads/LinkedIn (mesmas dos publishers diários):
  `DIARIA_LINKEDIN_CRON_URL` + `DIARIA_LINKEDIN_CRON_TOKEN` (Worker queue —
  mesmo endpoint usado pelo Instagram/Threads/LinkedIn diários,
  `channel: "instagram"`/`channel: "threads"`/`channel: "linkedin"`).
  Credenciais Threads propriamente ditas (`THREADS_ACCESS_TOKEN`/
  `THREADS_USER_ID`) vivem no ambiente do Worker (`workers/linkedin-cron`),
  não neste script — se ausentes no Worker, o dispatch do Threads marca
  `status:"dlq"` (via `fireQueueEntry`) sem afetar Instagram/Facebook/
  LinkedIn. Credenciais da API direta do LinkedIn (`LINKEDIN_ACCESS_TOKEN`/
  `LINKEDIN_AUTHOR_URN`, #8052/#8083) também vivem no ambiente do Worker —
  ausentes lá, o Worker recusa documento e carrossel no enqueue e o post
  sai como capa única (#10103), sem afetar os demais canais.
- Documento PDF do LinkedIn (#12371, épica #8055): o script gera o PDF na hora de
  agendar, a partir dos slides já publicados, grava em
  `data/weekly/{AAMMDD-do-sabado}-{mode}/_internal/06-carousel.pdf` e sobe
  pro KV do Worker do É IA? (`platform.config.json` →
  `poll.kv_namespace_id`, servido em `/img/{chave}`). O pedido ao Worker
  leva `document_url` (a URL pública do PDF, https) e `document_title`
  (título da capa + período da semana), e também `image_urls` com o
  carrossel, que é o plano B. O Worker só aceita documento com a credencial
  da API direta do LinkedIn configurada (sem ela, recusa com
  `linkedin_creds_missing`).
- Credenciais Facebook (#5348, mesmas do publisher diário `publish-facebook.ts`):
  `FACEBOOK_PAGE_ID` + `FACEBOOK_PAGE_ACCESS_TOKEN` (opcional `FACEBOOK_API_VERSION`,
  default `v25.0`). Ausentes → o dispatch do Facebook marca `status:"failed"`
  com `reason:"facebook_not_configured"` e segue em frente — NUNCA impede
  Instagram/Threads de publicar (canais são independentes, ver seção #5348
  abaixo).
- Para cada edição candidata a contribuir um item de DESTAQUE (D1/D2/D3): o
  card do carrossel é RECOMPOSTO com o tamanho de fonte único da rodada
  (#5345, ver seção "Slide de capa e CTA final" acima) — não mais lido pronto
  de `06-public-images.json`. O pré-requisito real é a arte-base do destaque
  já existir no disco na edição de origem (`04-{destaque}-4x5-nativo.jpg`,
  ou fallback `04-{destaque}-master.jpg`/`04-{destaque}-2x1.jpg` — mesma
  ordem de preferência de `gen-social-card-4x5.ts`), produzida pelo Stage 3
  diário. Sem essa arte-base, a recomposição falha e o carrossel inteiro
  falha junto (não publica parcial, ver Passo 3). Item de RADAR NÃO passa
  pelo cache de recomposição (`06-news-cards.json`) — o card 4:5 é gerado SOB
  DEMANDA (#4513, ver `scripts/lib/weekly-instagram-ondemand-card.ts`) só se
  o item vencer o ranking, mas recebe o MESMO `carouselFontSize` da rodada
  (o padrão visual do carrossel vale pra todos os itens, RADAR incluso —
  muda só o mecanismo de geração); a mesma regra de "falha o carrossel
  inteiro em vez de publicar parcial" vale se a geração sob demanda falhar
  (ex: crédito de API esgotado, fonte de marca ausente na máquina).

<!-- anchor: passo-0 -->
## Passo 0 — Checar se o slot de agendamento ainda está de pé (#10389)

Antes de qualquer outro passo, para os modos que esta invocação vai rodar
(os mesmos `--time`/`--day-offset` que serão usados depois):

```bash
npx tsx scripts/publish-weekly-social.ts --saturday {AAMMDD-do-sabado} --mode {both|clicked|highlights} --check-slot
```

Não lê edição nem cache: só calcula o horário de cada modo contra o relógio
e imprime `{saturday, now, slots: [{mode, scheduledAt, status,
minutesFromNow, advice}]}`. Sai **0** com todos os slots `ok` e **2** com
algum `expired` (já passou) ou `too-soon` (menos de 10min, margem da Graph
API). Invocação tardia no sábado (depois das 19:00) cai aqui no
`highlights`. Antes do #10389 isso só aparecia como erro no `--images-only`
do Passo 2a, depois do Passo 1 e do preview.

Com exit 2, o `advice` de cada slot vencido lista as saídas: outro horário
no mesmo dia (`--time HH:MM`, já sugerido), o dia seguinte (`--day-offset
N`) ou pular aquele modo e rodar só o outro com `--mode` explícito. É
trade-off do editor (critério 2 de "Perguntar é exceção": muda quando o
leitor vê o post). Em sessão interativa, pergunte com essas opções e a
sugestão de `--time` como recomendada. Com `--no-gates`, aplique o `--time`
sugerido (ou `--day-offset` se não houver horário viável no mesmo dia) e
registre a premissa no resumo final. `--day-offset` não compõe com `--mode
both`: ao aplicá-lo, rode os 2 modos separados nos passos seguintes. O
preview do Passo 2 repete o mesmo aviso no stderr, caso este passo tenha
sido pulado.

## Passo 1 — Aquecer o cache Kit

**Só se aplica ao modo `clicked`** — `highlights` não ranqueia por clique,
então `--manifest-only` sempre retorna `posts_needing_clicks: []` nesse modo
(pule direto pro Passo 2).

**1a. Sempre, antes de tudo (#7629):**

```bash
npx tsx scripts/kit-sync.ts
```

Incremental e barato (mesma chamada que o Stage 0 diário faz no batch
0h.1-kit, #7570) — rodar duas vezes não custa nada. **Não é opcional:** o
Kit é o canal vivo desde 04/09/2026 (#7388), e numa máquina que não rodou
Stage 0 recente (clone fresco, `data/` ainda sincronizando pelo Google Drive,
ou um dia sem edição) `data/kit-cache/broadcasts/` pode estar vazio. Aí a
seleção sairia com **0 cliques pra semana inteira, em silêncio** — o
manifest do passo 1b NÃO cobre isso (é Beehiiv-only, ver abaixo).

**1b. Lado Beehiiv: sem enrichment desde o #11225.** O agent
`beehiiv-clicks-enricher` foi aposentado (a Beehiiv é só arquivo histórico e
não publica edição nova; a semana sai pelo Kit, coberto pelo 1a).
`publish-weekly-social.ts --saturday {AAMMDD-do-sabado} --mode clicked
--manifest-only` segue disponível como diagnóstico: `posts_needing_clicks`
não-vazio só acontece se a janela pegar uma edição antiga publicada pela
Beehiiv, e aí o script exige `--force-incomplete-click-data` pra seguir.

## Passo 2 — Preview (sempre, sem `--schedule`)

```bash
npx tsx scripts/publish-weekly-social.ts --saturday {AAMMDD-do-sabado} --mode {clicked|highlights}
```

Sem `--schedule`, o script nunca faz chamada de rede — só imprime:
- Quais edições da semana têm `02-reviewed.md` no disco.
- Os itens selecionados (modo `clicked`: taxa + título + edição de origem;
  modo `highlights`: os 5 D1 em ordem cronológica, sem taxa).
- Warnings (empates dentro do ruído de 1 clique — só `clicked`, edições sem
  dado de clique — só `clicked`, linguagem comercial suspeita em item
  selecionado — os dois modos, etc).
- **Os grupos de empate (#10388, só `clicked`):** para cada vaga decidida
  pelo desempate editorial, o vencedor e quem perdeu aquela vaga, com taxa,
  edição e posição de origem (`D1`/`D2`/`D3`/seção). Empate sem dado de
  clique real sai rotulado "NÃO genuíno". Leve esse bloco pro Artifact do
  Passo 2b e pro gate do Passo 3. Com `--show-ranking`, o script imprime
  também o ranking elegível inteiro por taxa (marcando a posição de cada
  selecionado no carrossel) e os excluídos (comercial/afiliado/próprio).
  É a base pra um `--force-urls` quando o editor discordar do desempate.
- Slot de agendamento vencido (#10389): mesmo aviso do Passo 0, no stderr,
  sem abortar o preview.
- A caption formatada do Instagram, Facebook E Threads (#5348) — MESMOS
  títulos numerados; Instagram/Facebook incluem 1 linha de contexto (o
  resumo escrito no Passo 2c, #11062; sem ele, o `why` do destaque ou a 1ª
  frase de `body` pra RADAR, marcado no bloco `── resumos ──`), Threads NÃO (orçamento
  de 500 chars do canal não sobra pra isso com 5 itens, ver
  `format-weekly-social.ts`). A CTA final também diverge por canal:
  Instagram "link na bio"; Facebook/Threads link clicável direto no corpo.
  Desde o #5345, a linha de contexto (Instagram/Facebook) sai SEMPRE
  inteira, sem truncar em N chars por item (um cap de 140 chars cortava a
  frase no meio, ilegível) — no Instagram a única rede de segurança é o
  limite de 2200 chars da caption INTEIRA (`truncateAtLimit`,
  `format-weekly-social.ts`), que corta preservando palavras inteiras se o
  total estourar; Facebook não tem esse cap; Threads tem um cap MUITO mais
  apertado (500 chars, imposto pela própria API). **LinkedIn (#8052) reusa
  literalmente a caption do Facebook** — sem entrada própria no preview,
  sem `formatLinkedInWeekly` (decisão explícita do editor, briefing
  260913b) — inclusive o link clicável no corpo, diferente da convenção do
  publisher DIÁRIO do LinkedIn (`LINKEDIN_CTA_LINE = null`, link vai como
  comentário separado) — divergência aceita, não um bug.
- O horário de agendamento planejado (sábado pra `highlights`, domingo pra
  `clicked`) — MESMO horário pros 4 canais.

Se **nenhum candidato** (nenhum DESTAQUE 1/2/3 com URL em nenhuma edição da
semana) foi encontrado, o script já encerra aqui — nenhum publisher é
chamado, nada é agendado, e a skill deve reportar isso ao editor sem tentar
prosseguir.

<!-- anchor: passo-2c -->
## Passo 2c — Resumo de cada item (#11062, obrigatório antes do Passo 2b)

A linha embaixo de cada título na legenda (Instagram, Facebook, LinkedIn; o
Threads só tem títulos) é escrita pelo agente `weekly-summary-writer`, não
copiada do "Por que isso importa" da newsletter, que fora da matéria conta a
consequência sem dizer o que aconteceu. Regras do editor (25/10/2026): não
repetir o título, fato concreto primeiro, se ler sozinho, 1 frase (no máximo
2 curtas). Pra cada modo rodado:

```bash
npx tsx scripts/publish-weekly-social.ts --saturday {AAMMDD-do-sabado} --mode {clicked|highlights} --summary-manifest > {scratchpad}/summary-manifest-{modo}.json
```

```
Agent(subagent_type="weekly-summary-writer", prompt="Manifest: {scratchpad}/summary-manifest-{modo}.json")
```

O agente grava `data/weekly/{sábado}-{modo}/_internal/06-summaries.json`
(chave = URL do item).

**Humanizador e Clarice sobre os resumos (#11065), na ordem da diária.** Os
títulos não passam (já vieram da newsletter humanizada e corrigida no Stage
2). Os dois modos podem ir juntos num passe só. `{P}` = o `06-summaries.json`
de cada modo:

1. Snapshot da versão do agente (`summary_raw`, idempotente):
   `npx tsx scripts/weekly-summaries-passes.ts snapshot --path {P}`
2. Humanizador, passe completo, sobre os campos `summary` de todos os modos:
   ```
   Skill("humanizador", "Leia {P-clicked} e {P-highlights}, humanize SÓ o campo summary de cada item que ainda não tem summary_clarice (passe completo; item com summary_clarice já passou numa rodada anterior e fica como está), calibrando a voz com data/past-editions-recent.md, e salve no mesmo arquivo sem tocar url, title, summary_raw nem carouselKey. Teto: 200 caracteres e 2 frases por resumo.")
   ```
   Depois: `npx tsx scripts/weekly-summaries-passes.ts humanized --path {P}`
   (grava `summary_humanized` e revalida o texto).
3. Clarice: antes do lote, a sonda de erro conhecido (#15007, a mesma do REST,
   #14849): `npx tsx scripts/weekly-summaries-passes.ts probe-text` imprime a
   frase com erros; mande-a por `mcp__clarice__correct_text` e grave as
   sugestões dela na chave `"__probe__"` do JSON abaixo. Depois, pra cada
   resumo ainda sem `summary_clarice`, `mcp__clarice__correct_text` com o
   `summary_humanized`, uma chamada por vez (serial, #4952; item já corrigido
   numa rodada anterior não precisa de entrada no JSON de sugestões, #11110). Grave as
   sugestões em `{scratchpad}/clarice-{modo}.json` no formato
   `{ "__probe__": [ ... ], "<url>": [ {from, to, ...}, ... ] }` (lista vazia
   quando não houver sugestão) e aplique todas (regra do projeto: sempre aceitar).
   Sonda com 0 sugestões é o MCP respondendo sem revisar: o script registra
   `passes.clarice = "falhou"` e mantém o texto humanizado, como o REST; aí
   tente o `--rest`. Sem a chave `"__probe__"`, o script recusa (exit 2).
   Comando: `npx tsx scripts/weekly-summaries-passes.ts clarice --path {P} --suggestions {scratchpad}/clarice-{modo}.json`
   MCP fora: `... clarice --path {P} --rest` (fallback REST, `CLARICE_API_KEY`,
   #1329). REST fora também: o script registra `passes.clarice = "falhou"`,
   mantém o texto humanizado e segue (sem halt: o texto é curto e o editor
   revisa no gate); sem chave, `--failed "motivo"` faz o mesmo registro.

Rastro no próprio JSON: `summary_raw` (agente), `summary_humanized`
(pós-Humanizador) e `summary` (final, o que vai pra legenda). `humanized` e
`clarice` revalidam o texto FINAL com as regras abaixo e saem com exit 1
listando o item que estourou. Recuperação: encurte o `summary` à mão, rode
`humanized` de novo (o texto editado vira a nova base em `summary_humanized`)
e só então `clarice`. Nunca reaplique `clarice` direto sobre um `summary`
ajustado à mão: a Clarice parte de `summary_humanized` e descartaria o ajuste.
Por isso o `clarice` aborta (exit 2, "ajuste manual detectado") quando o
`summary` diverge da saída do último passe. Ajuste à mão depois da Clarice,
já perto do gate, pode ficar como está; ele só precisa de `humanized` +
`clarice` se você quiser que a Clarice revise o texto novo. Re-rodar o
agente (inteiro ou só um item via SendMessage) zera os passes (comece do
snapshot), mas não o rastro dos itens que ele não mudou (#11110): o agente
regrava o arquivo sem `summary_raw`/`summary_humanized`/`summary_clarice`, e
o `snapshot` os recupera de `_internal/06-summaries.trail.json` (cópia que o
script grava a cada passo) pra todo item cujo `summary` bate com o final de
lá. Esses itens passam direto pelo `humanized` e pela `clarice`; só o item
reescrito refaz o caminho.

Re-rode o preview do Passo 2: a legenda já sai com os
resumos, e o bloco `── resumos ──` marca item sem resumo válido. Barram o
`--schedule`: resumo ausente, vazio, com mais de 200 caracteres, com mais de
2 frases, que repete o título, ou com markdown/seta. Só aviso no stderr:
começa com referência solta, o arquivo tem resumo de URL fora da
seleção, ou os resumos não passaram pelo Humanizador/Clarice (ou a Clarice
falhou), avisado também no bloco `── resumos ──` (#11065). Arquivo corrompido, de outro carrossel ou com entrada malformada
falha o modo inteiro com a causa. O stdout do `--summary-manifest` é só o
JSON (o log vai pro stderr). Resumo inválido: peça ao agente pra
reescrever aquele item (SendMessage) ou ajuste à mão no JSON, e re-rode.
Mudou a seleção (`--force-urls`, outro horário que mude o pool)? Rode o
manifest e o agente de novo: item sem resumo barra o agendamento. Os resumos
entram no Artifact do Passo 2b e no gate do Passo 3, onde o editor pode
pedir ajuste.

<!-- anchor: passo-2b -->
## Passo 2b — Publicar a prévia visual do artefato (#8022, obrigatório antes do Passo 3)

Pedido do editor (12/09/2026, sessão de agendamento do recap semanal
260912) — mesmo padrão já resolvido pro Passo 7b de
`/diaria-linkedin-semanal` (#8027): revisar caption + seleção só em texto
de terminal é mais difícil de avaliar num skim rápido do que um preview
visual formatado. Este passo NUNCA é opcional — roda sempre, mesmo com
`--no-gates` (o gate que ele antecede pode ser pulado; a publicação da
prévia, não). Só o TOP-LEVEL do Claude Code tem acesso à ferramenta
`Artifact` — este passo pressupõe que quem executa é a sessão top-level (o
caso normal de `/diaria-retro-semanal` invocada diretamente).

**Passo 2a — resolver as imagens de verdade (#8385, obrigatório antes de
publicar o Artifact).** Antes do #8385, este passo mostrava só a CAPTION em
texto — o carrossel de imagens (o que de fato aparece no feed) só existia
depois de publicado. Pra cada modo efetivamente rodado, rode:

```bash
npx tsx scripts/publish-weekly-social.ts --saturday {AAMMDD-do-sabado} --mode {clicked|highlights} --images-only
```

Sem `--schedule` e sem `--images-only` compostos com `--mode both` (rode os
2 modos separados se `--mode` foi omitido — mesmo padrão do Passo 2). O
script resolve/gera a MESMA pipeline de imagem que `--schedule` usaria
(capa recomposta, 1 card 4:5 recomposto por item no tamanho único da
rodada, CTA — inclusive geração sob demanda de item de RADAR, #4513, se for
o caso) e imprime 1 objeto JSON puro no stdout (o log narrativo vai pro
stderr, então `JSON.parse(stdout)` funciona direto, #11738) —
`{saturday, mode, carouselKey, scheduledAt, cover, cta, items:
[{index, title, url, editionDate, imageUrl}], carouselImageUrls}` — sem
despachar pra nenhum canal e sem tocar em
`06-weekly-published.json`. Idempotente pelo mesmo cache que `--schedule`
usa: se as imagens já foram resolvidas antes (rodada anterior ou
`--schedule` já rodou), não regenera nem gasta de novo.

Baixe as `carouselImageUrls` de cada modo pro scratchpad (`curl` ou
equivalente) — são as imagens REAIS que vão publicar, na ordem exata do
carrossel (capa → itens → CTA).

Publique via `Artifact`, imediatamente após o Passo 2a e ANTES do Passo 3:

1. **Conteúdo:** para cada modo efetivamente rodado nesta invocação — os
   DOIS lado a lado em seções separadas quando `--mode` foi omitido (`both`,
   default, #5903), ou só o modo único quando `--mode clicked`/`--mode
   highlights` foi passado explícito:
   - **O carrossel de imagens de verdade** (#8385) — os slides do Passo 2a
     na ordem real de publicação (capa → 1 card por item selecionado → CTA),
     publicados como `files` do Artifact (imagens locais baixadas no Passo
     2a — CDN externo não carrega dentro do Artifact) e renderizados como
     `<img>` de verdade, não como descrição em texto. É o que dá pro editor
     avaliar tamanho de fonte, corte, card capa/CTA — o que a caption em
     texto nunca mostrou.
   - A caption dos 4 canais (Instagram, Facebook, Threads, LinkedIn) já
     formatada pelo Passo 2, apresentada de forma legível (tipografia real,
     quebras de linha preservadas, itens numerados) — nunca HTML cru
     despejado, e nunca texto novo/reescrito: é uma RENDERIZAÇÃO do que o
     Passo 2 já produziu.
2. **Junto de cada modo:** os itens selecionados (taxa de clique + título +
   edição de origem no modo `clicked`; os 5 D1 em ordem cronológica no modo
   `highlights`), os warnings pendentes que o Passo 2 relatou (empates,
   edição sem dado de clique, linguagem comercial suspeita), e o horário de
   agendamento planejado (sábado para `highlights`, domingo para `clicked`).
3. **Título do Artifact:** algo como "Instagram Semanal {AAMMDD-do-sabado}"
   — `favicon` à escolha (ex: 📅).
4. **Nota do mecanismo, visível no topo:** que este carrossel publica
   automaticamente em Instagram, Facebook, Threads e LinkedIn (#5348/#8052)
   via `publish-weekly-social.ts --schedule` — sem gate por canal — e que o
   gate humano do Passo 3 é o ponto de confirmação, não este preview em si.

Publicada a prévia, apresente o link ao editor ANTES do Passo 3 — é o ponto
em que ele revisa o carrossel de imagens + caption + seleção em skim
visual, em vez de aprovar direto a partir do texto impresso no terminal
pelo Passo 2.

Se a resolução de imagem do Passo 2a falhar (mesmos motivos de falha do
Passo 4 — arte-base ausente, geração sob demanda falhando), trate como o
caso de borda "Item selecionado sem imagem gerada" abaixo — não prossiga
pro Artifact/gate com um carrossel incompleto.

## Passo 3 — Gate humano (pulado com `--no-gates`)

Mostre o preview completo (itens selecionados + taxa de clique + warnings +
caption + horário) e peça confirmação explícita antes de agendar de
verdade. Se o editor não responder ou pedir ajuste, não prossiga
silenciosamente.

<!-- anchor: passo-4 -->
## Passo 4 — Agendamento real

Script cuida de tudo, inclusive persistência de estado
(`data/weekly/{AAMMDD}/06-weekly-published.json`, idempotente via
skip-existing — chave `destaque: "weekly-{mode}"` por `platform` (4 canais
desde o #8052: `instagram`/`facebook`/`threads`/`linkedin`), os dois modos
nunca colidem no mesmo arquivo, e os canais nunca colidem entre si):

```bash
npx tsx scripts/publish-weekly-social.ts --saturday {AAMMDD-do-sabado} --mode {clicked|highlights} --schedule
```

Carrossel: 7 slides — capa (sem foto) + 1 card 4:5 por item selecionado
(resolvido pelo destaque/edição de origem PRÓPRIOS de cada item — 2 itens
podem vir da mesma edição, e uma edição pode não contribuir nenhum) + CTA
final (sem foto). O tamanho de fonte comum do carrossel
(`WEEKLY_CAROUSEL_NEWS_CARD_SIZE`, 62px fixo — #8480) é o mesmo em toda
rodada (não depende mais do SET de itens selecionados); título que não coubesse
aborta antes de renderizar (ver seção acima). Cada item D1/D2/D3 é então
RECOMPOSTO nesse tamanho (`resolveOrGenerateNewsCardUrl`, #5345 — ver seção
acima), nunca reusado no tamanho publicado originalmente no feed diário. Item
de RADAR sem card pré-existente tem o card gerado SOB DEMANDA nesse momento
(#4513), recebendo o MESMO `carouselFontSize` da rodada via
`fontSizeOverride` — o que muda é só o mecanismo de geração/cache, não o
tamanho de fonte aplicado. Capa/CTA (paleta clara; capa 84px, CTA igual ao
do carrossel diário — ver seção acima) são gerados/upados sob demanda na 1ª execução e cacheados
depois (`data/weekly/{saturday}-{mode}/_internal/06-flat-cards.json` — ver
`scripts/lib/weekly-flat-card.ts`). Se QUALQUER item de notícia não resolver
imagem (falha de leitura, recomposição OU geração sob demanda), o post
inteiro falha (nunca publica carrossel parcial) — capa/CTA falhando também
aborta o post inteiro pela mesma razão.

No LinkedIn os mesmos 7 slides saem encadernados num documento PDF
(#12371), não como carrossel de imagens; ver a subseção do #8052 abaixo.

**O MESMO `--schedule` acima já dispara Facebook E Threads (#5348) — não é
preciso passo/flag adicional.** Ver seção dedicada logo abaixo.

<!-- anchor: passo-4b-tiktok -->
### Passo 4b — TikTok pela Buffer (#14859)

Depois do `--schedule` de cada modo (ou dos dois), com
`publishing.social.tiktok.enabled` ligado. O `--schedule` (e o
`--images-only`) grava em `data/weekly/{saturday}-{mode}/_internal/06-carousel-urls.json`
a variante do TikTok: os mesmos 7 slides, com o último trocado pelo CTA
"Assine em diar.ia.br" (a bio do TikTok não tem link, decisão do editor de
06/12/2026, #13709), e a legenda do Instagram com "link da bio" trocado por
"em diar.ia.br". Falha dessa variante só tira o TikTok.

1. `npx tsx scripts/prep-weekly-tiktok.ts --saturday {AAMMDD-do-sabado} --mode {clicked|highlights|both}`
   → `{enabled, reason?, channel_id, out_path, posts: [{destaque, text, title, dueAt, images}], skipped}`.
   `enabled: false` ou `posts` vazio → pular 2-3 e levar `reason`/`skipped` ao
   resumo. `deferred_lead` (mais de 36 h até o `dueAt`, fila do plano free da
   Buffer): rodar o Passo 4b de novo depois do horário do `reason`.
2. Por item de `posts`: Buffer MCP `create_post` com `channelId` = `channel_id`,
   `text` sem editar, `mode: "customScheduled"`, `dueAt`, `schedulingType: "automatic"`,
   `assets` = `{ image: { id } }` por item de `images`, na ordem (cada imagem sobe antes por
   `upload_asset`: `url` pública, `organizationId` do canal, `list_assets` até `ready`; asset que não fica `ready`, ou falha após 1 retry, cai no `--status failed` do passo 3, sem só-texto; #15539), e
   `metadata: { tiktok: { title } }`. Sem `isAiGenerated`; nunca `shareNow`.
3. Após cada chamada: `npx tsx scripts/append-tiktok-published.ts --published-path {out_path} --destaque {destaque} --status scheduled --buffer-post-id {id} --scheduled-at {dueAt}`.
   Recusa explícita da Buffer → `--status failed --reason "{erro}"`; timeout ou
   desconexão → `--status send_unknown --reason "{erro}"` (conferir com
   `list_posts` antes de repostar). `published` só com `--url` do link público
   do post.

Conferência depois do horário: `npx tsx scripts/verify-tiktok-posts.ts --published-path {out_path}`
(só lê a Buffer). O `--reschedule` não mexe no TikTok: reagende-o à parte.

## #5348: expansão pra Facebook e Threads

Decisão do editor, 260815: publicar o MESMO carrossel (7 slides — capa +
itens + CTA, idênticas às imagens do Instagram) também no Facebook e no
Threads, com o MESMO `scheduledAt` (`computeWeeklyScheduledAt`),
automaticamente junto do Instagram — sem flag/canal separado. Implementado
em 2 rodadas: Facebook saiu completo numa 1ª unidade (PR #5360); Threads
exigiu uma unidade dedicada (mesma issue #5348) porque o publisher de
Threads deste repo era TEXT-only e precisou de carrossel de imagem +
polling de status construídos do zero — ver subseção própria abaixo.
Implementado dentro de `runOneMode` em `scripts/publish-weekly-social.ts`:
os canais (Instagram/Facebook/Threads, e desde o #8052 também LinkedIn)
compartilham seleção, resolução de imagem (`carouselImageUrls`) e horário;
cada um tem seu próprio dispatch, skip-existing e bookkeeping de falha —
**um canal falhando NUNCA desfaz nem impede os outros**. Diferenças por
canal:

- **Publisher**: Instagram e Threads passam pelo MESMO Worker queue
  (`postToWorkerQueue`, `channel: "instagram"`/`channel: "threads"`, agenda
  via cron do Worker) — a publicação real (e, no caso do Threads, o
  polling de status) acontece no momento do disparo agendado, não no
  enqueue. Facebook chama a Graph API DIRETO — sem Worker/cron —, porque a
  Graph API agenda nativamente (`scheduled_publish_time`), o mesmo padrão
  já usado pelo publisher DIÁRIO (`publish-facebook.ts`). Função
  `publishFacebookCarouselByUrl` (`scripts/publish-facebook.ts`): N
  `POST /{page-id}/photos` (uma por imagem, `url=<CDN>`, `published=false`)
  seguidos de 1 `POST /{page-id}/feed` com `attached_media[i]` indexado +
  `message` + `scheduled_publish_time`. Falha em QUALQUER foto aborta o
  carrossel inteiro (nunca publica parcial — mesma decisão de escopo do
  carrossel do Instagram, #4153).
- **Caption**: `formatFacebookWeekly`/`formatThreadsWeekly`
  (`scripts/lib/format-weekly-social.ts`) — MESMOS títulos/ordem do
  Instagram. Facebook mantém a linha de contexto (`why`/1ª frase de `body`)
  igual ao Instagram, com a CTA final trocada por um link CLICÁVEL direto
  pro arquivo (Facebook permite link no corpo do post; Instagram não, daí
  "link na bio"); sem o cap de 2200 chars do Instagram. Threads OMITE a
  linha de contexto (só título numerado) — a Threads API rejeita texto
  >500 chars (`fireThreads`/`handleEnqueue` no Worker), orçamento que não
  sobra pra 5 linhas de contexto — e também usa link clicável direto,
  como o Facebook.
- **Persisted store**: `06-weekly-published.json` ganha `platform:"facebook"`
  e `platform:"threads"` ao lado de `"instagram"`, mesma chave
  `destaque:"weekly-{mode}"` — skip-existing é POR CANAL (um já publicado
  não impede os outros de tentar numa re-run parcial).
- **Credenciais ausentes**: Facebook (`FACEBOOK_PAGE_ID`/
  `FACEBOOK_PAGE_ACCESS_TOKEN`) — checagem SÍNCRONA, inline, neste script →
  entry `status:"failed"`, `reason:"facebook_not_configured"`, visível
  imediatamente em `06-weekly-published.json`. Threads
  (`THREADS_ACCESS_TOKEN`/`THREADS_USER_ID`, no ambiente do WORKER, não
  deste script) é diferente: este script só checa se o Worker QUEUE está
  configurado (`DIARIA_LINKEDIN_CRON_URL`/`DIARIA_LINKEDIN_CRON_TOKEN`) —
  sem visibilidade sobre as credenciais Threads em si, que só são
  verificadas depois, ASSINCRONAMENTE, quando o cron do Worker de fato
  dispara o post agendado. O enqueue aqui sempre grava `status:"scheduled"`
  se o Worker aceitou a entry — se a credencial Threads faltar no Worker, o
  `dlq` que `fireQueueEntry` retorna acontece SÓ no lado do Worker, na hora
  do disparo, e **não é reconciliado de volta** em
  `06-weekly-published.json` (achado do self-review, #5348 — nenhum
  mecanismo hoje lê o resultado do fire de volta pra esse arquivo). Auditar
  uma falha silenciosa de credencial Threads via logs/KV do Worker
  (`diaria-linkedin-cron`), não via este arquivo. Nenhum dos 2 cenários
  trava Instagram nem os outros canais.

### #8052: LinkedIn wired (mecanismo já existia desde #8083)

Decisão do editor (briefing 260913b): destravar o LinkedIn no post
semanal reusando o MESMO caminho de dispatch de Instagram/Threads — Worker
queue (`channel: "linkedin"`), que publica via API DIRETA do LinkedIn.

**Formato desde a #12371 (07/11/2026): documento PDF.** No feed do
LinkedIn o post aparece como um documento que o leitor folheia página a
página, com os mesmos slides do carrossel. O Worker
(`fireLinkedInDocument`, `workers/linkedin-cron/src/dispatch.ts`) baixa o
PDF de `document_url`, pede o upload à Documents API
(`initializeUpload`), envia o arquivo e cria o post (`POST /rest/posts`).
Se o documento não der certo, o post cai para o formato seguinte, nesta
ordem:

1. **Documento PDF** — o formato normal.
2. **Carrossel de imagens** (`fireLinkedInCarousel`, Images API + Posts
   API, #8083) — quando o PDF não pôde ser gerado ou hospedado, quando o
   Worker recusa o pedido com documento (4xx no enqueue), ou quando, já no
   disparo, algum passo falha antes de o post existir ou o
   `POST /rest/posts` volta 4xx. O motivo fica em
   `document_fallback_reason` no `06-weekly-published.json` e no alarme
   `acao` `linkedin-document-fallback`, que abre (ou reusa, pelo código do
   motivo) uma issue para o editor (falhas do lado do script, #12394), ou
   no log do Worker, com o alerta `[document-fallback]`
   (falhas no disparo, #12372).
3. **Capa única** (#10103) — quando o Worker não tem a credencial da API
   direta e recusa também o carrossel (`linkedin_creds_missing`). Fica
   registrada como `degraded: "cover_only"`.

O campo `format` (`document`/`carousel`/`cover_only`) no
`06-weekly-published.json` diz qual formato foi enfileirado. Resposta
ambígua no `POST /rest/posts` do documento (5xx ou timeout) vira
`send_unknown` e nada é publicado por cima, porque o post pode já ter
saído: nesse caso o editor confere o perfil.

**Development Tier confirmado ao vivo (#12372 item 5).** O upload do PDF
e o `initializeUpload` da Documents API foram validados em 07/11/2026
(#12376); o primeiro disparo real, o mais clicados do ciclo 261107
(domingo 08/11/2026, 21:00 BRT), saiu como documento: o post
`urn:li:ugcPost:7525346427347357696` da página tem `content.media` com
`urn:li:document:` e o título do PDF (conferido em 10/11/2026 pelo
`GET /rest/posts?q=author`, somente leitura). Se um dia o tier recusar a
criação do post com 4xx, o Worker publica o carrossel de imagens no
próprio disparo e o alerta `[document-fallback]` traz o motivo.

O enqueue do LinkedIn semanal leva `idempotency_key`
`linkedin-weekly:{AAMMDD do sábado}-{mode}:main`, a mesma nos três
degraus (#12372 item 3, mesma premissa da diária, #12661): re-rodar o
script cai na mesma entry do Worker, e um post que já saiu responde 409
`already_fired`, tratado como sucesso sem enfileirar nada.

**Caption: NENHUM
`formatLinkedInWeekly` foi criado** — `publish-weekly-social.ts` passa
literalmente `fbCaption` (a mesma variável já computada pro Facebook) pro
LinkedIn. Isso significa aceitar uma divergência conhecida: o publisher
DIÁRIO do LinkedIn (`publish-linkedin.ts`) nunca coloca URL no corpo do
post (`LINKEDIN_CTA_LINE = null` em `scripts/lib/social-cta-lines.ts` — o
link vai como comentário separado, convenção pra não penalizar alcance no
algoritmo do LinkedIn), mas `fbCaption` inclui um link clicável direto no
corpo — decisão explícita do editor de aceitar essa divergência em vez de
inventar um formato próprio só pra omitir a URL. Credenciais
(`LINKEDIN_ACCESS_TOKEN`/`LINKEDIN_AUTHOR_URN`) vivem no ambiente do Worker
(mesmo padrão do Threads) — ausentes lá, o Worker recusa documento e
carrossel já no enqueue e o post sai como capa única (item 3 acima); falha
que só aparece no disparo vira `status:"dlq"` sem afetar os outros 3
canais, e sem reconciliação de volta
pra `06-weekly-published.json` (mesma limitação documentada acima pro
Threads).

### Threads: carrossel de imagem com polling obrigatório de status

O publisher de Threads deste repo (`fireThreads`,
`workers/linkedin-cron/src/dispatch.ts`) era **TEXT-only** antes desta
unidade — não implementava NENHUM tipo de imagem. A Meta suporta carrossel
na API do Threads (mesmo padrão `media_type: "IMAGE"`/`"CAROUSEL"` do
Instagram), mas com uma diferença estrutural: **a Threads API não garante
`FINISHED` imediato pra containers de imagem** — publicar um
`creation_id` cujo container ainda está `IN_PROGRESS` falha na API.
Diferente do poll BEST-EFFORT que `fireInstagramSingle` já faz pro
Instagram (2 tentativas, ~3s, segue pro publish mesmo sem confirmar), o
Threads precisa de poll **OBRIGATÓRIO e FAIL-CLOSED**:
`pollThreadsContainerStatus` tenta até `THREADS_POLL_MAX_ATTEMPTS` (10,
~2s de intervalo — teto FIXO, nunca poll infinito) e só segue adiante se
o `status` responder `FINISHED`; `ERROR`/`EXPIRED` abortam IMEDIATO sem
esperar esgotar as tentativas; timeout/erro de rede/resposta não-JSON
também abortam (fail-closed). Isso vale pros DOIS caminhos com imagem:

- `fireThreadsSingleImage` (1 imagem — `entry.image_urls.length === 1`):
  container `media_type: "IMAGE"` direto + poll obrigatório + publish.
- `fireThreadsCarousel` (2+ imagens): N containers filhos
  (`media_type: "IMAGE"`, `is_carousel_item: true`) — cada um com poll
  obrigatório ANTES do próximo passo poder referenciá-lo por id — seguidos
  de 1 container pai (`media_type: "CAROUSEL"`, `children=[ids]`, `text`),
  com o MESMO poll obrigatório, e só então `threads_publish`. Falha em
  QUALQUER passo — inclusive o poll de um único container — aborta o post
  inteiro (`status: "dlq"`, nunca "failed"/retriable): mesma decisão de
  escopo do carrossel do Instagram (#4153), publicar um carrossel
  incompleto é pior que não publicar.

O caminho TEXT-only original (`fireThreadsText`, sem imagem — posts fora
deste carrossel semanal) continua sem poll, inalterado desde o #3944 Parte
B. Testes: `workers/linkedin-cron/test/threads-carousel.test.ts` (happy
path com poll, timeout fail-closed com teto finito, `ERROR` abortando
imediato, falha parcial não publica) e
`test/format-weekly-social.test.ts` (`formatThreadsWeekly`, UTM próprio,
limite de 500 chars).

**Renomeada de `diaria-instagram-semanal` para `diaria-retro-semanal`
(260919, pedido do editor)** — depois dos #5348/#8052 o carrossel deixou de
ser Instagram-only (publica em Instagram, Facebook, Threads e LinkedIn), e o
nome antigo não refletia mais o escopo real. Substitui a justificativa
anterior de MANTER o nome Instagram-only (#5348, "decisão de escopo,
mantida mesmo com os 4 canais completos") — o editor decidiu que o ganho de
clareza no nome supera o custo de atualizar as referências cruzadas
(`diaria-linkedin-semanal/SKILL.md`, `weekly-social-click-rank.ts`,
`format-weekly-social.ts`, `weekly-linkedin-clicks.ts`,
`shared/click-window-resolution.ts`, `kit-sync.ts`,
`context/instagram-benchmarks-5815.md`,
`test/click-window-resolution.test.ts`), todas atualizadas nesta mudança.

## Casos de borda

- **Seleção completa (4-5 itens)**: o post sai com o que a taxa de clique
  escolher — nunca completa artificialmente com D2/D3 "de reserva" além do
  que o ranking já escolheu.
- **Seleção materialmente incompleta (< 4 de 5 itens)**: o script aborta com
  um aviso alto a menos que `--force-incomplete-week` seja passado
  explicitamente. Confirme com o editor que é uma semana curta legítima
  (feriado etc.) antes de re-rodar com a flag — nunca passe a flag sem essa
  confirmação. Diferente do #4101 original, isso pode acontecer mesmo com
  todas as 5 edições presentes (ex: exclusão comercial cortou candidatos
  demais) — o banner de erro já lista o motivo mais provável.
- **Nenhum candidato na semana**: nenhum publisher é chamado; reporte isso
  ao editor em vez de publicar um post vazio.
- **Dado de clique incompleto (#4511)**: se alguma edição da janela estiver
  ausente do cache local OU algum post ainda não tiver sido enriquecido por
  link (sintoma exato do Passo 1 — por isso ele existe), o script aborta com
  um aviso alto a menos que `--force-incomplete-click-data` seja passado
  explicitamente. Isso é diferente de "seleção materialmente incompleta"
  acima: aqui o PROBLEMA é confiabilidade do dado (post não-enriquecido
  entra no ranking com `ratePct: 0`, indistinguível de zero cliques de
  verdade), não a QUANTIDADE de itens selecionados. Resolva rodando o Passo
  1 de novo antes de recorrer à flag.
- **Empate dentro do ruído de 1 clique**: o script já resolve via critério
  editorial (ângulo Brasil > implicação profissional > diversidade de
  categoria) e registra em warnings — mostre esse warning ao editor no gate
  do Passo 3, é informação relevante mesmo já resolvida mecanicamente.
- **Item selecionado sem imagem gerada**: falha o carrossel inteiro
  nomeando qual edição/destaque faltou — nunca publica parcial. Pra item de
  DESTAQUE (D1/D2/D3), a causa é arte-base ausente na edição de origem
  (`04-{destaque}-4x5-nativo.jpg`/`master.jpg`/`2x1.jpg`) — rode o Stage 3
  (`/diaria-3-imagens`) pra edição faltante e re-rode esta skill. Pra item de
  RADAR, a causa é falha da geração sob demanda (#4513) — o erro reportado
  (`onDemandError`) já indica o motivo.
- **Virada de mês/ano**: `computeWeekdayEditionDates` (em
  `scripts/lib/select-weekly-d1.ts`) usa aritmética de `Date` do JS — cruza
  mês/ano corretamente sem lógica de calendário manual (coberto por teste).

## Sobreposição com `/diaria-linkedin-semanal` — mantenha separadas

Ver a tabela comparativa em
`.claude/skills/diaria-linkedin-semanal/SKILL.md` §"Sobreposição". Resumo:
produtos diferentes (post de feed ranqueado vs. newsletter nativa fora do
feed), cadências diferentes (sábado vs. segunda), metodologias de clique
paralelas mas independentes (cada skill mantém sua própria implementação —
ver nota de decoupling em `scripts/lib/weekly-instagram-select.ts`).
