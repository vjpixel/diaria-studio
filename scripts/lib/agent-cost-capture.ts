/**
 * scripts/lib/agent-cost-capture.ts (#17246)
 *
 * Custo por agente sem depender do modelo: o runner liga o hook
 * `scripts/agent-cost-hook.mjs` no spawn e consolida a captura em `cost.json`.
 *
 * Por que hook: o `--output-format json` só separa por MODELO (`modelUsage`,
 * https://code.claude.com/docs/en/agent-sdk/cost-tracking) e
 * `--no-session-persistence` não deixa transcript. Os campos lidos são os de
 * `tool_response` do `Agent` em primeiro plano
 * (https://code.claude.com/docs/en/hooks, seção "Agent"). `totalTokens` é só a
 * ÚLTIMA requisição do subagente, não o total da execução.
 */

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCostArtifact,
  readCostArtifactFromDisk,
  serializeCostArtifact,
  type AgentCostEntry,
} from "./edition-cost.ts";

export const AGENT_COST_CAPTURE_ENV = "DIARIA_AGENT_COST_CAPTURE";

/** Bloco `hooks` do `--settings` do spawn (soma aos hooks do projeto). */
export function buildAgentCostHooks(repoRootAbs: string): Record<string, unknown> {
  const group = [
    {
      matcher: "Agent|Task",
      hooks: [{ type: "command", command: "node", args: [join(repoRootAbs, "scripts", "agent-cost-hook.mjs")], timeout: 10 }],
    },
  ];
  return { PostToolUse: group, PostToolUseFailure: group };
}

export interface CostCapture {
  /** Arquivo que o hook preenche; `null` quando não deu para criar o temporário. */
  file: string | null;
  /** Entradas de `cost.json` antes do spawn. */
  entriesBefore: number;
}

export function startCostCapture(editionDir: string): CostCapture {
  // Existe mas não deu para ler: sem saber o que é anterior ao spawn, nada sai.
  const entriesBefore =
    readCostArtifactFromDisk(editionDir)?.entries.length ??
    (existsSync(join(editionDir, "_internal", "cost.json")) ? Infinity : 0);
  try {
    return { file: join(mkdtempSync(join(tmpdir(), "diaria-agent-cost-")), "capture.jsonl"), entriesBefore };
  } catch {
    return { file: null, entriesBefore };
  }
}

export interface CostCaptureResult {
  /** Dispatches gravados em `cost.json`. */
  recorded: number;
  /** `agent_type` de cada dispatch visto sem números (falha ou background). */
  unmeasured: string[];
}

export function parseCaptureLines(
  raw: string,
  stage: number,
  recordedAt: string,
): { entries: AgentCostEntry[]; unmeasured: string[] } {
  const entries: AgentCostEntry[] = [];
  const unmeasured: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    let c: Record<string, unknown>;
    try {
      c = JSON.parse(line) as Record<string, unknown>;
    } catch {
      unmeasured.push("linha ilegível");
      continue;
    }
    const agentType = typeof c.agent_type === "string" ? c.agent_type : "desconhecido";
    const { subagent_tokens, tool_uses, duration_ms } = c;
    if (typeof subagent_tokens !== "number" || typeof tool_uses !== "number" || typeof duration_ms !== "number") {
      unmeasured.push(agentType);
      continue;
    }
    entries.push({
      stage,
      agent_type: agentType,
      subagent_tokens,
      tool_uses,
      duration_ms,
      recorded_at: recordedAt,
      source: c.source === "agy" ? "agy" : "hook", // #18037: o agy-agent.ts anexa ao mesmo arquivo
      ...(typeof c.model === "string" ? { model: c.model } : {}),
    });
  }
  return { entries, unmeasured };
}

/**
 * Consolida a captura de um spawn. O que o modelo gravou DURANTE o spawn via
 * `record-agent-costs.ts` para um agente que o hook mediu sai (contaria duas
 * vezes); o que veio antes do spawn fica. Lança em `cost.json` ilegível para
 * não sobrescrevê-lo.
 */
export function finishCostCapture(
  capture: CostCapture,
  editionDir: string,
  edition: string,
  stage: number,
): CostCaptureResult {
  const { file, entriesBefore } = capture;
  if (!file) return { recorded: 0, unmeasured: [] };
  try {
    if (!existsSync(file)) return { recorded: 0, unmeasured: [] };
    const { entries, unmeasured } = parseCaptureLines(readFileSync(file, "utf8"), stage, new Date().toISOString());
    if (entries.length > 0) {
      const current = readCostArtifactFromDisk(editionDir);
      const path = join(editionDir, "_internal", "cost.json");
      if (!current && existsSync(path)) throw new Error("cost.json existente é ilegível; não sobrescrito");
      const all = current?.entries ?? [];
      const measured = new Set(entries.map((e) => e.agent_type));
      const merged = [
        ...all.slice(0, entriesBefore),
        ...all.slice(entriesBefore).filter((e) => !measured.has(e.agent_type)),
        ...entries,
      ];
      mkdirSync(join(editionDir, "_internal"), { recursive: true });
      writeFileSync(path, serializeCostArtifact(buildCostArtifact(edition, merged)), "utf8");
    }
    return { recorded: entries.length, unmeasured };
  } finally {
    try {
      rmSync(join(file, ".."), { recursive: true, force: true });
    } catch {
      /* temporário órfão não importa */
    }
  }
}

/** Etapas que despacham agentes e cujo custo se cobra. */
export const COSTED_STAGES = [1, 2] as const;

/** Aviso por etapa concluída sem entrada em `cost.json`; `null` se nada falta. */
export function missingCostWarning(editionDir: string, doneStages: readonly number[]): string | null {
  if (doneStages.length === 0) return null;
  const artifact = readCostArtifactFromDisk(editionDir);
  if (!artifact) return `edição sem _internal/cost.json legível (etapas concluídas: ${doneStages.join(", ")})`;
  const missing = doneStages.filter((s) => !artifact.entries.some((e) => e.stage === s));
  return missing.length > 0 ? `cost.json sem entrada de agente para a(s) etapa(s) ${missing.join(", ")}` : null;
}
