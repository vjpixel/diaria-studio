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

### Cobertura parcial: `artigos`

`workers/artigos` usa `run_worker_first` em LISTA (só os 3 artigos gateados), para home, páginas de entidade, robots e sitemap seguirem 100% estáticos, sem invocação do script. Trocar por `run_worker_first = true` para contar tudo muda o custo de invocações e exige decisão do editor (premissa de 20/12/2026: não mudar). Logo, em `artigos` só os artigos gateados aparecem no relatório; as demais páginas não têm sinal por esta via (o GA4/Cloudflare Insights que o Worker já tem segue valendo). Quando o editor decidir sobre o custo, a mudança é uma linha no `wrangler.toml` (mais ajustar o guard #9226).

### Deploy

Fora desta PR. O binding `[[analytics_engine_datasets]]` está nos `wrangler.toml`; o dataset nasce na primeira escrita depois do deploy de cada Worker. Antes disso o relatório externo fica vazio.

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
npx tsx scripts/page-usage-report.ts --external export.json --since 2027-01-05
```

`--since` é o início da coleta (data do último deploy dos Workers). Com menos de 60 dias o marcador `candidata_remocao` sai `indeterminado`. A coluna `origem` mostra a origem mais frequente: página que só recebe tráfego de e-mail ou anúncio (`/confirmada`, landing de ads) não deve virar falso positivo só por ter pouco volume.

Contrato não verificado ao vivo: o formato da resposta da SQL API e a sintaxe acima seguem a documentação da Cloudflare, mas nenhuma consulta real foi feita (sem credencial nesta rodada). O parser descarta linha malformada e avisa a contagem em vez de falhar.
