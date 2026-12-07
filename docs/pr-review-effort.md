# Effort do review automatizado (#4234)

Movido do `CLAUDE.md` na rodada de enxugamento do #8228 — a regra viva ficou
lá em 1-2 linhas; a trajetória de decisão e o mecanismo completo ficam aqui.

## Trajetória (`low` → `max` → três faixas)

`max` por padrão desde 260728 (#4234); overnight resolve por limiar de diff
PRÓPRIO desde #6393 (260827); desde 261206 (#14931) o caminho geral tem uma
faixa intermediária `high`. `.claude/hooks/pr-create-review.mjs` resolve o
effort de toda PR criada via `gh pr create`.

| Caminho | Diff ponderado | Effort | Agentes |
|---|---|---|---|
| Geral | < 500 | `low` | 1 (`code-reviewer`) |
| Geral | 500 a 1500 (inclusive) | `high` | 2 (`code-reviewer` + `silent-failure-hunter`) |
| Geral | > 1500, ou tamanho desconhecido | `max` | 5 (fleet) |
| Overnight | < 1000, ou tamanho desconhecido | `low` | 1 |
| Overnight | 1000 a 1500 (inclusive) | `high` | 2 (`code-reviewer` + `silent-failure-hunter`) |
| Overnight | > 1500 | `max` | 5 |
| Qualquer | estado indeterminado (PR sem número, `gh` falhando, prazo do hook) | `max` | 5 |

**#14931 (261206, decisão do editor no `/diaria-develop`):** o limite
semanal da assinatura vinha estourando toda semana, e toda PR do caminho
geral com 500 linhas ou mais disparava a frota de 5. A faixa de 500 a 1500
linhas (`MAX_EFFORT_DIFF_LINE_THRESHOLD`, 1500 no lado `high`; 1501 já é
`max`) passou a `high`: `code-reviewer` e `silent-failure-hunter`, os dois em
`opus` pela tabela `REVIEW_AGENT_MODEL`, e os outros 3 analisadores ficam
reservados ao `max`. O motivo registrado no `effort_resolved` é `diff_medio`
(`agentes: 2`). O acompanhamento de 2 semanas da taxa de bugs pós-merge, com
reversão do teto se piorar, é a #14936.

**#14984 (261207, decisão do editor):** o #14931 deixou o overnight em `max`
a partir de 1000 linhas, e de 1000 a 1500 linhas ponderadas ele passou a
receber review mais caro que o develop (5 agentes contra 2; ex.: PR de 1200
linhas), contrariando a premissa do #6393 descrita abaixo. O overnight
ganhou a mesma faixa `high` de 1000 a 1500 em `resolveOvernightDiffEffort`,
com os motivos `branch_overnight_diff_medio` e
`sessao_overnight_ativa_diff_medio`; `max` só acima de 1500. Se o teto da
#14936 mudar, ele muda para os dois caminhos.

**Overnight** (branch `overnight/*` ou sessão overnight ativa) NÃO é mais
`low` incondicional — deixou de ser desde o #6393, que corrigiu uma
assimetria invertida em relação ao risco (o fluxo desassistido recebia
sempre o review mais fraco): resolve por tamanho de diff contra
`OVERNIGHT_EFFORT_DIFF_LINE_THRESHOLD` (1000 linhas, maior que o limiar
geral de propósito: a premissa do #6393 é o overnight nunca sair mais caro
que o develop no mesmo tamanho de diff, restaurada pelo #14984) — diff
conhecido < 1000 → `low`; de 1000 a 1500 → `high`; > 1500 → `max`; tamanho DESCONHECIDO (gh indisponível, JSON malformado) → `low`
(fail-direction barata preservada do comportamento pré-#6393, diferente do
caminho geral).

**Qualquer outro caso** (sem sinal de overnight) resolve por TAMANHO DE DIFF
desde #4813 (não mais direto pelo `DEFAULT_EFFORT`) — diff abaixo de
`EFFORT_DIFF_LINE_THRESHOLD` (500 linhas somando adições+remoções desde
#5420, 260816; era 300) → `low`; diff conhecido de 500 a 1500 → `high`
(#14931); diff conhecido > 1500 → `max`; tamanho DESCONHECIDO cai no
`DEFAULT_EFFORT`, hoje `max`, como fallback. Estado
indeterminado (gh indisponível, PR sem número na URL) → `max` como
fail-safe, independente do default. A mesma regra vale pro review ad-hoc
mid-sessão sem PR aberta.

**Decisão provisória do editor** — reverter é trocar a constante
`DEFAULT_EFFORT` por `"low"` no hook (uma linha; os testes de tamanho desconhecido
travam o valor). Desde o #14931 o primeiro botão de custo é o teto da faixa `high`
(`MAX_EFFORT_DIFF_LINE_THRESHOLD`); o `DEFAULT_EFFORT` só decide o tamanho
desconhecido (histórico completo da trajetória `low`→`max`:
`docs/claude-md-historical-incidents.md#princ-4234-effort-trajetoria`).

## Peso dos testes (#14112)

Decisão do editor no briefing de 27/11/2026: linhas adicionadas e removidas
sob `test/` contam com peso **0,5**, nos dois limiares (500 geral, 1000
overnight). Os demais paths mantêm peso 1. Por exemplo, 200 linhas de código
e 500 de testes contam como 450 (`low` no caminho geral); 1000 linhas só de
testes contam como 500 (`high` desde o #14931); 1000 de código e 1001 de
testes contam como 1500,5 (`max`). Não há arredondamento de meias linhas.

O hook consulta `additions,deletions,files` pelo `gh pr view` e desconta
metade das linhas de `test/` dos totais do PR. Se a lista de arquivos vier
incompleta, os arquivos omitidos mantêm peso 1; se ausente, usa o total
integral. Esse fallback conservador pode manter `max` em PRs grandes.
Falhas de consulta ou dados inválidos preservam as regras de tamanho
desconhecido de cada caminho descritas acima.

## Mecanismo executável (#4234)

Todo review automatizado — hook por PR e Fases 1.5 do overnight/develop —
dispatcha o agente `pr-review-toolkit:code-reviewer` (nome **prefixado**
pelo plugin; sem o prefixo dá `Agent type not found`) via ferramenta
**Agent** com `model` explícito no vocabulário que a ferramenta aceita (`sonnet`/`opus`/`haiku`/`fable` —
nunca ID pinado; #2019/#9003): `code-reviewer` e `silent-failure-hunter` em `"opus"`, `pr-test-analyzer`,
`comment-analyzer` e `type-design-analyzer` em `"sonnet"` (tabela `REVIEW_AGENT_MODEL` do hook). O Agent tool
**não tem parâmetro de effort** — o subagente herda o da sessão; effort executável só via agente dedicado com
`effort:` no frontmatter (pendência do #9043 item 1). Sempre passando no prompt o
range de diff **explícito** (o agente revisa `git diff` unstaged por
default) e a restrição **somente leitura** (sem edição de arquivo,
`checkout`, `stash`, `reset` ou commit — o checkout pode ser compartilhado
com outra sessão, incidentes 260703/260708).

**Só o hook por PR ramifica por effort** — `low` = 1 agente; `high` = 2
agentes em paralelo (`code-reviewer` + `silent-failure-hunter`, #14931); `max` = fleet
paralelo com `silent-failure-hunter`, `pr-test-analyzer`, `comment-analyzer`
e `type-design-analyzer`. As Fases 1.5 (review consolidado do
overnight/develop) dispatcham **sempre 1 agente**, sem ramificação por
effort: são mais leves por design, porque rodam sobre o diff acumulado da
rodada e o review leve por PR já passou antes.

Se o dispatch resolver `Agent type ... not found` (plugin ausente — sessão
cloud, clone fresco), cair no `general-purpose` com rubrico inline
(correctness, simplification/efficiency, test-coverage, security):
degradar pra review pior é aceitável, pular o review em silêncio não.

O comando `/code-review` em si segue **user-only** desde 260724 (gate de
plataforma, #4034) — o assistente não consegue invocá-lo, o editor sim.
