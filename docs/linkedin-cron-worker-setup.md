# Cloudflare Worker `diaria-linkedin-cron` Setup

One-time setup pra ativar agendamento real de posts LinkedIn da diar.ia.br. Substitui a abordagem Make.com Data Store (que não funcionou — ver `feedback_make_searchrecord_mapping_unsolved.md` na memory). PC pode estar desligado — o cron roda na Cloudflare.

## Arquitetura

```
publish-linkedin.ts --schedule
        │
        │ POST /queue { text, image_url, scheduled_at, destaque }
        ▼
┌──────────────────────────────┐
│  diaria-linkedin-cron        │
│  (Cloudflare Worker)         │
│  ─ KV: queue:{uuid}          │
│  ─ cron */5 * * * *          │ ← a cada 5min
└──────────────────────────────┘
        │ scheduled_at <= now?
        │ se sim: POST {payload}
        ▼
┌──────────────────────────────┐
│  Make webhook                │
│  Scenario "Integration       │
│  LinkedIn"                   │
└──────────────────────────────┘
        │ Make → LinkedIn API
        ▼
   LinkedIn company page
```

## Pré-requisitos

- Conta Cloudflare ativa
- `wrangler` instalado globalmente (`npm i -g wrangler`)
- Make webhook do Scenario `Integration LinkedIn` funcionando (ver `make-linkedin-setup.md`)
- Token aleatório pra autenticar `POST /queue` (gera com `openssl rand -hex 32`)

## Passo 1 — Login Cloudflare

```bash
wrangler login
```

## Passo 2 — Criar KV namespace

```bash
cd workers/linkedin-cron
wrangler kv:namespace create LINKEDIN_QUEUE
```

Saída:
```
🌀 Creating namespace with title "diaria-linkedin-cron-LINKEDIN_QUEUE"
✨ Success! Add the following to your wrangler.toml:
[[kv_namespaces]]
binding = "LINKEDIN_QUEUE"
id = "abc123..."
```

Cole o `id` retornado em `workers/linkedin-cron/wrangler.toml` substituindo `REPLACE_WITH_KV_ID`.

## Passo 3 — Configurar secrets

```bash
# Token compartilhado entre Worker e publish-linkedin.ts
wrangler secret put DIARIA_TOKEN
# Cola um valor random hex 32 bytes (gera com `openssl rand -hex 32`)

# URL do webhook Make (Scenario A)
wrangler secret put MAKE_WEBHOOK_URL
# Cola a URL do seu Scenario (gerada no passo "Copiar URL" de make-linkedin-setup.md).
# Nunca cole/documente o valor real em texto commitado — #3903.

# Chave do webhook Make (header x-make-apikey). Obrigatória (#16388): sem ela
# o post vai para a DLQ sem chamar o Make.
wrangler secret put MAKE_WEBHOOK_API_KEY
# Cola o mesmo valor configurado no módulo Custom webhook do Scenario.
```

## Passo 4 — Deploy

```bash
cd workers/linkedin-cron
npm install
npm run deploy
```

Saída esperada:
```
Total Upload: ~10 KiB / gzip: ~3 KiB
Uploaded diaria-linkedin-cron
Deployed diaria-linkedin-cron
  https://diaria-linkedin-cron.diaria.workers.dev
Triggers
  - Schedule: */5 * * * *
```

## Passo 5 — Configurar a diar.ia.br

Em `.env` (gitignored, recomendado):

```bash
DIARIA_LINKEDIN_CRON_URL=https://diaria-linkedin-cron.diaria.workers.dev
DIARIA_LINKEDIN_CRON_TOKEN=<mesmo token que setou via wrangler secret>
```

Ou em `platform.config.json` → `publishing.social.linkedin.cloudflare_worker_url` (já preenchido). Token só vai em env (não commitar).

## Passo 6 — Testar

### 6.1 Health check

