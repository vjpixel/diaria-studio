/**
 * oauth-setup.ts
 *
 * Setup único de OAuth 2.0 para as APIs do Google (Drive + Gmail).
 * Abre o browser para o fluxo de consentimento e salva os tokens em
 * `~/.config/diaria/.credentials.json` (#16377).
 *
 * Pré-requisitos:
 *   1. Crie um projeto no Google Cloud Console (console.cloud.google.com).
 *   2. Ative as APIs: Google Drive API + Gmail API.
 *   3. Crie credenciais OAuth 2.0 → "Desktop app".
 *   4. Baixe o JSON e exporte as variáveis de ambiente:
 *        $env:GOOGLE_CLIENT_ID="..."
 *        $env:GOOGLE_CLIENT_SECRET="..."
 *      Ou adicione ao seu .env local (não commitado).
 *   5. Execute: npx tsx scripts/oauth-setup.ts
 *
 * O script salva os tokens em `~/.config/diaria/.credentials.json` (0600, fora
 * de `data/`, #16377), e só depois de conferir que a conta autorizada é a de
 * `platform.config.json` → `inbox.editor_personal_email` (#16381): o
 * `inbox-drain.ts` lê os Enviados dela.
 *
 * O callback escuta só em 127.0.0.1 (`lib/oauth-local-redirect.ts`). O
 * redirect URI segue `http://localhost:8765/oauth/callback`; por túnel SSH,
 * use `ssh -L 8765:localhost:8765`.
 * Após o setup, drive-sync.ts e inbox-drain.ts usam esses tokens automaticamente.
 *
 * Scopes necessários — LISTA NÃO-AUTORITATIVA. A fonte de verdade é o array
 * `SCOPES` abaixo, comentado entrada por entrada. Esta lista já ficou defasada
 * duas vezes (não citava `postmaster.domain` do #4539 nem
 * `postmaster.traffic.readonly` do #4704 — corrigido em 260806); trate-a como
 * resumo de leitura, não como inventário:
 *   - https://www.googleapis.com/auth/drive (Drive completo)
 *   - https://www.googleapis.com/auth/gmail.readonly (Gmail somente leitura)
 *   - https://www.googleapis.com/auth/gmail.labels (criar labels)
 *   - https://www.googleapis.com/auth/gmail.modify (criar labels)
 *   - https://www.googleapis.com/auth/webmasters (#1989 leitura: GSC / seo-pull;
 *     #4546 escrita: submeter sitemap dos subdomínios de curadoria)
 *   - https://www.googleapis.com/auth/postmaster.readonly (#4063: Gmail Postmaster
 *     Tools v1 — spamRate diário que alimenta o circuit breaker de spam da Rampa)
 *   - https://www.googleapis.com/auth/postmaster.domain (#4539: registrar/verificar
 *     domínio no Postmaster — `domains.create`/`:verify`, só existe na v2)
 *   - https://www.googleapis.com/auth/postmaster.traffic.readonly (#4704:
 *     `domainStats:query` da v2 — spam por CAMPANHA via FEEDBACK_LOOP_SPAM_RATE,
 *     que a v1 não expõe)
 *   - https://www.googleapis.com/auth/gmail.send (#4064: alarme de guardrail
 *     furado do ramp Clarice — `scripts/clarice-guardrail-alarm.ts` envia
 *     e-mail ao editor via `scripts/lib/gmail-send.ts`, chamada direta à Gmail
 *     API `users.messages.send` — nenhum script roda dentro de uma sessão
 *     Claude Code com o MCP Gmail conectado, então `create_draft`/MCP não
 *     serve aqui. `gmail.readonly`/`gmail.modify` (já concedidos acima) NÃO
 *     incluem enviar mensagens — precisa deste scope à parte.)
 *   - https://www.googleapis.com/auth/analytics.readonly (#5248: GA4 Data
 *     API `properties.runReport`, comportamento pós-clique na home hospedada
 *     `diar.ia.br` — `scripts/ga4-sync.ts`)
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { GOOGLE_CREDENTIALS_FILE, secretsDir } from "./lib/secret-files.ts";
import { invalidateGoogleTokenCache } from "./lib/google-auth.ts";
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { waitForCode, type WaitForCodeOptions } from "./lib/oauth-local-redirect.ts";
import { resolveEditorEmail } from "./lib/inbox-stats.ts";
import { gmailEquivalent } from "./lib/canonicalize-gmail.ts";

// #16377: fora de data/ (sincronizada pelo Drive); um token por máquina.
const ROOT = resolve(import.meta.dirname, "..");
const CREDENTIALS_PATH = join(secretsDir(), GOOGLE_CREDENTIALS_FILE);
const REDIRECT_PORT = 8765;
const REDIRECT_PATH = "/oauth/callback";
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}${REDIRECT_PATH}`;

// A invariante "os 3 scopes de Postmaster SOMAM entre si, nenhum substitui o
// outro" é travada por `test/postmaster-register-domain-4539.test.ts` (o path
// citado aqui até 260806 era `test/oauth-scopes-4539.test.ts`, que nunca
// existiu — o comentário prometia uma garantia mecânica sem apontar pra ela),
// que lê ESTE ARQUIVO COMO TEXTO em vez de importar `SCOPES`. (Até o #9911,
// `main()` rodava incondicionalmente no fim do módulo e um import abriria o
// browser; hoje o entry point está atrás de `isMainModule`, mas o teste de
// scopes segue lendo o texto.)
const SCOPES = [
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.labels",
  "https://www.googleapis.com/auth/gmail.modify", // para criar labels
  // #1989 (leitura): GSC Search Analytics + URL Inspection — `seo-pull.ts` e
  // `seo-index-check.ts`. #4546 (escrita): submeter os sitemaps próprios dos
  // Workers de curadoria via `PUT /sites/{site}/sitemaps/{feedpath}`, que o
  // `.readonly` recusa. O scope SEM sufixo é superset do `.readonly`, então
  // substitui em vez de somar — manter os dois só duplicaria o consentimento.
  // Trocar isto EXIGE re-rodar `oauth-setup.ts` e reaprovar no browser: o
  // token já gravado em `~/.config/diaria/.credentials.json` foi emitido com o scope antigo
  // e não ganha escrita sozinho (falha só na hora do PUT, com 403).
  "https://www.googleapis.com/auth/webmasters",
  // #4063/#4154: Gmail Postmaster Tools. A Brevo só enxerga reclamações de
  // FBL e subconta o spam em ~50× (73% da base é Gmail, e o "marcar como
  // spam" do Gmail não passa por FBL). O breaker de spam da Rampa lê o
  // spamRate diário daqui (scripts/postmaster-spam-sync.ts). A API precisa
  // estar HABILITADA no projeto GCP deste OAuth client (console.cloud.google.com
  // → APIs → Gmail Postmaster Tools API → Ativar) além deste scope — as duas
  // coisas são independentes; faltar uma dá 403 SERVICE_DISABLED mesmo com o
  // scope concedido (achado #4154, 260730).
  "https://www.googleapis.com/auth/postmaster.readonly",
  // #4539: registrar um domínio novo no Postmaster (`domains.create`) exige a
  // API **v2** — a v1 que `postmaster-spam-sync.ts` usa é read-only
  // (`domains.get`/`domains.list`/`trafficStats`) e não tem método de criação.
  // A v2 pede `.../auth/postmaster` OU `.../auth/postmaster.domain`; usamos o
  // segundo (mais estreito — gestão de domínio, sem abrir o resto).
  //
  // SOMA ao `.readonly` acima, não substitui: diferente do par
  // `webmasters`/`webmasters.readonly` (bloco anterior), aqui os dois scopes
  // são eixos DIFERENTES (gestão de domínio vs. leitura de trafficStats), não
  // superset/subset — remover o `.readonly` quebraria o sync diário de
  // spamRate que alimenta o breaker da Rampa.
  //
  // Mesma armadilha do #4546 anotada no bloco `webmasters`: o token já emitido
  // em `~/.config/diaria/.credentials.json` NÃO ganha este scope sozinho — sem re-rodar
  // este script e reaprovar no browser, a falha só aparece no POST, com 403.
  "https://www.googleapis.com/auth/postmaster.domain",
  // #4704: ler `trafficStats` pela API **v2** (`domainStats:query`), que a v1
  // não tem. É o que desbloqueia spam POR CAMPANHA — as métricas
  // `FEEDBACK_LOOP_ID`/`FEEDBACK_LOOP_SPAM_RATE` só existem na v2, e o
  // identificador vem do header `Feedback-ID` que a Brevo já manda
  // (`{conta}_{campanha}`). A v2 aceita `.../auth/postmaster` OU
  // `.../auth/postmaster.traffic.readonly`; usamos o segundo (mais estreito —
  // só leitura de estatística, sem abrir gestão de domínio nem usuários).
  //
  // SOMA aos dois de Postmaster acima, não substitui: `postmaster.readonly` é
  // o eixo da v1 (`trafficStats` por data, que o sync diário usa hoje),
  // `postmaster.domain` é gestão de domínio, e este é leitura de estatística
  // na v2 — três eixos distintos, nenhum superset do outro.
  //
  // Mesma armadilha dos blocos acima, confirmada AO VIVO em 260806: com o token
  // atual, `GET /v2/domains` responde 200 mas `POST /v2/{d}/domainStats:query`
  // devolve 403 `ACCESS_TOKEN_SCOPE_INSUFFICIENT`. O token já emitido em
  // `~/.config/diaria/.credentials.json` NÃO ganha este scope sozinho — exige re-rodar
  // este script e reaprovar no browser.
  "https://www.googleapis.com/auth/postmaster.traffic.readonly",
  // #4064: enviar o e-mail de alarme de guardrail furado do ramp Clarice
  // (`scripts/clarice-guardrail-alarm.ts`) via Gmail API direta — rodando fora
  // de uma sessão Claude Code (Task Scheduler), sem MCP Gmail disponível.
  "https://www.googleapis.com/auth/gmail.send",
  // #5248: ler relatórios da propriedade GA4 (`analyticsdata.googleapis.com`,
  // `properties.runReport`) — comportamento PÓS-CLIQUE na home hospedada
  // `diar.ia.br` (custom hostname da Beehiiv, fora da zona Cloudflare, então
  // fora do alcance de `ai-referrer-log.ts`). Escopo somente leitura — não
  // existe write path pra GA4 nesta ingestão. `scripts/lib/ga4-client.ts` +
  // `scripts/ga4-sync.ts`. Token emitido antes desta mudança NÃO ganha o
  // scope sozinho — mesma armadilha dos blocos acima; exige re-rodar este
  // script e reaprovar no browser. Ver docs/ga4-data-api-setup.md.
  "https://www.googleapis.com/auth/analytics.readonly",
];

/**
 * PKCE (S256) e `state`, como o Google descreve para apps instalados:
 * https://developers.google.com/identity/protocols/oauth2/native-app
 */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function buildAuthUrl(clientId: string, state: string, codeChallenge: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent", // garante que refresh_token seja retornado
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

async function exchangeCode(
  code: string,
  clientId: string,
  clientSecret: string,
  codeVerifier: string,
  fetchImpl: typeof fetch,
): Promise<{ access_token: string; refresh_token?: string; expires_in: number; scope?: string }> {
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      code_verifier: codeVerifier,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: REDIRECT_URI,
      grant_type: "authorization_code",
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Troca de código falhou (${res.status}): ${body}`);
  }

  return (await res.json()) as { access_token: string; refresh_token?: string; expires_in: number; scope?: string };
}

/**
 * Lança se a conta autorizada não for a esperada, ou se não der para saber
 * qual é (nada é gravado nos dois casos). `users.getProfile`:
 * https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile
 */
export async function assertAuthorizedAccount(
  accessToken: string,
  expected: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`não deu para conferir a conta autorizada (Gmail getProfile ${res.status}); nada foi gravado`);
  }
  const email = ((await res.json()) as { emailAddress?: unknown }).emailAddress;
  if (typeof email !== "string" || !gmailEquivalent(email, expected)) {
    throw new Error(
      `conta autorizada (${typeof email === "string" ? email : "sem e-mail"}) difere da esperada (${expected}); nada foi gravado. ` +
        "Rode de novo escolhendo a conta certa. Se a troca de conta é intencional, ajuste inbox.editor_personal_email em platform.config.json.",
    );
  }
}

export interface OAuthSetupDeps {
  clientId: string;
  clientSecret: string;
  expectedAccount: string;
  credentialsPath: string;
  fetchImpl?: typeof fetch;
  /** Só teste: porta efêmera, navegador falso, log calado. */
  callback?: Partial<Pick<WaitForCodeOptions, "port" | "open" | "log" | "onListening" | "timeoutMs">>;
}

/** Consentimento, troca do código, conferência da conta e gravação. */
export async function runOAuthSetup(deps: OAuthSetupDeps): Promise<number> {
  const { clientId, clientSecret, expectedAccount, credentialsPath } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const state = randomBytes(24).toString("base64url");
  const pkce = createPkcePair();

  const code = await waitForCode({
    authUrl: buildAuthUrl(clientId, state, pkce.challenge),
    state,
    port: REDIRECT_PORT,
    path: REDIRECT_PATH,
    prompt: `Abra esta URL no navegador e escolha a conta ${expectedAccount} (deve abrir sozinha):`,
    onListening: (port) => console.log(`Aguardando callback na porta ${port}...\n`),
    ...deps.callback,
  });

  console.log("✅ Código recebido. Trocando por tokens...");
  const tokens = await exchangeCode(code, clientId, clientSecret, pkce.verifier, fetchImpl);

  if (!tokens.refresh_token) {
    console.error(
      "❌ refresh_token não retornado pelo Google.\n" +
        "Acesse https://myaccount.google.com/permissions, revogue o acesso ao app,\n" +
        "e rode o setup novamente (o parâmetro prompt=consent força o refresh_token)."
    );
    return 1;
  }

  await assertAuthorizedAccount(tokens.access_token, expectedAccount, fetchImpl);

  // `mode` só vale para diretório criado agora.
  mkdirSync(dirname(credentialsPath), { recursive: true, mode: 0o700 });
  const credentials = {
    client_id: clientId,
    client_secret: clientSecret,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expiry_ms: Date.now() + tokens.expires_in * 1000,
    // #1973: idade do refresh, só informativa desde o #10785 (app em produção,
    // o refresh não vence mais em 7 dias).
    refresh_obtained_ms: Date.now(),
    // #16190: escopos concedidos; entram na impressão digital do cache local.
    ...(tokens.scope ? { scope: tokens.scope } : {}),
  };

  // #6799 (finding do code-reviewer, PR #6809): mesma escrita atômica de
  // `google-auth.ts::saveCredentials` — este é o OUTRO writer do mesmo
  // arquivo de credenciais, e é justamente rodado durante
  // um incidente (o editor re-autentica aqui em resposta ao banner de token
  // expirado) — o momento em que um refresh concorrente de outro script via
  // Task Scheduler é mais provável, não menos.
  writeFileAtomic(credentialsPath, JSON.stringify(credentials, null, 2) + "\n", { mode: 0o600 });
  // #16190: conta nova = cache local do access token antigo descartado. Esta
  // escrita completa (com access_token/expiry_ms) segue de propósito: código
  // velho em outra máquina ainda lê esses campos.
  invalidateGoogleTokenCache();
  console.log(`\n✅ Tokens salvos em ${credentialsPath}`);
  console.log(
    "ℹ️  O token vale só nesta máquina (#16377): rode este setup também nas outras. " +
      "Uma cópia antiga em data/.credentials.json deixa de ser lida aqui.",
  );
  console.log("\nSetup concluído! Próximos passos:");
  console.log("  • drive-sync.ts e inbox-drain.ts agora funcionam automaticamente.");
  console.log("  • Para testar: npx tsx scripts/drive-sync.ts --mode push --edition-dir data/editions/YYMMDD/ --stage 0 --files ''");
  return 0;
}

async function main(): Promise<number | void> {
  loadProjectEnv(); // #1219 — carrega .env antes de ler process.env.
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.error(
      "❌ Variáveis de ambiente faltando:\n" +
        "   $env:GOOGLE_CLIENT_ID='...'\n" +
        "   $env:GOOGLE_CLIENT_SECRET='...'\n\n" +
        "Crie credenciais em: https://console.cloud.google.com/apis/credentials"
    );
    return 1;
  }

  console.log("🔐 Google OAuth 2.0 Setup — diar.ia.br Studio\n");
  return runOAuthSetup({
    clientId,
    clientSecret,
    expectedAccount: resolveEditorEmail(resolve(ROOT, "platform.config.json")),
    credentialsPath: CREDENTIALS_PATH,
  });
}

// #9911: main() devolve 1 nos guards e runCli grava process.exitCode (1 no
// erro fatal) — process.exit() depois do fetch de troca de código sai 127 no
// Windows. Sem process.exit, o processo só sai quando o loop esvazia: o
// servidor de callback e o timer de 5 min são liberados em waitForCode.
if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "oauth-setup.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (err) => console.error("❌ Erro no setup:", (err as Error).message) });
}
