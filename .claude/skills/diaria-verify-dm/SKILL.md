---
name: diaria-verify-dm
description: Confere a automação de DM da NexTags — cada palavra-chave responde com o link e o UTM certos, por canal. Use depois de mexer em palavra-chave, fluxo, automação de comentário, link ou UTM de DM, ou em CTA que peça a palavra.
---

# /diaria-verify-dm [palavra]

## Quando usar

Depois de mudança em fluxo, palavra-chave, automação de comentário ou link da
NexTags, ou antes de publicar post que peça a palavra (07/12: `QUIZ` respondia,
`AULA` não).

## O que a API permite

A API oficial (GET) lista os fluxos (`id` e `name`) e lê contatos. **Não há
leitura de disparo, de mensagem enviada nem de palavra-chave**, e não há
webhook. Fluxo existente não prova resposta: a prova é o teste de outra conta,
que é ação do editor. Nunca automatizar o painel, o Instagram ou o TikTok.

## Passos

1. Fluxos na conta (só leitura, `NEXTAGS_API_KEY`):
   ```bash
   npx tsx scripts/verify-nextags-keywords.ts --check-flows
   ```
2. Gere o registro, fora do repo ou em `data/`:
   ```bash
   npx tsx scripts/verify-nextags-keywords.ts --template > dm-AAAA-MM-DD.json
   ```
3. Peça ao editor, num pedido só: "de outra conta, faça cada teste e me mande o
   link que voltou (ou diga que não voltou nada): comentar QUIZ e AULA num post
   do @vjpixel (ação pública); mandar DM QUIZ e AULA ao @vjpixel no Instagram;
   mandar DM QUIZ e AULA ao @diar.ia.br no TikTok". Peça só as células que a
   mudança toca. A automação de comentário responde uma vez por usuário: se a
   conta já testou, o silêncio não prova nada; usar outra.
4. Anote em cada entrada `tested_at` e `reply_url` (o link **que chegou na
   DM**, copiado dela; `null` se nada chegou; sem o campo se não testado).
   Nunca anote nome, @ ou outro dado da conta que testou.
5. Compare:
   ```bash
   npx tsx scripts/verify-nextags-keywords.ts --results dm-AAAA-MM-DD.json --check-flows
   ```
   Exit 0 todas certas; 2 sem resposta, link errado ou fluxo ausente; 3 não
   verificado. Link certo sem `tested_at` (`AAAA-MM-DD`) não conta como ok. Se
   a mudança toca só parte, `--only palavra[:canal]` (repetível); o que ficou
   de fora é impresso e entra no relato como não conferido.
6. Destino: um GET em cada caminho, **sem os parâmetros UTM** (não suja a
   medição), deve responder 200.

Palavra fora do script (captação "Link diar.ia.br", "edição"): mesmo teste,
registrado à mão com palavra, canal, data e link.

## Evidência exigida

A saída do script, uma linha por palavra e canal, com a data do teste. Teste
anterior à mudança não vale.

## Quando não dá para verificar

A célula fica `nao_testado` e o relato diz **"não verificado"** e o motivo
(editor não testou, sem conta que ainda não recebeu, sem chave). Teste no
webchat da NexTags prova só o ramo "senão" do fluxo, não o comentário nem o
canal real. DM do TikTok não chega à NexTags desde 12/2026 (#15217): até um
teste novo provar o contrário, é `sem_resposta`, e post que peça a palavra no
TikTok não deve sair.
