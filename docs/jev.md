# Jev — harness de medição (#8413, Fase 0 do epic #8412)

Jev é o apelido do classificador externo **TypeSafe System One** (modelo
`jev-latest`) — o mesmo serviço que o #8211/#8219 já usam como tie-breaker
semântico do fallback do categorizador (`scripts/lib/semantic-tiebreaker.ts`).
Este documento é o contrato/limites gerais; o módulo de produção do #8211
continua sendo a implementação de referência para o tipo `choice`.

Este harness (`scripts/lib/jev.ts` + `scripts/blind-label-sample.ts` +
`scripts/jev-eval.ts` + `scripts/lib/jev-questions.ts`) existe para que
**toda medição futura do epic #8412** (#8414-#8420) meça Jev contra um
gabarito cego ANTES de decidir adotar — nunca implementa direto na produção
sem essa etapa.

## Contrato da API

```
POST https://api.typesafe.ai/v1/systemone
Authorization: Bearer <TYPESAFE_API_KEY>
Content-Type: application/json

{
  "model": "jev-latest",
  "state": { ...campos livres — ex: title, url, summary },
  "questions": {
    "<id>": { "type": "choice" | "score" | "noul", ... }
  }
}
```

Resposta:

```
{
  "model": "jev-1.13.0",
  "answers": {
    "<id>": { "type": "...", ... }
  },
  "usage": { "input_tokens": N, "output_tokens": M }
}
```

- **1 request avalia N perguntas em paralelo, sobre 1 `state`.** O custo de
  latência de perguntas extras é ~zero — é por isso que uma medição que
  precisa de várias perguntas sobre o MESMO item (ex: `bucket` + `severidade`)
  deve batchá-las numa única chamada `askJev`, não fazer N requests.
- **Não existe endpoint de batch de ITENS.** Pra avaliar vários itens
  (artigos, edições), são N requests concorrentes — `askJevBatch` faz isso
  com um teto de concorrência (`JEV_CONCURRENCY = 8`, mesmo valor usado pelo
  script de medição original do #5995/#8211).
- **Os 3 tipos estão confirmados contra a API real: `choice`** (#8219,
  17/09/2026), **`noul`** (#8414, 19/09/2026), **`score`** (#8415,
  19/09/2026) — cada confirmação corrigiu uma suposição do #8413 (harness
  original, feito por analogia antes de qualquer medição real exercitar os
  tipos).
- **`noul` diverge da analogia original**: a resposta real é
  `{"type":"noul","noul":0.82}` — a CHAVE é `noul`, não `probability`/`prob`
  como o shape documentado antes de qualquer medição real usar o tipo
  sugeria. `jev.ts` (`parseJevAnswers`) aceita `noul` primeiro, com
  `probability`/`prob` como fallback tolerante. `confidence` também veio
  ausente na resposta real observada (vira `1`, mesma leniência já descrita
  abaixo).
- **`score` diverge da analogia original**: o request **não** usa `min`/`max`
  numéricos (isso dá `422 Field required: criteria`) — exige
  `criteria: string[]`, níveis ORDENADOS do mais baixo ao mais alto (mesma
  ideia de `choice`, só como array em vez de objeto `{opção: descrição}`). A
  resposta devolve `score` como valor **contínuo** — o índice esperado sobre
  `criteria`, ponderado pelas `probabilities` de cada nível (ex: 3 níveis →
  `score` pode sair `1.16`, não um dos índices inteiros). `jev.ts`/
  `test/jev.test.ts` já refletem o contrato real.

## Os 3 tipos de pergunta

