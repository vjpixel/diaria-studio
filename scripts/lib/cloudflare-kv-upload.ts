/**
 * cloudflare-kv-upload.ts (#1119)
 *
 * Upload de imagens pro KV do Worker `poll` via Cloudflare API.
 * Worker serve via `/img/{key}` com Content-Type: image/jpeg e Cache-Control
 * imutável — apropriado pra hotlink em email (Beehiiv, Brevo).
 *
 * Originalmente embutido em `publish-monthly.ts` (só pro digest Brevo).
 * Extraído pra lib em #1119 quando foi adicionado suporte pra newsletter
 * daily (publish via Beehiiv).
 *
 * Por que NÃO usar Google Drive:
 * - `drive.google.com/uc?id=...` retorna HTML wrapper na primeira request
 *   (proxy quirk), só serve bytes na 2ª. Clientes de email não esperam.
 * - Sem Cache-Control adequado.
 * - Throttle agressivo pra hotlink em volume.
 *
 * Cloudflare Worker KV é estável, imutável após upload (key-based), CDN-cached.
 */

import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import https from "node:https";
import { DIARIA_EIA_URL } from "./canonical-urls.ts"; // #3904
import { isPublicImageKey } from "./shared/kv-image.ts"; // #15749

export interface CloudflareKVConfig {
  /** Account ID Cloudflare. Lê de process.env.CLOUDFLARE_ACCOUNT_ID por default. */
  accountId?: string;
  /** API token com permissão Workers KV. Lê de process.env.CLOUDFLARE_WORKERS_TOKEN. */
  token?: string;
  /** Namespace ID do KV (do wrangler.toml `[[kv_namespaces]] id`). */
  kvNamespaceId: string;
  /** URL pública do Worker (sem trailing slash). Default: https://eia.diar.ia.br
   * (domínio de marca, #3904; poll.diaria.workers.dev segue ativo só por
   * compat de links já enviados). */
  workerUrl?: string;
}

/**
 * #15384: confere se os bytes de um arquivo de mídia estão COMPLETOS pelo
 * marcador de fim do formato. Devolve `null` se completo (ou formato que não
 * sabemos conferir) e a mensagem de erro se truncado.
 *
 * Incidente: dois slides do carrossel semanal 26w50 subiram ao KV com
 * exatamente 8192 bytes (leitura parcial do arquivo recém-escrito no `data/`
 * sincronizado pelo Drive) e o upload respondeu 200 sem acusar nada.
 *
 * - JPEG (`FF D8 FF`): termina em `FF D9` (EOI), tolerando padding de
 *   `0x00`/espaço/quebra de linha no fim, que alguns encoders deixam.
 * - PNG: termina no chunk `IEND` (`49 45 4E 44 AE 42 60 82`).
 * - PDF (`%PDF`): `%%EOF` nos últimos 1024 bytes.
 * - Outros formatos: sem conferência de marcador (só a de tamanho).
 */
export function checkMediaCompleteness(buf: Uint8Array): string | null {
  if (buf.length === 0) return "arquivo vazio (0 bytes)";
  const startsWith = (sig: number[]) => sig.every((b, i) => buf[i] === b);
  if (startsWith([0xff, 0xd8, 0xff])) {
    let end = buf.length;
    while (end > 0 && [0x00, 0x0a, 0x0d, 0x20].includes(buf[end - 1])) end--;
    if (end >= 2 && buf[end - 2] === 0xff && buf[end - 1] === 0xd9) return null;
    return `JPEG truncado: ${buf.length} bytes e não termina em FFD9 (EOI)`;
  }
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    const iend = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
    const off = buf.length - iend.length;
    if (off > 0 && iend.every((b, i) => buf[off + i] === b)) return null;
    return `PNG truncado: ${buf.length} bytes e não termina no chunk IEND`;
  }
  if (startsWith([0x25, 0x50, 0x44, 0x46])) {
    const tail = Buffer.from(buf.subarray(Math.max(0, buf.length - 1024))).toString("latin1");
    if (tail.includes("%%EOF")) return null;
    return `PDF truncado: ${buf.length} bytes e sem %%EOF no fim`;
  }
  return null;
}

