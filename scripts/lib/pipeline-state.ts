/**
 * pipeline-state.ts (#780) — sentinel de conclusão por stage da pipeline.
 *
 * Sentinel path: {editionDir}/_internal/.step-{N}-done.json
 *
 * Leitores retornam resultados estruturados para que o CLI
 * decida o exit code. Logging é responsabilidade do caller.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export interface StepSentinel {
  step: number;
  completed_at: string;
  outputs: string[]; // relative paths from editionDir
  /**
   * sha256 (hex) do conteúdo de cada output no instante do write (#11698).
   * Liga o sentinel ao conteúdo aprovado: com `data/` sincronizado por
   * Google Drive, o sentinel pode chegar a outro host antes da versão nova dos
   * outputs, e só o hash distingue "versão aprovada" de "cópia pré-gate".
   * Output inexistente ou que não é arquivo fica fora do mapa. Consequência
   * da ausência (`scripts/lib/stage5-freshness.ts`): no sentinel do Stage 4
   * gravado antes de `OUTPUT_HASHES_REQUIRED_SINCE` a Etapa 5 segue com aviso
   * (conteúdo não conferido); depois do corte, sentinel sem hash ou arquivo
   * fora do mapa trava a Etapa 5 (`no_hash`) até o Stage 4 regravar o sentinel.
   */
  output_hashes?: Record<string, string>;
  /**
   * Sessão do Claude Code que gravou o sentinel (#14038), lida de
   * `CLAUDE_CODE_SESSION_ID` pelo `pipeline-sentinel.ts write`. Ausente
   * quando o ambiente não traz o id (teste, harness antigo, script fora do
   * Claude Code) e em todo sentinel anterior ao #14038. Consumidor:
   * `scripts/check-publish-session-boundary.ts`, que barra a Etapa 5 na
   * mesma sessão que aprovou o gate 4 (#6171).
   */
  session_id?: string;
  /**
   * Último ajuste pós-gate explícito; mantém a proveniência do gate (#14551).
   * `previous_hashes` são os hashes do gate ORIGINAL, preservados em todo
   * refresh seguinte (#14653); `earlier_refreshes` lista os refreshes
   * anteriores ao último; `bypass_reason` = invariantes da Etapa 4 ignorados.
   */
  hash_refresh?: {
    refreshed_at: string;
    reason: string;
    previous_hashes: Record<string, string>;
    earlier_refreshes?: Array<{ refreshed_at: string; reason: string; bypass_reason?: string }>;
    bypass_reason?: string;
  };
}

