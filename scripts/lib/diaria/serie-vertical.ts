/**
 * scripts/lib/diaria/serie-vertical.ts (#15382, #15393)
 *
 * Miolo puro da skill `/diaria-serie-vertical`: verticais com uma versão de
 * vídeo por rede (`{Nome}_{Rede}_V{n}.mp4`, Rede = Youtube | Instagram |
 * Tiktok). A publicação em si é a rota de corte avulso do
 * `publish-shorts.ts --corte` (#11795), com as peças das #15224 (legenda por
 * destino, autora do Instagram), #15310 (vídeo por destino) e #15227 (YouTube e
 * comentário pelo timer do 300).
 *
 * Duas camadas (#15393):
 *   - o TRIO de versões por rede (`planVerticalTrio`): acha o maior V de cada
 *     rede numa pasta, copia para a pasta do corte e monta o comando. Serve ao
 *     vertical AVULSO, de série nenhuma (`planVerticalAvulso`), com os defaults
 *     de `publishing.vertical_por_rede`;
 *   - a SÉRIE (`publishing.series.{slug}`, `planSerieEpisode`), por cima: índice
 *     N → tema pelos `{projeto_prefix}_{N} {Tema}.xml`/`… - legendas.srt` da
 *     pasta, slug numerado e CTA. Herda de `vertical_por_rede` o que não
 *     sobrescreve. Os exports ficam em `{pasta}/{editados_dir}` (default
 *     `Editados`; `""` = a própria pasta) e se chamam
 *     `{export_prefix}_{Rótulo}_{Rede}_V{n}.mp4` (prefixo vazio = sem prefixo).
 *     Rótulo = o tema, ou `episodios.{N}.export` quando o export tem outro nome
 *     ("Quiz 1" × "Quiz de nivel"). O Premiere às vezes grava `.mp4.mp4`, e
 *     `_Instagram_1` (sem `V`) vale como V1, com aviso; `_Instagram.mp4` (sem
 *     versão nenhuma) também, com aviso (#15554).
 */

import { MAX_FIRE_LATENESS_MS } from "../linkedin-personal.ts";
import { CORTE_VIDEO_FOR_FORBIDDEN_DESTINATIONS } from "./short-corte.ts";

/** Redes com export próprio. */
export const SERIE_REDES = ["youtube", "instagram", "tiktok"] as const;
export type SerieRede = (typeof SERIE_REDES)[number];

export interface SerieCta {
  texto: string;
  url: string;
  valido_ate: string | null;
  /**
   * Palavra do "Comente X" da legenda do Instagram. Só preencher com automação de
   * DM ativa (sem nenhuma desde a #17594; o ManyChat da #15347 pode voltar).
   * `null` = a legenda manda para o link da bio.
   */
  palavra_instagram: string | null;
}

/** O que publica um vertical, com ou sem série (`publishing.vertical_por_rede` + sobrescritas da série). */
export interface VerticalPublishCfg {
  /** HH:MM (BRT) do horário padrão (= `horarios[0]`). */
  horario: string;
  /**
   * #15649: grade do dia, HH:MM (BRT) em ordem crescente. Um vertical por
   * horário da grade (não mais um por dia). Sem `horarios` no config, é
   * `[horario]` (o comportamento de antes, 1 por dia).
   */
  horarios: string[];
  /** Destinos do `publish-shorts.ts` (vão no `--only`). */
  destinos: string[];
  /** Rede cujo export é o `--video` (o vídeo dos destinos sem versão própria). */
  rede_padrao: SerieRede;
  /** Destino → rede do export que ele recebe (`--video-for`). */
  versoes: Record<string, SerieRede>;
  instagram_author: string | null;
  instagram_collab: string[];
  hashtags: string[];
  cta: SerieCta | null;
}

export interface SerieEpisodeCfg {
  /** Rótulo do export quando difere do tema do projeto. */
  export: string | null;
  /** CTA do episódio (sobrescreve o da série; `null` = sem CTA). `undefined` = o da série. */
  cta?: SerieCta | null;
  /** #18118: tema do episódio para o e-mail curto e o box da diária (`serieAgenda`). */
  tema?: string;
  /** #18118: AAAA-MM-DD prometido ao leitor; é a data padrão do plano e da fila. */
  data?: string;
}

/** `publishing.series.{slug}` do `platform.config.json`, já com os defaults herdados. */
export interface SeriePreset extends VerticalPublishCfg {
  slug: string;
  nome: string;
  /** Relativa à raiz `diaria-studio-video`. */
  pasta: string;
  /** Subpasta dos exports (`""` = a própria pasta). */
  editados_dir: string;
  /** `""` = export sem prefixo. */
  export_prefix: string;
  projeto_prefix: string;
  episodios: Record<number, SerieEpisodeCfg>;
  /** De onde veio o `cta` da série: dela mesma ou de `vertical_por_rede`. */
  cta_origem: "serie" | "padrao";
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const PUBLISH_KEYS = ["horario", "horarios", "destinos", "rede_padrao", "versoes", "instagram_author", "instagram_collab", "hashtags", "cta"] as const;
type PublishKey = (typeof PUBLISH_KEYS)[number];

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "");
}

function isRede(v: unknown): v is SerieRede {
  return typeof v === "string" && (SERIE_REDES as readonly string[]).includes(v);
}

