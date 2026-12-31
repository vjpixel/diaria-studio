---
name: diaria-mes-erros-agy
description: "Lista os erros intencionais declarados pelo editor nas edições de um mês (concurso \"ache o erro\") a partir do `_internal/intentional-error.json` de cada edição, numa tabela com categoria, local, descrição e valor correto; aponta edições sem declaração. Argumento — YYMM (ex 2605)."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-mes-erros-agy

Versão de `diaria-mes-erros` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-mes-erros/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Nenhum passo diverge: só valem as trocas gerais das regras.
