#!/usr/bin/env npx tsx
/**
 * #15083: o coordenador roda isto depois do retorno do `dev-fixer` e ANTES de
 * resolver as threads e do Gate 2. Confere que a correção do fixer chegou à PR:
 *
 * - o HEAD da PR mudou desde o dispatch, quando o fixer relatou finding aplicado;
 * - o worktree do fixer (quando informado) não tem nada sem commit;
 * - o HEAD local desse worktree está contido no HEAD remoto da PR (nada sem push).
 *
 * Na rodada agendada de 261208 os fixers aplicaram a correção e não conseguiram
 * commitar nem dar push (git em outro worktree por `-C`/`cd` é negado sem TTY);
 * sem esta conferência o Gate 2 passaria sobre o HEAD antigo, sem a correção.
 *
 * Uso:
 *   npx tsx scripts/check-fixer-pushed.ts --pr N --head-before SHA
 *     [--applied M] [--worktree DIR] [--repo owner/name]
 *
 * `--head-before` = `headRefOid` da PR no momento do dispatch do fixer.
 * `--applied` = quantos findings o fixer disse ter aplicado (default 1: sem o
 * número, presume que houve correção a enviar).
 *
 * #16228: a API de PR pode devolver o HEAD anterior logo depois do push. Antes
 * de reprovar por causa do HEAD, o script o relê (`HEAD_REREAD_DELAYS_MS`).
 *
 * Exit: 0 = correção na PR (ou nada a enviar); 1 = correção faltando na PR
 * (motivos no stderr); 3 = erro de consulta (fail-closed: não seguir ao Gate 2).
 * O git roda como processo filho do script, então a forma do comando é a que o
 * allow list do modo agendado libera (`npx tsx scripts/...`), sem `git -C`.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "check-fixer-pushed.ts"); // #17821

export interface FixerWorktreeState {
  /** Linhas de `git status --porcelain` de arquivo RASTREADO modificado/staged (vazio = limpo). */
  dirty: string[];
  /** Arquivos untracked (`??`): só aviso, não reprovam sozinhos. */
  untracked?: string[];
  /** `git rev-parse HEAD` no worktree do fixer. */
  localHead: string;
  /** O HEAD local é o HEAD remoto ou ancestral dele (nada sem push). */
  localContainedInRemote: boolean;
}

export interface FixerPushInput {
  applied: number;
  headBefore: string;
  remoteHead: string;
  worktree?: FixerWorktreeState;
}

export interface FixerPushVerdict {
  ok: boolean;
  reasons: string[];
}

/** Untracked nestes caminhos (já fora do .gitignore) são código/doc do fixer que ficou sem commit. */
export const UNTRACKED_GUARDED_PREFIXES = ["scripts/", "test/", ".claude/", "context/", "docs/", "workers/"];

export function evaluateFixerPush(input: FixerPushInput): FixerPushVerdict {
  const reasons: string[] = [];
  // `--head-before` pode vir abreviado (7-40 hex): compara por prefixo.
  const same = (remote: string, before: string) => {
    const r = remote.trim().toLowerCase();
    const b = before.trim().toLowerCase();
    return b.length > 0 && r.startsWith(b);
  };
  if (input.worktree) {
    const wt = input.worktree;
    if (wt.dirty.length > 0) {
      reasons.push(
        `worktree do fixer com ${wt.dirty.length} arquivo(s) sem commit: ${wt.dirty.slice(0, 5).join(", ")}`,
      );
    }
    const guarded = (wt.untracked ?? []).filter((f) =>
      UNTRACKED_GUARDED_PREFIXES.some((p) => f.split("\\").join("/").startsWith(p)),
    );
    if (input.applied > 0 && guarded.length > 0) {
      reasons.push(
        `worktree do fixer com ${guarded.length} arquivo(s) NOVO(S) sem git add/commit em caminho versionado: ${guarded.slice(0, 5).join(", ")}`,
      );
    }
    if (!wt.localContainedInRemote) {
      reasons.push(
        `HEAD local do fixer (${wt.localHead.slice(0, 12)}) não está no HEAD remoto da PR (${input.remoteHead.slice(0, 12)}): commit sem push`,
      );
    }
  }
  if (input.applied > 0 && same(input.remoteHead, input.headBefore)) {
    reasons.push(
      `fixer relatou ${input.applied} finding(s) aplicado(s) e o HEAD da PR não mudou desde o dispatch (${input.headBefore.slice(0, 12)})`,
    );
  }
  return { ok: reasons.length === 0, reasons };
}

