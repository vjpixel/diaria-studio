/**
 * collect-edition-signals.ts
 *
 * Coleta sinais de falha/anomalia durante uma edição e grava em
 * `{edition_dir}/_internal/issues-draft.json`. Usado pelo `auto-reporter`
 * (issue #57) no final do pipeline para propor issues ao editor.
 *
 * Top 4 sinais capturados (ordem de prioridade editorial):
 *   1. Source com streak ≥ 3 falhas consecutivas (da `data/source-health.json`).
 *   2. Unfixed issues no publish-newsletter (do `{edition_dir}/05-published.json`;
 *       só edição da Beehiiv, o Kit não tem equivalente, #16146).
 *   2b. Test email não confirmado (#3839) — `review_status` terminal
 *       (`inconclusive`/`issues_unfixable`) do loop verify→fix do Stage 5, que
 *       deixou de ser gate duro (do `_internal/05-review-kit.json` do Kit, #16146;
 *       `05-published.json` só para edição antiga).
 *   3. Chrome disconnections no log da edição (do `data/run-log.jsonl`).
 *   4. Claude in Chrome MCP indisponível desde o início (do `data/run-log.jsonl`).
 *
 * Modo `--include-test-warnings` (#519): adiciona um 5º coletor de sinais
 * focado em qualquer error/warn no run-log da edição (agrupado por agent +
 * mensagem normalizada). Usado pelo `/diaria-test` para virar regressões
 * em issues automaticamente, sem gate humano.
 *
 * Sinais adicionais (fora da lista "Top 4" acima, mas sempre ativos, sem
 * flag): runtime_fix (#1210, lê `_internal/runtime-fixes.jsonl`), runtime_fix_lite
 * (#1210 reopen — mesma ideia via `runtime_fix_lite:` no run-log, caminho de
 * baixo atrito), clarice_skip (#2320), placeholder_guard_warning (#3277),
 * test_email_unconfirmed (#3839), recurring_editor_request (#4966, cross-edição),
 * session1_handoff (#9374, lê `_internal/session-1-handoff.json` — o que a 1ª
 * sessão das Etapas 1–4 registrou antes de encerrar; sem ele o Stage 6, que
 * roda numa sessão nova desde o #6171, não via nada das Etapas 1–4),
 * writer_source_text_gap (#9648, lê `_internal/02-writer-inputs.json` —
 * destaque escrito no Stage 2 sem texto-fonte ou com texto truncado).
 *
 * Uso:
 *   npx tsx scripts/collect-edition-signals.ts --edition-dir data/editions/260424/
 *   npx tsx scripts/collect-edition-signals.ts --edition-dir data/editions/260424/ --include-test-warnings
 *
 * Output: `{edition_dir}/_internal/issues-draft.json` com array `signals[]`.
 * Se nenhum sinal detectado, arquivo é criado com `signals: []` e exit 0.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Papa from "papaparse";
import { resolveReadPath } from "./lib/edition-paths.ts";
import {
  loadKitPublished,
  loadKitReview,
  KIT_STATE_UNREADABLE,
  type PublishedNewsletter,
} from "./lib/newsletter-publish-state.ts"; // #16146
import { runMain } from "./lib/exit-handler.ts";
import {
  isHardFailure,
  RECENT_OUTCOMES_MAX,
  roundDryStreak,
  roundFailureStreak,
  roundFeedFailureStreak,
  type OutcomeLike,
} from "./lib/source-runs.ts";
import { parseSourcesMd } from "./list-active-sources.ts";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts";
import { rederiveStage2FileRequests } from "./derive-editor-requests.ts";
// #2834: parseArgs local era byte-idêntico (exceto `positional`, não usado
// aqui) ao helper genérico de lib/cli-args.ts — migrado.
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { sanitizePublicOrOmit as sanitizePublic } from "./lib/public-sanitize.ts";
import { PLACEHOLDER_GUARD_LOG_MESSAGE_PREFIX } from "./lib/edition-url.ts";
import { PUBLIC_IMAGES_R2_INERT_LOG_PREFIX } from "./lib/public-images-r2.ts"; // #12194
import { readHandoff, type HandoffEntry, type HandoffRead } from "./lib/session-handoff.ts";
import { CLARICE_PENDING_REL, readClaricePending } from "./lib/diaria/clarice-pending.ts"; // #12257
import {
  WRITER_INPUTS_CUTOVER_EDITION,
  checkWriterInputSnapshots,
  findWriterInputGaps,
  readWriterInputsRecord,
  type ReadWriterInputs,
  type WriterInputSnapshotIssue,
} from "./lib/writer-inputs-record.ts";
import { readRunLogLines, runLogExists } from "./lib/run-log-segments.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "collect-edition-signals.ts"); // #17821

/**
 * Lê os nomes das fontes ativas de `context/sources.md` (gerado de
 * seed/sources.csv). Usado pra suprimir sinais de fontes já removidas (#1637).
 * Retorna `undefined` se o arquivo não existir — nesse caso nenhum filtro é
 * aplicado (back-compat: sinaliza todas as fontes do health).
 */
function loadActiveSourceNames(rootDir: string): Set<string> | undefined {
  const sourcesMdPath = resolve(rootDir, "context/sources.md");
  if (!existsSync(sourcesMdPath)) return undefined;
  try {
    const md = readFileSync(sourcesMdPath, "utf8");
    return new Set(parseSourcesMd(md).map((s) => s.name));
  } catch {
    return undefined;
  }
}

export type Severity = "low" | "medium" | "high";

export interface Signal {
  kind:
    | "source_streak"
    | "source_dry"
    | "source_feed_broken"
    | "unfixed_issue"
    | "chrome_disconnects"
    | "mcp_unavailable"
    | "test_warning"
    | "runtime_fix"
    | "runtime_fix_lite"
    | "clarice_skip"
    | "placeholder_guard_warning"
    | "public_images_r2_inert"
    | "test_email_unconfirmed"
    | "recurring_editor_request"
    | "session1_handoff"
    | "writer_source_text_gap"
    | "clarice_pending_at_publish"
    | "kit_schedule_network";
  severity: Severity;
  title: string;
  details: Record<string, unknown>;
  suggested_action: string;
  related_issue?: string;
}

// ===========================================================================
// Signal 6 (#1210): runtime fixes — correções in-flight do orchestrator
// ===========================================================================

interface RuntimeFixEntry {
  timestamp: string;
  edition: string;
  stage: number;
  fix_type: string;
  component: string;
  description: string;
  severity: "P0" | "P1" | "P2" | "P3";
  context?: Record<string, unknown>;
}

/**
 * Lê `_internal/runtime-fixes.jsonl` (escrito pelo `log-runtime-fix.ts`) e
 * vira sinais pro auto-reporter. Cada fix com severity P0/P1/P2 vira um
 * candidato a issue; P3 fica de fora (cleanup, não vale auto-reportar).
 *
 * Agrupa por `component` pra detectar fixes recorrentes no mesmo agent/script.
 */
export function signalsFromRuntimeFixes(jsonlContent: string): Signal[] {
  if (!jsonlContent.trim()) return [];
  const entries: RuntimeFixEntry[] = [];
  for (const line of jsonlContent.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // ignore malformed lines
    }
  }
  // Filtrar P3 fora
  const significant = entries.filter((e) => e.severity !== "P3");
  if (significant.length === 0) return [];

  // Agrupar por (component, fix_type) pra evitar 1 issue por entrada
  const groups = new Map<string, RuntimeFixEntry[]>();
  for (const e of significant) {
    const key = `${e.component}::${e.fix_type}`;
    const arr = groups.get(key) ?? [];
    arr.push(e);
    groups.set(key, arr);
  }

  const out: Signal[] = [];
  for (const [key, group] of groups) {
    const [component, fixType] = key.split("::");
    const worstSeverity = group.reduce((acc, e) => {
      const rank = (s: string) => ({ P0: 0, P1: 1, P2: 2, P3: 3 } as Record<string, number>)[s] ?? 9;
      return rank(e.severity) < rank(acc.severity) ? e : acc;
    }, group[0]).severity;
    const sevLabel: Severity = worstSeverity === "P0" || worstSeverity === "P1" ? "high" : "medium";

    out.push({
      kind: "runtime_fix",
      severity: sevLabel,
      title: `${component}: ${group.length}× runtime fix(${fixType})`,
      details: {
        component,
        fix_type: fixType,
        count: group.length,
        severities: group.map((e) => e.severity),
        // #16737: sanitizar antes de cortar — o que fica pela metade escapa.
        descriptions: group.map((e) => sanitizePublic(e.description).slice(0, 200)),
        first_at: group[0].timestamp,
        last_at: group[group.length - 1].timestamp,
      },
      suggested_action: `Investigar ${component} — orchestrator aplicou ${group.length} runtime fix(es) do tipo ${fixType}. Se for recorrente, considerar fix permanente no agent/script.`,
    });
  }
  return out;
}

// ===========================================================================
// Signal 8 (#9374): session1_handoff — o que a 1ª sessão (Etapas 1–4)
// registrou em `_internal/session-1-handoff.json` antes de encerrar.
// ===========================================================================

const HANDOFF_SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

const HANDOFF_ACTION: Record<HandoffEntry["kind"], string> = {
  halt: "Investigar a causa do halt na 1ª sessão — se repetir, o playbook/script do stage precisa tratar o caso.",
  mcp_drop: "Verificar estabilidade do MCP citado — queda recorrente pede fallback ou retry automático no stage.",
  retry: "Retry manual na 1ª sessão — se recorrente, automatizar o retry no script/agent.",
  editor_complaint: "Reclamação do editor no gate — ajustar o agent/regra que produziu o conteúdo reclamado.",
  problem: "Investigar o problema registrado pela 1ª sessão.",
};

/**
 * Agrupa as entradas por (kind, component) — 3 quedas do mesmo MCP viram 1
 * sinal com count 3, não 3 issues. Pura.
 */
export function signalsFromSessionHandoff(read: HandoffRead): Signal[] {
  if (read.state === "absent") return [];
  if (read.state === "corrupt") {
    return [
      {
        kind: "session1_handoff",
        severity: "medium",
        title: "Handoff da 1ª sessão ilegível",
        details: { error: read.error, file: "_internal/session-1-handoff.json" },
        suggested_action: "Arquivo de handoff corrompido — os problemas das Etapas 1–4 desta edição se perderam. Investigar quem escreveu o arquivo fora de `session-handoff.ts`.",
      },
    ];
  }
  const groups = new Map<string, HandoffEntry[]>();
  for (const e of read.value.entries) {
    const key = `${e.kind}::${e.component ?? ""}`;
    const arr = groups.get(key) ?? [];
    arr.push(e);
    groups.set(key, arr);
  }
  const out: Signal[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    const severity = group.reduce<Severity>(
      (acc, e) => (HANDOFF_SEVERITY_RANK[e.severity] < HANDOFF_SEVERITY_RANK[acc] ? e.severity : acc),
      "low",
    );
    const who = first.component ? `${first.component}: ` : "";
    const stages = [...new Set(group.map((e) => e.stage))].sort((a, b) => a - b);
    out.push({
      kind: "session1_handoff",
      severity,
      title:
        group.length === 1
          ? `[sessão 1 · Stage ${first.stage}] ${first.kind} — ${who}${sanitizePublic(first.summary).slice(0, 80)}`
          : `[sessão 1] ${group.length}× ${first.kind} — ${who}Stages ${stages.join(",")}`,
      details: {
        handoff_kind: first.kind,
        component: first.component ?? null,
        count: group.length,
        stages,
        summaries: group.map((e) => sanitizePublic(e.summary).slice(0, 300)),
        first_at: first.recorded_at,
        last_at: group[group.length - 1].recorded_at,
      },
      suggested_action: HANDOFF_ACTION[first.kind],
    });
  }
  return out;
}

// ===========================================================================
// Signal 6b (#1210 reopen, 260813): runtime_fix_lite — caminho de baixo
// atrito pro mesmo problema do Signal 6 acima. A recorrência de 260813
// (image-crop-reviewer ENOENT contornado in-flight, Stage 3, sem NENHUM log)
// mostrou que exigir `log-runtime-fix.ts` com fix-type/component/severity
// preenchidos tem fricção alta o suficiente pra ser esquecido sob pressão —
// mesmo com a instrução já documentada em `orchestrator.md` desde #1229.
//
// Este signal cobre o caminho de emergência: uma linha de `log-event.ts`
// (mecanismo já usado o tempo todo pelo orchestrator pra qualquer warn/error,
// #1210 comentário de reabertura) com o prefixo abaixo na `message` vira
// signal automaticamente — SEM precisar de `--include-test-warnings` (que só
// roda em `/diaria-test`) e sem precisar preencher taxonomia nenhuma.
//
// Mesma técnica do Signal 5b (placeholder guard) — prefixo estável em
// `message`, scan incondicional do run-log da edição.
// ===========================================================================

export const RUNTIME_FIX_LITE_LOG_MESSAGE_PREFIX = "runtime_fix_lite:";

/** Separador literal instruído em `.claude/agents/orchestrator.md` pro
 * caminho leve: `"{componente} — {descrição breve}"` (em-dash cercado de
 * espaços). */
const RUNTIME_FIX_LITE_COMPONENT_SEPARATOR = " — ";

/**
 * Extrai `component` do prefixo `"{componente} — {descrição}"` de uma
 * mensagem `runtime_fix_lite:` já sem o prefixo do signal (#5204). Split no
 * PRIMEIRO separador — a descrição pode conter o mesmo travessão de novo.
 * Mensagem sem o separador (formato não seguido) devolve `component:
 * undefined` — fail-soft, nunca lança; o signal ainda é produzido, só sem
 * `details.component` populado (mesmo estado de antes do fix, não pior).
 */
