# Carrossel narrativo pintado (#16273)

Formatos pintados do carrossel do Instagram: a notícia contada em 5 cenas ou mais, a óleo, com o convite para assinar no fim. Escolhidos em `formato` na spec: **desenho**, o carrossel ilustrado (uma pintura parada por cena), e **video**, as cenas num vídeo só (16 pinturas por cena). O antigo **animado** (um vídeo por slide) saiu do teste no #16669; o que foi gravado com ele continua legível e publicável.

Visual aprovado pelo editor na 261224: pintura em tela cheia (4:5), texto claro por cima com escurecimento suave, figuras embaixo e fundo escuro em cima. A capa mostra só o título aprovado do destaque, grande, com o traço da marca; os cards têm título menor e texto de apoio maior. O carrossel ilustrado numera os slides no canto (2/6); o vídeo não.

## Pessoa real no retrato (#18009)

Só o protagonista da notícia, quando é figura pública adulta, é retratado de forma reconhecível. Os papéis anônimos seguem inventados; pessoa privada, menor e vítima aparecem só no texto. A cena mostra apenas o que os fatos sustentam (roteirista e revisor).

O `carrossel-roteirista` marca a figura em `pessoa_publica` (`nome`, `organizacao`, `personagem`, `sem_retrato`). No passo `personagens`, o script busca a foto pela API da Wikipedia, da Wikidata e do Wikimedia Commons (`scripts/lib/retrato-publico.ts`) e a passa como referência ao gerador; as cenas usam só a folha de personagens. A foto só vale quando o artigo cita uma das organizações (trava de homônimo), é de uma pessoa com data de nascimento na Wikidata e adulta, e o arquivo está no Commons em domínio público, CC0, CC BY ou CC BY-SA. A origem (URL do arquivo, autor, licença e URL da licença) fica em `retrato.json`, ao lado de `foto-referencia.jpg`, na pasta do carrossel, como registro interno.

| Situação | O que sai | Aviso no `status` e na prévia |
|---|---|---|
| foto livre aceita | retrato pela foto | conferir a pessoa (a prévia mostra a foto, o título e a descrição do artigo) |
| sem foto livre | figura anônima, sem rosto em destaque, ou símbolo | a pessoa não foi retratada |
| o gerador recusa, ou termina sem imagem | figura anônima (o pedido não é reescrito para tentar de novo) | a pessoa não foi retratada, com o motivo |
| falha técnica (Wikimedia ou gerador: 429, 5xx, timeout, rede, cota sem outro gerador) | o item falha; a retomada tenta de novo | nenhum |

