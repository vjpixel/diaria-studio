# Corrigir o texto de uma edição já agendada

Para depois da Etapa 6, antes do envio: corrige o e-mail no Kit e a página do
site (#17950). Rodar do checkout principal, na máquina com `data/`. Reserve uns
20 minutos: o CI da página leva cerca de 12.

```bash
EDITION_DIR=$(npx tsx scripts/lib/find-current-edition.ts --resolve AAMMDD)
```

Só siga para o próximo passo com o sinal de sucesso do anterior.

## 1. Editar só o trecho

No `$EDITION_DIR/02-reviewed.md` (É IA?: `01-eia.md`; box: `data/snippets/`),
mude só o que está errado.

Se for título de destaque: o do D1 é o assunto do e-mail e o slug da página; os
do D2 e D3 formam a prévia. A página usa os blocos TÍTULO e SUBTÍTULO do topo do
arquivo: corrija-os junto.

## 2. Comparar com o que está agendado (só leitura)

```bash
npx tsx scripts/verify-scheduled-email.ts --diff $EDITION_DIR
```

Compara o broadcast do Kit com o que o passo 3 mandaria: assunto, prévia, texto
visível, `alt` e links (mudança só de estilo não aparece).

**Sucesso:** exit `2`, `status=scheduled`, `send_at` preenchido e as linhas `-`
(agendado) e `+` (disco) mostrando só a sua correção. Outra diferença (box,
placar, código atualizado depois da Etapa 5) também vai junto no passo 3: confira
antes de seguir.

Exit `0`: a edição não chegou ao render (arquivo ou trecho errado). Exit `3`:
não comparado, leia o motivo e não rode o passo 3 sem entender.

## 3. Atualizar o broadcast

```bash
npx tsx scripts/publish-newsletter-kit.ts $EDITION_DIR
```

Atualiza o mesmo broadcast e mantém o horário (#8208). Sem flag nenhuma.

**Sucesso:** exit `0` e o log `draft já existe (broadcast_id=N)`.

Exit `10` ou `13`: o agendamento pode ter caído. Siga a mensagem do erro e
confira o broadcast no Kit agora.

**Só se existir `$EDITION_DIR/_internal/kit-semanal-frio-published.json`**
(segunda-feira): a cópia para a tag `frio` é outro broadcast.

```bash
npx tsx scripts/publish-kit-semanal-frio.ts --edition-dir $EDITION_DIR --push
```

**Sucesso:** `content_synced` no JSON (`already_done` se a correção não muda o
conteúdo). Sem aquele arquivo, não rode: o `--push` criaria o envio.

## 4. Conferir o agendado

```bash
npx tsx scripts/verify-scheduled-email.ts --kit diaria \
  --subject-contains "assunto da edição" \
  --expect "trecho novo" --forbid "trecho antigo"
```

**Sucesso:** `veredito: ok`, com o horário certo na linha do broadcast. Use
trechos que não estejam um dentro do outro. Rodar o passo 2 de novo deve dar
exit `0`.

## 5. Re-renderizar o HTML da página

```bash
npx tsx scripts/render-newsletter-html.ts $EDITION_DIR --format html --out $EDITION_DIR/_internal/newsletter-draft.html
npx tsx scripts/substitute-image-urls.ts --html $EDITION_DIR/_internal/newsletter-draft.html --images $EDITION_DIR/06-public-images.json --out $EDITION_DIR/_internal/newsletter-final.html
```

**Sucesso:** os dois com exit `0` e `"unresolved": []`. Sem este passo o passo 6
recusa com exit `4`, HTML defasado (#15972).

## 6. Republicar a página

```bash
npx tsx scripts/publish-edition-site-page.ts --edition-dir $EDITION_DIR --slug-from-d1 \
  --sitemap workers/site/public/sitemap.xml --no-wait-merge
npx tsx scripts/check-site-page-pr-gate.ts --edition-dir $EDITION_DIR --wait-ms 540000
```

**Sucesso:** no primeiro, `"code": 0` com `prUrl` e sem `noChanges` (com ele, a
página gerada é igual à publicada). No segundo, que faz o merge do PR quando o CI
fica verde, exit `0`; exit `3` é CI rodando, repita.

Depois do deploy (`gh run list --workflow=deploy-site.yml`), abra
`https://diar.ia.br/p/{slug}` e procure o trecho novo.

## O que esta sequência não corrige

- **Posts sociais já agendados** (LinkedIn, Facebook, Instagram, Threads, X,
  TikTok): o texto vem do `03-social.md` e das imagens, e nenhum passo acima os
  toca. Se o erro também está neles, corrija em cada rede ou fila. Com o título
  do D1 trocado, o link antigo da página passa a redirecionar para o novo.
- **Brevo diária já agendada** (`_internal/brevo-diaria-published.json`): é
  outra campanha. Confira se ela tem o erro:
  `npx tsx scripts/verify-scheduled-email.ts --brevo diaria --forbid "trecho antigo"`.
  O `publish-daily-brevo.ts` regrava assunto, prévia e HTML por `PUT` na
  campanha registrada, mas não foi verificado se a Brevo aceita isso numa
  campanha já agendada.
- **Vídeo e imagens já geradas** com o texto errado.
- **Envio que já saiu:** o e-mail não muda mais; os passos 5 e 6 ainda corrigem
  a página.