export function splitRuntimeFixLiteComponent(remainder: string): { component?: string; description: string } {
  const idx = remainder.indexOf(RUNTIME_FIX_LITE_COMPONENT_SEPARATOR);
  if (idx < 0) return { description: remainder };
  const component = remainder.slice(0, idx).trim();
  const description = remainder.slice(idx + RUNTIME_FIX_LITE_COMPONENT_SEPARATOR.length).trim();
  if (!component) return { description };
  return { component, description };
}

/**
 * Lê eventos `runtime_fix_lite:` do run-log de uma edição. Agrupa por
 * mensagem normalizada (mesmo helper de `signalsFromTestWarnings`) pra
 * consolidar o mesmo fix logado mais de uma vez na mesma edição.
 */
export function signalsFromRuntimeFixLite(
  lines: string[],
  edition: string | null,
): Signal[] {
  interface Bucket {
    count: number;
    level: "warn" | "error";
    firstAt?: string;
    lastAt?: string;
    sample: string;
    component?: string;
  }
  const buckets = new Map<string, Bucket>();

  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: LogEntry;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (edition && parsed.edition && parsed.edition !== edition) continue;
    // Guard: log line sem campo `edition` não deve ser atribuída à edição
    // atual (mesma lógica de signalsFromClariceSkips/signalsFromPlaceholderGuardWarnings).
    if (edition && !parsed.edition) continue;
    if (parsed.level !== "warn" && parsed.level !== "error") continue;
    const message = parsed.message ?? "";
    if (!message.startsWith(RUNTIME_FIX_LITE_LOG_MESSAGE_PREFIX)) continue;

    const remainder = message.slice(RUNTIME_FIX_LITE_LOG_MESSAGE_PREFIX.length).trim();
    const { component } = splitRuntimeFixLiteComponent(remainder);
    const key = normalizeMessageKey(remainder);
    const existing = buckets.get(key);
    if (existing) {
      existing.count++;
      if (parsed.timestamp) existing.lastAt = parsed.timestamp;
    } else {
      buckets.set(key, {
        count: 1,
        level: parsed.level as "warn" | "error",
        firstAt: parsed.timestamp,
        lastAt: parsed.timestamp,
        sample: remainder || "(sem descrição)",
        component,
      });
    }
  }

  const out: Signal[] = [];
  for (const b of buckets.values()) {
    const severity: Severity = b.level === "error" ? "high" : "medium";
    const sample = sanitizePublic(b.sample);
    const shortSample = sample.length > 100 ? sample.slice(0, 97) + "..." : sample;
    out.push({
      kind: "runtime_fix_lite",
      severity,
      title: `Runtime fix in-flight (registro leve): ${shortSample}`,
      details: {
        // #5204: `auto-reporter.md` usa `details.component` como query de
        // dedup pra `runtime_fix` E `runtime_fix_lite` — sem popular aqui,
        // a busca roda vazia e o dedup nunca encontra a issue prévia real.
        component: b.component,
        count: b.count,
        level: b.level,
        first_at: b.firstAt ?? null,
        last_at: b.lastAt ?? null,
        description: b.sample,
      },
      suggested_action:
        "Orchestrator contornou algo in-flight e registrou via caminho leve " +
        "(log-event.ts), sem os detalhes estruturados de log-runtime-fix.ts " +
        "(fix-type/component/severity). Investigar a causa raiz; se recorrente, " +
        "considerar fix permanente e/ou passar a usar log-runtime-fix.ts com mais detalhe.",
    });
  }
  return out;
}

export interface IssuesDraft {
  edition: string | null;
  collected_at: string;
  signals: Signal[];
}

// ===========================================================================
// Signal 7 (#4966): recurring_editor_request — pedidos editoriais recorrentes
// (troca de título, promoção/corte de destaque, reescrita de lead, etc) que o
// editor faz repetidamente edição após edição. Diferente de todo signal
// acima, a leitura é CROSS-EDIÇÃO: agrega `_internal/editor-requests.jsonl`
// das 7 edições mais recentes (a atual + 6 anteriores), não só a corrente.
// ===========================================================================

/** Espelha `EditorRequestEntry` de `log-editor-request.ts` (import type-only
 *  evitado de propósito — este módulo não depende do CLI, só do formato de
 *  linha que ele escreve, mesmo padrão de `RuntimeFixEntry` acima). */
interface EditorRequestEntry {
  timestamp: string;
  edition: string;
  stage: number;
  request_type: string;
  target: string;
  description: string;
  resolution: "accepted" | "partial" | "declined";
  /** `derived` = gravado pelo `derive-editor-requests.ts`; ausente em linhas antigas = manual. */
  source?: string;
  context?: Record<string, unknown>;
}

/**
 * Mapa `request_type` → artefato candidato a alterar (#4966, tabela da
 * issue). Usado pra montar `suggested_action` — a issue proposta nomeia o
 * arquivo/prompt/rubrico a mexer, não só descreve o padrão.
 *
 * `eia-choice` não estava na tabela original da issue — mapeado aqui pro
 * artefato mais próximo (fluxo de seleção do Stage 3 É IA?) pra manter a
 * taxonomia inteira cobrível; `other` nunca chega aqui (filtrado antes, ver
 * `signalsFromRecurringEditorRequests`).
 */
export const REQUEST_TYPE_ARTIFACT_MAP: Record<string, string> = {
  // title-choice/title-length (#7974): title-picker.md só ENTRA no caminho
  // fallback (editor aprova o gate sem podar pra 1 título por destaque) — o
  // dono de verdade das 3 opções de título é writer-destaque.md, que roda
  // sempre. Apontar só pro fallback deixava o artefato mais provável (quem
  // ESCREVE os títulos) de fora sempre que a correção veio do caminho comum
  // (editor poda manualmente no gate).
  "title-choice": ".claude/agents/writer-destaque.md (escreve as 3 opções) + .claude/agents/title-picker.md (fallback de seleção quando o editor não poda) + regra de título em context/editorial-rules.md",
  "title-length": ".claude/agents/writer-destaque.md (escreve as 3 opções, mira o alvo de escrita de ≤52 chars) + .claude/agents/title-picker.md (fallback de seleção) + regra de título em context/editorial-rules.md (limites reais: card 4x5 e assunto do D1 ≤70, #11254)",
  "destaque-swap": "rubrico do scorer / .claude/agents/scorer-select.md",
  "destaque-promote": "rubrico do scorer / .claude/agents/scorer-select.md",
  "destaque-cut": "rubrico do scorer / .claude/agents/scorer-select.md",
  "lead-rewrite": ".claude/agents/writer-destaque.md + context/templates/newsletter.md",
  // tone (#7974): o passe de correção de voz É a skill humanizador, que roda
  // DEPOIS de writer-destaque — uma queixa recorrente de tom pode ser o
  // rascunho do writer OU o humanizador não pegando o padrão; nomear só
  // writer-destaque escondia a metade humanizador do problema.
  "tone": ".claude/agents/writer-destaque.md (rascunho) + skill humanizador (passe de correção de voz que roda depois) + context/templates/newsletter.md",
  // length-cut (#9880): desde que corte de ITEM no pool virou pool-cut, só
  // sobra texto encurtado de verdade — no destaque (writer-destaque.md) ou na
  // descrição de item de pool (writer.md, que escreve USE MELHOR/RADAR/LANÇAMENTOS).
  "length-cut": ".claude/agents/writer-destaque.md (destaque) ou .claude/agents/writer.md (descrição de item de pool) + context/templates/newsletter.md",
  "link-swap": "context/editorial-rules.md (regras de fonte) ou seed/sources.csv",
  "image-redo": "prompt de imagem no Stage 3 / .claude/agents/image-crop-reviewer.md",
  "image-crop": "prompt de imagem no Stage 3 / .claude/agents/image-crop-reviewer.md",
  "section-order": "context/templates/newsletter.md",
  // Pedido mais frequente do editor (medido 23/08/2026): mover item entre
  // Lançamentos/Radar/Use Melhor. O dono é o categorizador, não o scorer —
  // é uma decisão de EM QUE SEÇÃO o item entra, não de quanto ele vale.
  "bucket-move": "scripts/categorize.ts (+ overrides) / regras de seção em context/editorial-rules.md",
  "pool-cut": "rubrico do scorer (item entrou no pool sem merecer) / scripts/categorize.ts",
  "pool-add": "rubrico do scorer (item ficou de fora e o editor resgatou) / .claude/agents/scorer-select.md",
  // pool-text-edit (#9989): título/descrição de item de pool reescrito, mesmo
  // conjunto de itens — quem escreve esse texto é o writer.md.
  "pool-text-edit": ".claude/agents/writer.md (título e descrição dos itens de USE MELHOR/RADAR/LANÇAMENTOS/VÍDEOS) + context/templates/newsletter.md",
  "eia-choice": "fluxo de seleção do Stage 3 (É IA?) / .claude/agents/orchestrator-stage-3.md",
  "social-rewrite": ".claude/agents/social-writer.md / .claude/agents/social-curto.md",
  "factual-correction": ".claude/agents/fact-checker.md",
};

export const RECURRING_REQUEST_MIN_EDITIONS = 3;

/**
 * #11291/#11337: tamanho da BASE histórica — média móvel das últimas 30
 * edições COM pedidos registrados, janela de detecção incluída (decisão do
 * editor na #11337: "média móvel de 30 edições + margem"). Sem a base, um
 * tipo que acontece em quase toda edição (`destaque-swap` em 34 de 39,
 * `lead-rewrite`, `bucket-move`, `pool-add`) passa o corte de 3-em-7 TODA
 * semana e reabre a mesma issue (destaque-swap chegou à 5ª reabertura: #9883
 * → #11247) — o sinal media rotina, não mudança.
 *
 * Por que a janela entra na média (#11337): com a base só ANTES da janela, uma
 * base curta (10-12 edições) e uma janela de 7 dão taxas com erro de ±20 pp e
 * o detector disparava no ruído — medido na série real 2609-2610, `pool-add`
 * (7/7 contra base 5/10) e `bucket-move` (6/7 contra 0,56) ainda abriam issue.
 * Com a média móvel que inclui a janela, nenhum dos tipos rotineiros dispara
 * em nenhuma janela de 2609-2610 (`test/collect-edition-signals-11337.test.ts`).
 */
export const RECURRING_REQUEST_BASELINE_WINDOW = 30;

/**
 * Quantos diretórios de edição varrer pra achar as 30 edições com pedidos da
 * base: nem toda edição tem `editor-requests.jsonl` (em 2608-2610, 40 de 61).
 */
export const RECURRING_REQUEST_BASELINE_SCAN = 60;

/**
 * Mínimo de edições com pedidos registrados na base pra ela valer. Abaixo
 * disso (projeto novo, logging recém-ligado) não há taxa-base medida, e desde
 * a #11337 o detector NÃO dispara — antes caía na regra antiga (só 3-em-7),
 * que é justamente o comportamento que abria issue de rotina.
 */
export const RECURRING_REQUEST_MIN_BASELINE_EDITIONS = 10;

/**
 * Margem: quantos desvios-padrão (binomial, n = edições da janela, p = taxa
 * da base) acima do esperado a janela precisa ficar pra disparar. Margem em
 * desvios e não em pontos percentuais fixos porque o erro de uma taxa medida
 * em 7 edições depende de p: uma margem fixa de 25 pp ainda disparava em
 * `pool-add`/`bucket-move` na série real (#11337).
 */
export const RECURRING_REQUEST_SIGMA = 2;

/**
 * Frequência-base por `request_type` (#11291): em quantas das edições da base
 * (as que têm ≥1 pedido registrado) cada tipo apareceu como `accepted`/`partial`.
 */
export interface RequestTypeBaseline {
  /** Edições da base com ≥1 pedido registrado (denominador). */
  edition_count: number;
  /** request_type → nº de edições DISTINTAS da base em que apareceu. */
  type_edition_counts: Record<string, number>;
}

/** Tipos que nunca participam da detecção (#4966, #7964). */
function isCountableRequest(e: EditorRequestEntry): boolean {
  if (e.request_type === "other" || e.request_type === "process") return false;
  return e.resolution === "accepted" || e.resolution === "partial";
}

/**
 * Agrega a base (#11291). Pura. O denominador é o nº de edições com QUALQUER
 * pedido registrado — edição sem `editor-requests.jsonl` não foi revisada
 * com logging e não diz nada sobre a frequência do tipo.
 */
export function computeRequestTypeBaseline(
  entriesByEdition: Record<string, EditorRequestEntry[]>,
): RequestTypeBaseline {
  const typeEditions = new Map<string, Set<string>>();
  let editionCount = 0;
  for (const [edition, entries] of Object.entries(entriesByEdition)) {
    if (entries.length === 0) continue;
    editionCount++;
    for (const e of entries) {
      if (!isCountableRequest(e)) continue;
      let set = typeEditions.get(e.request_type);
      if (!set) {
        set = new Set();
        typeEditions.set(e.request_type, set);
      }
      set.add(edition);
    }
  }
  const type_edition_counts: Record<string, number> = {};
  for (const [t, set] of typeEditions) type_edition_counts[t] = set.size;
  return { edition_count: editionCount, type_edition_counts };
}

/**
 * #11337: recorta as `maxEditions` edições mais recentes COM pedidos — o
 * universo da média móvel. Pura. AAMMDD ordena cronologicamente.
 */
export function selectBaselineEntries(
  entriesByEdition: Record<string, EditorRequestEntry[]>,
  maxEditions = RECURRING_REQUEST_BASELINE_WINDOW,
): Record<string, EditorRequestEntry[]> {
  const keys = Object.keys(entriesByEdition)
    .filter((k) => entriesByEdition[k].length > 0)
    .sort()
    .reverse()
    .slice(0, maxEditions);
  const out: Record<string, EditorRequestEntry[]> = {};
  for (const k of keys) out[k] = entriesByEdition[k];
  return out;
}

