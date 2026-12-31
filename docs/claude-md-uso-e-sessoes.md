# Como usar e sessões (texto integral)

Texto integral das regras que o `CLAUDE.md` resume (#14042). O `CLAUDE.md` é carregado em toda sessão e todo
dispatch de subagente; ele guarda a regra em 1-3 linhas e aponta para cá. Este arquivo guarda o histórico,
o mecanismo e os incidentes de cada regra, copiados sem alteração do `CLAUDE.md` de 01/12/2026 (exceto o endereço do inbox editorial, que segue só no
`CLAUDE.md` por causa do guard de e-mail do #6753). Em
divergência, a versão curta do `CLAUDE.md` é a vigente; corrija este arquivo junto.

## Sequência do dia (`/diaria-edicao` e o que vem depois)

1. `/diaria-edicao AAMMDD [--no-gates]` — roda as Etapas 1-4 em sequência (Pesquisa até o gate de Revisão). O próprio orchestrator regenera `data/past-editions.md` (Stage 0) e drena o inbox editorial (endereço no `CLAUDE.md`, Stage 1) automaticamente. Com `--no-gates`, auto-aprova os gates humanos das Etapas 1-4. **Desde #6171, a sessão termina no fim do Stage 4** — Etapas 5 e 6 (#7983) rodam numa sessão nova, a partir do `/diaria-publica` (#12591; era `/diaria-publica-video`, que segue como alias, #12620; `/diaria-5-publicacao` direto só sem vídeo, retomada ou retry; a mensagem pós-gate imprime os comandos exatos), pra manter o contexto acumulado da revisão fora do dispatch de publicação. **Sequência do dia desde #10943 (22/10/2026):** `/diaria-edicao` → `/diaria-video-roteiro AAMMDD` (roteiro de fala antes da gravação, #12750) → `/diaria-video-montagem AAMMDD` (bruto gravado depois do gate 4, do Drive até XML do Premiere + legendas + prévia, #11208; o editor exporta do Premiere para `{AAMMDD}/Final/`) → `/diaria-publica AAMMDD` (horizontal + vertical, gravados depois do gate 4; o vertical sai também no TikTok pela Buffer, #11515; junta `/diaria-youtube` e `/diaria-shorts`, que viraram aliases, #11209), que desde o #12591 roda na mesma sessão o horizontal, as Etapas 5 e 6 (lendo o `/diaria-5-publicacao`) e por fim o vertical — o link do vídeo entra no D1 já na criação do post. **A ordem é obrigatória (#12588): a Etapa 5 não publica sem o link do vídeo no D1** (pré-requisito `check-video-before-publish.ts`, exit 3). Sem vídeo no dia: `set-d1-no-video.ts AAMMDD` e `/diaria-5-publicacao AAMMDD`. Roteiro e montagem são sessões próprias e não encadeiam (#5578).

## Backup da edição no `agy`: `/diaria-edicao-agy`

Decisão do editor de 31/12/2026 (#17579): o `/diaria-edicao-agy` é **backup para a produção da edição**, e só isso; o caminho principal segue o `/diaria-edicao`. Gatilho sugerido (interpretação nossa, não faz parte da decisão): Claude Code indisponível ou sem cota. Uso: `/diaria-edicao-agy AAMMDD`, no Antigravity aberto no checkout do `diaria-studio`; vai até o gate 4, e a sequência continua pelas skills `-agy`, cada uma em sessão nova.

Limitações conhecidas dos pilotos (261230 e 261231):
- X e TikTok pela Buffer dentro do `agy` não foram exercitados (#17587): na 261231 os 6 posts ficaram de fora e foram agendados por uma sessão do Claude Code.
- Retomada após interrupção não foi medida (#17578).
- No Windows, a conferência automática do corte das imagens não roda: conferir os cortes no gate 4.
- O uso sem o Claude Code acessível não foi testado.
- A edição agendada não aceita `agy`: o backup é rodado à mão pelo editor.

## Post semanal da Stack

**Post semanal da Stack:** `/diaria-stack [AAMMDD-da-segunda] [--publish]` (#11184) — texto próprio (abertura + descrição dos itens de lista) do post no Radar de Notícias Stack, gravado na seleção de `scripts/publish-circle-stack.ts`; termina APROVANDO o ciclo (`publish-circle-stack-scheduled.ts --approve`), e a task `Diaria-Circle-Stack-Weekly-Publish` envia o aprovado na segunda às 06:00 BRT, com e-mail do resultado ao editor em todos os casos (#11778; prévia no sábado 09:25). `--publish` envia na hora, só com confirmação do editor (o post sai publicado na hora).

## Série de verticais: `/diaria-serie-vertical`

**Série de verticais:** `/diaria-serie-vertical [--serie SLUG] [--episodio N] [--date AAMMDD] [--at HH:MM]` ou `--avulso --nome NOME --pasta DIR [--slug SLUG]` (#15382, #15393) — publica um vertical com uma versão de vídeo por rede (`_Youtube_` com "link nos comentários", `_Instagram_` com "Comenta {PALAVRA}", `_Tiktok_` sem CTA para os demais destinos): o episódio de uma série ("IA em 1 minuto", "Quiz e dica", em `platform.config.json` → `publishing.series`) ou um vertical avulso de série nenhuma, com os defaults de `publishing.vertical_por_rede`, que a série herda. `scripts/serie-vertical.ts` acha o episódio (tema pelo índice da pasta, rótulo do export por episódio quando difere) e o maior V de cada rede (`_1` sem `V` vale, com aviso), copia as versões para `data/cortes/{slug}/` e monta o comando do `publish-shorts.ts --corte` com `--video-for` (#15310), legendas por destino e autora @vjpixel no Instagram (#15224) e comentário do YouTube (#15227). Um gate só antes do `--publish`; Facebook agenda pela API, o resto sai pelo timer `Diaria-Shorts-Cortes` do 300, e o Instagram acima de 75 s (#15224) é passo guiado no Chrome. Fora da edição: nada vai ao D1, ao site nem aos relatórios, e a skill não encadeia.

## Fim do dia: `/diaria-overnight`

**Fim do dia:** `/diaria-overnight [--dry-run]` — fora do fluxo de edição. Varre as issues abertas, faz briefing interativo com o editor antes dele sair, e resolve a fila autonomamente até esgotá-la (PR → CI → auto-merge; **desde o #6299 as unidades são despachadas em ONDA, teto 10 worktrees concorrentes (#10821; era 6 desde o #8486, e 3 antes) — só o MERGE segue serial**). Ao final, code-review consolidado do diff da noite + registro do relatório na superfície de Relatórios do Studio (`/relatorios`, #3714) + resumo no terminal (#2021).

## Registro das tasks agendadas

**Registro operacional completo de todas as tasks agendadas (watchdogs,
syncs, alarmes, precomputes — horários, estado de armamento por máquina,
histórico de cutover Windows) vive em `docs/scheduled-tasks-registry.md`
(#5344 Parte B2) — não incondicionalmente carregado aqui. Enumeração
PROGRAMÁTICA (nunca truncável como um `grep` pode ser, #5408): `npx tsx
scripts/lib/scheduled-tasks.ts --list` (tabela), `--json` (consumo
programático) ou `--desktop` (tasks locais do app Claude desktop, fora do
systemd, #10811) — fonte canônica sobre grep/leitura de prosa quando a
pergunta é "quais tasks existem?".**

## Sessão supervisionada: `/diaria-develop`

**Sessão supervisionada:** `/diaria-develop [AAMMDD] [--issues N,M] [--only A-E] [--dry-run] [--no-implement] [--serial]` — **superconjunto do overnight em escopo, não em modo** (#2636, reenquadrado em #4319). Por padrão (`goal_policy=exhaust_all`) trabalha o backlog aberto **inteiro** em 4 ondas priorizadas (bugs → bloqueadas restantes → elegíveis P0/P1 → resto) até não sobrar issue aberta, com gate obrigatório antes de entrar na última onda; `goal_policy=blocked_only` restringe ao escopo original — só o backlog **BLOQUEADO** que o overnight pula: credencial-runtime, conta-externa, decisão-produto, supervisão-blast-radius, plataforma-sem-fix (cat. A–E). Roda **com o editor presente** em qualquer política — é essa presença, não o escopo, que separa o develop do overnight. O editor desbloqueia ao vivo (cola token, confirma conta, decide trade-off, autoriza blast-radius), a skill valida deterministicamente (#573) e leva ao merge reusando a maquinaria do overnight, **paralelizando tudo que for seguro** (worktrees concorrentes; issues que colidem em arquivo fundem num PR só em vez de serializar, #4319; teto 6, #2754; `--serial` desliga). Diferente do overnight, perguntar é permitido e central; nunca continua sem o editor — e desde #4319 os caps mecânicos de re-varredura/profundidade de finding saíram do develop — o de **re-varredura** saiu também do overnight em #5272 (lá a parada passou a vir do anti-livelock + guard de colisão editorial, nunca de um contador — e **sem teto de relógio**: um teto de 09:00 BRT entrou junto com o #5272 e foi retirado no mesmo dia por decisão do editor, então em dia sem edição a rodada não tem limite de horário, só a fila secando); só o cap de **profundidade de finding** segue exclusivo do overnight, que roda desassistido e tem a cadeia de findings se auto-alimentando.

## Só desbloqueio: `/diaria-desbloqueia`

**Só desbloqueio, sem implementar:** `/diaria-desbloqueia [--issues N,M]` (#6628) — lê corpo + TODOS os comentários de cada issue `bloqueada`/`develop` antes de perguntar qualquer coisa (nunca repete pergunta já respondida em comentário anterior, `scripts/lib/issue-decisions.ts`), faz uma bateria batchada de `AskUserQuestion` só pro que a thread ainda não resolve, grava a resposta como comentário durável + re-rotea via `route-issue.ts`. Ação que é comando: a sessão roda o comando que alcança e confere (#16208). Não implementa nada, não abre PR — a fila fica mais gorda pro `300` (#5751) ou pro próximo `/diaria-develop`.

## Sessão interativa não faz o que o `300` faria sozinho

- **Sessão interativa não faz o que o `300` faria sozinho (#5751, 20/08/2026).** Pedido direto do editor: "tudo que puder deixar para o 300 fazer e não for atrapalhar seu trabalho, deixe." O `/diaria-overnight` roda desassistido no servidor `300` e drena o backlog desbloqueado por conta própria — issue que ele pegaria sozinho e que uma sessão interativa (`/diaria-develop`, ou uma sessão comum na máquina do editor) executa no lugar dele é trabalho duplicado, além de ocupar o tempo do editor à toa (caso concreto que motivou: `docs/claude-md-historical-incidents.md#princ-5751-300-duplicado`). **O que a sessão interativa PODE trabalhar — só ela, qualquer 1 dos 4 critérios já qualifica:** (1) exige o editor presente — decisão de trade-off, desbloqueio de credencial, gate (é a razão de existir das categorias A-E do `/diaria-develop`); (2) exige a máquina do editor — label `windows` (Chrome logado, ComfyUI, `data/` local — `classifyExecTrack` já roteia isso pra Develop); (3) o editor pediu isto nesta conversa — pedido direto tem precedência sobre a fila; (4) já está reivindicada por esta mesma sessão no `session-registry` — trabalho em progresso não se abandona. Todo o resto fica para o `300`, mesmo elegível — implementado como filtro explícito em `/diaria-develop` (`goal_policy=exhaust_all` continua decidindo o ALVO/backlog inteiro; este filtro decide, à parte, se É ESTA sessão que o trabalha — a maioria do alvo sob `exhaust_all` agora termina em `pulada` motivo `deixado-para-o-300` em vez de ir a implementação; ver `.claude/skills/diaria-develop/SKILL.md`). Mecanismo de reivindicação: `session-registry.ts claim-issue` **sempre antes** de abrir worktree, nunca depois, e **sempre como comando standalone** — `.claude/hooks/inject-session-id.mjs` só injeta `--session-id` em comando não-encadeado (`isChainedCommand` rejeita `&&`/`;`/pipe/heredoc de propósito), então `claim-issue | head` ou dentro de um comando composto silenciosamente não reivindica nada; o erro resultante (`--session-id ausente`, `exit 1`) é falha real, nunca ruído a ignorar (`context/overnight-coordinator-rules.md` item 18). Fora de escopo: não transfere pro `300` o que exige gate humano nem a máquina do editor — reduz duplicação, não trabalho impossível.
