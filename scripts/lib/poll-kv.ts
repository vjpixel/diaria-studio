/**
 * scripts/lib/poll-kv.ts (#1233, #1237)
 *
 * Wrangler KV helpers compartilhados entre `add-valid-edition.ts`,
 * `maintain-valid-editions-window.ts`, `poll-kv-put.ts` (CLI), etc.
 *
 * Lê/escreve KV remoto do Worker `poll` via `npx wrangler` no
 * diretório `workers/poll/` (herda OAuth cache + wrangler.toml).
 *
 * #1237: `wranglerKvPut` agora usa `--path=<tmpfile>` em vez de passar
 * value inline. Wrangler lê o arquivo como bytes raw, eliminando shell
 * escape problem que corrompia JSON com aspas duplas aninhadas.
 */

import { spawnSync } from "node:child_process";
import { isTestSuite, testSuiteRefusalMessage } from "./test-context-guard.ts";
import { redactSecrets } from "./redact-secrets.ts";
import { redactEmails } from "./shared/email-mask.ts";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKER_DIR = resolve(ROOT, "workers", "poll");

const CLOUDFLARE_ACCOUNT_ID =
  process.env.CLOUDFLARE_ACCOUNT_ID ?? "5d15d8303325211d6976d73051f4b002";
const POLL_KV_NAMESPACE_ID =
  process.env.POLL_KV_NAMESPACE_ID ?? "72784da4ae39444481eb422ebac357c6";

/**
 * #1703: o wrangler novo emite no STDOUT um banner de notice que polui o valor
 * lido do KV (`JSON.parse` falha → valid_editions tratado como []):
 *   "Cloudflare agent skills are available for: Claude Code. Run wrangler in an
 *    interactive terminal to install them, or use `--install-skills`"
 * Remove as linhas de notice do wrangler antes de retornar o valor. Filtro por
 * linha (genérico — conserta todos os reads do KV, não só valid_editions).
 * Exportada pra teste.
 */
// #1703 review: frases ESPECÍFICAS do banner (não substrings soltos como
// `--install-skills` ou `run wrangler`, que poderiam casar um valor legítimo do
// KV — wranglerKvGet é genérico). Cada linha do banner (incl. wrap em 2 linhas)
// contém uma dessas frases; um JSON de valor real não.
const WRANGLER_NOTICE_RE =
  /Cloudflare agent skills are available|interactive terminal to install them/i;

export function stripWranglerNotice(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .filter((line) => !WRANGLER_NOTICE_RE.test(line))
    .join("\n")
    .trim();
}

/**
 * Linha `[ERROR]` da saída do wrangler, sem ANSI (`undefined` se não houver).
 * Nunca usar a 1ª linha do stderr: antes do erro podem vir avisos, como o
 * anúncio do CLI `cf` (#18034).
 */
export function wranglerErrorLine(output: string): string | undefined {
  const line = output.replace(ANSI_RE, "").split(/\r?\n/).find((l) => l.includes("ERROR"));
  return line?.trim().slice(0, 300);
}

/**
 * Detalhe de uma gravação do wrangler que falhou: a linha `[ERROR]` primeiro,
 * depois o fim do stderr (onde vem o código da API). Sem linha `ERROR`, o fim
 * dos dois: o stderr pode ter só aviso e o motivo estar no stdout. E-mail e
 * segredo são tarjados ANTES do corte, para o corte não deixar meio endereço
 * (#18058).
 */
export function wranglerFailureDetail(stderr: string | null | undefined, stdout?: string | null): string {
  const clean = (s: string | null | undefined) => redactEmails(redactSecrets((s ?? "").replace(ANSI_RE, ""))).trim();
  const err = clean(stderr);
  const out = clean(stdout);
  const errorLine = wranglerErrorLine(`${err}\n${out}`);
  const errTail = `stderr: ${err.slice(-500)}`;
  const outTail = `stdout: ${out.slice(-500)}`;
  if (!errorLine && err && out) return `${errTail}\n${outTail}`;
  const tail = err || !out ? errTail : outTail;
  return `${errorLine ? `${errorLine}\n` : ""}${tail}`;
}

