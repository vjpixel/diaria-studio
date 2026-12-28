/**
 * workers/retrospectiva/src/entrada.ts (#16373)
 *
 * Entrada dos gates de APOIO para quem não tem o link: `POST` no próprio path
 * do conteúdo com `email` manda o link mágico por e-mail. A resposta é SEMPRE a
 * mesma (apoiador, não apoiador, e-mail inválido, limite estourado, conteúdo não
 * publicado, falha de envio, envio não configurado): um 303 para
 * `ENTRADA_RECEBIDO_PATH`, para recarregar não reenviar (#17248). O trabalho
 * roda depois dela (`waitUntil`), para o tempo de resposta não revelar quem apoia.
 *
 * Sem `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `ALLOWLIST`, `RATE_LIMIT` ou
 * `ENTRADA_LIMITER` nada é enviado e o log nomeia o que falta; as páginas não
 * mostram o form de envio (#16508). Secrets via `wrangler secret put`. A chave
 * é da conta Brevo da diária (#16863): o teto global e o limite por e-mail
 * ficam no Durable Object de `entrada-limiter.ts`.
 *
 * O token é aleatório, só de leitura, vale `ENTRADA_TOKEN_TTL_SEC` e mora em
 * `entradatoken:{token}` no KV `ALLOWLIST`; a allowlist continua decidindo o
 * acesso a cada página.
 *
 * Envio: `POST https://api.brevo.com/v3/smtp/email`, header `api-key`, corpo
 * `{sender, to, subject, htmlContent}`, 201 com `{messageId}`
 * (https://developers.brevo.com/reference/sendtransacemail).
 *
 * Sem crédito a Brevo aceita o POST e só depois registra o erro, então os
 * créditos são conferidos antes (`GET /v3/account`, #17389). Consulta que falha
 * não segura o envio. Ela só roda para quem está na allowlist e tem reserva:
 * o balde dela é de 100 requisições por hora na conta.
 */
import { normalizeEmail } from "./gate-cadastro.ts";
import { parseAllowlist, decideApoioGate } from "./gate-apoio.ts";
import {
  isManualDeBolsoPath,
  classifyManualDeBolsoPath,
  manualDeBolsoKvKey,
  MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY,
} from "../../../scripts/lib/shared/manual-de-bolso.ts";
import { SEMANAIS, semanalDataDoPath, semanalKvKey, semanalProdutoDoPath } from "../../../scripts/lib/shared/semanais-apoio.ts";
import { classifyRetrospectivaPath } from "../../../scripts/lib/shared/retrospectiva-path.ts";
import { sha256Hex } from "../../../scripts/lib/shared/subscriber-verify.ts";
import { checkKvDistinctRateLimit, clientIpFromRequest } from "../../../scripts/lib/shared/rate-limit.ts";
import { ENTRADA_LIMITER_NAME, type Reserva } from "./entrada-limiter.ts"; // #16863
import { creditosBrevo } from "../../../scripts/lib/shared/hotmart-boas-vindas.ts"; // #17389
import { ENTRADA_TETO_KV_TTL_SEC, entradaTetoGlobalKey } from "../../../scripts/lib/shared/entrada-teto-alarm-key.ts"; // #17248

export const ENTRADA_TOKEN_KV_PREFIX = "entradatoken:";
/** Mesmo prazo do cookie de identidade: o link não vence antes da sessão dele. */
export const ENTRADA_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;
/** E-mails DIFERENTES por IP por hora (IP compartilhado é comum). */
export const ENTRADA_IP_LIMIT = 8;
export const ENTRADA_IP_WINDOW_SEC = 60 * 60;
/** Página fixa para onde todo `POST` redireciona: nada do pedido vai na URL. */
export const ENTRADA_RECEBIDO_PATH = "/pedido-recebido";

export interface EntradaEnv {
  /** Conteúdo publicado: só se manda link para o que está aqui (#17248). */
  ARTICLES: KVNamespace;
  ALLOWLIST?: KVNamespace;
  RATE_LIMIT?: KVNamespace;
  ENTRADA_LIMITER?: DurableObjectNamespace;
  BREVO_API_KEY?: string;
  BREVO_SENDER_EMAIL?: string;
  BREVO_SENDER_NAME?: string;
}

export interface EntradaAlvo {
  /** Path canônico que o link abre. */
  path: string;
  allowlistKey: string;
  /** Chave do conteúdo no KV `ARTICLES`. */
  conteudoKey: string;
}

/** Nomes dos secrets/bindings que o envio exige. */
const ENTRADA_REQUISITOS = [
  "BREVO_API_KEY",
  "BREVO_SENDER_EMAIL",
  "ALLOWLIST",
  "RATE_LIMIT",
  "ENTRADA_LIMITER",
] as const;

function requisitosAusentes(env: EntradaEnv): string[] {
  return ENTRADA_REQUISITOS.filter((nome) => !env[nome]);
}

