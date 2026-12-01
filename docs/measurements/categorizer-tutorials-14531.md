# Categorizador: tutoriais PT-BR (#14531)

Medição local em 01/12/2026 contra o checkout base `c10c00113`, sem chamadas
à API nem alterações em `data/`.

## Replay histórico (#5995/#9882)

Comando antes/depois: `npx tsx scripts/analyze-bucket-overrides.ts --replay --all`.
A comparação anterior usa os módulos originais da base; a posterior usa o fix.
A coluna Depois foi atualizada após o review: hint isolado deixa de ser regra forte
e títulos de deliberação jornalística não bastam como instrução ao leitor.

| Medida | Antes | Depois |
| --- | ---: | ---: |
| Edições | 149 | 149 |
| Pares item × aprovado | 7.599 | 7.599 |
| Acertos do replay | 7.277 (95,76%) | 7.278 (95,78%) |
| Melhorias contra classificação congelada | 75 | 77 |
| Regressões contra classificação congelada | 262 | 263 |
| Resíduo RADAR → USE MELHOR | 20/50 | 18/50 |
| Resíduo total de movimentos | 60/135 | 58/135 |

Os números de regressões comparam cada versão com a classificação histórica,
não são regressões introduzidas por este diff. O replay reutiliza vereditos
semânticos congelados quando a regra atual continua em fallback; não mede a
qualidade da nova rubrica TypeSafe. O aprovado também inclui silêncio do editor,
um sinal mais fraco que uma correção explícita.

## Amostra cega disponível (#5995)

`data/bucket-blind-labels.json` contém 22 itens rotulados. Aplicar
`categoryToBucket(categorizeWithRule(item).category)` contra `item.label` dá
**11/22 antes e 11/22 depois**. Esta comparação é apenas determinística:
não inclui a API TypeSafe e não reproduz a avaliação semântica histórica.
Não há evidência aqui de melhora na acurácia semântica da amostra cega.

## Regressões automatizadas

Os títulos Cora/Exame da edição 261201 agora retornam `tutorial`, mesmo com
`type_hint: noticia` e resumo que não descreve o guia. Também se verificam
passo a passo, prompts, ativação e negativos conceituais. O transporte semântico
é testado com fetch simulado: opção `use_melhor`, pistas do pesquisador/bônus,
preservação de regras fortes e gate de lançamento oficial.

## Revisão da PR #14536

Rebase sobre master remove os commits e todos os arquivos exclusivos da #14532.
O eval de produção lê `semantic-tiebreaker-use_melhor` como `use_melhor`,
inclusive se o item foi movido depois: coleta, acurácia por regra e matriz
de confusão têm teste. O recorte binário histórico do relatório continua
separado da acurácia geral.

O prompt agora oferece uma única decisão entre três categorias; `state` lista
explicitamente os campos enviados. `type_hint` e `hands_on` continuam pistas
semânticas, sem determinar sozinhos o balde. Não houve chamada paga à TypeSafe:
o replay e os testes com fetch simulado não demonstram a acurácia da rubrica
semântica nova. A medição cega determinística continua 11/22 itens rotulados
(o arquivo contém 69 itens, dos quais 22 têm label).

CI anterior: o log obtido pelo endpoint Actions de job identificou
`test/docs-index.test.ts` como falha real do shard 2; o índice foi regenerado.
O gate de agent-eval era disparado pelos prompts da #14532 e passa no diff
restrito à #14531, sem exigir label.
