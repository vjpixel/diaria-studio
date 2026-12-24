# workers/artigos

Hosting de artigos especiais avulsos da diar.ia.br em
`https://especial.diar.ia.br/{ano}/{slug}/`. Servindo no subdomínio
dedicado `especial.diar.ia.br` via `custom_domain = true` — o mesmo
mecanismo comprovado de `livros.diar.ia.br` e `cursos.diar.ia.br`.

**Desde #7030: script + assets (era *static assets* puro).** Os Artigos
Especiais (não as páginas de entidade) mostram um TEASER público — abertura
+ 1ª seção nomeada — e o conteúdo completo fica atrás de um gate por apoio
(≥ um limiar de `apoio_nivel`), reusando o mesmo mecanismo do gate de
`workers/cursos` (#4052): KV de sessão (`ARTIGOS_APOIO_NIVEL`), cookie
assinado, rate-limit por IP. Ver "Gate por apoio" abaixo.

A raiz `diar.ia.br` continua 100% hospedada pelo Beehiiv Website Builder
v2, sem interferência. (A 1ª tentativa usou Workers Route clássica em
path da raiz; a rota nunca interceptou tráfego na zona de produção — ver
histórico no `wrangler.toml`. Não repetir esse caminho.)

## Estrutura

Cada artigo é um path dentro do subdomínio:

```
workers/artigos/public/{ano}/{slug}/index.html
```

Não precisa de rota nova por artigo — o roteador de assets resolve
sub-paths dentro do mesmo `custom_domain`.

## Gate por apoio (#7030)

Os Artigos Especiais publicados (`src/gated-articles.ts`) mostram um TEASER até a 1ª seção nomeada do artigo
(ponto de corte marcado no source, ver "Artigos publicados" abaixo)
e cortam o resto atrás de um convite — apoiar (`apoia.se/diaria`) ou
confirmar e-mail já-apoiador (`/gate`). O corte é NO SERVIDOR (o HTML
completo nunca chega no browser de quem não passou no gate) — mesmo
cuidado anti-cloaking/anti-"gate de mentira" do `workers/cursos` (#4052).

Mecanismo (reusa `scripts/lib/shared/*`, não reimplementa):
- `apoio-level-verify.ts` — lookup do nível de apoio via KV
  (`ARTIGOS_APOIO_NIVEL`, chave `apoio:{sha256(email)}` →
  `amigo`/`apoiador`/`mantenedor`/`patrono`), populado por
  `scripts/sync-artigos-apoio-kv.ts` a partir do CRM de Apoios (apoia.se) — mesmo cálculo de nível com
  carência de 1 mês do `sync-apoio-nivel-*` (#9300; antes espelhava o
  custom field `apoio_nivel` da Beehiiv, que deixava de fora quase todos).
- `session-cookie.ts` / `rate-limit.ts` — mesmos primitivos do `cursos`
  (cookie assinado 30 dias, 8 tentativas/IP/hora em `/gate/verify`).
- **Limiar "R$10/mês ↔ qual(is) nível(is)": DECIDIDO (02/09/2026, #7030)**
  — `["apoiador", "mantenedor", "patrono"]` (todos menos `amigo`), ver
  `scripts/lib/shared/apoio-gate-config.ts` (reexportado em `src/apoio-gate-config.ts`, #13994). Correspondência valor-em-R$ ↔ nível
  documentada em `scripts/lib/apoio-segments-canonical-kit.ts`.

Setup manual antes do 1º deploy (mesmo procedimento do `cursos`):
1. `wrangler kv namespace create ARTIGOS_APOIO_NIVEL` → colar o id em
   `wrangler.toml` (troca o placeholder `PLACEHOLDER_RODAR_WRANGLER_KV_NAMESPACE_CREATE`
   — enquanto ele estiver lá, `.github/workflows/deploy-artigos.yml` PULA
   o deploy automático de propósito, ver comentário no workflow).
2. `wrangler secret put COOKIE_HMAC_SECRET` (gerar: `openssl rand -hex 32`).
3. Rodar `scripts/sync-artigos-apoio-kv.ts` pra popular o KV — depois
   disso a task `Diaria-Artigos-Apoio-Kv-Sync` (diária, 10:17) mantém (#9300).

## Artigos publicados (não há artigo novo)

O Artigo Especial saiu dos níveis de apoio (#14533) e o código de produção foi
apagado no #16524: não há gerador de teaser, render de markdown nem probe. Os
artigos publicados seguem no ar, com o mesmo gate.

Para corrigir um artigo publicado, editar à mão os três arquivos, por PR:

1. `articles-src/{slug}.html` (fonte, com o marcador
   `<!-- ESPECIAL:GATE_CUT -->` no ponto de corte);
2. `public/{ano}/{slug}/index.html` (teaser: só o que vem antes do marcador,
   mais a CTA `especial-gate-cta`);
3. `src/{slug}-full.generated.ts` (conteúdo completo).

`test/artigos-publicados-gate-7030.test.ts` falha se o teaser vazar conteúdo
pago ou se o registro (`src/gated-articles.ts`) não cobrir as pastas. A
conferência de conteúdo só olha parágrafos `<p>` com mais de 80 caracteres:
título, lista, tabela, imagem e parágrafo curto não são verificados, conferir
à mão. O merge
em `master` dispara `.github/workflows/deploy-artigos.yml`; não rodar
`wrangler deploy` à mão. Para recuperar o gerador, ver o histórico do git
anterior ao #16524.

## Conteúdo novo com gate não vem para o repo (#16394)

O repo é público. Os três artigos acima ficam como estão; texto NOVO atrás de
gate vai para o KV (como a Retrospectiva), nunca para `articles-src/`, um
`*-full.generated.ts` ou o seed de cursos como curso fechado.
`test/gate-fonte-fora-do-repo-16394.test.ts` reprova.

## Índices por mês/tema — NÃO estão aqui, já existem em `arquivo.diar.ia.br` (#5125)

O escopo de #5125 também pediu "índice por mês" e "índice por tema" do
corpus. **As duas já existem em produção, num Worker diferente
(`workers/arquivo`), não neste:**

- Por mês: `https://arquivo.diar.ia.br/` (#4105) — todas as edições
  confirmadas, agrupadas por `YYYY-MM`.
- Por tema: `https://arquivo.diar.ia.br/temas/` (#4558 Parte A) — índice dos
  6 hubs temáticos publicados (`HUB_META`), cada um listando as edições que
  casam o tema.

Antes de construir uma 3ª página de índice aqui (ou em qualquer host novo),
rodar `npx tsx scripts/corpus-index-coverage-report.ts` (precisa do junction
`data/`) e ler `docs/corpus-index-status-5125.md` — o relatório cruza o
corpus confirmado contra os dois índices já existentes e mede cobertura real
(mês: 100%; tema: ~82% via os 6 hubs, na medição de 17/08/2026). Duplicar um
índice que já cobre o corpus contradiz a decisão registrada em #5125 (opção
C: produzir superfície que NÃO existe, nunca espelhar o que já existe em
host nosso).

## Páginas de entidade (#5125)

Além de artigos avulsos (`{ano}/{slug}/`), o host também serve páginas de
entidade — índice cronológico de menções a uma empresa/produto no corpus da
diária (`data/beehiiv-cache/posts/`), com síntese própria por menção. Path
próprio, gerado (não escrito à mão como os artigos avulsos):

```
workers/artigos/public/entidades/{slug}/index.html
```

Fonte de conteúdo: `scripts/lib/entities/{slug}.ts`. Gerar/regenerar:

```
npx tsx scripts/build-entity-page.ts --entity {slug}
```

Spec completa dos formatos (página de entidade + timeline temática, ainda
não implementada) e o critério anti-thin-content: ver docstring de
`scripts/lib/shared/entity-page.ts`. Mesma exigência manual de
`sitemap.xml`/`public/index.html` dos artigos avulsos —
`test/artigos-entidades-5125.test.ts` falha se uma entidade em
`public/entidades/` ficar fora dos dois.

## Notas

- KV (`ARTIGOS_APOIO_NIVEL`) + secret (`COOKIE_HMAC_SECRET`) só pro gate
  dos Artigos Especiais (#7030) — páginas de entidade e a home continuam
  100% estáticas, sem custo extra de invocação de script.
- Design system aplicado inline (cores/tipografia espelham
  `scripts/lib/shared/design-tokens.ts`).
- Nunca fazer deploy de arquivos de rascunho/preview dentro de `public/`
  — tudo ali é servido publicamente (o teaser gerado É o conteúdo
  público; o completo só sai embutido no bundle do script, nunca como
  arquivo estático).
- `public/sitemap.xml` e o link em `public/index.html` são mantidos à mão
  (#5126) — nenhum build script gera este Worker (é assets puro). Ao
  publicar um artigo novo, os dois PRECISAM ser atualizados no mesmo PR —
  `test/artigos-sitemap-5126.test.ts` falha se um artigo em `public/` não
  aparecer no sitemap.
