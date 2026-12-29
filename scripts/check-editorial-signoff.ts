#!/usr/bin/env npx tsx
/**
 * scripts/check-editorial-signoff.ts (#7978, Camada 5 da #7972)
 *
 * Roda em `.github/workflows/editorial-signoff-required.yml` pra CADA PR.
 * Portão de promoção — REGRA DE OURO da #7972: nenhuma mudança de score,
 * seleção de destaque ou prompt de geração real pode entrar sem sign-off
 * editorial explícito, e NUNCA vindo de sessão automática (overnight,
 * develop, ou uma sessão de `/goal`).
 *
 * Decide em 2 passos:
 * 1. O diff toca algum arquivo da allowlist de calibração
 *    (`scripts/lib/calibration-file-allowlist.ts`)? Pra arquivos `.md` de
 *    agent prompt, só conta se a mudança cair DENTRO de um bloco
 *    `CALIBRATED:*` — não qualquer edição de prosa. Se NADA calibrável foi
 *    tocado → passa direto (`exit 0`), sem chamar a API do GitHub.
 * 2. Se algo calibrável foi tocado: exige a label `editorial-signoff:approved`
 *    na PR — aplicada manualmente pelo editor (nunca por uma sessão
 *    automática; não há caminho de código neste repo que aplique essa
 *    label sozinho, de propósito). Sem a label → `exit 1`, PR fica
 *    bloqueada aguardando o editor.
 * 3. A label vale para o head que estava na branch quando foi aplicada
 *    (#16431): o evento `labeled` (issue events) dá a hora, a activity API do
 *    repositório dá o head naquela hora (timestamps do servidor). Commit
 *    posterior que mude a superfície calibrável → `exit 1` até o editor
 *    remover e reaplicar a label. Merge do master na branch não invalida.
 *
 * **Este workflow NASCE PENDENTE de virar required check** — #7978 pede
 * explicitamente NÃO alterar a proteção de branch/required-checks do repo
 * autonomamente. Enquanto não for tornado obrigatório manualmente pelo
 * editor (Settings → Branches → master → required status checks →
 * adicionar "editorial-signoff-required"), este check RODA e REPORTA mas
 * não BLOQUEIA merge nenhum sozinho — é só sinal visível na PR.
 *
 * Env vars (passados pelo GH Action, mesmo padrão de check-pr-bugfix.ts):
 *   GH_TOKEN  — auth pra gh CLI (só usado quando a allowlist é tocada)
 *   PR_NUMBER — número do PR
 *   BASE_SHA  — sha do base (master) na hora do PR
 *   HEAD_SHA  — sha do head (PR branch) na hora do PR
 *
 * Exit codes:
 *   0 — passa (nada calibrável tocado, OU calibrável tocado COM sign-off)
 *   1 — falha (calibrável tocado, sign-off ausente)
 *   2 — input inválido / erro de git ou gh CLI irrecuperável
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import type { PrCheckSpawnFn } from "./lib/spawn-types.ts";
import { CALIBRATION_ALLOWLIST, extractCalibratedBlocks, isCalibrationTouchingFile } from "./lib/calibration-file-allowlist.ts";
import { gitDiffRemovedLines, gitDiffTouchedLines, gitMergeBase, gitShowFileAtSha } from "./lib/diff-touched-lines.ts";
refuseDryRunEntrypoint(import.meta.url, "check-editorial-signoff.ts"); // #17821

const ROOT = resolve(import.meta.dirname, "..");
export const SIGNOFF_LABEL = "editorial-signoff:approved";

export type SpawnFn = PrCheckSpawnFn;

function getChangedFiles(baseSha: string, headSha: string, spawnFn: SpawnFn): string[] {
  // Mesma convenção de check-pr-bugfix.ts: sem `cwd` explícito — o processo
  // do GH Action já roda na raiz do checkout (`ROOT` é usado só pra
  // gitDiffTouchedLines/gitShowFileAtSha abaixo, que aceitam cwd).
  // #9411: 3 pontos (merge-base) — só o que a PR tocou, não o que o master
  // ganhou depois da criação do branch.
  // #16431: sem rename, tirar o arquivo calibrável do lugar aparece como remoção dele.
  const r = spawnFn("git", ["diff", "--name-only", "--no-renames", `${baseSha}...${headSha}`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git diff --name-only falhou: ${r.stderr}`);
  return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** Delay real entre tentativas (produção). Em testes, substituído por mock. */
