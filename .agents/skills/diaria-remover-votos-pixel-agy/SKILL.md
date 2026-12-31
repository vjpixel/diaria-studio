---
name: diaria-remover-votos-pixel-agy
description: "Remove os votos do editor (pixel@memelab.com.br e vjpixel@gmail.com) do leaderboard do \"É IA?\", para que testes e curadoria dele não entrem no ranking público. Usa `scripts/purge-leaderboard.ts` (plano via dry-run e execução direta; a invocação é a confirmação). Uso — `/diaria-remover-votos-pixel-agy`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-remover-votos-pixel-agy

Versão de `diaria-remover-votos-pixel` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-remover-votos-pixel/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- A dispensa de confirmação do playbook vale só quando o editor digitou o comando nesta conversa. Rodando por `agy -p`, por agendamento ou encadeada em outra skill, mostre o dry-run e pare.