/**
 * Limiar de disparo pra um tipo dada a base (#11291): esperado + σ·desvio
 * de uma binomial com n = edições da janela e p = taxa-base do tipo. Um tipo
 * rotineiro (p≈0,87, n=7) dá limiar ≈7,9 — inalcançável numa janela de 7, ou
 * seja, nunca dispara por ser rotina; um tipo raro (p≈0,05) volta pro piso
 * de 3-em-7. `null` = base insuficiente (ou ausente): sem taxa-base medida;
 * quem chama decide (o detector não dispara com base curta desde a #11337).
 */
export function recurringRequestThreshold(
  requestType: string,
  windowEditionCount: number,
  baseline: RequestTypeBaseline | undefined,
  sigma = RECURRING_REQUEST_SIGMA,
): { baseline_rate: number; expected: number; threshold: number } | null {
  if (!baseline || baseline.edition_count < RECURRING_REQUEST_MIN_BASELINE_EDITIONS) return null;
  const p = (baseline.type_edition_counts[requestType] ?? 0) / baseline.edition_count;
  const n = windowEditionCount;
  const expected = n * p;
  const threshold = expected + sigma * Math.sqrt(n * p * (1 - p));
  return { baseline_rate: p, expected, threshold };
}

/**
 * Seleciona a janela de edições a considerar na detecção de recorrência:
 * a edição atual + até `window - 1` anteriores (7 no total, por decisão do
 * editor #4966). Pura (sem IO) — recebe o índice já enumerado
 * (`enumerateEditionDirs`) e devolve a lista ordenada da mais recente pra
 * mais antiga, garantindo que `currentEdition` (se informado) sempre entre
 * mesmo que ainda não apareça no índice (edição sendo processada agora).
 *
 * Ordenação lexicográfica em AAMMDD == ordenação cronológica (formato fixo,
 * mesmo padrão usado no resto do repo — ex: `findEditionsInProgress`).
 */
export function selectRecentEditions(
  editionDirsByAammdd: Map<string, string>,
  currentEdition: string | null,
  currentEditionDir: string,
  window = 7,
): Array<{ edition: string; dir: string }> {
  const merged = new Map(editionDirsByAammdd);
  if (currentEdition && !merged.has(currentEdition)) {
    merged.set(currentEdition, currentEditionDir);
  }
  const keysDesc = Array.from(merged.keys()).sort().reverse();
  const startIdx = currentEdition ? Math.max(0, keysDesc.indexOf(currentEdition)) : 0;
  return keysDesc
    .slice(startIdx, startIdx + window)
    .map((edition) => ({ edition, dir: merged.get(edition)! }));
}

/**
 * Lê `_internal/editor-requests.jsonl` de cada edição da janela. Linhas
 * malformadas são ignoradas (mesmo padrão tolerante de `signalsFromRuntimeFixes`).
 * Retorna só edições com ≥1 entrada válida.
 */
export function readEditorRequestsForEditions(
  editions: Array<{ edition: string; dir: string }>,
): Record<string, EditorRequestEntry[]> {
  const out: Record<string, EditorRequestEntry[]> = {};
  for (const { edition, dir } of editions) {
    const path = resolve(dir, "_internal/editor-requests.jsonl");
    if (!existsSync(path)) continue;
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const entries: EditorRequestEntry[] = [];
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // ignore malformed line
      }
    }
    if (entries.length > 0) out[edition] = entries;
  }
  return out;
}

/** Pedidos re-derivados pelo classificador atual (`rederiveStage2FileRequests`), sem timestamp/edição/source. */
export type RederivedRequest = Omit<EditorRequestEntry, "timestamp" | "edition">;

/**
 * #10135: troca os rótulos GRAVADOS que vieram dos arquivos do Stage 2
 * (`source: "derived"`, `stage` 4 ou 6) pelos rótulos do classificador
 * ATUAL, re-derivados a partir dos snapshots da edição. Sem isso, consertar
 * o classificador não desarmava o alarme: o `.jsonl` de até 7 edições pra
 * trás guardava o rótulo velho e seguia reabrindo issue de "pedido
 * recorrente" (#10090/#9422: 9 `title-choice` e 7 `length-cut` gravados em
 * 261005–261009, zero com o classificador atual).
 *
 * Mantém intactos os pedidos `manual` e os derivados de outros estágios
 * (Stage 1). Quando `rederive` devolve `null` (edição sem snapshot
 * `stage2-post-gate` nem backfill) ou lança, cai nos rótulos gravados —
 * fallback fail-soft, nunca derruba a coleta.
 */
export function reclassifyEditorRequests(
  entriesByEdition: Record<string, EditorRequestEntry[]>,
  editions: Array<{ edition: string; dir: string }>,
  rederive: (editionDir: string) => RederivedRequest[] | null,
): Record<string, EditorRequestEntry[]> {
  const out: Record<string, EditorRequestEntry[]> = {};
  for (const { edition, dir } of editions) {
    const recorded = entriesByEdition[edition] ?? [];
    let fresh: RederivedRequest[] | null;
    try {
      fresh = rederive(dir);
    } catch {
      fresh = null;
    }
    if (fresh === null) {
      if (recorded.length > 0) out[edition] = recorded;
      continue;
    }
    const kept = recorded.filter((e) => !(e.source === "derived" && (e.stage === 4 || e.stage === 6)));
    const timestamp = new Date().toISOString();
    const merged: EditorRequestEntry[] = [
      ...kept,
      ...fresh.map((e) => ({
        ...e,
        timestamp,
        edition,
        source: "derived",
        context: { ...(e.context ?? {}), reclassified: "#10135" },
      })),
    ];
    if (merged.length > 0) out[edition] = merged;
  }
  return out;
}

/**
 * Detecta `request_type` recorrente: ≥3 edições DISTINTAS nas últimas 7 (não
 * ocorrências totais — 3 pedidos do mesmo tipo na MESMA edição contam como 1
 * edição). Só `resolution` `accepted`/`partial` conta — `declined` é pedido
 * que o editor aceitou não fazer, não é padrão a corrigir. `other`/`process`
 * (#7964) nunca disparam (não participam da taxonomia de agrupamento, #4966).
 *
 * Título do signal é ESTÁVEL entre chamadas com contagens diferentes (nunca
 * inclui `edition_count`/`3×` no título) — o dedup do auto-reporter
 * (`auto-reporter-dedup.ts`) casa por título, e um título que varia por
 * contagem furaria esse dedup a cada edição nova que reforça o padrão.
 *
 * Com `baseline` (#11291), além do piso de `minEditions` o tipo precisa ficar
 * ACIMA da própria frequência-base (`recurringRequestThreshold`): o sinal
 * passa a medir "o editor pede isso mais que de costume", não "o editor pede
 * isso" — tipo que ocorre em quase toda edição deixa de reabrir issue toda
 * semana.
 *
 * #11337: `baseline` curta demais (< `RECURRING_REQUEST_MIN_BASELINE_EDITIONS`)
 * = sem taxa-base medida = NÃO dispara (decisão do editor: só abrir issue
 * acima da base medida). Sem `baseline` nenhum (`undefined`) vale só o piso
 * de 3-em-7 — modo legado do helper puro, que o coletor não usa mais.
 * Corpo do sinal cita a taxa da janela × a taxa-base e o limiar.
 */
export function signalsFromRecurringEditorRequests(
  entriesByEdition: Record<string, EditorRequestEntry[]>,
  minEditions = RECURRING_REQUEST_MIN_EDITIONS,
  baseline?: RequestTypeBaseline,
): Signal[] {
  const windowEditionCount = Object.values(entriesByEdition).filter((es) => es.length > 0).length;
  // request_type -> edition -> entries dessa edição com esse tipo
  const byType = new Map<string, Map<string, EditorRequestEntry[]>>();
  for (const [edition, entries] of Object.entries(entriesByEdition)) {
    for (const e of entries) {
      if (!isCountableRequest(e)) continue;
      let byEdition = byType.get(e.request_type);
      if (!byEdition) {
        byEdition = new Map();
        byType.set(e.request_type, byEdition);
      }
      const arr = byEdition.get(edition) ?? [];
      arr.push(e);
      byEdition.set(edition, arr);
    }
  }

  const out: Signal[] = [];
  for (const [requestType, byEdition] of byType) {
    const editions = Array.from(byEdition.keys()).sort();
    if (editions.length < minEditions) continue;
    const base = recurringRequestThreshold(requestType, windowEditionCount, baseline);
    if (baseline && !base) continue; // base curta: sem taxa-base medida (#11337)
    if (base && editions.length <= base.threshold) continue;
    const windowRate = windowEditionCount > 0 ? editions.length / windowEditionCount : 0;
    const pct = (x: number) => `${Math.round(x * 100)}%`;

    const evidence: Array<{ edition: string; target: string; description: string }> = [];
    for (const edition of editions) {
      for (const e of byEdition.get(edition)!) {
        evidence.push({ edition, target: e.target, description: e.description });
      }
    }

    const artifact = REQUEST_TYPE_ARTIFACT_MAP[requestType]
      ?? "artefato ainda não mapeado — ver taxonomia em scripts/log-editor-request.ts";

    out.push({
      kind: "recurring_editor_request",
      severity: editions.length >= 5 ? "high" : "medium",
      // Estável — NUNCA incluir contagem (#4966, ver docstring acima).
      title: `Pedido recorrente do editor: ${requestType}`,
      details: {
        request_type: requestType,
        edition_count: editions.length,
        editions,
        evidence,
        artifact_candidate: artifact,
        window_editions: windowEditionCount,
        window_rate: Number(windowRate.toFixed(3)),
        ...(base
          ? {
              baseline_rate: Number(base.baseline_rate.toFixed(3)),
              baseline_editions: baseline!.edition_count,
              baseline_type_editions: baseline!.type_edition_counts[requestType] ?? 0,
              expected_in_window: Number(base.expected.toFixed(2)),
              threshold: Number(base.threshold.toFixed(2)),
            }
          : {}),
      },
      suggested_action:
        `Editor pediu "${requestType}" em ${editions.length} de ${windowEditionCount} edições revisadas da janela (${pct(windowRate)})` +
        (base
          ? `, acima da base: ${pct(base.baseline_rate)} na média móvel (${baseline!.type_edition_counts[requestType] ?? 0} de ${baseline!.edition_count} edições; esperado ${base.expected.toFixed(1)} na janela, limiar ${base.threshold.toFixed(1)})`
          : "") +
        ` — ` +
        `considerar ajustar ${artifact}. Evidência: ` +
        evidence
          .slice(0, 3)
          .map((e) => `[${e.edition}] ${e.description}`)
          .join(" | "),
    });
  }
  return out;
}

// ===========================================================================
// Signal 1: source streak
// ===========================================================================

interface SourceHealthEntry {
  attempts?: number;
  successes?: number;
  total_articles?: number;
  recent_outcomes?: Array<OutcomeLike & { outcome: string }>;
}

interface SourceHealthFile {
  sources?: Record<string, SourceHealthEntry>;
}

/**
 * #9644: nomes das fontes do tipo `Primária` (blogs oficiais de laboratório) em
 * `seed/sources.csv`. Retorna `undefined` se o CSV não existir/não parsear —
 * aí nenhum aviso de fonte primária é aplicado (back-compat).
 */
export function loadPrimarySourceNames(rootDir: string): Set<string> | undefined {
  const csvPath = resolve(rootDir, "seed/sources.csv");
  if (!existsSync(csvPath)) return undefined;
  try {
    const { data } = Papa.parse<{ Nome?: string; Tipo?: string }>(readFileSync(csvPath, "utf8"), {
      header: true,
      skipEmptyLines: true,
    });
    return new Set(
      data
        .filter((r) => r.Tipo?.trim() === PRIMARY_SOURCE_TYPE && r.Nome?.trim())
        .map((r) => (r.Nome as string).trim()),
    );
  } catch {
    return undefined;
  }
}

/**
 * #10240: fontes com caminho FEED configurado — bullet `- RSS:` não-vazio em
 * `context/sources.md`, o arquivo que o Stage 1 usa pra decidir se busca o
 * feed (`list-active-sources --rss-only`). Ler o mesmo arquivo da coleta
 * (e não `seed/sources.csv`) garante que "sem feed no sinal" = "sem feed
 * coletado": CSV re-preenchido sem `npm run sync-sources` não volta a
 * sinalizar um feed que nem está sendo buscado (review do PR #10650).
 *
 * Esvaziar a coluna RSS no seed + `npm run sync-sources` é a forma de marcar
 * "feed aposentado (ex.: challenge anti-bot da plataforma no domínio inteiro),
 * cobertura só pela busca `site:`": `source_feed_broken` deixa de disparar
 * pelas falhas antigas que seguem em `recent_outcomes` (sem rodada nova de
 * feed, o streak congelava e reabria a issue toda edição — VentureBeat (IA),
 * #10240). Desmarcar = preencher a coluna RSS de novo e rodar o sync.
 *
 * Conjunto VAZIO → `undefined` (comportamento anterior, todo feed conta): um
 * formato renomeado (bullet `RSS` com outro nome) que zerasse o parse não
 * pode silenciar o sinal de todas as fontes de uma vez.
 */
export function loadFeedSourceNames(rootDir: string): Set<string> | undefined {
  const sourcesMdPath = resolve(rootDir, "context/sources.md");
  if (!existsSync(sourcesMdPath)) return undefined;
  try {
    const names = new Set(
      parseSourcesMd(readFileSync(sourcesMdPath, "utf8"))
        .filter((s) => s.rss?.trim())
        .map((s) => s.name),
    );
    return names.size > 0 ? names : undefined;
  } catch {
    return undefined;
  }
}

