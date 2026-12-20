# `workers/apoiador`

Página do apoiador em `apoiador.diar.ia.br` (#15950): um link por pessoa que mostra os bônus do nível, o que o próximo nível acrescenta e a central de preferências de e-mail. Decisões do editor no briefing overnight 261220b: domínio novo `apoiador.diar.ia.br`, token único com período de compatibilidade, central de preferências para todos os níveis.

| rota | o que faz |
|---|---|
| `GET /?t=TOKEN` | resolve o token, mostra nível, bônus (com o arquivo da Retrospectiva e do Manual de Bolso), próximo nível e o formulário de e-mails |
| `POST /?t=TOKEN` | grava a escolha de e-mails (única rota que escreve; GET nunca grava, por causa dos scanners de link) |

## Token

`apoiador_token` = `HMAC-SHA256(POLL_SECRET, "apoiador:v1:" + e-mail)` em 32 hex (`scripts/lib/shared/apoiador-token.ts`). `scripts/apoiador-tokens.ts --push` grava a entrada reversa `apoiadortoken:{token}` nos KVs `POLL` e `ALLOWLIST` e o custom field `apoiador_token` no Kit (todos os níveis, inclusive `amigo`).

A página resolve em ordem: o token único; o `pref_token` antigo (24 hex, `preftoken:` no `POLL`); o `apoio_token` antigo (32 hex, `apoiotoken:` no `ALLOWLIST`). O `voto_token` (`polltoken:`) NÃO abre esta página: sai em todo envio da diária e circula encaminhado, e a página grava preferência. O gate de `retrospectiva.diar.ia.br` também aceita o token único (`apoiadortoken:` no `ALLOWLIST`), ao lado do `apoio_token`.

## Quem apoia com um e-mail e lê com outro

O token sai do e-mail do Kit. O nível vem de `apoio:{sha256(email)}` no KV `ARTIGOS_APOIO_NIVEL`, que o `sync-artigos-apoio-kv.ts` grava para todos os e-mails do contato (vínculo do `contacts.jsonl`); o gate da Retrospectiva confere a allowlist do apoia.se, que também lista todos os e-mails do contato. O vínculo vive nessas tabelas, nunca no token.

## Escolha de e-mails

Mesmo store de antes: `apoiopref:{sha256(email)}` no `POLL`, lido pelos `sync-apoio-*-tag-kit.ts`. Cada nível vê só os e-mails a que tem direito (`APOIADOR_EMAIL_KIND_NIVEIS`); a edição diária vale para todos e só aparece com `PREF_DIARIA_ATIVA = "1"`.

## Rollout (nada disto foi executado no PR)

1. Criar o custom field `apoiador_token` no Kit (painel; o Kit descarta campo desconhecido).
2. `npx tsx scripts/apoiador-tokens.ts` (dry-run) e depois `--push`.
3. Deploy deste Worker: o `[[routes]]` com `custom_domain = true` cria o DNS de `apoiador.diar.ia.br` no primeiro `wrangler deploy`. O deploy roda no merge pelo Actions (`.github/workflows/deploy-apoiador.yml`, caller fino de `deploy-worker.yml`) e o DNS é criado nesse primeiro deploy. Nunca comentar a rota depois (derruba o domínio).
4. Conferir uma página real com o token de uma pessoa de teste (e a do vínculo: Kit com um e-mail, apoia.se com outro).
5. Só então definir `apoio_preferencias.pagina_apoiador: true` no `platform.config.json`. O rodapé compartilhado dos e-mails do apoio passa a apontar para `apoiador.diar.ia.br/?t={{ subscriber.apoiador_token }}`. Quem ainda não tem o campo novo recebe o link antigo com `pref_token`; sem nenhum dos campos, o bloco não aparece. Campo ausente ou `false` mantém o rodapé antigo. Esta ativação não foi feita; os links de entrega dos bônus continuam como antes.

## Retirada dos tokens antigos (não feita)

`apoio_token`, `pref_token` e `voto_token` seguem preenchidos e valendo. Quando os e-mails com link antigo deixarem de circular, retirar os três campos, os três scripts e as três famílias de chave. O `voto_token` é o último: a votação precisa antes das opções de voto na página nova.
