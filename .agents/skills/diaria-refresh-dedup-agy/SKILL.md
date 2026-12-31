---
name: diaria-refresh-dedup-agy
description: "(Opcional) Regenera manualmente `data/past-editions.md`. Normalmente não é necessário — `/diaria-1-pesquisa-agy` e `/diaria-edicao-agy` já fazem isso automaticamente no Stage 0. Obrigatório só depois de publicação manual (fora de `/diaria-5-publicacao-agy`); útil também para forçar refresh fora do fluxo ou inspecionar o diff."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-refresh-dedup-agy

Versão de `diaria-refresh-dedup` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-refresh-dedup/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Nenhum passo diverge: só valem as trocas gerais das regras.