Sem o header, a resposta traz só `status` e `server_time` (#16388). Os campos da
fila (`queue_size`, `next_scheduled`) exigem o token:

```bash
curl -H "X-Diaria-Token: <seu-token>" https://diaria-linkedin-cron.diaria.workers.dev/health
```

Saída esperada:
```json
{
  "status": "ok",
  "queue_size": 0,
  "next_scheduled": null,
  "server_time": "2026-05-07T01:00:00.000Z"
}
```

### 6.2 Enfileirar um post de teste

```bash
curl -X POST https://diaria-linkedin-cron.diaria.workers.dev/queue \
  -H "X-Diaria-Token: <seu-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "text": "Teste do cron do LinkedIn — diar.ia.br",
    "image_url": null,
    "scheduled_at": "2026-05-07T01:35:00-03:00",
    "destaque": "d1"
  }'
```

Saída:
```json
{
  "queued": true,
  "key": "queue:abc-123-...",
  "scheduled_at": "2026-05-07T01:35:00-03:00",
  "destaque": "d1"
}
```

### 6.3 Verificar fila

```bash
curl -H "X-Diaria-Token: <seu-token>" \
  https://diaria-linkedin-cron.diaria.workers.dev/list
```

### 6.4 Aguardar cron

O cron roda a cada 5min. Quando `scheduled_at` chegar, o item é firado. Verifique:
- Logs do Worker: `wrangler tail` (em `workers/linkedin-cron/`)
- Logs Make: dashboard scenarios → execuções
- LinkedIn company page: post deve aparecer

## Como funciona no pipeline

`publish-linkedin.ts --schedule` decide route baseado em `scheduled_at`:

- Se `scheduled_at > now` E Worker URL+Token configurados: **POSTa pro Worker `/queue`**. Worker grava em KV. Cron fira na hora certa.
- Se `scheduled_at <= now` OU Worker não configurado: **POSTa direto pro Make webhook** (comportamento original — Make posta imediatamente).

Resume-aware: posts já com `worker_queue_key` em `06-social-published.json` são pulados na re-rodagem (status `scheduled`).

## Custos

Cloudflare Workers: a conta está no Workers Paid (fatura conferida pelo editor em 09/11/2026, #12533). Plano e uso de KV do mês contra a cota: `npx tsx scripts/cloudflare-plan.ts` (token sem Account › Billing › Read OU inválido/expirado: sai com exit 3 e não afirma plano; ação: conferir se o token é válido e dar a permissão a ele). As contas abaixo foram feitas na época contra os tetos do plano gratuito, que são os mais apertados; no Paid sobram com mais folga ainda:
- 100k requests/dia no Free (cron `*/5` = 288 fires/dia, sobra)
- Disparos de Cron Trigger não são cobrados por unidade, mas há limite de quantos triggers a conta pode configurar (conferir o número em developers.cloudflare.com/workers/platform/limits antes de citar)
- 1GB KV storage no Free (mais que suficiente)

Cron `*/5` consome ~8.640 fires/mês. Cada fire é 1 KV `list` (queue lookup) + 0–1 KV `delete` por item maduro = **288 `list`/dia**. O alarme de DLQ (#9569) lista `dlq:` só no disparo do topo da hora ou quando o próprio disparo moveu item pra DLQ (#9618) — **~24 `list`/dia a mais**, total ~312/dia (~31% do teto de 1.000 `list`/dia do KV no plano gratuito, que é por CONTA e soma `/health`, `/list` e os outros Workers; no Workers Paid da conta a cota é de 1M `list`/mês, e a margem segue valendo como economia). Não voltar a varrer a DLQ em todo disparo: somaria 288 `list`/dia (≥576 no total), a margem que a decisão de 2026-05-12 (`*/3` → `*/5`, ver `wrangler.toml`) exigiu preservar.

`ALERT_WEBHOOK_URL` (opcional) recebe três alertas: entries novas na DLQ, (#9618) refresh do token Threads falhando com o token sem renovar há mais de 45 dias (vence aos 60; re-alerta no máximo 1x/dia) e (#12372) post de documento PDF do LinkedIn que falhou e saiu como carrossel de imagens (`[document-fallback]`, com o motivo; um por disparo). Sem a var, os três só vão pro `wrangler tail`.

Make.com (free tier 1.000 ops/mês):
- Cron empty (sem item maduro): 0 ops Make.
- Cron com item maduro: 3 ops (webhook trigger + LinkedIn create post + webhook response).
- Volume real: 3 posts/dia × 30 dias = ~90 fires/mês = ~270 ops Make. Sobra ~730.

Free tier deve cobrir.

## Troubleshooting

| Erro | Causa | Solução |
|------|-------|---------|
| 401 unauthorized em /queue | Token errado | Conferir `wrangler secret put DIARIA_TOKEN` e env `DIARIA_LINKEDIN_CRON_TOKEN` |
| 503 / scheduled_at parsing | Data invalida | Usar ISO 8601 com timezone (ex: `2026-05-07T09:00:00-03:00`) |
| Cron não dispara | Worker desativado / kv vazio | `wrangler tail` pra ver logs; checar `/health` |
| Post não chega no LinkedIn | Make webhook quebrou | Verificar Scenario A do Make ativo + connection LinkedIn válida |

## Referências

- Setup Make: `docs/make-linkedin-setup.md`
- Memory: `project_linkedin_scheduling_pivot.md`
- Memory: `reference_make_diaria_ids.md`

### Histórico de dispatch (#13099)

Após deploy, Workers Observability registra os eventos `dispatch` dos caminhos
cron e DO alarm. O KV guarda o último resultado por chave por 30 dias, inclusive
falhas e envios ambíguos. Os registros contêm canal, destaque, horários, estado,
ID de post/container e status HTTP quando disponíveis; não contêm texto,
credenciais, URLs de webhook nem corpos de erro da plataforma.

Consulta com o mesmo header `X-Diaria-Token` das rotas de fila:

- `GET /fired?edition=AAMMDD`: data agendada em Brasília; itens legados não têm histórico retroativo.
- `GET /fired?key=<worker_queue_key>`: resultado de uma entrada específica.
- `GET /fired?key=<worker_queue_key>&verify=true`: consulta o ID na API oficial usando as credenciais do Worker; devolve `verification.verified` e status HTTP da consulta.

`verify-stage-4-dispatch.ts` usa essa última consulta quando a entrada LinkedIn,
Instagram ou Threads já saiu da fila. Ausência de ID (ex.: webhook Make que
não retorna ID), resultado ambíguo ou falha de consulta nunca confirma publicação.
Um container de Reels marcado PUBLISHED pode ter `container_id` sem `post_id`;
nesse caso a confirmação pelo ID também permanece falsa. Falha ao gravar o
histórico gera `dispatch_record_failed` nos logs e não provoca republicação.