function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Seams de teste de `uploadImageToWorkerKV` (#15384). Produção usa os defaults. */
export interface UploadImageDeps {
  /** Lê o arquivo. Default `readFileSync`. */
  readFile?: (path: string) => Buffer;
  /** Tamanho do arquivo no disco. Default `statSync(path).size`. */
  fileSize?: (path: string) => number;
  /** PUT dos bytes na chave. Default: `https` nativo contra a API Cloudflare. */
  put?: (buf: Buffer) => Promise<void>;
  /** fetch da leitura de volta (`getBinaryFromWorkerKV`). Default `fetch` global. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Esperas entre tentativas de leitura do arquivo local (arquivo ainda sendo escrito/sincronizado). */
const LOCAL_READ_RETRY_DELAYS_MS = [500, 1500];
/** Esperas entre tentativas de leitura de volta do KV (consistência eventual logo após o PUT). */
const KV_READBACK_RETRY_DELAYS_MS = [1000, 2000, 4000];
/**
 * Janela estendida (~60 s) para valor antigo ÍNTEGRO em cache de borda
 * (#15412). Valor truncado segue na janela curta.
 */
export const KV_READBACK_STALE_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000];
/**
 * Janela própria do 404 após o PUT (#15683, #15744): chave nova pode ficar em
 * cache negativo por "até ~60 s" contados do primeiro 404. A lista soma 70 s
 * para a última leitura cair com folga depois disso. Separada da lista
 * compartilhada do caso #15412, que segue em 60 s.
 */
export const KV_READBACK_MISSING_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000, 10000];

/**
 * #15384: lê o arquivo inteiro e só devolve quando o tamanho lido bate com o
 * `stat` e o marcador de fim do formato está presente. Retenta algumas vezes
 * (o arquivo pode estar sendo escrito ou baixado pelo Drive) e então LANÇA —
 * nunca sobe bytes parciais.
 */
export async function readCompleteMediaFile(
  filePath: string,
  deps: Pick<UploadImageDeps, "readFile" | "fileSize" | "sleep"> = {},
): Promise<Buffer> {
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p));
  const fileSize = deps.fileSize ?? ((p: string) => statSync(p).size);
  const sleep = deps.sleep ?? defaultSleep;
  let lastProblem = "";
  for (let attempt = 0; attempt <= LOCAL_READ_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(LOCAL_READ_RETRY_DELAYS_MS[attempt - 1]);
    const buf = readFile(filePath);
    const size = fileSize(filePath);
    if (buf.length !== size) {
      lastProblem = `leitura parcial: ${buf.length} bytes lidos, ${size} no disco`;
      continue;
    }
    const incomplete = checkMediaCompleteness(buf);
    if (incomplete) {
      lastProblem = incomplete;
      continue;
    }
    return buf;
  }
  throw new Error(
    `uploadImageToWorkerKV: '${filePath}' não está íntegro depois de ${LOCAL_READ_RETRY_DELAYS_MS.length + 1} leituras (${lastProblem}). Upload abortado (#15384).`,
  );
}

/**
 * Faz upload de um arquivo pro KV do Worker e retorna a URL pública servida
 * via `/img/{key}`. A chave (`key`) é fornecida pelo caller — deve ser única
 * por edição pra evitar colisão entre meses/dias.
 *
 * #15384: antes do PUT, confere que o arquivo foi lido inteiro (tamanho do
 * `stat` + marcador de fim de JPEG/PNG/PDF); depois do PUT, lê a chave de
 * volta pela API e compara tamanho e sha256 com o que foi enviado. Qualquer
 * divergência LANÇA — um slide truncado nunca vira URL "válida".
 *
 * @param filePath caminho local do arquivo (jpg/png)
 * @param key chave KV única (ex: `img-260512-04-d1-2x1.jpg`)
 * @param cfg credenciais + namespace
 * @returns URL pública (`https://{workerUrl}/img/{key}`)
 *
 * @throws Error se credenciais faltam, se o arquivo local está truncado, se o
 * upload retorna status != 2xx, ou se o valor lido de volta diverge do enviado
 */
