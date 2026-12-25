# hermes/ — código do Hermes que opera ESTE repo (fonte canônica)

Skill e scripts do agente Hermes (`300`) que dirigem a fila técnica da
diária. **Este diretório é a fonte da verdade**; os paths que o Hermes lê
apontam pra cá (decisão do editor, 28/08/2026) — mas de duas formas
DIFERENTES, não confundir uma com a outra:

```
~/.hermes/skills/productivity/hermes-diaria-continuo  ->  hermes/skills/hermes-diaria-continuo   (symlink de verdade)
~/.hermes/scripts/claude-delegate.sh                   →  hermes/scripts/claude-delegate.sh    (STUB com exec, NÃO symlink)
~/.hermes/scripts/opus-daily-diff-review.sh            →  hermes/scripts/opus-daily-diff-review.sh   (STUB)
~/.hermes/scripts/continuo-pr-review.sh                →  hermes/scripts/continuo-pr-review.sh       (STUB)
~/.hermes/scripts/hermes-model-cost-report.py          →  hermes/scripts/hermes-model-cost-report.py (STUB)
~/.hermes/scripts/monitor-cron-model-rotation.py       →  hermes/scripts/monitor-cron-model-rotation.py (STUB)
~/.hermes/scripts/pause-cron-on-ratelimit.py           →  hermes/scripts/pause-cron-on-ratelimit.py     (STUB)
~/.hermes/scripts/detect-context-truncation.py          →  hermes/scripts/detect-context-truncation.py  (STUB, #7528)
```

**Achado ao vivo, #6865 (31/08/2026) — o vínculo em `~/.hermes/scripts/`
NUNCA é `ln -s`.** O guard de traversal do cron do Hermes rejeita symlink
que resolve pra fora de `~/.hermes/scripts/` — um `ln -sfn
.../hermes/scripts/X.sh ~/.hermes/scripts/X.sh` literal faz o job falhar
(silenciosamente, na próxima execução, sem ligar o erro à mudança que o
causou). O padrão certo é um STUB, arquivo real dentro de
`~/.hermes/scripts/` que só reexeca o script daqui:

```bash
#!/usr/bin/env bash
# STUB (nao symlink): o guard de traversal do cron do Hermes rejeita symlink
# que resolve fora de ~/.hermes/scripts. Fonte canonica no repo (hermes/).
exec /home/vjpixel/diaria-studio/hermes/scripts/<script>.sh "$@"
```

Só a SKILL (`hermes-diaria-continuo`, primeira linha da tabela acima) usa
symlink de verdade — o guard de traversal do cron se aplica a `--script`
de job (o que dispara os scripts abaixo), não ao carregamento de skill.

## Como estes scripts falam com o editor (`no_agent=True`)

**Os 3 jobs de cron que rodam scripts daqui têm `no_agent: true` — o campo
`prompt` do job NÃO é lido por ninguém.** É o erro mais fácil de cometer
aqui: o job `3330b108a5b2` carregava um prompt dizendo "entregue um resumo
de NO MÁXIMO 2 linhas" e mesmo assim despejava o progresso inteiro no
Telegram todo tick, porque nesse modo não existe agente pra ler prompt
nenhum. Pedir brevidade no prompt de um job `no_agent` não tem efeito.

O contrato real, implementado em `cron/scheduler.py` do Hermes:

| canal do script | o que acontece |
| --- | --- |
| **stdout** | entregue **verbatim** no Telegram |
| **stdout vazio** | tick **silencioso** — nenhuma mensagem |
| **stderr** | descartado, **exceto** quando o script sai não-zero (aí vai junto no alerta de erro) |
| **exit ≠ 0** | alerta "watchdog quebrou", com stdout + stderr anexados |

