/**
 * scripts/lib/diaria/serie-vertical.ts (#15382)
 *
 * Miolo puro da skill `/diaria-serie-vertical`: série de verticais com uma
 * versão de vídeo por rede (hoje "IA em 1 minuto", 1 episódio por dia desde
 * 07/12/2026). A publicação em si é a rota de corte avulso do
 * `publish-shorts.ts --corte` (#11795), com as peças das #15224 (legenda por
 * destino, autora do Instagram), #15310 (vídeo por destino) e #15227 (YouTube e
 * comentário pelo timer do 300). Este módulo só resolve o episódio: acha o
 * tema e os exports por rede na pasta da série e monta o comando do plano.
 *
 * Pasta da série (`publishing.series.{slug}.pasta`, relativa à
 * `diaria-studio-video` da diaria.editor):
 *   - `{projeto_prefix}_{N} {Tema}.xml` e `… - legendas.srt`: o índice N → tema
 *     (a montagem grava os dois por episódio);
 *   - `Editados/{export_prefix}_{Tema}_{Rede}_V{n}.mp4`: um export por rede
 *     (Rede = Youtube | Instagram | Tiktok, maiúsculas variam, e o Premiere às
 *     vezes grava `.mp4.mp4`). Vale o maior `V{n}` de cada rede.
 */

import { CORTE_VIDEO_FOR_FORBIDDEN_DESTINATIONS } from "./short-corte.ts";

/** Redes com export próprio na pasta `Editados/`. */
export const SERIE_REDES = ["youtube", "instagram", "tiktok"] as const;
export type SerieRede = (typeof SERIE_REDES)[number];

/** `publishing.series.{slug}` do `platform.config.json`. */
export interface SeriePreset {
  slug: string;
  nome: string;
  /** Relativa à raiz `diaria-studio-video`. */
  pasta: string;
  export_prefix: string;
  projeto_prefix: string;
  /** HH:MM (BRT) do horário padrão do episódio. */
  horario: string;
  /** Destinos do `publish-shorts.ts` (vão no `--only`). */
  destinos: string[];
  /** Rede cujo export é o `--video` (o vídeo dos destinos sem versão própria). */
  rede_padrao: SerieRede;
  /** Destino → rede do export que ele recebe (`--video-for`). */
  versoes: Record<string, SerieRede>;
  instagram_author: string | null;
  instagram_collab: string[];
  hashtags: string[];
  cta: { texto: string; url: string; valido_ate: string | null } | null;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "");
}

function isRede(v: unknown): v is SerieRede {
  return typeof v === "string" && (SERIE_REDES as readonly string[]).includes(v);
}

/**
 * Pure: lê e valida `publishing.series.{slug}`. Lança com a chave errada no
 * texto; nunca completa campo ausente com default (série mal configurada sai
 * com a versão errada numa rede, o caso do episódio #2 na #15310).
 */
