---
name: diaria-overnight-v2-agy
description: "Piloto da #16653: versão curta do /diaria-overnight-agy. Aqui só faz a varredura e o briefing com o editor e grava as respostas nas issues; a fase autônoma só roda no Claude Code. Uso — `/diaria-overnight-v2-agy [--dry-run] [--bugs] [--priority P0,P1,P2,P3]`."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-overnight-v2-agy

Versão de `diaria-overnight-v2` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-overnight-v2/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Briefing, passo da sonda e passo 11: a fase autônoma não abre no `agy`. O `--phase autonomous` exige a sonda do par efetivo, que lê o transcript do Claude Code e aqui sai "transcript não encontrado"; sem sonda gravada, nem `--accept-divergent-model` passa. Não contorne nem siga desassistido sem o marker. Faça a varredura, a tabela e o briefing com o editor, grave as respostas nas issues e pare ali.
- Depois do briefing, ofereça as duas saídas: implementar agora com o editor por perto, por `/diaria-develop-agy --issues {elegíveis}`, ou deixar a fila para o `/diaria-overnight` do Claude Code. Antes de encerrar ou trocar, cada um sozinho no `run_command`: `npx tsx scripts/overnight-session-marker.ts --end` e `npx tsx scripts/lib/session-registry.ts end --kind overnight`. Diga que nenhuma issue foi implementada.
- `--agendado`: recuse e pare. A cadeia noturna (`scripts/overnight/run-nightly-chain.ts`) sobe o Claude Code no `300`; no `agy`, comando fora da lista liberada pede aprovação e não haveria quem respondesse.
- Retomada (`mode: resume`): a retomada também passa pelo `--phase autonomous`, então não continue a rodada aqui. Mostre o estado do plano e as PRs em voo e indique retomar no Claude Code.
- PRs já abertas (passos 4 e 5) e PRs órfãs do núcleo (seção 3, `merge-via-gate2` e `despachar-fixer`): só liste e classifique, sem merge, review nem fixer, e entregue a lista ao editor. Vale também para a fila de escaladas do contínuo: rode `list-continuo-escalation-queue.ts` sem `--apply`, que fecha PRs, e entregue o `destination` de cada uma. Review independente e merge ficam para a sessão que implementar.
- Briefing: não faça a pergunta "Incluir toda a fila desbloqueada nesta rodada?", já que nenhuma fila será trabalhada, e não grave `plan.json`: sem `report.md` ao lado, o `overnight-watchdog.ts` trataria a rodada encerrada como travada e mandaria alerta. Pule os passos 9 e 10 e toda gravação no plano, inclusive o `check-overnight-plan-briefing.ts`, que sai 2 sem o arquivo; não crie o arquivo para ele passar. As respostas ficam só nas issues. `check-watchdog-armed.ts` também não se aplica: não haverá fase autônoma para vigiar.
