# Convite a novos seguidores: viabilidade por rede (#14707)

Fase 0 da #14707: conferir, rede por rede, se a API oficial (1) avisa quando
alguém passa a seguir a conta e (2) deixa a conta mandar uma mensagem privada
a essa pessoa sem ela ter escrito antes. A regra "Nunca correr risco de ToS"
do `CLAUDE.md` tira de cena automação de navegador, scraping e endpoint não
oficial, então só entra o que a documentação oficial descreve.

Este documento é só investigação. Não implementa envio, não escolhe canal e
não decide texto do convite: essas três coisas são do editor (critérios de
aceite da issue).

**Consulta feita em 03/12/2026**, nas páginas oficiais linkadas em cada linha.
Onde a página oficial recusou leitura automática (o X devolveu 403), o texto
veio do índice de busca e está marcado como tal.

## Resumo

| Rede | Evento "novo seguidor" pela API? | Mensagem proativa pela API? | Veredito para "seguiu, recebe DM" |
|---|---|---|---|
| Instagram | Não | Não: só depois que a pessoa escreve (janela de 24h) | Inviável. Viável a variante ativada pela pessoa |
| Facebook (Página) | Parcial: webhook `feed` avisa curtida de Página só abaixo de 10 mil curtidas | Não: seguir/curtir não abre a janela de 24h | Inviável. Viável a variante ativada pela pessoa |
| Threads | Não | Não existe DM na API | Inviável |
| LinkedIn (página) | Não (só contagem agregada de seguidores) | Não (Messages API é de membro para conexão, só parceiros) | Inviável |
| X | Sim (`follow.follow` na X Activity API) | Tecnicamente sim (`DM Interaction: Create`), mas a regra de automação proíbe DM automática não solicitada | Tecnicamente possível, barrado pela política |
| YouTube | Não (só lista de inscritos públicos, por consulta) | Não existe recurso de mensagem na Data API | Inviável |
| TikTok | Não encontrado na doc oficial | Business Messaging só responde a quem escreveu antes | Inviável |

O "DM para todo novo seguidor" literal não tem caminho dentro dos termos em
nenhuma das sete redes. O X é o único onde a API faria, e é justamente onde a
regra de automação diz que seguir não é pedir mensagem.

## Detalhe por rede

### Instagram

- **Evento de seguidor: não existe.** A matriz oficial de campos de webhook
  lista 15 campos (`comments`, `live_comments`, `mentions`, `message_echoes`,
  `message_reactions`, `messages`, `messaging_handover`, `messaging_optins`,
  `messaging_policy_enforcement`, `messaging_postbacks`, `messaging_referral`,
  `messaging_seen`, `response_feedback`, `standby`, `story_insights`), nenhum
  de seguidor.
  Fonte: <https://developers.facebook.com/documentation/instagram-platform/webhooks/fields>
- **Mensagem proativa: não.** A doc da Messaging API diz que o app só pode
  mandar mensagem "only after an Instagram user has sent your app user's
  Instagram professional account a message", dentro da janela padrão de 24h
  (7 dias quando a conversa nasce de anúncio Click-to-Direct; 7 dias com a tag
  Human Agent, só para resposta humana).
  Fonte: <https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/messaging-api>
- **O que existe, ativado pela pessoa:**
  - *Private reply* a comentário: uma mensagem por comentário, em até 7 dias
    do comentário (em Live, só durante a transmissão); mensagens seguintes só
    se a pessoa responder, dentro de 24h. Vale para post, reel, story, Live e
    anúncio. Webhook `comments`. Permissões, com Instagram Login:
    `instagram_business_basic` e `instagram_business_manage_comments`.
    Fonte: <https://developers.facebook.com/docs/instagram-platform/private-replies>
  - *Ice breakers*: até 4 perguntas prontas na abertura do DM, configuradas
    via `messenger_profile`; o toque chega como `messaging_postbacks` e o app
    responde. Permissões `instagram_business_basic` e
    `instagram_business_manage_messages`. A doc diz que não aparecem no
    desktop.
    Fonte: <https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api/ice-breakers>
  - Link `ig.me/{usuario}?ref=...`: abre a conversa; em conversa nova o `ref`
    chega quando a pessoa toca um ice breaker ou escreve, e a partir daí a
    janela de 24h vale. Serve para o link na bio ou nos posts carregar a
    origem.
    Fonte: <https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api/ig-me>

### Facebook (Página)

- **Evento de seguidor: parcial.** Nenhum campo de webhook de Página é
  dedicado a seguidor. O campo `feed` cobre "nearly all changes to a Page's
  feed, such as Posts, shares, likes, etc.", tem `follow` no enum de `verb` e
  avisa que "Notifications for Page likes will only be sent for Pages that
  have fewer than 10K likes". A página não confirma o formato exato do evento
  de curtida/seguida de Página; isso só se confirma com payload real.
  Fonte: <https://developers.facebook.com/docs/graph-api/webhooks/reference/page>
