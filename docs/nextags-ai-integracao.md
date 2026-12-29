# NexTags AI: superfície de integração e decisão de custo (#14918)

> **Teste encerrado em 28/12/2026.** A NexTags foi cancelada: 0 assinantes da
> diária e 2 inscrições na aula desde 06/12. O código (passo §6e-nextags,
> scripts, cliente da API e a skill de conferência de DM) foi retirado na #17594.
> O texto abaixo é registro histórico. Seguem no ar `diar.ia.br/edicao` e os
> emissores `nextags` do `utm-registry.ts`.

Primeira etapa da #14918: levantar o que a NexTags AI (nextags.com.br) oferece
de integração oficial, onde isso encaixa no código e qual métrica decide se a
assinatura fica depois do teste. Os casos de uso já foram escolhidos pelo
editor na issue (comentário de 06/12/2026): (1) captação por comentário/DM no
Instagram, com o lead virando assinante no Kit com UTM própria; (2) entrega da
edição do dia no chat. WhatsApp fica fora.

Este documento é só levantamento. Não tem código de integração e não decide
nada que seja do editor.

**Consulta feita em 06/12/2026**, só em páginas públicas: site institucional,
central de ajuda (GitBook, lida pela versão `.md` de cada artigo) e o
repositório público da skill que a própria central de ajuda indica. Esse
primeiro levantamento não leu a área logada (`app.nextagsai.com.br`), por
regra da unidade e pelo princípio de ToS do `CLAUDE.md`. As leituras feitas
depois dentro da conta estão datadas nas seções "Referência da API" (Swagger,
06/12/2026) e "Comentários QUIZ e AULA" (estado do painel, 07/12/2026).

## Resumo