/** Valor da coluna `Tipo` de `seed/sources.csv` pra blog oficial de laboratório. */
export const PRIMARY_SOURCE_TYPE = "Primária";

/**
 * #9644: ação sugerida pra falha de fonte PRIMÁRIA. Desativar uma fonte
 * primária tira do Stage 1 o anúncio oficial de laboratório (OpenAI saiu do
 * seed em 28/08 por 3 falhas que eram do caminho de busca `site:` — Brave 402 +
 * WebFetch 403 —, com o RSS respondendo ok na mesma execução, e ficou fora 5
 * semanas). Por isso o sinal pede investigação, nunca desativação.
 */
export const PRIMARY_SOURCE_ACTION =
  "Fonte PRIMÁRIA (blog oficial de laboratório) — NÃO desativar em seed/sources.csv. Investigar: (1) o RSS respondeu ok na mesma execução? (a falha pode ser só do caminho de busca `site:` — ex.: 402 usage limit da API de busca, 403 do WebFetch); (2) testar o feed com curl e User-Agent de navegador; (3) corrigir o método de coleta (URL do RSS, sitemap) em vez de remover a fonte.";

/** #8769: janela além da qual o streak de uma query `discovery:*` é tratado como congelado. */
export const DISCOVERY_STALE_DAYS = 14;

const DISCOVERY_STREAK_ACTION =
  "Query de discovery (montada em runtime, fora de seed/sources.csv — não há o que desativar no CSV). Checar primeiro a cota/erro da API de busca (ex.: 402 usage limit afeta TODA a discovery da janela, não uma query); só se o erro for específico desta query, reformular o tema.";

function isStaleOutcome(
  last: { timestamp?: string } | undefined,
  now: Date,
  staleDays: number,
): boolean {
  if (!last?.timestamp) return false; // sem timestamp → não dá pra afirmar que congelou
  const t = Date.parse(last.timestamp);
  if (Number.isNaN(t)) return false;
  return now.getTime() - t > staleDays * 86_400_000;
}

/**
 * Dois sinais distintos a partir do source-health (#1576):
 *
 * - `source_streak`: streak de falhas DURAS (`fail`/`timeout`) — fetch quebrado
 *   (HTTP 404/500, parse, timeout). `empty` e `ok` encerram o streak. Desde o
 *   #9652 a unidade é a RODADA (outcomes agrupados por edição/timestamp), não a
 *   linha de log: rodada com qualquer `ok` é saudável, e falha por cota/limite
 *   da API de busca (402/429) não conta como falha da fonte.
 * - `source_dry`: fonte que NUNCA produziu artigo (zero successes na vida) e
 *   acumulou uma janela longa sem `ok` — feed/URL provavelmente errada ou fonte
 *   descontinuada. Distingue "fonte parada" de "blog de baixa frequência sem
 *   novidade" (que tem successes > 0 e portanto não dispara).
 *
 * Antes do #1576 ambos colapsavam num único streak que contava qualquer não-`ok`
 * (incluindo `empty`), gerando ~10 falsos positivos por edição com blogs quietos.
 */
/**
 * #9652 (review): limiar de `source_dry` em RODADAS. Era 6 quando o streak
 * contava LINHAS de log — com ~2 linhas por rodada (RSS + busca `site:`), 6
 * linhas ≈ 3 edições. Contando rodadas, manter 6 dobraria a espera pra
 * sinalizar uma fonte que nunca produziu; 3 rodadas preserva a semântica.
 */
export const SOURCE_DRY_THRESHOLD_ROUNDS = 3;

/**
 * #11399/#11400: idade mínima (dias desde a 1ª coleta registrada) pra uma
 * fonte poder sair como `source_dry`. As 3 rodadas do limiar acima cabem em 3
 * dias, e fonte recém-cadastrada de cadência semanal (Cursor Changelog e
 * Cursor Blog, cadastradas no #10952 em 24/10/2026, último post em 20/10) saía
 * como "seca" sem ter publicado nada desde o cadastro. 14 dias = 2 ciclos de
 * uma fonte semanal. Feed com URL errada não espera por isto: dá `fail`, e
 * `source_streak` dispara em 3 rodadas.
 */
export const SOURCE_DRY_MIN_AGE_DAYS = 14;

/**
 * #11399/#11400: a fonte tem histórico de pelo menos `minAgeDays`? Só dá pra
 * afirmar que é NOVA quando `recent_outcomes` guarda a história inteira (não
 * foi truncado em `RECENT_OUTCOMES_MAX`, e `attempts` não passa do que está
 * guardado) e o 1º outcome tem timestamp válido. Qualquer dúvida → `true`
 * (velha o bastante): o sinal continua disparando como antes.
 */
export function sourceOldEnoughForDry(
  entry: { attempts?: number; recent_outcomes?: Array<{ timestamp?: string }> },
  now: Date,
  minAgeDays: number = SOURCE_DRY_MIN_AGE_DAYS,
): boolean {
  const recent = entry.recent_outcomes ?? [];
  if (recent.length === 0) return true;
  if (recent.length >= RECENT_OUTCOMES_MAX) return true;
  if (typeof entry.attempts === "number" && entry.attempts > recent.length) return true;
  const first = recent[0]?.timestamp;
  if (!first) return true;
  const t = Date.parse(first);
  // Futuro também é dúvida: o V8 aceita lixo como "t-261026" e devolve um ano
  // de seis dígitos.
  if (Number.isNaN(t) || t > now.getTime()) return true;
  return now.getTime() - t >= minAgeDays * 86_400_000;
}

/**
 * #9657: rodadas seguidas com o caminho FEED (RSS/sitemap) falhando — com a
 * fonte saudável pela busca `site:` — pra emitir `source_feed_broken`.
 */
export const SOURCE_FEED_BROKEN_THRESHOLD_ROUNDS = 3;

/**
 * #9657: ação sugerida pra `source_feed_broken`. Consertar o feed, nunca
 * desativar a fonte — ela está trazendo artigo pela busca.
 */
export const SOURCE_FEED_BROKEN_ACTION =
  "O caminho RSS/sitemap desta fonte falha há várias rodadas, mas a busca `site:` cobre a fonte — NÃO desativar em seed/sources.csv. Consertar o feed: (1) testar a URL do RSS com curl (com e sem User-Agent de navegador); (2) se mudou de endereço, atualizar a coluna RSS em seed/sources.csv; (3) se o site bloqueia leitura automatizada do feed (ex.: 429/403 de challenge da Cloudflare/Vercel), esvaziar a coluna RSS da fonte em seed/sources.csv e rodar `npm run sync-sources` (o sinal lê context/sources.md) — a busca vira o único caminho e este sinal para de disparar (#10240); sem burlar o bloqueio. Enquanto isso, a cobertura da fonte depende só da cota da API de busca.";

export function signalsFromSourceHealth(
  health: SourceHealthFile,
  minStreak = 3,
  dryThreshold = SOURCE_DRY_THRESHOLD_ROUNDS,
  activeSources?: Set<string>,
  now: Date = new Date(),
  discoveryStaleDays = DISCOVERY_STALE_DAYS,
  primarySources?: Set<string>,
  feedBrokenThreshold = SOURCE_FEED_BROKEN_THRESHOLD_ROUNDS,
  /**
   * #10240: fontes com coluna RSS preenchida no seed. Fonte fora do conjunto
   * não tem mais caminho feed — `source_feed_broken` não dispara por falhas
   * antigas. `undefined` (seed ilegível) → comportamento anterior.
   */
  feedSources?: Set<string>,
  /** #11399/#11400: ver `SOURCE_DRY_MIN_AGE_DAYS`. */
  dryMinAgeDays = SOURCE_DRY_MIN_AGE_DAYS,
): Signal[] {
  const out: Signal[] = [];
  for (const [source, entry] of Object.entries(health.sources ?? {})) {
    const isDiscovery = source.startsWith("discovery:");
    const isPrimary = !isDiscovery && (primarySources?.has(source) ?? false);
    // #1637/#1638/#1639: não sinalizar fontes que já foram REMOVIDAS de
    // seed/sources.csv — o histórico de falhas em source-health.json persiste
    // e geraria issues "nunca produziu artigos" toda edição mesmo após a
    // desativação. Quando `activeSources` é provido, só sinalizamos fontes
    // ainda ativas. Queries de discovery (`discovery:*`) não vivem no CSV mas
    // são ativas por definição — sempre mantidas.
    if (
      activeSources &&
      !activeSources.has(source) &&
      !isDiscovery
    ) {
      continue;
    }
    const recent = entry.recent_outcomes ?? [];
    if (recent.length === 0) continue;
    // #8769: queries de discovery são montadas em runtime, sem pool fixo —
    // uma query que não roda mais fica com o streak congelado e seria
    // re-sinalizada em toda edição. Último outcome mais velho que a janela →
    // a query saiu de circulação, não há o que investigar/desativar.
    if (isDiscovery && isStaleOutcome(recent[recent.length - 1], now, discoveryStaleDays)) {
      continue;
    }
    // --- Falhas duras consecutivas (fetch quebrado) ---
    // #9652: conta RODADAS, não linhas de log. Uma rodada grava várias linhas
    // por fonte (RSS + busca `site:` + fallback de fetch); rodada com qualquer
    // `ok` é saudável, e rodada só com 402/429 da API de busca não conta.
    const hardStreak = roundFailureStreak(recent).consecutive_failures;
    if (hardStreak >= minStreak) {
      out.push({
        kind: "source_streak",
        severity: hardStreak >= 5 ? "high" : "medium",
        title: `Source ${source}${isPrimary ? " (fonte PRIMÁRIA)" : ""} com ${hardStreak} falhas consecutivas`,
        details: {
          source,
          ...(isPrimary ? { source_type: PRIMARY_SOURCE_TYPE } : {}),
          consecutive_failures: hardStreak,
          last_outcomes: recent.slice(-Math.min(5, recent.length)),
        },
        suggested_action: isDiscovery
          ? DISCOVERY_STREAK_ACTION
          : isPrimary
            ? PRIMARY_SOURCE_ACTION
            : `Considere desativar ${source} temporariamente em seed/sources.csv até investigar.`,
      });
      continue; // já sinalizado como quebrado; não duplicar como "dry"
    }

    // --- #9657: caminho RSS/sitemap quebrado, escondido pela busca ---
    // O veredito de rodada considera a fonte saudável se QUALQUER caminho
    // trouxe artigo; sem este sinal o feed quebrado só aparece quando a cota
    // da busca esgota. Exige que a rodada MAIS RECENTE do streak tenha sido
    // coberta pela busca: fonte inteira fora do ar agora não é "busca
    // cobrindo" (com 3+ rodadas ela já saiu acima como source_streak).
    // #10240: feed aposentado no seed (coluna RSS vazia) → as falhas de feed
    // em `recent_outcomes` são histórico, não um caminho quebrado a consertar.
    const feedConfigured = feedSources ? feedSources.has(source) : true;
    if (!isDiscovery && feedConfigured) {
      const feed = roundFeedFailureStreak(recent);
      if (
        feed.consecutive_failures >= feedBrokenThreshold &&
        feed.latest_round_healthy
      ) {
        out.push({
          kind: "source_feed_broken",
          severity: "low",
          title: `Source ${source}: RSS/sitemap falhou em ${feed.consecutive_failures} rodadas seguidas (busca site: cobrindo)`,
          details: {
            source,
            ...(isPrimary ? { source_type: PRIMARY_SOURCE_TYPE } : {}),
            feed_failure_rounds: feed.consecutive_failures,
            search_covered_rounds: feed.healthy_rounds,
            last_feed_reason: feed.last_reason,
            last_outcomes: recent.slice(-Math.min(6, recent.length)),
          },
          suggested_action: SOURCE_FEED_BROKEN_ACTION,
        });
      }
    }

    // --- Fonte seca: nunca produziu + janela longa sem ok ---
    const hasRecentOk = recent.some((r) => r.outcome === "ok");
    const lifetimeSuccesses = entry.successes ?? 0;
    const dryStreak = roundDryStreak(recent); // #9652: rodadas, não linhas
    if (
      !hasRecentOk &&
      lifetimeSuccesses === 0 &&
      dryStreak >= dryThreshold &&
      sourceOldEnoughForDry(entry, now, dryMinAgeDays)
    ) {
      const hardCount = recent.filter((r) => isHardFailure(r.outcome)).length;
      const emptyCount = recent.filter((r) => r.outcome === "empty").length;
      out.push({
        kind: "source_dry",
        severity: "medium",
        title: `Source ${source}${isPrimary ? " (fonte PRIMÁRIA)" : ""} sem nenhum artigo em ${dryStreak} rodadas`,
        details: {
          source,
          ...(isPrimary ? { source_type: PRIMARY_SOURCE_TYPE } : {}),
          dry_streak: dryStreak,
          hard_failures: hardCount,
          empty: emptyCount,
          lifetime_successes: lifetimeSuccesses,
          last_outcomes: recent.slice(-Math.min(5, recent.length)),
        },
        suggested_action: isDiscovery
          ? `${source} nunca produziu artigos — query de discovery (montada em runtime, fora de seed/sources.csv): reformular o tema ou aceitar como tema sem cobertura.`
          : isPrimary
            ? PRIMARY_SOURCE_ACTION
            : `${source} nunca produziu artigos — feed/URL provavelmente errada ou fonte descontinuada. Verifique a URL em seed/sources.csv ou desative.`,
      });
    }
  }
  return out;
}

