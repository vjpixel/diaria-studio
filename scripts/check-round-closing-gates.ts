#!/usr/bin/env npx tsx
/**
 * check-round-closing-gates.ts (#16653)
 *
 * Roda os gates de fim de rodada (Fase 2 de `/diaria-overnight` e
 * `/diaria-develop`) e lista o que falta. Não reimplementa nenhum: cada gate é
 * o script de sempre, chamado como processo.
 *
 * Uso (do checkout principal, como os próprios gates):
 *   npx tsx scripts/check-round-closing-gates.ts --plan <plan.json> --kind overnight|develop [--json]
 *
 * Status por gate: `ok`, `falta`, `aviso` (achado que não reprova) ou
 * `não verificado` (não rodou, ou rodou só em parte).
 *
 * Exit: 0 = nenhum `falta`; 1 = ao menos um `falta`; 2 = plano ausente ou
 * ilegível, ou uso errado.
 *
 * `não verificado` NÃO muda o exit code (falha de rede não trava o
 * encerramento, como nos gates avulsos), mas aparece no resumo, que então não
 * diz "ok": quem lê só o exit code não sabe o que ficou sem checar.
 *
 * Os gates rodam em série: alguns gravam no plano.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { readPlanJson } from "./lib/plan-safe-backup.ts";

export type RoundKind = "overnight" | "develop";
export type GateStatus = "ok" | "falta" | "aviso" | "não verificado";

export interface GateDef {
  id: string;
  /** Arquivo em `scripts/`. */
  script: string;
  kinds: readonly RoundKind[];
  /** Argumentos além do script. */
  args: (plan: string, kind: RoundKind) => string[];
  timeoutMs: number;
  /** Só audita: achado vira `aviso`, nunca `falta`. */
  auditOnly?: boolean;
  /** Linha que, num exit 0, transforma o `ok` em `aviso`. */
  warning?: RegExp;
  /** Linhas com os itens pendentes; o grupo 1 (ou a linha) é varrido atrás de refs. */
  itemLines: readonly RegExp[];
  /** Itens que só contam no `aviso`, procurados só no stderr. */
  warningItemLines?: readonly RegExp[];
  /** O que fazer no `falta` (ou no `aviso`, no gate que só audita). */
  action: string;
}

const planArgs = (plan: string) => ["--plan", plan];
const BOTH: readonly RoundKind[] = ["overnight", "develop"];
const MIN = 60_000;

