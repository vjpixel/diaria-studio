/**
 * stage4-dedup.ts (#17325)
 *
 * Parte pura do dedup automático do pré-gate da Etapa 4: arquivos em
 * `_internal/`, validação da saída do agente `dedup-judge` e o bloco "Dedup"
 * do resumo. A orquestração (lista de pares e preset) está em
 * `scripts/stage4-dedup.ts`.
 *
 * Regra do bloco: só diz "nenhuma repetição" quando existe resultado completo
 * para o `02-reviewed.md` ATUAL (hash). Qualquer outra situação é "dedup não
 * rodou".
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const DEDUP_PAIRS_REL = "_internal/04-dedup-pairs.json";
export const DEDUP_VERDICTS_REL = "_internal/04-dedup-verdicts.json";
export const DEDUP_RESULT_REL = "_internal/04-dedup.json";
/** #17634: vereditos já dados, por conteúdo do par. */
export const DEDUP_CACHE_REL = "_internal/04-dedup-cache.json";
export const DEDUP_BLOCK_PLACEHOLDER = "dedup_block";
export const DEDUP_BLOCK_HEADER = "━━━ DEDUP ━━━━━━━━━━━━━━━━━━━━━━━━━━";

export const DEDUP_CLASSES = ["repeticao", "continuacao", "diferente"] as const;
export type DedupClass = (typeof DEDUP_CLASSES)[number];

export interface DedupSide {
  /** "D1".."D3", nome da seção, ou AAMMDD em item de edição passada. */
  label: string;
  title: string;
  url: string;
  /** Texto do item (pode vir vazio em edição passada sem `02-reviewed.md`). */
  text: string;
  edition?: string;
}

export interface DedupPair {
  id: string;
  scope: "edition" | "past";
  shared: string[];
  a: DedupSide;
  b: DedupSide;
  /** #17634: hash do conteúdo dos dois lados (texto inteiro, sem o corte de `text`). */
  content_hash?: string;
}

/** #17634: veredito guardado por `content_hash` do par. */
export interface CachedVerdict {
  class: DedupClass;
  repeats?: string;
  recommendation?: string;
}

export interface PresetFinding {
  rule: string;
  message: string;
}

export interface DedupPairsFile {
  version: 1;
  /** Identifica a lista; o agente devolve igual. */
  pairs_id: string;
  reviewed_sha256: string;
  edition_items: number;
  past_items: number;
  window: number;
  /** #17603: quantos de `pairs` vieram só da instituição do estudo (destaques de 30 dias). */
  study_pairs?: number;
  /** Destaques de 30 dias comparados por estudo, e edições da janela puladas. */
  study_highlights?: number;
  study_skipped?: number;
  preset: PresetFinding[];
  preset_error: string | null;
  /** Só os pares que o agente precisa julgar. */
  pairs: DedupPair[];
  /** #17634: pares com veredito reaproveitado, que não vão ao agente. */
  reused?: { count: number; findings: DedupFinding[] };
}

export interface DedupFinding {
  id: string;
  class: Exclude<DedupClass, "diferente">;
  scope: "edition" | "past";
  a: { label: string; title: string };
  b: { label: string; title: string; edition?: string };
  repeats: string;
  recommendation: string;
}

export interface DedupResult {
  version: 1;
  status: "ok" | "failed";
  reason: string | null;
  reviewed_sha256: string;
  pairs_read: number;
  edition_items: number;
  past_items: number;
  window: number;
  study_pairs?: number;
  study_highlights?: number;
  study_skipped?: number;
  findings: DedupFinding[];
  preset: PresetFinding[];
}

export function reviewedSha(editionDir: string): string | null {
  const p = resolve(editionDir, "02-reviewed.md");
  return existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : null;
}

/** JSON de `_internal/`; `null` = ausente ou ilegível (os dois contam como "não rodou"). */
export function readJsonOrNull<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** 1 linha, sem quebra: o texto vem do agente e de páginas web. */
export function oneLine(s: string, max = 300): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

export type VerdictCheck = { ok: true; findings: DedupFinding[] } | { ok: false; reason: string };