function run(cmd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000 });
  if (r.error) throw new Error(`${cmd} ${args.join(" ")} falhou: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * Worktree inexistente (o harness apaga o do `isolation: "worktree"` quando o
 * fixer não alterou nada) = nada local a conferir: `null`, decide só o HEAD remoto.
 */
export function readWorktree(dir: string, branch: string, remoteHead: string): FixerWorktreeState | null {
  if (!existsSync(dir)) return null;
  const git = (...a: string[]) => run("git", ["-C", dir, ...a]);
  const status = git("status", "--porcelain");
  if (status.status !== 0) throw new Error(`git status falhou em ${dir}: ${status.stderr}`);
  const lines = status.stdout.split(/\r?\n/).filter((l) => l.trim() !== "");
  const dirty = lines.filter((l) => !l.startsWith("??"));
  const untracked = lines.filter((l) => l.startsWith("??")).map((l) => l.slice(3));
  const head = git("rev-parse", "HEAD");
  if (head.status !== 0) throw new Error(`git rev-parse HEAD falhou em ${dir}: ${head.stderr}`);
  const localHead = head.stdout.trim();
  let localContainedInRemote = localHead.toLowerCase() === remoteHead.toLowerCase();
  if (!localContainedInRemote) {
    const fetch = git("fetch", "origin", branch);
    if (fetch.status !== 0) throw new Error(`git fetch origin ${branch} falhou em ${dir}: ${fetch.stderr}`);
    const anc = git("merge-base", "--is-ancestor", localHead, remoteHead);
    if (anc.status === 0) localContainedInRemote = true;
    else if (anc.status !== 1) throw new Error(`git merge-base --is-ancestor falhou em ${dir}: ${anc.stderr}`);
  }
  return { dirty, untracked, localHead, localContainedInRemote };
}

/** Esperas entre releituras do HEAD (#16228; o atraso observado ficou abaixo de 8s). */
export const HEAD_REREAD_DELAYS_MS = [2_000, 4_000, 8_000];

/** A reprovação depende do HEAD remoto lido, que pode estar defasado (#16228). */
function remoteHeadMayBeStale(input: FixerPushInput): boolean {
  if (input.worktree && !input.worktree.localContainedInRemote) return true;
  return input.applied > 0 && evaluateFixerPush({ ...input, worktree: undefined }).ok === false;
}

export interface CheckDeps {
  run: typeof run;
  sleep: (ms: number) => Promise<void>;
}

const REAL_DEPS: CheckDeps = { run, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** Corpo do CLI; devolve o exit code (0, 1 ou 3). */
export async function runCheck(argv: string[], deps: CheckDeps = REAL_DEPS): Promise<number> {
  try {
    const { values, flags } = parseArgs(argv);
    const pr = Number(values.pr);
    const headBefore = values["head-before"];
    if (!Number.isInteger(pr) || pr <= 0 || !headBefore || !/^[0-9a-f]{7,40}$/i.test(headBefore)) {
      throw new Error("uso: --pr N --head-before SHA [--applied M] [--worktree DIR] [--repo owner/name]");
    }
    const applied = values.applied === undefined ? 1 : Number(values.applied);
    if (!Number.isInteger(applied) || applied < 0) throw new Error("--applied precisa ser inteiro >= 0");
    // Validação de uso antes de qualquer chamada ao `gh` (o CI não tem GH_TOKEN).
    if ((values.worktree !== undefined && values.worktree.trim() === "") || flags.has("worktree")) {
      throw new Error("--worktree exige um caminho (recebido sem valor)");
    }
    const readHead = () => {
      const view = deps.run("gh", [
        "pr", "view", String(pr), ...(values.repo ? ["-R", values.repo] : []), "--json", "headRefOid,headRefName",
      ]);
      if (view.status !== 0) throw new Error(`gh pr view falhou: ${view.stderr}`);
      const { headRefOid, headRefName } = JSON.parse(view.stdout) as { headRefOid?: string; headRefName?: string };
      if (!headRefOid || !headRefName) throw new Error("gh pr view sem headRefOid/headRefName");
      const worktree = values.worktree ? readWorktree(values.worktree, headRefName, headRefOid) ?? undefined : undefined;
      return { applied, headBefore, remoteHead: headRefOid, worktree };
    };
    let input = readHead();
    for (const ms of HEAD_REREAD_DELAYS_MS) {
      if (!remoteHeadMayBeStale(input)) break;
      console.error(`[check-fixer-pushed] aviso: HEAD da PR pode estar defasado na API; relendo em ${ms / 1000}s`);
      await deps.sleep(ms);
      input = readHead();
    }
    const { worktree, remoteHead } = input;
    if (values.worktree && !worktree) {
      console.error(`[check-fixer-pushed] aviso: worktree recebido "${values.worktree}" não existe (fixer sem alteração); decidindo só pelo HEAD remoto`);
    }
    if (worktree?.untracked?.length) {
      console.error(`[check-fixer-pushed] aviso: ${worktree.untracked.length} arquivo(s) untracked no worktree do fixer: ${worktree.untracked.slice(0, 5).join(", ")}`);
    }
    const verdict = evaluateFixerPush(input);
    console.log(JSON.stringify({ pr, remoteHead, ...verdict }));
    for (const r of verdict.reasons) console.error(`[check-fixer-pushed] ${r}`);
    return verdict.ok ? 0 : 1;
  } catch (e) {
    console.error(`[check-fixer-pushed] erro: ${String(e)}`);
    return 3;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await runCheck(process.argv.slice(2));
}
