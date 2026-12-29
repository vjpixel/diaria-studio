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
 *     Arma o timer (systemd-run --user --on-calendar, só no 300/Linux) para
 *     `--at` (ISO com fuso, ex. 2026-12-10T12:05:00-03:00). O job fica em
 *     ~/.local/state/diaria/yt-comment-jobs/yt-comment-{ID}-{horário}/ e é
 *     apagado pelo próprio timer no fim. `--dry-run` só imprime o plano.
 *   npx tsx scripts/youtube-post-comment.ts --run --job DIR
 *     O que o timer roda: tenta a cada 5 min por 1 h depois do `--at`; postado
 *     (ou já existente) → pedido de fixação na fila do Neo, sem e-mail (#15549;
 *     pedido não gravado → e-mail "fixe à mão" com o motivo, e se o e-mail
 *     falhar, alarme `acao`); falha → alarme `urgente` (issue + e-mail).
 *   npx tsx scripts/youtube-post-comment.ts --video ID --text-file ARQ --run-now
 *     Comenta agora (mesma conferência e o mesmo aviso), sem timer.
 *
 * Credenciais (as do `publish-youtube.ts`): GOOGLE_CLIENT_ID,
 * GOOGLE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN (com youtube.force-ssl) e
 * YOUTUBE_CHANNEL_ID. Saída: 0 = comentado (ou já estava) / timer armado;
 * 1 = falhou; 2 = uso inválido.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRunValue, refuseDryRun } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { notifyEditor } from "./lib/editor-notify.ts";
import { sendPushNotification } from "./lib/push-notify.ts";
import { YT_PIN_QUEUE_REL_DIR, enqueueYouTubePinRequest, youtubePinQueueLogLine } from "./lib/diaria/youtube-pin-comment.ts";
import { detectDataSyncBackend } from "./lib/exec-mode.ts";
import { defaultYouTubeUploadDeps, missingYouTubeCredentials, type YouTubeCredentials } from "./lib/diaria/youtube-upload.ts";
import {
  YT_COMMENT_JOB_FILE,
  buildSystemdRunArgs,
  buildYouTubeCommentJob,
  deliverYouTubeCommentNotice,
  isYouTubeCommentJobDir,
  parseYouTubeCommentJob,
  runYouTubeCommentJob,
  youtubeCommentInputError,
  youtubeCommentJobName,
  youtubeCommentNotice,
  type YouTubeCommentJob,
  type YouTubeCommentNotice,
} from "./lib/diaria/youtube-comment.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_JOBS_ROOT = join(homedir(), ".local", "state", "diaria", "yt-comment-jobs");

function credsFromEnv(): YouTubeCredentials {
  return {
    clientId: (process.env.GOOGLE_CLIENT_ID ?? "").trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET ?? "").trim(),
    refreshToken: (process.env.YOUTUBE_REFRESH_TOKEN ?? "").trim(),
    channelId: (process.env.YOUTUBE_CHANNEL_ID ?? "").trim(),
  };
}