function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Mesmo padrão de retry+backoff de check-pr-bugfix.ts::getPrLabels — 401/5xx/timeout transitórios não devem virar "sign-off ausente" por engano. */
async function ghWithRetry(
  args: string[],
  what: string,
  spawnFn: SpawnFn,
  sleepFn: (ms: number) => Promise<void>,
  maxAttempts: number,
): Promise<string[]> {
  const backoffMs = [10_000, 20_000];
  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const r = spawnFn("gh", args, { encoding: "utf8" });
    if (r.status === 0) {
      return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    }
    lastError = r.stderr || (r.status === null ? "processo morto por sinal" : `exit ${r.status}`);
    if (attempt < maxAttempts) {
      const delay = backoffMs[attempt - 1] ?? 30_000;
      console.warn(`[#7978] tentativa ${attempt}/${maxAttempts} de consultar ${what} falhou (${lastError.trim()}). Aguardando ${delay / 1000}s...`);
      await sleepFn(delay);
    }
  }
  throw new Error(
    `[#7978] INFRA: não foi possível consultar ${what} após ${maxAttempts} tentativas; rode o workflow de novo. ` +
      `Último erro: ${lastError.trim()}`,
  );
}

export async function getPrLabelsWithRetry(
  prNumber: string,
  spawnFn: SpawnFn = spawnSync as SpawnFn,
  sleepFn: (ms: number) => Promise<void> = sleepMs,
  maxAttempts = 3,
): Promise<string[]> {
  const args = ["pr", "view", prNumber, "--json", "labels", "--jq", ".labels[].name"];
  return ghWithRetry(args, "labels da PR", spawnFn, sleepFn, maxAttempts);
}

export interface CalibrationTouchCheck {
  /** Sempre `touchedPaths.length > 0` — sem campo booleano redundante de propósito (achado de review do #7978): um 2º campo derivado do mesmo dado é uma chance a mais de drift entre os dois, justo no arquivo que decide se uma mudança de score passa sem sign-off. Chamador confere `.touchedPaths.length`. */
  touchedPaths: string[];
}

/**
 * Determina se o diff toca a allowlist de calibração — puro dado
 * provedores de linhas/conteúdo NOVO e ANTIGO injetáveis (testável sem
 * git real). `getOldContent` é opcional (default: nenhum, equivalente a
 * não checar remoção de marcador) — `main()` sempre passa os dois.
 */
export function evaluateCalibrationTouch(
  changedFiles: string[],
  getTouchedLines: (path: string) => Set<number>,
  getNewContent: (path: string) => string | null,
  getOldContent: (path: string) => string | null = () => null,
  getRemovedLines: (path: string) => Set<number> = () => new Set(),
): CalibrationTouchCheck {
  const allowlistPaths = new Set(CALIBRATION_ALLOWLIST.map((e) => e.path));
  const touchedPaths: string[] = [];
  for (const path of changedFiles) {
    if (!allowlistPaths.has(path)) continue;
    const touchedLines = getTouchedLines(path);
    const newContent = getNewContent(path);
    const oldContent = getOldContent(path);
    if (isCalibrationTouchingFile(path, touchedLines, newContent, oldContent, getRemovedLines(path))) touchedPaths.push(path);
  }
  return { touchedPaths };
}

interface Activity {
  after: string;
  timestamp: string;
}

/**
 * Head da branch no momento `labeledAt`: o `after` da atividade mais recente
 * até ali. Formato de `GET /repos/{o}/{r}/activity`
 * (docs.github.com/en/rest/repos/repos#list-repository-activities).
 */
