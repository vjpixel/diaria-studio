---
name: diaria-source-health-agy
description: "Mostra a saúde agregada de cada fonte cadastrada (successes, failures, timeouts, duração média) e permite inspecionar o log individual de uma fonte específica para auditoria fina."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-source-health-agy

Versão de `diaria-source-health` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-source-health/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Nenhum passo diverge: só valem as trocas gerais das regras.
- `search_web` não serve para achar o endereço novo de um feed (termos do Google). Peça o link ao editor.