**O post não leva crédito da foto** (decisão do editor de 31/12/2026, na #18009): "não precisamos dar crédito, pois é só inspiração e a imagem é de uma figura pública com imagem amplamente divulgada". O filtro de licença livre continua.

Para tentar o retrato de novo depois de cair na figura anônima, apague `spec.json` do item e rode `produzir`: a história nova sai, e o que a anterior deixou (folha de personagens, registro do retrato, roteiros e `revisao.json`) é apagado antes.

## Teste de formatos (desde a 261224)

O Instagram alterna **desenho** (carrossel ilustrado), **video** (vídeo único, sai como Reels) e **atual** (o carrossel de 5 imagens de sempre) entre D1, D2 e D3. A cada dia útil os formatos andam uma casa: em 3 edições cada um passa por todos os destaques, e em 15 passa também por todos os dias da semana em cada destaque. Config: `publishing.social.instagram.rodizio_carrossel`.

1. Depois do "sim" do gate 4, `carrossel-rodizio.ts iniciar` grava `_internal/carrossel/plano.json` e dispara um processo por carrossel. O `carrossel-roteirista` escreve a história a partir do `03-social.md` (a newsletter pode ter o erro intencional). Antes de qualquer imagem, o `carrossel-conferente` compara título e texto de cada slide (a capa não) com esses fatos: divergência volta ao roteirista e, se persistir ou se a conferência falhar, vira aviso no `status` e na prévia (`sentido.json`, #17654). Depois o `carrossel-revisor` confere as imagens (até 3 rodadas, medindo o espaço livre pelo texto real de cada slide) e o script pinta e monta.
2. O editor aprova a prévia no `/diaria-carrossel AAMMDD`, antes da Etapa 5. Sem aprovação, com falha ou sem tempo, sai o atual.
3. `carrossel-rodizio.ts medir` coleta alcance e interações 7 dias depois do post, em `data/metrics/carrossel-rodizio.jsonl`, e compara interações por conta alcançada com faixa de 95%. A faixa considera a variação entre posts. Só há conclusão com 15 edições e 12 posts de cada formato. O Reels também aparece fora do feed, então o alcance dos três não é comparável sozinho: a conclusão usa interações por conta alcançada. Ficam fora o animado antigo que saiu parado e o atual que saiu no lugar de outro formato. O `iniciar` de cada edição mede sozinho, porque o id do post expira em 30 dias.

O formato acompanha a notícia: inverter destaques depois do plano não troca as histórias. Consumo por edição com 5 cenas: 1 imagem por cena no ilustrado e 5 no vídeo, cerca de 32, mais as refeitas. O tempo depende do serviço (de 1 a 7 minutos por imagem). A produção roda onde houver Georgia e o gerador logado (`agy` ou Codex no ilustrado, Codex no vídeo, #17645); o vídeo pede também ffmpeg e Python com OpenCV. Numa máquina sem isso o item fica `falhou` com o motivo, e o `/diaria-carrossel` no Neo retoma.

## As outras redes (#16582)

A Etapa 5 lê o mesmo manifesto. O registro (`06-social-published.json`) grava `carousel_format` por rede, e a comparação é sempre dentro de cada rede, nunca somada.

| Rede | `desenho` | `video` |
|---|---|---|
| Facebook | carrossel ilustrado | vídeo, com as pinturas de reserva |
| Threads | carrossel ilustrado | vídeo, com as pinturas de reserva |
| LinkedIn | carrossel ilustrado, como PDF | carrossel atual; troca à mão, abaixo |
| X | 4 primeiras pinturas | vídeo, com as pinturas de reserva |
| TikTok | carrossel ilustrado | vídeo, com as pinturas de reserva |
| YouTube | nada | o vídeo como Short, fora da comparação |

Nas redes que recebem o carrossel ilustrado, o último slide é o CTA do carrossel de sempre daquela rede, não o convite do Instagram.

**Vídeo no Threads:** o Worker publica o container `VIDEO` no horário. Se o vídeo falhar antes de o post existir, sai a reserva da mesma entry, e o registro em `/video-fallbacks` vira issue (contar o post como `video_parado`; o registro local guarda o pedido, `video`). Publish ambíguo não dispara a reserva. Worker sem este suporte recusa o enfileiramento e o script agenda a reserva (`video_parado`).

**Vídeo no LinkedIn, passo guiado:** o webhook e o Worker só levam imagem. `npx tsx scripts/linkedin-video-guiado.ts --edition-dir {edição}` prepara o arquivo abaixo de 10 MB, a legenda e o horário; conferir em Posts agendados se ele já não está lá (retomada), agendar no compositor da página e rodar de novo com `--confirmar`, que cancela o carrossel. Sem confirmação, o script consulta a fila e o disparo do Worker e diz o que fazer: apagar o vídeo, rodar de novo ou conferir a página. Sem a troca, sai o carrossel atual.

**Short no YouTube:** `npx tsx scripts/publish-destaque-short.ts --edition-dir {edição}` agenda o vídeo no horário do destaque, 1 por edição, com a campanha `destaque-{AAMMDD}` na descrição (é o que o separa do horizontal e do vertical). Trocar ou reagendar o destaque é à mão no Studio.

**Vídeo no Facebook:** `POST /{page-id}/videos` com o `file_url` do R2, agendado; o registro leva `media_format: "video"` e o id do vídeo. Se a Meta recusar (envio ou processamento), saem as pinturas paradas (`video_parado`); envio sem resposta vira `send_unknown`, sem repetir. O `--reschedule` muda o horário do próprio vídeo, sem repostar.

Aprovar depois da Etapa 5 não muda o que já foi agendado em nenhuma rede. O `medir` cobre o Instagram, a página diar.ia.br do Facebook e o Threads, cada um comparado só consigo (no Facebook, alcance = `post_total_media_view_unique`, entrada `lifetime`, e interações = reações de `post_reactions_by_type_total` + comentários + compartilhamentos). Ler comentários exige `pages_read_user_content`: sem essa permissão eles ficam ausentes e o placar do Facebook compara só reações e compartilhamentos (#17842).

**Medição no Threads:** a [API de insights](https://developers.facebook.com/docs/threads/insights) não dá alcance (contas únicas) nem salvamentos por post, só `views`, `likes`, `replies`, `reposts`, `quotes` e `shares` (`views` e `shares` ainda marcadas como em desenvolvimento). Por isso a comparação do Threads é interações **por visualização**, e não se compara com a taxa das outras redes. O id do post vem do registro (`platform_post_id` ou `threads_media_id`) ou do registro do envio no Worker (30 dias); o token é o `THREADS_ACCESS_TOKEN`, com o escopo `threads_manage_insights`. Post sem `carousel_format` fica de fora. X e TikTok não são medidos.

## Produção à mão

Script: `scripts/carrossel-narrativo.ts` (uso no cabeçalho). As imagens saem por assinatura: no ilustrado pelo `agy`, com o Codex de reserva; no vídeo pelo Codex (#17645). O Codex tem uma repetição; só se ele falhar de novo vai a API do Google, com a mesma imagem de referência (#17649, custo e registro em `docs/antigravity-image.md`): 1 por cena no `desenho`, 5 no `video`, ~1 min cada, até 8 em paralelo.

1. Criar uma pasta com `spec.json`: URL da notícia (a mesma do destaque em `01-approved.json`), personagens fixos, imagem de referência deles e as cenas (título, texto, elenco e ação). O elenco diz quem aparece naquela cena; sem isso o gerador põe todos os personagens em todas. Quantidade que o texto afirma ("quatro de cinco") vai painel a painel na ação.
2. `roteiro`, depois `revisao`, e **conferir cada `revisao-N.jpg` antes de pintar** (no `video` ela já vem sem o pé que o quadro pronto perde; o `roteiro-N.jpg` mostra o pé inteiro e engana). Folha que o `revisao` recusa tem o roteiro apagado: rodar `roteiro` de novo. O que procurar: rosto trocado, movimento para trás, objeto no lugar errado, quantidade que não bate com o texto, ação ainda em curso na última linha (o final alterna as três últimas pinturas, e a cena andaria para trás), ação escondida pela borda de baixo. Corrigir a cena na spec e rodar `roteiro --cenas N --refazer`.
3. `pintar` (só no `video`) e `montar --cta {edição}/04-d1-carousel-cta-4x5.jpg`. Conferir `prova-N.jpg` e os vídeos. Texto que não cabe dá erro: reescrever, nunca encolher.
4. Com o visual aprovado, `subir --edition-dir {edição}`, antes da Etapa 5 e com o Worker já atualizado. Ele recusa notícia que não é destaque da edição, slide de texto ou pintura antigos e, sem `--aceitar-avisos`, pintura que não casou com o roteiro.

Precisa de `ffmpeg`, Georgia instalada e do Python com OpenCV (o da montagem de vídeo).

## Vídeo único e a transição padrão

`"formato": "video"` pinta 16 quadros por cena e, depois do `montar`, o `juntar` grava `video.mp4` (`scripts/carrossel/video_unico.py`). **É a transição padrão de vídeo da diar.ia.br**, nunca corte seco: pinceladas da cena nova cobrem a antiga na tela toda e o texto é batido rápido, letra por letra, sem balanço; no fim, tinta cor de papel cobre a pintura e o convite é batido. A pincelada fica viva do começo ao fim, sem tremor (contorno e tom não mudam de lugar entre as pinturas). Sem som e sem numeração.

Capa de 4 s, cards de 6,5 s e convite de 4,5 s: 34,5 s com 5 cenas. O limite de 5 cenas é escolha editorial, não da API. O teto técnico é o do publicador (`publishing.shorts.instagram_api_max_seconds_by_account`, hoje sem teto na @diar.ia.br), e o `juntar` falha antes de montar um vídeo acima dele.

## Publicação

`subir` grava `_internal/carrossel-narrativo.json`. O `publish-instagram.ts --schedule` usa o carrossel do destaque cuja notícia é a do manifesto, então trocar a ordem dos destaques não troca as histórias. Sem manifesto, ou com ele incompleto, sai o carrossel de sempre. O `carousel_format` do registro local é o pedido, não a prova do que saiu. A capa que não bate mais com o título aprovado aparece no `status` e na prévia, e o `aprovar` recusa e diz como refazer. Refazer tira a aprovação anterior daquela notícia. As pinturas sem texto do vídeo ficam fora de `data/` e somem depois do `juntar`: para juntar de novo, rode `montar` antes.

O vídeo único vai para a fila como `REELS`, com a capa do slide 1, e não tem reserva parada: se a Meta recusar o arquivo, o post vai para a DLQ e o alarme avisa. O primeiro envio (D2 da 261224, 24/12/2026), sem faixa de áudio, foi aceito (#16773). Sem `--schedule`, saem os slides parados.

O Worker monta o carrossel na Meta 10 minutos antes do horário e na hora só publica (#16511); montagem lenta segura o post por até 6 minutos. Se o Worker voltar a uma versão anterior ao #16511, rode `POST /rearm` em seguida: sem isso, os carrosséis com vídeo já agendados saem 10 minutos antes. Ele cria os slides de vídeo e, se algum falhar antes de o post existir, publica os mesmos slides parados. O registro fica em `GET /video-fallbacks`, e o alarme `worker-dlq-alarm.ts` (a cada 6 h) abre uma issue. Se não der para provar que o post com vídeo não saiu, ele não publica a segunda versão: vai para a DLQ como envio ambíguo. Medido em 22/12/2026 com 8 vídeos e 1 imagem, sem publicar: 84 s até o carrossel ficar pronto, para um teto de 130 s.

O que cada outra rede recebe está em "As outras redes", acima.
