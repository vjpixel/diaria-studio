---
name: diaria-desbloqueia-agy
description: "Sessão SÓ DE DESBLOQUEIO — lê a issue inteira, com TODOS os comentários, antes de perguntar, roda os comandos que destravam e pergunta ao editor só o que depende dele (bloqueada, fora-de-rodada, sem sinal), grava a resposta como comentário e re-rotea. Não implementa nem abre PR. Uso — `/diaria-desbloqueia-agy [--issues N,M] [--track bloqueada|develop|sem-sinal|fora-de-rodada] [--skip-sem-sinal] [--incluir-engavetadas]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-desbloqueia-agy

Versão de `diaria-desbloqueia` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-desbloqueia/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Bloco do turno único e do pin de modelo (topo da skill): no `agy` não há pin nem par a preservar. O que continua valendo é não encerrar o turno com leitura ou comando pendente e não perguntar com scan pela metade.
- Comandos com `timeout: 570000` ou `600000` (Passo 0, scan do Passo 1, `desbloqueia-apply.ts` do Passo 4): se o `run_command` passar para segundo plano, acompanhe por `manage_task` (`status`) até o código de saída. Só leia o JSON do scan depois dele; estourou, divida por `--issues N,M`.
- Passos 3, 3b e 3c: mande no máximo 4 perguntas por `ask_question`, com até 4 opções cada e a recomendada identificada, e siga em chamadas seguidas. Pergunta sem resposta não vira decisão: a issue fica como estava e entra no resumo.
- Passo 3b (ação imediata) e token colado: comando que o guard ou o editor negar é relatado como não feito, com o comando exato para ele rodar. Login em conta e clique em painel são sempre do editor, porque aqui não há navegador. O valor de um segredo não vai para `ask_question`, comentário, arquivo de plano nem argumento de comando.
- Passo 5, sonda do modelo: não rode `effective-model-probe.ts`, que lê o transcript do Claude Code. No resumo, escreva `Par efetivo: sonda indisponível (sessão do agy)`.
