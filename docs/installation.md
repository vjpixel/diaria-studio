# Installation — diar.ia.br Studio

Passo-a-passo end-to-end, do zero ao primeiro `/diaria-edicao` funcional. Estimativa: **30–45 min** na primeira vez.

Estrutura linear: cada seção completa, instala e valida um componente. Não pule etapas.

---

## 1. Pré-requisitos

| Item | Versão | Onde obter |
|---|---|---|
| Node.js | 22+ | https://nodejs.org/ |
| Git | recente | sistema |
| Claude Code CLI | autenticado | https://claude.com/claude-code |
| Chrome browser | recente | pra extensão Claude in Chrome (Fase 3) |
| Conta Anthropic | paga | pra OAuth do Claude Code |
| Conta Beehiiv | Scale+ | https://www.beehiiv.com/ (necessário pra MCP oficial) |
| Conta Gmail | comum | pra inbox editorial |
| Conta Meta Business | com Página FB + App Graph API | pra publicação Facebook |
| Google Cloud Console | projeto criado | pra OAuth (inbox-drain + upload de imagens sociais) |

---

## 2. Clone e instalação básica

```bash
git clone git@github.com:vjpixel/diaria-studio.git
cd diaria-studio
npm ci
```

Validar:

```bash
npm test              # 148+ testes passando
npm run typecheck     # limpo
npm run smoke         # "✓ Pipeline match golden"
```

Se qualquer um falhar, abrir issue antes de seguir — algo no setup da máquina está fora do esperado.

---

## 3. Variáveis de ambiente

Copiar `.env.example` pra `.env` e preencher:

```bash
cp .env.example .env
```

