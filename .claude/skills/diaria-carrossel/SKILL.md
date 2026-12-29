---
name: diaria-carrossel
description: Aprova o carrossel ilustrado e o vídeo único da edição no teste de formatos do Instagram (#16273) — mostra a prévia que a Etapa 4 mandou produzir em segundo plano, sobe os aprovados antes da Etapa 5 e imprime a comparação de engajamento. Também retoma a produção que falhou. Uso — `/diaria-carrossel AAMMDD`.
---

# /diaria-carrossel AAMMDD

O Instagram alterna três formatos entre D1, D2 e D3: **desenho** (carrossel ilustrado, pintura parada em tela cheia), **video** (as cenas num vídeo só, sem som, publicado como Reels) e **atual** (o carrossel de imagens de sempre). O rodízio anda uma casa por dia útil (`scripts/lib/carousel-rotation.ts`). A Etapa 4 dispara a produção depois do "sim" (§4e); esta skill mostra o resultado e grava a decisão do editor.

**Sem aprovação do editor sai o carrossel de sempre.** Nada aqui segura a edição, e nenhuma falha é halt. Não encadeia com nenhuma outra skill (#5578). `$1` = AAMMDD; sem data, `npx tsx scripts/lib/find-current-edition.ts --stage 5` e a mais recente, com banner.

```bash
EDITION_DIR=$(npx tsx scripts/lib/find-current-edition.ts --resolve {AAMMDD})
```

## 1. Situação

```bash
npx tsx scripts/carrossel-rodizio.ts status --edition-dir {EDITION_DIR}
```

- `itens` vazio, ou algum `falhou`/`não iniciado` → `npx tsx scripts/carrossel-rodizio.ts iniciar --edition-dir {EDITION_DIR}` (retoma de onde parou; exige o gate 4 aprovado). `detalhe` diz o motivo; "esta máquina não produz" = rodar esta skill no Neo.
- `produzindo` → leva de 30 minutos a 1h30, conforme a velocidade do `agy` e do Codex. Dizer isso e parar; não fazer polling. Log em `_internal/carrossel/{item}/producao.log`.
- `aguardando_aprovacao` com destaques → passo 2.

## 2. Prévia e aprovação

```bash
npx tsx scripts/carrossel-rodizio.ts previa --edition-dir {EDITION_DIR}
```

Publicar os `arquivos` do JSON como **Artifact privado** (`publish_files` do servidor de artefatos: `as` = nome do arquivo, `path` = caminho absoluto em `dir`; se o cliente recusar o caminho por `data/` ser link, usar o caminho resolvido). Sem essa ferramenta, enviar os arquivos ao editor na conversa.

Antes de perguntar, conferir o texto dos slides contra `03-social.md`: fato, número e atribuição. A capa leva o título aprovado do destaque (lido do `02-reviewed.md`) e não mostra texto de apoio. Erro de texto: corrigir `titulo`/`texto` em `_internal/carrossel/{item}/spec.json`, rodar `npx tsx scripts/carrossel-narrativo.ts montar --dir {item}` (no `video`, também `juntar --dir {item}`) e refazer a prévia. Não gasta imagem nova.

`AskUserQuestion`, com o link e os `avisos` de cada um: **usar todos**, **só um deles** ou **nenhum**. A resposta tem de ser do editor nesta conversa.

```bash
npx tsx scripts/carrossel-rodizio.ts aprovar --edition-dir {EDITION_DIR} --destaques d1,d2
npx tsx scripts/carrossel-rodizio.ts recusar --edition-dir {EDITION_DIR} --destaques d3
```

`aprovar` sobe os slides e grava o manifesto que o `publish-instagram.ts` lê. **Se a Etapa 5 já rodou**, o post agendado não muda sozinho: `retract-social-destaque.ts --edition-dir {EDITION_DIR} --destaque dN --channels instagram --confirm` e, só com o cancelamento confirmado, `publish-instagram.ts --edition-dir {EDITION_DIR} --schedule`.

Pedido de mudança numa cena: editar `cena`/`elenco` na spec, `carrossel-narrativo.ts roteiro --dir {item} --cenas N --refazer`, conferir a imagem, `pintar` (só no `video`), `montar`, `juntar` (só no `video`) e refazer a prévia (`docs/carrossel-narrativo.md`). Mudança feita depois do `aprovar` só vale com um novo `aprovar`.

## 3. Placar do teste

```bash
npx tsx scripts/carrossel-rodizio.ts medir
```

O `iniciar` de cada edição já mede sozinho; aqui é para ver o placar. Mede os posts com 7 dias ou mais (`data/metrics/carrossel-rodizio.jsonl`) e compara interações por conta alcançada (no Threads, que não dá alcance, por visualização). Repetir a `Conclusão` como veio: com poucos posts ela diz que é cedo, e "sem diferença clara" não vira preferência por um formato. Exit 1 = algum post não medido, aviso apenas. Encerrar o teste é decisão do editor: `publishing.social.instagram.rodizio_carrossel.enabled: false`.
