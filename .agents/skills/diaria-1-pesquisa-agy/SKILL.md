---
name: diaria-1-pesquisa-agy
description: "Roda apenas a Etapa 1 (pesquisa + verify + dedup + categorize + score). Útil para retry isolado. Uso — `/diaria-1-pesquisa-agy AAMMDD`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-1-pesquisa-agy

Versão de `diaria-1-pesquisa` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-1-pesquisa/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava.
- Fase `continue` do Stage 0: passe `--mcp-chrome false --mcp-gmail false`. O check de falhas de CI (Gmail) vira `gh run list --branch master --status failure --limit 10`; em etapa sem supervisão o guard nega `gh`: registre no log que não foi checado e siga. Beehiiv: pule.
- `source-researcher` e `discovery-searcher` buscam na web pelo próprio despacho; inclua o `site:` no prompt como o playbook manda.