function parseCta(raw: unknown, where: string): SerieCta | null {
  if (raw === undefined || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c["texto"] !== "string" || !c["texto"].trim()) throw new Error(`${where}.texto precisa ser texto`);
  if (typeof c["url"] !== "string" || !/^https:\/\//.test(c["url"])) throw new Error(`${where}.url precisa ser https://`);
  const ate = c["valido_ate"] ?? null;
  if (ate !== null && (typeof ate !== "string" || !ISO_DATE.test(ate))) throw new Error(`${where}.valido_ate precisa ser AAAA-MM-DD ou null`);
  const palavra = c["palavra_instagram"] ?? null;
  if (palavra !== null && (typeof palavra !== "string" || !/^[A-ZÀ-Ú0-9]+$/.test(palavra))) throw new Error(`${where}.palavra_instagram precisa ser uma palavra em maiúsculas ou null`);
  return { texto: c["texto"], url: c["url"], valido_ate: ate as string | null, palavra_instagram: palavra as string | null };
}

/**
 * Pure: valida os campos de publicação (já mesclados). Lança com a chave errada
 * no texto. `where` pode ser a origem de cada chave (#15408): o campo que a
 * série herdou de `vertical_por_rede` é citado lá, onde o editor o corrige.
 */
function parsePublishCfg(r: Record<string, unknown>, whereOf: string | ((key: PublishKey) => string)): VerticalPublishCfg {
  const w = (k: PublishKey) => (typeof whereOf === "string" ? whereOf : whereOf(k));
  let horarios: string[];
  if (r["horarios"] !== undefined) {
    // #15649: grade com mais de um horário por dia. `horario` junto seria ambíguo.
    if (r["horario"] !== undefined) throw new Error(`${w("horarios")}: use horarios OU horario, não os dois`);
    const hs = r["horarios"];
    if (!Array.isArray(hs) || hs.length === 0 || !hs.every((h) => typeof h === "string" && HHMM.test(h))) throw new Error(`${w("horarios")}.horarios precisa ser lista não vazia de HH:MM`);
    for (let i = 1; i < hs.length; i++) if (!((hs[i] as string) > (hs[i - 1] as string))) throw new Error(`${w("horarios")}.horarios precisa estar em ordem crescente, sem repetir`);
    horarios = hs as string[];
  } else {
    if (typeof r["horario"] !== "string" || !HHMM.test(r["horario"])) throw new Error(`${w("horario")}.horario precisa ser HH:MM`);
    horarios = [r["horario"]];
  }
  if (!isStringArray(r["destinos"]) || r["destinos"].length === 0) throw new Error(`${w("destinos")}.destinos precisa ser lista não vazia`);
  if (!isRede(r["rede_padrao"])) throw new Error(`${w("rede_padrao")}.rede_padrao precisa ser uma de ${SERIE_REDES.join(", ")}`);
  const versoesRaw = r["versoes"];
  if (!versoesRaw || typeof versoesRaw !== "object" || Array.isArray(versoesRaw)) throw new Error(`${w("versoes")}.versoes precisa ser objeto destino → rede`);
  const versoes: Record<string, SerieRede> = {};
  for (const [dest, rede] of Object.entries(versoesRaw as Record<string, unknown>)) {
    if (!isRede(rede)) throw new Error(`${w("versoes")}.versoes.${dest} precisa ser uma de ${SERIE_REDES.join(", ")}`);
    if (!(r["destinos"] as string[]).includes(dest)) throw new Error(`${w("versoes")}.versoes.${dest}: destino fora de destinos`);
    if (CORTE_VIDEO_FOR_FORBIDDEN_DESTINATIONS.includes(dest)) throw new Error(`${w("versoes")}.versoes.${dest}: destino sem vídeo próprio na rota de corte`);
    versoes[dest] = rede;
  }
  const author = r["instagram_author"];
  if (author !== null && (typeof author !== "string" || !author.trim())) throw new Error(`${w("instagram_author")}.instagram_author precisa ser slug ou null`);
  // Sem default implícito: lista vazia explícita = nenhum (#15393, herança não esconde remoção).
  if (r["instagram_collab"] === undefined) throw new Error(`${w("instagram_collab")}.instagram_collab ausente ([] = nenhum)`);
  if (r["hashtags"] === undefined) throw new Error(`${w("hashtags")}.hashtags ausente ([] = nenhuma)`);
  const collab = r["instagram_collab"];
  if (!Array.isArray(collab) || !collab.every((x) => typeof x === "string" && x.trim())) throw new Error(`${w("instagram_collab")}.instagram_collab precisa ser lista de usernames`);
  const hashtags = r["hashtags"];
  if (!Array.isArray(hashtags) || !hashtags.every((x) => typeof x === "string" && x.startsWith("#"))) throw new Error(`${w("hashtags")}.hashtags precisa ser lista de #hashtags`);
  return {
    horario: horarios[0]!,
    horarios,
    destinos: r["destinos"] as string[],
    rede_padrao: r["rede_padrao"],
    versoes,
    instagram_author: author as string | null,
    instagram_collab: collab as string[],
    hashtags: hashtags as string[],
    cta: parseCta(r["cta"], `${w("cta")}.cta`),
  };
}

/** Pure: chave fora da lista lança (erro de digitação não pode virar herança silenciosa, #15393). */
function rejectUnknownKeys(r: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const extra = Object.keys(r).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`${where}: chave desconhecida ${extra.join(", ")} (aceitas: ${allowed.join(", ")})`);
}

const SERIE_KEYS = [...PUBLISH_KEYS, "nome", "pasta", "editados_dir", "export_prefix", "projeto_prefix", "episodios"] as const;

function publishing(config: unknown): Record<string, unknown> {
  return ((config as { publishing?: Record<string, unknown> } | null)?.publishing ?? {}) as Record<string, unknown>;
}

/**
 * Pure: defaults de `publishing.vertical_por_rede` (o vertical avulso usa só
 * isto). Ausente = `{}` para a série (cada campo vem dela) e erro para o avulso.
 */
function rawDefaults(config: unknown): Record<string, unknown> {
  const d = publishing(config)["vertical_por_rede"];
  return d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
}

/**
 * Chaves de `vertical_por_rede` que não são de publicação e não passam para a
 * série (#15401): `avulsos_dir` é a raiz varrida atrás de verticais avulsos.
 */
const DEFAULTS_ONLY_KEYS = ["avulsos_dir"] as const;
const DEFAULTS_KEYS = [...PUBLISH_KEYS, ...DEFAULTS_ONLY_KEYS] as const;

/** Pure: config do vertical avulso (`publishing.vertical_por_rede`, validado). */
export function parseVerticalDefaults(config: unknown): VerticalPublishCfg {
  if (!publishing(config)["vertical_por_rede"]) throw new Error("platform.config.json sem publishing.vertical_por_rede");
  rejectUnknownKeys(rawDefaults(config), DEFAULTS_KEYS, "publishing.vertical_por_rede");
  return parsePublishCfg(rawDefaults(config), "publishing.vertical_por_rede");
}

/**
 * Pure: raiz dos verticais avulsos (`vertical_por_rede.avulsos_dir`, relativa à
 * `diaria-studio-video`), varrida pela fila automática (#15401). `null` =
 * ausente (a fila só olha as séries).
 */
export function parseAvulsosDir(config: unknown): string | null {
  const v = rawDefaults(config)["avulsos_dir"];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !v.trim()) throw new Error("publishing.vertical_por_rede.avulsos_dir precisa ser texto não vazio ou null");
  return v;
}

/**
 * Pure: lê e valida `publishing.series.{slug}`, herdando de
 * `publishing.vertical_por_rede` os campos de publicação que a série não
 * define. Nunca inventa default fora do config (série mal configurada sai com a
 * versão errada numa rede, o caso do episódio #2 na #15310).
 */
