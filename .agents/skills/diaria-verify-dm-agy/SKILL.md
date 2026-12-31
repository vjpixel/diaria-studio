---
name: diaria-verify-dm-agy
description: "Aposentada (#17594) — a automação de DM da NexTags foi cancelada em 28/12/2026. Não há o que conferir; a pasta aguarda remoção pelo editor."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-verify-dm-agy

Versão de `diaria-verify-dm` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-verify-dm/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Skill aposentada: diga isso ao editor e pare.