export async function uploadImageToWorkerKV(
  filePath: string,
  key: string,
  cfg: CloudflareKVConfig,
  deps: UploadImageDeps = {},
): Promise<string> {
  const accountId = cfg.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = cfg.token ?? process.env.CLOUDFLARE_WORKERS_TOKEN;
  const workerUrl = cfg.workerUrl ?? DIARIA_EIA_URL; // #3904

  if (!accountId || !token) {
    throw new Error(
      "uploadImageToWorkerKV: CLOUDFLARE_ACCOUNT_ID ou CLOUDFLARE_WORKERS_TOKEN não definidos. " +
        "Passar via cfg ou env.",
    );
  }
  if (!cfg.kvNamespaceId) {
    throw new Error("uploadImageToWorkerKV: cfg.kvNamespaceId obrigatório");
  }

  // #15749: o Worker só serve em /img/ as chaves da allowlist (#4112). Chave
  // fora dela grava no KV, passa no readback e devolve uma URL que dá 404.
  if (!isPublicImageKey(key)) {
    throw new Error(
      `uploadImageToWorkerKV: chave '${key}' fora da allowlist de /img/ (#4112): o Worker só serve chaves que começam com 'img-' (padrão ${"/^img-[^:]+$/"}); a URL pública devolveria 404 (#15749). Renomeie a chave, ex.: 'img-${key}'.`,
    );
  }

  const buf = await readCompleteMediaFile(filePath, deps);
  const put = deps.put ?? ((b: Buffer) => httpsPutKvValue(accountId, token, cfg.kvNamespaceId, key, b));
  await put(buf);
  await verifyKvReadback(key, buf, { ...cfg, accountId, token }, deps);

  return `${workerUrl}/img/${encodeURIComponent(key)}`;
}

/**
 * #15384: lê a chave de volta pela API e compara tamanho + sha256 com o que
 * foi enviado. Retenta em 404/divergência (o KV é eventualmente consistente e
 * a chave pode estar sendo SOBRESCRITA, com o valor antigo ainda visível) e
 * então lança com os dois tamanhos.
 */
async function verifyKvReadback(
  key: string,
  sent: Buffer,
  cfg: CloudflareKVConfig,
  deps: Pick<UploadImageDeps, "fetchImpl" | "sleep">,
): Promise<void> {
  const sleep = deps.sleep ?? defaultSleep;
  const expectedHash = sha256Hex(sent);
  let lastProblem = "";
  let staleComplete: Buffer | Uint8Array | null = null;
  let missing = false;
  for (let attempt = 0; ; attempt++) {
    const delays = missing
      ? KV_READBACK_MISSING_RETRY_DELAYS_MS
      : staleComplete
        ? KV_READBACK_STALE_RETRY_DELAYS_MS
        : KV_READBACK_RETRY_DELAYS_MS;
    if (attempt > delays.length) break;
    // As três listas compartilham o prefixo [1000, 2000, 4000]: trocar de lista
    // no meio não muda as esperas já feitas.
    if (attempt > 0) await sleep(delays[attempt - 1]);
    const got = await getBinaryFromWorkerKV(key, cfg, deps.fetchImpl ?? fetch);
    if (got === null) {
      staleComplete = null;
      missing = true;
      lastProblem = "chave ausente (404) na leitura de volta";
      continue;
    }
    missing = false;
    if (got.length === sent.length && sha256Hex(got) === expectedHash) return;
    // Valor íntegro de OUTRO hash = valor antigo de uma chave sobrescrita.
    staleComplete = checkMediaCompleteness(got) === null ? got : null;
    lastProblem = `KV devolveu ${got.length} bytes (sha256 ${sha256Hex(got).slice(0, 12)}), enviados ${sent.length} (sha256 ${expectedHash.slice(0, 12)})`;
  }
  if (staleComplete) {
    // O PUT respondeu 2xx e o que o KV serve é uma mídia completa (valor antigo
    // em cache): não é o truncamento da #15384. Aceita com aviso.
    console.warn(
      `[cloudflare-kv-upload] '${key}': KV ainda serve o valor anterior (íntegro) depois de ${KV_READBACK_STALE_RETRY_DELAYS_MS.length} tentativas; PUT confirmado, propagação pendente. ${lastProblem}`,
    );
    return;
  }
  throw new Error(
    `Cloudflare KV upload de '${key}' não confere na leitura de volta: ${lastProblem} (#15384).`,
  );
}

