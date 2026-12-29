# diar.ia.br Studio

Projeto Claude Code fim-a-fim para produção da newsletter **diar.ia.br**.

O fluxo editorial é modelado como 6 etapas com gate humano em 2 delas (Stage 4: revisão; Stage 6: agendamento). A execução acontece via skills (`/diaria-edicao`, `/diaria-1-pesquisa`, etc.) que disparam um orquestrador; o orquestrador distribui trabalho para subagentes especializados em paralelo quando possível.

---

## Como usar

**Setup (1x):** `docs/setup.md` (inclui o link de `data/` para o Google Drive), antes de rodar qualquer skill num clone novo.

**Para cada nova edição:**
1. `/diaria-edicao AAMMDD [--no-gates]` — Etapas 1-4; regenera `data/past-editions.md` e drena o inbox editorial (`diariaeditor@gmail.com`). `--no-gates` auto-aprova os gates das Etapas 1-4. **A sessão termina no fim do Stage 4 (#6171).** Sequência do dia (#10943): `/diaria-edicao` → `/diaria-video-roteiro AAMMDD` → `/diaria-video-montagem AAMMDD` → `/diaria-publica AAMMDD` (alias `/diaria-publica-video`), que roda o horizontal, as Etapas 5 e 6 (lendo o `/diaria-5-publicacao`) e o vertical. **A ordem é obrigatória (#12588): a Etapa 5 não publica sem o link do vídeo no D1** (`check-video-before-publish.ts`, exit 3). Sem vídeo no dia: `set-d1-no-video.ts AAMMDD` e `/diaria-5-publicacao AAMMDD`. Roteiro e montagem não encadeiam (#5578). Detalhe: `docs/claude-md-uso-e-sessoes.md`.
2. Alternativamente, rodar etapas isoladas:
   - **Etapa 1** (pesquisa): `/diaria-1-pesquisa` (também refresca dedup + drena inbox).
   - **Etapa 2** (escrita): `/diaria-2-escrita [newsletter|social]` (newsletter + social em paralelo a partir de `01-approved.json`).
   - **Etapa 3** (imagens): `/diaria-3-imagens [eia|d1|d2|d3]` (É IA? + imagens de destaque).
   - **Etapa 4** (revisão editorial): `/diaria-4-revisao` (pré-render + resumo consolidado + gate humano).
   - **Etapa 5** (publicação): `/diaria-5-publicacao [all|newsletter|social]` — cobre a Etapa 6 (#7983).
   - **Etapa 6** (agendamento): `/diaria-6-agendamento [AAMMDD]` (parada única: e-mail de teste + Schedule, #8205).
3. Skills auxiliares (debug, raramente usadas):
   - `/diaria-refresh-dedup` — regenera `data/past-editions.md`.
   - `/diaria-inbox` — drena o Gmail; recupera submissões após renovar o token (`oauth-setup.ts`).
   - `/diaria-log [edition] [level]` — lê `data/run-log.jsonl`; use quando algo der errado e quiser que eu investigue. Ex: `/diaria-log 260418 error`.
   - `/diaria-source-health [fonte]` — visão geral ou auditoria individual da saúde das fontes (successes, failures, timeouts, duração, últimas execuções). `data/sources/{slug}.jsonl` é o log append-only por fonte.
**Post semanal da Stack:** `/diaria-stack [AAMMDD-da-segunda] [--publish]` (#11184) — aprova o ciclo, que sai na segunda 06:00 BRT; `--publish` envia na hora, só com confirmação do editor. Detalhe: `docs/claude-md-uso-e-sessoes.md`.
**Pacote semanal:** `/diaria-pacote-semanal [AAMMDD-do-sabado]` (#13022) roda retro + LinkedIn semanal + Stack + Claude em Dia (#15394) + resumo dos apoiadores (#17315) numa sessão, com seleção por clique compartilhada e um gate só; as quatro skills seguem como entrada isolada.
**E-mail semanal do Claude:** `/diaria-claude-semanal [AAMMDD-do-domingo]` (#14329), também no pacote (com `--no-gates` fica pendente): gate do editor, broadcast Kit `public: false` domingo 18:00 BRT para Conselho e Núcleo (`platform.config.json` → `kit_claude_semanal`); nunca pula semana.
**Série de verticais:** `/diaria-serie-vertical [--serie SLUG] [--episodio N]` ou `--avulso --nome NOME --pasta DIR` (#15382) — vertical do dia com uma versão de vídeo por rede, gate único; fora da edição, não encadeia. Detalhe: `docs/claude-md-uso-e-sessoes.md`.

**Fim do dia:** `/diaria-overnight [--dry-run]` — briefing com o editor, depois resolve a fila sozinho (PR → CI → auto-merge), unidades em ONDA, teto 10 worktrees — só o MERGE segue serial. Detalhe: `docs/claude-md-uso-e-sessoes.md`.

**Tasks agendadas:** agendar no `300`, não no app do Claude (#16570). Registro operacional em `docs/scheduled-tasks-registry.md` (#5344). Enumeração programática, fonte canônica sobre grep (#5408): `npx tsx scripts/lib/scheduled-tasks.ts --list` (tabela), `--json` ou `--desktop` (tasks do app desktop, #10811). Detalhe: `docs/claude-md-uso-e-sessoes.md`.

**Sessão supervisionada:** `/diaria-develop [AAMMDD] [--issues N,M] [--only A-E] [--dry-run] [--no-implement] [--serial]` — **superconjunto do overnight em escopo, não em modo** (#2636, #4319). Default `goal_policy=exhaust_all` (backlog aberto inteiro); `blocked_only` restringe às cat. A–E. Roda **com o editor presente** e nunca continua sem ele. Os caps de re-varredura e de profundidade de finding não existem no develop; o de **re-varredura** saiu também do overnight em #5272 (em dia sem edição a rodada não tem limite de horário); só o cap de **profundidade de finding** segue exclusivo do overnight. Detalhe: `docs/claude-md-uso-e-sessoes.md`.

**Só desbloqueio, sem implementar:** `/diaria-desbloqueia [--issues N,M]` (#6628) — lê corpo + TODOS os comentários antes de perguntar, grava a resposta e re-rotea; ação que é comando, a sessão roda o comando que alcança e confere (#16208). Não implementa nem abre PR.

**Retomar edição interrompida:** se você sair do Claude no meio de uma edição, basta rodar `/diaria-edicao {mesmo-AAMMDD}` de novo. O orchestrator detecta quais stages já completaram (via arquivos em `data/editions/{AAMMDD}/`) e retoma de onde parou. Se um stage foi interrompido no meio (antes de gravar seu output), ele só re-executa aquele stage, não o pipeline inteiro.

Outputs ficam em `data/editions/{AAMMDD}/` (ex: edição `260418/`) com sufixos numéricos por stage (`01-*`, `02-*`, etc.).

---

## Pipeline

**Todas as etapas implementadas** (6, #1694): 1 Pesquisa → 2 Escrita → 3 Imagens → 4 Revisão (gate humano) → 5 Publicação → 6 Agendamento (gate humano, parada única #8205). Scripts/subagentes/outputs por etapa em detalhe: `docs/pipeline-detail.md` — fonte viva é o playbook `.claude/agents/orchestrator-stage-N-*.md` de cada etapa.

**Revisão fora do terminal (mobile) é só pipeline DIÁRIO** (Studio, #3636) — o digest MENSAL ainda depende 100% do Drive sync (`scripts/drive-sync.ts`/`scripts/oauth-setup.ts`, **não são código morto**, checar `/diaria-mensal` antes de mexer). Reports Drive sync foi descontinuado (#3713). Detalhes: `docs/pipeline-detail.md`.

---

## Regras invariáveis (consultar `context/editorial-rules.md`)

Princípios de produto: `docs/PRODUCT.md`. O que se protege e de quem (ler antes de criar guarda nova): `docs/THREAT-MODEL.md`.

- Sem links de agregadores.
- Sem links de paywall marcados como acessíveis.
- Sem links repetidos dos últimos ~30 dias (verificado contra `data/past-editions.md`; janela ampliada de 3 edições no #9955).
- Destaques com 3 opções de título por destaque. Limites do título (#11254): cabe no card 4x5 e, no D1, ≤70 caracteres (assunto do e-mail); o writer mira ~52 como alvo de escrita, não como limite.
- **Edição tem sempre 2 ou 3 destaques, nunca 4 (#3369).** 3 é o padrão; 2 é o único edge case legítimo (editor demove D3 para o Radar, #2316/#2343). Promover um item do pool (RADAR/USE MELHOR/etc.) a destaque **substitui** um D1/D2/D3 existente — nunca adiciona um D4 (perguntar ao editor qual substituir quando não for óbvio — critério 2 do rubrico "Perguntar é exceção": trade-off editorial genuíno sobre o que o leitor vê, sem critério documentado que decida sozinho). Enforcement: `scripts/extract-destaques.ts` rejeita qualquer contagem fora do intervalo 2–3.
- **Edição tem sempre ≥1 destaque de impacto NEGATIVO da IA (#3916, #3918).** Definição operacional, mecanismo (scoring + seleção + guard warning-only no gate 4) e critério do que conta como dano real: ver `context/editorial-rules.md` seção "Destaques".
- "Por que isso importa:" em linha separada.
- Prompt de imagem: Van Gogh impasto, 2:1, SEM resolução em pixels, SEM Noite Estrelada.
- Output final sem markdown (nada de `**`, `#`, `- `).
- **Nunca a seta `→` nem `←` em botão, link, CTA ou copy que chega ao leitor (#9721, #9723).** Exceções: direção na nav do site (`← Anterior`/`Próxima →`, #9743) e o indicador de deslize dos slides de carrossel, desenhado como forma, nunca glifo (#14861). Check de CI: `scripts/check-no-arrow-glyph.ts` (allowlist em `scripts/lib/no-arrow-glyph-scan.ts`).
- **LANÇAMENTOS só com link oficial** (#160). Cobertura de imprensa, blog pessoal, agregador → NOTÍCIAS. Validar com `scripts/validate-lancamentos.ts`.
- **No máximo 2 URLs do mesmo domínio registrável por edição** (#5735). Conta a edição inteira (destaques + pool), sem allowlist de plataforma. Validar com `scripts/validate-domain-diversity.ts`.
- **D1/D2/D3 no Instagram são carrossel de 5 slides fixos (capa + 3 parágrafos + CTA), nunca post estático de 1 imagem (#6005 Parte B).** Exceção em teste: formatos alternados, aprovados no `/diaria-carrossel` (#16273, `docs/carrossel-narrativo.md`); sem aprovação sai o atual. `social-writer`: `## d{N}` (legenda) e `## d{N}-cards` (exatamente 3 parágrafos, 1 por card). Publish tudo-ou-nada (faltando slide, imagem única). **Parágrafo que não cabe é REESCRITO, nunca encolhido nem truncado** (invariante `carousel-text-overflow`). Detalhe: `docs/claude-md-email-e-publicacao.md`.

## Princípios operacionais invariáveis

- **Achado vira ISSUE, não implementação (19/09/2026).** Encontrar um problema, inclusive no meio de outra tarefa, termina em **issue aberta com prioridade e para ali**: sem worktree, código ou PR. **Pergunta de viabilidade não é autorização** ("dá pra fazer X?", "por que acontece?") e plan mode aprovado vale só para aquele plano. **Só executa com pedido explícito nesta conversa** ou em fluxo de execução por definição (`/diaria-overnight`, `/diaria-continuo`, `/diaria-develop`, `/diaria-edicao` e demais skills de pipeline). Na dúvida, é issue. Esta regra vale antes de "Perguntar é exceção", que só trata de detalhes de trabalho já autorizado. Detalhe: `docs/claude-md-operacao.md`.

- **Perguntar é exceção (#5321, 15/08/2026).** Vale para toda superfície: **agir com premissa declarada é o padrão**. Só pare para perguntar quando **pelo menos um** destes critérios for verdadeiro:
  1. **Irreversível para terceiros** — e-mail entregue, post em conta pública, dado apagado sem backup. (Rascunho, agendamento 24h+ à frente, arquivo versionado **não** contam.)
  2. **Trade-off editorial genuíno** — muda a experiência do LEITOR e não está documentado.
  3. **Gasto real acima do trivial** — crédito pago, envio que consome quota, dinheiro.
  4. **A resposta muda materialmente o trabalho**.

  Fora disso: **decidir, registrar a premissa, seguir.** Ambiguidade não é motivo para parar; pergunta com a mesma resposta 3 vezes vira default; **confirmação pós-sucesso é proibida**; **nunca perguntar por educação** ("quer que eu siga?", "posso criar a issue?"): informar o que vai fazer. **Não afeta** os gates de Stage 4 e 6, o guard do overnight pós-briefing nem os halts do #738 e #3938. Detalhe: `docs/claude-md-operacao.md`.

- **Nunca correr risco de ToS.** Automação, scraping ou endpoint não oficial de site de terceiro está **descartado por padrão**: API oficial, free tier que permita automação ou modelo local. Claude in Chrome é aceitável onde o usuário está logado e o uso é interação humana natural, em volume baixo; **nunca** em escala ou para scraping. Detalhe: `docs/PRODUCT.md`, `docs/claude-md-operacao.md`.

- **NUNCA trocar a conta claude.ai pela API (#5608).** Toda sessão de Claude Code do projeto (agendada, headless, subagente, CI) autentica pela **assinatura claude.ai**, mesmo havendo crédito de API: custo, e a API desabilita os conectores (Gmail, do qual o Stage 0 depende). Ao ver `Credit balance is too low`, **nunca** colocar crédito nem configurar key: remover do ambiente a fonte de auth que faz o CLI preferir a API (ver `CLAUDE_CLI_STRIPPED_ENV_VARS`). Script que chama a API direto pode usar `ANTHROPIC_API_KEY`. **Gateway de terceiro (`ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`, #6714) entra na mesma proibição** e nunca como `export` persistente; piloto encerrado: docs/lane-glm.md (#10387). Detalhe: `docs/claude-md-operacao.md`.

- **Zero custo recorrente** como princípio editorial: free tier oficial > pay-per-call barato > assinatura; acima de ~$50/ano, justificar. Sem teto de aquisição por assinante (#5235). A unidade de qualidade é **LEITOR** (`leitor-v1`, CTR calculado à mão, nunca `stats.click_rate`). Detalhe: `docs/PRODUCT.md`, `docs/definicao-leitor.md`.

- **Crawlers de IA ficam liberados nas nossas superfícies (260803).** `docs/ai-crawlers-policy.md`.

- **Pipeline reproducible**: mudanças em agent prompts, config ou scripts devem ser committed + testadas; nunca rodadas direto de stash ou memória.

- **Comentário novo em `scripts/` diz o que o código não mostra** (armadilha, porquê, unidade, modo de uso); a história do incidente fica na issue, citada pelo número. Só texto novo: não encurtar o que existe, sem trava na CI (#16523).

- **Sync de código no início de cada edição (#2686).** O Passo 0 de `/diaria-edicao` roda `npx tsx scripts/sync-code.ts`, fail-soft. O stash, quando criado, fica preservado (recuperação manual, conferir `git stash list`). Detalhe: `docs/claude-md-operacao.md`.

- **Data da edição é sempre explícita.** Skills `/diaria-*` que aceitam `AAMMDD` **nunca** inferem de `today()` nem da edição mais recente em `data/editions/`. Sem data, aplicar o default **D+1** e imprimir o banner `Data não informada — assumindo {AAMMDD} (D+1). Passe AAMMDD explicitamente para outra edição.` — nunca parar pra confirmar (#5321). **O D+1 sai de `npx tsx scripts/edition-date.ts` (`--banner` já imprime a linha), nunca da data do contexto, que é UTC e entre 21h e 00h BRT gera D+2 (#15128).** O que exige confirmação humana é a AÇÃO (gates dos Stages 4 e 6), não a data.

  Exceção (#583): `/diaria-2-escrita` a `/diaria-6-agendamento` aceitam AAMMDD opcional — rodar `npx tsx scripts/lib/find-current-edition.ts --stage N`: 1 candidata → assumir com info log; 0 → erro; ≥2 (#5321) → assumir a mais recente (`candidates[candidates.length - 1]`) com banner listando as demais. Stage 1 não muda — cria a edição.

- **Edição é sempre D+1.** A pesquisa roda na véspera: sem data explícita, a edição é a de amanhã, inclusive em automação; data informada é usada sem ajuste.

- **Skills `/diaria-N-*` invocadas isoladamente NUNCA encadeiam pro próximo stage (#5578),** independente do que disser o texto do playbook do stage; reconferir a fronteira em **CADA** transição: parar, escrever o sentinel, resumir e sugerir o próximo comando, sem ler o playbook seguinte. `/diaria-edicao` encadeia as Etapas 1-4 e **nunca cruza a fronteira pós-gate-4** (#6171): Etapas 5/6 em sessão nova. Exceções: `/diaria-5-publicacao` encadeia a Etapa 6 (#7983) e `/diaria-publica` roda 5 e 6 entre os vídeos (#12591). Detalhe: `docs/claude-md-operacao.md`.

- **Atacar todas as issues que dá pra atacar autonomamente.** Nas rodadas autônomas (overnight/continuo/develop): sem bloqueio externo (allowlist, conta de terceiro, decisão editorial), ir até o fim; trade-off real que afeta o usuário final ainda pede consulta. Bloqueio externo: comentar o que falta e pular.

- **Sessão interativa não faz o que o `300` faria sozinho (#5751).** Issue que o overnight pegaria sozinho não é trabalhada em sessão interativa. Ela só pega issue que (1) exige o editor presente (cat. A-E do develop), (2) exige a máquina do editor (label `windows`), (3) o editor pediu nesta conversa, ou (4) já está reivindicada por esta sessão no `session-registry`; o resto fica pro `300` (filtro `deixado-para-o-300` do `/diaria-develop`). Reivindicar com `session-registry.ts claim-issue` **antes** de abrir worktree e **sempre em comando standalone** — o hook `inject-session-id.mjs` não injeta `--session-id` em comando encadeado, e `--session-id ausente` (`exit 1`) é falha real (item 18 de `context/overnight-coordinator-rules.md`). Detalhe: `docs/claude-md-uso-e-sessoes.md`.

- **Sempre indicar prioridade ao criar issues.** Nova issue entra com 1 label `P0`/`P1`/`P2`/`P3` além do tipo; se não for óbvia, sugerir uma com justificativa breve no corpo. Default: `P2` bug com workaround / enhancement importante; `P3` cleanup, scoping, produto/decisão editorial; `P1` bug em produção sem workaround; `P0` só pra fire. **Nunca perguntar se deve criar a issue** — o único gate é a prioridade, justificada no corpo (Regra 1 de `.claude/skills/diaria-overnight/SKILL.md`). Detalhe: `docs/claude-md-operacao.md`.

- **Etapa 5 (publicadores) default = tudo automático (#336 invertido em #1326, #1694).** O editor já revisou no gate 4; a Etapa 5 dispatcha em paralelo: newsletter Kit (Beehiiv é só arquivo histórico, #11225), LinkedIn, Facebook, Instagram, Threads, X e TikTok (carrossel pela Buffer, #14859) agendados na grade `publishing.social.fallback_schedule`, e Brevo diária (segmento Pending). Opt-out só via `--skip {canal}` (menu removido, #5321). Tudo reversível; o Schedule final é a Etapa 6 (#8205; `--no-gates` agenda 06:00 BRT sem parar). Conta Brevo da diária = free tier, balde único de 300 e-mails/dia (#6146); caps de envio removidos (#6793). Detalhe: `docs/claude-md-email-e-publicacao.md`.

- **Edições em arquivos que o editor pode ter editado são sempre cirúrgicas (#495).** Ao modificar um arquivo que o editor pode ter editado, usar substituições linha a linha (`Edit` com `old_string` mínimo) em vez de substituir blocos grandes. Nunca incluir no `old_string` linhas que o editor pode ter alterado além das linhas que precisam mudar. **Esta regra cobre COMO editar; #7401 cobre QUANDO é legítimo desfazer uma escolha editorial explícita pra satisfazer um gate mecânico.**

- **Nunca reverter uma edição manual do editor pra satisfazer um lint/check mecânico sem antes perguntar ou investigar (#7401).** O check serve o conteúdo, não o contrário.
  - **Check aponta um problema real de conteúdo** (link quebrado, claim sem fonte, formato inválido) → a ação de resolver é confirmada com o editor antes de tocar no que ele editou.
  - **Check é mecânico e pode estar incompleto/desatualizado** (allowlist, bucket automático, regex) → investigar e atualizar o check ANTES de tocar no conteúdo (caso 260904: expandir `scripts/lib/official-domains.ts`, não mover os itens de volta). Detalhe: `docs/claude-md-operacao.md`.

- **Conflito editor(Studio)×pipeline em `02-reviewed.md`/`03-social.md`:** warn-before-save (409 + dialog no Studio) cobre só o save do EDITOR sobrescrever o PIPELINE; sentido inverso continua risco aceito. Mecanismo completo: `docs/studio-review-conflict-guard.md` (#3729, #6935).

- **Publicação manual requer refresh-dedup.** Sempre que uma edição for publicada manualmente no Beehiiv (sem `/diaria-5-publicacao`), rodar `/diaria-refresh-dedup` imediatamente após para manter `data/past-editions.md` atualizado. Sem isso, a próxima edição pode repetir URLs já publicadas.

- **Publicação manual requer `prep-manual-publish.ts` antes** (rodar antes do paste no template Beehiiv; `close-poll.ts` depois de publicar). Procedimento completo, modo merge-tag e histórico: `docs/manual-publish-prep.md` (#6935).

- **Validar afirmações de subagent sobre estado externo via TS determinístico antes de relayar pro editor (#573).** Subagentes etiquetam mal estados ambíguos (`status: "confirmed"` da Beehiiv = agendado OU enviado). Antes de afirmar fato sobre Beehiiv/LinkedIn/Facebook, checar com `scripts/lib/publish-state.ts` (`resolveBeehiivState`, `resolveLinkedInState`, `resolveFacebookState`). Detalhe: `docs/claude-md-email-e-publicacao.md`.

- **Decisão de próxima wave da migração Clarice consulta dashboard, não memória (#1172).** `npx tsx scripts/clarice-dashboard-get.ts` (lista, horário e saúde das últimas waves; a rota exige auth, #16360); nunca a memória da sessão. Detalhe: `docs/claude-md-email-e-publicacao.md`.

- **Verificar emails no MillionVerifier antes de enviar cohorts não-assinantes (#1297, #2857, #2886).** Antes do 1º envio de wave com não-assinantes: `npx tsx scripts/verify-emails-mv.ts --cycle {conteúdo}-{envio} --cohort {cohort}` (default `ex-assinantes`; nunca `assinantes-ativos`; `--input` legado aborta). Contato já verificado nunca é re-verificado. Cadeia completa do ciclo: docstring do script. Sem isso, bounce de 5–10% degrada a reputação do IP/domínio. Detalhe: `docs/claude-md-email-e-publicacao.md`.

- **Créditos MillionVerifier NÃO são um gargalo (decisão do editor, 260812).** A verificação sob demanda da rampa (`clarice-mv-ondemand.ts`, #4659) é escolha de desenho, não limite: cohort não verificado é "ainda não processado", nunca impeditivo. Re-derivar o saldo (endpoint `credits`) antes de citar. Detalhe: `docs/claude-md-email-e-publicacao.md`.

- **Rate limit da Brevo é 100 requisições/HORA, por CONTA (#5215/#5219, não reabrir sem novo dado da Brevo).** Varia por família de endpoint; 2ª key da mesma conta não isola quota (`BREVO_CLARICE_API_KEY`/`BREVO_DIARIA_API_KEY` são contas distintas). Detalhe: `docs/brevo-rate-limits.md`.

- **Kit sempre pela API v4, nunca pelo conector MCP do Kit (#15273).** O MCP exige plano pago e recusa. Inscritos, forms, tags, broadcasts e sequências saem de `https://api.kit.com/v4` com a chave do `.env` da conta certa: diária `KIT_API_KEY`, cursos `KIT_CURSOS_API_KEY` (`platform.config.json` → `kit_cursos`). Inscritos de um form dos cursos (página de inscritos): `npx tsx scripts/list-kit-cursos-inscritos.ts [--form ID] [--out data/…]`; a saída tem dado pessoal, só stdout ou `data/`.

- **MCP indisponível = fail-fast, nunca stall (#738).** `mcp__*` com disconnect/unavailable (ou `<system-reminder>` de MCP offline): parar o stage, `npx tsx scripts/render-halt-banner.ts --stage "{N} — {nome}" --reason "mcp__{servidor} desconectado" --action "reconecte e responda 'retry', ou 'abort' para abortar"` e aguardar resposta. Stall > 60s é inaceitável em qualquer MCP. **Beehiiv fora da lista** (arquivo histórico: warn). **Outras paradas inesperadas** (erro/timeout de subagent, exceção, ratelimit persistente, loop verify→fix esgotado): mesma regra. Detalhe: `docs/claude-md-operacao.md`.

- **Falha do `AskUserQuestion` é halt banner, nunca retry cego nem prosseguir sem resposta (#3938).** Os gates interativos (Stage 4, Stage 6, `/diaria-develop`) pressupõem o editor presente; se a chamada falhar sem exibir a pergunta, é a mesma classe do #738: parar, halt banner com o motivo e a ação ("reabrir em sessão local/interativa e responder, ou 'abort'"), aguardar. Sem fix neste repo; não investir em reprodução. Detalhe: `docs/claude-md-operacao.md`.

- **1 PR aberto por vez (#636).** Mergear antes de abrir o próximo; refactors em `scripts/lib/` bloqueiam outros PRs até mergear (anunciar no commit). Exceções: hotfix P0, docs-only, bot PRs. **Em `/diaria-overnight`/`/diaria-develop` a regra vale pro MERGE, não pro dispatch:** vários PRs abertos em worktrees isolados são legítimos; o invariante é o coordenador nunca executar dois `merge` ao mesmo tempo NO MESMO REPO (lock por repo, #10618). Sobreposição real de arquivos entre lotes segue bloqueando o merge. Detalhe: `docs/claude-md-merge-e-review.md`.

- **PR de bugfix exige teste de regressão (#633).** Sem teste novo demonstrando que o bug não voltaria → não merge. Se não for possível testar (ex: agent prompt), justificar explicitamente no PR body. Cobre o padrão recorrente "fix → close → reaparece semanas depois".

- **Effort do review automatizado por tamanho de diff: < 500 linhas `low`, 500 a 1500 `high` (2 agentes), > 1500 ou desconhecido `max` (#4234, #14931); overnight por limiar próprio (#6393).** `.claude/hooks/pr-create-review.mjs` resolve o effort de toda PR de `gh pr create` e dispatcha `pr-review-toolkit:code-reviewer` (+ `silent-failure-hunter` no `high`, fleet de 5 no `max`) com `model` explícito (#2019/#9003); plugin ausente → `general-purpose` com rubrico inline, nunca pula o review. Detalhe: `docs/pr-review-effort.md`.

- **Sessão interativa mergeia automaticamente após review limpo + CI verde, sem esperar aprovação explícita no chat (#5251).** Com (1) o review automatizado sem findings de alta confiança pendentes — "alta confiança" é o tag explícito por finding (`alta`/`média`/`baixa` + `P0..P3`, #5304; a instrução do hook sobrepõe o `confidence ≥ 80` do plugin, #5311) — e (2) os checks obrigatórios do CI verdes, o assistente mergeia sem perguntar. **Sem exceção por área** (publicador/envio incluído; o blast radius é mitigado nas etapas, não no merge). Findings de alta confiança pendentes, CI vermelho ou sinal do #738/#3938 continuam exigindo o editor. Detalhe: `docs/claude-md-merge-e-review.md`.

- **Coordenação única de merges quando o editor designa uma sessão coordenadora (09/09/2026).** As demais sessões interativas não rodam `gh pr merge`: sinalizam "PR #N pronta" e a coordenadora verifica, mergeia uma por vez com o merge lock e devolve o SHA. Sem designação, vale o #5251. Designação só vinda do editor (verificável no transcript), revogação com critério mecânico, o que o guard do #5716 não cobre: `docs/coordenacao-merges.md`.

- **Digest mensal: Drive sync inclui só Doc editorial + imagens (#1022).** O HTML render (`preview*.html`, `_internal/cloudflare-preview.html`, #2793) é só local; o editor revisa o Google Doc. Só sobe pro Drive o que o editor de fato edita (#959). Detalhe: `docs/claude-md-operacao.md`.

- **Digest mensal: etapas espelham a numeração da diária (#2795).** 0 Preflight a 5 Publicação Brevo, gate humano na 4, checkpoints `_internal/.step-N-done.json` sob `data/monthly/{ciclo}/`. Ver `.claude/skills/diaria-mensal/SKILL.md`.

- **Edição ANUAL: `/diaria-anual` (#7569).** Retrospectiva de 12–13 meses feita das edições DIÁRIAS (nunca dos digests mensais), 2x/ano, 3–7 temas, sem carta do editor, sem Use Melhor/Radar/"É IA?", envio EXTRA pelo Kit sempre em rascunho; datar por `editorialDate()`, nunca pelo `publish_date` cru. Detalhe e armadilhas de dados: `docs/edicao-anual.md`.

- **`/diaria-mensal-apoiadores`: canal Kit (#7633).** Envio EXTRA da Retrospectiva aos apoiadores; audiência é TAG, nunca segmento (filtro não resolvido no Kit = base inteira); `sent` no state local não prova envio, conferir na API do ESP. Detalhe: `docs/mensal-apoiadores-canal-kit.md`.

- **A infra do kind `continuo` não é código morto (#6059/#6060):** consumidor externo no `300` (cron do Hermes, skill `hermes-diaria-continuo`); não remover nada dela sem checar essa skill. Detalhe: `docs/continuo-consumidor-externo.md`.

- **Classificação de execução: qual sessão pega qual issue (#5462; 6 valores desde #6201).** Fonte única: `scripts/lib/issue-exec-track.ts` (`classifyExecTrack`, puro), consumida pela Triagem do Studio, `/diaria-develop` (#5708), `/diaria-overnight` e `/diaria-continuo` (#6204; mapa da prosa em `scripts/lib/overnight-prose-track-map.ts`). Primeira regra que casa vence: **Fora de rodada** (`on-hold`, `wontfix`) → **Bloqueada** (`external-blocker`, `kit-migration`, `beehiiv`, `bloqueio-execucao`, `dependencia-aberta` #7137, gerida por `reconcile-issue-dependencies.ts`, nunca removida à mão) → **Agendada** (marcador `<!-- aguardando-ate: AAAA-MM-DD -->` com data futura; desarma sozinho, só data específica conta) → **Bloqueada** (`not-this-week`, `next-month`) → **Develop** (`windows`, `develop-track`) → **Overnight** (o resto, inclusive `trade-off-real`, #7493). Ambiguidade não classifica: nasce Overnight. **Trabalho em máquina que não é o `300` (Neo, Zen, Mac) é Develop, nunca Bloqueada (#16246):** `route-issue.ts --track develop` com a máquina na razão (`windows` cobre Neo e Zen; Mac: `develop-track`, sem label nova). Quem decide um `trade-off-real` **remove** a label (`check-trade-off-label-cleared.ts`). Detalhe: `docs/claude-md-merge-e-review.md`.

- **Label `local` — APOSENTADA (#5462).** Substituída por `windows` (→ Develop), `server` (sem efeito) e `external-blocker` (→ Bloqueada); `classifyExecTrack` a ignora. `exec-mode.ts` só responde "esta sessão tem `data/`?", não classifica issue. Detalhe: `docs/claude-md-merge-e-review.md`.

- **Boxes de divulgação/CTA vivem em `data/snippets/` (#5227).** Sincronizam pelo Drive; `platform.config.json` (qual slot aponta pra qual arquivo) segue no git e `context/snippets/README.md` é a spec — `context/snippets/{arquivo}.md` em docs antigos se lê `data/snippets/{arquivo}.md`. Slot apontando pra arquivo ausente é **erro DURO** no caminho da newsletter (`loadDivulgacaoSnippet`, `scripts/stitch-newsletter.ts`); `readSnippetFile` e o painel Caixas seguem fail-soft. Detalhe: `docs/claude-md-operacao.md`.

---

## Otimização de tokens

`CLAUDE.md` é o único arquivo de prompt carregado incondicionalmente em toda sessão e em todo dispatch de subagente — é ele, não `context/`, que precisa ficar curado (#4814): `context/` não tem nenhum `@context/...` import, é lido sob demanda arquivo por arquivo (achado do #3438 pro `beehiiv-playbook.md`), então crescer ali não paga o mesmo custo por sessão que crescer aqui.

Model mix (definido no frontmatter de cada agente):
- **Mix vigente: Opus 5.6 e Sonnet 5.6 (#16181)** — todo `model:` é ID pinado (`claude-opus-5-6`, `claude-sonnet-5-6`, `claude-haiku-5-5`; nunca alias), com `effort` explícito (guard `test/model-mix-no-sonnet-medium-8941.test.ts`). Rodadas autônomas usam os agents dedicados `dev-implementador`/`dev-fixer`/`dev-revisor` (`claude-sonnet-5-6`/`medium`); ad-hoc de texto, `adhoc-opus-low`; de leitura/julgamento, `adhoc-opus-medium` (#9081: o Agent tool não tem `effort`). Detalhe: `docs/claude-md-operacao.md`.
- **Histórico (Sonnet 5 #2745, Opus 5 #4042, #8941):** superado pelo mix vigente acima; detalhe em `docs/model-mix-historico.md`.
- **Haiku 5.5 `medium`** (#16650) — `source-researcher`, `discovery-searcher`, `research-reviewer`. Dedup, Clarice, imagem, link-verifier, categorizer, drive-sync, inbox-drain e eia-composer (#1111) viraram scripts TS.
- **Subagentes ad-hoc (`general-purpose`) SEMPRE com `model` E `effort` explícitos (#2019/#8941)** — sem override, sessão em modelo só-thinking quebra com `400 'thinking.type.disabled' is not supported`; se aparecer, retry com `model`/`effort` explícitos.

---

## Estrutura

```
.claude/          # agents/, skills/ (1 SKILL.md = 1 slash command), settings.json (permissions, hooks)
.mcp.json         # MCPs (Kit só pela API v4; Beehiiv/Gmail são conectores claude.ai)
context/          # editorial-rules.md, templates/, publishers/, audience-profile.md e sources.md (gerados), snippets/README.md (spec)
seed/sources.csv  # fontes cadastradas
scripts/          # TypeScript; lib/shared/ (diária e mensal; não importa de diaria/ nem mensal/), lib/mensal/; fronteira em test/lib-boundary.test.ts
data/             # fora do git: editions/{AAMMDD}/ (internals em _internal/), past-editions.md, snippets/, reports/index.jsonl
platform.config.json  # canais e configuração
```

---

## Estado atual

**Pipeline completo implementado** (6 etapas, #1694). Fluxo: Pesquisa → Escrita → Imagens → Revisão (gate humano pré-publicação) → Publicação (rascunho Kit + social agendado, auto) → Agendamento (parada única: e-mail de teste + Schedule, #8205). Gates: Stage 4 (revisão) e Stage 6 (agendamento).
