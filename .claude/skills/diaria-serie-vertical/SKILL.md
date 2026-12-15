---
name: diaria-serie-vertical
description: Publica um vertical com versão por rede (YouTube, Instagram, TikTok) pela rota de corte avulso do publish-shorts (#15382/#15393) — o episódio de uma série ("IA em 1 minuto", "Quiz e dica") ou um vertical avulso de série nenhuma; acha as versões no Drive, escreve título, legendas por rede e comentário do YouTube, gate único do editor, publica por API e pelo timer do 300, e faz os passos guiados. Standalone, fora da edição. Sem argumentos, descobre sozinha a fila de verticais prontos e não publicados (#15401). Uso — `/diaria-serie-vertical [--date AAMMDD] [--at HH:MM]`, `/diaria-serie-vertical [--serie SLUG] [--episodio N] [--date AAMMDD] [--at HH:MM]` ou `/diaria-serie-vertical --avulso --nome NOME --pasta DIR [--slug SLUG] [--date AAMMDD]`.
disable-model-invocation: true
---

# /diaria-serie-vertical

Verticais publicados fora da edição diária, 1 por dia (desde 07/12/2026).
Cada um tem **uma versão de vídeo por rede**, `{Nome}_{Rede}_V{n}.mp4`, com
finais diferentes, e cada rede recebe a sua (#15310):

| Versão | Final do vídeo | Destinos |
|---|---|---|
| `_Youtube_V{n}` | "o link tá nos comentários" | `youtube_shorts` |
| `_Instagram_V{n}` | "Comenta {PALAVRA}" (automação de DM da @vjpixel: AULA, QUIZ…) | `instagram` |
| `_Tiktok_V{n}` | sem CTA | todos os demais (`facebook:diaria`, `facebook:vjpixel`, `linkedin_profile`, `threads_profile`, `x`, `x_profile`, `tiktok`) |

O repost da página diar.ia.br no LinkedIn (`linkedin_page_repost`) também é
destino padrão desde a #15562, mas não tem vídeo nem legenda próprios: ele
reposta o post do `linkedin_profile` como está.

Dois modos (#15393):

- **Série** (`--serie SLUG`): episódio numerado de uma série em
  `platform.config.json` → `publishing.series.{slug}` ("IA em 1 minuto",
  "Quiz e dica"), com pasta, índice de episódios, rótulo do export por
  episódio quando difere do tema (`episodios.{N}.export`), hashtags e CTA (da
  série ou do episódio). Sem argumento nenhum, a fila automática (Passo 0a)
  acha a série e o episódio sozinha; `--episodio` sem `--serie`, com mais
  de uma série no config, é recusado.
- **Avulso** (`--avulso --nome NOME --pasta DIR`): o trio
  `{NOME}_{Rede}_V{n}.mp4` de série nenhuma, slug `{nome}-{AAMMDD}`, sem CTA
  fixo (o editor dá no gate, se houver).

Destinos, versões, autora do Instagram e hashtags padrão vivem em
`publishing.vertical_por_rede`; a série herda dali o que não define. A
publicação é a rota de corte avulso do `publish-shorts.ts --corte`
(#11795), com as peças das #15224 (legenda por destino, autora do Instagram
por corte), #15310 (vídeo por destino) e #15227 (YouTube e comentário pelo
timer do 300). O procedimento completo da rota, com autorização, timer e
alarmes, está em `.claude/skills/diaria-publica/reference/vertical-depois-do-stage6.md`,
seção "Corte avulso, fora de edição": **ler essa seção antes do Passo 4.**

Esta skill **não encadeia** com nenhuma outra e não toca a edição do dia: o
registro fica em `data/cortes/{slug}/` (`{serie}-{N}` ou `{nome}-{AAMMDD}`),
nunca em `data/editions/`, no D1, no site ou nos relatórios da edição.

## Passo 0a — Fila automática (sem argumentos, #15401)

Uso diário: "publica o vídeo de hoje e agenda o de amanhã", sem série,
episódio nem pasta. Sem `--serie`, `--episodio` e `--avulso`, rodar:

```bash
npx tsx scripts/serie-vertical.ts [--date AAMMDD] [--at HH:MM]
```

O script varre a pasta dos exports de cada série de `publishing.series` e a
raiz dos avulsos (`vertical_por_rede.avulsos_dir`, `CONTEÚDOS/`, e as
subpastas diretas que não são de série) atrás de trios
`{rótulo}_{Youtube|Instagram|Tiktok}_V{n}.mp4`. Trio da pasta da série casa
com o episódio pelo rótulo (`episodios.{N}.export`, senão o tema do índice);
o que não casa entra como avulso, com aviso. Tira da fila o que já tem corte
autorizado em `data/cortes/` (slug do episódio, ou export com o mesmo sha256
de um vídeo aprovado). Ordem: episódios de cada série pelo número, avulsos
pela data do export, intercalados pela data do export mais antigo. Um dia por
vídeo a partir do primeiro livre (hoje, ou o dia seguinte ao último vertical
autorizado), no horário do preset (12:00). Hoje com o horário já passado: o
item sai hoje mesmo, na hora (`imediato: true`, com aviso), sem pular para
amanhã.

O JSON (`modo: "fila"`) traz `itens` (cada um com `tipo`, `serie`,
`episodio`, `nome`, `date`, `at`, `imediato`, `avisos` e os `args` do modo
explícito), `fora` (trio incompleto, ambíguo, episódio sem `.xml`/`.srt`, e
cada `.mp4` da pasta da série que começa pelo `export_prefix` sem casar com o
padrão, como a rede digitada errado, #15554; sempre com o `motivo`),
`publicados` e `avisos`. Processar os itens de hoje e de amanhã
(no máximo 2; mais só se o editor pedir): para cada um, o Passo 0 com os
`args` do item, e os Passos 1 e 2. O gate do Passo 3 é um só para todos, e
mostra também a fila inteira (vídeo, série ou avulso, data e hora), o `fora`
e os `avisos`: o editor só corrige ali se quiser outra ordem ou outra data
(aí, rodar de novo com os `args` ajustados). Fila vazia: relatar o `fora` e
parar. `--serie`/`--episodio`/`--avulso` seguem como override.

## Passo 0 — Resolver o vertical

```bash
npx tsx scripts/serie-vertical.ts --serie {slug} [--episodio N] [--date AAMMDD] [--at HH:MM]
npx tsx scripts/serie-vertical.ts --avulso --nome "{Nome}" --pasta "{pasta}" [--slug SLUG] [--date AAMMDD] [--at HH:MM]
```

`--pasta` do avulso é relativa à `diaria-studio-video` (ex.:
`"CONTEÚDOS/Quiz e dica"`) ou absoluta; `--nome` é o trecho antes de
`_{Rede}_V{n}.mp4`. Sem `--episodio`, assume o próximo episódio (maior N já
autorizado em `data/cortes/{serie}-{N}` + 1; o `corte.json` de um episódio
abortado no gate não conta e sai num `[aviso]`). Sem `--date`, hoje em BRT se
faltam 90 min para o horário (senão amanhã) e nunca no dia do último vertical
já autorizado em `data/cortes/`, de qualquer série ou avulso (1 por dia). O
script imprime o banner com o que assumiu. Não parar para confirmar (#5321):
repetir o banner ao editor e seguir.

O JSON traz `modo`, `label`, `tema` (série), `exports` por rede, `copies`
(export → pasta do corte), `videoFor`, `srts`, `cta` (já o do episódio, quando
o preset define), `cta_expired`, `captionsFile`, `youtubeCommentFile`,
`unversioned`, `avisos`, `missing_aceitos`, `cortes_ilegiveis`,
`data_bloqueada_por` e o `command` do plano (com `{TITULO}` e `{GANCHO}`).
**Todo item de `avisos` vai ao gate** (versão sem `V` lida como V1, export
sem versão nenhuma, `{rótulo}_{Rede}.mp4`, lido como V1 (#15554), export do
rótulo ignorado por rede não reconhecida,
faltantes aceitos, CTA herdado da série num episódio que não tem o seu,
vertical sem `palavra_instagram`, outro vertical autorizado no mesmo dia).
Número sem `V` misturado com `_V{n}` na mesma rede sai como ambíguo.

- **exit 3 (`needs_editor`)**: falta o export de uma rede ou há dois no mesmo
  `V{n}`. Mostrar ao editor o que falta (`missing`, `ambiguous`, e o nome
  esperado da mensagem) e esperar o export. Na série, export com nome
  diferente do tema (ex.: "Quiz 2" para "Quiz autoavaliacao") pede a entrada
  `episodios.{N}.export` no preset: propor a linha ao editor, com o `cta`
  do episódio quando o final do vídeo pede outra palavra. `cortes_ilegiveis`
  não vazio também dá exit 3: um `corte.json` corrompido pode esconder um
  vertical já publicado. Só com o editor dizendo para seguir sem a versão: rodar de novo com
  `--aceitar-faltantes` (o destino recebe a versão TikTok e aparece em
  `fallbackToDefault`; relatar no gate). A versão TikTok ausente nunca tem
  fallback.
- **exit 1**: config, pasta, episódio sem `.xml`/`.srt` (ou com dois temas)
  na pasta da série, ou cópia que falhou. Relatar a mensagem; não contornar.

## Passo 1 — Texto

Ler o `.srt` principal (`srts[0]`; a variante `- link` só se precisar da fala
do final do YouTube) e o `corte.json` do episódio anterior
(`data/cortes/{serie}-{N-1}/corte.json`), que é o modelo de voz e formato;
sem ele (episódio 1, avulso), o do último vertical autorizado de qualquer
série (`data/cortes/ia-em-1-minuto-{maior N}/corte.json`). No
avulso, `srts` traz os `.srt` da pasta cujo nome começa pelo `--nome`; sem
nenhum, escrever a partir do que o editor disse no pedido (este fluxo não
transcreve) e marcar no gate que o texto não saiu da fala. Escrever:

1. **Título** (`--title`): na série, `{Pergunta do tema}? {nome} #{N}`, como
   "O que é um prompt? IA em 1 minuto #2"; no avulso, a pergunta ou a frase
   central do vídeo, sem número.
2. **Gancho** (`--hook`): a resposta curta em 1 ou 2 frases, da fala.
3. **Legendas por destino** (`captionsFile`, JSON `{destino: texto}`), uma
   chave para cada destino do preset:
   - `facebook:diaria`, `facebook:vjpixel`: título como pergunta na 1ª linha,
     2 a 3 parágrafos curtos da explicação (com o exemplo da fala), o CTA
     (`cta.texto` + `Inscrição: {cta.url}`) e as `hashtags`.
   - `linkedin_profile`: o mesmo texto, sem hashtags.
   - `threads_profile`: versão curta (até 500 caracteres), com o CTA.
   - `instagram`: o texto, terminando com a chamada da automação de DM, que
     casa com o final do vídeo: "Comente {cta.palavra_instagram} que eu te
     mando o link." (AULA: "…o link da inscrição."). Sem URL (o Instagram não
     tem link clicável na legenda). Conferir a palavra no `.srt` da versão
     Instagram: se a fala diz outra, vale a fala, e o gate avisa a divergência
     com o preset.
   - `youtube_shorts`: a descrição do Short, com o CTA e a URL.
   - `x` (#15562): até 280 caracteres (contagem ponderada do X: URL conta
     23), com o CTA e a URL; o vídeo é a versão TikTok. Sai no @diariabr
     pela Buffer (Passo 4).
   - `x_profile` (#15519): mesma regra do `x` (280 ponderados, CTA e URL),
     para o @vjpixel (Passo 4).
   - `tiktok` (#15519): sem URL (o TikTok não tem link clicável na legenda,
     #13709) e sem "link na bio"; o CTA vai só em texto. Teto de 2.200
     caracteres.
   - `linkedin_page_repost`: sem chave. O repost não tem texto próprio, e o
     `captions_missing` não o cobra.

   **Todas as legendas antes do gate**, `x` incluída: mudar o `captionsFile`
   depois do `--publish` derruba o "pode publicar" do corte inteiro (aconteceu
   no episódio 3, 13/12/2026).
4. **Comentário do YouTube** (`youtubeCommentFile`, texto puro): o CTA com a
   URL, que é o "link nos comentários" do vídeo.

Com `cta: null` (avulso, ou série sem CTA): a palavra do Instagram sai da
fala da versão Instagram (o `.srt`, ou o editor no gate), e o comentário do
YouTube leva o link da diar.ia.br (`https://diar.ia.br`) até o editor dar
outro no gate, marcado como pendência. Nunca inventar palavra nem link.

Com `cta_expired: true` (passou o `valido_ate`), não usar o CTA antigo:
escrever as legendas sem CTA e perguntar o novo CTA no gate (Passo 3), junto
da aprovação. O comentário do YouTube não pode ficar vazio (o vídeo termina
com "o link tá nos comentários" e o corte recusa comentário vazio): até o
editor responder, ele leva o link da diar.ia.br (`https://diar.ia.br`), e o
gate mostra isso como pendência. Regras de texto: as de `context/editorial-rules.md` que valem fora
da newsletter (nunca `→`/`←`, sempre "agêntico", sem markdown), e a skill
`humanizador` completa em cada legenda antes de gravar. Gravar os dois
arquivos com Write (a pasta do corte pode não existir ainda: criá-la).

## Passo 2 — Copiar as versões e gerar o plano

```bash
npx tsx scripts/serie-vertical.ts {os mesmos argumentos do Passo 0} --date {AAMMDD} --at {HH:MM} --copiar
```

(No avulso, repetir o `--slug` que o Passo 0 assumiu: o slug deriva da data,
e um "ajustar" do gate que mude a data mudaria a pasta do corte.)

Copia cada export para `data/cortes/{slug}/{slug}--{rede}.mp4` (o timer do
300 só lê `data/`, #15322; cópia com o mesmo sha256 é pulada). Conferir no
JSON: `copy_pending` vazio e `captions_missing` vazio. Destino em
`captions_missing` sairia com a legenda genérica (título + gancho, sem CTA),
em silêncio: completar o `captionsFile` antes de seguir. Depois, o `command`
do JSON com `{TITULO}` e `{GANCHO}` trocados pelo texto do Passo 1, montado a
partir do array (não por troca de texto no `command_line`, que quebra com
aspas, `$` ou crase no título). Dry-run, não publica nada; grava o
`corte.json`:

```bash
npx tsx scripts/publish-shorts.ts --corte {slug} --date {AAMMDD} --at {HH:MM} --title "{título}" --hook "{gancho}" --video {…--tiktok.mp4} --video-for facebook:diaria=default,…,instagram={…--instagram.mp4},youtube_shorts={…--youtube.mp4} --captions-file {captionsFile} --instagram-author vjpixel --instagram-collab diar.ia.br --youtube-comment-file {youtubeCommentFile} --only {destinos}
```

Conferir no JSON do plano: um item por destino do `--only`, `corte_videos`
com `exists: true` para `youtube_shorts` e `instagram`, a legenda de cada
item igual à do `captionsFile`, e os `warnings` (repetir todos no gate). O
`instagram` com vídeo acima do teto da @vjpixel (40 s) vem `guided`: é o
Passo 5.

## Passo 3 — Gate único do editor

Uma pergunta só (`AskUserQuestion`), com o plano inteiro na mesma mensagem:
tabela destino × versão do vídeo × horário × rota (API, timer do 300,
Buffer, guiado), o título, o gancho, cada legenda por extenso (a do `x`
também, com a contagem de caracteres), o comentário do
YouTube e os avisos (`avisos` do Passo 0, `fallbackToDefault` e
`missing_aceitos`, `warnings` do plano, CTA vencido ou ausente). Opções:
"pode publicar", "ajustar" (o editor diz o quê: reescrever, Passo 2 de novo,
nova pergunta) e "abortar". É o único ponto em que a skill para: publicar é
irreversível para terceiros (critério 1 do "Perguntar é exceção"). Falha do
`AskUserQuestion` é halt banner (#3938), nunca seguir sem a resposta.

## Passo 4 — Publicar

Só com o "pode publicar" desta conversa:

```bash
npx tsx scripts/publish-shorts.ts --corte {slug} --publish --confirm-publish {AAMMDD} --only {destinos}
```

O `--publish` grava o "pode publicar" no `corte.json` (destinos e sha256 de
cada vídeo, #11912) e:

- **Facebook** (as duas páginas): agenda pela API para o horário.
- **YouTube Short, LinkedIn pessoal, Threads e Instagram dentro do teto**:
  ficam `pending_schedule` com dono `timer-300` (`Diaria-Shorts-Cortes`), que
  publica na 1ª execução depois do horário. O YouTube sobe público sem
  `publishAt` (projeto não auditado, #15227) e o timer posta o comentário
  quando o vídeo está público. **Fixar o comentário só pelo Studio**: desde
  a #15549 o timer deixa o pedido em `data/youtube-pin-queue/` e a task do Neo
  `diaria-youtube-fixar-comentario` fixa; o editor só recebe e-mail se a
  fixação falhar. A capa vertical do feed não sai pelo timer: depois do
  `--publish`, seguir o bloco "YouTube: a capa também sobe pelo Studio web"
  da seção "Capa" (task one-shot no Neo enquanto o Short não subiu).

- **Repost da página no LinkedIn** (`linkedin_page_repost`): também sai pelo
  timer do 300, sem task one-shot e sem Chrome. A execução do timer que
  publica o `linkedin_profile` leva o repost junto e o põe na fila do Worker
  `diaria-linkedin-cron` com a URN recém-gravada (#13733, #11121), no horário
  da grade da página. Fila recusada vira o alarme `repost-failed`; repost sem
  registro 3 h depois do horário, o alarme `unregistered` (#13731). Só com
  um desses alarmes o repost vira passo guiado: abrir o post do perfil no
  Chrome como a página, "Repostar" e registrar com `npx tsx
  scripts/publish-shorts.ts --corte {slug} --mark linkedin_page_repost={URL}`.
- **X** (@diariabr, pela Buffer): a skill posta, como no Passo B5b do
  reference (seção "X"), com o `results[].buffer` do item `x` do `--publish`:
  `upload_asset` com a `videoUrl` do R2 e o `organizationId` do canal, depois
  `create_post` no canal do X com o `text`, `schedulingType: "automatic"`,
  `assets: [{ video: { id, metadata: { thumbnailOffset } } }]` e
  `mode: "customScheduled"` + `dueAt` (com `dueAt` null, `shareNow`).
  Registrar no corte:

  ```bash
  npx tsx scripts/publish-shorts.ts --corte {slug} --mark x=buffer:{id do post} --scheduled-at {dueAt} [--thumbnail-offset {ms}]
  ```

  Depois do horário, `get_post` com o id do Buffer: `sent` com o
  `externalLink` confirma, e o registro passa à URL do tweet com `--mark
  x={URL}` (a entrada `buffer:` é só agendamento, #573); `error` é falha
  (registrar o motivo e postar à mão). Buffer recusou o vídeo: registrar o
  motivo e seguir, o X não bloqueia os outros destinos. Sem a confirmação
  ainda, o Passo 6 relata o X como agendado.
- **X pessoal** (`x_profile`, @vjpixel, #15519): igual ao X acima, com o
  `results[].buffer` do item `x_profile` (`text`, `dueAt`, `videoUrl`,
  `thumbnailOffset`). Esse item não traz canal: o handle (`vjpixel`) está no
  item do plano do dry-run e em `publishing.shorts.x_profile_handle`; resolver
  o canal com `list_channels` da Buffer por ele. **Canal ausente (o editor
  ainda não conectou o @vjpixel por OAuth): parar esse destino com erro
  explícito no relatório**, nunca Chrome nem post manual, e seguir com os
  demais. Registrar com `npx tsx scripts/publish-shorts.ts --corte {slug}
  --mark x_profile=buffer:{id} --scheduled-at {dueAt} [--thumbnail-offset
  {ms}]` e confirmar depois do horário como o X (`--corte {slug} --mark
  x_profile={URL}`).
- **TikTok** (@diar.ia.br, pela Buffer, #15519): mesmo `create_post` do X,
  com o `results[].buffer` do item `tiktok` (`channelId`, `metadata.tiktok`
  com `title` e `isAiGenerated: false`) e a versão TikTok do vídeo, como no
  Passo B5b do reference (parágrafo "TikTok"). Registrar com `npx tsx
  scripts/publish-shorts.ts --corte {slug} --mark tiktok=buffer:{id}
  --scheduled-at {dueAt}`. Se a Buffer recusar, registrar
  o motivo e seguir: o TikTok não bloqueia os outros destinos.
- **Fila do plano free da Buffer:** antes dos `create_post`, conferir com
  `list_posts` (agendados) a fila de cada canal (X, X pessoal, TikTok): o
  plano free aceita até 10 posts agendados por canal. Fila cheia: relatar no
  Passo 6 e postar quando abrir vaga, sem apagar post já agendado.

Relatar "sai pelo timer do 300" para os destinos do timer, sem criar task
one-shot. Aviso `timer-stale` nos `warnings`: repetir ao editor e conferir a
task no 300 antes de contar com ele.

## Passo 5 — Instagram guiado (acima de 40 s)

Só quando o item `instagram` do plano veio `guided`, e só na máquina Windows
do editor (Claude in Chrome). Autora e collabs saem do `instagram_author` e
do `instagram_collab` do preset (hoje **@vjpixel**, a conta da automação de AULA e do Ads, com a
@diar.ia.br em collab: o oposto da edição, que é feita pela @diar.ia.br). O
`detail` do item guiado já traz a autora e os collabs do corte (#15406).
O arquivo é a versão comprimida que o `--publish` gerou
(`upload` do item, `_internal/*-short-instagram-chrome.mp4`, até 10 MB),
nunca o original. Legenda = a do `instagram` no `captionsFile`.

A rota é o próprio **instagram.com**, não o Meta Business Suite: o Business
Suite do Chrome do editor só enxerga o portfólio da diar.ia.br e a página
vjpixel responde "conteúdo indisponível" (#15406). As duas contas ficam
logadas no mesmo Chrome:

1. Mais > Trocar de conta > a autora do preset (**vjpixel**).
2. Criar > Postar > `file_upload` do arquivo comprimido.
3. Proporção **Original** (o padrão corta em 1:1), Avançar duas vezes.
4. **Colaboradores antes da legenda** (#15563): Adicionar colaboradores >
   `diar.ia.br` (os collabs do preset) > Concluir. Depois, a legenda,
   **terminada com um espaço** depois da última hashtag: o espaço fecha o
   menu de sugestões de hashtag. Com o menu aberto, ele fica por cima dos
   campos de baixo, e um clique fora escolhe uma sugestão no lugar da última
   hashtag e manda o que se digita em seguida para a legenda (episódio 3,
   13/12/2026: `#Tokens` virou `#tokensespañol` e o `diar.ia.br` do campo de
   colaboradores entrou no texto). Não usar `Escape` para fechar o menu: ele
   abre "Descartar post?" (dá para cancelar, mas não é o caminho). Antes de
   seguir, conferir o texto final no campo:
   `document.querySelector('[aria-label="Adicione uma legenda..."]').innerText`,
   que tem de bater com a legenda do `instagram` no `captionsFile`. Diferente:
   apagar e redigitar a legenda.
5. Horário no futuro: **Programar conteúdo** ligado > data e hora do
   episódio (campos Hours/Minutes) > **Programar**. Horário já chegado:
   Compartilhar na hora.
6. Conferir em `instagram.com/scheduled_content/` (visão semanal; "Próxima
   semana" para datas seguintes).
7. Só quando programou (passo 5, Programar; no Compartilhar na hora não há
   marca): registrar o agendamento à mão no corte (#15459, #15451):

   ```bash
   npx tsx scripts/publish-shorts.ts --corte {slug} --mark instagram=scheduled [--scheduled-at ISO]
   ```

   Sem `--scheduled-at` vale o horário do corte (premissa registrada). A marca
   vai para o `corte.json` (não para o registro do vertical, senão o timer acha
   o destino feito e para de registrar o Reel). Com ela de pé, `--cancel` e
   `--reschedule` listam o Reel como passo **manual** ("excluir/reagendar em
   instagram.com/scheduled_content/ na conta @X"), saem com exit 1 e
   `manual_pending` enquanto a marca existir, e o `--publish` recusa levar o
   Instagram enquanto ela existir (salvo re-execução com o mesmo vídeo, sem
   cancelamento e com o sha na marca). Depois de **excluir** à mão (cancel),
   tirar a marca com `--mark instagram=unscheduled`; depois de **reagendar** à
   mão, regravá-la com `--mark instagram=scheduled --scheduled-at {novo ISO}`
   (nunca `unscheduled`: o Reel segue programado e um 2º publish passaria). Sem
   a marca o script não vê o Reel programado à mão e o `--cancel` não o lista.

Não há `--mark instagram=URL` depois do Share: o timer registra o Reel sozinho
depois do horário (#15411). A marca `scheduled` do passo 7 é outra coisa: só
sinaliza o agendamento à mão.
O `Diaria-Shorts-Cortes` lê as mídias da conta autora e grava o único Reel
com a legenda do corte a até 90 min do horário. Sem Reel 3 h depois, ou com
mais de um candidato, ele alarma o editor com os candidatos, e aí o registro
é à mão:

```bash
npx tsx scripts/publish-shorts.ts --corte {slug} --mark instagram={URL do Reel}
```

Agendado e ainda não no ar: relatar como "o timer registra sozinho depois
das {horário}". Fora da máquina Windows: deixar o passo ao editor com o
arquivo e a legenda.

## Passo 6 — Fechamento

```bash
npx tsx scripts/video-publish-registry-status.ts --corte {slug}
```

Tabela final, uma linha por destino com o estado lido do registro
(publicado/agendado com URL, pendente do timer com horário, guiado
pendente), mais: comentário do YouTube a fixar no Studio, a capa vertical
do YouTube (`studio_web` confirmado com o veredito do `sardefault.jpg`, ou
pendente com a task `diaria-capa-yt-{slug}` e o horário dela), o X, o X pessoal
e o TikTok (agendados na Buffer até o `get_post` confirmar, Passo 4; X
pessoal sem canal: "x_profile: @vjpixel não conectado na Buffer"; fila
cheia: o canal e o que ficou de fora), o repost da página
(pendente do timer, junto com o perfil), `fallbackToDefault`
se houve, e o próximo episódio (`N+1`, tema pelo índice da pasta, se os
exports já existem). O Instagram guiado agendado não tem URL antes do
horário: a linha dele fica "agendado no instagram.com, o timer registra
depois das {horário}" (o `Diaria-Shorts-Cortes` grava o Reel sozinho,
#15411). `--mark instagram=URL` só vem depois do horário, e só se o timer
alarmar (nenhum Reel ou mais de um candidato).

## Capa: o 1º frame de cada versão (#15442)

Sem `--cover`, o dry-run do Passo 2 extrai com ffmpeg o 1º frame de cada
versão do vídeo e grava na pasta do corte: o do `--video` (versão TikTok) em
`04-youtube-short-capa.jpg` e o de cada destino com vídeo próprio em
`04-youtube-short-capa--{destino}.jpg`, com a origem em
`_internal/04-youtube-short-capa.first-frame.json`. Cada rede recebe o 1º
frame da própria versão, nunca o de outra: Instagram (`cover_url`), Facebook
(`/thumbnails`), LinkedIn (`uploadThumbnail`) e YouTube (`thumbnails.set`,
só a miniatura 16:9; a vertical do feed, no bloco do YouTube abaixo).
X, X pessoal e TikTok pela Buffer não aceitam imagem: vão com `thumbnailOffset: 0`, que
é o 1º frame. O registro de cada destino traz `cover.origin: "first_frame"`.

### YouTube: a capa também sobe pelo Studio web (#15647)

O 1º frame não chega ao feed de Shorts. O `thumbnails.set` só troca a
miniatura 16:9 (`maxresdefault`). A aba Shorts do canal mostra
`sardefault.jpg` só quando o Short tem miniatura vertical própria, e essa
miniatura só o Studio cria (web ou app). Sem ela, o feed usa um frame que o
YouTube escolhe (`oar*.jpg`), que não é o 1º frame (#12100, #12251; os 5
verticais da série publicados até 14/12/2026 saíram todos com `oar*`). Por
isso o YouTube da série segue o Passo B3a do vertical da edição (#13708),
como em `.claude/skills/diaria-publica/reference/vertical-depois-do-stage6.md`,
seção "Passo B3a": a mesma capa do 1º frame (decisão do editor de
15/12/2026: sem capa desenhada) sobe também pela Miniatura do Studio web.

A capa é a que o plano deu ao `youtube_shorts` no `corte_cover` do dry-run:
`04-youtube-short-capa--youtube_shorts.jpg` quando o YouTube tem vídeo
próprio, senão `04-youtube-short-capa.jpg`; com `--cover`, a do `--cover`.
O Short sai pelo timer do 300 depois do horário (Passo 4), então o id só
existe no registro depois dele:

1. Ler o estado: `npx tsx scripts/short-vertical-cover.ts status {AAMMDD}
   --edition-dir data/cortes/{slug}`, com o `{AAMMDD}` do corte (o `--date`
   do `corte.json`). Decidir pelo `state` do JSON do stdout, nunca só pelo
   exit code (o exit 0 junta dois casos opostos): exit 0 com `state: "done"`
   = feito (`studio_web`); exit 0 com `state: "not-applicable"` e `reason`
   começando por "sem youtube_shorts" = o timer ainda não publicou o Short
   (antes do horário, o caso normal); `not-applicable` com outro `reason`
   (agendamento cancelado) = nada a fazer; exit 1 com `state: "pending"` =
   falta a capa, com o `video_id` (que vem `null` se o registro ainda não tem
   o id); exit 2 = uso errado ou registro ilegível.
2. Com o `video_id`: abrir `https://studio.youtube.com/video/{id}/edit` no
   Chrome logado no canal @diariabr, em **Detalhes → Miniatura** chamar
   `file_upload` no `<input type="file">` com o caminho local da capa (JPG
   1080x1920; nunca reenviar o vídeo), **Salvar**, recarregar e conferir que
   a miniatura persistiu.
3. Conferir o feed com o `sardefault.jpg`:

   ```bash
   npx tsx scripts/check-short-feed-cover.ts --id {id} --cover data/cortes/{slug}/{capa} > {scratchpad}/feed-{id}.json
   ```

   Exit 0 = o feed mostra a capa; exit 1 = outro frame ou
   `sem-capa-vertical` (404: a miniatura não pegou); exit 2 = falha ao
   baixar. O limiar não foi medido contra o `sardefault.jpg` real (#12377
   item 4): exit 1 com distância perto dele vai ao editor com a distância.
4. Com a persistência confirmada: `npx tsx scripts/short-vertical-cover.ts
   confirm {AAMMDD} --id {id} --studio-persisted --feed-check
   {scratchpad}/feed-{id}.json --edition-dir data/cortes/{slug}`, que
   troca só o `cover.vertical_feed` da entrada `youtube_shorts` do registro do
   corte para `"studio_web"`.
5. Sem o `video_id` ainda (o caso normal: a sessão roda antes do horário),
   criar a task one-shot no Neo, onde está o Chrome logado no @diariabr: o
   MCP `scheduled-tasks` do app Claude desktop (o mesmo das tasks locais do
   Neo em `docs/scheduled-tasks-registry.md`, como a
   `diaria-youtube-fixar-comentario`), `create_scheduled_task` com
   `taskId: "diaria-capa-yt-{slug}"`, `description: "Capa vertical do
   YouTube Short do corte {slug}, tentativa 1"`, `fireAt` = horário do
   YouTube + 90 min (o timer do 300 roda de hora em hora e publica na 1ª
   execução depois do horário), em ISO com `-03:00`, e este `prompt`, com os
   valores trocados e `{N}` = 1:

   ```text
   Capa vertical do YouTube Short do corte {slug} da /diaria-serie-vertical
   (#15647). No checkout C:/Users/vjpix/Projects/diaria-studio, ler o bloco
   "YouTube: a capa também sobe pelo Studio web" da seção "Capa" de
   .claude/skills/diaria-serie-vertical/SKILL.md e rodar os passos 1 a 4 para
   o corte {slug}, AAMMDD {AAMMDD}, capa data/cortes/{slug}/{capa}, com o
   Claude in Chrome logado no canal @diariabr. Nunca reenviar o vídeo nem
   publicar nada além da miniatura. Esta é a tentativa {N} (a 1ª task é
   N=1, taskId sem sufixo). Decidir pelo campo state do JSON do passo 1,
   nunca pelo exit code: state "done" = já studio_web, encerrar;
   state "not-applicable" com reason de agendamento cancelado = encerrar
   sem capa; state "not-applicable" com reason "sem youtube_shorts no
   registro do vertical" (o timer ainda não publicou) ou state "pending"
   com video_id null = o Short ainda não subiu: se o relógio estiver antes
   de {horário + 4 h}, criar de novo esta task (create_scheduled_task,
   taskId diaria-capa-yt-{slug}-r{N+1}, description "Capa vertical do
   YouTube Short do corte {slug}, tentativa {N+1}", fireAt daqui a 60 min,
   este prompt com {N} trocado por {N+1}) e encerrar; depois disso,
   encerrar com a capa pendente no resumo, citando a task
   Diaria-Shorts-Cortes do 300. State "pending" com video_id: passos 2 a 4.
   Resumo final: persistência no Studio e veredito do sardefault.jpg,
   separados.
   ```

   Quem faz o passo fica registrado na própria task: o `taskId`
   `diaria-capa-yt-{slug}` e o `fireAt` aparecem no `list_scheduled_tasks`
   do app no Neo, e o Passo 6 relata os dois. O `short-vertical-cover.ts
   defer` não serve aqui: exige o `video_id` (que só existe depois do timer)
   e grava o comando `/diaria-publica` da edição. Na retomada, o passo 1
   (`status`) e o `list_scheduled_tasks` dizem se a capa está feita, com
   dono ou sem dono. É a exceção ao "sem task one-shot" do Passo 4: o timer
   publica o Short, mas não aplica a capa vertical. Sessão fora do Neo:
   sem o MCP `scheduled-tasks` do app no Neo, relatar a capa pendente sem
   dono, com o prompt acima já preenchido para a próxima sessão no Neo
   criar a task.

Relatar separadamente a persistência no Studio e o veredito do feed, nunca só
"capa ok"; sem Chrome nem task, a capa fica pendente no relato, com o link do
Studio. Não devolver a troca ao editor como tarefa no app do YouTube.

Conferir no JSON do dry-run o `corte_cover` (`origin` e uma entrada por
versão) e repetir no gate os `[aviso]` de 1º frame não extraído: falha do
ffmpeg não derruba nada, a rede sai com o frame automático. Corte que já tem
"pode publicar" não ganha capa nova sem vídeo novo (a capa entra na
autorização).

## Fora do escopo

- Capa própria: segue a regra do corte avulso (`gen-youtube-thumb.ts
  --short-cover`, `--cover` no Passo 2), e o `--cover` tem precedência sobre o
  1º frame (seção "Capa" acima).
- Trocar texto já agendado ou no ar, cancelar ou reagendar: `--update-scheduled`,
  `--update-published`, `--cancel`, `--reschedule` do `publish-shorts.ts --corte`
  (reference, mesma seção).
