---
name: diaria-continuo-agy
description: "Sessão CONTÍNUA que nunca termina sozinha (#5293) — derivada do overnight, mesma maquinaria de implementação, outro critério de parada; toda invocação se auto-envolve em `/loop` (#5332). Ver \"Itens 3-6\" antes do 1º uso em produção. Uso — `/diaria-continuo-agy [--dry-run] [--bugs] [--priority P0,P1,P2,P3]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-continuo-agy

Versão de `diaria-continuo` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-continuo/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- "Mecanismo de auto-envolvimento" e "Integração com `/loop` e `ScheduleWakeup`": não existem no `agy`. Pule os dois blocos, não procure o `--via-loop` e faça uma passada só do "Loop invariável". No fim diga, sem rodeio, que a sessão não é contínua aqui e que a próxima passada depende de o editor chamar `/diaria-continuo-agy` de novo. Não crie timer nem use a ferramenta `schedule` para imitar o loop.
- Implementação e commit: siga só essas duas notas em `.agents/skills/diaria-develop-agy/SKILL.md`, com o prefixo de branch `continuo/` no lugar de `develop/`. A unidade termina com a PR aberta, não com o merge; as notas de merge de lá não valem aqui.
- Cauda da Fase 1 (CI, gate, merge): abra a PR e pare. O kind `continuo` não tem autoridade de merge (#7702); quem revisa e mergeia é o `continuo-pr-review.sh`, no `300`. O hook de review não dispara aqui: publique o self-review com `gh pr comment N --body-file {arquivo}`, com `<!-- self-review: true -->` sozinho na primeira linha, dizendo que não houve revisor independente. Não se registre como `develop` nem `overnight` para poder mergear.
- Passos de pergunta: `ask_question` bloqueia a passada como o playbook prevê, com o heartbeat `--phase aguardando-resposta` gravado antes. Editor sem responder: a issue fica como está e vai para o resumo. Fila seca: não durma nem agende; encerre a passada.
- Fim da passada: rode sozinho `npx tsx scripts/lib/session-registry.ts end --kind continuo`. Se recusar por trabalho não commitado, resolva pelo resgate do playbook antes de sair, sem forçar. Tarefa aberta em `manage_task` também se encerra antes.
- Review consolidado e custo: a passada não mergeia, então pule a Fase 1.5 e diga. As medições por transcript não valem para o `agy`: registre `unavailable`, nunca zero.
