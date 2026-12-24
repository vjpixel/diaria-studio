---
name: diaria-verify-studio
description: Confere mudança no Studio — a tela alterada carrega e a ação principal funciona, sem erro no console nem no log. Use depois de mexer em scripts/studio-ui/ ou em dado que uma tela do Studio lê.
---

# /diaria-verify-studio [rota]

## Quando usar

Depois de mudança em `scripts/studio-ui/**` ou em `scripts/lib/**` que alimente
uma tela ou rota do Studio.

## Passos

1. Suba o Studio **do checkout que tem a mudança**, em porta própria, em
   background (a 4174 é a do serviço do dia a dia, com o código antigo):
   ```bash
   npx tsx scripts/studio-ui/server.ts --port 4199 --no-snapshot-push
   ```
   Worktree sem `data/` mostra telas vazias: serve para carga e layout, não para
   dado real. Ao terminar, encerre só o processo que você subiu (id da tarefa ou
   PID), nunca por nome de imagem.
2. Abra a rota no navegador embutido (`http://127.0.0.1:4199/...`): screenshot,
   texto da página e erros do console.
3. Execute a ação principal da tela. Só leitura ou filtro: execute. Botão que
   publica, envia, agenda, grava em serviço externo ou roda script de
   publicação: **não clique**; peça ao editor ou use dado de teste local.
4. Leia o log do processo: nenhuma exceção nem rota 500.
5. Mudou rota de API: um GET nela, conferindo o campo novo.
6. Mudou layout: repetir em largura de celular (`resize_window` `mobile`).

Acesso remoto (túnel e Access) tem verificação própria:
`scripts/studio/verify-remote-tunnel.ts`.

## Evidência exigida

Rota, screenshot da tela alterada, o que a ação fez, console sem erro e o trecho
do log (ou "log sem erro"). Depois do merge, o serviço do dia a dia só mostra a
mudança após reiniciar e atualizar o checkout: diga se isso foi conferido.

## Quando não dá para verificar

Escreva **"não verificado"** e o motivo (sem dado em `data/`, ação que
publicaria, sem navegador, porta ocupada). Teste unitário verde não substitui a
tela carregada.
