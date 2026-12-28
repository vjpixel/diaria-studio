/**
 * linkedin-video-guiado.ts (#16582) — troca o carrossel do LinkedIn pelo vídeo
 * aprovado do destaque. O webhook e o Worker só levam imagem, então o
 * agendamento do vídeo é feito no compositor da página, no navegador. Este
 * script prepara o arquivo e a legenda e, depois, cancela o carrossel da fila.
 *
 * 1. `--edition-dir DIR`: baixa o vídeo, comprime abaixo de 10 MB (teto do
 *    envio de arquivo pelo Chrome) e imprime arquivo, legenda e horário. Não
 *    mexe na fila: se nada mais for feito, sai o carrossel.
 * 2. agendar o vídeo no compositor da página, com essa legenda e horário.
 * 3. `--edition-dir DIR --confirmar`: cancela o carrossel e regrava o registro.
 *    Sem confirmação (exit 1), a fila e o registro de disparo do Worker decidem
 *    o que fazer: nunca os dois no ar, nem nenhum.
 *
 * Precisa de ffmpeg e ffprobe no passo 1.
 */
import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv();

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, applyCliAction, type CliSpec } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { resolveEditionDirArgOrExit } from "./lib/resolve-edition-dir-arg.ts";
import { appendSocialPosts, readSocialPublished, resolveSubtype, type PostEntry } from "./lib/social-published-store.ts";
import { cancelWorkerQueueEntryConditional, resolveSocialWorkerToken, resolveSocialWorkerUrl, type ConditionalCancelResult } from "./lib/worker-queue-client.ts";
import { downloadVideo, pickDestaqueVideo } from "./publish-destaque-short.ts";
import { safeFetch } from "./lib/safe-fetch.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_SPEC: CliSpec = { script: "scripts/linkedin-video-guiado.ts", booleans: ["confirmar"], values: ["edition-dir"] };
export const LINKEDIN_GUIDED_ROUTE = "linkedin_guiado";
const MAX_BYTES = 10_000_000;
/** Folga mínima até o disparo: agendar no compositor leva alguns minutos. */
const MIN_LEAD_MS = 15 * 60_000;

/**
 * A entry principal do LinkedIn do destaque que ainda dá para trocar. Lança com o motivo quando não dá.
 * A folga (`minLeadMs`) só vale para começar a troca: na confirmação o vídeo já
 * está agendado e quem decide é o cancelamento condicional do Worker.
 */
export function linkedinEntryToSwap(
  posts: readonly PostEntry[],
  destaque: string,
  now: Date,
  minLeadMs: number = MIN_LEAD_MS,
): PostEntry & { worker_queue_key: string } {
  const e = posts.find((p) => p.platform === "linkedin" && p.destaque === destaque && resolveSubtype(p) === "main");
  if (!e) throw new Error(`linkedin/${destaque}: sem post no registro (a Etapa 5 já rodou?)`);
  if (e.route === LINKEDIN_GUIDED_ROUTE) throw new Error(`linkedin/${destaque}: já trocado pelo vídeo`);
  if (e.status !== "scheduled" || typeof e.worker_queue_key !== "string" || !e.worker_queue_key) {
    throw new Error(`linkedin/${destaque}: status ${e.status} sem agendamento na fila do Worker`);
  }
  if (!(Date.parse(e.scheduled_at ?? "") - now.getTime() >= minLeadMs)) {
    throw new Error(`linkedin/${destaque}: dispara em menos de 15 min (ou já disparou); fica o carrossel`);
  }
  return e as PostEntry & { worker_queue_key: string };
}

export type SwapAction = "registrado" | "apagar_video" | "rodar_de_novo" | "conferir_pagina";