// ===========================================================================
// Signal 2: publish-newsletter unfixed_issues
//
// #16146: só vale para edição da Beehiiv (`05-published.json` legado). O Kit
// (`newsletter-kit-published.json` + `05-review-kit.json`) não grava
// `unfixed_issues` nem campo equivalente; os problemas do e-mail de teste do
// Kit saem como `review_final_issues` no Signal 2b. Não inventar campo aqui.
// ===========================================================================

type PublishedJson = PublishedNewsletter;

export function signalsFromPublished(
  published: PublishedJson | null,
): Signal[] {
  if (!published || !published.unfixed_issues || published.unfixed_issues.length === 0) return [];
  const out: Signal[] = [];
  for (const issue of published.unfixed_issues) {
    const reason = issue.reason ?? "unknown";
    const severity: Severity = reason.startsWith("unicode_corruption")
      ? "high"
      : reason.startsWith("template_cleanup")
      ? "high"
      : "medium";
    out.push({
      kind: "unfixed_issue",
      severity,
      title: `publish-newsletter: ${reason}${issue.section ? ` (${issue.section})` : ""}`,
      details: {
        reason,
        section: issue.section ?? null,
        details: issue.details ?? null,
        draft_url: published.draft_url ?? null,
      },
      suggested_action:
        "Editor deve corrigir manualmente no Beehiiv antes de publicar. Reincidência pode justificar migrar para Custom HTML (#74).",
      related_issue: "#39",
    });
  }
  return out;
}

// ===========================================================================
// Signal 2b (#3839): test email não confirmado — loop verify→fix do Stage 5
// deixou de ser gate duro (no máximo 1 verificação + 1 fix, nunca 10
// iterações bloqueando). Quando o resultado é um status terminal não-ok
// (`inconclusive` = Beehiiv não disparou o test email / Gmail não achou;
// `issues_unfixable` = 1 fix-mode não resolveu tudo), o Stage 5 segue em
// frente sem travar — mas o sinal precisa ficar visível pro auto-reporter,
// senão a mudança "não bloqueia" vira "não avisa" silenciosamente.
// ===========================================================================

const TEST_EMAIL_NON_BLOCKING_STATUSES = new Set(["inconclusive", "issues_unfixable"]);

export function signalsFromTestEmailReview(
  published: PublishedJson | null,
  /** #16146: "kit" quando o estado vem do `05-review-kit.json`; "beehiiv" é o legado. */
  origin: "kit" | "beehiiv" = "beehiiv",
): Signal[] {
  if (!published) return [];
  const status = published.review_status;
  // #16146: review do Kit que existe e não parseia não pode virar silêncio.
  if (status === KIT_STATE_UNREADABLE) {
    return [
      {
        kind: "test_email_unconfirmed",
        severity: "medium",
        title: "Test email não confirmado (05-review-kit.json do Kit ilegível)",
        details: {
          review_status: status,
          review_reason: null,
          review_attempts: null,
          review_final_issues: [],
          draft_url: published.draft_url ?? null,
        },
        suggested_action:
          "O resultado do review do e-mail de teste existe mas não é JSON legível: não há como saber se o teste passou. Editor deve conferir o e-mail de teste do Kit e corrigir ou regerar `_internal/05-review-kit.json`.",
        related_issue: "#16146",
      },
    ];
  }
  if (!status || !TEST_EMAIL_NON_BLOCKING_STATUSES.has(status)) return [];
  // review_completed=true nunca deveria coexistir com um status terminal de
  // não-confirmação, mas defensivo: se coexistir, não há nada a sinalizar.
  if (published.review_completed) return [];

  const isInconclusive = status === "inconclusive";
  // #8902: review_reason distingue "conector Gmail indisponível/renomeado"
  // (mcp_unavailable) de "email respondeu mas não achou/truncou" —
  // propagar pro título/details pra não perder o sinal que motivou a issue.
  const reason = published.review_reason;
  // #16146: o texto não cita a Beehiiv quando a origem é o Kit. O prefixo
  // "Test email não confirmado" fica igual nas duas origens (o auto-reporter
  // deduplica kind sem chave por palavras do título).
  const notFoundCause =
    origin === "kit"
      ? "Kit não entregou / Gmail não encontrou o envio"
      : "Beehiiv não disparou / Gmail não encontrou o envio";
  const causeByReason: Record<string, string> = {
    mcp_unavailable: "Gmail MCP indisponível/renomeado — ver #7279/#8902, checagem automática ficou OFF",
    lint_failed: "lints do e-mail de teste não rodaram ou faltou insumo — checagem incompleta",
    truncated_fetch: "o e-mail de teste veio truncado",
    ui_test_not_marked: "teste pela UI não registrado — o e-mail pode nunca ter saído",
  };
  const inconclusiveTitle = `Test email não confirmado (${causeByReason[reason ?? ""] ?? notFoundCause})`;
  return [
    {
      kind: "test_email_unconfirmed",
      severity: isInconclusive ? "medium" : "low",
      title: isInconclusive
        ? inconclusiveTitle
        : `Test email com issues não resolvidos após fix (${published.review_attempts ?? 0} tentativa(s))`,
      details: {
        review_status: status,
        review_reason: reason ?? null,
        review_attempts: published.review_attempts ?? null,
        review_final_issues: published.review_final_issues ?? [],
        draft_url: published.draft_url ?? null,
      },
      suggested_action:
        "Loop de test email não é mais gate duro do Stage 5 (#3839) — a edição prosseguiu pro Schedule sem confirmação. Editor deve verificar visualmente antes do Stage 6, ou usar o workaround conhecido (agendar direto sem test email confirmado).",
      related_issue: "#3839",
    },
  ];
}

// ===========================================================================
// Signal 9 (#9648): writer-destaque escrito sem texto-fonte / com texto truncado
// ===========================================================================
//
// Lê o registro que o Stage 2 grava ANTES do dispatch dos writer-destaque
// (`_internal/02-writer-inputs.json`, `refresh-destaque-sources.ts
// --record-writer-inputs`). Só warning pro auto-reporter — nunca bloqueia
// nada. Registro ausente:
//   - edição < WRITER_INPUTS_CUTOVER_EDITION (ou sem fontes baixadas, ou
//     edição não identificável) = anterior ao #9648 → sem sinal, pra não
//     inundar o reporter com edições antigas;
//   - edição >= cutover COM `_internal/fact-check-sources/manifest.json` =
//     o Stage 2 baixou as fontes mas o registro não foi gravado (falha
//     fail-soft em `refresh-destaque-sources.ts`, que também grava um `warn`
//     `writer_inputs_record_failed:` no run-log, ou Stage 2 rodado sem a
//     flag) → signal `low`. Regra puramente por data + presença de arquivo,
//     sem depender de achar o evento no run-log (que pode ter sido perdido).
//   - idem quando o manifest SUMIU mas o Stage 2 escreveu os destaques
//     (`_internal/02-d1-draft.md`): `fact-check-sources/` aparece esvaziado
//     depois do Stage 4 (edições 261006, 261013–261016), e só o manifest
//     como prova de "Stage 2 rodou" deixava a ausência passar calada.
// Registro presente: além dos gaps de texto (ausente/truncado/sem entrada),
// confere que cada cópia congelada existe e bate com o sha256 gravado —
// registro cujo texto não se pode reler não serve à medição do item 3.

export interface WriterInputsContext {
  /** AAMMDD da edição; null = não identificável (sem sinal de ausência). */
  edition: string | null;
  /** `_internal/fact-check-sources/manifest.json` existe. */
  sourcesManifestPresent: boolean;
  /** `_internal/02-d1-draft.md` existe (o Stage 2 despachou writer-destaque). */
  stage2DraftsPresent?: boolean;
  /** Resultado de `checkWriterInputSnapshots` (só quando o registro é legível). */
  snapshotIssues?: WriterInputSnapshotIssue[];
}

export function signalsFromWriterInputs(read: ReadWriterInputs, ctx?: WriterInputsContext): Signal[] {
  if (read.kind === "absent") {
    if (
      !ctx ||
      !(ctx.sourcesManifestPresent || ctx.stage2DraftsPresent) ||
      !ctx.edition ||
      !/^\d{6}$/.test(ctx.edition) ||
      ctx.edition < WRITER_INPUTS_CUTOVER_EDITION
    ) {
      return [];
    }
    return [
      {
        kind: "writer_source_text_gap",
        severity: "low",
        title: "Registro de texto-fonte do writer-destaque ausente (02-writer-inputs.json)",
        details: { edition: ctx.edition, cutover_edition: WRITER_INPUTS_CUTOVER_EDITION },
        suggested_action:
          "O Stage 2 baixou as fontes ou escreveu os destaques mas `_internal/02-writer-inputs.json` não existe — falha ao gravar o registro (ver evento `writer_inputs_record_failed:` em data/run-log.jsonl) ou Stage 2 rodado sem `--record-writer-inputs` (#9648).",
        related_issue: "#9648",
      },
    ];
  }
  if (read.kind === "corrupt") {
    return [
      {
        kind: "writer_source_text_gap",
        severity: "low",
        title: "Registro de texto-fonte do writer-destaque ilegível (02-writer-inputs.json)",
        details: { error: read.error },
        suggested_action:
          "Sem o registro não dá pra saber se fato ausente no corpo foi falha de insumo ou de prompt (#9648). Conferir por que `_internal/02-writer-inputs.json` foi corrompido.",
        related_issue: "#9648",
      },
    ];
  }
  const out: Signal[] = [];
  const snapshotIssues = ctx?.snapshotIssues ?? [];
  if (snapshotIssues.length > 0) {
    out.push({
      kind: "writer_source_text_gap",
      severity: "low",
      title: `Cópia do texto-fonte do writer-destaque não auditável: ${snapshotIssues
        .map((i) => `D${i.destaque} (${i.problem === "hash-divergente" ? "hash divergente" : "cópia ausente"})`)
        .join(", ")}`,
      details: { issues: snapshotIssues },
      suggested_action:
        "O registro `_internal/02-writer-inputs.json` aponta pra uma cópia em `_internal/02-writer-inputs/` que sumiu ou foi alterada depois do Stage 2 — sem ela não dá pra conferir se um fato ausente no corpo estava no texto recebido (#9648). Procurar quem apaga/reescreve o diretório.",
      related_issue: "#9648",
    });
  }
  const gaps = findWriterInputGaps(read.record);
  if (gaps.length === 0) return out;
  const missing = gaps.filter((g) => g.status === "missing");
  const gapLabel = (g: (typeof gaps)[number]): string =>
    g.status === "missing" ? "sem texto" : g.status === "unrecorded" ? "sem registro" : `${g.bytes} bytes`;
  const labels = gaps.map((g) => `D${g.destaque} (${gapLabel(g)})`);
  return [
    ...out,
    {
      kind: "writer_source_text_gap",
      severity: missing.length > 0 ? "medium" : "low",
      title: `writer-destaque escrito sem texto-fonte completo: ${labels.join(", ")}`,
      details: {
        min_source_text_bytes: read.record.min_source_text_bytes,
        recorded_at: read.record.recorded_at,
        gaps,
      },
      suggested_action:
        "O writer-destaque escreveu esses destaques só com title+summary (sem texto) ou de um texto curto demais (teaser de paywall/página de vídeo) — risco de fato inventado ou fato central ausente. Conferir o corpo contra a fonte; se a fonte é recorrente, avaliar fonte equivalente (#9648).",
      related_issue: "#9648",
    },
  ];
}

// ===========================================================================
// Signal 3: Chrome disconnections
// ===========================================================================

interface LogEntry {
  timestamp?: string;
  edition?: string | null;
  stage?: number;
  agent?: string;
  level?: string;
  message?: string;
  details?: Record<string, unknown>;
}

export function signalsFromRunLog(
  lines: string[],
  edition: string | null,
  threshold = 3,
): Signal[] {
  let count = 0;
  const firstAt: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: LogEntry;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (edition && parsed.edition && parsed.edition !== edition) continue;
    if (parsed.level !== "error" && parsed.level !== "warn") continue;
    const msg = (parsed.message ?? "").toLowerCase();
    if (
      msg.includes("chrome_disconnected") ||
      msg.includes("not connected") ||
      msg.includes("extension disconnected") ||
      msg.includes("chrome desconectado")
    ) {
      count++;
      if (parsed.timestamp && firstAt.length < 5) firstAt.push(parsed.timestamp);
    }
  }

  if (count < threshold) return [];

  return [
    {
      kind: "chrome_disconnects",
      severity: count >= 5 ? "high" : "medium",
      title: `Chrome desconectou ${count}× durante a edição`,
      details: {
        count,
        first_occurrences: firstAt,
      },
      suggested_action:
        count >= 5
          ? "Re-instalar a extensão Claude in Chrome ou considerar fluxo alternativo (puppeteer/API direta)."
          : "Monitorar — se reincidir em próximas edições, abrir issue dedicada.",
    },
  ];
}

// ===========================================================================
// Signal 4: Claude in Chrome MCP unavailable (never connected this session)
// ===========================================================================

/**
 * Threshold de severity baseado em max duração de disconnect (#766).
 * - < 60s ou sem max_duration_ms calculado: low (provavelmente flapping aceitável)
 * - 60s ≤ d < 5min: medium
 * - ≥ 5min OU disconnect sem reconnect (still down): high
 */
export function severityFromDuration(
  maxDurationMs: number | null,
  hasUnpaired: boolean,
): Severity {
  if (hasUnpaired) return "high";
  if (maxDurationMs === null) return "low";
  if (maxDurationMs >= 5 * 60 * 1000) return "high";
  if (maxDurationMs >= 60 * 1000) return "medium";
  return "low";
}

/**
 * Pure helper: dado um array de eventos `mcp_disconnect:` / `mcp_reconnect:`
 * em ordem cronológica, pareia disconnects com reconnects subsequentes do
 * mesmo server e retorna durações + flag de unpaired.
 *
 * `events` deve estar em ordem ASC por timestamp (caller responsável).
 */