| Variável | Pra que serve | Como obter |
|---|---|---|
| `CLARICE_API_KEY` | MCP Clarice (revisão PT-BR) | conta Clarice.ai |
| `GEMINI_API_KEY` | Texto (tradução do É IA?, monitor GEO) e imagem só como último recurso (#17649, seção 7) | https://aistudio.google.com/apikey |
| `GOOGLE_CLIENT_ID` | Gmail inbox-drain + upload de imagens sociais | Console Cloud → Credentials → OAuth Client ID (Desktop app) |
| `GOOGLE_CLIENT_SECRET` | idem | mesma tela |

No Windows, use `setx` ou `[Environment]::SetEnvironmentVariable(...)` pra persistir — requer reabrir o terminal.

---

## 4. MCPs — conexões

`/mcp` no Claude Code lista os MCPs conectados. A meta final é ver:

```
clarice          (local)
Beehiiv          (conector nativo)
claude.ai Gmail  (conector nativo)
Claude in Chrome (extensão; configurada na seção 8)
github           (opcional, issues/PRs)
```

### 4.1 Clarice (local)

O MCP da Clarice roda localmente. Instalar e configurar:

1. Seguir `README` da Clarice (ou instruções fornecidas pela equipe).
2. Confirmar `CLARICE_API_KEY` exportada no shell (seção 3).
3. Confirmar que `.mcp.json` lista `clarice`.
4. Reiniciar Claude Code → `/mcp` → `clarice` deve aparecer conectado.

### 4.2 Beehiiv MCP

1. Em https://claude.ai/settings/connectors, conectar **Beehiiv** com a conta da publicação.
2. Autorizar acesso.
3. `/mcp` → `claude.ai Beehiiv` listado.

### 4.3 Gmail MCP (inbox editorial)

**Sem setup em `diariaeditor@gmail.com`.** O drain busca direto na pasta Enviados da conta pessoal (`vjpixel@gmail.com`, onde o Gmail MCP já está autenticado). Detalhes completos em [`gmail-inbox-setup.md`](./gmail-inbox-setup.md).

**Resumo:**
1. Gmail MCP na claude.ai autenticado com `vjpixel@gmail.com` (conta pessoal) — nenhum outro setup necessário.
2. Confirmar `platform.config.json.inbox.enabled: true` e `gmailQuery: "in:sent to:diariaeditor@gmail.com"` (default).

Validar:

```bash
# No Claude Code:
/diaria-inbox
```

Deve retornar sem erros (vazio na 1ª execução).

### 4.4 GitHub MCP (opcional)

Só se quiser que o Claude crie issues/PRs automaticamente.

1. https://claude.ai/settings/connectors → GitHub → conectar.
2. `/mcp` → listado.

---

## 5. Google OAuth (Gmail inbox-drain + upload de imagens sociais)

Setup único de OAuth. O mesmo refresh token cobre inbox-drain (submissões do editor via `diariaeditor@gmail.com`) e upload de imagens sociais. **Não é mais usado pelo Drive sync da pipeline diária** — o Drive sync foi aposentado em #3636 (Studio + Cloudflare Tunnel/#3560 cobrem revisão mobile agora); `scripts/drive-sync.ts` e `scripts/oauth-setup.ts` continuam no repo mas nenhuma etapa do pipeline os invoca automaticamente.

1. Pré-req: `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` no `.env`.
2. Rodar:
   ```bash
   npx tsx scripts/oauth-setup.ts
   ```
3. Browser abre no Google Consent Screen → autorizar.
4. Token salvo em `~/.config/diaria/.credentials.json` (0600, um por máquina, #16377).

Validar:

```bash
# deve listar sem erro
npx tsx -e "import('./scripts/google-auth.ts').then(m => console.log('Google auth loaded'))"
```

### 5.1 Configurar consent screen (#1424)

A tela de consentimento OAuth do Google é compartilhada pelo projeto inteiro e
afeta qualquer fluxo que peça scope (Drive, Gmail, etc.). Sem configurar, o
editor vê "Projeto sem título" no consent screen — trust signal ruim.

Setup único no Cloud Console (não precisa repetir por máquina):

1. Abrir https://console.cloud.google.com/apis/credentials/consent
2. Selecionar o projeto que corresponde ao `GOOGLE_CLIENT_ID` do `.env` (o
   prefixo numérico do client_id é o project number).
3. Em **OAuth consent screen** → editar:
   - **App name**: manter o que já está lá. Não usar `diar.ia.br`, que na conta
     do editor é o app do Google Ads, de outro projeto (para revogar o acesso,
     ver [`secret-rotation.md`](./secret-rotation.md), que não depende do nome).
   - **User support email**: `vjpixel@gmail.com` (ou email do editor)
   - **App logo** (opcional): PNG quadrado ≥120px — pode usar
     https://diar.ia.br/favicon-512.png
   - **Application home page**: `https://diar.ia.br`
   - **Authorized domains**: `diar.ia.br`
   - **Developer contact information**: `vjpixel@gmail.com`
4. Salvar.
5. **Publishing status**: o app do projeto está em **Production** desde
   22/10/2026 (#10785). Em **Testing**, refresh tokens valem 7 dias. Em
   **Production** (Publish app), refresh tokens não têm TTL fixo; só são
   revogados após 6 meses de inatividade ou em eventos específicos (user
   revogou, mudou senha, >100 grants do mesmo client). Ver
   https://developers.google.com/identity/protocols/oauth2#expiration.

Validar:

1. Apagar `~/.config/diaria/.credentials.json` (e `data/.credentials.json`, se ainda existir: ele volta a ser lido sem o novo)
2. Rodar `npx tsx scripts/oauth-setup.ts`
3. Consent screen deve mostrar o nome do app (e logo, se configurado) — não
   "Projeto sem título".

---

## 6. Facebook Graph API

Pra Stage 6 publicação no Facebook.

1. Em https://developers.facebook.com/, criar um App (tipo Business).
2. Adicionar produto **Pages API**.
3. Obter **Page Access Token** de longa duração pra página Diar.ia.
4. Criar `~/.config/diaria/.fb-credentials.json` (no Linux, `chmod 700` no diretório e `600` no arquivo):
   ```json
   {
     "page_id": "839717705901271",
     "page_access_token": "EAAA...",
     "api_version": "v25.0"
   }
   ```
5. Validar:
   ```bash
   curl "https://graph.facebook.com/v25.0/me?access_token=<TOKEN>"
   # deve retornar info da página
   ```

---

## 7. Geração de imagens (Codex e `agy`)

A pipeline gera imagem por assinatura (#16277). A API do Google, com `GEMINI_API_KEY`, só entra como último recurso depois de todos falharem (#17649).

| Uso | Gerador | Reserva | Último recurso |
|---|---|---|---|
| Destaque 2:1 | `agy` | Codex | API do Google |
| Card 4:5 | `agy` | Codex | API do Google |
| É IA? | `agy` | Codex | API do Google |
| Carrossel ilustrado do Instagram | `agy` | Codex | API do Google |
| Vídeo único do Instagram | Codex | nenhuma | API do Google |

1. Codex CLI: instalar e rodar `codex login` com a conta ChatGPT ([`codex-image-setup.md`](./codex-image-setup.md)).
2. `agy` (Antigravity): instalar o CLI oficial, fazer login com a conta Google da assinatura e deixá-lo no PATH ([`antigravity-image.md`](./antigravity-image.md)).
3. Validar os dois logins (o preflight do Stage 0 roda os mesmos comandos):
   ```bash
   codex login status
   agy usage
   ```

---

## 8. Claude in Chrome (Fase 3 — publicação)

Resumo abaixo. Guia completo em [`browser-publish-setup.md`](./browser-publish-setup.md).

1. Instalar extensão **Claude in Chrome** (https://claude.ai/chrome).
2. Logar na extensão com a mesma conta Anthropic.
3. Abrir Chrome e logar manualmente em cada plataforma:
   - Beehiiv: https://app.beehiiv.com/
   - LinkedIn: https://www.linkedin.com/
   - Facebook Business Suite: https://business.facebook.com/
4. Marcar "manter conectado" em cada.
5. `/mcp` → `Claude in Chrome` listado.

---

## 9. Geração de assets do projeto

```bash
npm run sync-sources                  # seed/sources.csv → context/sources.md
```

Opcional (pode rodar depois da 1ª edição):

```bash
# No Claude Code:
/diaria-refresh-dedup                 # extrai past editions do Beehiiv
/diaria-atualiza-audiencia            # perfil de audiência via Beehiiv survey
```

---

## 10. Produção — primeira edição real

```bash
/diaria-edicao 260425   # data no formato AAMMDD
```

- Stages 1–6 em sequência, cada um com gate humano.
- Outputs em `data/editions/260425/`.
- Se interromper, re-rodar `/diaria-edicao 260425` resume de onde parou.

---

## Troubleshooting

### `clarice` não conecta
- `/mcp` → se `clarice` não aparece: verificar se processo está rodando localmente.
- `CLARICE_API_KEY not set` → revisar seção 3, reabrir terminal.

### `beehiiv_login_expired`
- Token OAuth do conector caducou. https://claude.ai/settings/connectors → reconectar Beehiiv.

### `chrome_disconnected` no meio de Stage 5/6
- Extensão Claude in Chrome desconectou. Aguardar 30s, tentar de novo até 3×. Se persistir, reinstalar extensão.

### `Template 'Default' not found` no Beehiiv
- Nome do template em `platform.config.json.publishing.newsletter.template` não bate com dashboard Beehiiv. Verificar case-sensitive.

### Imagens do Stage 3 não geram
- Login do Codex ou do `agy` expirado (seção 7): `codex login` ou refazer o login do `agy`. Para testar isolado, `/diaria-3-imagens AAMMDD eia` (ou `d1`/`d2`/`d3`) e ver o erro.

### `/diaria-inbox` retorna `label_created_empty`
- Label `Diaria` não tinha emails. Configurar filtro (seção 4.3, opção A passo 2).

### `fb_post_id` missing depois de Stage 6
- `~/.config/diaria/.fb-credentials.json` (ou o legado em `data/`) ausente ou com token expirado. Revisar seção 6.

### inbox-drain / upload de imagens sociais falham silenciosamente
- Token OAuth caducou. `npx tsx scripts/oauth-setup.ts` de novo.

### Rodar um arquivo de teste só
- `npm run test:file -- test/a.test.ts [...]` (#16618): mesma barreira da suíte (sem credencial, rede externa, `data/` nem `.env`). `npx tsx --test` direto fica fora dela; `npm test -- arquivo` não filtra.

### `npm test` falha em CI mas passa local
- Provável bug em `test/**/*.test.ts` ou script importado. Abrir issue com output de `npm test -- --reporter=spec`.
- **`ERR_MODULE_NOT_FOUND` apontando pra um `.test.ts` que existe no commit (#6495):** `npm test` roda via `scripts/run-tests.ts` (não `node --import tsx --test` cru) — enumera os arquivos de forma síncrona e determinística e passa como lista explícita em batches, eliminando dependência da descoberta assíncrona embutida do runner nativo (a causa raiz exata de #6495 não foi confirmada com certeza — ver docstring do módulo). Se esse erro reaparecer mesmo assim, é sinal de que a mitigação não cobriu a causa real; reabrir a issue com o log completo.

---

## Próximos passos

- Ler [`CLAUDE.md`](../CLAUDE.md) — arquitetura e regras do projeto.
- Ler [`context/editorial-rules.md`](../context/editorial-rules.md) — regras editoriais invariantes.
- Acompanhar issues com labels `P0`–`P3` em https://github.com/vjpixel/diaria-studio/issues.

## Referências dos guias detalhados

- [`browser-publish-setup.md`](./browser-publish-setup.md) — Claude in Chrome (seção 8 resumida aqui).
- [`gmail-inbox-setup.md`](./gmail-inbox-setup.md) — inbox editorial (seção 4.3 resumida aqui).
- [`comfyui-setup.md`](./comfyui-setup.md) — Stable Diffusion local (alternativa local ao Codex e ao `agy`; raro usar hoje).
