# Regras Editoriais Absolutas — diar.ia.br

A **diar.ia.br** é uma newsletter diária brasileira de IA ("5 minutos diários pra se manter atualizado e usar melhor as IAs"), publicada em português, voltada a profissionais de **tecnologia, finanças e consultoria no Brasil**.

Estas regras se aplicam a toda edição. Nunca quebrar, em nenhuma circunstância.

---

## 1. Links

- **Paywall por seção (#12537, decisão do editor 02/12/2026).** USE MELHOR (inclusive paywall com cota de artigos grátis) e RADAR nunca aceitam link pago; LANÇAMENTOS sem mudança (só link oficial, #160) e VÍDEOS também sem paywall. DESTAQUE aceita link pago com as 3 condições: (1) **lido inteiro**: o prefetch do fact-check baixou o texto completo da mesma URL (`completeness: "full"`) e o fact-check atual confirmou todos os fatos do destaque contra ela (`SUSTAINED` com `source_url` = a URL paga); prévia de paywall nunca vale; (2) **melhor fonte**: é a original/furo; fonte oficial (#10162) ou cobertura gratuita acessível da mesma história vencem; (3) **link marcado**: a linha simples `Link pago.` logo depois do(s) título(s), antes do 1º parágrafo, sem markdown e sem seta (o e-mail mostra o aviso em texto pequeno sob a manchete). Paywalls comuns: Fortune, Bloomberg, Financial Times, Wall Street Journal, NYT, The Information, Business Insider; o verificador do Stage 1 também detecta paywall por marcador na página. Mecânica: o Stage 1 mantém o artigo pago só como candidato a destaque (`highlight_only`) e o tira do pool; o stitch do Stage 2 garante a linha `Link pago.`; o invariante `paywall-destaque-conditions` do Stage 4 (error) cobra as 3 condições e acusa link pago em qualquer outra seção. Validação de domínio: `npx tsx scripts/validate-domains.ts <md>` (paywall fora de destaque ou sem marcação/texto completo, e agregador).
- **Sem agregadores.** Nunca usar links de agregadores: `crescendo.ai`, `techstartups.com`, `perplexity.ai/search`, `news.google.com`, `flipboard.com`. Sempre usar URLs diretas de artigos originais.
- **Sem repetição.** Antes de incluir qualquer link, verificar `data/past-editions.md` — **link** repetido dos últimos ~30 dias reprova (#9955, decisão do editor 09/10/2026; antes 3 edições); **tema** já coberto nas últimas edições também não entra. **Exceção: entrevista, guia ou tutorial sobre um lançamento já publicado é conteúdo NOVO, não repetição (#8867, decisão do editor 27/09/2026).** Cobrir o mesmo produto/anúncio de novo não é o mesmo critério de "mesma história" — o fato (o anúncio) já saiu, mas a peça derivada (entrevista com quem lançou, guia de uso, tutorial, análise) agrega algo que o leitor ainda não viu. Foi aplicado no tie-breaker Jev da zona cinzenta do dedup (`DEDUP_GRAYZONE_8417` em `scripts/lib/jev-questions.ts`, #8867) até a aposentadoria dele no #9551. **Exceção 2: "upgrade" a destaque (#12193, decisão do editor 04/11/2026).** Link que saiu só em seção NÃO-destaque (RADAR, USE MELHOR, LANÇAMENTOS, VÍDEOS) dentro da janela pode voltar como **destaque**; link que já foi destaque segue barrado, e o link repetido nunca volta para uma seção normal (ou vira destaque, ou sai). O dedup só libera quando a pasta local de cada edição em que o link saiu prova que ele não foi destaque; sem essa prova, bloqueia como antes. Mecanismo: `scripts/lib/destaque-upgrade.ts`. **Sem editor, o upgrade não acontece (#16602):** a cota de exploração não promove link já publicado, e o `apply-gate-edits` troca o destaque repetido que o editor não escolheu nem pediu pelo inbox. **O upgrade vale para fato novo, nunca para repetir a mesma notícia (#13883, caso 261124: o D2 era o mesmo link do RADAR de 261123, sem novidade, e nada avisou o editor).** O dedup grava a edição e a seção de origem no item; o gate 1 mostra 🔁 com elas; o `writer-destaque` é avisado de que o leitor já viu o link e abre pelo que mudou; e o invariante `destaque-repeated-past-edition` leva ao gate 4 todo destaque repetido, com edição e seção de origem (⚠️ quando é o upgrade liberado pelo dedup, com o número de fontes do cluster posteriores à edição anterior; 🚨 quando a repetição não passou pelo upgrade). Warning-only: a troca é do editor. **Link que o editor pede como destaque no inbox ("esse deve ser o d1") e fica de fora por qualquer regra** gera aviso no gate 4 com o motivo (invariante `editor-destaque-request`).
- **No máximo 2 URLs do mesmo domínio por edição (#5735).** Contagem sobre a edição INTEIRA (destaques D1/D2/D3 + RADAR + USE MELHOR + LANÇAMENTOS + vídeo somados, não por seção) — 2 links de `theverge.com` nos destaques já esgotam a cota, e nenhum item do pool pode linkar pro Verge naquela edição. Agrupamento por domínio registrável (eTLD+1): `blog.openai.com` e `openai.com` contam como o mesmo domínio. Sem allowlist de exceção pra plataformas (github.com, youtube.com, substack.com) — se virar problema real na prática, tratar em issue nova em vez de antecipar. Enforcement HARD (exit ≠0, não warning). Diversidade de fonte é qualidade editorial: várias URLs do mesmo veículo numa edição lê como agregador de um site só, não como curadoria. Validação: `npx tsx scripts/validate-domain-diversity.ts <md>` (helper de agrupamento em `scripts/lib/registrable-domain.ts`). Fora de escopo: digest mensal (`/diaria-mensal`) e concentração de domínio *entre* edições consecutivas.
- **URL limpa.** Nas seções LANÇAMENTOS / RADAR, usar apenas a URL — sem título, sem texto adicional antes/depois.
- **Lançamentos só com link oficial (#160).** Cada item da seção LANÇAMENTOS deve linkar para o domínio oficial da empresa que está lançando o produto/atualização (lista em `scripts/categorize.ts > LANCAMENTO_DOMAINS`/`LANCAMENTO_PATTERNS`). Cobertura de imprensa, blogs pessoais, agregadores e análise de terceiros vão para NOTÍCIAS, mesmo quando o tema é o lançamento. Se não houver link oficial disponível na janela de pesquisa, **o item não entra em LANÇAMENTOS** (a seção pode ficar vazia — preferível a fingir que análise de terceiro é lançamento). Validação: `npx tsx scripts/validate-lancamentos.ts <md>` (exit ≠0 se houver URL não-oficial).
- **Item de LANÇAMENTOS diz de quem é o lançamento (#12595).** Quando o título não traz a empresa nem o produto (título genérico de changelog), a descrição cita o fabricante: `**[Voice Chat with Agents](https://cursor.com/changelog/voice-chat)**` sai com "O Cursor passou a permitir conversar com seus agentes por voz...", nunca só "Converse com seus agentes por chamada de voz..." (edição 261109). Produto cujo nome já identifica a empresa (Gemini, ChatGPT, Claude) basta. O domínio da URL indica o fabricante. Guard warning-only no Stage 4: invariante `lancamento-sem-fabricante` (`scripts/lib/lancamento-maker.ts`).
- **Domínio oficial é necessário, não suficiente (#11119).** LANÇAMENTOS é produto, ferramenta, modelo ou feature nova que o leitor pode usar. Post oficial que divulga incidente ou vulnerabilidade de segurança ("Patch the Planet: … agents uncover critical vulnerabilities", openai.com, 261022) é notícia → RADAR. Post oficial que ensina a usar um recurso existente ("How to shape your slides and videos with Gemini Notebook", 261020) é USE MELHOR. Duas releases do mesmo repositório GitHub na mesma edição: só a mais nova entra (261026, `collapseRepeatedGithubReleases` em `scripts/categorize.ts`).
- **Fonte oficial sempre vence a cobertura (#10162, decisão do editor 14/10/2026).** Em qualquer seção (destaques, USE MELHOR, RADAR, etc.), quando existir página oficial/primária da MESMA história, o link é o oficial — cobertura de imprensa só fica quando não há oficial verificado. Nunca presumir que existe: oficial = domínio/path da whitelist `scripts/lib/official-domains.ts` (via `isOfficialLancamentoUrl`) e acessível. Aplicação: (1) dedup intra-bucket mantém o oficial antes de qualquer critério de summary (`dedupSecondaryIntraBucket`); (2) destaques: sugestão no gate (`review-highlight-official-swap.ts`) e busca ativa (§1u-sexies); (3) pool — RADAR `launch_candidate` e USE MELHOR (empresa citada no título, URL fora do domínio oficial): busca ativa no mesmo §1u-sexies, até 6 buscas por edição (`--pool-max`), nunca trocando submissão do editor nem levando um domínio acima de 2 URLs (o §1m-ter, delegado ao orchestrator desde #5415, não rodava). Não relaxa nenhum invariante: LANÇAMENTOS segue só-oficial (#160), máx. 2 URLs por domínio (#5735), sem repetição e com a regra de paywall por seção; o oficial trocado passa pelos mesmos checks.
- **Dentro da janela de publicação.** Apenas artigos publicados dentro da janela corrida anterior à data da edição: **4 dias, em qualquer dia da semana** (#16603; na segunda e na terça a janela cobre o fim de semana).
- **arXiv canônico.** Para papers, usar `arxiv.org/abs/XXXX.XXXXX` (nunca PDF direto).
- **URLs canônicas.** Remover tracking params (`utm_*`, `ref`, etc.) e normalizar trailing slashes.
- **Toda edição linka `arquivo.diar.ia.br` de duas formas combinadas, sem exceção (#5722, decisão do editor 19-20/08/2026).** Promover o acervo como superfície canônica de crawler (#5692/#5722) exige um caminho de entrada constante — resolvido A+B, nunca só um dos dois (A cobre alcance, B cobre relevância):
  - **(A) Rodapé fixo, incondicional.** A pill `[Edições anteriores]` no grupo "Da diar.ia.br:" de PARA ENCERRAR — bloco `CURADORIA_PILLS`, `scripts/lib/shared/encerramento-snippet.ts` — está presente em TODA edição, diária e mensal, sem flag/config que desative. Não depende de nenhum match temático; é o mesmo link em toda edição, sempre no mesmo lugar.
  - **(B) Box contextual, condicional a gancho temático real.** O grupo "Mais sobre {tema}" (1 hub + até 2 edições passadas do mesmo hub) é injetado no fim do corpo quando as manchetes do dia casam **exatamente 1** hub temático — `scripts/lib/related-editions.ts` (`selectRelatedEditions`/`renderRelatedEditionsMarkdown`, #5122/#5181), com exclusão mútua e dedup contra o bloco irmão "Saiba mais:" (`scripts/lib/hub-match.ts`, #4907, que injeta o mesmo tipo de link dentro do corpo do destaque quando o match é único edição-wide). 0 ou 2+ hubs casados → nenhum link (ambíguo, sem escolha implícita por ordem). **Ambos A e B já estavam implementados e testados antes da decisão do #5722** (`test/encerramento-social-apoio-3219.test.ts`, `test/hub-match.test.ts`, `test/related-editions-5122.test.ts`) — a decisão do editor confirmou reter os dois mecanismos como a resposta ao item 3 da issue, sem exigir código novo.

## 2. Prompt da imagem de capa

- Estilo **Van Gogh impasto**, alto contraste, proporção **2:1**.
- **NUNCA** incluir resolução em pixels (ex: "1600x900px", "1920x1080px"). Proibido.
- **Não** mencionar "Noite Estrelada" ou obras reconhecíveis de Van Gogh — **nem em instrução negativa** (ex: "sem espirais estilo Noite Estrelada"): nomear a obra pra dizer "evite" tende a ancorar o modelo nela mesmo assim (#4201). Evitar céu noturno estrelado com pinceladas giratórias — produz clone de Noite Estrelada. Preferir linguagem **positiva** (descrever o estilo desejado — impasto denso, paleta quente, pinceladas grossas) em vez de negativa (listar o que evitar). `scripts/lint-image-prompt.ts` bloqueia o nome da obra e o motivo de "espiral"/"redemoinho" perto de céu/estrelas/amarelo — mas o objetivo é escrever o prompt já limpo, não depender do lint pra pegar.
- Descrição em português, concreta, com elementos visuais claros.
- **Composição para os dois formatos (#2657, #12309, #12394).** O mesmo prompt gera, em chamadas separadas, a imagem 2:1 (1600×800, newsletter) e a 4:5 nativa (1080×1350, card de feed). O 2:1 também é o último fallback do card 4:5 (`gen-social-card-4x5.ts` reenquadra o 2:1 quando falta o nativo), e esse reenquadramento guarda só a faixa central da largura. **Quando houver múltiplos sujeitos principais, todos devem ser agrupados no terço central da composição**, nunca espalhados pelas bordas laterais: a cena precisa caber na largura estreita do 4:5 e sobreviver ao fallback. Contra-exemplo do bug 260629: 3 esferas (Sol/Terra/Lua) distribuídas ao longo de toda a largura — o recorte central capturou só a do meio. Evitar cenas verticais (foguete decolando, prédio alto) que perdem sentido no 2:1. Esta instrução também está fixada como guard determinístico no sufixo de estilo por formato (`styleSuffixFor`, `scripts/image-generate.ts`).
- **Headroom vertical para figuras em pé (#3633).** Figuras antropomórficas/robóticas em pé tendem a ser desenhadas grandes/próximas demais verticalmente, cortando a cabeça no topo do frame 2:1, o mais baixo dos dois formatos. Contra-exemplo do bug 260717: figura robótica angulosa com a cabeça cortada em 3 gerações consecutivas do mesmo prompt. Ao descrever cena com personagem em pé, preferir enquadramento de "plano geral" (wide shot) com folga generosa acima da cabeça — nunca corpo cortado no topo. Guard determinístico equivalente ao horizontal, também fixado no STYLE_SUFFIX.
- **Sem texto visível (#373).** Todo prompt deve terminar com: `Sem texto, letras, palavras, letreiros, placas ou legendas visíveis na imagem.` Não descrever elementos que implicitamente contenham texto (cartazes, painéis digitais com conteúdo, telas com texto legível). Alternativas: painel luminoso abstrato, cartazes coloridos sem texto, tela iluminada com cursor piscante.
- **Evitar "fundo/formas dissolvidas em pinceladas" — preferir fundo liso ou plano (#8989).** Achado ao vivo (edição 260929, D2): a frase "formas arquitetônicas dissolvidas em pinceladas largas" passou pelo `lint-image-prompt.ts` sem gatilho (nenhuma menção a "espiral"/"redemoinho"/céu/Noite Estrelada), mas o modelo gerou um céu com espiral proibida mesmo assim — linguagem de "dissolver"/"desfazer" um fundo em pinceladas largas parece induzir o modelo pro padrão giratório de Van Gogh mesmo sem pedir isso explicitamente. Ao descrever o fundo/cenário de uma cena, preferir um fundo **liso, plano ou com textura impasto contida** (parede, superfície, campo de cor sólida com pinceladas visíveis mas SEM padrão giratório) em vez de "dissolvido em pinceladas [largas/soltas/livres]". O sujeito/elemento central da cena continua podendo ter textura impasto densa — a instrução vale para o FUNDO, onde o modelo tem mais liberdade compositiva e é onde o redemoinho apareceu. Não é bloqueio mecânico (o lint de prompt não consegue prever o resultado da geração) — é orientação de prompt; o guard do lado da SAÍDA (a imagem gerada) é o `image-crop-reviewer` (Caso C, #8989).

## 3. Destaques

- **2 ou 3 destaques por edição, nunca 4** (#3369). 3 é o padrão; 2 é o único edge case legítimo (editor demove D3 para o Radar, #2316/#2343). Promover um item do pool (RADAR/USE MELHOR/etc.) a destaque **substitui** um D1/D2/D3 existente — nunca adiciona um D4 (perguntar ao editor qual substituir quando não for óbvio). Enforcement: `scripts/extract-destaques.ts` rejeita qualquer contagem fora do intervalo 2–3.
- **Sempre ≥1 destaque de impacto NEGATIVO da IA (#3916, #3918).** Entre os 2-3 destaques, pelo menos 1 mostra risco/dano/custo real: desinformação/deepfake, golpe, viés/discriminação, impacto no trabalho, privacidade/vigilância, custo ambiental, falha com consequência real, dependência/saúde mental, litígio/regulação punitiva, falha de segurança de modelo. Racional: equilíbrio e credibilidade — a diar.ia.br não é cheerleading de IA. **Critério objetivo (conta vs não conta):** o artigo documenta dano/risco real a pessoas/sociedade, não é ressalva num anúncio de produto nem falha técnica sem consequência prática. Conta: "empresa X demite citando IA" (dano real). Não conta: "modelo Y erra em benchmark" (performance técnica, sem dano). Mecanismo: campo `negative_impact: true` atribuído no scoring (`scorer-chunk`/`scorer`); `scorer-select` promove o melhor candidato tagueado do pool se nenhum finalista tiver a tag. Sem candidato digno no pool: aviso não-bloqueante no gate da Etapa 4 — decisão final é do editor, nunca hard-block. **Limites da promoção (#10795):** checagem de deepfake pode entrar por mérito, mas não é promovido ao top-3 nem sobe para D1 como "dano já ocorrido"; negativo promovido mais de 15 pontos abaixo do 3º do top-3 entra como D3.
- **No máximo 13 conteúdos por edição (#9785, decisão do editor 261007).** Conta destaques + USE MELHOR + LANÇAMENTOS + RADAR + VÍDEOS (boxes, É IA?, erro intencional, sorteio e rodapé não contam). Teto GLOBAL por score, **sem cota por seção**: destaques nunca saem; as seções secundárias disputam as vagas restantes só pelo score (empate: LANÇAMENTOS > USE MELHOR > VÍDEO > RADAR), então uma seção pode sair curta ou vazia. Item pinado pelo editor (submissão por e-mail, item incluído no gate) nunca é cortado. O corte é cedo, no `apply-stage2-caps.ts` (início da Etapa 2, antes de escrita/fact-check/imagens); o invariante `max-content-items` (Etapa 4, warning) acusa o que passar disso antes do gate.
- **Mais dois limites da promoção de negativo (#10795, decisão do editor no briefing 261023), complementando o bullet de ≥1 negativo acima:** processo/acusação (ação judicial, denúncia, acusação) não é dano já ocorrido; e entidade+tema que já foi destaque nos últimos 14 dias não é promovido (só a empresa não basta). Os dois podem estar no top-3 por mérito, mas não entram por promoção nem sobem para D1 como incidente. A regra de ≥1 negativo (#3916) continua, entre os candidatos elegíveis; sem candidato elegível, o gate avisa. Enforcement determinístico: `scripts/lib/negative-promotion-eligibility.ts` (Stage 1, `demote-same-fact-highlights.ts`).
- Título: **dois limites, cada um com a sua razão (#11254, decisão do editor 261027d)** — o antigo teto fixo de 52 caracteres não tinha justificativa e saiu:
  - **Card 4x5:** todo título de destaque cabe no card `04-d{N}-4x5.jpg` em **até 3 linhas a 62px**. Não é contagem de caracteres (depende da quebra; na edição 261027 um título de 72 caracteres coube e um de 80 não). Mesmo critério do gerador do card (`dailyCardTitleFits` em `scripts/gen-social-card-4x5.ts`), que aborta se não couber. Validação: `npx tsx scripts/lint-newsletter-md.ts --check title-card-4x5 --md <md>`.
  - **Assunto do e-mail:** o título do **D1** vira o assunto do e-mail; **máximo 70 caracteres** (incluindo espaços), para não truncar na caixa de entrada (faixa ~60-70). D2/D3 não contam. Validação: `npx tsx scripts/lint-newsletter-md.ts --check title-email-subject --md <md>`.
  - `--check title-length` roda os dois. Bloqueiam na saída do writer (invariante do Stage 2) e ficam **fora do gate 4**: no gate o editor pode alongar o título, e os dois aparecem só como aviso no painel do Studio. O writer segue mirando ~52 caracteres como margem, não como limite.
- Sempre propor **3 opções de título** por destaque (todas dentro dos dois limites acima).
- **Padrão de títulos: clickbait elegante (#6008, decisão do editor 260824).** Títulos escritos pra maximizar abertura/clique mantendo a linha editorial — sem mentira, sem inflar fato, sem vulgaridade. Táticas permitidas: (1) **tensão/drama factual** — verbos e framing de conflito ("trai", "engole", "quebra") quando o fato sustenta, sem inflar magnitude; (2) **pergunta provocativa** — título em forma de pergunta que o leitor quer respondida; (3) **referência direta ao leitor** — segunda pessoa / impacto pessoal. **Explicitamente proibido:** curiosity gap (reter informação pra forçar clique — "o detalhe que a OpenAI escondeu"): o título entrega a informação, o hook vem do framing, não da omissão. Também proibida a faixa vulgar: "você não vai acreditar", "chocante", exclamação, CAPS LOCK, reticências de suspense no fim, listicle vazio ("5 coisas que...") — flagrados pelo lint warning-only `title-clickbait-vulgar` no gate da Etapa 4. Vale pra títulos de destaque (diário), subject lines/títulos narrativos (mensal) e hooks de abertura social. O critério "ação concreta vs estimativa/cifra macro" (#5809) deixa de ser primário e vira **desempate** entre opções de tom equivalente.
- **Consequência e fato mais forte, não o processo (#16643, linha aprovada pelo editor na 261224).** Dentro do clickbait elegante:
  1. **Diz a consequência, não o processo:** o que está em jogo, nunca a descrição do experimento, do teste ou do anúncio.
  2. **Traz o dado ou o fato mais forte da matéria**, no lugar de metáfora.
  3. **Fala com o leitor sobre algo que ele fez e um lugar que ele conhece** ("Contou ao Muse?", "Instagram" em vez de "Meta"), quando a matéria permite.
  4. **Frase curta e direta, com verbo forte** (os aprovados têm de 44 a 53 caracteres; os limites acima não mudam).
  5. **Fiel à fonte:** "pode" e "poderia" ficam quando a fonte é condicional.

  | Antes | Título aprovado |
  |---|---|
  | Teste burla a vigilância da Anthropic sobre agentes | Agentes da Anthropic poderiam sabotá-la sem ser pegos |
  | Suas conversas com o Muse vão virar anúncio da Meta? | Contou ao Muse? Pode virar anúncio no Instagram |
  | Na Anthropic, pesquisador já é gerente de agentes | IA já conduz metade da pesquisa da Anthropic |

  **Nas 3 opções:** ao menos 2 dizem a consequência ou o fato mais forte, e as 3 são sustentadas pela fonte (opção forte que exagera é descartada por fidelidade e sobra a morna).
- **Evitar "IA"/"inteligência artificial"/"AI" no título sempre que a frase continuar clara sem o termo (#4825).** É preferência: "IA" passa quando é o sujeito do fato e não há modelo, produto ou empresa que a substitua ("IA já conduz metade da pesquisa da Anthropic", #16643), sem contrariar o #12106 abaixo. Prefira nomear o agente concreto (empresa, modelo, produto) em vez da categoria — ver Seção 5 (Linguagem) pra regra completa, exceções legítimas e o lint warning-only que sinaliza ocorrências no gate da Etapa 4.
- **Quem age é o humano; a IA é o instrumento (#12106).** Quando a fonte descreve pessoas ou organizações usando IA (golpe, fraude, crime, uso indevido), o sujeito do título é esse ator, e a IA entra como ferramenta. Caso que motivou (edição 261104, golpe da selfie): "IA usa seu rosto..." estava errado, porque quem usa são os criminosos; o título final foi "Golpe da selfie: criminosos usam IA para copiar seu rosto". Vale também para o "sujeito de ação concreta" do #5809: o sujeito concreto é quem de fato age segundo a fonte (criminosos, banco, governo, empresa), nunca a IA por atalho. Backstop warning-only no gate da Etapa 4: invariante `title-ia-as-agent` (`npx tsx scripts/lint-newsletter-md.ts --check title-ia-as-agent --md <md>`), que flagra título com "IA" + verbo no começo quando o corpo cita criminosos, golpistas, fraudadores ou golpe.
- **Título que funciona cortado e com o termo que o leitor busca (#12062, regras da pesquisa de títulos do YouTube, edição 261104).** O editor pediu que estas regras sejam a base dos títulos de destaque (e-mail, site, redes e YouTube):
  - **Palavra-chave no começo.** O termo principal do fato (o golpe, o produto, a empresa) entra nos primeiros ~40 caracteres, e o título faz sentido mesmo cortado em ~45 (corte de celular na caixa de entrada e no YouTube). Exigido em **ao menos 1 das 3 opções**; as outras podem abrir com pergunta ou segunda pessoa (#6008), desde que o termo apareça cedo.
  - **Termo que o público brasileiro já usa e pesquisa**, em vez de perífrase: o vocabulário de bancos e imprensa ("golpe da selfie", "biometria facial", "selfie com documento", "deepfake"). Generaliza a preferência por "deepfake" do #8391 e substitui o "não generalizar para outros termos" de lá: continua sem dicionário termo-canônico, a escolha é por caso, a partir do termo que a própria fonte e a imprensa brasileira usam. Preferência dentro dos limites acima, nunca obrigação; título que só caberia deformado fica sem o termo.
  - **No D1, o front-load vale para o título final, não só para 1 das 3 opções (#12464, decisão do editor 08/11/2026).** O título do D1 é o título do Short do YouTube (sem `#Shorts` desde #12463), e o feed de Shorts no celular mostra só os primeiros **~40 caracteres** (a #12462 trouxe a recomendação de mercado). A regra é **gancho e assunto nos primeiros ~40 caracteres, que se leem sozinhos**, e não teto: o D1 continua com até 70 (assunto do e-mail). No D1, as 3 opções seguem a regra, para que qualquer escolha do editor funcione cortada; o `title-picker` usa isso como critério de escolha do D1. Backstop warning-only no gate da Etapa 4: invariante `title-shorts-front-load` (`npx tsx scripts/lint-newsletter-md.ts --check title-shorts-front-load --md <md>`), que mostra a fatia visível do D1 e acusa quando ela termina em palavra de ligação ("Google lança modelo que") ou tem menos de 2 palavras. O número 40 é constante única (`SHORTS_FEED_VISIBLE_TITLE_CHARS`, `scripts/lib/lint-checks/title-shorts-front-load.ts`); se a medição no feed real do canal der outro valor, muda só ali.
  - **Comprimento, gancho e fidelidade já estão cobertos**: a faixa de 45-60 caracteres das fontes é coerente com o alvo de ~52 e o teto de 70 do D1 (#11254); gancho sem clickbait é o "clickbait elegante" (#6008); o título não promete mais que a fonte (#4000, #9383; se a matéria não diz que a biometria foi "quebrada", o título também não diz).
- **"Por que isso importa:"** sempre em **linha separada**, nunca continuando o parágrafo.
- O parágrafo de "Por que isso importa" vai **direto ao impacto** — nunca começa com "Para [audiência]," nem usa vocativo; falar do efeito sobre o leitor em terceira pessoa ("quem usa banco...") é o estilo B (#11073). Errado: "Para profissionais de tecnologia, o dado muda...". Certo: "O dado muda...". Validação: `npx tsx scripts/lint-newsletter-md.ts --check why-matters-format --md <md>`.
- **Tamanho de cada destaque (corpo + "Por que isso importa", sem título nem URL): D1, D2 e D3 entre 900 e 1000 caracteres, janela única (#12218, decisão do editor 04/11/2026, desfaz a #11321).** Os três destaques têm o mesmo tamanho; o D1 não tem janela maior. Regra dura (bloqueante). Como a janela é a mesma nas três posições, reordenar os destaques não muda o limite de nenhum deles. Validação: `npx tsx scripts/lint-newsletter-md.ts --check destaque-min-chars --md <md>` e `--check destaque-max-chars`.
- **O parágrafo de "Por que isso importa" tem SEMPRE entre 180 e 300 caracteres (#3993).** Contagem: caracteres totais do texto do parágrafo (após a label "Por que isso importa:"), incluindo espaços — EXCLUI a própria label e o bloco "Aprofunde:" (#3920), que vem depois e tem regra própria. Regra dura (bloqueante), não aviso. Validação: `npx tsx scripts/lint-newsletter-md.ts --check why-matters-length --md <md>`.
- **Foco do "Por que isso importa": impacto atual ou futuro na vida do leitor (estilo B, decisão do editor 261026, #11073; refina a decisão de 22/10/2026 de impacto na sociedade).** O parágrafo abre com o efeito sobre o leitor ou sobre o uso de IA/banco/trabalho dele, não com a descrição do achado ou do risco. Tem 2 a 3 frases, sem seta, sem markdown. Conselho prático (ex.: verificação em duas etapas) é opcional, em 1 frase curta. **Regra de previsão:** previsão que a fonte não faz é permitida, desde que sempre marcada com "tende a" ou "à medida que"; o fact-check a trata como inferência editorial, não como claim a sustentar na fonte. **Limite de frequência (#13766, decisão do editor 261121):** no máximo 1 marca de previsão por destaque, e só no "Por que isso importa", nunca no corpo. O editor removia a marca em 16 de 26 destaques que a traziam; uma 2ª previsão no mesmo destaque sai como afirmação do que a fonte sustenta ou é cortada, e o corpo fica só com o que a fonte diz. Aviso warn-only: `lint-newsletter-md.ts`, check `porque-importa-previsao-marca`. Nada de superlativo sem apoio, e a ressalva de verificação da fonte (ex.: "o METR não verificou") permanece. Exemplos aprovados: D1 "Poucos operadores, com modelos de IA comerciais, miraram mais de 400 instituições em poucos meses. O ataque em escala deixou de exigir uma equipe grande, e quem usa banco ou fintech na região tende a ver mais tentativas de invasão e de golpe."; D3 "À medida que empresas deixarem agentes mexer em código e dados reais, vão depender de monitores como esse para saber o que eles fazem. O relatório mostra que o da OpenAI tinha brechas, que a empresa diz ter corrigido e que o METR não verificou." Escopo: só D1/D2/D3 (não RADAR, USE MELHOR, social nem post curto). Aviso warn-only no lint completo (`lint-newsletter-md.ts`, check `porque-importa-reader-impact`): parágrafo sem nenhuma referência ao leitor ou à tendência. Base anterior, ainda válida: o parágrafo diz o que a notícia muda para as pessoas e para a vida em sociedade: serviços públicos, direitos, trabalho, saúde, segurança, dinheiro e informação do cidadão. Não gasta o parágrafo com recomendação técnica (versão de patch, configuração), concorrência entre empresas ou leitura de mercado. Notícia técnica ou corporativa traduz-se na consequência para pessoas (quem espera, quem perde, quem fica exposto). Só afirma impacto que a fonte sustenta (exceção: previsão marcada com "tende a" ou "à medida que", ver regra de previsão acima): sem impacto verificável na fonte, diz o que está em jogo sem inventar efeito e sem estender o que a fonte não diz. Análise que liga a notícia a uma consequência para as pessoas é bem-vinda; referência de tom aprovada pelo editor: "Quando um modelo de linguagem acelera a pesquisa de falhas, encolhe o prazo entre a divulgação e a exploração." Mantém as regras de formato e de 180-300 caracteres acima.
- Conteúdo: 4 parágrafos + 1 parágrafo de "Por que isso importa".

## 4. Categorias válidas (#1569)

- `noticia` ou `opiniao` → **DESTAQUE** ou **RADAR**
- `ferramenta` → **LANÇAMENTOS**
- `pesquisa` → **DESTAQUE** ou **RADAR** (papers entram em RADAR junto com notícias; seção PESQUISAS removida em #1569)

## 5. Linguagem

- **Evitar "IA"/"inteligência artificial"/"AI" sempre que possível — inclusive em títulos (#4825).** A newsletter é sobre IA — o contexto já está dado, e o termo raramente carrega informação nova. Prefira nomear o agente concreto: em vez de "a IA gerou X", escreva "o modelo gerou X"; em vez de "ferramentas de IA", escreva "ferramentas como X"; em vez de "Nova IA da Anthropic escreve código sozinha", escreva "Claude escreve código sozinha". **Exceções legítimas (não é proibição absoluta):** (1) a manchete é sobre a categoria em si, não sobre um produto específico (ex: "regulação de IA na UE"); (2) omitir o termo cria ambiguidade real sobre do que se fala; (3) o termo aparece em nome próprio, citação direta ou nome de produto (ex: "OpenAI", "Perplexity AI"); (4) no título, "IA" é o sujeito do fato e não há modelo, produto ou empresa que a substitua ("IA já conduz metade da pesquisa da Anthropic", #16643). Lint warning-only (`lint-newsletter-md.ts --check title-mentions-ia`) sinaliza ocorrências em títulos de destaque no gate da Etapa 4, sem bloquear — a decisão final é sempre do editor.

- **Nunca "agentivo/agentiva/agentivos/agentivas" — sempre "agêntico/agêntica/agênticos/agênticas" (#7260).** "Agentivo" é termo de linguística (papel temático do agente numa oração); o termo do domínio de IA, correspondente a *agentic*, é "agêntico". Decisão permanente do editor (03/09/2026), depois de a forma errada reincidir em 7 edições ao longo de 4 meses (260510, 260515, 260518, 260625, 260731, 260821, 260903) apesar da forma certa já ser dominante no corpo de texto publicado. **Sem exceção legítima** — diferente da regra de "IA"/"AI" acima, "agentivo" nunca é a palavra certa num texto sobre sistemas que agem sozinhos, então o lint (`lint-newsletter-md.ts --check banned-lexicon` / `lint-social-md.ts --check banned-lexicon`, tabela de substituições em `scripts/lib/lint-checks/banned-lexicon.ts`) é **GATE-BLOCKING** na Etapa 4, sobre `02-reviewed.md` e `03-social.md` (só texto publicado — campos de raciocínio interno de LLM em JSON, ex. `01-categorized.json`, ficam fora do escopo de propósito).

## 6. Formatação geral

- **Markdown limitado** (#590): permitido em **negrito** (`**...**`) apenas em: nomes de seção (`**LANÇAMENTOS**`, `**RADAR**`, `**DESTAQUE N | EMOJI CATEGORIA**`, `**É IA?**`), títulos de destaques (cada uma das 3 opções), e títulos de itens em LANÇAMENTOS/RADAR. **Proibido em corpo de parágrafo**, em URLs/descrições, e em `_italic_`/`# headers`/`- bullets`. Markdown link `[título](url)` continua permitido (#599) — não conta como formatação.
- Linha em branco entre elementos.
- Em LANÇAMENTOS/RADAR: título na 1ª linha, frase descritiva na 2ª, URL limpa na 3ª, linha em branco, próximo item.

---

## 7. Público-alvo e critérios de tração

Profissionais brasileiros de tecnologia, finanças e consultoria. Priorizar:

- **Alta tração** (dados históricos das últimas edições):
  - IA + impacto econômico direto e concreto
  - IA + geopolítica ou conflito
  - Grandes movimentos de mercado com consequências claras
  - Novos modelos e benchmarks
  - Regulação e governo

- **Evitar**:
  - Demissões genéricas (virou commodity)
  - Filosofia pura sem ancoragem concreta
  - Conteúdo técnico sem gancho prático

Audiência detalhada: ver `context/audience-profile.md` (gerado do Beehiiv MCP).

---

## 8. Métricas de referência

- ~300 assinantes base engajada: open rate médio ~20%.
- ~490 assinantes base completa: open rate médio ~13%.

---

## 9. Checklist pré-publicação

Antes de aprovar o texto final da edição, validar:

- [ ] Prompt de capa: sem resolução em pixels, estilo Van Gogh, 2:1, não menciona Noite Estrelada, múltiplos sujeitos agrupados no terço central (o mesmo prompt gera o 2:1 e o 4:5 nativo), figuras em pé com headroom vertical (cabeça não cortada no topo). Fundo liso/plano (ou impasto contido), nunca "dissolvido em pinceladas" (ver §2, "Evitar fundo/formas dissolvidas em pinceladas", #8989).
- [ ] Todos os links verificados contra paywall (status `accessible` do verifier); exceção só em DESTAQUE com as 3 condições e a linha `Link pago.` (#12537).
- [ ] Nenhum link repetido dos últimos ~30 dias — garantido pela dedup determinística (`dedup.ts`, `check-promoted-dedup.ts`, invariante do Stage 4) contra o `data/past-editions.md` completo; agente não lê esse arquivo (estoura o Read), usa o recorte `data/past-editions-recent.md` só pra voz/tema (#9978, #9992).
- [ ] Todos os links dentro da janela de datas da edição.
- [ ] "Por que isso importa:" em linha separada em cada destaque, sem "Para [audiência]," no início, com 180-300 caracteres (#3993).
- [ ] D1, D2 e D3 com 900-1000 caracteres cada (corpo + "Por que isso importa", janela única, #12218).
- [ ] Títulos dos destaques cabem no card 4x5 (3 linhas a 62px) e o do D1 tem ≤70 caracteres (assunto do e-mail, #11254).
- [ ] 3 opções de título propostas por destaque.
- [ ] URLs de LANÇAMENTOS/PESQUISAS/OUTRAS: apenas URL, sem texto adicional.
- [ ] Texto sem markdown em parágrafos (bold permitido apenas em seções/títulos per #590; sem bullets, sem headers).
- [ ] Máximo 3 destaques, distribuídos pelas categorias válidas.

## 10. Concurso "ache o erro" — regras do erro intencional (#2149)

Cada edição inclui 1 erro intencional para os leitores encontrarem. Duas regras invariáveis:

**Regra 1 — Verificável SEM sair do email.**
O leitor deve poder detectar o erro a partir do próprio email, sem clicar na fonte. Dois tipos aceitos:
- **Inconsistência interna** (✅): o erro contradiz outro trecho do mesmo email. Ex: título diz "US$ 2 bi", corpo diz "US$ 3 bilhões".
- **Conhecimento comum do público** (✅): qualquer leitor de IA sabe que está errado de cabeça. Ex: "Amodei, CEO da DeepMind" (é da Anthropic).

Proibido:
- **Precisa da fonte** (❌): erro só confirmável clicando no link. Ex: trocar data de viralização, mudar número de uma pesquisa. Caso real rejeitado (edição 260820): trocar "11 prompts" por "9 prompts" num item de USE MELHOR — só verificável abrindo o artigo linkado e contando, nunca lendo só o email.

**Regra 2 — Não gerar desinformação.**
O erro não pode ser fato ou estatística plausível-mas-falso que, se não for pego, o leitor passa a acreditar. Ex: trocar "30%" por "50%" num estudo; trocar dívida de US$ 570 bi por US$ 750 bi. Erros numéricos e de data "vazam" como desinformação real para quem não percebe. Preferir contradições internas autoevidentes ou trocas que o público corrige de cabeça. Casos reais rejeitados (edição 260820): trocar o ano de um evento real no box de divulgação ("SXSW 2027" → "SXSW 2026" — cria um dado factualmente errado sobre um evento real, mesmo lateral); trocar o nome de um coautor real de livro (planta uma crença falsa sobre autoria, não é uma inconsistência óbvia).

Categorias de frontmatter por risco:
- ✅ Seguras por design: `attribution`, `version_inconsistency`, `ortografico`, `factual_synthetic`
- ⚠️ Requerem revisão manual: `numeric`, `factual`, `data` — só válidos se forem inconsistência interna evidente (ex: título × corpo com valor diferente), não erro plausível que planta fato falso

Validator: `checkIntentionalErrorSafety(category)` em `scripts/lib/lint-checks/intentional-error.ts` — chamado por `lint-newsletter-md.ts --check intentional-error-flagged` (Stage 5, antes de criar draft no Beehiiv). Emite `warn` não-bloqueante para categorias ⚠️ com instrução de verificar contra as 2 regras.

**Regra 3 — Nunca sobre fato central de um DESTAQUE (#3808).** Independente da categoria de frontmatter, o erro **nunca** pode alterar o fato central de um DESTAQUE — o que o leitor levaria como "a notícia em si": funding, specs técnicas, dado de negócio, fato sobre a empresa coberta. Um leitor que não pegar o erro não pode sair acreditando em algo falso sobre o mundo real a partir do destaque principal da edição.

Preferências de forma (não-obrigatórias, mas defaults ao propor candidato):
- Preferir erro **cômico/leve** — trocadilho, erro ortográfico bobo, nome trocado de forma óbvia (ex: "Craude" em vez de "Claude"), detalhe de trivia/crédito secundário — em vez de inflação de magnitude sobre um fato real.
- Preferir plantar em menção **lateral/secundária** do texto (ex: uma referência de passagem, não a frase que carrega a informação principal do destaque).
- **Padrão de maior taxa de aceite (#5742): erro ortográfico bobo em nome de entidade MUITO conhecida do público da newsletter** (empresa de IA, produto, fundador), mencionado dentro do próprio corpo da edição — nunca uma obra/evento externo que o leitor precisaria saber de cor. Atende às duas regras invariáveis ao mesmo tempo: o leitor reconhece a marca de cor (verificável sem sair do email) e o "erro" nunca vira crença falsa, porque é obviamente digitação, não um dado (zero risco de desinformação). Exemplos aceitos: "Hugging Race" em vez de "Hugging Face"; "Anthropik" em vez de "Anthropic" (260820); "Craude" em vez de "Claude" (260721, ver caso real abaixo).

Caso real (edição 260721): o editor rejeitou 2 rodadas de propostas (erros numéricos sutis nos destaques, depois inflações de ordem de grandeza) antes de escolher "chamar Claude de Craude" — erro ortográfico sem conteúdo informacional, plantado numa menção lateral.

Caso real (edição 260820, #5742): o editor rejeitou 3 propostas na mesma revisão — numérico verificável só pela fonte (Regra 1), ano de evento real (Regra 2), nome de coautor de livro (Regra 2) — antes de aplicar o padrão de erro ortográfico bobo em nome de entidade conhecida ("Anthropik"). As duas regras já eram invariáveis; o que mudou foi reforçar, com exemplos concretos, que erro numérico/data/nome-próprio-externo falha quase sempre uma das duas, enquanto erro ortográfico em marca conhecida do próprio corpo do texto passa nas duas de saída.

Quem propõe candidatos de erro intencional (orchestrator, no chat com o editor) deve aplicar este filtro por padrão — ver `.claude/agents/orchestrator-stage-2.md` §"Filtro de segurança ao PROPOR candidatos".

**Regra 4 — O erro nunca sai da edição em que foi plantado (#13051, decisão do editor 13/11/2026).** Ele existe só para o concurso daquela edição. Todo produto que reaproveita o texto de uma edição passada (Stack, retro semanal, LinkedIn semanal, seleção compartilhada do pacote, mensal, mensal-apoiadores, anual, título/descrição do vídeo) usa a grafia correta. Mecanismo: `scripts/lib/intentional-error-scrub.ts` troca `wrong_value` por `correct_value` (de `_internal/intentional-error.json`, com fallback em `data/intentional-errors.jsonl`) ao ler o `02-reviewed.md`, e um guard reprova o post da Stack, o e-mail da Stack, o carrossel semanal e o artigo LinkedIn semanal quando o `wrong_value` de alguma edição da janela aparece no texto final. Caso real: "Appel" (261111) ia sair publicado na Stack de 16/11. Consumidor novo que leia `02-reviewed.md` de edição passada deve usar `readReviewedMdScrubbed`.

## 11. Fidelidade à fonte (#9692, #13313, #14126)

Valem para todo texto escrito a partir de uma fonte: newsletter (`writer`, `writer-destaque`, `writer-pool`), social (`social-writer`, `social-curto`) e os textos que reaproveitam edição publicada (`weekly-summary-writer`, `stack-writer`). Cada um desses agents traz um resumo de 1-2 linhas destas regras e aponta para cá; a redação completa é esta. "Fonte" é o que o agent recebe: o texto bruto da página quando vem (`source_text_path`/`source_text_paths`), e sempre o `title`/`summary` aprovados (nos textos derivados, o `title`/`body`/`why` do destaque). Quando o texto bruto e o `summary` divergem, vale o texto bruto.

- **Superlativo ou atribuição só com a fonte afirmando (#9692).** Superlativo/ranking ("a que mais", "o maior", "um dos mais", "o principal") e atribuição de responsabilidade, de quem paga, de decisão ou de intenção a um agente que a fonte não atribui a ele ("quem paga é X", "X decidiu", "X quer") só entram se a fonte afirmar isso explicitamente, nunca porque soa plausível ou dá ritmo ao hook, ao fechamento ou ao "Por que isso importa". Sujeito normal de frase, com a ação que a fonte reporta ("a OpenAI lançou"), não é alvo da regra. Sem base: troque pelo fato nu, corte a frase, ou diga que a questão segue em aberto, quando a fonte disser isso. Casos reais corrigidos pelo editor no gate 4 (medição da #9692, PR #9719): "a empresa que mais fala em segurança" → "a OpenAI"; "quem paga é a empresa" → "ainda está em aberto" (o `summary` dizia que estava indefinido); "Era um dos recursos mais exibidos da plataforma" → frase removida. O `fact-checker` também caça superlativo no Stage 4, mas a regra é de quem escreve: não escreva o que ele teria de derrubar.
- **"Mais novo", "mais recente", "acaba de lançar" só com a fonte confirmando (#13313).** Antes de chamar um produto de mais novo ou de lançamento recente, confira no texto da fonte, quando recebido, se ela não traz aviso de versão posterior ("Update on…: GPT-6.1 Sol", "atualizado em…") nem data de publicação de mais de 30 dias. Se trouxer, não use o superlativo nem trate o anúncio como novo. Sem o texto bruto, vale a regra de superlativo acima: só com o `title`/`summary` afirmando. Erro real (261117, D2): "o modelo mais novo da OpenAI" para o GPT-6 Sol de 22/09, com a própria página dizendo "Update on September 29, 2026: … GPT-6.1 Sol". Backstop warning-only: invariantes `highlight-source-stale-date` e `stale-highlight-repeat` no gate da Etapa 4.

Regras vizinhas de fidelidade, que seguem nos prompts dos agents: números só explícitos na fonte (#1711), nada de comportamento de produto que a fonte não afirma (#8988), nada de fato, comparação ou citação além da fonte (#4000).

---

## Seção "Vídeos" (#359)

Seção opcional. Máximo 2 vídeos por edição. Se o bucket estiver vazio, omitir a seção inteira (incluindo o cabeçalho). **Ordem das seções secundárias (#6323, decisão editorial 260827, substitui a ordem #3820): USE MELHOR → LANÇAMENTOS → É IA? → VÍDEOS → RADAR** — posição de VÍDEOS relativa a É IA?/RADAR não foi revista pelo #6323 (segue logo após É IA?, antes de RADAR; histórico: #3100 já tinha subido VÍDEOS pra antes de RADAR).

**Itens da seção VÍDEO usam link do YouTube. Nunca linkar página que apenas embeda o vídeo (#3202).** Toda URL da seção deve ser `youtube.com/watch?v=...` ou `youtu.be/...` — nunca a página de blog/site oficial que hospeda o player (ex: página de anúncio da própria empresa com o vídeo embedado). Se o editor indicar um vídeo fora do YouTube, o pipeline busca automaticamente o vídeo equivalente no YouTube (Stage 1, `scripts/resolve-video-youtube.ts`, scoped a `site:youtube.com`) e substitui a URL antes do gate. Sem correspondência confiável, o item NUNCA cai de volta pra URL não-YouTube — fica flagado no gate ("vídeo sem URL de YouTube verificável — cole o link") para o editor colar o link manualmente. Validação: `npx tsx scripts/lint-newsletter-md.ts --check video-links-are-youtube --md <md>` (exit ≠0, GATE-BLOCKING, se houver URL não-YouTube na seção). Caso real (260709): "Introducing GPT-Live" só existia acessível na página oficial da OpenAI (bloqueava o bot, 403) — sem resolução automática, a URL oficial acabou reusada, duplicando o link de outro destaque.

### Fontes elegíveis

- **Canais oficiais de labs** (OpenAI, Anthropic, Google DeepMind, Meta AI, NVIDIA, Mistral): incluir se o conteúdo for relevante para a edição.
- **Criadores técnicos reconhecidos** (ex: Andrej Karpathy, Yannic Kilcher, Lex Fridman em entrevistas técnicas): incluir com julgamento editorial — preferir conteúdo com substância técnica.
- **Conferências e palestras** (NeurIPS, ICML, ACL, etc.): incluir sessões plenárias ou palestras keynote.

### Critérios de qualidade

- **Duração máxima sugerida: 30 minutos.** Vídeos mais longos só se o conteúdo for excepcional.
- **Sem tutoriais básicos sem substância técnica.** Cookbooks e walkthroughs práticos vão para "Aprenda hoje", não "Vídeos".
- **Conteúdo recente**: dentro da janela de publicação padrão (4 dias).

### Formato na newsletter

**Corrigido (#3821):** o formato anterior (2 pares `[texto](...)` na mesma linha — título sem URL própria, canal com link separado) não batia em nenhum branch do parser real (`parseListItems`, `scripts/lib/newsletter-parse.ts`) e degradava pro fallback legado (item quebrado, sem link no HTML final). Formato correto: link único pro vídeo no título; canal entra como prefixo em texto plano na descrição (sem link próprio); título e descrição em linhas ADJACENTES, sem blank line entre elas (blank line separa itens entre si, não título de descrição). Ver `context/templates/newsletter.md`.

```
📺 VÍDEOS

[Título do Vídeo](url_do_vídeo)
Nome do Canal — [Frase descritiva em 1 linha]
```

---

## Seção "Use melhor" (#1568, renomeada de "Aprenda hoje" #59)

Seção pra conteúdo acionável (tutoriais, cookbooks, dicas práticas, treinamentos). **Mínimo 2 itens por edição** (#1855) — só omitida quando o pool genuinamente não tem 2 tutoriais reais (aí o pipeline warna no gate, nunca completa com não-tutorial). Motivação: CTR de Treinamento é 2.42% (5× a média) — audiência engaja fortemente com conteúdo educacional.

### Critérios de seleção

- **Acionável**: leitor termina o tutorial (leitura + execução) em **≤ 30 min**.
- **Prático**: ensina a fazer algo concreto, não apenas teoria.
- **Tutorial de verdade, não cobertura (#1798).** O item tem que *ensinar um procedimento* (passo a passo, "como usar", cookbook). Newsletter, post de análise, episódio de podcast, release ou notícia sobre uma ferramenta **não são tutoriais**, mesmo que o tema seja prático — esses vão pra RADAR/LANÇAMENTOS, nunca pra USE MELHOR. Sinal de alerta: domínio de agregador/newsletter (ex: `latent.space`, `*.substack.com`) ou slug sem verbo imperativo ("como", "guia", "passo a passo", "how-to", "tutorial").
- **Ação concreta do leitor basta (#13845, decisão do editor 25/11/2026, refina o #1798).** Item cujo texto diz ao leitor o que fazer e onde (acessar, apagar, desativar ou configurar algo num painel, configuração, menu ou conta) vai ao USE MELHOR mesmo sendo notícia de lançamento. Título com "veja como"/"como usar" sem a ação concreta no texto segue no RADAR. Caso real 261123: "O que o Gemini sabe sobre você? Veja como acessar e apagar a memória da IA" (canaltech) caiu no RADAR. Enforcement: `proposesReaderAction` em `scripts/lib/launch-heuristics.ts` (regra `reader-action`), que nunca roda sobre domínio oficial de LANÇAMENTOS.
- **Lista de ferramentas para testar (#17337).** "N ferramentas/apps/IAs para testar/experimentar" no título, ou "veja como testar" no resumo de uma lista dessas, vai ao USE MELHOR. "N ferramentas" sozinho, "para usar" e ranking ("as 10 melhores") não bastam (#3987). Enforcement: regra `reader-action`, mesmo ponto do item acima.
- **"Como" de notícia não é "como" de tutorial (#11116/#11119).** Relato de como ALGUÉM usou IA ("How one hacker used AI agents to break into scores of sites"), de como um ataque explora uma falha ("pesquisadores descobriram como explorar falhas no PHP") ou de como uma empresa vai usar dinheiro/recursos é notícia → RADAR. O "como" só faz tutorial quando quem executa é o LEITOR. Casos reais cortados ou movidos de USE MELHOR pelo editor em 261020, 261022 e 261023.
- **Ferramenta de utilidade ampla (#1798).** Priorizar guia de ferramenta que o público (tech/finanças/consultoria) abre e usa no mesmo dia — planilha (ChatGPT no Excel), pesquisa/estudo (NotebookLM), automação de trabalho. Acima de recurso de nicho.
- **Diversidade de ângulo (#1798).** Com mais de 1 item, variar ferramenta ou formato (ex: NotebookLM texto + NotebookLM vídeo + Excel), nunca 3 guias quase idênticos do mesmo recurso.
- **Atual**: referencia ferramentas/APIs/modelos vigentes (≤ 12 meses de shelf life).
- **Janela de data: 60 dias (#2312).** A janela de recência do `use_melhor` é de **60 dias** (vs. 4d dos demais buckets). Cookbooks e how-tos de qualidade são evergreen e não seguem o ciclo de notícias — a janela longa garante que um bom tutorial publicado há 5 semanas ainda é candidato. Implementado em `bucketWindowDays("tutorial")` em `scripts/filter-date-window.ts` (constante `TUTORIAL_WINDOW_DAYS = 60`), **isolado**: LANÇAMENTOS/RADAR/VÍDEOS mantêm suas janelas curtas.
- **Independente de plano pago**: se requer subscription paga, alertar no blurb.
- **Preferir PT-BR** quando disponível; **EN é aceitável e renderiza normalmente** (revert do PT-only #1632 → #1855): título verbatim + `[TRADUZIR]` na descrição EN, igual às demais seções secundárias. A maioria dos cookbooks de qualidade é em inglês; descartá-los esvaziava a seção (#1851). (Não confundir com o relax de mínimo abaixo: o teste de "tutorial de verdade" é inegociável mesmo no relax.)
- **Título no idioma original, nunca traduzir (#1634).** O título/link do item preserva o nome original do recurso (PT ou EN) — `Claude 101`, `The Founders Playbook`, não `Claude 101: curso gratuito da Anthropic`. Não adaptar nem traduzir. A *descrição* abaixo do título pode ser em PT (descritiva). Mesma regra do RADAR.

### Garantia de mínimo no pipeline

Stage 1 deve garantir **mínimo 3 candidatos** no bucket `use_melhor` (#1629, ex-`tutorial`) de `_internal/01-approved.json`. Se o categorizer encontrar < 3, scorer deve relaxar critérios (ampliar janela de data, aceitar EN sem PT-BR equivalente, considerar artigos de fontes Primárias com pattern "how to/cookbook/guide/passo a passo"). **O relax amplia a busca, não rebaixa o tipo:** nunca completar a cota com newsletter/análise/notícia só pra bater 3 (foi o que poluiu o USE MELHOR em 260604 com 2 posts da latent.space). Preferível surfaçar "< 3 tutoriais reais" no gate a embarcar item mal-bucketado. Nunca pular silenciosamente — sem 3 candidatos, alertar no gate.

**Mínimo 2 renderizados, enforçado em Stage 2 (#1855).** `apply-stage2-caps` (`promoteUseMelhorToMinimum`) garante que a seção sai com **≥ 2 itens**: se após a seleção o bucket tiver < 2, promove runners-up **já categorizados como `use_melhor`** (tutoriais de verdade, por score desc — nunca outro bucket). Se nem com runners-up dá 2, emite warn loud (`shortfall > 0`) que o orchestrator surfa no gate. Editor pode reordenar/cortar no gate da Etapa 2.

**Mínimo 2 iniciantes, warn-only (#3213).** Após os caps de Stage 2, `check-invariants.ts --stage 2` avisa (não bloqueia) se a seleção final de USE MELHOR tiver < 2 itens classificados como `casual` ou `dev-iniciante` (`classifyAudienceClass`, #2339 — reusado, não redefinido). Caso real 260710: 2 itens renderizados, ambos `dev-avancado` (comparação de frameworks de orquestração LLM, tuning de harness), nenhum acessível a quem está começando com IA. Editor revisa/completa no gate quando o warn aparecer.

**Destaques NUNCA vêm de USE MELHOR (#3436).** A seção já tem visibilidade garantida própria (mínimo 2 itens acima) — promover um tutorial também a destaque (D1/D2/D3) é redundante e desperdiça um slot editorial nobre (imagem gerada, post social próprio) que deveria ir para uma notícia real de LANÇAMENTOS ou RADAR. `scorer-select` descarta qualquer finalista `bucket: "use_melhor"` da seleção de destaques, sem exceção — mesmo com score competitivo. Backstop determinístico: `check-invariants.ts --stage 1` bloqueia o gate (`no-use-melhor-highlights`, hard error) se algum item de `highlights[]` tiver `bucket`/`article.category` em `{"use_melhor", "tutorial"}`. Caso real 260714: "Como o Copilot acha inconsistências no Excel" (tutorial) foi selecionado como D2 antes desta regra existir.

### Fontes primárias (veja `context/sources.md` → seção "Tutoriais")

- **Cookbooks oficiais**: Anthropic Cookbook, OpenAI Cookbook
- **Tutoriais práticos**: Simon Willison's Weblog, Sebastian Raschka (Ahead of AI), Fast.ai, Hamel Husain, Eugene Yan
- **Plataformas de aprendizado**: HuggingFace Learn, Pinecone Learn, Kaggle Learn, Microsoft Learn AI, Weights & Biases
- **Newsletters técnicas**: Latent Space, Every Inc (Chain of Thought), DeepLearning.ai The Batch
- **Cursos oficiais corporativos**: Google AI for Developers, AWS Machine Learning Blog, LangChain Blog
- **BR**: Asimov Academy

### Formato na newsletter

```
🛠️ USE MELHOR

[Título acionável do item](url)
Frase descritiva curta (1 linha) — ferramenta/técnica. Sem tempo estimado "(N min)" (pedido do editor, #14718).
```

Exemplo:
```
🛠️ USE MELHOR

[Prompt chaining com Claude para tarefas complexas](https://simonwillison.net/2024/prompt-chaining/)
Técnica de encadear chamadas de LLM com exemplo em Python.
```

### Posição na newsletter

**Antes de LANÇAMENTOS (#1633).** É a primeira seção secundária após os destaques. Ordem (#6323): (destaques) → **USE MELHOR** → LANÇAMENTOS → É IA? → VÍDEOS → RADAR → SORTEIO → PARA ENCERRAR. Montada automaticamente pelo `stitch-newsletter.ts` a partir do bucket `use_melhor` (#1752); só some quando o pool não tem 2 tutoriais (#1855).

**Links com parênteses (#1634):** se a URL do item contém `(` ou `)` (ex: PDF com `(1)` no nome), o render já tolera parênteses balanceados (`processInlineLinks`). Mesmo assim, prefira URL-encode (`%28`/`%29`) na fonte quando houver parênteses desbalanceados.

### Integração no pipeline

Status (após #1568): implementado.
- `categorize.ts` category `tutorial` → bucket `use_melhor` (#1629; TUTORIAL_DOMAINS + TUTORIAL_PATTERNS + TUTORIAL_KEYWORDS_RE)
- Stage 1 garante mínimo 3 candidatos em `01-approved.json` (scorer guardrail)
- Template `context/templates/newsletter.md` tem bloco opcional
- Writer renderiza quando selecionado, omite seção inteira caso contrário

### USE MELHOR no social: o 4º post é a isca da edição (#11667)

O 4º post social (`## um` em `03-social.md`, #9568) leva o leitor para a edição do dia. Decisões do editor (30/10/2026 e briefing overnight 261101b):

- **Isca, não entrega completa.** Quando o item é uma lista ("15 funções", "10 dicas"), o post mostra uma parte dos itens e fecha apontando para a edição, **sem dizer quantas faltam** (nada de "mostramos 3 das 15", "faltam 12"). Tutorial com passos (`steps`, formato lista) segue com todos os passos, sem cortar (#9585).
- **Não prometer mais do que a edição entrega.** Na newsletter o item segue com link e uma frase. O post nunca promete "a lista completa" nem "todas as 15" na edição.
- **Chamada com data, nunca "de hoje".** Texto padrão: `O guia completo está na edição de DD/MM.` (DD/MM = data da edição, `useMelhorEditionCall` em `scripts/lib/use-melhor-isca.ts`). "Edição de hoje" envelhece: o post é lido dias depois e passa a apontar para o dia errado. Quando o item não é guia (anúncio, inscrição), trocar só o sujeito ("Os detalhes estão na edição de DD/MM."); a data fica.
- **Posição.** No texto corrido (item sem `steps`, exatamente 3 parágrafos, `use-melhor-um-shape`), a chamada fecha o 3º parágrafo, com **uma única frase antes dela**. O slide divide o parágrafo na fronteira de frase mais perto do meio (`splitParagraphIntoTwoBlocks`), e assim a chamada fica sozinha no 2º bloco do card. Nunca num 4º parágrafo.
- **Item patrocinado.** Item marcado pelo `sponsored-source-marker` (#10169) só é a isca principal se o editor confirmar no gate que não é anúncio; senão, troca-se o item do 4º post.

**Link da edição por rede.** A chamada datada vai no texto (igual em todas as redes, inclusive no carrossel); o permalink da edição (`{edition_url}`, resolvido no Stage 5 por `resolve-edition-url.ts`) é o destino nas redes que aceitam link:

| Rede | Chamada no texto | Link da edição |
|---|---|---|
| LinkedIn (página e perfil do Pixel) | `O guia completo está na edição de DD/MM.` | Sem URL no corpo do post principal (#595/#3627 seguem valendo) |
| Facebook | idem | Permalink `{edition_url}` (linha de canal no publish) |
| Instagram | idem (no 3º slide e na legenda) | Comentário com o permalink `{edition_url}`. A Instagram Graph API não tem endpoint para fixar comentário (o nó IG Comment só aceita `hide` na atualização, conferido em 01/11/2026), então o fallback é o **comentário não fixado**. O link na bio deixa de ser o mecanismo. |
| X e Threads (Curto) | `Mais em {edition_url}` | Permalink no próprio post |

Automatizado no publish desde o #11724 (`scripts/lib/social-cta-lines.ts`): com `_internal/05-edition-url.txt` resolvido, o Facebook leva a linha `Leia a edição em {edition_url}.` (UTM `edicao-diaria` + `utm_content=usemelhor`) no lugar do CTA de assinatura, e o Instagram leva na legenda `Link da edição no primeiro comentário.` no lugar da bio, com o comentário `Edição completa: {edition_url}` publicado logo depois do `media_publish` (Worker `diaria-linkedin-cron`, campo `first_comment`; no publish imediato, o próprio `publish-instagram.ts`). Falha do comentário (token sem `instagram_manage_comments`, rede) nunca derruba a publicação: vira aviso no log do Worker. Sem o arquivo da URL, as duas redes ficam com as linhas de sempre (bio e assinatura); a chamada datada no texto basta para o leitor achar a edição pelo arquivo.

**Medição.** Comparar, depois de algumas edições, os cliques no item do USE MELHOR na edição com o tráfego vindo dos posts do 4º post (UTM), para ajustar a regra com dado.

**Guard.** Invariante `use-melhor-um-isca` do Stage 4 (warning-only, `scripts/lib/invariant-checks/stage-4.ts`): acusa chamada relativa ("edição de hoje"), contagem do que falta, promessa de lista completa, lista citada ("15 funções") sem apontar para a edição, chamada sem data ou com data de outra edição, chamada fora do fim do 3º parágrafo e item com marcador de publieditorial.