export function parseSeriePreset(config: unknown, slug: string): SeriePreset {
  const series = publishing(config)["series"] as Record<string, unknown> | undefined;
  if (!series || typeof series !== "object") throw new Error("platform.config.json sem publishing.series");
  const raw = series[slug];
  if (!raw || typeof raw !== "object") {
    const known = Object.keys(series).filter((k) => !k.endsWith("_note"));
    throw new Error(`série "${slug}" não está em publishing.series (conhecidas: ${known.join(", ") || "nenhuma"})`);
  }
  const r = raw as Record<string, unknown>;
  const where = `publishing.series.${slug}`;
  rejectUnknownKeys(r, SERIE_KEYS, where);
  for (const k of ["nome", "pasta", "projeto_prefix"] as const) {
    if (typeof r[k] !== "string" || !(r[k] as string).trim()) throw new Error(`${where}.${k} precisa ser texto não vazio`);
  }
  for (const k of ["export_prefix", "editados_dir"] as const) {
    if (r[k] !== undefined && typeof r[k] !== "string") throw new Error(`${where}.${k} precisa ser texto ("" = nenhum)`);
  }
  if (typeof r["export_prefix"] !== "string") throw new Error(`${where}.export_prefix precisa ser texto ("" = sem prefixo)`);
  const defaults = rawDefaults(config);
  rejectUnknownKeys(defaults, DEFAULTS_KEYS, "publishing.vertical_por_rede");
  const merged: Record<string, unknown> = {};
  // #15649: `horario`/`horarios` são uma chave só (a grade): a série que define
  // uma das duas não herda a outra do vertical_por_rede.
  const ownGrade = "horario" in r || "horarios" in r;
  for (const k of PUBLISH_KEYS) {
    if (k === "horario" || k === "horarios") merged[k] = ownGrade ? r[k] : defaults[k];
    else merged[k] = k in r ? r[k] : defaults[k];
  }
  // #15408: o erro cita a chave de onde o valor veio (a série ou o vertical_por_rede herdado).
  const pub = parsePublishCfg(merged, (k) => ((k === "horario" || k === "horarios" ? ownGrade : k in r) ? where : "publishing.vertical_por_rede"));
  const episodios: Record<number, SerieEpisodeCfg> = {};
  const epRaw = r["episodios"];
  if (epRaw !== undefined) {
    if (!epRaw || typeof epRaw !== "object" || Array.isArray(epRaw)) throw new Error(`${where}.episodios precisa ser objeto N → {export, cta, tema, data}`);
    for (const [n, v] of Object.entries(epRaw as Record<string, unknown>)) {
      if (!/^\d+$/.test(n)) throw new Error(`${where}.episodios.${n}: chave precisa ser o número do episódio`);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where}.episodios.${n} precisa ser objeto {export, cta, tema, data}`);
      const e = v as Record<string, unknown>;
      rejectUnknownKeys(e, ["export", "cta", "tema", "data"], `${where}.episodios.${n}`);
      if (e["export"] !== undefined && (typeof e["export"] !== "string" || !e["export"].trim())) throw new Error(`${where}.episodios.${n}.export precisa ser texto`);
      const cfg: SerieEpisodeCfg = { export: (e["export"] as string | undefined) ?? null };
      if ("cta" in e) cfg.cta = parseCta(e["cta"], `${where}.episodios.${n}.cta`);
      if (e["tema"] !== undefined) {
        if (typeof e["tema"] !== "string" || !e["tema"].trim()) throw new Error(`${where}.episodios.${n}.tema precisa ser texto`);
        cfg.tema = e["tema"];
      }
      if (e["data"] !== undefined) {
        const d = e["data"];
        if (typeof d !== "string" || !ISO_DATE.test(d) || Number.isNaN(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) throw new Error(`${where}.episodios.${n}.data precisa ser AAAA-MM-DD`);
        cfg.data = d;
      }
      episodios[Number(n)] = cfg;
    }
  }
  // #18118: data repetida ou fora da ordem dos episódios poria dois no mesmo horário.
  const datas = Object.keys(episodios).map(Number).sort((a, b) => a - b).flatMap((n) => (episodios[n]!.data ? [episodios[n]!.data!] : []));
  if (datas.some((d, i) => i > 0 && d <= datas[i - 1]!)) throw new Error(`${where}.episodios: data precisa crescer com o número do episódio, sem repetir`);
  return {
    ...pub,
    slug,
    nome: r["nome"] as string,
    pasta: r["pasta"] as string,
    editados_dir: (r["editados_dir"] as string | undefined) ?? "Editados",
    export_prefix: r["export_prefix"],
    projeto_prefix: r["projeto_prefix"] as string,
    episodios,
    cta_origem: "cta" in r ? "serie" : "padrao",
  };
}

/** Pure (#18118): data prometida do episódio em AAMMDD, ou `null` sem `data` no config. */
export function episodeDate(preset: SeriePreset, episodio: number): string | null {
  const d = preset.episodios[episodio]?.data;
  return d ? d.slice(2).replace(/-/g, "") : null;
}

/**
 * Pure (#18118): o corte é de um episódio com `data` no preset (`-v{M}`
 * incluído)? Esse não move o cursor dos outros verticais, em data nenhuma;
 * o horário dele conta só como ocupado.
 */
export function isDatedSerieCorte(presets: readonly SeriePreset[], slug: string): boolean {
  return presets.some((p) => {
    const n = serieEpisodeOfSlug(slug, p);
    return n !== null && episodeDate(p, n) !== null;
  });
}

/**
 * Pure (#18182): o corte autorizado que já fez o episódio (`{serie}-{N}` ou
 * `-v{M}`), ou `undefined`. Único critério de "episódio já feito" por slug.
 */
export function episodeAuthorizedSlug(authorizedSlugs: Iterable<string>, preset: Pick<SeriePreset, "slug">, episodio: number): string | undefined {
  return [...authorizedSlugs].find((s) => serieEpisodeOfSlug(s, preset) === episodio);
}

/**
 * Pure (#18118): horários reservados pelas datas prometidas dos episódios que
 * ainda não têm corte autorizado; a escolha automática de outro vertical os pula.
 */
export function promisedReservations(presets: readonly SeriePreset[], authorizedSlugs: readonly string[]): { slug: string; date: string; at: string }[] {
  return presets.flatMap((p) =>
    Object.keys(p.episodios).map(Number).flatMap((n) => {
      const date = episodeDate(p, n);
      return date === null || episodeAuthorizedSlug(authorizedSlugs, p, n) ? [] : [{ slug: episodeCorteSlug(p, n), date, at: p.horarios[0]! }];
    }),
  );
}

/**
 * Pure (#15649, #18118): slugs que já ocupam (date, at). `at: null` no corte
 * = o dia inteiro.
 */
export function slotOccupants(cortes: readonly (GradeSlot & { slug: string })[], date: string, at: string, exceptSlug: string): string[] {
  return [...new Set(cortes.filter((c) => c.slug !== exceptSlug && c.date === date && (c.at === null || c.at === at)).map((c) => c.slug))];
}

/**
 * Pure (#18170): a "grade geral" dos verticais: os horários de
 * `vertical_por_rede` e de todas as séries, em ordem.
 */
export function generalGrade(defaults: readonly string[], presets: readonly SeriePreset[]): string[] {
  return [...new Set([...defaults, ...presets.flatMap((p) => p.horarios)])].sort();
}

/**
 * Pure (#18170): horário de cada episódio atrasado (data prometida anterior a
 * hoje) com vídeo pronto (`prontos`, de `readyEpisodeSlugs`, #18182: trio
 * completo e ainda não publicado), por slug do corte. Do mais antigo ao mais novo,
 * cada um no primeiro dia com horário livre: primeiro a grade da série, depois a
 * grade geral. Não usa o cursor dos outros verticais; a ordem dentro da série é
 * mantida. Plano e fila chamam esta mesma função, por isso propõem o mesmo
 * horário. `at` (`--at`) substitui as duas grades. `replanejar` entra como
 * pendente mesmo com corte autorizado.
 */
export function lateEpisodeSlots(input: {
  now: Date;
  presets: readonly SeriePreset[];
  geral: readonly string[];
  authorizedSlugs: readonly string[];
  /** Slugs dos episódios com vídeo pronto: só esses seguram horário. */
  prontos: ReadonlySet<string>;
  occupied: readonly (GradeSlot & { slug: string })[];
  at?: string;
  replanejar?: { serie: string; episodio: number };
}): Map<string, { date: string; at: string }> {
  const { aammdd: today, minutes } = brtNow(input.now);
  // #18182: com `--at`, o prometido que já tem vídeo sai no `--at`, e é lá que a reserva dele fica.
  const reservas = promisedReservations(input.presets, input.authorizedSlugs).map((r) => (input.at !== undefined && input.prontos.has(r.slug) ? { ...r, at: input.at } : r));
  const taken = [...input.occupied, ...reservas];
  const pendentes = input.presets.flatMap((p, ordem) =>
    Object.keys(p.episodios).map(Number).flatMap((n) => {
      const prometida = episodeDate(p, n);
      const replan = input.replanejar?.serie === p.slug && input.replanejar.episodio === n;
      return prometida !== null && prometida < today && (replan || input.prontos.has(episodeCorteSlug(p, n))) ? [{ p, ordem, n, prometida }] : [];
    }),
  );
  pendentes.sort((a, b) => a.prometida.localeCompare(b.prometida) || a.ordem - b.ordem || a.n - b.n);
  const out = new Map<string, { date: string; at: string }>();
  const ultimoDaSerie = new Map<string, GradeSlot>();
  for (const { p, n } of pendentes) {
    // Depois do atrasado anterior da série e de episódio menor já agendado mais à frente.
    const antes: GradeSlot[] = input.occupied.filter((c) => {
      const k = serieEpisodeOfSlug(c.slug, p);
      return k !== null && k < n;
    });
    const anterior = ultimoDaSerie.get(p.slug);
    if (anterior) antes.push(anterior);
    const grade = input.at !== undefined ? [input.at] : [...new Set([...p.horarios, ...input.geral])];
    let slot: { date: string; at: string } | null = null;
    let d = today;
    for (let i = 0; i < GRADE_MAX_DAYS && !slot; i++, d = addDaysAammdd(d, 1)) {
      const livre = grade.find(
        (at) =>
          !(d === today && minutes + SERIE_MIN_LEAD_MINUTES > hhmmMinutes(at)) &&
          antes.every((a) => slotIsAfter(d, at, a)) &&
          !slotOccupants(taken, d, at, "").length,
      );
      if (livre) slot = { date: d, at: livre };
    }
    if (!slot) throw new Error(`grade ${grade.join(", ")} sem horário livre em ${GRADE_MAX_DAYS} dias`);
    const slug = episodeCorteSlug(p, n);
    out.set(slug, slot);
    taken.push({ slug, ...slot });
    ultimoDaSerie.set(p.slug, slot);
  }
  return out;
}

/**
 * Pure (#18170): aviso do gate do episódio atrasado; diz depois de quais
 * episódios posteriores (autorizados, ou prometidos de hoje em diante) ele sai.
 */
export function lateEpisodeAviso(input: {
  now: Date;
  preset: SeriePreset;
  episodio: number;
  date: string;
  at: string;
  /** Horário escolhido automaticamente (sem `--date`). */
  assumido: boolean;
  authorizedSlugs: readonly string[];
  occupied: readonly (GradeSlot & { slug: string })[];
}): string {
  const today = brtNow(input.now).aammdd;
  const prometidos = promisedReservations([input.preset], input.authorizedSlugs).filter((r) => r.date >= today);
  const depois = [...input.occupied, ...prometidos].flatMap((c) => {
    const k = serieEpisodeOfSlug(c.slug, input.preset);
    return k !== null && k > input.episodio && slotIsAfter(input.date, input.at, c) ? [k] : [];
  });
  const lista = [...new Set(depois)].sort((a, b) => a - b).map((k) => `#${k}`);
  return (
    `episódio #${input.episodio} atrasado: data prometida ${episodeDate(input.preset, input.episodio)} já passou` +
    (input.assumido ? `: assumido ${input.date} ${input.at}` : "") +
    (lista.length ? `; vai sair depois do(s) episódio(s) ${lista.join(", ")}` : "")
  );
}

/** Pure (#18118): aviso do gate quando o horário de hoje (data prometida) já passou. */
export function promisedSlotAvisos(prometida: string, at: string, now: Date): string[] {
  const { aammdd, minutes } = brtNow(now);
  if (prometida === aammdd && minutes + SERIE_MIN_LEAD_MINUTES > hhmmMinutes(at)) return [`${at} de hoje (data prometida) já passou ou está a menos de ${SERIE_MIN_LEAD_MINUTES} min: horário passado sai na hora`];
  return [];
}

/**
 * Pure (#18118): a lista tema/data da série, em ordem de episódio, para quem
 * anuncia os episódios (e-mail curto, box da diária). `tema: null` = ainda não definido.
 */
export function serieAgenda(config: unknown, slug: string): { episodio: number; tema: string | null; data: string | null }[] {
  return Object.entries(parseSeriePreset(config, slug).episodios)
    .map(([n, e]) => ({ episodio: Number(n), tema: e.tema ?? null, data: e.data ?? null }))
    .sort((a, b) => a.episodio - b.episodio);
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
  /**
   * Escolhidos com versão sem `V` (`_Instagram_1`, lidos como V{n}) ou sem
   * versão nenhuma (`_Instagram.mp4`, lidos como V1, #15554): aviso, não erro.
   */
  unversioned: string[];
  /** #15554: subconjunto de `unversioned` sem número nenhum (`{rótulo}_{Rede}.mp4`), lido como V1. */
  semVersao: string[];
  /**
   * #15408: escolhidos que são cópia do Drive em conflito de sync
   * (`Dica_Instagram_V2 (1).mp4`): aviso. Com o original no mesmo V, a rede
   * fica ambígua (duas versões do mesmo V{n}).
   */
  driveCopies: string[];
}

/**
 * Sufixo do export (`_{Rede}_{V}{n}` + extensão), comum à escolha e à fila
 * (#15401). Aceita `.mp4.mp4` do Premiere e a cópia de conflito do Drive
 * (`… (1).mp4`, #15408), que volta no grupo 5. A versão é opcional (#15554):
 * `{rótulo}_{Rede}.mp4` casa com os grupos 3 e 4 indefinidos e vale como V1.
 */
export const SERIE_EXPORT_SUFFIX_RE = String.raw`_(youtube|instagram|tiktok)(?:_(V?)(\d+))?(?:\.mp4)*( \(\d+\))?(?:\.mp4)+$`;

/** Aviso da cópia do Drive escolhida (#15408). */
export function driveCopyAviso(file: string): string {
  return `cópia do Drive em conflito de sync (" (n)" no nome) escolhida: ${file}; conferir se é a versão certa e renomear`;
}

/** Aviso do export escolhido sem `V` (`_1`) ou sem versão nenhuma (#15554). */
export function unversionedAviso(file: string, semVersao: boolean): string {
  return semVersao ? `export sem versão no nome, lido como V1: ${file}` : `export sem "V" na versão, lido como V{n}: ${file}`;
}

export interface SerieExportUnrecognized {
  file: string;
  /** Rótulo antes do `_{Rede}` (sem o `export_prefix`); `""` quando não dá para separar. */
  label: string;
  /** O trecho no lugar da rede (`Instaram`); `""` quando o nome não tem `_`. */
  rede: string;
  motivo: string;
}

/**
 * Pure (#15554): `.mp4` da pasta de exports que começa pelo `export_prefix`
 * (prefixo vazio: qualquer `.mp4` com `_` no nome, para não pegar o bruto da
 * câmera) e não casa com o padrão `{rótulo}_{Rede}[_V{n}].mp4`. Antes sumia em
 * silêncio da fila e do modo explícito; agora volta com o motivo (rede
 * digitada errado, nome fora do padrão).
 */
export function unrecognizedSerieExports(names: readonly string[], exportPrefix: string): SerieExportUnrecognized[] {
  const prefix = exportPrefix ? `${escapeRegex(exportPrefix)}_` : "";
  const ok = new RegExp(`^${prefix}(.+)${SERIE_EXPORT_SUFFIX_RE}`, "i");
  const starts = new RegExp(`^${prefix}`, "i");
  const esperado = `${exportPrefix ? `${exportPrefix}_` : ""}{rótulo}_{Youtube|Instagram|Tiktok}_V{n}.mp4`;
  const out: SerieExportUnrecognized[] = [];
  for (const file of names) {
    if (!/\.mp4$/i.test(file) || ok.test(file)) continue;
    const m = starts.exec(file);
    if (!m) continue;
    const rest = file
      .slice(m[0].length)
      .replace(/(?:\.mp4)+$/i, "")
      .replace(/ \(\d+\)$/, "")
      .replace(/(?:\.mp4)+$/i, "")
      .replace(/_V?\d+$/i, "");
    const cut = rest.lastIndexOf("_");
    if (!exportPrefix && cut < 0) continue;
    const label = cut < 0 ? "" : rest.slice(0, cut);
    const rede = cut < 0 ? rest : rest.slice(cut + 1);
    const known = (SERIE_REDES as readonly string[]).includes(rede.toLowerCase());
    const motivo = known || !rede ? `nome fora do padrão (esperado ${esperado})` : `rede não reconhecida: ${rede} (esperado ${esperado})`;
    out.push({ file, label, rede, motivo });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * Pure: escolhe, por rede, o export de maior versão do rótulo
 * (`{export_prefix}_{Rótulo}_{Rede}_V{n}.mp4`; prefixo vazio = sem prefixo;
 * `.mp4.mp4`, `_1` sem `V` e, #15554, `_{Rede}.mp4` sem versão (= V1) aceitos).
 */
export function pickSerieExports(names: readonly string[], exportPrefix: string, label: string): SerieExportPick {
  const prefix = exportPrefix ? `${escapeRegex(exportPrefix)}_` : "";
  const re = new RegExp(`^${prefix}(.+)${SERIE_EXPORT_SUFFIX_RE}`, "i");
  const want = normalizeTema(label);
  const byRede = new Map<SerieRede, (SerieExport & { semV: boolean; semVersao: boolean; copia: boolean })[]>();
  for (const name of names) {
    const m = re.exec(name);
    if (!m || normalizeTema(m[1]!) !== want) continue;
    const rede = m[2]!.toLowerCase() as SerieRede;
    const list = byRede.get(rede) ?? [];
    // Sem número nenhum (#15554): V1. Não entra na regra do "número sem V misturado"
    // abaixo (lá o risco é "_1080" ser resolução); com um _V1 na mesma rede, empata e fica ambíguo.
    const semVersao = m[4] === undefined;
    list.push({ rede, file: name, version: semVersao ? 1 : Number(m[4]), semV: m[3] === "", semVersao, copia: m[5] !== undefined });
    byRede.set(rede, list);
  }
  const picked: SerieExportPick["picked"] = {};
  const ambiguous: SerieExportPick["ambiguous"] = {};
  const unversioned: string[] = [];
  const semVersaoList: string[] = [];
  const driveCopies: string[] = [];
  for (const [rede, list] of byRede) {
    // Número sem V só vale quando a rede não tem nenhum _V{n}: misturado, pode ser
    // resolução ou data ("_1080") vencendo a V3. O editor decide.
    if (list.some((e) => e.semV) && list.some((e) => !e.semV)) {
      ambiguous[rede] = list.map((e) => e.file).sort();
      continue;
    }
    const max = Math.max(...list.map((e) => e.version));
    const top = list.filter((e) => e.version === max);
    if (top.length > 1) ambiguous[rede] = top.map((e) => e.file).sort();
    else {
      const { semV, semVersao, copia, ...e } = top[0]!;
      picked[rede] = e;
      if (semV || semVersao) unversioned.push(e.file);
      if (semVersao) semVersaoList.push(e.file);
      if (copia) driveCopies.push(e.file);
    }
  }
  return { picked, ambiguous, unversioned: unversioned.sort(), semVersao: semVersaoList.sort(), driveCopies: driveCopies.sort() };
}

/** Pure: slug do corte do episódio (`ia-em-1-minuto-3`). */
export function episodeCorteSlug(preset: Pick<SeriePreset, "slug">, n: number): string {
  return `${preset.slug}-${n}`;
}

/** Pure: slug do corte do vertical avulso (`dica-261215`): nome sem acento, minúsculo, com hífen. */
export function avulsoCorteSlug(nome: string, aammdd: string): string {
  const base = normalizeTema(nome).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!base) throw new Error(`nome "${nome}" não gera slug; passe --slug`);
  return `${base}-${aammdd}`;
}

/**
 * Pure: próximo episódio = maior N já AUTORIZADO em `data/cortes/{slug}-{N}`
 * (`corte.json` com `publish_confirmed_at`) + 1. O `corte.json` nasce no
 * dry-run, antes do gate: contar o episódio abortado no gate pularia ele. Sem
 * nenhum, 1.
 *
 * #15445: `{slug}-{N}-v{M}` (o episódio republicado sob slug novo para trocar
 * o vídeo, contorno de 12/12/2026) conta como o episódio N: sem isso, com o
 * `{slug}-{N}` original cancelado (sem autorização), o episódio N voltava a
 * ser o "próximo".
 */
export function nextEpisodeNumber(registeredCorteSlugs: readonly string[], preset: Pick<SeriePreset, "slug">): number {
  const re = new RegExp(`^${escapeRegex(preset.slug)}-(\\d+)(?:-v\\d+)?$`);
  let max = 0;
  for (const s of registeredCorteSlugs) {
    const m = re.exec(s);
    // N de 4+ dígitos é slug de avulso com data (`{serie}-261215`), não episódio.
    if (m && m[1]!.length <= 3) max = Math.max(max, Number(m[1]));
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

/** Pure: `AAMMDD` + N dias (calendário, sem fuso). */
export function addDaysAammdd(aammdd: string, days: number): string {
  const d = new Date(Date.UTC(2000 + Number(aammdd.slice(0, 2)), Number(aammdd.slice(2, 4)) - 1, Number(aammdd.slice(4, 6)) + days));
  return `${String(d.getUTCFullYear() % 100).padStart(2, "0")}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** Folga mínima entre o plano e o horário: abaixo disso o vertical vai para o dia seguinte. */
export const SERIE_MIN_LEAD_MINUTES = 90;

/**
 * Pure: data padrão do vertical (1 por dia): hoje em BRT se ainda faltam
 * `SERIE_MIN_LEAD_MINUTES` para o horário (a sessão escreve, passa pelo gate e
 * só então publica); senão amanhã. Nunca no dia do último vertical já
 * autorizado, ou antes (`previousDate`: o CLI passa o mais tarde entre os
 * cortes autorizados). A skill imprime o banner com a data assumida e nunca
 * para para confirmar (#5321).
 */
export function defaultEpisodeDate(now: Date, hhmm: string, previousDate: string | null = null): string {
  const { aammdd, minutes } = brtNow(now);
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  const byClock = minutes + SERIE_MIN_LEAD_MINUTES <= h * 60 + m ? aammdd : addDaysAammdd(aammdd, 1);
  if (previousDate && /^\d{6}$/.test(previousDate) && byClock <= previousDate) return addDaysAammdd(previousDate, 1);
  return byClock;
}

/**
 * #15649: um horário ocupado ou planejado. `at: null` = o dia inteiro (corte
 * registrado sem `hhmm`, ou o modo antigo de 1 vertical por dia).
 */
export interface GradeSlot {
  date: string;
  at: string | null;
}

function hhmmMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/** Pure (#15649): (date, at) vem depois de `prev`? Sem `prev`, sempre. */
export function slotIsAfter(date: string, at: string, prev: GradeSlot | null): boolean {
  if (!prev) return true;
  if (date !== prev.date) return date > prev.date;
  return prev.at !== null && at > prev.at;
}

/** Teto da busca de horário livre (dias): só protege contra laço infinito. */
const GRADE_MAX_DAYS = 800;

/**
 * Pure (#15649): horário padrão do vertical na grade (`horarios`): o primeiro
 * (dia, horário) depois de `previous` (o último vertical já autorizado) com
 * `SERIE_MIN_LEAD_MINUTES` de folga quando é hoje. Com grade de 1 horário e
 * `previous.at` nulo, dá a mesma data que `defaultEpisodeDate`. A skill
 * imprime o banner com o horário assumido e nunca para (#5321).
 */
export function defaultEpisodeSlot(now: Date, grade: readonly string[], previous: GradeSlot | null, taken: readonly (GradeSlot & { slug: string })[] = []): { date: string; at: string } {
  const { aammdd: today, minutes } = brtNow(now);
  let d = previous && /^\d{6}$/.test(previous.date) && previous.date > today ? previous.date : today;
  for (let i = 0; i < GRADE_MAX_DAYS; i++, d = addDaysAammdd(d, 1)) {
    for (const at of grade) {
      if (d === today && minutes + SERIE_MIN_LEAD_MINUTES > hhmmMinutes(at)) continue;
      if (slotIsAfter(d, at, previous) && !slotOccupants(taken, d, at, "").length) return { date: d, at };
    }
  }
  throw new Error(`grade ${grade.join(", ")} sem horário livre em ${GRADE_MAX_DAYS} dias`);
}

/**
 * Pure (#15649): com a data dada (`--date`) e sem `--at`, o primeiro horário
 * da grade naquele dia depois de `previous`; nenhum livre = o 1º da grade (o
 * aviso de horário ocupado do CLI mostra o choque).
 */
export function gradeSlotOnDate(date: string, grade: readonly string[], previous: GradeSlot | null, taken: readonly (GradeSlot & { slug: string })[] = []): string {
  return grade.find((at) => slotIsAfter(date, at, previous) && !slotOccupants(taken, date, at, "").length) ?? grade[0]!;
}

/**
 * Pure (#15649): horário de um item da fila. Procura a partir de `from` o
 * primeiro horário da grade depois de `after` (o item anterior, ou o último
 * autorizado). Hoje: o primeiro horário que ainda não passou; se todos os
 * livres de hoje já passaram, o último deles com `imediato` (o editor pediu
 * "publica o de hoje", não pula para amanhã, #15401). Exceção (#18162): com
 * horário futuro de hoje em `taken`, não há `imediato` e a fila segue para o
 * dia seguinte.
 */
export function nextQueueSlot(input: { grade: readonly string[]; after: GradeSlot | null; from: string; now: Date; taken?: readonly (GradeSlot & { slug: string })[] }): { date: string; at: string; imediato: boolean } {
  const { aammdd: today, minutes } = brtNow(input.now);
  let d = input.from;
  for (let i = 0; i < GRADE_MAX_DAYS; i++, d = addDaysAammdd(d, 1)) {
    const livres = input.grade.filter((at) => slotIsAfter(d, at, input.after) && !slotOccupants(input.taken ?? [], d, at, "").length);
    if (!livres.length) continue;
    if (d !== today) return { date: d, at: livres[0]!, imediato: false };
    const futuro = livres.find((at) => minutes < hhmmMinutes(at));
    if (futuro) return { date: d, at: futuro, imediato: false };
    // #18162: já há vertical mais tarde hoje (mesmo fora da grade): publicar agora furaria a vez dele.
    if ((input.taken ?? []).some((t) => t.date === d && t.at !== null && minutes < hhmmMinutes(t.at))) continue;
    return { date: d, at: livres[livres.length - 1]!, imediato: true };
  }
  throw new Error(`grade ${input.grade.join(", ")} sem horário livre em ${GRADE_MAX_DAYS} dias`);
}

/** Pure: o CTA ainda vale na data? `null` sem CTA. Aceita o preset ou o plano (os dois têm `cta`). */
export function ctaExpired(holder: { cta: SerieCta | null }, aammdd: string): boolean | null {
  if (!holder.cta) return null;
  if (!holder.cta.valido_ate) return false;
  const iso = `20${aammdd.slice(0, 2)}-${aammdd.slice(2, 4)}-${aammdd.slice(4, 6)}`;
  return iso > holder.cta.valido_ate;
}

/** O plano do trio de versões, comum ao episódio de série e ao avulso. */
export interface VerticalPlan {
  slug: string;
  /** Rótulo dos exports (`{Rótulo}_{Rede}_V{n}`). */
  label: string;
  date: string;
  at: string;
  /** Caminho absoluto (com `/`) do export de cada rede. */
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
  /** Exports escolhidos sem `V` no nome (`_Instagram_1`). */
  unversioned: string[];
  /** Redes ausentes aceitas com `--aceitar-faltantes` (seus destinos vão no vídeo da rede padrão). */
  missing_aceitos: SerieRede[];
  /** Avisos para o gate repetir ao editor (versão sem V, faltantes aceitos, CTA herdado, palavra do Instagram ausente). */
  avisos: string[];
  /** Nome que o export de cada rede ausente deveria ter (para a mensagem ao editor). */
  expectedName: string;
  /** Destinos que, por falta da versão própria, cairiam no vídeo da rede padrão (`--aceitar-faltantes`). */
  fallbackToDefault: string[];
  /** CTA deste vertical (o do episódio, o da série ou nenhum). */
  cta: SerieCta | null;
  /** Legendas da fala (principal primeiro), caminhos absolutos. */
  srts: string[];
  captionsFile: string;
  youtubeCommentFile: string;
  /** argv do plano (dry-run), com `{TITULO}` e `{GANCHO}` para a skill preencher. */
  command: string[];
}

export interface SerieEpisodePlan extends VerticalPlan {
  episodio: number;
  tema: string;
}

/** Pure: junta caminho com `/` (o publish-shorts aceita `/` no Windows). */
function joinPath(...parts: string[]): string {
  return parts
    .filter((p, i) => i === 0 || p !== "")
    .map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, "") : p.replace(/^[\\/]+|[\\/]+$/g, "")))
    .join("/")
    .replace(/\\/g, "/");
}

/**
 * Pure: o trio de versões por rede numa pasta → cópias, `--video`,
 * `--video-for` e o comando do corte. Com `acceptMissing`, destino sem versão
 * própria recebe o vídeo da rede padrão (fica em `fallbackToDefault`); a rede
 * padrão ausente nunca tem fallback.
 */
export function planVerticalTrio(input: {
  cfg: VerticalPublishCfg;
  slug: string;
  label: string;
  exportPrefix: string;
  /** Pasta dos exports (absoluta) e a listagem dela. */
  exportsDir: string;
  exportNames: readonly string[];
  date: string;
  at: string;
  corteDir: string;
  cta: SerieCta | null;
  srts: string[];
  acceptMissing?: boolean;
  extraAvisos?: string[];
}): VerticalPlan {
  const { cfg, slug, date, at } = input;
  const { picked, ambiguous, unversioned, semVersao, driveCopies } = pickSerieExports(input.exportNames, input.exportPrefix, input.label);
  // #15554: export deste rótulo com a rede digitada errado não some em silêncio.
  const want = normalizeTema(input.label);
  const naoReconhecidos = unrecognizedSerieExports(input.exportNames, input.exportPrefix).filter((u) => normalizeTema(u.label) === want);
  const exports: Partial<Record<SerieRede, string>> = {};
  for (const rede of SERIE_REDES) {
    const e = picked[rede];
    if (e) exports[rede] = joinPath(input.exportsDir, e.file);
  }
  const needed = new Set<SerieRede>([cfg.rede_padrao, ...Object.values(cfg.versoes)]);
  // Rede ambígua tem arquivo (dois): não é "sem export".
  const missing = [...needed].filter((r) => !exports[r] && !ambiguous[r]).sort();
  const copies = [...needed]
    .filter((r) => exports[r])
    .sort()
    .map((rede) => ({ rede, from: exports[rede]!, to: joinPath(input.corteDir, `${slug}--${rede}.mp4`) }));
  const copyOf = (rede: SerieRede) => copies.find((c) => c.rede === rede)?.to ?? null;
  const video = copyOf(cfg.rede_padrao);
  const videoFor: Record<string, string> = {};
  const fallbackToDefault: string[] = [];
  for (const [dest, rede] of Object.entries(cfg.versoes)) {
    const file = copyOf(rede);
    if (file) {
      if (rede !== cfg.rede_padrao) videoFor[dest] = file;
    } else if (input.acceptMissing) fallbackToDefault.push(dest);
  }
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
  const vf = cfg.destinos
    .filter((d) => !CORTE_VIDEO_FOR_FORBIDDEN_DESTINATIONS.includes(d))
    .map((d) => [d, videoFor[d] ?? "default"] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  command.push("--video-for", vf.map(([d, f]) => `${d}=${f}`).join(","));
  command.push("--captions-file", captionsFile);
  command.push("--instagram-author", cfg.instagram_author ?? "null");
  command.push("--instagram-collab", cfg.instagram_collab.length ? cfg.instagram_collab.join(",") : "none");
  if (cfg.destinos.includes("youtube_shorts")) command.push("--youtube-comment-file", youtubeCommentFile);
  command.push("--only", cfg.destinos.join(","));
  return {
    slug,
    label: input.label,
    date,
    at,
    exports,
    copies,
    videoFor,
    video,
    missing: input.acceptMissing ? missing.filter((r) => r === cfg.rede_padrao) : missing,
    missing_aceitos: input.acceptMissing ? missing.filter((r) => r !== cfg.rede_padrao) : [],
    avisos: [
      ...unversioned.map((f) => unversionedAviso(f, semVersao.includes(f))),
      ...driveCopies.map(driveCopyAviso),
      ...naoReconhecidos.map((u) => `export ignorado, ${u.motivo}: ${u.file}`),
      ...(input.acceptMissing && missing.some((r) => r !== cfg.rede_padrao)
        ? [`sem versão própria, aceitas no vídeo ${cfg.rede_padrao}: ${missing.filter((r) => r !== cfg.rede_padrao).join(", ")} (destinos ${Object.entries(cfg.versoes).filter(([, r]) => missing.includes(r)).map(([d]) => d).join(", ")})`]
        : []),
      ...("instagram" in cfg.versoes && !input.cta?.palavra_instagram
        ? ["Instagram sem automação de DM (#17594): a legenda manda para o link da bio; se o final do vídeo dessa versão fala \"Comenta\", avisar o editor no gate (não bloqueia)"]
        : []),
      ...(input.extraAvisos ?? []),
    ],
    ambiguous,
    unversioned,
    expectedName: `${input.exportPrefix ? `${input.exportPrefix}_` : ""}${input.label}_{Rede}_V{n}.mp4`,
    fallbackToDefault,
    cta: input.cta,
    srts: input.srts,
    captionsFile,
    youtubeCommentFile,
    command,
  };
}

/**
 * Pure: monta o plano do episódio de série. `serieDir` é a pasta da série
 * (absoluta); `names`, a listagem dela; `editadosNames`, a da pasta dos
 * exports (`editados_dir`; com `""` é a mesma de `names`).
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
  const { preset, episodio, serieDir } = input;
  const index = parseEpisodeIndex(input.names, preset.projeto_prefix);
  const tema = index.get(episodio);
  if (tema === null) throw new Error(`episódio ${episodio} com dois temas diferentes na pasta da série: renomeie o .xml/.srt errado`);
  if (!tema) {
    const known = [...index.keys()].sort((a, b) => a - b);
    throw new Error(`episódio ${episodio} sem .xml/.srt "${preset.projeto_prefix}_${episodio} {Tema}" na pasta da série (episódios na pasta: ${known.join(", ") || "nenhum"})`);
  }
  const ep = preset.episodios[episodio];
  const epCta = ep && ep.cta !== undefined;
  const ctaAvisos: string[] = [];
  // Série com CTA por episódio e este episódio sem o seu: herda o da série, que pode não casar com a fala.
  const datados = Object.keys(preset.episodios).map(Number).filter((n) => preset.episodios[n]!.data);
  if (!epCta && preset.cta && datados.length && episodio === Math.max(...datados)) {
    ctaAvisos.push(`episódio ${episodio} é o último da série e usa o CTA da série, que não muda no último: conferir se ele promete um próximo episódio; para trocar, episodios.${episodio}.cta`);
  }
  if (!epCta && Object.values(preset.episodios).some((e) => e.cta !== undefined)) {
    ctaAvisos.push(`episódio ${episodio} sem cta próprio em episodios.${episodio}: herdou o da ${preset.cta_origem === "serie" ? "série" : "vertical_por_rede"}${preset.cta?.palavra_instagram ? ` (Comente ${preset.cta.palavra_instagram})` : ""}; conferir com o final do vídeo`);
  }
  const trio = planVerticalTrio({
    cfg: preset,
    slug: episodeCorteSlug(preset, episodio),
    label: ep?.export ?? tema,
    exportPrefix: preset.export_prefix,
    exportsDir: joinPath(serieDir, preset.editados_dir),
    exportNames: input.editadosNames,
    date: input.date,
    at: input.at,
    corteDir: input.corteDir,
    cta: epCta ? (ep!.cta as SerieCta | null) : preset.cta,
    srts: episodeSrts(input.names, preset.projeto_prefix, episodio).map((n) => joinPath(serieDir, n)),
    acceptMissing: input.acceptMissing,
    extraAvisos: ctaAvisos,
  });
  return { ...trio, episodio, tema };
}

/**
 * Pure: legendas `.srt` de um vertical avulso: as da pasta cujo nome começa
 * pelo nome do vertical (sem acento e sem caixa), a mais curta primeiro.
 */
export function avulsoSrts(names: readonly string[], nome: string): string[] {
  const want = normalizeTema(nome);
  return names
    .filter((n) => {
      const norm = normalizeTema(n);
      return /\.srt$/i.test(n) && norm.startsWith(want) && /^( - | |\.|_)/.test(norm.slice(want.length));
    })
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/**
 * Pure: plano do vertical AVULSO, de série nenhuma (#15393): o trio
 * `{nome}_{Rede}_V{n}.mp4` em `dir`, com os defaults de
 * `publishing.vertical_por_rede` e sem CTA (o editor dá o CTA no gate, se houver).
 */
export function planVerticalAvulso(input: {
  cfg: VerticalPublishCfg;
  nome: string;
  slug: string;
  dir: string;
  names: readonly string[];
  date: string;
  at: string;
  corteDir: string;
  acceptMissing?: boolean;
}): VerticalPlan {
  return planVerticalTrio({
    cfg: input.cfg,
    slug: input.slug,
    label: input.nome,
    exportPrefix: "",
    exportsDir: input.dir,
    exportNames: input.names,
    date: input.date,
    at: input.at,
    corteDir: input.corteDir,
    cta: input.cfg.cta,
    srts: avulsoSrts(input.names, input.nome).map((n) => joinPath(input.dir, n)),
    acceptMissing: input.acceptMissing,
  });
}

/**
 * #15562: destinos sem texto próprio. O repost da página reposta o post do
 * perfil (`linkedin_profile`) como está, sem legenda; por isso não é cobrado
 * no `captionsFile`.
 */
export const CAPTIONLESS_DESTINATIONS: readonly string[] = ["linkedin_page_repost"];

/**
 * Pure: destinos do preset sem legenda própria no `captionsFile`. Destino sem
 * chave cai na legenda montada com título + gancho, sem CTA e sem erro
 * (`applyCorteCaptions`): a skill para antes do plano. O `x` (#15562) é
 * cobrado como os outros; o repost da página (`CAPTIONLESS_DESTINATIONS`)
 * não tem texto e nunca entra na lista.
 */
export function captionsMissing(preset: Pick<VerticalPublishCfg, "destinos">, captions: unknown): string[] {
  const obj = captions && typeof captions === "object" && !Array.isArray(captions) ? (captions as Record<string, unknown>) : {};
  return preset.destinos.filter((d) => !CAPTIONLESS_DESTINATIONS.includes(d) && (typeof obj[d] !== "string" || !(obj[d] as string).trim()));
}

/** Pure: argv → linha de shell com aspas duplas onde precisa (espaço, vírgula com espaço, chaves). */
export function shellJoin(argv: readonly string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, "\\$1")}"`)).join(" ");
}

/**
 * Pure (#15408): o comando do plano no JSON. Com o editor pendente (rede sem
 * export, ambígua, `corte.json` ilegível), o `command` e o `command_line` saem
 * `null`: o array ainda traria `{VIDEO_AUSENTE}`, e a skill monta o comando
 * pelo array.
 */
export function planCommandOutput(command: readonly string[], needsEditor: boolean): { command: string[] | null; command_line: string | null } {
  if (needsEditor || command.includes("{VIDEO_AUSENTE}")) return { command: null, command_line: null };
  return { command: [...command], command_line: shellJoin(command) };
}

// ─── Ordem dos episódios por conta (#15649) ─────────────────────────────────

/** Entrada mínima do `_internal/06-shorts-published.json` de um corte. */
export interface SerieRegistroEntry {
  destination: string;
  status: string;
  /** ID do post na plataforma (o par destino/ID do `06-shorts-replaced.json`, #15655). */
  id?: string;
  at?: string;
  scheduled_at?: string | null;
  cancelled_at?: string;
}

/** O que um episódio anterior da série já tem registrado (todos os slugs dele: `{serie}-{k}` e `-v{M}`). */
export interface SerieEpisodioRegistro {
  episodio: number;
  slugs: string[];
  /** Entradas não canceladas de todos os slugs do episódio; `[]` = nenhum registro. */
  entries: SerieRegistroEntry[];
  /**
   * #15655: destinos que o timer do 300 publica no horário do corte, já
   * autorizados ("pode publicar") e ainda sem registro (`serieTimerScheduledEntries`).
   * Contam como agendados no `scheduled_at` do corte quando o destino não tem
   * entrada em `entries`. Ausente = nenhum.
   */
  timer?: SerieRegistroEntry[];
}

/** #15655: o repost da página sai junto com o vídeo do perfil no timer do corte (#13733). */
const SERIE_TIMER_REPOST_DESTINATION = "linkedin_page_repost";

/**
 * Pure (#15655): entradas "agendadas pelo timer" de um corte autorizado, no
 * critério do `syncCorteAgendamento` (`scripts/publish-shorts/corte.ts`): os
 * destinos autorizados (`corteAuthorizedDestinations`) que o timer do corte
 * publica com a config atual (`timerDestinations`), mais o
 * `linkedin_page_repost` autorizado quando o `linkedin_profile` sai pelo timer
 * (vai junto, precisa da URN do vídeo do perfil). `scheduled_at` = o slot do
 * corte, até o limite de atraso do timer (#15665). Sem autorização (`null`) ou sem `hhmm` válido = nenhuma.
 */
export function serieTimerScheduledEntries(input: {
  now: Date;
  authorized: readonly string[] | null;
  timerDestinations: readonly string[];
  date: string;
  hhmm: string | null | undefined;
}): SerieRegistroEntry[] {
  if (!input.authorized?.length || !/^\d{6}$/.test(input.date) || !input.hhmm || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.hhmm)) return [];
  const viaTimer = input.authorized.filter((d) => input.timerDestinations.includes(d));
  if (viaTimer.includes("linkedin_profile") && input.authorized.includes(SERIE_TIMER_REPOST_DESTINATION) && !viaTimer.includes(SERIE_TIMER_REPOST_DESTINATION)) {
    viaTimer.push(SERIE_TIMER_REPOST_DESTINATION);
  }
  const scheduled_at = brtSlotIso(input.date, input.hhmm);
  if (input.now.getTime() - Date.parse(scheduled_at) > MAX_FIRE_LATENESS_MS) return [];
  return viaTimer.map((destination) => ({ destination, status: "timer_authorized", scheduled_at }));
}

export interface OrdemPorConta {
  destino: string;
  /** Episódios anteriores que ainda não estão nesta conta (nem agendados). */
  faltando: number[];
  /** Episódios anteriores agendados nesta conta para DEPOIS do horário planejado. */
  depois: number[];
}

/** Pure (#15649): `AAMMDD` + `HH:MM` BRT em ISO (o Brasil não tem horário de verão desde 2019). */
export function brtSlotIso(aammdd: string, hhmm: string): string {
  return `20${aammdd.slice(0, 2)}-${aammdd.slice(2, 4)}-${aammdd.slice(4, 6)}T${hhmm}:00-03:00`;
}

/**
 * Pure (#15649, decisão do editor de 15/12/2026): um episódio só sai numa
 * conta depois de os anteriores da série já estarem nela. Para cada destino do
 * plano, lista os episódios 1..N-1 que faltam nele (sem entrada não cancelada
 * no registro nem timer autorizado, #15655) e os que estão agendados nele para depois do horário planejado
 * do N. Só alerta: o reagendamento (o horário vai para o atrasado mais antigo
 * e o novo sai depois) fica com o editor no gate.
 */
export function serieEpisodeOrderByAccount(input: {
  episodio: number;
  destinos: readonly string[];
  /** ISO do horário planejado do episódio N. */
  plannedAt: string;
  /** Registro de cada episódio anterior (os ausentes contam como sem registro). */
  anteriores: readonly SerieEpisodioRegistro[];
}): { contas: OrdemPorConta[]; avisos: string[] } {
  const planned = Date.parse(input.plannedAt);
  const byEp = new Map(input.anteriores.map((r) => [r.episodio, r]));
  const contas: OrdemPorConta[] = [];
  for (const destino of input.destinos) {
    const faltando: number[] = [];
    const depois: number[] = [];
    for (let k = 1; k < input.episodio; k++) {
      const reg = byEp.get(k);
      const doDestino = (reg?.entries ?? []).filter((e) => e.destination === destino && !e.cancelled_at);
      // #15813: `failed` (publicador ou reconciliação, #15738) não está na conta: o episódio segue faltando.
      let hits = doDestino.filter((e) => e.status !== "failed");
      // #15655: sem registro, o destino que o timer do corte já tem autorizado conta como agendado no slot do corte.
      // Com um `failed` no destino o timer já rodou e não publicou: não volta a contar.
      if (!hits.length && !doDestino.length) hits = (reg?.timer ?? []).filter((e) => e.destination === destino);
      if (!hits.length) {
        faltando.push(k);
        continue;
      }
      const when = Math.min(...hits.map((e) => Date.parse(e.scheduled_at ?? e.at ?? "")).filter((t) => Number.isFinite(t)));
      if (Number.isFinite(when) && Number.isFinite(planned) && when > planned) depois.push(k);
    }
    if (faltando.length || depois.length) contas.push({ destino, faltando, depois });
  }
  const avisos = contas.map((c) =>
    [
      `ordem por conta (#15649): ${c.destino}`,
      c.faltando.length ? ` sem o${c.faltando.length > 1 ? "s" : ""} episódio${c.faltando.length > 1 ? "s" : ""} ${c.faltando.map((k) => `#${k}`).join(", ")}` : "",
      c.faltando.length && c.depois.length ? ";" : "",
      c.depois.length ? ` ${c.depois.map((k) => `#${k}`).join(", ")} agendado${c.depois.length > 1 ? "s" : ""} para depois do #${input.episodio}` : "",
      ` — o horário vai para o atrasado mais antigo e o #${input.episodio} sai depois dele`,
    ].join(""),
  );
  return { contas, avisos };
}

/** Pure (#15649): slugs de `data/cortes/` que são do episódio `k` da série (`{serie}-{k}` e `{serie}-{k}-v{M}`). */
export function serieEpisodeOfSlug(slug: string, preset: Pick<SeriePreset, "slug">): number | null {
  const m = new RegExp(`^${escapeRegex(preset.slug)}-(\\d{1,3})(?:-v\\d+)?$`).exec(slug);
  return m ? Number(m[1]) : null;
}
