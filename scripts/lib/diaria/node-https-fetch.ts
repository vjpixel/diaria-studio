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

/**
 * O corpo sai em fatias deste tamanho: num write só, no Windows o socket não
 * registra atividade até o write inteiro terminar e o teto de inatividade
 * estoura com o envio andando.
 */
const WRITE_CHUNK_BYTES = 256 * 1024;

/**
 * Escreve respeitando `drain` e fecha o request. Para se o request for
 * destruído ou a resposta chegar antes; quem resolve a promessa é a resposta,
 * o erro ou o timeout, nunca o `drain`.
 */
function writeInChunks(req: http.ClientRequest, body: Uint8Array): void {
  let offset = 0;
  let answered = false;
  req.once("response", () => {
    answered = true;
  });
  const pump = (): void => {
    while (!answered && !req.destroyed) {
      if (offset >= body.length) {
        req.end();
        return;
      }
      const chunk = body.subarray(offset, offset + WRITE_CHUNK_BYTES);
      offset += chunk.length;
      if (!req.write(chunk)) {
        req.once("drain", pump);
        return;
      }
    }
  };
  pump();
}

export function nodeHttpsFetch(url: string, init: RequestInit = {}, idleTimeoutMs = NODE_HTTPS_IDLE_TIMEOUT_MS): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const body = init.body ?? undefined;
    if (body !== undefined && typeof body !== "string" && !(body instanceof Uint8Array)) {
      reject(new TypeError("nodeHttpsFetch só aceita corpo string ou Uint8Array"));
      return;
    }
    const lib = target.protocol === "http:" ? http : https;
    const bytes = typeof body === "string" ? Buffer.from(body) : body;
    const headers: Record<string, string> = Object.fromEntries(new Headers(init.headers));
    // Sem o tamanho declarado, escrever em fatias viraria `chunked`.
    if (bytes) headers["content-length"] = String(bytes.byteLength);
    const req = lib.request(target, {
      method: init.method ?? "GET",
      headers,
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
    if (bytes) writeInChunks(req, bytes);
    else req.end();
  });
}
