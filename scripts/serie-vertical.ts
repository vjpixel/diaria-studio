#!/usr/bin/env node
/**
 * scripts/serie-vertical.ts (#15382, #15393)
 *
 * Resolve um vertical com versão por rede e imprime o plano para a skill
 * `/diaria-serie-vertical`: exports por rede, cópias para a pasta do corte e o
 * comando do `publish-shorts.ts --corte` com `--video-for`, `--captions-file`,
 * autora do Instagram e comentário do YouTube. Dois modos:
 *   - SÉRIE (`publishing.series.{slug}`): o episódio N, com tema pelo índice
 *     da pasta, slug `{serie}-{N}` e o CTA do episódio ou da série;
 *   - AVULSO (`--avulso --nome NOME --pasta DIR`): o trio `{NOME}_{Rede}_V{n}.mp4`
 *     de série nenhuma, com os defaults de `publishing.vertical_por_rede`.
 * Não publica nada; com `--copiar` copia os exports para `data/cortes/{slug}/`
 * (o timer do 300 só lê `data/`, #15322).
 *
 * Sem `--serie`, `--episodio` nem `--avulso` (#15401): modo FILA. Varre as
 * pastas de todas as séries e a raiz dos avulsos (`vertical_por_rede.avulsos_dir`)
 * atrás de trios prontos, tira o que já tem corte autorizado em `data/cortes/`
 * (slug do episódio ou sha256 do vídeo aprovado) e dá um dia por vídeo a
 * partir do primeiro livre, no horário do preset (miolo em
 * `scripts/lib/diaria/serie-vertical-fila.ts`). Cada item traz os `args` do
 * modo explícito para o plano. Exit 0 (fila, mesmo vazia) ou 1.
 *
 * Uso:
 *   npx tsx scripts/serie-vertical.ts [--date AAMMDD] [--at HH:MM] [--raiz-video DIR]   # fila
 *   npx tsx scripts/serie-vertical.ts [--serie SLUG] [--episodio N]
 *     [--date AAMMDD] [--at HH:MM] [--raiz-video DIR] [--aceitar-faltantes] [--copiar]
 *   npx tsx scripts/serie-vertical.ts --avulso --nome "Dica" --pasta "CONTEÚDOS/Quiz e dica"
 *     [--slug SLUG] [--date AAMMDD] [--at HH:MM] [--raiz-video DIR] [--aceitar-faltantes] [--copiar]
 *
 * Defaults (banner no stderr, nunca pergunta, #5321): série = a única do
 * config (com mais de uma, `--serie` é obrigatório); episódio = maior N já
 * autorizado em `data/cortes/{serie}-{N}` + 1; data e horário = o primeiro
 * horário da grade do preset (`horarios`, #15649; sem ela, `[horario]`) com
 * 90 min de folga e depois do último vertical já autorizado em `data/cortes/`
 * (1 por horário da grade; com grade de 1 horário, 1 por dia); episódio com
 * data prometida vencida ignora esse cursor e pega o primeiro horário livre,
 * também na grade geral (#18170); raiz de
 * vídeo = `diaria-studio-video` ao lado do alvo do link `data/`; `--pasta` do
 * avulso relativa a ela (ou absoluta); slug do avulso = `{nome}-{AAMMDD}`.
 * Sem `--copiar`, o JSON lista em `copy_pending` as cópias ausentes ou de
 * outra versão (sha256).
 *
 * Exit: 0 plano pronto; 3 precisa do editor (export ausente ou ambíguo,
 * `needs_editor` no JSON); 1 erro (config, pasta, episódio sem tema).
 */
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, findUnknownFlags } from "./lib/cli-args.ts";
import { CORTE_SPEC_FILE, corteAuthorizedDestinations, validateCorteSlug, type CorteSpec } from "./lib/diaria/short-corte.ts";
import { corteUnscheduledDestinations } from "./lib/diaria/corte-owner-watch.ts";
import { loadShortsConfig } from "./lib/diaria/short-video.ts";
import { listShortsRegistryFiles, readShortReplacements, type ShortReplacementRecord } from "./lib/diaria/shorts-published-store.ts";
import {
  avulsoCorteSlug,
  captionsMissing,
  ctaExpired,
  defaultEpisodeDate,
  defaultEpisodeSlot,
  episodeCorteSlug,
  episodeDate,
  generalGrade,
  lateEpisodeAviso,
  lateEpisodeSlots,
  isDatedSerieCorte,
  promisedReservations,
  addDaysAammdd,
  promisedSlotAvisos,
  slotOccupants,
  gradeSlotOnDate,
  nextEpisodeNumber,
  parseAvulsosDir,
  parseSeriePreset,
  parseVerticalDefaults,
  planSerieEpisode,
  planCommandOutput,
  planVerticalAvulso,
  brtNow,
  brtSlotIso,
  serieEpisodeOfSlug,
  serieEpisodeOrderByAccount,
  serieTimerScheduledEntries,
  type OrdemPorConta,
  type SerieEpisodePlan,
  type SerieEpisodioRegistro,
  type SerieRegistroEntry,
  type SeriePreset,
  type VerticalPlan,
  type VerticalPublishCfg,
} from "./lib/diaria/serie-vertical.ts";
import { buildVerticalQueue, readyEpisodeSlugs, type FilaDirListing, type FilaPublished, type FilaSerieSource } from "./lib/diaria/serie-vertical-fila.ts";

