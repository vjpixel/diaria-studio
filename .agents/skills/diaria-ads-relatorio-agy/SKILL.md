---
name: diaria-ads-relatorio-agy
description: "Relatório diário do teste de 3 canais pagos (teste 2608) — CAC da janela móvel + contexto de janela (fim/coorte madura/gasto esperado) + achados de gasto acima do esperado. Fonte canônica desta skill, que a task LOCAL do Claude Code `relatorio-diario-teste-2608` (no Neo, fora deste repo) referencia em vez de duplicar em prosa."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-ads-relatorio-agy

Versão de `diaria-ads-relatorio` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-ads-relatorio/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- A task diária `relatorio-diario-teste-2608` é do app do Claude no Neo: aqui a skill só roda à mão. Não crie nem desative task; se `janelaEncerrada` vier `true`, sugira ao editor desativá-la lá.
- Passo 2c: não há navegador para abrir os painéis. Use o gasto ao vivo do Google e da Meta (Passo 1b), escreva em `fonte` que veio da API e que o painel não foi conferido, e peça ao editor o acumulado do painel de cada braço para reconciliar. Braço cuja fonte ao vivo falhou: peça o número; sem ele, não grave a linha e diga que ficou faltando. Nunca use o valor planejado.
- Passo 2c: deixe vazios `cliques`, `impressoes`, `cpc_medio`, `conversoes` e `custo_por_conversao` se o editor não os passar. `leitores_acumulado` continua obrigatório, por `cac-report.ts`.
- Passo 2c: a task do Neo grava os mesmos CSVs. Antes de acrescentar, procure linha do mesmo canal e da mesma data em `clicks-2608.csv`; se houver, mostre a diferença ao editor em vez de duplicar.