export function pairDisconnectReconnect(
  events: Array<{ kind: "disconnect" | "reconnect"; server: string; timestamp: string }>,
): { durations: Array<{ server: string; ms: number }>; hasUnpaired: boolean } {
  const opens = new Map<string, string>(); // server → ts of last unmatched disconnect
  const durations: Array<{ server: string; ms: number }> = [];
  for (const ev of events) {
    if (ev.kind === "disconnect") {
      // Se já há um disconnect aberto pra esse server sem reconnect, mantemos o
      // primeiro (subsequente é flap dentro do disconnect inicial).
      if (!opens.has(ev.server)) opens.set(ev.server, ev.timestamp);
    } else {
      const open = opens.get(ev.server);
      if (open) {
        const ms = new Date(ev.timestamp).getTime() - new Date(open).getTime();
        if (Number.isFinite(ms) && ms >= 0) durations.push({ server: ev.server, ms });
        opens.delete(ev.server);
      }
      // reconnect sem disconnect aberto = ignorado (recobertura ambígua, drop)
    }
  }
  return { durations, hasUnpaired: opens.size > 0 };
}

export function signalsFromMcpUnavailable(
  lines: string[],
  edition: string | null,
): Signal[] {
  let count = 0;
  const firstAt: string[] = [];
  const servers = new Set<string>();
  // #766: coletar eventos disconnect+reconnect (ambos níveis) pra pair-and-measure.
  const events: Array<{ kind: "disconnect" | "reconnect"; server: string; timestamp: string }> = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: LogEntry;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (edition && parsed.edition && parsed.edition !== edition) continue;

    const msg = (parsed.message ?? "").toLowerCase();

    // #766: capturar mcp_reconnect: (info-level) pra pair com disconnect.
    // Reconnects sozinhos não geram signal — só viram pareados.
    if (msg.startsWith("mcp_reconnect:") && typeof parsed.timestamp === "string") {
      const serverName = (parsed.message ?? "").slice("mcp_reconnect:".length).trim();
      if (serverName) {
        events.push({ kind: "reconnect", server: serverName, timestamp: parsed.timestamp });
      }
      continue;
    }

    if (parsed.level !== "error" && parsed.level !== "warn") continue;

    const matched =
      msg.includes("claude-in-chrome mcp unavailable") ||
      msg.includes("claude_in_chrome_mcp_unavailable") ||
      // New structured format from orchestrator (#759): "mcp_disconnect: {server}"
      msg.startsWith("mcp_disconnect:") ||
      // Catch-all genérico, restrito a contexto claude/chrome pra evitar
      // false-positive em outros MCPs (Beehiiv, Clarice, etc) que possam
      // logar a mesma string sem o prefixo específico.
      (msg.includes("mcp unavailable") &&
        (msg.includes("claude") || msg.includes("chrome")));
    if (matched) {
      count++;
      if (
        typeof parsed.timestamp === "string" &&
        firstAt.length < 5
      ) {
        firstAt.push(parsed.timestamp);
      }
      // Extract server name from structured "mcp_disconnect: {server}" format (#759)
      // #766: APENAS o formato estruturado vai pro pareamento. Legacy logs
      // ("claude-in-chrome MCP unavailable" e variantes) caem no fallback de
      // severity=medium pra preservar comportamento prévio.
      if (msg.startsWith("mcp_disconnect:")) {
        const extracted = (parsed.message ?? "").slice("mcp_disconnect:".length).trim();
        if (extracted) {
          servers.add(extracted);
          if (typeof parsed.timestamp === "string") {
            events.push({ kind: "disconnect", server: extracted, timestamp: parsed.timestamp });
          }
        }
      } else if (msg.includes("chrome") || msg.includes("claude-in-chrome")) {
        servers.add("claude-in-chrome");
      }
    }
  }

  if (count === 0) return [];

  // #766: pareia disconnects/reconnects e calcula severity baseada em duração.
  // Ordenar eventos por timestamp ASC (run-log já costuma estar em ordem mas
  // não é garantido — backfill ou re-merge pode bagunçar).
  events.sort((a, b) =>
    new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
  );
  const { durations, hasUnpaired } = pairDisconnectReconnect(events);
  const durationsMs = durations.map((d) => d.ms);
  const maxDurationMs = durationsMs.length > 0 ? Math.max(...durationsMs) : null;

  // #766: severity calculation. Quando há events tracked, usa novo threshold.
  // Sem events (count > 0 mas timestamps ausentes/legados) preserva
  // comportamento prévio: medium. Garante backwards-compat com logs antigos.
  let severity: Severity;
  if (events.length === 0) {
    severity = "medium";
  } else {
    severity = severityFromDuration(maxDurationMs, hasUnpaired);
    // Flapping (max < 60s e todos pareados) → drop signal.
    if (severity === "low" && !hasUnpaired) return [];
  }

  // Use a generic title when non-Chrome MCPs are involved (#759)
  const hasChromeOnly = servers.size === 0 || (servers.size === 1 && servers.has("claude-in-chrome"));
  const serverList = servers.size > 0 ? Array.from(servers).join(", ") : "claude-in-chrome";
  const title = hasChromeOnly
    ? `Claude in Chrome MCP indisponível na edição (${count} ocorrência${count > 1 ? "s" : ""})`
    : `MCP indisponível na edição: ${serverList} (${count} ocorrência${count > 1 ? "s" : ""})`;

  return [
    {
      kind: "mcp_unavailable",
      severity,
      title,
      details: {
        count,
        servers: Array.from(servers),
        first_occurrences: firstAt,
        // #766: durações entre disconnect e reconnect (ms). Vazio = nenhum par
        // completo. `unpaired_disconnects: true` indica que server ficou down
        // até o fim da edição (sem reconnect logado).
        durations_ms: durationsMs,
        max_duration_ms: maxDurationMs,
        unpaired_disconnects: hasUnpaired,
      },
      suggested_action:
        hasChromeOnly
          ? "Verificar se a extensão Claude in Chrome está instalada, ativa e logada antes da próxima edição. Stage 5 (Beehiiv) e LinkedIn do Stage 6 dependem desse MCP — pré-flight automático sendo discutido em #143."
          : `MCP(s) ${serverList} ficaram offline durante a edição. Verificar conectividade e configuração antes da próxima rodada.`,
      related_issue: "#143",
    },
  ];
}

// ===========================================================================
// Signal 5a (#2320): clarice_skip — edição foi a produção sem revisão Clarice.
//
// Detecta eventos `clarice_skip` no run-log (logados pelo orchestrator quando
// MCP + REST falham e o editor aprova o skip consciente). Um skip por edição é
// já sinal de problema; ≥2 indica padrão recorrente que merece atenção no
// clarice-mcp ou na política de retry.
// ===========================================================================

/**
 * Conta eventos `clarice_skip` no run-log de uma edição específica.
 *
 * O orchestrator de Stage 2 deve logar:
 *   `log-event.ts --level warn --message "clarice_skip" --details '{"reason":"..."}'`
 * quando MCP + REST falham e o editor aprova o skip.
 *
 * Um skip é "medium" severity (edição foi ao ar sem revisão Clarice, qualidade
 * reduzida mas não fatal). ≥2 skips em uma edição vira "high" (padrão recorrente
 * ou falha de infra clarice prolongada).
 */
export function signalsFromClariceSkips(
  lines: string[],
  edition: string | null,
): Signal[] {
  let count = 0;
  const reasons: string[] = [];
  const firstAt: string[] = [];
  // #12257: tentativas de retomar a Clarice (`clarice-pending.ts resume`).
  const resumeStatuses: string[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: LogEntry;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (edition && parsed.edition && parsed.edition !== edition) continue;
    // Guard: log line sem campo `edition` não deve ser atribuída à edição atual
    // (mesma lógica de signalsFromTestWarnings linha ~704).
    if (edition && !parsed.edition) continue;

    const msg = (parsed.message ?? "").toLowerCase();
    if (msg === "clarice_resume") {
      const st = (parsed.details as Record<string, unknown> | undefined)?.status;
      resumeStatuses.push(typeof st === "string" ? st : "?");
      continue;
    }
    // Match both structured "clarice_skip" and legacy prose variants used
    // in the run-log from 260616 ("clarice SKIP consciente").
    // Word-boundary anchored to avoid false positives from messages like
    // "checking clarice skip rate: 0" or "pre-clarice skip count summary".
    const isClariceSkip =
      msg.includes("clarice_skip") ||
      /\bclarice skip\b/i.test(msg); // legacy prose match (260616 compat)
    if (!isClariceSkip) continue;
    if (parsed.level !== "warn" && parsed.level !== "error") continue;

    count++;
    if (typeof parsed.timestamp === "string" && firstAt.length < 5) firstAt.push(parsed.timestamp);
    const detailsObj = parsed.details as Record<string, unknown> | undefined;
    const reason = typeof detailsObj?.reason === "string" ? detailsObj.reason : "";
    if (reason && reasons.length < 5) reasons.push(reason);
  }

  if (count === 0) return [];

  return [
    {
      kind: "clarice_skip",
      severity: count >= 2 ? "high" : "medium",
      title: `Clarice SKIP: edição foi ao ar sem revisão ortográfica/estilo (${count}×)`,
      details: {
        count,
        first_occurrences: firstAt,
        reasons,
        // #12257: quantas vezes o resume tentou e como terminou.
        resume_attempts: resumeStatuses.length,
        resume_statuses: resumeStatuses.slice(0, 10),
      },
      suggested_action:
        "Edição foi publicada sem passar pela revisão Clarice (MCP + REST falharam e o editor aprovou o skip). " +
        "Aumentar timeout/retry em clarice-correct.ts (--retry --timeout-ms 60000 --max-attempts 3) ou investigar " +
        "instabilidade do endpoint cortex.clarice.ai. Se recorrente (≥2 edições), abrir issue no clarice-mcp.",
      related_issue: "#2320",
    },
  ];
}

/**
 * #12257: a edição chegou ao fim da publicação com o marcador
 * `_internal/02-clarice-pending.json` — a newsletter saiu sem a revisão da
 * Clarice. Lê o arquivo (não o run-log): é o estado real, mesmo que o evento
 * `clarice_skip` tenha se perdido. Um sinal por edição, sempre `high`.
 */
export function signalsFromClaricePendingAtPublish(editionDir: string): Signal[] {
  const path = resolve(editionDir, CLARICE_PENDING_REL);
  if (!existsSync(path)) return [];
  const marker = readClaricePending(editionDir);
  return [
    {
      kind: "clarice_pending_at_publish",
      severity: "high",
      title: `Clarice não rodou na newsletter publicada (${marker?.reason ?? "motivo ilegível"})`,
      details: {
        reason: marker?.reason ?? null,
        skipped_at: marker?.skipped_at ?? null,
        last_outcome: marker?.last_outcome ?? null,
      },
      suggested_action:
        "A edição foi publicada com o marcador _internal/02-clarice-pending.json: o Stage 2 seguiu sem a Clarice " +
        "e o resume do Stage 4 não a aplicou. Conferir o texto publicado e a saúde da API da Clarice.",
      related_issue: "#12257",
    },
  ];
}

// ===========================================================================
// Signal 5b (#3277): guard anti-placeholder de resolve-edition-url.ts —
// aviso NÃO-FATAL persistido em data/run-log.jsonl quando um placeholder
// {snake_case} sobra em 03-social.md após a substituição de {edition_url}.
// ===========================================================================

/**
 * Conta eventos do guard anti-placeholder (#3277, `resolve-edition-url.ts`)
 * no run-log de uma edição específica.
 *
 * Diferente de Signal 5a (clarice_skip, threshold 2 pra "high") — aqui UM
 * único evento já vira signal. "Não-fatal" (#3277) significa que o dispatch
 * social JÁ ACONTECEU com o placeholder possivelmente ainda literal no post
 * publicado (LinkedIn/Facebook/Instagram/Threads); sem este signal, o único
 * jeito de descobrir seria um humano lembrar de rodar `/diaria-log {edition}
 * warn` por conta própria — este é o mecanismo que de fato cumpre a promessa
 * de "revisão humana recomendada" que o guard não-fatal faz (Stage 6 roda
 * `collect-edition-signals.ts` incondicionalmente, sem precisar de
 * `--include-test-warnings`, ver `.claude/agents/orchestrator-stage-6.md`).
 */
