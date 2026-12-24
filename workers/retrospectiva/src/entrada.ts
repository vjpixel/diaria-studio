/**
 * workers/retrospectiva/src/entrada.ts (#16373)
 *
 * Entrada dos gates de APOIO para quem não tem o link: `POST` no próprio path
 * do conteúdo com `email` manda o link mágico por e-mail. A resposta é SEMPRE a
 * mesma (apoiador, não apoiador, e-mail inválido, limite estourado, falha de
 * envio), e o trabalho roda depois dela (`waitUntil`), para o tempo de resposta
 * não revelar quem apoia.
 *
 * Desligada (a rota segue 405) sem `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`,
 * `ALLOWLIST` ou `RATE_LIMIT`. Secrets via `wrangler secret put`.
 *
 * O token é aleatório, só de leitura, vale `ENTRADA_TOKEN_TTL_SEC` e mora em
 * `entradatoken:{token}` no KV `ALLOWLIST`; a allowlist continua decidindo o
 * acesso a cada página.
 *
 * Envio: `POST https://api.brevo.com/v3/smtp/email`, header `api-key`, corpo
 * `{sender, to, subject, htmlContent}`, 201 com `{messageId}`
 * (https://developers.brevo.com/reference/sendtransacemail).
 */
import { normalizeEmail } from "./gate-cadastro.ts";
import { parseAllowlist, decideApoioGate } from "./gate-apoio.ts";
import {
  isManualDeBolsoPath,
  classifyManualDeBolsoPath,
  MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY,
} from "../../../scripts/lib/shared/manual-de-bolso.ts";
import { SEMANAIS, semanalDataDoPath, semanalProdutoDoPath } from "../../../scripts/lib/shared/semanais-apoio.ts";
import { classifyRetrospectivaPath } from "../../../scripts/lib/shared/retrospectiva-path.ts";
import { sha256Hex } from "../../../scripts/lib/shared/subscriber-verify.ts";
import { checkKvDistinctRateLimit, checkKvRateLimit, clientIpFromRequest } from "../../../scripts/lib/shared/rate-limit.ts";

export const ENTRADA_TOKEN_KV_PREFIX = "entradatoken:";
/** Mesmo prazo do cookie de identidade: o link não vence antes da sessão dele. */
export const ENTRADA_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;
/** E-mails DIFERENTES por IP por hora (IP compartilhado é comum). */
export const ENTRADA_IP_LIMIT = 8;
export const ENTRADA_IP_WINDOW_SEC = 60 * 60;
/** Envios por e-mail: teto contra bombardeio da caixa de quem apoia. */
export const ENTRADA_EMAIL_LIMIT = 5;
export const ENTRADA_EMAIL_WINDOW_SEC = 24 * 60 * 60;

export interface EntradaEnv {
  ALLOWLIST?: KVNamespace;
  RATE_LIMIT?: KVNamespace;
  BREVO_API_KEY?: string;
  BREVO_SENDER_EMAIL?: string;
  BREVO_SENDER_NAME?: string;
}

export interface EntradaAlvo {
  /** Path canônico que o link abre. */
  path: string;
  allowlistKey: string;
}

export function entradaDisponivel(env: EntradaEnv): boolean {
  return Boolean(env.BREVO_API_KEY && env.BREVO_SENDER_EMAIL && env.ALLOWLIST && env.RATE_LIMIT);
}

/** Pure: só paths com gate de APOIO; `null` para o resto. */
export function resolveEntradaAlvo(pathname: string): EntradaAlvo | null {
  if (isManualDeBolsoPath(pathname)) {
    const manual = classifyManualDeBolsoPath(pathname);
    return manual ? { path: `/manual-de-bolso/${manual.aamm}`, allowlistKey: MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY } : null;
  }
  const produto = semanalProdutoDoPath(pathname);
  if (produto) {
    const data = semanalDataDoPath(pathname);
    return data ? { path: `/${produto}/${data}`, allowlistKey: SEMANAIS[produto].allowlistKey } : null;
  }
  const classified = classifyRetrospectivaPath(pathname);
  if (!classified || classified.gate !== "apoio-mantenedor") return null;
  return { path: `/${classified.slug}`, allowlistKey: "emails" };
}

