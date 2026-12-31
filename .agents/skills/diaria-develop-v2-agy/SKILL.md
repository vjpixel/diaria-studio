---
name: diaria-develop-v2-agy
description: "Piloto da #16653: versão curta do /diaria-develop-agy, para comparar com a atual. Sessão com o editor presente: desbloqueia ao vivo e leva o backlog ao merge. Uso — `/diaria-develop-v2-agy [AAMMDD] [--issues N,M] [--only A-E] [--bugs] [--priority P0,P1,P2,P3] [--track T] [--wave-policy auto|per_wave] [--dry-run] [--no-implement] [--serial]`."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-develop-v2-agy

Versão de `diaria-develop-v2` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-develop-v2/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Implementação, review, tamanho do review, PR sem merge, merge, commit e esperas: siga essas notas em `.agents/skills/diaria-develop-agy/SKILL.md`, com estas diferenças: elas substituem o despacho e o review das seções 4 e 5 do núcleo; a regra a seguir no worktree é `context/rodadas/subagente.md`, não `context/overnight-dispatch-rules.md`; os arquivos do review vão em `{dir}/review-{PR}/`; a retomada por `SendMessage` da categoria D também é você, no mesmo worktree, depois do ok do editor no Gate B.
- Valem também, da mesma lista, as notas de limite da sessão (5 unidades; a sessão nova é `/diaria-develop-v2-agy --issues {restantes}`) e de credencial, navegador e perguntas. Na categoria A, isso troca o "Colou no chat: gravar no `.env`": o guard nega essa gravação, e quem grava é o editor.
- Sonda do par efetivo e pin de `model`/`effort`: não se aplicam, porque a sonda lê o transcript do Claude Code. Pule e escreva "sonda indisponível: sessão do agy" no relatório. `SendMessage` e `ListAgents` não existem. Quem está vivo: `npx tsx scripts/lib/session-registry.ts list-active`. Pedidos de merge de outras sessões: `npx tsx scripts/lib/session-registry.ts merge-requests`, antes de cada merge e quando ficar ociosa. Sem como avisar outra sessão, sobreposição de arquivos com ela adia a unidade e vai para o plano; não siga supondo que ela foi avisada.
- Núcleo, seção 7: use o `dev-revisor` pelo mesmo caminho do review de PR, com o diff `{base_sha}..HEAD` em `data/`. Não coube ou falhou: registre `skipped` com o motivo. Custo: a nota de modelo e custo da mesma lista. Seção 9: `/usage` e `get_usage` não existem; anote "não medido".