export function parseSeriePreset(config: unknown, slug: string): SeriePreset {
  const series = (config as { publishing?: { series?: Record<string, unknown> } } | null)?.publishing?.series;
  if (!series || typeof series !== "object") throw new Error("platform.config.json sem publishing.series");
  const raw = series[slug];
  if (!raw || typeof raw !== "object") {
    const known = Object.keys(series).filter((k) => !k.endsWith("_note"));
    throw new Error(`série "${slug}" não está em publishing.series (conhecidas: ${known.join(", ") || "nenhuma"})`);
  }
  const r = raw as Record<string, unknown>;
  const where = `publishing.series.${slug}`;
  for (const k of ["nome", "pasta", "export_prefix", "projeto_prefix"] as const) {
    if (typeof r[k] !== "string" || !(r[k] as string).trim()) throw new Error(`${where}.${k} precisa ser texto não vazio`);
  }
  if (typeof r["horario"] !== "string" || !HHMM.test(r["horario"])) throw new Error(`${where}.horario precisa ser HH:MM`);
  if (!isStringArray(r["destinos"]) || r["destinos"].length === 0) throw new Error(`${where}.destinos precisa ser lista não vazia`);
  if (!isRede(r["rede_padrao"])) throw new Error(`${where}.rede_padrao precisa ser uma de ${SERIE_REDES.join(", ")}`);
  const versoesRaw = r["versoes"];
  if (!versoesRaw || typeof versoesRaw !== "object" || Array.isArray(versoesRaw)) throw new Error(`${where}.versoes precisa ser objeto destino → rede`);
  const versoes: Record<string, SerieRede> = {};
  for (const [dest, rede] of Object.entries(versoesRaw as Record<string, unknown>)) {
    if (!isRede(rede)) throw new Error(`${where}.versoes.${dest} precisa ser uma de ${SERIE_REDES.join(", ")}`);
    if (!(r["destinos"] as string[]).includes(dest)) throw new Error(`${where}.versoes.${dest}: destino fora de destinos`);
    versoes[dest] = rede;
  }
  const author = r["instagram_author"];
  if (author !== null && (typeof author !== "string" || !author.trim())) throw new Error(`${where}.instagram_author precisa ser slug ou null`);
  const collab = r["instagram_collab"] ?? [];
  if (!Array.isArray(collab) || !collab.every((x) => typeof x === "string" && x.trim())) throw new Error(`${where}.instagram_collab precisa ser lista de usernames`);
  const hashtags = r["hashtags"] ?? [];
  if (!Array.isArray(hashtags) || !hashtags.every((x) => typeof x === "string" && x.startsWith("#"))) throw new Error(`${where}.hashtags precisa ser lista de #hashtags`);
  let cta: SeriePreset["cta"] = null;
  if (r["cta"] !== undefined && r["cta"] !== null) {
    const c = r["cta"] as Record<string, unknown>;
    if (typeof c["texto"] !== "string" || !c["texto"].trim()) throw new Error(`${where}.cta.texto precisa ser texto`);
    if (typeof c["url"] !== "string" || !/^https:\/\//.test(c["url"])) throw new Error(`${where}.cta.url precisa ser https://`);
    const ate = c["valido_ate"] ?? null;
    if (ate !== null && (typeof ate !== "string" || !ISO_DATE.test(ate))) throw new Error(`${where}.cta.valido_ate precisa ser AAAA-MM-DD ou null`);
    cta = { texto: c["texto"], url: c["url"], valido_ate: ate as string | null };
  }
  return {
    slug,
    nome: r["nome"] as string,
    pasta: r["pasta"] as string,
    export_prefix: r["export_prefix"] as string,
    projeto_prefix: r["projeto_prefix"] as string,
    horario: r["horario"],
    destinos: r["destinos"] as string[],
    rede_padrao: r["rede_padrao"],
    versoes,
    instagram_author: author as string | null,
    instagram_collab: collab as string[],
    hashtags: hashtags as string[],
    cta,
  };
}

/** Pure: minúsculas e sem acento, para casar "Alucinacao" (projeto) com "Alucinação" (export). */
export function normalizeTema(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pure: índice N → tema a partir dos nomes da pasta da série
 * (`{projeto_prefix}_{N} {Tema}.xml`, `… - legendas.srt` e variantes da
 * sequência como `… - link.xml`/`… - link - legendas.srt`: o tema é o trecho
 * antes do 1º " - "). N repetido com temas diferentes vira `null` (episódio
 * ambíguo): só o episódio pedido barra o plano, nunca os outros da pasta.
 */
export function parseEpisodeIndex(names: readonly string[], projetoPrefix: string): Map<number, string | null> {
  const re = new RegExp(`^${escapeRegex(projetoPrefix)}_(\\d+) (.+)\\.(?:xml|srt)$`, "i");
  const out = new Map<number, string | null>();
  for (const name of names) {
    const m = re.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    const tema = m[2]!.split(" - ")[0]!.trim();
    if (!tema) continue;
    if (!out.has(n)) out.set(n, tema);
    else {
      const prev = out.get(n);
      if (prev !== null && normalizeTema(prev!) !== normalizeTema(tema)) out.set(n, null);
    }
  }
  return out;
}

/**
 * Pure: legendas `.srt` do episódio (a da sequência principal primeiro, depois
 * as variantes como `- link`), para a skill ler a fala ao escrever as legendas.
 */
export function episodeSrts(names: readonly string[], projetoPrefix: string, episodio: number): string[] {
  // `0*`: o índice lê "_03" como 3 (Number), as legendas também.
  const re = new RegExp(`^${escapeRegex(projetoPrefix)}_0*${episodio} .+\\.srt$`, "i");
  return names.filter((n) => re.test(n)).sort((a, b) => a.split(" - ").length - b.split(" - ").length || a.localeCompare(b));
}

export interface SerieExport {
  rede: SerieRede;
  file: string;
  version: number;
}

export interface SerieExportPick {
  /** Rede → export escolhido (maior V). */
  picked: Partial<Record<SerieRede, SerieExport>>;
  /** Redes com dois arquivos no mesmo maior V: o editor escolhe. */
  ambiguous: Partial<Record<SerieRede, string[]>>;
}

/**
 * Pure: escolhe, por rede, o export de maior `V{n}` do tema em `Editados/`
 * (`{export_prefix}_{Tema}_{Rede}_V{n}.mp4`, extensão repetida aceita).
 */
export function pickSerieExports(names: readonly string[], exportPrefix: string, tema: string): SerieExportPick {
  const re = new RegExp(`^${escapeRegex(exportPrefix)}_(.+)_(youtube|instagram|tiktok)_V(\\d+)(?:\\.mp4)+$`, "i");
  const want = normalizeTema(tema);
  const byRede = new Map<SerieRede, SerieExport[]>();
  for (const name of names) {
    const m = re.exec(name);
    if (!m || normalizeTema(m[1]!) !== want) continue;
    const rede = m[2]!.toLowerCase() as SerieRede;
    const list = byRede.get(rede) ?? [];
    list.push({ rede, file: name, version: Number(m[3]) });
    byRede.set(rede, list);
  }
  const picked: SerieExportPick["picked"] = {};
  const ambiguous: SerieExportPick["ambiguous"] = {};
  for (const [rede, list] of byRede) {
    const max = Math.max(...list.map((e) => e.version));
    const top = list.filter((e) => e.version === max);
    if (top.length > 1) ambiguous[rede] = top.map((e) => e.file).sort();
    else picked[rede] = top[0]!;
  }
  return { picked, ambiguous };
}

/** Pure: slug do corte do episódio (`ia-em-1-minuto-3`). */
export function episodeCorteSlug(preset: SeriePreset, n: number): string {
  return `${preset.slug}-${n}`;
}

/**
 * Pure: próximo episódio = maior N já AUTORIZADO em `data/cortes/{slug}-{N}`
 * (`corte.json` com `publish_confirmed_at`) + 1. O `corte.json` nasce no
 * dry-run, antes do gate: contar o episódio abortado no gate pularia ele. Sem
 * nenhum, 1.
 */
export function nextEpisodeNumber(registeredCorteSlugs: readonly string[], preset: SeriePreset): number {
  const re = new RegExp(`^${escapeRegex(preset.slug)}-(\\d+)$`);
  let max = 0;
  for (const s of registeredCorteSlugs) {
    const m = re.exec(s);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/** Pure: data e hora de agora em BRT (`AAMMDD`, minutos do dia). */
export function brtNow(now: Date): { aammdd: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "2-digit",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return { aammdd: `${get("year")}${get("month")}${get("day")}`, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

function addDaysAammdd(aammdd: string, days: number): string {
  const d = new Date(Date.UTC(2000 + Number(aammdd.slice(0, 2)), Number(aammdd.slice(2, 4)) - 1, Number(aammdd.slice(4, 6)) + days));
  return `${String(d.getUTCFullYear() % 100).padStart(2, "0")}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** Folga mínima entre o plano e o horário: abaixo disso o episódio vai para o dia seguinte. */
export const SERIE_MIN_LEAD_MINUTES = 90;

/**
 * Pure: data padrão do episódio (1 por dia): hoje em BRT se ainda faltam
 * `SERIE_MIN_LEAD_MINUTES` para o horário (a sessão escreve, passa pelo gate e
 * só então publica); senão amanhã. Nunca no dia do episódio anterior ou antes. A skill imprime o
 * banner com a data assumida e nunca para para confirmar (#5321).
 */
export function defaultEpisodeDate(now: Date, hhmm: string, previousEpisodeDate: string | null = null): string {
  const { aammdd, minutes } = brtNow(now);
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  const byClock = minutes + SERIE_MIN_LEAD_MINUTES <= h * 60 + m ? aammdd : addDaysAammdd(aammdd, 1);
  // 1 por dia: nunca no mesmo dia (ou antes) do episódio anterior já agendado.
  if (previousEpisodeDate && /^\d{6}$/.test(previousEpisodeDate) && byClock <= previousEpisodeDate) return addDaysAammdd(previousEpisodeDate, 1);
  return byClock;
}

/** Pure: o CTA do preset ainda vale na data do episódio? `null` sem CTA. */
export function ctaExpired(preset: SeriePreset, aammdd: string): boolean | null {
  if (!preset.cta) return null;
  if (!preset.cta.valido_ate) return false;
  const iso = `20${aammdd.slice(0, 2)}-${aammdd.slice(2, 4)}-${aammdd.slice(4, 6)}`;
  return iso > preset.cta.valido_ate;
}

export interface SerieEpisodePlan {
  slug: string;
  episodio: number;
  tema: string;
  date: string;
  at: string;
  /** Caminho absoluto (com `/`) do export de cada rede, na pasta da série. */
  exports: Partial<Record<SerieRede, string>>;
  /**
   * Cópia de cada export para a pasta do corte (`{slug}--{rede}.mp4`): o timer
   * do 300 lê `data/cortes/`, que sincroniza, e não tem a pasta de vídeo (#15322).
   */
  copies: { rede: SerieRede; from: string; to: string }[];
  /** Destino → caminho do vídeo próprio (`--video-for`), já na pasta do corte. */
  videoFor: Record<string, string>;
  /** O `--video`: cópia do export da rede padrão, na pasta do corte. */
  video: string | null;
  /** Redes sem export (ou ambíguas): o plano não sai sem decisão do editor. */
  missing: SerieRede[];
  ambiguous: Partial<Record<SerieRede, string[]>>;
  /** Destinos que, por falta da versão própria, cairiam no vídeo da rede padrão (`--aceitar-faltantes`). */
  fallbackToDefault: string[];
  /** Legendas do episódio (principal primeiro), caminhos absolutos. */
  srts: string[];
  captionsFile: string;
  youtubeCommentFile: string;
  /** argv do plano (dry-run), com `{TITULO}` e `{GANCHO}` para a skill preencher. */
  command: string[];
}

/** Pure: junta caminho com `/` (o publish-shorts aceita `/` no Windows). */
function joinPath(...parts: string[]): string {
  return parts.map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, "") : p.replace(/^[\\/]+|[\\/]+$/g, ""))).join("/").replace(/\\/g, "/");
}

/**
 * Pure: monta o plano do episódio. `serieDir` é a pasta da série (absoluta);
 * `names` e `editadosNames`, as listagens da pasta e de `Editados/`.
 * Com `acceptMissing`, destino sem versão própria recebe o vídeo da rede
 * padrão (fica listado em `fallbackToDefault`); a rede padrão ausente nunca
 * tem fallback.
 */
export function planSerieEpisode(input: {
  preset: SeriePreset;
  episodio: number;
  serieDir: string;
  names: readonly string[];
  editadosNames: readonly string[];
  date: string;
  at: string;
  corteDir: string;
  acceptMissing?: boolean;
}): SerieEpisodePlan {
  const { preset, episodio, serieDir, date, at } = input;
  const index = parseEpisodeIndex(input.names, preset.projeto_prefix);
  const tema = index.get(episodio);
  if (tema === null) throw new Error(`episódio ${episodio} com dois temas diferentes na pasta da série: renomeie o .xml/.srt errado`);
  if (!tema) {
    const known = [...index.keys()].sort((a, b) => a - b);
    throw new Error(`episódio ${episodio} sem .xml/.srt "${preset.projeto_prefix}_${episodio} {Tema}" na pasta da série (episódios na pasta: ${known.join(", ") || "nenhum"})`);
  }
  const { picked, ambiguous } = pickSerieExports(input.editadosNames, preset.export_prefix, tema);
  const exports: Partial<Record<SerieRede, string>> = {};
  for (const rede of SERIE_REDES) {
    const e = picked[rede];
    if (e) exports[rede] = joinPath(serieDir, "Editados", e.file);
  }
  const needed = new Set<SerieRede>([preset.rede_padrao, ...Object.values(preset.versoes)]);
  const missing = [...needed].filter((r) => !exports[r]).sort();
  const slugForCopy = episodeCorteSlug(preset, episodio);
  const copies = [...needed]
    .filter((r) => exports[r])
    .sort()
    .map((rede) => ({ rede, from: exports[rede]!, to: joinPath(input.corteDir, `${slugForCopy}--${rede}.mp4`) }));
  const copyOf = (rede: SerieRede) => copies.find((c) => c.rede === rede)?.to ?? null;
  const video = copyOf(preset.rede_padrao);
  const videoFor: Record<string, string> = {};
  const fallbackToDefault: string[] = [];
  for (const [dest, rede] of Object.entries(preset.versoes)) {
    const file = copyOf(rede);
    if (file) {
      if (rede !== preset.rede_padrao) videoFor[dest] = file;
    } else if (input.acceptMissing) fallbackToDefault.push(dest);
  }
  const slug = episodeCorteSlug(preset, episodio);
  const captionsFile = joinPath(input.corteDir, "serie-captions.json");
  const youtubeCommentFile = joinPath(input.corteDir, "serie-youtube-comment.txt");
  const command = [
    "npx", "tsx", "scripts/publish-shorts.ts",
    "--corte", slug,
    "--date", date,
    "--at", at,
    "--title", "{TITULO}",
    "--hook", "{GANCHO}",
    "--video", video ?? "{VIDEO_AUSENTE}",
  ];
  // Sempre o mapa inteiro: destino sem versão própria vai como `default`, que
  // apaga a entrada antiga do corte.json (mergeCorteVideos preserva o que a
  // flag não cita; sem isso, um fallback aceito publicaria a cópia rejeitada).
  const vf = preset.destinos
    .filter((d) => !CORTE_VIDEO_FOR_FORBIDDEN_DESTINATIONS.includes(d))
    .map((d) => [d, videoFor[d] ?? "default"] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  command.push("--video-for", vf.map(([d, f]) => `${d}=${f}`).join(","));
  command.push("--captions-file", captionsFile);
  command.push("--instagram-author", preset.instagram_author ?? "null");
  command.push("--instagram-collab", preset.instagram_collab.length ? preset.instagram_collab.join(",") : "none");
  if (preset.destinos.includes("youtube_shorts")) command.push("--youtube-comment-file", youtubeCommentFile);
  command.push("--only", preset.destinos.join(","));
  return {
    slug,
    episodio,
    tema,
    date,
    at,
    exports,
    copies,
    videoFor,
    video,
    missing: input.acceptMissing ? missing.filter((r) => r === preset.rede_padrao) : missing,
    ambiguous,
    fallbackToDefault,
    srts: episodeSrts(input.names, preset.projeto_prefix, episodio).map((n) => joinPath(serieDir, n)),
    captionsFile,
    youtubeCommentFile,
    command,
  };
}

/**
 * Pure: destinos do preset sem legenda própria no `captionsFile`. Destino sem
 * chave cai na legenda montada com título + gancho, sem CTA e sem erro
 * (`applyCorteCaptions`): a skill para antes do plano.
 */
export function captionsMissing(preset: SeriePreset, captions: unknown): string[] {
  const obj = captions && typeof captions === "object" && !Array.isArray(captions) ? (captions as Record<string, unknown>) : {};
  return preset.destinos.filter((d) => typeof obj[d] !== "string" || !(obj[d] as string).trim());
}

/** Pure: argv → linha de shell com aspas duplas onde precisa (espaço, vírgula com espaço, chaves). */
export function shellJoin(argv: readonly string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, "\\$1")}"`)).join(" ");
}
