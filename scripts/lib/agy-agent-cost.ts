/**
 * Leva o `usage` que o `agy-agent.ts` recebe ao `_internal/cost.json` da edição
 * (#18037): no `agy` não há tool `Agent`, e o hook do #17246 nunca dispara.
 *
 * Um despacho é gravado uma vez só: dentro do runner, na captura que ele já
 * consolida (`DIARIA_AGENT_COST_CAPTURE`); fora dele, direto no `cost.json`.
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { AgyUsage } from "./agy-agent-call.ts";
import { AGENT_COST_CAPTURE_ENV } from "./agent-cost-capture.ts";
import { readCostArtifactFromDisk, writeCostArtifact } from "./edition-cost.ts";
import { withFileLock } from "./file-lock.ts";
import { loadDoc } from "./stage-status.ts";

export interface AgyDispatch {
  agent: string;
  model: string;
  usage: AgyUsage;
  durationMs: number;
  /** `--input-file` e `--out`: é deles que sai a edição (`--read` pode citar outra). */
  paths: readonly string[];
}

const EDITION_PATH = /^(.*[/\\]data[/\\]editions[/\\](?:\d{4}[/\\])?(\d{6}))[/\\]/;

/** Total da execução; sem nenhum campo numérico, `null` (nunca um número estimado). */
export function agyTotalTokens(u: AgyUsage): number | null {
  if (typeof u.total_tokens === "number") return u.total_tokens;
  // Como no `total_tokens` do agy: `thinking` já vem dentro da saída e `cache_read` fica fora.
  const parts = [u.input_tokens, u.output_tokens].filter((v) => typeof v === "number");
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}

/** Etapa em andamento pelo `stage-status.json`; sem nenhuma, `null`. */
function runningStage(editionDir: string, edition: string): number | null {
  const running = loadDoc(editionDir, edition).rows.filter((r) => r.status === "running");
  running.sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""));
  return running.at(-1)?.stage ?? null;
}

/**
 * Nunca lança: medição não derruba o despacho. Devolve o aviso quando o uso
 * não foi gravado; `null` quando foi, ou quando não há edição a que atribuir.
 */
export function recordAgyAgentCost(d: AgyDispatch, env: NodeJS.ProcessEnv = process.env): string | null {
  const lost = (why: string) => `custo do ${d.agent} não registrado: ${why}`;
  try {
    const tokens = agyTotalTokens(d.usage);
    const line = {
      agent_type: d.agent,
      ...(tokens === null ? {} : { subagent_tokens: tokens }),
      tool_uses: 0,
      duration_ms: d.durationMs,
      model: d.model,
      source: "agy" as const,
    };
    const capture = env[AGENT_COST_CAPTURE_ENV];
    if (capture) {
      try {
        appendFileSync(capture, JSON.stringify(line) + "\n");
        return null;
      } catch {
        // captura de um runner que já terminou: grava direto
      }
    }
    const match = d.paths.map((p) => resolve(p).match(EDITION_PATH)).find(Boolean);
    if (!match) return null;
    const [, editionDir, edition] = match;
    if (tokens === null) return lost("o agy não devolveu contagem de tokens");
    const stage = runningStage(editionDir, edition);
    if (stage === null) return lost(`nenhuma etapa em andamento na edição ${edition}`);
    const internal = resolve(editionDir, "_internal");
    const path = resolve(internal, "cost.json");
    mkdirSync(internal, { recursive: true });
    // Despachos paralelos (`&`) disputam o mesmo arquivo.
    withFileLock(`${path}.lock`, () => {
      if (existsSync(path) && !readCostArtifactFromDisk(editionDir)) throw new Error("cost.json existente é ilegível; não sobrescrito");
      writeCostArtifact(editionDir, edition, [{ ...line, subagent_tokens: tokens, stage, recorded_at: new Date().toISOString() }]);
    }, 10_000, { foreignHostStaleMs: 60_000 });
    return null;
  } catch (e) {
    return lost((e as Error).message);
  }
}
