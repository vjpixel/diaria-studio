#!/usr/bin/env node
/**
 * scripts/serie-vertical.ts (#15382)
 *
 * Resolve o episódio do dia de uma série de verticais com versão por rede
 * (`publishing.series`, hoje "IA em 1 minuto") e imprime o plano para a skill
 * `/diaria-serie-vertical`: tema, exports por rede, cópias para a pasta do
 * corte e o comando do `publish-shorts.ts --corte` com `--video-for`,
 * `--captions-file`, autora do Instagram e comentário do YouTube. Não publica
 * nada; com `--copiar` copia os exports para `data/cortes/{slug}/` (o timer do
 * 300 só lê `data/`, #15322).
 *
 * Uso:
 *   npx tsx scripts/serie-vertical.ts [--serie ia-em-1-minuto] [--episodio N]
 *     [--date AAMMDD] [--at HH:MM] [--raiz-video DIR] [--aceitar-faltantes] [--copiar]
 *
 * Defaults (banner no stderr, nunca pergunta, #5321): série = a única do
 * config; episódio = maior N já autorizado em `data/cortes/{serie}-{N}` + 1;
 * horário = `horario` do preset; data = hoje em BRT se faltam 90 min para o
 * horário, senão amanhã, e nunca no dia do episódio anterior; raiz de vídeo =
 * `diaria-studio-video` ao lado do alvo do link `data/`. Sem `--copiar`, o
 * JSON lista em `copy_pending` as cópias ausentes ou de outra versão (sha256).
 *
 * Exit: 0 plano pronto; 3 precisa do editor (export ausente ou ambíguo,
 * `needs_editor` no JSON); 1 erro (config, pasta, episódio sem tema).
 */
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, findUnknownFlags } from "./lib/cli-args.ts";
import {
  captionsMissing,
  ctaExpired,
  defaultEpisodeDate,
  nextEpisodeNumber,
  parseSeriePreset,
  planSerieEpisode,
  shellJoin,
  type SeriePreset,
} from "./lib/diaria/serie-vertical.ts";

/** Raiz do repo (config e `data/` saem daqui, não do diretório corrente). */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const KNOWN_FLAGS = ["serie", "episodio", "date", "at", "raiz-video", "aceitar-faltantes", "copiar", "help", "h"];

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
      out.push({ slug: d.name, authorized: typeof j.publish_confirmed_at === "string", date: typeof j.date === "string" ? j.date : null });
    } catch (e) {
      console.error(`[aviso] ${spec} ilegível (${(e as Error).message}): conta como não autorizado`);
      out.push({ slug: d.name, authorized: false, date: null });
    }
  }
  return out;
}

function sha256File(path: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash("sha256");
    createReadStream(path).on("data", (c) => h.update(c)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });
}

