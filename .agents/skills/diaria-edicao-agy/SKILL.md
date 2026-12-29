---
name: diaria-edicao-agy
description: "Roda as Etapas 1-4 da diar.ia.br (Pesquisa → Revisão). Uso — `/diaria-edicao-agy AAMMDD [--no-gates] [--skip canal[,canal...]]`. As Etapas 5-6 (#7983, fundidas) rodam em sessão separada — ver \"Fronteira de contexto pós-gate 4\" (#6171)."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-edicao-agy

Versão de `diaria-edicao` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-edicao/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Passo 2: rode o mesmo `run-edition-stages.ts` com `--backend agy`, em `run_command`, e espere terminar com `manage_task` (`status`). Ele leva mais de uma hora e roda cada etapa na skill `-agy`. O preflight avisa se faltar cota: repasse o aviso ao editor antes de seguir.
- Antes do passo 2, rode `gh run list --branch master --status failure --limit 10` e mostre as falhas ao editor: a etapa sem supervisão não pode usar `gh`.
- Passo 1b (respostas a assinantes): siga `.claude/agents/orchestrator-stage-0-replies.md` com a troca de Gmail das regras. Só rascunho, nunca `--send`.
- Passo 2b: o gate da Etapa 4 é nesta sessão. Aplique também a lista de `.agents/skills/diaria-4-revisao-agy/SKILL.md`.
- Depois do gate aprovado, pare e informe a sequência `/diaria-video-roteiro-agy` → `/diaria-video-montagem-agy` → `/diaria-publica-agy`, cada uma numa sessão nova.
