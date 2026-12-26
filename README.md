# diar.ia.br Studio

Pipeline Claude Code fim-a-fim para produção da newsletter **[diar.ia.br](https://diar.ia.br)** — cobertura diária de inteligência artificial em português. 6 etapas, com gate humano em duas delas (revisão e agendamento), zero custo recorrente de LLM (roda via OAuth da assinatura Claude).

## Stack

- **Runtime**: [Claude Code](https://claude.com/claude-code) CLI como orquestrador.
- **Linguagem**: TypeScript + Node 22.18 ou superior (recomendado: a versão do `.nvmrc`, a mesma da CI).
- **MCPs**: Clarice (revisão de PT-BR), Gmail (inbox editorial e e-mail de teste), Claude in Chrome (publicação web), Google Ads e Doppler (opcionais). A Beehiiv é só arquivo histórico desde o #11225: a conta segue com posts, site, estatísticas e assinantes arquivados, mas não envia e o pipeline não depende dela.
- **APIs**: Kit v4 (newsletter; o conector MCP do Kit não é usado, #15273), Brevo (edição diária para reativação e digest mensal), Google Gemini (tradução do É IA? e monitor GEO; imagens saem por assinatura, via Codex CLI e `agy`), Facebook Graph, Buffer (X e TikTok), YouTube (vídeos) e Google Drive (digest mensal e vídeo bruto).
- **Cloudflare Workers**: site, páginas públicas, votação do "É IA?", fila de agendamento social e dashboards (ver [Workers](#workers)).
- **CI**: GitHub Actions com typecheck, testes (em 4 shards) e smoke; cada Worker tem seu workflow de deploy.

## Quick start

```bash
git clone git@github.com:vjpixel/diaria-studio.git
cd diaria-studio
npm ci
claude                              # abre Claude Code neste diretório
/mcp                                # confirma MCPs conectados
/diaria-edicao AAMMDD               # data da edição (D+1); roda Etapas 1-4 (pesquisa até revisão/gate)
```

O clone sozinho não basta para produzir uma edição: faltam credenciais, o link de `data/` e os conectores. O passo a passo está em [`docs/setup.md`](./docs/setup.md).

## Produzir uma edição

A edição é sempre a do dia seguinte (D+1). Sequência de um dia normal, cada comando numa sessão nova:

1. `/diaria-edicao AAMMDD`: Etapas 1 a 4, até o gate de revisão.
2. `/diaria-video-roteiro AAMMDD`: roteiro do vídeo do D1, antes da gravação.
3. `/diaria-video-montagem AAMMDD`: montagem a partir do vídeo bruto.
4. `/diaria-publica AAMMDD`: vídeo horizontal, Etapas 5 e 6, vídeo vertical.

A Etapa 5 não publica sem o link do vídeo no D1 (#12588). Em dia sem vídeo, rode `npx tsx scripts/set-d1-no-video.ts AAMMDD` e depois `/diaria-5-publicacao AAMMDD`.

Se a edição for interrompida nas Etapas 1 a 4, rode `/diaria-edicao` com a mesma data: ela retoma da etapa em que parou. Nas Etapas 5 e 6, retome com `/diaria-5-publicacao` ou `/diaria-6-agendamento`.

### Edição diária

| Skill | O que faz |
|---|---|
| `/diaria-edicao AAMMDD [--no-gates]` | Etapas 1 a 4 (pesquisa até revisão). |
| `/diaria-1-pesquisa AAMMDD` | Etapa 1 (pesquisa, dedup, categorização e score). |
| `/diaria-2-escrita AAMMDD [newsletter\|social]` | Etapa 2 (newsletter e posts sociais em paralelo). |
| `/diaria-3-imagens AAMMDD [eia\|d1\|d2\|d3]` | Etapa 3 (É IA? e imagens dos destaques). |
| `/diaria-4-revisao AAMMDD` | Etapa 4 (pré-render e gate de revisão). |
| `/diaria-5-publicacao [all\|newsletter\|social] AAMMDD` | Etapas 5 e 6 sem os vídeos: dia sem vídeo, retomada ou retry de canal. |
| `/diaria-6-agendamento [AAMMDD]` | Etapa 6 isolada, para retomar o agendamento. |
| `/diaria-video-roteiro [AAMMDD]` | Roteiro de fala do vídeo (horizontal + 2 verticais). |
| `/diaria-video-montagem [AAMMDD]` | Transcrição, decupagem, checagem da fala, XML do Premiere e legendas. |
| `/diaria-publica AAMMDD [--so horizontal\|vertical]` | Publica os vídeos e, entre eles, roda as Etapas 5 e 6. Aliases: `/diaria-publica-video`, `/diaria-youtube` (só horizontal) e `/diaria-shorts` (só vertical). |

### Semanais, mensais e anuais

| Skill | O que faz |
|---|---|
| `/diaria-pacote-semanal [AAMMDD-do-sabado]` | Reúne numa sessão a retro, a newsletter do LinkedIn, o post da Stack e o Claude em Dia. |
| `/diaria-retro-semanal`, `/diaria-linkedin-semanal`, `/diaria-stack`, `/diaria-claude-semanal` | As quatro peças do pacote, isoladas. |
| `/diaria-serie-vertical` | Vídeo vertical de série ou avulso, com uma versão por rede. |
| `/diaria-mensal --cycle YYMM-MM [--no-gate]` | Digest mensal, enviado pela Brevo. |
| `/diaria-mensal-apoiadores --cycle YYMM-MM` | Divulga a retrospectiva do mês: página, e-mail aos apoiadores e redes. |
| `/diaria-manual-bolso`, `/diaria-voto-tema` | Guia do tema do mês e a votação que o escolhe. |
| `/diaria-anual` | Retrospectiva anual, em agosto e janeiro. |

### Manutenção e desenvolvimento

| Skill | O que faz |
|---|---|
| `/diaria-log [edition] [level]` | Lê `data/run-log.jsonl` para investigar erros. |
| `/diaria-source-health [fonte]` | Saúde das fontes cadastradas. |
| `/diaria-inbox` | Drena as submissões do inbox editorial. |
| `/diaria-refresh-dedup` | Regenera `data/past-editions.md`; obrigatório após publicação manual. |
| `/diaria-atualiza-audiencia` | Regera o perfil de audiência a partir do CTR e do formulário do onboarding. |
| `/diaria-develop` | Trabalha o backlog de issues com o editor presente. |
| `/diaria-overnight` | Resolve a fila de issues sozinho, depois de um briefing. |
| `/diaria-desbloqueia` | Só coleta as decisões que destravam issues; não implementa. |

A lista completa está em [`.claude/skills/`](./.claude/skills/).

## Arquitetura

Pipeline em 6 etapas, com gate humano em duas delas: Etapa 4 (revisão) e Etapa 6 (agendamento). No modo interativo, as Etapas 1 a 3 também param para o editor aprovar o resultado (`[gate]` no diagrama); `--no-gates` dispensa essas paradas.

```
Etapa 1  Pesquisa     source-researcher ×N || discovery-searcher ×M || É IA? (background)
                      → verificação de acesso → dedup → categorização → score
                      → 01-categorized.md [gate]

Etapa 2  Escrita      writer-destaque ×3 || social-writer || social-curto
                      → merge → writer-pool → humanizador ×2 → Clarice ×2
                      → 02-reviewed.md + 03-social.md [gate]

Etapa 3  Imagens      É IA? + imagem por destaque (Codex e `agy`) + carrosséis
                      → 01-eia.md + 04-d{1,2,3}-2x1.jpg + cards 4x5 [gate]

Etapa 4  Revisão      pré-render (HTML + upload de imagens + close-poll) → checagem de fatos
                      → resumo consolidado [gate humano]

Etapa 5  Publicação   rascunho do e-mail no Kit
                      || LinkedIn, Facebook, Instagram, Threads, X e TikTok agendados
                      || rascunho da Brevo diária
                      → revisão automática do e-mail de teste (loop)

Etapa 6  Agendamento  e-mail de teste + agendamento no Kit e na Brevo [gate humano]
                      → auto-reporter e relatório da edição
```

Outputs em `data/editions/{AAMMDD}/`. Scripts, subagentes e arquivos de cada etapa: [`docs/pipeline-detail.md`](./docs/pipeline-detail.md).

### Studio

`npm run studio` abre a interface web local (porta 4174 por padrão) para revisar edições, editar textos e acompanhar issues, métricas e relatórios fora do terminal. O acesso pelo celular está em [`docs/studio-ui-remote-setup.md`](./docs/studio-ui-remote-setup.md).

### Workers

| Diretório em `workers/` | Função |
|---|---|
| `site` | diar.ia.br |
| `arquivo`, `livros`, `cursos`, `artigos`, `retrospectiva` | Páginas públicas nos subdomínios |
| `poll` | Votação e leaderboard do "É IA?" (eia.diar.ia.br) |
| `onboarding-form` | Formulário do onboarding (formulario.diar.ia.br) |
| `linkedin-cron` | Fila de posts agendados (LinkedIn, Instagram e Threads) |
| `kit-events`, `meta-leads` | Webhooks do Kit e do Meta Lead Ads |
| `reativar` | Reativação de assinantes |
| `draft` | HTML publicado: prévia social, relatório da edição e prévia do digest mensal |
| `diaria-dashboard`, `brevo-dashboard` | Dashboards operacionais |
| `infra-watchdog` | Vigia da infraestrutura |

### Tarefas agendadas

Alarmes, envios e sincronizações recorrentes estão em [`docs/scheduled-tasks-registry.md`](./docs/scheduled-tasks-registry.md). Para listar pelo código: `npx tsx scripts/lib/scheduled-tasks.ts --list`.

## Desenvolvimento

```bash
npm test                  # suíte completa (node:test, mais de 3.800 arquivos)
npm run test:file -- F    # só o(s) arquivo(s) F, sob a mesma barreira (sem credencial, rede ou data/)
npm run typecheck         # tsc --noEmit
npm run smoke             # smoke test end-to-end com fixture
npm run sync-sources      # regenera context/sources.md de seed/sources.csv
npm run validate-feeds    # valida feeds RSS das fontes cadastradas
npm run studio            # interface web local
```

CI automática em push/PR — ver [`.github/workflows/ci.yml`](./.github/workflows/ci.yml).

### Contribuir

1. Branch por feature/fix.
2. Push + PR (template em [`.github/pull_request_template.md`](./.github/pull_request_template.md)).
3. CI verde e review sem achado pendente são requisitos para o merge. PR de bugfix exige teste de regressão.
4. Toda issue leva uma prioridade (`P0` a `P3`) além do tipo.

## Estrutura

```
.claude/
  agents/         # subagentes (1 arquivo = 1 subagente)
  skills/         # slash commands (/diaria-*)
  settings.json   # permissions, hooks
.github/
  workflows/                 # CI, checks de PR e deploy dos Workers
  pull_request_template.md
.mcp.json                    # MCPs: clarice, google-ads, doppler (Gmail é conector do claude.ai; Claude in Chrome, extensão)
context/                     # contexto dos agentes, lido sob demanda
  editorial-rules.md
  audience-profile.md        # gerado
  sources.md                 # gerado de seed/sources.csv
  templates/
  publishers/                # roteiros Claude in Chrome
scripts/                     # utilitários TS (Node)
  lib/                       # módulos compartilhados
workers/                     # Cloudflare Workers
hermes/                      # skill e scripts do agente Hermes (fila técnica)
test/                        # testes + fixtures
  fixtures/edition-sample/   # fixture pro smoke test
seed/sources.csv             # fontes cadastradas (a contagem vive no CSV)
data/                        # outputs e caches (gitignored)
  past-editions.md           # gerado (#1847: movido de context/ — regenera todo Stage 0)
  editions/{AAMMDD}/         # outputs por edição
  run-log.jsonl              # log estruturado
  sources/{slug}.jsonl       # saúde por fonte
docs/                        # setup, runbooks e registros de decisão
platform.config.json         # configuração do pipeline
CLAUDE.md                    # instruções do projeto (lidas pelo Claude)
```

## Status

Pipeline fim-a-fim funcional (6 etapas, #1694). O editor aprova a revisão (Etapa 4) e o agendamento (Etapa 6); a publicação nas plataformas sai automática. Roadmap ativo via [issues P0–P3](https://github.com/vjpixel/diaria-studio/issues).

## Documentação

- [`CLAUDE.md`](./CLAUDE.md) — instruções do projeto (lidas automaticamente pelo Claude Code).
- [`context/editorial-rules.md`](./context/editorial-rules.md) — regras editoriais invariantes.
- [`docs/setup.md`](./docs/setup.md) — setup de uma máquina nova.
- [`docs/README.md`](./docs/README.md) — índice de toda a documentação.
- [`docs/bug-heatmap.md`](./docs/bug-heatmap.md) — heatmap de bugs por stage (regenerado semanalmente, #1014). Use labels `stage-{0..5}`, `stage-publish`, `stage-research` em issues bug pra alimentar.
- [`.claude/agents/`](./.claude/agents/) — subagentes do pipeline.
- [`.claude/skills/`](./.claude/skills/) — slash commands invocáveis.
