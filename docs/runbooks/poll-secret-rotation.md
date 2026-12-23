# Runbook: POLL_SECRET rotation

**Issue tracker**: [#1082](https://github.com/vjpixel/diaria-studio/issues/1082)

> **#1186 (2026-06-12):** O diário migrou para **modo merge-tag** — a URL de voto usa `{{email}}` sem `&sig=`. `inject-poll-sig.ts` foi removido.
>
> **#4487 (2026-08): `POLL_SECRET` voltou a ter uso ATIVO** — não mais pro caminho assinado dormiente descrito abaixo, mas pra gerar `{{poll_token}}` (token opaco por assinante, substitui `{{email}}` cru na URL de voto do e-mail diário — ver `scripts/lib/shared/poll-token.ts`). **Mesmo assim, rotação NÃO exige re-rodar injetor de token** (o da Beehiiv, `scripts/inject-poll-token.ts`, foi removido na #16520)**: diferente do extinto `poll_sig`, a resolução token→email do Worker é um lookup KV (`polltoken:{token} -> email`, escrito no momento da injeção), não uma verificação de assinatura ao vivo — links já enviados com tokens computados sob o secret ANTIGO continuam resolvendo normalmente após a rotação, porque a entrada KV correspondente não expira nem depende do secret pra ser lida. Rodar `inject-poll-token.ts --force` após a rotação é opcional (só recomputa/repatcha tokens novos pra frente; não é necessário pra não quebrar nada existente).
>
> **Este runbook ainda é necessário para o ADMIN_SECRET** (usado por `close-poll.ts` via `/admin/correct`). A seção de `inject-poll-sig` (Steps 4 e pós-rotação) ficou histórica — não confundir com `inject-poll-token.ts` (#4487, removido na #16520), que era outro script, com outro propósito e outra semântica de rotação (ver nota acima). `POLL_SECRET` ainda existe no Worker (o caminho ASSINADO — `sig=` — continua dormiente), então a rotação periódica é prudente para o Worker.

## Quando rodar

- **ADMIN_SECRET:** sempre que houver suspeita de vazamento.
- **POLL_SECRET (Worker):** semestral (prudência, path dormiente). Não precisa re-rodar `inject-poll-sig.ts` após a rotação — o diário usa merge-tag.
- **Janela ideal:** fim de mês quando a edição é leve. Evitar primeiro dia útil.

## Por que rotar

`POLL_SECRET` assina `HMAC(secret, email)` no Worker (path dormiente no diário desde #1186). Se vazar, o impacto é limitado (1 voto por edição por subscriber, sem prêmio real).

`ADMIN_SECRET` autentica `close-poll.ts` (`/admin/correct`) — mais crítico para a integridade do gabarito.

## Pré-requisitos

- Editor (Pixel) logado no terminal local com `wrangler` configurado
- `.env` local com:
  - `BEEHIIV_API_KEY`
  - `BEEHIIV_PUBLICATION_ID`
  - `CLOUDFLARE_ACCOUNT_ID=5d15d8303325211d6976d73051f4b002`
- Acesso ao bash + curl

## Antes de rotacionar

- Registro de exclusões LGPD (`docs/pedido-de-exclusao-lgpd.md`, #16384): se `LGPD_FORGET_KEY` estiver vazia, gravar nela o `POLL_SECRET` atual em todas as máquinas antes de trocar; se já tiver valor, NÃO alterar (o registro foi gravado com ele).

## Procedimento

### 1. Gerar novo secret

```bash
NEW_SECRET=$(openssl rand -hex 32)
echo "$NEW_SECRET" | head -c 8
# (mostra primeiros 8 chars pra confirmar geração, NÃO loga full)
```

Persistir local pra Step 4:
```bash
export POLL_SECRET_NEW="$NEW_SECRET"
```

### 2. Update Worker secret

```bash
cd workers/poll
echo "$POLL_SECRET_NEW" | npx wrangler secret put POLL_SECRET --remote
```

Confirmação: `wrangler` mostra `Success! Uploaded secret POLL_SECRET`.

### 3. Re-deploy Worker

```bash
CLOUDFLARE_ACCOUNT_ID=5d15d8303325211d6976d73051f4b002 npx wrangler deploy
```

A partir deste momento URLs assinadas com o secret antigo vão falhar com 403 "Link inválido ou expirado". Como o diário usa modo merge-tag desde #1186, isso afeta apenas o caminho assinado do Worker (dormiente) — não há impacto em leitores atuais.

### 4. ~~Re-rodar inject-poll-sig~~ (HISTÓRICO — não executar)

> **#1186:** `inject-poll-sig.ts` foi removido. O diário usa modo merge-tag
> (`{{email}}` sem sig HMAC) — não há `poll_sig` por subscriber no Beehiiv.
> Este step é histórico e não deve ser executado.

Assinantes que votavam via URL assinada (pré-#1186) deixaram de receber
sig nas novas edições. A rotação do POLL_SECRET afeta apenas o caminho
assinado do Worker, que está dormiente desde #1186.

### 5. Update `.env` local

```bash
# Editar .env e substituir POLL_SECRET pelo novo valor
nano .env  # ou seu editor preferido
```

### 6. Smoke test

```bash
# URL antiga (gerada com secret antigo) — deve falhar
OLD_URL="..."  # qualquer URL de email pré-rotação, copiar de email recente
curl -sI "$OLD_URL" | head -3
# Esperado: HTTP/2 403 ou HTML "Link inválido ou expirado"

# URL nova — gerar manualmente e verificar OK
EMAIL="seu@email.com"
NEW_SIG=$(node -e "
  const crypto = require('crypto');
  const sig = crypto.createHmac('sha256', '$POLL_SECRET_NEW').update('$EMAIL').digest('hex');
  console.log(sig);
")
curl -sI "https://poll.diaria.workers.dev/vote?email=$EMAIL&edition=260518&choice=A&sig=$NEW_SIG&test=1" | head -3
# Esperado: HTTP/2 200 (test mode = sem KV write, válido só pra confirmar sig OK)
```

### 7. Logar rotação

Append entry em `data/secret-rotations.jsonl` (gitignored — não commitado):
```bash
mkdir -p data
echo "{\"secret\":\"POLL_SECRET\",\"rotated_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"prev_hash_prefix\":\"$(echo -n $POLL_SECRET_OLD | sha256sum | head -c 8)\",\"by\":\"Pixel\"}" >> data/secret-rotations.jsonl
```

(Hash do secret antigo só pra correlação em caso de investigação futura — nunca o secret cru.)

### 8. Limpar variáveis locais

```bash
unset POLL_SECRET_NEW POLL_SECRET_OLD
```

## Pós-rotação

- Subscribers que clicaram URL assinada (pré-#1186) nas primeiras horas pós-rotação verão 403 — comportamento esperado para path dormiente. Edições atuais usam merge-tag e não são afetadas.
- `.env` atualizado no Step 5 é suficiente — não há scripts de inject pra re-rodar.

## Rollback

**Se algo der errado no Step 3 (deploy):** o path assinado do Worker fica inconsistente, mas o diário usa merge-tag (sem sig) — leitores atuais não são afetados.

**Rollback completo:** repetir Steps 2-3 com o secret antigo (manter o velho em backup encriptado, NUNCA em git, durante ~24h após rotação pra emergência).

## Próxima rotação

Calendarize 6 meses à frente. Se Pixel quiser, adicionar lembrete via `cron` local ou um GitHub Action que abra uma issue auto-gerada `chore: POLL_SECRET rotation due` a cada 6 meses.

## Tokens de apoiador (#16386)

Cobre `apoiador_token`, `apoiador_conteudo_token`, `apoio_token` e `pref_token`. A rotação do `POLL_SECRET` sozinha NÃO revoga nenhum deles: a resolução é um lookup no KV, então o link vale enquanto a entrada existir.

### Validade

As entradas reversas dos três geradores são gravadas com `expiration_ttl` de 730 dias, renovado a cada `--push` (todas as entradas são reescritas, mesmo sem mudança no Kit). O prazo é longo porque o `/diaria-apoios-sync` é de invocação manual. A `Diaria-Apoios-Diff-Alarm` abre issue e avisa o editor quando faltam menos de 180 dias. `polltoken:` fica sem prazo (é a mesma família do É IA?). Chave gravada antes do #16386 segue sem prazo até o próximo `--push`. Quem deixou de apoiar não é mais regravado: a entrada vence 730 dias depois da última escrita, e a que foi gravada antes do #16386 nunca vence (apagar com `apoiador-revogar.ts`). O KV exige `expiration_ttl` de no mínimo 60 s e não expira chave gravada sem prazo ([documentação](https://developers.cloudflare.com/kv/api/write-key-value-pairs/)).

### Vazou o link de uma pessoa

```bash
npx tsx scripts/apoiador-revogar.ts          # e-mail pelo stdin; dry-run
npx tsx scripts/apoiador-revogar.ts --push
```

Sobe a época da pessoa (`apoiadorepoca:{sha256(e-mail)}` no `POLL`), apaga as entradas dela e ESPERA (até 3 min) a época nova aparecer no KV. Só rodar os geradores depois de o comando terminar com `revogado`; se ele sair dizendo que a época não apareceu, rodar de novo antes de qualquer gerador ou envio. O link antigo deixa de abrir (o KV pode levar até 60 s para propagar). Depois rodar o Passo 4 do `/diaria-apoios-sync` com `--push` para emitir os links novos, que só chegam à pessoa no próximo e-mail.

Limites:
- O gate de `retrospectiva.diar.ia.br` ainda aceita `?email=` (`APOIO_GATE_ACCEPT_EMAIL`); revogar o token não fecha esse caminho.
- O injetor de `voto_token` (`inject-poll-token-brevo.ts`, no envio diário) usa a época. Se não conseguir lê-la, mantém o token já gravado; quem ainda não tem token recebe o da época 0, com aviso no log.
- O pedido de exclusão (`lgpd-forget.ts`) apaga o registro de época (o registro de exclusões guarda só o hash do e-mail e sai no `--desfazer`, então a época não é levada para ele). Quem teve link revogado, pede exclusão e volta a apoiar recebe o token da época 0: o link vazado volta a abrir. Nesse caso, revogar de novo depois de rodar os geradores. A saída do `lgpd-forget.ts` avisa quando havia revogação.

### Vazaram os links em massa

1. Listar e apagar as entradas, por prefixo: `apoiadortoken:`, `apoiadorconteudo:`, `apoiadorconteudo-de:` (no `POLL` e no `ALLOWLIST`), `apoiotoken:` (`ALLOWLIST`), `preftoken:` e `polltoken:` (`POLL`).
   ```bash
   npx wrangler kv key list --namespace-id ID --prefix apoiadortoken: --remote > chaves.json
   npx wrangler kv bulk delete chaves.json --namespace-id ID --remote
   ```
   Os ids estão no `wrangler.toml` de `workers/poll` e `workers/retrospectiva`. O arquivo tem tokens: não versionar e apagar depois. Apagar `polltoken:` também invalida os links de voto do É IA? já enviados.
2. Configurar um `APOIADOR_TOKEN_SECRET` novo (abaixo). Sem segredo novo, a reemissão devolve os mesmos tokens.
3. Rodar `apoiador-tokens.ts --push`, `apoio-gate-tokens.ts --push` e `apoio-preferencias-tokens.ts --push`. Os links antigos ficam mortos; os novos saem no próximo e-mail.

### Segredo próprio (`APOIADOR_TOKEN_SECRET`)

Opcional. Vazio, os geradores usam o `POLL_SECRET`, como antes. Nenhum Worker calcula o HMAC: não há segredo a publicar nem deploy.

1. `openssl rand -hex 32` (mínimo de 32 caracteres) e gravar no `.env` (ou Doppler) de TODAS as máquinas que rodam geradores, revogação, exclusão ou `voto-tema-open.ts`.
2. Rodar os três geradores com `--push`. Os links antigos seguem abrindo até vencer ou serem apagados.

O primeiro `--push` grava `apoiadortokens:segredo` no `POLL` (impressão do segredo, não o valor). Depois disso, máquina sem o segredo ou com outro é recusada. Para trocar o segredo de propósito, apagar essa chave antes do `--push`. A exclusão (LGPD) deriva as chaves com o segredo atual e o `POLL_SECRET`: entradas de um segredo próprio anterior não são alcançadas e vencem pelo prazo.

O `voto_token` continua no `POLL_SECRET` (formato comum ao É IA?) e recebe a época.

## Related

- #1083 (closed) — implementação do `poll_sig` permanente que motivou a necessidade de rotação
- #1077 (open) — reset mensal do leaderboard (independente desta rotação, mas evita corruption se feita junto)
