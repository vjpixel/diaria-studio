---
name: diaria-brevo-diaria-agy
description: "Empacota o envio da edição diária pelo canal Brevo do editor (segmento Pending da Beehiiv, reativação; `platform.config.json` → `brevo_diaria`). O canal já faz parte do dispatch automático das Etapas 5/6 (#5772); esta skill é o disparo MANUAL/ad-hoc (retry, fora do fluxo, horário customizado). Uso — `/diaria-brevo-diaria-agy AAMMDD`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-brevo-diaria-agy

Versão de `diaria-brevo-diaria` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-brevo-diaria/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Passos 4, 6 e 8 são três gates separados, cada um com resposta explícita do editor em `ask_question` ou em texto. O sim de um não vale para o seguinte. Sem resposta, ou se a pergunta falhar, pare antes de rodar o comando do passo.
- Passo 4: `--confirm-mv` e `--i-know-this-skips-mv` só entram depois de mostrar ao editor a recusa impressa (custo estimado ou cobertura) e receber o sim para aquela flag.
- Passo 5: entregue o link `file://` (caminho absoluto) de `_internal/newsletter-final-brevo.html`, só depois de o `--dry-run` desta execução sair 0. Não há como abrir a página aqui: peça ao editor que leia o corpo e o bloco de intro antes do gate do Passo 6.
- Passo 7: se o comando for interrompido, leia `_internal/brevo-diaria-published.json` antes de repetir. Com `campaign_id` gravado, repetir sem `--force` reaproveita a campanha. Sem o arquivo, a campanha pode ter sido criada: peça ao editor que confira os rascunhos no painel da Brevo. Nunca use `--force` por conta própria. Se o e-mail de teste pode ter saído, pergunte ao editor se chegou antes de mandar outro.
- Passo 8: pergunte a data e a hora e repita-as por escrito (as duas datas, na semanal dividida) antes de rodar `schedule-daily-brevo.ts`. `--allow-other-date` só com o editor confirmando aquela data. Saída 3 ou 4, ou comando interrompido, é agendamento incerto: não diga que agendou nem que falhou; relate o `reason`, peça ao editor a conferência no painel da Brevo e só repita depois dela.
