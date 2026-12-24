# Acesso programático ao GA4 (#5248)

Estado do acesso à Google Analytics Data API v1beta para a propriedade
`Diaria` (passo a passo em `docs/ga4-data-api-setup.md`). Fecha a decisão registrada na issue #5248: "GA4 está
coletando → consertar e ingerir via Data API (cota gratuita)".

## Identificadores (confirmados ao vivo, 16/08/2026)

| O quê | Valor |
|---|---|
| Propriedade GA4 | `Diaria` |
| Property ID | `516813959` |
| Measurement ID | `G-SGXBD0R9CD` |
| Stream | Web único, URL `https://diaria.beehiiv.com` |
| ID de fluxo (stream) | `13159305621` |
| Container GTM | `GTM-TC8C65ZN` (confirmado: **não** carrega a tag de config GA4 — a instalação do GA4 não passa pelo GTM, é a integração nativa do stream) |

## Por que Data API, não Universal Analytics/GTM

GA4 já coleta (dado real confirmado: 2,4 mil usuários ativos/ano, 7,2 mil
visualizações — ver issue #5248). O que falta é **ingerir** esse dado no
repo em vez de só olhar o painel manualmente. A Data API (`runReport`) tem
cota gratuita generosa e cobre exatamente o caso de uso: comportamento
pós-clique na home hospedada (`diaria.beehiiv.com`, custom hostname da
Beehiiv, fora da zona Cloudflare que o `ai-referrer-log.ts` cobre).

## Auth e credenciais

A ingestão viva é `scripts/ga4-sync.ts` (task `Diaria-GA4-Sync`), que reusa o
OAuth de `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` (escopo
`analytics.readonly`, `scripts/oauth-setup.ts`). Só precisa de
`GA4_PROPERTY_ID` (`516813959`; não confundir com o Account ID `378028168`,
#5625). Passo a passo: `docs/ga4-data-api-setup.md`.

A implementação alternativa (`scripts/ga4-ingest.ts` e a lib, com as vars
`GA4_CLIENT_ID`, `GA4_CLIENT_SECRET` e `GA4_REFRESH_TOKEN`) nunca gravou
snapshot e foi removida na #16520.

## Integração futura com `cac-report.ts` — deliberadamente fora de escopo

`data/aquisicao/spend.csv` (consumido por `scripts/cac-report.ts` via
`scripts/lib/cac.ts`) modela CUSTO por canal/mês. O snapshot GA4
modela comportamento pós-clique (sessões/pageviews/usuários) — uma
dimensão diferente, sem schema decidido ainda para cruzar com o CAC
report. Por isso o output é um snapshot solto em `data/ga4-cache/`, não
uma escrita direta em `spend.csv` ou em qualquer insumo do CAC report.
Cruzar os dois é trabalho de uma issue futura, não decidido por esta.
