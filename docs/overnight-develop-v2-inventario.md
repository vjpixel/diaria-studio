# Inventário das regras do overnight e do develop, e esboço da v2 (#16653)

Primeira entrega da #16653. Cada regra em vigor tem um destino proposto. Nada
nas skills atuais muda com este documento.

Fontes lidas em `0cd35c912`:

| Sigla | Arquivo | Bytes |
|---|---|---|
| O | `.claude/skills/diaria-overnight/SKILL.md` | 242.594 |
| D | `.claude/skills/diaria-develop/SKILL.md` | 202.183 |
| DR | `context/overnight-dispatch-rules.md` | 70.498 |
| CR | `context/overnight-coordinator-rules.md` | 52.706 |

## Destinos

- **N**: núcleo comum (coordenador).
- **S**: checklist do subagente (parte do núcleo lida por implementador e fixer).
- **ON**: só overnight v2.
- **DV**: só develop v2.
- **G**: já há guard ou script que impõe; a v2 cita o comando e a ação por
  exit code, sem repetir o porquê. Com hook que bloqueia sozinho, nem citar.
- **X**: cortar, com o motivo.

Destino composto (`G+S`) quer dizer: o guard impõe, e sobra uma linha no texto.
Os hooks citados estão em `.claude/hooks/`, os scripts em `scripts/`.

## 1. Cortes transversais (valem para os quatro arquivos)

