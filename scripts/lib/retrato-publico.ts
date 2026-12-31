/**
 * retrato-publico.ts (#18009) — foto de referência de licença livre para retratar, no
 * carrossel pintado, a figura pública que protagoniza a notícia.
 *
 * Só API oficial (Wikipedia, Wikidata, Wikimedia Commons), nunca scraping. A foto vale
 * quando o artigo é de um ser humano adulto e o arquivo mora no Commons com licença em
 * domínio público, CC0, CC BY ou CC BY-SA. Qualquer outro caso = sem foto (decisão do
 * editor na #18009: sem foto livre, a cena não retrata a pessoa).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { redactDenialSecrets } from "./redact-secrets.ts";
import { readBytesCapped, safeFetch } from "./safe-fetch.ts";

/** Foto baixada e registro de origem, na pasta do carrossel. */
export const PORTRAIT_PHOTO = "foto-referencia.jpg";
export const PORTRAIT_RECORD = "retrato.json";

/** Origem da foto: registro interno. O post não leva crédito (decisão do editor de 31/12 na #18009). */
export interface PortraitPhoto {
  /** Página do arquivo no Commons. */
  pagina: string;
  arquivo_url: string;
  licenca: string;
  licenca_url: string | null;
  autor: string | null;
}

/** Artigo de onde a foto saiu, para o editor conferir a identidade. */
export interface PortraitArticle {
  titulo: string;
  descricao: string | null;
  url: string;
}

export type PortraitResult = { ok: true; bytes: Buffer; foto: PortraitPhoto; artigo: PortraitArticle } | { ok: false; motivo: string };

export interface PortraitRecord {
  nome: string;
  /** `foto` = retrato com referência; `figura` = pessoa não retratada. */
  resultado: "foto" | "figura";
  motivo?: string;
  foto?: PortraitPhoto;
  artigo?: PortraitArticle;
}

/** Enviado à Wikimedia, que pede um contato público (autorizado pelo editor). */
export const WIKIMEDIA_USER_AGENT = "carrossel-retrato/1.0 (https://diar.ia.br)";
/** Esperas entre as tentativas em 429, 5xx e erro de rede. */
const RETRY_WAITS_MS = [1000, 3000];
/** `Retry-After` maior que isto: desiste já, sem tentar antes da hora pedida. */
const MAX_RETRY_AFTER_S = 30;

/** `CC BY-NC`, `CC BY-ND`, GFDL, fair use e licença ausente ficam de fora. */
export function isFreeLicense(shortName: string): boolean {
  return /^(cc0( 1\.0)?|public domain|pd([ -].*)?|cc by(-sa)?( \d(\.\d)?)?( [a-z-]{2,})?)$/i.test(shortName.trim()) && !/[ -](nc|nd)\b/i.test(shortName);
}

const plain = (v: unknown): string | null => {
  const s = typeof v === "string" ? v.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim() : "";
  return s || null;
};

type Sleep = (ms: number) => Promise<unknown>;
interface Http {
  fetchImpl?: typeof fetch;
  sleep: Sleep;
}

async function get({ fetchImpl, sleep }: Http, url: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let r: Response | undefined;
    let error: unknown;
    try {
      r = await safeFetch(url, { headers: { "User-Agent": WIKIMEDIA_USER_AGENT }, signal: AbortSignal.timeout(20_000) }, { fetchImpl });
    } catch (e) {
      error = e;
    }
    if (r?.ok) return r;
    if (r) {
      await r.body?.cancel().catch(() => {});
      error = new Error(`${new URL(url).hostname}: HTTP ${r.status}`);
    }
    const header = r?.headers.get("retry-after") ?? "";
    const after = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
    const transient = !r || r.status === 429 || r.status >= 500;
    if (!transient || attempt >= RETRY_WAITS_MS.length || after > MAX_RETRY_AFTER_S) throw error;
    await sleep(after > 0 ? after * 1000 : RETRY_WAITS_MS[attempt]);
  }
}

async function api<T>(http: Http, host: string, params: Record<string, string>): Promise<T> {
  const body = (await (await get(http, `https://${host}/w/api.php?${new URLSearchParams({ format: "json", formatversion: "2", ...params })}`)).json()) as T & { error?: { code?: string } };
  // A API recusa com HTTP 200 (`ratelimited`, `maxlag`): não é "sem foto".
  if (body.error) throw new Error(`${host}: ${body.error.code ?? "erro da API"}`);
  return body;
}

interface PageReply {
  query?: {
    pages?: Array<{ title?: string; description?: string; extract?: string; missing?: boolean; pageimage?: string; pageprops?: { wikibase_item?: string; disambiguation?: string } }>;
  };
}
interface Claim {
  rank?: string;
  mainsnak?: { datavalue?: { value?: { id?: string; time?: string } } };
}
interface ImageReply {
  query?: {
    pages?: Array<{
      missing?: boolean;
      imageinfo?: Array<{ url?: string; thumburl?: string; descriptionurl?: string; mime?: string; extmetadata?: Record<string, { value?: unknown }> }>;
    }>;
  };
}

