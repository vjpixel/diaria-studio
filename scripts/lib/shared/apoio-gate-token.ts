/**
 * scripts/lib/shared/apoio-gate-token.ts (#14576)
 *
 * **Link mágico** do gate de apoio de `retrospectiva.diar.ia.br` — a
 * Retrospectiva do Mês (`/AAMM`, Clube+) e o Manual de Bolso
 * (`/manual-de-bolso/AAMM[.pdf]`, Conselho e Núcleo).
 *
 * Até aqui o gate liberava quem passasse um `?email=` que estivesse na
 * allowlist do KV: quem soubesse o e-mail de um apoiador lia o conteúdo pago.
 * Decisão do editor no briefing overnight 261202 (#14576, opção 2): o e-mail de
 * entrega leva um TOKEN por assinante em vez do e-mail cru, sem login e sem
 * clique extra, no padrão do `voto_token`.
 *
 * ## Como funciona (mesmo desenho do `voto_token` e do `pref_token`)
 *
 *   1. `scripts/apoio-gate-tokens.ts --push` calcula, para cada assinante ativo
 *      do Kit com `apoio_nivel` em `APOIO_GATE_TOKEN_NIVEIS`, o token
 *      `HMAC-SHA256(POLL_SECRET, "apoiogate:v1:" + e-mail)` (32 hex) e grava:
 *        - a entrada reversa `apoiotoken:{token}` → e-mail no KV `ALLOWLIST`
 *          do Worker (o mesmo namespace das allowlists);
 *        - o custom field `apoio_token` do assinante no Kit.
 *   2. O link do e-mail de entrega leva `?t={{ subscriber.apoio_token }}`
 *      (`withApoioGateTokenLinks` reescreve os links do corpo).
 *   3. O Worker resolve `?t=` pela entrada reversa e passa o e-mail resolvido
 *      pelo MESMO gate de allowlist de antes. O token prova que o link saiu do
 *      nosso e-mail; a allowlist continua decidindo o nível. Quem desce de
 *      nível perde o acesso no próximo `build-apoiador-allowlist.ts --push`,
 *      com token ou sem.
 *
 * O Worker não calcula HMAC nenhum, então não precisa de segredo: o segredo
 * fica só no script (`POLL_SECRET`, reusado com domínio próprio `apoiogate:`,
 * como o `pref_token` faz com `apoiopref:`). Mesmo segredo, tokens diferentes
 * por uso: um link de voto encaminhado nunca abre a Retrospectiva.
 *
 * ## Transição do `?email=`
 *
 * O `?email=` antigo segue aceito enquanto a var do Worker
 * `APOIO_GATE_ACCEPT_EMAIL` valer `"true"` (`workers/retrospectiva/wrangler.toml`,
 * `[vars]`). Ele precisa ficar ligado enquanto existir porta de entrada sem
 * token: o link do mural do apoia.se e, só enquanto o envio do link não estiver
 * configurado no Worker, o form "já apoia? entre com seu e-mail" (com envio, o
 * form pede o link por `POST`, #16508). Desligar é trocar a var para `"false"` e
 * deployar; daí em diante o `?email=` é ignorado (vira "sem identificação") e o
 * `?entrar=1` mostra o form de envio ou, sem envio, "abra pelo link do seu
 * e-mail". `parseAcceptEmailFlag` decide.
 *
 * Módulo PURO e worker-safe: sem I/O, sem `node:*` (fronteira `lib/shared/`,
 * #2747). Roda igual no Node (script de tokens, publisher) e no Worker.
 */
import type { ApoioNivel } from "./apoio-nivel-types.ts";

/** Parâmetro de query que leva o token no link. */
export const APOIO_GATE_TOKEN_QUERY_PARAM = "t";

/** Custom field do Kit com o token de cada assinante. Precisa EXISTIR no Kit:
 *  o Kit descarta campo desconhecido em silêncio (#9663), por isso o script
 *  recusa o `--push` quando o campo não aparece nos assinantes listados. */
