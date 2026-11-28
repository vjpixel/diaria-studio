# Conferência pós-publicação do LinkedIn semanal (task única por ciclo, #14421)

Roteiro da task LOCAL `diaria-ln-semanal-conferencia-{CICLO}` (app Claude desktop, MCP scheduled-tasks, máquina **Neo**, `fireAt` único, 20 min depois do horário de publicação do artigo). É a fonte canônica: o prompt da task só aponta para este arquivo e traz `CICLO`, `SEGUNDA` (AAMMDD da segunda de publicação) e `HORARIO` (HH:MM BRT agendado). A definição da task (taskId, fireAt, prompt) sai de `npx tsx scripts/linkedin-weekly-postpublish-check.ts --task-spec --date {SEGUNDA}`, que o Passo 9 do `/diaria-linkedin-semanal` usa ao criá-la.

**Por que existe:** a conferência da menção @diar.ia.br do post de feed (#13261) e o `--record` do horário (#13286) dependiam de o editor avisar a sessão antes de agendar. Quando ele agenda sem avisar, o LinkedIn não reabre artigo agendado para edição, e a conferência só pode acontecer depois da publicação. O editor pediu que isso não dependa dele ("não vou lembrar. você deve fazer isso sozinho."). A âncora "diar.ia.br" da abertura do artigo (#10385), corrigida à mão pelo editor, também passa a ser conferida aqui.

**Por que task local no Neo e não script no `300`:** a leitura é do DOM do LinkedIn logado no perfil do editor, pelo Claude in Chrome, que só existe no Neo (label `windows`). Mesma exceção da `diaria-short-video-relacionado` (#10811).

Rode tudo a partir do checkout `C:\Users\vjpix\Projects\diaria-studio`: é ali que ficam `data/` (com `data/weekly/{CICLO}/`) e o `.env` com as credenciais do Gmail.

**Nunca**, nesta task: publicar, agendar, editar, apagar ou salvar nada no LinkedIn (o modo de edição do post serve só para ler o campo; feche sem salvar); aceitar diálogo de termos; digitar senha; trocar de conta; perguntar ao editor (ninguém está olhando). Na dúvida, Passo 5.

Guarde numa lista os problemas encontrados (texto do problema + correção exata). Ela alimenta o Passo 5.

## Passo 1: abrir o post de feed publicado

1. Carregue as ferramentas do Claude in Chrome numa chamada só: `ToolSearch` com `select:mcp__claude-in-chrome__tabs_context_mcp,mcp__claude-in-chrome__tabs_create_mcp,mcp__claude-in-chrome__navigate,mcp__claude-in-chrome__computer,mcp__claude-in-chrome__read_page,mcp__claude-in-chrome__find,mcp__claude-in-chrome__get_page_text,mcp__claude-in-chrome__javascript_tool`. Chrome indisponível ou desconectado: problema "Chrome indisponível, conferência não feita" e vá ao Passo 5.
2. Abra uma aba nova (nunca reaproveite aba do editor) em `https://www.linkedin.com/in/me/recent-activity/all/`. Tela de login ou pedido de senha: pare sem digitar nada, problema "LinkedIn deslogado no Chrome do Neo", Passo 5.
3. Ache o post do artigo de `SEGUNDA` (o post que compartilha o artigo da newsletter, publicado há menos de 1 h). **Se ainda não aparecer:** espere 10 minutos (pela ferramenta Bash, `sleep 600` com `timeout: 660000`; o `wait` do `computer` tem teto de 10 s e não serve para esta espera) e recarregue, no máximo 6 vezes (cerca de 1 h). Se mesmo assim não aparecer, confira `https://www.linkedin.com/article/manage/scheduled/`: artigo ainda agendado para mais tarde significa que o editor mudou o horário; anote o horário real e espere até ele (+20 min), no mesmo limite de 6 esperas a partir dali. Sem post ao fim das esperas: problema "artigo do ciclo {CICLO} não apareceu publicado até {hora}", Passo 5.
4. Guarde o horário real de publicação quando ele divergir de `HORARIO` (o do agendamento lido em `/article/manage/scheduled/` no item 3). Sem evidência de divergência, o horário é `HORARIO`.

## Passo 2: conferir a menção @diar.ia.br do post de feed

1. No post, abra o menu "..." e escolha **Editar post**. O diálogo de edição abre com o texto do post.
2. Rode `npx tsx scripts/weekly-feed-post-mention-audit.ts --snippet`, execute o JavaScript impresso pelo `javascript_tool` nessa aba, grave o JSON devolvido (Write) num arquivo do scratchpad com nome único (ex. `ln-dom-14421-{CICLO}-{número aleatório}.json`) e rode:

   ```bash
   npx tsx scripts/weekly-feed-post-mention-audit.ts --cycle {CICLO} --dom-json {arquivo}
   ```

3. **Feche o diálogo sem salvar** (X ou Esc; se o LinkedIn perguntar se quer descartar, descarte). Nunca clique em Salvar.
4. Leitura do resultado (gravado em `data/weekly/{CICLO}/_internal/ln-feed-post-mention.json`):
   - exit 0: menção confirmada. Siga.
   - exit 2 com status `unverified` (o DOM não trouxe sinal de menção): no post em modo de leitura (fora do diálogo), use `find`/`read_page` para ler o link do texto "diar.ia.br" do post. Se ele aponta para `linkedin.com/company/diar.ia.br`, a menção está certa: anote "confirmada pelo link do post publicado" e use `--mention-visual-ok` no Passo 4. O `--mention-visual-ok` foi feito para a confirmação à vista do editor (#13286); aqui ele é aceito porque o link lido no post já publicado é prova mais forte que a vista: é o destino que o leitor de fato abre. Se aponta para outro lugar ou não é link, é problema (abaixo).
   - exit 2 com status `wrong-field`: o campo lido não tem o texto do post (`_internal/ln-feed-post.txt`); o diálogo aberto não é o do post. Feche, reabra o **Editar post** deste post e leia de novo, uma vez. Repetindo, é problema "conferência da menção leu o campo errado".
   - exit 1 com "dialogo do post nao aberto": o diálogo do Editar post não abriu (ou fechou antes da leitura). Reabra e leia de novo, uma vez; repetindo, é problema.
   - exit 2 nos demais casos (texto puro, link para o site, menção apagada): problema com a mensagem do stderr e a correção "no post publicado, Editar post, apagar o @diar.ia.br, digitar @diar.ia.br de novo e escolher a página diar.ia.br na lista de menções, Salvar".
   - exit 1: problema "conferência da menção falhou: {stderr}".

## Passo 3: conferir a âncora "diar.ia.br" da abertura do artigo

1. No post de feed, abra o artigo (o card do artigo no post) na mesma aba. Se o card não abrir, procure o artigo em `https://www.linkedin.com/article/manage/published/` ou na página da newsletter.
2. Rode `npx tsx scripts/linkedin-weekly-postpublish-check.ts --article-snippet`, execute o JavaScript impresso pelo `javascript_tool` na página do artigo publicado, grave o JSON num arquivo do scratchpad com nome único e rode:

   ```bash
   npx tsx scripts/linkedin-weekly-postpublish-check.ts --date {SEGUNDA} --article-dom-json {arquivo}
   ```

3. Leitura (gravado em `data/weekly/{CICLO}/_internal/ln-article-mention.json`):
   - exit 0: âncora aponta para a página da diar.ia.br no LinkedIn, ou o render não tinha a âncora (`not-applicable`). Siga.
   - exit 2: problema com a mensagem do stderr, que já traz a correção (selecionar "diar.ia.br" arrastando, diálogo de link, colar `https://www.linkedin.com/company/diar.ia.br/`, salvar; #10385). Isso vale também para o status `inconclusivo` (o snippet não identificou o corpo do artigo e nada foi conferido): nunca conte como aprovado, entra na lista de problemas e vai no e-mail do Passo 5 com a mensagem do stderr.
   - exit 1 (JSON inválido, render ausente): problema "conferência da âncora do artigo falhou: {stderr}".

## Passo 4: registrar o horário

Só com a menção do Passo 2 confirmada (exit 0, ou `unverified` confirmado pelo link do post publicado). **Sempre com `--time`**: o horário real quando divergiu (Passo 1, item 4), senão `HORARIO`. Sem `--time`, o `--record` grava o horário do config, que erra quando a task foi montada com outro `--time` (#14421); com `--time` igual ao planejado a linha sai normal.

```bash
npx tsx scripts/social-schedule-rotation.ts --record --date {SEGUNDA} --kind linkedin_article --time {HH:MM real, ou HORARIO}
```

Com `unverified` confirmado pelo link, acrescente `--mention-visual-ok`. Exit 1 do `--record` (linha já gravada com outro horário, trava do #13286): problema com a mensagem do erro e a correção "corrigir à mão a linha do artigo de {SEGUNDA} em `data/social-schedule-rotation.jsonl`". Com a menção reprovada, **não** grave: anote no resumo "registro pendente: menção reprovada".

## Passo 5: e-mail ao editor (só se a lista de problemas não estiver vazia)

```bash
npx tsx scripts/linkedin-weekly-postpublish-check.ts --alert --date {SEGUNDA} --note "{problema 1 com a correção} ;; {problema 2 com a correção}"
```

Separe os problemas com ` ;; `. Cada um diz o que está errado e a correção exata, para o editor corrigir sem abrir sessão. Exit 0: enviado. Exit 1: o e-mail não saiu (o script grava o evento com level `error` em `data/run-log.jsonl`, #14421); diga isso no resumo final, que passa a ser o último canal.

## Fim

Feche a aba que você abriu. Resumo de uma linha: ciclo, menção do post (confirmada / reprovada / não conferida), âncora do artigo (ok / não aplicável / reprovada), registro do horário (gravado HH:MM / pendente) e se houve e-mail.