function httpsPutKvValue(
  accountId: string,
  token: string,
  kvNamespaceId: string,
  key: string,
  buf: Buffer,
): Promise<void> {
  // https nativo (evita chunked-encoding quirk do fetch global em alguns Node builds)
  return new Promise<void>((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.cloudflare.com",
        path: `/client/v4/accounts/${accountId}/storage/kv/namespaces/${kvNamespaceId}/values/${encodeURIComponent(key)}`,
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "Content-Length": buf.length,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString()));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(
              new Error(
                `Cloudflare KV upload de '${key}' falhou (${res.statusCode}): ${body}`,
              ),
            );
          }
        });
      },
    );
    req.on("error", reject);
    req.write(buf);
    req.end();
  });
}

/**
 * #2426: grava um VALOR DE TEXTO (string) numa chave KV via Cloudflare API.
 * Análogo a uploadImageToWorkerKV, mas pra payloads de texto (ex: JSON de
 * coortes lido pelo worker clarice-dashboard) em vez de arquivo binário.
 *
 * Diferente de uploadImageToWorkerKV: o `key` aqui é a própria chave KV lida
 * pelo Worker via binding (`env.STATS_CACHE.get(key)`), não um path `/img/{key}`.
 * Não retorna URL — o consumo é server-side (binding), não hotlink HTTP.
 *
 * @param value          conteúdo (string já serializada, ex: JSON.stringify(...))
 * @param key            chave KV (ex: "cohorts:engagement")
 * @param cfg            credenciais + namespace + contentType opcional
 * @throws Error se credenciais faltam, ou se o PUT retorna status != 2xx
 */
export async function uploadTextToWorkerKV(
  value: string,
  key: string,
  cfg: CloudflareKVConfig & { contentType?: string },
): Promise<void> {
  const accountId = cfg.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = cfg.token ?? process.env.CLOUDFLARE_WORKERS_TOKEN;

  if (!accountId || !token) {
    throw new Error(
      "uploadTextToWorkerKV: CLOUDFLARE_ACCOUNT_ID ou CLOUDFLARE_WORKERS_TOKEN não definidos. " +
        "Passar via cfg ou env.",
    );
  }
  if (!cfg.kvNamespaceId) {
    throw new Error("uploadTextToWorkerKV: cfg.kvNamespaceId obrigatório");
  }

  const buf = Buffer.from(value, "utf-8");
  const contentType = cfg.contentType ?? "text/plain; charset=utf-8";

  await new Promise<void>((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.cloudflare.com",
        path: `/client/v4/accounts/${accountId}/storage/kv/namespaces/${cfg.kvNamespaceId}/values/${encodeURIComponent(key)}`,
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": contentType,
          "Content-Length": buf.length,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString()));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(
              new Error(
                `Cloudflare KV upload de '${key}' falhou (${res.statusCode}): ${body}`,
              ),
            );
          }
        });
      },
    );
    req.on("error", reject);
    req.write(buf);
    req.end();
  });
}