Daí a política dos 3 scripts (editor, 19/09/2026 — *"só receber mensagem se
algum problema estiver acontecendo"*): **rodada saudável escreve nada em
stdout.** Progresso e linhas "ok" vão pro log (stderr, ou um arquivo em
`data/` no caso do `watch-continuo-health.sh`, cujo stderr fica reservado
pras anomalias que acompanham o exit 1). Quem quiser mudar o que é
entregue mexe no **fim do script**, nunca no prompt do job. Travado por
`test/hermes-cron-entrega-so-com-problema.test.sh`.

**Drift confirmado ao vivo, #6943 (01/09/2026): `~/.hermes/scripts/
claude-delegate.sh` era um SYMLINK de verdade no `300`, não o STUB
que esta tabela documenta.** Achado via transcript do tick das 12:06
(`preflight missing`, erro apontando pra `~/.hermes/scripts/lib/...`, um
caminho que só existe se `${BASH_SOURCE[0]}` resolveu pro symlink em vez
do arquivo real — exatamente o padrão de falha de um `source` relativo
através de symlink). O guard de traversal do cron não pegou porque ele
audita o path do `--script` do JOB (que aponta pra dentro de
`~/.hermes/scripts/`, válido), não se ESSE arquivo em si é um symlink pra
fora — os dois são checagens diferentes. Consequência: 8 de 11 ticks do
contínuo perdidos no dia (#6922). Tentativa de trocar o symlink por stub
foi bloqueada pelo classificador de permissão da sessão que investigou;
não insistiu, ficou pro editor decidir. O fix do lado do REPO (#6943 —
`readlink -f` antes do `dirname` nos `source` afetados) faz a resolução
funcionar pros DOIS formatos, então este drift específico deixou de
quebrar o pipeline — mas o deploy real de `claude-delegate.sh` ainda
não foi convertido pra stub; esta tabela descreve o estado PRETENDIDO,
não confirmado como o atual pra esta linha.

Por quê aqui e não só em `~/.hermes`: fora do git a skill envelhecia sem
review nem teste — foi a raiz do bug das 5-vs-6 categorias do
`classifyExecTrack` (a cópia em prosa não conheceu `epica`/#6201) e do quase-
remoção da infra do kind `continuo` (#6059, ver
`test/continuo-infra-consumidor-externo.test.ts`). Aqui dentro, mudança na
skill é PR revisado — inclusive pelo review Opus diário
(`opus-daily-diff-review.sh`), que ela mesma agenda.

**#6865 (31/08/2026) — dois scripts de review, dois papéis, separados por
decisão do editor (não trocar o modelo de um só), AMBOS ATIVOS:**
`opus-daily-diff-review.sh` (renomeado de `daily-consolidated-review.sh` —
com dois scripts de review no diretório, o nome genérico deixou de
distinguir qual é qual) segue 1x/dia, Opus, varredura do diff ACUMULADO do
dia — cadência e modelo INALTERADOS, só o nome ficou mais específico
(job `645d5debb7f0`, mesmo job de antes, só o `--script` do stub mudou de
alvo). `continuo-pr-review.sh` é NOVO: Sonnet, cron próprio (job
`3330b108a5b2`; cadência: derivar com `hermes cron list --all`, nunca esta
prosa — esta entrada registrava "every 240m" e um descompasso "12:1"
derivados de cadências erradas, corrigidos no #6928), review de UMA
PR aberta `continuo/*` por vez (não o diff do dia) — existe pra dar ao
contínuo um revisor externo separado do tick (ver #6849/#6864/#6865)
sem trocar o modelo do review
profundo diário por um mais barato. **NUNCA
mergeia** (só posta comentário de review) — o pickup de PR órfã do
contínuo (`hermes-diaria-continuo/SKILL.md` §3, #6823/#6864) continua
sendo o ÚNICO ponto de merge, evitando a corrida que o guard do #5716
existe pra prevenir (dois processos mergeando a mesma PR). O antigo
`~/.hermes/scripts/daily-consolidated-review.sh` foi aposentado como
`daily-consolidated-review.sh.retired-260831` (não apagado — histórico).

Recriar numa máquina nova (só o `300` roda o Hermes hoje) — skill via
symlink, scripts via stub:

```bash
ln -sfn /home/vjpixel/diaria-studio/hermes/skills/hermes-diaria-continuo \
  ~/.hermes/skills/productivity/hermes-diaria-continuo

for f in claude-delegate.sh opus-daily-diff-review.sh continuo-pr-review.sh \
         hermes-model-cost-report.py monitor-cron-model-rotation.py \
         pause-cron-on-ratelimit.py detect-context-truncation.py; do
  cat > ~/.hermes/scripts/$f <<STUB
#!/usr/bin/env bash
# STUB (nao symlink): o guard de traversal do cron do Hermes rejeita symlink
# que resolve fora de ~/.hermes/scripts. Fonte canonica no repo (hermes/).
exec /home/vjpixel/diaria-studio/hermes/scripts/$f "\$@"
STUB
  chmod +x ~/.hermes/scripts/$f
done
```

## Wrapper de `gh` contra vazamento de segredo (#8884, resíduo da #8827)

`hermes/scripts/gh-wrapper.mjs` intercepta toda chamada a `gh` que PUBLICA
texto (`pr`/`issue` `comment`/`create`/`edit`/`review`, `pr revert`, `release`
`create`/`edit`, `gist create`, a descrição de `repo create`/`edit`, o apelido `new` de `create`, `api` de escrita;
a lista completa de subcomandos é `.claude/hooks/lib/gh-publishing-subcommands.mjs`) e recusa (saída ≠ 0, sem
chamar o `gh` real) quando o corpo FINAL — já expandido pelo shell, incluindo
`--body-file`/`-f`/`-F campo=@arquivo`/`--input` e stdin — contém algo com
formato de segredo de provedor. Padrões vêm de
`.claude/hooks/lib/secret-patterns.mjs`, fonte única compartilhada com o
hook `.claude/hooks/block-gh-comment-secrets.mjs` (cobre sessões do Claude
Code) e com `redact_public_text` de `continuo-pr-review.sh` acima.

Este wrapper existe pra fechar duas brechas que o hook do Claude Code deixa
abertas por desenho:

1. **Corpo dinâmico** (`--body "$VAR"`, `--body "$(cmd | ...)"`) — o hook só
   vê o TEXTO do comando antes da expansão do shell; o wrapper recebe o argv
   já expandido, o valor real chega até ele.
2. **Agente Hermes (GLM) fora do Claude Code** — o tick do contínuo roda o
   Hermes com a ferramenta de terminal dele, e hooks do harness não se
   aplicam a esse processo. Um wrapper no `PATH` do Hermes intercepta
   qualquer processo que rode `gh` a partir dele.

**Instalação (no `300`, 1x), depois que o checkout principal tiver o código.**
Vale só para o Hermes: `hermes/bin/gh` (symlink versionado para o wrapper) entra
na frente do `PATH` de `hermes-gateway` e `hermes-dashboard` por drop-in
(`hermes/systemd/gh-wrapper.conf`). Reiniciar as units interrompe o que o Hermes
estiver rodando.

```bash
for s in hermes-gateway hermes-dashboard; do
  mkdir -p ~/.config/systemd/user/$s.service.d
  cp /home/vjpixel/diaria-studio/hermes/systemd/gh-wrapper.conf ~/.config/systemd/user/$s.service.d/
done
systemctl --user daemon-reload
systemctl --user restart hermes-gateway hermes-dashboard
```

**Verificação:**

```bash
systemctl --user show -p Environment hermes-gateway hermes-dashboard   # PATH começa em hermes/bin
cd /home/vjpixel/diaria-studio && npx tsx scripts/systemd-units-drift-alarm.ts --dry-run
```

A task `Diaria-Systemd-Units-Drift-Alarm` repete a segunda conferência todo dia e
abre issue de alarme se o `gh` de uma das duas units deixar de ser o wrapper
(#16513). Ela lê o `PATH` declarado na unit, não o de um shell aberto por dentro
do Hermes.

Sessões do Claude Code, shells e as demais units não mudam. Não criar
`~/.local/bin/gh`. O wrapper só procura o `gh` real DEPOIS da própria entrada no
`PATH`, então o shim `codex-lane/bin/gh`, que fica antes, não entra em laço com
ele. O custo por chamada não foi medido.

Comando que publica é recusado quando o wrapper não consegue ler um arquivo, o
stdin ou um `.env` existente.

## Registro de sessão do tick, deterministicamente (#8740, 24/09/2026)

`hermes/scripts/register-continuo-tick.sh` — script NOVO, ainda **sem**
deploy no `300` — registra `session-registry.ts register --kind continuo`
ANTES do tick do job `5d791ef6fc2c` (agente), em vez de depender do passo
1.3 da skill (que só roda se o tick sobreviver até lá — não rodou no tick
`cron_5d791ef6fc2c_20260923_004012`, que bateu rate-limit antes, #8740).
Diferente dos scripts `no_agent: true` da tabela acima, `5d791ef6fc2c` **é**
um job de agente (carrega a skill via prompt) — este script não substitui
o job, é um passo a rodar ANTES dele; como amarrar isso na config do cron
do Hermes (`jobs.json`, `pre_hook`/job irmão dedicado, ou o mecanismo que
`hermes cron` de fato suportar) é ação manual fora deste repo, pendente.
Até lá, o passo 1.3 da skill segue com o fallback de sempre (gerar e
registrar o `SESSION_ID` na hora) — ver `SKILL.md` §1.3 e a docstring do
script.

Desde o #14355 o script guarda a própria saída em
`~/.hermes/cron/output/{job}/pre-script.log` (timestamp UTC, `SESSION_ID`,
exit de cada tentativa do `register`), porque o `.md` do tick não guarda o
stderr do pré-cron. Tick sem sessão registrada: a causa está nesse log. Se o
`register` falhar, o script tenta de novo uma vez antes de seguir.

Cuidado: `hermes cron --script`/`monitor_script` referencia o nome do
STUB sob `~/.hermes/scripts/` — não renomear os arquivos (nem o stub, nem
o alvo no repo) sem atualizar os jobs em paralelo
(`opus-daily-diff-review.sh` → job `645d5debb7f0`; `continuo-pr-review.sh`
→ job `3330b108a5b2`; `monitor-cron-model-rotation.py` → jobs
`496cd687d3e0`/`86303d0ed84b`; `pause-cron-on-ratelimit.py` → jobs
`c3ac9f22c347`/`2cb556b0c30d`). Em 12/10/2026 esses dois jobs do
`pause-cron-on-ratelimit.py` não estavam mais no `jobs.json` do `300`; por
isso, desde o #10064, o `watch-continuo-health.sh` roda o watchdog no ramo
de parada por cota (pausa no `403 Key limit exceeded`, retoma depois da
virada UTC; desde o #17030 também no `429` de cota do Codex, retoma no
`resets_at` do `errors.log`). Desde o #10070 a cadência menor fica com o timer systemd
versionado `Diaria-Continuo-Ratelimit-Watchdog` (de hora em hora,
`scripts/run-continuo-ratelimit-watchdog.ts`, registrado em
`scripts/lib/scheduled-tasks.ts`), então a retomada não depende mais de
religar o job dedicado do Hermes.

## Modelo do tick agendado: o job ignora `model.default` (#6908)

O job do cron carrega `model` e `provider` **nos próprios campos** de
`~/.hermes/cron/jobs.json` — e esses vencem o `model.default` de
`~/.hermes/config.yaml`. Medido ao vivo no bench do #7602 (08/09/2026):
trocar só o `model.default` mudou o smoke por CLI, mas o
`cron run 5d791ef6fc2c` continuou disparando o modelo antigo. (O mesmo job
também carrega `reasoning_effort` — lido no `jobs.json` vivo em 10/09/2026:
`high` —, então esforço também não se ajusta pelo `config.yaml`.)

Consequência: **avaliar ou promover modelo mexendo só no `config.yaml` não
afeta o tick agendado** — que é justamente o workload que se quer medir.
Pra trocar o modelo do contínuo, alterar o job em `jobs.json` **só via
`npx tsx scripts/write-hermes-config.ts`** — o único verbo autorizado a
escrever config viva do Hermes, com backup/validação/revert (nunca
`Edit`/`Write` direto; ver `scripts/lib/hermes-runtime-sensitive-paths.ts`)
— e conferir depois pelo `billing_provider` de
`session_model_usage`, nunca pelo `hermes auth status` (que reporta estado
nominal, #7647). Estado vivo nunca se cita daqui: ler com
`hermes cron list --all` ou direto do `jobs.json`.

## O agente CONVERSACIONAL do gateway (Telegram) não é o `continuo` (#8878)

Tudo acima (`claude-delegate.sh`, `DIARIA_SESSION_KIND=continuo`,
`.claude/hooks/block-continuo-master-commit.mjs`) cobre a sessão AUTÔNOMA
do contínuo — a que roda pelo cron, dispara `claude -p` dentro deste
checkout. **É um caminho DIFERENTE** do agente que responde perguntas do
editor pelo Telegram: aquele é o próprio Hermes nativo (perfil `coding` de
`~/.hermes/profiles/coding/`, hoje `gpt-6-luna` conforme
`~/.hermes/config.yaml` — o incidente #8878 aconteceu com `gpt-5.6-luna`,
o modelo default de um snapshot anterior), usando o tool de terminal
NATIVO do Hermes — nunca passa por `claude -p`, nunca exporta
`DIARIA_SESSION_KIND`, nunca aciona hook nenhum de `.claude/hooks/` (esses
só existem dentro de uma sessão do Claude Code).

**Incidente #8878 (27/09/2026):** o editor perguntou no Telegram "o
revisor está rodando como devia?" — uma pergunta de diagnóstico, não um
pedido de mudança (CLAUDE.md, "Achado vira ISSUE, não implementação"; e o
princípio-irmão "pergunta não é autorização"). O agente do gateway,
respondendo, editou `hermes/scripts/opus-daily-diff-review.sh`
(`--effort low` → `high`) e commitou DIRETO em `master`, no checkout
COMPARTILHADO (`/home/vjpixel/diaria-studio`), com o usuário git `Test`.
Sem push, sem PR. O `rescue-continuo-orphaned-work.ts` (que só existe pro
`continuo`, não pra este caminho) viu `master` à frente de `origin/master`
por acaso e resgatou o commit pra uma branch — o dano foi contido por um
mecanismo pensado pra outro problema, não por design.

**Por que o guard do #8588 (`block-continuo-master-commit.mjs`) não
alcança este caminho, e por que nenhum hook de `.claude/hooks/` alcançaria
de fato:** todos os hooks ali são `PreToolUse` do HARNESS do Claude Code —
só existem quando há uma sessão `claude`/`claude -p` rodando. O agente do
gateway não é uma sessão do Claude Code; é o processo do próprio Hermes,
com seu tool de shell nativo, sem harness intermediário nenhum pra
interceptar.

**O que ESTE repo pode e não pode consertar sozinho:**

- **Perfil `~/.hermes/profiles/coding/` (o "perfil default" citado na
  issue) é config de RUNTIME, live, FORA deste repo** — não versionado,
  sem CI, sem revert por `git revert`. `scripts/lib/hermes-runtime-
  sensitive-paths.ts` já marca `.hermes/profiles/**` como sensível
  justamente por isto ("regressão aqui é silenciosa até o custo/qualidade
  degradar") e exige passar por `scripts/write-hermes-config.ts`
  (backup + `--validate-cmd`/`--smoke-cmd` + `--reason`) em vez de
  `Edit`/`Write` direto. Este PR **não edita esse perfil** — reforçar ali
  a instrução "pergunta ≠ implementação" é uma mudança de config de
  produção do agente que atende TODOS os perfis do Hermes no `300`, não só
  o fluxo deste repo, e o formato exato do arquivo de prompt/instruções
  desse perfil (que arquivo dentro de `profiles/coding/` carrega o system
  prompt do Hermes nativo — não confundir com skills, que são outra
  camada) não foi confirmado nesta investigação. Fica como ação
  MANUAL do editor (ou de uma sessão futura com aprovação explícita, já
  que "editar prompt de produção do Hermes" não é escopo de PR de código
  deste repo) — ver #8878 para o texto sugerido.
- **O que ESTE PR implementa (guard mecânico, opção (a) da issue):**
  `scripts/hooks/pre-commit` (instalado via `npm run setup-hooks`, ver
  `docs/setup.md` passo 2a) agora recusa `git commit` direto em
  `master`/`main` neste checkout, **para qualquer chamador** — é um git
  hook de verdade, não um hook do harness do Claude Code, então cobre o
  agente nativo do gateway igual cobriria um terminal humano. Lógica pura
  em `scripts/lib/master-commit-guard.ts`, testada em
  `test/master-commit-guard.test.ts` (inclui um teste end-to-end que
  reproduz o `git commit` direto em master do incidente real). Override
  humano deliberado: `DIARIA_ALLOW_MASTER_COMMIT=1 git commit ...`.
  **Limitação honesta:** hooks git não são versionados por `git` — o
  checkout compartilhado do `300` só fica protegido depois que alguém
  rodar `npm run setup-hooks` nele (1x; sobrevive a `npm ci`/`npm install`
  seguintes, mas não a recriar o checkout do zero sem rodar o passo de
  novo).

## Elo `codex exec` na cadeia de implementação (#10560)

Decisão do editor (briefing overnight 261019e): Sol 6.1 (`gpt-6.1-sol`,
`model_reasoning_effort="low"`) pelo plano OpenAI da Codex CLI. Posição
revista pelo editor em 20/10/2026 (/diaria-desbloqueia): os `:free`
primeiro, depois o codex, e a assinatura por último —
`:free` → `codex:gpt-6.1-sol` → `sonnet`. A 1ª versão (PR #10583) punha o
elo antes dos `:free`. Sem a chave OpenRouter, ou com a cota free marcada
como exaurida, a cadeia fica `codex` → `sonnet`.

Liga com `CLAUDE_DELEGATE_CODEX_LANE=1` no ambiente de quem chama o
wrapper. O call site do contínuo é o passo 2 de
`hermes/skills/hermes-diaria-continuo/SKILL.md` (versionado aqui e lido
pelo cron do Hermes via symlink), que passa a var na própria linha da
chamada. Nada precisa ser exportado no job do cron (`~/.hermes/cron/jobs.json`).
Os hooks de `.claude/hooks/` não rodam
dentro do `codex exec`, então o elo só arma com os substitutos no lugar
(`hermes/scripts/lib/codex-lane.sh`, preflight fail-closed — se algo falta,
o elo é pulado e a cadeia segue como antes):

- master/main: `core.hooksPath` por env (nunca gravado no repo) →
  `hermes/scripts/codex-lane/hooks/reference-transaction` recusa qualquer
  atualização de `refs/heads/master|main`, inclusive com `--no-verify`; os
  outros hooks encadeiam pro `.git/hooks` original (o pre-commit do #8878).
- `--session-id`: `DIARIA_INJECTED_SESSION_ID` (id do tick) →
  `session-registry.ts` injeta em claim/lease (`resolveEnvInjectedSessionId`).
- PR: `hermes/scripts/codex-lane/bin/gh` na frente do PATH recusa merge,
  recusa `pr create` fora de `continuo/*` e roda o guard de PII; o review
  segue sendo o `continuo-pr-review.sh`.

Validado no `300` em 20/10/2026: `codex exec` real com o modelo e o
esforço pinados, exit 0 (sandbox `danger-full-access` por padrão,
`CODEX_LANE_SANDBOX` troca). Pendente: o stderr REAL de cota esgotada, que
só dá pra capturar quando a cota acabar. Os testes usam o formato
`ERROR: ... usage limit` de um stub; se o formato real for outro, o
marcador de cota não grava e o elo é tentado (e falha) a cada invocação
até o reset, sempre caindo no `sonnet` em seguida.
Esgotamento de cota grava `${TMPDIR}/codex-lane-quota-exhausted-until` e o
elo fica pulado por 6h (`CODEX_LANE_QUOTA_BACKOFF_S`).
