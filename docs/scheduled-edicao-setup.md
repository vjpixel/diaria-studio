# Agendamento automático da edição diária

> **CANCELADO POR DECISÃO DO EDITOR (19/08/2026).** Não há edição diária agendada em máquina
> nenhuma, e isso é intencional — a edição passou a ser rodada à mão. O Windows nunca chegou a
> assumir a via que o #5611 previu (**confirmado ao vivo em 19/08/2026**: `Get-ScheduledTask -TaskName
> 'Diaria*'` nesta máquina devolve uma única task, `Diaria-Overnight-Watchdog`, `Disabled`).
> **O estado do `300` NÃO foi reconsultado nesta sessão** — não há SSH configurado na máquina do
> editor e o unit não é versionado, então a afirmação sobre o timer Linux vem do registro do #5611
> (17/08), não de um `systemctl` rodado agora. Para certeza: `systemctl --user list-timers --all |
> grep diaria` em `300`.
> A última execução registrada em `data/overnight-schedule.log` é de 17/08 (FAIL, `Credit balance
> is too low` — #5608), e não há nenhuma depois dela. O alarme de staleness continua desarmado pelo mesmo motivo: não há o que vigiar.
> Tudo abaixo descreve o mecanismo, que continua íntegro e pronto para rearme se o editor decidir
> voltar — **não descreve o estado atual**. Rearmar é decisão nova, não pendência aberta.
>
> Contexto sobre o custo: o #5738 fez este runner spawnar uma sessão por stage (efeito `/clear`
> entre stages, ganho medido de −72% no Stage 4). Esse ganho está latente enquanto nada roda por
> aqui. Quem entrega economia no caminho MANUAL é a #5744.

> **VIA ATIVA: WINDOWS (17/08/2026, #5611)** — decisão do editor:
> `Diaria-Edicao-Diaria` precisa rodar no Windows porque depende de acesso
> ao navegador (Claude in Chrome). O timer systemd `diaria-edicao-diaria.timer`
> em `300` (Linux) foi **desabilitado** na mesma sessão
> (`systemctl --user disable --now`) para evitar duas máquinas armadas na
> mesma janela disparando duas rodadas. O #5611 reverte parte do cutover
> #5115/#5162 (que tinha removido o par `.ps1` do Windows) — mas em vez de
> recuperar aquele `.ps1` literal (que duplicava toda a lógica e antecede a
> proteção de auth do #5608), a via Windows agora é um wrapper fino que
> invoca o mesmo runner TS multiplataforma do Linux
> (`scripts/edicao-agendada/run-scheduled-edicao.ts`, criado no #4998). Ver
> §"Setup — Windows" abaixo. O par `.service`/`.timer` do Linux continua no
> repo, pronto para reativação se a via Windows precisar de fallback.

> **REATIVADA (260811, #4998)** — a task tinha sido desregistrada em 260711
> (#3259, decisão do editor); reativada a pedido do editor com dois ajustes:
> horário **16:00** (era 14:00) e um **guard de idempotência**: se a edição do
> dia já foi iniciada (manualmente pelo editor ou por uma run anterior desta
> mesma task), o runner pula sem invocar `claude`. Ver §"Guard de
> idempotência" abaixo.

Issue: [#2068](https://github.com/vjpixel/diaria-studio/issues/2068), reativação [#4998](https://github.com/vjpixel/diaria-studio/issues/4998), volta pro Windows [#5611](https://github.com/vjpixel/diaria-studio/issues/5611)

O agendador (Windows Task Scheduler, via ativa desde #5611; par Linux/systemd disponível mas desabilitado) roda a edição **um stage por sessão** (`STAGE_PLAN`, #5738) de domingo a quinta-feira às **16:00 (horário local = BRT)**, produzindo a edição do dia seguinte (D+1) — **a não ser que essa edição já tenha sido iniciada** (guard de idempotência, ver abaixo). A run completa Stages 0–4 (pesquisa → escrita → imagens → revisão pré-publicação) e encerra **sem publicar nada**.

**Desde #5738 cada stage roda numa sessão `claude` própria** — `/diaria-1-pesquisa`, `/diaria-2-escrita`, `/diaria-3-imagens`, `/diaria-4-revisao`, nessa ordem. Sessão nova nasce com contexto limpo, que é o efeito de um `/clear` entre stages: a própria sessão não consegue se auto-limpar (`/clear` é comando de usuário), mas o driver consegue, porque cada spawn é um processo novo. O estado entre stages viaja por DISCO — foi o #5414 que tornou isso possível, ao persistir os 17 valores que antes só existiam no contexto da conversa. Ganho medido em `_internal/stage-status.json` de 14 edições: o Stage 4, sozinho 40–60% do custo, caiu de uma mediana de 581M para 163M tokens de entrada.

**O guard de publicação virou estrutural.** Antes, a run invocava `/diaria-edicao` inteiro e segurava a publicação com `--skip newsletter,linkedin,facebook`. Agora os Stages 5 e 6 simplesmente não estão em `STAGE_PLAN` e nunca são invocados — não há flag a respeitar nem a esquecer. O editor dispara a publicação manualmente via `/diaria-5-publicacao {AAMMDD}` na manhã seguinte.

---

## Guard de idempotência (#4998)

Antes de invocar `claude`, o runner checa se `data/editions/{AAMMDD}/` já existe. Se existir — a edição já foi iniciada, seja pelo editor rodando `/diaria-edicao`/`/diaria-1-pesquisa` manualmente mais cedo no dia, seja por uma run agendada anterior — o runner **pula sem invocar `claude`**, loga `SKIP` em `data/overnight-schedule.log` e `data/run-log.jsonl`, e sai com exit 0.

Isso é deliberadamente diferente de "deixar o orchestrator resumir": a resumabilidade normal de `/diaria-edicao` (CLAUDE.md, "Retomar edição interrompida") já cobre bem o caso de uma run que ficou pela metade — mas o pedido aqui é não *disparar* uma nova invocação de `claude` quando não há motivo, economizando o custo/tempo de bootar uma sessão inteira só para o orchestrator constatar que não há nada a fazer.

---

## Arquivos

| Arquivo | Função |
|---|---|
| `scripts/edicao-agendada/run-scheduled-edicao.ts` | Runner real — calcula AAMMDD, checa o guard, invoca `claude -p`, grava logs. Multiplataforma (Node puro); é o mesmo em ambas as vias |
| `scripts/edicao-agendada/run-scheduled-edicao.ps1` | **Windows** — wrapper fino: resolve `CLAUDE_BIN` (ver §"Setup — Windows") e invoca `npx tsx run-scheduled-edicao.ts`. Nenhuma lógica de negócio aqui |
| `scripts/edicao-agendada/setup-edicao-schedule.ps1` | **Windows** — registra/remove a task `Diaria-Edicao-Diaria` no Task Scheduler |
| `scripts/edicao-agendada/setup-edicao-schedule-systemd.ts` | **Linux** — gera o par `.service`/`.timer` (não arma — ver §Linux abaixo) |
| `scripts/edicao-agendada/arm-edicao-schedule-systemd.ts` | **Linux** — arma/desarma o timer e publica a atestação cross-machine (#7036) |
| `scripts/overnight/{run-scheduled-edicao.ts,run-scheduled-edicao.ps1,setup-edicao-schedule.ps1}` | **Shims** do caminho antigo (#14121): só chamam o arquivo de `scripts/edicao-agendada/`, para units e tasks já instalados seguirem funcionando sem regerar. Os shims de setup/arm do systemd e o `calc-next-edition-date` (antigo e novo) foram removidos na #16520. Código e docs novos citam o caminho novo |
| `scripts/lib/edicao-systemd-units.ts` | **Linux** — módulo puro que monta o conteúdo dos units systemd |
| `scripts/lib/resolve-claude-bin.ts` | Resolve o binário `claude` a partir de um contexto sem o PATH do shell interativo (#5549) — escape-hatch `CLAUDE_BIN` usado pelo wrapper Windows |
| `scripts/lib/next-edition-date.ts` | Lib TS — cálculo D+1 em `America/Sao_Paulo` (testável) |
| Testes | `test/next-edition-date.test.ts`, `test/edicao-systemd-units.test.ts`, `test/run-scheduled-edicao.test.ts` | Cobertura do cálculo de data, geração de units e guard de idempotência |

O par Windows original (`run-scheduled-edicao.ps1` + `setup-edicao-schedule.ps1`, que duplicava a lógica inteira em PowerShell) foi removido no #5115 (cutover final, 260812). **Restaurado no #5611 (17/08/2026)** com um desenho diferente: os `.ps1` atuais são wrappers finos que delegam 100% da lógica para `run-scheduled-edicao.ts` — a mesma fonte usada pelo Linux — em vez de duplicá-la.

---

## Setup — Windows (Task Scheduler) — VIA ATIVA (#5611)

`setup-edicao-schedule.ps1` registra a task diretamente (sem passo de geração
separado — ao contrário do par Linux, não há um "gerador" intermediário; o
`.ps1` de setup já registra a task real).

```powershell
# Registrar (ou atualizar) a task — rodar no clone PERMANENTE, nunca num
# worktree temporário (o path do runner fica embutido na Action da task):
powershell -NoProfile -ExecutionPolicy Bypass `
    -File .\scripts\edicao-agendada\setup-edicao-schedule.ps1

# Remover:
powershell -NoProfile -ExecutionPolicy Bypass `
    -File .\scripts\edicao-agendada\setup-edicao-schedule.ps1 -Unregister
