# TikTok: carrosséis D1/D2/D3 pela Buffer (Etapa 5, #14859)

Referência do passo §5c-3e de `.claude/agents/orchestrator-stage-5.md`. O
playbook guarda só o que o orchestrator executa (comandos, ramificação
`scheduled`/`failed`/`send_unknown`, regra do `published`); o racional fica
aqui e nos docstrings de `scripts/prep-tiktok-posts.ts`,
`scripts/append-tiktok-published.ts` e `scripts/lib/tiktok-carousel.ts`.

## Por que pelo orchestrator, fora do dispatch paralelo

Mesmo molde do X (§5c-3b, #3994): a Buffer só é alcançável pelo MCP da sessão
de agente (`mcp__claude_ai_Buffer__*`), não de um script Bash. O
`prep-tiktok-posts.ts` faz a parte determinística e devolve a lista exata de
posts; o orchestrator chama `create_post` por item e grava cada resultado com
`append-tiktok-published.ts`. O canal é o mesmo do vertical
(`publishing.shorts.tiktok_buffer_channel_id`, #11515).

## O que o prep já aplica

- **Gate:** `publishing.social.tiktok.enabled=false`, `--skip tiktok` no
  consent da Etapa 5 (`tiktok: "manual"` em `_internal/05-publish-consent.json`)
  ou canal ausente → `enabled: false` com `reason`.
- **Slides tudo-ou-nada** de `06-public-images.json`: faltando qualquer slide,
  o destaque vai para `skipped` com o motivo e uma entry `skipped` no store,
  sem fallback de imagem única (o post de fotos do TikTok exige imagem, então
  também não há só-texto). Arquivo ausente e arquivo ilegível têm motivos
  distintos.
- **Legenda:** o `## dN` de `# Social`, sem markdown, sem "link da bio"
  (#13709), com a linha "Edição completa em diar.ia.br." e as quebras de linha
  já normalizadas. Por isso o orchestrator passa o `text` sem editar.
- **`dueAt`:** mesma grade compartilhada (`computeScheduledAt`,
  `publishing.social.fallback_schedule`). Erro de agendamento grava `failed`
  (`schedule_error: ...`), como no X.
- **Desvio do vertical:** post a menos de 2 h do vertical no TikTok (mesmo
  canal da Buffer, #10819) desvia SÓ no TikTok
  (`clearTikTokDueAtsFromVertical`); as outras redes não mudam. Sai uma linha
  em `notes`. Premissa registrada na PR #14874.
- **Teto de fila do plano free (36 h):** post a mais de
  `TIKTOK_MAX_LEAD_HOURS` do agora é ADIADO — entry `skipped` com
  `reason: "deferred_lead: …"` e WARN no run-log. Rodar o prep de novo depois
  do horário que o `reason` traz (`dueAt − 36 h`); a retomada refaz.
- **Retomada:** entry já `scheduled`/`published`/`draft`/`send_unknown`
  (`RESUME_SKIP_STATUSES`) não volta para `posts`, e o prep nunca grava
  `skipped`/`failed` por cima dela. Um `skipped` com `already …` é essa
  retomada, não um pulo.
- **4º post (Use Melhor, #9568):** `use_melhor` traz `ready`/`skip`/`off` para
  o resumo de §5c-3c. O TikTok leva o carrossel inteiro ou nada.

## Fase 0 da #14859 (comentários de 05/12/2026)

- **Sem `isAiGenerated`:** `metadata.tiktok.isAiGenerated` só vale para vídeo
  na API da Buffer.
- **`status` da Buffer não prova publicação:** o post fica em `sending` com o
  post já no ar. `published` só com o link público do POST no TikTok
  (`externalLink` do `get_post`); link de perfil não conta. Regra em
  `classifyTikTokBufferPost`.
- **`failed` × `send_unknown`:** recusa EXPLÍCITA da Buffer (erro na resposta,
  inclusive fila cheia do plano free) é `failed` com o erro real, sem repostar
  só-texto. Erro de transporte ou chamada sem resposta (timeout, desconexão do
  MCP) é `send_unknown`, porque o post pode existir na Buffer; antes de
  repostar, conferir com `list_posts` no canal.

## Último slide: CTA próprio do TikTok (decisão do editor, 06/12/2026)

O slide de CTA do Instagram diz "Assine pelo link no perfil @diar.ia.br", e a
bio do TikTok não tem link (#13709). No TikTok o último slide é
`carousel_cta_tiktok` ("Assine em diar.ia.br",
`DAILY_CAROUSEL_CTA_TITLE_TIKTOK` em `scripts/lib/daily-carousel-card.ts`),
mesmo kicker, rodapé e layout do CTA de sempre. É UM arquivo por edição
(`04-carousel-cta-tiktok-4x5.jpg`), compartilhado por D1/D2/D3, porque o texto
não depende do destaque:

- gerado no Stage 3 por `gen-carousel-cards.ts` (com o TikTok ligado), com
  carimbo de conteúdo em `_internal/.carousel-cta-tiktok-hash.json`;
- se faltar (edição cujo Stage 3 rodou antes), gerado no upload do 5c-pre
  (`upload-images-public.ts --mode social`), com o guard da fonte de marca;
- falha nos dois pontos é aviso, não erro: só o TikTok é pulado, com o motivo
  (`resolveTikTokCarouselImages`, tudo-ou-nada, sem cair no CTA do Instagram).

Desde o #16031 (briefing de 21/12/2026) o mecanismo é uma tabela rede → variante
(`CAROUSEL_CTA_VARIANTS` em `daily-carousel-card.ts`, gerador em
`lib/carousel-cta-variants.ts`), com o mesmo 1º parágrafo em todas as redes:
TikTok e LinkedIn "Assine em diar.ia.br.", Facebook "O link para assinar está na
legenda deste post.", Instagram e Threads seguem com o slide por destaque
("link no perfil @diar.ia.br"). Cada rede tem seu arquivo
(`04-carousel-cta-{rede}-4x5.jpg`), carimbo e chave (`carousel_cta_{rede}`); sem
o da rede, LinkedIn e Facebook caem no slide padrão com aviso
(`resolveCarouselImageUrls`, opção `ctaNetwork`), o TikTok segue tudo-ou-nada.
O carrossel semanal (retro) não mudou.

O 4º post (Use Melhor) mantém o CTA próprio ("Compartilhe!" + siga), que não
fala de link.

## Carrossel semanal (`/diaria-retro-semanal`, Passo 4b)

`publish-weekly-social.ts` grava em
`data/weekly/{saturday}-{mode}/_internal/06-carousel-urls.json` → `tiktok` a
variante do TikTok (`buildWeeklyTikTokVariant`): os mesmos slides do
Instagram com o CTA `cta_tiktok` no fim, a legenda do Instagram com "link da
bio" trocado (`buildTikTokWeeklyCaption`) e o título da capa. Falha dela grava
`{ error }` e não derruba os outros canais. `prep-weekly-tiktok.ts` lê essa
variante (sem reconstruir a seleção) e devolve os posts para o `create_post`;
o resultado vai para `06-weekly-published.json` com
`append-tiktok-published.ts` (`destaque: "weekly-{mode}"`). O `--reschedule`
do semanal trata o TikTok como o X: não cancela, só avisa.

## Conferência pós-envio

`verify-tiktok-posts.ts` roda no check 0k do Stage 0 seguinte (e à mão no
semanal, com `--published-path`). Para cada entry `scheduled` com
`buffer_post_id`, consulta a Buffer e aplica `classifyTikTokBufferPost`: link
público do post → `published`; erro na Buffer → `failed` (vira achado no 0l);
`sending`/`sent` sem link → segue `scheduled` com nota; `draft`/`needs_approval`
→ nota explícita (o post não sai sozinho); resposta sem status → erro de
consulta. Sai `2` com "Buffer inacessível" quando alguma consulta deu 401/403
(token) ou TODAS falharam: "nada mudou" nesse caso não é conferência. O resumo
separa status mudado, só nota e consulta falha. A escrita é por
`rewriteSocialPosts` (lock), com a rede fora do lock. O `tiktok` continua em
`FIRE_AND_FORGET_PLATFORMS` até uma edição real confirmar que a Buffer devolve
o `externalLink` dos posts de foto: sem ele, todo `scheduled` vencido viraria
alarme falso.

## Quebras de linha da legenda: limitação da plataforma (#15003)

A legenda publicada sai num bloco só, sem as quebras de parágrafo do
`03-social.md`. Não há formato conhecido que as preserve, e o prep segue
mandando as quebras (se um dia o TikTok passar a respeitá-las, nada muda do
nosso lado).

Evidência (leitura na Buffer em 07/12/2026, sem publicar nada):

- **A legenda sai do prep com as quebras.** `buildTikTokCarouselCaption` gera
  `\n\n` entre os blocos: a D2 de 261207 sai com 1006 caracteres e 10 `\n`.
- **A Buffer recebe e guarda as quebras até o envio.** No canal do TikTok, os
  posts ainda `scheduled` (D3 de 261207 e os 4 carrosséis criados em 07/12) guardam 8 a 10
  `\n` no `text`. A Buffer não as remove na criação. No X, o mesmo
  `create_post` da mesma sessão manteve o `\n\n` mesmo depois de enviado.
- **Depois do envio, a Buffer passa a mostrar o texto sem quebras.** D1 e D2 de
  261207 (`sent`) têm 0 `\n`: cada `\n\n` virou um espaço (o `#Inteligencia...`
  da D2 está no índice 939 do texto guardado, 5 antes do 944 da legenda gerada,
  um a menos por separador). O `updatedAt` dos dois é o mesmo instante, bem
  depois do envio: a Buffer regravou o texto com o que veio da plataforma.
  Todos os posts já enviados do canal (verticais e o semanal de 05/12) também
  estão com 0 `\n`.
- **Documentação.** A referência oficial do post de fotos
  ([Content Posting API, photo post](https://developers.tiktok.com/doc/content-posting-api-reference-photo-post))
  só fixa o tamanho de `title` (90) e `description` (4000 runas UTF-16), e não
  fala de formatação. A Buffer também não. Quem publica pela mesma API diz que
  as quebras são ignoradas
  ([Ayrshare](https://www.ayrshare.com/docs/apis/post/social-networks/tiktok.md):
  "TikTok does not currently support line breaks in the post text").

Conclusão: o TikTok descarta as quebras do texto que chega pela API de
conteúdo. O que a legenda já tem para isso é a pontuação final em cada linha
(`ensureTerminalPunctuation`), para o bloco único continuar legível como
prosa. As hashtags aparecem separadas na página porque o TikTok as mostra como
links, não por causa de quebra de linha.

Fica sem teste uma linha "vazia" com caractere invisível (U+2800 ou similar)
entre os parágrafos, que alguns criadores usam no app. Testar exige um post
real; se o editor quiser, a troca é de uma constante
(`TIKTOK_BLOCK_SEPARATOR` em `scripts/lib/tiktok-carousel.ts`).

## Pendência

Conferir na conta, na primeira edição real, o carrossel diário e o semanal
(4:5 com faixas, título do 4º post, CTA novo) e se o `externalLink` vem
preenchido. As quebras de linha já foram conferidas (seção acima).

O check 0k só confere a edição ANTERIOR (`find-last-edition-with-fb.ts`):
carrossel de edição mais antiga que ficou `scheduled` (0k falhou naquele dia,
Buffer fora) não é reconferido sozinho. Até haver varredura de janela, rodar
`verify-tiktok-posts.ts --edition-dir` à mão na edição em questão (achado do
review da PR #14941; não implementado).

## Preflight de status.buffer.com (#16073)

`prep-tiktok-posts.ts` consulta `https://status.buffer.com/api/v2/summary.json` (componentes) e `api/v2/incidents.json` (incidentes; o summary desta página vem sem `incidents`, #17367) antes de devolver os posts (formato Statuspage v2, timeout 5 s por consulta, `scripts/lib/buffer-status-preflight.ts`). Incidente resolvido é ignorado. Se só uma das consultas falhar, vale a outra e o aviso diz o que não foi conferido. Incidente ativo que cite TikTok (ou componente TikTok fora de operação) vira `WARN status.buffer.com ...` em `notes` e o veredito em `buffer_status`; o orchestrator o destaca no resumo da Etapa 5. É SÓ AVISO e fail-soft: falha das duas consultas vira `buffer_status.checked: false` com log no stderr, e nada muda no que é agendado. `--no-status-check` desliga. Origem: pane de TikTok photo posts de 18 a 21/12/2026, que derrubou 6 carrosséis.
