---
name: diaria-2-escrita-agy
description: "Roda a Etapa 2 (newsletter + social em paralelo, ambos a partir de `01-approved.json`). Uso — `/diaria-2-escrita-agy AAMMDD [newsletter|social]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-2-escrita-agy

Versão de `diaria-2-escrita` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-2-escrita/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava.
- `writer-destaque`: um despacho por destaque, em paralelo, guardando o PID de cada um e conferindo com `wait $pid; echo $?` (um `wait` sem argumento esconde a falha). É o único que gasta a cota do Claude.
- `humanizador-texto`: `--read` e `--out` apontam para o mesmo arquivo.
