---
name: diaria-verify-site
description: Confere site e Workers no ar — página abre no celular e no desktop, formulário e links funcionam, e a versão publicada é a do merge. Use depois de mergear mudança em workers/ ou em página gerada, antes de dizer que está no ar.
---

# /diaria-verify-site [url ou worker]

## Quando usar

Depois de PR que muda `workers/**`, código do bundle em `scripts/lib/**` ou
conteúdo publicado numa página. PR aberta ainda não está no ar: o relato é
"não verificado (falta merge e deploy)", com preview local se couber.

## Passos

1. **Versão no ar é a do merge.** Atualize o checkout (`git fetch`) e rode:
   ```bash
   npx tsx scripts/worker-drift-check.ts --dry-run
   ```
   (`CLOUDFLARE_ACCOUNT_ID` e `CLOUDFLARE_WORKERS_TOKEN`; só lê). Exit 1 =
   algum Worker não foi verificado (o resumo diz quantos). **O exit 0 não basta**:
   leia a linha do Worker tocado; `error`, `deploy_blocked`, `[fecho incompleto: ...]` ou linha
   ausente são "não verificado". Ele compara
   datas de deploy e de commit no checkout atual, não o conteúdo: confira também
   na página um texto ou elemento que a mudança introduziu. Deploy pendente:
   pare aqui e diga qual Worker.
2. **Resposta da URL pública:** status e o trecho novo.
   ```bash
   curl -sS -o page.html -w "%{http_code} %{url_effective}\n" -L 'URL'
   ```
3. **Celular e desktop:** no navegador embutido, abra a URL, `resize_window`
   `mobile` e depois `desktop`, um screenshot de cada, e leia os erros do
   console. Sem rolagem lateral, texto cortado nem imagem quebrada.
4. **Links** tocados:
   ```bash
   npx tsx scripts/verify-accessibility.ts "URL1,URL2" links.json
   ```
5. **Formulário:** confira presença, `action` e campos. Enviar cria dado de
   verdade: peça ao editor que envie com a conta dele, ou use preview local
   (`wrangler dev`) com dado de teste.
6. Casos com script próprio: Retrospectiva,
   `verify-retrospectiva-page.ts --cycle YYMM-MM --no-state`. Posts agendados
   não são site: `verify-facebook-posts.ts`, `verify-twitter-posts.ts`,
   `verify-tiktok-posts.ts` e `verify-scheduled-post.ts`.

## Evidência exigida

URL, status HTTP, linha do drift check do Worker, o trecho que prova a versão
nova, e os dois screenshots (celular e desktop).

## Quando não dá para verificar

Escreva **"não verificado"** e o motivo (sem deploy, sem credencial Cloudflare,
página atrás de login ou de paywall, navegador indisponível), item por item: um
200 não cobre layout nem formulário. Nunca faça deploy nem publique por esta
skill.