- **Mensagem proativa: não.** A política do Messenger abre a janela padrão a
  partir de uma ação do usuário de mensagem; seguir ou curtir a Página não está
  entre elas. Fora da janela só há tags para casos aprovados, Sponsored
  Messages (para quem já tem conversa aberta), notificação única (exige pedido
  explícito da pessoa) e news messages (sem conteúdo promocional, só Páginas
  registradas no NPI). Mesmo recebendo o aviso de curtida, a Página não pode
  escrever para a pessoa.
  Fonte: <https://developers.facebook.com/docs/messenger-platform/policy/policy-overview>
- **O que existe, ativado pela pessoa:** private reply a comentário (mesma
  janela de 7 dias), link `m.me` com `ref` e os plugins de opt-in, todos
  citados na mesma página de política.

### Threads

- **Evento de seguidor: não.** Os webhooks cobrem só os tópicos `moderate`
  (`replies`, `delete`) e `interaction` (`mentions`, `publish`).
  Fonte: <https://developers.facebook.com/docs/threads/webhooks>
- **Mensagem: não.** A visão geral da API lista publicação, leitura de mídia e
  perfil, moderação de respostas, menções, insights, webhooks, busca por
  palavra-chave e embeds. Não há DM.
  Fonte: <https://developers.facebook.com/docs/threads>

### LinkedIn (página)

- **Evento de seguidor: não.** `organizationalEntityFollowerStatistics`
  devolve só contagens (vitalícias por faceta demográfica ou ganho por
  dia/semana/mês), nunca quem seguiu.
  Fonte: <https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/follower-statistics>
  As notificações de página (`ORGANIZATION_SOCIAL_ACTION_NOTIFICATIONS`)
  têm as ações `LIKE`, `COMMENT`, `SHARE`, `SHARE_MENTION`, `ADMIN_COMMENT`,
  `COMMENT_EDIT` e `COMMENT_DELETE`. Nenhuma de seguidor.
  Fonte: <https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-social-action-notifications>
- **Mensagem: não.** A Messages API serve a membro escrevendo para conexões
  de 1º grau, com uso "restricted to approved partners". A central de ajuda
  diz que admin de página só manda mensagem a quem escreveu para a página
  antes.
  Fontes: <https://learn.microsoft.com/en-us/linkedin/shared/integrations/communications/messages>,
  <https://www.linkedin.com/help/linkedin/answer/a1356464> (esta página da
  central de ajuda não foi aberta direto: o trecho veio do índice de busca; o
  veredito não depende dela)

### X

- **Evento de seguidor: sim.** A X Activity API tem `follow.follow` e
  `follow.unfollow` (dispara quando o usuário filtrado segue ou é seguido; o
  qualificador `direction` separa os dois casos), por stream HTTP ou webhook.
  A Account Activity API antiga também tem follows, mas está em
  descontinuação e é Enterprise.
  Fontes: <https://docs.x.com/x-api/activity/introduction>,
  <https://docs.x.com/x-api/enterprise-gnip-2.0/fundamentals/account-activity>
- **Mensagem: a API faz.** `DM Interaction: Create` manda DM por id de
  participante, com token OAuth 2.0 do usuário.
  Fonte: <https://docs.x.com/x-api/direct-messages/manage/introduction>
- **Custo (modelo pay-per-usage, sem assinatura):** `follow.follow` por
  webhook US$ 0,010 por evento; `DM Interaction: Create` US$ 0,015 por envio.
  Cerca de US$ 0,025 por seguidor novo convidado, o que fica abaixo do limiar
  de ~US$ 50/ano do princípio "Zero custo recorrente" até uns 2.000 seguidores
  novos por ano no X.
  Fonte: <https://docs.x.com/x-api/getting-started/pricing>
