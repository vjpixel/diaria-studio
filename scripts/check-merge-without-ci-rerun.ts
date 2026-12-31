#!/usr/bin/env npx tsx
/**
 * check-merge-without-ci-rerun.ts (#18017)
 *
 * A `master` andou depois da base validada: esta PR pode mergear sem repetir a
 * CI? Regras, lista do que conta como doc e o risco aceito (teste que lê docs
 * quebrar na `master`) em `scripts/lib/merge-docs-only-gate.ts`.
 *
 * Somente leitura: nunca mergeia nem atualiza branch (o `git fetch` só traz
 * objetos). Só para PR do `vjpixel/diaria-studio` contra a `master`.
 *
 * Uso:
 *   npx tsx scripts/check-merge-without-ci-rerun.ts --pr N --head SHA40 --validated-base SHA40
 *
 * Saída: uma linha JSON `{ verdict, pr, head, validatedBase, currentBase, reasons }`.
 * Exit 0 = `dispensa`; 1 = `nao-dispensa` (repetir a atualização e a CI);
 * 2 = `erro` (uso, `gh`/`git`, SHA ausente). Só o 0 dispensa.
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { gitEnv } from "./lib/git-env.ts";
import { diffRefusals, parseRawDiff } from "./lib/merge-docs-only-gate.ts";
import { evaluatePrChecksGate } from "./lib/pr-checks-gate.ts";

const REPO = "vjpixel/diaria-studio";
const BASE = "master";
/** `gh pr view` pede os checks em páginas de 100; lista cheia pode estar cortada. */
const ROLLUP_PAGE = 100;
const SHA40_RE = /^[0-9a-f]{40}$/;

export interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}
export type Runner = (cmd: "git" | "gh", args: string[]) => Run;

export interface Result {
  verdict: "dispensa" | "nao-dispensa" | "erro";
  pr: number | null;
  head: string;
  validatedBase: string;
  currentBase: string | null;
  reasons: string[];
}

export const EXIT_CODES = { dispensa: 0, "nao-dispensa": 1, erro: 2 } as const;

