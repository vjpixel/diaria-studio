---
name: diaria-pacote-semanal-agy
description: "Pacote semanal numa sessão só (#13022) — retro (carrosséis de sábado e domingo), newsletter semanal do LinkedIn, post da Stack, e-mail semanal do Claude (Claude em Dia) e resumo semanal dos apoiadores, com seleção por clique compartilhada e UM gate consolidado; depois do sim agenda a retro, aprova a Stack e agenda os dois e-mails. Uso — `/diaria-pacote-semanal-agy [AAMMDD-do-sabado] [--no-gates]`."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-pacote-semanal-agy

Versão de `diaria-pacote-semanal` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-pacote-semanal/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- As skills irmãs têm versão própria: além do trecho que o `read-skill-section.ts` devolve, leia e aplique a lista de `.agents/skills/diaria-retro-semanal-agy/SKILL.md`, `diaria-linkedin-semanal-agy`, `diaria-stack-agy` e `diaria-claude-semanal-agy`. O que está nelas não se repete aqui.
- Todo `Agent(...)` do playbook vira `scripts/agy-agent.ts`, com um `--read` por arquivo de entrada e um `--out` por arquivo que o agente grava. Passo 3: grave os manifests em `data/weekly/{pasta do produto}/_internal/`, não no scratchpad, que o `--read` recusa. Os despachos simultâneos vão no mesmo comando, com PID e `wait` de cada um.
- Passo 0: `chromeAvailable` é sempre `false`. Siga o caminho sem Chrome do playbook: sem paste, sem auditoria, LinkedIn pendente no gate e no resumo.
- Passo 6: não há Artifact. Monte a página única do playbook em disco, com as cópias passadas por `ensure-html-document.ts`, e entregue o link `file://` absoluto antes de pedir a aprovação. Diga que o link só abre neste computador. A cada ajuste, refaça a página e entregue o link de novo. Produto sem prévia aberta pelo editor não entra na aprovação, e o `sha` do resumo dos apoiadores é o da prévia que ele viu.
- Passo 6, seleção: a página é só para ver, não devolve escolha. Mostre no chat o ranking com as taxas, os empates e a sugestão, pegue a resposta com `ask_question` e aplique com os comandos `--swap-file`/`--with-file`, `--pick` ou `--order-file` do playbook. Sem resposta, nada foi escolhido.
- Passo 7: a ordem, os exits que param tudo e a recusa de aprovação valem iguais. O trecho `passo-4` da retro inclui o TikTok pela Buffer (4b): sem o servidor `buffer`, ele fica pendente e aparece no resumo como não agendado.
- Passo 8: entregue o handoff do LinkedIn (`ln-chrome-handoff.txt`) para uma sessão do Claude Code no Neo. É ela que cola, audita, cria a task de conferência e roda `--mark-expected`. Não rode `--mark-expected` aqui: o arquivo afirma que a task existe.
- Ao indicar próximo comando ou retomada ao editor, use os nomes com `-agy`. Exceção: o handoff do Passo 8, que é do Claude Code.
