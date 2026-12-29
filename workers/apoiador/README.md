# `workers/apoiador`

Página do apoiador em `apoiador.diar.ia.br` (#15950): um link por pessoa que mostra os bônus do nível, o que o próximo nível acrescenta e a central de preferências de e-mail. Decisões do editor no briefing overnight 261220b: domínio novo `apoiador.diar.ia.br`, token único com período de compatibilidade, central de preferências para todos os níveis.

| rota | o que faz |
|---|---|
| `GET /?t=TOKEN` | resolve o token, mostra nível, bônus (com o arquivo da Retrospectiva, do Manual de Bolso, do Atualiza AI e do Claude em Dia), próximo nível e o formulário de e-mails |
| `POST /?t=TOKEN` | grava a escolha de e-mails |
| `GET /votar?t=TOKEN` | 303 de volta à página, sem votar (aba reaberta depois do voto); `cedula=AAMM` é mantido |
| `POST /votar?t=TOKEN` | grava o voto do tema do mês (#15950); as duas rotas POST são as únicas que escrevem, GET nunca grava (scanners de link de e-mail) |

## Token

Validade, revogação por pessoa (época) e o segredo próprio opcional `APOIADOR_TOKEN_SECRET` (#16386): `docs/runbooks/poll-secret-rotation.md`, seção "Tokens de apoiador". As entradas reversas vencem em 730 dias e são renovadas a cada `--push`.

`apoiador_token` = `HMAC-SHA256(POLL_SECRET, "apoiador:v1:" + e-mail)` em 32 hex (`scripts/lib/shared/apoiador-token.ts`). `scripts/apoiador-tokens.ts --push` grava a entrada reversa `apoiadortoken:{token}` nos KVs `POLL` e `ALLOWLIST` e o custom field `apoiador_token` no Kit (todos os níveis, inclusive `amigo`), e o par de conteúdo (seção "Dois escopos" abaixo).

A página resolve em ordem: o token único; o `pref_token` antigo (24 hex, `preftoken:` no `POLL`); o `apoio_token` antigo (32 hex, `apoiotoken:` no `ALLOWLIST`). O `voto_token` (`polltoken:`) NÃO abre esta página: sai em todo envio da diária e circula encaminhado, e a página grava preferência. O gate de `retrospectiva.diar.ia.br` também aceita o token único (`apoiadortoken:` no `ALLOWLIST`), ao lado do `apoio_token`.

## Quem apoia com um e-mail e lê com outro

O token sai do e-mail do Kit. O nível vem de `apoio:{sha256(email)}` no KV `ARTIGOS_APOIO_NIVEL`, que o `sync-artigos-apoio-kv.ts` grava para todos os e-mails do contato (vínculo do `contacts.jsonl`); o gate da Retrospectiva confere a allowlist do apoia.se, que também lista todos os e-mails do contato. O vínculo vive nessas tabelas, nunca no token.

## Voto do tema do mês

A seção aparece só para quem está no eleitorado da cédula aberta e some quando não há cédula, quando há resultado final ou quando o prazo passou. É a MESMA urna do link antigo (`voto_token` em `especial.diar.ia.br/votacao/...`), hoje reserva do e-mail: cédula `tema:ballot:{ciclo}`, voto `tema:vote:{ciclo}:{email}` e resultado `tema:result:{ciclo}` no KV `POLL`, lógica de `voto-tema-core.ts`. Votar na página e pelo e-mail grava a mesma chave, e o último clique vence. O eleitorado é o gravado na abertura (hash dos e-mails); quem não é eleitor nunca vê a seção. A contagem parcial aparece para quem pode votar. Falha de leitura do KV esconde a seção e mantém bônus e preferências; falha de escrita responde 503.

O botão de cada opção no e-mail da votação abre `/?t=...&ciclo=AAMM&opcao=N#voto`. O GET nunca grava: a página marca a opção e um script envia o formulário (o "1 clique" da #8371); sem JS, a pessoa confirma no botão. Por esse link só a cédula e o eleitorado decidem (sem o filtro de nível, como no link antigo). Todo clique que não vira voto ganha um aviso com o motivo: votação fechada, opção inexistente, falha de leitura, link incompleto (sem o ciclo) ou link só de leitura. O formulário envia para `/votar?t=...&cedula=AAMM`, e `GET /votar` (aba restaurada) volta a `/?t=...&cedula=AAMM` sem votar: `cedula` só mostra aquela cédula, sem o filtro de nível, para quem votou sem nível sincronizado não perder a cédula de vista.

## Meses da caneca

Só para o Núcleo e só com o início gravado: `apoiodesde:{sha256(email)}` (valor `AAAA-MM-DD`) no KV `ARTIGOS_APOIO_NIVEL`. `scripts/apoiador-nucleo-desde.ts` (dry-run por padrão, `--push` grava) espalha o `nucleoStartedOn` do `contacts.jsonl` para todos os e-mails de cada contato; só adiciona, nunca apaga, e o prefixo não colide com o `apoio:` que o sync do nível lista e apaga. Meses = meses de calendário completos desde o início; a caneca fecha 6 meses de calendário depois (mesma regra de `nucleoMugDueOn`, travada por teste). Sem início gravado, a página mostra os bônus sem contagem. No mês de entrada (0 meses completos), sai só a data em que os 6 meses se completam. A Hora Prática não mostra data de entrada nem total de meses.

## Grupo da Sala do Núcleo

O convite do WhatsApp mora no KV `ARTICLES`, chave `apoiador:grupo-nucleo`, porque o repositório é público. Só sai para o Núcleo e só no link de escrita (o de conteúdo é encaminhável). Ausente ou inválido, a página mostra o bônus sem o link. Para trocar: `npx wrangler kv key put --remote --namespace-id bcdffe6c2daf452d95824429231f9dd3 apoiador:grupo-nucleo "<convite>"`.

## Atualiza AI e Claude em Dia (#16298)

As duas listas vêm do índice `semanal:{produto}:index` no KV `ARTICLES` (só leitura), e não de uma lista no código, porque saem toda semana. Quem grava é `scripts/sync-semanais-apoio.ts --push`, 2º passo da task `Diaria-Artigos-Apoio-Kv-Sync` (diária, 10:17) e a task `Diaria-Claude-Semanal-Paginas` (domingo, 18:47): o Atualiza AI de sábado 12:00 entra no domingo de manhã, e o Claude em Dia de domingo 18:00, no mesmo dia. Índice ausente ou ilegível some com a lista daquele bônus, nunca com a página. As páginas ficam em `retrospectiva.diar.ia.br` (ver o README de lá). Acima de 8 links, os mais antigos abrem em "Edições anteriores".

## Escolha de e-mails

Mesmo store de antes: `apoiopref:{sha256(email)}` no `POLL`, lido pelos `sync-apoio-*-tag-kit.ts`. Cada nível vê só os e-mails a que tem direito (`APOIADOR_EMAIL_KIND_NIVEIS`); a edição diária vale para todos e só aparece com `PREF_DIARIA_ATIVA = "1"`.

## Dois escopos: escrita e conteúdo (#16024)

Link de conteúdo (Retrospectiva, Manual de Bolso, Hora Prática, e-mail de entrega) é encaminhável, e o token único grava preferência e voto. Decisão do editor (briefing 261220c): cada pessoa tem dois tokens.

| Token | Campo no Kit | Entrada KV | Escopo |
|---|---|---|---|
| `apoiador_token` (`HMAC "apoiador:v1:"`) | `apoiador_token` | `apoiadortoken:{token}` | escrita: preferências e voto. Só no link do rodapé e nos botões de voto do e-mail da votação (#15950) |
| `apoiador_conteudo_token` (`HMAC "apoiador-conteudo:v1:"`) | `apoiador_conteudo_token` | `apoiadorconteudo:{token}` (reversa, `POLL` e `ALLOWLIST`) e `apoiadorconteudo-de:{sha256(email)}` (direta, `POLL`) | leitura: abre o gate e a página sem formulário |
| `apoio_token` legado | `apoio_token` | `apoiotoken:{token}` | leitura (link de entrega já enviado) |
| `pref_token` legado | `pref_token` | `preftoken:{token}` | escrita (só sai no rodapé) |

Com token de leitura a página mostra nível e bônus com o arquivo, sem o e-mail mascarado, sem o formulário de e-mails e sem a seção de voto, e pede o link do rodapé para mudar escolhas; `POST /` e `POST /votar` respondem 403 antes de ler o corpo. Quem decide é `podeEscreverPreferencias` (lista de origens de escrita, fail-closed). Com token de escrita a página é a de sempre, e os links do arquivo levam o token de CONTEÚDO lido da entrada direta `apoiadorconteudo-de:`; sem ela (push não rodado) a página não monta o link, nunca usa o de escrita. Os links de entrega dos e-mails usam `withConteudoOuGateLinks` (`apoiador_conteudo_token`, com `apoio_token` de reserva): a condicional `{% if %}` envolve o `<a>` inteiro, um `<a>` por ramo, e nenhum `href` leva `{% %}`.

**Janela de compatibilidade.** O gate de `retrospectiva.diar.ia.br` segue aceitando `apoiadortoken:` (o gate só lê, então não dá escrita a ninguém) para os links de conteúdo já enviados com o token de escrita; nenhum envio novo o emite. Esses links antigos abrem o arquivo, e quem os usar em `apoiador.diar.ia.br` continua com escrita: o risco só some quando eles deixarem de circular. Retirar a aceitação do `apoiadortoken:` no gate é o passo seguinte, junto da retirada dos tokens antigos (abaixo).

## Rollout (concluído em 22/12/2026)

1. Criar os custom fields `apoiador_token` e `apoiador_conteudo_token` no Kit (painel; o Kit descarta campo desconhecido).
2. `npx tsx scripts/apoiador-tokens.ts` (dry-run) e depois `--push`.
3. Deploy deste Worker: o `[[routes]]` com `custom_domain = true` cria o DNS de `apoiador.diar.ia.br` no primeiro `wrangler deploy`. O deploy roda no merge pelo Actions (`.github/workflows/deploy-apoiador.yml`, caller fino de `deploy-worker.yml`) e o DNS é criado nesse primeiro deploy. Nunca comentar a rota depois (derruba o domínio).
4. Conferir uma página real com o token de uma pessoa de teste (e a do vínculo: Kit com um e-mail, apoia.se com outro).
5. Só então definir `apoio_preferencias.pagina_apoiador: true` no `platform.config.json`. O rodapé compartilhado dos e-mails do apoio passa a apontar para `apoiador.diar.ia.br/?t={{ subscriber.apoiador_token }}`. Quem ainda não tem o campo novo recebe o link antigo com `pref_token`; sem nenhum dos campos, o bloco não aparece. Campo ausente ou `false` mantém o rodapé antigo. Ligado em 22/12/2026, com a aprovação do editor.

   O mesmo interruptor liga o token único nos links de ENTREGA do `publish-manual-de-bolso-kit.ts` (aviso do guia e convite da Hora Prática): o link vira um `<a>` por ramo, com a condicional `{% if subscriber.apoiador_conteudo_token != blank %}...{% else %}...{% endif %}` por fora (o `<a>` do ramo de conteúdo leva `{{ subscriber.apoiador_conteudo_token }}`, o do ramo `else` leva o `apoio_token` de reserva; nenhum `href` leva `{% %}`; nunca o `apoiador_token` de escrita, #16024), e o `--push` confere antes do rascunho que o campo `apoiador_conteudo_token` existe em `GET /v4/custom_fields` e que todo membro da tag tem um dos dois tokens. Com a opção ausente ou `false`, o link é o `apoio_token` de antes.
6. Rodar `npx tsx scripts/apoiador-nucleo-desde.ts` (dry-run) e `--push` para a contagem de meses do Núcleo.

Depois do rollout, apoiador novo recebe os tokens e a data do Núcleo pelo Passo 4 do `/diaria-apoios-sync` (#16343), que roda os dois scripts com os outros geradores.

## Retirada dos tokens antigos (não feita)

`apoio_token`, `pref_token` e `voto_token` seguem preenchidos e valendo. Quando os e-mails com link antigo deixarem de circular, retirar os três campos, os três scripts e as três famílias de chave. O `voto_token` é o último: a página já vota (acima) e o e-mail de abertura da votação (`publish-voto-tema-kit.ts`) leva o link da página, e usa `voto_token` só como reserva para quem não tem `apoiador_token`.