/** A ordem é a da Fase 2 das skills. */
export const GATES: readonly GateDef[] = [
  {
    id: "re-triagem",
    script: "check-state-changed-pending.ts",
    kinds: BOTH,
    args: (plan, kind) => ["--plan", plan, "--kind", kind],
    timeoutMs: 3 * MIN,
    itemLines: [
      /^pendências de re-triagem: (.*?) — /,
      /^re-varredura de convergência: issue\(s\) nova\(s\).*?: (.*?) — /,
      /^re-classificação .*?: issue\(s\).*?: (.*?) — /,
    ],
    action: "Voltar à Fase 1 e reavaliar o dispatch de cada issue listada.",
  },
  {
    id: "cobertura-de-comentário",
    script: "check-overnight-comment-coverage.ts",
    kinds: BOTH,
    args: planArgs,
    timeoutMs: 5 * MIN,
    itemLines: [/^cobertura de (?:comentário|label)[^:]*: (.*?) — /],
    action: "Comentar (ou aplicar a label que falta) em cada issue listada.",
  },
  {
    id: "estado-terminal-de-pr",
    script: "check-pr-terminal-state.ts",
    kinds: BOTH,
    args: planArgs,
    timeoutMs: 3 * MIN,
    warning: /aviso \(não reprova|aviso \(#10618\)/,
    itemLines: [/^ {2}((?:\S+ )?PR #\d+ — issue\(s\) .*)$/],
    warningItemLines: [/^ {2}((?:\S+ )?PR #\d+) — branch/],
    action:
      "Conferir cada PR (gh pr view) e mergear, fechar ou corrigir o status no plano; PR retida leva a label retido-para-editor.",
  },
  {
    id: "motivo-de-pulada",
    script: "validate-develop-plan-motivo.ts",
    kinds: ["develop"],
    args: planArgs,
    timeoutMs: MIN,
    itemLines: [/^ {2}((?:\S+\/\S+)?#\d+)/],
    action: "Reclassificar cada issue com motivo válido e a evidência exigida.",
  },
  {
    id: "cobertura-do-target-set",
    script: "check-develop-target-set-coverage.ts",
    kinds: ["develop"],
    args: planArgs,
    timeoutMs: MIN,
    itemLines: [/sem entrada em issues\[\]: (.*)$/],
    action: "Adicionar cada issue a issues[] com status nao-tentada (e soltar a claim, se houver).",
  },
  {
    id: "cobertura-do-exec-track",
    script: "check-develop-exec-track-coverage.ts",
    kinds: ["develop"],
    args: planArgs,
    timeoutMs: MIN,
    itemLines: [/(?:pra elas\)|enum de tracks): (.*)$/],
    action: "Gravar em issues[].exec_track_painel o valor de classifyExecTrack.",
  },
  {
    id: "drift-de-label-de-decisão",
    script: "check-decision-label-drift-gate.ts",
    kinds: BOTH,
    args: planArgs,
    timeoutMs: 5 * MIN,
    warning: /SUPRIMIDO/,
    itemLines: [/^((?:\S+\/\S+)?#\d+)\t/],
    action: "Aplicar as labels estruturais reportadas (item 25 das regras do coordenador).",
  },
  {
    id: "vocabulário-de-motivo",
    script: "check-overnight-plan-motivo.ts",
    kinds: ["overnight"],
    args: planArgs,
    timeoutMs: MIN,
    itemLines: [/^ {2}(\S+) — motivo/],
    action: "Reclassificar cada issue num motivo do vocabulário fechado.",
  },
  {
    id: "formato-do-briefing",
    script: "check-overnight-plan-briefing.ts",
    kinds: ["overnight"],
    args: planArgs,
    timeoutMs: MIN,
    warning: /^ok \(com aviso\)/,
    itemLines: [],
    action: "Corrigir o campo briefing do plano (reason e asked).",
  },
  {
    id: "prosa-de-dependência",
    script: "check-dependency-prose-lint.ts",
    kinds: BOTH,
    args: () => ["--repos", "all"],
    timeoutMs: 3 * MIN,
    auditOnly: true,
    warning: /citam prosa de dependência/,
    itemLines: [/^((?:\S+\/\S+)?#\d+)\t/],
    action: "Registrar os achados no relatório (auditoria, não bloqueia).",
  },
  {
    id: "bloqueio-surfaceado-ao-vivo",
    script: "check-surfaced-live.ts",
    kinds: ["develop"],
    args: planArgs,
    timeoutMs: MIN,
    warning: /ok com ressalva/,
    itemLines: [/^ {2}\[(?:FALHA|warning)\] (#\d+)/],
    action:
      "Surfacear o bloqueio ao editor e gravar surfaced_live em cada entrada; as false vão para o handoff do relatório.",
  },
  {
    id: "saída-do-track-develop",
    script: "check-develop-label-cleared.ts",
    kinds: ["develop"],
    args: planArgs,
    // 1 `gh issue view` (20 s) por issue terminada.
    timeoutMs: 15 * MIN,
    itemLines: [/^ {2}(\S+) \(status:/],
    action: "Re-rotear com route-issue ou gravar develop_track_justificado no plano.",
  },
  {
    id: "bloqueio-caducado",
    script: "check-block-staleness.ts",
    kinds: BOTH,
    args: planArgs,
    timeoutMs: 10 * MIN,
    itemLines: [/^ {2}((?:\S+\/\S+)?#\d+) (?:\(motivo|— claimed)/],
    action: "Reavaliar o dispatch de cada issue; claim envelhecida vira pendência com --add-pending.",
  },
];

export function gatesFor(kind: RoundKind): GateDef[] {
  return GATES.filter((g) => g.kinds.includes(kind));
}

/**
 * Os gates saem 0 quando o `gh` falha (fail-soft, #738); estas frases são o
 * único sinal. Gate novo ou mensagem nova de degradação precisa entrar aqui.
 */
const NOT_CHECKED =
  /pulando|PARCIAL|NÃO (?:execut|avaliad|verific|consultad|varrid)|FORA d(?:esta|este)|FORA da checagem|não rodou|indisponível|ilegível — sem|não foi possível confirmar|falha ao buscar|pôde ser consultada|não consultada|NÃO é um veredito/;

/** Stack trace do Node: exit 1 de exceção não capturada não é veredito do gate. */
const CRASH = /^\s+at .+:\d+:\d+\)?$|^Node\.js v\d+/m;

const REF = /(?:[\w.-]+\/[\w.-]+ )?PR #\d+|(?:[\w.-]+\/[\w.-]+)?#\d+/g;

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Falha do próprio processo (spawn, timeout, buffer). */
  error?: string;
}

export type Executor = (scriptPath: string, args: string[], timeoutMs: number) => ExecResult;

export interface GateResult {
  id: string;
  script: string;
  status: GateStatus;
  items: string[];
  /** `falta`/`aviso`: ação. `não verificado`: o motivo. */
  message: string;
  exit: number | null;
  /** `falta` ou `aviso` em que parte também não foi checada. */
  partial?: boolean;
}

function lines(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => l.trim().length > 0);
}

export function extractItems(patterns: readonly RegExp[], output: string): string[] {
  const found = new Set<string>();
  for (const line of lines(output)) {
    for (const re of patterns) {
      const m = re.exec(line);
      if (!m) continue;
      for (const ref of (m[1] ?? line).match(REF) ?? []) found.add(ref);
    }
  }
  return [...found];
}

export function classifyGate(gate: GateDef, r: ExecResult): GateResult {
  const out = `${r.stdout}\n${r.stderr}`;
  const base = { id: gate.id, script: gate.script, exit: r.status };
  const unchecked = (message: string): GateResult => ({ ...base, status: "não verificado", items: [], message });

  if (r.error) return unchecked(r.error);
  if (r.status === null) return unchecked("o processo terminou sem exit code (sinal)");
  if (r.status !== 0 && CRASH.test(r.stderr)) return unchecked(`o script quebrou (exit ${r.status})`);
  const all = lines(out);
  const firstLine = all[0]?.slice(0, 200) ?? "sem saída";
  if (r.status !== 0 && (r.status !== 1 || gate.auditOnly || all.length === 0)) {
    return unchecked(`exit inesperado ${r.status}: ${firstLine}`);
  }

  // Linha indentada ou tabular é dado (pode citar texto de issue), não veredito.
  const verdictLines = all.filter((l) => !/^\s/.test(l) && !l.includes("\t"));
  const gap = verdictLines.find((l) => NOT_CHECKED.test(l));
  const items = extractItems(gate.itemLines, out);
  const partial = gap ? { partial: true } : {};

  if (r.status === 1) return { ...base, status: "falta", items, message: gate.action, ...partial };
  const warned = gate.warning !== undefined && all.some((l) => gate.warning!.test(l));
  if (warned && (gate.auditOnly || !gap)) {
    const extra = extractItems(gate.warningItemLines ?? [], r.stderr);
    return { ...base, status: "aviso", items: [...new Set([...items, ...extra])], message: gate.action, ...partial };
  }
  if (gap) return { ...unchecked(gap.slice(0, 200)), items };
  return { ...base, status: "ok", items: [], message: "" };
}

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));

export function gateScriptPath(gate: GateDef): string {
  return join(SCRIPTS_DIR, gate.script);
}

/** `node --import tsx` e não `npx tsx`: o timeout precisa matar o próprio gate, não um intermediário. */
export const spawnExecutor: Executor = (scriptPath, args, timeoutMs) => {
  const r = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), scriptPath, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
  });
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    ...(r.error
      ? { error: code === "ETIMEDOUT" ? `timeout de ${timeoutMs / 1000} s` : `falha ao executar: ${r.error.message}` }
      : {}),
  };
};

export interface Report {
  kind: RoundKind;
  plan: string;
  gates: GateResult[];
  counts: Record<GateStatus, number>;
  /** `false` quando algum gate, ou parte dele, ficou sem checar. */
  complete: boolean;
  exitCode: 0 | 1;
}

export function runGates(plan: string, kind: RoundKind, exec: Executor = spawnExecutor): Report {
  const gates = gatesFor(kind).map((gate) => {
    let result: ExecResult;
    try {
      result = exec(gateScriptPath(gate), gate.args(plan, kind), gate.timeoutMs);
    } catch (e) {
      result = { status: null, stdout: "", stderr: "", error: `falha ao executar: ${(e as Error).message}` };
    }
    return classifyGate(gate, result);
  });
  const counts: Record<GateStatus, number> = { ok: 0, falta: 0, aviso: 0, "não verificado": 0 };
  for (const g of gates) counts[g.status]++;
  return {
    kind,
    plan,
    gates,
    counts,
    complete: counts["não verificado"] === 0 && !gates.some((g) => g.partial),
    exitCode: counts.falta > 0 ? 1 : 0,
  };
}

export function formatReport(report: Report): string {
  const out = report.gates.map((g) => {
    const parts = [
      g.status.padEnd(14),
      g.id,
      ...(g.items.length > 0 ? [`[${g.items.join(", ")}]`] : []),
      ...(g.message ? [`— ${g.message}`] : []),
      ...(g.partial ? ["(parte não verificada: rode o script avulso)"] : []),
    ];
    return parts.join(" ");
  });
  const c = report.counts;
  out.push(
    `resumo: ${c.ok} ok, ${c.falta} falta, ${c.aviso} aviso, ${c["não verificado"]} não verificado (${report.gates.length} gates, ${report.kind})`,
  );
  if (!report.complete) {
    const gaps = report.gates.filter((g) => g.status === "não verificado" || g.partial);
    out.push(
      `ATENÇÃO: cobertura incompleta em ${gaps.map((g) => g.script).join(", ")} — o exit code não cobre o que não foi verificado.`,
    );
  }
  return out.join("\n");
}

export function main(
  argv: string[],
  exec: Executor = spawnExecutor,
  log: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
): number {
  const { values, flags } = parseArgs(argv);
  const { plan, kind } = values;
  if (!plan || (kind !== "overnight" && kind !== "develop")) {
    err("[check-round-closing-gates] uso: --plan <plan.json> --kind overnight|develop [--json]");
    return 2;
  }
  const read = readPlanJson(plan, { warn: err });
  if (read.status !== "ok") {
    err(`[check-round-closing-gates] ${read.message}`);
    return 2;
  }
  const report = runGates(plan, kind, exec);
  log(flags.has("json") || values.json !== undefined ? JSON.stringify(report, null, 2) : formatReport(report));
  return report.exitCode;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
