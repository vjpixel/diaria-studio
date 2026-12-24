# Fixar o comentário da série no YouTube (task do Neo, #15549)

Roteiro da task LOCAL `diaria-youtube-fixar-comentario` (app Claude desktop, MCP scheduled-tasks, máquina **Neo**, 4 vezes por dia: 07:20, 12:20, 17:20 e 21:20 BRT). É a fonte canônica: a task agendada no Neo só aponta para este arquivo e não guarda cópia dele (mesmo padrão do `short-related-task.md`, #10811). A definição da task (nome, cron, prompt) está em `scripts/lib/scheduled-tasks.ts` → `DESKTOP_SCHEDULED_TASKS`; o registro operacional, em `docs/scheduled-tasks-registry.md`.

**Por que é task local no Neo e não script no `300`:** o timer do `300` posta o comentário "link nos comentários" pela YouTube Data API (#15227), mas a API não tem endpoint para fixar comentário. Fixar só existe na interface do YouTube, e o Chrome logado no @diariabr fica no Neo. Decisão do editor de 13/12/2026 na #15549 (opção a): o `300` deixa um pedido por vídeo em `data/youtube-pin-queue/` e esta task fixa pelo YouTube Studio. É uma ação editorial por vídeo, na conta do editor, volume baixo: dentro da regra de ToS do `CLAUDE.md`.

**Divisão de trabalho:** o script (`scripts/youtube-pin-comment.ts`) lê a fila, consulta a API e diz o que fazer; também é ele que grava o resultado, e só grava `pinned` depois de reler os comentários pela API (#573). O Chrome só clica em "Fixar" e relê a página. O e-mail ao editor só sai quando a fixação falha, com o motivo; sucesso não manda nada.

Rode tudo a partir do checkout `C:\Users\vjpix\Projects\diaria-studio`: é ali que ficam `data/` e o `.env` com as credenciais do YouTube e do Gmail.

## Passo 1: plano

```bash
npx tsx scripts/youtube-pin-comment.ts --plan --json
```

O JSON traz `pending` e um item por pedido pendente, com `video_id`, `comment_id`, `action`, `reason`, `studio_url` e `watch_url`. Pedido já resolvido não aparece. Exit 1 com `data/ não montado` ou com arquivo ilegível na fila (`unreadable`): diga isso no resumo final e não invente pedido. Os itens legíveis do JSON seguem valendo.

- `pending: 0`: encerre com "fila vazia".
- Para cada item, conforme `action`:
  - `pin`: Passos 2 e 3. Vale também quando o `reason` diz que OUTRO comentário está em 1º: a API não mostra se ele está fixado ou só é o mais relevante, e quem decide é o selo no Studio (Passo 3, item 2). Nunca encerre um pedido sem abrir o Studio.
  - `wait`: a API não respondeu agora (rede, 5xx, quota). Não faça nada; a próxima execução tenta.
  - `give-up`: rode `--record failed --final` (Passo 4) com o `reason` do plano como nota. É isso que manda o e-mail ao editor.

## Passo 2: abrir os comentários do vídeo no Studio

1. Carregue as ferramentas do Claude in Chrome numa chamada só: `ToolSearch` com `select:mcp__claude-in-chrome__tabs_context_mcp,mcp__claude-in-chrome__tabs_create_mcp,mcp__claude-in-chrome__navigate,mcp__claude-in-chrome__computer,mcp__claude-in-chrome__read_page,mcp__claude-in-chrome__find,mcp__claude-in-chrome__get_page_text`. Se o Chrome estiver indisponível ou desconectado, registre `failed` (Passo 4) com a nota "Chrome indisponível" para cada item `pin` e encerre.
2. Abra uma aba nova (nunca reaproveite aba do editor) na lista de conteúdo do canal certo: `https://studio.youtube.com/channel/UCSsppeUnBy6q-4a5hsl5u0w/videos`. Não abra `/video/{id}/...` direto: às vezes o Studio carrega no canal pessoal (observado em 261022, `short-related-task.md`).
3. Confira que o Studio está no canal **diar.ia.br**. Se aparecer outro canal, tela de login ou pedido de senha, pare sem digitar nada e registre `failed --final` com a nota "Studio fora do canal diar.ia.br / pediu login".
4. Na lista (aba "Vídeos" ou "Shorts"), ache a linha cujo link aponta para `video_id` e abra o vídeo. No menu da esquerda, abra **"Comentários"**. Se o vídeo não aparece na lista, registre `failed` com a nota "vídeo não achado no Studio".

## Passo 3: fixar e conferir

1. Ache o comentário do canal (autor diar.ia.br) com o texto do pedido. Com `comment_id`, prefira conferir pelo link do comentário (`lc={comment_id}`) quando a página mostrar.
2. **Idempotência na página:** a lista de comentários do Studio nem sempre exibe o selo (ver item 4): antes de concluir que nenhum comentário está fixado, leia também a página pública (`watch_url` do plano, recém-carregada; em Shorts, abra o painel de comentários). Se o NOSSO comentário já tem o selo "Fixado" (ou "Fixado por diar.ia.br"), não clique em nada e vá direto ao `--record pinned` do Passo 4. Se OUTRO comentário tem o selo "Fixado", não troque: registre `--record skipped` com a nota "outro comentário fixado no Studio: {início do texto}" e a `--evidence` com o texto do selo e o início do comentário que o tem (do canal ou de espectador: o fixado de espectador só aparece aqui, a API não o distingue). Se nenhum comentário tem o selo nas duas telas, siga para o item 3 mesmo que outro esteja em 1º.
3. No nosso comentário, abra o menu **⋮** e clique em **"Fixar"**. Se aparecer o diálogo "Fixar este comentário?" (ele avisa que substitui um fixado anterior), confirme só se nenhum outro comentário tinha o selo no item 2. O diálogo é, ele próprio, sinal de que há um fixado: se ele aparecer e você não viu nenhum selo no item 2, cancele e registre `--record skipped` com a nota "diálogo de substituição apareceu sem selo visível".
4. Releia a página pública do vídeo (`watch_url` do plano, recarregada; em Shorts, abra o painel de comentários) e confira o selo "Fixado" no nosso comentário: é ela que vale como leitura final. O selo visto no Studio logo após o clique é só sinal intermediário (pode ser otimista, antes da confirmação do servidor). A lista de comentários do Studio recarregada pode não exibir o selo (visto nas 2 primeiras fixações reais, 14 e 15/12/2026, #15574; na 1ª o selo também apareceu no Studio logo após o clique): a ausência do selo só ali não é falha. Sem o selo na página pública, tente uma vez mais o item 3; sem o selo de novo, registre `failed` com a nota do que a página mostrou.

**Nunca**, nesta task: apagar, editar, ocultar ou responder comentário; mudar qualquer campo do vídeo; clicar em "Publicar"; aceitar diálogo de termos; trocar de conta; digitar senha.

## Passo 4: registrar

Sucesso (selo "Fixado" no nosso comentário):

```bash
npx tsx scripts/youtube-pin-comment.ts --record pinned --video {video_id} --evidence-file {scratchpad}/arg-pin-evidence-{video_id}.txt
```

Texto lido na página (selo, comentário, motivo) nunca entra na linha de comando (#16732): grave antes com Write no arquivo que o comando cita (no scratchpad da sessão, fora de `data/`).

`--evidence` é obrigatória (sem ela o script sai 2 sem gravar): é a metade da verificação que só a página dá, e fica no pedido (`pin_evidence`) para auditoria. Copie o texto do selo como a página mostra, nunca invente. O script relê os comentários pela API por relevância e só grava `pinned` se o nosso vier em 1º; a API confere só a ordem, e o stdout diz isso (`verification: "order+badge"`). Exit 1 sem gravar quer dizer que a API ainda não mostra o nosso em 1º (pode ser atraso de alguns minutos): espere 2 minutos e rode o mesmo comando uma vez mais; se repetir, registre `failed` com a nota "API não mostra o comentário em 1º depois do clique".

Falha (qualquer passo acima), uma por item:

```bash
npx tsx scripts/youtube-pin-comment.ts --record failed --video {video_id} --note-file {scratchpad}/arg-pin-failed-note-{video_id}.txt
```

Acrescente `--final` quando o plano disse `give-up` ou quando tentar de novo não adianta (login, canal errado). Sem `--final`, o pedido segue pendente até a 3ª falha ou 24 h depois do pedido; aí o script marca `failed` e manda ao editor **um** e-mail com o motivo. Exit 1 depois de `failed` = o e-mail não saiu: diga isso no resumo. O timer do `300` alarma esse caso sozinho (pedido `failed` sem e-mail entregue).

Outro comentário com o selo "Fixado" no Studio ou na página pública (só com o selo visto; sem ele, o caminho é fixar o nosso):

```bash
npx tsx scripts/youtube-pin-comment.ts --record skipped --video {video_id} --note-file {scratchpad}/arg-pin-skipped-note-{video_id}.txt --evidence-file {scratchpad}/arg-pin-evidence-{video_id}.txt
```

## Fim

Resumo de uma linha por pedido: `video_id`, ação final (`fixado`, `já estava fixado`, `pulado: outro fixado`, `falhou: motivo`, `e-mail de falha enviado`, `esperando a API`). Nada de perguntas: a task roda sem o editor presente.

**Rede de segurança:** se esta task não rodar (Neo desligado, app fechado), o timer de hora em hora dos cortes no `300` (`Diaria-Shorts-Cortes`) alarma (`urgente`, issue + e-mail) o pedido ainda pendente 30 h depois, uma vez por vídeo.
