---
name: diaria-linkedin-semanal-agy
description: "Newsletter semanal do LinkedIn no perfil pessoal (#4456) — 3 destaques da semana escolhidos por clique verificado, com o corpo já publicado na edição diária de origem, mais Use Melhor sem CTA, \"Outros destaques da semana\" e abertura/fecho padrão. Produzida no domingo; corpo colado via Claude in Chrome, capa e agendamento ficam com o editor. Uso — `/diaria-linkedin-semanal-agy --publish-monday AAMMDD`."
disable-model-invocation: true
---

<!-- Gerado por scripts/generate-agy-skills.ts. Não editar à mão. -->

# diaria-linkedin-semanal-agy

Versão de `diaria-linkedin-semanal` para o Antigravity.

1. Leia `.agents/rules/diaria.md` e aplique as trocas de ferramenta dele em tudo o que segue.
2. Leia `.claude/skills/diaria-linkedin-semanal/SKILL.md` inteiro e execute-o com os argumentos recebidos. `$1`, `$2` e `$ARGUMENTS` são esses argumentos, na ordem. Cada leitura devolve no máximo 800 linhas ou 45 KB: continue de onde parou até o fim do arquivo.
3. Leia os outros arquivos só quando o playbook mandar.

Onde o playbook e esta lista divergirem, vale a lista:

- Clarice (Passos 5, 7 e 8d): use `scripts/clarice-correct.ts --in {texto} --out {sugestoes}.json --retry` e depois `scripts/clarice-filter.ts`, sem `--probe`: a sonda do caminho REST já é do `clarice-correct.ts`. No 8d, passe também `--source-text`. Exit 6 é Clarice fora do ar: `--clarice-skipped` só com a decisão do editor.
- Passo 7b: não há Artifact. Passe uma cópia do HTML por `ensure-html-document.ts` e entregue o link `file://` absoluto, dizendo que só abre neste computador. Nunca altere o `ln-{cycle}.html` de `data/`.
- Passos 8a a 8c: não há navegador, então não há paste nem auditoria. Entregue o caminho de `ln-{cycle}.html`, da capa, o título e o prompt de handoff do Passo 8 de `/diaria-pacote-semanal`, para uma sessão do Claude Code com Chrome logado no LinkedIn. Se o editor colar à mão, a auditoria do 8c continua pendente. Relate assim.
- Passo 9, menção no post de feed: a conferência do DOM não roda aqui. Entregue o texto do post e a instrução de escolher a página na lista ao digitar a menção, e relate a menção como não conferida.
- Passo 9, `social-schedule-rotation.ts --record`: não rode aqui. Ele recusa sem o arquivo da conferência do DOM, e `--mention-visual-ok` não dispensa o arquivo. Deixe o registro pendente e ponha a conferência e o `--record`, com o horário que o editor informar, no handoff para a sessão com Chrome.
- Passo 9, task pós-publicação: não há `mcp__scheduled-tasks__*`, e `one-shot-timer.ts` não serve porque a conferência precisa do Chrome. Não crie a task nem rode `linkedin-weekly-postpublish-check.ts --mark-expected`, que afirma que ela existe. A sessão com Chrome que receber o handoff faz os dois; sem ela, avise que nenhum alarme cobre esta semana.
