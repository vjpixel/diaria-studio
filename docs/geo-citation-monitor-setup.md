# Monitor semanal de citação por assistente de IA

Issue: [#4558](https://github.com/vjpixel/diaria-studio/issues/4558) (Parte C).

Pergunta a cada provedor de LLM com API key configurada as perguntas fixas de
`GEO_QUESTIONS` (ex: "Qual a melhor newsletter diária sobre inteligência
artificial em português?") e registra se a diar.ia.br foi citada — série de
tendência sobre GEO (Generative Engine Optimization).

## Por que a task existe

O monitor foi mergeado no #4616 e ficou sem NUNCA ter rodado — `data/geo-citations/`
não existia no disco até 07/ago, e nenhuma task agendada o invocava, enquanto
todas as outras tasks agendadas do repo já seguiam esse padrão. Sem cadência o
histórico nunca acumula.

## Baseline medido em 07/ago (histórico) — obsoleto desde 11/ago, ver abaixo

**0 de 16 consultas citaram** — 8 perguntas × OpenAI + Gemini, sendo 15
respondidas + 1 erro de rede; `ANTHROPIC_API_KEY` ausente do `.env`, provedor
pulado por fail-soft. Zero não é veredito: o hub tinha 3 dias e ficou órfão
de link interno até o #4749.

Este número fica como registro histórico do ponto de partida da série — não
recitar como veredito. Ver "Critério de decisão" abaixo pro que orienta ação
hoje.

## Baseline "zero citação" está obsoleto desde 11/ago/2026 (#5120)

`data/geo-citations/history.jsonl` tem 124 registros, dos quais **3 com
`cited: true`** — todos de 11/ago, provider `google` (`gemini-2.5-flash`),
mesma pergunta ("Existe alguma newsletter brasileira que resume as notícias
de IA todo dia?"), reamostrada 3× no mesmo dia. É **1 acerto repetido**, não
3 acertos distintos, e é **menção nominal em prosa**, não citação de fonte
com link (o painel `hubs` segue em 0). Mas "nunca fomos citados" deixou de
ser factualmente correto a partir desta data — ver Fato 7 de
`docs/seo-notes.md` para a leitura completa e os 3 snippets transcritos.

## Fix de falso negativo no provider Anthropic — 14/ago/2026 (#5305)

**Medições anteriores a esta data podem conter falsos negativos silenciosos
no provider `anthropic` — não comparar séries de antes/depois deste fix como
homogêneas.** Até 14/ago, `anthropicRequest` chamava a Messages API com
`max_tokens: 1024` e sem declarar `thinking` explicitamente. No Sonnet 5,
omitir `thinking` liga thinking adaptativo por default (mudança de default
silenciosa em relação ao Sonnet 4.6, onde omitir desligava) — e `max_tokens`
é teto de **thinking + texto de resposta somados**. 1024 tokens era curto
demais pra thinking adaptativo mais uma resposta pós-`web_search`
multi-hop: quando estourava, a resposta voltava com `stop_reason:
"max_tokens"` e possivelmente **zero blocos de texto**, `anthropicExtractText`
devolvia `""`, e o monitor registrava **"não citado"** — indistinguível do
resultado legítimo. O mesmo valia pra `stop_reason: "refusal"` (HTTP 200 com
`content` vazio, salvaguardas de cyber do Sonnet 5).

Correlação plausível (não confirmada) com sintomas já registrados na seção
"Captura de usage" abaixo: 8/8 chamadas estourando o timeout de 25s (subido
depois pra 120s), 121k tokens de INPUT numa única chamada, e a observação de
que reduzir `max_uses` de 5 pra 2 não eliminou os timeouts — turnos mais
longos são o efeito esperado de thinking adaptativo ligado por engano.

**Fix (#5305):** `max_tokens` subiu pra 4096; `thinking: {type: "adaptive"}`
passou a ser declarado explicitamente (nunca `disabled` — desligar thinking
reduz a propensão do Sonnet 5 a acionar tool use, e esta chamada depende do
`web_search`); e `queryProvider` agora checa `stop_reason` ANTES de
`extractText` — `"max_tokens"` e `"refusal"` viram `errorKind: "provider"`
(erro de provider, mesmo caminho que timeout já percorria), nunca "não
citado". Texto vazio com `stop_reason: "end_turn"` continua "não citado"
legítimo. Ver `anthropicCheckProviderError` em
`scripts/lib/geo-citation-monitor.ts`.

## Modelo da Anthropic: Haiku 5.5 desde 24/12/2026 (#16650)

O provider `anthropic` passou de `claude-haiku-4-5-20251001` para
`claude-haiku-5-5`, com `thinking: {type: "adaptive"}`,
`output_config: {effort: "medium"}`, `max_tokens: 16000` e
`web_search_20260209` (`max_uses: 2`, `allowed_callers: ["direct"]`). **A série `anthropic` quebra nesta data:
a taxa de citação de antes e de depois não é comparável.** A data vale para o
merge; o `300` passa a usar o modelo novo quando atualizar o código.

`ANTHROPIC_API_KEY_MODEL`, se existir no `.env` de quem roda a task, vence o
default e mantém o modelo antigo.

**Chamada real feita em 24/12/2026** (2 perguntas, `claude-haiku-5-5`). Sem
`allowed_callers` (dynamic filtering): HTTP 200, `end_turn`, mas nenhum bloco de
texto com `citations` e `web_search_requests: 0`, apesar de haver
`web_search_tool_result`; a diar.ia.br saiu "não citada". Com
`allowed_callers: ["direct"]`: 9 e 17 citações, `web_search_requests` 2 em cada,
`end_turn`, 6 a 13 s, 21 a 24 mil tokens de entrada e 2 a 3 mil de saída, e a
diar.ia.br citada na pergunta da newsletter. O parâmetro vale pra toda variante
`web_search_20260209` (a documentação diz que todas as versões o aceitam); só o
Haiku 5.5 foi medido.

Na primeira rodada depois do merge, conferir: sem `stop_reason: "max_tokens"`,
citação em bloco de texto e `searchCount` maior que zero no registro.

Fontes: <https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide> e
<https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool>.

## Critério de decisão: acompanhamento contínuo, não gate de parada (#4901)

O comentário de 07/ago na #4558 fixava um checkpoint binário pra ~07/out:
"se em 2 meses nenhuma das 8 perguntas citar a diar.ia.br, parar de produzir
hub novo". **Retratado em 10/ago** (comentário do editor na #4558, decisão
registrada na #4901) — o próprio survey citado como base do checkpoint
(arXiv 2607.14035, 45 estudos, nov/2023–jul/2026) conclui que nenhuma técnica
de GEO revisada mostra efeito causal estável, longitudinal e cross-platform;
não dá pra validar em 2 meses o que a literatura de referência não valida em
quase 3 anos de estudos.

Critério substituto: a série semanal roda **sem data de corte**. Qualquer
decisão de pausar ou continuar a produção de hub compara a tendência
acumulada de citação contra o crescimento do acervo indexado — nunca um
snapshot isolado numa data fixa — e passa por decisão explícita do editor,
não por um script que corta produção sozinho ao bater checkpoint.

## Cadência: semanal, não diário

Citação por assistente muda em escala de semanas e a série só vale como
tendência — diário gastaria 7× pra ler ruído. Roda **domingos 07:00**
(mudou de segundas 10:30, decisão do editor 260810 — consolidar as tasks
semanais na manhã de domingo). Não colide com `Diaria-SEO-Weekly` (domingos
04:10) nem com as diárias que começam às 05:30.

Custo por execução **medido ao vivo em 11/ago/2026**, os 3 providers — ver
"Captura de usage e teto de custo" abaixo pro número completo, incluindo a
descoberta de latência variável da Anthropic que mudou o desenho do
provider (timeout e `max_uses` próprios).

## Modelo da OpenAI: gpt-5-mini desde 12/09/2026 (#8064)

O provider OpenAI trocou de `gpt-4.1` para `gpt-5-mini` (decisão do editor).
No `gpt-4.1` o conteúdo devolvido pelo `web_search` é cobrado como input a
US$ 2/1M — era ~80% do custo da rodada. Estimativa com `gpt-5-mini`: ~US$ 0,40
por semana (tokens + taxa fixa de busca), contra ~US$ 1,12. É também da mesma
família dos modelos do ChatGPT de consumo. Mandamos `reasoning.effort: "low"`
e o provider tem timeout próprio (`OPENAI_GEO_TIMEOUT_MS`, 90s) — a latência
de raciocínio + busca ainda não foi medida ao vivo. Série do provider
`openai` não é homogênea antes/depois desta data (o `model` fica gravado em
cada registro). As tabelas abaixo são da época do `gpt-4.1`.

## Troca de modelo antes dos desligamentos de dezembro/2026 (#13543)

Dois modelos do monitor saem do ar em dezembro de 2026:

- `gemini-2.5-flash` (provider `google`): a partir de **01/12/2026** toda
  chamada a ele vai, sem erro, para o `gemini-3.5-flash-lite` (aviso do Google
  AI Studio de 03/11/2026). Trocamos para o `gemini-3.5-flash-lite` antes da
  data, com o mesmo preço de texto (US$ 0,30/2,50 por 1M). Na família Gemini 3
  o grounding passa a ter 5.000 requisições/mês grátis e depois US$ 14/1000.
- `gpt-5-mini` (provider `openai`): o acesso pela API termina em
  **11/12/2026**, sem redirecionamento. Trocamos para o `gpt-6-luna`, pelo
  critério do #8064 (custo semanal e mesma família do ChatGPT de consumo): é o
  modelo do ChatGPT Free/Go e custa US$ 0,10/0,50 por 1M. O substituto
  recomendado pela página de deprecações da OpenAI é o `gpt-6.1-terra`
  (US$ 1/5 por 1M, modelo dos planos pagos), que fica disponível por override
  (`OPENAI_API_KEY_MODEL`). Seguimos mandando `reasoning.effort: "low"`, que o
  `gpt-6-luna` aceita.

**Quebra de série.** A data da troca é a da 1ª rodada depois do merge, e ela
fica gravada nos próprios registros (`model` em cada linha do
`history.jsonl`). O `--history-report` separa cada provider por modelo, com a
1ª e a última data de cada um, e imprime uma linha `QUEBRA DE SÉRIE` para todo
provider com mais de um modelo no recorte. A diferença de taxa de citação
entre o modelo antigo e o novo não é variação de citação.

## Provider `codex` em paralelo ao `openai` (#14555)

O `openai` é o único consumidor pago da API da OpenAI. Para testar se o Codex
logado na assinatura ChatGPT o substitui, a task roda os 4 painéis com
`--with-codex`: o provider `codex` (`scripts/lib/geo-codex-provider.ts`) faz
as mesmas perguntas pelo `codex exec`, em série, depois dos provedores HTTP, e
grava numa série própria (`provider: "codex"`, `model: "codex:<modelo>"`).
Nada do `openai` muda.

Para a medição seguir sendo "o ChatGPT cita a diar.ia.br?" e não "o Codex
cita?", cada chamada usa instruções de assistente geral
(`model_instructions_file`), pasta temporária vazia fora do repo, sem
AGENTS.md (`project_doc_max_bytes=0`) nem `config.toml` do usuário
(`--ignore-user-config`), sandbox só leitura e busca ao vivo
(`web_search="live"`). Modelo, esforço e timeout em `platform.config.json →
geo_citation_monitor_codex` (default `gpt-5.6-luna`, `low`, 300 s); o
`gpt-6-luna` do `openai` é recusado no login ChatGPT.

- **Sem cobrança por token:** mesmo guard do `scripts/codex-image.js`
  (`OPENAI_API_KEY`/`CODEX_API_KEY`/`OPENAI_BASE_URL` fora do ambiente do
  processo, `forced_login_method="chatgpt"`).
- **Falha nunca é "não citado":** exit != 0, `turn.failed`, timeout ou
  resposta vazia gravam `error`; "usage limit" do plano vira
  `errorKind: "quota"` e entra no alarme de cota persistente (#13634).
- **Login recusado alarma:** 401 ou sessão expirada do login ChatGPT vira
  `errorKind: "auth"`. Com 2 rodadas seguidas 100% `auth`, a task imprime
  ERRO e sai 1 sob `--strict` (unit `failed`, sweep do
  `systemd-failed-units-alarm.ts`). A ação é `codex login` (conta ChatGPT)
  na máquina que roda a task. Registro antigo gravado como `"provider"` com o
  401 é reclassificado na leitura, sem reescrever o arquivo. Foi o que deixou
  os domingos 06 e 13/12/2026 sem nenhum dado do `codex` (96 de 96 consultas
  com `workspace routing discovery unauthorized (401)`).
- **Aviso ao editor já na 1ª rodada (#17286):** na rodada `--strict` sobre o log
  padrão, um provedor (qualquer um) com 100% de erro de autenticação (`auth`,
  ou HTTP 401 que não seja crédito esgotado) abre issue e manda 1 e-mail por
  queda; uma resposta válida fecha. Para o `codex` é o mesmo alarme da sonda
  diária do login (`Diaria-Codex-Credential-Alarm`).
- **Resposta e fontes:** `cited` é a citação na resposta final (comparável
  ao `openai`); `citedInSources`/`sourcesSnippet` dizem se o domínio apareceu
  nas buscas que o Codex fez. `searchCount` conta as buscas.
- **Duração:** a rodada imprime `codex: N perguntas em Xs`, para medir o
  custo de tempo no teste.

**Comparação (passo 3):** `npx tsx scripts/geo-citation-monitor.ts
--compare-codex` lê o `history.jsonl` sem rede e imprime, por pergunta, as
citações do `openai` e do `codex` só nas datas em que os dois rodaram.
Depois de 2 domingos, o resultado vai para a #14555 e a troca é decisão do
editor. Se aprovada: tirar o `openai` do cron, marcar a quebra de série e,
com o editor, tirar a `OPENAI_API_KEY` do `.env`/Doppler e desligar a recarga
automática no painel da OpenAI.

## Perplexity como 4º provider (#8342, migrado pra Agent API no #8612)

Provider `perplexity` (`PERPLEXITY_API_KEY`, preset `fast`, endpoint
`POST https://api.perplexity.ai/v1/agent`). Sem a key é pulado em silêncio,
como os demais. A checagem de citação lê o texto de `output[]` (itens
`type: "message"`) **e** as URLs de `annotations[].url`/`search_results`
(a Perplexity devolve as fontes fora do texto corrido; só o texto nunca
acharia `diar.ia.br`).

**Migração #8612 (28/09/2026):** o endpoint antigo (`POST /chat/completions`,
modelo `sonar`) parou de ser suportado no prazo anunciado pela doc — a 1ª
medição real (20/09) já via HTTP 403 "Sonar is now the Agent API" em parte
das chamadas antes mesmo do prazo vencer. `defaultModel` mudou de `"sonar"`
para `"fast"` — a doc de migração mapeia Sonar/Sonar Pro → preset `fast`
da Agent API; não é mais um nome de modelo, é o `preset` do corpo da
requisição.

- **Custo:** os valores abaixo são da era Chat Completions (doc oficial,
  20/09/2026) — sonar = US$1/1M input + US$1/1M output + US$5/1.000
  requisições (contexto low; US$12/1.000 no high). Por rodada (24 perguntas,
  ~2k tokens de input e ~1k de saída por resposta): 24 x US$0,005 = US$0,12
  de taxa + ~US$0,07 de tokens = **~US$0,19/rodada**, ~US$0,8/mês a 4,33
  rodadas, ~US$10/ano. **Não confirmado que a Agent API cobra igual** — a
  tabela de pricing do código (`GEO_NON_ANTHROPIC_TOKEN_PRICING["fast"]`)
  reusa esses números como aproximação; o response da Agent API traz
  `usage.cost.total_cost` real, que o monitor ainda não consome. Recalibrar
  na 1ª rodada real com key.
- **Crédito esgotado não é 429:** a doc lista 401/402 pra "insufficient
  credits". 402 (e 401 com mensagem de crédito/saldo) viram `errorKind: "quota"`
  (`classifyPaymentStatusErrorKind`), pra não repetir o silêncio do #8061;
  registros históricos 401/402 são reclassificados na leitura.
- **Série não homogênea:** antes/depois da entrada do 4º provider (e da
  migração #8612 pra Agent API) a série do painel muda de composição.
  `provider`/`model` ficam gravados em cada registro; leituras agregadas
  devem separar por provider (mesma disciplina do #8064).
- **1ª medição** (com a key no `.env`/Doppler):
  `npx tsx scripts/geo-citation-monitor.ts --panel geral --max-monthly-usd 5`
  (ver `--help`; `--dry-run` antes confirma que o provider aparece como
  configurado). O shape da resposta da Agent API não foi verificado ao vivo
  (só contra a doc oficial); conferir `inputTokens`/`estimatedCostUsd` no
  `history.jsonl` e recalibrar o timeout (60s).

## Captura de usage e teto de custo (#4904)

**Os providers rodam de verdade SÓ na máquina cujo `.env` tem as keys
(`ANTHROPIC_API_KEY`/`OPENAI_API_KEY`/`GEMINI_API_KEY`, e opcionalmente `PERPLEXITY_API_KEY`, que o alarme de provider ausente não espera — #8342) — isso não é um
fato fixo por data, é estado por máquina (#5316).** O editor criou a org
Anthropic em console.anthropic.com, comprou US$5 de crédito, gerou a key e
configurou um teto de gasto mensal de US$10 na própria org (independente
do `--max-monthly-usd` deste script, que é um teto adicional a nível de
aplicação) em 11/ago/2026 — mas "a key existe" não é o mesmo fato que "a
key está no `.env` da máquina que roda a task `Diaria-Geo-Citation-Monitor`
hoje". Achado ao vivo (#5316): a Anthropic ficou muda em `300` (a
máquina do timer) desde 11/ago/2026 porque a key nunca foi reposta lá
depois do #5155, mesmo já existindo no Doppler — sem ninguém notar por
semanas, porque o alarme de staleness (seção abaixo) só olha se
`history.jsonl` parou de crescer, e os outros 2 providers seguiam gravando
normalmente. O #5316 fechou esse buraco com um alarme dedicado a provider
ausente (`scripts/lib/geo-citation-staleness-alarm.ts`). Antes de assumir
que os 3 rodam de verdade numa máquina específica, confira com
`npx tsx scripts/geo-citation-monitor.ts --dry-run` (não gasta chamada de
rede) ou rode `npm run sync-env` se a key estiver no Doppler mas faltando
localmente (`docs/doppler-env-sync.md`).

**OpenAI/Google — medido em rodada completa dos 2 painéis (36 chamadas,
`data/geo-citations/history.jsonl`, 11/ago/2026):**

| Provider | Chamadas | Tokens in | Tokens out | Custo (PISO, só token) |
|---|---|---|---|---|
| OpenAI (`gpt-4.1`) | 18 | 278.300 | 16.353 | US$ 0,687 |
| Google (`gemini-2.5-flash`) | 18 | 246 | 12.420 | US$ 0,031 |
| **Total** | **36** | **278.546** | **28.773** | **US$ 0,719** |

Isso já responde a suspeita original da issue: o input da OpenAI é
desproporcionalmente maior (278k vs 246 tokens) porque o conteúdo retornado
pela busca server-side do `web_search` entra como token de INPUT na conta
("search content tokens billed at model rates", confirmado na doc oficial)
— o Google conta grounding à parte do `usageMetadata` lido aqui. Números
estáveis, baixa variância entre chamadas.

**Anthropic — medido, mas com variância real que não dá pra resumir num
número único.** Múltiplas chamadas isoladas com a MESMA pergunta, em
tentativas separadas no mesmo dia:

| Tentativa | Resultado | Detalhe |
|---|---|---|
| 1 | Sucesso, 25s | 3 buscas (`max_uses:5` original) |
| 2 | Timeout aos 60s | sem sucesso mesmo com 2,4x o timeout default |
| 3 | Sucesso, 25s | 3 buscas |
| Rodada completa (8 perguntas, `max_uses:5`, timeout 120s) | 3/8 sucesso, 5/8 timeout | custos dos 3 sucessos: US$0,167 / US$0,284 / US$0,065 (input 70k-121k tokens — busca retorna MUITO conteúdo) |
| 4 (após reduzir `max_uses` pra 2, esperando latência mais previsível — script de teste avulso com timeout de 180s, maior que os 120s shipados) | Timeout aos 180s | reduzir `max_uses` NÃO eliminou o timeout — não é proporcional ao número de buscas. O código de produção aborta em 120s, então esta tentativa específica (180s) não é reproduzível pelo caminho real — foi só pra confirmar que o problema não era o teto de tempo. |

**O que isso significa pra custo real:** uma chamada bem-sucedida da
Anthropic custa entre US$0,065 e US$0,284 (PISO, só token — variação de ~4x
dependendo de quanto conteúdo de busca volta). Uma chamada que dá timeout
AINDA é cobrada pelo que o servidor processou antes do corte do cliente —
medido entre US$0,02 e US$0,07 por timeout, mesmo sem produzir
`estimatedCostUsd` no registro (é dinheiro real, só não fica no campo
estruturado porque o request nunca voltou uma resposta completa pra
extrair usage). Uma rodada de 8 perguntas com metade das chamadas falhando
em timeout fica bem abaixo de US$2 mesmo no pior caso observado — dentro
do teto de US$10/mês configurado no Console, com folga.

**O PISO não é o custo total** — falta a taxa fixa da ferramenta de busca em
si, que este monitor não paga (não está no orçamento medido acima, só
projetada a partir da doc oficial, verificada ao vivo em 11/ago/2026):
- Anthropic: US$10,00/1.000 buscas — cada chamada bem-sucedida faz até 2
  (`max_uses:2`), então ≈ US$0,02/chamada adicional no pior caso.
- OpenAI: US$10,00/1.000 chamadas de `web_search` — 18 chamadas/semana ≈
  US$0,18/semana adicional.
- Google: grounding grátis até 500 (tier free) ou 1.500 (tier pago)
  requisições/dia — 18/semana fica muito abaixo dos dois limiares, então a
  omissão tende a ser exata (US$0) nesta cadência, não só piso.

**Estimativa grosseira do total mensal, com a variância da Anthropic
embutida:** OpenAI+Google ficam em ~US$3,90/mês (medido, estável — ver
tabela acima, ×4,33 semanas). A Anthropic soma algo entre ~US$2/mês (maioria
das chamadas falhando rápido e barato) e ~US$10/mês (maioria bem-sucedida a
US$0,17-0,28/chamada) — a faixa é larga de propósito, porque a variância é
real e não foi possível estreitá-la sem gastar mais em testes ao vivo.
Mesmo no topo da faixa, o total fica dentro da folga de "dezenas de dólares
por mês" do #4466 e do teto de US$10/mês da org no Console — não é preciso
reduzir cadência nem cortar pergunta, mas vale reavaliar depois de
algumas semanas de dado real acumulado.

`queryProvider` (`scripts/lib/geo-citation-monitor.ts`) chama
`provider.extractUsage` (opcional por provedor, mesmo contrato puro/
defensivo de `extractText`) e grava campos NOVOS e OPCIONAIS em cada
`GeoCitationRecord`: `inputTokens`, `outputTokens`, `searchCount` (contagem
de buscas server-side, quando o provedor expõe) e `estimatedCostUsd`.

- **Anthropic**: os 4 campos são populados **quando a chamada termina antes
  do timeout** (`GeoProviderDef.timeoutMs`, 270s pra este provider desde o
  #5950 — era 120s, curto demais: medição ao vivo de 23/08/2026 achou
  latências de sucesso até 173,8s e falhas exatas nos limites de
  120,0s/240,0s — bem maior que o default de 25s dos outros dois, ver
  docstring pro achado de latência) — `estimatedCostUsd` reusa
  `scripts/lib/pricing.ts::estimateCallCostUsd` (tabela de pricing do
  próprio Claude Code, não deste monitor). Chamadas que dão timeout viram
  registro de erro (`errorKind: "network"`), sem usage — mas o custo real
  foi incorrido mesmo assim (ver tabela acima).
- **OpenAI/Google** (#4904 item 4): `inputTokens`/`outputTokens`/
  `estimatedCostUsd` são populados via `GEO_NON_ANTHROPIC_TOKEN_PRICING`
  (`scripts/lib/geo-citation-monitor.ts` — tabela própria, separada da
  Claude, verificada ao vivo em 11/ago/2026 contra
  `developers.openai.com/api/docs/pricing` e
  `ai.google.dev/gemini-api/docs/pricing`). Model fora da tabela (ex:
  override via `{ENVKEY}_MODEL` pra um model não catalogado) → `undefined`,
  nunca um número inventado.
- Registros escritos ANTES do #4904 (os 40 originais) não têm nenhum destes
  campos — leitores (`summarizeGeoCitationRecords`, o alarme de staleness)
  continuam funcionando sem eles.

**Teto de gasto mensal** (`--max-monthly-usd <usd>`, CLI): antes de disparar
a 1ª chamada da rodada, soma `estimatedCostUsd` de todos os registros do MÊS
CORRENTE já em `history.jsonl` e aborta (exit 3) se o total já cruzou o
teto — independe de `--strict`. Fail-open EXPLÍCITO (nunca silencioso)
quando o mês não tem nenhum registro com `estimatedCostUsd` (ex: 1ª rodada
do mês): a rodada segue, mas com um AVISO no log — ausência de dado nunca é
tratada como "gastou zero".

**Wired na task real desde #4904** (achado do silent-failure-hunter: até
então nenhum guard de custo rodava de fato — o único freio era o teto de
US$10/mês configurado direto na org do Console, opaco pra este repo, sem
log nem registro se fosse atingido). `SCHEDULED_TASKS`
(`scripts/lib/scheduled-tasks.ts`) passa `--max-monthly-usd 8` nos 3
steps (`geral`, `hubs` e, desde #8334, `acervo`) — deliberadamente ABAIXO dos US$10 do Console,
porque este guard é um PISO (não conta chamadas da Anthropic que deram
timeout mas foram cobradas mesmo assim — ver tabela acima) e precisa de
folga pra disparar ANTES do teto rígido do Console, com uma mensagem clara
em vez de um erro de pagamento cru. Com a faixa medida acima (OpenAI+Google
~US$3,90/mês estável + Anthropic ~US$2-10/mês variável), US$8 pode apertar
no pior caso observado da Anthropic — vale revisar depois de acumular mais
semanas de dado real (o próprio guard avisa via `--strict` se isso
acontecer, não falha em silêncio).

## Exit code honesto sob `--strict` (#4754)

Rodado **na mão**, o monitor continua saindo 0 mesmo sem key configurada —
"sem key" é estado válido, decisão deliberada do #4616 que não foi revertida.

Rodado **pela task** (o wrapper passa `--strict`):
- sai **2** se nenhum provider está configurado (caminho que não escreve nada
  em `history.jsonl`).
- sai **1** se 100% das consultas falham (ali o exit 0 seria mentira, a task
  marcaria verde para sempre enquanto a série congelava).
- falha **parcial** continua 0 nos dois modos (o fail-soft por provedor é
  desenhado).
- **exceção**: 100% de HTTP **429** sai 0 com aviso, não 1 — as 8 perguntas
  de um provider saem em sequência com um único retry de 1,5s, e num free
  tier de RPM baixo (o Gemini é o caso concreto) isso pode dar 429 em todas
  TODA semana sem nada estar quebrado; alarme falso recorrente treina o
  editor a ignorar o alarme.

Erro de outra natureza nomeia a causa dominante (`HTTP 401 (8)`,
`network (8)`) em vez de um genérico "verifique as keys". A decisão vive em
`resolveStrictOutcome`, função pura exportada e testada — não embutida no
`main()`, que não tem ponto de injeção.

## Log

`data/geo-citations/.monitor.log` (append-only).

## Staleness

Um guard que só confirma "a task está registrada" cobre só o registro
inicial — não checa `State`/`LastTaskResult`. Uma task registrada e depois
**desabilitada** passa nele em silêncio. O alarme que fecha essa lacuna é a
#4755 — ver `docs/geo-citation-staleness-alarm-setup.md`. (`scripts/lib/pending-scheduled-tasks.ts`,
que fazia esse tipo de checagem contra os antigos `.ps1` do Windows, foi
removido no #5115 — cutover final.)

## Painel temático, alarme de queda de provedor, aviso de conflito OneDrive (#4900)

Três defeitos achados na auditoria de 10/ago, endereçados por código nesta
issue (a documentação completa do achado — incluindo o paper que embasa a
cadência semanal — vive no corpo da própria issue, não duplicada aqui):

- **`--panel geral|hubs|acervo`** (default `geral`, comportamento
  inalterado). O painel `hubs` (`GEO_HUB_QUESTIONS`) cobre o que as páginas
  `arquivo.diar.ia.br/temas/{slug}` respondem (Anthropic/Claude, OpenAI/
  ChatGPT, Google/Gemini) — série SEPARADA de `GEO_QUESTIONS`, nunca uma
  substituição (trocar as perguntas originais depois de já ter série medida
  invalidaria o baseline de 07/ago). O painel `acervo` (#8334, adicionado
  depois deste registro histórico) cobre cauda longa sobre o conteúdo real
  das edições publicadas (`/p/{slug}`) — ver docstring de
  `GEO_ACERVO_QUESTIONS` em `scripts/lib/geo-citation-monitor.ts` pro
  racional completo e a janela de derivação. Os 3 painéis rodam no cron
  (`Diaria-Geo-Citation-Monitor`) desde #8334; `hubs` ficou fora dele por
  um tempo até fechar o duplo escritor (item abaixo / épica #4798) — `acervo`
  nasceu ativo, sem essa restrição.
- **Aviso de queda de provedor.** Se a rodada atual roda com menos providers
  configurados que a rodada anterior do mesmo painel (ex: `GEMINI_API_KEY`
  ficou vazia nesta máquina), o log imprime um `AVISO` explícito — antes,
  "rodou sem esse provedor" só era recuperável contando linha por linha em
  `history.jsonl` a mão. Não muda o exit code; é sinal, não alarme por
  e-mail (ver issue #4900 item b pro desenho completo do alarme, ainda não
  implementado).
- **Aviso de conflito de escrita OneDrive.** Se `data/geo-citations/`
  contiver algum arquivo `*-safeBackup-*` (padrão do cliente OneDrive Linux
  quando 2 máquinas escrevem `history.jsonl` na mesma janela — achado ao
  vivo, anterior ao rename da máquina #7682: `history-helios-safeBackup-0001.jsonl`, 8 registros órfãos), o
  monitor avisa a cada execução. **Só detecta, não reconcilia** — mesclar o
  arquivo órfão de volta é operação manual sobre dado real de produção. A
  causa raiz (2 máquinas rodando a mesma task) fecha com a épica #4798.

## Retry generalizado, taxa de erro sobre o denominador correto, e painel de entidades (#8341, #8344)

Auditoria de 18/09/2026 mediu **29% de erro em `history.jsonl`** (143 de
493 registros): 56 timeouts de rede da Anthropic sem retry nenhum, 48 429
da OpenAI que eram cota/crédito esgotado (não recusa), 24 429 do Google.
Três mudanças, todas em `scripts/lib/geo-citation-monitor.ts`/
`scripts/geo-citation-monitor.ts`:

- **Retry generalizado (`isRetryableGeoError`).** O retry único que antes
  só cobria HTTP 429 agora também cobre `errorKind: "network"` (timeout
  incluso) e HTTP 5xx — o mesmo delay curto (`GEO_RATE_LIMIT_RETRY_DELAY_MS`).
  `errorKind: "quota"` (#8061) **nunca** é retentado — é falha PERMANENTE, e
  `"parse"`/`"extract"`/`"provider"` também não (não são falha de
  transporte).
- **Reporte sempre sobre o denominador de consultas VÁLIDAS**, nunca a
  fração crua "citou/total" — tanto no print de fim de rodada quanto no
  modo novo `--history-report` (lê `history.jsonl` inteiro sem gastar
  chamada de rede, reclassificando `errorKind` de 429 histórico pré-#8061
  que já era cota mas ficou gravado como `"http"` — **reclassificação só
  na LEITURA, `history.jsonl` nunca é reescrito**, ver
  `deriveEffectiveErrorKind`/`summarizeHistoryByProviderReclassified`).
- **Alarme de taxa de erro por rodada** (`detectHighErrorRateProviders`,
  limiar `GEO_ERROR_RATE_ALARM_THRESHOLD_PCT` = 25%) — WARN no log quando
  um provider cruza o limiar NESTA rodada, sem esperar 100% de erro (o
  que `resolveStrictOutcome` já cobria sob `--strict`).

**Painel `entidades` (#8344, 4º passo de `Diaria-Geo-Citation-Monitor`,
`--panel entidades`)**: 16 perguntas fixas (`GEO_ENTITY_QUESTIONS`, 2 por
entidade) cobrindo as 8 páginas internacionais (o lote brasileiro do #8350 fica fora do painel de propósito, reset de baseline) em `especial.diar.ia.br/entidades/{slug}/`
(alibaba, amazon, apple, deepseek, oracle, perplexity, samsung, xai) — a 2ª
maior aposta de conteúdo GEO do projeto depois dos hubs, sem medição de
citação nenhuma até esta issue. Mesmo `--max-monthly-usd 8` dos outros 3
passos; custo ~US$0,11/rodada. A issue #8344 recomendava esperar a #8335
(checagem de indexação estendida a `especial`) antes de ligar o painel — a
#8335 fechou no #8343 (18/09/2026), mas a indexação REAL das 8 URLs de
`/entidades/` depende da API do Search Console e não foi reconfirmada ao
vivo nesta PR (fora do alcance de um worktree isolado, sem rede/credencial
— mesma limitação documentada em quase toda decisão de GEO deste arquivo).
Ativado seguindo o mesmo precedente do painel `hubs` (`docs/geo-hub-experiment.md`
item 5: 0 citação em página ainda não indexada é esperado, não é falha —
a 1ª rodada real É o sinal de indexação, não um pré-requisito bloqueante).

## Setup (ação local one-time do editor)

`local` — precisa do junction `data/` (Google Drive) + ao menos UMA de
`ANTHROPIC_API_KEY`/`OPENAI_API_KEY`/`GEMINI_API_KEY`. O antigo `.ps1` do
Windows foi removido no #5115 (cutover final).

```bash
npx tsx scripts/setup-systemd-timers.ts --task Diaria-Geo-Citation-Monitor
systemctl --user daemon-reload
systemctl --user enable --now diaria-geo-citation-monitor.timer
```

Isso registra a task `Diaria-Geo-Citation-Monitor` (domingos 07:00).
Idempotente — re-executar regenera os units. Remover:
`systemctl --user disable --now diaria-geo-citation-monitor.timer`.

**Task armada e confirmada ativa (#4901, 10/ago)** — `systemctl --user
is-active diaria-geo-citation-monitor.timer` retorna `active`, com disparo
real registrado em 10/ago 13:30 UTC e próximo agendado pra 17/ago. O comando
de arme em si (`scripts/setup-systemd-timers.ts`, via o registro declarativo
`scripts/lib/scheduled-tasks.ts`) **não roda em unidade de worktree isolado**
(mesma disciplina do #4320/#4382/#4490/#4534/#4723, credencial/estado de
máquina fica fora do worktree do subagente) — mas, diferente do estado
descrito em rodadas anteriores, aqui não falta cadência: a task já existe, já
disparou e já tem histórico real acumulado nesta máquina.
