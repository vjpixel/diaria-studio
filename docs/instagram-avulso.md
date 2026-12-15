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
Se publicado sem permalink, consultar o mediaId; não reenviar. Se o processo
cair com `preparing`/`reserved`, conferir o estado antes de criar outro registro.

Agendamento: **suporte pendente**. `--schedule` é rejeitado antes de upload ou
publicação. Não passa pela fila diária: a autoria e o ciclo de registro do
avulso precisam de integração própria; containers não devem ser criados com
antecedência para esperar no scheduler.

Depois de publicar, criar **separadamente** a automação NexTags daquele post
(memória operacional `nextags-automacao-por-post`). O registro fica com
`nextags: pending_manual_setup`; publicar não cria nem confirma essa automação.
Configurar o post pelo permalink e a palavra da legenda (por exemplo QUIZ/AULA),
com URL de destino contendo o `utm_content` exclusivo informado neste comando.
Conferir a entrega e registrar a conclusão operacional separadamente. Esta rota
não automatiza regras NexTags no Chrome e não modifica UTMs da legenda.
