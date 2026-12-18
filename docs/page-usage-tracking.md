# Uso de páginas: Studio e Workers (#15967)

Esta coleta ajuda a preparar futuras issues de remoção; não remove páginas.

## Coleta e premissas

- Studio: `data/studio-pageviews.jsonl`, append-only, no servidor que recebeu a requisição. Cada linha registra timestamp UTC, rota, tipo (`page`, `api`, `tab`), classe do cliente, categoria da origem e máquina. A máquina é um hash truncado do hostname, nunca o hostname em claro. IDs dinâmicos de contatos, edições e relatórios viram `:id`. APIs incluem a rota do painel de origem quando há Referer. O log segue a política existente de armazenamento/sync de `data/`; não é enviado a um serviço de analytics.
- As abas da revisão são observadas pelo módulo de navegação já carregado pelo Studio. Somente identificadores previamente permitidos são aceitos; rótulos, conteúdo editorial e dados do DOM não são registrados. O servidor registra navegações HTTP; as abas sem navegação HTTP usam um POST sem corpo.
- Workers: binding `PAGE_USAGE`, dataset compartilhado `page_usage` do Workers Analytics Engine. O índice separa path (hash SHA-256) e classe, para volume de crawler não amostrar visitas humanas de outra página. Timestamp é o campo nativo do dataset; blobs 1–5 são Worker, path, classe, origem e tipo. Instrumentação é posterior ao handler, sem consumir/modificar a resposta. Falha ou binding ausente não quebra a página. Nenhum cookie ou ID de visitante é criado.
- A unidade é requisição GET bem-sucedida a documento HTML (incluindo revalidação 304), não visitante único. Redirecionamentos das rotas conhecidas de reativação, confirmação/voto e retrospectivas também contam; ignorá-los esconderia cliques válidos de e-mail. APIs GET dos dashboards são contadas separadamente. Arquivos de imagem, CSS, robots e health checks não contam como páginas. POSTs de webhooks não são navegações humanas; `meta-leads` tem sua rota GET registrada como API.
- Paths públicos de documentos preservam os slugs publicados. Query, fragmento, IP, cookies, Authorization, corpo, e-mail, ID de assinante e UA bruto nunca entram no evento. `reativar` usa um único handler baseado em query: sufixos arbitrários do path são agrupados em `/`. Chaves arbitrárias de previews do draft são agrupadas em `/:preview`; datas de edições reconhecidas permanecem no path. Caracteres fora da gramática de paths públicos são descartados, sem logar o valor recusado.
- Origem é categoria fixa: `email`, `ads`, `same-site`, `search`, `ai`, `external`, `direct-or-unattributed`. Somente valores conhecidos de `utm_medium` e presença de click IDs são usados; nenhum valor arbitrário de UTM é persistido. Sem Referer/UTM, não é possível provar se a visita veio de e-mail.
- `human` significa UA compatível com navegador e sem assinatura conhecida de bot. Crawlers de IA, headless e clientes de linha de comando são `bot`; ausência de UA e clientes não reconhecidos são `unknown`. É heurística: bots podem se passar por navegador. A coleta não altera a política de acesso dos crawlers.
- Chamadas de API incluem polling automático; mostram atividade do painel, não provam interação humana. Contagens de abas são ativações, não duração de uso.

## Cobertura e deploy

Os workflows existentes deployam os Workers após merge. Todos os imports compartilhados novos constam nos filtros `paths` desses workflows. Reinicie o Studio com o código novo para iniciar o log local. Não foi executado deploy ao vivo durante a implementação.

`artigos` passa a usar `run_worker_first = true`, como site/cursos/livros: antes, home e páginas de entidade eram atendidas diretamente pelos assets e seriam invisíveis ao contador do Worker. O gate continua no mesmo handler. O registro de artigos aceita tanto o modo novo quanto a lista legada. Essa escolha decorre da preferência da issue por contagem no Worker; aumenta o número de invocações, sem introduzir assinatura ou serviço pago.