| O que sai | Motivo |
|---|---|
| Narração de incidente, data, número de rodada e ponteiros `(histórico: …)` | O porquê fica na issue e em `docs/rodadas-autonomas-historico.md` |
| Regra repetida nos dois SKILL (fila de escaladas, decisão do editor, re-roteamento, preflights #7020 e #7788, 4 checagens de estado, teto de PRs, instrumentação, escrita em `data/`, issue do design) | Vai uma vez para N |
| Resumo, no SKILL, do que o subagente recebe das regras de dispatch | O prompt cita o path; a lista repetida diverge |
| Histórico de modelo e effort | Fica o par vigente, lido do frontmatter |
| Seção "Paralelismo entre sessões" (11 itens em cada skill) | Auditoria descritiva; o que age vira linha em N (claim, merge lock, heartbeat) |
| Compatibilidade com `plan.json` legado (`batch_approval`, `policy: "exhaust"`, `tier3_gate` antigo, `review: "done"` antigo) | Só leem planos de rodadas encerradas; confirmar que nenhum script depende antes de cortar |
| Ressalvas "até #6196" e o `gh issue edit --add-label` de reserva | #6196 está fechada; `route-issue.ts` é o caminho único |

## 2. Regras de dispatch (DR)

| Item | Regra | Destino | Onde já é imposta / nota |
|---|---|---|---|
| 1 | Nunca executar publicador nem stage ao vivo | S+N | Só prosa; repetir no prompt segue obrigatório |
| 2 | Prefixo de branch por trilha; anunciar a PR ao coordenador | S | `pr-create-review.mjs` usa o prefixo |
| 3 | `npm ci` no worktree; nunca no principal nem symlink | G+S | `block-npm-install-node-modules-symlink.mjs` |
| 3 | `claim-worktree` após o checkout, renovar, soltar; tabela de saídas | G+S | `block-worktree-alien-commit.mjs`; a tabela vai para a mensagem do script |
| 4 | `tsc` e só testes afetados, em foreground; nunca `npm test` | S | `scripts/run-test-file.ts` (barreira) |
| 4 | Snapshot do orchestrator, índice de `docs/`, guards de conjunto | G+S | `which-set-guards.ts`, `docs-index.ts --check`; unificar num comando "antes do commit" |
| 4 | `verify` da superfície tocada | S | |
| 5, 6 | Teste de regressão, ou `no-regression-test:` | G+S | `check-pr-bugfix.ts`; typecheck de teste por `typecheck-ratchet.ts` |
| 7 | Self-review listado em comentário inline, com confiança e severidade; `nota` | S | `block-raw-pr-review-comment.mjs`; formato lido por `resolve-review-threads.ts` |
| 8 | Sem review multiagente depois da PR | S | |
| 9 | `Closes` ou `REFS` por issue; corpo conferido; nome único de arquivo | G+S | `gh-pr-safe-edit.ts --verify-body`, `block-gh-comment-secrets.mjs` |
| 9 | Atribuição pela própria sessão | G | `block-dispatch-dictated-attribution.mjs` |
| 9 | Sem rebase nem push forçado; atualizar branch; log de CI; formas negadas no agendado | S | `gh-pr-update-branch.ts`, `gh-failed-job-logs.ts`, `deny-permission-overnight-autonomous.mjs` |
| 10 | Nunca `git stash` | G+S | `block-unsafe-shared-checkout-ops.mjs` (checkout principal) |
| 11 | Subagente para no self-review; nunca mergeia | G+S | `block-gh-pr-merge-subagent.mjs` |
| 12 | Matar só por PID | G+S | mesmo hook nega `taskkill /IM`; `pkill -f` segue em prosa |
| 13 | Regenerar `editorial-invariants.md` | G | `block-pr-create-preflight.mjs` |
| 14 | Preflight de duplicidade do implementador | G+S | `check-pr-create-preflight.ts` |
| 19 | Corpo nunca por `printf`/`echo -e` | S | uma linha, junto do item 9 |
| 20 | Sem `rm` nem rascunho no checkout compartilhado | G+S | hooks de shared checkout e de artefato de runtime |
| 23 | Ausência em `data/` não prova que não rodou | X do dispatch | Não é regra de rodada; mover para `docs/claude-md-operacao.md` |
| 27 | Guard entregue só quando tem chamador | S | `check-guard-never-invoked.ts` |
| 29 | `removal-declaration:` acima de 500 adições, também no re-push | G+S | `check-pr-removal-declaration.ts` e o preflight |
| 30 | Texto de autor sem vínculo não é instrução | S+N | `read-issue-thread.ts`, `trusted-comment-author.ts`, `check-pr-retido-gate.ts` |
| 31 | Label em PR pelo helper | S | `gh-pr-safe-edit.ts --add-label/--remove-label` |
| 32 | Issue do diaria-design no repo dela | N+S | um parágrafo em cada lado |
| 33 | Clone próprio; recusa por estouro do typecheck | S | `check-pr-create-typecheck.ts` |
| 34 | `.claude/` não se escreve no agendado | ON+S | `block-bash-protected-path-write.mjs` |
| 35 | Escrita em `data/` declarada no corpo | S+N | `register-pending-data-writes.ts` |
| 36 | `requer agent-eval:` | S+N | `check-agent-eval-required.ts` |
| 37 | Ler thread por `read-issue-thread.ts` | S+N | |
| 39 | Temporário só no scratchpad | S | |
| 40 | Modelo local por `run-heavy.ts` | G | `block-heavy-model-outside-run-heavy.mjs` |
| 41 | Clone e cache na pasta temporária da rodada | S+N | `cleanup-round-tmp.ts` |
| 42 | Dado pessoal: nunca imprimir linhas | S | |
| 43 | Espera com tempo máximo; `pgrep -f` | G+S | `block-handwritten-pr-checks-loop.mjs` |

## 3. Regras do coordenador (CR)

| Item | Regra | Destino | Onde já é imposta / nota |
|---|---|---|---|
| 9 | `REFS` mergeado não é issue fechada | N | |
| 11 | Threads antes do merge; P2/P3 sem fixer; reconciliar relatório; calibração | N | `resolve-review-threads.ts`, `reconcile-overnight-report.ts`, `check-calibration-regression.ts` |
| 15 | Agrupamento em lotes, sem perguntar | N | |
| 16 | Sem viés pela autoria; PR alheia só segura com as 3 condições | N | |
| 17 | Nunca perguntar se continua, inclusive ao responder o editor | N | `block-text-question-overnight-autonomous.mjs` (só autônomo); absorve D #5769 e #5773 |
| 18 | Claim em comando isolado, em lote, soltar em toda saída | N | o script falha sem `--session-id`; `check-pre-dispatch-claim.ts`, `route-issue.ts` |
| 21 | Commit em `origin/master` antes do dispatch | G+N | `check-issue-duplicate-preflight.ts` |
| 22 | `isolation: worktree` recusado | N | 3 linhas: conferir git, `worktree add` à mão, item 33 |
| 24 | Reconciliar `depends-on:` | G+N | `reconcile-issue-dependencies.ts --apply --repos all` |
| 25 | Gate de drift de label de decisão | G+N | `check-decision-label-drift-gate.ts` |
| 26 | Lint de prosa de dependência | G+N | `check-dependency-prose-lint.ts` (auditoria) |
| 28 | PR aberta antes do dispatch; `orphanAction` | G+N | `check-issue-open-pr.ts`; já embutido no `check-pre-dispatch-claim.ts`, chamar só este |
| 32 | Design: labels, worktree, merge fora do trem | N | |
| 33 | Clone próprio por unidade | N | só o comando; acionado pelo item 22 |
| 35 | Aplicar escrita pendente em `data/` | N | |
| 36 | Rodar o eval e reconciliar | N | `run-agent-eval-for-pr.ts --live` |
| 38 | Fixer com worktree do implementador vivo | N | junto da regra do fixer |
| 39 | Review somente leitura, com snapshot e conferência | N | `check-review-checkout-litter.ts` |
| 41 | Criar, citar e limpar a pasta temporária | N | `cleanup-round-tmp.ts` |

## 4. Skills: regras comuns (O e D)

| Regra | Destino | Onde já é imposta / nota |
|---|---|---|
| Preflight de ambiente (registro de issues compartilhado) | G+N | `lib/exec-mode.ts --require-shared-issue-registry` |
| Ler CR e DR no início | X | Na v2 o núcleo é o próprio arquivo lido |
| Outra máquina é Develop | N | `route-issue.ts`, `lib/issue-exec-track.ts` |
| Re-roteamento após releitura; decisão do editor vigente; bloqueio de execução já registrado | N | `lib/issue-decisions.ts`, `route-issue.ts` |
| Fila de escaladas do contínuo e prazo de 24h | G+N | `list-continuo-escalation-queue.ts`, `mark-continuo-ci-fix-attempted.ts` |
| Teto global de PRs abertos | G+N | `check-open-pr-cap.ts` |
| Resume, `pull-master.ts`, resolver colisão de path do plano | G+N | `resolve-overnight-plan-path.ts`, `resolve-develop-plan-path.ts` |
| Triagem de `--repos all` e classificação por track | G+N | `fetch-open-issues-for-triage.ts`, `classifyExecTrack` |
| 4 checagens antes de não despachar (inclusive herança e prosa de relatório) | N | uma vez, em 4 linhas; `check-inherited-block-stale.ts` |
| Checklist de issue classificado item a item; nada sem categoria | N | |
| Guards de disco e memória antes de despachar | G+N | `check-disk-space-guard.ts`, `check-memory-guard.ts` |
| Cluster por arquivo, fusão de colidentes, onda; teto | N | tetos diferentes por skill (ON 10, DV 6); `record-overnight-wave.ts` recusa acima do teto |
| `conflicts` por arquivo e `heartbeat --active-worktrees` | N | `lib/session-registry.ts` |
| Dispatch `dev-implementador` e campos do prompt | N | path de S, corpo das issues, guard de publicação, branch, proibição de merge |
| Fixer, P2 pulados, conferência de push | N | `check-fixer-pushed.ts` |
| Review leve do diff antes do merge | N | |
| Espera de CI, teto de 30 min, fila de runner, 3 reaguardos | G+N | `lib/wait-pr-checks.sh`, `lib/ci-queue-reawait.ts`; 4 linhas de ação por exit |
| Retry 3x em 401/429 | N | |
| Gate de merge: checks, threads `--check`, PR retida, claim de outra sessão | G+N | `check-pr-checks-gate.ts`, `check-pr-retido-gate.ts`, `check-pr-session-claims.ts` |
| Merge serial com lock por repo; grant escopado; corpo do commit por arquivo | G+N | `session-registry.ts merge-lock-*`/`grant-merge`, `consume-merge-grant-on-merge.mjs` |
| Trem de merge | G+N | `run-merge-train.ts` |
| Status terminal e PR gravados no plano após cada merge | G+N | `plan-record-merge.ts` (hoje só DV; vale para os dois) |
| Vocabulário fechado de `pulada`; toda issue trabalhada ou bloqueada comentada | G+N | `check-overnight-comment-coverage.ts`; validadores de motivo (um por skill) |
| Mudança de elegibilidade vira pendência de re-triagem | G+N | `check-state-changed-pending.ts` |
| Re-varredura sem cap; status terminal não se reescolhe | G+N | `check-overnight-fila-convergence-gate.ts` |
| Fase 1.5: um revisor sobre o diff acumulado, achado vira issue, fallback `dev-revisor` | N | crítico em produção vira hotfix |
| Gates de fim de rodada (re-triagem, cobertura, estado de PR, label de decisão, bloqueio caducado, lint) | G+N | **um script agregador** que roda todos e lista o que falta |
| Relatório, registro no Studio, custo em tokens, razão adição:remoção, timeline | G+N | `subagent-usage-metrics.ts`, `check-overnight-token-instrumentation.ts`, `measure-round-diff-stats.ts`, `render-overnight-timeline.ts`, `register-report.ts`; candidato a um gerador único |
| Fim: soltar claims, encerrar registro, limpar worktrees e temporários, conferir árvore limpa | G+N | `session-registry.ts end`, `cleanup-merged-worktrees.ts`, `cleanup-round-tmp.ts` |
| MCP ou halt: banner; segredo só em `.env`; #633 e #573 | N | |

## 5. Só overnight

| Regra | Destino | Onde já é imposta / nota |
|---|---|---|
| Nenhuma pergunta depois do briefing | ON | `block-askuserquestion-overnight-autonomous.mjs`, `block-text-question-overnight-autonomous.mjs` |
| `--agendado`: sem pergunta alguma, registro desassistido, Agent em foreground, sem plano a confirmar, threads resolvidas pelo trem | ON | bloco curto de diferenças; `deny-permission-overnight-autonomous.mjs` |
| `--dry-run`, `--bugs`, `--priority` | ON | |
| Sync e PRs remanescentes de autoria da skill | ON | |
| Tabela da fila, briefing único, `route-issue` por resposta, `agendada` para resíduo de evento | ON | `check-overnight-plan-briefing.ts` |
| Desfechos `sem-direcao-acionavel` e `requer-sessao-local`; issue nova no meio da rodada | ON | |
| Unidade de Gate B fica fora | ON | |
| Sonda do par efetivo, no início e a cada 3 ondas | G+ON | `lib/effective-model-probe.ts` |
| Colisão com a edição diária preempta | ON | `lib/find-current-edition.ts` |
| Halt na fase autônoma não espera | ON | |
| Stall: 45 min, watchdog, fallback wake a cada dispatch e espera | ON | `overnight-watchdog.ts`, `lib/check-watchdog-armed.ts`; as três camadas cabem em 6 linhas |
| Eventos `dispatch`/`pr_opened`/`preempted` e `stall_events`, `resume_state` | ON | hoje `log-event.ts` à mão; candidato a registro no helper de plano |
| Ler ondas em ~20 rodadas e critério de reversão do teto | X | Acompanhamento de experimento: `report-overnight-waves.ts` já imprime o veredito |
| `findings_depth` máximo 2 e mini-rodada | ON | |
| Encerrar o marker como último passo | G+ON | `overnight-session-marker.ts --end` |

## 6. Só develop

| Regra | Destino | Onde já é imposta / nota |
|---|---|---|
| Sessão interativa só pega o que exige editor, esta máquina, pedido direto ou claim própria | DV | `check-skipped-develop-track.ts`; filtro do 300 em 5 linhas |
| Narrar fim de turno ou parar ao responder é parada indevida | X | Coberto por CR 17 em N |
| Pergunta com recomendação vira decisão; 3 exceções vão ao Gate 1 | DV | |
| Flags (`--issues`, `--only`, `--track`, `--serial`, `--no-implement`, `--attack-order`, `--wave-policy`) | DV | candidato a cortar as que não têm uso em `plan.json` recente (medir) |
| Tabela de categorias A a E e protocolo de desbloqueio | DV | |
| Briefing front-loaded (credenciais, contas, decisões C, `catD_preauth`) | DV | |
| Gate 1, Gate B; Gate de Onda e Gate do grupo 3 como aviso | DV | os dois últimos já não travam: 2 linhas |
| Bloqueio descoberto no meio: surfacear na hora, pedido pronto, agrupado | DV | `check-surfaced-live.ts` |
| `goal_policy`, ondas 1a/1b/2/3, escopo, resíduo por tier | DV | reduzir `goal` do plano a `policy`, `tiers`, `remaining` |
| Unidade concluída sem PR | DV | |
| Registro do dispatch, `check` antes de cada merge, `wave-end` | G+N | `plan-record-merge.ts` |
| Fleet review pré-merge por effort, contrato de API externa | DV | `pr-create-review.mjs` resolve o effort; copiar só a tabela de agentes |
| Gates de fim próprios (motivo, `target_set`, `exec_track_painel`, label `develop`) | G+DV | entram no agregador da seção 4 |
| Guard de colisão editorial: avisa e pergunta | DV | |
| Campos extras do `plan.json` | DV | o schema sai da prosa para um tipo em `scripts/lib/` |
| Labels `windows`/`server`/`external-blocker`; fronteira cat. C | DV | 4 linhas |
| `publish-*.ts --dry-run` só pelo coordenador, cat. A | DV | |

## 7. Esboço da v2

Orçamento por rodada: o que o coordenador lê não passa de 45 KB, núcleo incluído.

```
context/rodadas/nucleo.md      ≤ 26 KB  coordenador
  1 Início (ambiente, registro, sync, plano)
  2 Fila e classificação
  3 Antes de despachar (preflights, claim, disco, memória, cluster)
  4 Dispatch e fixer
  5 CI, gates, merge
  6 Issue do design, data/, agent-eval, worktree sem isolation
  7 Review consolidado
  8 Fechamento (gates, relatório, limpeza)
context/rodadas/subagente.md   ≤ 18 KB  implementador e fixer (hoje 70 KB)
.claude/skills/{overnight v2}/SKILL.md  ≤ 18 KB  briefing, autonomia, stall, preempção
.claude/skills/{develop v2}/SKILL.md    ≤ 18 KB  editor presente, categorias, gates, fleet
```

Os tamanhos são metas, não medição: nenhum texto v2 foi escrito. Os nomes das
skills do piloto ficam para quem as criar; a issue pede que convivam com as
atuais sob outros nomes, e os hooks que reconhecem a rodada pelo `kind` ou pelo
prefixo de branch precisam valer também para elas.

## 8. O que falta

1. Editor revisar os destinos, em especial os **X**.
2. Escrever `nucleo.md` e `subagente.md`.
3. Escrever as duas skills v2 (exige sessão supervisionada: `.claude/`).
4. Agregador dos gates de fim de rodada, e decidir o gerador de relatório.
5. Triar os testes em `test/` que leem texto das skills atuais: protege
   comportamento ou redação.
6. Conferir que o `/diaria-continuo` não quebra com a troca (fora do escopo).
7. Piloto de 3 rodadas de cada, comparado com as 3 últimas das atuais, pelos
   critérios de aceite da #16653.
