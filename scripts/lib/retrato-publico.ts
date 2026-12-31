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
import { readBytesCapped, safeFetch } from "./safe-fetch.ts";

/** Foto baixada e registro de origem, na pasta do carrossel. */
export const PORTRAIT_PHOTO = "foto-referencia.jpg";
export const PORTRAIT_RECORD = "retrato.json";

export interface PortraitPhoto {
  /** Página do arquivo no Commons. */
  pagina: string;
  arquivo_url: string;
  licenca: string;
  licenca_url: string | null;
  autor: string | null;
  credito: string | null;
  exige_credito: boolean;
}

export type PortraitResult = { ok: true; bytes: Buffer; foto: PortraitPhoto } | { ok: false; motivo: string };

export interface PortraitRecord {
  nome: string;
  /** `foto` = retrato com referência; `descricao` = o gerador recusou a foto; `figura` = pessoa não retratada. */
  resultado: "foto" | "descricao" | "figura";
  motivo?: string;
  foto?: PortraitPhoto;
}

const UA = "carrossel-retrato/1.0";

/** `CC BY-NC`, `CC BY-ND`, GFDL, fair use e licença ausente ficam de fora. */
export function isFreeLicense(shortName: string): boolean {
  return /^(cc0( 1\.0)?|public domain|pd([ -].*)?|cc by(-sa)?( \d(\.\d)?)?( [a-z-]{2,})?)$/i.test(shortName.trim()) && !/[ -](nc|nd)\b/i.test(shortName);
}

const plain = (v: unknown): string | null => {
  const s = typeof v === "string" ? v.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim() : "";
  return s || null;
};

async function get(fetchImpl: typeof fetch | undefined, url: string): Promise<Response> {
  const r = await safeFetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20_000) }, { fetchImpl });
  if (!r.ok) {
    await r.body?.cancel().catch(() => {});
    throw new Error(`${new URL(url).hostname}: HTTP ${r.status}`);
  }
  return r;
}

const api = async <T>(fetchImpl: typeof fetch | undefined, host: string, params: Record<string, string>): Promise<T> =>
  (await get(fetchImpl, `https://${host}/w/api.php?${new URLSearchParams({ format: "json", formatversion: "2", ...params })}`)).json() as Promise<T>;

interface PageReply {
  query?: { pages?: Array<{ missing?: boolean; pageimage?: string; pageprops?: { wikibase_item?: string; disambiguation?: string } }> };
}
interface ClaimsReply {
  claims?: Record<string, Array<{ mainsnak?: { datavalue?: { value?: { id?: string; time?: string } } } }>>;
}
interface ImageReply {
  query?: {
    pages?: Array<{
      missing?: boolean;
      imageinfo?: Array<{ url?: string; thumburl?: string; descriptionurl?: string; mime?: string; extmetadata?: Record<string, { value?: unknown }> }>;
    }>;
  };
}

/** Ser humano e, quando a Wikidata tem o nascimento, com certeza maior de idade. */
async function adultHumanProblem(fetchImpl: typeof fetch | undefined, entity: string, now: Date): Promise<string | null> {
  const claims = async (property: string) =>
    (await api<ClaimsReply>(fetchImpl, "www.wikidata.org", { action: "wbgetclaims", entity, property })).claims?.[property] ?? [];
  if (!(await claims("P31")).some((c) => c.mainsnak?.datavalue?.value?.id === "Q5")) return "o artigo não é de uma pessoa";
  const year = Number(/^\+(\d{4})/.exec((await claims("P569"))[0]?.mainsnak?.datavalue?.value?.time ?? "")?.[1]);
  // Só o ano é comparado: 19 de diferença garante 18 completos.
  if (year && now.getUTCFullYear() - year < 19) return "pode ser menor de idade";
  return null;
}

export async function fetchFreePortrait(nome: string, fetchImpl?: typeof fetch, now: Date = new Date()): Promise<PortraitResult> {
  try {
    let motivo = "sem artigo com foto livre na Wikipedia";
    for (const wiki of ["en", "pt"]) {
      const page = (
        await api<PageReply>(fetchImpl, `${wiki}.wikipedia.org`, { action: "query", redirects: "1", titles: nome, prop: "pageimages|pageprops", piprop: "name", pilicense: "free", ppprop: "wikibase_item|disambiguation" })
      ).query?.pages?.[0];
      const entity = page?.pageprops?.wikibase_item;
      if (!page || page.missing || !page.pageimage || !entity || page.pageprops?.disambiguation !== undefined) continue;
      const problem = await adultHumanProblem(fetchImpl, entity, now);
      if (problem) return { ok: false, motivo: problem };
      const info = (
        await api<ImageReply>(fetchImpl, "commons.wikimedia.org", { action: "query", titles: `File:${page.pageimage}`, prop: "imageinfo", iiprop: "url|mime|extmetadata", iiurlwidth: "1024" })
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
      const raw = await readBytesCapped(await get(fetchImpl, src), 16 * 1024 * 1024);
      if (raw.truncated) throw new Error("foto grande demais");
      return {
        ok: true,
        bytes: await sharp(raw.bytes).rotate().resize({ width: 1024, height: 1536, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer(),
        foto: {
          pagina: image.descriptionurl ?? "",
          arquivo_url: src,
          licenca,
          licenca_url: meta("LicenseUrl"),
          autor: meta("Artist"),
          credito: meta("Credit"),
          exige_credito: meta("AttributionRequired") === "true" || /^cc by/i.test(licenca),
        },
      };
    }
    return { ok: false, motivo };
  } catch (e) {
    return { ok: false, motivo: `a consulta da foto falhou: ${(e as Error).message.slice(0, 200)}` };
  }
}

/** O gerador respondeu sem imagem ou citou política de conteúdo. Cota e ambiente quebrado não entram. */
export function isGeneratorRefusal(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /NO_IMAGE_FILE|NO_IMAGE_IN_RESPONSE|IMAGE_SAFETY|PROHIBITED|safety|content[ _-]?polic|polic(y|ies) violation|moderation|refus/i.test(msg) && !/quota|RESOURCE_EXHAUSTED|HTTP 429/i.test(msg);
}

export function writePortraitRecord(dir: string, record: PortraitRecord): void {
  writeFileSync(join(dir, PORTRAIT_RECORD), JSON.stringify(record, null, 2) + "\n");
}

/** Avisos para o editor, no `status` e na prévia. */
export function portraitWarnings(dir: string): string[] {
  const file = join(dir, PORTRAIT_RECORD);
  if (!existsSync(file)) return [];
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as PortraitRecord;
    if (r.resultado === "figura") return [`${r.nome} NÃO foi retratado (${r.motivo}): saiu uma figura inventada`];
    if (r.resultado === "descricao") return [`retrato de ${r.nome} feito só por descrição (${r.motivo}): pode não parecer`];
    const f = r.foto!;
    const credito = `Foto: ${f.autor ?? "autor não informado"}, ${f.licenca}, via Wikimedia Commons`;
    return [
      `retrato de ${r.nome} a partir de foto de referência (${f.pagina}): confira se é a pessoa certa`,
      ...(f.exige_credito ? [`a licença da foto exige crédito e o post não o inclui sozinho. ${credito}`] : []),
    ];
  } catch (e) {
    return [`registro do retrato ilegível (${(e as Error).message.slice(0, 200)}): conferir a origem da foto à mão`];
  }
}