/** Raiz do repo (config e `data/` saem daqui, não do diretório corrente). */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const KNOWN_FLAGS = ["serie", "episodio", "avulso", "nome", "pasta", "slug", "date", "at", "raiz-video", "cortes-dir", "aceitar-faltantes", "copiar", "help", "h"];
const USAGE =
  "uso: serie-vertical.ts (sem --serie/--episodio/--avulso: fila automática) | [--serie SLUG] [--episodio N] | --avulso --nome NOME --pasta DIR [--slug SLUG]; e [--date AAMMDD] [--at HH:MM] [--raiz-video DIR] [--cortes-dir DIR] [--aceitar-faltantes] [--copiar]";

function fail(msg: string): never {
  console.error(`serie-vertical: ${msg}`);
  process.exit(1);
}

function listDir(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
}

/** Raiz `diaria-studio-video`: irmã do alvo real de `data/` (`…/Meu Drive/diaria-studio-data`). */
function defaultVideoRoot(): string {
  const data = realpathSync(join(ROOT, "data"));
  return join(dirname(data), "diaria-studio-video");
}

interface RegisteredCorte {
  slug: string;
  authorized: boolean;
  /** sha256 dos vídeos aprovados no "pode publicar" (#11912, #15310): a fila (#15401) tira o export igual. */
  approvedShas: string[];
  date: string | null;
  /** #15649: `hhmm` do `corte.json` (null = ausente: o dia inteiro conta como ocupado). */
  at: string | null;
  unreadable?: boolean;
  /** Corte deste fluxo: a skill grava o `serie-captions.json` na pasta (séries e avulsos). */
  vertical: boolean;
}

/** Cortes em `data/cortes/` com `corte.json` (ilegível conta como registrado sem autorização). */
function registeredCortes(cortesDir: string): RegisteredCorte[] {
  if (!existsSync(cortesDir)) return [];
  const out: RegisteredCorte[] = [];
  for (const d of readdirSync(cortesDir, { withFileTypes: true })) {
    const spec = join(cortesDir, d.name, "corte.json");
    if (!d.isDirectory() || !existsSync(spec)) continue;
    try {
      const j = JSON.parse(readFileSync(spec, "utf8")) as { publish_confirmed_at?: unknown; date?: unknown; hhmm?: unknown; publish_confirmed_content?: unknown };
      const authorized = typeof j.publish_confirmed_at === "string";
      out.push({
        slug: d.name,
        authorized,
        approvedShas: authorized ? approvedShas(j.publish_confirmed_content) : [],
        date: typeof j.date === "string" ? j.date : null,
        at: typeof j.hhmm === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(j.hhmm) ? j.hhmm : null,
        vertical: existsSync(join(cortesDir, d.name, "serie-captions.json")),
      });
    } catch (e) {
      console.error(`[aviso] ${spec} ilegível (${(e as Error).message}): conta como não autorizado`);
      out.push({ slug: d.name, authorized: false, approvedShas: [], date: null, at: null, unreadable: true, vertical: existsSync(join(cortesDir, d.name, "serie-captions.json")) });
    }
  }
  return out;
}

/** sha256 de `publish_confirmed_content` (vídeo padrão e o de cada destino). */
function approvedShas(content: unknown): string[] {
  if (!content || typeof content !== "object") return [];
  const c = content as { video_sha256?: unknown; videos_sha256?: unknown };
  const all = [c.video_sha256, ...(c.videos_sha256 && typeof c.videos_sha256 === "object" ? Object.values(c.videos_sha256 as Record<string, unknown>) : [])];
  return all.filter((x): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x));
}

