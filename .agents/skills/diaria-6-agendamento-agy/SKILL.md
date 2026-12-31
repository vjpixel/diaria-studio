---
name: diaria-6-agendamento-agy
description: "Roda a Etapa 6 (agendamento — gate humano + Schedule Kit + auto-reporter). Normalmente o `/diaria-5-publicacao-agy` encadeia pra cá sozinho na mesma sessão (#7983); use este comando pra RETOMAR quando isso não aconteceu. Uso — `/diaria-6-agendamento-agy [AAMMDD]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-6-agendamento-agy

Versão de `diaria-6-agendamento` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-6-agendamento/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava.
- Gate: agende só com resposta explícita do editor em `ask_question` ou em texto. Falha ao perguntar é parada, nunca aprovação. `--no-gates` passado pelo editor vale o que o playbook define.
- Respostas a assinantes (§6b-replies): a troca de Gmail das regras. Só rascunho.
