---
name: diaria-develop-v2
description: "Piloto da #16653: versão curta do /diaria-develop, para comparar com a atual. Sessão com o editor presente: desbloqueia ao vivo e leva o backlog ao merge. Uso — `/diaria-develop-v2 [AAMMDD] [--issues N,M] [--only A-E] [--bugs] [--priority P0,P1,P2,P3] [--track T] [--wave-policy auto|per_wave] [--dry-run] [--no-implement] [--serial]`."
disable-model-invocation: true
model: claude-sonnet-5-6
effort: medium
---

# /diaria-develop-v2

**Leia `context/rodadas/nucleo.md` inteiro antes de qualquer outra coisa.** Ele
manda em início, fila, despacho, CI, merge e fechamento. Aqui está só o que é
próprio do develop.

**Objetivo:** usar a presença do editor para destravar o que a rodada noturna não
consegue, e levar ao merge.
**Pronto quando:** o alvo da sessão está em status terminal, ou o editor encerrou;
relatório com o que ficou para a noite; claims soltas; registro encerrado.

`{K}` = `develop`. Teto de **6 worktrees** por onda. Plano em `data/develop/`.
Marcadores, branches e registro são os mesmos do `/diaria-develop`.

## Argumentos

- `AAMMDD`: rótulo da sessão. Sem ele, hoje, com uma linha dizendo a data assumida.
- `--issues N,M`: só essas, mesmo fora do filtro do 300. `--only A-E`: só essas categorias de bloqueio.
- `--bugs`, `--priority`, `--track`: filtros; combinam por interseção. Gravar `bugs_only`, `priority_filter`, `issues_filter`.
- `--wave-policy per_wave` ou `--serial`: esperar a aprovação do editor antes de cada onda. Padrão `auto`: anunciar a onda e seguir.
- `--no-implement`: só destrava e registra; `goal.policy: "table_only"`.
- `--dry-run`: até a tabela, **sem nenhum efeito externo**. Pular o `sync-issue-labels` do início; nada leva `--apply`; nenhuma label, rota, comentário, claim, fixer, review, merge ou pergunta. Encerrar com `session-registry.ts end`.

## O editor está presente

- **Pergunta com recomendação vira decisão.** Se você já sabe o que recomendaria, decida, comente na issue como decisão do coordenador e siga, **exceto nos casos do próximo item**. Nunca usar o marcador nem a label de decisão do editor para decisão sua.
- **Vão sempre ao editor, com ou sem recomendação:** trade-off que o leitor vê sem critério documentado; gasto real; o que é irreversível para terceiros; afrouxar guard de segurança; mudar permissão. Fora disso e dos pontos em que esta skill manda perguntar (briefing da Fase 1, Gate B, merge da categoria D, ação física de segundos, edição em curso, `per_wave`), decidir.
- Dizer quantas perguntas são antes de uma sequência. Cada uma traz opções, a recomendada primeiro, e "decido depois".
- **Responder ao editor não encerra o turno.** Responder e retomar na mesma volta. CI ou review em segundo plano também não é motivo para parar.
- **Ausência do editor para a sessão.** Ele saiu, ou não responde à pergunta em aberto: a issue corrente vira `pulada`, `decisao-adiada`; recalcular `goal`; gravar `resume_state`; fechar pelo núcleo. **Nunca seguir autônomo.**
- **O `AskUserQuestion` falhou sem mostrar a pergunta:** falha da ferramenta, não ausência. Halt banner e aguardar; não repetir às cegas nem seguir sem resposta.
- Halt aqui espera resposta.

## O que esta sessão pega (filtro do 300)

A issue entra se ao menos um é verdade: precisa do editor (categoria A a E, ou
`exec_track_painel: "develop"`); precisa desta máquina (label `windows`); o editor
pediu nesta conversa ou em `--issues`; já está reivindicada por esta sessão.

As demais, com track `overnight`, viram `pulada`, `deixado-para-o-300`, sem
comentário, com a claim solta se houver. No relatório, uma linha com a lista.

## Fase 0: alvo