export const APOIO_GATE_TOKEN_KIT_FIELD = "apoio_token";

/** Merge tag Liquid do Kit que o link do e-mail usa. */
export const APOIO_GATE_TOKEN_MERGE_TAG = `{{ subscriber.${APOIO_GATE_TOKEN_KIT_FIELD} }}`;

/** Prefixo da entrada reversa token → e-mail no KV `ALLOWLIST`. */
export const APOIO_GATE_TOKEN_KV_PREFIX = "apoiotoken:";

/** Host dos dois produtos atrás do gate (`RETROSPECTIVA_HOST` no Worker). */
export const APOIO_GATE_HOST = "https://retrospectiva.diar.ia.br";

/**
 * Quem recebe token: a união das audiências dos dois gates — Clube
 * (`apoiador`, Retrospectiva do Mês) e Conselho e Núcleo (`mantenedor`,
 * `patrono`, Retrospectiva + Manual de Bolso). Um token só por pessoa serve aos
 * dois produtos; cada gate confere a própria allowlist depois de resolver o
 * token. `test/apoio-gate-token-14576.test.ts` trava esta lista contra
 * `RETROSPECTIVA_DO_MES_NIVEIS` e `MANUAL_DE_BOLSO_NIVEIS`.
 */
export const APOIO_GATE_TOKEN_NIVEIS: readonly ApoioNivel[] = ["apoiador", "mantenedor", "patrono"];

const TOKEN_HEX_LEN = 32; // 128 bits
const TOKEN_RE = new RegExp(`^[0-9a-f]{${TOKEN_HEX_LEN}}$`);

/** Versão no material assinado: trocar o formato invalida os links antigos de
 *  propósito, sem colidir com outro uso do mesmo segredo. */
const TOKEN_CONTEXT = "apoiogate:v1:";

export type ApoioGateToken = string & { readonly __apoioGateToken: unique symbol };

/** Normalização do e-mail ANTES de assinar: trim + minúsculas, igual ao
 *  `normalizeEmail` dos gates do Worker. */
export function normalizeApoioGateEmail(email: string | null | undefined): string {
  return (email ?? "").trim().toLowerCase();
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Token determinístico (32 hex) do link mágico. Lança com segredo ou e-mail
 * vazios: token de e-mail vazio seria um link que abre para "ninguém", e
 * segredo vazio daria token forjável.
 */
export async function computeApoioGateToken(secret: string, email: string, epoca = 0): Promise<ApoioGateToken> {
  if (!secret || !secret.trim()) throw new Error("computeApoioGateToken: segredo vazio.");
  const normalized = normalizeApoioGateEmail(email);
  if (!normalized) throw new Error("computeApoioGateToken: e-mail vazio.");
  const full = await hmacHex(secret.trim(), `${TOKEN_CONTEXT}${normalized}${epoca ? `\u0000epoca:${epoca}` : ""}`);
  return full.slice(0, TOKEN_HEX_LEN) as ApoioGateToken;
}

/** Formato do token (32 hex minúsculos). Valor fora disso nunca consulta o KV. */
export function isValidApoioGateTokenFormat(token: unknown): token is ApoioGateToken {
  return typeof token === "string" && TOKEN_RE.test(token);
}

/** Chave da entrada reversa token → e-mail no KV `ALLOWLIST`. */
export function apoioGateTokenKvKey(token: ApoioGateToken): string {
  return `${APOIO_GATE_TOKEN_KV_PREFIX}${token}`;
}

/**
 * Lê a var `APOIO_GATE_ACCEPT_EMAIL`.
 *
 *   - ausente/vazia → `true` (transição: o `?email=` continua aceito);
 *   - `"true"`/`"1"`/`"sim"`/`"on"` → `true`;
 *   - `"false"`/`"0"`/`"nao"`/`"não"`/`"off"` → `false`;
 *   - qualquer outro valor → `false` (fail-closed: valor ilegível nunca abre
 *     o caminho menos seguro; o token segue funcionando).
 *
 * @pure
 */
export function parseAcceptEmailFlag(raw: string | null | undefined): { accept: boolean; recognized: boolean } {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "") return { accept: true, recognized: true };
  if (["true", "1", "sim", "on"].includes(v)) return { accept: true, recognized: true };
  if (["false", "0", "nao", "não", "off"].includes(v)) return { accept: false, recognized: true };
  return { accept: false, recognized: false };
}