- **Política: barra o caso.** A página de regras de automação
  (<https://help.x.com/en/rules-and-policies/x-automation>) devolveu 403 à
  leitura automática; o texto abaixo veio do índice de busca dessa URL e
  precisa ser relido no navegador antes de qualquer decisão. Segundo ele, não
  se pode mandar "unsolicited Direct Messages in a bulk or automated manner";
  DM automática só quando "the recipient(s) have requested or have clearly
  indicated an intent on X to be contacted by you via Direct Message", com
  saída fácil; e poder receber DM, por exemplo porque a pessoa segue a conta,
  "does not necessarily mean they have requested or expect to receive
  automated Direct Messages from you". Auto-resposta a quem escreve para a
  conta é uso permitido.

### YouTube

- **Evento de seguidor: não.** `subscriptions.list` com `mySubscribers` ou
  `myRecentSubscribers` devolve, por consulta, só os inscritos que deixaram a
  inscrição pública, até 1.000. Não há push de inscrito novo.
  Fonte: <https://developers.google.com/youtube/v3/docs/subscriptions/list>
- **Mensagem: não.** Os 20 recursos da Data API não incluem mensagem privada;
  o mais perto é comentário público.
  Fonte: <https://developers.google.com/youtube/v3/docs>

### TikTok

- **Evento de seguidor:** nenhuma página oficial encontrada descreve um.
- **Mensagem:** a página oficial do API for Business cita a Business
  Messaging API ("connect directly with TikTok users", "send and receive
  messages in real-time") sem detalhar quem inicia.
  Fonte: <https://ads.tiktok.com/help/article/marketing-api?lang=en>
  A documentação de endpoint do portal não abriu na consulta. Integradores
  (Infobip, Sprinklr, Respond.io, Chatwoot) concordam que a conversa tem de
  ser iniciada pela pessoa, com janela de resposta de 48h, acesso sob
  aprovação e indisponível para contas do EEE, Suíça e Reino Unido. Isso é
  fonte secundária; o veredito "inviável" não depende dela, porque sem evento
  de seguidor o gatilho não existe.

## Desenho recomendado dentro dos termos

Nenhuma rede permite o gatilho "seguiu". O que os termos permitem é o convite
**pedido pela pessoa**, nas redes da Meta, e CTA público nas demais.

1. **Instagram e Facebook: palavra-chave em comentário vira DM com o link.**
   O post diário (ou só o D1) termina com algo como "comente X e receba o
   link para assinar". Um Worker recebe o webhook `comments` (Instagram) e
   `feed` com `item=comment` (Página), confere a palavra-chave, manda **um**
   private reply com o link de assinatura e registra o id do comentário para
   não repetir. Uma mensagem por comentário, dentro de 7 dias, é exatamente o
   que a doc permite.
2. **Instagram: ice breaker "Quero assinar a newsletter".** Configuração única
   pela API (`messenger_profile`), sem código de envio contínuo além de
   responder ao `messaging_postbacks` com o link. Pega quem abre o DM sozinho.
3. **Link `ig.me`/`m.me` com `ref`** na bio e no CTA, para saber de qual
   superfície a conversa veio.
4. **Demais redes (Threads, LinkedIn, YouTube, TikTok, e o X enquanto a
   política seguir como está): CTA de assinatura na bio/descrição e no post
   fixado.** Sem mensagem.
5. **Medição:** link com `utm_source={rede}&utm_medium=dm` (ou o medium que o
   editor escolher) registrado em `scripts/lib/shared/utm-registry.ts`, medido
   em LEITOR (`docs/definicao-leitor.md`), não em cadastro. O teste de CTA
   social da #12038 (`docs/social-signup-cta-test.md`) é a linha de base de
   cadastro por rede.

**Peças que o repo já tem.** `workers/meta-leads` (#7769) já faz o handshake
`GET /webhook` e valida `X-Hub-Signature-256` com o app secret, fail-closed;
o Worker de comentário reaproveita esse padrão. A publicação no Instagram já
usa `instagram_manage_comments` (`scripts/lib/instagram-comment-scope.ts`).
O escopo necessário depende da peça e do tipo de login:

- *Private reply* no Instagram: com Instagram Login, a página de private
  replies pede só `instagram_business_basic` +
  `instagram_business_manage_comments`; com Facebook Login, `instagram_basic`,
  `instagram_manage_comments` e `pages_read_engagement`. Pode bastar o escopo
  de comentários que o repo já usa; o Unified Login exige também
  `instagram_manage_messages`. Confirmar no token real antes de implementar.
- Ice breaker do Instagram: exige `instagram_business_manage_messages`.
- Mensagens pelo Messenger da Página: exige `pages_messaging`.

Escopo de mensagens que o app ainda não tem passa pelo App Review da Meta.

**Custo recorrente estimado:** zero nas redes da Meta (API sem cobrança,
Worker no plano Workers Paid que a conta já tem, segundo a memória do
projeto; não conferido nesta consulta, e pelo volume esperado o free tier
também caberia). No X, ~US$ 0,025 por
seguidor novo, se um dia a política permitir.

## O que fica para o editor decidir

Nada abaixo foi decidido aqui.

1. Quais canais entram: só Instagram, Instagram + Facebook, ou nenhum.
2. A palavra-chave e o texto do convite (mensagem pública da marca, critério
   de aceite da issue).
3. Se o CTA "comente X" entra no post diário (muda a legenda que o leitor vê)
   e em quais destaques.
4. Se vale abrir o App Review da Meta para o escopo de mensagens (prazo e
   exigências da Meta, fora do controle do projeto).
5. X: descartar, ou reler a regra de automação no navegador e decidir se
   algum formato com pedido explícito (ex.: auto-resposta a quem manda DM com
   a palavra) interessa, a ~US$ 0,015 por envio.

## Pontos não confirmados

- Formato do evento de curtida/seguida de Página no webhook `feed` do
  Facebook (a doc não mostra o payload; irrelevante para o desenho, porque
  seguir não abre janela de mensagem).
- Texto atual da regra de automação do X lido direto na página (403 na
  consulta automática).
- Documentação de endpoint da Business Messaging API do TikTok no portal
  oficial (só a página de ajuda abriu).