export function signalsFromPlaceholderGuardWarnings(
  lines: string[],
  edition: string | null,
): Signal[] {
  const occurrences: string[][] = [];
  const firstAt: string[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: LogEntry;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (edition && parsed.edition && parsed.edition !== edition) continue;
    // Guard: log line sem campo `edition` não deve ser atribuída à edição atual
    // (mesma lógica de signalsFromClariceSkips / signalsFromTestWarnings).
    if (edition && !parsed.edition) continue;
    if (parsed.level !== "warn") continue;
    if (!(parsed.message ?? "").startsWith(PLACEHOLDER_GUARD_LOG_MESSAGE_PREFIX)) continue;

    if (typeof parsed.timestamp === "string" && firstAt.length < 5) firstAt.push(parsed.timestamp);
    const unresolvedRaw = parsed.details?.unresolved;
    const unresolved = Array.isArray(unresolvedRaw)
      ? unresolvedRaw.filter((v): v is string => typeof v === "string")
      : [];
    occurrences.push(unresolved);
  }

  if (occurrences.length === 0) return [];

  const allPlaceholders = [...new Set(occurrences.flat())];

  // #3277 code-review (PR #3310): severidade escala com o número de
  // placeholders DISTINTOS encontrados na edição (não com occurrences.length
  // — na prática quase sempre 1, já que resolve-edition-url.ts roda uma vez
  // por edição, validando o 03-social.md inteiro numa passada só). Múltiplos
  // placeholders distintos é sinal mais forte de bug sistêmico (ex: vários
  // destaques com o mesmo problema) do que uma única menção ambígua —
  // mirrors o padrão de escalação de signalsFromClariceSkips (count-based),
  // adaptado pra essa dimensão que é a que de fato varia aqui.
  const severity: Severity = allPlaceholders.length >= 2 ? "high" : "medium";

  return [
    {
      kind: "placeholder_guard_warning",
      severity,
      title: `Guard anti-placeholder (#3277): ${allPlaceholders.join(", ") || "placeholder(s) não-identificado(s)"} pode ter ido ao ar literal no social`,
      details: {
        count: occurrences.length,
        placeholders: allPlaceholders,
        first_occurrences: firstAt,
      },
      suggested_action:
        "Conferir o post social publicado (LinkedIn/Facebook/Instagram/Threads) desta edição — o(s) " +
        "placeholder(s) acima pode ter ido ao ar literal, sem substituição. Se for prosa legítima citando " +
        "um exemplo entre chaves (comum em conteúdo sobre IA), nenhuma ação necessária — fechar a issue. " +
        "Se for bug real, verificar origem em writer-destaque/social-writer/stitch-newsletter.",
      related_issue: "#3277",
    },
  ];
}

// ===========================================================================
// Signal 5c (#12194): R2 de imagens públicas inerte — flag
// `public_images_r2.enabled` ligada e nenhuma imagem elegível da edição no R2.
// ===========================================================================

/**
 * Lê os `warn` com prefixo `public_images_r2_inert:` que
 * `upload-images-public.ts` grava quando a flag R2 está ligada e a edição caiu
 * toda no KV. O fallback é seguro (nenhuma imagem em 404), então a severidade
 * é `medium`; o ponto do signal é a migração não ficar inerte sem ninguém ver.
 * Incondicional (mesmo racional do 5b): o Stage 6 roda este script sem
 * `--include-test-warnings`. Vários uploads na mesma edição (modos social e
 * newsletter) viram um signal só.
 */
export function signalsFromPublicImagesR2Inert(lines: string[], edition: string | null): Signal[] {
  let count = 0;
  const firstAt: string[] = [];
  let sample = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: LogEntry;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (edition && parsed.edition && parsed.edition !== edition) continue;
    if (edition && !parsed.edition) continue;
    if (parsed.level !== "warn") continue;
    const message = parsed.message ?? "";
    if (!message.startsWith(PUBLIC_IMAGES_R2_INERT_LOG_PREFIX)) continue;
    count++;
    if (!sample) sample = message;
    if (typeof parsed.timestamp === "string" && firstAt.length < 5) firstAt.push(parsed.timestamp);
  }
  if (count === 0) return [];
  return [
    {
      kind: "public_images_r2_inert",
      severity: "medium",
      title: "Imagens públicas: flag public_images_r2 ligada, mas a edição foi toda pro KV (#12194)",
      details: { count, sample, first_occurrences: firstAt },
      suggested_action:
        "Rodar `npx tsx scripts/probe-public-images-r2.ts` na máquina da edição (env R2_*/SHORTS_R2_* presente?) " +
        "e ler os avisos de upload desta edição (`/diaria-log {edição} warn`): PUT ou HEAD do Worker falhando " +
        "mandam cada imagem pro KV. Se a migração foi desligada de propósito, pôr `public_images_r2.enabled = false`.",
      related_issue: "#12194",
    },
  ];
}

// ===========================================================================
// Signal 5d (#13982): Schedule do Kit recusado por rede/Kit indisponível
// ===========================================================================

/** Mensagem que o §6d-kit loga depois do `schedule-newsletter-kit.ts` com exit 8. */
export const KIT_SCHEDULE_NETWORK_LOG_MESSAGE = "newsletter kit stage6 schedule: exit 8";

/**
 * Lê os eventos do §6d-kit em que o `schedule-newsletter-kit.ts` saiu com
 * exit 8 (`reason_kind: "network"`): a listagem de segmentos do Kit falhou por
 * rede/Kit fora do ar e o agendamento foi recusado (fail-closed). Mesmo que o
 * `retry` seguinte tenha agendado, a janela de indisponibilidade fica
 * registrada. Casa pela mensagem OU pelo `details` (o JSON do script).
 * Incondicional (mesmo racional do 5b). Várias tentativas viram um signal só.
 */
export function signalsFromKitScheduleNetwork(lines: string[], edition: string | null): Signal[] {
  let count = 0;
  const at: string[] = [];
  let sampleReason = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: LogEntry;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (edition && parsed.edition && parsed.edition !== edition) continue;
    if (edition && !parsed.edition) continue;
    const d = parsed.details;
    const byMessage = (parsed.message ?? "").startsWith(KIT_SCHEDULE_NETWORK_LOG_MESSAGE);
    const byDetails = d?.reason_kind === "network" && d?.code === 8;
    if (!byMessage && !byDetails) continue;
    count++;
    if (!sampleReason && typeof d?.reason === "string") sampleReason = d.reason;
    if (typeof parsed.timestamp === "string" && at.length < 5) at.push(parsed.timestamp);
  }
  if (count === 0) return [];
  return [
    {
      kind: "kit_schedule_network",
      severity: "low",
      title: `Schedule do Kit recusado ${count}× por rede/Kit indisponível ao listar segmentos (#13982)`,
      details: { count, occurrences: at, sample_reason: sampleReason || null },
      suggested_action:
        "Falha transitória (fail-closed, nada foi agendado nessas tentativas). Se repetir em várias edições, " +
        "medir a disponibilidade da API do Kit nesse horário ou alongar `DIARIA_AUDIENCE_SEGMENTS_RETRY` " +
        "(`scripts/lib/kit-diaria-audience.ts`).",
      related_issue: "#13982",
    },
  ];
}

// ===========================================================================
// Signal 5 (opt-in via --include-test-warnings, #519): generic error/warn
// events na edição agrupados por agent + mensagem normalizada.
//
// Usado pelo /diaria-test pra capturar regressões "soltas" — qualquer crash
// de script, falha de validação, warning de drive-sync/link-verifier, etc.
// que não bata os matchers específicos de Signals 1-4 vira aqui um signal
// individual com kind=test_warning.
// ===========================================================================

// IMPORTANT: These patterns suppress 'test_warning' de-duplication for messages
// that are ALSO handled by specific signal functions (Signal 3: signalsFromChromeDisconnects,
// Signal 4: signalsFromMcpUnavailable, Signal 5a: signalsFromClariceSkips).
// When adding a new variant to any of those functions, add the same pattern here
// to avoid double-counting between Signal 5 (test_warning) and the specific signal.
// The clarice_skip patterns (below) MUST mirror signalsFromClariceSkips matchers exactly.
/** Patterns de mensagem cobertos pelos signals 3 (chrome_disconnects), 4
 *  (mcp_unavailable) e 5a (clarice_skip). Eventos que batem em qualquer um
 *  destes não são re-emitidos como test_warning para evitar duplicação. */
const TEST_WARNING_SKIP_PATTERNS: RegExp[] = [
  /chrome_disconnected/i,
  /not connected/i,
  /extension disconnected/i,
  /chrome desconectado/i,
  /claude-in-chrome mcp unavailable/i,
  /claude_in_chrome_mcp_unavailable/i,
  // #759 — structured MCP disconnect/reconnect events logged by orchestrators.
  // Already captured by signalsFromMcpUnavailable — skip to avoid duplication.
  /^mcp_disconnect:/i,
  /^mcp_reconnect:/i,
  // #556, #559 — by-design no /diaria-test: warns que mencionam test_mode
  // não merecem virar issue (são comportamento esperado em modo teste).
  /test_mode/i,
  // #2320 — clarice_skip events captured by signalsFromClariceSkips.
  // Mirrors the isClariceSkip matchers in signalsFromClariceSkips above.
  // Word-boundary anchored to match exactly what signalsFromClariceSkips matches:
  //   msg.includes('clarice_skip') → /clarice_skip/i
  //   /\bclarice skip\b/i (legacy 260616 prose) → /\bclarice skip\b/i
  /clarice_skip/i,
  /\bclarice skip\b/i, // legacy prose match — keep in sync with signalsFromClariceSkips
  // #3277 — guard anti-placeholder do resolve-edition-url.ts, já capturado
  // por Signal 5b (signalsFromPlaceholderGuardWarnings). Construído a partir
  // de PLACEHOLDER_GUARD_LOG_MESSAGE_PREFIX (não um literal duplicado) —
  // impossível divergir do prefixo checado lá (#3277 code-review, PR #3310).
  new RegExp(`^${PLACEHOLDER_GUARD_LOG_MESSAGE_PREFIX.replace(/[()]/g, "\\$&")}`, "i"),
  // #1210 reopen — runtime_fix_lite events, already captured by
  // signalsFromRuntimeFixLite above (Signal 6b).
  new RegExp(`^${RUNTIME_FIX_LITE_LOG_MESSAGE_PREFIX}`, "i"),
  // #12194 — R2 de imagens inerte, já capturado por signalsFromPublicImagesR2Inert.
  new RegExp(`^${PUBLIC_IMAGES_R2_INERT_LOG_PREFIX}`, "i"),
  // #13982 — exit 8 do Schedule do Kit, já capturado por signalsFromKitScheduleNetwork.
  new RegExp(`^${KIT_SCHEDULE_NETWORK_LOG_MESSAGE}`, "i"),
];

// Nota (#565): warns informativos eram detectados via regex `/\(informativo\)/i`
// no message (acoplamento textual frágil). Substituído por flag estruturada
// `details.informational === true`, checada abaixo em signalsFromTestWarnings.
// Callers usam `--informational` em scripts/log-event.ts.

/** Patterns que casam contra `details.reason` do log. Mesmo critério de skip
 *  que TEST_WARNING_SKIP_PATTERNS, mas inspeciona o details em vez do message
 *  — alguns warns têm message neutro e o "by-design" só fica explícito no
 *  details.reason (ex: dedup_freshness_override com reason='test_mode auto-approve'). */
const TEST_WARNING_SKIP_REASON_PATTERNS: RegExp[] = [
  /test_mode/i,
];

/** Normaliza mensagem para chave de dedup (lowercase, primeiros 80 chars
 *  alfanuméricos). Eventos repetidos do mesmo agent+mensagem viram um
 *  único signal com count agregado. */
export function normalizeMessageKey(message: string): string {
  return message
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

interface TestWarningBucket {
  agent: string;
  level: "error" | "warn";
  message: string;
  count: number;
  first_at?: string;
  last_at?: string;
  sample_details: Record<string, unknown> | null;
  stages: Set<number>;
}

export function signalsFromTestWarnings(
  lines: string[],
  edition: string | null,
): Signal[] {
  const buckets = new Map<string, TestWarningBucket>();

  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: LogEntry;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (edition && parsed.edition && parsed.edition !== edition) continue;
    // Sem edição informada no log: só consideramos se chamador também está
    // sem filtro (edition === null), pra evitar capturar eventos órfãos
    // de outras runs.
    if (edition && !parsed.edition) continue;
    if (parsed.level !== "error" && parsed.level !== "warn") continue;
    const message = parsed.message ?? "";
    if (!message) continue;
    if (TEST_WARNING_SKIP_PATTERNS.some((re) => re.test(message))) continue;
    const detailsObj = parsed.details as Record<string, unknown> | undefined;
    // #565 — flag estruturada substitui regex `/\(informativo\)/i` em message.
    if (detailsObj?.informational === true) continue;
    const reason = detailsObj?.reason;
    if (
      typeof reason === "string" &&
      TEST_WARNING_SKIP_REASON_PATTERNS.some((re) => re.test(reason))
    ) {
      continue;
    }

    const agent = parsed.agent ?? "unknown";
    const key = `${agent}::${parsed.level}::${normalizeMessageKey(message)}`;
    const existing = buckets.get(key);
    const stage =
      typeof (parsed as { stage?: unknown }).stage === "number"
        ? ((parsed as { stage: number }).stage)
        : null;

    if (existing) {
      existing.count++;
      if (parsed.timestamp) existing.last_at = parsed.timestamp;
      if (stage !== null) existing.stages.add(stage);
    } else {
      buckets.set(key, {
        agent,
        level: parsed.level as "error" | "warn",
        message,
        count: 1,
        first_at: parsed.timestamp,
        last_at: parsed.timestamp,
        sample_details: parsed.details ?? null,
        stages: new Set(stage !== null ? [stage] : []),
      });
    }
  }

  const out: Signal[] = [];
  for (const b of buckets.values()) {
    const severity: Severity = b.level === "error" ? "high" : "medium";
    const stagesArr = Array.from(b.stages).sort((a, z) => a - z);
    const masked = sanitizePublic(b.message);
    const shortMsg = masked.length > 100
      ? masked.slice(0, 97) + "..."
      : masked;
    out.push({
      kind: "test_warning",
      severity,
      title: `${b.agent}: ${shortMsg}`,
      details: {
        agent: b.agent,
        level: b.level,
        message: b.message,
        count: b.count,
        first_at: b.first_at ?? null,
        last_at: b.last_at ?? null,
        stages: stagesArr,
        sample_details: b.sample_details,
      },
      suggested_action:
        b.level === "error"
          ? `Investigar falha de ${b.agent} — ${b.count} ocorrência(s) durante edição de teste. Reproduzir manualmente e corrigir o root cause antes da próxima edição real.`
          : `Avaliar warning recorrente de ${b.agent} (${b.count}× na edição de teste) — pode indicar regressão silenciosa.`,
    });
  }
  return out;
}

// ===========================================================================
// Main
// ===========================================================================