/** Ser humano com data de nascimento na Wikidata e com certeza maior de idade. */
async function adultHumanProblem(http: Http, entity: string, now: Date): Promise<string | null> {
  const claims = async (property: string) => {
    const all = (await api<{ claims?: Record<string, Claim[]> }>(http, "www.wikidata.org", { action: "wbgetclaims", entity, property })).claims?.[property] ?? [];
    const valid = all.filter((c) => c.rank !== "deprecated");
    const preferred = valid.filter((c) => c.rank === "preferred");
    return preferred.length ? preferred : valid;
  };
  if (!(await claims("P31")).some((c) => c.mainsnak?.datavalue?.value?.id === "Q5")) return "o artigo não é de uma pessoa";
  const years = (await claims("P569")).map((c) => Number(/^\+(\d{4})/.exec(c.mainsnak?.datavalue?.value?.time ?? "")?.[1])).filter(Boolean);
  if (!years.length) return "sem data de nascimento na Wikidata: não dá para saber se é adulto";
  // Só o ano é comparado: 19 de diferença garante 18 completos. Datas em disputa: vale a mais recente.
  if (now.getUTCFullYear() - Math.max(...years) < 19) return "pode ser menor de idade";
  return null;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** O artigo cita alguma das organizações da notícia? Sem isso, pode ser um homônimo. */
function citesAny(text: string, organizacao: string): boolean {
  const hay = fold(text);
  return organizacao
    .split(/[;,/]/)
    .map((t) => fold(t.trim()))
    .filter((t) => t.length >= 3)
    .some((t) => new RegExp(`(?<![\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(hay));
}

/**
 * `ok: false` é resposta definitiva (não há foto que sirva). Falha da consulta LANÇA, para a
 * retomada tentar de novo em vez de trocar a pessoa por uma figura anônima.
 */
export async function fetchFreePortrait(
  nome: string,
  organizacao: string,
  fetchImpl?: typeof fetch,
  now: Date = new Date(),
  sleep: Sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)),
): Promise<PortraitResult> {
  const http: Http = { fetchImpl, sleep };
  try {
    let motivo = "sem artigo com foto livre na Wikipedia";
    for (const wiki of ["en", "pt"]) {
      const page = (
        await api<PageReply>(http, `${wiki}.wikipedia.org`, { action: "query", redirects: "1", titles: nome, prop: "pageimages|pageprops|extracts|description", piprop: "name", pilicense: "free", ppprop: "wikibase_item|disambiguation", exintro: "1", explaintext: "1" })
      ).query?.pages?.[0];
      const entity = page?.pageprops?.wikibase_item;
      if (!page || page.missing || !page.pageimage || !entity || page.pageprops?.disambiguation !== undefined) continue;
      const titulo = page.title ?? nome;
      const artigo: PortraitArticle = { titulo, descricao: page.description ?? null, url: `https://${wiki}.wikipedia.org/wiki/${encodeURIComponent(titulo.replace(/ /g, "_"))}` };
      if (!citesAny(`${page.description ?? ""} ${page.extract ?? ""}`, organizacao)) {
        motivo = `o artigo «${titulo}» (${artigo.descricao ?? "sem descrição"}) não cita ${organizacao}: pode ser um homônimo`;
        continue;
      }
      const problem = await adultHumanProblem(http, entity, now);
      if (problem) return { ok: false, motivo: problem };
      const info = (
        await api<ImageReply>(http, "commons.wikimedia.org", { action: "query", titles: `File:${page.pageimage}`, prop: "imageinfo", iiprop: "url|mime|extmetadata", iiurlwidth: "1024" })
      ).query?.pages?.[0];
      const image = info?.imageinfo?.[0];
      // Arquivo fora do Commons (só local numa Wikipedia) volta como `missing`.
      if (!image || info?.missing) {
        motivo = "a foto do artigo não está no Wikimedia Commons";
        continue;
      }
      const meta = (k: string) => plain(image.extmetadata?.[k]?.value);
      const licenca = meta("LicenseShortName") ?? "";
      if (!isFreeLicense(licenca)) {
        motivo = `licença da foto não aceita: ${licenca || "não informada"}`;
        continue;
      }
      const src = image.thumburl ?? image.url;
      if (!src || !/^https:\/\/[a-z]+\.wikimedia\.org\//.test(src) || !/^image\/(jpeg|png|webp)$/.test(image.mime ?? "")) {
        motivo = "arquivo da foto em formato ou endereço inesperado";
        continue;
      }
      const raw = await readBytesCapped(await get(http, src), 16 * 1024 * 1024);
      if (raw.truncated) return { ok: false, motivo: "foto grande demais" };
      return {
        ok: true,
        bytes: await sharp(raw.bytes).rotate().resize({ width: 1024, height: 1536, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer(),
        artigo,
        foto: { pagina: image.descriptionurl ?? "", arquivo_url: src, licenca, licenca_url: meta("LicenseUrl"), autor: meta("Artist") },
      };
    }
    return { ok: false, motivo };
  } catch (e) {
    throw new Error(`a consulta da foto de ${nome} falhou: ${(e as Error).message.slice(0, 200)}`, { cause: e });
  }
}

export type PortraitRefusal = "recusa" | "sem_imagem";

type CauseKind = PortraitRefusal | "nao_rodou" | "falha";

function causeKind(e: unknown): CauseKind {
  const msg = e instanceof Error ? e.message : String(e);
  // Cota esgotada: o gerador nem avaliou o pedido.
  if (/ANTIGRAVITY_QUOTA|RESOURCE_EXHAUSTED|HTTP 429|usage limit|quota (will reset|resets|exceeded)|cota=429/i.test(msg)) return "nao_rodou";
  if (/TIMEOUT|ETIMEDOUT|ECONN\w*|ENOTFOUND|EAI_AGAIN|connection (refused|reset|closed)|fetch failed|socket hang up|HTTP 5\d\d|capacidade=503|_KILLED|SPAWN_FAILED/i.test(msg)) return "falha";
  if (/IMAGE_SAFETY|PROHIBITED|"(finishReason|blockReason)":\s*"SAFETY|content[ _-]?polic|polic(y|ies) violation|safety (system|polic|filter|guidelines)|moderation[ _](blocked|system|policy)|\brefused to (generate|create|produce|make|draw|paint|depict)\b/i.test(msg)) return "recusa";
  return /NO_IMAGE_FILE|NO_IMAGE_IN_RESPONSE/.test(msg) ? "sem_imagem" : "falha";
}

const causesOf = (e: unknown): Array<{ generator?: string; error: unknown }> =>
  (e as { generatorErrors?: Array<{ generator: string; error: unknown }> } | null)?.generatorErrors ?? [{ error: e }];

/** Alguma linha da saída de um passo que falhou é recusa de gerador? */
export const refusedInOutput = (out: string): boolean => out.split("\n").some((l) => causeKind(l) === "recusa");

/** Trecho do erro de cada gerador, para quem aprova distinguir recusa de pane. Segredo mascarado antes do corte. */
export function refusalDetail(e: unknown): string {
  return causesOf(e)
    .map(({ generator, error }) => {
      // `detail`: a fala do gerador que ficou fora da mensagem (NO_IMAGE_FILE do Codex).
      const extra = (error as { detail?: string } | null)?.detail;
      const full = redactDenialSecrets(`${error instanceof Error ? error.message : String(error)}${extra ? ` | ${extra}` : ""}`).replace(/\s+/g, " ").trim();
      const short = full.length > 240 ? `${full.slice(0, 80)} … ${full.slice(-150)}` : full;
      return generator ? `${generator}: ${short}` : short;
    })
    .join("; ");
}

/**
 * O gerador se negou a retratar (`recusa`) ou terminou sem imagem? Cada gerador da cadeia é
 * classificado em separado; `null` = há falha técnica, ou nenhum chegou a rodar.
 */
export function portraitRefusal(e: unknown): PortraitRefusal | null {
  const ran = causesOf(e).map((c) => causeKind(c.error)).filter((k) => k !== "nao_rodou");
  if (!ran.length || ran.includes("falha")) return null;
  return ran.every((k) => k === "recusa") ? "recusa" : "sem_imagem";
}

export function writePortraitRecord(dir: string, record: PortraitRecord): void {
  writeFileSync(join(dir, PORTRAIT_RECORD), JSON.stringify(record, null, 2) + "\n");
}

/** A folha de personagens saiu (ou ia sair) de uma foto de referência? */
export function portraitFromPhoto(dir: string): boolean {
  try {
    return (JSON.parse(readFileSync(join(dir, PORTRAIT_RECORD), "utf8")) as PortraitRecord).resultado === "foto";
  } catch {
    return false; // sem registro; o ilegível já vira aviso em `portraitWarnings`
  }
}

/** Avisos para o editor, no `status` e na prévia: conferir a identidade. */
export function portraitWarnings(dir: string): string[] {
  const file = join(dir, PORTRAIT_RECORD);
  if (!existsSync(file)) return [];
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as PortraitRecord;
    if (r.resultado === "figura") return [`${r.nome} NÃO foi retratado (${r.motivo}): saiu uma figura anônima`];
    const artigo = r.artigo ? `, artigo «${r.artigo.titulo}» (${r.artigo.descricao ?? "sem descrição"}) ${r.artigo.url}` : "";
    return [`retrato de ${r.nome} a partir de foto de referência (${r.foto!.pagina})${artigo}: confira se é a pessoa certa`];
  } catch (e) {
    return [`registro do retrato ilegível (${(e as Error).message.slice(0, 200)}): conferir a origem da foto à mão`];
  }
}
