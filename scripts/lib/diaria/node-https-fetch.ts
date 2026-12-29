/**
 * scripts/lib/diaria/node-https-fetch.ts (#17667)
 *
 * Transporte alternativo ao `fetch` do Node para o PUT dos bytes do vídeo:
 * `node:https`, sempre HTTP/1.1, no contrato `FetchLike`. Só o que o upload
 * resumable usa: corpo em `string`/`Uint8Array`, headers simples e redirect
 * nunca seguido (o 308 do resumable volta como resposta).
 */

import http from "node:http";
import https from "node:https";

/** Inatividade do socket (sem byte indo nem vindo) antes de desistir. */
export const NODE_HTTPS_IDLE_TIMEOUT_MS = 300_000;

export function nodeHttpsFetch(url: string, init: RequestInit = {}, idleTimeoutMs = NODE_HTTPS_IDLE_TIMEOUT_MS): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const body = init.body ?? undefined;
    if (body !== undefined && typeof body !== "string" && !(body instanceof Uint8Array)) {
      reject(new TypeError("nodeHttpsFetch só aceita corpo string ou Uint8Array"));
      return;
    }
    const lib = target.protocol === "http:" ? http : https;
    const req = lib.request(target, {
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers)),
      // Conexão nova a cada ida: não herda o estado da que acabou de cair.
      agent: false,
    });
    // `reject` depois de resolvido é no-op: o EPIPE que vem depois de uma
    // resposta antecipada não derruba a resposta já lida.
    req.on("error", reject);
    req.setTimeout(idleTimeoutMs, () => req.destroy(new Error(`sem tráfego por ${idleTimeoutMs} ms (ETIMEDOUT)`)));
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        if (!res.complete) {
          reject(new Error("a conexão caiu no meio da resposta"));
          return;
        }
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        const status = res.statusCode ?? 0;
        const payload = status === 204 || status === 304 ? null : new Uint8Array(Buffer.concat(chunks));
        try {
          resolve(new Response(payload, { status, headers }));
        } catch (e) {
          reject(e);
        }
        req.destroy();
      });
    });
    req.end(body);
  });
}