/**
 * #4165/#4173: contraparte de LEITURA de `uploadTextToWorkerKV` — GET de uma
 * chave via Cloudflare API HTTP, mesmas credenciais (accountId+token).
 * Introduzida pro adaptador de KV real do Studio (`dashboard-clarice.ts`):
 * antes desta issue, o painel local só sabia ESCREVER no KV (scripts batch
 * como `clarice-engagement-cohorts.ts` (v1, removido no #9330)); ler de volta exigia `wrangler kv key
 * get` manual no terminal.
 *
 * Usa `fetch` (injetável via `fetchImpl`, mesmo padrão de
 * `check-cloudflare-token.ts`) em vez do `https` nativo das funções de upload
 * acima — deliberado: precisa ser mockável em teste sem rede (as funções de
 * upload só têm cobertura de validação de input, nunca do round-trip HTTP).
 *
 * @returns o valor cru (string) da chave, ou `null` em 404 (miss — caso comum,
 * nunca tratado como erro). Lança em qualquer outra falha (credenciais
 * ausentes, rede, status != 200/404) — o caller decide a política de
 * fail-soft (ver `RemoteKvNamespace.get`, que envolve esta função num
 * try/catch e nunca deixa o painel depender de rede pra carregar).
 */
export async function getTextFromWorkerKV(
  key: string,
  cfg: CloudflareKVConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const accountId = cfg.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = cfg.token ?? process.env.CLOUDFLARE_WORKERS_TOKEN;

  if (!accountId || !token) {
    throw new Error(
      "getTextFromWorkerKV: CLOUDFLARE_ACCOUNT_ID ou CLOUDFLARE_WORKERS_TOKEN não definidos. " +
        "Passar via cfg ou env.",
    );
  }
  if (!cfg.kvNamespaceId) {
    throw new Error("getTextFromWorkerKV: cfg.kvNamespaceId obrigatório");
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${cfg.kvNamespaceId}/values/${encodeURIComponent(key)}`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000), // 8s — mesmo timeout de check-cloudflare-token.ts (fail-fast, não trava o render)
  });

  if (res.status === 404) return null; // key não existe — miss normal, não é erro
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Cloudflare KV read de '${key}' falhou (${res.status}): ${body.slice(0, 300)}`);
  }
  return await res.text();
}

/**
 * #11412 (fatias 3-4): leitura BINÁRIA de uma key (imagem/PDF de `/img/`),
 * mesmas credenciais de `getTextFromWorkerKV`. `null` em 404; lança em
 * qualquer outra falha (o arquivo/poda nunca lê "falhou" como "vazio").
 */
