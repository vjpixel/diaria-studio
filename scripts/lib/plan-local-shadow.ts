/**
 * plan-local-shadow.ts (#14813)
 *
 * Sombra LOCAL (fora do `data/` sincronizado) do `plan.json` de rodada, para
 * desfazer a reversão que o sync do `data/` faz no plano vivo.
 *
 * ## O incidente (rodada 261204, máquina `300`)
 *
 * Durante a rodada nasceram `plan.json.conflict1..3` e o plano vivo VOLTOU a
 * um estado de horas antes: as unidades mergeadas da onda 2 reapareceram
 * `elegivel`, o `pr` de uma issue e uma onda inteira de `waves[]` sumiram.
 * A `plan.json.conflict3` tinha exatamente esse estado antigo (mtime 15:09:04.360,
 * a escrita do `review_done` de uma unidade): o rclone bisync trouxe do Drive
 * uma versão que esta própria máquina tinha escrito antes e a gravou por cima
 * do plano local mais novo. As cópias de conflito não ajudam aí: elas guardam
 * o lado ANTIGO, e o lado novo (as escritas perdidas) não fica em lugar
 * nenhum do `data/`. `plan-safe-backup` só via as cópias e avisava.
 *
 * ## O mecanismo
 *
 * Toda leitura (via `recoverPlanFromSafeBackup`/`readPlanJson`) e toda escrita
 * dos scripts que gravam o plano registram o conteúdo numa sombra por plano em
 * `~/.cache/diaria/plan-shadow/` (`DIARIA_PLAN_SHADOW_DIR` sobrescreve): o
 * texto mais recente e os hashes de todos os estados já vistos.
 *
 * Na leitura seguinte, o plano vivo é tratado como REVERTIDO, e o texto mais
 * recente da sombra volta para `plan.json`, só quando as três condições valem:
 *
 * 1. o conteúdo do vivo é byte a byte um estado que esta máquina JÁ viu antes
 *    (hash na lista `seen`) e não é o mais recente: a reversão do sync traz
 *    de volta uma versão inteira e idêntica, coisa que uma edição legítima
 *    (do coordenador ou de um script) quase nunca reproduz;
 * 2. o mesmo `session_id` nos dois lados;
 * 3. a sombra tem MAIS progresso que o vivo (marcos de `timeline`, `pr` por
 *    issue e ondas em `waves[]`). Uma edição legítima que volta um campo ao
 *    valor anterior sem mexer no progresso (ex. `resume_state` limpo de novo)
 *    não dispara.
 *
 * Fora disso a sombra só é atualizada com o vivo. Nunca restaura um plano
 * ausente (sumir é o caso de `plan-safe-backup`), nunca escreve no `data/`
 * além do próprio `plan.json` revertido, e todo erro de I/O na sombra é
 * engolido (a leitura segue como antes).
 *
 * Limite honesto: a sombra é por máquina. Ela só conhece o estado que algum
 * script desta máquina leu ou escreveu; uma edição do coordenador pelo
 * Write/Edit que nenhum script leu antes da reversão continua perdida.
 *
 * Escopo: só caminhos `.../{overnight,develop,continuo}/{id}/plan.json`. Sob
 * `node --test` (`NODE_TEST_CONTEXT`) a sombra fica desligada, a não ser com
 * `DIARIA_PLAN_SHADOW_DIR` explícito, para a suíte não gravar no `~/.cache`.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { normalizeIssues } from "./plan-issues-normalize.ts";

/** Estados distintos guardados por plano. Uma rodada grava algumas centenas. */
export const PLAN_SHADOW_SEEN_CAP = 2000;

/** Sombras sem atualização há mais que isto são apagadas no registro. */
const SHADOW_GC_MS = 14 * 24 * 60 * 60 * 1000;

const ROUND_PLAN_RE = /[\\/](overnight|develop|continuo)[\\/][^\\/]+[\\/]plan\.json$/;

interface ShadowFile {
  plan_path: string;
  latest_sha: string;
  latest_raw: string;
  seen: string[];
  updated_at: string;
}

export type PlanShadowResult =
  | { action: "none" }
  | { action: "restored"; shadowPath: string; liveSha: string; restoredSha: string };

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Diretório da sombra; `null` quando desligada (teste sem dir explícito). */
export function planShadowDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.DIARIA_PLAN_SHADOW_DIR;
  if (explicit && explicit.trim() !== "") return explicit;
  if (env.NODE_TEST_CONTEXT) return null;
  return join(homedir(), ".cache", "diaria", "plan-shadow");
}

/** `true` para `.../{overnight,develop,continuo}/{id}/plan.json`. */
export function isRoundPlanPath(planPath: string): boolean {
  return ROUND_PLAN_RE.test(resolve(planPath));
}

function shadowPathFor(dir: string, planPath: string): string {
  return join(dir, `${sha(resolve(planPath)).slice(0, 24)}.json`);
}