/**
 * Acrescenta o token ao link: tira `email=` e `t=` que já estivessem na query
 * e põe `t={{ subscriber.apoio_token }}` no fim. A merge tag vai LITERAL (sem
 * percent-encode): o Kit só substitui `{{ ... }}` cru, e `URLSearchParams`
 * codificaria as chaves.
 *
 * @pure
 */
export function apoioGateMagicLink(url: string, mergeTag: string = APOIO_GATE_TOKEN_MERGE_TAG): string {
  const hashIdx = url.indexOf("#");
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const semHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const qIdx = semHash.indexOf("?");
  const base = qIdx >= 0 ? semHash.slice(0, qIdx) : semHash;
  const query = qIdx >= 0 ? semHash.slice(qIdx + 1) : "";
  const kept = query
    .split("&")
    .filter((p) => p !== "")
    .filter((p) => {
      const nome = p.split("=")[0].toLowerCase();
      return nome !== "email" && nome !== APOIO_GATE_TOKEN_QUERY_PARAM;
    });
  kept.push(`${APOIO_GATE_TOKEN_QUERY_PARAM}=${mergeTag}`);
  return `${base}?${kept.join("&")}${hash}`;
}

/** `true` quando o path de `url` é de um produto atrás do gate de APOIO:
 *  `/AAMM` (Retrospectiva do Mês, os 2 últimos dígitos entre 01 e 12, mesma
 *  regra de `classifyRetrospectivaPath`) ou `/manual-de-bolso/...`. As
 *  retrospectivas de cadastro grátis (`/AAAA`, `/aniversarioAAAA`), o índice e
 *  o resto do host ficam de fora: lá o token não muda nada. */
export function isApoioGatedPath(pathname: string): boolean {
  const p = pathname.replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
  if (p.startsWith("manual-de-bolso/")) return true;
  const m = /^(\d{2})(\d{2})$/.exec(p);
  if (!m) return false;
  const mes = Number(m[2]);
  return mes >= 1 && mes <= 12;
}

/**
 * Reescreve, num corpo de e-mail HTML, todo `href` que aponta para um produto
 * atrás do gate de apoio em `retrospectiva.diar.ia.br` para o link mágico
 * (`apoioGateMagicLink`). É o que faz os geradores dos e-mails de entrega
 * emitirem o token sem depender de quem escreveu o corpo lembrar da merge tag.
 * Devolve o HTML e quantos links mudaram (o caller loga).
 *
 * @pure
 */
export function withApoioGateTokenLinks(
  html: string,
  host: string = APOIO_GATE_HOST,
  mergeTag: string = APOIO_GATE_TOKEN_MERGE_TAG,
): { html: string; rewritten: number } {
  let rewritten = 0;
  const hostRe = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`href=(["'])(${hostRe}(/[^"'#?]*)?([?#][^"']*)?)\\1`, "gi");
  const out = html.replace(re, (full, quote: string, url: string, path: string | undefined) => {
    if (!isApoioGatedPath(path ?? "")) return full;
    // Dentro de atributo HTML o `&` da query costuma vir como `&amp;`: trabalha
    // sobre o `&` cru e devolve no mesmo formato que entrou.
    const escapado = url.includes("&amp;");
    const cru = escapado ? url.replace(/&amp;/g, "&") : url;
    const magico = apoioGateMagicLink(cru, mergeTag);
    const novo = escapado ? magico.replace(/&/g, "&amp;") : magico;
    if (novo === url) return full;
    rewritten++;
    return `href=${quote}${novo}${quote}`;
  });
  return { html: out, rewritten };
}
