# Template — Edição Mensal diar.ia.br

Formato exato do digest mensal. Cada destaque é uma narrativa multi-artigo cobrindo um tema do mês (não um único artigo, como no diário).

**Todo label de seção (linha isolada tipo `ASSUNTO`, `DESTAQUE 1 | TEMA`, `INTRO` etc.) DEVE sair envolto em `**negrito**`** — é o único sinal que o render (`isSectionLabel`/`splitByLabels` em `scripts/lib/mensal/monthly-render.ts`) usa pra separar as seções do draft. Um label em texto plano (sem `**`) faz o draft inteiro colapsar num único bloco de prosa no email final — zero imagens, zero seções (#2794, causa raiz do ciclo 2606-07). O render tem uma tolerância de emergência para alguns labels sem negrito, mas ela é rede de segurança, não licença — sempre emitir com `**`.

```
**ASSUNTO**
diar.ia.br | [ângulo do mês — 1 assunto só, máx. 70 chars, SEM mês nem ano (#14709, #14710)]

**PREVIEW**

[1 linha — síntese do mês em até 100 chars]

**APRESENTAÇÃO**

Esta é a newsletter mensal da [Clarice](https://clarice.ai/?via=diaria), em parceria com a diar.ia.br: uma curadoria para você entender, em poucos minutos, o que mudou no mundo da IA.

Se você quiser receber essa newsletter com prioridade, responda a este e-mail dizendo "quero". Se quiser receber tutoriais e notícias de IA todos os dias, se cadastre gratuitamente [aqui](https://diar.ia.br/?utm_source=clarice).

Você está recebendo esse e-mail porque se cadastrou na [Clarice](https://clarice.ai/?via=diaria). Caso não queira receber a newsletter, pode se [descadastrar aqui]({{ unsubscribe }}).

**INTRO**

[2-3 frases contextualizando o mês: o que dominou a pauta, qual o tom geral.
Não cita os 3 destaques explicitamente — abre cena.]

---

**VÍDEO DO MÊS**

[Título do vídeo mais visto do mês](https://youtu.be/...)

[1 a 3 frases sobre o D1 que o vídeo comenta, até 280 caracteres, sem link no corpo.]

(Seção inserida por `scripts/monthly-video-do-mes.ts` depois do writer, #14708,
no modelo do "Principal vídeo da semana" da Stack: o writer NÃO a escreve. A
descrição sai do 1º parágrafo do D1 da edição do vídeo; o editor revê no gate
da Etapa 4. Sem vídeo no mês, a seção não existe.)

---

**DESTAQUE 1 | [TEMA]**

[Título narrativo do tema — máx. 60 chars]

[Parágrafo 1 — abre o tema com o evento mais marcante do mês; cada evento referencia sua fonte com link ancorado: "o [modelo identificou 27 mil falhas](https://fonte.com/artigo)"]

[Parágrafo 2 — desenvolve, conecta com outros artigos do tema; cada fato com link ancorado na frase correspondente]

[Parágrafo 3 — atores, dados, números do mês; cada dado ancorado à fonte]

[Parágrafo 4 — fecha com a leitura editorial; se o limite de chars apertar, fundir P3+P4 em um parágrafo só]

O fio condutor:
[1 parágrafo — o que esse tema revelou sobre o mês de IA. Não é "Por que isso importa" do diário; é síntese do tema. Sem URLs inline.]

---

**CLARICE — DIVULGAÇÃO**

Escreva melhor em português com a Clarice

A única IA criada por brasileiros para brasileiros. A Clarice foi treinada para entender as nuances da língua portuguesa e identificar problemas de correção e estilo em qualquer texto, seja ele seu ou gerado por IAs generalistas (ChatGPT, Claude e similares).

Use a Clarice para revisar, refinar e humanizar seus textos. Publique com mais segurança, sem perder sua voz.

Leitores desta newsletter têm 25% de desconto no plano mensal por 3 meses ou 65% de desconto no plano anual.

→ [Acesse e use os cupons NEWS25 ou NEWS65](https://clarice.ai/precos-planos?via=diaria)

---

**DESTAQUE 2 | [TEMA]**

[mesmo formato]

---

**DIVULGAÇÃO**

[Box de PRODUTO NOSSO do ciclo (#14703): texto inteiro do snippet `data/snippets/{platform.config.json → monthly_produto_box.snippet}`, com título, 1 ou 2 parágrafos e o CTA `→ [texto](url do produto)`. Quem põe o box é `scripts/monthly-produto-box.ts` (passo 2a-4 do `/diaria-mensal`), depois do `writer-monthly`; o writer não escreve este box. Substituiu o `**CADASTRO**` (#12040): o convite à diária segue no APRESENTAÇÃO e no PARA ENCERRAR.]

---

**DESTAQUE 3 | [TEMA]**

[mesmo formato]

---

**CLARICE — TUTORIAL**

[Título do tutorial — o primeiro ainda não usado (ordem do Doc) do "Laboratório Clarice" no Drive (id 1KiuwIGyUP3JDhxoCPxV_EgWINWc-osIsSZ_Y1ZCjIIY), escolhido por `scripts/clarice-tutorial-next.ts` e lido de `_internal/clarice-tutorial.json` (#11836)]

[Intro de 1 parágrafo, do Doc.]

1. [Passo 1]
2. [Passo 2]
3. [Passo 3 (um item por passo, quantos o Doc trouxer)]

Dica: [dica do Doc]

→ [{CTA do Doc, com o "até N%" da DIVULGAÇÃO}](https://clarice.ai/precos-planos?via=diaria)

[Sem `_internal/clarice-tutorial.json` (conector indisponível, Doc ou log inválido, Doc esgotado ou ciclo fora da lista), a seção sai como placeholder `[Placeholder — inserir aqui o primeiro tutorial ainda não usado...]` e o gate 4 avisa. O "até N%" do CTA é o mesmo do CLARICE — DIVULGAÇÃO, nunca um segundo número no mesmo e-mail (#11810).]

---

**USE MELHOR**

Dicas como essas saem todos os dias na edição diária. Para receber, [cadastre-se gratuitamente](https://diar.ia.br/?utm_source=clarice).

[[Título do tutorial 1](https://url)]

[1-2 frases — o que o tutorial ensina.]

[... 3 itens: os tutoriais Use Melhor mais clicados do mês (de `## Use Melhor` em prioritized.md)]

---

**RADAR**

[[Título do link 1](https://url)]

[1-2 frases de descrição — por que importa.]

[[Título do link 2](https://url)]

[1-2 frases de descrição — por que importa.]

[... 7 itens: os links mais clicados do mês fora dos Destaques e do Use Melhor (de `## Radar` em prioritized.md)]

---

**É IA? — DESTAQUE**

[Card do É IA? montado pelo render a partir do 01-eia.md.]

---

**PARA ENCERRAR**

[Chamada padrão pra interação: responder ao e-mail, sugerir tema, indicar a
newsletter pra colega. Tom igual ao diário. Incluir call-to-action para assinar
a newsletter diária com o link https://diar.ia.br/?utm_source=clarice **escrito
como link markdown** (ex: `[assine aqui](https://diar.ia.br/?utm_source=clarice)`),
nunca como URL solta no texto — `withClariceUtm` (monthly-render.ts) só
reescreve o UTM completo (`utm_medium`/`utm_campaign` com a seção codificada,
#4040) em links markdown; URL solta sai travada no `?utm_source=clarice` cru,
sem `utm_medium`/`utm_campaign`, e o clique fica invisível pro funil de
conversão (achado ao vivo no gate do editor, ciclo 2607-08).
(o parâmetro utm_source é obrigatório — é o que rastreia quantos assinantes
da diária vieram pela mensal; desde 260723 o diar.ia.br está no Cloudflare e
o redirect preserva a query string, então diar.ia.br voltou a ser o href
canônico — ver #2457 e #2613).

Seguido de, nesta ordem (#3219/#4413/#4411/#4968 — cada peça tem fonte única
compartilhada com o diário em `scripts/lib/shared/encerramento-snippet.ts`,
nunca reescrever de memória):

1. 2 parágrafos fixos de data/snippets/encerramento-social-apoio.md —
   apoio à curadoria via Apoia.se (recompensas em negrito) e créditos das
   ferramentas usadas na produção (Claude Code, Gemini, Wispr Flow, MCP
   Clarice). O crédito de envio do snippet ("enviei via Kit", ou o texto
   antigo "enviei via Beehiiv" + link de afiliado, herdado da diária) vira
   "enviei via Brevo", SEM link — o mensal sai pela Brevo (#9307, #17627;
   lint-monthly-draft.ts reprova Beehiiv e "via Kit" no PARA ENCERRAR).
2. A lista de pílulas de curadoria (`CURADORIA_PILLS`), EM DOIS GRUPOS
   ROTULADOS (#4968) — cada rótulo (`Curadorias:`/`Da diar.ia.br:`) já vem
   EMBUTIDO no bloco abaixo, na linha imediatamente anterior à sua lista;
   nunca reescrever/omitir os rótulos nem inserir um diferente. Sempre nesta
   ordem e com estes labels exatos, EXATAMENTE como abaixo (#4411/#4536/
   #4553/#4968, decisão do editor: labels curtos, mesma ordem do diário; o
   UTM embutido nas URLs de Cursos/Livros/Equipamentos/Edições anteriores é
   sobrescrito pelo próprio render mensal — `normalizeKnownUrl`/
   `withClariceUtm` — não reescrever os parâmetros):

Curadorias:
- [Cursos](https://cursos.diar.ia.br?utm_source=newsletter&utm_medium=email&utm_campaign=cursos-rodape)
- [Livros](https://livros.diar.ia.br?utm_source=newsletter&utm_medium=email&utm_campaign=livros-rodape)
- [Equipamentos](https://www.amazon.com.br/shop/vjpixel?utm_source=newsletter&utm_medium=email&utm_campaign=equipamentos-rodape)

Da diar.ia.br:
- [Edições anteriores](https://arquivo.diar.ia.br?utm_source=newsletter&utm_medium=email&utm_campaign=arquivo-rodape)
- [Jogar É IA?](https://eia.diar.ia.br/jogar?utm_source=newsletter&utm_medium=email&utm_campaign=jogar-rodape)

   `monthly-render.ts` reconhece o parágrafo curto terminado em `:`
   imediatamente antes de cada lista como o rótulo DAQUELA lista (consumido,
   não renderizado como corpo) — mesmo padrão do diário,
   `FIXED_BLOCKS.para_encerrar_curadorias` em stitch-newsletter.ts, os dois
   lados leem a mesma constante `CURADORIA_PILLS`. Uma lista SEM rótulo
   embutido cai no fallback genérico "Acesse nossas curadorias:" — não é o
   caso aqui, os dois rótulos acima já vêm no bloco. Antes do #4968, o guard
   contra label duplicado (#3181/#3183) descartava QUALQUER linha não-link
   antes de uma lista de pills — inclusive um rótulo legítimo (achado ao
   vivo, ciclo 2607-08: escrever "Acesse nossas curadorias:" à mão duplicava
   o texto porque o render já emitia o seu próprio). Agora o guard só
   descarta linhas que NÃO terminam em `:` — um rótulo bem formado nunca é
   removido.
3. O convite social (`SOCIAL_INVITE`) — texto FIXO, idêntico ao diário,
   nunca parafrasear, EXATAMENTE como abaixo, numa linha só (#4413, decisão
   do editor 260801 — substitui o "convite pra interagir em
   LinkedIn/Facebook/Instagram/Threads/X" livre que existia antes desta
   redação):

Siga a **diar.ia.br**: [YouTube](https://www.youtube.com/@diariabr?sub_confirmation=1) [Instagram](https://www.instagram.com/diar.ia.br) [LinkedIn](https://www.linkedin.com/company/diar.ia.br/) [TikTok](https://www.tiktok.com/@diar.ia.br) [Threads](https://www.threads.net/@diar.ia.br) [X](https://x.com/diariabr) [Facebook](https://www.facebook.com/diar.ia.br)
```

**Exemplo negativo (NÃO fazer) — #2794:**

```
DESTAQUE 1 | BRASIL          ← ERRADO: sem negrito, o render não reconhece
                                 como label de seção. O draft inteiro vira um
                                 parágrafo só, sem imagem, sem "O fio condutor".

**DESTAQUE 1 | BRASIL**      ← CORRETO
```

## Limites de caracteres por destaque

Contados do primeiro parágrafo de prosa até o fim do "O fio condutor:", **excluindo** a linha de cabeçalho (`DESTAQUE N | [TEMA]`) e a linha de título:

- **D1**: máximo **1.500 chars**
- **D2** e **D3**: máximo **1.200 chars** cada

## Regras de preenchimento

- **APRESENTAÇÃO (#2913): boilerplate fixo, NUNCA editorial.** Preâmbulo Clarice × diar.ia.br + CTA de prioridade + linha de descadastro — o texto é sempre o mesmo, mês a mês (só o merge tag `{{ unsubscribe }}` varia por envio). Emitir literalmente o texto do bloco acima, sem parafrasear. Links fixos: `[Clarice](https://clarice.ai/?via=diaria)` (2×), `[aqui](https://diar.ia.br/?utm_source=clarice)` (cadastro gratuito — `diar.ia.br` é o href canônico desde 260723, redirect no Cloudflare preserva a query string, #2613/#3971), `[descadastrar aqui]({{ unsubscribe }})`. `diar.ia.br` aparece em **texto plano** (não como link markdown) na primeira frase — o render aplica o wordmark da marca automaticamente (`applyBrandWordmark`); virar link markdown quebra o wordmark. **O wordmark não é clicável** (decisão do editor 260727): aparecia 4× por edição apontando pra raiz do site, não convertia, e somado ao "aqui" e ao botão dava 7 âncoras pro mesmo destino — densidade promocional no eixo que o CTA-01 apontou como gatilho de spam. Nome de marca no meio da prosa é reconhecimento, não call-to-action; quem converte é o "aqui" e o botão do encerramento. Gramática: "na Clarice" (não "em Clarice"). Faltou na edição 2606-07 (reinserida manualmente) — daí morar no template.
- **DIVULGAÇÃO entre D2 e D3 (#14703): box de produto nosso, escolhido por ciclo.** O produto (Conteúdo Autêntico, Manual de Bolso, cursos...) é um snippet em `data/snippets/` apontado por `platform.config.json` → `monthly_produto_box.snippet`; `scripts/monthly-produto-box.ts` (passo 2a-4) põe o texto do snippet no draft, no lugar de qualquer `**CADASTRO**` antigo, e mantém um `**DIVULGAÇÃO**` já presente (o editor pode tê-lo reescrito; `--force` troca pelo snippet). O header do snippet registra `expires: AAAA-MM-DD` (último dia do cupom/oferta, obrigatório quando há cupom), `cupom:` e `preco:`; cupom que vence antes do envio (`monthly_send_schedule`) aparece como aviso do lint no gate 4. `lint-monthly-draft.ts` reprova (exit 1) draft sem o box entre D2 e D3 ou com link sem destino. O canal dos apoiadores corta o box (`isApoiadoresExcludedBox`).
- **CLARICE — DIVULGAÇÃO (#11788): texto FIXO.** O NEWS65 substituiu o NEWS50 e o texto não cita total acumulado (decisão do editor, #17342) — emitir literalmente o bloco acima (título, 3 parágrafos, cupons NEWS25/NEWS65 e o CTA para `clarice.ai/precos-planos?via=diaria`), sem parafrasear. Mudar o texto é decisão do editor e se faz aqui E no passo 5 do `writer-monthly` (as duas cópias andam juntas, `test/monthly-clarice-divulgacao-fixa-11788.test.ts`). **CLARICE — TUTORIAL** é a única seção Clarice que muda a cada ciclo: fonte é o Doc "Laboratório Clarice" no Drive (id `1KiuwIGyUP3JDhxoCPxV_EgWINWc-osIsSZ_Y1ZCjIIY`, tutoriais numerados na ordem do Doc); o que já saiu fica em `data/monthly/clarice-tutorial-log.json`, fora do git (semeado com #1 em 2604-05, rotulado LABORATÓRIO CLARICE com o título "Editar, revisar e humanizar texto em português", #2 em 2605-06, #3 em 2606-07, #4 em 2607-08, #5 em 2608-09, "Simplificar", fora da lista, em 2609-10, e #6 em 2610-11). Desde o #11836 a Etapa 2 lê o Doc pelo conector Google Docs, `scripts/clarice-tutorial-next.ts --record` escolhe o primeiro tutorial ainda não usado (idempotente por ciclo) e o `writer-monthly` preenche a seção com ele; sem o tutorial (conector fora, Doc ou log inválido, log ausente, Doc esgotado), placeholder + aviso no gate 4.
- **Tema dos destaques**: cobertura específica do mês — Brasil, empresa (Anthropic, OpenAI, Google, DeepSeek), área (regulação, agentes, open source, benchmarks). **Brasil é sempre um dos 3** (regra editorial do `analyst-monthly`).
- **Título narrativo**: descreve o arco do tema, não um artigo isolado. Exemplos: "Brasil acelera regulação de IA em abril", "Anthropic dobra aposta em agentes", "Open source ganha terreno em modelos de raciocínio".
- **Conexão entre artigos**: cada destaque tem N artigos de suporte (de edições diferentes do mês). O texto narra o tema como sequência — use no máximo 2–3 referências temporais por destaque ("no início do mês", "meados de abril", "no final do mês"). Não abra cada frase com "Em X de [mês]". Agrupe eventos por tema, não por cronologia.
- **Links ancorados nos destaques**: cada evento ou dado referenciado usa a sintaxe `[texto âncora](url)` — ex: `o [modelo identificou 27 mil falhas](https://...)`. O fio condutor não recebe links. No Use Melhor e no Radar, o título é a âncora: `[Título](url)`. Os limites de chars (D1: 1.500, D2/D3: 1.200) excluem URLs da contagem.
- **Sem bloco "Para aprofundar"**: não listar URLs ao final de cada destaque.
- **Use Melhor**: 3 tutoriais mais clicados do bucket `use_melhor` das edições diárias do mês (#1902). Vem pronto de `## Use Melhor` em `prioritized.md` (selecionado por `monthly-click-sections.ts`). Formato: `Título URL` + descrição de 1–2 frases abaixo. **A linha de CTA que abre a seção é boilerplate fixo** (como a APRESENTAÇÃO): emitir literalmente o texto do bloco acima, sem parafrasear e sem alterar a URL — é a seção mais clicada da peça, e a linha existe pra testar se essa posição converte melhor que o "aqui" da APRESENTAÇÃO e o CTA do encerramento. Ela vem LOGO APÓS o rótulo, antes do 1º tutorial: os links do Use Melhor tiram o leitor do e-mail, então um CTA depois do último item fica atrás da porta de saída. O render reconhece o CTA de seção nas duas pontas (parágrafo que contém link mas não começa com um, na 1ª ou na última posição) e o marca com a posição da seção no `utm_campaign` — mover a linha de lugar não exige mudança de código. Não escrever `diar.ia.br` nessa linha: o `applyBrandWordmark` transformaria em link e a linha passaria a ter 2 âncoras (densidade promocional é o gatilho de spam identificado no CTA-01 — ver `docs/experiments/cta-ab-mensal-2606-07.md`). Âncora curta na própria ação (`cadastre-se gratuitamente`), sem seta, sem emoji e sem wordmark em negrito — o registro do braço A, que venceu; o que reprovou no braço B foi o acúmulo de sinais promocionais (wordmark em negrito + seta) na âncora acima da dobra, não o comprimento dela.

- **UTM: o render injeta, o template quase nunca escreve.** `withClariceUtm` (#2975) sobrescreve `utm_source`/`utm_medium`/`utm_campaign` a cada render e codifica a POSIÇÃO do link no `utm_campaign` (#4040) — `cta`, `pill`, `titulo`, `inline` e, desde este CTA, `use-melhor`. Não adicionar `utm_*` à mão nos links da APRESENTAÇÃO nem do PARA ENCERRAR: eles são pinados por invariante (#3971/#2913) e o teste quebra. Exceção (#9589): botão CTA (`→ [texto](url)`) que já traz `utm_campaign` explícito — caso da caixa DIVULGAÇÃO da imersão (`utm_campaign=agente-ia`, removida do template em 16/10/2026, #8895) — mantém essa campanha; `utm_source`/`utm_medium` continuam vindo do render. Pills e links inline/título seguem sempre reescritos.
- **Radar**: 7 links mais clicados do mês, fora dos já cobertos nos Destaques e no Use Melhor (#1901). Vem pronto de `## Radar` em `prioritized.md`. Formato: `Título URL` + descrição de 1–2 frases abaixo. (Ex-"Outras Notícias", 10 itens por relevância editorial.)
- **É IA?**: só o label + a linha-placeholder, sem texto (#11790, decisão do editor 02/11/2026). A edição é escolhida pelo orchestrator (`select-eia-edition.ts`: poll mais próximo de 50% de acerto) e o render monta o card com a legenda do `01-eia.md`; o writer não seleciona nem comenta.
- **Boxes de divulgação mid-body (colados manualmente entre destaques, isolados por `---` — não auto-inseridos pelo pipeline, decisão do editor 260716):** (a) **recomendação da edição DIÁRIA pra base da Clarice** — **substituída pelo box fixo `**CADASTRO**` (#12040), que por sua vez saiu do slot entre D2 e D3 para o box de produto (#14703): o convite à diária fica no APRESENTAÇÃO e no PARA ENCERRAR, e este snippet não volta ao meio do e-mail.** Fonte original `data/snippets/diaria-recomendacao-clarice.md`. Audiência = base INATIVA da Clarice que JÁ recebe esta mensal; o box recomenda a diária como upgrade de frequência (cadastro no site), NÃO re-anuncia a parceria (que é a própria mensal) nem presume uso ativo da ferramenta Clarice. CTA "Assinar a edição diária" com `utm_source=clarice`; (b) **box livro** — label de seção `**LIVRO**`, que vira o kicker de CATEGORIA "Livro do mês", seguido de uma **linha de título** (`Recomendação de leitura`), do título do livro em negrito-com-link e de 2 parágrafos impessoais (autor / livro). Instâncias de referência no formato atual: `data/snippets/monge-iogue-faquir-clarice.md` e `historia-ia-para-quem-tem-pressa-clarice.md`. (260727 reverteu o #3581: kicker e título voltaram a existir juntos porque passaram a dizer coisas diferentes — categoria vs. natureza do box. `data/snippets/recomendacao-leitura-mensal.md` ainda está no formato antigo, sem a linha de título; o render tolera e renderiza sem título interno, mas prefira os do formato atual. Label longo `LIVRO DO MÊS` segue aceito na detecção.) **Não** usar o `livros-divulgacao.md` genérico do diário (kicker "Livros" + imagem promo) nem o `recomendacao-leitura.md` (1ª pessoa, exclusivo do diário). Substituem os boxes improvisados "Um recado rápido da equipe da Clarice" e "LIVROS/Curadoria de livros" da edição 2606-07.

## Diferenças vs template diário (`newsletter.md`)

- 1 **subject line** só, no formato `diar.ia.br | {ângulo}`, sem mês nem ano e sem teste A/B/C de assunto (#14709, #14710; antes eram 3 opções `diar.ia.br | {Mês} {Ano} — ...`).
- Sem "Por que isso importa:" → vira "O fio condutor:" (síntese do tema, não justificativa de pauta).
- **Sem bloco "Para aprofundar"** (diferente de versões anteriores do template).
- Use Melhor e Radar têm **descrição** após título+URL (igual ao diário, diferente de versões anteriores).
- Sem LANÇAMENTOS / PESQUISAS — toda categoria vira tema ou Radar.
- É IA? reaproveita o card de uma edição do mês, sem texto do writer (#11790).
- Limites de caracteres por destaque (D1: 1.500, D2/D3: 1.200).

## Não fazer (no output gerado)

> Nota: as seções de instrução acima (fora do bloco de código) usam markdown (`**`, listas `-`) como formato de documento — isso não é output gerado. As regras abaixo se aplicam ao texto do draft em `out_path`.

- Não usar markdown (`**`, `#`, `-`, `_`, `>` etc.) no **corpo** da newsletter (parágrafos, título, "O fio condutor:", itens de Use Melhor/Radar). **Exceção obrigatória (#2794): os labels de seção em si (`**ASSUNTO**`, `**DESTAQUE 1 | TEMA**`, `**INTRO**` etc.) SEMPRE levam `**` — não são "corpo", são o delimitador estrutural que o render usa pra fatiar o draft.** Confundir essa regra e tirar o `**` dos labels foi a causa raiz do ciclo 2606-07 (draft inteiro virou 1 parágrafo, zero imagens).
- Não incluir texto fora do template.
- Não adicionar emojis.
- Não mencionar "diar.ia.br" dentro do corpo dos destaques.
- Não inventar conexões — só conectar artigos que de fato cobrem o mesmo tema.
- Não repetir destaques entre temas. Cada artigo de suporte aparece em no máximo um destaque (os que sobram concorrem ao Radar por cliques).
- Não listar "Para aprofundar" com URLs ao final dos destaques.