export function entradaDisponivel(env: EntradaEnv): boolean {
  return requisitosAusentes(env).length === 0;
}

/** Pure: só paths com gate de APOIO; `null` para o resto. */
export function resolveEntradaAlvo(pathname: string): EntradaAlvo | null {
  if (isManualDeBolsoPath(pathname)) {
    const manual = classifyManualDeBolsoPath(pathname);
    return manual
      ? {
          path: `/manual-de-bolso/${manual.aamm}`,
          allowlistKey: MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY,
          conteudoKey: manualDeBolsoKvKey(manual.aamm, "html"),
        }
      : null;
  }
  const produto = semanalProdutoDoPath(pathname);
  if (produto) {
    const data = semanalDataDoPath(pathname);
    return data
      ? { path: `/${produto}/${data}`, allowlistKey: SEMANAIS[produto].allowlistKey, conteudoKey: semanalKvKey(produto, data) }
      : null;
  }
  const classified = classifyRetrospectivaPath(pathname);
  if (!classified || classified.gate !== "apoio-mantenedor") return null;
  return { path: `/${classified.slug}`, allowlistKey: "emails", conteudoKey: `article:${classified.slug}` };
}

/** A resposta de todo `POST`: não revela se houve envio nem por que não. */
export function respostaNeutra(): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: ENTRADA_RECEBIDO_PATH, "Cache-Control": "private, no-store" },
  });
}

/** A página de `ENTRADA_RECEBIDO_PATH`: recarregar é um `GET`, não pede nada. */
export function paginaPedidoRecebido(): Response {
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
<p>Se esse e-mail tiver um apoio ativo no nível deste conteúdo, vamos mandar o link de acesso para ele. Confira também o spam.</p>
<p>Se não chegar, tente de novo amanhã ou responda qualquer e-mail da diar.ia.br. Se você já recebeu um link nos últimos 30 dias, ele continua valendo.</p>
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

  // #17248: link para o que não existe daria 404 e gastaria cota. Erro de leitura propaga.
  if (!(await env.ARTICLES.get(alvo.conteudoKey))) {
    console.error(`[retrospectiva] entrada: ${alvo.path} não está publicado, link não enviado`);
    return;
  }

  // Fail-closed: erro do Durable Object propaga e nada é enviado.
  const limiter = env.ENTRADA_LIMITER!.get(env.ENTRADA_LIMITER!.idFromName(ENTRADA_LIMITER_NAME));
  const chamar = (op: string, body: unknown) =>
    limiter.fetch(`https://entrada-limiter${op}`, { method: "POST", body: JSON.stringify(body) });
  const reserva = (await (await chamar("/reserve", { hash })).json()) as Reserva;
  if (!reserva.ok) {
    if (reserva.motivo === "global") {
      console.error("[retrospectiva] entrada: teto global de envios atingido");
      // #17248: marca do dia, lida pelo alarme (`scripts/worker-dlq-alarm.ts`).
      const dia = new Date().toISOString().slice(0, 10);
      try {
        // Só a 1ª recusa do dia grava: o KV limita a escrita por chave.
        const chave = entradaTetoGlobalKey(dia);
        if (!(await rateKv.get(chave))) await rateKv.put(chave, "1", { expirationTtl: ENTRADA_TETO_KV_TTL_SEC });
      } catch {
        console.error("[retrospectiva] entrada: marca do teto global não gravada, o alarme não vai ver");
      }
    }
    return;
  }

  let enviado = false;
  try {
    const creditos = await creditosBrevo(env.BREVO_API_KEY!, fetchImpl);
    if (creditos !== null && creditos < 1) {
      console.error("[retrospectiva] entrada: Brevo sem crédito de envio, link não enviado");
      return; // o `finally` devolve a reserva
    }
    if (creditos === null) {
      console.error("[retrospectiva] entrada: créditos da Brevo não conferidos, seguindo com o envio");
    }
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
    enviado = res.ok;
    if (!res.ok) console.error(`[retrospectiva] entrada: envio recusado pela Brevo (HTTP ${res.status})`);
  } finally {
    if (!enviado) await chamar("/release", { id: reserva.id });
  }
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
  const faltam = requisitosAusentes(env);
  if (faltam.length > 0) {
    console.error(`[retrospectiva] entrada: envio desligado, falta configurar ${faltam.join(", ")}`);
  } else if (email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const trabalho = enviarLink(env, alvo, email, clientIpFromRequest(request), host, fetchImpl).catch((e) => {
      // Sem a mensagem do erro: ela pode carregar o e-mail ou o token.
      console.error(`[retrospectiva] entrada: falha no envio (${e instanceof Error ? e.name : "erro"})`);
    });
    if (ctx) ctx.waitUntil(trabalho);
    else await trabalho;
  }
  return respostaNeutra();
}
