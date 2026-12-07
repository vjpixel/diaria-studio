# Teste A/B/C de assunto da Clarice News: histórico (2605 a 2609-10)

O envio Clarice testou 3 assuntos por ciclo (células A, B e C) de maio a outubro de 2026. Em 03/12/2026 o editor decidiu parar (#14710): cada ciclo sai com um assunto só. Este arquivo guarda o que se sabe dos ciclos testados, para a decisão não depender de notas de sessão.

## Fontes

- Assuntos por célula: arquivos de campanha de cada ciclo em `data/clarice-subscribers/{ciclo}/` (`sends/cells/campaigns-summary.json` em 2605-06, `segments/group-campaigns.json` nos demais), lidos em 04/12/2026. A contagem é de campanhas registradas, não de envios.
- Métricas de 2607-08 na seção do ciclo: nota de memória de 08/08/2026, tirada do "Resumo A/B/C por Audiência" do painel.
- Tabelas "Métricas reconstruídas" (04/12/2026): o painel já não mostrava os ciclos antigos (a janela ao vivo de campanhas não alcança 2026), então as tabelas saíram do arquivo de campanhas que o painel guarda no KV do Cloudflare (`dash:campaigns:archive-index` + `stats:{id}`, o mesmo que alimenta "Totais por mês"; leitura só do KV, nenhuma chamada à Brevo). Critérios, iguais aos do painel: célula pelo sufixo do nome da campanha, só os dias (BRT) em que as 3 células saíram, abertura e clique sobre entregues, CTOR = cliques ÷ aberturas, unsub sobre enviados, p do z-test de duas proporções entre a líder e a 2ª. Diferenças em relação ao painel: os cliques são os de `globalStats` (o arquivo não guarda `campaignStats`), sem a atribuição à lista do #4559; e não há separação fria/quente (o arquivo não guarda o nome da lista). As aberturas são as de hoje, maiores que as lidas no dia do teste (a abertura continua chegando depois).
- O painel deixou de mostrar o Resumo A/B/C na #14710 (PR do resíduo).

## Por ciclo

### 2605-06

| célula | assunto | campanhas |
|---|---|---:|
| A | Notícias do mês sobre IA: marco da IA vai a voto e Brasil ganha unicórnio | 7 |
| B | Notícias do mês sobre IA: Google retoma a liderança na corrida | 7 |
| C | Notícias do mês sobre IA: Agentes tomaram postos de trabalho | 7 |

Depois do teste, 14 campanhas saíram sem célula com o assunto da B ("Google retoma a liderança na corrida").

Métricas reconstruídas (dias com as 3 células: 10, 11 e 12/06/2026; de 13/06 em diante A saiu e B/C seguiram até a consolidação em B, fora da comparação):

| célula | campanhas | entregues | abertura | cliques | clique/entregues | CTOR | unsub |
|---|---:|---:|---:|---:|---:|---:|---:|
| A | 3 | 529 | 25,52% | 13 | 2,46% | 9,63% | 2,62% |
| B | 3 | 527 | 28,27% | 12 | 2,28% | 8,05% | 2,25% |
| C | 3 | 528 | 25,38% | 9 | 1,70% | 6,72% | 2,26% |

Clique: A à frente de B com p = 0,85. Abertura: B à frente de A com p = 0,31. Nenhuma diferença significativa com ~530 entregues por célula; a escolha de B foi editorial.

### 2606-07

Só 2 campanhas registradas no arquivo local, ambas sem célula: "Notícias do mês sobre IA: O mês em que o modelo virou agente". A nota de sessão citava um conflito neste ciclo (a célula líder em abertura não era a líder em clique), e foi por isso que o clique virou o critério de decisão.

Os assuntos por célula aparecem truncados no nome das campanhas do arquivo do painel: A "Brasil, Anthro…", B "O mês em que o…" (o assunto que seguiu depois do teste), C "Soberania, seg…".

Métricas reconstruídas (dias com as 3 células: 03, 04 e 05/07/2026, quentes e frias juntas; o envio só da B em 07/07 ficou fora):

| célula | campanhas | entregues | abertura | cliques | clique/entregues | CTOR | unsub |
|---|---:|---:|---:|---:|---:|---:|---:|
| A | 3 | 3.423 | 42,51% | 244 | 7,13% | 16,77% | 2,03% |
| B | 3 | 3.422 | 40,50% | 321 | 9,38% | 23,16% | 2,00% |
| C | 3 | 3.429 | 39,98% | 208 | 6,07% | 15,17% | 2,73% |

Clique: B à frente de A com p = 0,0007. Abertura: A à frente de B com p = 0,09. É o conflito citado na nota: A liderava em abertura e B, a vencedora, em clique.

### 2607-08

| célula | assunto | campanhas | entregues | abertura | clique (CTOR) | cliques | unsub |
|---|---|---:|---:|---:|---:|---:|---:|
| A | Notícias do mês sobre IA: Agentes saem do controle | 6 | 5.635 | 28,5% | 6,3% | 101 | 0,76% |
| B | Notícias do mês sobre IA: O Brasil tira a IA do piloto | 6 | 5.634 | 27,7% | 1,8% | 28 | 0,85% |
| C | Notícias do mês sobre IA: EUA são potencial sócio e fiscal da IA | 6 | 5.636 | 28,0% | 4,1% | 65 | 0,85% |

Métricas dos 2 primeiros dias (01 e 02/08/2026), agregado frio + quente. A venceu por clique com p = 0,0049, e abertura e clique concordaram. O teste rodou 5 dias balanceados (d1 a d5) e, de d6 em diante, os envios saíram só com A (64 campanhas sem célula). O agregado bruto do período inteiro dilui A (0,56% de clique contra 0,57% de C) porque soma os dias de A sozinha, com audiência diferente; o recorte comparável é o dos dias balanceados.

Leitura de 05/08/2026 (registrada na skill `/diaria-clarice-envio`): com mais dias somados, o clique estava em p = 0,34, e concluir por clique exigiria cerca de 217.000 envios adicionais contra uma fila de cerca de 26.000. A abertura estava em 23,73%, 23,98% e 24,04%, com cerca de 9,4 mil por célula (diferença de 0,32 pp, p ≈ 0,61, poder para detectar 7,3% de lift relativo): os três assuntos eram equivalentes em abertura. Assunto move abertura; o clique depende do conteúdo, igual nas três células.

O encerramento de 11/08/2026 registrado no #5055 foi decisão editorial sobre uma leitura já sem significância (p 0,2715 no recálculo daquele dia).

Métricas reconstruídas dos 5 dias balanceados (01 a 05/08/2026), para comparação com a tabela acima:

| célula | campanhas | entregues | abertura | cliques | clique/entregues | CTOR | unsub |
|---|---:|---:|---:|---:|---:|---:|---:|
| A | 5 | 9.366 | 24,45% | 159 | 1,70% | 6,94% | 0,95% |
| B | 5 | 9.378 | 24,17% | 90 | 0,96% | 3,97% | 0,82% |
| C | 5 | 9.367 | 24,59% | 264 | 2,82% | 11,46% | 1,05% |

Aqui C lidera o clique, ao contrário da leitura do painel. É a distorção do #4559: `globalStats` conta cliques que a Brevo não liga a nenhum contato da lista (uma campanha fria deste ciclo concentrava 166 deles), e o painel decidia só por cliques atribuídos. Os entregues dos 2 primeiros dias batem com a tabela acima (5.635, 5.634 e 5.636); nesses 2 dias, com cliques de `globalStats`, A também liderava (133 contra 44 da B e 90 da C). Para decidir este ciclo, vale a tabela acima.

### 2608-09

| célula | assunto | campanhas |
|---|---|---:|
| A | Notícias do mês sobre IA: Agentes escaparam do teste e atacaram de verdade | 15 |
| B | Notícias do mês sobre IA: O Brasil atraiu gigantes sem ter onde processar | 15 |
| C | Notícias do mês sobre IA: A promessa de menos trabalho não chegou | 15 |

As 77 campanhas sem célula deste ciclo saíram com "Notícias do mês sobre IA: Agentes saem do controle", o assunto vencedor do ciclo ANTERIOR (2607-08). É o defeito que a #14710 descreve: o estado global `data/clarice-abc-state.json` carregava o assunto travado de um ciclo para o seguinte.

Métricas reconstruídas (14 grupos com as 3 células, em 12 dias entre 01/09 e 26/09/2026; em 01/09 e em 10/09 houve 2 grupos no dia):

| célula | campanhas | entregues | abertura | cliques | clique/entregues | CTOR | unsub |
|---|---:|---:|---:|---:|---:|---:|---:|
| A | 14 | 73.678 | 26,07% | 617 | 0,84% | 3,21% | 1,01% |
| B | 14 | 73.681 | 25,49% | 636 | 0,86% | 3,39% | 0,94% |
| C | 14 | 73.751 | 25,63% | 744 | 1,01% | 3,94% | 0,92% |

Clique: C à frente de B com p = 0,0037 (cliques de `globalStats`, sem a atribuição à lista; ver a ressalva de 2607-08). Abertura: A à frente de C com p = 0,056. O arquivo local conta 15 campanhas por célula; a 15ª não aparece entre as enviadas do arquivo do painel.

### 2609-10

Sem células registradas: as 77 campanhas saíram com "Notícias do mês sobre IA: Agentes invadem governos e empresas". O mesmo estado global ainda travava esse assunto em 03/12/2026, e ele sairia nos envios do ciclo 2611-12 se o editor não o tivesse trocado à mão.

## O que mudou no código (#14710)

- `clarice-envio-run.ts` usa o assunto do ciclo (`resolveSubjectForCycle`) e cria uma lista por onda (ou por horário, no teste de horário). Não lê mais `data/clarice-abc-state.json`.
- Saíram `recommendAbcAction`, `resolveInheritedSubjects`, `scripts/lib/clarice-abc-state.ts`, a pausa `-abc-iniciar` e a ressalva de "poder baixo" do relatório.
- O painel Clarice (`workers/brevo-dashboard` e `/painel/clarice` do Studio) não mostra mais o Resumo A/B/C (diário, por audiência e mensal por data) nem a nota de célula não reconhecida do `--group`. Saiu `scripts/lib/shared/clarice-abc-audience.ts`: a classificação fria/quente foi para `brevo-campaign-stats.ts` e o teste de duas proporções para `two-proportion-test.ts`, que o teste de horário e o experimento de CTA seguem usando.
- O teste A/B de conteúdo (`ab-test.json`, #9308) e o teste de horário (#5140) continuam.