export function headAtTime(activities: readonly Activity[], labeledAt: string): string | null {
  const limit = Date.parse(labeledAt);
  let best: { at: number; sha: string } | null = null;
  for (const a of activities) {
    const at = Date.parse(a.timestamp);
    if (Number.isNaN(at) || at > limit || /^0*$/.test(a.after)) continue;
    if (!best || at > best.at) best = { at, sha: a.after };
  }
  return best?.sha ?? null;
}

/**
 * Head aprovado: o da branch quando a label foi aplicada pela última vez.
 * `null` quando a API não mostra o evento ou o head daquela hora.
 */
export async function getApprovedHeadSha(
  prNumber: string,
  repo: string,
  spawnFn: SpawnFn = spawnSync as SpawnFn,
  sleepFn: (ms: number) => Promise<void> = sleepMs,
): Promise<string | null> {
  const ghLines = (what: string, args: string[]) => ghWithRetry(["api", ...args], what, spawnFn, sleepFn, 3);
  // issue events: `labeled` traz `created_at` e `label.name` (docs.github.com/en/rest/issues/events)
  const events = await ghLines(
    "eventos da PR",
    [
      "--paginate",
      `repos/${repo}/issues/${prNumber}/events?per_page=100`,
      "--jq",
      `.[] | select(.event == "labeled" and .label.name == "${SIGNOFF_LABEL}") | .created_at`,
    ],
  );
  const labeledAt = events.sort().at(-1);
  if (!labeledAt) return null;
  const [headRepo, headRef] = await ghLines("head da PR", [`repos/${repo}/pulls/${prNumber}`, "--jq", ".head.repo.full_name, .head.ref"]);
  if (!headRepo || !headRef) return null;
  const lines = await ghLines(
    "atividade da branch",
    [
      "--paginate",
      `repos/${headRepo}/activity?ref=${encodeURIComponent(`refs/heads/${headRef}`)}&per_page=100`,
      "--jq",
      ".[] | {after, timestamp} | tojson",
    ],
  );
  const activities = lines.map((line) => JSON.parse(line) as Activity);
  return headAtTime(activities, labeledAt);
}

/** `git merge-file`: `null` quando há conflito. */
function merge3(ours: string, base: string, theirs: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), "signoff-"));
  try {
    const files = [ours, base, theirs].map((text, i) => {
      const file = join(dir, String(i));
      writeFileSync(file, text);
      return file;
    });
    const r = spawnSync("git", ["merge-file", "-p", ...files], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** O que do arquivo é calibração: o conteúdo inteiro, ou só os blocos CALIBRATED. */
function calibrationSurface(path: string, content: string | null): string | null {
  const entry = CALIBRATION_ALLOWLIST.find((e) => e.path === path);
  if (content === null || entry?.kind !== "marked-blocks") return content;
  const lines = content.split("\n");
  return extractCalibratedBlocks(content)
    .map((b) => lines.slice(b.startLine - 1, b.endLine).join("\n"))
    .join("\n");
}

/**
 * Paths cuja superfície calibrável no head não é a aprovada. O esperado é a
 * versão aprovada mais o que o master trouxe depois (merge de 3 vias); conflito
 * conta como mudança.
 */
export function changedSinceApproval(
  paths: readonly string[],
  read: {
    approved: (path: string) => string | null;
    approvedBase: (path: string) => string | null;
    head: (path: string) => string | null;
    headBase: (path: string) => string | null;
  },
): string[] {
  return paths.filter((path) => {
    const ours = read.approved(path);
    const base = read.approvedBase(path);
    const now = read.head(path);
    const newBase = read.headBase(path);
    let expected: string | null;
    if (ours === base) expected = newBase;
    else if (newBase === base || ours === newBase) expected = ours;
    else if (ours === null || base === null || newBase === null) return true;
    else {
      expected = merge3(ours, base, newBase);
      if (expected === null) return true; // conflito, mesmo com o arquivo apagado no head
    }
    if (expected === null && now !== null) return true;
    return calibrationSurface(path, expected) !== calibrationSurface(path, now);
  });
}

function hasCommit(sha: string): boolean {
  return spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: ROOT }).status === 0;
}

