#!/usr/bin/env tsx
/**
 * raffle-reply-match.ts (#15195)
 *
 * CLI do passo 4.3/4.4 do §0-replies (`.claude/agents/orchestrator-stage-0-replies.md`):
 * decide se a resposta de um leitor acertou o erro intencional de uma edição e,
 * com `--allocate`, aloca e persiste o número do sorteio.
 *
 * Existe porque o playbook mandava rodar o matcher num `npx tsx -e "…"` de
 * várias linhas, e no Windows (Git Bash, `npx.cmd`) essa forma sai com exit 0
 * sem executar nada (261210): o acerto do leitor passava em silêncio, sem
 * número. Aqui toda execução imprime uma linha JSON no stdout com o veredito;
 * ausência de saída nunca significa "não acertou".
 *
 * Fonte do erro intencional, nesta ordem (a primeira que existir vence):
 *   1. `--error-file F`: JSON no shape `IntentionalErrorForMatch` (ex.: o
 *      objeto devolvido pelo fallback remoto do passo 4.2b);
 *   2. `{--edition-dir}/_internal/intentional-error.json`;
 *   3. a entry da edição em `--jsonl` (default `data/intentional-errors.jsonl`).
 * Sem nenhuma das três, o veredito sai `hit: false` com
 * `error_source: "none"` e `remote_fallback: true` (o passo 4.2b decide).
 *
 * Uso:
 *   npx tsx scripts/raffle-reply-match.ts --edition AAMMDD --reply-file corpo.txt \
 *     [--edition-dir DIR] [--error-file erro.json] [--jsonl data/intentional-errors.jsonl] \
 *     [--allocate --in {passada.json} --thread-id ID [--nickname-file F] [--registry data/raffle-numbers.json]]
 *
 * O e-mail do leitor sai da passada pelo `--thread-id` e o apelido de um
 * arquivo (#16423): campo que vem de fora não entra na linha de comando.
 *
 * Exit codes:
 *   0  veredito emitido (acertou ou não)
 *   1  falha de leitura/gravação (arquivo da resposta, JSON do erro, registro)
 *   2  argumento inválido
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { readCapturedSender } from "./lib/captured-reply-lookup.ts";
import { loadIntentionalErrors, type IntentionalError } from "./lib/intentional-errors.ts";
import {
  allocateRaffleNumber,
  cycleFromEdition,
  decideRemoteFallback,
  matchesIntentionalError,
  parseRaffleRegistry,
  saveRaffleRegistry,
  type IntentionalErrorForMatch,
  type RaffleEntry,
} from "./lib/raffle-numbers.ts";
refuseDryRunEntrypoint(import.meta.url, "raffle-reply-match.ts"); // #17821

export type ErrorSource = "error_file" | "local_json" | "jsonl" | "none";

/** Pure: converte a entry do jsonl no shape que o matcher consome. */
export function jsonlEntryToMatch(entry: IntentionalError): IntentionalErrorForMatch {
  return {
    category: typeof entry.error_type === "string" ? entry.error_type : undefined,
    location: entry.destaque != null ? String(entry.destaque) : undefined,
    description: entry.reveal ?? entry.narrative ?? entry.detail,
    correct_value: entry.correct_value,
    wrong_value: entry.wrong_value,
  };
}

export interface ResolvedError {
  source: ErrorSource;
  error: IntentionalErrorForMatch | null;
  /** `true` quando nem o JSON local nem o jsonl existem (passo 4.2b). */
  remoteFallback: boolean;
  /** Edição declarada como sem erro (`no_error: true` no jsonl). */
  noError: boolean;
}

/** Pure: escolhe a fonte do erro intencional, na ordem do docblock. */
export function resolveIntentionalError(input: {
  edition: string;
  errorFile: IntentionalErrorForMatch | null;
  localJson: IntentionalErrorForMatch | null;
  jsonlEntries: IntentionalError[];
}): ResolvedError {
  if (input.errorFile) {
    return { source: "error_file", error: input.errorFile, remoteFallback: false, noError: false };
  }
  const jsonlEntry = input.jsonlEntries.filter((e) => e.edition === input.edition).at(-1) ?? null;
  const fallback = decideRemoteFallback(input.localJson, jsonlEntry);
  if (input.localJson) {
    return { source: "local_json", error: input.localJson, remoteFallback: false, noError: false };
  }
  if (jsonlEntry) {
    return {
      source: "jsonl",
      error: jsonlEntry.no_error ? null : jsonlEntryToMatch(jsonlEntry),
      remoteFallback: false,
      noError: jsonlEntry.no_error === true,
    };
  }
  return { source: "none", error: null, remoteFallback: fallback.useRemoteFallback, noError: false };
}

export interface MatchVerdict {
  edition: string;
  cycle: string;
  hit: boolean;
  error_source: ErrorSource;
  remote_fallback: boolean;
  no_error: boolean;
  allocation?: {
    number: number;
    is_new: boolean;
    /** Números que o mesmo e-mail já tinha no ciclo, por outras edições. */
    previous_numbers: number[];
  };
}