export function runGate(
  pr: number,
  head: string,
  validatedBase: string,
  run: Runner,
  parse?: Parameters<typeof diffRefusals>[3],
): Result {
  let currentBase: string | null = null;
  const done = (verdict: Result["verdict"], reasons: string[]): Result => ({
    verdict,
    pr,
    head,
    validatedBase,
    currentBase,
    reasons,
  });
  const ok = (cmd: "git" | "gh", args: string[]): string => {
    const r = run(cmd, args);
    if (r.status !== 0) throw new Error(`${cmd} ${args[0]} falhou: ${r.stderr.trim() || `exit ${r.status}`}`);
    return r.stdout;
  };
  const isAncestor = (a: string, b: string): boolean => {
    const r = run("git", ["merge-base", "--is-ancestor", a, b]);
    if (r.status === 0) return true;
    if (r.status === 1) return false;
    throw new Error(`git merge-base --is-ancestor falhou: ${r.stderr.trim()}`);
  };

  try {
    const view = JSON.parse(
      ok("gh", ["pr", "view", String(pr), "-R", REPO, "--json", "state,headRefOid,baseRefName,statusCheckRollup,mergeable,commits"]),
    ) as {
      state?: unknown;
      headRefOid?: unknown;
      baseRefName?: unknown;
      statusCheckRollup?: unknown;
      mergeable?: unknown;
      commits?: unknown;
    };
    if (view.state !== "OPEN") return done("nao-dispensa", [`PR não está aberta (state: ${String(view.state)})`]);
    if (view.baseRefName !== BASE) return done("nao-dispensa", [`PR mira "${String(view.baseRefName)}", não ${BASE}`]);
    if (view.headRefOid !== head) return done("nao-dispensa", [`HEAD atual da PR é ${String(view.headRefOid)}, não o informado`]);
    if (Array.isArray(view.statusCheckRollup) && view.statusCheckRollup.length >= ROLLUP_PAGE) {
      return done("nao-dispensa", [`lista de checks possivelmente truncada (${view.statusCheckRollup.length})`]);
    }
    const commits = Array.isArray(view.commits) ? (view.commits as { committedDate?: unknown }[]) : [];
    const committedAt = commits.at(-1)?.committedDate;
    const checks = evaluatePrChecksGate(view.statusCheckRollup, {
      mergeable: typeof view.mergeable === "string" ? view.mergeable : null,
      headCommittedAt: typeof committedAt === "string" ? committedAt : null,
    });
    if (checks.verdict === "error") return done("erro", [checks.reason]);
    if (checks.verdict !== "pass") return done("nao-dispensa", [`CI do HEAD não está verde: ${checks.reason}`]);
    if (view.mergeable === "CONFLICTING") return done("nao-dispensa", ["PR em conflito com a base"]);

    const remote = ok("git", ["ls-remote", "origin", `refs/heads/${BASE}`]).split("\t")[0];
    if (!SHA40_RE.test(remote)) return done("erro", [`SHA remoto de ${BASE} ausente`]);
    currentBase = remote;
    ok("git", ["fetch", "--no-tags", "--quiet", "--no-write-fetch-head", "origin", remote, head]);
    for (const sha of [validatedBase, remote, head]) ok("git", ["cat-file", "-e", `${sha}^{commit}`]);

    if (!isAncestor(validatedBase, remote)) return done("nao-dispensa", [`o SHA validado não é ancestral da ${BASE} atual`]);
    if (!isAncestor(validatedBase, head)) {
      return done("nao-dispensa", ["o SHA validado não é ancestral do HEAD: a CI desse HEAD não o cobriu"]);
    }
    const mergeBases = ok("git", ["merge-base", "--all", remote, head]).split("\n").filter(Boolean);
    if (mergeBases.length !== 1) return done("nao-dispensa", [`${mergeBases.length} merge-bases entre a base e o HEAD`]);

    const prEntries = parseRawDiff(ok("git", ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", mergeBases[0], head]));
    const basePaths = ok("git", ["diff", "--name-only", "-z", "--no-renames", validatedBase, remote]).split("\0").filter(Boolean);
    const reasons = diffRefusals(prEntries, basePaths, (oid) => ok("git", ["cat-file", "blob", oid]), parse);
    return done(reasons.length === 0 ? "dispensa" : "nao-dispensa", reasons);
  } catch (e) {
    return done("erro", [(e as Error).message]);
  }
}

function realRunner(cwd: string): Runner {
  return (cmd, args) => {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: gitEnv(), timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    // `error` cobre ENOENT, timeout e estouro do buffer (saída cortada).
    return r.error ? { status: null, stdout: "", stderr: r.error.message } : { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
}

export function main(argv: string[], run?: Runner): number {
  const { values, flags, positional } = parseArgs(argv);
  const known = ["pr", "head", "validated-base"];
  const pr = Number(values["pr"]);
  const head = values["head"] ?? "";
  const validatedBase = values["validated-base"] ?? "";
  const usageOk =
    flags.size === 0 &&
    positional.length === 0 &&
    Object.keys(values).every((k) => known.includes(k)) &&
    Number.isInteger(pr) &&
    pr > 0 &&
    SHA40_RE.test(head) &&
    SHA40_RE.test(validatedBase);
  const result: Result = usageOk
    ? runGate(pr, head, validatedBase, run ?? realRunner(resolve(dirname(fileURLToPath(import.meta.url)), "..")))
    : {
        verdict: "erro",
        pr: null,
        head,
        validatedBase,
        currentBase: null,
        reasons: ["uso: --pr N --head SHA40 --validated-base SHA40 (só PR do studio)"],
      };
  console.log(JSON.stringify(result));
  return EXIT_CODES[result.verdict];
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
