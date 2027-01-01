---
name: diaria-edicao-agy
description: "Roda as Etapas 1-4 da diar.ia.br (Pesquisa → Revisão). Uso — `/diaria-edicao-agy AAMMDD [--no-gates] [--skip canal[,canal...]]`. As Etapas 5-6 (#7983, fundidas) rodam em sessão separada — ver \"Fronteira de contexto pós-gate 4\" (#6171)."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-edicao-agy

Versão de `diaria-edicao` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-edicao/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Passo 2: rode o mesmo `run-edition-stages.ts` com `--backend agy`, em `run_command`, e espere terminar com `manage_task` (`status`). Ele leva mais de uma hora e roda cada etapa na skill `-agy`. O `manage_task` não impõe o limite de 2 h do playbook: passe `--deadline-min 240`, senão o runner assume 120 minutos (#18177) e pode recusar a repetição de uma etapa sem necessidade. O preflight avisa se faltar cota: repasse o aviso ao editor antes de seguir.
- Antes do passo 2, rode `gh run list --branch master --status failure --limit 10` e mostre as falhas ao editor: a etapa sem supervisão não pode usar `gh`.
- Passo 1b (respostas a assinantes): siga `.claude/agents/orchestrator-stage-0-replies.md` com a troca de Gmail das regras. Só rascunho, nunca `--send`.
- Passo 2b: o gate da Etapa 4 é nesta sessão. Aplique também a lista de `.agents/skills/diaria-4-revisao-agy/SKILL.md`.
- Depois do gate aprovado, pare e informe o próximo passo, cada comando numa sessão nova. Dia com vídeo: `/diaria-video-roteiro-agy AAMMDD` → `/diaria-video-montagem-agy AAMMDD` → `/diaria-publica-agy AAMMDD`. Dia sem vídeo (o editor disse, ou há `_internal/no-video.json`): `npx tsx scripts/set-d1-no-video.ts AAMMDD` se o arquivo faltar, depois `/diaria-5-publicacao-agy AAMMDD`.
- Conversa nova pelo Antigravity (#18038): SÓ quando o editor, depois do gate aprovado, pedir para seguir. Aprovar o gate não é esse pedido, e `--no-gates` também não (#5578, #6171). Com a variável `ANTIGRAVITY_LS_ADDRESS` definida, use a skill built-in `conversations` para chamar `ConversationService/CreateConversation` com `projectId` (o do projeto atual), `model: "pro"` e `prompt: [{"text": "<primeiro comando do próximo passo, com AAMMDD>"}]`, uma vez só, e devolva o link `conversation://<id>`. Não rode o comando nesta conversa. Sem a variável, sem a skill, sem o `projectId` ou com erro, diga o que falhou e passe o comando para o editor abrir numa conversa nova; se não der para saber se a conversa foi criada, avise e não repita a chamada.