/** sha256 hex de um conteúdo. Fonte única do hash de `output_hashes` (#11698). */
export function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Hashes dos outputs que existem como arquivo (os demais ficam fora). */
export function computeOutputHashes(editionDir: string, outputs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of outputs) {
    const p = resolve(editionDir, rel);
    try {
      if (existsSync(p) && statSync(p).isFile()) out[rel] = sha256Hex(readFileSync(p));
    } catch (e) {
      // Arquivo sumindo no meio do sync: fica sem hash (o consumidor trata a
      // ausência como `no_hash`); o sentinel continua sendo gravado.
      console.warn(`[pipeline-state] hash de ${p} não calculado: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

export type AssertResult =
  | { ok: true }
  | { ok: false; reason: "sentinel_missing" }
  | { ok: false; reason: "outputs_missing"; missingOutputs: string[] }
  /**
   * #14133: o arquivo do sentinel existe, mas não tem o formato que o
   * `writeSentinel` grava (JSON ilegível, não-objeto, ou `outputs` ausente /
   * não-array / com item que não é string). Continua sendo rejeição, só que
   * com a causa real: antes o `outputs` ausente estourava TypeError e o JSON
   * ilegível virava `sentinel_missing`, os dois lidos como "stage não rodou".
   */
  | { ok: false; reason: "sentinel_malformed"; path: string; detail: string };

function sentinelPath(editionDir: string, step: number): string {
  return resolve(editionDir, "_internal", `.step-${step}-done.json`);
}

export function writeSentinel(
  editionDir: string,
  step: number,
  outputs: string[],
  opts: { sessionId?: string | null } = {},
): void {
  const internalDir = resolve(editionDir, "_internal");
  mkdirSync(internalDir, { recursive: true });
  const sessionId = opts.sessionId?.trim();
  const sentinel: StepSentinel = {
    step,
    completed_at: new Date().toISOString(),
    outputs,
    output_hashes: computeOutputHashes(editionDir, outputs),
    ...(sessionId ? { session_id: sessionId } : {}),
  };
  writeFileSync(sentinelPath(editionDir, step), JSON.stringify(sentinel, null, 2) + "\n", "utf8");
}

/**
 * Explicit post-gate editorial adjustment (#14551); never creates a gate. Throws on failure.
 *
 * `opts.normalize` (#14653) transforma o conteúdo antes do hash; o CLI passa a
 * reversão da URL da edição no `03-social.md` (`normalizeForApprovedHash` de
 * `stage5-freshness.ts`, injetada para não criar import circular). Os
 * invariantes da Etapa 4 rodam no CLI (`runRefreshHashes`), não aqui.
 *
 * `hash_refresh.previous_hashes` guarda os hashes do gate ORIGINAL: num 2º
 * refresh ele é mantido, e o refresh anterior vai para `earlier_refreshes`.
 */
export function refreshStage4Hashes(
  editionDir: string,
  reason: string,
  opts: { normalize?: (rel: string, content: Buffer) => Buffer; bypassReason?: string } = {},
): void {
  if (!reason.trim()) throw new Error("--reason é obrigatório para refresh-hashes");
  const result = assertSentinel(editionDir, 4);
  if (!result.ok) throw new Error(`gate 4 não pode ser atualizado: ${result.reason}`);
  const sentinel = readSentinel(editionDir, 4);
  if (!sentinel || sentinel.step !== 4 || !Number.isFinite(Date.parse(sentinel.completed_at))) {
    throw new Error("metadados do gate 4 inválidos");
  }
  const watched = [...new Set([...sentinel.outputs, "02-reviewed.md", "03-social.md"])];
  const hashes: Record<string, string> = {};
  for (const rel of watched) {
    const content = readFileSync(resolve(editionDir, rel));
    if (!content.length) throw new Error(`output vazio: ${rel}`);
    hashes[rel] = sha256Hex(opts.normalize ? opts.normalize(rel, content) : content);
  }
  const prior = sentinel.hash_refresh;
  const bypass = opts.bypassReason?.trim();
  const updated: StepSentinel = {
    ...sentinel,
    output_hashes: hashes,
    hash_refresh: {
      refreshed_at: new Date().toISOString(),
      reason: reason.trim(),
      // #14653: os hashes do gate original sobrevivem a refreshes sucessivos.
      previous_hashes: prior?.previous_hashes ?? sentinel.output_hashes ?? {},
      ...(prior
        ? {
            earlier_refreshes: [
              ...(prior.earlier_refreshes ?? []),
              { refreshed_at: prior.refreshed_at, reason: prior.reason, ...(prior.bypass_reason ? { bypass_reason: prior.bypass_reason } : {}) },
            ],
          }
        : {}),
      ...(bypass ? { bypass_reason: bypass } : {}),
    },
  };
  writeFileSync(sentinelPath(editionDir, 4), JSON.stringify(updated, null, 2) + "\n", "utf8");
}

export function sentinelExists(editionDir: string, step: number): boolean {
  return existsSync(sentinelPath(editionDir, step));
}

export function readSentinel(editionDir: string, step: number): StepSentinel | null {
  const p = sentinelPath(editionDir, step);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as StepSentinel;
  } catch {
    return null;
  }
}

/**
 * #2416 (+ sibling): resolve `sentinel.completed_at` para um epoch ms seguro
 * para usar como `nowMs`/`end` ao reparar stage-status.
 *
 * `new Date(malformed).getTime()` retorna NaN, que propaga para
 * `new Date(NaN).toISOString()` (em autoUpdateStageStatusOnSentinel) e lança
 * RangeError engolido por try/catch → no-op silencioso (stage nunca flipado
 * para done, sem warning). Este helper detecta o NaN e cai para `Date.now()`
 * emitindo um warn — o reparo ainda roda e o problema fica visível nos logs.
 *
 * Centraliza o guard que antes era duplicado em pipeline-sentinel.ts (#2416)
 * e backfill-stage-status.ts (sibling) — ambos operam sobre o mesmo
 * StepSentinel. `label` identifica o caller no warn (ex.: "pipeline-sentinel"
 * ou "backfill stage 3 (260619)").
 */
export function resolveSentinelEndMs(
  sentinel: StepSentinel,
  label: string,
): number {
  const t = new Date(sentinel.completed_at).getTime();
  if (Number.isNaN(t)) {
    console.warn(
      `[${label}] sentinel tem completed_at malformado="${sentinel.completed_at}" — caindo para Date.now() no reparo de stage-status`,
    );
    return Date.now();
  }
  return t;
}

/**
 * #14133: confere o formato mínimo que `assertSentinel` usa. Devolve a causa
 * em texto, ou `null` quando o sentinel serve.
 */
export function describeSentinelShapeProblem(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return `conteúdo não é um objeto JSON (${parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed})`;
  }
  const outputs = (parsed as { outputs?: unknown }).outputs;
  if (outputs === undefined) return "sem o campo outputs";
  if (!Array.isArray(outputs)) {
    return `outputs não é array (${outputs === null ? "null" : typeof outputs})`;
  }
  const bad = outputs.findIndex((o) => typeof o !== "string");
  if (bad >= 0) return `outputs[${bad}] não é string (${outputs[bad] === null ? "null" : typeof outputs[bad]})`;
  return null;
}

export function assertSentinel(editionDir: string, step: number): AssertResult {
  const p = sentinelPath(editionDir, step);
  if (!existsSync(p)) {
    return { ok: false, reason: "sentinel_missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    // Sumiu entre o existsSync e a leitura (sync do Drive): é ausência.
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: false, reason: "sentinel_missing" };
    return {
      ok: false,
      reason: "sentinel_malformed",
      path: p,
      detail: `JSON ilegível (${e instanceof Error ? e.message : String(e)})`,
    };
  }
  const problem = describeSentinelShapeProblem(parsed);
  if (problem !== null) {
    return { ok: false, reason: "sentinel_malformed", path: p, detail: problem };
  }
  const sentinel = parsed as StepSentinel;
  const missing = sentinel.outputs.filter(
    (rel) => !existsSync(resolve(editionDir, rel)),
  );
  if (missing.length > 0) {
    return { ok: false, reason: "outputs_missing", missingOutputs: missing };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Sub-step markers (#1330)
//
// Markers são sentinels mais granulares que cobrem sub-steps dentro de um
// stage (ex: Stage 1 tem 1h `inject-inbox-urls`, 1i `verify-accessibility`).
// Sentinels de step inteiro (1, 2, 3, 4) continuam existindo pra gate
// approval — markers cobrem invariantes intra-stage.
//
// Path: `{editionDir}/_internal/.marker-{name}.json` — name kebab-case.
//
// Caso 260518 (#594 recorrente): orchestrator pulou step 1h. Marker permite
// asserção determinística no início de step 1j (dedup) — sem marker, halt.
// ---------------------------------------------------------------------------

export interface SubStepMarker {
  name: string;
  completed_at: string;
  details?: Record<string, unknown>;
}

function markerPath(editionDir: string, name: string): string {
  // Validar name pra evitar path traversal (`../`, `/`, etc).
  if (!/^[a-z0-9-]+$/i.test(name)) {
    throw new Error(`Invalid marker name: ${name}. Use only [a-z0-9-].`);
  }
  return resolve(editionDir, "_internal", `.marker-${name}.json`);
}

export function writeMarker(
  editionDir: string,
  name: string,
  details?: Record<string, unknown>,
): void {
  const internalDir = resolve(editionDir, "_internal");
  mkdirSync(internalDir, { recursive: true });
  const marker: SubStepMarker = {
    name,
    completed_at: new Date().toISOString(),
    ...(details && { details }),
  };
  writeFileSync(markerPath(editionDir, name), JSON.stringify(marker, null, 2) + "\n", "utf8");
}

export function markerExists(editionDir: string, name: string): boolean {
  return existsSync(markerPath(editionDir, name));
}

export function readMarker(editionDir: string, name: string): SubStepMarker | null {
  const p = markerPath(editionDir, name);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as SubStepMarker;
  } catch {
    return null;
  }
}

export function assertMarker(editionDir: string, name: string): { ok: boolean; reason?: string } {
  if (markerExists(editionDir, name)) return { ok: true };
  return { ok: false, reason: "marker_missing" };
}