function readShadow(path: string): ShadowFile | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ShadowFile;
    if (typeof parsed?.latest_sha !== "string" || typeof parsed.latest_raw !== "string" || !Array.isArray(parsed.seen)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Progresso do plano (#14813): marcos de `timeline` preenchidos + issues com
 * `pr` + ondas em `waves[]`. Só cresce numa rodada normal. Pura.
 */
export function planProgressCount(plan: Record<string, unknown>): number {
  let n = 0;
  for (const entry of normalizeIssues<Record<string, unknown>>(plan)) {
    if (!entry || typeof entry !== "object") continue;
    const tl = entry.timeline;
    if (tl && typeof tl === "object" && !Array.isArray(tl)) {
      for (const v of Object.values(tl as Record<string, unknown>)) if (v !== null && v !== undefined && v !== "") n++;
    }
    const pr = entry.pr;
    if ((typeof pr === "number" && Number.isFinite(pr)) || (typeof pr === "string" && pr.trim() !== "")) n++;
  }
  if (Array.isArray(plan.waves)) n += plan.waves.length;
  return n;
}

/**
 * Decisão pura (#14813): o vivo é uma reversão a um estado já visto e o mais
 * recente da sombra deve voltar? Ver as 3 condições no docblock do módulo.
 */
export function isPlanRevert(liveRaw: string, shadow: { latest_sha: string; latest_raw: string; seen: readonly string[] }): boolean {
  const liveSha = sha(liveRaw);
  if (liveSha === shadow.latest_sha) return false;
  if (!shadow.seen.includes(liveSha)) return false;
  const live = parseObject(liveRaw);
  const latest = parseObject(shadow.latest_raw);
  if (live === null || latest === null) return false;
  if ((live.session_id ?? null) !== (latest.session_id ?? null)) return false;
  return planProgressCount(latest) > planProgressCount(live);
}

function writeShadow(dir: string, shadowPath: string, planPath: string, raw: string, prev: ShadowFile | null): void {
  const s = sha(raw);
  const seen = (prev?.seen ?? []).filter((h) => h !== s);
  seen.push(s);
  const next: ShadowFile = {
    plan_path: resolve(planPath),
    latest_sha: s,
    latest_raw: raw,
    seen: seen.slice(-PLAN_SHADOW_SEEN_CAP),
    updated_at: new Date().toISOString(),
  };
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(shadowPath, JSON.stringify(next));
  gcShadows(dir);
}

function gcShadows(dir: string): void {
  try {
    const cutoff = Date.now() - SHADOW_GC_MS;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const p = join(dir, name);
      try {
        if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
      } catch {
        // outra sessão apagou; segue.
      }
    }
  } catch {
    // GC é refinamento.
  }
}

/**
 * Registra `raw` como o estado mais recente de `planPath` na sombra (#14813).
 * Para os scripts que ESCREVEM o plano, logo depois da escrita. Fail-soft.
 */
export function notePlanWrite(planPath: string, raw: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = planShadowDir(env);
  if (dir === null || !isRoundPlanPath(planPath)) return;
  try {
    const shadowPath = shadowPathFor(dir, planPath);
    const prev = readShadow(shadowPath);
    if (prev?.latest_sha === sha(raw)) return;
    writeShadow(dir, shadowPath, planPath, raw, prev);
  } catch {
    // sombra é rede de segurança; nunca derruba o escritor.
  }
}

/** Escrita atômica do plano + registro na sombra (#14813). Para os escritores. */
export function writePlanJsonAtomic(planPath: string, raw: string): void {
  // #15965: late timeline/backfill/train events stay in run-log/report.md.
  // Check the live file, not the caller's potentially stale snapshot.
  if (basename(dirname(dirname(planPath))) === "overnight") {
    try {
      const live = JSON.parse(readFileSync(planPath, "utf8"));
      if (live.ended_at) {
        console.warn(`[plan] escrita tardia ignorada em plano encerrado: ${planPath}`);
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  writeFileAtomic(planPath, raw);
  notePlanWrite(planPath, raw);
}

/**
 * Confere o plano vivo contra a sombra (#14813): se for uma reversão do sync
 * (ver docblock), regrava `plan.json` com o estado mais recente da sombra e
 * devolve `restored`; senão registra o vivo na sombra e devolve `none`.
 * Plano ausente ou ilegível: `none`, nada escrito.
 */
export function reconcilePlanWithLocalShadow(planPath: string, env: NodeJS.ProcessEnv = process.env): PlanShadowResult {
  const dir = planShadowDir(env);
  if (dir === null || !isRoundPlanPath(planPath)) return { action: "none" };
  let liveRaw: string;
  try {
    liveRaw = readFileSync(planPath, "utf8");
  } catch {
    return { action: "none" };
  }
  if (parseObject(liveRaw) === null || parseObject(liveRaw)?.ended_at) return { action: "none" };
  try {
    const shadowPath = shadowPathFor(dir, planPath);
    const shadow = readShadow(shadowPath);
    if (shadow !== null && isPlanRevert(liveRaw, shadow)) {
      // Relê logo antes da troca: outro escritor no meio invalida a decisão.
      if (readFileSync(planPath, "utf8") !== liveRaw) return { action: "none" };
      writeFileAtomic(planPath, shadow.latest_raw);
      return { action: "restored", shadowPath, liveSha: sha(liveRaw), restoredSha: shadow.latest_sha };
    }
    if (shadow?.latest_sha !== sha(liveRaw)) writeShadow(dir, shadowPath, planPath, liveRaw, shadow);
  } catch {
    // fail-soft: a leitura segue com o vivo.
  }
  return { action: "none" };
}
