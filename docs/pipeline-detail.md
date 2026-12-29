# Pipeline — detalhe por etapa (scripts/subagentes/outputs)

Movido do `CLAUDE.md` na rodada de enxugamento do #8228. A fonte viva desse
detalhe são os playbooks `.claude/agents/orchestrator-stage-{0-preflight,
1-research,2,3,4,5,6}.md` — esta tabela é um resumo de referência rápida,
não a fonte canônica; se divergir do playbook, o playbook vence.

| # | Etapa | Subagentes / Scripts | Output |
|---|---|---|---|
| 1 | Pesquisa | N× `source-researcher` + M× `discovery-searcher` + `eia-composer` (em paralelo, É IA? em background) → `scripts/verify-accessibility.ts` → `scripts/dedup.ts` → `scripts/categorize.ts` → `research-reviewer` → `scorer` → `scripts/render-categorized-md.ts` | `01-categorized.md` → `_internal/01-approved.json` |
| 2 | Escrita | **`writer-destaque` × 3** (paralelo, #1158/#1451) + `social-writer` (#3991, reverte #3486 — texto único LinkedIn/Facebook/Instagram) + `social-curto` (#3992) em paralelo, todos a partir de `_internal/01-approved.json` → stitch + merge → humanizador × 2 → Clarice × 2 | `02-reviewed.md` + `03-social.md` |
| 3 | Imagens | É IA? gate (coleta `eia-composer` do background) + `scripts/image-generate.ts` × 3 destaques (Codex/agy por assinatura; API do Google como último recurso, #16277/#17649) + `scripts/gen-carousel-cards.ts` (#6005 Parte B — 3 slides de parágrafo + CTA do carrossel do Instagram por destaque) | `01-eia.md` + `01-eia-A/B.jpg` + `04-d{1,2,3}-2x1.jpg` + cards `04-d{N}-4x5.jpg` (sem 1:1 desde o #12226) + `04-d{N}-carousel-{p1,p2,p3,cta}-4x5.jpg` |
| 4 | Revisão (#1694) | pré-render técnico (HTML + imagens + upload Worker + close-poll) → resumo consolidado (destaques, títulos, lints, preview) → **gate humano pré-publicação** | `_internal/.step-4-done.json` + `_internal/newsletter-final.html` |
| 5 | Publicação (#1694) | Newsletter: `publish-newsletter-kit.ts` (Kit broadcast, #464). Social: `scripts/publish-facebook.ts` (Graph API × 3, `--schedule`) + `scripts/publish-linkedin.ts` (Worker queue + Make webhook × 3) + `scripts/publish-instagram.ts` (Worker queue `channel:"instagram"` × 3, `--schedule`) + `scripts/publish-threads.ts` (Worker queue `channel:"threads"`, `--schedule`, #3944 Parte B) + `scripts/prep-twitter-posts.ts` + Buffer MCP (X, #3994/#4103). Mais `scripts/brevo-diaria-stage5-dispatch.ts` (canal Brevo diária, segmento Pending/reativação — cria só o RASCUNHO, #5772) **em paralelo** → `review-test-email` (loop até 10×) | `_internal/newsletter-kit-published.json` + `_internal/05-review-kit.json` + `_internal/06-social-published.json` + `_internal/brevo-diaria-published.json` |
| 6 | Agendamento (#1694) | resumo → **parada ÚNICA** (e-mail de teste + agendamento, #8205) → `scripts/schedule-newsletter-kit.ts` (PATCH + GET de verificação) + `scripts/schedule-daily-brevo.ts` (mesmo `scheduled_at`, #5772) → auto-reporter → `send-edition-report.ts` | `_internal/newsletter-kit-published.json` (com `scheduled_at`) + `_internal/brevo-diaria-published.json` (com `scheduled_at`) + `_internal/edition-report.html` |

## Carrossel: texto próprio dos cards (#12094)

Desde o #12094 (decisão do editor, opção (a)), o `social-writer` escreve dois textos por destaque em `# Social`: `## d{N}`, a legenda corrida dos posts (LinkedIn, Facebook e Instagram leem só ela), e `## d{N}-cards`, os 3 blocos do carrossel (até ~260 caracteres cada, 1 negrito por bloco). `gen-carousel-cards.ts` e os invariantes `carousel-text-overflow` (Stages 2 e 4) e `carousel-cards-stale` leem `## d{N}-cards` pelo helper `extractCarouselCardsBlock` (`scripts/lib/extract-section.ts`); edição sem a seção (anterior ao #12094) cai na legenda, como antes. O fact-check, o lint de cifras (`lint-social-numbers.ts`), o autofix do fact-check e o lint channel-neutral cobrem as duas seções; `reorder-destaques.ts` renumera e move o `-cards` junto com o `## d{N}`; o preview social do gate mostra o texto dos cards à parte da legenda.

## Carrossel: manter a arte antiga por decisão do editor (#11210)

Quando o editor muda só o texto do `## d{N}` no gate 4 e quer manter o carrossel já gerado, ele registra a decisão em `_internal/carousel-keep-art.json` (`{"d2": "motivo", "d3": "motivo"}`; chaves `d1|d2|d3`, valor é o motivo, string não vazia). Para esses destaques, `carousel-cards-stale` e `carousel-text-overflow` viram warning citando o motivo (nunca silenciam), e `gen-carousel-cards.ts` não regera nem grava carimbo: o destaque sai em `skipped` e os slides existentes seguem valendo, enquanto os demais e o 4º post geram normalmente. A exceção só vale com a arte no disco: sem os 4 slides, o gerador trata o destaque como qualquer outro, o overflow continua error e `carousel-cards-missing` não muda. A chave é a posição (`d2`), não a história, por isso os scripts que movem destaques mantêm o arquivo (#11213): `reorder-destaques.ts` e `promote-to-destaque.ts` reindexam a exceção junto com os slides (a posição inserida pelo promote nasce sem exceção), e `swap-destaque.ts`/`swap-destaques.ts` apagam a exceção da posição que recebe outra história. Mexer nos destaques à mão, fora desses scripts, ainda exige conferir o arquivo. JSON malformado é error no `carousel-text-overflow` e aborta o `gen-carousel-cards.ts`. Helper: `scripts/lib/carousel-keep-art.ts`.

## Revisão fora do terminal (mobile) — só pipeline DIÁRIO (#3636, #3729)

O Studio (`npm run studio`, acesso remoto via Cloudflare Tunnel desde #3560)
cobre a revisão/edição dos outputs de cada etapa fora do terminal —
inclusive no celular. O Google Drive sync que cumpria esse papel antes do
Studio existir foi aposentado da edição **diária** (#3636); nenhuma etapa de
`/diaria-edicao`/`/diaria-N-*` invoca mais `scripts/drive-sync.ts`
automaticamente. **O digest MENSAL continua 100% dependente do Drive** —
`.claude/skills/diaria-mensal/SKILL.md` tem 4 call sites ativos de
`drive-sync.ts --mode push/pull` (Etapas 1, 2, 4 e 5), porque o Studio ainda
não cobre a revisão do fluxo mensal. `scripts/drive-sync.ts` e
`scripts/oauth-setup.ts` **não são código morto** — não remover nem tratar
como legado sem checar `/diaria-mensal` primeiro (achado #3729, review
consolidado 260719).

Desde #9964 o gate do Stage 4 também pode sair como **documento editável do
Claude Docs** (só a pedido do editor, resposta `doc` no gate, desde o #14116) (só o texto de `02-reviewed.md`/`03-social.md`, aditivo aos
previews HTML): `scripts/stage4-docs-sync.ts render` gera o markdown + a base
do merge (pendente até `confirm` quando o doc já existe), e `apply` puxa as
edições do doc de volta com merge de 3 vias que acusa conflito em vez de
sobrescrever; `check` confere antes do sentinel. Desde #10078 o editor edita
no doc durante o gate e o export do doc chega ao disco **uma vez só**, no
apply final do `sim` (o conector só devolve o export inline, então cada ida
ao disco é retranscrição); durante o gate, `status` (sem export) diz o que o
pipeline mudou desde o conteúdo do doc. `check-roundtrip` virou opcional e
`enable` religa um sync desligado com o mesmo critério. Fluxo no playbook
`orchestrator-stage-4.md` §4b step 3b / `orchestrator-stage-4-gate.md` §4d / §4e.

## Reports Drive sync — descontinuado (#3713)

`scripts/upload-report-to-drive.ts` e `scripts/sync-report.ts` (Google Doc em
`Work/Startups/diar.ia.br/relatorios/`) foram removidos — mecanismo
confirmado sem uso ad-hoc fora do fluxo de relatório de fim-de-trabalho, que
está migrando pra superfície própria no Studio (#3714, em progresso). Docs
já criados no Drive permanecem como estão (histórico), sem ação automática
sobre eles. A árvore de edições (`edicoes/{YYMM}/{AAMMDD}/`) segue no Drive
até arquivamento manual pelo editor (mover pra `_arquivo/`, #3713).