```

### Verificar

```powershell
Get-ScheduledTask -TaskName 'Diaria-Edicao-Diaria' | Get-ScheduledTaskInfo
```

### Pré-requisito: `claude` no PATH da sessão do Task Scheduler

`run-scheduled-edicao.ps1` (o wrapper invocado pela task) resolve
`CLAUDE_BIN` via `Get-Command claude -All | Select-Object -First 1` e
injeta o path absoluto no ambiente antes de chamar `npx tsx
run-scheduled-edicao.ts` — necessário porque `resolveClaudeBin()`
(`scripts/lib/resolve-claude-bin.ts`, #5549) varre o PATH procurando o nome
literal `claude` sem extensão, e no Windows a extensão real do executável
varia por método de instalação — a varredura sem `CLAUDE_BIN` não resolve
sozinha por aqui. **Extensão confirmada ao vivo nesta máquina (fleet review
pré-merge do #5611, 260817): `claude.exe`**, instalado via instalador
standalone em `C:\Users\{usuário}\.local\bin\claude.exe` — `Get-Command
claude -All` retornou essa única entrada, sem `.cmd`/`.ps1` no PATH. Uma
instalação via `npm install -g` costuma produzir `claude.cmd` em vez disso;
o wrapper não assume nenhuma extensão fixa, só usa o que `Get-Command`
resolver de fato na sessão que roda, então os dois casos são cobertos sem
hardcode. Esta seção é a fonte única sobre a extensão real do executável —
o comentário em `run-scheduled-edicao.ps1` referencia este parágrafo em vez
de reafirmar o fato, para não divergir de novo. Se `claude` não estiver no
PATH da sessão do usuário que a task roda, o wrapper avisa e a falha
aparece com mensagem acionável em `data/overnight-schedule.log`.

### Credenciais (`.env`)

Diferente do Linux (`EnvironmentFile=-.env` explícito no unit systemd), no
Windows as credenciais (`CLARICE_API_KEY` etc.) vêm das variáveis de
ambiente **persistidas por usuário** (`[Environment]::SetEnvironmentVariable(...,
"User")`, ver `CLAUDE.md` §Setup passo 1) — o Task Scheduler, rodando no
contexto do mesmo usuário, já as herda automaticamente. Nenhum passo extra
de carregamento de `.env` é necessário nesta via.

### Guard de auth (#5608) — herdado automaticamente

O filtro `CLAUDE_CLI_STRIPPED_ENV_VARS` (remove `ANTHROPIC_API_KEY` e afins
do ambiente do processo filho antes de invocar `claude`, para a sessão
agendada nunca trocar o login claude.ai pela API paga) vive dentro de
`run-scheduled-edicao.ts` e vale para as duas vias sem duplicação — é
justamente por isso que o wrapper Windows delega para esse runner em vez de
reimplementar a lógica em PowerShell (o `.ps1` original, pré-#5115, não
tinha essa proteção porque antecede o #5608).

---

## Setup — Linux (systemd `--user`) — desabilitado (ver banner no topo)

Mesmo padrão de dois passos já usado pelo resto do repo (gerar → armar manualmente, ver `docs/overnight-watchdog-setup.md`): o gerador **só escreve arquivos em disco**, nunca chama `systemctl`.

```bash
# Gera o par .service/.timer em .systemd-units/ (com nvm use/fnm use do .nvmrc já ativado):
npx tsx scripts/edicao-agendada/setup-edicao-schedule-systemd.ts

