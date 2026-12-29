#!/usr/bin/env node
/**
 * scripts/youtube-post-comment.ts (#15227, item c)
 *
 * Comentário de um vídeo do @diariabr no horário de publicação, sem o editor:
 * o vídeo diz "link nos comentários", mas vídeo privado/agendado não aceita
 * comentário e a API não fixa. Arma um timer único no 300 que comenta quando
 * o vídeo fica público e deixa o pedido de fixação na fila do Neo
 * (`data/youtube-pin-queue/`, #15549), que fixa pelo YouTube Studio. Lógica e
 * testes em `scripts/lib/diaria/youtube-comment.ts` e `youtube-pin-comment.ts`.
 *
 * Uso:
 *   npx tsx scripts/youtube-post-comment.ts --video ID --text-file ARQ --at ISO [--dry-run]
 *     Arma o timer (só no 300/Linux) para `--at` (ISO com fuso, ex.
 *     2026-12-10T12:05:00-03:00). As unidades `diaria-yt-comment-{ID}-{horário}`
 *     ficam em disco (`~/.config/systemd/user/`), então o timer volta depois de
 *     um reboot (#17802). O job fica em
 *     ~/.local/state/diaria/yt-comment-jobs/yt-comment-{ID}-{horário}/; job e
 *     unidades são apagados pelo próprio timer no fim. `--dry-run` só imprime o plano.
 *   npx tsx scripts/youtube-post-comment.ts --run --job DIR
 *     O que o timer roda: tenta a cada 5 min por 1 h depois do `--at`; postado
 *     (ou já existente) → pedido de fixação na fila do Neo, sem e-mail (#15549;
 *     pedido não gravado → e-mail "fixe à mão" com o motivo, e se o e-mail
 *     falhar, alarme `acao`); falha → alarme `urgente` (issue + e-mail).
 *     300 ligado só depois da janela: comenta assim mesmo, com 1 h nova de
 *     tentativas. Aviso que não chegou por canal nenhum: job e unidades ficam,
 *     e o próximo boot tenta de novo (sem comentar outra vez).
 *   npx tsx scripts/youtube-post-comment.ts --cancel --job DIR
 *     Desarma e apaga o job. Recusa se o comentário está em execução.
 *   npx tsx scripts/youtube-post-comment.ts --video ID --text-file ARQ --run-now
 *     Comenta agora (mesma conferência e o mesmo aviso), sem timer. Envio já
 *     confirmado há mais de 30 min é conferido na listagem (#17832): sumido do
 *     vídeo = alarme `urgente`, sem reenvio.
 *
 * Credenciais (as do `publish-youtube.ts`): GOOGLE_CLIENT_ID,
 * GOOGLE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN (com youtube.force-ssl) e
 * YOUTUBE_CHANNEL_ID. Saída: 0 = comentado (ou já estava) / timer armado;
 * 1 = falhou; 2 = uso inválido.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRunValue, refuseDryRun } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { notifyEditor } from "./lib/editor-notify.ts";
import { sendPushNotification } from "./lib/push-notify.ts";
import { YT_PIN_QUEUE_REL_DIR, enqueueYouTubePinRequest, youtubePinQueueLogLine } from "./lib/diaria/youtube-pin-comment.ts";
import { detectDataSyncBackend } from "./lib/exec-mode.ts";
import { redactDenialSecrets } from "./lib/redact-secrets.ts";
import { defaultYouTubeUploadDeps, missingYouTubeCredentials, type FetchLike, type YouTubeCredentials } from "./lib/diaria/youtube-upload.ts";
import {
  ONE_SHOT_CLAIM_FILE,
  ONE_SHOT_CLOSED_FILE,
  armTimerUnits,
  buildTimerUnits,
  claimOwnerAlive,
  defaultTimerHostDeps,
  disarmTimerUnits,
  removeJobDir,
  type OneShotClaim,
  type TimerHostDeps,
} from "./lib/diaria/one-shot-timer.ts";
import {
  YT_COMMENT_JOB_FILE,
  buildYouTubeCommentJob,
  deliverYouTubeCommentNotice,
  isYouTubeCommentJobDir,
  lateYouTubeCommentJob,
  parseYouTubeCommentJob,
  runYouTubeCommentJob,
  youtubeCommentInputError,
  youtubeCommentJobName,
  youtubeCommentNotice,
  youtubeCommentPublishLock,
  YT_COMMENT_DEFAULT_JOBS_ROOT,
  type YouTubeCommentJob,
  type YouTubeCommentNotice,
  type YouTubeCommentNoticeDeps,
} from "./lib/diaria/youtube-comment.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_JOBS_ROOT = YT_COMMENT_DEFAULT_JOBS_ROOT;

/** Gravado assim que o comentário está no vídeo: execução repetida só reentrega o aviso. */
const POSTED_FILE = "posted.json";
/** Disparo adiantado tolerado: espera o horário em vez de sair e perder o gatilho do calendário. */
const EARLY_WAIT_MS = 5 * 60_000;

