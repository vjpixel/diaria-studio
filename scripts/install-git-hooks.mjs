#!/usr/bin/env node
// scripts/install-git-hooks.mjs (#16378)
//
// Copia `scripts/hooks/<nome>` para o diretório de hooks COMUM do repo (vale
// para o checkout principal e todos os worktrees). Roda no `prepare` do
// package.json (todo `npm ci`), então o pre-push de segredos arma sozinho.
// Fail-soft: nunca derruba a instalação, e nunca sobrescreve um hook que não
// seja nosso.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Assinatura que identifica um hook instalado por este repo. */
const OURS = /diaria-hook|check-master-direct-commit|seed\/sources\.csv/;

/** `installed` | `unchanged` | `foreign` (hook de terceiro, intocado). */
export function installHook(name, hooksDir, srcDir) {
  const src = readFileSync(join(srcDir, name), "utf8").replace(/\r\n/g, "\n");
  const dst = join(hooksDir, name);
  if (existsSync(dst)) {
    const current = readFileSync(dst, "utf8");
    if (current === src) return "unchanged";
    if (!OURS.test(current)) return "foreign";
  }
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(dst, src);
  chmodSync(dst, 0o755);
  return "installed";
}

export function main(
  names = process.argv.slice(2),
  root = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
  { warn = console.warn } = {},
) {
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const common = git("rev-parse", "--git-common-dir");
  if (common.status !== 0) {
    const why = (common.stderr || common.error?.message || "").trim();
    warn(`Hooks não instalados: git rev-parse falhou (${why}). O push sai SEM checagem de segredo.`);
    return;
  }
  const hooksDir = join(resolve(root, common.stdout.trim()), "hooks");
  const custom = git("config", "--path", "--get", "core.hooksPath").stdout?.trim();
  if (custom && resolve(root, custom) !== hooksDir) {
    warn(
      `core.hooksPath aponta para ${custom}: o git não vai rodar os hooks de ${hooksDir}. ` +
        "Rode `git config --unset core.hooksPath` ou chame scripts/hooks/pre-push a partir do seu hook.",
    );
  }
  for (const name of names) {
    try {
      const r = installHook(name, hooksDir, join(root, "scripts", "hooks"));
      if (r === "installed") console.log(`Hook ${name} instalado.`);
      if (r === "foreign") warn(`Hook ${name} já existe e não é deste repo: mantido como está.`);
    } catch (err) {
      warn(`Hook ${name} não instalado: ${err?.message ?? err}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // #17821: import dinâmico, para quem só importa `main` não carregar TypeScript.
  (await import("./lib/cli-args.ts")).refuseDryRunEntrypoint(import.meta.url, "install-git-hooks.mjs");
  main();
}
