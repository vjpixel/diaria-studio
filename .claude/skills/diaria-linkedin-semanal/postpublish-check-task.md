# Conferência pós-publicação do LinkedIn semanal (task única por ciclo, #14421)

Roteiro da task LOCAL `diaria-ln-semanal-conferencia-{CICLO}` (app Claude desktop, MCP scheduled-tasks, na máquina que colou o artigo, com o Chrome logado (Neo ou outra, #17224), `fireAt` único, 20 min depois do horário de publicação do artigo). É a fonte canônica: o prompt da task só aponta para este arquivo e traz `CICLO`, `SEGUNDA` (AAMMDD da segunda de publicação) e `HORARIO` (HH:MM BRT agendado). A definição da task (taskId, fireAt, prompt) sai de `npx tsx scripts/linkedin-weekly-postpublish-check.ts --task-spec --date {SEGUNDA}`, que o Passo 9 do `/diaria-linkedin-semanal` usa ao criá-la.

**Ferramentas do Chrome desta task (#14621, revisto em #16363).** As da allowlist do projeto, que não pedem permissão: `tabs_context_mcp`, `tabs_create_mcp`, `navigate`, `find`, `read_page` e `get_page_text`. E o `javascript_tool`, que desde o #16363 fica **fora da allowlist do projeto** (sem estar em `ask`, que venceria a regra local): quem libera é o `.claude/settings.local.json` da máquina. Sem essa regra ele é o único pedido de aprovação esperado, e sem aprovação os Passos 2 e 3 não rodam (a run para ali e o alarme do `300` avisa o editor). **Nunca chame `computer`** (nem para clicar, rolar, esperar ou tirar print): ela pede permissão a cada run, ninguém está olhando para aprovar, e a run morre ali. Foi o que aconteceu em 30/11/2026 (26w48), na primeira chamada `computer`. Recarregar é `navigate` de novo para a mesma URL; abrir um link é ler o href com `find`/`read_page` e fazer `navigate` até ele; esperar é `sleep` pela ferramenta Bash. Se algum passo parecer exigir clique, isso é um problema: anote ("passo X exigiu clique, conferência não feita") e vá ao Passo 5. Nunca afrouxe a allowlist para contornar.

**Por que existe:** a conferência da menção @diar.ia.br do post de feed (#13261) e o `--record` do horário (#13286) dependiam de o editor avisar a sessão antes de agendar. Quando ele agenda sem avisar, o LinkedIn não reabre artigo agendado para edição, e a conferência só pode acontecer depois da publicação. O editor pediu que isso não dependa dele ("não vou lembrar. você deve fazer isso sozinho."). A âncora "diar.ia.br" da abertura do artigo (#10385), corrigida à mão pelo editor, também passa a ser conferida aqui; desde o #15085 o render não linka mais essa menção e a conferência fica como rede de segurança para artigos de render antigo.

**Por que task local e não script no `300`:** a leitura é do DOM do LinkedIn logado no perfil do editor, pelo Claude in Chrome, que só existe nas máquinas do editor (label `windows`). Mesma exceção da `diaria-short-video-relacionado` (#10811).

Rode tudo a partir do checkout que o prompt da task informa (o da máquina onde o `--task-spec` rodou): é ali que ficam `data/` (com `data/weekly/{CICLO}/`) e o `.env` com as credenciais do Gmail.

**Nunca**, nesta task: publicar, agendar, editar, apagar ou salvar nada no LinkedIn; abrir o "Editar post"; aceitar diálogo de termos; digitar senha; trocar de conta; perguntar ao editor (ninguém está olhando). Na dúvida, Passo 5.

Guarde numa lista os problemas encontrados (texto do problema + correção exata). Ela alimenta o Passo 5.

## Passo 0: marcar o início da run

Antes de qualquer ferramenta do Chrome:

```bash
npx tsx scripts/linkedin-weekly-postpublish-check.ts --mark-started --date {SEGUNDA}
```

Grava `data/weekly/{CICLO}/_internal/ln-postpublish-started.json`. É por ele que o alarme `Diaria-LinkedIn-Weekly-Postpublish-Alarm` (no `300`) diz ao editor se a task começou e parou no meio (permissão, Chrome, erro) ou se nem começou. Exit diferente de 0 não para a task: anote no resumo final e siga.

## Passo 1: abrir o post de feed publicado

1. Carregue as ferramentas do Claude in Chrome numa chamada só: `ToolSearch` com `select:mcp__claude-in-chrome__tabs_context_mcp,mcp__claude-in-chrome__tabs_create_mcp,mcp__claude-in-chrome__navigate,mcp__claude-in-chrome__read_page,mcp__claude-in-chrome__find,mcp__claude-in-chrome__get_page_text,mcp__claude-in-chrome__javascript_tool` (sem `computer`, de propósito). Chrome indisponível ou desconectado: problema "Chrome indisponível, conferência não feita" e vá ao Passo 5.
2. Abra uma aba nova com `tabs_create_mcp` (nunca reaproveite aba do editor) e faça `navigate` para `https://www.linkedin.com/in/me/recent-activity/all/`. Tela de login ou pedido de senha: pare sem digitar nada, problema "LinkedIn deslogado no Chrome desta máquina", Passo 5.
3. Ache o post do artigo de `SEGUNDA` (o post que compartilha o artigo da newsletter, publicado há menos de 1 h) com `get_page_text`/`find`. Com `read_page` (ou `find` pedindo o link de data/permalink do post), leia o href do permalink do post (`https://www.linkedin.com/feed/update/urn:li:activity:...`) e faça `navigate` até ele: os Passos 2 e 3 leem a página do próprio post, onde não há outros posts nem o corpo do artigo. **Sem permalink legível, a menção fica "não conferida"**: nunca confira na página de atividade, onde os posts diários do vertical também têm a menção "Siga a diar.ia.br" e um deles aprovaria este. Anote o problema "permalink do post do ciclo {CICLO} não encontrado, menção não conferida" e pule os Passos 2 e 4 (o Passo 3 ainda pode achar o artigo por `/article/manage/published/`).
   **Se o post ainda não aparecer:** espere 10 minutos (pela ferramenta Bash, `sleep 600` com `timeout: 660000`), faça `navigate` de novo para a mesma URL e procure outra vez, no máximo 6 vezes (cerca de 1 h). Se mesmo assim não aparecer, faça `navigate` para `https://www.linkedin.com/article/manage/scheduled/` e leia com `get_page_text`: artigo ainda agendado para mais tarde significa que o editor mudou o horário; anote o horário real e espere até ele (+20 min), no mesmo limite de 6 esperas a partir dali. Sem post ao fim das esperas: problema "artigo do ciclo {CICLO} não apareceu publicado até {hora}", Passo 5.
4. Guarde o horário real de publicação quando ele divergir de `HORARIO` (o do agendamento lido em `/article/manage/scheduled/` no item 3). Sem evidência de divergência, o horário é `HORARIO`.

## Passo 2: conferir a menção @diar.ia.br do post de feed

Na página do permalink do post (Passo 1, item 3), em modo leitura (sem abrir menu nem diálogo):

1. Rode `npx tsx scripts/weekly-feed-post-mention-audit.ts --post-snippet --cycle {CICLO}`. Ele imprime um JavaScript que leva o trecho do texto revisado do ciclo (`_internal/ln-feed-post.txt`) e devolve só o contêiner do texto DESTE post, com os links dele.
2. Execute o JavaScript impresso pelo `javascript_tool` na aba do post, grave o JSON devolvido (Write) num arquivo do scratchpad com nome único (ex. `ln-post-14621-{CICLO}-{número aleatório}.json`) e rode:

   ```bash
   npx tsx scripts/weekly-feed-post-mention-audit.ts --cycle {CICLO} --dom-json {arquivo}
   ```

3. Leitura do resultado (gravado em `data/weekly/{CICLO}/_internal/ln-feed-post-mention.json`):
   - exit 0: menção confirmada (o nome é link para a página `linkedin.com/company/diar.ia.br` ou elemento de menção), ou o texto revisado não pede menção. Siga.
   - exit 1 com "post nao encontrado na pagina": o texto deste post não está na página aberta (outro post, página errada ou post ainda carregando). Espere 30 s (`sleep 30` pelo Bash), faça `navigate` de novo para o permalink e repita uma vez; repetindo, problema "post do ciclo {CICLO} não encontrado no permalink, menção não conferida".
   - exit 2 com `wrong-field`: idem, leitura do lugar errado; nunca aprovação.
   - exit 2 com `text-differs` (#16091, #16099): o campo É o post, mas o texto publicado difere do revisado (`_internal/ln-feed-post.txt`); o stderr traz o diff por trecho (`revisado «…» | publicado «…»`), a menção lida neste texto e a origem (post publicado). Não é leitura do lugar errado. No post publicado, texto mais curto que o revisado (um parágrafo a menos, "texto completo: não") também sai `text-differs`, nunca `mention`: a página pode ainda estar carregando, então repita a leitura uma vez antes de reportar. Problema "texto publicado do post difere do revisado: {diff}" com a correção "no post publicado, Editar post, colar o texto de ln-feed-post.txt, escolher a página diar.ia.br na lista de menções, Salvar". O registro do Passo 4 não grava sem `--published-direct` (artigo publicado direto) ou `--accept-text-differs` (artigo agendado, #16094). Desde o #16094 o `--post-snippet` acha o post mesmo com o texto antigo publicado; desde o #16099 a comparação não tem corte de similaridade (qualquer divergência em texto completo sai `text-differs`) e a conferência grava a origem (`origin: "published"`), que a trava do `--record` lê.
   - exit 2 nos demais casos (`plain-text`, `site-link`, `missing`, `unverified`): problema com a mensagem do stderr e a correção "no post publicado, Editar post, apagar o @diar.ia.br, digitar @diar.ia.br de novo e escolher a página diar.ia.br na lista de menções, Salvar". Aqui `unverified` (nome sem link nem sinal de menção) é problema: não há editor olhando para confirmar à vista.
   - exit 1 nos demais casos: problema "conferência da menção falhou: {stderr}".

O `--snippet` (sem `post-`) lê o diálogo "Editar post"/Next e segue para o Passo 9 interativo do `/diaria-linkedin-semanal`, antes de agendar. **Não** é usado nesta task: abrir o menu do post exige `computer`.

## Passo 3: conferir a âncora "diar.ia.br" da abertura do artigo

1. Na página do post, leia com `find`/`read_page` o href do card do artigo (link para `linkedin.com/pulse/...`) e faça `navigate` até ele na mesma aba. Sem href legível no card, faça `navigate` para `https://www.linkedin.com/article/manage/published/`, ache o artigo do ciclo com `find`/`get_page_text`, leia o href dele e faça `navigate` até o artigo publicado.
2. Rode `npx tsx scripts/linkedin-weekly-postpublish-check.ts --article-snippet`, execute o JavaScript impresso pelo `javascript_tool` na página do artigo publicado, grave o JSON num arquivo do scratchpad com nome único (ex. `ln-article-14621-{CICLO}-{número aleatório}.json`) e rode:

   ```bash
   npx tsx scripts/linkedin-weekly-postpublish-check.ts --date {SEGUNDA} --article-dom-json {arquivo}
   ```

3. Leitura (gravado em `data/weekly/{CICLO}/_internal/ln-article-mention.json`):
   - exit 0: âncora aponta para a página da diar.ia.br no LinkedIn, ou o render não tinha a âncora (`not-applicable`). Siga. Desde o #15085 (08/12/2026) o render deixa a menção da abertura em texto puro, então `not-applicable` é o resultado normal; o auto-link que o LinkedIn cria sobre esse texto não é problema e não entra no e-mail.
   - exit 2: problema com a mensagem do stderr, que já traz a correção (selecionar "diar.ia.br" arrastando, diálogo de link, colar `https://www.linkedin.com/company/diar.ia.br/`, salvar; #10385). Isso vale também para o status `inconclusivo` (o snippet não identificou o corpo do artigo e nada foi conferido): nunca conte como aprovado, entra na lista de problemas e vai no e-mail do Passo 5 com a mensagem do stderr.
   - exit 1 (JSON inválido, render ausente): problema "conferência da âncora do artigo falhou: {stderr}".

## Passo 4: registrar o horário

Só com a menção do Passo 2 confirmada (exit 0). **Sempre com `--time`**: o horário real quando divergiu (Passo 1, item 4), senão `HORARIO`. Sem `--time`, o `--record` grava o horário do config, que erra quando a task foi montada com outro `--time` (#14421); com `--time` igual ao planejado a linha sai normal.

```bash
npx tsx scripts/social-schedule-rotation.ts --record --date {SEGUNDA} --kind linkedin_article --time {HH:MM real, ou HORARIO}
```

A menção confirmada no post publicado grava status `mention`, que o `--record` aceita sem `--mention-visual-ok` (nunca use `--mention-visual-ok` nesta task: ninguém confirmou à vista). Exit 1 do `--record` (linha já gravada com outro horário, trava do #13286): problema com a mensagem do erro e a correção "corrigir à mão a linha do artigo de {SEGUNDA} em `data/social-schedule-rotation.jsonl`". Com a menção reprovada, **não** grave: anote no resumo "registro pendente: menção reprovada".

**Artigo publicado direto, sem agendar (#16091).** O horário do plano não vale e a conferência pode ter dado `text-differs` (post publicado com texto diferente do revisado, divergência aceita pelo editor). O registro tem caminho próprio, sem editar `data/social-schedule-rotation.jsonl` à mão:

```bash
npx tsx scripts/social-schedule-rotation.ts --record --date {SEGUNDA} --kind linkedin_article --time {HH:MM real} --published-direct
```

`--published-direct` exige `--time`, grava `published_direct: true` e, com `text-differs` e a menção boa no texto publicado, passa a trava do #13286 e grava também `text_unreviewed: true` (ressalva: texto do post não revisado). `text-differs` com a menção reprovada, ou sem `--published-direct`/`--accept-text-differs`, segue recusado. Post publicado MAIS CURTO que o revisado (`text-differs` com `textComplete: false` e origem `published`, #16099) pode ser registrado com a divergência aceita: a linha leva também `text_incomplete: true`. `mention` ou `unverified` com `textComplete: false`, e `text-differs` incompleto lido do diálogo ou sem origem gravada, nunca gravam. Divergência aceita em artigo AGENDADO: `--accept-text-differs` no lugar de `--published-direct` (grava só `text_unreviewed: true`, sem `published_direct`); com a menção `unverified` confirmada à vista, acrescente `--mention-visual-ok`. Esta task nunca decide aceitar a divergência: quem repete o `--record` com `--published-direct` é o editor ou a sessão com ele, e a task anota "registro pendente: texto publicado difere do revisado".

## Passo 5: e-mail ao editor (só se a lista de problemas não estiver vazia)

```bash
npx tsx scripts/linkedin-weekly-postpublish-check.ts --alert --date {SEGUNDA} --note "{problema 1 com a correção} ;; {problema 2 com a correção}"
```

Separe os problemas com ` ;; `. Cada um diz o que está errado e a correção exata, para o editor corrigir sem abrir sessão. Exit 0: enviado. Exit 1: o e-mail não saiu (o script grava o evento com level `error` em `data/run-log.jsonl`, #14421); diga isso no resumo final, que passa a ser o último canal.

## Fim

Deixe a aba aberta: `tabs_close_mcp` não está na allowlist e pediria permissão (nunca use `computer` para fechá-la). Resumo de uma linha: ciclo, menção do post (confirmada / reprovada / não conferida), âncora do artigo (ok / não aplicável / reprovada), registro do horário (gravado HH:MM / pendente) e se houve e-mail.
