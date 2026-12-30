# Sync de configuração do Claude Code entre máquinas (#4804)

O editor usa Claude Code em mais de uma máquina. `~/.claude` é local por
máquina — sem isso, preferências (modelo, hooks, statusline, comandos,
skills, agentes) divergem em silêncio: cada máquina acumula sua própria
config e ninguém percebe até um hook não disparar ou algo faltar do outro
lado.

## Mecanismo

Repo privado [`vjpixel/claude-config`](https://github.com/vjpixel/claude-config)
+ symlinks de `~/.claude` apontando pra dentro dele. **Git, não sync de arquivo**
(apesar de `data/` deste repo usar Google Drive) — arquivos de config são
editados nas duas máquinas, e o sync de arquivo resolve colisão criando
`settings-PC2.json` em silêncio; com git o conflito aparece e é resolvido
explicitamente.

O que sincroniza: `settings.json`, `agents/`, `CLAUDE.md` (global, distinto
do `CLAUDE.md` de cada repo), `statusline-wrapper.cjs` (script real que o
`statusLine.command` do `settings.json` invoca), `output-styles/` (vazio
no repo até hoje — ver "Seed inicial" no README do `claude-config`). O que
fica **fora** de
propósito: `.credentials.json` (vazaria credencial pro repo),
`~/.claude.json` (misto preferência+estado+paths locais), e tudo que é
estado/cache por máquina (`projects/`, `file-history/`, `mcp/`, `plugins/`,
`sessions/`, etc.).

**`skills/humanizador`** não entra no `claude-config` — já é um repo git
próprio (`github.com/vjpixel/humanizador`); o bootstrap clona direto, como
já documentado no passo 3a do Setup do `CLAUDE.md` deste repo.

**`commands/` (day-plan.md, day-wrap.md, sprint-*.md) também não entra** —
correção feita 260809 depois de um seed inicial ter vendorado esses
arquivos por engano. Eles não são config estática: são a **saída do
instalador** de [`github.com/vjpixel/re-plan`](https://github.com/vjpixel/re-plan)
(`npm run install-skills`, escreve direto em `~/.claude/commands/`; `npm
install` arma git hooks que reinstalam sozinhos a cada `git pull` do
re-plan). O bootstrap clona o repo `re-plan` (destino `~/Projects/Re-plan`,
não o mesmo diretório do `humanizador`) e roda o instalador dele — mesmo
**princípio** do `humanizador` (clonar o repo real em vez de vendorar a
saída dele), não o mesmo path. Vendorar os `.md` aqui os deixaria
estáticos pra sempre, o oposto do que o mecanismo do re-plan já garante
sozinho.

**`projects/{slug}/memory/`** também fica de fora, de propósito, apesar de
ser o que mais dói perder entre máquinas (é o único que muda dentro de
sessão). Memória pode conter decisão de negócio/custo sensível, por isso ela
não vai no `claude-config`: tem um repo git próprio e privado, sincronizado
sozinho (ver "Política de `memory/`" abaixo). Nada de copiar arquivo à mão.

## Propagação: automática desde o #6310 (era manual e silenciosa)

**O que mudou:** até 26/08/2026 nada puxava o `claude-config`. Commitar uma
mudança de config a fazia valer **só** na máquina onde foi feita (onde
`~/.claude/settings.json` é symlink pro repo); nas outras ela simplesmente não
existia até alguém rodar `bootstrap` à mão. Nenhum hook, nenhuma task agendada
— verificado.

O modo de falha era silencioso: a máquina não erra, só roda config velha. Já
tinha acontecido uma vez (ver "Atualização (260810)" abaixo: `model`/
`effortLevel` divergentes do committed, sem aviso). O caso que motivou a
correção: 3 commits (`d28b5b6` habilitando o `pr-review-toolkit`, `d6c2fc5`
ligando `remoteControlAtStartup`, `2c96997` gravando `outputStyle`) live no
`300` e ausentes no Neo e no ZenBook, sem sinal disso em lugar nenhum.

**Como funciona agora:** hook `SessionStart` no `settings.json` do
`claude-config` chama `sync-check.cjs` (também no `claude-config`), que se
auto-destaca e sai em poucas
dezenas de milissegundos — a garantia que importa é que a sessão nunca espera
rede. Como o arquivo que carrega o hook **é** o arquivo sincronizado, instalar
num lugar arma todas as máquinas; um cron
precisaria ser armado máquina a máquina, repetindo o problema.

**Contrato, deliberadamente conservador:**

| situação | o que faz |
|---|---|
| árvore limpa, remoto à frente | `git pull --ff-only` |
| working tree sujo | **avisa e NÃO puxa** — sujo aqui é edição direta em `~/.claude/*`, decisão do editor |
| divergência non-ff | avisa e não força; nunca merge/rebase/stash automático |
| offline, git ausente, repo ausente | registra e segue; exit 0 sempre |
| `~/.claude/X` é **cópia** e não symlink | avisa — é o caso do Windows sem Modo Desenvolvedor |

Aquele último é o que faltava enxergar: `bootstrap.ps1` cai num fallback de
cópia quando o symlink falha, e a partir daí o pull atualiza o repo mas o
conteúdo **nunca chega** a `~/.claude`. A máquina fica permanentemente
defasada mesmo com bootstrap rodado.

**Onde olhar:** `~/claude-config/.sync-state.json` (resultado do último check,
com timestamp) e `.sync-check.log` (o que precisa de ação, mais uma linha
quando um pull traz commits novos — silencioso só quando nada mudou). Ambos
gitignored: sem isso a árvore ficaria permanentemente suja e o próprio script
recusaria puxar, auto-desativando o mecanismo.

**Confirmado no Neo em 06/09/2026: era o caso ruim, e ficou assim ~1 mês.**
`settings.json` e `statusline-wrapper.cjs` eram CÓPIA, não symlink — o pull
atualizava o repo e o conteúdo nunca chegava. O `sync-check` detectava e
registrava em `copies[]`, mas esse aviso mora num arquivo de estado que ninguém
lê, então a máquina rodou config velha sem sinal nenhum. Efeito colateral que
denuncia: cada execução do fallback renomeia o alvo para `.bak-<timestamp>` —
havia **138** acumulados em `~/.claude` quando foi corrigido. O vazamento para
sozinho depois do fix, porque o bootstrap pula limpo quando o item já é link.

**Ordem que evita isso numa máquina nova:** ligar o Modo Desenvolvedor e
**fazer logout/login ANTES** de rodar o bootstrap — o privilégio de symlink só
entra no token no próximo logon, então ligar e rodar na mesma sessão cai no
fallback do mesmo jeito. Depois, conferir em vez de confiar no "sucesso" que o
bootstrap imprime:

```powershell
Get-Item $env:USERPROFILE\.claude\settings.json | Select-Object LinkType, Target
```

`LinkType` vazio = é cópia, refazer. Antes de trocar uma cópia por symlink,
compare-a com o repo: se divergir, há edição local não commitada ali (no Neo as
duas eram byte-idênticas, então nada se perdeu).

**Corolário — árvore suja trava tudo, e o modo de falha é circular.** Em
06/09 o `300` estava em `skipped`/`working-tree-sujo` com 1 commit não
aplicado, por duas causas: um arquivo de estado novo
(`.diaria-studio-autosync-state.json`) sem entrada no `.gitignore`, e `autoMode`
gerado em runtime pelo Claude dentro do `settings.json` — que, sendo symlink
para o repo, faz config gerada sujar o repo sozinha. O detalhe que importa: **o
fix do `.gitignore` já existia no remoto** (#6310), e o 300 não conseguia
recebê-lo justamente porque a sujeira que o fix resolve bloqueava o pull.
Descartar `autoMode` não resolveria (regenera na sessão seguinte e trava de
novo) — foi versionado. Ao versionar config gerada, conferir se ela é do
PROJETO ou da MÁQUINA: o `soft_deny: Bash(gh pr merge*)` do 300 faz sentido
num host desassistido, mas em máquina interativa atrita com o auto-merge do
#5251.

**Rollout ainda não confirmado nas 3 máquinas (26/08/2026).** Há um
chicken-and-egg: máquina que ainda não puxou até `90b537c` não tem o
`sync-check.cjs` nem a entrada de hook, então precisa de UM `git pull`/
`bootstrap` manual para receber o próprio mecanismo — a partir daí se propaga
sozinha. Verificado ao vivo só no `300`; Neo e ZenBook pendentes (o ZenBook
é o que importa, por causa da detecção de cópia).

**Ainda manual:** `memory/` (ver acima) e o `bootstrap` inicial de máquina
nova — o sync automático mantém o repo atualizado, mas não cria symlink que
nunca existiu.

## Setup numa máquina nova

```bash
# Linux/macOS
git clone https://github.com/vjpixel/claude-config.git ~/claude-config
~/claude-config/bootstrap.sh
```
```powershell
# Windows
git clone https://github.com/vjpixel/claude-config.git $HOME\claude-config
& "$HOME\claude-config\bootstrap.ps1"
```

O bootstrap nunca sobrescreve config local em silêncio: item ausente/vazio
no repo é pulado com aviso; item presente localmente vira backup
(`.bak-<timestamp>`) antes do symlink ser criado. Também clona
`skills/humanizador` e `~/Projects/Re-plan` se ainda não existirem nesta
máquina, rodando `npm install && npm run install-skills` no segundo (é
isso que popula `~/.claude/commands/`).

**Windows:** symlink de *arquivo* exige Modo Desenvolvedor ligado (junction
só cobre diretório). Se o symlink falhar por permissão, o `bootstrap.ps1`
cai num fallback de cópia + aviso — aquele item específico passa a exigir
re-sync manual até o Modo Desenvolvedor ser ligado.

**Depois do bootstrap:** `enabledPlugins` viaja no `settings.json`
sincronizado, mas os arquivos do plugin não — rodar
`/plugin install pr-review-toolkit@claude-plugins-official` +
`/reload-plugins` continua necessário em máquina nova (mesma pegadinha do
item 3b do Setup do `CLAUDE.md` deste repo).

## Estado (260809)

Repo criado, seed rodado na máquina Windows (fonte de verdade), symlinks
ativos. No caminho, um erro de design real foi encontrado e corrigido:
o seed inicial vendorou `~/.claude/commands/*.md` (day-plan, day-wrap,
sprint-start/close/update) como se fossem config estática — mas são a
saída do instalador de [`re-plan`](https://github.com/vjpixel/re-plan)
(projeto renomeado de `claude-sprint-review`), que já tem seu próprio
mecanismo de auto-reinstall via git hooks. Vendorar esses `.md` os
congelaria pra sempre, e um hook `SessionStart` antigo em `settings.json`
que tentava copiá-los de `~/claude-sprint-review/.sprints/` (path
pré-rename, nunca existiu de verdade nesta máquina) estava inerte havia
tempo sem ninguém perceber — só apareceu ao tentar confirmar "como sei que
o hook funciona" nesta issue. Corrigido: `commands/` saiu do que o
`claude-config` sincroniza, o hook obsoleto foi removido de `settings.json`,
e o bootstrap passou a clonar `re-plan` em `~/Projects/Re-plan` + rodar
`npm install && npm run install-skills`, mesmo padrão do `humanizador`.

**Pendente em 260809 (ação do editor):**
1. Re-rodar `bootstrap.ps1` na máquina Windows — **feito e confirmado ao
   vivo pelo editor** ainda em 260809 (ver issue #4804): symlink antigo de
   `commands/` removido, `re-plan` populando `~/.claude/commands/`,
   `/sprint-start`/`/day-plan`/etc. e a statusline funcionando após reiniciar
   o Claude Code.
2. Rodar `bootstrap.sh`/`bootstrap.ps1` nas demais máquinas (incluindo
   `300`) e **confirmar ao vivo**.

## Atualização (260810 — sessão `/diaria-develop`; fechamento em 260811 — overnight)

`300` confirmado ao vivo: `bootstrap.sh` re-rodado, todos os itens já
symlinkados (`settings.json`, `agents/`, `statusline-wrapper.cjs`), `re-plan`
popula `~/.claude/commands/` com os 5 comandos, `ccusage` instalado,
`statusline-wrapper.cjs` executado manualmente contra um payload de
statusline válido e respondeu sem erro. Item 2 acima está satisfeito para
as duas máquinas conhecidas do editor (Windows + `300`); resta apenas
se houver uma terceira máquina no futuro.

**Achado no caminho, corrigido:** o `settings.json` local em `300`
tinha `model`/`effortLevel` divergentes do valor committed no
`claude-config`, sem nenhum aviso — como o arquivo é um symlink direto pro
repo git, qualquer edição ao vivo da sessão escreve através do symlink pro
working tree do repo, e `git pull --ff-only` não detecta (nem alerta sobre)
working tree dirty quando o remoto não tem commit novo — a divergência
ficaria invisível indefinidamente. `bootstrap.sh`/`bootstrap.ps1` agora
rodam `git status --porcelain` no repo antes do pull e avisam (sem
bloquear) com o diff resumido e as duas ações possíveis: commit+push (vira
config permanente, compartilhada) ou `git checkout -- .` (descarta,
mantém a máquina de origem como única fonte de verdade).

O drift específico achado em `300` (260810) foi verificado como
resolvido organicamente numa sessão overnight posterior (260811) —
`git status --porcelain` em `~/claude-config` veio limpo, sem working tree
dirty. Não houve decisão explícita a tomar; o `git pull --ff-only` de uma
sessão seguinte parece ter resolvido sozinho (ou o editor já tinha feito
`git checkout -- .`/commit manualmente).

**Política de `memory/` REVERTIDA em 06/09/2026 (#7533) — sync manual
descontinuado.** A política anterior ("nunca commitar", decidida em
260811, texto original preservado no histórico git deste arquivo) partia
da premissa de que o custo de divergência entre máquinas era tolerável.
Medição ao vivo em #7533 mostrou o oposto: os acervos de memória de 3
máquinas do editor tinham interseção de **1 arquivo** (o próprio
`MEMORY.md`) — não divergência, três coleções praticamente disjuntas, com
memórias relevantes presas numa única máquina sem acesso das demais. O
editor autorizou reverter a política (comentário `decisao-editor` na
issue) e adotar um repo git **próprio e privado** para `memory/`
(distinto do `claude-config` — ver justificativa "Não no `claude-config`"
na issue: aquele repo é `--ff-only` sem merge automático, e memória
precisa de merge de verdade).

Mecanismo (`scripts/lib/memory-sync.ts` + `scripts/memory-sync.ts` neste
repo, não no `claude-config`): commit do que está pendente, rebase sobre o
remoto e push. Se o remoto já está contido no `HEAD`, só o push; se há merge
local não enviado, ou o único conflito é o `MEMORY.md`, merge em vez de rebase
(#16660). Conectar o repo é manual, 1x por máquina:

```bash
# 1x, numa máquina (a de origem):
cd <diretório de memória> && git init && git remote add origin <url-privada> \
  && git add -A && git commit -m "memory: seed inicial" && git push -u origin HEAD

# nas demais, com o diretório de memória vazio ou ausente:
git clone <url-privada> <diretório de memória>
```

Máquina que **já tem memória** (o `clone` recusa diretório com conteúdo), na
ordem, sem descartar nada:

```bash
cd <diretório de memória>
cp -a . ../memory.antes-de-conectar          # cópia de segurança
git init -b <branch do remoto>                # hoje: master
git remote add origin <url-privada>
git fetch origin
git reset origin/<branch>                     # só o índice; os arquivos locais ficam
git branch --set-upstream-to=origin/<branch>
git status --short                            # M = difere do remoto; D = só no remoto
git ls-files -z --deleted | xargs -0 -r git checkout --   # traz o que só existe no remoto
```

Para cada `M`, comparar com `git diff <arquivo>` e juntar à mão (a versão local é
a que está no arquivo). Depois rodar o sync; ele commita o que sobrou.

**Quem chama (#16525):** no `300`, o 2º passo da task `Diaria-Backlog-Reconcile`
(`--auto --alarm`, diário); nas demais máquinas, o hook do guard abaixo, em
segundo plano, no máximo 1x por hora. Trava em `.git/memory-sync.lock`, teto de
2 minutos por execução, resultado em `.git/memory-sync-status.json`.

**Garantias:** nunca `reset --hard`, `stash` ou force push; conflito previsto, ou
rebase ou merge que falha, deixa os arquivos como estavam (push que falha depois
de um merge o desfaz com `reset --keep`); o upstream é nomeado
(`origin <branch>`), sem depender de configuração na máquina; nada com padrão de
segredo ou valor do `.env`, nem marcador de conflito, é commitado ou enviado.
Falha abre a issue de alarme `memory-sync` no `300` (falha de rede só depois de
2 dias) e, nas demais, aparece no aviso da sessão seguinte. O alarme não leva
nome de arquivo nem conteúdo.

Remoção de mais de 20 arquivos, ou de 20% do acervo (a partir de 5), não sai
sozinha.

**Quando para** (o nome é o `step` do alarme, do aviso de sessão e da saída do
comando). Os comandos `git` rodam no diretório de memória:

| step | o que fazer |
|---|---|
| `not-a-git-repo` | conectar a máquina (blocos acima) |
| `detached-head` | `git status`; concluir ou `git rebase --abort`, depois `git switch <branch>` |
| `conflict-pending` | há merge, cherry-pick ou revert pela metade: resolver e `git commit`, ou `--abort`. Também é onde a rodada seguinte para se o sync foi morto entre o `merge --no-commit` e o `commit`: `git merge --abort` resolve |
| `conflict-markers` | tirar as linhas `<<<<<<<`/`>>>>>>>` do arquivo; se já foram commitadas e não enviadas, corrigir e reescrever o commit (`git commit --amend`) |
| `secret-refused` | tirar o segredo do arquivo; se já está num commit não enviado, `git reset --soft origin/<branch>`, corrigir e rodar o sync |
| `scan-unavailable` | o `.env` existe mas não pôde ser lido: conferir a permissão |
| `mass-delete-refused` | se a remoção é intencional, `git commit`, `git fetch origin`, `git rebase origin/<branch>` e `git push origin HEAD:<branch>` à mão; senão `git restore --staged . && git restore .` depois de copiar o que mudou |
| `branch-mismatch` | a branch local não existe no remoto: `git branch -m <branch do remoto>` |
| `conflict` | conflito numa nota, no `_index.json`, ou linha do `MEMORY.md` alterada ou removida por um dos lados (só acréscimos dos dois lados são unidos sozinhos, #16660): `git fetch && git rebase origin/<branch>`, resolver, `git rebase --continue`, rodar o sync |
| `merge-check-failed` | `git` anterior ao 2.38: atualizar |
| `pull-rebase-failed` | ler o motivo na saída do comando; os arquivos ficaram como antes |
| `rebase-stuck` | `git status`, depois `git rebase --abort` à mão |
| `merge-failed` | ler o motivo na saída do comando; os arquivos ficaram como antes |
| `merge-stuck` | `git status`, depois `git merge --abort` à mão |
| `commit-failed` | ler o motivo na saída (identidade do `git`, `index.lock` esquecido, disco) |
| `no-remote` | `git remote add origin <url-privada>` |
| `fetch-failed` / `push-failed` | rede ou credencial: `git fetch` à mão e ver a mensagem |
| `state-unavailable` | não gravou trava ou resultado em `.git/`: conferir permissão e disco |

À mão: `npx tsx scripts/memory-sync.ts --memory-dir <diretório de memória>`.
`regenerate-memory-index.ts` recusa escrever quando o manifesto aponta para
arquivo que não existe (`--allow-dead-links` para forçar).

`regenerate-memory-index.ts` relê o `MEMORY.md` como curadoria antes de
regravar: linha editada à mão é copiada para o `_index.json`, e linha que não
pode ser preservada faz o script sair com 1 sem escrever (#17939). Para o
manifesto defasado voltar a refletir o índice:
`npx tsx scripts/extract-memory-index.ts --memory-dir <dir> --dry-run` e depois
sem `--dry-run`. Para aplicar uma reorganização feita no `_index.json`,
renomeie o `MEMORY.md` antes de regenerar.

O `MEMORY.md` é gerado pelo script e também editado à mão, e é sincronizado
pelo git como os demais arquivos do acervo. É o único que de fato colidia
(curadoria editada em paralelo em máquinas diferentes); o design (extrator/
gerador, manifesto de curadoria, bloco `## Recentes (não classificadas)` para
memória nova ainda não classificada) está em `scripts/lib/memory-index.ts` e na
issue #7533. `scripts/extract-memory-index.ts` e
`scripts/regenerate-memory-index.ts` fecham esse round-trip.

### Guard contra máquina fora do mecanismo (#7759 item 2, 09/09/2026)

O item 1 do #7759 (conectar o ZenBook) fechou o rollout — as 3 máquinas do
editor estão em `4fb93e8`, mesmo commit, working tree limpa. Faltava o
item 2: nada detectava uma 4ª máquina (ou uma das 3 atuais, se voltar a
divergir) caindo fora do mecanismo — cada sessão só descobria ao tentar
indexar, e o desvio manual (editar `MEMORY.md` direto) parecia funcionar
até a próxima regeneração apagar a edição em silêncio.

**Decisão: `SessionStart` vendorado no `diaria-studio`
(`.claude/hooks/session-start-memory-sync-guard.mjs`), não um item no
alarme de drift existente.** A issue oferecia os dois caminhos e pedia
julgamento explícito para escolher entre eles — o argumento decisivo é
onde cada um consegue RODAR:

- Um alarme de drift, neste repo, é sempre uma **scheduled task** — e
  scheduled tasks só rodam no `300`/servidor (`docs/scheduled-tasks-
  registry.md`; máquinas locais não rodam mais tasks agendadas, ver
  `local-machine-nao-roda-mais-tasks-diaria` na memória do editor). O
  `300` já É uma máquina conectada por definição — ele não tem como
  observar `~/.claude/projects/{slug}/memory/` de uma máquina que está
  justamente fora do mecanismo, sem que essa máquina primeiro sincronize
  alguma coisa (o que é exatamente o que falhou em acontecer). Um alarme
  de drift rodando só no servidor detecta tudo, MENOS o próprio caso de
  uso que a issue pede.
- Um `SessionStart` vendorado no `diaria-studio`, por outro lado, chega a
  QUALQUER máquina via `git pull` normal do próprio repo de trabalho
  diário — mesma inversão de dependência que
  `session-start-claude-config-sync.mjs` já usou pro problema irmão
  (#6310, ver §"Auto-arme via `diaria-studio`" abaixo). Roda exatamente
  onde o problema existe: na máquina desconectada, na próxima vez que
  alguém abrir o `diaria-studio` nela.

Contrato de tri-estado (lógica pura em `scripts/lib/memory-sync-guard.ts`,
testada em `test/memory-sync-guard.test.ts`; o hook `.mjs` duplica a
decisão em JS puro, mesmo padrão dos hooks irmãos — import estático de
`.ts` quebraria o hook em silêncio num Node sem type-stripping nativo):

| status | quando | ação do hook |
|---|---|---|
| `ok` | diretório de memória existe, tem `.git` E `_index.json` | silencioso |
| `not-connected` | diretório existe mas falta `.git` e/ou `_index.json` | avisa via `additionalContext` (nunca bloqueia) |
| `cannot-verify` | diretório ausente (sessão cloud/CI/worktree efêmero) ou ilegível | silencioso |

`cannot-verify` é, de longe, o caso mais comum na frota inteira — toda
sessão cloud, todo worktree de subagente dispatchado via `Agent()`, todo
CI cai nele, porque não existe `~/.claude/projects/.../memory/` local de
verdade nesses contextos. Por isso o hook fica em silêncio nesse status:
um aviso disparando em toda sessão onde o diretório simplesmente não
existe por design seria ruído puro, e ruído é como um guard mecânico
deixa de ser lido. A distinção continua sendo respeitada onde importa —
o valor de retorno nunca maquia `cannot-verify` como `ok` (testado
explicitamente) — só a decisão de SURGIR como aviso visível é exclusiva
do `not-connected`, o único status que corresponde a uma máquina real,
usando memória, genuinamente fora do mecanismo.

**Pendência (#16525):** em máquina conectada o hook também avisa quando há
arquivo sem commit, commit sem push, a última sincronização falhou, não há
sincronização bem-sucedida registrada ou a última tem mais de 3 dias, e quando o
`git` não deixa conferir. Só `git` local, sem rede.

**Fail-soft total:** o hook não escreve nada em disco, nunca lança, e não
conecta máquina nenhuma (não roda `git init`, não escreve `_index.json`). O
aviso se repete a cada sessão até a causa sumir, de propósito. A sincronização
que ele dispara roda destacada, sem a sessão esperar.

## Auto-arme via `diaria-studio` (260828 — fecha o rollout do #6310)

**O ovo-e-galinha que sobrou:** o mecanismo acima (`sync-check.cjs` + hook
`SessionStart` no `settings.json` do PRÓPRIO `claude-config`) só dispara
depois que `~/.claude/settings.json` já é symlink pro repo. Numa máquina que
nunca rodou `bootstrap` — ou que caiu no fallback de cópia do Windows sem
Modo Desenvolvedor — o mecanismo nunca chega a se armar sozinho. É
exatamente o estado medido ao vivo no Neo e no ZenBook em 28/08/2026
(comentários de #6310): a implementação existia e funcionava no `300`,
mas não tinha como chegar às outras duas máquinas sem alguém rodar o
bootstrap manualmente — o mesmo passo que dependia de lembrar, que é o
problema original da issue.

**Decisão do editor (28/08/2026):** em vez de depender de mais um passo
manual por máquina, vendorar um SEGUNDO hook `SessionStart` — este dentro do
`.claude/settings.json` do repo **`diaria-studio`** (não do `claude-config`).
A diferença crucial: `diaria-studio` é um repo público de trabalho diário,
puxado por `git pull` normal em toda sessão de edição — chega em qualquer
máquina que já usa o projeto, independente do estado do `claude-config`
nela. É essa inversão que fecha o ovo-e-galinha: a máquina se arma ao abrir
o `diaria-studio`, não ao já ter o `claude-config` armado.

Arquivos:
- `diaria-studio/.claude/hooks/session-start-claude-config-sync.mjs` — o
  hook em si, self-contained (mesmo padrão dos hooks irmãos deste repo —
  nunca importa `.ts` estático). Auto-destacamento (spawn detached + exit 0
  imediato no pai, mesmo truque de `sync-check.cjs`), fail-soft total
  (try/catch em volta de tudo, nunca lança, nunca bloqueia a sessão),
  debounce de 1h por timestamp (`~/claude-config/.diaria-studio-autosync-
  state.json`) pra não reclonar/rebootstrapar a cada sessão nova aberta em
  sequência.
- `diaria-studio/scripts/lib/claude-config-autosync.ts` — a lógica de
  DECISÃO pura (clonar? bootstrapar? pular?), testada isoladamente em
  `test/claude-config-autosync.test.ts`. O hook `.mjs` duplica essa lógica
  em JS puro (não importa o `.ts`) — ao mudar a decisão, editar os dois e
  conferir que continuam batendo.

Contrato de decisão (primeira regra que casa vence):

| estado observado | ação |
|---|---|
| debounce ativo (rodou há < 1h nesta máquina) | pula, sem log — caminho feliz recorrente |
| `~/claude-config/.git` ausente | `git clone` + roda o bootstrap da plataforma certa |
| repo presente, `~/.claude/settings.json` NÃO é symlink pro repo | roda só o bootstrap (que já faz `git pull --ff-only` por conta própria) |
| repo presente, `~/.claude/settings.json` JÁ é symlink pro repo | pula — a partir daqui `sync-check.cjs` (agora alcançável pelo symlink) assume o pull recorrente |

Detecção de plataforma: `process.platform === "win32"` → `bootstrap.ps1`
(via `powershell.exe -File`), qualquer outro valor → `bootstrap.sh` (via
`bash`). Log e estado em `~/claude-config/.diaria-studio-autosync.log` /
`.diaria-studio-autosync-state.json` — arquivos NOVOS, distintos de
`.sync-check.log`/`.sync-state.json` (que continuam sendo o registro do
mecanismo do `claude-config` em si).

**Verificado nesta sessão (worktree isolado, sem `~/claude-config` real
disponível):** smoke test manual do hook contra um `claude-config` fake
(`CLAUDE_CONFIG_DIR`/`CLAUDE_CONFIG_HOME_DIR` sobrescrevendo os defaults) —
os três casos (repo ausente, presente-mas-não-armado, já-armado) todos
saíram com `exit 0` no pai, nunca lançaram, e o estado gravado bateu com a
decisão esperada. **O que este PR NÃO pôde verificar:** o `git clone`/
bootstrap reais contra o `claude-config` de verdade, em nenhuma das 3
máquinas (300/Neo/ZenBook) — isso é efeito de rede/IO fora do alcance de
um worktree isolado de subagente; fica para confirmação ao vivo do editor
(mesmo padrão dos demais itens desta issue marcados "verificado ao vivo").

## Confirmação ao vivo, ZenBook (260828, sessão interativa)

A confirmação que faltava na seção anterior — feita à mão nesta sessão,
não pelo hook `session-start-claude-config-sync.mjs` acima (esta sessão
tinha começado antes de puxar os commits que o trazem; o smoke test real
do próprio hook, rodando de dentro de uma sessão nova no ZenBook, ainda
não aconteceu).

`~/claude-config` nunca tinha sido clonado nesta máquina. Clonado
manualmente (HEAD já em `b58e779`) e `bootstrap.ps1` rodado: Modo
Desenvolvedor **desligado** e sessão sem privilégio admin (não dá pra
ligar dali) → `settings.json` e `statusline-wrapper.cjs` caíram no
fallback de cópia (backup automático do que já havia em
`.bak-20260828-172455`); `agents/` linkou como junction normalmente
(junction de diretório não exige Modo Desenvolvedor). `sync-check.cjs`
testado manualmente (síncrono e destacado): exit 0, detecta as duas
cópias corretamente, `.sync-state.json` e `.sync-check.log` gravados com
timestamp.

**Drift local do ZenBook achado no backup, ainda não reconciliado**
(decisão do editor pendente — diferente do `modelSettings` de Neo, que já
foi resolvido e commitado em `b58e779`): a cópia antiga tinha
`permissions.defaultMode: "auto"`,
`enabledPlugins["frontend-design@claude-plugins-official"]`,
`theme: "dark"` e `skipAutoPermissionPrompt: true`, nenhum presente no
`claude-config` committed. Preservados no `.bak-*`, não aplicados por cima
do que o repo já define — decidir se algum vira config compartilhada
(commit) ou fica descartado é do editor.

Pendente pra ZenBook virar symlink de verdade (mesma sequência do Neo):
Modo Desenvolvedor (Configurações > Atualização e Segurança > Para
desenvolvedores, exige admin) → logoff/logon → `bootstrap.ps1` de novo →
confirmar `copies: []` no `.sync-state.json`. Plugin `pr-review-toolkit`
também não estava instalado nesta máquina — pendente rodar
`/plugin install pr-review-toolkit@claude-plugins-official` +
`/reload-plugins` dentro de uma sessão do Claude Code (não roda por
script/hook). Enquanto isso não acontecer, a propagação automática cobre
**puxar o repo**, não necessariamente **entregar o conteúdo em
`~/.claude`** no ZenBook — a distinção que motivou o item "Detecta
cópia-em-vez-de-symlink" nos critérios de aceite da #6310.