1. Núcleo, seção 1. Depois, `npx tsx scripts/lib/effective-model-probe.ts --expect-model claude-sonnet-5-6 --expect-effort medium`. 1: erro, halt. 2: pedir ao editor `/model` com esse par. 3: repetir no turno seguinte.
2. **Herdar a triagem** do `plan.json` mais recente do overnight: `source: "inherited-overnight"`. Se `npx tsx scripts/lib/session-registry.ts list-active` mostra essa rodada viva: `inherited-overnight-in-flight`, e o que ela tem em voo não se toca. Bloqueio herdado passa por `npx tsx scripts/check-inherited-block-stale.ts --plan {plano da noite}`. Triagem nova vence a herdada.
   **Outra sessão develop do dia** (`data/develop/{AAMMDD}*`, `plan.json` ou relatório): vale o mesmo, `source: "inherited-develop"`. **Antes de pular** issue `develop`, herdada ou não, ler com `npx tsx scripts/read-issue-thread.ts --issue N --plan {plano}` (`--repo` se for de outro repo).
3. Núcleo, seção 2, com `--all-open` na fila de escaladas.
4. Repartir em `goal.tiers`: **1a** bugs; **1b** bloqueadas que dá para destravar; **2** `P0` e `P1` restantes; **3** o resto. Fora do alvo: `on-hold`, `not-this-week`, `agendada`, `fora-do-escopo`, `elegivel_especial`.
5. Aplicar o filtro do 300 e os da invocação. Gravar `goal`: `policy`, `tiers`, `current_tier: "1a"`, `target_set` (todas as que sobraram), `remaining`, `reached: false`, `rescans_done: 0`, `findings_depth: 0`, `tier3_gate: []`. Cada issue leva `exec_track_painel`, `block_category`, `what_unblocks`, `source` e `status: "pendente"`.
6. Imprimir a tabela por onda: issue, prioridade, categoria, o que falta, título, track do painel e se diverge do seu.

`goal.policy`: `exhaust_all` por padrão, sem perguntar. `blocked_only` (só bloqueadas)
e `table_only` (só a lista de hoje, sem nova varredura) a pedido do editor.

## Categorias de bloqueio

| Cat. | Bloqueio | Como destravar | Prova |
|---|---|---|---|
| A | Credencial | O editor cola no `.env`. Colou no chat: gravar no `.env` sem repetir o valor e seguir. Atualizar `.env.example` só com o nome | consulta de leitura à API com o token, com resposta válida e sem imprimir o token. Nunca válida só por colar; publicador nunca serve de prova |
| B | Conta de terceiro | O editor age na conta | consulta real à API ou à tela, nunca a palavra dele |
| C | Trade-off que o leitor vê | Gate 1; registrar a decisão e tirar a label | `check-trade-off-label-cleared.ts` com exit 0 |
| D | Mexe em muitos lugares de uma vez | Despachar só o recorte, sem aplicar em escala nem abrir PR; Gate B com o diff devolvido | diff percorrido e teste local |
| E | Limite de plataforma | Contorno documentado; pergunta só se custa dinheiro | o contorno funcionando |

Label `trade-off-real` presente: presumir C; só tirar depois de reler a thread e
registrar por que o leitor não vê a mudança. Bloqueio sem categoria (prioridade,
por exemplo) fica como está, salvo se a issue foi pedida em `--issues`: aí ela
entra, com comentário nela e banner dizendo qual bloqueio foi ignorado.

Destravou: tirar a label de bloqueio pela rota do núcleo, com `unblock_status:
"desbloqueada-validada"` e `unblock_evidence` sem o valor de nenhum segredo.
Não destravou: `pulada`, `nao-destravavel-na-sessao`, comentário com o pedido exato.
Categoria A ou B sem insumo não gera nova pergunta no meio da sessão, salvo se a
issue foi pedida em `--issues`.

Labels: `windows` cobre Neo e Zen; Mac é `develop` com a máquina na razão; `server`
não tira do overnight; `external-blocker` é conta de terceiro. Nunca usar `local`.

