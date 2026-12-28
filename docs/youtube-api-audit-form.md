# Formulário de auditoria do YouTube API Services: não necessário (#15227)

> **Não enviar.** A auditoria não é necessária: o `publishAt` funciona pela API
> sem ela. Medição (comentários da #15227, 28/12/2026): o vídeo `2CIYCzVtzz4`
> subiu pela API em 24/12 às 00:34 como `private` com `publishAt` 15:00, a
> releitura trouxe o horário e o feed público mostra a publicação às 15:00:23
> (horários em UTC). `YOUTUBE_API_PROJECT_AUDITED` passou a `true`. O texto
> abaixo é o registro do que foi preparado em 11/12/2026, caso o Google mude a
> regra.

Respostas campo a campo do formulário oficial "YouTube API Services - Audit and
Quota Extension Form" (https://support.google.com/youtube/contact/yt_api_form),
conferido em 11/12/2026, para o projeto GCP que publica os vídeos do @diariabr.
Decisão do editor de 11/12/2026 na #15227: a sessão prepara tudo e o editor
envia pela conta Google. As respostas estão em inglês, a língua do formulário.

Marcadores usados abaixo:

- **[PRONTO]**: copiar e colar.
- **[EDITOR]**: só o editor sabe ou só ele pode fazer (dado pessoal, jurídico ou
  ação na conta). Nada foi inventado nesses campos.
- **[NÃO VERIFICADO]**: dado derivado do repo que a sessão não conseguiu
  confirmar no console; conferir antes de enviar.
- **[BLOQUEIO]**: a evidência pedida ainda não existe. Ver a #15280.

## Leia antes de enviar: a auditoria pode não ser necessária

1. **O formulário não tem a opção "liberar upload público".** O "Request Type"
   só oferece duas opções: auditoria para pedir **mais cota** ou re-auditoria
   para **manter a cota atual**. O uso do projeto cabe com folga na cota padrão
   (estimativa abaixo, menos de 2 mil das 10 mil unidades/dia), então o pedido
   vai como auditoria de cota sem aumento de cota. É uma combinação aceita pelo
   formulário ("No change / Default quota"), mas não é o caso típico.
2. **A documentação atual diz que o bloqueio não existe.** A página de
   auditoria (https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits,
   lida em 11/12/2026) diz: "Videos uploaded with `videos.insert` from
   unverified API projects are not restricted to private viewing. You don't
   need an audit to upload public or unlisted videos within your default
   quota."
3. **As medições do repo vão na mesma direção.** O `1cmrW1Z7r5s` (subido
   `private` + `publishAt` em 23/10/2026) estava público em 25/10 (#10659,
   comentário 20). O `v1AC7xEk8CY` (10/12/2026) apareceu "Programado" no Studio
   e com `publishAt` na releitura, mas sem saber se o agendamento veio da API
   ou da interface (#15227, comentários 1 a 3).

Conclusão: o caminho mais barato é a medição limpa do `publishAt` no próximo
episódio, já pedida na #15227. Se ela passar, `YOUTUBE_API_PROJECT_AUDITED`
(`scripts/lib/diaria/youtube-video.ts`) é uma premissa desatualizada e a
auditoria fica dispensável. O formulário fica pronto aqui para o caso de a
medição falhar ou de o editor preferir enviar de qualquer forma.

## Antes de enviar: pré-requisitos

| # | O que | Quem | Situação |
|---|---|---|---|
| 1 | Seção sobre o YouTube na política de privacidade (link para a Google Privacy Policy, dados lidos, retenção, revogação) | agente (#15280) | [PRONTO] no ar desde 11/12/2026 (`render-privacy.ts`, âncora `#youtube`, Worker `arquivo` publicado). O parágrafo de retenção mudou com o item 4: no ar depois do próximo deploy do Worker |
| 2 | Seção sobre o YouTube na página `/app` | agente (#15280) | [PRONTO] no ar desde 11/12/2026 (`render-app.ts`, âncora `#youtube`) |
| 3 | Página de termos com link para os Termos do YouTube | agente (#15280) | [PRONTO] no ar desde 11/12/2026 (`render-terms.ts`, rota `/termos`) |
| 4 | Dado de outros canais guardado além de 30 dias (III.E.4.d) | agente (#15280) | [PRONTO] decisão do editor de 11/12/2026: expira em 30 dias da coleta. A pesquisa de títulos de cada edição é reduzida a agregados sem título, canal nem ID de vídeo; a pasta do benchmark de capas (miniaturas, JSON e medição do texto) é apagada inteira. Roda sozinho no início de `youtube-title-research.ts` (Stage 2 de toda edição) e de `youtube-capa-benchmark.ts`; manual: `npx tsx scripts/expire-youtube-third-party-data.ts [--dry-run]`. A amostra versionada (`docs/measurements/youtube-capa-texto-benchmark-2026-11-17.json`) saiu do git; o histórico do git ainda a guarda. |
| 5 | Screenshots das três páginas, da tela de consentimento OAuth e do Studio | editor | depois de 1 a 3 |
| 6 | Screencast do upload até o vídeo no ar (opcional, ver Seção 6) | editor | opcional |

O formulário diz "File upload functionality is simulated" e aceita **um arquivo
de até 10 MB por campo**. Imagens: JPEG/PNG, mínimo 1280x720, com a barra de
endereço do navegador visível e nome descritivo (ex.: `privacy-policy-page.png`).

## Seção 1: Request Type

| Campo | Resposta |
|---|---|
| Select the reason for your request | [PRONTO] `Complete a compliance audit to request for additional quota` (a outra opção é só para quem o YouTube chamou para re-auditoria) |

## Seção 2: Organization and Contact Information

| Campo | Resposta |
|---|---|
| Are you applying | [EDITOR] `As an individual user` ou `As an organization…`. Depende de existir pessoa jurídica dona da diar.ia.br; o repo não registra isso. |
| Your Full Legal Name | [EDITOR] |
| Your Organization's Legal Name | [EDITOR] nome exato do registro, ou `self` se for pessoa física |
| Parent Company Name (if applicable) | [EDITOR] `self`, a empresa controladora, ou vazio |
| Your Organization's Primary Website | [PRONTO] `https://diar.ia.br` |
| Country | [PRONTO] `Brazil` |
| Street Address / City / State/Province / Postal Code | [EDITOR] |
| Category | [PRONTO] `News and Journalism` |
| Organization Size / Type | [EDITOR] provável `Independent Developer/Sole Proprietor` (pessoa física) ou `Startup (fewer than 10 employees)` (empresa) |
| Primary Contact: Name | [EDITOR] |
| Primary Contact: Email | [EDITOR] o e-mail que vai receber o contato do Google. O público do projeto é o `CONTACT_EMAIL` de `workers/arquivo/src/render-privacy.ts`. Usar o da conta dona do projeto GCP facilita a verificação. |
| Primary Technical Contact | [PRONTO] marcar `Same as Primary Contact` |
| Primary Business Contact | [PRONTO] marcar `Same as Primary Contact` |

## Seção 3: Business Model and Google Contacts

**Describe your organization's work as it relates to YouTube** [PRONTO; 2,7 mil
caracteres; mínimo 100, máximo 5.000]. O texto descreve o código com a
expiração de 30 dias do dado de outros canais (#15280, item d).

> diar.ia.br is an independent daily newsletter about artificial intelligence, written in Brazilian Portuguese (https://diar.ia.br). Every edition is accompanied by a short video in which the editor comments on the main story of the day, published on our own YouTube channel, @diariabr (channel ID UCSsppeUnBy6q-4a5hsl5u0w), as a long horizontal video and a vertical Short.
>
> The API Client is an internal tool run by the editor, a single person, from a server we control. All write operations act only on our own channel. With the YouTube Data API it uploads the finished video (videos.insert), sets the custom thumbnail (thumbnails.set), adds or replaces the Portuguese subtitle file (captions.insert, captions.update), schedules the publication time to match the newsletter (status.publishAt), reschedules or cancels it and updates the title, description and description link of our own videos (videos.update), adds the video to our own playlists (playlistItems.insert) and posts the comment with the link to the written edition once the video is public (commentThreads.insert). It reads our own channel, videos, captions and comments (channels.list, videos.list, playlistItems.list, captions.list, commentThreads.list) to confirm the expected state.
>
> About our own channel it also reads, with the YouTube Analytics API, a daily snapshot of performance and, with the YouTube Reporting API, thumbnail impressions and click-through rate: it lists the reporting jobs, creates one job (channel_reach_basic_a1) if it is missing, and downloads its reports.
>
> It also reads public data of other creators' videos, never their accounts, with the YouTube Data API: (1) title research for the day's story (search.list and videos.list), which saves titles, channel names, view counts, duration, language and publication date; (2) an occasional benchmark of thumbnail styles on a fixed list of AI channels (channels.list, playlistItems.list, videos.list), which saves titles, view counts, subscriber counts and a local copy of the thumbnail images of selected videos. This data is used only internally, as input for our own headlines and thumbnails. It is deleted 30 days after collection: the thumbnail benchmark files, including the thumbnail images, are removed entirely, and each title research file is reduced to totals with no video title, channel name or video ID (number of videos, sum and median of view counts, most frequent words).
>
> The value for YouTube viewers is a consistent daily news show in Portuguese, released at the same time as the newsletter, with subtitles and a link to the full written context and sources. The tool is not offered to third parties. It does not download or re-host any YouTube video; the only YouTube files it saves are the thumbnail images described above. Our website embeds our own videos with the standard YouTube player.

| Campo | Resposta |
|---|---|
| Who is your target audience? | [PRONTO] `Internal Users` |
| How does your API Client monetize or generate revenue? | [PRONTO] `Free service (we do not charge users)`. A ferramenta é interna e não é vendida. Se o formulário pedir detalhe, usar também `Other (please specify)`: `Internal tool, not sold or distributed. The newsletter itself is free and supported by voluntary reader contributions.` [EDITOR] conferir se a frase sobre o apoio dos leitores descreve o modelo atual. |
| Conditional: ads ON or WITHIN YouTube content | não aparece (não marcamos publicidade) |
| Do you currently have a designated Google Partner Manager or YouTube Partner Manager? | [EDITOR] provável `No, I do not have a Google representative`. Se houver contato da Google Ads (o projeto anuncia no Google Ads), marcar `Yes, I have a Google Ads representative` e preencher nome e e-mail. |
| How did you first learn about the YouTube Data API? | [PRONTO] `Google Developer Documentation` |
| Content Owner ID(s) | [PRONTO] vazio (não usamos Content Manager) |
| Google Ads Customer ID(s) | [PRONTO] vazio. O campo é para quem gerencia campanhas de terceiros com o próprio Customer ID, e não é o caso. |

## Seção 4: API Client Overview and Access Information

| Campo | Resposta |
|---|---|
| API Client Name | [NÃO VERIFICADO] o nome que aparece na tela de consentimento OAuth do projeto. Proposta: `diar.ia.br publisher`. Tem que bater com o nome do console; `docs/installation.md` registra um nome antigo (`Diar.ia`), conferir lá. |
| Does this API Client name contain the word "YouTube"? | [PRONTO] `No, the name does not contain "YouTube"` (vale para a proposta acima; não usar "YouTube" no nome) |
| Primary Access URL | [PRONTO] `https://arquivo.diar.ia.br/app` (depende do item 2 da tabela de pré-requisitos) |
| Privacy Policy URL | [PRONTO] `https://arquivo.diar.ia.br/privacidade` (depende do item 1) |
| Terms of Service URL (Optional) | [PRONTO] `https://arquivo.diar.ia.br/termos` (depende do item 3; a página ainda não existe) |
| Is your API Client publicly accessible? | [PRONTO] `No` |
| Demo Account Username/Email, Password, Login URL | [PRONTO] vazios. Não há login: a ferramenta roda em linha de comando no nosso servidor. O próprio formulário diz que, sem conta de demonstração, a evidência é o screencast ou o script completo da Seção 6. |
| Special Instructions for Access | [PRONTO] `Internal command-line tool with no user interface or login. It writes only to our own channel (and manages our own channel's reporting job). It also reads public data of other creators' videos (title research and thumbnail benchmark), saving titles, view counts and, in the benchmark, thumbnail images; it does not access their accounts. The complete upload script is public at https://github.com/vjpixel/diaria-studio/blob/master/scripts/publish-youtube.ts (upload logic in scripts/lib/diaria/youtube-upload.ts).` |
| Acknowledgment Required (demo credentials) | [EDITOR] marcar (é obrigatório, mesmo sem conta de demonstração) |

## Seção 5: Use Cases and Quota Extension Details

| Campo | Resposta |
|---|---|
| How many project numbers are you adding? | [PRONTO] `1` |
| Google Cloud Project Number | [NÃO VERIFICADO] `771141185778`. É o prefixo numérico do `GOOGLE_CLIENT_ID` (o OAuth client que o `publish-youtube.ts` usa), que `docs/installation.md` diz ser o número do projeto. Project ID: `gen-lang-client-0315370011` (#10659). Conferir no card "Welcome" do Cloud Console. **Não confundir** com o projeto do Google Ads (`486421567894`, `docs/google-ads-api-setup.md`). |
| Use Case Category (or Categories) | [PRONTO] `Video Uploading & Account Management` e `Internal Company Tool`. Sobre `Analytics & Reporting`: o snapshot diário lê só o nosso canal pela YouTube Analytics API e pela YouTube Reporting API (impressões e CTR da capa, job `diaria-capa-ctr-13192`). Marcar também é mais honesto e pede um screenshot a mais (o JSON do snapshot serve). Recomendação: marcar. |
| Does this API Client require users to sign in with their Google Account (OAuth 2.0)? | [PRONTO] `Yes`. O único usuário é o dono do canal, que deu o consentimento uma vez (`scripts/youtube-oauth-setup.ts`). |
| Derived metrics and data storage agreement | [PRONTO] não preencher. É opcional e serve a quem quer guardar estatística pública por até 36 meses ou criar métrica derivada. O nosso dado de analytics é do próprio canal (Authorized Data, III.E.4.b). |
| Expected API Usage Volume | [PRONTO] `Fewer than 1,000 requests per day` |

**Estimativa de uso** (custos de https://developers.google.com/youtube/v3/determine_quota_cost,
lidos em 11/12/2026), por dia com edição:

| Método | Chamadas/dia | Unidades |
|---|---|---|
| `videos.insert` (cota própria de 100 chamadas/dia) | 2 a 3 (horizontal, Short, episódio de série) | 2 a 3 |
| `captions.insert` / `captions.update` | 1 a 2 | 400 a 900 |
| `thumbnails.set` | 1 | 50 |
| `videos.update` | 0 a 4 | 0 a 200 |
| `playlistItems.insert` | 1 | 50 |
| `commentThreads.insert` | 1 a 2 | 50 a 100 |
| leituras (`videos.list`, `channels.list`, `playlistItems.list`, `commentThreads.list`, `captions.list`) | dezenas | < 200 |
| `search.list` (cota própria de 100 chamadas/dia) | até 3 por rodada da pesquisa (Stage 2, refresh no gate, roteiro) | até ~10 |
| benchmark de capas (manual, esporádico) | quando rodado | até ~84 |

Total abaixo de ~1.500 unidades na cota geral de 10 mil.

**Required Evidence** (uma imagem por campo):

| Campo | O que subir |
|---|---|
| Privacy Policy Screenshots | [BLOQUEIO, depois EDITOR] `https://arquivo.diar.ia.br/privacidade` aberta na seção do YouTube, com a barra de endereço. Hoje a página não tem a seção (#15280). |
| Homepage Screenshot | [BLOQUEIO, depois EDITOR] `https://arquivo.diar.ia.br/app` mostrando o link da Política de Privacidade e a menção ao YouTube. |
| Terms of Service Documentation | [BLOQUEIO, depois EDITOR] `https://arquivo.diar.ia.br/termos` (PNG ou PDF). |

**Conditional Evidence** (um campo só, um arquivo ou link):

- (a) OAuth: a tela de consentimento mostrando os escopos. [EDITOR] o
  screenshot só sai rodando `npx tsx scripts/youtube-oauth-setup.ts` até a tela
  do Google e cancelando antes de aceitar (cancelar não troca o token). Escopos
  pedidos (`scripts/lib/youtube-oauth.ts`): `youtube.upload`,
  `youtube.readonly`, `youtube.force-ssl` e `yt-analytics.readonly`. A
  revogação é pela página de segurança da conta Google
  (https://security.google.com/settings/security/permissions), que a política vai citar.
- (b) Upload: o formulário diz que screenshot estático não basta para upload ou
  ferramenta interna; pede (a) o script completo ou (b) o screencast. Como o
  campo aceita um item só, a recomendação é o link do script:
  [PRONTO] `https://github.com/vjpixel/diaria-studio/blob/master/scripts/publish-youtube.ts`.
  Se o campo exigir arquivo, [EDITOR] um PNG do vídeo agendado no YouTube Studio
  com o título que a API gravou, e o link do script vai na Seção 6.

**Quota Details for Project #1**, endpoints a marcar [PRONTO], só os que o
código usa hoje (inventário por grep em `scripts/` em 11/12/2026). Se o
formulário não listar os da Reporting e da Analytics API, citá-los só no texto
[NÃO VERIFICADO]:

- `youtube.videos.insert`
- `youtube.videos.update`
- `youtube.videos.list`
- `youtube.thumbnails.set`
- `youtube.captions.insert`
- `youtube.captions.update`
- `youtube.captions.list`
- `youtube.channels.list`
- `youtube.playlistItems.insert`
- `youtube.playlistItems.list`
- `youtube.commentThreads.insert`
- `youtube.commentThreads.list`
- `youtube.search.list` (pesquisa de vocabulário do título, `scripts/youtube-title-research.ts`, até 3 por rodada)
- `youtubeAnalytics.reports.query` (`scripts/youtube-analytics-snapshot.ts`)
- `youtubereporting.jobs.list`, `youtubereporting.jobs.create`,
  `youtubereporting.jobs.reports.list` e o download do relatório
  (`youtubereporting.media.download`), em `scripts/lib/diaria/youtube-reach.ts`

| Campo | Resposta |
|---|---|
| What is the total quota you are requesting for Project #1? | [PRONTO] `No change / Default quota (10k quota points)` |
| Total Per Day Quota / Detailed Justification (acima do padrão) | não aparecem com "No change" |

Se o formulário recusar "additional quota" com "No change", a alternativa é
`Above Default quota` com `Total Per Day Quota` = `10000` e a justificativa:
`We do not need more quota. Our usage is below 2,000 units per day. We are
completing the compliance audit so that our project is verified for scheduled
public uploads (status.publishAt) on our own channel.` [EDITOR] decidir na hora.

## Seção 6: Additional Evidence and Documentation Requirements

| Campo | Resposta |
|---|---|
| Architecture Diagram | [PRONTO, a gerar] opcional, mas o formulário marca com `*`. Proposta de PNG simples: "editor's server (scheduled job) → OAuth refresh token stored in our secret manager → YouTube Data API (upload, thumbnail, captions, publishAt) → @diariabr channel; YouTube Analytics API and YouTube Reporting API (own channel metrics) → daily snapshot kept on our server; YouTube Data API (public data of other channels) → title research and thumbnail benchmark files". [EDITOR] se o campo for obrigatório no envio, pedir a uma sessão que gere o PNG. |
| User Flow Diagrams | [PRONTO, a gerar] mesma observação; fluxo: "video exported by the editor → upload as private with publishAt 06:00 BRT → thumbnail and subtitles → YouTube publishes at the scheduled time → comment with the link to the written edition". |
| Other Supporting Materials | [PRONTO] o link do script (`publish-youtube.ts`). [EDITOR, opcional] screencast de 1 a 2 minutos: rodar o `publish-youtube.ts` numa edição real e mostrar o vídeo agendado ou no ar no Studio. É o reforço que o formulário pede para ferramenta interna sem conta de demonstração. |

## Seção 7: Attestations and Submission

Todas as caixas são obrigatórias e só o editor pode marcar [EDITOR]: YouTube API
Services Terms of Service, Google Privacy Policy, Developer Policies,
Termination Understanding, Demo Account Terms Waiver, Accuracy of Information,
Use of Submission Data (o Google pode processar o envio com sistemas
automatizados e LLM) e Support Recording Consent. Ler os termos antes de marcar.

Depois do envio: confirmar o e-mail (o formulário pede "Verify your email now")
e baixar a cópia ("Download submission"). Registrar na #15227 a data do envio e
o número do caso.

## Textos para as páginas (pré-requisitos 1 a 3)

Propostas para a #15280, alinhadas às Developer Policies III.A.1 e III.A.2. As
páginas são em português; o revisor do Google lê traduzindo.

**Política de privacidade, seção nova "YouTube":**

O segundo e o terceiro parágrafos descrevem a retenção no código. Desde o item
(d) da #15280, o dado de outros canais expira em 30 dias da coleta
(`scripts/expire-youtube-third-party-data.ts`), e a página publicada diz isso.

Texto publicado (#15280) difere da proposta abaixo num ponto: a frase
"apagamos os dados obtidos por esse acesso em até 30 dias" depois da revogação
ficou de fora, porque a expiração cobre só o dado de outros canais; o do canal
próprio segue sem prazo e nenhum código o apaga na revogação.

> A diar.ia.br usa os YouTube API Services para publicar os vídeos do próprio canal (@diariabr): envio do vídeo, capa, legenda, horário de publicação, playlist e comentário com o link da edição. O acesso é dado uma única vez pela conta dona do canal e serve só a esse canal. Não acessamos contas de outras pessoas no YouTube.
>
> O que lemos e guardamos do nosso canal: dados dos vídeos (identificador, título, situação da publicação, legendas e comentários, para conferir o que já foi publicado) e estatísticas agregadas (visualizações, inscritos, retenção, termos de busca, impressões e taxa de cliques da capa), para decidir a pauta. Esses dados ficam guardados sem prazo automático de exclusão enquanto o acesso estiver autorizado. Não montamos perfil de quem assiste aos vídeos.
>
> Também lemos dados públicos de vídeos de outros canais, sem acessar a conta de ninguém: títulos, nome do canal, visualizações, inscritos, duração, idioma, data de publicação e, em um comparativo ocasional de capas, uma cópia local das miniaturas. Usamos esses dados só internamente, para escolher títulos e capas dos nossos vídeos. Eles são apagados 30 dias depois da coleta; da pesquisa de títulos sobram só totais, sem título, canal ou identificador de vídeo.
>
> O tratamento feito pelo Google segue a Política de Privacidade do Google: https://policies.google.com/privacy. O uso do YouTube segue os Termos de Serviço do YouTube: https://www.youtube.com/t/terms.
>
> O acesso pode ser revogado a qualquer momento na página de segurança da conta Google (https://security.google.com/settings/security/permissions). Quando isso acontece, apagamos os dados obtidos por esse acesso em até 30 dias. Pedidos de exclusão e dúvidas: o e-mail de contato no fim desta política (o `CONTACT_EMAIL` que a página já usa).

**Página `/app`, seção nova "Publicação no YouTube":** o que faz (os passos da
Seção 3 acima, em português), que opera só no canal @diariabr, que não é
distribuída nem vendida, quem usa (o editor) e link para a política e os termos.

**Página `/termos` (nova):** termos de uso curtos das páginas do projeto, com a
frase exigida pela III.A.1: "Ao usar os recursos do projeto que dependem do
YouTube, você concorda com os Termos de Serviço do YouTube
(https://www.youtube.com/t/terms)", e link para a política de privacidade.

## Fontes

- Formulário: https://support.google.com/youtube/contact/yt_api_form (HTML
  baixado e lido campo a campo em 11/12/2026).
- Processo de auditoria e cota: https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits
- Developer Policies (III.A, III.D.2.3, III.E.4): https://developers.google.com/youtube/terms/developer-policies
- Custos de cota: https://developers.google.com/youtube/v3/determine_quota_cost
- Histórico do canal e do OAuth: #10659 (comentários 7, 10, 13, 16, 20), #10865, #15227.
