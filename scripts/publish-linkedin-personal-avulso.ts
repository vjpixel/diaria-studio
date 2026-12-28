/**
 * publish-linkedin-personal-avulso.ts (#15748)
 *
 * Post AVULSO (fora da edição) no LinkedIn PESSOAL do editor: texto + 1 imagem
 * opcional, lidos de arquivo. Reaproveita `postToPersonalProfile` de
 * `scripts/lib/linkedin-personal.ts` (o mesmo caminho do 4º post da edição,
 * `publish-linkedin-personal.ts`), sem passar pela intenção armada do Stage 6.
 *
 *   npx tsx scripts/publish-linkedin-personal-avulso.ts \
 *     --text-file post.txt [--image capa.png] [--log data/x.jsonl] [--publish]
 *
 * GUARD de publicação: o DEFAULT É DRY-RUN. Sem `--publish` o script só valida
 * o texto, a imagem e as credenciais locais e imprime o que sairia; nenhuma
 * chamada de rede. `--dry-run` é aceito e explícito, e vence `--publish`.
 *
 * Depois de publicar, grava uma linha em `data/linkedin-personal-avulso.jsonl`
 * (URN, URL, hash do texto, resultado da conferência) e tenta conferir o post.
 *
 * Conferência pós-publicação (#15748): `GET /rest/posts/{urn}` precisa de
 * leitura de posts (produto/escopo `r_member_social`, restrito a parceiros
 * pela LinkedIn). O app pessoal só tem `w_member_social` + `openid profile`, e
 * a LinkedIn responde 403 `ACCESS_DENIED` ("Not enough permissions to access:
 * partnerApiPostsExternal.GET"), medido em 15/12/2026. Por isso o script tenta a
 * leitura e, no 403, declara `unverifiable` com o motivo, em vez de fingir que
 * conferiu. A prova de que o post saiu é o 201 com o `x-restli-id`. Para a
 * conferência funcionar seria preciso um app com acesso de leitura a posts
 * (Community Management API / parceiro), que o app pessoal não tem.
 *
 * Exit codes: 0 ok (publicado ou dry-run válido); 1 uso/entrada inválida;
 * 3 credenciais indisponíveis; 4 falha antes do envio (nada foi criado);
 * 5 estado ambíguo (o post pode ter saído: conferir o perfil ANTES de repetir);
 * 6 repetição recusada (#15812).
 *
 * Anti-repetição (#15812): antes de publicar, o log é lido. Entrada com o mesmo
 * `text_sha256` (e a mesma imagem, quando o log registra `image_sha256`) e
 * `outcome` `published` ou `send_unknown` recusa o envio (exit 6). Só
 * `--repetir` libera, depois de conferir o perfil. `failed_before_send` não conta:
 * nada foi criado. Log ilegível também recusa (fail-closed), salvo `--repetir`.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import {
  LINKEDIN_POSTS_URL,
  defaultLinkedInApiVersion,
  postToPersonalProfile,
  postUrlFromUrn,
  readPersonalCreds,
  restHeaders,
  type FetchFn,
} from "./lib/linkedin-personal.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_LOG_PATH = "data/linkedin-personal-avulso.jsonl";
/** Limite do `commentary` da Posts API da LinkedIn. */
export const MAX_TEXT_CHARS = 3000;
/** Teto conservador do arquivo de imagem (a LinkedIn aceita até ~36 MP; 8 MB cobre capa). */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif"] as const;

export const EXIT = { ok: 0, usage: 1, unavailable: 3, beforeSend: 4, ambiguous: 5, duplicate: 6 } as const;

type Env = Record<string, string | undefined>;

export type VerifyResult =
  | { state: "verified"; status: number }
  | { state: "unverifiable"; status: number; reason: string }
  | { state: "unknown"; reason: string };

/**
 * Tenta reler o post (`GET /rest/posts/{urn}`). Nunca lança. 403 = o token só
 * escreve (sem leitura de posts): `unverifiable`, não falha do post. 404/5xx/rede
 * = `unknown`.
 */
