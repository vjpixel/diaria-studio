---
name: diaria-serie-vertical
description: Publica o episódio do dia de uma série de verticais com versão por rede (hoje "IA em 1 minuto") pela rota de corte avulso do publish-shorts (#15382) — acha as versões YouTube, Instagram e TikTok no Drive, escreve título, legendas por rede e comentário do YouTube, gate único do editor, publica por API e pelo timer do 300, e faz os passos guiados. Standalone, fora da edição. Uso — `/diaria-serie-vertical [--episodio N] [--date AAMMDD] [--at HH:MM] [--serie SLUG]`.
disable-model-invocation: true
---

# /diaria-serie-vertical

Série de verticais publicada fora da edição diária, 1 episódio por dia (desde
07/12/2026: "IA em 1 minuto"). Cada episódio tem **uma versão de vídeo por
rede**, com finais diferentes, e cada rede recebe a sua (#15310):

| Versão (`Editados/`) | Final do vídeo | Destinos |
|---|---|---|
| `_Youtube_V{n}` | "o link tá nos comentários" | `youtube_shorts` |
| `_Instagram_V{n}` | "Comenta AULA" (automação de DM da @vjpixel) | `instagram` |
| `_Tiktok_V{n}` | sem CTA | todos os demais (`facebook:diaria`, `facebook:vjpixel`, `linkedin_profile`, `threads_profile`) |

O preset da série (pasta, prefixos, destinos, versões, autora do Instagram,
hashtags, CTA) vive em `platform.config.json` → `publishing.series.{slug}`,
com nota. A publicação é a rota de corte avulso do `publish-shorts.ts --corte`
(#11795), com as peças das #15224 (legenda por destino, autora do Instagram
por corte), #15310 (vídeo por destino) e #15227 (YouTube e comentário pelo
timer do 300). O procedimento completo da rota, com autorização, timer e
alarmes, está em `.claude/skills/diaria-publica/reference/vertical-depois-do-stage6.md`,
seção "Corte avulso, fora de edição": **ler essa seção antes do Passo 4.**

Esta skill **não encadeia** com nenhuma outra e não toca a edição do dia: o
registro fica em `data/cortes/{serie}-{N}/`, nunca em `data/editions/`, no D1,
no site ou nos relatórios da edição.

## Passo 0 — Resolver o episódio

```bash
npx tsx scripts/serie-vertical.ts [--episodio N] [--date AAMMDD] [--at HH:MM] [--serie SLUG]
```

Sem argumentos, assume o próximo episódio (maior N já autorizado em
`data/cortes/{serie}-{N}` + 1; o `corte.json` de um episódio abortado no gate
não conta e sai num `[aviso]`), o horário do preset e a data de hoje em BRT se
faltam 90 min para o horário (senão amanhã, e nunca no dia do episódio
anterior), e imprime o banner com o que assumiu. Não parar para
confirmar (#5321): repetir o banner ao editor e seguir.

O JSON traz `tema`, `exports` por rede, `copies` (export → pasta do corte),
`videoFor`, `srts`, `cta`, `cta_expired`, `captionsFile`,
`youtubeCommentFile` e o `command` do plano (com `{TITULO}` e `{GANCHO}`).

- **exit 3 (`needs_editor`)**: falta o export de uma rede ou há dois no mesmo
  `V{n}`. Mostrar ao editor o que falta (`missing`, `ambiguous`) e esperar o
  export. Só com o editor dizendo para seguir sem a versão: rodar de novo com
  `--aceitar-faltantes` (o destino recebe a versão TikTok e aparece em
  `fallbackToDefault`; relatar no gate). A versão TikTok ausente nunca tem
  fallback.
- **exit 1**: config, pasta, episódio sem `.xml`/`.srt` (ou com dois temas)
  na pasta da série, ou cópia que falhou. Relatar a mensagem; não contornar.

## Passo 1 — Texto do episódio

Ler o `.srt` principal (`srts[0]`; a variante `- link` só se precisar da fala
do final do YouTube) e o `corte.json` do episódio anterior
(`data/cortes/{serie}-{N-1}/corte.json`), que é o modelo de voz e formato.
Escrever:

1. **Título** (`--title`): `{Pergunta do tema}? {nome} #{N}`, como "O que é um
   prompt? IA em 1 minuto #2".
2. **Gancho** (`--hook`): a resposta curta em 1 ou 2 frases, da fala.
3. **Legendas por destino** (`captionsFile`, JSON `{destino: texto}`), uma
   chave para cada destino do preset:
   - `facebook:diaria`, `facebook:vjpixel`: título como pergunta na 1ª linha,
     2 a 3 parágrafos curtos da explicação (com o exemplo da fala), o CTA
     (`cta.texto` + `Inscrição: {cta.url}`) e as `hashtags`.
   - `linkedin_profile`: o mesmo texto, sem hashtags.
   - `threads_profile`: versão curta (até 500 caracteres), com o CTA.
   - `instagram`: o texto, terminando com a chamada da automação de DM, que
     casa com o final do vídeo: "Comente AULA que eu te mando o link da
     inscrição." Sem URL (o Instagram não tem link clicável na legenda).
   - `youtube_shorts`: a descrição do Short, com o CTA e a URL.
4. **Comentário do YouTube** (`youtubeCommentFile`, texto puro): o CTA com a
   URL, que é o "link nos comentários" do vídeo.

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
npx tsx scripts/serie-vertical.ts --episodio {N} --date {AAMMDD} --at {HH:MM} --copiar
```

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
guiado), o título, o gancho, cada legenda por extenso, o comentário do
YouTube e os avisos (`fallbackToDefault`, `warnings`, CTA vencido). Opções:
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
  quando o vídeo está público. **Fixar o comentário só pelo Studio**: fica
  como pendente no relatório até a auditoria sair.

Relatar "sai pelo timer do 300" para esses destinos, sem criar task one-shot.
Aviso `timer-stale` nos `warnings`: repetir ao editor e conferir a task no 300
antes de contar com ele.

## Passo 5 — Instagram guiado (acima de 40 s)

Só quando o item `instagram` do plano veio `guided`, e só na máquina Windows
do editor (Claude in Chrome). Autora **@vjpixel** (a conta da automação de
AULA e do Ads), com a @diar.ia.br em collab: o oposto da edição, que é feita
pela @diar.ia.br. O `detail` do item guiado fala em @diar.ia.br autora e em
`--confirm-instagram`: isso vale para a edição, não para a série; ignorar.
O arquivo é a versão comprimida que o `--publish` gerou
(`upload` do item, até 10 MB), nunca o original. Horário no futuro: agendar
no Meta Business Suite para o horário do episódio; horário já chegado:
postar no instagram.com. Legenda = a do `instagram` no `captionsFile`.
Depois que o Reel estiver no ar, registrar:

```bash
npx tsx scripts/publish-shorts.ts --corte {slug} --mark instagram={URL do Reel}
```

Agendado no Business Suite e ainda não no ar: relatar como pendente de
registro, com o horário. Fora da máquina Windows: deixar o passo ao editor
com o arquivo e a legenda.

## Passo 6 — Fechamento

```bash
npx tsx scripts/video-publish-registry-status.ts --corte {slug}
```

Tabela final, uma linha por destino com o estado lido do registro
(publicado/agendado com URL, pendente do timer com horário, guiado
pendente), mais: comentário do YouTube a fixar no Studio, `fallbackToDefault`
se houve, e o próximo episódio (`N+1`, tema pelo índice da pasta, se os
exports já existem).

## Fora do escopo

- X, TikTok e o repost da página no LinkedIn não estão nos destinos da série
  (episódios 1 e 2 saíram sem eles). Para incluir, o editor pede e o
  `destinos` do preset muda (X e TikTok seguem pela Buffer, Passo B5b do
  reference).
- Capa: os episódios saem com o frame automático. Capa própria segue a regra
  do corte avulso (`gen-youtube-thumb.ts --short-cover`, `--cover` no Passo 2).
- Trocar texto já agendado ou no ar, cancelar ou reagendar: `--update-scheduled`,
  `--update-published`, `--cancel`, `--reschedule` do `publish-shorts.ts --corte`
  (reference, mesma seção).