/** Leitura do KV que FALHOU (auth, rede, 5xx, wrangler quebrado). Nunca é o
 *  mesmo que "a chave não existe": quem ia gravar precisa parar (#16428). */
export class KvReadError extends Error {
  constructor(key: string, detail: string, kv = "do poll") {
    super(
      `leitura da chave "${key}" no KV ${kv} falhou (${detail}). Nada foi gravado. ` +
        "Confira a rede e o CLOUDFLARE_API_TOKEN (ou `npx wrangler whoami`) e rode de novo.",
    );
    this.name = "KvReadError";
  }
}

export interface KvGetOutput {
  status: number | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: Error;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;]*m/g;

/**
 * Pura (#16428): valor (`string`), chave ausente (`null`) ou erro (lança).
 *
 * Formato conferido com o wrangler 4.128.0 e 4.172.0 contra um servidor local: com
 * `--remote`, chave que não existe sai com exit 1 e, no stderr,
 * `Failed to fetch .../storage/kv/namespaces/{ns}/values/{key} - 404: Not Found`;
 * 401 e 500 saem com o mesmo exit e a mesma frase, só o status muda.
 * `Value not found` com exit 0 é a mensagem de ausência do modo local.
 */
export function interpretKvGet(key: string, r: KvGetOutput, kv?: string): string | null {
  if (r.error) throw new KvReadError(key, r.error.message, kv);
  const cleaned = stripWranglerNotice(r.stdout ?? "");
  if (r.status === 0) {
    if (cleaned === "Value not found") return null;
    // Exit 0 sem valor não prova ausência.
    if (cleaned.length === 0) throw new KvReadError(key, "wrangler saiu 0 sem devolver valor", kv);
    return cleaned;
  }
  const output = `${r.stderr ?? ""}\n${r.stdout ?? ""}`.replace(ANSI_RE, "");
  const escapedKey = encodeURIComponent(key).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`/storage/kv/namespaces/[^/\\s]+/values/${escapedKey} - 404\\b`).test(output)) return null;
  const errorLine = wranglerErrorLine(output);
  throw new KvReadError(key, `exit ${r.status}${errorLine ? `: ${errorLine}` : ""}`, kv);
}

/** Teto da leitura: um wrangler pendurado não pode travar o chamador. */
export const KV_GET_TIMEOUT_MS = 60_000;

function runKvGet(key: string, namespaceId: string = POLL_KV_NAMESPACE_ID): KvGetOutput {
  if (isTestSuite()) throw new KvReadError(key, testSuiteRefusalMessage("wrangler kv key get"));
  return spawnSync(
    `npx wrangler kv key get "${key}" --namespace-id=${namespaceId} --remote`,
    {
      cwd: WORKER_DIR,
      encoding: "utf8",
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID },
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: KV_GET_TIMEOUT_MS,
    },
  );
}

/** Como `wranglerKvGet`, em outro namespace da conta (#17248). */
export function wranglerKvGetFrom(namespaceId: string): (key: string) => string | null {
  return (key) => interpretKvGet(key, runKvGet(key, namespaceId), `do namespace ${namespaceId}`);
}

/** Valor da chave, `null` se ela não existe; falha de leitura lança `KvReadError`. */
export function wranglerKvGet(key: string, exec: (key: string) => KvGetOutput = runKvGet): string | null {
  return interpretKvGet(key, exec(key));
}

/**
 * Pura (#18111): mensagem da gravação que falhou. `error` do spawnSync vem
 * primeiro: se o wrangler nem rodou, stderr e stdout vêm vazios.
 */
export function wranglerPutFailureMessage(r: KvGetOutput): string {
  const cause = r.error ? `${redactEmails(redactSecrets(r.error.message))}\n` : "";
  return `wrangler kv key put failed (exit ${r.status}):\n${cause}${wranglerFailureDetail(r.stderr, r.stdout)}`;
}