# Armar (ação manual, imprimida pelo gerador acima):
mkdir -p ~/.config/systemd/user
cp .systemd-units/diaria-edicao-diaria.service .systemd-units/diaria-edicao-diaria.timer ~/.config/systemd/user/
systemctl --user daemon-reload
# Arma o timer E publica a atestação cross-machine (#7036) — não use
# `systemctl --user enable --now` direto: arma sem avisar o alarme de edição.
npx tsx scripts/edicao-agendada/arm-edicao-schedule-systemd.ts --arm
```

### Verificar

```bash
systemctl --user list-timers diaria-edicao-diaria.timer
journalctl --user -u diaria-edicao-diaria.service -n 50
```

### Remover

```bash
npx tsx scripts/edicao-agendada/arm-edicao-schedule-systemd.ts --disarm
rm ~/.config/systemd/user/diaria-edicao-diaria.service ~/.config/systemd/user/diaria-edicao-diaria.timer
systemctl --user daemon-reload
```

---

## Comportamento em execução

### Fluxo normal

1. O agendador dispara às 16:00 (dom-qui).
2. Runner calcula `AAMMDD = amanhã em BRT` via `scripts/lib/next-edition-date.ts`.
3. **Guard de idempotência**: se `data/editions/{AAMMDD}/` já existe, loga `SKIP` e encerra (exit 0) sem invocar `claude`.
4. Senão, roda `scripts/sync-code.ts` uma vez (fail-soft) e então invoca, **um por stage**:
   `claude --print --permission-mode acceptEdits --max-turns 120 --output-format json --no-session-persistence /diaria-{N}-{skill} {AAMMDD}`
   para cada entrada de `STAGE_PLAN` (1 pesquisa → 2 escrita → 3 imagens → 4 revisão). Stage cujo sentinela `_internal/.step-N-done.json` já existe é pulado sem spawnar; falha em um stage interrompe o laço e o log registra `stage=N`. **`--output-format json`, não `text` (#8560).** O objeto único que o CLI devolve carrega `total_cost_usd`/`usage`/`modelUsage` — usage REAL medido pelo próprio processo, que `scripts/lib/edition-stage-runner.ts` grava em `stage-status.json` (`session_filter: "cli_json"`) logo após cada stage terminar. Existe porque `--no-session-persistence` garante que NENHUM transcript local é escrito, então `capture-stage-usage.ts` (que lê `~/.claude/projects/`) nunca teria dado a capturar aqui, com ou sem `--session-id` explícito — ver `scripts/lib/cli-usage-json.ts`.
5. Cada stage roda em sua própria sessão, com `--no-gates` (#5738). A flag é **requisito de correção, não conveniência**: `/diaria-edicao` setava `auto_approve = true` internamente para os Stages 1-3 (pre-gate mode, #1523), e ao invocar as skills isoladamente esse auto-approve desaparece — `orchestrator-stage-0-preflight` recebe `auto_approve` com default `false`. Sem a flag, cada stage apresentaria seu gate a ninguém em modo `--print`, queimando os 120 turnos sem escrever sentinela.
6. No Stage 4 (Revisão), executa o pré-render completo (HTML + imagens + upload Worker + close-poll) + resumo consolidado, e escreve `.step-4-done.json` (#1694). **O Stage 5 não é invocado**, então nada de `build-publish-consent.ts` roda nesta execução — `_internal/05-publish-consent.json` nem chega a existir. (Antes do #5738 o runner passava por `/diaria-edicao` inteiro com `--skip newsletter,linkedin,facebook`, e o Stage 5 rodava gravando todos os canais como `pending_manual`; ver a seção "Por que `--skip`..." abaixo, marcada como histórica.)
7. A run termina após o Stage 4 (Revisão) — não porque "termina naturalmente", mas porque `STAGE_PLAN` acaba ali. O Stage 5 (Publicação) requer input do editor.
8. Logs gravados em `data/run-log.jsonl` e `data/overnight-schedule.log`.
9. Editor revisa os outputs (Stage 1-4 + pré-render) e dispara `/diaria-5-publicacao {AAMMDD}` quando pronto.

### Por que `--skip` em vez de deixar o pre-gate expirar? (histórico — superado pelo #5738)

**Desde #5738 esta seção descreve o mecanismo ANTIGO.** O runner não invoca mais `/diaria-edicao`, e portanto não passa mais `--skip`: os Stages 5 e 6 não estão em `STAGE_PLAN` e nunca chegam a ser invocados. A garantia deixou de depender de uma flag ser respeitada pipeline adentro. **Também histórico, desde #6171:** mesmo invocando `/diaria-edicao` à mão, o `--skip` já não é mais encaminhado pipeline adentro em nenhum caso — a sessão termina no fim do Stage 4 (ver "Fronteira de contexto pós-gate 4" no `SKILL.md`), e quem quiser pular canais passa `--skip` direto pro `/diaria-5-publicacao` numa sessão nova.

`--skip newsletter,linkedin,facebook` era o mecanismo correto no runner antigo. Sem ele, o Stage 5 (Publicação) chegava ao gate interativo e, como não havia resposta em modo headless, o default do invariante #1326 era **tudo automático** — disparando os 3 canais sem supervisão. Com `--skip`, o consent era gravado deterministicamente como `pending_manual` em todos os canais, e a run terminava limpa.

### Por que `--max-turns 120`?

**Desde #5738 o teto é POR STAGE, não para a edição inteira** — e isso corrige um problema real, não é só consequência do refactor.

A justificativa original desta seção dizia que "o pipeline completo usa 50–90 turnos". A telemetria do #5413 mostrou que isso está errado por uma ordem de grandeza: a edição 260814 teve **1.433 turnos**, dos quais **587 só no Stage 4**. Um teto de 120 para a edição inteira era, na prática, um truncamento silencioso do pipeline agendado — a run batia no limite e parava, sem que nada denunciasse a causa.

Por stage, `120` volta a ser o safety net que a seção original descrevia.

Nota: o auto-reporter ao final do Stage 5 pode apresentar gate humano (issues GitHub). Em headless ele não recebe resposta e a run expira pelo `--max-turns`; isso é benigno — tudo que importa (consent, pré-render) já foi gravado antes do auto-reporter.

---

## Logs

### `data/run-log.jsonl`

Log estruturado da pipeline (compartilhado com todas as runs manuais). Entradas do scheduler têm `"agent": "scheduled-edicao"`. Visualizar via:

```
/diaria-log
```

### `data/overnight-schedule.log`

Log simples linha-por-linha desta feature, compartilhado entre o runner Windows e o Linux. Formato:

```
2026-04-26T14:00:01-03:00 | START edition=260427 pid=12345
2026-04-26T14:00:02-03:00 | SKIP  edition=260427 reason=already-started end=2026-04-26T14:00:02-03:00
2026-04-26T16:32:11-03:00 | OK    edition=260427 exit=0 end=2026-04-26T16:32:11-03:00
```

---

## Troubleshooting

### `claude` não encontrado no PATH da task

O agendador pode usar um PATH diferente do terminal interativo. Solução:

- **Windows**: `run-scheduled-edicao.ps1` já resolve isso sozinho — ver §"Pré-requisito: `claude` no PATH da sessão do Task Scheduler" acima pro mecanismo e a extensão real do executável confirmada ao vivo. Se mesmo assim falhar, é porque `claude` não está no PATH da sessão do usuário que a task Task Scheduler roda — confirme `(Get-Command claude -All).Source` **nessa mesma sessão** (não só no terminal interativo onde você testa) e adicione ao PATH do usuário se ausente.
- **Linux**: `ExecStart=` roda com o `PATH` do systemd `--user` (normalmente herdado do login shell via `systemctl --user import-environment`, ou definido no unit). Se `claude` não for encontrado, adicionar `Environment=PATH=...` ao `.service` ou garantir que o PATH do usuário já inclui o diretório de instalação do Claude Code no momento do `systemctl --user daemon-reload`.

### MCPs indisponíveis em sessão headless

Os MCPs `claude.ai` (beehiiv, gmail) são carregados via `.mcp.json` + keychain OAuth. Em sessão headless, eles ficam disponíveis se o usuário estiver autenticado no Claude Code.

Se MCPs estiverem indisponíveis:
- **Stage 0 (beehiiv + gmail):** falha — orquestrador faz halt fail-fast (#738), exibe banner de erro, run encerra.
- **Stage 2 (clarice MCP):** falha — halt fail-fast.
- **Stages 1, 3:** não dependem de MCP, continuam normalmente.

O erro aparece em `data/run-log.jsonl` com `level: "error"` e na última linha de `data/overnight-schedule.log` com `FAIL`.

Para corrigir: reabrir Claude Code interativamente e autenticar os MCPs antes da próxima run agendada.

### Verificar autenticação do Claude

```
claude auth status
```

### Run travada / não completou

Verificar o `--max-turns` atual vs. complexidade da pipeline. Se logs mostram que o Stage 3 não foi iniciado em 2h, aumentar `--max-turns` no runner.

### `ExecStart=` do unit systemd embute o Node errado

Mesmo achado ao vivo do watchdog (#4857, incidente #4823): até o #13151, `buildEdicaoSystemdUnitFiles` embutia `process.execPath` — o Node que **rodou o gerador** — no `ExecStart=`, e por `ssh` não-interativo isso dava `/usr/bin/node`. Desde o #13151, `setup-edicao-schedule-systemd.ts` (e o `setup-watchdog-schedule-systemd.ts`) resolve o node como o `setup-systemd-timers.ts` (#13136): `--node-bin`/`DIARIA_SYSTEMD_NODE_BIN` → instalação do nvm que casa com o `.nvmrc` → node do processo, só se ele casar. Sem node que case, ou abaixo do piso, o gerador recusa (exit 1) em vez de só avisar.

---

## Fuso horário

O horário de disparo é sempre pensado em BRT: `OnCalendar=` inclui
`America/Sao_Paulo` explicitamente (`scripts/lib/edicao-systemd-units.ts`) —
independe do fuso do sistema (`300` roda em `Etc/UTC`).

O cálculo de D+1 usa explicitamente `America/Sao_Paulo` via `Intl.DateTimeFormat` em ambas as plataformas (independente do fuso da máquina).

---

## Dias cobertos

| Dia da semana (disparo, 16:00 BRT) | Edição gerada (D+1) |
|---|---|
| Domingo | Segunda-feira |
| Segunda | Terça-feira |
| Terça | Quarta-feira |
| Quarta | Quinta-feira |
| Quinta | Sexta-feira |

Sexta, sábado e domingo **não** têm disparo automático (sem edições nesses dias).

---

## Alarme de staleness (`Diaria-Edicao-Diaria-Staleness-Alarm`, #5563) — PAUSADO

O alarme de staleness (task separada, diária 18:20 BRT, ver `docs/scheduled-tasks-registry.md`) lê `data/overnight-schedule.log` — arquivo dentro de `data/`, sincronizado por Google Drive entre as máquinas do projeto, então em princípio funcionaria igual não importa qual máquina gravou a última entrada. Mas ele **não checa se algum timer está de fato armado**, só se o log tem uma entrada pra edição de amanhã — com o timer Linux desabilitado (banner no topo) e a task Windows ainda sem confirmação de arme real (§Setup — Windows), o alarme dispararia `alarm-never-fired` todo dia sobre um estado hoje intencional (nenhuma via disparando ainda).

Por isso ele foi desabilitado junto com o timer Linux, na mesma sessão de 17/08/2026. **A redação anterior desta seção dizia que ele ficava "pausado até o editor confirmar que a task Windows está registrada e habilitada" — isso deixou de valer em 19/08/2026**: o editor informou que cancelou o agendamento da edição diária **de propósito**, e a edição passou a ser rodada à mão. Não há confirmação pendente e não há arme a esperar; o alarme segue desarmado porque **não há o que vigiar**. Reativá-lo só faz sentido se o agendamento voltar, o que é decisão nova do editor e não tarefa em aberto. Se voltar, reativar é só `systemctl --user enable --now diaria-edicao-diaria-staleness-alarm.timer` em `300` — o alarme em si não precisa de nenhuma mudança de código para funcionar cross-platform (ele já lê o log compartilhado, não distingue qual runner gravou a linha).