export async function getBinaryFromWorkerKV(
  key: string,
  cfg: CloudflareKVConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array | null> {
  const accountId = cfg.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = cfg.token ?? process.env.CLOUDFLARE_WORKERS_TOKEN;
  if (!accountId || !token) {
    throw new Error("getBinaryFromWorkerKV: CLOUDFLARE_ACCOUNT_ID ou CLOUDFLARE_WORKERS_TOKEN não definidos.");
  }
  if (!cfg.kvNamespaceId) throw new Error("getBinaryFromWorkerKV: cfg.kvNamespaceId obrigatório");
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${cfg.kvNamespaceId}/values/${encodeURIComponent(key)}`;
  const res = await fetchImpl(url, { method: "GET", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Cloudflare KV read de '${key}' falhou (${res.status}): ${body.slice(0, 300)}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * #11412 (fatia 4): escrita BINÁRIA de uma key, fetch-based e injetável. A
 * poda só usa para DESFAZER uma remoção cuja conferência no Worker falhou.
 */
export async function putBinaryToWorkerKV(
  key: string,
  body: Uint8Array,
  cfg: CloudflareKVConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const accountId = cfg.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = cfg.token ?? process.env.CLOUDFLARE_WORKERS_TOKEN;
  if (!accountId || !token) {
    throw new Error("putBinaryToWorkerKV: CLOUDFLARE_ACCOUNT_ID ou CLOUDFLARE_WORKERS_TOKEN não definidos.");
  }
  if (!cfg.kvNamespaceId) throw new Error("putBinaryToWorkerKV: cfg.kvNamespaceId obrigatório");
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${cfg.kvNamespaceId}/values/${encodeURIComponent(key)}`;
  const res = await fetchImpl(url, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Cloudflare KV write de '${key}' falhou (${res.status}): ${text.slice(0, 300)}`);
  }
}

/**
 * #4165/#4173: contraparte de ESCRITA fetch-based (injetável), com suporte a
 * `expirationTtl` — que `uploadTextToWorkerKV` (acima, `https` nativo) NÃO
 * tem. Necessário porque `RemoteKvNamespace.put` (usado pelo Studio) recebe
 * chamadas com TTL vindas de `brevo-api.ts` (ex: lock de coalescing de
 * refresh, cache de nomes de lista com TTL de 7d) — sem repassar o TTL, essas
 * chaves ficariam permanentes no MESMO namespace KV de produção que o
 * `clarice-dashboard` Worker também escreve, o que é pior que não escrever.
 *
 * Função nova (não uma extensão de `uploadTextToWorkerKV`) para não alterar o
 * comportamento/assinatura de um helper já usado por vários scripts em
 * produção (`build-poll-eia-data.ts`, `clarice-engagement-cohorts-v2.ts`, etc.).
 */
export async function putTextToWorkerKV(
  key: string,
  value: string,
  cfg: CloudflareKVConfig & { expirationTtl?: number; contentType?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const accountId = cfg.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = cfg.token ?? process.env.CLOUDFLARE_WORKERS_TOKEN;

  if (!accountId || !token) {
    throw new Error(
      "putTextToWorkerKV: CLOUDFLARE_ACCOUNT_ID ou CLOUDFLARE_WORKERS_TOKEN não definidos. " +
        "Passar via cfg ou env.",
    );
  }
  if (!cfg.kvNamespaceId) {
    throw new Error("putTextToWorkerKV: cfg.kvNamespaceId obrigatório");
  }

  const qs = cfg.expirationTtl ? `?expiration_ttl=${encodeURIComponent(String(cfg.expirationTtl))}` : "";
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${cfg.kvNamespaceId}/values/${encodeURIComponent(key)}${qs}`;
  const res = await fetchImpl(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": cfg.contentType ?? "text/plain; charset=utf-8",
    },
    body: value,
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Cloudflare KV write de '${key}' falhou (${res.status}): ${body.slice(0, 300)}`);
  }
}

/**
 * #8371: lista as keys de um namespace KV que casam um `prefix`, paginando
 * até o fim — a votação de tema usa isto pra enumerar `tema:vote:{ciclo}:*`
 * na apuração (`voto-tema-stats.ts`/`voto-tema-close.ts`; o WORKER em si usa
 * `KVNamespace.list` nativo, não esta função — esta é só o lado Node/API
 * REST, pro script que roda fora do runtime do Worker). Mesmo padrão de
 * paginação por cursor de `fetchTagMembers`/`listAllKitSubscribers`.
 */
export async function listWorkerKVKeys(
  prefix: string,
  cfg: CloudflareKVConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const accountId = cfg.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = cfg.token ?? process.env.CLOUDFLARE_WORKERS_TOKEN;

  if (!accountId || !token) {
    throw new Error(
      "listWorkerKVKeys: CLOUDFLARE_ACCOUNT_ID ou CLOUDFLARE_WORKERS_TOKEN não definidos. Passar via cfg ou env.",
    );
  }
  if (!cfg.kvNamespaceId) {
    throw new Error("listWorkerKVKeys: cfg.kvNamespaceId obrigatório");
  }

  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const qs = new URLSearchParams({ prefix });
    if (cursor) qs.set("cursor", cursor);
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${cfg.kvNamespaceId}/keys?${qs.toString()}`;
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Cloudflare KV list de prefixo '${prefix}' falhou (${res.status}): ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as {
      result?: { name: string }[];
      result_info?: { cursor?: string };
    };
    for (const k of data.result ?? []) out.push(k.name);
    const nextCursor = data.result_info?.cursor;
    if (!nextCursor) break;
    cursor = nextCursor;
  }
  return out;
}

/**
 * #4186 (gap dormente P3): contraparte de EXCLUSÃO fetch-based, mesmo padrão
 * de `getTextFromWorkerKV`/`putTextToWorkerKV` acima. Necessária porque
 * `tryAcquireRefreshLock`/`releaseRefreshLock` (brevo-api.ts) chamam
 * `kv.delete(...)` -- antes desta função, `RemoteKvNamespace` não tinha
 * `delete` nenhum, então um call site futuro que exercitasse essa lógica a
 * partir do Studio lançaria `TypeError: kv.delete is not a function` sem
 * fail-soft. Hoje esses helpers só rodam a partir do Worker (`index.ts`),
 * nunca do Studio -- não é bug ATIVO, só um gap que fica fechado por
 * completude. Cloudflare KV DELETE responde 200 mesmo se a key já não
 * existir (idempotente) -- só um !res.ok real (rede/auth) é erro de fato.
 */
export async function deleteTextFromWorkerKV(
  key: string,
  cfg: CloudflareKVConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const accountId = cfg.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = cfg.token ?? process.env.CLOUDFLARE_WORKERS_TOKEN;

  if (!accountId || !token) {
    throw new Error(
      "deleteTextFromWorkerKV: CLOUDFLARE_ACCOUNT_ID ou CLOUDFLARE_WORKERS_TOKEN não definidos. " +
        "Passar via cfg ou env.",
    );
  }
  if (!cfg.kvNamespaceId) {
    throw new Error("deleteTextFromWorkerKV: cfg.kvNamespaceId obrigatório");
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${cfg.kvNamespaceId}/values/${encodeURIComponent(key)}`;
  const res = await fetchImpl(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Cloudflare KV delete de '${key}' falhou (${res.status}): ${body.slice(0, 300)}`);
  }
}

