---
name: diaria-overnight-agy
description: "Prepara o turno do fim do dia (#2021) — varre as issues abertas, faz o briefing com o editor e grava as respostas nas issues. Não resolve a fila sozinho: a fase autônoma só roda no Claude Code. Uso — `/diaria-overnight-agy [--dry-run] [--bugs] [--priority P0,P1,P2,P3]`."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-overnight-agy

Versão de `diaria-overnight` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-overnight/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Fase 0, sonda e passo 8: a fase autônoma não abre no `agy`. O `--phase autonomous` exige a sonda do par efetivo, que lê o transcript do Claude Code e aqui sai "transcript não encontrado"; sem sonda gravada, nem `--accept-divergent-model` passa. Não contorne nem siga desassistido sem o marker. Faça a varredura, a tabela e o briefing com o editor, grave as respostas nas issues e pare ali.
- Depois do briefing, ofereça as duas saídas: implementar agora com o editor por perto, por `/diaria-develop-agy --issues {elegíveis}`, ou deixar a fila para o `/diaria-overnight` do Claude Code. Antes de encerrar ou trocar, cada um sozinho no `run_command`: `npx tsx scripts/overnight-session-marker.ts --end` e `npx tsx scripts/lib/session-registry.ts end --kind overnight`. Diga que nenhuma issue foi implementada.
- `--agendado`: recuse e pare. A cadeia noturna (`scripts/overnight/run-nightly-chain.ts`) sobe o Claude Code no `300`; no `agy`, comando fora da lista liberada pede aprovação e não haveria quem respondesse.
- Fase 0, passo 0 (`mode: resume`): a retomada também passa pelo `--phase autonomous`, então não continue a rodada aqui. Mostre o estado do plano e as PRs em voo e indique retomar no Claude Code.
- Fase 0, PRs já abertas (passos 2, 2b e 2c, e o `orphanAction` do passo 4): liste e classifique, mas não faça merge, review nem fixer delas aqui, nem das `overnight/` com CI verde nem das do Dependabot. Entregue a lista ao editor com a ação que cada script indicou. Vale também para a fila de escaladas do contínuo: rode `list-continuo-escalation-queue.ts` sem `--apply`, que fecha PRs, e entregue o `destination` de cada uma.
- Fase 0, registros que não valem aqui: não grave o evento `coordinator_model` com `claude-sonnet-5-6`, porque não é o modelo desta sessão. No passo 5, não faça a pergunta de loop estendido, já que nenhuma fila será trabalhada. No passo 7, não grave `plan.json`: sem `report.md` ao lado, o `overnight-watchdog.ts` trataria a rodada encerrada como travada e mandaria alerta. As respostas ficam só nas issues.
