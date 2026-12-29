#!/usr/bin/env npx tsx
/**
 * reschedule-worker-queue-post.ts (#6607)
 *
 * CLI de reagendamento ad-hoc de um post já enfileirado no Worker
 * `diaria-linkedin-cron` (LinkedIn/Instagram/Threads compartilham o mesmo
 * endpoint `/queue`, ver `scripts/lib/worker-queue-client.ts`).
 *
 * Substitui a técnica ad-hoc de "DELETE via curl + POST via curl" que
 * causou o incidente #6607: reagendamento de posts LinkedIn/Instagram
 * D1/D2 criou entradas DUPLICADAS na fila porque o DELETE não verificava
 * se a key original já tinha sido consumida (post já disparado — o cron
 * remove a entry do KV após postar) antes de re-enfileirar. Desta vez sem
 * impacto real (duplicatas detectadas e canceladas manualmente antes de
 * disparar), mas o risco existe pra futuras edições.
 *
 * Mecanismo (#16427): a original é LIDA por `GET /list` e todos os campos dela
 * (`action`, `webhook_target`, alvo do comentário, carrossel, documento...) vão
 * junto no pedido novo — antes só texto/imagem iam, e um comentário virava post
 * novo na página. Ordem: enfileira a NOVA, confirma, e só então cancela a
 * original pelo cancelamento condicional (`POST /queue-cancel/:key`, que recusa
 * se ela já saiu ou está saindo). A nova só é cancelada com prova de que a
 * original disparou; em dúvida (404, disparo em andamento) ela fica e o erro
 * traz as duas keys e o que conferir. A original nunca é apagada antes de a
 * nova estar confirmada, e qualquer estado
 * em que as duas possam estar vivas é erro alto com as duas keys.
 *
 * Uso:
 *   npx tsx scripts/reschedule-worker-queue-post.ts \
 *     --key "queue:d1:260828" \
 *     --scheduled-at "2026-08-29T13:00:00Z" \
 *     [--text "..."] [--destaque d1] \
 *     [--channel linkedin] \
 *     [--image-url "https://..."] \
 *     [--image-urls "https://...,https://..."] \
 *     [--worker-url ...] [--token ...]
 *
 * Sem `--text`/`--destaque`/imagem, vale o que está na original. `--channel`,
 * se passado, precisa ser o canal dela.
 *
 * `--worker-url`/`--token` são opcionais — default lê
 * `DIARIA_LINKEDIN_CRON_URL`/`DIARIA_LINKEDIN_CRON_TOKEN` do env (mesmo
 * par usado por `publish-linkedin.ts`/`publish-instagram.ts`/
 * `publish-threads.ts`).
 *
 * Exit codes:
 *   0 — reagendado: a nova está na fila e a original não está mais.
 *   1 — erro de uso, pedido recusado ou estado a conferir à mão (a mensagem diz
 *       o que está na fila e o que fazer).
 *   2 — Worker não configurado (sem URL/token).
 *   3 — a original não está na fila (já disparou ou foi removida): nada feito.
 *   4 — não deu para ler a fila (`GET /list`): nada feito.
 */

import { createHash } from "node:crypto";
import {
  cancelWorkerQueueEntryConditional,
  postToWorkerQueue,
  WorkerQueueError,
  type WorkerQueuePayload,
} from "./lib/worker-queue-client.ts";
import { CONFIG } from "./lib/config.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";

loadProjectEnv();

/** Campos de estado da entry, que são do Worker e não vão no pedido novo. */
const WORKER_STATE_FIELDS = ["key", "created_at", "retry_count", "cancelled", "last_error", "reels_container"];

type QueueItem = Record<string, unknown> & { key: string };

async function listQueue(workerUrl: string, token: string): Promise<QueueItem[]> {
  const res = await fetch(workerUrl.replace(/\/+$/, "") + "/list", {
    headers: { "X-Diaria-Token": token },
    signal: AbortSignal.timeout(CONFIG.timeouts.makeWebhook),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`GET /list HTTP ${res.status}`);
  }
  const body = (await res.json()) as { items?: unknown };
  if (!Array.isArray(body.items)) throw new Error("GET /list sem `items` no corpo");
  return body.items as QueueItem[];
}