`clarice-dashboard` é o Worker `brevo-dashboard`. `anual` e `artigo-mensal` já foram incorporados ao Worker `retrospectiva`; seus domínios legados continuam redirecionando, conforme o wrangler existente. Não se recriam Workers aposentados.

A documentação da Cloudflare consultada em 18/12/2026 informa que [Analytics Engine ainda não é cobrado](https://developers.cloudflare.com/analytics/analytics-engine/pricing/), publica franquias Free de 100 mil escritas e 10 mil consultas/dia e [retenção de três meses](https://developers.cloudflare.com/analytics/analytics-engine/limits/). Não se contrata plano pago. Esses limites não são garantia de gratuidade futura; reavaliar antes de qualquer alteração de plano/preços. Não usar Workers Logs como histórico de 90 dias.

## Relatório e histórico

```sh
# Apenas log local; superfícies externas ficam explicitamente sem cobertura.
npx tsx scripts/page-usage-report.ts

# Consulta SQL oficial; token com Account Analytics Read, sem alterar Workers.
# Disponibilizar CLOUDFLARE_ACCOUNT_ID e CLOUDFLARE_ANALYTICS_TOKEN no ambiente.
npx tsx scripts/page-usage-report.ts --fetch-external

# Alternativa offline: resposta JSON exportada da mesma consulta SQL.
npx tsx scripts/page-usage-report.ts --external-json /caminho/analytics.json
```

A consulta pondera contagens por `_sample_interval`. Valores externos são estimativas; horários são agrupados por hora e a última visita é o máximo do grupo. Nas fronteiras exatas das janelas pode haver sobrecontagem de até uma hora. Um falso zero nunca deve justificar remoção.

Cada consulta bem-sucedida atualiza `data/page-usage-external.json` com agregados horários, substituindo o mesmo grupo/hora em vez de somar exportações repetidas. O arquivo conserva 91 dias. Rodar a exportação pelo menos mensalmente preserva o limite de 90 dias mesmo quando três meses de retenção remota tiverem menos de 90 dias. O script não instala agendamento nem cria token. Sem consulta atual, o histórico salvo pode ser mostrado, mas a cobertura externa fica inválida para candidatura.

Depois de verificar um evento real de cada superfície no destino, registre em `data/page-usage-coverage.json` o instante ISO dessa verificação, por nome de superfície:

```json
{
  "studio": "2026-12-19T12:00:00.000Z",
  "site": "2026-12-19T12:05:00.000Z"
}
```

Essas datas são um atestado operacional, não inferência pela primeira visita nem pela data do commit. Não pré-preencher com os exemplos acima. Uma lacuna, falha de coleta ou perda de arquivo invalida a cobertura afetada: remover/reiniciar sua data após corrigir e verificar. Novas páginas exigem considerar sua própria data de publicação, mesmo quando o Worker já tem histórico antigo.

A saída JSON contém páginas conhecidas mesmo sem eventos (HTMLs versionados, páginas do Studio, retrospectivas publicadas), mais os paths observados. Conteúdo só em KV/previews pode não constar até a primeira visita: consultar o inventário editorial/KV antes de qualquer remoção. Chaves arbitrárias de previews nunca são candidatas. Os shells internos conhecidos `/edicao/:id`, `/revisao/:id` e `/relatorios/:id` são medidos por rota: uma candidatura se refere ao painel inteiro, não a uma edição ou relatório individual.

Cada linha mostra humanos em 30/60/90 dias, bots/desconhecidos em 90 dias, última visita, última visita humana, origens, painéis associados às APIs e dias de cobertura. A janela de 90 dias fica marcada incompleta até haver cobertura suficiente.

`candidate` só é verdadeiro para documento com pelo menos 60 dias de cobertura declarada, zero humano e zero desconhecido nos últimos 60 dias. Nunca é decisão de deletar: conferir cobertura e publicação da página, origem de e-mail/anúncio, necessidade editorial e ciclo mensal completo. Uma landing de confirmação ou anúncio continua necessária mesmo com poucos acessos. A remoção exige issue separada, revisão humana e dados válidos; nenhuma página é removida por este código.