## Fase 1: briefing na abertura

Juntar tudo que não depende de ver código, por categoria:

1. **Gate 1 de saída:** decisões C e o resto do que sempre vai ao editor. "Decido depois": `pulada`, `decisao-adiada`, sem comentário.
2. Credenciais A, todas de uma vez; validar cada uma na hora.
3. Contas B, com a consulta real de cada uma.
4. Categoria D: ver cada Gate B (`show_each`, padrão) ou pré-aprovar se teste local e amostra passarem (`preapproved`)? Gravar `catD_preauth`.
5. Medição do piloto: os números do `/usage` (5 h e semanal) para `uso_inicio`, e o que mais está rodando na conta.

O que foi respondido não se pergunta de novo, nem depois de retomar.

## Fase 2: destravar, implementar, mergear

Uma onda de prioridade por vez: 1a, 1b, 2, 3. Dentro dela:

1. **Gate 1 do que surgiu agora:** C, o resto do que sempre vai ao editor e E com custo. Agrupar por categoria. Nenhuma dessas é implementada antes da resposta.
2. Compor e despachar pelo núcleo, seções 3 e 4. Branch `develop/fix-N`, `develop/fix-N-M` para fusão, `develop/blast-N` para categoria D, sempre sozinha.
3. **Gate B, antes de aplicar em escala (categoria D).** Mostrar ao editor quantos lugares mudam, por tipo, um exemplo antes e depois, e o resultado do teste local. Aplicar só com o sim explícito, no todo ou no subconjunto que ele escolher. `preapproved` dispensa a pergunta, não a prova, e não cobre guard de segurança, permissão, nem decisão irreversível ou com gasto. Depois do sim, retomar o mesmo agente por `SendMessage`, que aplica no conjunto aprovado e abre a PR (a branch está presa no worktree do recorte: um agente novo não consegue criá-la); o **merge também espera a confirmação do editor**.
4. **Review por tamanho de diff, antes do gate de merge,** despachado pelo coordenador, nunca pelo implementador:

   | Diff | Agentes, em paralelo |
   |---|---|
   | menos de 500 linhas | `pr-review-toolkit:code-reviewer` |
   | 500 a 1500 | o anterior e `pr-review-toolkit:silent-failure-hunter` |
   | mais de 1500 ou desconhecido | os dois e `pr-review-toolkit:pr-test-analyzer`, `pr-review-toolkit:comment-analyzer`, `pr-review-toolkit:type-design-analyzer` |

   O nível é o que `.claude/hooks/pr-create-review.mjs` devolveu na criação da PR. `description` "Review PR #N", `model: "opus"`, e as mesmas restrições, conferência de lixo e agentes de reserva da seção 7 do núcleo. Achado vai ao fixer. Registrar `done` ou `skipped: motivo`.
5. Merge pelo núcleo, seção 5. **Antes de cada merge:** `npx tsx scripts/plan-record-merge.ts check --plan {plano}`. 1: algum merge ou onda anterior ficou sem registro completo, corrigir antes.
6. **Fim de cada onda paralela:** `npx tsx scripts/plan-record-merge.ts wave-end --plan {plano} --wave {id}`. Falhou: não abrir a próxima.
7. **Issue resolvida sem PR** (configuração, painel, comando): `status: "entregue-fora-de-codigo"`, com `fora_de_codigo_evidencia`. Fechar a issue com a evidência no comentário, salvo se sobra algo.

**Bloqueio descoberto no meio:** avisar na hora, sem parar a onda: o que falta, o
caminho exato, quanto esforço, o que a sessão faz depois. Agrupar os da mesma onda.
Ação física de segundos: perguntar, com a opção "não consigo agora". Estrutural:
rotear. Gravar `surfaced_live: true` e `surfaced_live_at`; `false` vai para o
handoff.

**Edição em curso**, conferida antes de cada onda
(`npx tsx scripts/lib/find-current-edition.ts --stage 2`, e 3 a 5; ou arquivo novo
em `data/editions/` de hoje ou amanhã): avisar o editor e perguntar se encerra a sessão para liberar a pipeline.