export async function verifyPersonalPost(args: {
  fetchFn: FetchFn;
  accessToken: string;
  apiVersion: string;
  postUrn: string;
}): Promise<VerifyResult> {
  let res: Response;
  try {
    res = await args.fetchFn(`${LINKEDIN_POSTS_URL}/${encodeURIComponent(args.postUrn)}`, {
      method: "GET",
      headers: restHeaders(args.accessToken, args.apiVersion),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    return { state: "unknown", reason: `GET do post: erro de rede: ${(e as Error).message}` };
  }
  if (res.ok) return { state: "verified", status: res.status };
  if (res.status === 401 || res.status === 403) {
    return {
      state: "unverifiable",
      status: res.status,
      reason:
        `HTTP ${res.status}: o token pessoal (w_member_social) não lê posts (partnerApiPostsExternal.GET); ` +
        "conferir abrindo a URL do post. Ler exigiria app com acesso de leitura a posts (Community Management API).",
    };
  }
  return { state: "unknown", reason: `GET do post falhou (HTTP ${res.status})` };
}

export type InputCheck =
  | { ok: true; text: string; image: { path: string; bytes: Uint8Array } | null }
  | { ok: false; reason: string };

/** Lê e valida texto e imagem. Só toca o disco, nunca a rede. */
export function loadInputs(textFile: string, imagePath: string | null): InputCheck {
  if (!existsSync(textFile)) return { ok: false, reason: `--text-file não existe: ${textFile}` };
  const text = readFileSync(textFile, "utf8").replace(/\r\n/g, "\n").trim();
  if (!text) return { ok: false, reason: `--text-file vazio: ${textFile}` };
  if (text.length > MAX_TEXT_CHARS) {
    return { ok: false, reason: `texto com ${text.length} caracteres (máximo ${MAX_TEXT_CHARS} no LinkedIn)` };
  }
  if (!imagePath) return { ok: true, text, image: null };
  if (!existsSync(imagePath)) return { ok: false, reason: `--image não existe: ${imagePath}` };
  const ext = extname(imagePath).toLowerCase();
  if (!(IMAGE_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, reason: `--image com extensão ${ext || "(nenhuma)"}; aceitas: ${IMAGE_EXTENSIONS.join(", ")}` };
  }
  const size = statSync(imagePath).size;
  if (size === 0) return { ok: false, reason: `--image vazia: ${imagePath}` };
  if (size > MAX_IMAGE_BYTES) {
    return { ok: false, reason: `--image com ${size} bytes (máximo ${MAX_IMAGE_BYTES})` };
  }
  return { ok: true, text, image: { path: imagePath, bytes: new Uint8Array(readFileSync(imagePath)) } };
}

export interface AvulsoLogEntry {
  at: string;
  outcome: "published" | "failed_before_send" | "send_unknown";
  post_urn: string | null;
  post_url: string | null;
  text_sha256: string;
  /** SHA-256 dos bytes da imagem; null sem imagem. Ausente em entradas anteriores ao #15812. */
  image_sha256?: string | null;
  text_chars: number;
  image: string | null;
  image_used: boolean;
  verify: VerifyResult | null;
  reason: string | null;
}

export interface AvulsoOptions {
  textFile: string;
  imagePath: string | null;
  /** Default true: só `publish: true` explícito cria post. */
  dryRun: boolean;
  env: Env;
  now: Date;
  fetchFn: FetchFn;
  logPath: string;
  /** #15812: libera repetir texto+imagem já publicados (ou em `send_unknown`). */
  repeat?: boolean;
  /** Injetável nos testes; default lê o JSONL (ausente = vazio, ilegível lança). */
  readLog?: (path: string) => AvulsoLogEntry[];
  /** Injetável nos testes; default grava JSONL (append) criando a pasta. */
  appendLog?: (path: string, entry: AvulsoLogEntry) => void;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

function defaultAppendLog(path: string, entry: AvulsoLogEntry): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(entry) + "\n", "utf8");
}

function defaultReadLog(path: string): AvulsoLogEntry[] {
  if (!existsSync(path)) return [];
  const entries: AvulsoLogEntry[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as AvulsoLogEntry);
    } catch {
      // linha corrompida (ex.: escrita cortada): ignorada, as outras ainda valem.
    }
  }
  return entries;
}

/**
 * Entradas do log que tornam este envio uma repetição (#15812): mesmo texto,
 * resultado `published`/`send_unknown`, e mesma imagem quando a entrada a
 * registra (entrada antiga, sem `image_sha256`, casa só pelo texto: o lado seguro).
 */
export function findDuplicates(
  entries: readonly AvulsoLogEntry[],
  textSha256: string,
  imageSha256: string | null,
): AvulsoLogEntry[] {
  return entries.filter(
    (e) =>
      e.text_sha256 === textSha256 &&
      (e.outcome === "published" || e.outcome === "send_unknown") &&
      (e.image_sha256 === undefined || e.image_sha256 === imageSha256),
  );
}

