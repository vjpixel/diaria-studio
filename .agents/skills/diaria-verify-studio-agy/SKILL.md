---
name: diaria-verify-studio-agy
description: "Confere mudança no Studio — a tela alterada carrega e a ação principal funciona, sem erro no console nem no log. Use depois de mexer em scripts/studio-ui/ ou em dado que uma tela do Studio lê."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-verify-studio-agy

Versão de `diaria-verify-studio` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-verify-studio/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Passo 1: suba o servidor em `run_command` de segundo plano e, no fim, encerre só essa tarefa.
- Passos 2, 3 e 6: não há navegador. Confira por HTTP o que der (`curl` na rota e na API que a tela lê: status, trecho novo, campo novo) e entregue ao editor a URL local, a ação a executar e o que olhar. A URL `127.0.0.1` só abre na máquina onde o servidor roda.
- Sem a resposta do editor, tela, ação e console ficam "não verificado": rota com 200 não prova que a tela carrega.
