---
name: diaria-3-imagens-agy
description: "Roda a Etapa 3 (É IA? + imagens de destaque). Uso — `/diaria-3-imagens-agy AAMMDD [eia|d1|d2|d3]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-3-imagens-agy

Versão de `diaria-3-imagens` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-3-imagens/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava.
- `image-crop-reviewer`: passe cada imagem dos pares com `--image`.
- `stage-3-run.ts` passa de 10 minutos: rode em `run_command` e espere com `manage_task`.
