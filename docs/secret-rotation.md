# Rotação de credenciais e playbook de emergência

Este doc é o ponto único de consulta quando alguma credencial expira, é revogada, ou precisa rotação proativa. Cobre as credenciais usadas pela pipeline da diar.ia.br.

> As 3 credenciais desta tabela que moram em env var (`CLARICE_API_KEY`, `GEMINI_API_KEY`, `CLOUDFLARE_API_TOKEN`) agora sincronizam entre máquinas via Doppler — ao rotacionar, atualizar o valor no vault e rodar `npm run sync-env` em cada máquina em vez de editar `.env` à mão em cada uma. Google OAuth e Facebook Page token são arquivos de credencial (`~/.config/diaria/.credentials.json`, `~/.config/diaria/.fb-credentials.json`), não `.env` vars — continuam fora do Doppler de propósito (o refresh token do Google tem ainda uma cópia como secret do Worker `infra-watchdog`, ver a seção dele). Detalhes: `docs/doppler-env-sync.md` (#5149).

> Em emergência (edição em produção e algo está quebrando agora): pula direto pro [Playbook emergencial](#playbook-emergencial) no fim deste doc.

---

## Inventário

| Credencial | Onde mora | Expiração típica | Sinal típico de falha |
|---|---|---|---|
| `CLARICE_API_KEY` | env var (`.env` + shell + `claude_desktop_config.json`) | Sem expiração nativa | `mcp__clarice__correct_text` retorna 401/403 |
| `GEMINI_API_KEY` | env var (`.env`) | Sem expiração nativa | `scripts/gemini-image.js` (só manual) retorna 401/`PERMISSION_DENIED`, tradução do É IA? falha |
| Login Codex (ChatGPT) | `~/.codex/auth.json` por máquina | Sessão pode expirar | preflight do Stage 0 (`codex login status`, #9093) marca `expired`; o `agy` segue gerando, sem a reserva por assinatura (#17651); o vídeo único do Instagram para, porque só usa o Codex (#17645) |
| Google OAuth (`refresh_token`) | `~/.config/diaria/.credentials.json` | Raramente expira (revogação manual ou 6 meses sem uso) | `google-auth.ts` retorna `invalid_grant` |
| Facebook Page token | `~/.config/diaria/.fb-credentials.json` (`page_access_token`) | 60 dias se short-lived; nunca se long-lived com renew | `publish-facebook.ts` retorna 190 (`OAuthException`) |
| `INSTAGRAM_ACCESS_TOKEN` | Doppler + `.env` (Neo e 300) + secret do Worker `diaria-linkedin-cron` | Sem expiração (token de usuário do sistema) | Itens `channel="instagram"` vão pra DLQ no Worker; `publish-instagram.ts` retorna 190 (`OAuthException`) |
| `BREVO_DIARIA_API_KEY` | Doppler + `.env`; copiada no secret `BREVO_API_KEY` do Worker `retrospectiva` (ao rotacionar, repetir `npx tsx scripts/sync-retrospectiva-worker-secret.ts --secret BREVO_API_KEY --push`) e no secret `BREVO_DIARIA_API_KEY` dos Workers `reativar` e `brevo-dashboard` (`wrangler secret put` em cada um). `diaria-site` e `poll` têm um `BREVO_API_KEY` cuja conta o repo não fixa: conferir | Sem expiração nativa (até revogação) | Brevo responde 401; no `retrospectiva`, log `envio recusado pela Brevo (HTTP 401)` |
| `CLOUDFLARE_API_TOKEN` | env var (`.env`) | Sem expiração nativa (até revogação) | `cloudflare-image.js` retorna 401 / `Authentication error` |
| `CLOUDFLARE_WORKERS_TOKEN` (dois tokens com o mesmo nome, ver a seção) | Doppler + `.env` (máquinas); **secret do GitHub** (só do CI) | Sem expiração nativa (até revogação) | `wrangler deploy` no CI falha com `Authentication error [code: 10000]` |
| `BOT_APP_PRIVATE_KEY` (App `diaria-ci-pr`, #16376) | **secret do environment `bot-pr`** do GitHub | Sem expiração nativa (até revogação) | passo "Token do App" falha em `regen-home.yml`/`weekly-bug-heatmap.yml`; chave nova: Settings do App, depois `gh secret set BOT_APP_PRIVATE_KEY --env bot-pr` |
| Beehiiv MCP OAuth | `claude.ai/settings/connectors` | Desconhecido (gerenciado pela claude.ai) | Subagentes que usam Beehiiv MCP retornam erro de auth |
| Gmail MCP OAuth | `claude.ai/settings/connectors` | Desconhecido (gerenciado pela claude.ai) | A busca reserva do e-mail de teste (Etapas 5/6) falha com erro de auth do Gmail MCP |

---

## Por credencial

## Provar um token (#17292)

Token recém-colado se prova com uma consulta de **leitura** à API, nunca com um
publicador: `publish-instagram.ts` ignorava `--dry-run` e publicava de verdade, e
exit 0 de um ensaio não prova que a API foi chamada. Esperado: status `200` com o
`id` da conta. `401`, ou `400` com `code: 190`, é token inválido. Os comandos
leem o `.env` sem imprimir o valor:

```bash
# Facebook Page (se o token estiver no .env; no arquivo, ver a seção do Facebook)
node --env-file=.env -e 'fetch("https://graph.facebook.com/v25.0/me?fields=id,name&access_token="+process.env.FACEBOOK_PAGE_ACCESS_TOKEN).then(async r=>console.log(r.status, await r.text()))'
# Instagram
node --env-file=.env -e 'fetch("https://graph.facebook.com/v25.0/"+process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID+"?fields=id,username&access_token="+process.env.INSTAGRAM_ACCESS_TOKEN).then(async r=>console.log(r.status, await r.text()))'
# Threads
node --env-file=.env -e 'fetch("https://graph.threads.net/v1.0/me?fields=id,username&access_token="+process.env.THREADS_ACCESS_TOKEN).then(async r=>console.log(r.status, await r.text()))'
```

Google e Cloudflare têm checagem própria: `npx tsx scripts/check-google-token.ts`
e `npx tsx scripts/check-cloudflare-token.ts` (este sai 0 também em erro de
rede transitório: ler a saída, não só o código).

### `CLARICE_API_KEY`

- **Para que serve:** revisão linguística no Stage 2 (`mcp__clarice__correct_text`).
- **Onde gerar:** painel da Clarice (entrar em contato com o operador da API; chave hoje vem por canal manual).
- **Onde atualizar:**
  1. `.env` local — substituir o valor de `CLARICE_API_KEY=`. É dele que o MCP lê a key desde o #11251 (`headersHelper` `scripts/mcp/clarice-headers.mjs`). O Claude Code tira do ambiente do helper toda var com `KEY` no nome, então a key do ambiente (passo 2) **não** chega ao helper: ela só conta pelo header estático `${CLARICE_API_KEY}` do `.mcp.json`, usado quando o helper não roda (pasta sem trust aceito) ou devolve `{}` (key ausente no `.env`). Atualize os dois lugares.
  2. Shell ambiente persistente:
     ```powershell
     [Environment]::SetEnvironmentVariable("CLARICE_API_KEY", "NOVO_TOKEN", "User")
     ```
     ou no `.zshrc`/`.bashrc` no Linux/macOS.
  3. `claude_desktop_config.json` (mesmo token) — chaves do MCP Clarice local declaradas em `mcpServers.clarice.env.CLARICE_API_KEY`.
- **Como testar:**
  ```bash
  npx tsx -e 'console.log(process.env.CLARICE_API_KEY?.slice(0,8))'
  ```
  e depois rodar Stage 2 manualmente em uma edição de teste.
- **Downtime esperado durante rotação:** ~1 min (reabrir terminal pra carregar env nova).
- **Cadência sugerida:** rotacionar a cada 6 meses ou imediatamente se houver vazamento.

### `GEMINI_API_KEY`

- **Para que serve:** texto apenas (tradução do É IA? e monitor GEO). Imagem só como último recurso, depois de todos os geradores por assinatura falharem (#17649); à mão, `gemini-image.js --allow-paid-api`.
- **Onde gerar:** [Google AI Studio → Get API key](https://aistudio.google.com/app/apikey).
- **Onde atualizar:** `.env` local.
- **Como testar:**
  ```bash
  curl -H "x-goog-api-key: $GEMINI_API_KEY" \
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1"
  ```
  esperado: HTTP 200 com lista de modelos.
- **Downtime esperado:** ~30 segundos.
- **Cadência sugerida:** a cada 90 dias ou se houver suspeita de vazamento.
- **Fallback temporário:** nenhum ajuste de imagem é necessário: a geração de imagens não usa esta key (ver `docs/antigravity-image.md`).

### Google OAuth (`~/.config/diaria/.credentials.json`)

- **Para que serve:** Drive sync (Stage 0/1/2/3/4 entre gates) + Gmail inbox drain (Stage 1) + e-mail do vigia externo do 300 (Worker `infra-watchdog`).
- **Onde gerar:**
  1. [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials) — criar OAuth 2.0 Client ID tipo "Desktop app" (caso `GOOGLE_CLIENT_ID`/`SECRET` estejam faltando).
  2. Rodar setup único:
     ```bash
     npx tsx scripts/oauth-setup.ts
     ```
     Abre browser → consent screen → grava `~/.config/diaria/.credentials.json` (0600) com `access_token` + `refresh_token`.
- **Onde atualizar:** o arquivo `~/.config/diaria/.credentials.json` desta máquina (#16377: um token por máquina, fora de `data/`; rodar o setup em cada uma). `data/.credentials.json` só é lido enquanto o novo não existir; depois da cópia, editar ou apagar o de `data/` não tem efeito.
- **Trocar o login (revogar e refazer)**, fora do horário da edição: entre o passo 1 e o 2 nada que usa o Google funciona.
  1. **Revogar os tokens antigos, em todas as máquinas, antes de refazer o login em qualquer uma** (depois do setup o arquivo já guarda o token novo, e uma revogação tardia pode derrubar o acesso recém-emitido). O token vai pelo stdin, sem aparecer na tela nem na linha de comando; esperado: `200` (`400` se o acesso já tinha sido revogado por outra máquina).
     ```bash
     T=$(node -p 'JSON.parse(require("fs").readFileSync(require("os").homedir()+"/.config/diaria/.credentials.json","utf8")).refresh_token || process.exit(1)') \
       && [ -n "$T" ] && printf 'token=%s' "$T" | curl -s -o /dev/null -w '%{http_code}\n' --data @- https://oauth2.googleapis.com/revoke; unset T
     ```
     **Não revogue pela lista de apps da Conta Google, procurando pelo nome:** ali `diar.ia.br` é o app do Google Ads, de outro projeto (removê-lo derruba o relatório de anúncios), e `rclone` é o do rclone. Não toque em nenhum dos dois.
  2. **Refazer o login** com `npx tsx scripts/oauth-setup.ts`, em cada máquina. No `300`, sem navegador local, abra antes o túnel na máquina onde está o navegador, rode o setup dentro dessa sessão e abra ali a URL que ele imprimir:
     ```bash
     ssh -L 8765:localhost:8765 <usuario>@<endereco-do-300>
     # já dentro da sessão no 300:
     cd ~/diaria-studio && npx tsx scripts/oauth-setup.ts
     ```
     Se o consentimento terminar em `ERR_CONNECTION_REFUSED`, o túnel faltou: com o setup ainda esperando, abra o túnel em outro terminal e recarregue a página.
  3. **Regravar o secret do Worker** (abaixo).
  4. **Conferir o resto:** `npx tsx scripts/check-google-token.ts` em cada máquina e o token do YouTube (abaixo).
- **Cópia fora das máquinas: Worker `infra-watchdog` (#16491).** O vigia externo do 300 manda os e-mails "[infra] 300 sem heartbeat", "sem acesso a {host}" e "voltou" com os secrets `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` (escopo `gmail.send`) e `EDITOR_EMAIL`, gravados no próprio Worker. Ele não lê arquivo nem `.env`: **revogado o token antigo, o aviso de queda do 300 deixa de sair, e isso só aparece no log do Worker.** É o único consumidor do token fora das máquinas (nenhum outro Worker nem secret do GitHub Actions o usa). Depois de reemitir o token, na máquina onde o `oauth-setup.ts` rodou (sem o arquivo ou sem o campo, o comando para antes de gravar; o `wrangler` aceitaria um valor vazio). O `wrangler` pede `CLOUDFLARE_API_TOKEN`, que o terminal não tem: o comando o monta a partir do `CLOUDFLARE_WORKERS_TOKEN` do Doppler, num subshell que descarta tudo ao terminar.
  ```bash
  cd workers/infra-watchdog   # a partir da raiz do repo
  (
    CLOUDFLARE_API_TOKEN=$(doppler secrets get CLOUDFLARE_WORKERS_TOKEN --plain --project diaria-studio --config dev) \
      && CLOUDFLARE_ACCOUNT_ID=$(doppler secrets get CLOUDFLARE_ACCOUNT_ID --plain --project diaria-studio --config dev) \
      && T=$(node -p 'JSON.parse(require("fs").readFileSync(require("os").homedir()+"/.config/diaria/.credentials.json","utf8")).refresh_token || process.exit(1)') \
      && [ -n "$CLOUDFLARE_API_TOKEN" ] && [ -n "$CLOUDFLARE_ACCOUNT_ID" ] && [ -n "$T" ] \
      && export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID \
      && printf %s "$T" | npx wrangler secret put GOOGLE_REFRESH_TOKEN
  )
  ```
  Se o client OAuth também mudou, regravar `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` do mesmo jeito (`wrangler secret put`, valor pelo stdin ou pelo prompt).
- **Como testar o envio do vigia:** o Worker não tem rota para disparar e-mail; o teste é o ensaio de `docs/infra-300-watchdog.md` (passo 6): no 300, `systemctl --user stop diaria-infra-300-heartbeat.timer` por mais de 20 min, conferir a chegada do "[infra] 300 sem heartbeat", religar com `systemctl --user start diaria-infra-300-heartbeat.timer` e conferir o "[infra] 300 voltou". Parar só o timer, nunca o 300.
- **Mesmo client, outro token:** o `YOUTUBE_REFRESH_TOKEN` usa o mesmo client OAuth. Na troca de 29/12/2026 a revogação pelo endpoint não derrubou o token do YouTube; ainda assim, conferir depois de revogar e reemitir com `scripts/youtube-oauth-setup.ts` se falhar.
- **Access token fica fora do arquivo (#16190).** O arquivo guarda client e refresh token; o access token (1h) vive num cache local por máquina em `~/.cache/diaria/google-access-token.json` (0600; `XDG_CACHE_HOME` respeitado), ignorado se for de outro refresh token/client e apagado pelo `oauth-setup.ts`. Renovar o token não regrava mais o arquivo. O `oauth-setup.ts` segue gravando `access_token`/`expiry_ms` no arquivo de propósito (código antigo em outra máquina ainda lê esses campos).
- **Como testar:**
  ```bash
  npx tsx -e 'import("./scripts/google-auth.ts").then(m => m.getAccessToken()).then(t => console.log("ok", t.slice(0,12)))'
  ```
  esperado: prefixo de access_token válido (`ya29.`...).
- **Sinais de revogação:** `invalid_grant` no log → o refresh_token foi revogado (manual ou inatividade). Re-rodar `oauth-setup.ts`.
- **Downtime esperado:** ~3-5 minutos (re-consent no browser).
- **Cadência sugerida:** sem rotação ativa necessária; só após revogação ou suspeita de comprometimento.

### Facebook Page token (`~/.config/diaria/.fb-credentials.json`)

- **Para que serve:** publicação Stage 6 dos posts no Facebook (Page) via Graph API.
- **Onde gerar:**
  1. [Meta for Developers → Tools → Graph API Explorer](https://developers.facebook.com/tools/explorer/).
  2. Selecionar app Diar.ia → `Get User Access Token` com permissões `pages_show_list` + `pages_manage_posts` + `pages_read_engagement`.
  3. Trocar o User token short-lived por **long-lived Page token** (não expira) seguindo o fluxo:
     ```
     GET /oauth/access_token?grant_type=fb_exchange_token&
         client_id={app_id}&
         client_secret={app_secret}&
         fb_exchange_token={short_lived_user_token}
     ```
     Depois `GET /me/accounts` retorna o `access_token` da Page.
- **Onde atualizar:** `~/.config/diaria/.fb-credentials.json` (0600; `data/.fb-credentials.json` só é lido enquanto o novo não existir, #16377), no campo `page_access_token`. Manter `page_id` e `api_version` inalterados se ainda válidos.
- **Como testar:** consulta de leitura (abaixo), nunca com um publicador (#17292).
  ```bash
  T=$(node -p 'JSON.parse(require("fs").readFileSync(require("os").homedir()+"/.config/diaria/.fb-credentials.json","utf8")).page_access_token')
  curl -s -w "\n%{http_code}\n" "https://graph.facebook.com/v25.0/me?fields=id,name&access_token=$T"; unset T
  ```
  esperado: `200` com o `id` e o nome da Página.
- **Sinais de expiração:** Graph API retorna `code: 190 OAuthException — Error validating access token`. Aparece no `06-social-published.json` como `status: "failed"` com `reason` mencionando `OAuth`.
- **Downtime esperado:** 5-10 minutos (Graph API Explorer + token exchange manual).
- **Cadência sugerida:** mesmo com long-lived, rotacionar **a cada 90 dias** por higiene + verificar permissões da app.

### `INSTAGRAM_ACCESS_TOKEN` (usuário do sistema) (#11804)

- **Para que serve:** publicação no Instagram da @diar.ia.br pela Graph API — agendada pelo Worker `diaria-linkedin-cron` (Stage 5, carrossel/Reels e o 1º comentário do 4º post) e direta por `scripts/publish-instagram.ts` sem `--schedule`. `scripts/social-followers-collect.ts` e `scripts/probe-instagram-comment-scope.ts --source local` também leem do `.env`.
- **Qual token é o de produção:** token de **usuário do sistema** (`SYSTEM_USER`), usuário `vjpixel`, app **Vigil.ia.br**, **sem expiração**. Conferido na renovação da #11731 (02/11/2026).
- **Onde NÃO gerar:** no Graph API Explorer. O Explorer devolve token de usuário comum, que expira em horas — o Instagram para de publicar no dia seguinte, sem aviso antes do disparo.
- **Onde gerar:**
  1. [Meta Business Settings](https://business.facebook.com/settings): a página pede para escolher o portfólio (**Diar.ia**) e redireciona para `business.facebook.com/latest/settings/system_users` → **Usuários do sistema** → `vjpixel` (caminho conferido na renovação da #12348, 08/11/2026).
  2. **Gerar novo token** → app **Vigil.ia.br** → expiração **Nunca**.
  3. Permissões exigidas: `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments` (sem esta o 1º comentário do 4º post não sai e o post usa a linha da bio, #11731), `instagram_manage_insights` e `read_insights` (sem estas duas a métrica `follower_count` do IG Insights responde `(#10) Application does not have permission for this action`, Fase 2 da #8260). Na tela de permissões, as `pages_*` e as de publicação já vêm marcadas; as duas de insights não: buscar cada uma pelo nome no seletor e marcar à mão. A Meta pede para **adicionar ao app** as permissões que o app ainda não tinha antes de liberar o **Gerar**. Antes de gerar, colar o token atual no [Access Token Debugger](https://developers.facebook.com/tools/debug/accesstoken/) e marcar no novo pelo menos os mesmos escopos que ele lista (os `pages_*` que vierem junto são o caminho do token até a conta do Instagram, pela Página vinculada).
  4. **O token só aparece uma vez.** Copiar com o botão **Copiar** da própria tela, antes de fechar o diálogo, e colar direto no Doppler; fechou sem copiar, é gerar outro.
  5. Conferir que o usuário do sistema tem a Página da diar.ia.br e a conta do Instagram atribuídas como ativos (mesma tela, **Atribuir ativos**); sem isso o token sai válido mas sem acesso à conta.
- **Onde atualizar (os 3 destinos, sempre juntos):**
  1. **Doppler** — `INSTAGRAM_ACCESS_TOKEN` no vault, depois `npm run sync-env` em cada máquina (`docs/doppler-env-sync.md`).
  2. **`.env` do Neo e do 300** — confirmar que o `sync-env` levou o valor novo às duas máquinas (o `.env` atrasa em relação ao vault quando o sync não roda). O `sync-env` aborta (`LocalOnlyEnvKeysError`, sem escrever nada) quando o `.env` da máquina tem chave que não está no vault e não está em `MACHINE_LOCAL_ENV_KEYS` (`scripts/sync-env.ts`; hoje `GOOGLE_APPLICATION_CREDENTIALS`, `DOPPLER_MCP_TOKEN` e `DIARIA_VIDEO_CACHE_DIR`, esta desde a #12430). O `.env` do 300 é o candidato mais provável a cair nisso. A mensagem lista as chaves; subir a chave pro vault ou, se ela é mesmo local daquela máquina, incluí-la em `MACHINE_LOCAL_ENV_KEYS`. `--force` sobrescreve e tira a chave do `.env` (fica só no `.env.bak`).
  3. **Secret do Worker** — `cd workers/linkedin-cron && npx wrangler secret put INSTAGRAM_ACCESS_TOKEN`. O Worker não lê o `.env`: esquecer este passo deixa o agendamento (o caminho padrão do Stage 5) com o token velho.
- **Como testar (só leitura, não publica nada):**
  ```bash
  npx tsx scripts/probe-instagram-comment-scope.ts --edition-dir data/editions/{AAMMDD}/ --source local   # token do .env
  npx tsx scripts/probe-instagram-comment-scope.ts --edition-dir data/editions/{AAMMDD}/ --source worker  # token do Worker
  ```
  esperado: `granted: true` nas duas origens em `_internal/instagram-comment-scope.json`. Para conferir tipo e expiração, colar o token no [Access Token Debugger](https://developers.facebook.com/tools/debug/accesstoken/): `Type: System User` e `Expires: Never`.

  Pela API, sem colar o token em página nenhuma (o `debug_token` aceita o próprio token como `access_token`; ler o token do `.env`/Doppler numa variável de shell, nunca escrevê-lo em arquivo ou comando salvo):
  ```bash
  curl -s "https://graph.facebook.com/v25.0/debug_token?input_token=$INSTAGRAM_ACCESS_TOKEN&access_token=$INSTAGRAM_ACCESS_TOKEN"
  curl -s -o /dev/null -w "%{http_code}\n" "https://graph.facebook.com/v25.0/$INSTAGRAM_BUSINESS_ACCOUNT_ID/insights?metric=follower_count&period=day&access_token=$INSTAGRAM_ACCESS_TOKEN"
  ```
  esperado: no `debug_token`, `is_valid: true`, `type: "SYSTEM_USER"`, `expires_at: 0` e os 5 escopos do passo 3 em `scopes`; no `follower_count`, `200`. Erro `#10` no segundo = faltou `instagram_manage_insights`/`read_insights`.
- **Sinais de expiração/token errado:** DLQ do Worker com `OAuthException`/`code: 190` em itens `channel="instagram"`; `granted: false` no probe do Stage 4.
- **Downtime esperado:** 5-10 minutos (gerar + Doppler + `wrangler secret put`).
- **Cadência sugerida:** sem rotação ativa (token não expira); rotacionar se houver vazamento, se a app mudar ou se o usuário do sistema perder um ativo.

### `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`

- **Para que serve:** acesso à API da Cloudflare em scripts manuais (`redate-edition.ts`, `d1-locks-setup.ts`) e em `cloudflare-image.js`, que só roda à mão com `--allow-paid-api`. Não entra na geração de imagens da pipeline (#16277).
- **Onde gerar:**
  - Account ID: visível em qualquer URL `dash.cloudflare.com/{account_id}/...`.
  - Token: [Cloudflare → My Profile → API Tokens](https://dash.cloudflare.com/profile/api-tokens) → "Create Token" com o scope do uso (**Workers KV Storage** para `redate-edition.ts`, **D1 Edit** para `d1-locks-setup.ts`, **Workers AI** só para o `cloudflare-image.js` manual).
- **Onde atualizar:** `.env` local.
- **Como testar:**
  ```bash
  curl -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/ai/models/search?per_page=1"
  ```
  esperado: HTTP 200 com lista paginada de modelos.
- **Downtime esperado:** ~30 segundos.
- **Cadência sugerida:** a cada 6 meses ou após qualquer suspeita. Free tier não tem limite que mude com idade do token.

### `CLOUDFLARE_WORKERS_TOKEN` (máquinas e CI) (#12119)

- **São dois tokens desde 27/12/2026 (#16375):** o das máquinas, **"Edit Cloudflare Workers"** (ID começando com `2f71911b`), e o do CI, **`diaria-github-actions-deploy`**. Vazou o do CI, revoga-se só ele, sem parar as máquinas. Os dois são tokens de usuário (My Profile > API Tokens). Os valores nunca vão para o repo.
- **Permissões do token do CI:** na conta, Workers, Workers KV Storage e Workers R2 Storage (Edit; o KV é usado pelo `refresh-coupons-kv.yml`, e o R2 é exigido pelo deploy de Worker com binding R2, #11412); na zona `diar.ia.br`, Workers Routes (Edit) e Zone (Read). **Não cria nem apaga Worker:** o primeiro deploy de um Worker novo precisa sair de uma máquina, com o outro token.
- **Onde mora cada um** (mesmo nome de variável, valores **diferentes**):
  1. Doppler/`.env` (`CLOUDFLARE_WORKERS_TOKEN`), lido por dezenas de scripts locais (escrita em KV, `worker-drift-check.ts`, `eia-compose.ts`, `publish-daily-brevo.ts` etc.; `grep -rl CLOUDFLARE_WORKERS_TOKEN scripts/` lista todos).
  2. Secret do GitHub Actions `CLOUDFLARE_WORKERS_TOKEN` (de repo; no environment `production` depois da migração do #16375), que os workflows de deploy (`.github/workflows/deploy-worker.yml` e os `deploy-*.yml` standalone) passam ao `wrangler` como `CLOUDFLARE_API_TOKEN`, e que o `refresh-coupons-kv.yml` usa para gravar no KV.
- **Por que isto está escrito:** a #11412 ficou bloqueada de 28/10 a 04/11/2026 com `Authentication error [code: 10000]` no R2, diagnosticada como "o token não tem permissão R2". O token do `.env`/Doppler já tinha a permissão; o secret do GitHub, gravado em 01/07, guardava **outro** token. Em 04/11 o secret foi trocado pelo valor do `.env`. Antes de concluir "falta permissão", conferir qual token está em cada lugar.
- **Como conferir qual token está em uso** (devolve o ID, nunca o valor):
  ```bash
  curl -s -H "Authorization: Bearer $CLOUDFLARE_WORKERS_TOKEN" \
    "https://api.cloudflare.com/client/v4/user/tokens/verify"
  ```
  esperado na máquina: `"success": true` e `result.id` começando com `2f71911b`. O secret do GitHub não pode ser lido de volta: para conferir o do CI, rodar o mesmo `curl` num step temporário de workflow (imprime só o `result.id`) e comparar com o ID do `diaria-github-actions-deploy` no painel.
- **Onde atualizar ao rotacionar:** o das máquinas, no Doppler (e `npm run sync-env` em cada uma); o do CI, só no GitHub (`gh secret set CLOUDFLARE_WORKERS_TOKEN`, ou com `--env production` depois da migração do #16375). Nunca copiar um por cima do outro, salvo como contorno temporário se o do CI falhar.
- **Não confundir com `CLOUDFLARE_API_TOKEN`** (seção acima): aquele é o token dos scripts manuais, outro token.

### Beehiiv MCP OAuth

- **Para que serve:** survey audience refresh (`/diaria-atualiza-audiencia`). Nota: dedup de edições passadas (Stage 0) hoje usa `scripts/refresh-dedup.ts` via Beehiiv REST API (`BEEHIIV_API_KEY`), não o MCP — a credencial MCP só é necessária pra audience refresh.
- **Onde gerar / re-conectar:** [claude.ai → Settings → Connectors](https://claude.ai/settings/connectors) → "Beehiiv" → reauthorize.
- **Onde atualizar:** dentro da claude.ai (não há arquivo local).
- **Como testar:** dentro do Claude Code, rodar `/mcp` — lista deve incluir `claude.ai Beehiiv` como conectado. Em seguida `/diaria-refresh-dedup` deve completar sem erro.
- **Sinais de expiração:** `/diaria-atualiza-audiencia` retorna erro de auth ou timeout repetido nas chamadas Beehiiv MCP.
- **Downtime esperado:** 2-3 minutos (re-auth no browser).

### Gmail MCP OAuth

- **Para que serve:** reserva da leitura do e-mail de teste nas Etapas 5/6: o caminho normal é `scripts/fetch-test-email.ts` (Google OAuth) e o top-level só usa o conector quando ele falha; o agent `review-test-email` só lê o arquivo (#17795). **Não** é usado pelo drain do inbox editorial — `scripts/inbox-drain.ts` (e `/diaria-inbox`) falam com a Gmail REST API via Google OAuth (`data/.credentials.json`, seção acima), nunca MCP (#10026).
- **Onde gerar / re-conectar:** [claude.ai → Settings → Connectors](https://claude.ai/settings/connectors) → "Gmail" → reauthorize.
- **Onde atualizar:** dentro da claude.ai.
- **Como testar:** dentro do Claude Code, `/mcp` deve listar `claude.ai Gmail` como conectado.
- **Sinais de expiração:** o top-level recebe erro de auth nas chamadas `mcp__claude_ai_Gmail__*` ao buscar o e-mail de teste.
- **Downtime esperado:** 2-3 minutos.

---

## Playbook emergencial

> Use quando uma edição está em produção (algum `/diaria-edicao` rodando) e algo de auth quebrou.

### 1. Identifique qual credencial falhou

Olhe o último erro:
- `data/run-log.jsonl` — filtre por `level: "error"` ou `level: "warn"` recente.
- Output do stage que falhou (gate ainda ativo).

Tabela de mapeamento erro → credencial:

| Mensagem de erro | Credencial provável | Ação |
|---|---|---|
| `OAuthException` ou `code: 190` | Facebook Page token | Rotação seção FB acima |
| `OAuthException`/`code: 190` em item `channel="instagram"` (DLQ do Worker) ou em `publish-instagram.ts` | `INSTAGRAM_ACCESS_TOKEN` | Rotação seção Instagram acima (usuário do sistema, nunca Graph Explorer) |
| `invalid_grant` | Google OAuth refresh_token | Re-rodar `oauth-setup.ts` e regravar o secret do Worker `infra-watchdog` (seção Google OAuth) |
| `Gmail API error (401)` ou `reason: "auth_expired"` no inbox drain | Google OAuth refresh_token | `npx tsx scripts/check-google-token.ts`; re-rodar `oauth-setup.ts` |
| `reason: "local_error"` (legado `gmail_mcp_error`) no inbox drain | Nenhuma — falha local (config, gravação de `data/inbox.md`/cursor) | Ler o campo `error` e corrigir a causa local |
| Erro de auth em `mcp__claude_ai_Gmail__*` (busca do e-mail de teste) | Gmail MCP | Re-conectar em claude.ai |
| `codex-image.js` ou `antigravity-image.js` falha no Stage 3 | Login do Codex ou do `agy` | `codex login`, ou refazer o login do `agy` (`docs/codex-image-setup.md`, `docs/antigravity-image.md`) |
| `Authentication error` em Cloudflare, em script local | `CLOUDFLARE_WORKERS_TOKEN` do `.env` (scripts da pipeline) ou `CLOUDFLARE_API_TOKEN` (`redate-edition.ts`, `d1-locks-setup.ts`, `cloudflare-image.js`) | Rotação da seção de cada um |
| `Authentication error` em Cloudflare, no CI (`wrangler deploy`) | `CLOUDFLARE_WORKERS_TOKEN` (secret do GitHub) | Rotação seção `CLOUDFLARE_WORKERS_TOKEN` |
| Clarice retorna 401/403 | `CLARICE_API_KEY` | Rotação seção Clarice |
| `/diaria-atualiza-audiencia` falha auth | Beehiiv MCP | Re-conectar em claude.ai |
| `scripts/refresh-dedup.ts` falha auth | `BEEHIIV_API_KEY` (env var) | Gerar novo token no dashboard Beehiiv → atualizar `.env` |

### 2. Avalie o impacto e decida fallback

| Credencial quebrada | Pior consequência | Fallback humano |
|---|---|---|
| Facebook Page token | Posts FB não saem da janela ideal de horário | Editor publica manual via Meta Business Suite (texto + imagem `04-d{N}.jpg`) |
| Google OAuth | Drive sync para; revisão pelo celular não funciona; inbox editorial não drena (`auth_expired`) | Continuar a edição sem sync; revisar no terminal |
| Login Codex expirado | As imagens ficam sem a reserva por assinatura: se o `agy` falhar ou esgotar a cota, vão para a API paga (#17649) | `codex login` na máquina e re-rodar o Stage 3 |
| Login do `agy` expirado | Todas as imagens caem no Codex (`antigravity.fallback`) e gastam a cota dele; a legenda reflete o gerador efetivo (#9095) | Refazer o login do `agy` (`docs/antigravity-image.md`) |
| Gemini API key | Tradução do É IA? e monitor GEO falham; imagem perde o último recurso (#17649) | Rotacionar |
| Cloudflare API token | Scripts manuais (`redate-edition.ts`, `d1-locks-setup.ts`) falham; nenhuma imagem depende dele | Rotacionar |
| Clarice | Stage 2 trava no diff | Pular revisão Clarice e seguir com texto bruto do writer |
| Beehiiv MCP | Dedup base não atualiza | Aceitar risco de repetir 1-2 links da última edição (ou aguardar) |
| Gmail MCP | Sem busca reserva do e-mail de teste se a Gmail REST também falhar | Editor confere o e-mail de teste à mão na parada de agendamento (Etapa 6) |

### 3. Aplique fallback OU rotacione a credencial

- **Se urgente** (edição precisa sair em < 30 min): aplicar fallback humano da tabela acima e continuar.
- **Se houver tempo** (> 30 min antes do horário de envio): rotacionar a credencial (seções acima). Cada uma tem o downtime esperado documentado.

### 4. Re-rode o stage que falhou

A pipeline é **resume-aware** — basta rodar `/diaria-edicao {AAMMDD}` novamente que ela retoma de onde parou.

### 5. Pós-incidente

Se a falha foi recorrente ou silenciosa, abrir uma issue (`P1` ou `P0` conforme severidade) em `vjpixel/diaria-studio` documentando:
- Qual credencial falhou.
- Sinal pelo qual foi detectada.
- Fallback usado.
- Sugestão de detecção pró-ativa (assertion no início do stage, healthcheck periódico, etc.).

---

## Cadência proativa de rotação

Calendário sugerido — colar no calendário do editor:

| Frequência | Credencial | Razão |
|---|---|---|
| 30 dias | Facebook Page token (se short-lived) | Margem antes do prazo de 60 dias |
| 90 dias | Facebook Page token (se long-lived) | Higiene + revisar permissões da app |
| 90 dias | Gemini API key | Best practice |
| 6 meses | Clarice API key | Sem expiração nativa, mas higiene |
| 6 meses | Cloudflare API token | Idem |
| Sem cadência | Google OAuth refresh_token | Não rotaciona ativamente; só após revogação |
| Sem cadência | `INSTAGRAM_ACCESS_TOKEN` (usuário do sistema) | Não expira; só após vazamento ou mudança de app/ativos |
| Sem cadência | Beehiiv / Gmail MCP OAuth | Gerenciado pela claude.ai |

---

## Inventário de arquivos sensíveis

No repo, todos gitignored (verificar `.gitignore`); os dois de OAuth ficam fora dele (#16377):

- `.env` — env vars locais (`.env.local` gitignored mas não mais lido, #4820 — migrar conteúdo pra `.env` se ainda existir localmente).
- `~/.config/diaria/.credentials.json` — Google OAuth (legado: `data/.credentials.json`).
- `~/.config/diaria/.fb-credentials.json` — Facebook Page token (legado: `data/.fb-credentials.json`).
- `data/inbox.md` / `data/inbox-cursor.json` — pode conter PII (#102).
- `data/run-log.jsonl` — pode citar URLs/headers em traces de erro.

Se algum destes for commitado por acidente: `git rm --cached <arquivo>`, sanitizar o working tree, força a ROTAÇÃO IMEDIATA da credencial vazada (não basta remover o commit — assumir comprometimento).

---

## Histórico de rotações

> Editor: anote aqui datas de cada rotação manual pra rastrear cadência real.

```
- 2026-04-XX — FB Page token (long-lived) — gerado via Graph API Explorer
- 2026-04-XX — Google OAuth — re-consent após install em nova máquina
- 2026-11-04 — CLOUDFLARE_WORKERS_TOKEN (secret do GitHub) — trocado pelo valor do .env/Doppler ("Edit Cloudflare Workers", 2f71911b…), #12119
- 2026-12-27 — CLOUDFLARE_WORKERS_TOKEN (secret do GitHub) — trocado por um token só do CI, `diaria-github-actions-deploy` (#16375); o do .env/Doppler não mudou
```