export async function runAvulso(opts: AvulsoOptions): Promise<number> {
  const out = opts.out ?? ((l: string) => console.log(l));
  const err = opts.err ?? ((l: string) => console.error(l));
  const append = opts.appendLog ?? defaultAppendLog;

  const inputs = loadInputs(opts.textFile, opts.imagePath);
  if (!inputs.ok) {
    err(`#15748: ${inputs.reason}`);
    return EXIT.usage;
  }
  const creds = readPersonalCreds(opts.env, opts.now);
  if (!creds.ok) {
    err(`#15748: LinkedIn pessoal indisponível: ${creds.reason}`);
    return EXIT.unavailable;
  }
  const textHash = createHash("sha256").update(inputs.text).digest("hex");
  const imageHash = inputs.image ? createHash("sha256").update(inputs.image.bytes).digest("hex") : null;

  let duplicates: AvulsoLogEntry[] = [];
  let logError: string | null = null;
  try {
    duplicates = findDuplicates((opts.readLog ?? defaultReadLog)(opts.logPath), textHash, imageHash);
  } catch (e) {
    logError = (e as Error).message;
  }
  if (!opts.repeat && (duplicates.length > 0 || logError)) {
    const reason = logError
      ? `log ilegível (${logError}); não dá para descartar repetição`
      : `texto${imageHash ? " + imagem" : ""} já registrado no log (${duplicates
          .map((d) => `${d.outcome} em ${d.at}${d.post_url ? ` ${d.post_url}` : ""}`)
          .join("; ")})`;
    if (opts.dryRun) {
      out(`[dry-run] ATENÇÃO #15812: --publish seria recusado: ${reason}. Conferir o perfil e, só se for repetir de propósito, usar --repetir.`);
    } else {
      err(`#15812: envio recusado: ${reason}. Conferir o perfil; para repetir de propósito, usar --repetir.`);
      return EXIT.duplicate;
    }
  }

  if (opts.dryRun) {
    out("[dry-run] nada foi publicado. Texto:");
    out(inputs.text);
    out(`[dry-run] ${inputs.text.length} caracteres; imagem: ${inputs.image ? `${inputs.image.path} (${inputs.image.bytes.length} bytes)` : "nenhuma"}; autor: ${creds.creds.personUrn}`);
    out("[dry-run] para publicar de verdade: repetir com --publish");
    return EXIT.ok;
  }

  const apiVersion = (opts.env.LINKEDIN_PERSONAL_API_VERSION ?? "").trim() || defaultLinkedInApiVersion(opts.now);
  const result = await postToPersonalProfile({
    fetchFn: opts.fetchFn,
    creds: creds.creds,
    apiVersion,
    text: inputs.text,
    imageBytes: inputs.image?.bytes ?? null,
  });

  const base = {
    at: opts.now.toISOString(),
    text_sha256: textHash,
    image_sha256: imageHash,
    text_chars: inputs.text.length,
    image: inputs.image?.path ?? null,
  };

  if (!result.ok) {
    const ambiguous = result.phase === "ambiguous";
    append(opts.logPath, {
      ...base,
      outcome: ambiguous ? "send_unknown" : "failed_before_send",
      post_urn: null,
      post_url: null,
      image_used: false,
      verify: null,
      reason: result.reason,
    });
    err(`#15748: post ${ambiguous ? "em estado ambíguo (pode ter saído; conferir o perfil ANTES de repetir)" : "não criado"}: ${result.reason}`);
    return ambiguous ? EXIT.ambiguous : EXIT.beforeSend;
  }

  const url = postUrlFromUrn(result.postUrn);
  const verify = result.postUrn
    ? await verifyPersonalPost({ fetchFn: opts.fetchFn, accessToken: creds.creds.accessToken, apiVersion, postUrn: result.postUrn })
    : ({ state: "unknown", reason: "resposta sem x-restli-id; sem URN para conferir" } as VerifyResult);
  append(opts.logPath, {
    ...base,
    outcome: "published",
    post_urn: result.postUrn,
    post_url: url,
    image_used: result.imageUsed,
    verify,
    reason: null,
  });
  out(`publicado: ${url ?? "(sem URN na resposta)"}`);
  if (verify.state === "verified") out("conferido: post relido pela API.");
  else err(`#15748: post NÃO relido (${verify.state}): ${verify.reason}`);
  return EXIT.ok;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  if (refuseDryRunValue(argv, "linkedin-personal-avulso")) {
    return EXIT.usage;
  }
  loadProjectEnv(ROOT);
  const { flags, values } = parseArgs([...argv]);
  const textFile = values["text-file"];
  if (!textFile) {
    console.error("Uso: npx tsx scripts/publish-linkedin-personal-avulso.ts --text-file X [--image Y] [--log Z] [--dry-run | --publish [--repetir]]");
    return EXIT.usage;
  }
  const dryRun = flags.has("dry-run") || !flags.has("publish");
  return runAvulso({
    textFile: resolve(textFile),
    imagePath: values.image ? resolve(values.image) : null,
    dryRun,
    env: process.env as Env,
    now: new Date(),
    fetchFn: fetch,
    logPath: resolve(ROOT, values.log ?? DEFAULT_LOG_PATH),
    repeat: flags.has("repetir"),
  });
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`[linkedin-personal-avulso] erro: ${(e as Error).message}`);
      process.exitCode = EXIT.usage;
    },
  );
}