/** Pure: veredito + (opcional) alocação. Não grava nada; devolve o registro novo. */
export function decideReplyMatch(input: {
  edition: string;
  replyBody: string;
  resolved: ResolvedError;
  allocate?: { email: string; nickname?: string; registry: RaffleEntry[]; nowIso?: string };
}): { verdict: MatchVerdict; registry: RaffleEntry[] | null } {
  const cycle = cycleFromEdition(input.edition);
  const hit = input.resolved.error != null && matchesIntentionalError(input.replyBody, input.resolved.error);
  const verdict: MatchVerdict = {
    edition: input.edition,
    cycle,
    hit,
    error_source: input.resolved.source,
    remote_fallback: input.resolved.remoteFallback,
    no_error: input.resolved.noError,
  };
  if (!hit || !input.allocate) return { verdict, registry: null };
  const emailNorm = input.allocate.email.trim().toLowerCase();
  const previous = input.allocate.registry
    .filter((e) => e.cycle === cycle && e.email === emailNorm && e.edition !== input.edition)
    .map((e) => e.number)
    .sort((a, b) => a - b);
  const result = allocateRaffleNumber(
    input.allocate.registry,
    { cycle, email: input.allocate.email, nickname: input.allocate.nickname, edition: input.edition },
    input.allocate.nowIso,
  );
  verdict.allocation = { number: result.entry.number, is_new: result.isNew, previous_numbers: previous };
  return { verdict, registry: result.isNew ? result.entries : null };
}

/**
 * Leitura ESTRITA do registro para quem vai regravá-lo: `loadRaffleRegistry`
 * é fail-soft (arquivo ilegível vira `[]`), e gravar a partir de `[]` apagaria
 * os números já emitidos. Arquivo ausente segue sendo `[]` legítimo.
 */
export function loadRaffleRegistryStrict(path: string): RaffleEntry[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`${path}: registro não é um array JSON`);
  return parseRaffleRegistry(raw);
}

/** Primeira linha não vazia do arquivo de apelido; vazio = sem apelido. */
function readNickname(path: string): string | undefined {
  return readFileSync(path, "utf8").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
}

function readJsonObject(path: string): IntentionalErrorForMatch {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path}: esperado um objeto JSON`);
  }
  return parsed as IntentionalErrorForMatch;
}

const USAGE =
  "Uso: raffle-reply-match.ts --edition AAMMDD --reply-file F [--edition-dir DIR] [--error-file F] " +
  "[--jsonl data/intentional-errors.jsonl] [--allocate --in PASSADA --thread-id ID [--nickname-file F] [--registry data/raffle-numbers.json]]";

function main(): void {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const edition = values.edition ?? "";
  const replyFile = values["reply-file"];
  const allocate = flags.has("allocate");
  const inArg = values.in;
  const threadId = values["thread-id"];
  if (
    !/^\d{6}$/.test(edition) ||
    !replyFile ||
    (allocate && (!inArg || !threadId)) ||
    // #16423: flags antigas recusadas em vez de ignoradas em silêncio.
    "email" in values ||
    "nickname" in values
  ) {
    console.error(USAGE);
    process.exit(2);
  }

  let replyBody: string;
  let email = "";
  let nickname: string | undefined;
  let errorFile: IntentionalErrorForMatch | null = null;
  let localJson: IntentionalErrorForMatch | null = null;
  const registryPath = values.registry ?? "data/raffle-numbers.json";
  let registryEntries: RaffleEntry[] = [];
  try {
    if (allocate) registryEntries = loadRaffleRegistryStrict(registryPath);
    replyBody = readFileSync(replyFile, "utf8");
    if (allocate) {
      email = readCapturedSender(inArg!, threadId!).email;
      const nicknameFile = values["nickname-file"];
      if (nicknameFile) nickname = readNickname(nicknameFile);
    }
    if (values["error-file"]) errorFile = readJsonObject(values["error-file"]);
    if (values["edition-dir"]) {
      const p = join(values["edition-dir"], "_internal", "intentional-error.json");
      if (existsSync(p)) localJson = readJsonObject(p);
    }
  } catch (err) {
    console.error(`raffle-reply-match: falha de leitura — ${(err as Error).message}`);
    process.exit(1);
  }

  const jsonlEntries = loadIntentionalErrors(values.jsonl ?? "data/intentional-errors.jsonl");
  const resolved = resolveIntentionalError({ edition, errorFile, localJson, jsonlEntries });
  const { verdict, registry } = decideReplyMatch({
    edition,
    replyBody,
    resolved,
    allocate: allocate ? { email, nickname, registry: registryEntries } : undefined,
  });

  if (registry) {
    try {
      saveRaffleRegistry(registryPath, { entries: registry });
    } catch (err) {
      console.error(`raffle-reply-match: falha ao gravar ${registryPath} — ${(err as Error).message}`);
      process.exit(1);
    }
  }
  console.log(JSON.stringify(verdict));
}

if (isMainModule(import.meta.url)) main();