async function main(argv: string[]): Promise<number> {
  if (hasFlag(argv, "help") || hasFlag(argv, "h")) {
    console.log("uso: serie-vertical.ts [--serie SLUG] [--episodio N] [--date AAMMDD] [--at HH:MM] [--raiz-video DIR] [--aceitar-faltantes] [--copiar]");
    return 0;
  }
  const unknown = findUnknownFlags(argv, KNOWN_FLAGS);
  if (unknown.length) fail(`flag desconhecida: ${unknown.join(", ")}`);

  const config = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")) as { publishing?: { series?: Record<string, unknown> } };
  const seriesKeys = Object.keys(config.publishing?.series ?? {}).filter((k) => !k.endsWith("_note"));
  let serieSlug = getStringArg(argv, "serie", { example: "ia-em-1-minuto" });
  if (!serieSlug) {
    if (seriesKeys.length !== 1) fail(`--serie obrigatório com ${seriesKeys.length} séries no config (${seriesKeys.join(", ") || "nenhuma"})`);
    serieSlug = seriesKeys[0]!;
  }
  let preset: SeriePreset;
  try {
    preset = parseSeriePreset(config, serieSlug);
  } catch (e) {
    fail((e as Error).message);
  }

  const cortesDir = join(ROOT, "data", "cortes");
  const registered = registeredCortes(cortesDir);
  const epArg = getStringArg(argv, "episodio", { example: "3" });
  let episodio: number;
  if (epArg !== undefined) {
    if (!/^\d+$/.test(epArg) || Number(epArg) < 1) fail(`--episodio precisa ser inteiro ≥ 1 (recebido ${epArg})`);
    episodio = Number(epArg);
  } else {
    episodio = nextEpisodeNumber(registered.filter((r) => r.authorized).map((r) => r.slug), preset);
    console.error(`Episódio não informado — assumindo #${episodio} (o seguinte ao último autorizado em data/cortes/). Passe --episodio N para outro.`);
    const pendentes = registered.filter((r) => !r.authorized && nextEpisodeNumber([r.slug], preset) - 1 > episodio);
    if (pendentes.length) console.error(`[aviso] registrados sem "pode publicar" depois dele: ${pendentes.map((r) => r.slug).join(", ")}`);
  }

  const at = getStringArg(argv, "at", { example: "12:00" }) ?? preset.horario;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) fail(`--at precisa ser HH:MM (recebido ${at})`);
  let date = getStringArg(argv, "date", { example: "261215" });
  if (date === undefined) {
    const prev = registered.find((r) => r.slug === `${preset.slug}-${episodio - 1}`);
    date = defaultEpisodeDate(new Date(), at, prev?.date ?? null);
    console.error(`Data não informada — assumindo ${date} às ${at} (BRT). Passe --date AAMMDD para outra.`);
  } else if (!/^\d{6}$/.test(date)) fail(`--date precisa ser AAMMDD (recebido ${date})`);

  let videoRoot: string;
  try {
    videoRoot = getStringArg(argv, "raiz-video", { example: '"I:/Meu Drive/diaria-studio-video"' }) ?? defaultVideoRoot();
  } catch (e) {
    fail(`raiz de vídeo não resolvida (${(e as Error).message}); passe --raiz-video`);
  }
  const serieDir = join(videoRoot, preset.pasta);
  const editadosDir = join(serieDir, "Editados");
  if (!existsSync(serieDir)) fail(`pasta da série não existe: ${serieDir}`);
  const names = listDir(serieDir);
  const editadosNames = existsSync(editadosDir) ? listDir(editadosDir) : [];

  const corteDir = join(cortesDir, `${preset.slug}-${episodio}`);
  let plan;
  try {
    plan = planSerieEpisode({
      preset,
      episodio,
      serieDir: serieDir.replace(/\\/g, "/"),
      names,
      editadosNames,
      date,
      at,
      corteDir: corteDir.replace(/\\/g, "/"),
      acceptMissing: hasFlag(argv, "aceitar-faltantes"),
    });
  } catch (e) {
    fail((e as Error).message);
  }

  const needsEditor = plan.missing.length > 0 || Object.keys(plan.ambiguous).length > 0;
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
      captions_missing = captionsMissing(preset, JSON.parse(readFileSync(plan.captionsFile, "utf8")));
    } catch (e) {
      fail(`${plan.captionsFile} ilegível: ${(e as Error).message}`);
    }
  }

  const out = {
    serie: preset.slug,
    nome: preset.nome,
    ...plan,
    cta: preset.cta,
    cta_expired: ctaExpired(preset, date),
    hashtags: preset.hashtags,
    instagram_author: preset.instagram_author,
    instagram_collab: preset.instagram_collab,
    copied,
    /** Cópias ausentes ou de outra versão (sha256 diferente): `--copiar` resolve. */
    copy_pending: copyStale,
    /** Destinos do preset sem legenda no captionsFile (`null` = arquivo ainda não escrito). */
    captions_missing,
    needs_editor: needsEditor,
    command_line: shellJoin(plan.command),
  };
  console.log(JSON.stringify(out, null, 2));
  if (needsEditor) {
    const parts = [
      ...(plan.missing.length ? [`sem export de ${plan.missing.join(", ")} em ${editadosDir}`] : []),
      ...Object.entries(plan.ambiguous).map(([r, f]) => `${r} ambíguo: ${(f ?? []).join(" | ")}`),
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
