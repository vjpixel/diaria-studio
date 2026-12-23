/**
 * captured-reply-lookup.ts (#16423)
 *
 * Remetente de uma resposta de leitor, lido do arquivo da passada
 * (`captured-replies.json`) pelo `thread_id`. Nome e endereço vêm de fora:
 * passam de arquivo para script, nunca pela linha de comando.
 */
import { readFileSync } from "node:fs";

/** Id de thread do Gmail: alfanumérico, `_` e `-`; nunca começa com `-`. */
export const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface CapturedSender {
  /** Header `From` como capturado (`Nome <endereço>`). */
  from: string;
  /** Endereço em minúsculas. */
  email: string;
}

/**
 * Lança quando o id é inválido, o arquivo não abre, a thread não está nele ou o
 * `From` não traz endereço. Com várias linhas da mesma thread, vale a mais
 * recente por `date`.
 */
export function readCapturedSender(inPath: string, threadId: string): CapturedSender {
  if (!THREAD_ID_RE.test(threadId)) throw new Error("--thread-id fora do formato de id de thread");
  const parsed = JSON.parse(readFileSync(inPath, "utf8")) as unknown;
  const list = Array.isArray(parsed) ? parsed : (parsed as { threads?: unknown } | null)?.threads;
  if (!Array.isArray(list)) throw new Error(`${inPath}: esperado um array de respostas capturadas`);
  const time = (r: { date?: unknown }) => Date.parse(String(r.date ?? "")) || 0;
  const rows = (list as Array<{ thread_id?: unknown; from?: unknown; date?: unknown } | null>)
    .filter((r): r is { thread_id: string; from?: unknown; date?: unknown } => r?.thread_id === threadId)
    .sort((a, b) => time(a) - time(b));
  const from = rows.at(-1)?.from;
  if (typeof from !== "string" || !from.trim()) {
    throw new Error(`thread ${threadId} sem remetente em ${inPath}`);
  }
  // O ÚLTIMO `<…>` é o endereço: o nome de exibição pode trazer um antes.
  const angled = [...from.matchAll(/<([^<>]*)>/g)].at(-1)?.[1];
  const email = (angled ?? from).trim().toLowerCase();
  if (!/^[^\s@<>]+@[^\s@<>]+$/.test(email)) throw new Error(`thread ${threadId}: remetente sem endereço de e-mail`);
  return { from, email };
}
