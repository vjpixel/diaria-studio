# Teste A/B/C de assunto da Clarice News: histórico (2605 a 2609-10)

O envio Clarice testou 3 assuntos por ciclo (células A, B e C) de maio a outubro de 2026. Em 03/12/2026 o editor decidiu parar (#14710): cada ciclo sai com um assunto só. Este arquivo guarda o que se sabe dos ciclos testados, para a decisão não depender de notas de sessão.

## Fontes

- Assuntos por célula: arquivos de campanha de cada ciclo em `data/clarice-subscribers/{ciclo}/` (`sends/cells/campaigns-summary.json` em 2605-06, `segments/group-campaigns.json` nos demais), lidos em 04/12/2026. A contagem é de campanhas registradas, não de envios.
- Métricas: só o ciclo 2607-08 tem números fora do painel (nota de memória de 08/08/2026, tirada do "Resumo A/B/C por Audiência"). Os números dos outros ciclos só existem no painel Clarice (`workers/brevo-dashboard`, seções "Resumo A/B/C"). Quem remover essas seções do painel (resíduo da #14710) precisa copiar as tabelas para cá antes.

## Por ciclo

### 2605-06

| célula | assunto | campanhas |
|---|---|---:|
| A | Notícias do mês sobre IA: marco da IA vai a voto e Brasil ganha unicórnio | 7 |
| B | Notícias do mês sobre IA: Google retoma a liderança na corrida | 7 |
| C | Notícias do mês sobre IA: Agentes tomaram postos de trabalho | 7 |

Depois do teste, 14 campanhas saíram sem célula com o assunto da B ("Google retoma a liderança na corrida").

### 2606-07

Só 2 campanhas registradas no arquivo local, ambas sem célula: "Notícias do mês sobre IA: O mês em que o modelo virou agente". A nota de sessão citava um conflito neste ciclo (a célula líder em abertura não era a líder em clique), e foi por isso que o clique virou o critério de decisão. A tabela não foi guardada.

### 2607-08

| célula | assunto | campanhas | entregues | abertura | clique (CTOR) | cliques | unsub |
|---|---|---:|---:|---:|---:|---:|---:|
| A | Notícias do mês sobre IA: Agentes saem do controle | 6 | 5.635 | 28,5% | 6,3% | 101 | 0,76% |
| B | Notícias do mês sobre IA: O Brasil tira a IA do piloto | 6 | 5.634 | 27,7% | 1,8% | 28 | 0,85% |
| C | Notícias do mês sobre IA: EUA são potencial sócio e fiscal da IA | 6 | 5.636 | 28,0% | 4,1% | 65 | 0,85% |

Métricas dos 2 primeiros dias (01 e 02/08/2026), agregado frio + quente. A venceu por clique com p = 0,0049, e abertura e clique concordaram. O teste rodou 5 dias balanceados (d1 a d5) e, de d6 em diante, os envios saíram só com A (64 campanhas sem célula). O agregado bruto do período inteiro dilui A (0,56% de clique contra 0,57% de C) porque soma os dias de A sozinha, com audiência diferente; o recorte comparável é o dos dias balanceados.

Leitura de 05/08/2026 (registrada na skill `/diaria-clarice-envio`): com mais dias somados, o clique estava em p = 0,34, e concluir por clique exigiria cerca de 217.000 envios adicionais contra uma fila de cerca de 26.000. A abertura estava em 23,73%, 23,98% e 24,04%, com cerca de 9,4 mil por célula (diferença de 0,32 pp, p ≈ 0,61, poder para detectar 7,3% de lift relativo): os três assuntos eram equivalentes em abertura. Assunto move abertura; o clique depende do conteúdo, igual nas três células.

O encerramento de 11/08/2026 registrado no #5055 foi decisão editorial sobre uma leitura já sem significância (p 0,2715 no recálculo daquele dia).

### 2608-09

| célula | assunto | campanhas |
|---|---|---:|
| A | Notícias do mês sobre IA: Agentes escaparam do teste e atacaram de verdade | 15 |
| B | Notícias do mês sobre IA: O Brasil atraiu gigantes sem ter onde processar | 15 |
| C | Notícias do mês sobre IA: A promessa de menos trabalho não chegou | 15 |

As 77 campanhas sem célula deste ciclo saíram com "Notícias do mês sobre IA: Agentes saem do controle", o assunto vencedor do ciclo ANTERIOR (2607-08). É o defeito que a #14710 descreve: o estado global `data/clarice-abc-state.json` carregava o assunto travado de um ciclo para o seguinte.

### 2609-10

Sem células registradas: as 77 campanhas saíram com "Notícias do mês sobre IA: Agentes invadem governos e empresas". O mesmo estado global ainda travava esse assunto em 03/12/2026, e ele sairia nos envios do ciclo 2611-12 se o editor não o tivesse trocado à mão.

## O que mudou no código (#14710)

- `clarice-envio-run.ts` usa o assunto do ciclo (`resolveSubjectForCycle`) e cria uma lista por onda (ou por horário, no teste de horário). Não lê mais `data/clarice-abc-state.json`.
- Saíram `recommendAbcAction`, `resolveInheritedSubjects`, `scripts/lib/clarice-abc-state.ts`, a pausa `-abc-iniciar` e a ressalva de "poder baixo" do relatório.
- O teste A/B de conteúdo (`ab-test.json`, #9308) e o teste de horário (#5140) continuam.
