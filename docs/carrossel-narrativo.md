# Carrossel narrativo pintado (#16273)

Formato animado do carrossel do Instagram: a notícia contada em 6 a 10 slides, cada cena com 16 pinturas a óleo que só avançam, e o convite para assinar no fim. Visual aprovado pelo editor em 22/12/2026. Tem duas variações, escolhidas em `formato` na spec: **video**, as mesmas cenas num vídeo só, e **desenho**, uma pintura parada por cena (só à mão, fora do teste desde 23/12/2026).

## Teste de formatos (desde a 261224)

O Instagram alterna **animado** (carrossel de vídeos), **video** (vídeo único, sai como Reels) e **atual** (o carrossel de 5 imagens de sempre) entre D1, D2 e D3. A cada dia útil os formatos andam uma casa: em 3 edições cada um passa por todos os destaques, e em 15 passa também por todos os dias da semana em cada destaque. Config: `publishing.social.instagram.rodizio_carrossel`.

1. Depois do "sim" do gate 4, `carrossel-rodizio.ts iniciar` grava `_internal/carrossel/plano.json` e dispara um processo por carrossel. O `carrossel-roteirista` escreve a história a partir do `03-social.md` (a newsletter pode ter o erro intencional), o `carrossel-revisor` confere as imagens (até 3 rodadas) e o script pinta e monta.
2. O editor aprova a prévia no `/diaria-carrossel AAMMDD`, antes da Etapa 5. Sem aprovação, com falha ou sem tempo, sai o atual.
3. `carrossel-rodizio.ts medir` coleta alcance e interações 7 dias depois do post, em `data/metrics/carrossel-rodizio.jsonl`, e compara interações por conta alcançada com faixa de 95%. A faixa considera a variação entre posts. Só há conclusão com 15 edições e 12 posts de cada formato. O Reels também aparece fora do feed, então o alcance dos três não é comparável sozinho: a conclusão usa interações por conta alcançada. Ficam fora o animado que saiu parado e o atual que saiu no lugar de outro formato. O `iniciar` de cada edição mede sozinho, porque o id do post expira em 30 dias.

O formato acompanha a notícia: inverter destaques depois do plano não troca as histórias. Consumo por edição: cerca de 52 imagens do Codex com 5 cenas em cada um dos dois formatos pintados, mais as refeitas (medido em 22 e 23/12/2026: 36 imagens gastaram de 3% a 5% da cota semanal). O tempo depende do serviço: de 1 a 7 minutos por imagem, então a produção leva de 30 minutos a 1h30. A produção roda onde houver Codex logado, ffmpeg, Georgia e Python com OpenCV; numa máquina sem isso o item fica `falhou` com o motivo, e o `/diaria-carrossel` no Neo retoma.

As outras redes seguem com o carrossel atual nos três destaques.

## Produção à mão

Script: `scripts/carrossel-narrativo.ts` (uso no cabeçalho). As imagens saem só pela assinatura do Codex, nunca por API paga: 5 por cena, ~1 min cada, até 8 em paralelo.

1. Criar uma pasta com `spec.json`: URL da notícia (a mesma do destaque em `01-approved.json`), personagens fixos, imagem de referência deles e as cenas (título, texto, elenco e ação). O elenco diz quem aparece naquela cena; sem isso o gerador põe todos os personagens em todas. Quantidade que o texto afirma ("quatro de cinco") vai painel a painel na ação.
2. `roteiro`, e **conferir cada `roteiro-N.jpg` antes de pintar**: rosto trocado, movimento para trás, objeto no lugar errado, quantidade que não bate com o texto, ação ainda em curso na última linha (o final alterna as três últimas pinturas, e a cena andaria para trás). Corrigir a cena na spec e rodar `roteiro --cenas N --refazer`.
3. `pintar` e `montar --cta {edição}/04-d1-carousel-cta-4x5.jpg`. Conferir `prova-N.jpg` e os vídeos. Texto que não cabe dá erro: reescrever, nunca encolher.
4. Com o visual aprovado, `subir --edition-dir {edição}`, antes da Etapa 5 e com o Worker já atualizado. Ele recusa notícia que não é destaque da edição, slide de texto ou pintura antigos e, sem `--aceitar-avisos`, pintura que não casou com o roteiro.

Precisa de `ffmpeg`, Georgia instalada e do Python com OpenCV (o da montagem de vídeo).

## Vídeo único e a transição padrão

`"formato": "video"` pinta as cenas como o animado e, depois do `montar`, o `juntar` grava `video.mp4` (`scripts/carrossel/video_unico.py`, menos de 1 minuto). **É a transição padrão de vídeo da diar.ia.br** (editor, 23/12/2026), nunca corte seco: embaixo, pinceladas da cena nova cobrem a antiga; em cima, o papel sobe em quatro cliques e o texto novo é batido letra por letra; no fim, tinta cor de papel cobre a pintura e o convite é batido. O som é só do pincel, do papel e das teclas. Foram recusados: borracha com farelos, mimeógrafo, página virada e tinta passando sobre o texto.

São 5 s por cena mais 5,2 s de convite. O limite é de 6 cenas (35 s), porque a API do Instagram recusa Reels acima de cerca de 40 s.

## Publicação

`subir` grava `_internal/carrossel-narrativo.json`. O `publish-instagram.ts --schedule` usa o carrossel do destaque cuja notícia é a do manifesto, então trocar a ordem dos destaques não troca as histórias. Sem manifesto, ou com ele incompleto, sai o carrossel de sempre. O registro local grava `carousel_requested: "animado"`: é o pedido, não a prova do que saiu.

O vídeo único vai para a fila como `REELS`, com a capa do slide 1, e não tem reserva parada: se a Meta recusar o arquivo, o post vai para a DLQ e o alarme avisa. Sem `--schedule`, saem os slides parados.

O Worker monta o carrossel na Meta 10 minutos antes do horário e na hora só publica (#16511); montagem lenta segura o post por até 6 minutos. Se o Worker voltar a uma versão anterior ao #16511, rode `POST /rearm` em seguida: sem isso, os carrosséis com vídeo já agendados saem 10 minutos antes. Ele cria os slides de vídeo e, se algum falhar antes de o post existir, publica os mesmos slides parados. O registro fica em `GET /video-fallbacks`, e o alarme `worker-dlq-alarm.ts` (a cada 6 h) abre uma issue. Se não der para provar que o post com vídeo não saiu, ele não publica a segunda versão: vai para a DLQ como envio ambíguo. Medido em 22/12/2026 com 8 vídeos e 1 imagem, sem publicar: 84 s até o carrossel ficar pronto, para um teto de 130 s.

**Só o Instagram publica vídeo aqui.** Facebook, LinkedIn (PDF), TikTok, X e Threads seguem com o carrossel de sempre: TikTok e o multi-imagem do LinkedIn só aceitam imagem, e no Facebook a documentação não mostra vídeo misturado com fotos na página.
