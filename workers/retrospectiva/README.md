# `workers/retrospectiva`

Serve as **três retrospectivas** da diar.ia.br num domínio só — `retrospectiva.diar.ia.br` — com o gate decidido pelo **formato do path**:

| path | conteúdo | gate | fonte da decisão |
|---|---|---|---|
| `/AAMM` | Retrospectiva do Mês | apoio **R$10+** (Clube, desde o #12613) | allowlist de e-mails no KV `ALLOWLIST` |
| `/AAAA` | retrospectiva anual (janeiro, ano civil) | cadastro grátis | assinante `active` no Kit |
| `/aniversarioAAAA` | retrospectiva de aniversário (agosto) | cadastro grátis | assinante `active` no Kit |

Também moram aqui o Manual de Bolso (`/manual-de-bolso/AAMM`, #14545) e os semanais do apoio (#16298): `/atualiza-ai/AAMMDD` (Clube para cima, allowlist `emails`) e `/claude-em-dia/AAMMDD` (Conselho e Núcleo, allowlist `emails-manual-de-bolso`), com o HTML em `semanal:{produto}:AAMMDD` no KV `ARTICLES`, copiado do broadcast enviado por `scripts/sync-semanais-apoio.ts`. Sem trecho público e `noindex`.

`especial.diar.ia.br` (**Artigo Especial**, apoio R$10+) **não** mora aqui: é outro produto, outro tier e outro mecanismo de gate (KV por hash de e-mail + cookie de sessão). Ver `workers/artigos`.

## Origem (#7658)

Este Worker é o antigo `workers/anual` renomeado — a base mais completa das duas, com rate-limit por IP, sitemap, robots e anti-probing — absorvendo o `workers/artigo-mensal`. Antes eram dois Workers, dois esquemas de URL (`anual.diar.ia.br/{slug}`, `artigo.diar.ia.br/{ciclo}`) e dois nomes de diretório que colidiam com o Artigo Especial (`workers/artigos` × `workers/artigo-mensal` — produtos diferentes, nomes quase idênticos).

A classificação do path é `scripts/lib/shared/retrospectiva-path.ts`, **compartilhada com os publishers** — é o que garante que a chave gravada no KV e a chave lida aqui não divirjam. Divergir daria 404 com o conteúdo publicado do lado.

## `/AAMM` × `/AAAA` colidem, e a regra é explícita

Os dois são 4 dígitos: `2607` é julho/2026, `2026` é o ano de 2026. A desambiguação é **os 2 últimos dígitos entre 01 e 12 fazem mês; o resto faz ano** — num módulo puro e testado, nunca improvisada no roteador. Consequências conhecidas e aceitas estão na docstring do módulo (`/2601` lê-se janeiro/2026, nunca o ano 2601).

## Fail-closed, nos dois gates

Qualquer ambiguidade — KV fora do ar, Kit indisponível, allowlist ausente ou corrompida, e-mail vazio — **nunca** serve a edição completa. O gate de cadastro é, além disso, **anti-probing**: não-cadastrado, estado desconhecido e falha de verificação devolvem a mesma resposta, então testar e-mails em massa não distingue os três.

## Link mágico nos gates de apoio (#14576)

Os gates de APOIO (`/AAMM` e `/manual-de-bolso/AAMM[.pdf]`) aceitam `?t=TOKEN`, o **link mágico** do e-mail de entrega (decisão do editor no briefing overnight 261202). O token é `HMAC-SHA256(POLL_SECRET, "apoiogate:v1:" + e-mail)` em 32 hex, gerado por `scripts/apoio-gate-tokens.ts --push`, que grava a entrada reversa `apoiotoken:{token}` → e-mail no KV `ALLOWLIST` e o custom field `apoio_token` no Kit. O link usa a merge tag `{{ subscriber.apoio_token }}`; `publish-manual-de-bolso-kit.ts` reescreve sozinho os links do corpo (`withApoioGateTokenLinks`, `scripts/lib/shared/apoio-gate-token.ts`).

O Worker resolve o token pela entrada reversa e passa o e-mail pela **mesma allowlist** de antes: o token prova que o link saiu do nosso e-mail, a allowlist decide o nível. Token malformado, desconhecido ou com KV fora do ar não identifica ninguém (fail-closed). O Worker não calcula HMAC, então **não ganhou secret novo**; o segredo fica no script.

**Transição do `?email=`:** a var `APOIO_GATE_ACCEPT_EMAIL` (`[vars]` no `wrangler.toml`) vale `"true"` e mantém o `?email=` antigo aceito, porque o link do mural do apoia.se ainda não leva token. Trocar para `"false"` e deployar desliga: o `?email=` passa a ser ignorado e, sem o envio do link configurado, o `?entrar=1` mostra "abra pelo link do e-mail" no lugar do form. Valor ilegível conta como `"false"`. O gate de CADASTRO (`/AAAA`, `/aniversarioAAAA`) não muda.

**Limite do `?email=` (#16373):** nos gates de apoio, cada IP pode usar 8 e-mails diferentes por hora (chave comum, guardada como hash no KV `RATE_LIMIT`); acima disso, ou com o KV em erro, a resposta é 429. O link com `?t=` não passa pelo limite.

**Pré-requisito para desligar o `?email=` (#14648):** hoje o aviso do guia é o único e-mail que leva o `?t=`, e ele é opcional: quem desmarca "Manual de Bolso" na página de preferências (kind `guia`, `scripts/lib/shared/apoio-preferencias.ts`) sai da tag do aviso (`scripts/sync-apoio-manual-de-bolso-tag-kit.ts`) e não recebe mais o link. Com o `?email=` ligado essa pessoa ainda entra pelo form; com `"false"`, ela continua pagando e vê só "abra pelo link do e-mail". Só trocar para `"false"` depois de existir outra porta com token para quem saiu do aviso (ex.: o token no e-mail da Retrospectiva, ou um reenvio do link sob demanda). A página de preferências já avisa, na descrição do Manual de Bolso, que desmarcar tira o link.

Antes de cada e-mail de entrega com link para o gate: `npx tsx scripts/apoio-gate-tokens.ts --push` (pressupõe o custom field `apoio_token` criado no Kit; sem ele o script recusa o `--push`).

**Pedir o link por e-mail (#16373):** com os secrets `BREVO_API_KEY` e `BREVO_SENDER_EMAIL` (opcional `BREVO_SENDER_NAME`) no Worker, `POST` com `email` num path de apoio manda um link `?t=` (token aleatório, só leitura, 30 dias, `entradatoken:` no `ALLOWLIST`) para quem está na allowlist daquele conteúdo, e responde sempre a mesma página (também sem os secrets: aí nada sai e o log nomeia o que falta). Limites (#16863): 8 e-mails diferentes por IP por hora (KV), 3 envios por e-mail e 50 envios no total a cada 24 h (Durable Object `ENTRADA_LIMITER`, `src/entrada-limiter.ts`); envio que a Brevo recusa não gasta cota. Como a Brevo aceita o `POST` mesmo sem crédito, o Worker consulta `GET /v3/account` antes (#17389): com menos de 1 crédito não envia, devolve a cota e loga `entrada: Brevo sem crédito de envio`; consulta que falha loga e segue com o envio. Pedido barrado pelo teto global responde igual e deixa no log `entrada: teto global de envios atingido` (#16912). Com os secrets, o form "já apoia? entre com seu e-mail" dos três gates de apoio faz esse `POST`, com o `?email=` ligado ou não (#16508); sem eles, segue o form `?email=` enquanto a var for `"true"`. Trocar `APOIO_GATE_ACCEPT_EMAIL` para `"false"` só com o envio já conferido (#16071); é a "outra porta" pedida no pré-requisito acima. `POST` com `Origin` de outro site responde a mesma página e não envia (#16508).

**Ordem para entrar no ar (#16508).** O merge publica o Worker pela CI e, com os secrets gravados, o form público passa a pedir o link na mesma hora. Por isso:

1. **Antes do merge**, conferir (`npx wrangler secret list`) e, se faltar, gravar `BREVO_API_KEY` e `BREVO_SENDER_EMAIL`. O `master` anterior já aceita o `POST` com eles, e o form público continua o antigo enquanto a var for `"true"`.
2. Fazer um `POST` com o e-mail do editor (precisa estar na allowlist do conteúdo) e conferir que o e-mail chegou: `curl -X POST --data-urlencode "email=SEU_EMAIL" https://retrospectiva.diar.ia.br/AAMM` (`AAMM` de uma edição publicada).
3. Só então mergear.

Sem os secrets, o merge mantém as telas de hoje.

**Qual conta Brevo (#16863):** a da diária (o valor de `BREVO_DIARIA_API_KEY` no `.env`), nunca a da Clarice; `BREVO_SENDER_EMAIL` é um remetente verificado nessa conta. Ela tem um balde único de 300 e-mails por dia, dividido com a edição; o teto global daqui é 50 a cada 24 h (decisão do editor de 27/12/2026, #16508). Com a cota zerada no disparo da edição, a Brevo marcou a campanha inteira como `suspended`, em silêncio (#6146, `scripts/lib/brevo-account-quota.ts`); falta parcial não foi medida.

```bash
# na raiz do repo; sem --push é ensaio
npx tsx scripts/sync-retrospectiva-worker-secret.ts --secret BREVO_API_KEY --push
npx tsx scripts/sync-retrospectiva-worker-secret.ts --secret BREVO_SENDER_EMAIL --push
```

## Hosts antigos

`anual.diar.ia.br` e `artigo.diar.ia.br` continuam respondendo — por este mesmo Worker — com **301** pro path novo, preservando a query. Os links antigos já saíram em e-mail com UTM; quebrar perde clique e mede errado. A tradução usa as mesmas funções puras dos publishers (`anualPathFromSlug`, `mensalPathFromCycle`), não um mapa à mão por edição.

## Cutover — FEITO em 09/09/2026

Executado e verificado ao vivo. Os três domínios estão anexados a este Worker; `anual` e `artigo-mensal` foram apagados da conta. O que ficou registrado, porque o roteiro original estava errado num ponto que tirou dois hosts do ar por **2min46s** — janela fechada, medida em `wrangler deployments list`:

| horário (UTC) | versão | o que foi |
|---|---|---|
| 03:39:49 | `76791f17` | deploy automático da CI no merge — anexa os TRÊS domínios |
| **03:41:28** | `13d60da8` | meu "passo 1" com as rotas legadas comentadas — **remove** `anual.` e `artigo.`, apaga o DNS |
| 03:41:54 | `77bdffe0` | `wrangler secret put KIT_API_KEY` |
| **03:44:14** | `7a9e9e9a` | re-deploy com o arquivo íntegro — os três domínios voltam |

(a propagação de DNS acrescenta uma cauda além dessa janela; o intervalo acima é o tempo em que os domínios não estavam anexados a Worker nenhum.)

**`deploy-retrospectiva.yml` dispara no merge.** No instante em que a PR entra em `master`, a CI publica o Worker com o `wrangler.toml` versionado — incluindo os três `custom_domain`. Ou seja, a CI faz o passo de mover os domínios sozinha, antes de qualquer ação manual.

O roteiro anterior mandava começar com um "deploy só do host novo", com as rotas legadas comentadas, "sem tocar em nada que já serve tráfego". Depois que a CI já anexou os domínios aqui, essa frase deixa de valer: **comentar uma rota e deployar REMOVE o custom domain e apaga o DNS**. Foi o que derrubou `anual.` e `artigo.` entre 03:41:28 e 03:44:14, até o re-deploy com o arquivo íntegro.

### Se um dia for preciso repetir isto (outro Worker, outro rename)

1. Faça o trabalho de CONTEÚDO antes do merge — republicar o KV sob as chaves novas, criar as secrets no Worker novo (**secrets não migram no rename**; `KIT_API_KEY` teve que ser recriada), e conferir pelo `*.workers.dev`, que não depende de custom domain.
2. Só então mergeie. A CI publica e move os domínios de uma vez.
3. Confira o estado real com `GET /accounts/{id}/workers/domains` — foi o que detectou o problema — e com um 301 de verdade em cada host antigo.
4. Apague os Workers antigos só depois, e só depois de conferir que não têm mais domínio nem rota: enquanto existem, reanexar um domínio a eles é o rollback mais rápido.

Nunca deploye este Worker com rota comentada esperando que isso "adie" alguma coisa.

## KV

| binding | uso |
|---|---|
| `ARTICLES` | HTML pré-renderizado, `article:{path}` (completo) e `article:{path}:teaser` (trecho). Namespace **único** — a chave já distingue mensal de anual pelo formato do path. |
| `ALLOWLIST` | `apoiadorconteudo:{token}` → e-mail (token de CONTEÚDO, só leitura, #16024), `apoiadortoken:{token}` (token único de escrita, aceito só na janela de compatibilidade) e `apoiotoken:{token}` → e-mail (entrada reversa do link mágico, #14576, gravada por `scripts/apoio-gate-tokens.ts --push`); `emails` (JSON array) — apoio Clube/Conselho/Núcleo (#12613) + e-mails de editor/QA de `platform.config.json` → `apoio_gate_editor_emails` (#9491), populada por `scripts/build-apoiador-allowlist.ts --push`. Só `/AAMM` consulta. |
| `RATE_LIMIT` | contadores do rate-limit por IP dos gates (e-mails diferentes; no de cadastro, também o teto de 60 consultas ao Kit por hora, #16895) e do pedido de link. |

Os ids vivem no `wrangler.toml` e são lidos pelos publishers via `scripts/lib/shared/retrospectiva-kv-namespaces.ts` — uma fonte só, a mesma que o `wrangler deploy` consome.

## Secret `KIT_API_KEY` — sync manual, sempre que a key rotacionar (#8046)

O gate de cadastro (`GET /{slug}?email=...`) verifica `active` no Kit via
`env.KIT_API_KEY` (`src/index.ts`, `verifySubscriberViaKitByEmail` em
`scripts/lib/shared/subscriber-verify.ts`). Esse secret é gravado no Worker
via `wrangler secret put` (histórico em §Cutover acima) e **não** é
provisionado pelo `deploy-retrospectiva.yml` — o workflow só publica código
(`wrangler deploy`), nunca secrets. Diferente da maioria das credenciais do
projeto, que passam por `npm run sync-env` (Doppler → `.env`), não existe
sincronização automática entre a key ativa em `.env`/Doppler e a key
DEPLOYADA neste Worker — se `KIT_API_KEY` rotacionar (Doppler, ou edição
manual do `.env`) sem alguém repetir o `wrangler secret put`, o gate passa a
recusar assinantes `active` de verdade (retro do #8046, causa raiz
confirmada: a lógica de verificação estava correta, só a key deployada
estava desatualizada).

Rodar sempre que `KIT_API_KEY` mudar:

```bash
npx tsx scripts/sync-retrospectiva-worker-secret.ts --push
```

(dry-run por default sem `--push` — mostra o plano, não grava nada; `--verify`
só confere se o NOME do secret está registrado no Worker, sem gravar — a API
Cloudflare nunca expõe o VALOR de um secret já gravado, então essa checagem
não substitui um teste real do gate). Miolo puro (requisição HTTP injetável,
sem shell-out a `wrangler`) em `scripts/lib/retrospectiva-worker-secret-sync.ts`.