export interface CollectOptions {
  rootDir: string;
  editionDir: string;
  edition?: string | null;
  now?: Date;
  minStreak?: number;
  chromeThreshold?: number;
  /** #519 — quando true, inclui signals genéricos `test_warning` derivados
   *  de qualquer error/warn no run-log da edição que não casa com signals
   *  1-4. Ativado por `--include-test-warnings` no CLI. */
  includeTestWarnings?: boolean;
  /**
   * #1304 — filtro por timestamp do início da run. Quando setado, descarta
   * entries de `data/run-log.jsonl` cujo `timestamp < since` antes de virar
   * signals. Cobre o caso de edition ID reutilizada (ex: `/diaria-test`
   * re-executado, ou backup/restore) onde signals stale poluem o auto-reporter.
   *
   * Quando não setado, `collectSignals` tenta auto-detectar via
   * `_internal/stage-status.json > run_started_at`. Sem filtro disponível,
   * mantém comportamento histórico (todos os signals com edition match).
   */
  since?: string;
}

/**
 * #1304 — filtra linhas do run-log mantendo só entries com timestamp >= since.
 * Entries malformadas ou sem timestamp passam (conservador: na dúvida, manter).
 *
 * Quando `since` não é setado ou é inválido, retorna `lines` sem mexer —
 * mantém comportamento histórico (entries vazias/malformadas são tratadas
 * pelos downstream signal functions com try/catch próprio). Filtragem só
 * acontece quando há um cutoff timestamp válido pra aplicar.
 */
export function filterLinesSince(lines: string[], since: string | undefined): string[] {
  if (!since) return lines;
  const sinceMs = new Date(since).getTime();
  if (!Number.isFinite(sinceMs)) return lines;
  return lines.filter((line) => {
    if (!line.trim()) return false;
    try {
      const parsed = JSON.parse(line) as { timestamp?: string };
      if (typeof parsed.timestamp !== "string") return true;
      const ms = new Date(parsed.timestamp).getTime();
      if (!Number.isFinite(ms)) return true;
      return ms >= sinceMs;
    } catch {
      return false; // malformed line — drop
    }
  });
}

/**
 * #1304 — lê `_internal/stage-status.json` e extrai `run_started_at` se
 * existir. Usado pra auto-detect quando `--since` não é passado explicitamente.
 */
export function readRunStartedAt(editionDir: string): string | undefined {
  const statusPath = resolve(editionDir, "_internal/stage-status.json");
  if (!existsSync(statusPath)) return undefined;
  try {
    const doc = JSON.parse(readFileSync(statusPath, "utf8")) as {
      run_started_at?: string;
    };
    return typeof doc.run_started_at === "string" ? doc.run_started_at : undefined;
  } catch {
    return undefined;
  }
}

export function collectSignals(opts: CollectOptions): IssuesDraft {
  const { rootDir, editionDir } = opts;
  const edition = opts.edition ?? inferEdition(editionDir);
  const now = opts.now ?? new Date();

  const signals: Signal[] = [];

  // Signal 1: source-health
  const healthPath = resolve(rootDir, "data/source-health.json");
  if (existsSync(healthPath)) {
    try {
      const health: SourceHealthFile = JSON.parse(
        readFileSync(healthPath, "utf8"),
      );
      const activeSources = loadActiveSourceNames(rootDir);
      signals.push(
        ...signalsFromSourceHealth(
          health,
          opts.minStreak ?? 3,
          SOURCE_DRY_THRESHOLD_ROUNDS,
          activeSources,
          now,
          DISCOVERY_STALE_DAYS,
          loadPrimarySourceNames(rootDir),
          SOURCE_FEED_BROKEN_THRESHOLD_ROUNDS,
          loadFeedSourceNames(rootDir),
        ),
      );
    } catch {
      // ignore malformed health file
    }
  }

  // Signal 2: publish-newsletter unfixed_issues — só edição da Beehiiv
  // (`05-published.json`); o Kit não tem equivalente (#16146).
  // resolveReadPath prefere _internal/ (#158) com fallback pra raiz (compat).
  const publishedPath = resolveReadPath(editionDir, "05-published.json");
  let legacyPublished: PublishedJson | null = null;
  if (existsSync(publishedPath)) {
    try {
      legacyPublished = JSON.parse(readFileSync(publishedPath, "utf8")) as PublishedJson;
      signals.push(...signalsFromPublished(legacyPublished));
    } catch {
      // ignore malformed legacy (Beehiiv) published file
    }
  }
  // Signal 2b (#3839): test email não confirmado, não-bloqueante. #16146: o
  // estado do Kit (`05-review-kit.json`) tem precedência; `05-published.json`
  // só para edição antiga, sem review do Kit.
  const kitReview = loadKitReview(editionDir, { logTag: "collect-edition-signals" });
  if (kitReview) {
    const kitPublished = loadKitPublished(editionDir, { logTag: "collect-edition-signals" });
    const draftUrl = kitPublished?.draft_url;
    signals.push(
      ...signalsFromTestEmailReview(
        kitReview.unreadable
          ? { review_status: KIT_STATE_UNREADABLE, draft_url: draftUrl }
          : {
              review_status: kitReview.review_status,
              review_reason: kitReview.review_reason,
              review_attempts: kitReview.review_attempts,
              review_final_issues: kitReview.review_final_issues,
              draft_url: draftUrl,
            },
        "kit",
      ),
    );
  } else if (legacyPublished) {
    signals.push(...signalsFromTestEmailReview(legacyPublished));
  }

  // Signal 3 + 4 + 5a: run-log chrome_disconnects + mcp_unavailable + clarice_skip
  // Signal 5 (opt-in #519): test_warning genérico
  const runLogPath = resolve(rootDir, "data/run-log.jsonl");
  if (runLogExists(runLogPath)) {
    try {
      const rawLines = readRunLogLines(runLogPath);
      // #1304 — filter por run_started_at: descarta signals stale de runs
      // anteriores quando edition ID é reutilizada.
      const since = opts.since ?? readRunStartedAt(editionDir);
      const lines = filterLinesSince(rawLines, since);
      signals.push(
        ...signalsFromRunLog(lines, edition, opts.chromeThreshold ?? 3),
      );
      signals.push(...signalsFromMcpUnavailable(lines, edition));
      // Signal 5a (#2320): conta clarice_skip para observabilidade de frequência.
      signals.push(...signalsFromClariceSkips(lines, edition));
      // Signal 5b (#3277): guard anti-placeholder não-fatal — roda incondicional
      // (não gated por --include-test-warnings) pra garantir que a "revisão
      // humana recomendada" do guard não-fatal tenha um caminho automático até
      // o auto-reporter, já que Stage 6 roda este script sem a flag.
      signals.push(...signalsFromPlaceholderGuardWarnings(lines, edition));
      // Signal 5c (#12194): R2 de imagens inerte — incondicional, mesmo racional do 5b.
      signals.push(...signalsFromPublicImagesR2Inert(lines, edition));
      // Signal 5d (#13982): Schedule do Kit recusado por rede — incondicional, mesmo racional do 5b.
      signals.push(...signalsFromKitScheduleNetwork(lines, edition));
      // Signal 6b (#1210 reopen): runtime_fix_lite — mesmo racional do 5b
      // acima, incondicional por design (o caminho leve só cumpre a promessa
      // de "sempre vira signal" se não depender de --include-test-warnings).
      signals.push(...signalsFromRuntimeFixLite(lines, edition));
      if (opts.includeTestWarnings) {
        signals.push(...signalsFromTestWarnings(lines, edition));
      }
    } catch {
      // ignore
    }
  }

  // Signal 6 (#1210): runtime-fixes.jsonl — orchestrator in-flight fixes
  const runtimeFixesPath = resolve(editionDir, "_internal/runtime-fixes.jsonl");
  if (existsSync(runtimeFixesPath)) {
    try {
      const content = readFileSync(runtimeFixesPath, "utf8");
      signals.push(...signalsFromRuntimeFixes(content));
    } catch {
      // ignore
    }
  }

  // Signal 8 (#9374): handoff da 1ª sessão (Etapas 1–4). Fail-soft: o
  // próprio `readHandoff` devolve "corrupt" em vez de lançar.
  signals.push(...signalsFromSessionHandoff(readHandoff(editionDir)));

  // Signal 8b (#12257): newsletter publicada sem a revisão da Clarice.
  signals.push(...signalsFromClaricePendingAtPublish(editionDir));

  // Signal 9 (#9648): texto-fonte do writer-destaque ausente/truncado.
  // Fail-soft: `readWriterInputsRecord` devolve "corrupt" em vez de lançar.
  {
    const writerInputs = readWriterInputsRecord(editionDir);
    signals.push(
      ...signalsFromWriterInputs(writerInputs, {
        edition,
        sourcesManifestPresent: existsSync(resolve(editionDir, "_internal/fact-check-sources/manifest.json")),
        stage2DraftsPresent: existsSync(resolve(editionDir, "_internal/02-d1-draft.md")),
        snapshotIssues: writerInputs.kind === "ok" ? checkWriterInputSnapshots(editionDir, writerInputs.record) : [],
      }),
    );
  }

  // Signal 7 (#4966): recurring_editor_request — cross-edição, últimas 7
  // (atual + 6 anteriores). Fail-soft: erro de IO/parse nunca derruba o
  // resto da coleta.
  try {
    const editionsRoot = resolve(rootDir, "data/editions");
    const editionDirsByAammdd = enumerateEditionDirs(editionsRoot);
    // #11291/#11337: janela de detecção (7 edições) + base = média móvel das
    // 30 edições mais recentes com pedidos, janela incluída.
    const scannedEditions = selectRecentEditions(
      editionDirsByAammdd,
      edition,
      editionDir,
      RECURRING_REQUEST_BASELINE_SCAN,
    );
    // #10135: rótulos do classificador ATUAL, não os gravados no dia.
    const allEntries = reclassifyEditorRequests(
      readEditorRequestsForEditions(scannedEditions),
      scannedEditions,
      rederiveStage2FileRequests,
    );
    const entriesByEdition: Record<string, EditorRequestEntry[]> = {};
    for (const { edition: ed } of scannedEditions.slice(0, 7)) {
      if (allEntries[ed]) entriesByEdition[ed] = allEntries[ed];
    }
    const baseline = computeRequestTypeBaseline(selectBaselineEntries(allEntries));
    signals.push(
      ...signalsFromRecurringEditorRequests(entriesByEdition, RECURRING_REQUEST_MIN_EDITIONS, baseline),
    );
  } catch {
    // ignore
  }

  return {
    edition,
    collected_at: now.toISOString(),
    signals,
  };
}

function inferEdition(editionDir: string): string | null {
  const name = editionDir.replace(/[/\\]+$/, "").split(/[/\\]/).pop();
  if (name && /^\d{6}$/.test(name)) return name;
  return null;
}

export function writeDraft(draft: IssuesDraft, editionDir: string): string {
  const outPath = resolve(editionDir, "_internal/issues-draft.json");
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(draft, null, 2) + "\n", "utf8");
  return outPath;
}

function main(): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { flags, values } = parseArgs(process.argv.slice(2));
  const editionDirArg = values["edition-dir"];
  if (!editionDirArg) {
    console.error(
      "Uso: collect-edition-signals.ts --edition-dir <path> [--include-test-warnings]",
    );
    process.exit(1);
  }
  const editionDir = resolve(ROOT, editionDirArg);
  const includeTestWarnings = flags.has("include-test-warnings");
  // #1304 — `--since ISO` força filter por timestamp; sem flag, auto-detect
  // via `_internal/stage-status.json > run_started_at`.
  const since = values["since"];
  const draft = collectSignals({
    rootDir: ROOT,
    editionDir,
    includeTestWarnings,
    since,
  });
  const outPath = writeDraft(draft, editionDir);
  console.log(
    JSON.stringify(
      {
        out_path: outPath,
        edition: draft.edition,
        signals_count: draft.signals.length,
        include_test_warnings: includeTestWarnings,
        by_kind: {
          source_streak: draft.signals.filter((s) => s.kind === "source_streak").length,
          source_dry: draft.signals.filter((s) => s.kind === "source_dry").length,
          source_feed_broken: draft.signals.filter((s) => s.kind === "source_feed_broken").length,
          unfixed_issue: draft.signals.filter((s) => s.kind === "unfixed_issue").length,
          chrome_disconnects: draft.signals.filter((s) => s.kind === "chrome_disconnects").length,
          mcp_unavailable: draft.signals.filter((s) => s.kind === "mcp_unavailable").length,
          clarice_skip: draft.signals.filter((s) => s.kind === "clarice_skip").length,
          // #3277 code-review (PR #3310): faltava aqui — Signal 5b existia em
          // signals[] (issues-draft.json correto) mas o resumo de diagnóstico
          // do CLI omitia a contagem, parecendo (a quem lê só o stdout) que o
          // signal não estava sendo coletado.
          placeholder_guard_warning: draft.signals.filter((s) => s.kind === "placeholder_guard_warning").length,
          public_images_r2_inert: draft.signals.filter((s) => s.kind === "public_images_r2_inert").length,
          test_warning: draft.signals.filter((s) => s.kind === "test_warning").length,
          runtime_fix: draft.signals.filter((s) => s.kind === "runtime_fix").length,
          runtime_fix_lite: draft.signals.filter((s) => s.kind === "runtime_fix_lite").length,
          test_email_unconfirmed: draft.signals.filter((s) => s.kind === "test_email_unconfirmed").length,
          recurring_editor_request: draft.signals.filter((s) => s.kind === "recurring_editor_request").length,
        },
      },
      null,
      2,
    ),
  );
}

if (isMainModule(import.meta.url)) {
  runMain(async () => main());
}
