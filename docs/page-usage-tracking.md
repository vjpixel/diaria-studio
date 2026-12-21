# Rastreio de uso das páginas (#15967)

Coleta para decidir o que deletar. A remoção é outra issue, só depois de 60 dias de dado.

## Interno (Studio)

`data/studio-pageviews.jsonl`, escrito pelo servidor do Studio (`scripts/lib/studio-pageviews.ts`): rota normalizada, timestamp e máquina. Escrita assíncrona, só rota que resolveu, e chamada de API repetida na mesma rota conta uma vez a cada 5 minutos (polling não incha o log).

## Externo (Workers públicos)

`scripts/lib/shared/page-usage.ts` (`withPageUsage`) envolve o `fetch` de cada Worker e grava um ponto no Workers Analytics Engine (binding `PAGE_USAGE`, dataset `page_usage`, free tier, sem cookie, sem banner).

- Grava só: superfície, path normalizado, classe (`human`/`unknown`), origem em categorias fixas (`email`, `ads`, `search`, `ai`, `same-site`, `external`, `direct-or-unattributed`) e tipo (`page`/`api`). Nada de IP, UA cru, query, e-mail ou ID.
- Bot e crawler (inclusive os de IA liberados em `docs/ai-crawlers-policy.md`) não gravam nada: não contam como uso e não gastam a quota de escrita.
- A escrita vai por `ctx.waitUntil`, fora do caminho da resposta, e uma falha dela nunca muda a resposta.
- Superfícies: `arquivo`, `artigos`, `cursos`, `livros`, `site`, `formulario` (onboarding-form), `poll`, `retrospectiva`, `reativar`, `meta-leads`, `draft`, `diaria-dashboard`, `brevo-dashboard`.

### Cobertura de `artigos` (decisão do editor, 20/12/2026)

`workers/artigos` usa `run_worker_first` em lista de padrões (formato da documentação oficial do Cloudflare Workers Static Assets, https://developers.cloudflare.com/workers/static-assets/binding/): `"/*"` mais exceções `!/*.ext` para cada extensão de asset, sem listar os caminhos dos artigos gateados (o `/*` os cobre, e o wrangler recusa o deploy com `rule '/*' makes it redundant` se houver literal; o teste replica essa regra). O Worker roda primeiro só nas rotas de página HTML (home, `/entidades/*`, artigos), então a coleta por path cobre `artigos` por página; imagens, `robots.txt` e `sitemap.xml` seguem servidos direto pelo asset, sem invocação. Negativo tem precedência sobre positivo; `*` casa em profundidade. Asset com extensão nova em `public/` exige um `!/*.ext` na lista: o teste `artigos-run-worker-first-html-15967` falha se faltar. Custo: cada visita a página HTML invoca o Worker (assets seguem gratuitos); em Workers Free, passar da cota diária devolve 429 nas rotas que casam positivo, e as exceções negativas continuam servindo asset.

### Deploy

O merge da #16005 (commit 54f78ba) já publicou os 13 Workers: cada `deploy-*.yml` dispara em `workers/<nome>/**` e o merge mexeu em todos. Os deploys terminaram verdes em 2026-12-20 por volta de 03:50 UTC, então **a coleta começou em 2026-12-20** e a janela de 60 dias fecha em 2027-02-18. O binding `[[analytics_engine_datasets]]` está nos `wrangler.toml`; o dataset nasce na primeira escrita.

Não verificado (#16007): se o Analytics Engine precisa estar habilitado na conta antes da primeira escrita, e se as escritas chegam de fato (nenhuma consulta real ao dataset `page_usage` foi feita). Conferir com a consulta abaixo antes de confiar no relatório; dataset vazio depois de alguns dias de tráfego é sinal de que algo não chegou.

### Exportar e gerar o relatório

Consulta (SQL API do Analytics Engine, `blob1`=superfície, `blob2`=path, `blob3`=classe, `blob4`=origem, `_sample_interval` corrige a amostragem), com resultado salvo em JSON (array, ou `{ "data": [...] }`):

```sql
SELECT blob1 AS surface, blob2 AS path, blob3 AS visitor, blob4 AS origin,
       toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day,
       SUM(_sample_interval) AS visits
FROM page_usage
WHERE timestamp > NOW() - INTERVAL '90' DAY
GROUP BY surface, path, visitor, origin, day
```

```
npx tsx scripts/page-usage-report.ts --external export.json --since 2026-12-20
```

`--since` é o início da coleta (2026-12-20, o deploy do merge da #16005). Com menos de 60 dias o marcador `candidata_remocao` sai `indeterminado`; também sai `indeterminado` (nunca `sim`) quando a página tem visita não classificada (`nao_classificado > 0`) e nenhum humano em 60 dias, porque UA não reconhecido pode ser pessoa. Navegador embutido do iOS (Instagram, Facebook, LinkedIn: `Mobile/...` sem `Safari/`) conta como humano. A coluna `origem` mostra a origem mais frequente: página que só recebe tráfego de e-mail ou anúncio (`/confirmada`, landing de ads) não deve virar falso positivo só por ter pouco volume.

Contrato não verificado ao vivo: o formato da resposta da SQL API e a sintaxe acima seguem a documentação da Cloudflare, mas nenhuma consulta real foi feita (sem credencial nesta rodada). O parser descarta linha malformada e avisa a contagem em vez de falhar.
