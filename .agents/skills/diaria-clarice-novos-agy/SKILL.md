---
name: diaria-clarice-novos-agy
description: "Fecha o laço cadastro novo no Stripe → verificação MillionVerifier → campanha disparada na hora com a edição mensal mais recente da Clarice. Roda sozinha 2x/dia (09:00 e 18:00 BRT, tasks `Diaria-Clarice-Novos`/`Diaria-Clarice-Novos-Tarde`); esta skill é o caminho MANUAL/ad-hoc, mesmo orquestrador, sem gate humano (#4347)."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-clarice-novos-agy

Versão de `diaria-clarice-novos` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-clarice-novos/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Sem `--dry-run`, o script dispara e-mail real na hora e não tem gate: a chamada do editor é a única autorização. Rode só o que ele pediu, com as flags que ele deu. Se ele pediu simulação ou teste, use `--dry-run`.
- `--force`, `--confirm` e `--subject` só entram depois de um abort, com a mensagem mostrada ao editor e o sim dele para aquela flag, em `ask_question` ou em texto.
- Kill switch: se a rodada sair pausada, relate e pare. `--set enabled` liga também o disparo automático de 2x por dia: só com pedido explícito do editor.
- Rode uma vez, em `run_command`, e espere terminar com `manage_task`. Se for interrompido ou a saída se perder, o disparo é incerto: não rode de novo; leia o relatório em `data/clarice-subscribers/novos-reports/` e peça ao editor que confira a campanha no painel da Brevo.
- Saída 3 é disparo incerto: diga isso, não diga que enviou, e não repita nesta sessão. Saída 4: os contatos estão presos na campanha; mostre ao editor o comando que o relatório traz e só rode com o ok dele. Saída 105: caiu por rede sem selecionar nem enviar nada; aqui ninguém tenta de novo sozinho, então relate e rode outra vez só se o editor pedir.