/** 409 e 503 `*_failed` do enqueue são recusas explícitas; 4xx idem. O resto (5xx, rede, corpo ilegível) é ambíguo. */
function isCertainRefusal(e: unknown): boolean {
  if (!(e instanceof WorkerQueueError)) return false;
  if (e.status >= 400 && e.status < 500) return true;
  return e.status === 503 && /(reschedule_cancel_failed|reels_container_clear_failed)/.test(e.body);
}

/**
 * A entry lida da fila é o pedido que foi mandado? Compara todos os campos dos
 * dois lados (menos os de estado): o que o pedido pode mudar (horário, texto,
 * destaque, imagem) e o que ele tira (`image_urls`). Ausente e `null` são iguais.
 */
function isRequestedEntry(entry: QueueItem, payload: Record<string, unknown>): boolean {
  const fields = new Set([...Object.keys(payload), ...Object.keys(entry)]);
  for (const f of WORKER_STATE_FIELDS) fields.delete(f);
  return [...fields].every((f) => JSON.stringify(entry[f] ?? null) === JSON.stringify(payload[f] ?? null));
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[name] = next;
        i++;
      } else {
        out[name] = "true";
      }
    }
  }
  return out;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);

  const key = args.key;
  const scheduledAt = args["scheduled-at"];
  const channel = args.channel;

  if (!key || !scheduledAt || Number.isNaN(Date.parse(scheduledAt))) {
    console.error(
      "Uso: reschedule-worker-queue-post.ts --key <queue:...> --scheduled-at <ISO> [--text <...>] " +
        "[--destaque <d1|d2|d3|...>] [--channel <linkedin|instagram|threads>] " +
        "[--image-url <url>] [--image-urls <url1,url2,...>] [--worker-url <url>] [--token <token>]",
    );
    return 1;
  }
  if (channel && channel !== "linkedin" && channel !== "instagram" && channel !== "threads") {
    console.error(`Erro: --channel inválido: ${channel} (esperado linkedin|instagram|threads)`);
    return 1;
  }

  const workerUrl = args["worker-url"] ?? process.env.DIARIA_LINKEDIN_CRON_URL ?? "";
  const token = args.token ?? process.env.DIARIA_LINKEDIN_CRON_TOKEN ?? "";
  if (!workerUrl || !token) {
    console.error(
      "Erro: Worker não configurado. Passe --worker-url/--token ou " +
        "configure DIARIA_LINKEDIN_CRON_URL/DIARIA_LINKEDIN_CRON_TOKEN no env.",
    );
    return 2;
  }

  let original: QueueItem | undefined;
  try {
    original = (await listQueue(workerUrl, token)).find((i) => i.key === key);
  } catch (e) {
    console.error(`ABORTADO: não deu para ler a fila (${(e as Error).message}) — nada foi alterado.`);
    return 4;
  }
  // Tombstone (`cancelled`) é post já cancelado: reagendar o ressuscitaria.
  if (!original || original.cancelled === true) {
    console.error(
      `ABORTADO: key ${key} não está na fila — provavelmente já disparou. Nada foi enfileirado. ` +
        "Confirme o status real do post (06-social-published.json / a própria rede) antes de reagendar à mão.",
    );
    return 3;
  }

  const originalChannel = (original.channel as string | undefined) ?? "linkedin";
  if (channel && channel !== originalChannel) {
    console.error(`Erro: --channel ${channel} não é o canal da original (${originalChannel}) — nada foi alterado.`);
    return 1;
  }
  const overridesImage = args["image-url"] !== undefined || args["image-urls"] !== undefined;
  if (overridesImage && (original.document_url || original.carousel_media)) {
    console.error(
      "Erro: a original tem documento/carrossel com vídeo, que venceria a imagem passada no disparo. " +
        "Reagende sem --image-url/--image-urls. Nada foi alterado.",
    );
    return 1;
  }

  const payload: Record<string, unknown> = Object.fromEntries(
    Object.entries(original).filter(([k]) => !WORKER_STATE_FIELDS.includes(k)),
  );
  payload.scheduled_at = scheduledAt;
  if (args.text !== undefined) payload.text = args.text;
  if (args.destaque !== undefined) payload.destaque = args.destaque;
  if (overridesImage) {
    payload.image_url = args["image-url"] ?? null;
    if (args["image-urls"]) payload.image_urls = args["image-urls"].split(",").map((s) => s.trim());
    else delete payload.image_urls;
  }
  // Sem chave, o retry do cliente (ou um 2º run) criaria duas entries: chave
  // determinística do pedido de reagendamento.
  if (typeof payload.idempotency_key !== "string") {
    const digest = createHash("sha256").update(JSON.stringify([key, payload])).digest("hex").slice(0, 32);
    payload.idempotency_key = `resched:${digest}`;
  }

  const retryNote = `Payload: ${JSON.stringify(payload)}`;
  let created: { key: string; duplicate?: boolean; previous_key?: unknown };
  try {
    created = await postToWorkerQueue(workerUrl, token, payload as unknown as WorkerQueuePayload, 2, "reschedule-worker-queue-post");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (isCertainRefusal(e)) {
      console.error(`O Worker recusou o reagendamento: ${msg}. A original ${key} não foi tocada por este script.`);
      return 1;
    }
    // Resposta perdida: a nova pode ter sido gravada. Consultar antes de decidir.
    let found: QueueItem | undefined;
    try {
      found = (await listQueue(workerUrl, token)).find((i) => isRequestedEntry(i, payload));
    } catch (listErr) {
      console.error(`[reschedule-worker-queue-post] releitura da fila falhou: ${(listErr as Error).message}`);
    }
    if (!found) {
      console.error(
        `DESCONHECIDO: o pedido de reagendamento terminou sem resposta (${msg}) e a fila não mostra a entry nova. ` +
          `Ela pode ter sido gravada mesmo assim, e o Worker pode já ter cancelado a original ${key} (este script não a ` +
          `apagou). Confira GET /list ` +
          `antes de qualquer envio manual; rodar este mesmo comando de novo não duplica (mesma idempotency_key). ${retryNote}`,
      );
      return 1;
    }
    created = { key: found.key, duplicate: true };
  }

  const done = () => {
    console.log(JSON.stringify({ deleted_old_key: created.key === key ? null : key, reenqueued: created }, null, 2));
    return 0;
  };
  // Mesma key: trocada no lugar. `previous_key`: o próprio Worker cancelou a original.
  if (created.key === key || created.previous_key === key) return done();

  const cancel = await cancelWorkerQueueEntryConditional(workerUrl, token, key);
  if (cancel.outcome === "cancelled") return done();

  const bothAlive =
    `AS DUAS ENTRIES PODEM ESTAR VIVAS: original ${key} e nova ${created.key}. Confira GET /list e cancele uma à mão AGORA.`;
  // Única prova de que a original disparou: o DO dela dizer que sim (ou que o
  // envio terminou ambíguo, e aí a nova seria um 2º envio de algo que pode ter saído).
  if (cancel.outcome === "refused" && (cancel.reason === "already_fired" || cancel.reason === "send_unknown")) {
    const rollback = await cancelWorkerQueueEntryConditional(workerUrl, token, created.key);
    if (rollback.outcome === "cancelled") {
      console.error(
        `ABORTADO: a original ${key} já disparou (${cancel.reason}). A nova ${created.key} foi cancelada; ` +
          `nada vai sair em dobro. Confira a rede. ${retryNote}`,
      );
      return 1;
    }
    console.error(
      `A original já disparou (${cancel.reason}) e o cancelamento da nova falhou (${rollback.outcome}). ${bothAlive}`,
    );
    return 1;
  }
  if (cancel.outcome === "not_found" || cancel.outcome === "refused") {
    // `not_found` é ambíguo (disparou, foi removida pelo próprio reagendamento
    // ou KV defasado) e `fire_in_progress` pode ser só uma reserva: cancelar a
    // nova aqui poderia tirar o post da fila.
    const why = cancel.outcome === "refused" ? `o Worker recusou: ${cancel.reason}` : "não está na fila";
    console.error(
      `ATENÇÃO: não dá para saber se a original ${key} disparou (${why}). A nova ${created.key} foi MANTIDA. ` +
        "Confira a rede, o 06-social-published.json e o GET /list: se a original publicou ou ainda está na fila, " +
        `cancele uma das duas; se não, deixe a nova. ${retryNote}`,
    );
    return 1;
  }
  console.error(`O cancelamento da original não se confirmou (${cancel.outcome}). ${bothAlive}`);
  return 1;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "reschedule-worker-queue-post.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  runCli(main, {
    onError: (err) => console.error("Erro fatal:", err instanceof Error ? err.message : String(err)),
  });
}