| Pergunta | Resposta | Fonte |
|---|---|---|
| Existe API oficial? | Sim, por chave de API gerada em Configurações. O plano Standard lista "API, webhooks e catálogo". | [valores](https://nextags.com.br/valores/), [chave de API](https://ajuda.nextags.com.br/configuracoes/como-gerar-e-usar-uma-chave-de-api-na-nextags) |
| A referência da API é pública? | **Não.** A página pública de desenvolvedores só orienta; a referência abre pelo botão "Saber Mais" dentro da plataforma. | [desenvolvedores/api](https://nextags.com.br/desenvolvedores/api/) |
| URL base, header de auth, endpoints, rate limit, paginação | **Não confirmado.** O artigo da chave diz só que a doc tem "conta, contato, pipelines e mais" e um teste de leitura de contato. | [chave de API](https://ajuda.nextags.com.br/configuracoes/como-gerar-e-usar-uma-chave-de-api-na-nextags) |
| Webhooks (saída da NexTags para nós) | **Não confirmado.** Aparecem como item do plano e no guia de implementação ("fluxos via webhooks", feitos pelo time de integrações da NexTags, SLA de até 10 dias úteis). Nenhuma página pública descreve eventos, formato ou assinatura. | [valores](https://nextags.com.br/valores/), [guia de implementação](https://ajuda.nextags.com.br/implementacao/guia-completo-de-implementacao-nexttags-etapas-conexoes-suporte-e-boas-praticas) |
| Automação de comentário no Instagram com palavra-chave | **Sim, configurada no painel, sem API.** | [automação de comentários](https://ajuda.nextags.com.br/ferramentas/como-automatizar-comentarios-no-facebook-e-instagram-na-nextags) |
| Integração nativa com Kit, Zapier, Make ou n8n | Não encontrada. As integrações citadas são IAs (OpenAI, Gemini), Google Sheets, Google Ads e e-commerce (Shopify, Bling). | [configurações](https://ajuda.nextags.com.br/configuracoes/visao-geral-conheca-a-area-de-configuracoes-da-nextags), [chave de API](https://ajuda.nextags.com.br/configuracoes/como-gerar-e-usar-uma-chave-de-api-na-nextags) |

**Consequência prática:** os dois casos de uso escolhidos cabem no que o painel
já faz (automação de comentário + palavra-chave + link com UTM). Nenhum deles
exige a API da NexTags no caminho mínimo. A API só entra se o editor quiser
alimentar o bot com conteúdo do dia (caso 2, opção B abaixo), e aí a
referência precisa ser lida dentro da conta primeiro.

## O que a NexTags oferece (fontes oficiais)

### Produto

- Plataforma de atendimento, CRM e automação com IA que centraliza WhatsApp,
  Instagram, Messenger, TikTok e Telegram numa caixa de entrada; IA e equipe
  humana atuam no mesmo atendimento.
  Fonte: <https://nextags.com.br/>
- Razão social na política de privacidade: "NEXTAGS CRM E CHAT BOT LTDA".
  CNPJ não aparece nas páginas consultadas.
  Fonte: <https://nextags.com.br/politica-de-privacidade/>

### Instagram: automação de comentários (o que serve ao caso 1)

Artigo oficial (o conteúdo é um vídeo Loom; o texto descreve as opções):

- vale para todas as publicações ou para uma postagem específica;
- depois do comentário, manda **mensagem privada** (texto) ou inicia um
  **fluxo de conversa**;
- responde publicamente ao comentário, com uma ou mais variações de texto;
- filtra por palavra-chave com a opção "contém";
- oculta comentários com palavras específicas;
- comportamento: responder só a contatos novos, **só uma vez por usuário**,
  curtir o comentário, rastrear marcações;
- tempo de resposta imediato ou aleatório.

Fonte: <https://ajuda.nextags.com.br/ferramentas/como-automatizar-comentarios-no-facebook-e-instagram-na-nextags>

Isso bate com o que a Meta permite e que a #14707 levantou: *private reply*,
uma mensagem por comentário, em até 7 dias do comentário
(`docs/convite-novos-seguidores-14707.md`, seção Instagram). A conexão do
Instagram na NexTags passa pela Página do Facebook (ID da página), ou seja,
pela API da Meta, não por automação de navegador.
Fonte: <https://ajuda.nextags.com.br/configuracoes/como-configurar-o-instagram-como-canal-de-atendimento-na-nextags>
Se a NexTags é Tech Provider aprovado pela Meta e com quais permissões: **não
confirmado**.

### Palavras-chave e fluxos (o que serve ao caso 2)

- **Palavras-chave** (IA Hub): palavras ou frases que disparam um fluxo ou uma
  mensagem pronta, sem passar pela IA.
  Fonte: <https://ajuda.nextags.com.br/ia-hub/visao-geral-conheca-a-area-de-ia-hub-da-nextags>
- **Fluxos de conversa**: blocos Enviar Mensagem (texto, imagem, vídeo,
  arquivo, modelo, cartão), Ações, Condição (etiquetas, campos, idioma),
  Dividir Tráfego (teste A/B por porcentagem) e Esperar. Fluxo precisa ser
  publicado para valer.
  Fonte: <https://ajuda.nextags.com.br/fluxos-de-conversa/visao-geral-guia-completo-da-area-de-fluxos-de-conversa>
- **Campos**: campos do sistema (`{{email}}`, `{{username}}`,
  `{{user_source}}`, `{{last_ref}}`, `{{last_fb_comment}}`,
  `{{last_post_id}}`, `{{ig_follow_business}}` etc.), campos de conta e campos
  personalizados (texto até 10.000 caracteres; campo de conta de texto longo
  até 16 milhões). `{{api_key}}` e `{{user_id}}` são citados como usados em
  "interações com API".
  Fonte: <https://ajuda.nextags.com.br/campos-personalizados/campos-personalizados-campos-do-sistema-e-entrada-do-usuario>
- Limites de mídia no Instagram: imagem png/jpeg/gif até 8 MB, vídeo até 25
  MB, **documento não é aceito** (a edição não vai como PDF no Instagram;
  vai como link).
  Fonte: <https://ajuda.nextags.com.br/configuracoes/tipos-de-arquivos-e-limites-nos-canais>

### API

- A chave é gerada em Configurações > Chave de API > Gerar. O botão "Saber
  Mais" abre a documentação completa, com chamadas de conta, contato e
  pipelines; o vídeo testa a chave lendo um contato.
  Fonte: <https://ajuda.nextags.com.br/configuracoes/como-gerar-e-usar-uma-chave-de-api-na-nextags>
- A página pública de desenvolvedores recomenda definir o evento e os dados,
  conferir o recurso documentado, proteger a credencial e testar sucesso e
  erro, mas não publica endpoint nenhum.
  Fonte: <https://nextags.com.br/desenvolvedores/api/>
- A central de ajuda expõe um servidor MCP de **documentação**
  (`https://ajuda.nextags.com.br/~gitbook/mcp`) e um índice `llms.txt`. São
  busca nos artigos de ajuda, não acesso aos dados da conta.
  Fonte: <https://ajuda.nextags.com.br/llms.txt>
- A skill oficial para Claude Code (`guiipego/nextags`, indicada pela
  central) só monta textos de agente de IA para colar no painel. Ela avisa
  que parte da central de ajuda descreve versões anteriores da plataforma
  (ex.: "JSON Agente"), então artigo antigo não é prova do comportamento
  atual.
  Fontes: <https://ajuda.nextags.com.br/ia-hub/como-instalar-a-skill-da-nextags-no-claude-code-e-criar-seu-agente-de-ia>,
  <https://github.com/guiipego/nextags> (`plugins/nextags/skills/criar-agente-ia/references/nextags-plataforma.md`, seção 12)

## Termos de serviço e privacidade

Termos (última atualização 15/10/2026,
<https://nextags.com.br/termos-de-servico/>); as seções não são numeradas:

- **API e automação por terceiros:** os termos não tratam do assunto. Não há
  proibição nem permissão explícita de uso da API; a chave é recurso do plano.
- **Uso aceitável:** veda "atividades ilegais ou prejudiciais"; o cliente
  responde pelo conteúdo que cria ou compartilha. Os termos não citam spam
  nem as políticas da Meta. As regras da Meta valem de qualquer jeito pela
  conta do Instagram conectada.
- **Cancelamento:** a qualquer momento em configurações > faturamento. A issue
  cita o portal da Stripe (billing.stripe.com), por onde veio o recibo; os
  termos não citam a Stripe.
- **Reembolso:** direito de arrependimento em 7 dias (CDC), por e-mail ao
  suporte indicado nos termos, com assunto "REEMBOLSO". No caso do editor, assinado
  em 03/12/2026, o prazo vai até ~10/12/2026 e só cobre o R$ 1,00 pago;
  irrelevante na prática.
- **Período de teste:** os termos não falam de teste; o site anuncia "teste
  gratuito de 30 dias". O que vale para o editor é o recibo: cupom `30FREE`,
  R$ 1,00 no 1º ciclo (03/12/2026 a 03/01/2027), depois R$ 147,00/mês.
- **Faixas de contatos:** subir de faixa no meio do mês gera cobrança
  proporcional (pro rata), uma por faixa ultrapassada; descer de faixa só vale
  no ciclo seguinte.
- **Suspensão:** a NexTags pode suspender ou encerrar o acesso "com ou sem
  justa causa ou aviso".
- **Foro:** leis brasileiras, tribunais no Brasil (cidade não indicada).

Privacidade (última atualização 03/04/2026,
<https://nextags.com.br/politica-de-privacidade/>): o cliente responde pelos
dados pessoais de terceiros que coloca na plataforma; exportação em formato
estruturado é direito previsto; exclusão de dados por e-mail em até 30 dias.
O texto não define a NexTags como operadora dos contatos do cliente nem nomeia
encarregado (DPO). **Não confirmado** onde os dados ficam hospedados.

Para o projeto, o ponto de ToS do `CLAUDE.md` está atendido nos dois casos de
uso: a NexTags fala com o Instagram pela API da Meta, e do nosso lado não há
automação de navegador nem scraping. A API da NexTags, se usada, é oficial e
autenticada por chave.

## Custo

| Item | Valor | Fonte |
|---|---|---|
| Plano Standard | R$ 147,00/mês, até 2.500 contatos | [valores](https://nextags.com.br/valores/) |
| Ciclo atual | R$ 1,00 (cupom `30FREE`), 03/12/2026 a 03/01/2027 | recibo Stripe nº 2891-1855, citado na issue |
| Por ano, depois do teste | R$ 1.764 | 12 x R$ 147 |
| Faixas acima | preço por faixa de contatos, até 500 mil; acima disso, Enterprise sob proposta. Os valores das faixas acima de 2.500 não aparecem na página | [valores](https://nextags.com.br/valores/), [cobrança](https://ajuda.nextags.com.br/configuracoes/entenda-a-cobranca-da-nextags-por-numero-de-contatos-e-a-prorrogacao-de-valores) |
| Custos à parte | canal, mensagem e provedor de IA cobrados separadamente (a IA usa chave própria da OpenAI ou do Gemini) | [valores](https://nextags.com.br/valores/) |

Duas observações de custo:

- **Todo lead vira contato.** Quem comenta e recebe a DM entra na base da
  NexTags e conta para a faixa. Se a captação funcionar bem, a faixa de 2.500
  pode estourar e o preço sobe por pro rata.
- **Os dois casos de uso não precisam de IA.** Automação de comentário e
  palavra-chave rodam sem agente de IA, então não há custo de OpenAI/Gemini
  se o editor não ligar o agente.

R$ 1.764/ano passa muito do limiar de ~US$ 50/ano do princípio "Zero custo
recorrente", então a manutenção precisa de métrica (abaixo).

## Encaixe sugerido no código, por caso de uso

Mapa escrito antes da implementação. O que de fato entrou está em
"Implementado (#14918, etapa 2)" e em "Referência da API", abaixo: a opção A e
a opção B do caso 2, esta última na Etapa 6 (#14980).

### Caso 1: comentário com palavra-chave vira DM com link de assinatura

**Caminho mínimo, sem API:** configurar no painel a automação de comentários
(palavra-chave com "contém", uma vez por usuário) mandando DM com o link de
cadastro com UTM própria. O lead não digita e-mail no chat: ele toca o link e
se cadastra no formulário de sempre, que já grava `utm_source`/`utm_medium`
nos custom fields do Kit (`subscribeToKit` em `workers/poll/src/subscribe.ts`).
A atribuição sai de graça pelo caminho que já existe.

Toques no repo:

- `scripts/lib/shared/utm-registry.ts`: registrar o triplo novo (ex.:
  `utm_source=instagram&utm_medium=nextags`, com `utm_campaign` por
  palavra-chave ou post), para o `/utms` e o
  `scripts/count-subscriptions-by-utm.ts` enxergarem a origem. Como o link
  mora no painel da NexTags e não num arquivo do repo, o modelo mais próximo
  é `EXTERNAL_UTM_SURFACES` (link aplicado num painel de terceiro, com
  `panelUrl`/`field`/`appliedAt`), hoje usado pelos slots de bio; conferir se
  ele aceita uma superfície de DM antes de criar estrutura nova. Antes de
  colar o link no painel, `npx tsx scripts/check-utm-coverage.ts --text "..."`.
- CTA na legenda ("comente X e receba o link"): `scripts/lib/social-cta-lines.ts`.
  O guard `scripts/lib/comment-delivery-promise.ts` (#8681) existe justamente
  porque o projeto não tinha como cumprir essa promessa; com a NexTags ligada
  ele vai disparar. Hoje é só `warning` (Stage 4 e `publish-instagram.ts`,
  rebaixado no #8848), então não bloqueia, mas o docblock e o aviso precisam
  ser revistos quando o CTA entrar.
- Credencial: nenhuma no caminho mínimo.

**Captura de e-mail no chat (não recomendada agora):** o fluxo da NexTags
guarda `{{email}}`, mas levar esse e-mail ao Kit exige webhook de saída da
NexTags ou leitura periódica de contatos pela API, e os dois dependem de
detalhes **não confirmados** em fonte pública. Também pula o DOI do Kit, que o
formulário garante. Se um dia entrar: Worker novo em `workers/`, no padrão do
`workers/meta-leads` (#7769), recebendo o webhook, e chave `nextags` em
`platform.config.json` com o segredo no Doppler.

### Caso 2: o chatbot entrega a edição do dia a quem pedir

Palavra-chave (ex.: "edição") disparando mensagem pronta com link.

- **Opção A, sem API (recomendada):** a mensagem pronta aponta para um link
  fixo que sempre redireciona para a edição mais recente. O site já tem o
  padrão para vídeo (`/video`, #12735, em `workers/site/src/index.ts`); não há
  equivalente para edição hoje. Criar um (ex.: `/edicao`) deixa a mensagem da
  NexTags estática e o link serve também à bio. O link carrega a UTM do
  `nextags`, e o clique se mede no próprio Worker, como o `/video` faz.
- **Opção B, com API:** passo opcional e fail-soft que grava o permalink
  `/p/{slug}` do dia num campo de conta da NexTags, lido pela mensagem pronta
  como `{{campo}}`. Implementada (ver "Referência da API"): a API escreve campo
  de conta, a configuração é só por variável de ambiente no Doppler
  (`NEXTAGS_API_KEY`, `NEXTAGS_EDITION_FIELD_ID`, sem chave em
  `platform.config.json`), e o passo roda na Etapa 6, depois do Schedule e do
  merge da página (#14980), nunca na Etapa 5.

A opção A não acopla a pipeline diária a um fornecedor que pode ser cancelado
em 03/01/2027; a B só vale se a assinatura for mantida.

### Caso fora do escopo: CRM

Sincronizar assinantes e apoiadores do Kit/apoia.se como contatos da NexTags
não foi escolhido pelo editor e aumentaria a faixa de contatos (custo) sem
ganho para a captação.

## Implementado (#14918, etapa 2)

Opção A do caso 2, só no lado do repo, sem API da NexTags (a opção B, com
API, veio depois e está em "Referência da API"):

- `diar.ia.br/edicao` (Worker `workers/site`, miolo em
  `scripts/lib/shared/latest-edition-redirect.ts`): 302 para o permalink do
  primeiro item do `/feed.xml` do próprio site. Sem KV novo e sem passo novo na
  pipeline. Feed ausente ou fora de `https://diar.ia.br/p/{slug}` cai na home.
  Conta o clique por `utm_source` em `counter:edicao:{rede}:{dia}`, com o dia
  civil em BRT (#14980; até então era UTC e o clique das 21:00 às 23:59 BRT
  caía no dia seguinte).
- UTMs registradas em `utm-registry.ts` (`UTM_EMITTERS`): `instagram` /
  `nextags` / `captacao-comentario` (link de cadastro da DM) e `instagram` /
  `nextags` / `edicao-chatbot` (mensagem "edição").
- Os dois links foram colados no painel da NexTags; desde o cancelamento
  (#17594) nenhuma função os gera (#17785), só o registro das UTMs fica.

O que continua com o editor: configurar a automação no painel (palavra-chave,
texto da DM, posts), colar os dois links acima e decidir manter ou cancelar até
03/01/2027 com a métrica abaixo.

## Comentários QUIZ e AULA (#15001)

Quem comenta uma palavra-chave num post do Instagram, ou a manda por DM, recebe
por DM o link correspondente. No TikTok o caminho é só a DM: o painel não tem
automação de comentário do TikTok, e desde 10/12/2026 (#15217) os posts QUIZ e
AULA do TikTok pedem "Manda QUIZ/AULA na DM" (ver "Palavras-chave por DM"
abaixo). Um emissor UTM por palavra e por rede em
`utm-registry.ts` (`UTM_EMITTERS`, ids `{rede}-nextags-{palavra}-15001`), com
`utm_medium=nextags` e a palavra no `utm_campaign`, para não colapsar com a
captação nem com a mensagem "edição". Links para colar no painel
(`nextagsKeywordLink(palavra, rede)` em
`scripts/lib/shared/latest-edition-redirect.ts`):

| Palavra | Rede | Link |
|---|---|---|
| `QUIZ` | Instagram | https://diar.ia.br/quiz/nivel-ia?utm_source=instagram&utm_medium=nextags&utm_campaign=quiz-nivel-ia |
| `QUIZ` | TikTok | https://diar.ia.br/quiz/nivel-ia?utm_source=tiktok&utm_medium=nextags&utm_campaign=quiz-nivel-ia |
| `AULA` | Instagram | https://diar.ia.br/evento/delegueclaude?utm_source=instagram&utm_medium=nextags&utm_campaign=aula-delegueclaude |
| `AULA` | TikTok | https://diar.ia.br/evento/delegueclaude?utm_source=tiktok&utm_medium=nextags&utm_campaign=aula-delegueclaude |

A UTM chega até a inscrição: o quiz repassa `utm_source`, `utm_medium` e
`utm_campaign` ao link da aula (com `-quiz-nivel` no `utm_content`); o
formulário da aula manda a URL inteira no `referrer` do Kit dos cursos; e,
depois da inscrição, `/evento/delegueclaude/confirme` recebe a mesma query
string. Nenhum dos dois links leva ao cadastro da diária, então os emissores
saem com `noSignupExpected` e o `/utms` não acusa falta de conversão.

Estado no painel (07/12/2026): as automações "QUIZ nivel-ia" e "AULA
delegueclaude" estão ativas (qualquer post ou reel, "contém a palavra", DM com o
link de Instagram). A "Link diar.ia.br" é a automação genérica da captação
(caso 1 acima: a DM com o link de cadastro, `captacao-comentario`); ela ignora
comentários com `quiz` ou `aula`, para não mandar duas DMs. O Instagram
conectado na NexTags é o **@vjpixel**, não o @diar.ia.br: as três regras valem
para os posts do @vjpixel, por decisão do editor. O canal TikTok aparece como
conectado, mas Ferramentas só oferece automação de comentários do Instagram.

### Palavras-chave por DM (10/12/2026, #15217)

Sem automação de comentário do TikTok, o @diar.ia.br no TikTok passou a ser
atendido por DM com palavra-chave:

- Posts do TikTok (publicados pela Buffer): QUIZ (`6b1a1bfce61d3cb91f2cfbcb`,
  enviado 10/12) e AULA (`6b1a1c08ea9a707d393f6eed`, agendado 10/12 15:00
  BRT), com arte e legenda trocadas para "Manda QUIZ/AULA na DM".
- AI Hub, Palavras-chave: `QUIZ` dispara o fluxo **"QUIZ por canal"** e `AULA`
  o fluxo **"AULA por canal"**. Cada fluxo tem uma Condição `Canal atual É
  TikTok`: o ramo TikTok manda o link com `utm_source=tiktok`; o ramo "senão"
  (Instagram @vjpixel, webchat e qualquer outro canal) manda
  `utm_source=instagram`. Nos dois ramos `utm_medium=nextags` e o
  `utm_campaign` da tabela acima, sem mudança.
- A palavra-chave vale por DM em qualquer canal conectado, inclusive no
  @vjpixel: DM "QUIZ" ou "AULA" no Instagram recebe o link de Instagram, como o
  comentário.

Os links são os mesmos da tabela acima (`nextagsKeywordLink`); muda só o
caminho de entrega no TikTok (DM, não comentário). Teste feito: no webchat da
NexTags o ramo "senão" respondeu com a UTM de Instagram. Falta o teste real
de outra conta (ação do editor, #15217): DM "QUIZ" ao @diar.ia.br no TikTok
deve voltar com `utm_source=tiktok`; comentário "QUIZ" e DM "AULA" no
@vjpixel devem voltar com `utm_source=instagram`. O ramo TikTok é a origem da
medição desses posts e ainda não foi validado de ponta a ponta.

O `utm_source=instagram` não separa @vjpixel de @diar.ia.br: o clique e o
cadastro das três automações saem com o mesmo triplo nas duas contas. Se o
canal passar para o @diar.ia.br, registrar aqui a data da troca, para a medição
de antes e depois ser separada por data.

## Referência da API (lida dentro da conta, 06/12/2026)

Swagger 1.1 em `app.nextagsai.com.br/api/swagger/`. Base
`https://app.nextagsai.com.br/api/`, auth por header `X-ACCESS-TOKEN`. Há
contatos (criar, tags, campos, enviar texto ou fluxo), campos de conta
(`POST /accounts/bot_fields/{id}` com `value` em form-data), pipelines, agentes,
broadcasts e `GET /accounts/me`. **Não há webhooks de saída no Swagger**, e rate
limit e paginação não são documentados.

Implementado: `scripts/lib/nextags.ts` (cliente mínimo) e
`scripts/nextags-set-edition.ts` (passo §6e-nextags da Etapa 6, opcional e
fail-soft), que grava o permalink da edição no campo de conta. Precisa de
`NEXTAGS_API_KEY` e `NEXTAGS_EDITION_FIELD_ID` no Doppler, que chegam ao
script pelo `.env` do projeto (`loadProjectEnv`; até o #14980 o script não o
carregava e, rodado direto, dizia "NEXTAGS_API_KEY ausente"); `--check` testa a
conexão. Desde o #14980 o passo saiu da Etapa 5 (5c-2b): ali a página `/p/{slug}`
ainda não existia e um `abortar` no gate da Etapa 6 deixava o campo apontando
para uma edição que não sai. O script só grava com o broadcast Kit agendado e o
PR da página mergeado para o mesmo slug (senão `skipped`, e o campo fica com o
link anterior), e grava a URL com a UTM `instagram` / `nextags` /
`edicao-chatbot`.

## Recomendação

**Manter até o fim do teste e cancelar antes
de 03/01/2027, a não ser que a métrica abaixo mostre CAC competitivo.**

(Nota de 06/12: a API virou opcional e fail-soft, hoje no passo §6e-nextags da Etapa 6 (#14980); a recomendação de cancelar sem a métrica segue valendo, e o passo não cria dependência obrigatória.)

Por quê:

1. O teste já está pago (R$ 1) e os dois casos de uso rodam pelo painel, só
   com um link com UTM. Medir custa quase nada.
2. A NexTags não destrava nada que a API da Meta negue: o *private reply* a
   comentário é o mesmo recurso que a #14707 desenhou para um Worker próprio,
   com custo recorrente zero. O que a NexTags vende aqui é tempo de construção
   e o painel, não capacidade nova.
3. A referência da API não é pública, e investir em integração antes da
   decisão de custo cria dependência de um fornecedor que pode sair em quatro
   semanas.

**Métrica para a decisão (até ~30/12/2026):**

- **Assinantes por origem:** novos assinantes no Kit com
  `utm_medium=nextags`, contados por `scripts/count-subscriptions-by-utm.ts`
  (ou o `/utms` do Studio), na janela de teste.
- **Inscrições na AULA (#15012):** a inscrição em `/evento/delegueclaude` vai
  para o form `10285964` da conta Kit dos CURSOS, não para a conta da diária,
  então não entra na contagem de assinantes acima. O mesmo
  `npx tsx scripts/count-subscriptions-by-utm.ts` (ou `--json`, campo
  `kit_cursos`) lê, depois da diária e numa tabela à parte, os forms de
  `platform.config.json` → `kit_cursos.utm_forms` com a
  `KIT_CURSOS_API_KEY`. A UTM sai do `referrer` que a página manda no POST
  (a URL com a query string, ou as UTMs guardadas pelo quiz), lida em
  `referrer_utm_parameters` com a query string do `referrer` de reserva. A
  linha `instagram/nextags/aula-delegueclaude` (ou `tiktok/...`) é a
  inscrição vinda da DM; quem passou pelo quiz antes chega com a UTM do quiz
  (`.../quiz-nivel-ia`). Conta todo inscrito do form, inclusive quem
  cancelou depois. Sem a key, o script avisa no stderr e segue só com a
  diária; `--sem-cursos` pula essa leitura.
- **Leads:** contatos novos criados pela automação na NexTags (dado do painel,
  lido pelo editor). A razão assinantes/leads mostra se a DM converte.
- **CAC mensal:** R$ 147 dividido pelos assinantes `nextags` de 30 dias. Não
  há teto fixo de CAC desde 260814 (#5235); "o custo ranqueia". Comparar com o
  CAC dos canais pagos medido no mesmo período (`/diaria-ads-relatorio`). Se o
  CAC da NexTags for pior que o dos canais pagos, cancelar. Se o volume de
  leads mostrar que o formato funciona, a alternativa é construir o Worker
  próprio da #14707 e não pagar a mensalidade.
- **Ressalva:** a unidade de qualidade do projeto é LEITOR
  (`docs/definicao-leitor.md`), não cadastro. Três semanas não bastam para
  medir leitor de quem entrou no fim de dezembro; registrar a métrica de
  cadastro agora e conferir leitor em janeiro, se a assinatura ficar.

## O que fica para o editor

1. Testar as automações QUIZ e AULA (#15001) de outra conta, inclusive a DM
   "QUIZ" ao @diar.ia.br no TikTok (#15217), e decidir se o canal Instagram
   passa para o @diar.ia.br.
2. Na captação (caso 1, automação "Link diar.ia.br"): revisar a palavra-chave
   e o texto da DM, que são mensagem pública da marca. QUIZ e AULA já têm
   palavra e texto definidos.
3. Decidir se o CTA "comente X" entra na legenda diária e em quais posts.
4. Decidir manter ou cancelar até 03/01/2027 com a métrica acima.

## Pontos não confirmados

- Rate limit, paginação e versionamento da API (URL base, header e endpoints
  foram lidos na conta em 06/12/2026: ver "Referência da API").
- Webhooks de saída como recurso self-service: o Swagger não os tem; as fontes
  públicas só citam webhooks como item do plano e como serviço do time de
  integrações da NexTags.
- TikTok (#15001): não há automação de comentário para TikTok em Ferramentas
  (o caminho em uso é a DM com palavra-chave, #15217); se o canal é cobrado à
  parte.
- Status da NexTags como Tech Provider da Meta e as permissões que o app dela
  pede no Instagram.
- Preço das faixas acima de 2.500 contatos.
- CNPJ e local de hospedagem dos dados.