/** A saída do agente precisa julgar cada par da lista exatamente uma vez. */
export function validateVerdicts(list: Pick<DedupPairsFile, "pairs_id" | "pairs">, data: unknown): VerdictCheck {
  const fail = (reason: string): VerdictCheck => ({ ok: false, reason });
  if (!data || typeof data !== "object") return fail("saída do agente não é um objeto JSON");
  const d = data as { pairs_id?: unknown; verdicts?: unknown };
  if (d.pairs_id !== list.pairs_id) return fail("saída do agente é de outra lista de pares (pairs_id não confere)");
  if (!Array.isArray(d.verdicts)) return fail("saída do agente sem o array verdicts");
  const byId = new Map(list.pairs.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const findings: DedupFinding[] = [];
  for (const raw of d.verdicts) {
    const v = (raw ?? {}) as { id?: unknown; class?: unknown; repeats?: unknown; recommendation?: unknown };
    const pair = typeof v.id === "string" ? byId.get(v.id) : undefined;
    if (!pair) return fail(`veredito para par inexistente: ${String(v.id)}`);
    if (seen.has(pair.id)) return fail(`par julgado duas vezes: ${pair.id}`);
    seen.add(pair.id);
    if (!DEDUP_CLASSES.includes(v.class as DedupClass)) return fail(`classe inválida em ${pair.id}: ${String(v.class)}`);
    if (v.class === "diferente") continue;
    if (typeof v.repeats !== "string" || !v.repeats.trim() || typeof v.recommendation !== "string" || !v.recommendation.trim()) {
      return fail(`${pair.id}: ${String(v.class)} exige repeats e recommendation`);
    }
    findings.push({
      id: pair.id,
      class: v.class as DedupFinding["class"],
      scope: pair.scope,
      a: { label: pair.a.label, title: pair.a.title },
      b: { label: pair.b.label, title: pair.b.title || pair.b.url, ...(pair.b.edition ? { edition: pair.b.edition } : {}) },
      repeats: oneLine(v.repeats),
      recommendation: oneLine(v.recommendation),
    });
  }
  const missing = list.pairs.filter((p) => !seen.has(p.id)).map((p) => p.id);
  if (missing.length > 0) return fail(`${missing.length} par(es) sem veredito: ${missing.slice(0, 5).join(", ")}`);
  return { ok: true, findings };
}

function findingLine(f: DedupFinding): string {
  const tag = f.class === "repeticao" ? "🚨 REPETIÇÃO" : "↪️ CONTINUAÇÃO COM FATO NOVO";
  const b = f.scope === "past" ? `${f.b.edition ?? f.b.label} "${oneLine(f.b.title, 90)}"` : `${f.b.label} "${oneLine(f.b.title, 90)}" (mesma edição)`;
  return `${tag}: ${f.a.label} "${oneLine(f.a.title, 90)}" x ${b}\n   Repete: ${f.repeats}\n   Recomendação: ${f.recommendation}`;
}

function presetLines(preset: PresetFinding[]): string[] {
  if (preset.length === 0) return [];
  return ["Avisos do preset (heurísticas):", ...preset.map((p) => `⚠️ [${p.rule}] ${oneLine(p.message, 600)}`)];
}

/** #17603: quanto a comparação por estudo de fato leu. */
function studyLine(r: DedupResult): string {
  const skipped = r.study_skipped ? ` ${r.study_skipped} edição(ões) sem destaque legível ficaram de fora.` : "";
  if (r.study_highlights === 0) {
    return `⚠️ A comparação por estudo/instituição leu zero destaques dos últimos 30 dias, o que não prova ausência de repetição.${skipped}`;
  }
  return `Por estudo/instituição comparei ${r.study_highlights} destaque(s) dos últimos 30 dias: ${r.study_pairs ?? 0} par(es) de mesmo estudo/instituição.${skipped}`;
}

/** Texto do bloco para um resultado já conferido contra o conteúdo atual. */
export function renderDedupResult(r: DedupResult): string {
  const rep = r.findings.filter((f) => f.class === "repeticao");
  const cont = r.findings.filter((f) => f.class === "continuacao");
  const lines: string[] = [];
  if (r.status === "failed") {
    lines.push(`⚠️ dedup não rodou: ${oneLine(r.reason ?? "motivo desconhecido", 400)}. Não vale como "sem repetição".`);
    if (r.findings.length > 0) lines.push("Achados parciais:");
  } else {
    lines.push(
      `Li ${r.pairs_read} par(es) candidato(s) (${r.edition_items} itens da edição x ${r.past_items} das últimas ${r.window} edições e entre si).`,
    );
    if (r.study_highlights !== undefined) lines.push(studyLine(r));
    if (r.pairs_read === 0) lines.push("Nenhum par passou do mínimo de termos em comum, o que não prova ausência de repetição.");
    else if (r.findings.length === 0) lines.push("A leitura não achou repetição nem continuação.");
    else lines.push(`${rep.length} repetição(ões), ${cont.length} continuação(ões).`);
  }
  lines.push(...[...rep, ...cont].map(findingLine), ...presetLines(r.preset));
  if (r.findings.length > 0 || r.preset.length > 0) lines.push("Só aviso: nada foi removido.");
  return lines.join("\n");
}

/**
 * Bloco `{dedup_block}`, sempre recalculado do disco. Vazio só quando a edição
 * não tem `02-reviewed.md` (nada a comparar).
 */
export function readDedupBlock(editionDir: string): string {
  const body = dedupBody(editionDir);
  return body === "" ? "" : `${DEDUP_BLOCK_HEADER}\n${body}`;
}

function dedupBody(editionDir: string): string {
  const sha = reviewedSha(editionDir);
  if (sha === null) return "";
  const notRun = (why: string) => `⚠️ dedup não rodou: ${why}. Rodar o §4c.11 (stage4-dedup.ts prepare).`;
  const resultPath = resolve(editionDir, DEDUP_RESULT_REL);
  if (!existsSync(resultPath)) {
    const list = readJsonOrNull<DedupPairsFile>(resolve(editionDir, DEDUP_PAIRS_REL));
    if (list?.reviewed_sha256 === sha) return notRun(`${list.pairs.length} par(es) listado(s), mas o julgamento não foi concluído`);
    return notRun("passo não executado para o conteúdo atual");
  }
  const r = readJsonOrNull<DedupResult>(resultPath);
  if (!r || !Array.isArray(r.findings) || !Array.isArray(r.preset) || (r.status !== "ok" && r.status !== "failed")) {
    return notRun("resultado ilegível");
  }
  if (r.reviewed_sha256 !== sha) return notRun("resultado vencido, o 02-reviewed.md mudou depois da leitura");
  return renderDedupResult(r);
}
