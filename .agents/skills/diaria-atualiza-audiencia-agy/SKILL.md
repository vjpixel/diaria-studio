---
name: diaria-atualiza-audiencia-agy
description: "Regera `context/audience-profile.md` combinando CTR comportamental com as respostas do formulário do onboarding (formulario.diar.ia.br). Desde a decisão 10 do editor (#10605, 08/11/2026) a survey da Beehiiv foi descartada — o script `scripts/audience-run.ts` lê o formulário sozinho, sem MCP."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-atualiza-audiencia-agy

Versão de `diaria-atualiza-audiencia` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-atualiza-audiencia/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Nenhum passo diverge: só valem as trocas gerais das regras. Se o script sair 1 por token ausente ou formulário ilegível, relate a mensagem e pare; não procure o token em arquivo de credencial.
