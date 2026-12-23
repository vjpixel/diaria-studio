# Pedido de exclusão de dados (LGPD)

Runbook de quando alguém pede para ter os dados apagados (#16384). Para quem só quer parar de receber, o link de cancelamento do rodapé resolve.

## Prazo

- Responder em até **15 dias** da data do pedido. É o prazo interno: a LGPD (Lei 13.709/2018) fixa 15 dias para a declaração de acesso (art. 19, II) e, para eliminação, manda atender de imediato ou responder com as razões (art. 18, §4º), nos prazos do regulamento (§5º). Fonte: <https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm>.
- A Resolução CD/ANPD nº 2/2022 (art. 14) dá prazo em dobro a agentes de pequeno porte. O enquadramento do projeto não foi avaliado; não contar com ele. <https://www.gov.br/anpd/pt-br/acesso-a-informacao/institucional/atos-normativos/regulamentacoes_anpd/resolucao-cd-anpd-no-2-de-27-de-janeiro-de-2022>
- A [página de privacidade](https://arquivo.diar.ia.br/privacidade) promete o direito de pedir exclusão pelo e-mail de contato e não cita prazo.

## Passos

Rodar fora do horário das tasks agendadas (`docs/scheduled-tasks-registry.md`), que escrevem nos mesmos arquivos.

1. Confirmar que o pedido veio do próprio endereço. Se não, responder pedindo que escreva dele.
2. Na máquina com `data/` e `.env` completo, simular:

   ```bash
   npx tsx scripts/lgpd-forget.ts
   ```

   O comando pede o e-mail no prompt. Se a pessoa usa mais de um, redirecionar um arquivo com um por linha e apagar o arquivo depois. Não há opção `--email`, de propósito.
3. Aplicar, em até 24 horas da simulação:

   ```bash
   npx tsx scripts/lgpd-forget.ts --execute
   ```

   O endereço é pedido duas vezes (num arquivo redirecionado, cada um aparece duas vezes).
4. Ler o código de saída:
   - **0**: seguir.
   - **1**: resolver cada `[falhou]` e `[nao_verificado]` e rodar de novo (repetir é seguro). Enquanto houver falha remota, os arquivos locais não são tocados; se a descoberta nos stores locais falhar, nada é apagado.
   - **3**: nenhum store tem o endereço; conferir a digitação.
   - **4**: tudo tratado; falta abrir à mão os arquivos marcados `[conferir]`.

   O evento de cancelamento do Kit pode chegar depois: se `kv-kit-events` pedir nova rodada, rodar de novo em alguns minutos.
5. Fazer à mão o que é `[retido]` e cabe fazer: painel do Stripe, apoia.se, MillionVerifier, correspondência no Gmail.
6. Informar o pedido a quem recebeu os dados, para repetir a exclusão (LGPD, art. 18, §6º).
7. Responder à pessoa: o que foi apagado, o que ficou retido e por quê.

## O que o comando faz

A lista dos stores, com a ação e o motivo de cada um, é `scripts/lib/lgpd-stores.ts`. Store novo com e-mail entra lá; o teste `test/lgpd-forget-16384.test.ts` cobra tabelas SQLite, bindings KV, funções de chave e contas configuradas, e a varredura final do comando aponta arquivo de `data/` que ainda cite a pessoa.

O `run-log` não é alterado: o comando só avisa onde a pessoa aparece.

## Registro e novo cadastro

O pedido fica em `data/lgpd/forget-ledger.jsonl` como HMAC do e-mail normalizado (minúsculas, sem espaços; no Gmail, sem pontos e sem `+alias`; nos demais domínios o `+alias` é outro endereço). A chave é `LGPD_FORGET_KEY` ou, na falta dela, `POLL_SECRET`. **Antes de rotacionar o `POLL_SECRET`, gravar o valor antigo em `LGPD_FORGET_KEY`** em todas as máquinas; com a chave errada os syncs que consultam o registro param com erro.

Se a própria pessoa voltar a se cadastrar, retirar o pedido (o endereço é pedido duas vezes):

```bash
npx tsx scripts/lgpd-forget.ts --desfazer
```

Isso só tira o pedido desse registro; a lista de esquecimento da Clarice (`clarice-forget.ts`) e a supressão nas plataformas de envio são à parte.

## Limites

- A API v4 do Kit não apaga assinante: para apagar o registro inteiro, usar o painel.
- A varredura final procura os endereços como informados e achados. ZIP, XLSX e PDF não são lidos: nas pastas tratadas, aparecem como `[conferir]`.
- CSV que perderia mais de 20 linhas não é reescrito e sai como falha.
- Cópias de segurança e versões antigas têm tratamento próprio.