| tipo | pergunta | resposta | uso |
|---|---|---|---|
| `choice` | 1 de N opções, com `criteria: {opção: descrição}` | `{ choice, confidence, probabilities? }` | classificação categórica (ex: bucket do categorizador) |
| `score` | nível numa escala de níveis ORDENADOS descritos (`criteria: string[]`, #8415) | `{ score, confidence }` — `score` contínuo (índice esperado sobre `criteria`) | eixo atômico de um score composto (ex: gravidade) |
| `noul` | probabilidade 0-1 de uma afirmação ser verdadeira | `{ probability, confidence }` | julgamento binário com incerteza (ex: "isto causa dano real?") |

`confidence` pode vir ausente na resposta real — `jev.ts` trata isso como
`1` (mesma leniência que `semantic-tiebreaker.ts` já tinha pro `choice`).

## Limites

- **Texto só.** Confirmado ao vivo em 19/09/2026: a API não aceita
  imagem/áudio/vídeo. Qualquer medição sobre conteúdo visual (crop de
  imagem, thumbnail) está fora do escopo do Jev.
- **Treino primariamente em inglês.** Texto em PT-BR tem acurácia menor
  (documentação oficial do vendor). Toda medição deve rotular o gabarito
  cego com o texto REAL que a pergunta vai receber em produção — nunca
  traduzir o corpus pra inglês só pra medir melhor.
- **Vendor novo, sem página de preço pública** (`typesafe.ai/pricing` dá
  404 — mesma ressalva do #8211). Toda feature que adotar Jev precisa de
  fail-soft: API fora do ar/key ausente/timeout → comportamento atual, sem
  travar a pipeline.
- **Custo:** ~US$ 0,042/1M tokens de entrada, saída grátis. Não é critério
  de decisão (uma edição inteira roda por centavos).

## Cache em disco

`askJev`/`askJevBatch` aceitam `cacheDir` — quando setado, a resposta é
persistida em disco chaveada por `(cacheKey do item, hash das perguntas)`
(`hashJevQuestions`, ordem-independente). Reexecutar `jev-eval.ts` sobre o
MESMO gabarito (ex: ajustando o limiar de confiança depois de olhar a curva)
não paga custo de rede de novo. `cacheKey` default é
`state.url ?? state.id ?? JSON.stringify(state)`.

## Como declarar uma medição nova

1. **Escreva a pergunta ANTES de rotular** em `scripts/lib/jev-questions.ts`
   — um novo `JevQuestionSpec` com `id` (mesmo id da `FeatureDef`), `issue`,
   `expectedState` (campos de `state` que a pergunta consome) e `question`
   (o objeto `JevQuestion` pronto pra `askJev`). Esse texto é o que vai pra
   produção depois se a medição "adotar" — não afinar depois de ver o corpus.
2. **Registre a `FeatureDef`** em `scripts/lib/blind-label-features.ts` —
   `collectPool(rootDir)` devolve o pool "em silêncio" (candidatos nunca
   contestados pelo editor no gate) com `stratum`/`hiddenGuess` do mecanismo
   atual. Ver `BUCKET_TIEBREAKER_8211_FEATURE` como referência.
3. **Gere a amostra e rotule às cegas:**
   ```
   npx tsx scripts/blind-label-sample.ts --feature <id> --generate 60
   npx tsx scripts/blind-label-sample.ts --feature <id> --next 4
   npx tsx scripts/blind-label-sample.ts --feature <id> --record <id-do-item> <rótulo>
   npx tsx scripts/blind-label-sample.ts --feature <id> --report
   ```
   Estado em `data/jev-eval/{feature}/sample.json` (amostra) e
   `data/jev-eval/{feature}/labels.jsonl` (rótulos, append-only) —
   gitignored junto com `data/`, nunca versionado.
4. **Compare Jev com o mecanismo atual:**
   ```
   npx tsx scripts/jev-eval.ts --feature <id>
   ```
   Saída em markdown (acurácia dos dois, matriz de confusão, McNemar,
   curva confiança×acerto) — pronta pra colar na issue da medição.
5. **Veredito.** Sem ganho medido → a fase fecha "não adotar", registrado na
   issue. Com ganho → issue de implementação separada, atrás de uma flag
   própria em `platform.config.json` (o bloco `jev.features` foi removido na
   aposentadoria do perfil Jev, #9551 — recriá-lo na própria issue de
   implementação), shadow mode primeiro (grava em `_internal/01-jev.json`
   sem tocar produção), fail-soft obrigatório. Ver #8412 "Método comum".

## Reprodução do #8211 (prova de que o harness não introduz viés)

A feature `bucket-tiebreaker-8211` reproduz a medição original do #8211
(n=22, 17/09/2026: 20/22 contra o gabarito cego) usando exatamente a mesma
pergunta (`BUCKET_TIEBREAKER_8211` em `jev-questions.ts`, texto idêntico a
`TIEBREAKER_INSTRUCTIONS`/`TIEBREAKER_CRITERIA` de
`scripts/lib/semantic-tiebreaker.ts`) sobre o MESMO gabarito
(`data/bucket-blind-labels.json`, rotulado pela ferramenta original —
migrado pro formato novo em `data/jev-eval/bucket-tiebreaker-8211/`).

**Achado ao vivo (19/09/2026): a API não é determinística — 3 chamadas
seguidas, mesmo gabarito, mesmo texto de pergunta, devolveram 19/22, 17/22 e
18/22, nunca os 20/22 exatos do #8211.** O mecanismo atual (determinístico,
lido direto do disco) reproduziu **byte-a-byte 12/22 (54,5%)** nas 3
rodadas — é essa parte, o lado determinístico do harness, que a
reprodução prova estar livre de viés introduzido pela generalização. O lado
Jev variou entre 77,3% e 86,4% nas 3 rodadas, **sempre** significativamente
acima do mecanismo (McNemar p<0,05 em todas as rodadas com dado calculado) —
a DIREÇÃO e a MAGNITUDE do achado do #8211 se sustentam, mas o número exato
"20/22" não é reproduzível numa API que amostra sem `temperature=0`/seed
fixo (o contrato confirmado no #8219 não documenta nenhum parâmetro de
determinismo, e a issue não pede que `jev.ts` invente um — é limite do
vendor, não do harness). **Consequência prática pra medições futuras
(#8414+):** rodar `jev-eval.ts` UMA vez e ler o número não é suficiente
pra decidir "adotar" perto do limiar — rodar 2-3x e olhar a FAIXA, não o
ponto, antes de registrar um veredito na issue da medição.

## Medição de PRODUÇÃO do tie-breaker (#8419)

`scripts/jev-tiebreaker-production-8419.ts` mede o #8211 já ligado, sem
rotulagem nova: o gabarito é a seção em que cada item SAIU publicado em
`02-reviewed.md` (decisão final do editor). Destaques e itens cortados não
entram (não dizem o bucket). O "mecanismo atual" do McNemar é o default
silencioso que o determinístico teria aplicado, recomputado com
`categorizeWithRule` (o tie-breaker sobrescreve `category_rule`). O veredito
do tie-breaker é lido da REGRA, não do bucket do arquivo — passos
posteriores do Stage 1 movem item de bucket sem reescrever a regra.

```
npx tsx scripts/jev-tiebreaker-production-8419.ts [--since 260917]
npx tsx scripts/jev-tiebreaker-production-8419.ts --extended --runs 3   # item 2, chama a API
```

Resultado em 04/10/2026 (10 edições, 260921–261002): 440 decisões, 33
gabaritáveis; tie-breaker 27/33 (81,8%), 27/29 dentro da Choice
{lancamento, radar} (93,1%) — IGUAL ao default nos itens publicados (zero
discordância). As 12 decisões em que o tie-breaker mudou o default foram
todas cortadas pelo editor. A Choice estendida (`TIEBREAKER_EXTENDED_8419`)
ganhou 1–2 itens em 3 rodadas, sem regressão e sem significância (p ≥ 0,5):
não adotar. Pra uma rodada futura ter poder estatístico, são precisas ≥6
discordâncias a favor da estendida (p exato < 0,05 com 0 contra).

## Critério `radar` da #16640 no tie-breaker (#16706)

A #16681 acrescentou ao critério `radar` de produção "(criação de equipe,
laboratório, programa ou parceria)". Medido em 25/12/2026 com A/B pareado: o
transporte de produção (`classifyBatchViaTypeSafe` + trava de domínio oficial
do #160), trocando só essa cláusula, 3 rodadas por braço.

| corpus | n | acertos sem a cláusula (r1/r2/r3) | acertos com a cláusula (r1/r2/r3) | itens que mudaram |
|---|---|---|---|---|
| gabarito cego `bucket-tiebreaker-8211` | 82 | 79/79/79 | 79/79/79 | 0 |
| publicados que citam equipe, laboratório, programa ou parceria | 44 | 38/38/38 | 38/38/38 | 0 |
| controle (demais publicados, amostra espaçada) | 200 | 186/185/185 | 186/186/186 | 0, 1, 1 |

Veredito: efeito não mensurável (McNemar p = 1,0 em todas as rodadas), sem
regressão. A cláusula fica como está. Custo: US$ 0,055 (1.956 chamadas,
1.312.116 tokens de entrada).

Os dois corpora "publicados" vêm de 174 edições: itens que o código atual manda
ao default e que saíram numa seção (675, fora destaques e cortados). O
gabarito é a seção publicada, que em parte reflete a própria decisão da época;
serve para comparar os braços, não como acurácia absoluta. O gabarito cego não
grava `type_hint` nem `hands_on`.
