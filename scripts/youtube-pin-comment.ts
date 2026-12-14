#!/usr/bin/env node
/**
 * scripts/youtube-pin-comment.ts (#15549)
 *
 * Lado do Neo da fixação do comentário da série: lê a fila
 * `data/youtube-pin-queue/` (pedidos que o timer do `300` grava ao postar o
 * comentário), diz o que fazer com cada pedido, e registra o resultado do
 * clique no YouTube Studio depois de CONFERIR pela API (#573). O clique é do
 * Claude in Chrome, pelo roteiro
 * `.claude/skills/diaria-publica-video/youtube-pin-comment-task.md` (task
 * local `diaria-youtube-fixar-comentario`, `DESKTOP_SCHEDULED_TASKS`). Lógica
 * e testes em `scripts/lib/diaria/youtube-pin-comment.ts`.
 *
 * Uso:
 *   npx tsx scripts/youtube-pin-comment.ts --plan [--json]
 *     Um item por pedido pendente: action `pin` | `skip-other-pinned` |
 *     `wait` | `give-up` (pedido resolvido não aparece). Só lê.
 *   npx tsx scripts/youtube-pin-comment.ts --record pinned --video ID
 *     Relê os comentários por relevância e só grava `pinned` se o nosso for
 *     o 1º; senão sai 1 sem gravar (registre `failed`).
 *   npx tsx scripts/youtube-pin-comment.ts --record failed --video ID --note "..." [--final]
 *     Conta a tentativa; na 3ª, passado 24 h do pedido, ou com `--final`,
 *     marca `failed` e manda ao editor o e-mail com o motivo (uma vez).
 *   npx tsx scripts/youtube-pin-comment.ts --record skipped --video ID --note "..."
 *     Outro comentário já fixado de propósito: encerra o pedido sem e-mail.
 *
 * Credenciais (#8237): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` e
 * `YOUTUBE_REFRESH_TOKEN` do `.env` do REPO vencem o ambiente (o app desktop
 * do Neo injeta outro client OAuth). Saída: 0 = ok; 1 = falhou (fila
 * ilegível, verificação recusada, e-mail não saiu); 2 = uso inválido.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as dotenvParse } from "dotenv";
import { findUnknownFlags, isMainModule, parseArgs } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { sendPushNotification } from "./lib/push-notify.ts";
import { DIARIA_YOUTUBE_CHANNEL_ID, resolveYouTubeReadCredentials } from "./lib/diaria/youtube-short-related.ts";
import { defaultYouTubeUploadDeps } from "./lib/diaria/youtube-upload.ts";
import {
  YT_PIN_QUEUE_REL_DIR,
  decideYouTubePin,
  nextYouTubePinRequest,
  readYouTubePinCheck,
  readYouTubePinQueue,
  writeYouTubePinRequest,
  type YouTubePinCheckRead,
  type YouTubePinOutcome,
  type YouTubePinPlanItem,
  type YouTubePinRequest,
} from "./lib/diaria/youtube-pin-comment.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KNOWN = ["plan", "json", "record", "video", "note", "final", "queue-dir"];

function readRepoEnvFile(): Record<string, string> {
  try {
    return dotenvParse(readFileSync(join(ROOT, ".env"), "utf8"));
  } catch {
    return {};
  }
}

/** Lê a API para um pedido, com as credenciais do `.env` do repo. */
async function check(request: YouTubePinRequest): Promise<YouTubePinCheckRead> {
  const creds = resolveYouTubeReadCredentials(readRepoEnvFile(), process.env);
  if (creds.overridden.length) console.error(`[premissa] ${creds.overridden.join(", ")} do .env do repo vencem o ambiente (#8237)`);
  if (!creds.credentials) return { ok: false, error: `credenciais do YouTube ausentes (${creds.missing.join(", ")})`, permanent: true };
  return readYouTubePinCheck(defaultYouTubeUploadDeps, creds.credentials, DIARIA_YOUTUBE_CHANNEL_ID, request);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { flags, values } = parseArgs(argv);
  const unknown = findUnknownFlags(argv, KNOWN);
  if (unknown.length) {
    console.error(`youtube-pin-comment: flag desconhecida: ${unknown.join(", ")}`);
    return 2;
  }
  loadProjectEnv(ROOT);
  const queueDir = values["queue-dir"] ? resolve(values["queue-dir"]) : join(ROOT, YT_PIN_QUEUE_REL_DIR);
  const dataDir = dirname(queueDir);
  if (!existsSync(dataDir)) {
    console.error(`youtube-pin-comment: ${dataDir} não existe (data/ não montado?): não dá para afirmar que a fila está vazia`);
    return 1;
  }
  const queue = readYouTubePinQueue(queueDir);
  for (const e of queue.errors) console.error(`[erro] ${e}`);

  if (flags.has("plan")) {
    const now = new Date();
    const items: YouTubePinPlanItem[] = [];
    for (const request of queue.requests.filter((r) => r.status === "pending")) {
      const read = await check(request);
      items.push(
        decideYouTubePin({
          request,
          check: read.ok ? read.check : null,
          checkError: read.ok ? undefined : read.error,
          checkErrorPermanent: read.ok ? undefined : read.permanent,
          now,
          channelId: DIARIA_YOUTUBE_CHANNEL_ID,
        }),
      );
    }
    const out = { queue_dir: queueDir, pending: items.length, unreadable: queue.errors, items };
    if (flags.has("json")) console.log(JSON.stringify(out, null, 2));
    else if (!items.length) console.log(`fila vazia (${queueDir})`);
    else for (const i of items) console.log(`${i.video_id}\t${i.action}\t${i.reason}`);
    return queue.errors.length ? 1 : 0;
  }

  const kind = values["record"];
  const videoId = values["video"];
  if (!kind || !["pinned", "failed", "skipped"].includes(kind) || !videoId) {
    console.error("uso: youtube-pin-comment.ts --plan [--json] | --record pinned|failed|skipped --video ID [--note \"...\"] [--final]");
    return 2;
  }
  const request = queue.requests.find((r) => r.video_id === videoId);
  if (!request) {
    console.error(`youtube-pin-comment: sem pedido legível para ${videoId} em ${queueDir}`);
    return 1;
  }
  if (request.status !== "pending") {
    console.error(`youtube-pin-comment: pedido de ${videoId} já resolvido (${request.status}); nada gravado`);
    return 0;
  }
  const note = (values["note"] ?? "").trim();
  let outcome: YouTubePinOutcome;
  if (kind === "pinned") {
    // #573: o clique só conta com a API mostrando o nosso comentário em 1º por relevância.
    const read = await check(request);
    if (!read.ok) {
      console.error(`youtube-pin-comment: verificação pela API falhou (${read.error}); nada gravado. Rode --record pinned de novo, ou --record failed`);
      return 1;
    }
    if (read.check.kind !== "ours-on-top") {
      console.error(`youtube-pin-comment: a API não mostra o nosso comentário em 1º (${read.check.kind}); pinned NÃO gravado. Registre --record failed --note "..."`);
      return 1;
    }
    outcome = { kind: "pinned" };
  } else if (kind === "skipped") {
    if (!note) {
      console.error("youtube-pin-comment: --record skipped exige --note com o motivo");
      return 2;
    }
    outcome = { kind: "skipped", reason: note };
  } else {
    outcome = { kind: "failed", reason: note || "falha sem motivo registrado", final: flags.has("final") };
  }
  const now = new Date();
  const next = nextYouTubePinRequest(request, outcome, now);
  writeYouTubePinRequest(queueDir, next.request);
  console.log(JSON.stringify({ video_id: videoId, status: next.request.status, attempts: next.request.attempts, reason: next.request.last_reason ?? null }, null, 2));
  if (!next.notice) return 0;
  const sent = await sendPushNotification(next.notice, { platformConfigPath: join(ROOT, "platform.config.json") });
  if (!sent.ok) {
    console.error(`youtube-pin-comment: e-mail de falha ao editor NÃO saiu (${sent.error ?? "?"}); o timer do 300 alarma pelo pedido (failure_notice_delivered=false)`);
    return 1;
  }
  writeYouTubePinRequest(queueDir, { ...next.request, failure_notice_delivered: true });
  console.error(`[ok] e-mail de falha enviado ao editor: ${next.notice.subject}`);
  return 0;
}

if (isMainModule(import.meta.url)) {
  main().then((code) => process.exit(code));
}
