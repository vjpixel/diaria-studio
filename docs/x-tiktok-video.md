# Vídeo único no X e no TikTok pela Buffer (#16582)

Vale para os passos 5c-3b e 5c-3e do `orchestrator-stage-5.md`. O `prep-twitter-posts.ts` e o `prep-tiktok-posts.ts` trazem, no destaque com vídeo aprovado (`/diaria-carrossel`), `posts[i].video = { url, cover }`. Os `images` do mesmo item são as pinturas paradas, a reserva.

1. `upload_asset` com `video.url`. `processing`: reler pelo `list_assets` até `ready`. `failed`: um novo `upload_asset`, uma vez.
2. `create_post` com `assets: [{ video: { id } }]` no lugar das imagens (no D1 com resposta em thread, também no 1º item). O resto é igual ao do passo.
3. Upload sem `ready`, ou recusa EXPLÍCITA do vídeo pelo `create_post`: postar com `images`.
4. Envio ambíguo (timeout, resposta sem `id`): `send_unknown`, como sempre. Nunca mandar a reserva por cima.

No `append-{twitter,tiktok}-published.ts`, `--carousel-format` diz o que de fato foi enviado: o `posts[i].carouselFormat` do prep, ou `video_parado` quando saiu a reserva. Item sem o campo (4º post): omitir a flag. Vale para todo `--status`, inclusive `send_unknown` e `failed`.
