/**
 * Veredito da sonda do par efetivo por sessão (#16787):
 * `data/overnight/.model-probe-{session_id}.json`. `effective-model-probe.ts`
 * grava, `overnight-session-marker.ts --phase autonomous` exige. Arquivo à parte
 * do marker para sobreviver ao `--start` do resume.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface ModelProbeRecord {
  ok: boolean;
  at: string;
  model: string;
  effort: string;
  /** Motivo de `--accept-divergent-model`; uma sonda nova o apaga. */
  accepted?: string;
}

export function modelProbePath(repoRoot: string, sessionId: string): string {
  return join(repoRoot, "data", "overnight", `.model-probe-${sessionId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
}

export function readModelProbe(repoRoot: string, sessionId: string): ModelProbeRecord | null {
  const path = modelProbePath(repoRoot, sessionId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ModelProbeRecord;
  } catch {
    return null;
  }
}

export function recordModelProbe(repoRoot: string, sessionId: string, record: ModelProbeRecord): void {
  const path = modelProbePath(repoRoot, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(record), "utf8");
}

/**
 * A fase autônoma só abre com sonda aprovada da própria sessão. A saída para quem
 * decidiu seguir no par divergente é `acceptReason` (resposta do editor no
 * briefing), que exige uma sonda registrada e fica gravada. Devolve a mensagem de
 * recusa, ou `null` quando pode seguir.
 */
export function autonomousRefusal(repoRoot: string, sessionId: string, acceptReason?: string): string | null {
  const record = readModelProbe(repoRoot, sessionId);
  if (!record) {
    return (
      "--phase autonomous recusado: não há sonda do par efetivo desta sessão (#16787). Rode " +
      "`npx tsx scripts/lib/effective-model-probe.ts` standalone e repita."
    );
  }
  if (record.ok || record.accepted) return null;
  const reason = acceptReason?.trim();
  if (!reason) {
    return (
      `--phase autonomous recusado: a sonda desta sessão leu ${record.model}/${record.effort}, ` +
      "fora do par configurado (#16787). Troque o modelo e sonde de novo, ou, SÓ com a resposta do editor no " +
      'briefing para manter, passe --accept-divergent-model "motivo".'
    );
  }
  recordModelProbe(repoRoot, sessionId, { ...record, accepted: reason });
  return null;
}
