---
name: diaria-5-publicacao-agy
description: "Roda as Etapas 5 e 6 numa invocação só (#7983) — publicação auto (rascunho Kit + redes agendadas + Brevo diária), gate humano de agendamento, Schedule e auto-reporter. É a Etapa 5 isolada (dia sem vídeo, retomada, retry de canal); no dia normal a entrada é o `/diaria-publica-agy`. Uso — `/diaria-5-publicacao-agy [all|newsletter|social] AAMMDD`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-5-publicacao-agy

Versão de `diaria-5-publicacao` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-5-publicacao/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava.
- O e-mail de teste sai por `publish-newsletter-kit.ts --send-test` (não há UI do Kit). Busque-o com `fetch-test-email.ts`, rode `run-test-email-lints.ts` sobre o corpo gravado e siga você mesmo `.claude/agents/review-test-email.md` com o `email_file` e o `lint_report`, sem despachar o agente.
- X e TikTok: use o servidor MCP `buffer` por `call_mcp_tool`, com os mesmos nomes de ferramenta. Sem ele, grave cada post com `append-twitter-published.ts` ou `append-tiktok-published.ts` como `send_unknown`, com `--manual --reason "entregue ao editor para postar à mão (sem Buffer no agy)"` e `--scheduled-at <dueAt>` (a retomada não repete esse status, e `--manual` impede que a conferência use `list_posts`), e liste para o editor o texto, as imagens e o horário. Só grave `failed` se o editor disser que não postou nem agendou; `published` no TikTok exige `--url` do post, peça o link.
- A Etapa 5 encadeia a 6: siga `.agents/skills/diaria-6-agendamento-agy/SKILL.md` na mesma sessão.
- Se `check-publish-session-boundary.ts` recusar a sessão, abra uma conversa nova; nunca contorne.