/** Form que as páginas de "use o link do e-mail" ganham quando a entrada está ligada. */
export function renderEntradaForm(path: string): string {
  return `<p>Não achou o e-mail? Digite o que você usa para apoiar e mandamos um link novo:</p>
    <form method="POST" action="${path}">
      <input type="email" name="email" placeholder="seu@email.com" required />
      <button class="button" type="submit">Receber o link</button>
    </form>`;
}

function respostaNeutra(): Response {
  const body = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Pedido recebido · diar.ia.br</title>
<style>body{font-family:Georgia,serif;max-width:480px;margin:60px auto;padding:0 20px;line-height:1.55;color:#171411;background:#FBFAF6}</style>
</head>
<body>
<h1>Pedido recebido</h1>
<p>Se esse e-mail tiver um apoio ativo no nível deste conteúdo, o link chega em alguns minutos. Confira também o spam.</p>
<p>Se você já pediu algumas vezes hoje, use o link que já chegou: ele vale por 30 dias.</p>
</body>
</html>`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" },
  });
}

function novoToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Limites, allowlist, token e envio. Nada aqui muda a resposta ao leitor. */
async function enviarLink(
  env: EntradaEnv,
  alvo: EntradaAlvo,
  email: string,
  ip: string,
  host: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const rateKv = env.RATE_LIMIT!;
  const allowKv = env.ALLOWLIST!;
  const hash = (await sha256Hex(email)).slice(0, 16);

  if (ip) {
    const porIp = await checkKvDistinctRateLimit(
      rateKv,
      `rl:retrospectiva-entrada-ip:${ip}`,
      hash,
      ENTRADA_IP_LIMIT,
      ENTRADA_IP_WINDOW_SEC,
    );
    if (!porIp.allowed) return;
  }

  const allowlist = parseAllowlist(await allowKv.get(alvo.allowlistKey));
  if (allowlist === null) {
    console.error(`[retrospectiva] entrada: ALLOWLIST/${alvo.allowlistKey} ausente ou ilegível`);
    return;
  }
  if (decideApoioGate(email, allowlist).state !== "allowed") return;

  const porEmail = await checkKvRateLimit(
    rateKv,
    `rl:retrospectiva-entrada-email:${hash}`,
    ENTRADA_EMAIL_LIMIT,
    ENTRADA_EMAIL_WINDOW_SEC,
  );
  if (!porEmail.allowed) return;

  const token = novoToken();
  await allowKv.put(`${ENTRADA_TOKEN_KV_PREFIX}${token}`, email, { expirationTtl: ENTRADA_TOKEN_TTL_SEC });
  const link = `${host}${alvo.path}?t=${token}`;
  const res = await fetchImpl("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY!, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      sender: { email: env.BREVO_SENDER_EMAIL, name: env.BREVO_SENDER_NAME || "diar.ia.br" },
      to: [{ email }],
      subject: "Seu link de acesso à diar.ia.br",
      htmlContent: `<p>Oi!</p><p>Aqui está o link para abrir o conteúdo de quem apoia a diar.ia.br (vale por 30 dias):</p><p><a href="${link}">${link}</a></p><p>Se você não pediu este link, pode ignorar o e-mail.</p>`,
    }),
  });
  if (!res.ok) console.error(`[retrospectiva] entrada: envio recusado pela Brevo (HTTP ${res.status})`);
}

export async function handleEntradaPost(
  request: Request,
  env: EntradaEnv,
  alvo: EntradaAlvo,
  host: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  let email = "";
  try {
    const raw = (await request.formData()).get("email");
    if (typeof raw === "string") email = normalizeEmail(raw) ?? "";
  } catch {
    // Corpo ilegível: mesma resposta, nada a enviar.
  }
  if (email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const trabalho = enviarLink(env, alvo, email, clientIpFromRequest(request), host, fetchImpl).catch((e) => {
      // Sem a mensagem do erro: ela pode carregar o e-mail ou o token.
      console.error(`[retrospectiva] entrada: falha no envio (${e instanceof Error ? e.name : "erro"})`);
    });
    if (ctx) ctx.waitUntil(trabalho);
    else await trabalho;
  }
  return respostaNeutra();
}
