# Instagram avulso @vjpixel

Rota versionada fora da edição (#15750). Publica imediatamente uma imagem
ou carrossel de 2–10 imagens, na ordem dos arquivos. Não usa Buffer nem Chrome.

```bash
npx tsx scripts/publish-instagram-avulso.ts --conta vjpixel \
  --imagens data/campanhas/quiz/capa.png,data/campanhas/quiz/slide.png \
  --legenda data/campanhas/quiz/legenda.txt \
  --utm-content quiz-carrossel-20261215 \
  --registro data/campanhas/quiz/instagram-publicado.json
```

Uma imagem: passe um único caminho em `--imagens`. Caminhos com vírgula não são
suportados. A legenda é lida de UTF-8, sem truncamento automático (até 2200
caracteres). O comando real publica: só executar após revisão editorial e
autorização do editor. Os testes usam mocks, sem credenciais ou acesso à rede.

Credenciais: `FACEBOOK_VJPIXEL_PAGE_ACCESS_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` e
`CLOUDFLARE_WORKERS_TOKEN`; namespace/Worker em `platform.config.json` → `poll`.
O token precisa das permissões oficiais de publicação do Instagram via Facebook
Login. A identidade da conta `17841400101313334` é conferida como `vjpixel` antes
do upload; não há fallback para a conta da diária.

As imagens são verificadas, convertidas para JPEG sRGB, com orientação corrigida
e transparência sobre branco. Proporção aceita: 4:5 a 1.91:1, até 8 MB por JPEG.
O Instagram pode recortar o carrossel pela primeira imagem: preparar todos os
slides com a mesma proporção. O upload usa `uploadImageToWorkerKV`, inclusive
verificação de integridade e leitura de volta. Chaves sempre começam com `img-`
e contêm SHA-256 dos bytes convertidos para evitar colisões/cache antigo.

O fluxo segue a [Graph API oficial](https://developers.facebook.com/documentation/instagram-platform/content-publishing):
containers de imagem, filhos com `is_carousel_item`, pai `CAROUSEL`, consulta de
`status_code` até `FINISHED`, `media_publish` e leitura de `permalink`.
A versão vem de `shared/meta-graph.ts`, como nos publishers existentes.

`--registro` é obrigatório e precisa apontar para arquivo novo. O registro JSON
contém legenda, imagens, URLs, IDs, status, permalink e `utm_content`, sem token.
Arquivo existente é recusado para impedir reenvio acidental. Antes do publish,
o estado é salvo como `send_unknown`; interrupção exige conferir o perfil e o
container antes de qualquer nova tentativa. Falha ambígua reutiliza o mesmo
container segundo `publishInstagramImmediate`; nunca cria outro para republicar.
Se publicado sem permalink, consultar o mediaId do registro; ele pode ser `null`
em `recovered: container_status` (o publish foi confirmado só pelo status do
container), e nesse caso conferir o perfil @vjpixel e o `ig_container_id` do
registro. Nunca reenviar. Se o processo cair com `preparing`/`reserved`,
conferir o estado antes de criar outro registro.

Dedup: antes de reservar o registro, o script recusa um `--utm-content` que já
consta em outro `*.json` da mesma pasta do `--registro` (qualquer status que não
seja `failed`). Reenviar com outro nome de registro na mesma pasta não republica
o post por engano; registros em pastas diferentes não são comparados. Espaços ao
redor de cada caminho em `--imagens` são aparados. Resposta da Graph que não é
JSON vira o erro fixo `resposta não-JSON`, sem trecho do corpo no registro.

## Agendamento (#15894): limite da Graph API

`--schedule` **não é suportado e continua recusado** (antes de ler credenciais,
reservar registro, subir imagem ou chamar a Graph). Motivo: a Instagram
Content Publishing API só publica na hora (`media_publish` de um container
`FINISHED`). O parâmetro `scheduled_publish_time` existe para posts de Página
do Facebook, não para mídia do Instagram, e um container criado com
antecedência expira (cerca de 24 h) e não é um agendamento. Não passa pela fila
diária, e containers não devem ser criados antes da hora para esperar.

Alternativas, nesta ordem:
1. Rodar o comando no horário desejado, com o editor presente ou por um timer
   (systemd/cron) que ele mesmo registrar: o script publica na hora em que
   roda, então o horário é o do timer. Só com autorização do editor para aquele
   post, como no uso manual.
2. Agendar pelo Meta Business Suite ou pelo app do Instagram (agendamento
   nativo, fora desta rota), e registrar o `utm_content` à mão.

## Token: prazo de acesso a dados (#15902)

`FACEBOOK_VJPIXEL_PAGE_ACCESS_TOKEN` é um token de Página que não expira
(`expires_at: 0`), mas o `debug_token` de 17/12/2026 mostrou
`data_access_expires_at: 1800417798`, ou seja, **19/01/2027**. Depois dessa
data o acesso a dados do app para esse token deixa de valer e o script
passaria a falhar na checagem da conta, sem aviso prévio.

Antes de 19/01/2027 (ação do editor, não automática):
1. Reautorizar o app no Facebook Login com a conta que administra a Página e o
   @vjpixel, mantendo `instagram_basic` e `instagram_content_publish`
   (reautorizar renova o `data_access_expires_at`).
2. Gerar de novo o token de Página de longa duração e atualizar o valor de
   `FACEBOOK_VJPIXEL_PAGE_ACCESS_TOKEN` no Doppler/`.env`. Nunca colar o valor
   em issue, PR, registro ou arquivo versionado.
3. Conferir no Graph API Explorer ou no Access Token Debugger da Meta:
   `is_valid: true`, o escopo `instagram_content_publish` e um novo
   `data_access_expires_at` no futuro.
4. Registrar a nova data aqui e na #15902.

Depois de publicar, criar **separadamente** a automação NexTags daquele post
(memória operacional `nextags-automacao-por-post`). O registro fica com
`nextags: pending_manual_setup`; publicar não cria nem confirma essa automação.
Configurar o post pelo permalink e a palavra da legenda (por exemplo QUIZ/AULA),
com URL de destino contendo o `utm_content` exclusivo informado neste comando.
Conferir a entrega e registrar a conclusão operacional separadamente. Esta rota
não automatiza regras NexTags no Chrome e não modifica UTMs da legenda.
