# Editorial invariants (auto-generated)

Gerado por `npx tsx scripts/list-invariants.ts` a partir de `scripts/lib/invariant-checks/stage-*.ts` + `STATIC_RULES` em `scripts/check-invariants.ts`. **NÃO editar à mão** — re-rodar o script regenera.

Cada regra é verificada por `check-invariants.ts` antes do gate humano de cada stage. Violations com `severity: error` bloqueiam transição; `warning` só registra.

**Total**: 172 invariants.

## Static (estrutura do repo)

| id | descrição | issue |
|---|---|---|
| `no-beehiiv-host-in-public-cta` | CTA público nunca aponta pra diaria.beehiiv.com (#4059) | #4059 |
| `no-forensic-in-drive-sync` | drive-sync nunca inclui _internal/_forensic/ (#959) | #959 |
| `no-html-in-monthly-drive-sync` | drive-sync mensal nunca inclui HTML render (#1022) | #1022 |

## Stage 0 — Setup + dedup

| id | descrição | issue |
|---|---|---|
| `beehiiv-key-set` | BEEHIIV_API_KEY env var presente quando read_backend=beehiiv (#895, #11225) | #895 |
| `clarice-key-set` | CLARICE_API_KEY env var presente (#1370) | #1370 |
| `drive-creds-valid` | .credentials.json (~/.config/diaria ou data/) existe e tem refresh_token (#121) | #121 |
| `image-generator-key-set` | gerador de imagem sem API paga em platform.config.json (#1370, #16277) | #1370 |
| `linkedin-cron-creds-set` | DIARIA_LINKEDIN_CRON_URL + TOKEN presentes (#1370) | #1370 |
| `mcp-binaries-exist` | stdio MCPs em .mcp.json apontam pra binários que existem (#1382) | #1382 |
| `past-editions-raw-parseable` | data/past-editions-raw.json existe e parseável (#162) | #162 |
| `poll-secrets-set` | ADMIN_SECRET presente (#1370, #1186: POLL_SECRET removido — modo merge-tag) | #1370 |

## Stage 1 — Pesquisa

| id | descrição | issue |
|---|---|---|
| `approved-has-3-highlights` | 01-approved.json tem 2 ou 3 highlights (#2343) | #2343 |
| `categorized-has-eia-section` | 01-categorized.md inclui seção '## É IA?' (#481) | #481 |
| `coverage-line-present` | 01-approved.json tem coverage.line (#592) | #592 |
| `has-negative-impact-highlight` | ≥1 destaque tagueado negative_impact:true (#3916, #3918, warning-only) | #3916 |
| `lancamento-has-product-signal` | lancamento[] nunca contém item sem sinal POSITIVO de produto (#1968, backstop #6440, warning-only #11748) | #6440 |
| `no-missing-summary-highlights` | highlights[] nunca contém item com article.summary ausente/vazio (#5081) | #5081 |
| `no-placeholder-title-highlights` | highlights[] nunca contém item com título placeholder não-enriquecido (#4102) | #4102 |
| `no-use-melhor-highlights` | highlights[] nunca contém item do bucket USE MELHOR/tutorial (#3436) | #3436 |
| `pool-story-twice-in-edition` | Mesma história entre itens RADAR/LANÇAMENTOS (warning-only) | #12327 |
| `top3-merit-warning` | item fora do top-3 com score ≥ maior do trio (warning-only) | #10792 |
| `url-matches-article-url` | url === article.url em todo item de highlights[] e runners_up[] (#4837, #4865) | #4837 |

## Stage 2 — Escrita

| id | descrição | issue |
|---|---|---|
| `box-divulgacao-expiry` | caixa de boxes_divulgacao (slot 0/1/2) com expires: vencido, perto de vencer (≤3 dias) ou malformado, e caixa vencida presente no box da edição — mesma checagem do Stage 4, rodada logo após o stitch (#10174, #10214, warning-only) | #10174 |
| `carousel-text-overflow` | parágrafo de 03-social.md não cabe no card do carrossel diário em tamanho fixo, ou `## d{N}-cards` sem exatamente 3 parágrafos — mesma checagem do Stage 4, rodada cedo (#6439, #6078, #14019) | #6439 |
| `clarice-ran` | Clarice rodou de fato sobre 02-reviewed.md (snapshot + suggestions.json presentes) (#6337, #1402) | #6337 |
| `erro-intencional-rendered` | render-erro-intencional.ts rodou — sem placeholder literal remanescente em 02-reviewed.md (#6337, #1073) | #6337 |
| `humanizer-ran` | humanizer rodou em 02-reviewed.md + 03-social.md (#1385) | #1385 |
| `intentional-error-json-exists` | _internal/intentional-error.json existe — render-erro-intencional.ts inseriu o placeholder (#6337, #2284/#3222) | #6337 |
| `intentional-error-not-recent-repeat` | erro intencional não reusa wrong_value nem correct_value (ambos error, #12612) de edição dos últimos 30 dias em data/intentional-errors.jsonl (#9101) | #9101 |
| `newsletter-humanizador-diff-ran` | humanizador da newsletter rodou (diff _internal/02-normalized.md vs _internal/02-humanized.md) (#6337, #1072) | #6337 |
| `por-que-isso-importa-separate-line` | 'Por que isso importa:' em linha separada (editorial-rules) | #editorial-rules |
| `reveal-temporal-prefix` | intentional-error.json.reveal (quando preenchido) começa com prefixo temporal reconhecido pelo renderer da edição seguinte (#6337, #6139) | #6337 |
| `reviewed-duplicate-closing-block` | 02-reviewed.md com o bloco Para encerrar duplicado — mesma checagem do Stage 4, rodada logo após o stitch (#13252) | #13252 |
| `reviewed-html-entity-leak` | 02-reviewed.md com entidade HTML literal no texto (&#215;, &#x27;) — mesma checagem do Stage 4, rodada logo após o stitch (#14680, warning-only) | #14680 |
| `reviewed-passes-all-lints` | 02-reviewed.md passa lint-newsletter-md granulares, incl. destaque sem categoria NOTÍCIAS (#964, #8200/#9105), resumos do pool completos/traduzidos (#9358) e itens de seção com URL resolvível pelo parser real (#3821/#10311) | #964 |
| `reviewed-titles-per-highlight` | 02-reviewed.md tem 1 título por destaque depois do gate/title-picker (#159); fora do pré-gate (`--phase pre-gate`), onde 3 opções são o esperado (#14266) | #159 |
| `reviewed-unknown-template-marker` | 02-reviewed.md com {{...}} que não é merge tag conhecida do ESP — mesma checagem do Stage 4, rodada logo após o stitch (#13252) | #13252 |
| `social-humanizer-provenance-recorded` | Humanizador e Clarice registrados por conteúdo antes de concluir Stage 2 (#12331) | #12331 |
| `social-humanizer-sentinel-written` | check-humanizer-social.ts --write rodou de fato no fim do Stage 2 — sentinel .humanizer-social-done.json existe e bate com 03-social.md atual (#6305) | #6305 |
| `social-no-trailing-editorial-hook` | 03-social.md sem gancho editorial emendado via ', e' — warn-only (#2658) | #2658 |
| `social-passes-lints` | 03-social.md passa linkedin-schema + relative-time + post_pixel-matches-d1 + personal-post-no-newsletter-deixis + platform-headers-unicos + humanizer-section-coverage (#595, #1861, #2148, #3388) | #595 |
| `use-melhor-beginner-minimum` | USE MELHOR (pós-caps) tem ≥2 itens acessíveis a iniciantes — warn-only (#3213) | #3213 |

## Stage 3 — Imagens

| id | descrição | issue |
|---|---|---|
| `all-images-exist` | imagens obrigatórias (eia A/B + d1/d2 2x1; d3 2x1 condicional a destaque_count=3; 1x1 não é mais exigido, #12226) (#2133/#2141/#2352) | #stage-3 |
| `card-4x5-exists` | card social 4:5 (feed IG/FB, título embutido) existe pra cada destaque — mandatório (error) em sessão local (#4090); rebaixado a warning automaticamente em sessão cloud (#4227) | #4090 |
| `eia-answer-resolved` | 01-eia.md tem eia_answer A\|B resolvido (#192) | #192 |
| `prompts-clean` | Prompts não mencionam pixels nem Noite Estrelada (d3 condicional a destaque_count=3, #2352) | #editorial-rules |

## Stage 4 — Publicação (pré-dispatch)

| id | descrição | issue |
|---|---|---|
| `approved-item-removed` | item removido de 01-approved.json no Stage 4 (comparado ao snapshot pós-Stage 1) em vez de só desreferenciado — corrompe o sinal de analyze-bucket-overrides.ts (#8121, warning-only) | #8121 |
| `box-apoio-nivel-defasado` | box de nível de apoio (header nivel_apoio:) não bate com o que o nível acrescenta em apoiador-beneficios.ts (#16281, warning-only) | #16281 |
| `box-divulgacao-alt-missing` | slot de box de divulgação com imagem mas sem alt: descritivo no snippet (#4086, warning-only) | #4086 |
| `box-divulgacao-expiry` | caixa de boxes_divulgacao (slot 0/1/2) com expires: vencido, perto de vencer (≤3 dias) ou malformado, pela data da edição; e caixa vencida PRESENTE no box do slot 1/2 do 02-reviewed.md (#10174, #10214, warning-only) | #10174 |
| `box-divulgacao-private-claude-link` | box de divulgação (slot 0-3) do 02-reviewed.md com link do claude.ai que só abre logado (conversa, projeto, artefato não publicado) — o leitor cai numa tela de login (#14825) | #14825 |
| `box-divulgacao-raw-html` | box de divulgação (slot 0-3) do 02-reviewed.md com tag HTML crua (<p>, <a …) — o render escapa e o leitor vê as tags como texto (#12202) | #12202 |
| `box-divulgacao-runtime-excluded` | slot de boxes_divulgacao aponta pra snippet runtime:false — injetaria conteúdo de doc/referência verbatim (#4504) | #4504 |
| `box-livro-sem-box` | livro da curadoria (seed/books/livros-ia.json) sem box válido em data/snippets/, ou box quebrado — o rodízio de livros fica defasado ou inativo (#16243, warning-only) | #16243 |
| `box-repetida-da-edicao-anterior` | caixa presente num slot do 02-reviewed.md que já saiu na edição anterior — pega a troca manual no gate (#16293, warning-only) | #16293 |
| `box-retrospectiva-apos-dia-15` | caixa da Retrospectiva (retrospectiva-apoiadores.md) presente nos slots 0/1/2 de uma edição com dia > 15 — a Retrospectiva só sai até o dia 15 do mês (#16106, warning-only) | #16106 |
| `box-selection-config-drift` | boxes_divulgacao.slotN trocado no config depois do stitch, sem efeito no render (#9253, warning-only) | #9253 |
| `box-sem-valor-por-clique` | caixa da seleção automática sem linha em seed/boxes/valor-por-clique.json, nota calculada pela mediana (#16310, warning-only) | #16310 |
| `capture-failed-submission-count` | captura de newsletters (0b-bis) falhou — coverage line não pode afirmar '0 submissões' (#2878); só aviso quando a edição não tem a linha (#15721) | #2878 |
| `card-4x5-upload-missing` | card 4:5 existe no disco mas 06-public-images.json não tem a entry d{N}_4x5 (#4090, warning-only) | #4090 |
| `card-title-stale` | card 4:5 / capa do carrossel gerados com título diferente do atual em 02-reviewed.md — o título está rasterizado na imagem (#15705; warning sem carimbo) | #15705 |
| `carousel-cards-missing` | ausência TOTAL dos slides do carrossel diário (0 dos N×4) pra edição com texto de destaque — gen-carousel-cards.ts provavelmente nunca rodou (#6740) | #6740 |
| `carousel-cards-stale` | slides do carrossel diário rasterizados com texto anterior à edição do 03-social.md (#6064; warning com arte mantida pelo editor em carousel-keep-art.json, #11210) | #6064 |
| `carousel-swipe-cover-missing` | indicador de deslize ligado e 06-public-images.json sem d{N}_carousel_cover — o carrossel abriria com a capa sem a seta (#14949, warning-only) | #14949 |
| `carousel-text-overflow` | parágrafo do social não cabe no card do carrossel em tamanho fixo — precisa ser reescrito (#6078; warning com arte mantida pelo editor em carousel-keep-art.json, #11210); `## d{N}-cards` sem exatamente 3 parágrafos também (#14019) | #6078 |
| `carousel-upload-incomplete` | slides do carrossel existem no disco mas 06-public-images.json não tem todas as 5 chaves (#6064, warning-only) | #6064 |
| `carousel-upload-stale` | arte do carrossel no KV está atrás do arquivo local (md5 divergente) — post sairia com a arte velha (#6068) | #6068 |
| `clarice-pending` | revisão da Clarice pendente: o Stage 2 gravou 02-reviewed.md sem a Clarice (API indisponível) e o marcador _internal/02-clarice-pending.json continua (#12257, warning-only) | #12257 |
| `clarice-pending-footer-credit` | rodapé PARA ENCERRAR afirma a revisão da Clarice com o marcador _internal/02-clarice-pending.json ativo; o render omite a oração (#13711, warning-only) | #13711 |
| `curto-x-weight` | post do # Curto passa de 280 no peso do X (URL = 23) — o Stage 5 pularia o post no X (#11124, mesmo cálculo do lint #10180) | #11124 |
| `dedup-recurrence` | Item isento antigo ou tema entidade + evento de destaque nos últimos 10 dias (#13923, warning-only) | #13923 |
| `destaque-rank-matches-position` | highlights[].rank igual à posição em 01-approved*.json (#17637, warning-only) | #17637 |
| `destaque-repeated-past-edition` | destaque aprovado cuja URL já saiu nos últimos ~30 dias, com edição e seção de origem: ⚠️ upgrade do #12193 (pede fato novo) ou 🚨 repetição sem o marcador do dedup (#13883, warning-only) | #13883 |
| `edition-sync-conflicts` | pasta da edição sem cópia .conflictN do sync e com os arquivos obrigatórios presentes (#13545) | #13545 |
| `editor-destaque-request` | link enviado pelo editor com pedido explícito de destaque (inbox) que ficou fora dos destaques ou em outra posição, com o motivo (#12193, warning-only) | #12193 |
| `editor-link-fate` | lista no gate o destino de cada link enviado pelo editor: entrou, trocado por qual, ou cortado e por quê (warning, #17580) | #17580 |
| `eia-credit-synced` | crédito do bloco É IA? em 02-reviewed.md bate com 01-eia.md, a fonte real do render (#3825) | #3825 |
| `fact-recurrence` | Possível mesmo fato em todas as seções (heurístico, warning-only) | #11083 |
| `has-negative-impact-highlight` | ≥1 destaque tagueado negative_impact:true — repetido no gate consolidado (#3916, #3918, warning-only) | #3916 |
| `highlight-date-unverified` | Destaque final com date_unverified: true em 01-approved.json — a data do pipeline pode não ser a do anúncio (warning-only) | #13313 |
| `highlight-source-stale-date` | Texto da fonte do destaque declara atualização/publicação mais de 30 dias antes da edição (warning-only) | #13313 |
| `image-content-fresh` | imagem de destaque bate com highlight D{N} atual (#1730) | #1730 |
| `image-crop-warn` | revisor de crop (Stage 3) sinaliza sujeito cortado/composição sem sentido no card 4:5 (#3951, warning-only; o 1:1 não chega ao leitor e não avisa, #12226) | #3951 |
| `image-starry-night-detected` | revisor de imagem (Stage 3) acusou Noite Estrelada na imagem ATUAL do destaque — regra invariável, error; Stage 3 regenera sozinho antes (#10312) | #10312 |
| `instagram-comment-delivery-promise` | override de teste do Instagram (_internal/instagram-test.json) promete entregar link/edição/material a quem comentar — o repo não responde comentários (#8681, warning-only desde #8848: heurística de regex, editor decide) | #8681 |
| `intentional-error-not-recent-repeat-final` | erro intencional declarado até o pré-gate (inclusive o do proposer) não reusa wrong_value/correct_value de edição dos últimos 30 dias (#9101) | #9101 |
| `intentional-error-present-in-final` | item que carrega o erro intencional (wrong_value) ainda está em 02-reviewed.md — detecta poda silenciosa no gate (#7243) | #7243 |
| `intra-edition-fact-recurrence` | Item do pool com a mesma história de um destaque ou de outro item da edição (heurístico, warning-only) | #11173 |
| `intro-count-consistent` | intro line Z = contagem real de items visíveis (#1578) | #1578 |
| `kit-fixture-audit` | assinante de fixture de teste (ex: ana@example.com) ATIVO na base Kit de produção (#6336) | #6336 |
| `kit-html-too-large` | _internal/newsletter-final-kit.html acima de 104448 bytes (102 KB) — limite de clipping do Gmail, pixel de abertura do Kit ficaria abaixo do corte (#6506) | #6506 |
| `lancamento-sem-fabricante` | Item de LANÇAMENTOS cita o fabricante (empresa ou produto da URL) no título ou na descrição (heurístico, warning-only) | #12595 |
| `max-content-items` | rascunho do Gate 4 com no máximo 13 conteúdos (destaques + seções secundárias) (#9785) | #9785 |
| `narrative-not-generic-placeholder` | narrative ERRO INTENCIONAL é declaração real de primeira pessoa (#2377) | #2377 |
| `newsletter-html-not-behind-reviewed` | newsletter-final.html não ficou atrás de 02-reviewed.md — replant/edição no gate sem re-render (#10245; error desde #10258 — bloqueia o sentinel do Stage 4; reviewed só tocado, com sha256 igual ao carimbo do render, não acusa) | #10245 |
| `newsletter-html-size` | _internal/newsletter-final.html acima de 45000 bytes — sinal de crescimento perto do limite de clipping do Gmail (#5232, warning-only) | #5232 |
| `newsletter-intake` | intake completo e scores de todos os links IA (#12188) | #12188 |
| `no-duplicate-urls-vs-past-editions` | URL editorial de 02-reviewed.md repetida contra os últimos ~30 dias (#9955) e o histórico anterior (#15247) — dedup do Stage 1 não vê itens inseridos/promovidos no gate (#8993, warning-only) | #8993 |
| `no-trailing-ellipsis` | descrição de item secundário não termina em reticências herdadas da fonte (#2881) | #2881 |
| `paywall-destaque-conditions` | link pago só em DESTAQUE, com as 3 condições (texto completo lido e confirmado pelo fact-check atual, melhor fonte, linha 'Link pago.'); error fora delas e em qualquer outra seção (#12537) | #12537 |
| `pool-attribution-unchecked` | Item do pool cuja descrição atribui uma fala a alguém; o fact-check do pool é parcial e pode não ter coberto (heurístico, warning-only) | #16673 |
| `public-images-md5-matches-local` | hero 2:1 do e-mail (cover/d1_play/d2_2x1/d3_2x1) em 06-public-images.json tem o md5 do arquivo local — troca de destaque não deixa imagem antiga no e-mail (#11252) | #11252 |
| `public-images-populated` | 06-public-images.json com URLs d1/d2/d3 (#999) | #999 |
| `raffle-winner-announced` | 1ª edição depois do sorteio ao vivo do erro intencional (raffle.sorteio_do_mes) sem anúncio do ganhador em 02-reviewed.md (#14686, warning-only) | #14686 |
| `render-warnings-consumed` | eventos estruturados de render-newsletter-html.ts (divulgacao_box_dropped_no_gap / whatsapp_share_no_d1 / whatsapp_share_d1_mismatch / convite_amigo_snippet_missing) surfaced no gate (#4673, warning-only) | #4673 |
| `reviewed-duplicate-closing-block` | 02-reviewed.md com o parágrafo "Nesta edição da diar.ia.br, usei..." mais de uma vez — bloco Para encerrar duplicado (#13252) | #13252 |
| `reviewed-html-entity-leak` | 02-reviewed.md com entidade HTML literal no texto (&#215;, &#x27;, &amp;) — título/resumo da fonte sem decode; URLs de link ficam de fora (#14680, warning-only) | #14680 |
| `reviewed-no-aprofunde-block` | 02-reviewed.md sem o bloco "Aprofunde:" aposentado no #14529 (edição >= 261202) — pega o draft do writer-destaque colado no swap/promoção do gate 4 (#14657) | #14657 |
| `reviewed-no-pending-placeholder` | 02-reviewed.md sem placeholder de destaque não integrado ([RASCUNHO PENDENTE …]/[TEXTO PENDENTE …] do swap/promote) (#12259) | #12259 |
| `reviewed-onedrive-conflict-copy` | avisa quando o OneDrive deixou cópia de conflito (*-safeBackup-*.md) de 02-reviewed.md/03-social.md — o principal pode ter perdido uma edição (#12259) | #12259 |
| `reviewed-unknown-template-marker` | 02-reviewed.md com {{...}} que não é merge tag conhecida do ESP (ex.: {{OPENING}} do snippet de encerramento) — o leitor veria o marcador cru (#13252) | #13252 |
| `secondary-theme-possible-repeat` | Item do pool que o passe secundário do Stage 1 marcou como possível repetição de tema (entidade + termo de conteúdo em comum com item publicado nas últimas edições) e segue no 02-reviewed.md final (warning-only) | #13143 |
| `social-clarice-pending` | seção do social selada com a Clarice pendente (API fora do ar) aparece no gate (#13848) | #13848 |
| `social-hash-fresh` | social.md hash bate com approved.json highlights (#1413) | #1413 |
| `social-humanizer-seal-fresh` | selo do humanizador bate com o 03-social.md atual — social reescrito no Stage 4 foi re-humanizado (#9820) | #9820 |
| `social-invite-drift` | convite social do PARA ENCERRAR diverge do SOCIAL_INVITE atual — não reconhecido (sai sem a borda de box) ou com texto desatualizado (#10835, warning-only) | #10835 |
| `social-not-behind-reviewed` | 03-social.md não ficou atrás de 02-reviewed.md — destaque reescrito no gate sem cascata do social (#9820) | #9820 |
| `source-not-read` | lista no gate os itens da edição cuja fonte não foi lida (403, vídeo, resumo curto); error para item de pool sem texto lido nem aceite do editor (#12258, #13884) | #12258 |
| `sponsored-source-marker` | página-fonte de item com marcador de publieditorial (/publicidade/, conteúdo de marca, patrocinado, Pré-MBA) — warning-only, decisão fica no gate (#10169) | #10169 |
| `stale-highlight-repeat` | Destaque que é notícia velha: URL publicada há 31-84 dias ou mesmo incidente contado de novo depois de 30 dias (heurístico, warning-only) | #13313 |
| `story-continuation` | Destaque que continua história publicada nos últimos 30 dias (produto+versão no lead ou URL que continua a anterior; informativo, warning-only) | #11897 |
| `story-twice-in-edition` | Mesma história duas vezes na edição final (destaque × destaque, pool × destaque) ou repetindo item publicado nas últimas 3 edições por produto+versão (heurístico, warning-only) | #11496 |
| `study-source-recurrence` | Item que é cobertura secundária de estudo/relatório já publicado nos últimos 30 dias (mesmo publicador + documento + número-chave, relatório nomeado, ano-horizonte institucional ou avaliador independente + empresa avaliada, este também entre itens da edição; heurístico, warning-only) | #11763 |
| `theme-cross-source-repeat` | Candidato a destaque com aviso cross-source do passe de tema do Stage 1 (repete tema de destaque recente) que segue no 02-reviewed.md final (warning-only) | #11496 |
| `title-ia-as-agent` | título de destaque não põe 'IA' como sujeito quando o corpo descreve ator humano (#12106, warning-only) | #12106 |
| `title-mentions-ia` | título de destaque sem menção a 'IA'/'AI'/'inteligência artificial' quando evitável (#4825, warning-only) | #4825 |
| `title-publisher-suffix` | título sem sufixo residual de veículo (' \| Veículo' / ' - Veículo', #2664) | #2664 |
| `title-shorts-front-load` | título do D1 se lê sozinho nos ~40 caracteres que o feed de Shorts mostra (#12464, warning-only) | #12464 |
| `title-trailing-period` | título de destaque/item sem ponto final único (#2672) | #2672 |
| `titulo-subtitulo-not-provisional` | TÍTULO/SUBTÍTULO não carrega o título provisório (da fonte) deixado pelo swap-destaque depois que o D{N} ganhou título final (#9601) | #9601 |
| `top3-merit-warning` | item fora do top-3 com score ≥ maior do trio (warning-only) | #10792 |
| `topic-dedup-weak` | Dedup por tópico do Stage 1 rodou sem o agy (ou sem registro do método): conferir assunto repetido (warning-only) | #16604 |
| `truncated-secondary-item-summary` | descrição de item secundário não termina em reticências de truncamento (#2596) | #2596 |
| `use-melhor-carousel-stale` | carrossel do 4º post (USE MELHOR) defasado em relação ao '## um' no gate — '## um' editado no gate sem regerar os cards (#15556) ou regeração do pré-render falhou (ex.: Georgia ausente); o Stage 5 pularia o 4º post (#10879, warning-only) | #10879 |
| `use-melhor-cover-title-en` | capa do carrossel do 4º post (USE MELHOR) com título em inglês — sai sempre em português (#14720, warning-only) | #14720 |
| `use-melhor-image-key-without-file` | 06-public-images.json com chave um_carousel_* de slide que não existe mais no disco — sobra de carrossel do 4º post com mais slides (#9795, warning-only) | #9795 |
| `use-melhor-post-item-rendered` | item do 4º post (USE MELHOR) gravado em _internal/use-melhor-post.json saiu do USE MELHOR final — bloqueia o gate até realinhar seleção e ## um (#12898) | #9592 |
| `use-melhor-sem-tempo` | nenhum item USE MELHOR mostra tempo estimado "(N min)" — warning-only (#14718, antes exigia, #2372; id renomeado no #14777) | #14718 |
| `use-melhor-sentinel` | itens USE MELHOR sem descrição real (sentinel [DESCRIÇÃO PENDENTE] presente, #2464) | #2464 |
| `use-melhor-social-source` | Link do ## um corresponde à fonte selecionada (#13927) | #13927 |
| `use-melhor-um-isca` | 4º post (## um, USE MELHOR) fora do padrão de isca — diz quantos itens faltam, promete a lista inteira, chamada sem data ou fora do fim do 3º parágrafo, ou item com marcador de publieditorial sem confirmação no gate — warning-only (#11667) | #11667 |

## Stage 5 — Publicação (pós-dispatch)

| id | descrição | issue |
|---|---|---|
| `clarice-pending-at-publish` | newsletter publicada sem a revisão da Clarice: _internal/02-clarice-pending.json ainda existe no Stage 5 (#12257, warning-only, qualquer fase) | #12257 |
| `close-poll-marker-exists` | _internal/.close-poll-done.json escrito (#1367) | #1367 |
| `consent-binding` | canais com consent=auto devem ter dispatch real (#1575) | #1575 |
| `edition-url-file-exists` | _internal/05-edition-url.txt existe e contém URL válida antes do dispatch social (#2454) | #2454 |
| `facebook-page-id-set` | Page ID de cada página Facebook habilitada presente no env (FACEBOOK_PAGE_ID na diaria, #10458) | #facebook |
| `facebook-token-set` | Token de cada página Facebook habilitada presente no env (FACEBOOK_PAGE_ACCESS_TOKEN na diaria, #10458) | #facebook |
| `instagram-creds-set` | INSTAGRAM_BUSINESS_ACCOUNT_ID + INSTAGRAM_ACCESS_TOKEN presentes — ausente pula Instagram (#49) | #49 |
| `linkedin-worker-token-set` | DIARIA_LINKEDIN_CRON_TOKEN env var presente (#971) | #971 |
| `linkedin-worker-url-https` | DIARIA_LINKEDIN_CRON_URL deve ser HTTPS quando presente (#971) | #971 |
| `linkedin-worker-url-set` | DIARIA_LINKEDIN_CRON_URL env var presente — ausente degrada pra Make webhook (#971) | #971 |
| `pending-research-unresolved` | pesquisa pedida pelo editor no gate do Stage 4 mas ainda não integrada ao bucket alvo (#4990) | #4990 |
| `public-images-md5-matches-local` | hero 2:1 do e-mail em 06-public-images.json tem o md5 do arquivo local — o Kit publica do cache sem re-upload (#11252) | #11252 |
| `social-published-complete` | 06-social-published.json não-vazio, sem failed (#272) | #272 |
| `stage-5-review-completed` | review-test-email loop rodou + terminou (#1577) | #1577 |
| `stage-5-review-loop-enforced` | review_status=issues_unfixable exige review_attempts>=2 (#1410) | #1410 |
| `stage-usage-captured` | Stage 5 done com cost_usd/tokens_in populados em stage-status.json (#5475) | #5475 |
| `step-4-sentinel-exists` | _internal/.step-4-done.json escrito (#780) | #780 |
| `step-5-sentinel-exists` | _internal/.step-5-done.json escrito pelo pipeline-sentinel (#1694) | #1694 |
| `sync-code-ran` | Passo -3 (sync-code.ts --edition-dir) rodou e o código não ficou defasado (#8690) | #8690 |
| `threads-creds-set` | THREADS_USER_ID + THREADS_ACCESS_TOKEN presentes — ausente pula Threads (#2479) | #2479 |
| `twitter-creds-set` | publishing.social.twitter.buffer_channel_id presente em platform.config.json — ausente pula Twitter/X (#3994, via Buffer MCP) | #3994 |
| `youtube-step-ran` | §5b-youtube rodou: 05-youtube-step.json ou 05-youtube-published.json com consent youtube auto (#10659) | #10659 |

## Stage 6 — Agendamento

| id | descrição | issue |
|---|---|---|
| `edition-report-exists` | _internal/edition-report.html escrito pelo send-edition-report.ts (#1510) | #1510 |
| `kit-draft-fresh` | o e-mail re-renderizado do disco bate com o content_hash gravado no publish do rascunho (#9428); o aviso nomeia também o re-run da Brevo diária quando ela participou da edição (#9442) | #9428 |
| `scheduled-at-present` | newsletter-kit-published.json tem scheduled_at ou status=published (#1694) | #1694 |
| `site-page-pr-merged` | PR da página do site registrado em _internal/site-page-published.json está MERGED e a página não está defasada (slug/insumos, #10207) — GATE-BLOCKING: a Etapa 6 não termina sem o merge, o PR é aberto no início da Etapa 5 sem esperar (#10160) | #10160 |
| `site-page-published` | _internal/site-page-published.json registra published:true — GATE-BLOCKING desde #7578 (era warning, #7283) | #7578 |
| `site-sitemap-no-orphans` | toda página em workers/site/public/p/ tem entrada no sitemap.xml — sem isso a página é invisível no buscador E no arquivo (#7578) | #7578 |
| `step-5-sentinel-exists` | _internal/.step-5-done.json escrito pelo Stage 5 (#1694) | #1694 |
| `step-6-sentinel-exists` | _internal/.step-6-done.json escrito pelo pipeline-sentinel (#1694) | #1694 |
| `sync-code-ran` | marker de sync-code.ts presente e em dia — /diaria-6-agendamento standalone (retomada, #7983) nunca passa pelo Passo -3 de /diaria-5-publicacao quando o editor não a encadeou; sem isso §6b-site pode rodar com código defasado e reproduzir o exit 3 do #8786/#8684 mesmo já tendo o fix de #8636 em origin/master. | #8786 |

---

_Para adicionar nova invariant_: criar função `(editionDir) => InvariantViolation[]` em `scripts/lib/invariant-checks/stage-{N}.ts`, registrar em `STAGE_N_RULES`, e re-rodar este script.