async function runJob(job: YouTubeCommentJob, jobDir: string | null): Promise<number> {
  loadProjectEnv(ROOT);
  const missing = missingYouTubeCredentials(process.env);
  let code: number;
  let notice: YouTubeCommentNotice;
  if (missing.length) {
    const reason = `faltam ${missing.join(", ")} no ambiente`;
    console.error(`youtube-post-comment: ${reason}`);
    notice = youtubeCommentNotice(job, { outcome: "failed", reason, attempts: 0 });
    code = 1;
  } else {
    const deps = { fetch: defaultYouTubeUploadDeps.fetch, now: () => new Date(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
    const r = await runYouTubeCommentJob(deps, credsFromEnv(), job, (l) => console.error(l));
    notice = r.notice;
    code = r.outcome === "failed" ? 1 : 0;
    console.log(JSON.stringify({ video_id: job.video_id, outcome: r.outcome, comment_id: r.commentId ?? null, attempts: r.attempts, reason: r.reason ?? null }, null, 2));
  }
  try {
    const d = await deliverYouTubeCommentNotice(notice, {
      enqueuePin: async (t) => enqueueYouTubePinRequest(join(ROOT, YT_PIN_QUEUE_REL_DIR), t, new Date(), { dataBackend: detectDataSyncBackend({ projectRoot: ROOT }) }),
      sendEmail: (m) => sendPushNotification(m, { platformConfigPath: join(ROOT, "platform.config.json") }),
      notify: async (n) => {
        const res = await notifyEditor({ check: "youtube-comment", family: "evento", ...n }, { cwd: ROOT });
        return res.issue?.action === "failed" ? { ok: false, error: res.issue.error } : { ok: true };
      },
    });
    if (d.via === "fila") console.error(youtubePinQueueLogLine(d.action));
    if (d.via !== "fila" && d.queueError) console.error(`[aviso] pedido de fixação não gravado (${d.queueError}); o editor recebe o aviso para fixar à mão`);
    if (d.via === "alarme" && d.emailError) console.error(`[aviso] e-mail ao editor não saiu (${d.emailError}); aviso foi para o alarme`);
    if (d.via === "alarme" && !d.ok) console.error(`[aviso] aviso ao editor não entregue (issue: ${d.error ?? "?"}): ${notice.subject}`);
  } catch (e) {
    console.error(`[aviso] aviso ao editor falhou: ${(e as Error).message} — ${notice.subject}`);
  }
  // Requisito 2 (#15227): a pasta do job não fica para trás no 300.
  if (jobDir && isYouTubeCommentJobDir(jobDir)) {
    try {
      rmSync(jobDir, { recursive: true, force: true });
    } catch (e) {
      console.error(`[aviso] não apaguei ${jobDir}: ${(e as Error).message}`);
    }
  }
  return code;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (refuseDryRunValue(argv, "youtube-post-comment")) return 2; // #17711
  const { flags, values } = parseArgs(argv);
  if (flags.has("run")) {
    const jobDir = values["job"];
    if (!jobDir) {
      console.error("youtube-post-comment: --run exige --job DIR");
      return 2;
    }
    const path = join(resolve(jobDir), YT_COMMENT_JOB_FILE);
    let job: YouTubeCommentJob;
    try {
      job = parseYouTubeCommentJob(readFileSync(path, "utf8"), path);
    } catch (e) {
      console.error(`youtube-post-comment: ${(e as Error).message}`);
      return 1;
    }
    return runJob(job, resolve(jobDir));
  }
  const videoId = values["video"] ?? "";
  const textFile = values["text-file"];
  if (!textFile || !existsSync(textFile)) {
    console.error(`youtube-post-comment: --text-file ${textFile ?? "(ausente)"} não existe`);
    return 2;
  }
  const text = readFileSync(textFile, "utf8").replace(/\s+$/, "");
  const now = new Date();
  if (flags.has("run-now")) {
    // Mesma validação, com o horário de agora (a janela de 1 h conta daqui).
    const at = new Date(now.getTime() + 61_000).toISOString();
    const err = youtubeCommentInputError({ videoId, text, at, now });
    if (err) {
      console.error(`youtube-post-comment: ${err}`);
      return 2;
    }
    return runJob(buildYouTubeCommentJob({ videoId, text, at: now.toISOString(), now }), null);
  }
  const at = values["at"] ?? "";
  const err = youtubeCommentInputError({ videoId, text, at, now });
  if (err) {
    console.error(`youtube-post-comment: ${err}`);
    return 2;
  }
  const job = buildYouTubeCommentJob({ videoId, text, at, now });
  const jobDir = join(values["jobs-root"] ? resolve(values["jobs-root"]) : DEFAULT_JOBS_ROOT, youtubeCommentJobName(job));
  const args = buildSystemdRunArgs({ job, jobDir, root: ROOT, nodePath: process.execPath, path: process.env.PATH });
  if (flags.has("dry-run")) {
    console.log(JSON.stringify({ dry_run: true, job, job_dir: jobDir, systemd_run: ["systemd-run", ...args] }, null, 2));
    return 0;
  }
  if (process.platform !== "linux") {
    console.error("youtube-post-comment: o timer é armado no 300 (Linux, systemd --user); nesta máquina use --dry-run ou rode lá");
    return 2;
  }
  if (existsSync(jobDir)) {
    console.error(`youtube-post-comment: já há job para este vídeo e horário em ${jobDir} (nada armado)`);
    return 1;
  }
  mkdirSync(jobDir, { recursive: true });
  writeFileAtomic(join(jobDir, YT_COMMENT_JOB_FILE), JSON.stringify(job, null, 2) + "\n");
  const r = spawnSync("systemd-run", args, { encoding: "utf8" });
  if (r.status !== 0) {
    rmSync(jobDir, { recursive: true, force: true });
    console.error(`youtube-post-comment: systemd-run falhou (${r.status ?? r.error?.message}): ${(r.stderr ?? "").trim()}`);
    return 1;
  }
  console.error(`[ok] timer armado: comentário em ${job.video_id} às ${job.at} (tenta até ${job.deadline}); a fixação fica com a task do Neo (#15549)`);
  console.log(JSON.stringify({ armed: true, job, job_dir: jobDir, unit: args.find((a) => a.startsWith("--unit="))?.slice(7) }, null, 2));
  return 0;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "youtube-post-comment.ts", ["run", "run-now"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().then((code) => process.exit(code));
}
