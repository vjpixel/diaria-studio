#!/usr/bin/env tsx
/**
 * destaque-change-reason.ts (#17684)
 *
 * Motivo da troca/reordenação de destaque no gate 4. A detecção compara a saída
 * da pipeline com o `02-reviewed.md` atual (a mesma de `edition-manual-edits.ts`),
 * então pega troca feita por script, à mão ou no Studio. Grava em
 * `_internal/destaque-change-reasons.json`, com o destaque que saiu e o que entrou.
 *
 * `--question` imprime a pergunta só das mudanças ainda sem registro (vazio =
 * nada a perguntar). `--record` grava; mudança sem resposta vira `nao_lido` e
 * não é perguntada de novo (uma resposta posterior ainda substitui).
 *
 * Uso: destaque-change-reason.ts --edition-dir DIR (--question | --record
 *   [--answers repetido | --answers "1=fraca,2=outro"] [--text-file F])
 * `--answers` sem índice vale para todas as pendentes. Exit 2: uso.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { matchEditionDestaques, type EditionManualEdits } from "./edition-manual-edits.ts";
import { applyCliAction, isMainModule, parseArgs, type CliSpec } from "./lib/cli-args.ts";
import { destaqueUrlKey, type DestaqueEntry } from "./lib/manual-edit-diff.ts";
import { writeFilesVerified } from "./lib/write-files-verified.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

export const REASONS = {
  repetido: "já cobrimos ou está repetido",
  fraca: "pauta fraca ou caso individual",
  "mais-importante": "a outra notícia é mais importante",
  equilibrio: "equilíbrio da edição: tema, Brasil, tom",
  outro: "texto livre",
} as const;

export type ReasonCode = keyof typeof REASONS | "nao_lido";

export interface ChangedItem {
  url: string;
  title: string;
  position: number;
  score: number | null;
  /** Rank do scorer em `01-categorized.json`, quando o item era destaque lá. */
  rank: number | null;
}

export interface DestaqueChange {
  kind: "swap" | "cut" | "promote" | "reorder";
  out?: ChangedItem;
  in?: ChangedItem;
}

export interface ReasonRecord extends DestaqueChange {
  reason: ReasonCode;
  reason_text?: string;
  recorded_at: string;
}

const reasonsPath = (editionDir: string): string => join(editionDir, "_internal", "destaque-change-reasons.json");

export function readReasonRecords(editionDir: string): ReasonRecord[] {
  const path = reasonsPath(editionDir);
  if (!existsSync(path)) return [];
  try {
    const records = (JSON.parse(readFileSync(path, "utf8")) as { changes?: unknown }).changes;
    return Array.isArray(records) ? (records as ReasonRecord[]) : [];
  } catch (e) {
    console.error(`AVISO: ${path} ilegível (${(e as Error).message}); tratado como vazio.`);
    return [];
  }
}

