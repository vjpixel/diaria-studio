---
name: diaria-apoios-sync-agy
description: "Sincroniza o nível de recompensa de apoio (apoia.se) com o custom field `apoio_nivel` no Kit, projeta as cinco tags de audiência, as duas allowlists e os tokens de apoio e atualiza os caches do painel Apoios. Dry-run por padrão; `--push` grava de verdade. Não precisa de navegador. Uso — `/diaria-apoios-sync-agy [--push] [--allow-partial] [--force-blast-radius]`."
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-apoios-sync-agy

Versão de `diaria-apoios-sync` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-apoios-sync/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Passo 1: rode sem `--show-emails`. Com a flag, o e-mail dos apoiadores entraria na conversa e iria para o modelo do Google. Mostre o diff mascarado; se o editor quiser ver os e-mails, entregue o comando com a flag para ele rodar no próprio terminal. Máscara igual não prova que é a mesma pessoa: compare também as contagens do diff e, com divergência ou máscara repetida, peça que o editor confira no terminal dele.
- Passo 2: só `ask_question` ou resposta em texto do editor autoriza `--push`, com o diff do Passo 1 já mostrado na conversa. Sem resposta, ou se a pergunta falhar, pare ali: não trate como "Aplicar", "Só projeções" nem "Não aplicar".
- Passos 2 e 4: `--allow-partial` e `--force-blast-radius` exigem uma pergunta própria para cada recusa, com o motivo que o script imprimiu. A resposta do gate do Passo 2 não vale para elas.
- Passo 3: a espera é nesta sessão, porque não há como agendar a retomada. Rode `sleep 300` em `run_command`, espere com `manage_task` e repita o dry-run do Passo 1. Se a sessão for acabar antes de convergir, não rode o Passo 4: relate que o nível foi gravado e que as projeções e o painel ficaram pendentes.
- Passo 4: rode um comando por vez e leia a saída de cada um. Se um `--push` for interrompido ou a saída se perder, rode o dry-run do mesmo comando para ver o que falta antes de repetir.
