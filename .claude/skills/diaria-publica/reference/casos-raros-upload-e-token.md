# Casos raros do upload, da legenda e do token das Páginas

Referência de `/diaria-publica`, lida sob demanda (#14040). Gatilho: retry de `grant` depois de interrupção ou consumo; o `--upload` saiu com exit 1; o upload avisou `legenda NÃO enviada` (ou a legenda precisa ir depois, em vídeo já publicado); o plano do vertical avisou Página do Facebook sem credencial.

## Retry depois de interrupção

Continuação do item 6 de "Autorização vinculada ao plano" (SKILL.md, #12654).

Depois de uma invalidação ou de um consumo do destino (a execução que voltou interrompida já consumiu), o `grant` novo só sai com releituras gravadas (`--record`) que cubram TODOS os eventos: o `--since` vai até o evento **mais antigo** ainda não coberto por uma releitura anterior (a recusa do `grant` diz qual). Releitura `unreadable` ou que acusou o destino como saído não deixa autorizar. O processo que consumiu a última autorização do destino precisa ter terminado (conferido por PID nesta máquina; o `grant` de retry roda na máquina do consumo). Aprovar de novo antes de executar (o editor mudou a capa, por exemplo) troca a autorização sem exigir releitura.

**Estado incerto conferido.** Destino acusado só por estado incerto (marcador `pending` do upload do horizontal, marca de envio do vertical sem registro) bloqueia o retry até o editor conferir a conta. Se ele não achar o post, o `grant` aceita `--override-uncertain-file` (o que o editor conferiu, via Write em `_internal/arg-override-uncertain.txt`; o texto fica gravado na autorização); o horizontal com marcador `pending` segue exigindo `--force` no `--upload`. Destino com registro de saída nunca aceita o override.

## Exit 1 do `--upload`

- **exit 1** — nada enviado (credencial ausente, vídeo ausente, canal errado, erro da API antes dos bytes, registro ilegível ou de outra edição). A mensagem diz o que fazer. Três exceções em que o vídeo PODE existir, e a mensagem manda conferir o canal antes de rodar de novo:
  - falha a partir do envio dos bytes (5xx, rede caindo, resposta sem id). O registro vira `status: upload_indeterminado`, e o próximo `--upload` recusa até `--force`. Antes do `--force`, conferir no Studio se o vídeo subiu;
  - o YouTube marcou o vídeo como `failed`/`rejected`/`deleted` na releitura. O registro fica gravado, e a mensagem traz o motivo;
  - vídeo enviado sem conseguir gravar o registro.

  E um caso em que nada foi enviado mas o editor decide (#11132): o canal tem um vídeo no dia BRT da edição sem a marca dela (sem AAMMDD, `utm_campaign` nem o título do D1 — pode ser uma live ou um vídeo avulso). O log lista todos os candidatos por período, com VIDEO_ID, link, título e data; nada é gravado e o link não vai para o D1. Mostrar ao editor e, conforme a resposta, rodar de novo com `--accept-period-match VIDEO_ID` (seleciona o candidato desta edição pelo ID: registra com `source: "already-on-channel"` e põe o link no D1) ou com `--force` (não é: sobe o vídeo da edição).

## Legenda depois do upload

Token sem o escopo `youtube.force-ssl` (gerado antes do #11384): o vídeo sobe normalmente e sai `[aviso] legenda NÃO enviada` com o comando de setup (o podcast, no Passo A3 do SKILL.md, depende do mesmo escopo e sai com `[aviso]` junto). Refazer o setup é o **único** passo para o editor: rodar no terminal dele `npx tsx scripts/youtube-oauth-setup.ts` (renova o refresh token com o escopo novo; no 300, `npm run sync-env`). Depois, só a legenda, pelo `videoId` do registro:

```bash
npx tsx scripts/publish-youtube.ts {AAMMDD} --captions-only
```

(`--force` envia outra faixa quando já há uma registrada.) Backfill de edição já publicada (#12078): `srt {AAMMDD} --seq youtube --from-final …` da `/diaria-video-montagem` e depois este `--captions-only`; ele não faz nada se o registro já tem `captions.ok` (`[ok] legenda já enviada`), e com `--force` adiciona uma 2ª faixa sem apagar a anterior (apagar a velha no Studio ou conferir no `captions.list`). Vídeo no canal sem registro na edição (os horizontais antigos, fora dos 25 uploads que o `--accept-period-match` varre, #12429): `--captions-only --video-id VIDEO_ID` envia só a legenda (confere as faixas antes e não envia se já há pt-BR enviada, sem `--force`), sem gravar registro nem tocar em playlist, título ou metadados; `--dry-run` junto mostra o plano sem rede. Até o setup ser refeito, a legenda vai pelo Studio (Legendas → Enviar arquivo) e entra no relato como pendência do editor.

## Página do Facebook sem token

Página sem token (`[aviso] facebook:{slug}: sem credencial`) não bloqueia as outras. Para gerar o token, o **editor** roda no terminal dele (o token nunca passa pelo chat):

```bash
npx tsx scripts/facebook-page-token-setup.ts --pages vjpixel
```

O script pede o User Access Token do Graph API Explorer (permissões `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`; os escopos `instagram_basic` e `instagram_content_publish` só são necessários se o Instagram voltar a ter uma página como autora — desde #11223 a autora é a diar.ia.br, pelo token do env), lê sem eco na tela e grava id + token de página no `.env` e no Doppler. Nunca pedir nem colar o token aqui.