/** url → score/rank do scorer. Arquivo ausente ou ilegível → vazio. */
function scorerIndex(editionDir: string): Map<string, { score: number | null; rank: number | null }> {
  const out = new Map<string, { score: number | null; rank: number | null }>();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(readFileSync(join(editionDir, "_internal", "01-categorized.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return out;
  }
  const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
  for (const key of ["highlights", "runners_up", "lancamento", "radar", "use_melhor", "video"]) {
    for (const it of (Array.isArray(data[key]) ? data[key] : []) as Array<Record<string, any>>) {
      const url = it?.url ?? it?.article?.url;
      if (typeof url !== "string" || url === "") continue;
      const k = destaqueUrlKey(url);
      const prev = out.get(k);
      out.set(k, {
        score: prev?.score ?? num(it.score) ?? num(it.article?.score),
        rank: prev?.rank ?? (key === "highlights" ? num(it.rank) : null),
      });
    }
  }
  return out;
}

/** Mudanças de destaque de agora; `null` = sem como comparar. */
export function detectDestaqueChanges(editionDir: string): DestaqueChange[] | null {
  const match = matchEditionDestaques(editionDir);
  if (match === null) return null;
  const scorer = scorerIndex(editionDir);
  const item = (d: DestaqueEntry, position = d.position): ChangedItem => ({
    url: d.url,
    title: d.title,
    position,
    ...(scorer.get(destaqueUrlKey(d.url)) ?? { score: null, rank: null }),
  });
  return [
    ...match.swaps.map((s): DestaqueChange => ({ kind: "swap", out: item(s.out), in: item(s.in) })),
    ...match.cuts.map((d): DestaqueChange => ({ kind: "cut", out: item(d) })),
    ...match.promotes.map((d): DestaqueChange => ({ kind: "promote", in: item(d) })),
    ...match.reorders.map((r): DestaqueChange => ({ kind: "reorder", out: item(r.entry, r.from), in: item(r.entry, r.to) })),
  ];
}

const changeKey = (c: DestaqueChange): string =>
  [c.kind, c.out && destaqueUrlKey(c.out.url), c.in && destaqueUrlKey(c.in.url), c.kind === "reorder" && `${c.out?.position}>${c.in?.position}`].join("|");

function describeChange(c: DestaqueChange): string {
  if (c.kind === "swap") return `D${c.in!.position} trocado: "${c.out!.title}" → "${c.in!.title}"`;
  if (c.kind === "cut") return `D${c.out!.position} removido: "${c.out!.title}"`;
  if (c.kind === "promote") return `D${c.in!.position} acrescentado: "${c.in!.title}"`;
  return `reordenado: "${c.in!.title}" D${c.out!.position} → D${c.in!.position}`;
}

export function reasonQuestion(editionDir: string): string {
  const recorded = new Set(readReasonRecords(editionDir).map(changeKey));
  const pending = (detectDestaqueChanges(editionDir) ?? [])
    .map((c, i) => ({ c, n: i + 1 }))
    .filter(({ c }) => !recorded.has(changeKey(c)));
  if (pending.length === 0) return "";
  return [
    "❓ Por que mudaram os destaques? (uma resposta vale para todos; sem resposta, fica \"não lido\")",
    ...pending.map(({ c, n }) => `${n}. ${describeChange(c)}`),
    `Respostas: ${Object.entries(REASONS).map(([k, v]) => `${k} (${v})`).join(" · ")}`,
  ].join("\n");
}

/** `"fraca"` (todas) ou `"1=fraca,2=outro"`. Lança em código ou índice inválido. */
export function parseReasonAnswers(raw: string | undefined, total: number): (n: number) => ReasonCode | undefined {
  if (raw === undefined || raw.trim() === "") return () => undefined;
  const code = (v: string): ReasonCode => {
    if (!Object.hasOwn(REASONS, v)) throw new Error(`motivo "${v}" inválido; válidos: ${Object.keys(REASONS).join(", ")}`);
    return v as ReasonCode;
  };
  if (!raw.includes("=")) {
    const all = code(raw.trim());
    return () => all;
  }
  const byIndex = new Map<number, ReasonCode>();
  for (const part of raw.split(",")) {
    const [n, v] = part.split("=").map((s) => s.trim());
    const index = Number(n);
    if (!Number.isInteger(index) || index < 1 || index > total) throw new Error(`índice "${n}" fora de 1..${total}`);
    byIndex.set(index, code(v ?? ""));
  }
  return (n) => byIndex.get(n);
}

/**
 * Grava o estado atual das mudanças. Resposta nova vence; sem resposta, mantém o
 * registro anterior da mesma mudança ou grava `nao_lido`. Mudança desfeita sai.
 */
export function recordReasons(
  editionDir: string,
  opts: { answers?: string; text?: string; now?: Date } = {},
): ReasonRecord[] | null {
  const changes = detectDestaqueChanges(editionDir);
  if (changes === null) return null;
  const answerOf = parseReasonAnswers(opts.answers, changes.length);
  const previous = new Map(readReasonRecords(editionDir).map((r) => [changeKey(r), r]));
  const now = (opts.now ?? new Date()).toISOString();
  const text = opts.text?.trim();
  const records = changes.map((c, i): ReasonRecord => {
    const old = previous.get(changeKey(c));
    const answer = answerOf(i + 1);
    // `--answers` sem índice só preenche o que estava pendente ou não lido.
    const keep = old && (answer === undefined || (!opts.answers?.includes("=") && old.reason !== "nao_lido"));
    if (keep) return { ...c, reason: old.reason, ...(old.reason_text ? { reason_text: old.reason_text } : {}), recorded_at: old.recorded_at };
    return { ...c, reason: answer ?? "nao_lido", ...(answer && text ? { reason_text: text } : {}), recorded_at: now };
  });
  if (records.length > 0 || existsSync(reasonsPath(editionDir))) {
    writeFilesVerified(
      [{ path: reasonsPath(editionDir), content: JSON.stringify({ version: 1, changes: records }, null, 2) + "\n" }],
      "destaque-change-reason",
    );
  }
  return records;
}

const KIND_OF_CHANGE: Record<string, DestaqueChange["kind"]> = {
  "destaque-swap": "swap",
  "destaque-cut": "cut",
  "destaque-promote": "promote",
  "destaque-reorder": "reorder",
};

/** Anexa o motivo gravado ao texto de cada mudança do gate `destaques` (#17642). */
export function withChangeReasons(e: EditionManualEdits, editionDir: string): EditionManualEdits {
  const records = readReasonRecords(editionDir);
  if (records.length === 0) return e;
  const changes = e.gates.destaques.changes.map((c) => {
    const r = records.find(
      (x) =>
        x.kind === KIND_OF_CHANGE[c.kind] &&
        c.url !== undefined &&
        destaqueUrlKey((x.in ?? x.out)!.url) === destaqueUrlKey(c.url),
    );
    if (!r) return c;
    const label = r.reason === "nao_lido" ? "não lido" : REASONS[r.reason];
    return { ...c, detail: `${c.detail} · motivo: ${label}${r.reason_text ? ` (${r.reason_text})` : ""}` };
  });
  return { ...e, gates: { ...e.gates, destaques: { ...e.gates.destaques, changes } } };
}

const USAGE =
  'Uso: destaque-change-reason.ts --edition-dir DIR (--question | --record [--answers repetido|"1=fraca,2=outro"] [--text-file F])';

export const CLI_SPEC: CliSpec = {
  script: "scripts/destaque-change-reason.ts",
  values: ["edition-dir", "answers", "text-file"],
  booleans: ["question", "record"],
  usage: USAGE,
  errorExit: 2,
};

function main(): void {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  const { values, flags } = parseArgs(argv);
  const dir = values["edition-dir"] ? resolve(values["edition-dir"]) : "";
  if (!dir || !existsSync(dir) || flags.has("question") === flags.has("record")) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (flags.has("question")) {
    if (detectDestaqueChanges(dir) === null) console.error("AVISO: sem saída da pipeline para comparar os destaques.");
    const q = reasonQuestion(dir);
    if (q) console.log(q);
    return;
  }
  try {
    const textFile = values["text-file"];
    const records = recordReasons(dir, {
      answers: values.answers,
      text: textFile ? readFileSync(textFile, "utf8") : undefined,
    });
    console.log(JSON.stringify({ recorded: records }, null, 2));
  } catch (e) {
    console.error(`Erro: ${(e as Error).message}`);
    process.exitCode = 2;
  }
}

if (isMainModule(import.meta.url)) main();
