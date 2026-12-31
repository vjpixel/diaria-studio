---
name: diaria-1-pesquisa
description: Roda apenas a Etapa 1 (pesquisa + verify + dedup + categorize + score). Útil para retry isolado. Uso — `/diaria-1-pesquisa AAMMDD`.
---

# /diaria-1-pesquisa

Executa só a Etapa 1 da pipeline.

## Argumentos

- `$1` = data da edição (`AAMMDD`, ex: `260423`). **Se não passar, assumir D+1 e seguir, sem perguntar** (#5321, #15203; a regra "Edição é sempre D+1" do `CLAUDE.md`): rodar `npx tsx scripts/edition-date.ts --banner`, imprimir o banner que ele devolve (`Data não informada — assumindo {AAMMDD} (D+1). Passe AAMMDD explicitamente para outra edição.`) e usar esse `{AAMMDD}`. A data sai do script (America/Sao_Paulo), nunca de `today()` nem da data do contexto, que é UTC: entre 21h e 00h BRT ela dá D+2 (#15128).
- `--window N` / `--window-days N` (opcional, #1751) = janela em dias (inteiro ≥ 1). Presente → usa N direto, sem perguntar. Ausente → default 4 dias silenciosamente, sem gate.
- `--no-gates` (opcional, #5738) = auto-aprova o gate deste stage. Existe para o runner AGENDADO (`scripts/edicao-agendada/run-scheduled-edicao.ts`), que desde o #5738 invoca uma skill `/diaria-N-*` por sessão em modo `--print`: sem esta flag o gate seria apresentado e ninguém responderia, queimando os turnos da sessão sem escrever sentinela. Equivale ao `auto_approve = true` que `/diaria-edicao` já setava internamente para os Stages 1-3 (pre-gate mode, #1523). **Nunca alcança publicação** — Stages 5/6 não estão em `STAGE_PLAN` e o runner nunca os invoca. **Controla só `auto_approve`, não `pre_gate`** (ver flag seguinte, #6719) — as duas perguntas são distintas: "este stage pode auto-aprovar o PRÓPRIO gate?" (`--no-gates`) vs "o editor está presente supervisionando a sessão-mãe?" (`--session-supervised`).
- `--session-supervised` (opcional, #6719) = seta `pre_gate = true` para o playbook, **independente de `--no-gates` também estar presente**. Existe para `/diaria-edicao` (via `scripts/lib/edition-stage-runner.ts` / `run-edition-stages.ts`), que desde o #5744 spawna este Stage 1 num processo `claude` próprio e SEMPRE passa `--no-gates` a ele (é o que permite o subprocesso terminar sem editor para responder ao gate interno) — mesmo quando a invocação original de `/diaria-edicao` tinha o editor presente e sem `--no-gates`. Sem esta flag, `pre_gate` fica sempre `false`/undefined nesse caminho, e `orchestrator-stage-0-preflight.md` § 0-replies (rascunhos do concurso "ache o erro") nunca roda — nem quando o editor está de fato supervisionando. Runner agendado e uso manual standalone nunca passam esta flag (não há editor presente); `pre_gate` continua `false`/undefined nesses casos, comportamento inalterado.

## Passo 1 — Confirmar janela de publicação aceita (sempre, antes do orchestrator)

**Este é o primeiro output visível ao usuário.** Execute **neste loop principal** (não delegue ao orchestrator — subagentes não conseguem pausar pra input).

Converter `$1` (AAMMDD) para ISO date interno:
```bash
npx tsx scripts/date-calc.ts --iso $1
```
Armazenar como `$ISO`. Usar `$ISO` em todo Date math abaixo.

1. **Janela = 4 dias corridos terminando hoje UTC** (#315, #576).
   O endpoint superior é a data de execução (hoje UTC), independente de `$ISO`. Garante cobertura de conteúdo publicado no mesmo dia em que rodamos retroativamente.
   ```bash
   npx tsx scripts/date-calc.ts --today
   ```
   Armazenar como `WINDOW_END` (ex: `2026-05-05` quando rodamos em 2026-05-05, independente da edition_iso).
   `window_days = 4` (fixo, sem depender do dia da semana).
   ```bash
   npx tsx scripts/date-calc.ts --base-date $WINDOW_END --minus-days 3
   ```
   Armazenar como `window_start` (ex: `2026-04-25`).
2. **Resolução de `window_days` (#1751 — sem gate obrigatório):**
   - Arg `--window N` / `--window-days N` válido (inteiro ≥ 1) → `window_days = N`, recalcular `window_start` (`WINDOW_END − (N−1)`), seguir **sem perguntar**.
   - Sem arg → assumir **default 4 dias silenciosamente**, sem gate.
   - Só perguntar (fallback) quando `--window` veio inválido:

   ```
   Janela de publicacao aceita: {window_start} -> {WINDOW_END} (4 dias)
   --window invalido. Digite ok para o default (4) ou um numero de dias:
   ```

   Interpretar: Enter / "ok" / "sim" → default 4; número N ≥ 1 → `window_days = N`, recalcular; outra coisa → repetir.

## Passo 1b — Defensive cleanup de tasks órfãs (#904)

Antes de criar qualquer task nova, varrer `TaskList()` e marcar como `completed` qualquer task `in_progress` de invocações anteriores (`Stage 0*`, `Stage 1*`, `Stage 2*`, etc.). Cobre o caso de skill anterior ter sido interrompida sem fechar suas tasks. **No-op se TaskList/TaskUpdate não estiver disponível** (modo CLI puro fora do harness Claude Code) — a invariante `Task tracking — UI hygiene` em `orchestrator.md` cobre o detalhe.

## Passo 2 — Pré-requisitos e execução do playbook

1. Verificar pré-requisitos: `context/sources.md` e `context/audience-profile.md` (ambos não-placeholder). `past-editions.md` é regenerado automaticamente — não precisa estar atualizado.
2. **Executar o playbook diretamente no top-level (#207).** Você (top-level Claude Code) lê `.claude/agents/orchestrator.md` e executa em sequência **§ 0 Setup** (que inclui refresh de `past-editions.md` via `scripts/refresh-past-editions.ts` e inbox drain via `scripts/inbox-drain.ts`) + **§ 1 Stage 1 — Research**. **Não delegue a um subagente `orchestrator` via `Agent`** — o runtime bloqueia recursão de Agent dentro de subagentes (issue #207). O top-level tem `Agent` disponível e pode dispatchar `source-researcher`, `discovery-searcher`, `eia-composer`, `research-reviewer`, `scorer` em paralelo conforme o playbook prescreve.

   **Só os playbooks principais por padrão (#14030):** `orchestrator-stage-0-preflight.md` e `orchestrator-stage-1-research.md` trazem o caminho dos runners (`stage-0-run.ts`, `stage-1-run.ts`) e os passos fora deles. `orchestrator-stage-0-fallback.md`, `orchestrator-stage-1-fallback.md` e `orchestrator-stage-0-replies.md` só são lidos no ponto em que o playbook principal manda (runner falhando fora dos codes previstos, seção citada, §0-replies com `pre_gate`).

   **Gerador de imagem (#17289):** se o `notes[]` da fase `continue` do `stage-0-run.ts` trouxer um `AVISO (#17260)`, mostrar o texto ao editor na hora e seguir (só aviso, nunca pergunta).

   Variáveis pra alimentar o playbook:
   - `edition_date = $1` (AAMMDD)
   - `edition_iso = 20${AAMMDD.slice(0,2)}-${AAMMDD.slice(2,4)}-${AAMMDD.slice(4,6)}`
   - `window_days = {valor confirmado no Passo 1}`
   - `stop_after_stage = 1` (parar após o gate do Stage 1)
   - `auto_approve = true` **se e somente se `--no-gates` foi passado** (#5738); ausente a flag, `false` — que é o default de `orchestrator-stage-0-preflight` e mantém o gate do Stage 1 exatamente como sempre foi em invocação manual. É esta linha que faz a flag valer alguma coisa: sem ela, `--no-gates` seria aceito e ignorado.
   - `pre_gate = true` **se e somente se `--session-supervised` foi passado** (#6719) — independente do valor de `--no-gates`/`auto_approve` acima. Ausente a flag, `pre_gate` fica `undefined` (skip de § 0-replies, comportamento pré-existente). É esta linha que faz § 0-replies (`orchestrator-stage-0-replies.md`, #14030) rodar quando `/diaria-edicao` spawna este Stage 1 com o editor presente na sessão-mãe.

   O playbook executa: refresh de `past-editions.md` → inbox drain → paralelismo (source-researcher × N + discovery-searcher × M + eia-composer background) → `scripts/verify-accessibility.ts` → `scripts/enrich-inbox-articles.ts` → `scripts/dedup.ts` → `scripts/categorize.ts` → `scripts/topic-cluster.ts` → `scripts/filter-date-window.ts` → `research-reviewer` → `scorer` → `scripts/render-categorized-md.ts` → drive push → **pre-gate validator** → GATE.

## Passo 3 — Pre-gate validator (#581)

Antes de apresentar o gate humano, rodar. **#3530:** `{EDITION_DIR}` já foi resolvido no § 0 Setup (via `find-current-edition.ts --resolve`, mesma sessão) — reusar aqui, nunca montar `data/editions/$1/` à mão (a edição pode estar em layout flat legado OU nested):

```bash
npx tsx scripts/validate-stage-1-output.ts \
  --edition $1 \
  --edition-dir {EDITION_DIR}/
```

Semântica completa (exit codes, output JSON, falha do próprio validator) em **[`docs/validate-stage-1-output-semantics.md`](../../../docs/validate-stage-1-output-semantics.md)** — single source of truth (#832).

## Output

`{EDITION_DIR}/_internal/01-categorized.json` + `01-categorized.md` — apresentar ao usuário para aprovação. Após aprovação, salvar em `_internal/01-approved.json`.

## Passo 4 — Escrever sentinel de conclusão (#6827) — OBRIGATÓRIO antes de retornar

**Este passo é o que faz o Stage 1 sair limpo em modo headless.** O runner
(`scripts/lib/edition-stage-runner.ts`) decide retomar/skipir o Stage 2+ pelo
arquivo `_internal/.step-1-done.json` — se ele não estiver lá, a próxima etapa
re-executa o Stage 1 inteiro, ou pior, o orchestrator parte pra frente com a
edição sem sentinel e o checkpoint nunca é escrito (#6827, edição 260831:
sessão `--print` completou todo o trabalho com outputs válidos e saiu sem
gravar o sentinel, causando falha silenciosa de detecção de conclusão).

Semântica completa em `scripts/pipeline-sentinel.ts` (exit codes, `--bypass-reason`,
regras de `check-invariants --stage 1` rodadas automaticamente pelo próprio
`write`). **#3530:** `{EDITION_DIR}` já foi resolvido no Passo 1/§ 0 Setup —
reusar aqui, nunca montar `data/editions/$1/` à mão.

```bash
npx tsx scripts/pipeline-sentinel.ts write \
  --edition $1 \
  --step 1 \
  --outputs "01-categorized.md,_internal/01-approved.json"
```

- **É o ÚLTIMO passo deste stage.** Não é "depois do gate" no sentido de "quando
  der tempo" — é a saída. Em `--no-gates` (runner agendado, `--print`) o gate é
  auto-aprovado por `apply-gate-edits.ts --auto` e esta chamada vem em seguida,
  incondicionalmente. Em sessão com o editor, vem imediatamente após a aprovação
  do gate (ou após o editor confirmar "editar + re-aprovar").
- **`dedup-judge` antes do sentinel (#18004, só `--auto`).** Se o `post-gate` do
  `stage-1-run.ts` devolveu `pendingAgentDispatch` do `dedup-judge`, rodar o
  agente, esperar a conclusão dele e só então rodar o `--phase post-judge`,
  antes do `write` (playbook, "§1y repeat-judge"); é o
  `post-judge` que grava o sentinel. Com pares sem julgamento o `write --step 1`
  recusa, também com `--bypass-reason`.
- **Falha do `write` é fail-soft, não desculpa para pular.** Se retorna exit != 0
  (inviável de write, violação de invariant `severity: error` sem
  `--bypass-reason`), logar `warn: sentinel_write_failed` via `log-event.ts` e
  **retentar a chamada com `--bypass-reason "..."`** descrevendo o falso-positivo
  conhecido — nunca deixar o stage sem sentinel por falha transitória.
- **Não confundir com o marker `inject-inbox-urls`.** `pipeline-sentinel.ts
  assert-marker --name inject-inbox-urls` é uma checagem separada (prova que o
  inbox drain rodou, #594) e continua valendo no Passo 2 do playbook; este
  passo é o sentinel de CONCLUSÃO do stage, `.step-1-done.json`.

## Passo 5 — Fechar task tracking pós-gate (#904)

**Imediatamente após gate aprovado** (quando o sentinel `pipeline-sentinel.ts write --step 1` for executado em 1y do orchestrator), marcar todas as tasks `Stage 1*` (incluindo `Stage 1x — GATE HUMANO`) como `completed` via `TaskUpdate`. Sem isso, o timer da task de gate continua rodando indefinidamente na UI mesmo com Stage 2 já dispatchado.

**No-op se TaskUpdate não estiver disponível** (CLI puro). A invariante completa está em `.claude/agents/orchestrator.md` § "Task tracking — UI hygiene".
