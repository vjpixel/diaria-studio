/**
 * Confere se o review consolidado deixou arquivo no checkout principal (#15379).
 *
 * Uso (coordenador, standalone, cwd em qualquer ponto do repo):
 *
 *   npx tsx scripts/check-review-checkout-litter.ts snapshot --out {scratchpad}/review-snap-{N}.json
 *   ... dispatch do revisor da Fase 1.5 ...
 *   npx tsx scripts/check-review-checkout-litter.ts check --snapshot {scratchpad}/review-snap-{N}.json
 *
 * `snapshot` grava a foto do `git status --porcelain` do checkout PRINCIPAL
 * (resolvido pelo `.git` comum, #15121, mesmo com o cwd preso num worktree).
 * `check` compara a foto com o estado atual e lista o que apareceu ou mudou
 * de status no meio.
 *
 * Saídas:
 *   0 — nada novo no checkout
 *   1 — entrada(s) nova(s), listadas no stdout. NÃO apaga nada: o guard de
 *       `rm` do #6971 barra a limpeza e outra sessão concorrente pode ter
 *       criado o arquivo na mesma janela. O coordenador registra no relatório
 *       (item 39 de `context/overnight-coordinator-rules.md`).
 *   2 — erro de uso, de git ou de leitura da foto (nunca tratar como limpo)
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { resolveMainCheckoutRoot } from "./lib/main-checkout-root.ts";
import {
  findNewLitter,
  parsePorcelainZ,
  parseSnapshot,
  type PorcelainEntry,
} from "./lib/review-checkout-litter.ts";
refuseDryRunEntrypoint(import.meta.url, "check-review-checkout-litter.ts"); // #17821

function readStatus(repo: string): PorcelainEntry[] {
  const r = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: repo,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(`git status falhou em ${repo}: ${(r.stderr || r.error?.message || "").trim()}`);
  }
  return parsePorcelainZ(r.stdout);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "snapshot") {
      const out = flag(rest, "--out");
      if (!out) throw new Error("snapshot exige --out ARQUIVO");
      const repo = flag(rest, "--repo") ?? resolveMainCheckoutRoot();
      const entries = readStatus(repo);
      writeFileSync(resolve(out), JSON.stringify({ repo, entries }, null, 2));
      console.log(`foto gravada: ${entries.length} entrada(s) sujas em ${repo}`);
      return 0;
    }
    if (cmd === "check") {
      const snap = flag(rest, "--snapshot");
      if (!snap) throw new Error("check exige --snapshot ARQUIVO");
      const { repo, entries: before } = parseSnapshot(readFileSync(resolve(snap), "utf8"));
      const litter = findNewLitter(before, readStatus(repo));
      if (litter.length === 0) {
        console.log(`limpo: nada novo no checkout ${repo} desde a foto`);
        return 0;
      }
      console.log(`${litter.length} entrada(s) nova(s) no checkout ${repo} durante o review (#15379):`);
      for (const e of litter) console.log(`  ${e.status} ${e.path}`);
      console.log("Não apagar (guard #6971); registrar no relatório da rodada, item 39 das regras do coordenador.");
      return 1;
    }
    throw new Error(`subcomando desconhecido: ${cmd ?? "(nenhum)"} — use snapshot|check`);
  } catch (err) {
    console.error(`erro — ${(err as Error).message}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