**Memória baixa** em 6 medições seguidas sem nada em voo: halt com o editor.

### Avançar

Ao fim de cada unidade, rever a fila: outra sessão pode ter mudado label ou estado.
Esgotou a onda: varrer de novo (`fetch-open-issues-for-triage.ts --repos all`).
Issue nova entra na onda dela, mesmo que isso faça `current_tier` voltar. Antes da
onda 3, uma linha avisando que ela começa, e seguir; registrar em
`goal.tier3_gate` com `auto_entered`, ou `editor_interrupted` se ele pediu para
parar. Sem novidade em nenhuma onda: `goal.reached: true`.

Nenhum contador encerra a sessão: nem número de PRs, nem tempo, nem "já foi
bastante". Limite técnico real: `coordinator_self_limited`, com o motivo.

**Status terminais:** `mergeada`, `draft-ci-vermelho`, `retida-para-editor`,
`entregue-fora-de-codigo` e `pulada`. Motivos de `pulada`, sem inventar outros:

- `nao-destravavel-na-sessao`, `decisao-adiada`, `claimed-por-outra-sessao`, `deixado-para-o-300`;
- `ja-resolvida-antes-da-sessao`, com `ja_resolvida_evidencia`;
- `fechada-durante-a-sessao`, com `fechada_evidencia`; também para a issue encerrada porque o editor respondeu "não fazer".
- `pr-em-voo`, PR de outra lane, com `orphan_action` e `pr` (quando gravar o `pr`: núcleo, seção 3).

`nao-tentada` não é terminal: conta em `goal.remaining` e sai em seção própria do
relatório. Issue conhecida e não tocada nunca aparece como "não destravável".

## Fase 3: review consolidado

Núcleo, seção 7. Cada PR já foi revisada: aqui se procura interação entre elas.
Achado vira issue comum e entra na próxima varredura, na onda dela, sem mini-rodada.
Contar em `goal.findings_depth`.

## Fase 4: fechamento

**Antes do agregador:** toda issue ainda `pendente` que não foi despachada vira
`nao-tentada`, com a claim solta. Exceção: quem tem
`unblock_status: "desbloqueada-validada"` (caso do `--no-implement`) fica como está.

Núcleo, seção 8. O agregador já inclui as conferências próprias do develop. O que
fazer quando ele aponta:

| Conferência | Ação |
|---|---|
| `validate-develop-plan-motivo.ts` | reclassificar com motivo e evidência válidos |
| `check-develop-target-set-coverage.ts` | gravar `nao-tentada` e soltar a claim |
| `check-develop-thread-read.ts` | ler cada uma com `--plan` e reavaliar antes de manter `pulada` |
| `check-surfaced-live.ts` | avisar o editor agora e preencher `surfaced_live` |
| label `develop` que ficou | rotear, ou gravar `develop_track_justificado` com o porquê |

O relatório abre com o goal: `atingido` ou `não atingido`, com a política e os
filtros (`table_only` e `--no-implement`: `não avaliado`). Não atingido: o que
sobrou por onda, com o motivo por issue. Depois, separado:

1. destravadas e mergeadas, por onda;
2. destravadas e prontas para a próxima rodada noturna;
3. não destravadas, com o pedido exato;
4. não tentadas;
5. **handoff:** o que saiu de bloqueada para elegível, `surfaced_live: false`, e o que o editor ainda precisa agendar.

Antes de encerrar: `npx tsx scripts/lib/session-registry.ts conflicts --branch {branch atual}`.
`branch-drift`: outra sessão trocou o checkout, conferir antes de sair. Pedir ao
editor o `/usage` final para `uso_fim`. Se ele não está mais, `null`.

## Limites próprios

- Publicador nunca roda, nem com `--dry-run`, nem para validar credencial. O subagente recebe o nome da variável, nunca o valor.
- `plan.json` nunca guarda valor de segredo: só `editor_input_received: true`.
- Retomar (`mode: resume`): reler o plano; `desbloqueada-validada` com `status: "pendente"` vai direto para a implementação.