export interface SwapDeps {
  cancel: (key: string) => Promise<ConditionalCancelResult>;
  /** Status dos registros de `GET /fired?key=`; `null` = não respondeu. */
  firedStatuses: (key: string) => Promise<string[] | null>;
  /** Entry de `GET /list`; `"absent"` = fora da fila; `null` = não respondeu. */
  queueEntry: (key: string) => Promise<{ cancelled?: boolean } | "absent" | null>;
  now?: Date;
}

/**
 * Cancelamento sem confirmação (resposta perdida, rodada repetida): o carrossel
 * pode já estar cancelado. Só decide por prova do Worker.
 */
async function resolveUnconfirmed(key: string, scheduledAt: string | null, deps: SwapDeps): Promise<SwapAction> {
  const fired = await deps.firedStatuses(key);
  if (fired === null) return "conferir_pagina";
  if (fired.includes("fired")) return "apagar_video";
  if (fired.includes("send_unknown")) return "conferir_pagina";
  const queued = await deps.queueEntry(key);
  if (queued === null) return "conferir_pagina";
  if (queued !== "absent") return queued.cancelled === true ? "registrado" : "rodar_de_novo";
  // Fora da fila, sem disparo e antes do horário: foi cancelado. Depois dele, não há prova.
  return Date.parse(scheduledAt ?? "") > (deps.now ?? new Date()).getTime() ? "registrado" : "conferir_pagina";
}

/** Cancela o carrossel e regrava o registro. Só `registrado` mexe no registro. */
export async function confirmLinkedInVideo(
  input: { publishedPath: string; destaque: string } & SwapDeps,
): Promise<{ action: SwapAction; outcome: ConditionalCancelResult["outcome"] }> {
  const entry = linkedinEntryToSwap(readSocialPublished(input.publishedPath).posts, input.destaque, new Date(), -Infinity);
  const result = await input.cancel(entry.worker_queue_key);
  const action: SwapAction =
    result.outcome === "cancelled"
      ? "registrado"
      : result.outcome === "refused" && result.reason === "already_fired"
        ? "apagar_video"
        : await resolveUnconfirmed(entry.worker_queue_key, entry.scheduled_at, input);
  if (action === "registrado") {
    const { worker_queue_key: _k, ...rest } = entry;
    appendSocialPosts(input.publishedPath, [{ ...rest, route: LINKEDIN_GUIDED_ROUTE, carousel_format: "video" }]);
  }
  return { action, outcome: result.outcome };
}

async function workerGet<T>(workerUrl: string, token: string, path: string): Promise<T | null> {
  try {
    const res = await safeFetch(`${workerUrl.replace(/\/+$/, "")}${path}`, { headers: { "X-Diaria-Token": token }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return (await res.json()) as T;
  } catch (e) {
    console.error(`Worker ${path.split("?")[0]}: ${(e as Error).message}`);
    return null;
  }
}

type QueueItem = { key: string; text?: string; cancelled?: boolean };

const ACTION_MESSAGE: Record<SwapAction, string> = {
  registrado: "carrossel cancelado; vale o vídeo agendado no compositor",
  apagar_video: "o carrossel já saiu (ou está registrado como disparado): APAGUE o vídeo agendado no LinkedIn",
  rodar_de_novo: "o carrossel segue na fila: rode --confirmar de novo; sem confirmação até o horário, APAGUE o vídeo",
  conferir_pagina: "não dá para afirmar o que aconteceu com o carrossel: CONFIRA a página do LinkedIn antes de apagar qualquer coisa",
};

function run(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 600_000 });
  if (r.error || r.status !== 0) throw new Error(`${cmd} falhou: ${r.error?.message ?? (r.stderr ?? "").trim().slice(-400)}`);
  return r.stdout;
}

