#!/usr/bin/env node
/**
 * clarice-quero-optin.ts (#15022) — grava o `priority_optin` (+40) do "quero"
 * da Clarice News ANTES de o §0-replies criar o rascunho de confirmação.
 *
 * Por quê: o rascunho (`context/templates/clarice-quero-reply.md`) diz "a
 * partir de agora, você recebe a newsletter da Clarice com prioridade". Até o
 * #15022 o passo 3b só LEMBRAVA no gate de aplicar a triagem
 * (`clarice-replies-triage.ts --apply`); o editor enviava o rascunho pelo
 * Gmail, fora de qualquer checagem, e 3 confirmações saíram (06-07/12/2026)
 * sem o opt-in gravado. Agora o passo 3b roda este script primeiro e só
 * rascunha as threads que ele devolveu em `recorded`: o rascunho nunca existe
 * sem o opt-in.
 *
 * Seleção determinística: a mesma classificação do `filter-subscriber-replies.ts`
 * (`filterSubscriberReplies(...).clariceReplies`, regras de
 * `lib/clarice-replies-classify.ts`). Só `kind: "quero"` grava; thread pedida
 * que não é "quero" (ou não está na passada) vai para `refused`/`missing` e
 * NÃO ganha opt-in. O e-mail passa por `addPriorityOptins` (resolução Gmail
 * normalizada, #2861) e a gravação é conferida relendo a tabela.
 *
 * Uso:
 *   npx tsx scripts/clarice-quero-optin.ts --in {pass.json} --thread-ids a,b [--db <path>]
 *
 * Saída (stdout, JSON): `{ recorded: [{thread_id, email, stored_as}], refused: [{thread_id, email, kind}], missing: [ids] }`.
 * Exit: 0 = todas as threads pedidas gravadas; 1 = alguma recusada/ausente
 * (as válidas foram gravadas mesmo assim — rascunhar só as de `recorded`);
 * 2 = uso inválido ou falha de leitura/gravação (nada a rascunhar).
 */

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { openClariceDb, recomputeDerived, DEFAULT_DB_PATH } from "./lib/clarice-db.ts";
import { addPriorityOptins } from "./clarice-optin.ts";
import {
  filterSubscriberReplies,
  type CapturedReply,
  type ClariceNewsReply,
} from "./filter-subscriber-replies.ts";
refuseDryRunEntrypoint(import.meta.url, "clarice-quero-optin.ts"); // #17821

export interface QueroOptinSelection {
  /** Threads pedidas classificadas como `quero`: ganham opt-in. */
  quero: Array<{ thread_id: string; email: string }>;
  /** Threads pedidas que são resposta à Clarice, mas não `quero`: nunca ganham opt-in. */
  refused: Array<{ thread_id: string; email: string; kind: string }>;
  /** Threads pedidas que não aparecem como resposta à Clarice nesta passada. */
  missing: string[];
}

/** Puro: separa as threads pedidas entre "quero" (grava), recusadas e ausentes. */
export function selectQueroOptins(
  clariceReplies: readonly ClariceNewsReply[],
  threadIds: readonly string[],
): QueroOptinSelection {
  const out: QueroOptinSelection = { quero: [], refused: [], missing: [] };
  for (const id of new Set(threadIds)) {
    const r = clariceReplies.find((c) => c.thread_id === id);
    if (!r || !r.from) {
      out.missing.push(id);
    } else if (r.kind === "quero") {
      out.quero.push({ thread_id: id, email: r.from.trim().toLowerCase() });
    } else {
      out.refused.push({ thread_id: id, email: r.from, kind: r.kind });
    }
  }
  return out;
}

export interface QueroOptinResult {
  recorded: Array<{ thread_id: string; email: string; stored_as: string }>;
  refused: QueroOptinSelection["refused"];
  missing: string[];
}

/**
 * Grava o opt-in das threads "quero" pedidas e confere relendo `priority_optin`.
 * Thread cujo e-mail não aparece na tabela depois do INSERT vai para `missing`
 * (nunca para `recorded`): o rascunho dela não deve ser criado.
 */
export function recordQueroOptins(
  db: DatabaseSync,
  threads: readonly CapturedReply[],
  threadIds: readonly string[],
  addedAt: string,
  log: (msg: string) => void = () => {},
): QueroOptinResult {
  const sel = selectQueroOptins(filterSubscriberReplies([...threads]).clariceReplies, threadIds);
  const result: QueroOptinResult = { recorded: [], refused: sel.refused, missing: [...sel.missing] };
  if (sel.quero.length === 0) return result;
  const { resolved } = addPriorityOptins(db, sel.quero.map((q) => q.email), addedAt, log);
  recomputeDerived(db);
  const has = db.prepare("SELECT 1 FROM priority_optin WHERE email = ?");
  sel.quero.forEach((q, i) => {
    const storedAs = resolved[i] ?? q.email;
    if (has.get(storedAs)) result.recorded.push({ ...q, stored_as: storedAs });
    else result.missing.push(q.thread_id);
  });
  return result;
}

function readCaptured(path: string): CapturedReply[] {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.threads)) return parsed.threads;
  throw new Error("esperado um array JSON de threads (ou { threads: [...] })");
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { values } = parseCliArgs(argv);
  const inArg = values["in"];
  const idsArg = values["thread-ids"];
  if (typeof inArg !== "string" || !inArg || typeof idsArg !== "string" || !idsArg) {
    console.error("uso: clarice-quero-optin.ts --in <pass.json> --thread-ids <a,b> [--db <path>]");
    return 2;
  }
  const threadIds = idsArg.split(",").map((x) => x.trim()).filter(Boolean);
  const dbArg = values["db"];
  const dbPath = typeof dbArg === "string" && dbArg ? resolve(ROOT, dbArg) : DEFAULT_DB_PATH;
  let threads: CapturedReply[];
  try {
    threads = readCaptured(resolve(ROOT, inArg));
  } catch (err) {
    console.error(`clarice-quero-optin: falha ao ler --in ${inArg}: ${(err as Error).message}`);
    return 2;
  }
  let result: QueroOptinResult;
  try {
    const db = openClariceDb(dbPath);
    try {
      result = recordQueroOptins(db, threads, threadIds, new Date().toISOString(), (m) => console.error(m));
    } finally {
      db.close();
    }
  } catch (err) {
    console.error(`clarice-quero-optin: falha ao gravar priority_optin (${dbPath}): ${(err as Error).message} — não rascunhar nenhuma confirmação.`);
    return 2;
  }
  console.log(JSON.stringify(result, null, 2));
  for (const r of result.refused) {
    console.error(`⚠️  ${r.thread_id} (${r.email}) é ${r.kind}, não "quero": sem opt-in e sem rascunho de confirmação.`);
  }
  if (result.missing.length > 0) {
    console.error(`⚠️  sem opt-in gravado: ${result.missing.join(", ")} — não rascunhar essas confirmações.`);
  }
  console.error(`✅ priority_optin gravado para ${result.recorded.length} de ${threadIds.length} thread(s) pedida(s).`);
  return result.refused.length === 0 && result.missing.length === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  process.exit(main());
}