/** sha256 síncrono em blocos (a fila só hasheia trio completo que o slug não tirou). */
function sha256FileSync(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const h = createHash("sha256");
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
    return h.digest("hex");
  } catch (e) {
    console.error(`[aviso] sha256 de ${path} falhou (${(e as Error).message}): o export fica na fila`);
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Arquivos de uma pasta com mtime (ms), caminho com `/`. */
function listingOf(dir: string): FilaDirListing {
  const names = listDir(dir);
  const mtimes: Record<string, number> = {};
  for (const n of names) {
    try {
      mtimes[n] = statSync(join(dir, n)).mtimeMs;
    } catch {
      mtimes[n] = 0;
    }
  }
  return { dir: dir.replace(/\\/g, "/"), names, mtimes };
}

/** O que já foi publicado, por slug e por sha256 (o critério da fila e do plano). */
function publishedOf(registered: RegisteredCorte[]): FilaPublished {
  const authorized = registered.filter((r) => r.authorized);
  return { slugs: new Set(authorized.map((r) => r.slug)), shas: new Set(authorized.flatMap((r) => r.approvedShas)) };
}

/** Listagens das pastas da série; `ausente` = a pasta que falta (fora da varredura). */
function serieSource(preset: SeriePreset, videoRoot: string): { source: FilaSerieSource; dirs: string[] } | { ausente: string; dirs: string[] } {
  const serieDir = join(videoRoot, preset.pasta);
  const exportsDir = preset.editados_dir ? join(serieDir, preset.editados_dir) : serieDir;
  const dirs = [serieDir, exportsDir];
  const ausente = dirs.find((d) => !existsSync(d));
  if (ausente) return { ausente, dirs };
  return { source: { preset, serieNames: listDir(serieDir), exports: listingOf(exportsDir) }, dirs };
}

const avisoPastaAusente = (slug: string, dir: string) => `série ${slug}: pasta não existe (${dir}), fora da varredura`;

/**
 * Último vertical deste fluxo já autorizado em `data/cortes/` (pasta com
 * `serie-captions.json`), fora o próprio slug: 1 vertical por horário da grade
 * (#15649). Cortes de outros fluxos (`guia-*`, agendados dias à frente) não
 * empurram a data, nem episódio de série com `data` no preset, em data
 * nenhuma (#18118: o horário dele conta só como ocupado). Sem `hhmm` no corte, `at` nulo = o dia inteiro.
 */
function lastAuthorized(registered: RegisteredCorte[], exceptSlug: string | null, presets: readonly SeriePreset[]): { slug: string; date: string; at: string | null } | null {
  const rs = verticaisAutorizados(registered).filter((r) => r.slug !== exceptSlug && !isDatedSerieCorte(presets, r.slug));
  if (!rs.length) return null;
  // Sem hora vem depois de qualquer hora do mesmo dia (ocupa o dia inteiro).
  const key = (r: RegisteredCorte) => `${r.date}${r.at ?? "99:99"}`;
  const last = rs.sort((a, b) => key(a).localeCompare(key(b))).at(-1)!;
  return { slug: last.slug, date: last.date, at: last.at };
}

/** Os cortes deste fluxo já autorizados e com data: os horários ocupados. */
function verticaisAutorizados(registered: RegisteredCorte[]): (RegisteredCorte & { date: string })[] {
  return registered.filter((r): r is RegisteredCorte & { date: string } => r.authorized && r.vertical && r.date !== null && /^\d{6}$/.test(r.date));
}

/**
 * Presets de todas as séries, para o cálculo de horário. Série com erro de
 * config vira aviso e fica de fora: não derruba o plano das outras (o plano
 * dela falha no `parseSeriePreset` próprio).
 */
function allPresets(config: { publishing?: { series?: Record<string, unknown> } }): { presets: SeriePreset[]; avisos: string[] } {
  const presets: SeriePreset[] = [];
  const avisos: string[] = [];
  for (const k of Object.keys(config.publishing?.series ?? {}).filter((k) => !k.endsWith("_note"))) {
    try {
      presets.push(parseSeriePreset(config, k));
    } catch (e) {
      avisos.push(`série ${k} com erro de config, fora do cálculo de horário: ${(e as Error).message}`);
    }
  }
  return { presets, avisos };
}

/** #18118: horários que a escolha automática pula (autorizados e datas prometidas), fora o próprio slug. */
function takenSlots(registered: RegisteredCorte[], presets: readonly SeriePreset[], exceptSlug: string | null): { slug: string; date: string; at: string | null }[] {
  const reservas = promisedReservations(presets, registered.filter((r) => r.authorized).map((r) => r.slug));
  return [...verticaisAutorizados(registered), ...reservas].filter((t) => t.slug !== exceptSlug);
}

/**
 * #15649: registro de cada episódio já registrado da série em `data/cortes/`,
 * unindo `{serie}-{k}` e `-v{M}`. #15655: lê todos os arquivos do registro
 * (`06-shorts-published*.json`: o principal, os dos timers e as cópias), sem a
 * entrada AGENDADA de um par destino/ID do `06-shorts-replaced.json` (como o
 * `readShortsRegistry`), e junta os destinos que o timer do corte já tem
 * autorizados (`serieTimerScheduledEntries`), que contam como agendados no
 * slot do corte enquanto o timer não dispara. Arquivo ilegível vira aviso: o
 * registro conta como ausente (o `corte.json`, como sem timer autorizado).
 */
function episodeRegistries(cortesDir: string, preset: SeriePreset, avisos: string[], timerDestinations: readonly string[]): SerieEpisodioRegistro[] {
  if (!existsSync(cortesDir)) return [];
  const byEp = new Map<number, SerieEpisodioRegistro>();
  for (const d of readdirSync(cortesDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const k = serieEpisodeOfSlug(d.name, preset);
    if (k === null) continue;
    const reg = byEp.get(k) ?? { episodio: k, slugs: [], entries: [] };
    reg.slugs.push(d.name);
    byEp.set(k, reg);
    const dir = join(cortesDir, d.name);
    const specFile = join(dir, CORTE_SPEC_FILE);
    if (existsSync(specFile)) {
      try {
        const j = JSON.parse(readFileSync(specFile, "utf8")) as Partial<CorteSpec>;
        const timer = serieTimerScheduledEntries({
          now: new Date(),
          authorized: typeof j.publish_confirmed_at === "string" && Array.isArray(j.publish_confirmed_destinations) ? corteAuthorizedDestinations(j as CorteSpec) : null,
          timerDestinations,
          date: typeof j.date === "string" ? j.date : "",
          hhmm: typeof j.hhmm === "string" ? j.hhmm : null,
        });
        if (timer.length) (reg.timer ??= []).push(...timer);
      } catch (e) {
        avisos.push(`ordem por conta (#15655): ${specFile} ilegível (${(e as Error).message}), o timer do episódio #${k} não conta`);
      }
    }
    let replaced: ShortReplacementRecord[];
    try {
      replaced = readShortReplacements(dir);
    } catch (e) {
      avisos.push(`ordem por conta (#15655): ${(e as Error).message}; o registro de ${d.name} conta como ausente`);
      continue;
    }
    for (const file of listShortsRegistryFiles(dir)) {
      try {
        const j = JSON.parse(readFileSync(file, "utf8")) as { entries?: unknown };
        if (!Array.isArray(j.entries)) throw new Error('sem lista "entries"');
        for (const e of j.entries as SerieRegistroEntry[]) {
          if (!e || typeof e.destination !== "string" || e.cancelled_at) continue;
          if (e.status === "scheduled" && replaced.some((r) => r.destination === e.destination && r.id === e.id)) continue;
          reg.entries.push(e);
        }
      } catch (e) {
        avisos.push(`ordem por conta (#15649): ${file} ilegível (${(e as Error).message}), o episódio #${k} conta como sem esse registro`);
      }
    }
  }
  return [...byEp.values()];
}

function sha256File(path: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash("sha256");
    createReadStream(path).on("data", (c) => h.update(c)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });
}

async function main(argv: string[]): Promise<number> {
  if (hasFlag(argv, "help") || hasFlag(argv, "h")) {
    console.log(USAGE);
    return 0;
  }
  const unknown = findUnknownFlags(argv, KNOWN_FLAGS);
  if (unknown.length) fail(`flag desconhecida: ${unknown.join(", ")}`);
  const avulso = hasFlag(argv, "avulso");
  if (avulso && (getStringArg(argv, "serie") !== undefined || getStringArg(argv, "episodio") !== undefined)) fail("--avulso não combina com --serie/--episodio");
  if (!avulso && ["nome", "pasta", "slug"].some((f) => getStringArg(argv, f) !== undefined)) fail("--nome/--pasta/--slug são do modo --avulso");

  const config = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")) as { publishing?: { series?: Record<string, unknown> } };
  const cortesDir = getStringArg(argv, "cortes-dir", { example: "data/cortes" }) ?? join(ROOT, "data", "cortes");
  const registered = registeredCortes(cortesDir);

  const atArg = getStringArg(argv, "at", { example: "12:00" });
  const dateArg = getStringArg(argv, "date", { example: "261215" });
  if (dateArg !== undefined && !/^\d{6}$/.test(dateArg)) fail(`--date precisa ser AAMMDD (recebido ${dateArg})`);
  let videoRoot: string;
  try {
    videoRoot = getStringArg(argv, "raiz-video", { example: '"I:/Meu Drive/diaria-studio-video"' }) ?? defaultVideoRoot();
  } catch (e) {
    fail(`raiz de vídeo não resolvida (${(e as Error).message}); passe --raiz-video`);
  }
  if (atArg !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(atArg)) fail(`--at precisa ser HH:MM (recebido ${atArg})`);
  let dataBloqueadaPor: { slug: string; date: string; at: string | null } | null = null;
  let seriesLidas: ReturnType<typeof allPresets> | null = null;
  const series = () => (seriesLidas ??= allPresets(config));
  /**
   * #15649: data e horário do vertical. `--at` explícito segue o modo antigo
   * (1 por dia naquele horário); sem `--at`, o primeiro horário livre da grade
   * (`horarios`) depois do último autorizado.
   */
  const resolveSlot = (cfg: VerticalPublishCfg, exceptSlug: string | null): { date: string; at: string } => {
    const { presets } = series();
    const last = lastAuthorized(registered, exceptSlug, presets);
    const taken = takenSlots(registered, presets, exceptSlug);
    /** O corte que ocupa o horário que sairia sem nada no caminho. */
    const ocupante = (date: string, at: string) => verticaisAutorizados(registered).find((r) => r.slug !== exceptSlug && r.date === date && (r.at === null || r.at === at));
    const prev = last ? { date: last.date, at: last.at } : null;
    const lastTxt = last ? `, último autorizado: ${last.slug} em ${last.date}${last.at ? ` ${last.at}` : ""}` : "";
    if (atArg !== undefined) {
      if (dateArg !== undefined) return { date: dateArg, at: atArg };
      let date = defaultEpisodeDate(new Date(), atArg, last?.date ?? null);
      while (slotOccupants(taken, date, atArg, "").length) date = addDaysAammdd(date, 1);
      const base = defaultEpisodeDate(new Date(), atArg);
      if (date !== base) dataBloqueadaPor = ocupante(base, atArg) ?? (last && base <= last.date ? last : null);
      console.error(`Data não informada — assumindo ${date} às ${atArg} (BRT; --at explícito: 1 vertical por dia${lastTxt}). Passe --date AAMMDD para outra.`);
      return { date, at: atArg };
    }
    if (dateArg !== undefined) {
      const at = gradeSlotOnDate(dateArg, cfg.horarios, prev, taken);
      if (cfg.horarios.length > 1) console.error(`Horário não informado — assumindo ${at} de ${dateArg} (grade ${cfg.horarios.join(" e ")} BRT${lastTxt}). Passe --at HH:MM para outro.`);
      return { date: dateArg, at };
    }
    const slot = defaultEpisodeSlot(new Date(), cfg.horarios, prev, taken);
    const livre = defaultEpisodeSlot(new Date(), cfg.horarios, null);
    if (slot.date !== livre.date || slot.at !== livre.at) dataBloqueadaPor = ocupante(livre.date, livre.at) ?? last;
    console.error(
      `Data não informada — assumindo ${slot.date} às ${slot.at} (BRT; grade ${cfg.horarios.join(" e ")}, 1 vertical por horário${lastTxt}). Passe --date AAMMDD e --at HH:MM para outro.`,
    );
    return slot;
  };
  const acceptMissing = hasFlag(argv, "aceitar-faltantes");

  // #15401: sem --serie/--episodio/--avulso, a fila automática.
  if (!avulso && getStringArg(argv, "serie") === undefined && getStringArg(argv, "episodio") === undefined) {
    if (hasFlag(argv, "copiar") || acceptMissing) fail("--copiar/--aceitar-faltantes são do plano de um vertical: rode com os args do item da fila");
    return runQueue(config, videoRoot!, registered, { at: atArg, startDate: dateArg });
  }

  let cfg: VerticalPublishCfg;
  let preset: SeriePreset | null = null;
  let plan: VerticalPlan;
  let exportsDir: string;
  let corteDir: string;
  try {
    if (avulso) {
      cfg = parseVerticalDefaults(config);
      const nome = getStringArg(argv, "nome", { example: '"Dica"' });
      const pastaArg = getStringArg(argv, "pasta", { example: '"CONTEÚDOS/Quiz e dica"' });
      if (!nome?.trim()) fail("--avulso precisa de --nome (o trecho antes de _{Rede}_V{n}.mp4)");
      if (!pastaArg) fail("--avulso precisa de --pasta (relativa à raiz de vídeo, ou absoluta)");
      exportsDir = isAbsolute(pastaArg) ? pastaArg : join(videoRoot, pastaArg);
      if (!existsSync(exportsDir)) fail(`pasta não existe: ${exportsDir}`);
      const slugArg = getStringArg(argv, "slug", { example: "dica-261215" });
      if (slugArg !== undefined) {
        const bad = validateCorteSlug(slugArg);
        if (bad) fail(bad.replace("--corte", "--slug"));
      }
      const { date, at } = resolveSlot(cfg, slugArg ?? null);
      const slug = slugArg ?? avulsoCorteSlug(nome, date);
      // Slug no espaço de uma série ({serie}-{N}) sobrescreveria as cópias e o corte.json do episódio.
      const seriesSlugs = Object.keys(config.publishing?.series ?? {}).filter((k) => !k.endsWith("_note"));
      const clash = seriesSlugs.find((sl) => slug === sl || new RegExp(`^${sl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d+$`).test(slug));
      if (clash) fail(`slug ${slug} cai no espaço da série ${clash} ({serie}-{N}); passe --slug com outro nome`);
      const badSlug = validateCorteSlug(slug);
      if (badSlug) fail(`${badSlug}; passe --slug mais curto`);
      if (!slugArg) console.error(`Slug não informado — assumindo ${slug}. Passe --slug para outro.`);
      corteDir = join(cortesDir, slug);
      plan = planVerticalAvulso({
        cfg,
        nome: nome.trim(),
        slug,
        dir: exportsDir.replace(/\\/g, "/"),
        names: listDir(exportsDir),
        date,
        at,
        corteDir: corteDir.replace(/\\/g, "/"),
        acceptMissing,
      });
    } else {
      const seriesKeys = Object.keys(config.publishing?.series ?? {}).filter((k) => !k.endsWith("_note"));
      let serieSlug = getStringArg(argv, "serie", { example: "ia-em-1-minuto" });
      if (!serieSlug) {
        if (seriesKeys.length !== 1) fail(`--serie obrigatório com ${seriesKeys.length} séries no config (${seriesKeys.join(", ") || "nenhuma"}); vertical de série nenhuma: --avulso`);
        serieSlug = seriesKeys[0]!;
      }
      preset = parseSeriePreset(config, serieSlug);
      cfg = preset;
      const epArg = getStringArg(argv, "episodio", { example: "3" });
      let episodio: number;
      if (epArg !== undefined) {
        if (!/^\d+$/.test(epArg) || Number(epArg) < 1) fail(`--episodio precisa ser inteiro ≥ 1 (recebido ${epArg})`);
        episodio = Number(epArg);
      } else {
        const p = preset;
        episodio = nextEpisodeNumber(registered.filter((r) => r.authorized).map((r) => r.slug), p);
        console.error(`Episódio não informado — assumindo #${episodio} (o seguinte ao último autorizado em data/cortes/). Passe --episodio N para outro.`);
        const pendentes = registered.filter((r) => !r.authorized && nextEpisodeNumber([r.slug], p) - 1 > episodio);
        if (pendentes.length) console.error(`[aviso] registrados sem "pode publicar" depois dele: ${pendentes.map((r) => r.slug).join(", ")}`);
      }
      const serieDir = join(videoRoot, preset.pasta);
      if (!existsSync(serieDir)) fail(`pasta da série não existe: ${serieDir}`);
      exportsDir = preset.editados_dir ? join(serieDir, preset.editados_dir) : serieDir;
      if (!existsSync(exportsDir)) fail(`pasta dos exports não existe: ${exportsDir} (editados_dir "${preset.editados_dir}")`);
      const names = listDir(serieDir);
      const slug = episodeCorteSlug(preset, episodio);
      // #18118: sem --date, vale a data prometida do episódio (se não passou).
      const prometida = episodeDate(preset, episodio);
      const hoje = brtNow(new Date()).aammdd;
      let slot: { date: string; at: string };
      let avisosData: string[] = [];
      if (dateArg === undefined && prometida !== null && prometida >= hoje) {
        const { presets } = series();
        const last = lastAuthorized(registered, slug, presets);
        slot = { date: prometida, at: atArg ?? gradeSlotOnDate(prometida, cfg.horarios, last ? { date: last.date, at: last.at } : null, takenSlots(registered, presets, slug)) };
        avisosData = promisedSlotAvisos(prometida, slot.at, new Date());
        console.error(`Data não informada — assumindo ${slot.date} às ${slot.at} (BRT; data do episódio #${episodio} em episodios). Passe --date AAMMDD para outra.`);
      } else if (dateArg === undefined && prometida !== null) {
        // #18170: data vencida não segue o cursor dos demais (mesmo cálculo da fila).
        // #18182: inclusive quais episódios datados, vencidos ou não, têm vídeo pronto.
        const { presets } = series();
        // Só série com episódio datado entra: as outras não mudam o horário do atrasado.
        const datados = presets.filter((p) => Object.keys(p.episodios).some((n) => episodeDate(p, Number(n)) !== null));
        const fontes = datados.map((p) => ({ slug: p.slug, ...serieSource(p, videoRoot) }));
        avisosData = fontes.flatMap((f) => ("ausente" in f ? [avisoPastaAusente(f.slug, f.ausente)] : []));
        const prontos = readyEpisodeSlugs({
          series: fontes.flatMap((f) => ("source" in f ? [f.source] : [])),
          published: publishedOf(registered),
          shaOf: sha256FileSync,
          interessa: (p, n) => episodeDate(p, n) !== null,
        });
        slot = lateEpisodeSlots({
          now: new Date(),
          prontos,
          presets,
          geral: generalGrade(parseVerticalDefaults(config).horarios, presets),
          authorizedSlugs: registered.filter((r) => r.authorized).map((r) => r.slug),
          occupied: verticaisAutorizados(registered).filter((r) => r.slug !== slug),
          at: atArg,
          replanejar: { serie: preset.slug, episodio },
        }).get(slug)!;
        console.error(`Data não informada — assumindo ${slot.date} às ${slot.at} (BRT; episódio #${episodio} atrasado, primeiro horário livre). Passe --date AAMMDD e --at HH:MM para outro.`);
      } else {
        slot = resolveSlot(cfg, slug);
        // A fila manda `--date`/`--at` nos args: a data prometida de hoje ainda pede o aviso de horário.
        if (prometida !== null && dateArg === prometida && prometida >= hoje) avisosData = promisedSlotAvisos(prometida, slot.at, new Date());
        else if (prometida !== null && prometida >= hoje) avisosData = [`--date explícito: data prometida ${prometida} ignorada`];
      }
      const { date, at } = slot;
      if (prometida !== null && prometida < hoje) {
        const authorizedSlugs = registered.filter((r) => r.authorized).map((r) => r.slug);
        avisosData.push(lateEpisodeAviso({ now: new Date(), preset, episodio, date, at, assumido: dateArg === undefined, authorizedSlugs, occupied: verticaisAutorizados(registered) }));
      }
      corteDir = join(cortesDir, slug);
      plan = planSerieEpisode({
        preset,
        episodio,
        serieDir: serieDir.replace(/\\/g, "/"),
        names,
        editadosNames: preset.editados_dir ? listDir(exportsDir) : names,
        date,
        at,
        corteDir: corteDir.replace(/\\/g, "/"),
        acceptMissing,
      });
      plan.avisos.push(...avisosData);
    }
  } catch (e) {
    fail((e as Error).message);
  }

  // Série com erro de config (fora do cálculo de horário) aparece no gate.
  plan!.avisos.push(...series().avisos);
  // --date/--at explícitos: avisar se o horário já tem outro vertical autorizado
  // (#15649: 1 por horário da grade; corte sem `hhmm` ocupa o dia inteiro).
  const mesmoHorario = slotOccupants(verticaisAutorizados(registered), plan.date, plan.at, plan.slug);
  if (mesmoHorario.length) plan.avisos.push(`${plan.date} ${plan.at} já tem vertical autorizado: ${mesmoHorario.join(", ")}`);
  // #15649: ordem dos episódios por conta (alerta; o gate mostra).
  let ordemPorConta: OrdemPorConta[] | null = null;
  if (preset) {
    const ordem = serieEpisodeOrderByAccount({
      episodio: (plan as SerieEpisodePlan).episodio,
      destinos: cfg!.destinos,
      plannedAt: brtSlotIso(plan.date, plan.at),
      // #15655: os destinos que o timer do corte publica (o mesmo `enabled` do timer); timer desligado = nenhum.
      anteriores: episodeRegistries(cortesDir, preset, plan.avisos, loadShortsConfig(config).corteViaTimer ? corteUnscheduledDestinations(config) : []),
    });
    ordemPorConta = ordem.contas;
    plan.avisos.push(...ordem.avisos);
  }
  for (const a of plan.avisos) console.error(`[aviso] ${a}`);
  // corte.json ilegível pode esconder um episódio já publicado (o padrão voltaria nele): o editor confere.
  const cortesIlegiveis = registered.filter((r) => r.unreadable).map((r) => r.slug);
  const needsEditor = plan.missing.length > 0 || Object.keys(plan.ambiguous).length > 0 || cortesIlegiveis.length > 0;
  const copied: string[] = [];
  const copyStale: string[] = [];
  if (!needsEditor) {
    // O nome da cópia é fixo ({slug}--{rede}.mp4) seja qual for o V{n}: só o sha256 diz se é a versão atual.
    try {
      for (const c of plan.copies) {
        const same = existsSync(c.to) && (await sha256File(c.to)) === (await sha256File(c.from));
        if (same) continue;
        if (!hasFlag(argv, "copiar")) {
          copyStale.push(c.to);
          continue;
        }
        mkdirSync(corteDir, { recursive: true });
        copyFileSync(c.from, c.to);
        copied.push(c.to);
      }
    } catch (e) {
      console.log(JSON.stringify({ copied, error: (e as Error).message }, null, 2));
      fail(`cópia para ${corteDir} falhou: ${(e as Error).message}`);
    }
  }
  let captions_missing: string[] | null = null;
  if (existsSync(plan.captionsFile)) {
    try {
      captions_missing = captionsMissing(cfg, JSON.parse(readFileSync(plan.captionsFile, "utf8")));
    } catch (e) {
      fail(`${plan.captionsFile} ilegível: ${(e as Error).message}`);
    }
  }

  const out = {
    modo: avulso ? "avulso" : "serie",
    serie: preset?.slug ?? null,
    nome: preset?.nome ?? plan.label,
    ...plan,
    cta_expired: ctaExpired(plan, plan.date),
    /** #15649: por destino, episódios anteriores que faltam nele ou saem depois deste (`null` = avulso). */
    ordem_por_conta: ordemPorConta,
    hashtags: cfg.hashtags,
    instagram_author: cfg.instagram_author,
    instagram_collab: cfg.instagram_collab,
    copied,
    /** Cópias ausentes ou de outra versão (sha256 diferente): `--copiar` resolve. */
    copy_pending: copyStale,
    /** Destinos sem legenda no captionsFile (`null` = arquivo ainda não escrito). */
    captions_missing,
    /** `corte.json` ilegíveis em data/cortes/ (bloqueiam: podem esconder um vertical já publicado). */
    cortes_ilegiveis: cortesIlegiveis,
    /** Corte autorizado que empurrou a data padrão (1 vertical por dia). */
    data_bloqueada_por: dataBloqueadaPor,
    needs_editor: needsEditor,
    // #15408: com o editor pendente, `command` (o array que a skill usa) sai null como o `command_line`.
    ...planCommandOutput(plan.command, needsEditor),
  };
  console.log(JSON.stringify(out, null, 2));
  if (needsEditor) {
    const parts = [
      ...(plan.missing.length ? [`sem export de ${plan.missing.join(", ")} em ${exportsDir} (nome esperado: ${plan.expectedName})`] : []),
      ...Object.entries(plan.ambiguous).map(([r, f]) => `${r} ambíguo: ${(f ?? []).join(" | ")}`),
      ...(cortesIlegiveis.length ? [`corte.json ilegível em data/cortes/: ${cortesIlegiveis.join(", ")}`] : []),
    ];
    console.error(`serie-vertical: precisa do editor — ${parts.join("; ")}`);
    return 3;
  }
  return 0;
}

/** Modo fila (#15401): varre séries e avulsos, imprime a fila em JSON. */
function runQueue(
  config: { publishing?: { series?: Record<string, unknown> } },
  videoRoot: string,
  registered: RegisteredCorte[],
  opts: { at?: string; startDate?: string },
): number {
  const norm = (p: string) => resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  let cfg: VerticalPublishCfg;
  let avulsosDir: string | null;
  const series: FilaSerieSource[] = [];
  const avisos: string[] = [];
  const pastasDeSerie = new Set<string>();
  try {
    cfg = parseVerticalDefaults(config);
    avulsosDir = parseAvulsosDir(config);
    for (const slug of Object.keys(config.publishing?.series ?? {}).filter((k) => !k.endsWith("_note"))) {
      const fonte = serieSource(parseSeriePreset(config, slug), videoRoot);
      for (const d of fonte.dirs) pastasDeSerie.add(norm(d));
      if ("source" in fonte) series.push(fonte.source);
      else avisos.push(avisoPastaAusente(slug, fonte.ausente));
    }
  } catch (e) {
    fail((e as Error).message);
  }
  const avulsoDirs: FilaDirListing[] = [];
  if (avulsosDir) {
    const root = isAbsolute(avulsosDir) ? avulsosDir : join(videoRoot, avulsosDir);
    if (!existsSync(root)) avisos.push(`raiz dos avulsos não existe: ${root}`);
    else {
      // A raiz e as subpastas diretas que não são de série (as de série já entram pela série).
      const dirs = [root, ...readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(root, d.name))];
      for (const d of dirs) if (!pastasDeSerie.has(norm(d))) avulsoDirs.push(listingOf(d));
    }
  } else avisos.push("publishing.vertical_por_rede.avulsos_dir ausente: avulsos fora da varredura");

  const authorized = registered.filter((r) => r.authorized);
  const { presets } = allPresets(config);
  const last = lastAuthorized(registered, null, presets);
  const fila = buildVerticalQueue({
    cfg: cfg!,
    series,
    avulsoDirs,
    published: publishedOf(registered),
    shaOf: sha256FileSync,
    now: new Date(),
    lastAuthorizedDate: last?.date ?? null,
    lastAuthorizedAt: last?.at ?? null,
    occupied: verticaisAutorizados(registered),
    reserved: promisedReservations(presets, authorized.map((r) => r.slug)),
    presets,
    at: opts.at,
    startDate: opts.startDate,
  });
  const cortesIlegiveis = registered.filter((r) => r.unreadable).map((r) => r.slug);
  // corte.json ilegível pode esconder um vertical já publicado (voltaria para a fila): o gate mostra.
  if (cortesIlegiveis.length) avisos.push(`corte.json ilegível em data/cortes/ (pode esconder vertical já publicado): ${cortesIlegiveis.join(", ")}`);
  const out = { modo: "fila", ...fila, avisos: [...avisos, ...fila.avisos], ultimo_autorizado: last, cortes_ilegiveis: cortesIlegiveis };
  for (const a of out.avisos) console.error(`[aviso] ${a}`);
  const primeiro = [...fila.itens].sort((a, b) => `${a.date}${a.at}`.localeCompare(`${b.date}${b.at}`))[0];
  console.error(
    `Fila: ${fila.itens.length} vertical(is)${primeiro ? ` a partir de ${primeiro.date} às ${primeiro.at}` : ""}; ${fila.fora.length} fora, ${fila.publicados.length} já publicado(s).`,
  );
  console.log(JSON.stringify(out, null, 2));
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => fail((e as Error).message),
);