export interface YouTubeCommentCliDeps extends TimerHostDeps, YouTubeCommentNoticeDeps {
  root: string;
  jobsRoot: string;
  loadEnv: () => void;
  env: NodeJS.ProcessEnv;
  fetch: FetchLike;
}

function defaultDeps(): YouTubeCommentCliDeps {
  return {
    ...defaultTimerHostDeps(),
    root: ROOT,
    jobsRoot: DEFAULT_JOBS_ROOT,
    loadEnv: () => loadProjectEnv(ROOT),
    env: process.env,
    fetch: defaultYouTubeUploadDeps.fetch,
    enqueuePin: async (t) => enqueueYouTubePinRequest(join(ROOT, YT_PIN_QUEUE_REL_DIR), t, new Date(), { dataBackend: detectDataSyncBackend({ projectRoot: ROOT }) }),
    sendEmail: (m) => sendPushNotification(m, { platformConfigPath: join(ROOT, "platform.config.json") }),
    notify: youtubeCommentNotify(),
  };
}

/**
 * Entregue = e-mail enviado OU issue criada/comentada. Com o `gh` fora, o
 * `urgente` sai só por e-mail; dar por não entregue manteria o timer, e o
 * próximo boot comentaria por cima do comentário feito à mão.
 */
export function youtubeCommentNotify(notifyFn: typeof notifyEditor = notifyEditor): YouTubeCommentNoticeDeps["notify"] {
  return async (n) => {
    const res = await notifyFn({ check: "youtube-comment", family: "evento", ...n }, { cwd: ROOT });
    return res.emailSent || res.issue?.action !== "failed" ? { ok: true } : { ok: false, error: res.issue.error };
  };
}

function credsFromEnv(env: NodeJS.ProcessEnv): YouTubeCredentials {
  return {
    clientId: (env.GOOGLE_CLIENT_ID ?? "").trim(),
    clientSecret: (env.GOOGLE_CLIENT_SECRET ?? "").trim(),
    refreshToken: (env.YOUTUBE_REFRESH_TOKEN ?? "").trim(),
    channelId: (env.YOUTUBE_CHANNEL_ID ?? "").trim(),
  };
}

const unitOfJobDir = (jobDir: string) => `diaria-${basename(jobDir)}`;
/** Job armado pelo código antigo (transitório) não tem arquivo de unidade. */
const hasUnitFile = (jobDir: string, deps: YouTubeCommentCliDeps) => existsSync(join(deps.unitsDir, `${unitOfJobDir(jobDir)}.timer`));

/** Pure: as unidades do comentário. Vídeo e texto ficam só no job.json. */
export function buildYouTubeCommentUnits(input: { job: YouTubeCommentJob; jobDir: string; root: string; nodePath: string; path?: string }): { service: string; timer: string } {
  return buildTimerUnits({
    description: `diar.ia.br: comentário do YouTube em ${input.job.video_id} (#15227)`,
    at: input.job.at,
    root: input.root,
    path: input.path,
    exec: [input.nodePath, "--import", "tsx", `${input.root}/scripts/youtube-post-comment.ts`, "--run", "--job", input.jobDir],
  });
}

interface PostedRecord {
  outcome: "posted" | "already";
  commentId?: string;
  attempts: number;
}

function readPosted(jobDir: string): PostedRecord | null {
  try {
    const d = JSON.parse(readFileSync(join(jobDir, POSTED_FILE), "utf8")) as PostedRecord;
    return d?.outcome === "posted" || d?.outcome === "already" ? d : null;
  } catch {
    return null; // sem registro legível, a tentativa lista os comentários antes de postar
  }
}

/** Fecha o job e tira as unidades do disco; a pasta fica. */
function closeJob(jobDir: string, deps: YouTubeCommentCliDeps): void {
  try {
    writeFileSync(join(jobDir, ONE_SHOT_CLOSED_FILE), "ok\n");
  } catch (e) {
    deps.log(`[aviso] não marquei ${jobDir} como concluído: ${(e as Error).message}`);
  }
  if (hasUnitFile(jobDir, deps)) disarmTimerUnits(unitOfJobDir(jobDir), deps);
}

