---
name: diaria-publica-agy
description: "Entrada do dia normal depois do gate 4 (#12620) — publica os dois vídeos da edição (série \"notícias de IA\", o Pixel comentando o D1) e, entre eles, as Etapas 5 e 6 com o link do vídeo no D1 (#12591). Parte A, horizontal no YouTube pela API; Parte B, vertical em Shorts, Reels, Instagram, X, TikTok, Threads e LinkedIn. Roda depois da `/diaria-video-montagem-agy`. Não confundir com `/diaria-5-publicacao-agy`, que é a Etapa 5 isolada. Alias `/diaria-publica-video`; `/diaria-youtube` e `/diaria-shorts` são aliases só de vídeo. Uso — `/diaria-publica-agy AAMMDD [--so horizontal|vertical] [--sem-publicacao] [--skip canal[,canal...]] [--video-url URL]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-publica-agy

Versão de `diaria-publica` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-publica/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava.
- Leia o playbook e os arquivos de `reference/` por partes, só quando chegar no passo.
- Não há navegador: todo passo de Claude in Chrome vira passo do editor. Junte no fim uma lista curta com o link, o arquivo e o texto prontos de cada um. Nunca diga que foi feito.
- Task agendada one-shot (`by: agent-scheduled-task`): a ferramenta `schedule` morre com a sessão. Só um comando `npx tsx …` pode virar timer: no `300`, depois do `check-task` com exit 0, `systemd-run --user --on-calendar='AAAA-MM-DD HH:MM:SS UTC' --timer-property=Persistent=true --setenv=PATH="$PATH" --working-directory=<checkout> -- <npx com caminho absoluto> tsx …`, e confira em `systemctl --user list-timers` (o comentário fixado já faz isso em `youtube-post-comment.ts`). Comando de barra ou passo de navegador, como a capa vertical do Short (B3a), nunca vira timer: não registre dono com `defer`, liste para o editor e relate como pendente. Fora do `300`, informe o comando e o horário ao editor. Esse timer não tem retry nem alarme e some se a máquina reiniciar: diga isso ao editor, com o horário para conferir no `journalctl --user -u <unidade>`.
- Etapas 5 e 6: siga `.agents/skills/diaria-5-publicacao-agy/SKILL.md` e `.agents/skills/diaria-6-agendamento-agy/SKILL.md`.
- `run_in_background`: `run_command` e `manage_task`.
- Sem o passo B3a, `publica-phase.ts join` sai 1: é esperado só se a única pendência for a capa do `youtube_shorts`; qualquer outra é falha. Depois que o editor aplicar a capa, rode o `short-vertical-cover.ts confirm` do playbook.