/** Formato mínimo que os call sites de `brevo-api.ts`/`readKvTabs` esperam de
 * `env.STATS_CACHE` -- `get(key, "json"|"text")` e `put(key, value,
 * {expirationTtl})`, usados por praticamente toda leitura/escrita, e
 * `delete(key)` (#4186), usado só por `tryAcquireRefreshLock`/
 * `releaseRefreshLock` (hoje exclusivo do Worker; ver docstring de
 * `deleteTextFromWorkerKV` acima). Mesmo shape que `MemoryKv` (o stub em
 * `scripts/studio-ui/dashboard-clarice.ts`) já implementa. */
export interface MinimalKvNamespace {
  get(key: string, type?: "json" | "text"): Promise<unknown>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * #4165/#4173: adaptador que fala com o namespace KV REAL do Cloudflare via
 * API HTTP, no lugar do `MemoryKv` em processo — é o que faz `cohorts`,
 * `mvStatus`(dead, ver #2736)/`couponUsage`/`eiaEngagement` deixarem de vir
 * `null` sempre no painel local (`dashboard-clarice.ts`).
 *
 * **Fail-soft por construção**: `get`/`put` NUNCA lançam — qualquer falha
 * (rede indisponível, token inválido/expirado, timeout, 5xx da Cloudflare)
 * é logada e degrada pro mesmo contrato de "miss" que um KV vazio já teria
 * (`get` → `null`; `put` → no-op). Isso é o que garante que o painel local
 * NUNCA passa a depender de rede pra carregar — na pior das hipóteses, ele
 * volta a se comportar como o `MemoryKv` de antes desta issue (todas as
 * abas KV-dependentes ficam null, mas a página carrega normalmente).
 */
export class RemoteKvNamespace implements MinimalKvNamespace {
  constructor(
    private cfg: CloudflareKVConfig,
    private fetchImpl: typeof fetch = fetch,
    /** #9856: `strictReads: true` faz `get` LANÇAR em falha de leitura (rede,
     * 5xx, timeout, JSON inválido) em vez de degradar pra `null` — `null` fica
     * reservado pra chave ausente (404). Opt-in, só pra quem REGRAVA a partir
     * do que leu (o backfill de campanhas, `clarice-backfill-campaigns.ts`):
     * ali "falhou a leitura" lido como "vazio" sobrescreve o histórico. O
     * default segue fail-soft (painel local, #4165/#4173). `delete` não muda.
     *
     * #9857/#9861: `strictWrites: true` faz `put` LANÇAR em falha de escrita em
     * vez de virar no-op — mesmo público e mesmo motivo de `strictReads`: o
     * backfill precisa saber que `stats:{id}`/o índice NÃO foram gravados pra
     * não avançar o cursor por cima deles. */
    private opts: { strictReads?: boolean; strictWrites?: boolean } = {},
  ) {}

  async get(key: string, type?: "json" | "text"): Promise<unknown> {
    let raw: string | null;
    try {
      raw = await getTextFromWorkerKV(key, this.cfg, this.fetchImpl);
    } catch (e) {
      if (this.opts.strictReads) throw e;
      console.error(
        `[RemoteKvNamespace] get('${key}') falhou — degradando pra null (fail-soft, #4165/#4173):`,
        e instanceof Error ? e.message : e,
      );
      return null;
    }
    if (raw === null) return null;
    if (type === "json") {
      try {
        return JSON.parse(raw);
      } catch (e) {
        if (this.opts.strictReads) throw e;
        return null;
      }
    }
    return raw;
  }

  async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
    try {
      await putTextToWorkerKV(key, value, { ...this.cfg, expirationTtl: opts?.expirationTtl }, this.fetchImpl);
    } catch (e) {
      if (this.opts.strictWrites) throw e;
      console.error(
        `[RemoteKvNamespace] put('${key}') falhou — no-op (fail-soft, #4165/#4173):`,
        e instanceof Error ? e.message : e,
      );
    }
  }

  /** #4186: fail-soft pelo mesmo motivo de `get`/`put` acima -- nunca lança. */
  async delete(key: string): Promise<void> {
    try {
      await deleteTextFromWorkerKV(key, this.cfg, this.fetchImpl);
    } catch (e) {
      console.error(
        `[RemoteKvNamespace] delete('${key}') falhou — no-op (fail-soft, #4186):`,
        e instanceof Error ? e.message : e,
      );
    }
  }
}

/**
 * Factory fail-soft: só retorna um `RemoteKvNamespace` quando as credenciais
 * Cloudflare (`CLOUDFLARE_ACCOUNT_ID`+`CLOUDFLARE_WORKERS_TOKEN`, ou
 * `cfg.accountId`/`cfg.token` explícitos) estão presentes — caller decide o
 * fallback (`MemoryKv`) quando `null`. Não faz nenhuma chamada de rede (só
 * checa presença das credenciais) — barato o suficiente pra chamar em todo
 * `buildEnv()`.
 */
export function createRemoteKvNamespace(
  kvNamespaceId: string,
  cfg: Partial<Pick<CloudflareKVConfig, "accountId" | "token">> = {},
  opts: { strictReads?: boolean; strictWrites?: boolean } = {},
): RemoteKvNamespace | null {
  const accountId = cfg.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = cfg.token ?? process.env.CLOUDFLARE_WORKERS_TOKEN;
  if (!accountId || !token) return null;
  return new RemoteKvNamespace({ accountId, token, kvNamespaceId }, fetch, opts);
}