/** Job concluído: fecha e apaga a pasta (#15227, requisito 2). */
function finishJob(jobDir: string, deps: YouTubeCommentCliDeps): void {
  closeJob(jobDir, deps);
  removeJobDir(jobDir, deps);
}

async function runJob(job: YouTubeCommentJob, jobDir: string | null, deps: YouTubeCommentCliDeps): Promise<number> {
  deps.loadEnv();
  const ownDir = jobDir && isYouTubeCommentJobDir(jobDir) ? jobDir : null;
  const posted = ownDir ? readPosted(ownDir) : null;
  const missing = missingYouTubeCredentials(deps.env);
  let code: number;
  let notice: YouTubeCommentNotice;
  if (posted) {
    notice = youtubeCommentNotice(job, posted);
    code = 0;
  } else if (missing.length) {
    const reason = `faltam ${missing.join(", ")} no ambiente`;
    deps.log(`youtube-post-comment: ${reason}`);
    notice = youtubeCommentNotice(job, { outcome: "failed", reason, attempts: 0 });
    code = 1;
  } else {
    const r = await runYouTubeCommentJob({ fetch: deps.fetch, now: deps.now, sleep: deps.sleep, lockPublish: youtubeCommentPublishLock(deps.jobsRoot) }, credsFromEnv(deps.env), job, deps.log);
    notice = r.notice;
    code = r.outcome === "failed" ? 1 : 0;
    if (ownDir && r.outcome !== "failed") {
      try {
        writeFileAtomic(join(ownDir, POSTED_FILE), JSON.stringify({ outcome: r.outcome, commentId: r.commentId, attempts: r.attempts } satisfies PostedRecord) + "\n");
      } catch (e) {
        deps.log(`[aviso] não registrei o comentário em ${ownDir}: ${(e as Error).message}`);
      }
    }
    console.log(JSON.stringify({ video_id: job.video_id, outcome: r.outcome, comment_id: r.commentId ?? null, attempts: r.attempts, reason: r.reason ?? null }, null, 2));
  }
  let delivered = false;
  try {
    const d = await deliverYouTubeCommentNotice(notice, deps);
    delivered = d.via !== "alarme" || d.ok;
    if (d.via === "fila") deps.log(youtubePinQueueLogLine(d.action));
    if (d.via !== "fila" && d.queueError) deps.log(`[aviso] pedido de fixação não gravado (${d.queueError}); o editor recebe o aviso para fixar à mão`);
    if (d.via === "alarme" && d.emailError) deps.log(`[aviso] e-mail ao editor não saiu (${d.emailError}); aviso foi para o alarme`);
    if (d.via === "alarme" && !d.ok) deps.log(`[aviso] aviso ao editor não entregue (issue: ${d.error ?? "?"}): ${notice.subject}`);
  } catch (e) {
    deps.log(`[aviso] aviso ao editor falhou: ${(e as Error).message} — ${notice.subject}`);
  }
  if (ownDir) {
    // Com unidade em disco, o próximo boot tenta avisar de novo.
    if (!delivered && hasUnitFile(ownDir, deps)) deps.log(`[aviso] job mantido em ${ownDir} até o aviso chegar`);
    else finishJob(ownDir, deps);
  }
  return code;
}

/**
 * Toma o `claimed` do job: `false` = outra execução é a dona. Dono morto
 * (reboot no meio) é assumido, porque a tentativa confere o que já foi postado.
 * A troca passa por uma marca `wx` presa ao `claimed` lido: só um dos `--run`
 * que o julgaram morto a cria. Um `rm` + `wx` deixaria o 2º apagar o do 1º.
 */
export function takeCommentClaim(jobDir: string, deps: Pick<YouTubeCommentCliDeps, "pid" | "bootId" | "pidAlive" | "now">): boolean {
  const claim = join(jobDir, ONE_SHOT_CLAIM_FILE);
  try {
    if (existsSync(claim)) {
      // Lido ANTES de julgar o dono: se trocar no meio, o julgamento vê o novo (vivo).
      const seen = `${deps.bootId()}:${statSync(claim).mtimeMs}:${readFileSync(claim, "utf8")}`;
      if (claimOwnerAlive(jobDir, deps)) return false;
      writeFileSync(`${claim}.takeover-${createHash("sha256").update(seen).digest("hex").slice(0, 16)}`, "", { flag: "wx" });
      rmSync(claim, { force: true });
    }
    writeFileSync(claim, JSON.stringify({ pid: deps.pid, boot: deps.bootId() } satisfies OneShotClaim), { flag: "wx" });
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // `ENOENT`: a pasta foi renomeada pela limpeza de outra execução que concluiu.
    if (code === "EEXIST" || code === "ENOENT") return false;
    throw e;
  }
}

