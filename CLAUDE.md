# diar.ia.br Studio

Projeto Claude Code fim-a-fim para produção da newsletter **diar.ia.br**.

O fluxo editorial é modelado como 6 etapas com gate humano em 2 delas (Stage 4: revisão; Stage 6: agendamento). A execução acontece via skills (`/diaria-edicao`, `/diaria-1-pesquisa`, etc.) que disparam um orquestrador; o orquestrador distribui trabalho para subagentes especializados em paralelo quando possível.

---

## Como usar

**Setup (1x):** passo a passo completo (Clarice key, Node, Doppler, `npm install`, link `data/` para o Google Drive da diaria.editor (#12359; era o OneDrive até 11/11/2026), `sync-sources`, skill `humanizador` — obrigatória, plugin `pr-review-toolkit` — opcional, MCPs, inbox editorial, `diaria-atualiza-audiencia`, sync de config `~/.claude` entre máquinas) vive em `docs/setup.md` — mova pra lá antes de rodar qualquer skill num clone novo.

**Para cada nova edição:**
1. `/diaria-edicao AAMMDD [--no-gates]` — roda as Etapas 1-4 em sequência (Pesquisa até o gate de Revisão); regenera `data/past-editions.md` (Stage 0) e drena o inbox editorial (`diariaeditor@gmail.com`, Stage 1) sozinho. `--no-gates` auto-aprova os gates humanos das Etapas 1-4. **A sessão termina no fim do Stage 4 (#6171).** Sequência do dia (#10943): `/diaria-edicao` → `/diaria-video-roteiro AAMMDD` (#12750) → `/diaria-video-montagem AAMMDD` (#11208) → `/diaria-publica AAMMDD` (#12591; alias `/diaria-publica-video`, #12620), que roda o horizontal, as Etapas 5 e 6 (lendo o `/diaria-5-publicacao`) e o vertical. **A ordem é obrigatória (#12588): a Etapa 5 não publica sem o link do vídeo no D1** (`check-video-before-publish.ts`, exit 3). Sem vídeo no dia: `set-d1-no-video.ts AAMMDD` e `/diaria-5-publicacao AAMMDD`. Roteiro e montagem são sessões próprias e não encadeiam (#5578). Detalhe: `docs/claude-md-uso-e-sessoes.md`.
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
**Post semanal da Stack:** `/diaria-stack [AAMMDD-da-segunda] [--publish]` (#11184) — texto próprio do post no Radar de Notícias Stack; termina APROVANDO o ciclo, e a task `Diaria-Circle-Stack-Weekly-Publish` envia na segunda 06:00 BRT (#11778). `--publish` envia na hora, só com confirmação do editor. Detalhe: `docs/claude-md-uso-e-sessoes.md`.
**Pacote semanal:** `/diaria-pacote-semanal [AAMMDD-do-sabado]` (#13022) roda retro + LinkedIn semanal + Stack + Claude em Dia (#15394) numa sessão, com seleção por clique compartilhada e um gate só; as quatro skills seguem como entrada isolada.
**E-mail semanal do Claude:** `/diaria-claude-semanal [AAMMDD-do-domingo]` (#14329), também no pacote (#15394; com `--no-gates` fica pendente): atualizações oficiais do Claude para assinantes (resumo + "como usar"), gate do editor, broadcast Kit `public: false` agendado para domingo 08:00 BRT; público Conselho e Núcleo (#14544), em `platform.config.json` → `kit_claude_semanal`; nunca pula semana.
**Série de verticais:** `/diaria-serie-vertical [--serie SLUG] [--episodio N]` ou `--avulso --nome NOME --pasta DIR` (#15382, #15393) — vertical do dia com uma versão de vídeo por rede, de uma série (`publishing.series`) ou avulso (`publishing.vertical_por_rede`), pela rota de corte avulso, com gate único; fora da edição, não encadeia. Detalhe: `docs/claude-md-uso-e-sessoes.md`.

**Fim do dia:** `/diaria-overnight [--dry-run]` — fora do fluxo de edição. Briefing interativo com o editor, depois resolve a fila sozinho até esgotá-la (PR → CI → auto-merge); unidades despachadas em ONDA, teto 10 worktrees (#6299, #10821) — só o MERGE segue serial. Ao final, code-review consolidado + relatório em `/relatorios` (#3714). Detalhe: `docs/claude-md-uso-e-sessoes.md`.

**Tasks agendadas:** agendar no `300`, não no app do Claude (#16570). Registro operacional em `docs/scheduled-tasks-registry.md` (#5344). Enumeração programática, fonte canônica sobre grep (#5408): `npx tsx scripts/lib/scheduled-tasks.ts --list` (tabela), `--json` ou `--desktop` (tasks do app desktop, #10811). Detalhe: `docs/claude-md-uso-e-sessoes.md`.

**Sessão supervisionada:** `/diaria-develop [AAMMDD] [--issues N,M] [--only A-E] [--dry-run] [--no-implement] [--serial]` — **superconjunto do overnight em escopo, não em modo** (#2636, #4319). Default `goal_policy=exhaust_all`: o backlog aberto inteiro em 4 ondas (bugs → bloqueadas → P0/P1 → resto), com gate antes da última; `blocked_only` restringe às cat. A–E. Roda **com o editor presente**, e é isso que o separa do overnight: perguntar é central e nunca continua sem o editor; ele desbloqueia ao vivo, a skill valida (#573) e leva ao merge em paralelo (teto 6, #2754; `--serial` desliga; issues que colidem em arquivo fundem num PR, #4319). Caps: desde #4319 os de re-varredura e profundidade de finding saíram do develop; o de **re-varredura** saiu também do overnight em #5272 (lá a parada vem do anti-livelock + guard de colisão editorial, nunca de contador, e sem teto de relógio: em dia sem edição a rodada não tem limite de horário); só o cap de **profundidade de finding** segue exclusivo do overnight. Detalhe: `docs/claude-md-uso-e-sessoes.md`.

**Só desbloqueio, sem implementar:** `/diaria-desbloqueia [--issues N,M]` (#6628) — lê corpo + TODOS os comentários antes de perguntar (`scripts/lib/issue-decisions.ts`), pergunta só o que a thread não resolve, grava a resposta como comentário e re-rotea (`route-issue.ts`). Ação que é comando: a sessão roda o comando que alcança e confere (#16208). Não implementa nem abre PR. Detalhe: `docs/claude-md-uso-e-sessoes.md`.

**Retomar edição interrompida:** se você sair do Claude no meio de uma edição, basta rodar `/diaria-edicao {mesmo-AAMMDD}` de novo. O orchestrator detecta quais stages já completaram (via arquivos em `data/editions/{AAMMDD}/`) e retoma de onde parou. Se um stage foi interrompido no meio (antes de gravar seu output), ele só re-executa aquele stage, não o pipeline inteiro.

Outputs ficam em `data/editions/{AAMMDD}/` (ex: edição `260418/`) com sufixos numéricos por stage (`01-*`, `02-*`, etc.).

---

## Pipeline

**Todas as etapas implementadas** (6, #1694): 1 Pesquisa → 2 Escrita → 3 Imagens → 4 Revisão (gate humano) → 5 Publicação → 6 Agendamento (gate humano, parada única #8205). Scripts/subagentes/outputs por etapa em detalhe: `docs/pipeline-detail.md` — fonte viva é o playbook `.claude/agents/orchestrator-stage-N-*.md` de cada etapa.

**Revisão fora do terminal (mobile) é só pipeline DIÁRIO** (Studio, #3636) — o digest MENSAL ainda depende 100% do Drive sync (`scripts/drive-sync.ts`/`scripts/oauth-setup.ts`, **não são código morto**, checar `/diaria-mensal` antes de mexer). Reports Drive sync foi descontinuado (#3713). Detalhes: `docs/pipeline-detail.md`.

---

## Regras invariáveis (consultar `context/editorial-rules.md`)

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
- **D1/D2/D3 no Instagram são carrossel de 5 slides fixos (capa + 3 parágrafos + CTA), nunca post estático de 1 imagem (#6005 Parte B).** Exceção em teste desde a 261224: o Instagram alterna carrossel de vídeos, vídeo único (Reels) e o atual entre D1/D2/D3, produzidos depois do gate 4 e aprovados no `/diaria-carrossel` (#16273, `docs/carrossel-narrativo.md`); sem aprovação sai o atual. O `social-writer` escreve `## d{N}` (legenda) e `## d{N}-cards` (exatamente 3 parágrafos, 1 por card, #12094). Publish tudo-ou-nada: faltando qualquer slide, cai pro post de imagem única. No LinkedIn os slides saem como documento PDF (#12584). Tipografia fixa Georgia 62px, ancorada no topo (#6078): branco embaixo de parágrafo curto é respiro, não falha, e o auto-size `fillingFontSize` segue no carrossel SEMANAL (#5330); **parágrafo que não cabe é REESCRITO, nunca encolhido nem truncado** — o invariante `carousel-text-overflow` (Stages 2 e 4, #6439) barra antes do gate. Detalhe: `docs/claude-md-email-e-publicacao.md`.

## Princípios operacionais invariáveis

- **Achado vira ISSUE, não implementação (19/09/2026).** Pedido direto do editor: *"prefiro separar os processos em 2 etapas: (1) criar issue e (2) resolver isso. esta segunda etapa só deve ser executada quando eu pedir explicitamente."* Encontrar um problema — em qualquer contexto, inclusive no meio de outra tarefa — termina em **issue aberta com prioridade e para ali**. Não abre worktree, não escreve código, não abre PR.

  **Pergunta de viabilidade não é autorização.** "É possível ajustar isso?", "dá pra fazer X?", "por que isso acontece?" pedem **diagnóstico + issue**, nunca implementação — é justamente a forma em que o editor explora antes de decidir, e executar ali tira dele o ponto de decisão sobre *se* aquilo deve ser feito e com que prioridade. (Incidente que motivou: pergunta sobre a verbosidade das mensagens do Hermes respondida com 3 scripts alterados e a PR #8454 aberta, nada pedido.)

  **Plan mode não é exceção** — aprovar um plano autoriza **aquele plano**. Plano de investigação não se estende ao que a investigação revelar; achado novo durante o plano vira issue.

  **Só executa com pedido explícito nesta conversa** ("implementa", "ataca a #N", "resolve isso") — ou dentro de fluxo que já É de execução por definição: `/diaria-overnight`, `/diaria-continuo`, `/diaria-develop`, `/diaria-edicao` e demais skills de pipeline, onde o próprio ato de invocar a skill é o pedido. **Na dúvida entre "pediu pra consertar" e "perguntou sobre", é issue**: o custo de uma issue a mais é trivial, o de um PR não pedido não é.

  **Relação com os princípios vizinhos:** não revoga "Perguntar é exceção" abaixo (que trata de DETALHES de um trabalho em curso — ali o default segue sendo agir e registrar a premissa) nem "Atacar todas as issues que dá pra atacar autonomamente" (que descreve as rodadas autônomas, já cobertas pela exceção acima), nem o auto-merge do #5251 — aquele governa o que fazer com uma PR **que já existe legitimamente**; este governa se ela chega a existir. A fronteira nova é anterior às três: o que autoriza o trabalho a existir.

- **Perguntar é exceção (#5321, 15/08/2026).** Pedido direto do editor: "faça menos perguntas — confio em você." Até esta data a regra existia caso a caso (Regra 1 do overnight, "nunca perguntar se deve criar issue" abaixo, o auto-merge do #5251, `attack_order` do #4498) — sempre conquistada depois de um incidente de fricção repetida. A partir daqui é política geral, vale pra **toda** superfície nova (skill, gate, agent prompt, sessão interativa) sem precisar de incidente próprio pra ser aplicada: **agir com premissa declarada é o padrão; perguntar é a exceção que precisa se justificar.**

  Só pare para perguntar quando **pelo menos um** destes critérios for verdadeiro:
  1. **Irreversível para terceiros** — e-mail já entregue, post publicado em conta pública, dado apagado sem backup. (Rascunho, agendamento 24h+ à frente, arquivo local versionado → **não** conta: é reversível.)
  2. **Trade-off editorial genuíno** — duas opções que mudam a experiência do LEITOR e cuja escolha não está documentada em lugar nenhum (mesmo critério de `precisa-resposta` do overnight / cat. C do develop).
  3. **Gasto real acima do trivial** — crédito de API pago, envio que consome quota, dinheiro.
  4. **A resposta muda materialmente o trabalho** — leituras diferentes produzem entregas diferentes, não só um detalhe cosmético.

  Fora disso: **decidir, registrar a premissa, seguir.** O registro (log, comentário na issue, linha no relatório, banner no terminal) substitui a pergunta — o editor revisa depois em vez de destravar antes.

  **Corolários:**
  - **Ambiguidade não é motivo para parar.** Fazer tudo que não depende da resposta, aplicar o default no que depende, e dizer no fim o que foi assumido.
  - **Pergunta cuja resposta é sempre a mesma vira default automático** (o que o #4498 fez com `attack_order`). Se uma pergunta saiu com a mesma resposta 3 vezes seguidas, ela é dívida, não gate.
  - **Confirmação pós-sucesso é proibida** — já é a regra de merge desde o #5251 (ver abaixo); vale para qualquer "terminei X, quer que eu faça o passo seguinte óbvio?".
  - **Nunca perguntar por educação/checagem de humor** ("quer que eu continue?", "faço agora ou depois?", "posso criar a issue?", "quer que eu siga?", "posso prosseguir?", "devo atacar as demais?"). A forma correta não é só o silêncio — é a substituição: informar o que vai ser feito em vez de pedir permissão para fazer ("Sigo para #X e #Y" no lugar de "quer que eu siga nelas agora?", #5721).

  **Não afeta:** os dois gates humanos de projeto da diária (Stage 4 revisão, Stage 6 agendamento — critério 1/2), o guard mecânico do overnight pós-briefing (Regra 1, já implementa esta política nesse fluxo), nem os gates de segurança do #738 (MCP indisponível) e #3938 (`AskUserQuestion` falhando) — parar por falha de infra não é "fazer pergunta". Inventário completo: #5321. No Stage 6 a parada é UMA só desde #8205.

- **Nunca correr risco de ToS.** Qualquer automação de sites de terceiros (ChatGPT, Bing, Leonardo.ai, LinkedIn via puppeteer, etc.) via browser automation, scraping ou reverse-engineering de endpoints não-oficiais está **descartada por padrão**. Prefira: (a) API oficial com key, (b) free tier de plataforma que permita uso automatizado, (c) modelo local. Claude in Chrome **é aceitável** em sites onde o usuário está logado pessoalmente e o uso reflete interação humana natural (Beehiiv/LinkedIn post scheduling — volume baixo, ações editoriais, ToS aceitam uso de ferramentas de terceiro). **Nunca** em scale ou pra scraping.

- **NUNCA trocar a conta claude.ai pela API (#5608, 17/08/2026).** Toda sessão de Claude Code deste projeto — task agendada, headless, worktree de subagente, CI — autentica pela **assinatura claude.ai**. Nenhum caminho de execução pode acabar autenticando pela API pay-per-token, e isso vale **independente de haver crédito** na conta de API. Dois motivos, e o segundo é o que morde: (1) **custo** — a assinatura já está paga e uma rodada de edição consome dezenas de milhões de tokens; (2) **capacidade** — autenticar pela API **desabilita os conectores claude.ai**, e o Gmail é conector nativo do qual o Stage 0 depende, então mesmo com crédito infinito a pipeline não funciona por esse caminho. **Corolário, que é onde o erro tenta acontecer:** ao ver `Credit balance is too low`, a leitura correta **nunca** é "colocar crédito" nem "configurar uma key" — é *"alguma fonte de auth está fazendo o CLI preferir a API; remova-a do ambiente"*. A distinção que fica: **script que chama a API da Anthropic direto pode usar `ANTHROPIC_API_KEY`** (`geo-citation-monitor.ts`, `audit-context-tokens.ts` — por isso a var vive legitimamente no `.env`); **sessão de Claude Code, nunca** — ver `CLAUDE_CLI_STRIPPED_ENV_VARS` em `scripts/edicao-agendada/run-scheduled-edicao.ts`, que filtra as vars antes do spawn porque o unit systemd carrega o `.env` inteiro (#5114). **A variante de gateway de terceiro entra na mesma proibição (#6714, achado 29/08/2026):** `ANTHROPIC_BASE_URL=https://…` + `ANTHROPIC_AUTH_TOKEN=<key>` apontando pra OpenRouter/gateway — paga por token e desabilita os conectores claude.ai igual à key crua, e o guard remove as DUAS do ambiente do CLI (a `BASE_URL` também sozinha: residual, faria o CLI enviar o login claude.ai pro host de terceiro). `export` persistente no shell em vez de escopado a um subprocesso (como o `hermes/scripts/claude-delegate.sh` faz) é o padrão de erro que contamina toda sessão do terminal. Piloto encerrado: docs/lane-glm.md (#10387).

- **Zero custo recorrente** como princípio editorial. Preferir: free tier oficial > API pay-per-call baixo custo > assinatura fixa. Escolhas acima de ~$50/ano precisam justificativa concreta. **Sem teto de aquisição por assinante desde 260814 (#5235/#5236, revoga o teto do #4466)** — "o custo ranqueia, não reprova" (`MONTHLY_BUDGET_FLOOR_BRL`, `scripts/lib/cac.ts`). A unidade de qualidade é **LEITOR**, não assinante ATIVO (`leitor-v1`, CTR real calculado à mão, nunca `stats.click_rate` da Beehiiv): `scripts/lib/leitor.ts` e `docs/definicao-leitor.md`. Caps Brevo removidos (#6793): risco assumido, não relaxamento do princípio; alarmes intactos. Detalhe: `docs/claude-md-operacao.md`.

- **Crawlers de IA ficam liberados nas nossas superfícies (260803).** GPTBot, ClaudeBot, CCBot, Google-Extended, Bytespider e afins podem ler o conteúdo público do projeto. Estado atual dos `robots.txt` (Workers de curadoria vs. apex `diar.ia.br`/Beehiiv), e por que reabrir via Worker não funciona se o bloco gerenciado da Cloudflare reaparecer: `docs/ai-crawlers-policy.md` (#5120, #5641, #6935).

- **Pipeline reproducible**: mudanças em agent prompts, config ou scripts devem ser committed + testadas; nunca rodadas direto de stash ou memória.

- **Comentário novo em `scripts/` diz o que o código não mostra** (armadilha, porquê, unidade, modo de uso); a história do incidente fica na issue, citada pelo número. Só texto novo: não encurtar o que existe, sem trava na CI (#16523).

- **Sync de código no início de cada edição (#2686).** O Passo 0 de `/diaria-edicao` roda `npx tsx scripts/sync-code.ts` antes do Stage 0: branch != master → checkout master antes; fetch + `merge --ff-only` direto; só stasha se o ff recusar, e só os caminhos que colidem (#9925; recusa não parseável cai no stash amplo — conferir `git stash list`). O stash fica SEMPRE preservado — `git stash pop` automático foi removido (#8719), a recuperação é manual. Se o ff recusa com `platform.config.json` editado, NADA é stashado e o código segue defasado (`protected_config_dirty`, #9276). **Fail-soft:** falha de sync vira warning, nunca bloqueia; só no início, idempotente em resume. Detalhe: `docs/claude-md-operacao.md`.

- **Data da edição é sempre explícita.** Skills `/diaria-*` que aceitam `AAMMDD` **nunca** inferem de `today()` nem da edição mais recente em `data/editions/`. Sem data, aplicar o default **D+1** e imprimir o banner `Data não informada — assumindo {AAMMDD} (D+1). Passe AAMMDD explicitamente para outra edição.` — nunca parar pra confirmar (#5321). **O D+1 sai de `npx tsx scripts/edition-date.ts` (`--banner` já imprime a linha), nunca da data do contexto, que é UTC e entre 21h e 00h BRT gera D+2 (#15128).** O que exige confirmação humana é a AÇÃO (gates dos Stages 4 e 6), não a data.

  Exceção (#583): `/diaria-2-escrita` a `/diaria-6-agendamento` aceitam AAMMDD opcional — rodar `npx tsx scripts/lib/find-current-edition.ts --stage N`: 1 candidata → assumir com info log; 0 → erro; ≥2 (#5321) → assumir a mais recente (`candidates[candidates.length - 1]`) com banner listando as demais. Stage 1 não muda — cria a edição.

- **Edição é sempre D+1.** A pesquisa (Etapa 1) é rodada no dia *anterior* à publicação — a data da edição é sempre **amanhã** (`today + 1 dia`), não hoje. Exemplo: se a rotina roda em 2026-04-26, a edição é `260427`. Isso vale para chamadas automáticas (CI, automação) e para chamadas manuais sem data explícita. Quando o usuário passar a data explicitamente, usar a data informada sem ajuste.

- **Skills `/diaria-N-*` invocadas isoladamente NUNCA encadeiam pro próximo stage (#5578).** O editor roda os stages individualmente de propósito (intercalando `/clear` entre eles, para medir custo/tokens isolados por stage via `capture-stage-usage.ts`) — e Stage 5/6 têm efeitos reais e não-reversíveis por engano de fluxo (dispatch de posts, agendamento). Isso vale **independente do que o texto do playbook do stage dissesse** — mesmo quando o próximo stage não tem instrução explícita de encadear, é fácil manter "momentum de pipeline" por inércia. O agente deve reconferir a fronteira em **CADA** transição de stage (não só na primeira): se a invocação original foi uma skill standalone (`/diaria-N-*`), parar ao fim daquele stage, escrever o sentinel, apresentar o resumo, e sugerir o próximo comando — nunca ler o playbook do stage seguinte. `/diaria-edicao` (via `orchestrator.md`) encadeia as Etapas 1-4 entre si, mas **nunca cruza a fronteira pós-gate-4** (#6171, ver `.claude/skills/diaria-edicao/SKILL.md` §"Fronteira de contexto pós-gate 4") — Etapa 5/6 sempre rodam numa sessão nova, mesmo vindo de `/diaria-edicao`; entre o gate 4 e a Etapa 5 entram `/diaria-video-roteiro` e `/diaria-video-montagem` (standalone, não encadeiam) e `/diaria-publica` (#10943, #11209, #12620) (histórico do incidente que motivou: `docs/claude-md-historical-incidents.md#princ-5578-encadeamento-260818`). Exceções, ambas fusões explícitas de invocação: `/diaria-5-publicacao` encadeia pra Etapa 6 (#7983), e `/diaria-publica` roda as Etapas 5 e 6 entre o horizontal e o vertical (#12591).

- **Atacar todas as issues que dá pra atacar autonomamente.** A mandato anterior de "autonomia ampla" se aplica a issues também: revisar a fila aberta, identificar quais não têm bloqueio externo (allowlist, conta de terceiro, decisão editorial específica), e atacar até o fim — Tier A + Tier B quando a direção da issue é clara. Issues com trade-off real (escolha entre opções genuinamente equivalentes que afetam usuários finais) ainda merecem consulta. Bloqueio externo verdadeiro (precisa do editor abrir conta, mexer em allowlist GitHub, dar input de produto que não foi documentado) → comentar na issue com o que falta e pular. Tudo mais: avançar.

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

- **Decisão de próxima wave da migração Clarice consulta dashboard, não memória (#1172).** Fetch `https://clarice-dashboard.diaria.workers.dev/api/campaigns?limit=5` (lista, horário e saúde das últimas waves); nunca a memória da sessão. Detalhe: `docs/claude-md-email-e-publicacao.md`.

- **Verificar emails no MillionVerifier antes de enviar cohorts não-assinantes (#1297, #2857, #2886).** Antes do 1º envio de wave com não-assinantes: `npx tsx scripts/verify-emails-mv.ts --cycle {conteúdo}-{envio} --cohort {cohort}` (default `ex-assinantes`; nunca `assinantes-ativos`; `--input` legado aborta). Contato já verificado nunca é re-verificado. Cadeia completa do ciclo: docstring do script. Sem isso, bounce de 5–10% degrada a reputação do IP/domínio. Detalhe: `docs/claude-md-email-e-publicacao.md`.

- **Créditos MillionVerifier NÃO são um gargalo (decisão do editor, 260812).** A verificação sob demanda da rampa (`clarice-mv-ondemand.ts`, #4659) é escolha de desenho, não limite: cohort não verificado é "ainda não processado", nunca impeditivo. Re-derivar o saldo (endpoint `credits`) antes de citar. Detalhe: `docs/claude-md-email-e-publicacao.md`.

- **Rate limit da Brevo é 100 requisições/HORA, por CONTA (#5215/#5219, não reabrir sem novo dado da Brevo).** Varia por família de endpoint; 2ª key da mesma conta não isola quota (`BREVO_CLARICE_API_KEY`/`BREVO_DIARIA_API_KEY` são contas distintas). Detalhe: `docs/brevo-rate-limits.md`.

- **Kit sempre pela API v4, nunca pelo conector MCP do Kit (#15273).** O MCP exige plano pago e recusa. Inscritos, forms, tags, broadcasts e sequências saem de `https://api.kit.com/v4` com a chave do `.env` da conta certa: diária `KIT_API_KEY`, cursos `KIT_CURSOS_API_KEY` (`platform.config.json` → `kit_cursos`). Inscritos de um form dos cursos (página de inscritos): `npx tsx scripts/list-kit-cursos-inscritos.ts [--form ID] [--out data/…]`; a saída tem dado pessoal, só stdout ou `data/`.

- **MCP indisponível = fail-fast, nunca stall (#738).** Se qualquer chamada `mcp__*` retornar erro de disconnect/unavailable (ou se um `<system-reminder>` do runtime indicar que um MCP ficou offline durante a sessão), o comportamento correto é **imediatamente**: (a) parar o stage atual, (b) renderizar halt banner via `npx tsx scripts/render-halt-banner.ts --stage "{N} — {nome}" --reason "mcp__{servidor} desconectado" --action "reconecte e responda 'retry', ou 'abort' para abortar"` (#737), (c) aguardar resposta explícita antes de qualquer ação adicional. **Nunca aguardar passivamente.** Sistema reminders sobre MCP devem ser tratados como mensagem de erro do usuário, não como contexto ignorável. Stall silencioso > 60s é inaceitável — aplica-se a todos os MCPs: clarice, gmail, claude-in-chrome, Google Drive. Detalhes por stage: Stage 0 depende de gmail; Stage 2 depende de clarice; Stage 5 depende de gmail (Chrome só pro teste pela UI do Kit, com fallback). **Beehiiv fora da lista (#11225):** é só arquivo histórico — conector fora do ar é warn, nunca halt. **Outras paradas inesperadas** (subagent error/timeout, exception não-tratada, ratelimit persistente, loop verify→fix esgotado): mesma regra — render halt banner com motivo + ação específica antes de aguardar input.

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
- **Mix vigente: Opus 5.6 e Sonnet 5.6 (#16181, 22/12/2026, a pedido do editor, troca de versão sem revisar família nem effort; o mix nasceu no #9003, que revisa o #8941 onde diverge)** — todo `model:` é ID pinado (`claude-opus-5-6`, `claude-sonnet-5-6`, `claude-haiku-5-5`; nunca alias), com `effort` explícito — guard em `test/model-mix-no-sonnet-medium-8941.test.ts`. A atribuição por agente vive no frontmatter de cada um (lista, custo e eval: `docs/claude-md-operacao.md`). **Agents dedicados (#9081):** o Agent tool não tem `effort` e um `general-purpose` herda o do turno, por isso as rodadas autônomas usam `dev-implementador`/`dev-fixer`/`dev-revisor` (`claude-sonnet-5-6`/`medium`: o `dev-fixer` adotado em 14/12/2026 depois de 1 semana de teste, #14969; `dev-implementador` e `dev-revisor` adotados em 22/12/2026 depois de 1 semana de teste, antes `claude-opus-5-5`/`medium` #9530, remedição em 2 semanas, #15242/#15243/#15663) e os dispatches ad-hoc usam `adhoc-opus-low` para texto (anual, artigo especial, mensal-apoiadores) e `adhoc-opus-medium` para leitura/julgamento em overnight/develop (#9526). `effort:` no frontmatter de SKILL.md é honrado (#9124); `model:` vale só pelo resto do turno (volta ao modelo da sessão no próximo prompt; com `context: fork` vale pro subagente).
- **Histórico (Sonnet 5 #2745, Opus 5 #4042, #8941):** superado pelo mix vigente acima; detalhe em `docs/model-mix-historico.md`.
- **Haiku 5.5 `medium`** (#16650) — `source-researcher`, `discovery-searcher`, `research-reviewer`. Dedup, Clarice, imagem, link-verifier, categorizer, drive-sync, inbox-drain e eia-composer (#1111) viraram scripts TS.
- **Subagentes ad-hoc (`general-purpose`) SEMPRE com `model` E `effort` explícitos (#2019/#8941)** — sem override, sessão em modelo só-thinking quebra com `400 'thinking.type.disabled' is not supported`; se aparecer, retry com `model`/`effort` explícitos.

---

## Estrutura

```
.claude/
  agents/         # subagentes (1 arquivo = 1 subagente)
  skills/         # slash commands invocáveis (1 diretório com SKILL.md = 1 skill)
  settings.json   # permissions, hooks
.mcp.json         # MCPs: clarice, google-ads (opcional), doppler (Kit só pela API v4, #15724) (lista real: `.mcp.json`) — Beehiiv/Gmail são conectores nativos claude.ai, não vivem aqui
context/          # carregado no system prompt → cacheado
  editorial-rules.md
  audience-profile.md   # gerado
  sources.md             # gerado de seed/sources.csv
  templates/
  publishers/            # roteiros Claude in Chrome por plataforma (Beehiiv, LinkedIn, Facebook)
  snippets/README.md     # spec do formato dos boxes de divulgação/CTA — só o README; conteúdo migrou pra data/snippets/ (#5227)
seed/sources.csv  # fontes cadastradas (a contagem vive no CSV, não aqui)
scripts/          # utilitários TypeScript (Node)
  lib/shared/     # genérico usado por diária E mensal (design-tokens, newsletter-styles) — NÃO importa de diaria/ nem mensal/
  lib/mensal/     # mensal-específico (monthly-*) — cruzamento com diária só via shared/
  lib/diaria/     # (futuro) diária-específico; raiz de lib/ = legado não-classificado, migra sob demanda
                  # Fronteira lint-enforced por test/lib-boundary.test.ts (#2747): import cruzado quebra o teste —
                  # a falha força a pergunta "isso devia ser genérico?" (aí move pra shared/ via git mv)
data/past-editions.md    # gerado (#1847: movido de context/ — regenera todo Stage 0, não cacheado)
data/editions/{AAMMDD}/  # outputs por edição (gate-facing no root, pipeline internals em _internal/)
data/snippets/            # boxes de divulgação/CTA reutilizáveis (#5227, migrado de context/snippets/) — conteúdo editorial, painel Caixas do Studio lê/escreve aqui; spec do formato continua em context/snippets/README.md (git-tracked)
data/reports/index.jsonl # registry file-based da superfície de Relatórios do Studio (#3714) — aponta pros relatórios já persistidos (edition-report.html, data/overnight|develop/{AAMMDD}/report.md), não os duplica
platform.config.json     # 45 chaves de topo em 23/10/2026 (cresce a cada canal; contar com `node -e` antes de citar) — newsletter/socials + canais reais (kit, kit_apoiadores, brevo_diaria, brevo_monthly, ...), não só o par newsletter/socials
```

---

## Estado atual

**Pipeline completo implementado** (6 etapas, #1694). Fluxo: Pesquisa → Escrita → Imagens → Revisão (gate humano pré-publicação) → Publicação (rascunho Kit + social agendado, auto) → Agendamento (parada única: e-mail de teste + Schedule, #8205). Gates: Stage 4 (revisão) e Stage 6 (agendamento).
