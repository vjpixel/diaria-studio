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
 * config; episódio = maior N já em `data/cortes/{serie}-{N}` + 1; horário =
 * `horario` do preset; data = hoje em BRT se faltam 30 min para o horário,
 * senão amanhã; raiz de vídeo = `diaria-studio-video` ao lado do alvo do link
 * `data/`.
 *
 * Exit: 0 plano pronto; 3 precisa do editor (export ausente ou ambíguo,
 * `needs_editor` no JSON); 1 erro (config, pasta, episódio sem tema).
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getStringArg, hasFlag, findUnknownFlags } from "./lib/cli-args.ts";
import {
  ctaExpired,
  defaultEpisodeDate,
  nextEpisodeNumber,
  parseSeriePreset,
  planSerieEpisode,
  shellJoin,
  type SeriePreset,
} from "./lib/diaria/serie-vertical.ts";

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
  const data = realpathSync(resolve("data"));
  return join(dirname(data), "diaria-studio-video");
}

function registeredCorteSlugs(cortesDir: string): string[] {
  if (!existsSync(cortesDir)) return [];
  return readdirSync(cortesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(cortesDir, d.name, "corte.json")))
    .map((d) => d.name);
}

function main(argv: string[]): number {
  if (hasFlag(argv, "help") || hasFlag(argv, "h")) {
    console.log("uso: serie-vertical.ts [--serie SLUG] [--episodio N] [--date AAMMDD] [--at HH:MM] [--raiz-video DIR] [--aceitar-faltantes] [--copiar]");
    return 0;
  }
  const unknown = findUnknownFlags(argv, KNOWN_FLAGS);
  if (unknown.length) fail(`flag desconhecida: ${unknown.join(", ")}`);

  const config = JSON.parse(readFileSync(resolve("platform.config.json"), "utf8")) as { publishing?: { series?: Record<string, unknown> } };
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

  const cortesDir = resolve("data", "cortes");
  const epArg = getStringArg(argv, "episodio", { example: "3" });
  let episodio: number;
  if (epArg !== undefined) {
    if (!/^\d+$/.test(epArg) || Number(epArg) < 1) fail(`--episodio precisa ser inteiro ≥ 1 (recebido ${epArg})`);
    episodio = Number(epArg);
  } else {
    episodio = nextEpisodeNumber(registeredCorteSlugs(cortesDir), preset);
    console.error(`Episódio não informado — assumindo #${episodio} (o seguinte ao último em data/cortes/). Passe --episodio N para outro.`);
  }

  const at = getStringArg(argv, "at", { example: "12:00" }) ?? preset.horario;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) fail(`--at precisa ser HH:MM (recebido ${at})`);
  let date = getStringArg(argv, "date", { example: "261215" });
  if (date === undefined) {
    date = defaultEpisodeDate(new Date(), at);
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
  if (hasFlag(argv, "copiar") && !needsEditor) {
    mkdirSync(corteDir, { recursive: true });
    for (const c of plan.copies) {
      if (existsSync(c.to) && statSync(c.to).size === statSync(c.from).size) continue;
      copyFileSync(c.from, c.to);
      copied.push(c.to);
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
    copy_pending: hasFlag(argv, "copiar") ? [] : plan.copies.filter((c) => !existsSync(c.to)).map((c) => c.to),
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

process.exit(main(process.argv.slice(2)));