/** Jobs armados deste vídeo com o comentário em execução agora. */
function runningJobsOf(videoId: string, jobsRoot: string, deps: YouTubeCommentCliDeps): string[] {
  if (!existsSync(jobsRoot)) return [];
  return readdirSync(jobsRoot)
    .filter((n) => n.startsWith(`yt-comment-${videoId}-`) && isYouTubeCommentJobDir(n))
    .filter((n) => claimOwnerAlive(join(jobsRoot, n), deps));
}

/** Aviso de falha que não passa pelo desfecho normal (job ilegível, exceção). */
async function alarmBrokenJob(jobDir: string, motivo: string, detail: string, deps: YouTubeCommentCliDeps): Promise<boolean> {
  try {
    deps.loadEnv(); // credenciais do e-mail; se quebrar, a issue ainda abre
  } catch (e) {
    deps.log(`[aviso] .env não carregado: ${(e as Error).message}`);
  }
  try {
    const r = await deps.notify({
      severity: "urgente",
      fingerprint: `${basename(jobDir)}:${motivo}`,
      subject: `Timer do comentário do YouTube precisa de você: ${basename(jobDir)}`,
      body: `${redactDenialSecrets(detail)}\n\nConfira o vídeo e comente à mão se faltar. Log: journalctl --user -u ${unitOfJobDir(jobDir)}.service`,
    });
    if (!r.ok) deps.log(`[aviso] alarme não entregue: ${r.error ?? "?"}`);
    return r.ok;
  } catch (e) {
    deps.log(`[aviso] alarme falhou: ${(e as Error).message}`);
    return false;
  }
}

/** O que o timer roda (`--run --job DIR`), inclusive o armado pelo código antigo. */
async function runFromTimer(jobDir: string, deps: YouTubeCommentCliDeps): Promise<number> {
  const path = join(jobDir, YT_COMMENT_JOB_FILE);
  const ownDir = isYouTubeCommentJobDir(jobDir);
  if (ownDir && !existsSync(path) && hasUnitFile(jobDir, deps)) {
    deps.log(`[aviso] ${path} não existe (job concluído ou cancelado); desarmando`);
    disarmTimerUnits(unitOfJobDir(jobDir), deps);
    return 0;
  }
  if (ownDir && existsSync(join(jobDir, ONE_SHOT_CLOSED_FILE))) {
    finishJob(jobDir, deps);
    return 0;
  }
  let job: YouTubeCommentJob;
  try {
    job = parseYouTubeCommentJob(readFileSync(path, "utf8"), path);
  } catch (e) {
    const detail = `youtube-post-comment: ${(e as Error).message}`;
    deps.log(detail);
    if (ownDir && hasUnitFile(jobDir, deps)) {
      // A pasta fica para conferência; só o timer sai.
      if (await alarmBrokenJob(jobDir, "job-invalido", detail, deps)) disarmTimerUnits(unitOfJobDir(jobDir), deps);
    }
    return 1;
  }
  // `OnStartupSec` dispara a cada boot, inclusive antes da hora.
  const early = Date.parse(job.at) - deps.now().getTime();
  if (early > EARLY_WAIT_MS) {
    deps.log(`[aviso] ainda não é hora (${job.at}); nada a fazer`);
    return 0;
  }
  if (early > 0) await deps.sleep(early);
  if (ownDir && !takeCommentClaim(jobDir, deps)) {
    deps.log(`[aviso] ${basename(jobDir)} já está em execução; nada a fazer`);
    return 0;
  }
  return runJob(lateYouTubeCommentJob(job, deps.now()), jobDir, deps);
}

