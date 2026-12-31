#!/usr/bin/env npx tsx
/**
 * effective-model-probe.ts (#9527)
 *
 * O pin `model`/`effort` do frontmatter de /diaria-overnight só vale no 1º turno:
 * o primeiro `<task-notification>` / `[Subagent hand-back]` abre um turno novo e a
 * sessão volta ao par DELA. Esta lib lê o par EFETIVO no transcript (campos
 * `message.model` + `perTurnEffort` por entrada `assistant`) pra Fase 0 comparar
 * com o esperado (`claude-sonnet-5-6`/`medium` desde a #9530, na versão 5.6 desde a #16181; era
 * `claude-opus-5-5`/`low`, #8941) e pro relatório contar o par efetivo em vez do configurado.
 *
 * CLI: `--transcript <path> | --session-id <id> | --newest` `[--expect-model M] [--expect-effort E] [--since-line N] [--allow-invocation-turn] [--midround]`
 * Sonda com `--session-id` grava o veredito da sessão, que
 * `overnight-session-marker.ts --phase autonomous` exige (#16787). `--midround`
 * (refeita durante a rodada): divergência vai ao run-log como aviso e sai 0.
 * `--session-id` é injetado por `.claude/hooks/inject-session-id.mjs` (não existe env
 * `CLAUDE_SESSION_ID`). `--newest` (o .jsonl mais recente do projeto) é opt-in: no `300`
 * outras sessões escrevem no mesmo diretório, então nunca é o caminho padrão.
 * Imprime JSON; exit 0 = par efetivo bate, 2 = diverge, 1 = erro/sem entrada assistant,
 * 3 = inconclusivo: o transcript só tem o turno da invocação da skill (#16177).
 *
 * #16177 — no turno da invocação (`<command-name>/diaria-overnight`) o pin do frontmatter
 * mascara o par da sessão, então "bate" ali não prova nada (rodada 261221c: sonda aprovada
 * no turno 1 em Sonnet, o resto da rodada correu em Opus). Sem nenhuma abertura de turno
 * depois do comando da skill, a sonda recusa com exit 3 (`reason: "invocation-turn-only"`).
 * `--allow-invocation-turn` desliga a recusa para quem NÃO tem turno 2 por construção:
 * o modo `--agendado` do overnight (sessão single-turn, aberta já no par esperado) e a
 * sonda do /diaria-desbloqueia (documenta o limite no próprio resumo).
 * Um turno novo é uma entrada `user` que não seja tool_result puro, `isMeta`,
 * `isCompactSummary` nem sidechain: mensagem do editor ou `<task-notification>`.
 * Transcript sem nenhum comando de skill (fixtures antigas, outro formato) não é recusado.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getIntArg, getStringArg, isMainModule, refuseDryRunEntrypoint } from "./cli-args.ts";
import { logEvent } from "./run-log.ts";
import { recordModelProbe } from "./overnight-model-probe-record.ts";
import { resolveMainCheckoutRoot } from "./main-checkout-root.ts";
refuseDryRunEntrypoint(import.meta.url, "lib/effective-model-probe.ts"); // #17821

/** Par-alvo do coordenador do /diaria-overnight (#9530, decisão do editor 03/10/2026). */
export const EXPECTED_MODEL = "claude-sonnet-5-6";
export const EXPECTED_EFFORT = "medium";

export interface TurnPair {
  model: string;
  effort: string;
}

/** Pares (model, effort) de cada entrada `assistant` do JSONL, em ordem. Linhas inválidas são ignoradas. */
export function parseAssistantPairs(jsonl: string, sinceLine = 0): TurnPair[] {
  const out: TurnPair[] = [];
  jsonl.split("\n").forEach((line, i) => {
    if (i < sinceLine || !line.trim()) return;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    if (o?.type !== "assistant" || typeof o?.message?.model !== "string") return;
    if (o.message.model.startsWith("<")) return; // "<synthetic>"
    out.push({ model: o.message.model, effort: String(o.perTurnEffort ?? o.effort ?? "unknown") });
  });
  return out;
}

/** Contagem por "model/effort". */
export function tallyPairs(pairs: TurnPair[]): Record<string, number> {
  const t: Record<string, number> = {};
  for (const p of pairs) t[`${p.model}/${p.effort}`] = (t[`${p.model}/${p.effort}`] ?? 0) + 1;
  return t;
}

/**
 * Tipo da ÚLTIMA entrada que abre turno: `command` (slash command de skill `/diaria-*`, que
 * ainda está no turno da invocação) ou `message` (texto do editor / `<task-notification>`).
 * Ignora tool_result puro, `isMeta`, `isCompactSummary`, sidechain e linhas inválidas.
 */
export function lastTurnOpener(jsonl: string, sinceLine = 0): "command" | "message" | null {
  let kind: "command" | "message" | null = null;
  jsonl.split("\n").forEach((line, i) => {
    if (i < sinceLine || !line.trim()) return;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    if (o?.type !== "user" || o.isMeta || o.isCompactSummary || o.isSidechain) return;
    const c = o?.message?.content;
    let text: string;
    if (typeof c === "string") text = c;
    else if (Array.isArray(c)) {
      if (c.every((x: any) => x?.type === "tool_result")) return;
      text = c.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join("\n");
    } else return;
    if (text.startsWith("<local-command-")) return;
    const cmd = text.match(/<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/);
    // Comando local (/model, /effort, /clear, /compact) não abre turno de modelo: o par que
    // vale segue sendo o do último abridor. Só comando de skill (`/diaria-*`) é "command".
    if (cmd && !cmd[1].startsWith("diaria-")) return;
    kind = cmd ? "command" : "message";
  });
  return kind;
}