async function main(): Promise<void> {
  const prNumber = process.env.PR_NUMBER ?? "";
  const baseSha = process.env.BASE_SHA ?? "";
  const headSha = process.env.HEAD_SHA ?? "";

  if (!prNumber || !baseSha || !headSha) {
    console.error("[#7978] env vars ausentes: PR_NUMBER, BASE_SHA, HEAD_SHA são obrigatórias.");
    process.exit(2);
  }

  let changedFiles: string[];
  let mergeBaseSha: string;
  try {
    changedFiles = getChangedFiles(baseSha, headSha, spawnSync as SpawnFn);
    // #9411: conteúdo "antigo" vem do merge-base, coerente com o diff de 3 pontos.
    mergeBaseSha = gitMergeBase(ROOT, baseSha, headSha);
  } catch (err) {
    console.error(`[#7978] INFRA: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
    return;
  }

  const check = evaluateCalibrationTouch(
    changedFiles,
    (path) => gitDiffTouchedLines(ROOT, baseSha, headSha, path),
    (path) => gitShowFileAtSha(ROOT, headSha, path),
    (path) => gitShowFileAtSha(ROOT, mergeBaseSha, path),
    (path) => gitDiffRemovedLines(ROOT, baseSha, headSha, path),
  );

  if (check.touchedPaths.length === 0) {
    console.log("[#7978] Nenhum arquivo/bloco calibrável tocado — passa sem consultar sign-off.");
    process.exit(0);
    return;
  }

  console.log(`[#7978] Diff toca superfície de calibração: ${check.touchedPaths.join(", ")}. Verificando sign-off (label "${SIGNOFF_LABEL}")...`);

  let labels: string[];
  try {
    labels = await getPrLabelsWithRetry(prNumber);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
    return;
  }

  if (labels.includes(SIGNOFF_LABEL)) {
    const approved = await getApprovedHeadSha(prNumber, process.env.GITHUB_REPOSITORY || "{owner}/{repo}");
    // force-push tira o commit aprovado do checkout: tenta buscá-lo pelo sha
    if (approved && !hasCommit(approved)) spawnSync("git", ["fetch", "--quiet", "origin", approved], { cwd: ROOT });
    if (!approved || !hasCommit(approved)) {
      console.error(
        `[#7978] BLOQUEADO — não consegui determinar qual head foi aprovado${approved ? ` (${approved} fora do checkout)` : ""}. ` +
          `O editor precisa remover e reaplicar a label "${SIGNOFF_LABEL}".`,
      );
      process.exit(1);
    }
    const approvedBase = gitMergeBase(ROOT, baseSha, approved);
    const changed = changedSinceApproval(check.touchedPaths, {
      approved: (path) => gitShowFileAtSha(ROOT, approved, path),
      approvedBase: (path) => gitShowFileAtSha(ROOT, approvedBase, path),
      head: (path) => gitShowFileAtSha(ROOT, headSha, path),
      headBase: (path) => gitShowFileAtSha(ROOT, mergeBaseSha, path),
    });
    if (changed.length > 0) {
      console.error(
        `[#7978] BLOQUEADO — a label "${SIGNOFF_LABEL}" foi aplicada no commit ${approved.slice(0, 10)} e ` +
          `${changed.join(", ")} mudou depois. O editor precisa remover e reaplicar a label.`,
      );
      process.exit(1);
    }
    console.log(`[#7978] Sign-off presente (label "${SIGNOFF_LABEL}", head aprovado ${approved.slice(0, 10)}) — passa.`);
    process.exit(0);
    return;
  }

  console.error(
    `[#7978] BLOQUEADO — esta PR muda superfície de calibração (${check.touchedPaths.join(", ")}) e não tem sign-off editorial.\n` +
      `Aguardando o editor revisar o relatório de evidência e aplicar a label "${SIGNOFF_LABEL}" — nenhuma sessão automática pode aplicar essa label sozinha (REGRA DE OURO, #7972).`,
  );
  process.exit(1);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error("[#7978] erro inesperado:", err instanceof Error ? err.message : err);
    process.exit(2);
  });
}
