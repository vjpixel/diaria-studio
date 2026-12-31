---
name: humanizador-agy
description: "Remove marcas de texto gerado por IA em português brasileiro. Use ao editar ou revisar textos para que soem mais naturais."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# humanizador-agy

Versão de `humanizador` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `~/.claude/skills/humanizador/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- O playbook mora no perfil do usuário (`~` é a pasta dele). Se o arquivo não existir, pare e peça ao editor para seguir o passo do humanizador em `docs/setup.md`.
- Trabalhe no texto que o editor passar e siga todos os passos do playbook, sem resumir o processo.