/**
 * Escreve `value` no KV sob `key`. Usa `--path=<tmpfile>` (#1237) pra
 * eliminar shell escape problem com JSON contendo aspas duplas — wrangler
 * lê arquivo como bytes raw, sem interpolação.
 *
 * Funciona com qualquer string: JSON arbitrário, payload binário base64,
 * texto puro. Caller é responsável pelo conteúdo (incluindo serialização
 * JSON.stringify).
 *
 * Cleanup do tmpfile via finally — `mkdtempSync` cria diretório dedicado
 * pra evitar collision em writes paralelos.
 */
/**
 * Pure: constrói o command string do wrangler kv put.
 * Exported pra testes (#1245 follow-up — valida quoting com paths
 * problemáticos: espaços, UTF-8, parênteses).
 */
export function buildKvPutCommand(args: {
  key: string;
  tmpFile: string;
  namespaceId: string;
}): string {
  return `npx wrangler kv key put "${args.key}" --path="${args.tmpFile}" --namespace-id=${args.namespaceId} --remote`;
}

export function wranglerKvPut(key: string, value: string): void {
  // #16506: o wrangler usa o login guardado na máquina; recusar ANTES de criar o processo.
  if (isTestSuite()) throw new Error(testSuiteRefusalMessage(`wrangler kv key put "${key}"`));
  const tmpDir = mkdtempSync(join(tmpdir(), "diaria-kv-put-"));
  const tmpFile = join(tmpDir, "value");
  try {
    writeFileSync(tmpFile, value, "utf8");
    const cmd = buildKvPutCommand({ key, tmpFile, namespaceId: POLL_KV_NAMESPACE_ID });
    const r = spawnSync(cmd, {
      cwd: WORKER_DIR,
      encoding: "utf8",
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID },
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (r.status !== 0) throw new Error(wranglerPutFailureMessage(r));
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup; ENOENT/EBUSY não bloqueia retorno
    }
  }
}

/**
 * Resultado de `readValidEditions` que distingue "key vazia" (ok com
 * editions=[]) de "wrangler falhou" (read_failed=true).
 *
 * Crítico (#1234 review): pre-fix, ambos casos retornavam []. Em falha
 * transitória de wrangler, caller computava target da janela e
 * sobrescrevia KV, destruindo entries manuais que estavam lá.
 */
export interface ReadValidEditionsResult {
  editions: string[];
  read_failed: boolean;
}

/**
 * Lê o set atual `valid_editions` do KV remoto.
 *
 * - `{ editions: [], read_failed: false }` → key não existe (fail-open Worker)
 * - `{ editions: [...], read_failed: false }` → key tem array válido
 * - `{ editions: [], read_failed: true }` → leitura falhou ou o valor não é um
 *   array JSON. Caller deve abortar, não escrever.
 */
export function readValidEditions(
  get: (key: string) => string | null = wranglerKvGet,
): ReadValidEditionsResult {
  try {
    return { editions: parseValidEditions(get("valid_editions")), read_failed: false };
  } catch (e) {
    console.warn(`[poll-kv] ${(e as Error).message}`);
    return { editions: [], read_failed: true };
  }
}

/** Pura (#16428): `null` (chave ausente) → `[]`; valor que não é array JSON lança. */
export function parseValidEditions(raw: string | null): string[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `valid_editions no KV não é um array JSON (começa com ${JSON.stringify(raw.slice(0, 80))}). ` +
        "Nada foi gravado. Confira o valor e regrave a lista com scripts/poll-kv-put.ts.",
    );
  }
  return parsed.filter((x): x is string => typeof x === "string");
}

/**
 * Escreve o set `valid_editions` (ordenado pra estabilidade).
 */
export function writeValidEditions(editions: string[]): void {
  const sorted = [...new Set(editions)].sort();
  wranglerKvPut("valid_editions", JSON.stringify(sorted));
}