export interface ProbeResult {
  effective: TurnPair | null;
  expected: TurnPair;
  ok: boolean;
  tally: Record<string, number>;
  /** #16177 — a última abertura de turno é o comando da skill: o pin mascara o par da sessão. */
  invocationTurnOnly: boolean;
  reason?: "invocation-turn-only";
}

/** O par efetivo é o da ÚLTIMA entrada assistant (o turno em que a rodada de fato roda). */
export function probe(
  jsonl: string,
  expected: TurnPair = { model: EXPECTED_MODEL, effort: EXPECTED_EFFORT },
  sinceLine = 0,
  opts: { allowInvocationTurn?: boolean } = {},
): ProbeResult {
  const pairs = parseAssistantPairs(jsonl, sinceLine);
  const effective = pairs.length ? pairs[pairs.length - 1] : null;
  const invocationTurnOnly = !!effective && lastTurnOpener(jsonl, sinceLine) === "command";
  const refused = invocationTurnOnly && !opts.allowInvocationTurn;
  return {
    effective,
    expected,
    ok: !refused && !!effective && effective.model === expected.model && effective.effort === expected.effort,
    tally: tallyPairs(pairs),
    invocationTurnOnly,
    ...(refused ? { reason: "invocation-turn-only" as const } : {}),
  };
}

export function findTranscript(sessionId: string, projectsDir = join(homedir(), ".claude", "projects")): string | null {
  if (!existsSync(projectsDir)) return null;
  for (const d of readdirSync(projectsDir)) {
    const p = join(projectsDir, d, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Opt-in (`--newest`): .jsonl mais recente do diretório de projeto do cwd. Pode ser de OUTRA sessão. */
export function newestTranscriptForCwd(cwd = process.cwd(), projectsDir = join(homedir(), ".claude", "projects")): string | null {
  const dir = join(projectsDir, cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));
  files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return files[0] ?? null;
}

/**
 * Resolve o transcript a ler. Sem `--transcript`/`--session-id`/`--newest` → null (nunca adivinha).
 * `--transcript`/`--session-id` sem valor (fim do argv, ou seguidos de outra flag) lançam (#14128):
 * antes, `argv[indexOf(k) + 1]` lia `undefined` ou a flag seguinte como caminho.
 */
export function resolveTranscriptPath(
  argv: string[],
  deps: { findTranscript: (sid: string) => string | null; newest: () => string | null } = {
    findTranscript: (sid) => findTranscript(sid),
    newest: () => newestTranscriptForCwd(),
  },
): string | null {
  const explicit = getStringArg(argv, "transcript", { example: "/caminho/sessao.jsonl" });
  if (explicit) return explicit;
  const sid = getStringArg(argv, "session-id", { example: "<uuid>" });
  if (sid) return deps.findTranscript(sid);
  if (argv.includes("--newest")) return deps.newest();
  return null;
}

/** #16787 — no meio da rodada a divergência é só registrada e avisada: nada para nem pergunta. */
export function reportMidroundDivergence(effective: TurnPair, expected: TurnPair, rootDir = resolveMainCheckoutRoot()): void {
  const message =
    `coordinator_model_divergence: coordenador em ${effective.model}/${effective.effort}, ` +
    `esperado ${expected.model}/${expected.effort}`;
  logEvent({ edition: null, stage: null, agent: "overnight-coordinator", level: "warn", message, details: { effective, expected } }, rootDir);
  console.error(`[effective-model-probe] AVISO — ${message}. A rodada segue.`);
}

/**
 * #16787 — grava o veredito desta sessão. Só a sonda do par
 * do overnight, resolvida por `--session-id`, vale: `--transcript` é a contagem do
 * relatório (arquivos de subagente) e `--expect-*` diferente é sonda de outra skill.
 */
export function recordSessionProbe(argv: string[], r: ProbeResult, rootDir = resolveMainCheckoutRoot()): boolean {
  const sessionId = getStringArg(argv, "session-id");
  if (!sessionId || argv.includes("--transcript") || !r.effective || r.reason) return false;
  if (r.expected.model !== EXPECTED_MODEL || r.expected.effort !== EXPECTED_EFFORT) return false;
  recordModelProbe(rootDir, sessionId, { ok: r.ok, at: new Date().toISOString(), ...r.effective });
  return true;
}

function main(): void {
  const a = process.argv.slice(2);
  let path: string | null;
  let expect: { model: string; effort: string };
  let sinceLine: number;
  try {
    path = resolveTranscriptPath(a);
    expect = {
      model: getStringArg(a, "expect-model", { example: EXPECTED_MODEL }) ?? EXPECTED_MODEL,
      effort: getStringArg(a, "expect-effort", { example: EXPECTED_EFFORT }) ?? EXPECTED_EFFORT,
    };
    sinceLine = getIntArg(a, "since-line") ?? 0;
  } catch (e) {
    console.error(`[effective-model-probe] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  if (!path || !existsSync(path)) {
    console.error(
      "transcript não encontrado (--transcript <path> | --session-id <id>, injetado pelo hook em chamada standalone | --newest, opt-in)",
    );
    process.exit(1);
  }
  const midround = a.includes("--midround");
  const r = probe(readFileSync(path, "utf8"), expect, sinceLine, {
    allowInvocationTurn: midround || a.includes("--allow-invocation-turn"),
  });
  console.log(JSON.stringify(r));
  if (midround && r.effective) {
    if (!r.ok) reportMidroundDivergence(r.effective, r.expected);
    process.exit(0);
  }
  recordSessionProbe(a, r);
  process.exit(!r.effective ? 1 : r.reason ? 3 : r.ok ? 0 : 2);
}

if (isMainModule(import.meta.url)) main();
