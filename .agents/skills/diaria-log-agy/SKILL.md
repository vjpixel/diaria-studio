---
name: diaria-log-agy
description: "Lê `data/run-log.jsonl` e mostra eventos recentes (info/warn/error) com filtros opcionais por edição ou nível. Use quando algo deu errado na pipeline e você quer que eu investigue."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-log-agy

Versão de `diaria-log` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-log/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Nenhum passo diverge: só valem as trocas gerais das regras.
- Investigar um erro termina em diagnóstico ou issue. Não corrija código sem o editor pedir nesta conversa.
