#!/usr/bin/env node
/**
 * scripts/social-followers-record.ts (#16966) — registro MANUAL de um total de
 * seguidores em `data/metrics/social-followers.jsonl`, com a origem do número.
 * Para rede sem coleta por API (TikTok, X) ou dia em que a coleta falhou.
 * Sem rede. Regravar o mesmo dia corrige: a última linha vence.
 *
 * Uso:
 *   npx tsx scripts/social-followers-record.ts --platform tiktok --count 232 \
 *     --origin "perfil @diar.ia.br, lido pelo editor" [--date 2026-12-31] [--dry-run]
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { applyCliAction, getArg, hasFlag, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { unixSecondsToBrtDate } from "./lib/beehiiv-publish-date.ts";
import { isValidPlatform, serializeSocialFollowerSample, SOCIAL_PLATFORMS, type SocialFollowerSample } from "./lib/social-followers.ts";
import { DEFAULT_OUTPUT_PATH } from "./social-followers-collect.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

export const CLI_SPEC: CliSpec = {
  script: "scripts/social-followers-record.ts",
  booleans: ["dry-run"],
  values: ["platform", "count", "origin", "date"],
  numeric: ["count"],
  usage:
    `uso: npx tsx scripts/social-followers-record.ts --platform <${SOCIAL_PLATFORMS.join("|")}> ` +
    `--count <n> --origin "<de onde saiu>" [--date AAAA-MM-DD] [--dry-run]`,
};

/** Valida o argv e monta a amostra; `error` explica o que faltou. @pure */
export function buildManualSample(argv: string[], now: Date): { sample: SocialFollowerSample } | { error: string } {
  const platform = getArg(argv, "platform");
  if (!isValidPlatform(platform)) return { error: `--platform deve ser um de: ${SOCIAL_PLATFORMS.join(", ")}` };
  const rawCount = getArg(argv, "count");
  if (!rawCount || !/^\d+$/.test(rawCount)) return { error: "--count deve ser um inteiro >= 0" };
  const followersCount = Number(rawCount);
  if (!Number.isSafeInteger(followersCount)) return { error: "--count deve ser um inteiro >= 0" };
  const origin = getArg(argv, "origin").trim();
  if (!origin) return { error: "--origin é obrigatório: de onde saiu o número" };
  const today = unixSecondsToBrtDate(Math.floor(now.getTime() / 1000));
  const date = getArg(argv, "date") || today;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return { error: `--date inválida: ${date}` };
  }
  if (date > today) return { error: `--date no futuro: ${date}` };
  return { sample: { date, platform, followersCount, source: "manual", origin } };
}

export function main(argv = process.argv.slice(2), outputPath = DEFAULT_OUTPUT_PATH, now = new Date()): number {
  const cli = applyCliAction(argv, CLI_SPEC);
  if (cli !== null) return cli;
  const built = buildManualSample(argv, now);
  if ("error" in built) {
    console.error(`ERRO: ${built.error}\n${CLI_SPEC.usage}`);
    return 1;
  }
  const line = serializeSocialFollowerSample(built.sample);
  if (hasFlag(argv, "dry-run")) {
    console.log(`dry-run, nada gravado: ${line}`);
    return 0;
  }
  const full = resolve(process.cwd(), outputPath);
  // `data/` é junction do Drive: criá-la aqui gravaria numa pasta local que ninguém lê.
  const dataDir = dirname(dirname(full));
  if (!existsSync(dataDir)) {
    console.error(`ERRO: ${dataDir} não existe (junction do Drive ausente ou cwd errado); nada gravado.`);
    return 1;
  }
  mkdirSync(dirname(full), { recursive: true });
  // Arquivo sem `\n` final colaria as duas linhas e perderia as duas.
  const needsBreak = existsSync(full) && !/(^|\n)$/.test(readFileSync(full, "utf8"));
  appendFileSync(full, `${needsBreak ? "\n" : ""}${line}\n`, "utf8");
  console.log(`OK gravado em ${full}: ${line}`);
  return 0;
}

if (isMainModule(import.meta.url)) {
  runCli(() => main());
}
