---
name: diaria-verify-email
description: Confere e-mail (Kit e Brevo) antes de dar como pronto — teste recebido, links e boxes certos, e os envios já agendados com a versão nova. Use depois de mudar template, box, link, assunto ou renderer de e-mail. Só GET nas APIs; não envia nem altera e-mail.
---

# /diaria-verify-email [o que mudou]

## Quando usar

Depois de qualquer mudança que chegue a um e-mail: box, link, CTA, assunto,
template, renderer ou publicador. Trocar um box **não** atualiza o que já está
agendado (08/12: o envio da Clarice das 6h saiu com o box antigo).

## Passos

1. Escreva o esperado: um texto ou URL que **tem** de estar (`--expect`) e o
   que **não pode** mais estar (`--forbid`), tirados do box novo e do antigo.
2. **Agendados** (GET na Brevo e no Kit; chaves do `.env`):
   ```bash
   npx tsx scripts/verify-scheduled-email.ts --brevo clarice --brevo diaria \
     --kit diaria --kit cursos --expect "Título novo" --forbid "Título antigo"
   ```
   Reduza às contas tocadas; `--name-contains` (no Kit cai no assunto),
   `--subject-contains` e `--until AAAA-MM-DD` (fim do dia em BRT) restringem
   quando só parte dos envios deve mudar. Compara assunto, prévia e corpo.
   Exit 0 confere, 2 diverge, 3 não verificado. Leia o veredito inteiro: conta
   por fonte e lista o que ficou de fora; isso não foi conferido. Suspensa sai
   como aviso, e envio **já em processamento não aparece**.
   - Para URL, passe-a sem query string: a Brevo pode reescrever UTMs ao salvar,
     e `--forbid` com o UTM antigo passaria sem acusar.
   - Só faz GET nas APIs, mas a lib grava a cota da Brevo (local e KV de ops) e
     pode abrir ou fechar a issue de IP bloqueado.
3. **Clarice**: rode também, com o ciclo (`YYMM-MM`, ex. `2611-12`):
   ```bash
   npx tsx scripts/clarice-reapply-scheduled-html.ts --cycle YYMM-MM --check-drift
   ```
   Compara o HTML de cada campanha na fila com o que o reapply gravaria. Exit 0
   sem divergência, 2 diverge, 1 erro (não verificado). Precisa de `data/`.
4. **Teste recebido**: busque o teste **desta versão** antes do agent, que não
   tem shell nem Gmail (#17795): `npx tsx scripts/fetch-test-email.ts
   --edition-dir DIR --platform kit|brevo --title-file F --sent-after ISO`
   (`ISO` = hora do envio do teste). No Kit, rode em seguida
   `run-test-email-lints.ts --edition-dir DIR --email-file
   DIR/_internal/.email-body.tmp --subject-expected-file F` e passe
   `lint_report` ao agent. Então rode `review-test-email` (`platform` `kit` ou
   `brevo`, com `email_file` e `email_subject`). Sem o corpo em disco, ou com
   lint que não rodou, é "não verificado". Teste anterior à mudança não vale.
5. Links e boxes: no corpo do teste, confira o destino e o UTM dos links
   mudados. Link com cara de quebrado no dump: seguir o guard K11 do agent.
   - No Kit, os links do teste vêm como rastreio
     (`*.click.kit-mail3.com/…/{destino em base64url}`). Não abra: decodifique
     com `decodeKitClickUrl` (`scripts/lib/kit-click-url.ts`) e confira destino
     e UTM ali, com `email=` mascarado na saída. Se não decodificar, use o HTML
     de origem (na diária, `_internal/newsletter-final-kit.html`, o render da
     Etapa 4) e declare isso.

Fora do alcance do script: rascunhos, sequências e automações do Kit, e
e-mail disparado por Worker (confirmação, boas-vindas). Para esses, ler no
painel ou pela API e declarar o que foi lido.

## Evidência exigida

- id do teste (mensagem no Gmail e broadcast ou campanha) e o resultado do
  `review-test-email`;
- a linha `veredito:` do script com a quantidade de agendados lidos, mais os ids
  e horários conferidos.

## Divergência

Verificar não corrige. Relate quais envios divergem e quando saem. Campanha
Clarice já agendada se atualiza por `clarice-reapply-scheduled-html.ts`
(`--check-drift` só lê; `--apply` escreve e exige pedido do editor).

## Quando não dá para verificar

Escreva **"não verificado"** e o motivo (sem chave, API fora, sem teste desta
versão, Gmail indisponível). "Nenhum agendado" também é: diga que não havia o
que comparar e até quando isso vale. Nunca envie a terceiro para verificar;
teste novo só para a conta de teste ou o e-mail do editor, pelo script do fluxo
que gerou o e-mail, e nunca por esta skill.
