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
 * Uso:
 *   npx tsx scripts/serie-vertical.ts [--serie SLUG] [--episodio N]
 *     [--date AAMMDD] [--at HH:MM] [--raiz-video DIR] [--aceitar-faltantes] [--copiar]
 *   npx tsx scripts/serie-vertical.ts --avulso --nome "Dica" --pasta "CONTEÚDOS/Quiz e dica"
 *     [--slug SLUG] [--date AAMMDD] [--at HH:MM] [--raiz-video DIR] [--aceitar-faltantes] [--copiar]
 *
 * Defaults (banner no stderr, nunca pergunta, #5321): série = a única do
 * config (com mais de uma, `--serie` é obrigatório); episódio = maior N já
 * autorizado em `data/cortes/{serie}-{N}` + 1; horário = `horario` do preset;
 * data = hoje em BRT se faltam 90 min para o horário, senão amanhã, e nunca no
 * dia do último vertical já autorizado em `data/cortes/` (1 por dia); raiz de
 * vídeo = `diaria-studio-video` ao lado do alvo do link `data/`; `--pasta` do
 * avulso relativa a ela (ou absoluta); slug do avulso = `{nome}-{AAMMDD}`.
 * Sem `--copiar`, o JSON lista em `copy_pending` as cópias ausentes ou de
 * outra versão (sha256).
 *
 * Exit: 0 plano pronto; 3 precisa do editor (export ausente ou ambíguo,
 * `needs_editor` no JSON); 1 erro (config, pasta, episódio sem tema).
 */
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, findUnknownFlags } from "./lib/cli-args.ts";
import { validateCorteSlug } from "./lib/diaria/short-corte.ts";
import {
  avulsoCorteSlug,
  captionsMissing,
  ctaExpired,
  defaultEpisodeDate,
  episodeCorteSlug,
  nextEpisodeNumber,
  parseSeriePreset,
  parseVerticalDefaults,
  planSerieEpisode,
  planVerticalAvulso,
  shellJoin,
  type SeriePreset,
  type VerticalPlan,
  type VerticalPublishCfg,
} from "./lib/diaria/serie-vertical.ts";

/** Raiz do repo (config e `data/` saem daqui, não do diretório corrente). */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const KNOWN_FLAGS = ["serie", "episodio", "avulso", "nome", "pasta", "slug", "date", "at", "raiz-video", "aceitar-faltantes", "copiar", "help", "h"];
const USAGE =
  "uso: serie-vertical.ts [--serie SLUG] [--episodio N] | --avulso --nome NOME --pasta DIR [--slug SLUG]; e [--date AAMMDD] [--at HH:MM] [--raiz-video DIR] [--aceitar-faltantes] [--copiar]";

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
  date: string | null;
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
      const j = JSON.parse(readFileSync(spec, "utf8")) as { publish_confirmed_at?: unknown; date?: unknown };
      out.push({
        slug: d.name,
        authorized: typeof j.publish_confirmed_at === "string",
        date: typeof j.date === "string" ? j.date : null,
        vertical: existsSync(join(cortesDir, d.name, "serie-captions.json")),
      });
    } catch (e) {
      console.error(`[aviso] ${spec} ilegível (${(e as Error).message}): conta como não autorizado`);
      out.push({ slug: d.name, authorized: false, date: null, unreadable: true, vertical: existsSync(join(cortesDir, d.name, "serie-captions.json")) });
    }
  }
  return out;
}

/**
 * Último vertical deste fluxo já autorizado em `data/cortes/` (pasta com
 * `serie-captions.json`), fora o próprio slug: 1 vertical por dia. Cortes de
 * outros fluxos (`guia-*`, agendados dias à frente) não empurram a data.
 */
function lastAuthorized(registered: RegisteredCorte[], exceptSlug: string | null): { slug: string; date: string } | null {
  const rs = registered.filter((r) => r.authorized && r.vertical && r.slug !== exceptSlug && r.date && /^\d{6}$/.test(r.date));
  if (!rs.length) return null;
  const last = rs.sort((a, b) => a.date!.localeCompare(b.date!)).at(-1)!;
  return { slug: last.slug, date: last.date! };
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
  const cortesDir = join(ROOT, "data", "cortes");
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
  const resolveAt = (cfg: VerticalPublishCfg) => {
    const at = atArg ?? cfg.horario;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) fail(`--at precisa ser HH:MM (recebido ${at})`);
    return at;
  };
  let dataBloqueadaPor: { slug: string; date: string } | null = null;
  const resolveDate = (at: string, exceptSlug: string | null) => {
    if (dateArg !== undefined) return dateArg;
    const last = lastAuthorized(registered, exceptSlug);
    const date = defaultEpisodeDate(new Date(), at, last?.date ?? null);
    if (last && date > last.date && defaultEpisodeDate(new Date(), at) <= last.date) dataBloqueadaPor = last;
    console.error(
      `Data não informada — assumindo ${date} às ${at} (BRT; 1 vertical por dia${last ? `, último autorizado: ${last.slug} em ${last.date}` : ""}). Passe --date AAMMDD para outra.`,
    );
    return date;
  };
  const acceptMissing = hasFlag(argv, "aceitar-faltantes");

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
      const at = resolveAt(cfg);
      const slugArg = getStringArg(argv, "slug", { example: "dica-261215" });
      if (slugArg !== undefined) {
        const bad = validateCorteSlug(slugArg);
        if (bad) fail(bad.replace("--corte", "--slug"));
      }
      const date = resolveDate(at, slugArg ?? null);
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
      const at = resolveAt(cfg);
      const slug = episodeCorteSlug(preset, episodio);
      const date = resolveDate(at, slug);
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
    }
  } catch (e) {
    fail((e as Error).message);
  }

  // --date explícito: avisar se o dia já tem outro vertical autorizado (1 por dia).
  const mesmoDia = registered.filter((r) => r.authorized && r.vertical && r.slug !== plan.slug && r.date === plan.date).map((r) => r.slug);
  if (mesmoDia.length) plan.avisos.push(`${plan.date} já tem vertical autorizado: ${mesmoDia.join(", ")}`);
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
    command_line: needsEditor ? null : shellJoin(plan.command),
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

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => fail((e as Error).message),
);
