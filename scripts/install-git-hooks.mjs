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

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const git = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" });
  if (git.status !== 0) return; // fora de um repo git
  const hooksDir = join(resolve(root, git.stdout.trim()), "hooks");
  for (const name of process.argv.slice(2)) {
    try {
      const r = installHook(name, hooksDir, join(root, "scripts", "hooks"));
      if (r === "installed") console.log(`Hook ${name} instalado.`);
      if (r === "foreign") console.warn(`Hook ${name} já existe e não é deste repo: mantido como está.`);
    } catch (err) {
      console.warn(`Hook ${name} não instalado: ${err?.message ?? err}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