export async function main(argv: string[] = process.argv.slice(2), deps: YouTubeCommentCliDeps = defaultDeps()): Promise<number> {
  if (refuseDryRunValue(argv, "youtube-post-comment")) return 2; // #17711
  const { flags, values } = parseArgs(argv);
  if (flags.has("run") || flags.has("cancel")) {
    if (!values["job"]) {
      deps.log("youtube-post-comment: --run e --cancel exigem --job DIR");
      return 2;
    }
    const jobDir = resolve(values["job"]);
    if (flags.has("cancel")) {
      if (!isYouTubeCommentJobDir(jobDir) || !existsSync(join(jobDir, YT_COMMENT_JOB_FILE))) {
        deps.log(`youtube-post-comment: ${jobDir} não é um job armado`);
        return 1;
      }
      if (claimOwnerAlive(jobDir, deps)) {
        deps.log(`youtube-post-comment: ${basename(jobDir)} está em execução; nada foi cancelado`);
        return 1;
      }
      const unit = unitOfJobDir(jobDir);
      if (hasUnitFile(jobDir, deps)) disarmTimerUnits(unit, deps);
      else {
        const r = deps.systemctl(["stop", `${unit}.timer`]);
        if (!r.ok) deps.log(`[aviso] não parei ${unit}.timer: ${r.error ?? "?"}`);
      }
      removeJobDir(jobDir, deps);
      deps.log(`[ok] cancelado: ${basename(jobDir)}`);
      return 0;
    }
    try {
      return await runFromTimer(jobDir, deps);
    } catch (e) {
      // Sem isto a exceção derruba o processo sem alarme (#17802).
      const detail = `O timer quebrou antes de registrar o desfecho: ${(e as Error).message}`;
      deps.log(`[erro] ${detail}`);
      // Aviso entregue manda comentar à mão: o job não pode seguir armado.
      if ((await alarmBrokenJob(jobDir, "excecao", detail, deps)) && isYouTubeCommentJobDir(jobDir)) closeJob(jobDir, deps);
      return 1;
    }
  }
  const videoId = values["video"] ?? "";
  const textFile = values["text-file"];
  if (!textFile || !existsSync(textFile)) {
    deps.log(`youtube-post-comment: --text-file ${textFile ?? "(ausente)"} não existe`);
    return 2;
  }
  const text = readFileSync(textFile, "utf8").replace(/\s+$/, "");
  const now = deps.now();
  if (flags.has("run-now")) {
    // Mesma validação, com o horário de agora (a janela de 1 h conta daqui).
    const at = new Date(now.getTime() + 61_000).toISOString();
    const err = youtubeCommentInputError({ videoId, text, at, now });
    if (err) {
      deps.log(`youtube-post-comment: ${err}`);
      return 2;
    }
    const running = runningJobsOf(videoId, values["jobs-root"] ? resolve(values["jobs-root"]) : deps.jobsRoot, deps);
    if (running.length) {
      deps.log(`youtube-post-comment: o timer está comentando este vídeo agora (${running.join(", ")}); nada feito`);
      return 1;
    }
    return runJob(buildYouTubeCommentJob({ videoId, text, at: now.toISOString(), now }), null, deps);
  }
  const at = values["at"] ?? "";
  const err = youtubeCommentInputError({ videoId, text, at, now });
  if (err) {
    deps.log(`youtube-post-comment: ${err}`);
    return 2;
  }
  const job = buildYouTubeCommentJob({ videoId, text, at, now });
  const jobDir = join(values["jobs-root"] ? resolve(values["jobs-root"]) : deps.jobsRoot, youtubeCommentJobName(job));
  const unit = unitOfJobDir(jobDir);
  const units = buildYouTubeCommentUnits({ job, jobDir, root: deps.root, nodePath: deps.nodePath, path: deps.path });
  if (flags.has("dry-run")) {
    console.log(JSON.stringify({ dry_run: true, job, job_dir: jobDir, unit, units }, null, 2));
    return 0;
  }
  if (deps.platform !== "linux") {
    deps.log("youtube-post-comment: o timer é armado no 300 (Linux, systemd --user); nesta máquina use --dry-run ou rode lá");
    return 2;
  }
  const armed = armTimerUnits({ unit, jobDir, jobFile: YT_COMMENT_JOB_FILE, job, units }, deps);
  if (!armed.ok) {
    deps.log(`youtube-post-comment: ${armed.error}`);
    return 1;
  }
  if (!deps.lingerEnabled()) deps.log("[aviso] linger desligado (`loginctl enable-linger`): depois de um reboot o timer só volta quando houver login");
  deps.log(`[ok] timer armado: comentário em ${job.video_id} às ${job.at} (tenta até ${job.deadline}); a fixação fica com a task do Neo (#15549). Cancelar com --cancel --job ${jobDir}`);
  console.log(JSON.stringify({ armed: true, job, job_dir: jobDir, unit }, null, 2));
  return 0;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "youtube-post-comment.ts", ["run", "run-now", "cancel"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().then((code) => process.exit(code));
}
