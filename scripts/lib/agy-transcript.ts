/**
 * Uso de tokens da conversa do Antigravity (`agy`), no lugar do transcript do
 * Claude Code (#17936). Só números: o conteúdo das linhas nunca sai daqui.
 *
 * Cobre a conversa raiz. Os despachos do `agy-agent.ts` rodam num HOME
 * descartável e não entram no total do stage, que sai menor que o real; o uso
 * deles vai para o `_internal/cost.json` (`agy-agent-cost.ts`, #18037).
 *
 * O formato do transcript do app desktop não foi confirmado: sem os campos de
 * tokens sai `agy_transcript_without_token_fields`, nunca um número estimado.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageEntry } from "./session-transcript.ts";

/** O guard do `agy` exporta isto (e o id da conversa em `CLAUDE_CODE_SESSION_ID`) em todo `run_command`. */
export function isAgySession(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DIARIA_EDITION_BACKEND === "agy";
}

/** O CLI grava em `antigravity-cli`; o app desktop, em `antigravity` (#18030). */
export function agyTranscriptPaths(conversationId: string, home = homedir()): string[] {
  return ["antigravity-cli", "antigravity"].map((app) =>
    join(home, ".gemini", app, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"));
}

export type AgyUsageRead =
  | { ok: true; entries: UsageEntry[]; parseErrors: number }
  | { ok: false; reason: "agy_session_id_missing" | "agy_transcript_not_found" | "agy_transcript_unreadable" | "agy_transcript_without_token_fields" };

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** `input_tokens` do `agy` já vem sem o cache, como no Claude (#17652). */
export function readAgyUsage(conversationId: string | null, home = homedir()): AgyUsageRead {
  // O id vira nome de pasta: nada de separador nem `..`.
  if (!conversationId || !/^[\w-]+$/.test(conversationId)) return { ok: false, reason: "agy_session_id_missing" };
  const path = agyTranscriptPaths(conversationId, home).find((p) => existsSync(p));
  if (!path) return { ok: false, reason: "agy_transcript_not_found" };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { ok: false, reason: "agy_transcript_unreadable" };
  }
  const entries: UsageEntry[] = [];
  let parseErrors = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let e: Record<string, unknown> | null;
    try {
      e = JSON.parse(line) as Record<string, unknown> | null;
    } catch {
      parseErrors++;
      continue;
    }
    if (!e || (typeof e.input_tokens !== "number" && typeof e.output_tokens !== "number")) continue;
    entries.push({
      timestamp: typeof e.created_at === "string" ? e.created_at : "",
      model: typeof e.model === "string" ? e.model : "agy-desconhecido",
      inputTokens: count(e.input_tokens),
      outputTokens: count(e.output_tokens),
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: count(e.cache_read_tokens),
      sessionFile: path,
      isSidechain: false,
    });
  }
  if (entries.length === 0) return { ok: false, reason: "agy_transcript_without_token_fields" };
  return { ok: true, entries, parseErrors };
}