async function prepareFile(url: string, dir: string, destaque: string): Promise<string> {
  const bytes = await downloadVideo(url);
  mkdirSync(dir, { recursive: true });
  const original = resolve(dir, `${destaque}.mp4`);
  writeFileSync(original, bytes);
  if (statSync(original).size < MAX_BYTES) return original;
  const seconds = Number(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", original]).trim());
  if (!(seconds > 0)) throw new Error("ffprobe não devolveu a duração");
  const out = resolve(dir, `${destaque}-menor.mp4`);
  const rate = Math.floor((MAX_BYTES * 8 * 0.9) / seconds);
  run("ffmpeg", ["-y", "-i", original, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-b:v", `${rate}`, "-maxrate", `${rate}`, "-bufsize", `${rate * 2}`, "-c:a", "copy", "-movflags", "+faststart", out]);
  if (statSync(out).size >= MAX_BYTES) throw new Error(`vídeo comprimido ainda passa de 10 MB (${statSync(out).size} bytes)`);
  return out;
}

async function main(): Promise<number> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) return cliExit;
  const { flags, values } = parseArgs(process.argv.slice(2));
  if (!values["edition-dir"]) {
    console.error("ERRO: --edition-dir é obrigatório.");
    return 1;
  }
  const editionDir = resolveEditionDirArgOrExit(values["edition-dir"], { root: ROOT });
  const internal = resolve(editionDir, "_internal", "06-social-published.json");
  const legacy = resolve(editionDir, "06-social-published.json");
  const publishedPath = !existsSync(internal) && existsSync(legacy) ? legacy : internal;
  const video = pickDestaqueVideo(editionDir);
  if (!video) {
    console.log("sem vídeo aprovado nesta edição: nada a trocar");
    return 0;
  }
  const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
  const workerUrl = resolveSocialWorkerUrl(config);
  const token = resolveSocialWorkerToken();
  if (!workerUrl || !token) {
    console.error("ERRO: Worker não configurado (DIARIA_LINKEDIN_CRON_URL/TOKEN).");
    return 1;
  }

  const queueItems = async () => (await workerGet<{ items?: QueueItem[] }>(workerUrl, token, "/list"))?.items ?? null;

  if (flags.has("confirmar")) {
    let r;
    try {
      r = await confirmLinkedInVideo({
        publishedPath,
        destaque: video.destaque,
        cancel: (key) => cancelWorkerQueueEntryConditional(workerUrl, token, key),
        firedStatuses: async (key) => {
          const body = await workerGet<{ items?: Array<{ status?: string }> }>(workerUrl, token, `/fired?key=${encodeURIComponent(key)}`);
          return Array.isArray(body?.items) ? body.items.map((i) => i.status ?? "") : null;
        },
        queueEntry: async (key) => {
          const items = await queueItems();
          return items && (items.find((i) => i.key === key) ?? "absent");
        },
      });
    } catch (e) {
      console.error(`ERRO: ${(e as Error).message}. Confira a página do LinkedIn antes de apagar o vídeo agendado.`);
      return 1;
    }
    const message = `linkedin/${video.destaque}: ${ACTION_MESSAGE[r.action]} (cancelamento: ${r.outcome})`;
    if (r.action === "registrado") console.log(message);
    else console.error(`ERRO: ${message}`);
    return r.action === "registrado" ? 0 : 1;
  }

  const entry = linkedinEntryToSwap(readSocialPublished(publishedPath).posts, video.destaque, new Date());
  const items = await queueItems();
  if (!items) throw new Error("Worker /list não respondeu");
  const queued = items.find((i) => i.key === entry.worker_queue_key && i.cancelled !== true);
  if (!queued?.text) throw new Error(`linkedin/${video.destaque}: agendamento não está na fila do Worker`);
  const file = await prepareFile(video.url, resolve(editionDir, "_internal", "linkedin-video"), video.destaque);
  console.log(JSON.stringify({ destaque: video.destaque, arquivo: file, horario: entry.scheduled_at, legenda: queued.text }, null, 2));
  console.log("Agende o vídeo na página diar.ia.br com essa legenda e horário e rode de novo com --confirmar.");
  return 0;
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error("Fatal error:", e) });
}
