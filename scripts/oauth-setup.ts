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
 * O script salva os tokens em `~/.config/diaria/.credentials.json` (0600).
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

import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { GOOGLE_CREDENTIALS_FILE, secretsDir } from "./lib/secret-files.ts";
import { invalidateGoogleTokenCache } from "./lib/google-auth.ts";
import { isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";

// #16377: fora de data/ (sincronizada pelo Drive); um token por máquina.
const CREDENTIALS_PATH = join(secretsDir(), GOOGLE_CREDENTIALS_FILE);
const REDIRECT_PORT = 8765;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/oauth/callback`;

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
  // token existente em `data/.credentials.json` foi emitido com o scope antigo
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
  // em `data/.credentials.json` NÃO ganha este scope sozinho — sem re-rodar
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
  // `data/.credentials.json` NÃO ganha este scope sozinho — exige re-rodar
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

function buildAuthUrl(clientId: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent", // garante que refresh_token seja retornado
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

function openBrowser(url: string): void {
  // Detecta OS e abre o browser
  const cmd =
    process.platform === "win32"
      ? `start "" "${url}"`
      : process.platform === "darwin"
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  // #9911: sem process.exit() no fim, um filho com pipe aberto (o browser
  // herdando o stdio do xdg-open) seguraria o processo vivo depois do setup.
  // stdio "ignore" + unref: o browser abre igual, mas não prende o loop.
  const child = spawn(cmd, { shell: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {}); // sem browser: a URL já foi impressa acima
  child.unref();
}

async function exchangeCode(
  code: string,
  clientId: string,
  clientSecret: string
): Promise<{ access_token: string; refresh_token: string; expires_in: number; scope?: string }> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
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

  return res.json() as Promise<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
  }>;
}

/**
 * Sobe o servidor local do callback OAuth e resolve com o `code`.
 *
 * #9911: o entry point grava `process.exitCode` (via `runCli`) em vez de
 * chamar `process.exit()`, então o processo só termina quando o loop esvazia.
 * Por isso todo caminho de saída daqui libera os handles que seguravam o
 * processo vivo: o timer de 5 min é limpo, o servidor é fechado e as respostas
 * vão com `Connection: close` (sem socket keep-alive do browser pendurado).
 * Exportado para teste (`port` 0 = porta efêmera, `onListening` informa a
 * porta real).
 */
export function waitForOAuthCode(
  port: number,
  opts: { timeoutMs?: number; onListening?: (port: number) => void } = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  return new Promise<string>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (err: Error | null, code?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close();
      server.closeIdleConnections();
      if (err) reject(err);
      else resolve(code as string);
    };
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://localhost:${port}`);
      if (url.pathname !== "/oauth/callback") {
        res.writeHead(404, { Connection: "close" });
        res.end("Not found");
        return;
      }

      const error = url.searchParams.get("error");
      if (error) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
        res.end(`<h2>❌ Erro: ${error}</h2><p>Feche esta janela e tente novamente.</p>`);
        finish(new Error(`OAuth error: ${error}`));
        return;
      }

      const authCode = url.searchParams.get("code");
      if (!authCode) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
        res.end(`<h2>❌ Código não encontrado</h2>`);
        finish(new Error("No code in callback"));
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(`
        <html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;max-width:500px;margin:50px auto;text-align:center">
          <h2>✅ Autorização concluída!</h2>
          <p>Pode fechar esta janela e voltar ao terminal.</p>
        </body></html>
      `);
      finish(null, authCode);
    });

    server.listen(port, () => {
      const addr = server.address();
      const realPort = typeof addr === "object" && addr ? addr.port : port;
      opts.onListening?.(realPort);
    });

    server.on("error", (e) => finish(e));
    // Timeout de 5 minutos
    timer = setTimeout(() => finish(new Error("Timeout aguardando autorização (5 min)")), timeoutMs);
  });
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
  console.log("Abrindo browser para autorização...");

  const authUrl = buildAuthUrl(clientId);
  console.log(`URL de auth:\n  ${authUrl}\n`);
  openBrowser(authUrl);

  // Servidor local para capturar o callback
  const code = await waitForOAuthCode(REDIRECT_PORT, {
    onListening: () =>
      console.log(
        `Aguardando callback na porta ${REDIRECT_PORT}...\n` +
          "(Se o browser não abriu, cole a URL acima manualmente)\n"
      ),
  });

  console.log("✅ Código recebido. Trocando por tokens...");
  const tokens = await exchangeCode(code, clientId, clientSecret);

  if (!tokens.refresh_token) {
    console.error(
      "❌ refresh_token não retornado pelo Google.\n" +
        "Acesse https://myaccount.google.com/permissions, revogue o acesso ao app,\n" +
        "e rode o setup novamente (o parâmetro prompt=consent força o refresh_token)."
    );
    return 1;
  }

  mkdirSync(secretsDir(), { recursive: true, mode: 0o700 });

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
  // `data/.credentials.json` compartilhado, e é justamente rodado durante
  // um incidente (o editor re-autentica aqui em resposta ao banner de token
  // expirado) — o momento em que um refresh concorrente de outro script via
  // Task Scheduler é mais provável, não menos.
  writeFileAtomic(CREDENTIALS_PATH, JSON.stringify(credentials, null, 2) + "\n", { mode: 0o600 });
  // #16190: conta nova = cache local do access token antigo descartado. Esta
  // escrita completa (com access_token/expiry_ms) segue de propósito: código
  // velho em outra máquina ainda lê esses campos.
  invalidateGoogleTokenCache();
  console.log(`\n✅ Tokens salvos em ${CREDENTIALS_PATH}`);
  console.log(
    "ℹ️  O token vale só nesta máquina (#16377): rode este setup também nas outras. " +
      "Uma cópia antiga em data/.credentials.json deixa de ser lida aqui.",
  );
  console.log("\nSetup concluído! Próximos passos:");
  console.log("  • drive-sync.ts e inbox-drain.ts agora funcionam automaticamente.");
  console.log("  • Para testar: npx tsx scripts/drive-sync.ts --mode push --edition-dir data/editions/YYMMDD/ --stage 0 --files ''");
}

// #9911: main() devolve 1 nos guards e runCli grava process.exitCode (1 no
// erro fatal) — process.exit() depois do fetch de troca de código sai 127 no
// Windows. Sem process.exit, o processo só sai quando o loop esvazia: o
// servidor de callback e o timer de 5 min são liberados em waitForOAuthCode.
if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (err) => console.error("❌ Erro no setup:", (err as Error).message) });
}
