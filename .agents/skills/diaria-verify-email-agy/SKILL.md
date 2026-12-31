---
name: diaria-verify-email-agy
description: "Confere e-mail (Kit e Brevo) antes de dar como pronto — teste recebido, links e boxes certos, e os envios já agendados com a versão nova. Use depois de mudar template, box, link, assunto ou renderer de e-mail. Só GET nas APIs; não envia nem altera e-mail."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-verify-email-agy

Versão de `diaria-verify-email` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-verify-email/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Passo 4: rode `fetch-test-email.ts` e, no Kit, `run-test-email-lints.ts` como o playbook manda. Depois siga você mesmo `.claude/agents/review-test-email.md` com o `email_file` e, no Kit, o `lint_report`, sem despachar o agente. Sem o corpo em disco, ou com lint que não rodou, o resultado é "não verificado".
