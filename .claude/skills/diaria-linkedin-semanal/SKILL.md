---
name: diaria-linkedin-semanal
description: Newsletter semanal do LinkedIn no perfil pessoal (#4456) — 3 destaques da semana escolhidos por clique verificado, com o corpo já publicado na edição diária de origem, mais Use Melhor sem CTA, "Outros destaques da semana" e abertura/fecho padrão. Produzida no domingo; corpo colado via Claude in Chrome, capa e agendamento ficam com o editor. Uso — `/diaria-linkedin-semanal --publish-monday AAMMDD`.
disable-model-invocation: true
---

# /diaria-linkedin-semanal

Monta o artefato colável da newsletter semanal do LinkedIn (issue #4456):
3 matérias da semana que acabou (segunda a sexta), selecionadas por **taxa
de clique verificado** — não pela posição na edição de origem — mais o
bloco **Use Melhor** (comentário do editor opcional, #5970) e a seção
**Outros destaques da semana** (#11006, era "Edições da semana") — por
edição, a data com link e, logo abaixo, um título por linha só dos
destaques que não apareceram acima.

**Formato do conteúdo do artigo** (estrutura, regras de UTM, armadilhas de
formato): `context/templates/social-linkedin-weekly.md` (#14060). Como
colar e publicar fica em `context/publishers/linkedin.md`.

**A spec desta skill mudou várias vezes ao longo do dia 260802 — os
comentários da issue #4456 têm precedência sobre o corpo original.** Se
você (ou um agente futuro) for alterar este arquivo, releia a issue
inteira antes — não só o body.

## Decisões do editor já tomadas (não são desta skill pra revisitar)

- **Canal: newsletter nativa do LinkedIn** (perfil pessoal do editor, não a
  Page) — diferente de `/diaria-retro-semanal` (post de feed, só
  Instagram desde #4483, sábado, com ranking por clique restrito a
  D1/D2/D3). As duas skills seguem **separadas** (ver "Sobreposição"
  abaixo) — não fundir, não renomear esta.
- **Seleção: por clique verificado, não por posição — mas só entre DESTAQUES
  (#8029, reverte parcialmente a mudança de 260802).** A regra antiga "só
  DESTAQUE 1" foi substituída em 260802 pra abrir a seleção pra qualquer
  `kind` (destaque, RADAR, LANÇAMENTOS, VÍDEOS, USE MELHOR) — na prática item
  de seção só carrega 1 linha de descrição (sem resumo autoral), produzindo
  manchete fraca quando vencia por clique. Decisão do editor (12/09/2026):
  **manchete só sai do pool de DESTAQUES (D1/D2/D3) da edição de origem** —
  CTOR continua decidindo QUAL dos destaques da semana vira manchete e em
  que ordem, não mais "qual candidato de qualquer seção". Ver
  `scripts/lib/weekly-linkedin-select.ts` (`selectHeadlines` filtra
  `kind === "destaque"`).
- **Seleção: CTOR puro decide fora do ruído; dentro do ruído, o editor
  decide no gate (#5109, decisão do editor).** Até 260812, um empate dentro
  do ruído de 1 clique (`withinClickNoise`) era resolvido automaticamente
  por `editorialTiebreakScore` (ângulo Brasil > implicação profissional >
  diversidade de categoria) — achado ao vivo do ciclo `26w32`: a banda
  engoliu 6 candidatos e produziu 3× RADAR seguidos, com um candidato de
  🔒 SEGURANÇA (CTOR de topo) perdendo nas 3 rodadas pra candidatos de CTOR
  MENOR. A partir de agora `editorialTiebreakScore` só é DICA exibida no
  gate, nunca decisor — ver Passo 3.
- **Exceção ao #5109 acima: diversidade de DIA volta a ser decisor
  automático dentro do ruído (#8817, decisão do editor 25/09/2026, ciclo
  `26w39`).** Quando a banda empatada que excede as vagas restantes contém
  candidato(s) de dia(s) ainda sem manchete selecionada, e esses candidatos
  CABEM EXATAMENTE nas vagas restantes, eles entram automaticamente — sem
  reabrir o gate manual, mesmo perdendo em taxa de clique por margem
  pequena. Só essa dimensão (dia) decide sozinha; `editorialTiebreakScore`
  (categoria/ângulo Brasil/implicação profissional) continua só dica. Ver
  `selectHeadlines` em `scripts/lib/weekly-linkedin-select.ts`.
- **Sem link por destaque.** O texto de manchete já É o conteúdo completo —
  um link de volta pra edição de origem prometeria mais do que existe. A
  seção "ATERRISSAGEM" que existiu numa versão intermediária da spec foi
  **removida**. **Exceção textual, não-linkada (#5109):** cada manchete leva
  uma linha "da edição de DD/MM" logo abaixo do título — sinaliza de qual
  das 5 edições da semana ela veio (sem isso o leitor precisava abrir
  a lista final e cruzar os 5 links pra achar), mas é TEXTO puro, não
  `<a href>` — a decisão de não-linkar continua de pé.
- **Título literal, sem numeração** (#11006, 23/10/2026 — até ali saía
  "1.", "2.", "3." na frente). Nunca reescrever o título do bloco de
  origem. Vale independente da história do
  corpo (autoral entre #5108 e #8818, literal antes e depois) — o título
  nunca foi reescrito em nenhuma versão da spec.
- **Corpo da manchete: SEMPRE o texto já publicado na edição diária de
  origem — nunca resumo autoral (#8818, decisão do editor 25/09/2026,
  reverte o #5108 de volta pra "levantar literal").** O #5108 (260812) tinha
  trocado "levantar literal" por "resumo próprio a partir da fonte
  primária", motivado por um achado do ciclo `26w32` (corpos levantados de
  itens de Radar curtos demais pra sustentar uma manchete). Pedido direto do
  editor no ciclo `26w39`: "o texto seja sempre exatamente o texto que já
  foi publicado" — o corpo (`body`) e o "por que importa" (`why`) de cada
  manchete voltam a ser SEMPRE o texto levantado da edição diária de
  origem, igual ao publicado, sem reescrita. Consequência direta: a isenção
  de humanizador/Clarice/fact-check que o `#4456` original dava ao bloco de
  manchete (por ser texto já revisado na edição diária de origem) volta a
  valer **incondicionalmente pra corpo/why de TODA manchete** — não há mais
  ramo autoral que precise passar por esses passos (ver Passo 4). O campo
  `textOrigin` que distinguia `"literal"`/`"autoral"` saiu de uso — toda
  manchete é literal por definição agora, o campo não é mais escrito.
- **Use Melhor é obrigatório sempre que há candidato elegível — comentário
  do editor é OPCIONAL (#5970, reverte a regra anterior "sem comentário,
  o bloco inteiro sai da edição").** A skill **nunca inventa** esse
  comentário — é voz pessoal do editor, critério 2 do rubrico "Perguntar é
  exceção" (`CLAUDE.md`) — mas também não trava mais o ciclo esperando por
  ele. Sem comentário, o bloco renderiza igual (título + link + descrição +
  CTA, curadoria normal), só sem o parágrafo de comentário — mecânico em
  `renderLinkedinWeeklyHtml` (`scripts/lib/weekly-linkedin-render.ts`), que
  grava um warning explícito (banner de default aplicado, regra do #5321)
  sempre que isso acontece. `--use-melhor-comment` continua existindo pra
  quem quiser passar um comentário (Passo 7).
- **Imagem de capa é obrigatória (#5536).** `render-linkedin-weekly.ts`
  (Passo 7) copia mecanicamente `04-d1-2x1.jpg` da edição de origem da
  manchete #1 pra `data/weekly/{cycle}/`, fail-soft se a imagem não
  existir mais (edição arquivada). Sem esse passo, 2 ciclos seguidos
  (`26w32`, `26w33`) saíram sem capa até o editor perguntar "onde está a
  imagem?" — ver Passo 7 e `context/publishers/linkedin.md` §3.
- **Edição #1 não é mais exceção** (260802, último comentário) — cobre a
  janela normal como qualquer outra. Não tratar a primeira invocação
  desta skill como recorte mensal/moldura de estreia.
- **Seção final: "Outros destaques da semana" desde o #11006 (23/10/2026)** —
  `renderLinkedinWeeklyHtml` tira os títulos que já apareceram acima
  (manchetes e Use Melhor, título normalizado), põe a data com link em
  parágrafo próprio e os títulos restantes em lista, um por linha; data sem
  título restante some, e a seção some se não sobrar nada. A seleção abaixo
  segue a mesma (todas as edições); o corte é só no render. Histórico:
- **Seção final chamava "Edições da semana", não "Resto da semana"** (260802,
  decisão do editor) — e não é mais só as edições que perderam a manchete:
  lista as edições da semana com D1 parseável (até 5 — pode ser menos em
  semana curta/feriado), cada uma com link (`deriveEditionUrl` a partir do
  D1) + os até-3 destaques daquele dia, independente de um deles já ter
  virado manchete acima. Implementado em `scripts/select-linkedin-weekly.ts`
  (campo `weeklyEditions` no `ln-selection.json`, populado em
  `readEdition`/`destaqueTitles`, com guard de colisão de URL derivada — 2
  D1 que produzem o mesmo slug geram warning explícito) e
  `scripts/lib/weekly-linkedin-render.ts` (`editionLabel` gera o rótulo
  "Edição de DD/MM" do link; cada destaque some como sub-item de lista).
  Resolve o achado #4489 finding 8b (se o item devia ter mais que o
  título).

## Argumentos

- `--publish-monday AAMMDD` — é o AAMMDD da SEGUNDA em que o artigo será
  publicado — a janela de conteúdo (segunda a sexta) é resolvida
  automaticamente como a semana ANTERIOR a essa data
  (`resolveWeeklyLinkedinCycle` em `scripts/lib/weekly-linkedin-cycle.ts`).
  **Se omitido (#5321, "Perguntar é exceção"): default — a próxima
  segunda-feira** (`nextMondayAAMMDD()`, mesmo módulo — se hoje já for
  segunda, resolve pra hoje) — e imprimir banner: `--publish-monday não
  informado — assumindo {AAMMDD} (próxima segunda). Passe explicitamente
  para outra data.` Nunca inferir silenciosamente sem o banner.

O **ciclo** (`{YY}w{WW}`, ex: `26w31`) é derivado da semana de CONTEÚDO
(não da segunda de publicação) e usado como namespace de diretório
(`data/weekly/{cycle}/`) e como `utm_campaign` (`ln-{cycle}`).

## Pré-requisitos

- As edições da semana (segunda a sexta) precisam ter
  `data/editions/{AAMMDD}/02-reviewed.md` no disco — mesmo risco de
  retenção documentado em `/diaria-retro-semanal` (se
  `data/editions/{AAMMDD}/` for arquivado antes de rodar esta skill, essa
  edição não pode ser recuperada pro cálculo).
- **Dois caches de clique, os dois obrigatórios** — ambos populados
  automaticamente no Stage 0 de cada edição diária, nenhum precisa rodar à
  mão:
  - `data/kit-cache/broadcasts/*.json` (`scripts/kit-sync.ts`, #7570) — **é
    daqui que vem o clique que conta hoje.** O envio migrou pro Kit em
    04/09/2026 (#7388/#7386) e a Beehiiv ficou com 0 assinantes ativos.
  - `data/beehiiv-cache/posts/*.json` (`scripts/beehiiv-sync.ts`) — arquivo
    histórico. Não é mais enriquecido: o `beehiiv-clicks-enricher` foi
    aposentado no #11225.

  **A seleção por clique (Passo 2) lê os DOIS unificados.** O manifest do
  `--manifest-only` (passo 1b) é Beehiiv-only e hoje só diagnóstico: um
  manifest vazio **não** significa "sem dado de clique" (o Kit é REST comum,
  `kit-sync.ts` já traz cliques e aberturas junto), e um não-vazio aponta
  post antigo da Beehiiv que não será mais enriquecido.

  Quando a mesma data tem post nas duas origens (janela de rampa,
  ~260817–260903), **o Kit vence** e o script avisa que o sinal do
  outro canal ficou de fora (#7637 — `matchPostsToWindow` em
  `scripts/lib/shared/click-window-resolution.ts`). Test-send do
  `review-test-email` nunca compete: é descartado por `recipients` abaixo do
  piso, **não** por `public` (edição real da rampa também sai
  `public: false`). Broadcast Kit cujas stats ainda não foram agregadas
  (`kit-sync.ts` rodou logo depois do envio) também fica de fora — sem
  `recipients` não dá pra distinguir edição de teste, então a data cai no
  warning de "sem dados de clique" e volta ao re-rodar o sync.

## Passo 1 — Aquecer o cache Kit + checar enriquecimento Beehiiv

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
manifest do passo 1b NÃO cobre isso (é Beehiiv-only, ver abaixo). Foi
exatamente o que aconteceu em 08/09/2026 (#7629).

**1b. Lado Beehiiv: sem enrichment desde o #11225.** O agent
`beehiiv-clicks-enricher` foi aposentado (a Beehiiv é só arquivo histórico e
não publica edição nova; a semana inteira sai pelo Kit, coberto pelo 1a).
`select-linkedin-weekly.ts --publish-monday {AAMMDD} --manifest-only` segue
disponível como diagnóstico: `posts_needing_clicks` não-vazio só acontece se
a janela pegar uma edição antiga publicada pela Beehiiv. Nesse caso, seguir
com os cliques que já estão no cache e registrar o aviso no resumo, sem
tentar enriquecer.

## Passo 2 — Rodar a seleção de verdade

```bash
npx tsx scripts/select-linkedin-weekly.ts --publish-monday {AAMMDD}
```

Escreve `data/weekly/{cycle}/_internal/ln-selection.json` com: manchetes
selecionadas (rank + auditoria completa dos candidatos, inclusive
excluídos por serem comercial/próprio), candidato de Use Melhor, Edições
da semana (`weeklyEditions` — as 5 edições, link + destaques de cada
uma), e warnings (empates dentro do ruído de 1 clique, edições
faltando, etc — ver `scripts/lib/weekly-linkedin-select.ts`).

**Empate dentro do ruído de 1 clique maior que as vagas restantes (#5109):**
`headlines` pode sair mais curto que o cap (2 ou 3), e o JSON traz
`pendingGroup` (não-nulo) com os candidatos disputando — CTOR não decide
sozinho aqui, a escolha vai pro editor no Passo 3. Se `pendingGroup` vier
`null`, a seleção já está completa e o Passo 3 não precisa da etapa de
escolha manual.

**Semana curta (feriado):** se `editionsFound < 5`, o script já reduz o
número de manchetes automaticamente (`computeHeadlineCap`) — nunca puxa
conteúdo da semana anterior pra completar 3. Se `editionsFound === 0`, o
script aborta (exit 1) — reporte ao editor em vez de prosseguir.

## Passo 3 — Gate humano: resolver empate pendente + apresentar seleção + pedir texto novo

### 3a. Se `pendingGroup` não for `null`: escolha manual do empate (#5109)

Mostrar ao editor o grupo inteiro empatado, com as colunas que a decisão
precisa (não só a taxa — cliques/opens absolutos e tipo, #5109 item 4):

```
⚖️  Empate dentro do ruído de 1 clique — {N} candidatos disputam {pendingSlots} vaga(s):

  [{taxa}% · {cliques}cl/{opens}op · {tipo}] {título} ({edição de origem}, {seção})
  ...

Dica de desempate editorial (ângulo Brasil > implicação profissional >
diversidade de categoria) — NÃO decide, só informa: {título} tem o maior score ({N})

Escolha {pendingSlots} candidato(s) (ordem = ordem de exibição das manchetes):
```

`tipo` é `destaque` (`kind === "destaque"`) ou `section` (`kind ===
"section"`) — sinaliza quanto corpo levantado já existe pra publicação
literal (destaque tem corpo completo; item de seção só tem 1 linha — mas
desde #8029 manchete só sai do pool `destaque`, então `section` é caso
defensivo). Depois da resposta do editor, re-rodar:

```bash
npx tsx scripts/select-linkedin-weekly.ts --publish-monday {AAMMDD} \
  --picks-file {scratchpad}/arg-picks.txt   # Write antes: URL1,URL2 (nunca na linha de comando, #16732)
```

na ORDEM escolhida pelo editor. Erro explícito (exit 2) se a contagem não
bater com `pendingSlots` ou alguma URL não pertencer ao `pendingGroup` —
apresente o erro ao editor e peça de novo, nunca adivinhe/complete
sozinho. `pendingGroup` sai `null` no JSON re-escrito quando resolvido.

### 3b. Apresentar a seleção final (sempre, com ou sem 3a)

```
📰 LinkedIn semanal — ciclo {cycle} (segunda {AAMMDD})

Manchetes selecionadas (por taxa de clique verificado):
  1. [{taxa}% · {cliques}cl/{opens}op · {tipo}] {título} ({edição de origem}, {seção})
  2. ...
  3. ...

Use Melhor: {título ou "nenhum candidato elegível"}

Outros destaques da semana: {N} edições na seleção (o render tira o que já apareceu acima)

{warnings, se houver}

Aprovar seleção? sim / trocar {N} por outro candidato / abortar
```

**Trocar o Use Melhor (#11777).** Se o editor pedir outro Use Melhor, re-rode
a seleção com a URL do candidato escolhido (precisa estar entre os itens
`use_melhor` da janela; fora deles é erro explícito, exit 2, igual ao
`--picks`):

```bash
npx tsx scripts/select-linkedin-weekly.ts --publish-monday {AAMMDD} \
  --use-melhor-url-file {scratchpad}/arg-use-melhor-url.txt   # Write antes (#16732)
```

A escolha fica gravada em `useMelhorOverride` no `ln-selection.json` e é
reaplicada em toda re-rodada sem a flag (inclusive a do `--picks`). Nunca
edite o `ln-selection.json` à mão para isso. Para voltar ao automático (maior
taxa), re-rode com `--use-melhor-auto`.

**Abertura e fecho têm TEXTO PADRÃO fixo, sem pergunta (#8025, decisão do
editor 12/09/2026).** Antes deste ponto a skill pedia ao editor 1 parágrafo
de abertura e 1 de fecho a cada rodada — o mesmo texto saiu, idêntico, em 4
edições consecutivas (`26w34`-`26w37`), então a pergunta virou dívida, não
gate (mesmo critério do #4498/CLAUDE.md "Perguntar é exceção"). O Passo 7
(`render-linkedin-weekly.ts`) já resolve o default sozinho quando
`--opening`/`--closing` são omitidos — **não pergunte por esses 2 textos
aqui**, só siga pro Passo 4. Se o editor quiser variar uma edição
específica, ele pode oferecer o texto espontaneamente nesta conversa (aí
passe via `--opening`/`--opening-file`/`--closing`/`--closing-file` no Passo
7, sujeitos ao mesmo tratamento de humanizador/Clarice do Passo 5).

**Comentário do Use Melhor deixou de ser pergunta bloqueante (#5970).** A
skill nunca inventa esse texto (é voz pessoal do editor), mas também não
espera por ele: se o editor oferecer um comentário espontaneamente nesta
conversa, use-o no Passo 7 (`--use-melhor-comment`); do contrário siga sem
perguntar — o bloco Use Melhor sai com curadoria normal (link + descrição),
sem o parágrafo de comentário, e `renderLinkedinWeeklyHtml` grava um
warning sinalizando o default aplicado (avise o editor disso no resumo do
Passo 8 — ele pode sempre colar um comentário depois, direto no artigo).

<!-- anchor: passo-4 -->
## Passo 4 — Checar acessibilidade da fonte (informativo, #8818 — não decide mais resumir-vs-literal)

**Desde o #8818 este passo é puramente informativo.** Até o #5108, o
resultado desta checagem decidia se a manchete ganhava resumo autoral
(fonte acessível) ou ficava com o corpo levantado (fonte inacessível) — o
#8818 removeu essa decisão inteira: o corpo/why de TODA manchete é sempre o
texto já levantado da edição de origem (ver "Decisões do editor já
tomadas" acima), então não há mais ramo que dependa deste resultado.
Rodar o script continua útil só como AVISO ao editor (uma fonte que caiu
depois da edição de origem é informação relevante, mesmo sem efeito no
conteúdo publicado — a manchete não linka pra fonte, ver "Sem link por
destaque", mas o editor pode querer saber que ela não está mais no ar):

```bash
npx tsx scripts/verify-linkedin-weekly-sources.ts --cycle {cycle}
```

Verifica CADA `headlines[].url` da seleção FINAL (já com o Passo 3a
resolvido, se havia) via o mesmo verificador do Stage 1 diário
(`scripts/verify-accessibility.ts`) e grava `sourceAccessibility` de volta
em cada headline de `ln-selection.json` — só pra registro/aviso, não altera
`body`/`why`/`title` de nenhuma manchete não-trocada (ver #5538 abaixo).

**#5538 — manchete `kind === "section"` com fonte inacessível troca
automaticamente de candidato, nunca publica o stub de 1 linha.** Mantido por
robustez defensiva, mas **desde #8029 este ramo é efetivamente inatingível
pra seleções novas** — `kind === "section"` nunca mais vira manchete (ver
"Decisões do editor já tomadas" acima), então `headlineCandidatesRanked`
sempre chega aqui só com `kind === "destaque"`. O código não foi removido
porque não há custo em mantê-lo (defensivo contra `ln-selection.json`
antigo/editado manualmente), mas não espere vê-lo disparar em uso normal. O
corpo levantado de um item de seção (RADAR/LANÇAMENTOS/VÍDEOS que virou
manchete por clique) é só 1 linha — publicável como stub quando a fonte
segue acessível (não é o caso ideal, mas é aceitável), fraco demais quando a
fonte caiu e não dá pra escrever resumo próprio. Quando isso acontece, o
script troca sozinho pelo PRÓXIMO candidato elegível do ranking
(`headlineCandidatesRanked`, já exclui comercial/própria/use_melhor/já-
selecionados), verificando a acessibilidade de cada candidato até achar um
usável — `kind === "destaque"` é aceito incondicionalmente no papel de
reposição (corpo já completo). Se o pool inteiro se esgotar sem achar
reposição, mantém o stub original como antes (fallback, não trava a
skill). A troca é **automática, sem reabrir o gate do Passo 3** — decisão
do editor registrada no #5538: o Passo 3 já decidiu QUAIS matérias
competem; uma fonte que morreu depois disso é o mesmo tipo de evento que
"esse candidato não tinha clique suficiente", não um novo trade-off
editorial. `ln-selection.json` grava a troca em `warnings` (mensagem
"trocada por... (#5538)") e em `headlineSwaps5538` (campo estruturado) e o
script imprime no console — sempre relate ao editor no resumo do
gate/entrega quais manchetes trocaram e por quê.
**`kind === "destaque"` inacessível NUNCA troca** (comportamento
inalterado — o corpo levantado já é substancial, publicável como stub).

**Checkpoint síncrono pós-troca (#5974) — rode logo em seguida, ANTES do
Passo 5:**

```bash
npx tsx scripts/render-linkedin-swap-checkpoint.ts --cycle {cycle}
```

Se `ln-selection.json` tiver `headlineSwaps5538` com 1+ registro, este
comando imprime um banner listando cada troca (título/fonte original →
título de reposição) — **mostre esse banner na conversa antes de seguir
pro Passo 5**. Não é uma pergunta bloqueante (`AskUserQuestion`) — a troca
já aconteceu e a skill segue automaticamente, mesmo padrão do banner "Data
não informada — assumindo..." (CLAUDE.md, regra "Perguntar é exceção"): o
editor vê a troca ANTES do artefato existir (Passo 5 Clarice/humanizador,
Passo 7 render/publicação), não só no rodapé da entrega do Passo 8. Sem
trocas, o comando imprime uma linha curta ("Nenhuma troca...") e a skill
segue direto — nunca pausa de fato, `exit 0` sempre.

**Nenhuma ação de escrita nas manchetes acontece neste passo.** Não há mais
"escrever resumo próprio" — o `body`/`why`/`title` de cada manchete já
vieram prontos (literais) do Passo 2/3. Se `sourceAccessibility.accessible
=== false` pra alguma manchete, avise o editor no resumo do gate/entrega
que essa fonte específica ficou inacessível desde a edição de origem —
puramente informativo, o corpo publicado não muda.

## Passo 5 — Humanizador + Clarice (só texto NOVO — abertura/fecho com override, comentário do Use Melhor, texto do post de feed e frase do vídeo)

**Manchetes NUNCA passam por humanizador/Clarice (#8818, reverte o #5108):
corpo/why de toda manchete é sempre o texto já revisado/publicado na
edição diária de origem** — reprocessar reintroduziria risco factual e
deriva de voz sem ganho, mesma lógica original do `#4456` (isenção que
valia só pra manchetes literais até o #5108, agora vale pra TODAS,
incondicionalmente).

**Abertura/fecho no caso DEFAULT (#8025) não passam por aqui** — o texto
padrão já é finalizado (derivado de texto real já humanizado/corrigido em
edições anteriores), então reprocessá-lo a cada rodada não muda nada e só
gasta chamada. Só rode humanizador+Clarice pra abertura/fecho quando o
editor tiver oferecido texto NOVO espontaneamente nesta conversa (override
explícito via `--opening`/`--closing` no Passo 7) — nesse caso, para o
comentário do Use Melhor (sempre novo quando existe) e para o **texto do
post de feed** (Passo 8d, sempre novo, redigido pela sessão a cada ciclo,
#10384). O post de feed é composto depois do paste, então as duas passadas
dele rodam no próprio Passo 8d, com o mesmo procedimento abaixo:

```
Skill("humanizador", "Humanize este texto em português, mantendo o
sentido: <texto>")
```

O humanizador roda no processo completo de 9 passos da skill, nunca uma
passada parcial.

Depois:

```
mcp__clarice__correct_text(<texto humanizado>)
```

Aplique **todas** as sugestões da Clarice, incondicionalmente (texto curto
— não precisa de `clarice-apply.ts`. Antes de aplicar, salvar as sugestões em `{S}.json` (array `[{from,to,...}]`), mandar pelo MCP a sonda de erro conhecido (texto de `npx tsx scripts/clarice-filter.ts --probe-text`, #15042) e gravar a resposta em `{P}.json`, rodar `npx tsx scripts/clarice-filter.ts --suggestions {S}.json --out {S}-filtrado.json --probe {P}.json` e aplicar só o filtrado (ruído do MCP, #11798; exit ≠ 0 = não aplicar, avisar o editor; exit 3 = a sonda voltou com 0 sugestões, a Clarice respondeu sem revisar). Uma sonda por rodada de Clarice basta para todos os textos do mesmo passo. Nunca apresente as sugestões como
menu de escolha ao editor, relate o que mudou depois de aplicar, não
negocie antes (#4514). **Única exceção:** sugestão que corrompa
identificador técnico ou nome de marca (ex: `diar.ia` → `diária` quebraria
a marca) — nesse caso aplique todo o resto e sinalize só essa ao editor.
**Manchetes (corpo/why) nunca passam por aqui — ISENTAS incondicionalmente
desde o #8818** (já revisadas na edição diária de origem, reprocessar
reintroduziria risco factual e deriva de voz sem ganho). Guarde o resultado
final dos textos sempre-novos processados aqui (abertura/fecho com
override, comentário do Use Melhor) pro Passo 7; o do post de feed vai
pro Passo 9.

## Passo 6 — Fact-check (#8818: sempre pulado, mantido só por robustez defensiva)

**Este passo nunca dispara em uso normal desde o #8818.** Até o #5108, o
fact-checker verificava o texto AUTORAL de manchetes cuja fonte seguia
acessível — o #8818 removeu esse ramo inteiro: toda manchete é sempre o
texto já levantado/publicado da edição diária de origem, que já passou por
fact-check no Stage 4 daquela edição (reprocessar duplicaria trabalho sem
ganho, mesma lógica que já isentava esses blocos de humanizador/Clarice no
Passo 5). Não há mais claim novo pra verificar aqui — **pule este passo
sempre**, não gere `ln-fact-check.json`.

O agente `.claude/agents/fact-checker.md` §"Modo LinkedIn semanal" (`mode:
"weekly-linkedin"`) continua existindo no código por robustez defensiva
(mesmo padrão do ramo `kind === "section"` do #5538, já documentado como
"efetivamente inatingível" desde o #8029) — não espere vê-lo invocado por
esta skill.

<!-- anchor: passo-7 -->
## Passo 7 — Renderizar o artefato final

```bash
npx tsx scripts/render-linkedin-weekly.ts --cycle {cycle} \
  --use-melhor-comment "{comentário humanizado, ou omitir a flag inteira se o editor não deu comentário}"
```

**`--opening`/`--closing` são OPCIONAIS desde #8025** — omitidos, o script
resolve o texto padrão (`DEFAULT_OPENING`/`DEFAULT_CLOSING`) e imprime um
banner (`--opening/--closing não informado — assumindo o texto padrão
(#8025)...`). Só passe essas flags quando o editor tiver oferecido texto
novo espontaneamente nesta conversa (já humanizado/corrigido no Passo 5):

```bash
npx tsx scripts/render-linkedin-weekly.ts --cycle {cycle} \
  --opening "{abertura humanizada, só se houver override}" \
  --closing "{fecho humanizado, só se houver override}" \
  --use-melhor-comment "..."
```

(`--opening-file`/`--closing-file`/`--use-melhor-comment-file` aceitam
texto longo via arquivo, mesmo padrão de outros scripts do repo.)

Escreve `data/weekly/{cycle}/ln-{cycle}.html` (fragmento HTML colável —
sem `<html>`/`<body>`, é o payload que vai no `text/html` do
`ClipboardEvent`, ver `context/publishers/linkedin.md` §Newsletter
LinkedIn) e `data/weekly/{cycle}/ln-{cycle}.json` (metadados + warnings).

Se `--use-melhor-comment` foi omitido (ou vazio), o bloco Use Melhor
renderiza normalmente — só o parágrafo de comentário some (#5970, mecânico
em `renderLinkedinWeeklyHtml`); nunca pergunte pelo comentário aqui, isso
não é mais perguntado em lugar nenhum do fluxo (Passo 3 acima).

**Imagem de capa (#5536).** O mesmo comando copia
`data/weekly/{cycle}/04-d1-2x1.jpg` — a imagem 2:1 gerada no Stage 3 da
edição de origem da manchete #1 (`headlines[0]`, não necessariamente o
DESTAQUE 1 literal daquela edição, mas é a única imagem 2:1 disponível
nela). **Obrigatória por decisão registrada (não perguntada — os ciclos
`26w32`/`26w33` já tinham estabelecido esse padrão manualmente antes de
virar mecânico):** roda sempre, sem flag. Fail-soft — se a edição de
origem foi arquivada ou nunca gerou a imagem, a cópia é pulada com warning
em `ln-{cycle}.json`, sem travar o resto do render. `coverImagePath` no
JSON é `null` quando isso acontece; confira antes do Passo 7b se veio
populado — é a mesma imagem que o editor sobe manualmente no Passo 9.

**Seção do vídeo da semana (#12777, #13818).** Quando `ln-selection.json`
tem `video`, a seção é o **1º item do artigo**: entra logo depois da
abertura, antes da manchete 1, em qualquer caso (decisão do editor de
21/11/2026, ciclo 26w47; até ali ela ia depois da manchete que o vídeo
comentava). O cabeçalho é o **título do vídeo** (`<h2>` com `video.title`),
não mais o fixo "Vídeo da semana"; título que termina em domínio nu sai
com warning (risco de auto-link no paste). O link
do vídeo (`utm_content=video`) fica no texto, sem `<img>` no HTML. O mesmo
comando copia o `04-d1-2x1.jpg` (sem o overlay de play, que sugere um
clique que o LinkedIn não oferece) da edição do vídeo para
`data/weekly/{cycle}/video-04-d1-2x1.jpg`, fail-soft, e grava o caminho em
`videoImagePath` no `ln-{cycle}.json`: é a imagem que o editor sobe à mão
na seção (Passo 9).

**Frase do vídeo (#13045).** A seção abre com a frase fixa "Eu comento esta
notícia no YouTube." (`LINKEDIN_WEEKLY_VIDEO_LEAD`, #13818: com o vídeo
antes das manchetes, "o destaque acima" deixou de fazer sentido; link só em
"YouTube", #13821, porque "YouTube da diar.ia.br" terminava no domínio nu e
o LinkedIn partia a âncora; "principal vídeo da semana" fica só na seção da
Stack) e fecha com uma frase
da semana sobre o que o vídeo traz que o texto não traz. Quando
`ln-selection.json` tem `video`, antes do render:

1. ler a legenda da edição do vídeo, `diaria-comentada-{video.editionDate}.srt`
   na pasta da edição;
2. escrever UMA frase (até 280 caracteres) com o que o vídeo explica e o
   artigo não traz, só com fatos da fala; nada de "o mais assistido"/"o mais
   visto", nada de "diar.ia.br", sem link nem seta (referência do 26w46: "No
   vídeo, explico em três etapas como a IA aprende com o time e passa a
   dispensá-lo, e por que as vagas de entrada são as mais afetadas.");
3. humanizador + Clarice como no Passo 5, com `clarice-filter.ts`;
4. passar no render com `--video-pitch-file {arquivo}`: o script confere
   contra a legenda e grava `video.pitch`; exit 1 = recusada, nada gravado.

Re-render sem a flag reusa o gravado; sem frase, a seção sai só com a fixa.

<!-- anchor: passo-7b -->
## Passo 7b — Publicar a prévia visual do artefato (#8027, obrigatório antes do Passo 8)

**Diferente de simplesmente colar `ln-{cycle}.html` cru num Artifact, esta
prévia precisa mostrar o conteúdo EXATO que será colado, RENDERIZADO como
o artigo vai aparecer** (capa, abertura, as manchetes com corpo/why, bloco
Use Melhor, "Outros destaques da semana", fecho) — nunca o HTML bruto sem
estilo. Este passo substitui o antigo "8a. Publicar o artefato de
referência" (que só publicava o fragmento cru como registro auditável) —
a auditoria pós-paste real acontece programaticamente no Passo 8c
(`auditLinkedinPaste`), não via Artifact; esta prévia serve pra REVISÃO
visual do conteúdo pelo editor, ANTES de qualquer interação com o browser.
Só o TOP-LEVEL do Claude Code tem acesso à ferramenta `Artifact` — este
passo, como o Passo 8, pressupõe que quem executa é a sessão top-level.

Publique via `Artifact`:

1. **Conteúdo:** monte um HTML que envolva `ln-{cycle}.html` (o payload
   colável do Passo 7) numa página visual — tipografia legível (Georgia ou
   equivalente, mesma família da newsletter), a imagem de capa
   (`coverImagePath`, se não for `null`) no topo, e o corpo tal como sai do
   render (a seção do vídeo da semana, quando houver, como 1º item e com o
   título do vídeo no cabeçalho, #13818; headlines sem numeração, "da
   edição de DD/MM" sob cada uma, bloco Use Melhor, "Outros
   destaques da semana", abertura e fecho). Não invente texto
   novo — é uma RENDERIZAÇÃO do que já existe em `ln-{cycle}.html`, nunca
   uma reescrita.
2. **Nota do mecanismo, sempre visível no topo da página:** um aviso claro
   dizendo que a publicação é **colagem manual assistida via Claude in
   Chrome, sem API** — o LinkedIn não tem endpoint de publicação de
   newsletter, e o Passo 9 (capa + agendamento) é sempre ação humana do
   editor na UI. Texto sugerido: "Prévia — mecanismo de publicação: colagem
   manual assistida (Claude in Chrome cola este conteúdo no editor de
   artigo do LinkedIn; o EDITOR sobe a capa e agenda manualmente na UI —
   ver Passo 9). Não existe API de publicação de newsletter do LinkedIn."
3. **Título do Artifact:** algo como "LinkedIn Semanal {cycle}" —
   `favicon` de sua escolha (ex: 📰).
4. **Warnings visíveis:** relate no corpo da prévia (ou logo abaixo, na
   mensagem ao editor) qualquer warning pendente de `ln-{cycle}.json`
   (capa ausente, comentário do Use Melhor ausente, trocas #5538) — regra
   do #5321, default aplicado precisa aparecer visível.
5. **Onde montar a prévia (#12788):** no scratchpad da sessão, nunca em
   `data/`. `data/` é junction/symlink para fora do working directory
   (Google Drive), e a ferramenta `Artifact` recusa arquivo de suporte que não
   esteja no working directory nem no scratchpad: no ciclo `26w45` a 1ª
   tentativa falhou por a capa estar em `data/weekly/{cycle}/`. Antes de
   publicar, copie para uma pasta do scratchpad (ex.
   `{scratchpad}/ln-{cycle}/`) a capa (`coverImagePath`) e qualquer outra
   imagem do ciclo que a prévia mostre (ex. `videoImagePath`, Passo 7), e
   escreva o HTML da prévia nessa mesma pasta, referenciando as imagens por
   caminho relativo e publicando-as em `files`. Os arquivos de `data/`
   continuam sendo a fonte: a cópia no scratchpad é só para a prévia. Antes
   de publicar: `npx tsx scripts/ensure-html-document.ts {scratchpad}/ln-{cycle}/*.html` (#13055).

Publicada a prévia, apresente o link ao editor ANTES de prosseguir pro
Passo 8 — é o ponto em que ele revisa o conteúdo final antes de qualquer
interação com o browser começar.

<!-- anchor: passo-8 -->
## Passo 8 — Executar o paste assistido via Claude in Chrome (#5988, escopo reduzido pelo #8031)

**Diferente dos passos anteriores desta skill (leitura/escrita de
arquivo), este passo controla o browser de verdade.** Só o TOP-LEVEL do
Claude Code tem acesso às ferramentas `mcp__claude-in-chrome__*` —
subagentes comuns (`Agent(subagent_type=...)`) não têm. Este playbook
pressupõe que quem está executando o Passo 8 é a sessão top-level (o caso
normal de `/diaria-linkedin-semanal` invocada diretamente).

**#8031 (12/09/2026, decisão do editor): a skill PARA depois da auditoria
pós-paste — upload de capa e agendamento saem do escopo automatizado desta
skill e viram ação manual do editor (Passo 9).** Motivo: o campo de cover
image do LinkedIn Article Editor usa o seletor de arquivo NATIVO do SO
(sem `<input type=file>` estático no DOM), que não é automatizável via
Claude in Chrome. Toda vez que a skill tentava agendar sozinha, o artigo
saía sem capa — e corrigir depois é retrabalho genuíno: o LinkedIn não
permite editar um artigo já agendado sem antes desagendá-lo. A skill
continua preparando TUDO (artigo colado, auditado, texto do post de feed
pronto) — só não sobe a capa nem clica em agendar.

O mecanismo técnico completo (`ClipboardEvent`, parágrafo sentinela, as
armadilhas de paste já documentadas ali — inclusive o achado do bug de
split de âncora "diar.ia.br", PR #5987 —, o gotcha de "Cuidado ao
inspecionar") está documentado em `context/publishers/linkedin.md`
§"Newsletter LinkedIn" — **referenciado abaixo, não duplicado**. Antes da
1ª execução, leia aquela seção inteira (a mecânica de agendamento
documentada lá agora é executada pelo EDITOR, não pela skill — ver Passo 9).

<!-- anchor: passo-8a -->
### 8a. Abrir o editor e confirmar o destino

1. Ir em `linkedin.com/newsletters/{urn}/` (a página DA newsletter, não
   o feed pessoal) → clicar **Write article** DALI (caminho preferido —
   não depende do default do seletor de destino, ver
   `context/publishers/linkedin.md` §1).
2. Confirmar que o cabeçalho do editor mostra o nome da newsletter, não
   "Individual article". **Esta é a verificação que importa** (§1 — uma
   aba que recarregou sozinha já voltou como "Individual article").

**Upload de capa NÃO acontece aqui (#8031)** — fica pro Passo 9, feito
pelo editor. Se `coverImagePath` (Passo 7) veio populado, apenas confira
que o arquivo existe em `data/weekly/{cycle}/04-d1-2x1.jpg` — é esse
arquivo que o editor vai subir manualmente.

<!-- anchor: passo-8b -->
### 8b. Colar o corpo via `ClipboardEvent`

Com o foco no `<div contenteditable>` do corpo, executar via
`javascript_tool` o snippet documentado em
`context/publishers/linkedin.md` §"Nota técnica: colagem programática"
(`DataTransfer` + `ClipboardEvent("paste")`) — usando o HTML de
`ln-{cycle}.html` **com o parágrafo sentinela `<p>&nbsp;</p>` acrescentado
no fim** (armadilha (b) — sem ele o último link colado perde a âncora).
Depois do paste, **esperar o editor estabilizar** (recarregar a leitura ou
aguardar alguns segundos) antes de inspecionar o resultado — ler cedo
demais mostra estado transitório e engana (mesma seção, "Cuidado ao
inspecionar").

<!-- anchor: passo-8c -->
### 8c. Auditoria pós-paste (obrigatória antes de entregar ao editor)

Via `javascript_tool`, extrair do DOM do editor:

1. Todas as âncoras do CORPO (`document.querySelectorAll('a')` dentro do
   `contenteditable` do artigo) — texto + `utm_content` + base do link
   (origem + caminho) de cada uma, nunca o `href` cru (ver abaixo).
2. `editor.textContent.length` do mesmo elemento.

**O filtro do `javascript_tool` bloqueia o retorno do `href` cru (#10386,
ciclo `26w42`).** Devolver um `href` com query string (UTM) volta como
`[BLOCKED: Cookie/query string data]`, e selecionar texto do editor voltou
como `[BLOCKED: JWT token]`. O método que funciona é devolver só o que a
auditoria precisa, sem a query string:

```javascript
const ed = document.querySelector('[contenteditable="true"]');
JSON.stringify({
  len: ed.textContent.length,
  anchors: [...ed.querySelectorAll("a")].map((a) => {
    const u = new URL(a.href);
    return { text: a.textContent, base: u.origin + u.pathname, utm_content: u.searchParams.get("utm_content") };
  }),
});
```

Monte `pastedAnchors` a partir desse retorno: pra cada âncora colada, se
existe âncora da fonte com o mesmo texto, o `utm_content` colado bate com
o dela E a `base` colada (origem + caminho) bate com a base do `href` da
fonte, use o `href` da FONTE; senão use só a `base` colada (sem query, o
que faz a auditoria acusar a UTM perdida ou o href trocado). A conferência
da base é o que pega a troca de destino de âncora sem UTM: com os dois
`utm_content` `null`, eles batem, e sem comparar a base a auditoria não
veria a troca (era o caso da menção da abertura até o #15085, quando ela
ainda era âncora para `https://www.linkedin.com/company/diar.ia.br/`). Limitação aceita: `utm_campaign` não é
conferido à parte, supõe-se que sobrevive junto com `utm_content` (nos
casos observados a UTM some inteira, nunca um parâmetro só).

**Nunca re-executar o paste do Passo 8b depois de um resultado
`[BLOCKED: ...]`.** O bloqueio é do RETORNO da chamada, não da ação: em
`26w42` a colagem aconteceu mesmo assim, e colar de novo duplica o corpo.
Depois de qualquer resultado bloqueado, releia o estado com o snippet
acima antes de qualquer outra ação.

Chamar `auditLinkedinPaste({ sourceHtml, pastedAnchors, pastedTextLength })`
de `scripts/lib/linkedin-paste-audit.ts` (`sourceHtml` = conteúdo de
`ln-{cycle}.html`, SEM o parágrafo sentinela — módulo puro, sem I/O,
import direto). Âncora de "diar.ia.br" com href diferente do da fonte (UTM perdida ou destino trocado) é acusada
explicitamente, com ou sem continuação após o wordmark (#10385; o caso
`26w42` é a âncora só com o wordmark tendo o href reescrito pra
`http://diar.ia.br`, ver `context/publishers/linkedin.md` item (f)).
Menção a "diar.ia.br" em texto puro (a da abertura desde o #15085; era
também o caso da frase da seção do vídeo, #12777, até o #13821 tirar o
domínio dela) vira auto-link do LinkedIn para a home: a auditoria desconta
essas âncoras a mais da contagem, até o número de menções em texto puro da
fonte, sem reprovar nem pedir correção.
O mesmo vale para outro domínio escrito em texto puro no corpo ("muse.ai",
"Keeper.AI", #14850): o auto-link que o LinkedIn cria nele é descontado e
sai em `result.warnings`, sem reprovar; o link não existe na fonte e deve
ser removido antes de agendar.

- **`result.ok === true`:** prosseguir pro Passo 8d. Se `result.warnings`
  não estiver vazio, repassar cada aviso no Passo 9 como ajuste manual do
  editor (remover o link, manter o texto).
- **Menção da abertura sem link (#15085, decisão do editor de 08/12/2026):**
  o render atual não linka a menção "diar.ia.br" da abertura, então a
  auditoria não gera `WORDMARK_HREF_REWRITE_HINT` para ela e não há ajuste
  manual da menção a pedir. Se esse hint aparecer na menção, o
  `ln-{cycle}.html` colado é de um render anterior ao #15085 (menção ainda
  como âncora para `https://www.linkedin.com/company/diar.ia.br/`, #10385,
  #13049): re-renderizar (Passo 7), esvaziar o corpo colado como no bullet
  "Âncora do vídeo dividida" abaixo e colar de novo pelo 8b. Qualquer
  outro issue cai nas regras abaixo.
- **Âncora do vídeo dividida (#13049 item 3, revisto no #13821):** issue
  com `TRAILING_WORDMARK_SPLIT_HINT` é padrão conhecido (no 26w46 e no
  26w47 a âncora "YouTube da diar.ia.br" saiu como "YouTube da" + "diar.ia.br"
  apontando para a home). Desde o #13821 a âncora do vídeo é só "YouTube" e
  não termina mais no domínio nu, então o split não deveria voltar. Se
  voltar: (1) conferir se o `ln-{cycle}.html` colado é do render atual (a
  âncora do vídeo é "YouTube"); se for de um render antigo, re-renderizar
  (Passo 7), esvaziar o corpo já colado antes de colar de novo (foco no
  `contenteditable` do corpo, selecionar tudo com `ctrl+a`/`cmd+a` e
  apagar com `Delete`; conferir pelo snippet acima que
  `textContent.length` ficou 0 e que não sobrou âncora, senão o paste
  duplica o artigo), então colar pelo 8b e repetir a auditoria; (2) com o render atual e o split ainda lá, **não tentar a
  correção pela toolbar**: no 26w47, com o texto inteiro selecionado por
  `Range` via `javascript_tool` (seleção conferida), o botão de link da
  toolbar não abriu diálogo nenhum, e a seleção por arrasto também falhou
  (seleção vazia). Seguir pro 8d e entregar no Passo 9 com o pedido de
  ajuste manual dessa âncora (texto inteiro e `href` da fonte, como no item
  5 do Passo 9), e registrar a recorrência na #13821. Esse caminho não gasta
  as 2 tentativas da regra abaixo; qualquer outro issue junto desse cai
  nela.
- **`result.ok === false`:** PARAR — não escrever o texto do post de feed
  nem entregar ao editor. Apresentar `result.issues` ao editor. Se algum
  issue citar o padrão conhecido de split de âncora "diar.ia.br" (PR #5987,
  mesmo achado documentado em `context/publishers/linkedin.md` §"Newsletter
  LinkedIn"), aplicar a correção de lá, **exceto** quando o issue é o
  `TRAILING_WORDMARK_SPLIT_HINT` da âncora do vídeo, que segue só o bullet
  "Âncora do vídeo dividida" acima (sem toolbar, ajuste manual no Passo 9):
  selecionar a âncora completa via
  teclado (nunca clicar direto sobre o link colado — risco de deslocar a
  seleção e apagar outro parágrafo em silêncio, mesmo achado) e
  sobrescrever via popup **Edit link** da toolbar. Nunca use `ctrl+k`
  (digita "k" no lugar da âncora) nem setas depois de um clique (o cursor
  pula pro campo do título), e se o diálogo não abrir, desfaça e deixe pro
  editor (atalhos que corrompem, #10386, em `context/publishers/linkedin.md`
  logo após o procedimento de resgate). Repetir a auditoria —
  **máximo 2 tentativas de correção manual.** Se `ok === true` antes disso,
  prosseguir. Se a 2ª tentativa ainda falhar (mesma causa conhecida ou
  outra), PARAR e envolver o editor de qualquer forma — mesmo quando a
  causa é o padrão conhecido, a correção manual em si pode estar deslocando
  seleção e corrompendo outro trecho a cada tentativa (mesmo risco citado
  acima), então insistir sem teto arrisca degradar o artigo em vez de
  corrigi-lo. Se a causa não for esse padrão conhecido, envolver o editor
  já na 1ª falha (critério 2/4 do rubrico "Perguntar é exceção" — a resposta
  muda materialmente se o artigo pode ser deixado pro editor como está).

<!-- anchor: passo-8d -->
### 8d. Título + texto do post de feed (preparado, não submetido)

O diálogo de agendamento (agora ação do editor, Passo 9) traz um campo
"Tell your network what this edition of your newsletter is about…" que
vira o **post de feed** que acompanha o artigo — peça editorial separada
do corpo, sem âncora em texto (link é a URL escrita por extenso, ver
`context/publishers/linkedin.md` §4). Diferente do comentário do Use
Melhor (voz pessoal obrigatória do editor, #5970), este campo é resumo
factual, composto a partir das manchetes já aprovadas no Passo 3, tom
consistente com os posts normais da página no LinkedIn.
**A skill prepara este texto e o entrega ao editor no Passo 9 — não
preenche o campo nem agenda.**

**Título do artigo (#10386).** Default: o título da manchete 1
(`headlines[0].title`) literal, sem reescrever nem mexer na pontuação.
Qualquer mudança é escolha do editor (em `26w42` ele trocou depois pra
outra forma, sem o "?"); a skill não inventa variação. Se a sessão
preencher o campo de título do editor, digite direto nele, nunca chegue
nele por setas a partir do corpo (ver "atalhos que corrompem" no
playbook).

**Estrutura e hashtags do post de feed (#12787, substitui o default de
"um parágrafo de 2 a 4 frases" do #10386).** O post é escrito para quem
ainda não conhece a newsletter. Padrão, nesta ordem:

1. **Abertura com o formato**, fixa: "Toda semana eu trago aqui as três
   notícias de IA que os leitores da minha newsletter mais clicaram na
   semana anterior:". Não amarre a um dia da semana: o texto continua
   certo quando o post sai fora da segunda.
2. **Um parágrafo curto por manchete** (1 a 2 frases), com o fato
   concreto e o número mais forte de cada uma logo no início (ex.: 3,6
   milhões de rostos, até 12 salários, R$ 5 mil).
3. **O que tem no artigo**: o resumo de cada manchete, o vídeo da semana
   (só quando `ln-selection.json` tiver `video`) e o Use Melhor, descrito
   pelo benefício ao leitor.
4. **Apresentação da newsletter e convite no fim** (#13048, #13049 item
   4): o que é a @diar.ia.br, a frequência ("todo dia útil"), "5 minutos
   por dia", grátis, e o convite: "Para assinar, clique em "Veja minha
   newsletter", logo abaixo do meu nome.". A frase depende do rótulo "Veja
   minha newsletter" no perfil do editor (URL
   `https://diar.ia.br/?utm_source=linkedin&utm_medium=bio&utm_campaign=perfil-linkedin-pessoal`);
   se o rótulo mudar, atualizar este padrão.
5. **Bloco de hashtags** na mesma regra dos posts sociais da diária
   (`.claude/agents/social-writer.md`, #367): até 5 hashtags, sempre
   `#InteligenciaArtificial`, nunca `#Tecnologia`, em português quando
   possível, num bloco contíguo no fim.

Referência, a versão publicada pelo editor no ciclo `26w45`:

```
Toda semana eu trago aqui as três notícias de IA que os leitores da minha newsletter mais clicaram na semana anterior:

Golpistas usam IA para copiar o rosto de pessoas reais a partir de fotos públicas e passar pelo reconhecimento facial de bancos. Só a Certiface já tem 3,6 milhões de rostos na lista de suspeita de fraude.

O Google paga até 12 salários a quem aceitar sair da empresa. Quem trabalha nos projetos de IA ficou fora da oferta.

Um advogado levou multa de R$ 5 mil no STF por esconder, numa petição, em letra miúda, uma ordem para a IA que analisa os processos.

No artigo tem o resumo de cada uma, um vídeo meu comentando o golpe da selfie e um passo a passo para conferir se a fonte que o ChatGPT cita diz mesmo o que ele afirma.

As três saíram na @diar.ia.br, a newsletter de IA que escrevo e mando por e-mail todo dia útil. São 5 minutos por dia e é grátis. Para assinar, clique em "Veja minha newsletter", logo abaixo do meu nome.

#InteligenciaArtificial #SegurancaDigital #Trabalho #Justica
```

A referência mostra a forma, não o texto a copiar: os parágrafos 2 a 4 e
as hashtags mudam a cada ciclo, com os fatos das manchetes aprovadas no
Passo 3. Sem vídeo na semana, o parágrafo "No artigo tem" não cita vídeo.
Extensão ou estrutura diferente é escolha do editor: se ele pedir, siga e
não volte ao padrão no mesmo ciclo.

**Humanizador + Clarice são obrigatórios antes do Passo 9 (#10384).** O
texto do post de feed é redação nova a cada ciclo. Antes de entregá-lo:

1. `Skill("humanizador", ...)` no processo completo de 9 passos (mesma
   chamada do Passo 5);
2. tirar todos os travessões do resultado (nem `—` nem `–`): o texto final
   tem de ter **zero travessões**, e a troca vem ANTES da Clarice porque
   qualquer edição depois dela exige nova passada;
3. gravar esse texto (Write) em
   `data/weekly/{cycle}/_internal/ln-feed-post-clarice-input.txt` e rodar
   `mcp__clarice__correct_text` sobre ele, aplicando **todas** as
   sugestões legítimas (filtradas por `clarice-filter.ts`, #11798; mesma regra do Passo 5, #4514; exceção só pra marca ou
   identificador técnico, sinalizada ao editor). O filtro roda com
   `--source-text`, que amarra o filtrado a esse texto:
   `npx tsx scripts/clarice-filter.ts --suggestions {S}.json --out {S}-filtrado.json --probe {P}.json --source-text data/weekly/{cycle}/_internal/ln-feed-post-clarice-input.txt`
   (`{P}.json` = resposta do MCP à sonda de `clarice-filter.ts --probe-text`, como no Passo 5, #15042;
   exit 3 = sonda com 0 sugestões, nada gravado, e o guard abaixo recusa sem o filtrado).

**Guard mecânico (#12794, a prosa acima falhou em `26w42` e `26w45`).**
Grave o texto final em `data/weekly/{cycle}/_internal/ln-feed-post.txt`
(Write) e, com o `{S}-filtrado.json` do `clarice-filter.ts` em mãos, rode:

```bash
npx tsx scripts/weekly-feed-post-review.ts --cycle {cycle} --mark --humanizador --clarice-filtered {S}-filtrado.json
```

O script grava `_internal/ln-feed-post-review.json` com o hash do texto e
recusa (exit 2) texto com travessão, sem o arquivo da Clarice ou com
sugestão mantida que não aparece aplicada. Também recusa o filtrado que
não é do texto enviado à Clarice (sem o sidecar `{S}-filtrado.json.source.json`,
ou com o hash de outra versão, inclusive um `[]` velho) e o texto final
que não é o texto enviado com as sugestões aplicadas (edição depois da
Clarice): nos dois casos, passe a Clarice de novo na versão atual. Sugestão recusada de propósito
(marca, identificador técnico) passa com `--allow-unapplied '<motivo>'`,
que fica no marcador e vai pro editor no Passo 9. `--humanizador` é o seu
atestado de que a skill rodou sobre ESTE texto: nunca passe a flag sem a
passada.

**Clarice indisponível (#15387).** Só quando a Clarice não responde (MCP e
REST fora, ou sonda com 0 sugestões) **e o editor decidiu seguir sem ela**,
troque o `--clarice-filtered` por:

```bash
npx tsx scripts/weekly-feed-post-review.ts --cycle {cycle} --mark --humanizador --clarice-skipped --reason '<motivo>'
```

`--reason` é obrigatório e fica no marcador (`clarice: false`). Humanizador e
zero travessão continuam exigidos. Nunca use o modo por conta própria: seguir
sem a Clarice é decisão do editor (avise-o, como no Passo 5, e espere a
resposta).

Texto do post sem as duas passadas não vai pro Passo 9. Se o editor
pedir outra versão (mais longa, com hashtags, outro tom), a versão nova
passa de novo pelas duas passadas antes de ser entregue: em `26w42` as
duas primeiras versões saíram sem revisão e o editor teve de perguntar.

<!-- anchor: passo-9 -->
## Passo 9 — Entregar ao editor: capa + agendamento manuais (#8031)

**Aqui a skill entrega ao editor e não age mais no rascunho** (capa e
agendamento são dele), mas o turno não termina na entrega: no mesmo
turno, depois de entregar os itens abaixo, a sessão acompanha o diálogo de
agendamento (item 4), registra o horário (item 6) e cria a task de
conferência pós-publicação (item 7), sem esperar aviso do editor (#14421).
O artigo está colado no editor do LinkedIn
(rascunho, não perdido — `linkedin.com/article/manage/drafts/`), auditado
(Passo 8c) e com o texto do post de feed pronto (Passo 8d). Apresente ao
editor, nesta ordem:

1. **A prévia publicada no Passo 7b** (link do Artifact) — pra ele conferir
   o conteúdo antes de subir a capa.
2. **O caminho do arquivo de capa** (`data/weekly/{cycle}/04-d1-2x1.jpg`),
   se `coverImagePath` veio populado — ou aviso explícito de que não há
   capa disponível (fail-soft do Passo 7), sem inventar substituto. Se o
   artigo tiver a seção do vídeo da semana (1º item, #13818) e `videoImagePath` veio
   populado, passe também esse caminho, para o editor subir a imagem à mão
   logo abaixo do parágrafo do vídeo (#12777: o LinkedIn não linka imagem,
   o link do vídeo fica no texto e o HTML colado não leva `<img>`).
3. **O texto do post de feed** (Passo 8d), já com humanizador + Clarice
   aplicados e sem travessão, pronto pra colar. Antes de entregar, rode
   `npx tsx scripts/weekly-feed-post-review.ts --cycle {cycle} --check`
   (#12794) e entregue exatamente o texto que ele imprime no stdout. Exit
   2 = texto sem revisão ou alterado depois dela: volte ao Passo 8d, nunca
   entregue a versão recusada. Cada versão nova que o editor pedir passa
   pelo mesmo ciclo (Write, duas passadas, `--mark`, `--check`). Se o
   marcador foi gravado com `--clarice-skipped` (#15387), o `--check` passa
   e imprime no stderr uma linha `AVISO:` com o motivo: repasse essa linha
   ao editor junto com o texto, nunca entregue como se a Clarice tivesse
   passado.
4. **Menção à página no post de feed (#13049):** no post de feed, apagar o
   "@diar.ia.br" digitado e escolher a página diar.ia.br na lista de
   menções que o LinkedIn abre. **Conferência obrigatória antes de agendar
   (#13261, o passo foi pulado em 16/11/2026 e o post saiu com o link para
   o site):** a sessão confere sozinha, sem pedir ao editor que avise
   (#14421: "não vou lembrar. você deve fazer isso sozinho."). Nunca peça
   ao editor um aviso antes do agendamento. Entregue os itens deste passo e, na mesma
   resposta, diga que a conferência acompanha o diálogo de agendamento
   sozinha. Depois, no mesmo turno, observe a aba do rascunho: rode
   `npx tsx scripts/weekly-feed-post-mention-audit.ts --snippet` uma vez,
   execute o JavaScript impresso pelo `javascript_tool` na aba, grave o
   JSON devolvido (Write) num arquivo do scratchpad e rode
   `npx tsx scripts/weekly-feed-post-mention-audit.ts --cycle {cycle} --dom-json {arquivo}`.
   Entre uma leitura e outra, espere ~30 s com 3 × `computer` `wait` de
   10 s (o `wait` tem teto de 10 s). Prazo total: 20 min.
   - **Antes do diálogo abrir:** o snippet devolve `{error: "dialogo do
     post nao aberto"}` (sem `[role="dialog"]` ele não lê o campo, #14421)
     e o CLI `--dom-json` sai com exit 1 e essa mensagem.
     Enquanto o diálogo nunca tiver aberto nesta sessão, isso é espera:
     siga lendo.
   - **Diálogo aberto:** leia até exit 0 (menção confirmada). O JSON da
     conferência grava a origem da leitura (`origin: "dialog"`, #16099) e o
     stderr a imprime. Exit 2 com `incomplete` (#16099), com `wrong-field`
     ou com o "@diar.ia.br" digitado sem a menção escolhida é o editor no
     meio da colagem: siga lendo, sem avisar e sem encerrar o polling.
     `incomplete` é "texto ainda incompleto": o comprimento normalizado do
     campo (minúsculas, sem "@", hashtag e URL como token, sem rótulo "…ver mais"
     e sem o nome da menção, espaços colapsados) é < 90% do de `_internal/ln-feed-post.txt`
     (`FEED_TEXT_COMPLETE_RATIO`); o stderr mostra "texto completo: não".
     Colagem parcial nunca sai `mention` nem `text-differs`. Exit 2 estável
     por 2 leituras seguidas com o texto completo (`plain-text`,
     `site-link`, `missing`, `unverified`): avise o editor uma vez com a
     mensagem do stderr e siga lendo depois da correção. `wrong-field` (o
     campo lido não é o post) é leitura do lugar errado, nunca aprovação.
     `text-differs` (#16091, só com o texto completo no diálogo) não é
     leitura do lugar errado: o campo é o post e o texto difere do
     revisado; estável por 2 leituras seguidas, avise o editor, uma vez, com
     o diff; colando o texto revisado de novo a leitura passa a `mention`.
     O texto é comparado sempre que o campo é o post, sem corte de
     similaridade (#16099): qualquer divergência em texto completo é
     `text-differs`, mesmo com o trecho distintivo presente, sem contar ruído
     de renderização (rótulo de expandir/recolher só no fim, inclusive colado
     na última hashtag: "…ver mais", "…mais", "…more", "ver menos"; nome da
     menção sem "@", espaço e quebra de linha). Hashtag NÃO é ruído (#16101):
     "hashtag#IA", "#\nIA" e "#IA" são o mesmo token, e hashtag trocada,
     a mais ou ausente é `text-differs`. Link também: a contagem de URLs é
     comparada (link a mais ou a menos é divergência), o endereço não, porque
     o LinkedIn encurta links (lnkd.in): link trocado por outro passa. Um "#"
     solto depois de palavra comum não junta com a linha seguinte. O formato
     real do DOM do LinkedIn não foi capturado (`data/` só guarda os veredictos,
     não o `innerText`): essa lista é suposição. O `--record` recusa `mention` e
     `unverified` com `textComplete: false` e `text-differs` com leitura
     incompleta no diálogo; só aceita a divergência com `--published-direct`
     (artigo publicado direto) ou `--accept-text-differs` (artigo agendado,
     grava `text_unreviewed`, nunca `published_direct`); com menção
     `unverified`, junto de `--mention-visual-ok`.
   - **Diálogo fechado** (CLI `--dom-json` com exit 1 "dialogo do post nao aberto" depois de o
     diálogo já ter sido visto aberto): o editor agendou ou desistiu. Sem
     exit 0 antes disso, a conferência fica para a task do item 7.
   - **Prazo esgotado** sem o diálogo ter aberto ou sem exit 0: idem, task
     do item 7.
   - **Campo vazio (#17223):** exit 2 com `empty-field` é o editor do post
     lido sem texto com o diálogo aberto. Nas 2 primeiras leituras seguidas,
     siga lendo; na 3ª o stderr traz `AVISO:`: olhe o diálogo e, com o texto
     na tela, avise o editor que a leitura pegou o campo errado e confira à
     vista, sem seguir esperando em silêncio.
   - **Artigo já agendado (#17224):** quando o acompanhamento não fechou
     (diálogo fechado sem exit 0 ou prazo esgotado) e o artigo está
     agendado, dá para conferir antes da publicação em Artigos > Agendados
     (`linkedin.com/article/manage/scheduled/`) > "…" do artigo > "Editar
     publicação". Com o diálogo aberto, rode o mesmo `--snippet` +
     `--dom-json` (origem `dialog`). Reprovando, a correção é nesse diálogo
     (pelo editor, ou pela sessão a pedido dele), mantendo o horário
     agendado; salve, leia de novo e confira o horário em Agendados. A task
     do item 7 é criada do mesmo jeito.

   `unverified` pede confirmação à vista do editor. O resultado fica em
   `_internal/ln-feed-post-mention.json`, e o `--record` do item 6 recusa
   (exit 1, nada gravado) sem esse arquivo ou com a conferência reprovada
   (#13286); `unverified` confirmado à vista pelo editor passa com
   `--mention-visual-ok` no `--record`. No post já publicado, a task do
   item 7 confere na página do próprio post, em modo leitura, com o
   `--post-snippet --cycle {cycle}` (#14621) e o mesmo `--dom-json`, sem
   abrir o "Editar post".
5. **Sem pedido de ajuste da menção da abertura (#15085, decisão do editor
   de 08/12/2026).** Até o #15085 este item pedia ao editor que corrigisse
   à mão o link da menção "diar.ia.br" da abertura, que o LinkedIn
   reescrevia para `http://diar.ia.br` no paste toda semana (#10385,
   #13049). O render atual deixa a menção em texto puro e só o CTA da
   abertura leva à página, então não há âncora da menção a corrigir: não
   pedir esse ajuste. O auto-link que o LinkedIn cria sobre o texto puro
   fica como está. A task do item 7 segue conferindo a âncora do artigo
   como rede de segurança; com o render atual ela sai `not-applicable`.
6. **As instruções da ação manual**, resumidas:
   - Na aba já aberta com o rascunho colado, subir a imagem de capa no
     campo nativo (ícone no topo do editor, acima do título —
     `context/publishers/linkedin.md` §3).
   - Clicar **Next**, colar o texto do post de feed no campo indicado.
   - Usar o ícone de relógio (nunca **Publish** direto) e agendar — data
     certa não basta, a HORA importa mais, porque o post de feed nasce com
     o alcance definido pelo engajamento da 1ª hora (publicar de madrugada
     queima esse alcance de forma permanente); horário comercial da manhã,
     mesma lógica do envio canônico das 06:00 BRT da diária. **O horário
     vem do config (#10305), não da sessão:** rode
     `npx tsx scripts/social-schedule-rotation.ts --linkedin-article --date {publish-monday}`
     e entregue ao editor o `HH:MM` impresso:
     `publishing.social.linkedin_weekly_article_time` (09:30 BRT). O teste
     rotativo de `publishing.social.rotation`, que dava à segunda o
     candidato da semana, foi encerrado em 25/11/2026 (`enabled: false`).
     Quando o diálogo sumir e o artigo aparecer em
     `linkedin.com/article/manage/scheduled/` (a sessão confere sozinha,
     sem esperar aviso do editor), registre o horário usado:
     `npx tsx scripts/social-schedule-rotation.ts --record --date {publish-monday} --kind linkedin_article`
     (grava em `data/social-schedule-rotation.jsonl`, idempotente; é o
     ponto em que a trava da menção @diar.ia.br do #13286 confere o post de
     feed, e o registro cruza o horário com os cliques `ln-{ciclo}`).
     Se o editor agendou (ou publicou) em outro horário, grave o real com
     `--time` (#11180):
     `npx tsx scripts/social-schedule-rotation.ts --record --date {publish-monday} --kind linkedin_article --time {HH:MM real}`
     — a linha sai com `time` = real, `planned_time` = o do plano e
     `time_differs_from_plan: true`; `--time` igual ao planejado grava a
     linha normal. Rode no lugar do `--record` sem `--time`, nunca depois
     dele: o registro não sobrescreve linha já gravada, e o script falha
     (exit 1) se a linha já estiver lá com outro horário — aí corrija a
     linha à mão em `data/social-schedule-rotation.jsonl`.
     Se o `--record` recusar por falta da conferência da menção (exit 1,
     `[#13286]`), não peça nada ao editor: a task do item 7 grava depois da
     publicação.
   - Confirmar em `linkedin.com/article/manage/scheduled/` que o artigo
     aparece agendado.
7. **Task de conferência pós-publicação (#14421), sempre, ao fim deste
   passo.** Confere a âncora "diar.ia.br" da abertura no artigo publicado
   (rede de segurança: com o render atual, sem a âncora desde o #15085, sai
   `not-applicable`), e é ela que faz a conferência da menção e o `--record` quando
   o item 4 não confirmou antes do agendamento (diálogo fechado sem exit 0,
   prazo esgotado ou `--record` recusado). Monte a definição com
   `npx tsx scripts/linkedin-weekly-postpublish-check.ts --task-spec --date {publish-monday}`
   (acrescente `--time {HH:MM real}` se o editor agendou fora do horário do
   config) e crie a task local do app desktop com
   `mcp__scheduled-tasks__create_scheduled_task`, passando `taskId`,
   `title`, `description`, `fireAt` e `prompt` exatamente como o JSON
   imprime (`fireAt` = 20 min depois do horário, em BRT). O prompt aponta
   para o roteiro `.claude/skills/diaria-linkedin-semanal/postpublish-check-task.md`:
   a task marca o início (`--mark-started`), abre o post de feed publicado
   e confere a menção em modo leitura (`--post-snippet` + `--dom-json`),
   abre o artigo e confere a âncora (`--article-snippet` +
   `--article-dom-json`), roda o `--record` com a menção confirmada e, se
   algo reprovar, manda e-mail ao editor com a correção exata (`--alert`).
   O `--task-spec` recusa (exit 1) `--date` que não seja segunda-feira e
   disparo que já passou.
   Crie a task na máquina desta sessão, a que tem o Chrome logado (Neo ou
   outra): o prompt leva o checkout da máquina onde o `--task-spec` rodou
   (#17224), então rode o comando nela. Ela precisa do app desktop, de
   `data/` e do `.env`, e da regra local do `javascript_tool` (topo do
   roteiro). Sem o MCP `scheduled-tasks`, diga isso no resumo e deixe a
   definição impressa para o coordenador. `taskId` já em uso (o MCP recusa e sugere `-2`) significa
   que a task deste ciclo já existe: não crie outra com `-2`. Liste com
   `mcp__scheduled-tasks__list_scheduled_tasks`; se o horário ou o prompt
   diferirem do JSON (ex.: o editor reagendou), atualize a existente com
   `mcp__scheduled-tasks__update_scheduled_task` (mesmos `fireAt` e
   `prompt`); se forem iguais, nada a fazer.
   Criada (ou atualizada), grave o marcador que o alarme server-side lê:
   `npx tsx scripts/linkedin-weekly-postpublish-check.ts --mark-expected --date {publish-monday}`
   (com o mesmo `--time` do `--task-spec`), que escreve
   `_internal/ln-postpublish-expected.json` com `{cycle, fireAt, ...}`.
   Confira no resultado do MCP em que modo de permissão a task foi salva:
   fora de auto/bypass, a execução para em pedido de permissão sem
   ninguém para aprovar; avise o editor disso na mesma linha. Avise também
   que o app só roda a task com ele aberto: com o app fechado no horário,
   ela roda na próxima abertura (a conferência atrasa, mas acontece).
   Informe ao editor, em uma linha, o `taskId`, o horário do disparo e
   esses dois avisos quando se aplicarem.

A skill não verifica a ação humana do agendamento em si (capa, data): é
ação humana, fora do mecanismo de auditoria automatizado (mesma razão pela
qual `/diaria-6-agendamento` não se aplica aqui, ver seção seguinte). A
menção do post de feed é conferida pelo DOM antes do agendamento (item 4,
#13261) e, se isso não fechou, depois da publicação pela task do item 7,
que também confere a âncora do artigo (#14421). Se o editor quiser
confirmação de que o rascunho colado está intacto antes de subir a capa,
reaproveite a auditoria do Passo 8c (já rodada) em vez de reabrir o DOM.

## Reuso do agendamento — decisão: NÃO reusar `/diaria-6-agendamento`

`/diaria-6-agendamento` (`.claude/skills/diaria-6-agendamento/SKILL.md`)
existe pra agendar o ENVIO da newsletter diária no **Beehiiv** — chama a
API/UI do Beehiiv via Claude in Chrome (`docs/archive/beehiiv-playbook.md`
§9-10) e verifica o estado agendado via `scripts/verify-scheduled-post.ts`.

Isso não se aplica aqui, mas **não pelo motivo que esta seção dava antes**.
A versão anterior afirmava que "o LinkedIn não tem agendamento de
newsletter" e concluía daí que não havia o que agendar. A premissa sobre a
**API** continua verdadeira; a conclusão operacional estava errada e foi
corrigida em 260803, ao publicar a edição #1: **a UI agenda** (ícone de
relógio no diálogo do Next, lista em `/article/manage/scheduled/`).

O que de fato não se reusa é o **código**: o Schedule do Beehiiv é
click-e-verifica via `scripts/verify-scheduled-post.ts`, contra a API/UI do
Beehiiv, e não existe equivalente programático aqui — o agendamento do
LinkedIn é ação humana no editor, sem endpoint oficial que dê pra verificar
depois. Do Stage 6 esta skill reusa só o padrão conceitual (gate humano
antes de considerar a unidade "pronta").

**#8031 (12/09/2026) reforça essa mesma conclusão por um motivo adicional:**
até então "ação humana no editor" descrevia só o clique final de agendar
(Claude in Chrome operava o resto, inclusive a capa). O upload de capa
expôs um limite técnico real — seletor de arquivo nativo do SO, sem
`<input type=file>` estático no DOM, não automatizável via Claude in
Chrome — e corrigir depois é retrabalho (artigo já agendado não é editável
sem desagendar). A decisão do editor foi mover os DOIS pro Passo 9 manual
(capa E o clique de agendar, não só o 2º) — ver Passo 8/9 acima.

## Sobreposição com `/diaria-retro-semanal` — mantenha separadas

| | `/diaria-retro-semanal` | `/diaria-linkedin-semanal` |
|---|---|---|
| Seleção | itens mais clicados (D1/D2/D3; RADAR/USE MELHOR ainda não competem — limitação técnica de asset, não decisão de escopo, ver #4513) | 3 destaques (D1/D2/D3) por taxa de clique — RADAR/LANÇAMENTOS/VÍDEOS/USE MELHOR nunca competem por manchete (#8029) |
| Cadência | produz sexta, publica sábado | produz domingo, publica segunda |
| Canal | post social (só Instagram, desde #4483) | newsletter nativa do LinkedIn (perfil pessoal) |
| Formato | 5 itens curtos, carrossel de imagens | 3 blocos longos + Use Melhor + lista |
| Entrega | feed, ranqueado pelo algoritmo | notificação + e-mail, fora do feed |

Decisão do editor (comentário 260802 do #4456): **produtos diferentes,
seguem separados.** `/diaria-semanal` foi renomeada pra
`/diaria-retro-semanal` e restrita a Instagram pelo #4483 (260803) —
`.claude/skills/diaria-retro-semanal/` é a skill atual, não mexer nela
daqui.

## Casos de borda

- **0 edições na janela:** `select-linkedin-weekly.ts` aborta (exit 1) —
  reporte ao editor, não prossiga pra render.
- **Menos de 3 edições (feriado):** reduz o nº de manchetes
  automaticamente — nunca puxa da semana anterior.
- **Nenhum candidato Use Melhor elegível na semana:** `useMelhor` sai
  `null` no JSON — sem candidato, não há bloco pra renderizar (diferente do
  caso "há candidato, mas sem comentário", que renderiza normalmente desde
  o #5970 — ver acima). O Passo 3 nunca pergunta pelo comentário em nenhum
  dos dois casos.
- **Empate dentro do ruído de 1 clique maior que as vagas restantes
  (#5109, #8817):** `pendingGroup` sai não-nulo — o editor escolhe
  manualmente no Passo 3a, **exceto quando a diversidade de DIA resolve
  sozinha** (#8817: os candidatos de dia(s) ainda sem manchete cabem
  EXATAMENTE nas vagas restantes — aí `selectHeadlines` decide automático,
  sem `pendingGroup`; ver `scripts/lib/weekly-linkedin-select.ts`).
  `editorialTiebreakScore` (categoria/ângulo Brasil/implicação profissional)
  segue só como dica exibida, não decide mais sozinho. Um empate que CABE
  inteiro nas vagas restantes (ex: 2 candidatos empatados, 2 vagas) é
  incluído automaticamente, sem ambiguidade real — não gera `pendingGroup`.
- **Fonte da manchete ficou inacessível desde a edição de origem (troca
  #5538):** `sourceAccessibility.accessible === false` no Passo 4 — desde
  #8818 isso é só informativo (avise o editor), o corpo publicado
  continua sendo sempre o texto levantado, independente da acessibilidade
  da fonte. O ramo `kind === "section"` troca automaticamente pelo próximo
  candidato elegível (ver Passo 4) continua no código por robustez
  defensiva, mas desde #8029 é efetivamente inatingível em seleções novas
  — manchete nunca é `kind === "section"`.
- **Edição de origem da manchete #1 arquivada ou sem `04-d1-2x1.jpg`
  (#5536):** Passo 7 pula a cópia da imagem de capa com warning explícito
  em `ln-{cycle}.json` (`coverImagePath: null`) — o artefato HTML sai
  normalmente, só a capa fica ausente. Avise o editor no Passo 8.
- **Ciclo publicado à mão, fora desta skill (#12745):** sem
  `ln-{cycle}.json` o `linkedin-weekly-staleness-alarm.ts` segue alarmando
  depois da publicação. Registre com `npx tsx
  scripts/mark-linkedin-weekly-published.ts --cycle {cycle} --url {URL do
  artigo}`: grava (ou completa) `ln-{cycle}.json` com `published_manually:
  true` e a URL. A API do LinkedIn não lista artigos de newsletter, então
  não há confirmação automática; a URL é a prova.

## Outputs

```
data/weekly/{cycle}/
  _internal/ln-selection.json   seleção completa + auditoria (Passo 2) — pendingGroup (Passo 3a, resolvido automaticamente por diversidade de dia quando #8817 se aplica) + sourceAccessibility informativo + trocas de candidato #5538 (warnings + headlineSwaps5538 estruturado, #5974)
  ln-{cycle}.html                artefato colável (Passo 7)
  ln-{cycle}.json                 metadados do render (Passo 7)
  04-d1-2x1.jpg                   imagem de capa (Passo 7, #5536) — ausente se a edição de origem da manchete #1 não tinha o arquivo (fail-soft, ver coverImagePath em ln-{cycle}.json)
```

`_internal/ln-fact-check.json` não é mais gerado (#8818 — Passo 6 sempre
pulado, ver acima).
