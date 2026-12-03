#!/usr/bin/env tsx
/**
 * raffle-numbers.ts (#14686, item 2)
 *
 * Resolve o número sorteado no sorteio mensal ao vivo para o nome do dono,
 * lendo `data/raffle-numbers.json` (registro de `scripts/lib/raffle-numbers.ts`,
 * #2724). Antes era um cruzamento à mão no JSON (edição 261203: o número 10
 * existia em dois ciclos).
 *
 * O número é sequencial dentro do ciclo, então `--cycle` é obrigatório: nunca
 * se infere o ciclo pela data de hoje nem pelo mais recente.
 *
 * Uso:
 *   npx tsx scripts/raffle-numbers.ts --cycle AAMM --number N [--registry path] [--json]
 *
 * Saída (texto): `{nome} — {e-mail} (ciclo AAMM, número N, acerto na edição AAMMDD)`.
 * Sem apelido no registro, o nome sai como o e-mail.
 *
 * Exit codes:
 *   0  número encontrado (uma entrada)
 *   1  número não existe no ciclo (stderr lista os ciclos em que ele existe),
 *      ou colisão (2+ entradas com o mesmo número no ciclo — lista todas)
 *   2  argumento inválido
 *   3  registro ausente ou ilegível
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import { parseRaffleRegistry, lookupRaffleNumber, type RaffleEntry } from "./lib/raffle-numbers.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_REGISTRY_PATH = resolve(ROOT, "data", "raffle-numbers.json");

const USAGE = "Uso: raffle-numbers.ts --cycle AAMM --number N [--registry path] [--json]";

export interface RunResult {
  code: number;
  stdout: string[];
  stderr: string[];
}

function describeEntry(e: RaffleEntry): string {
  const name = e.nickname?.trim() || e.email;
  return `${name} — ${e.email} (ciclo ${e.cycle}, número ${e.number}, acerto na edição ${e.edition})`;
}

/** Lógica do CLI sem `process.exit` nem console — testável com fixture. */
export function runRaffleLookup(argv: string[], registryDefault = DEFAULT_REGISTRY_PATH): RunResult {
  const out: RunResult = { code: 0, stdout: [], stderr: [] };
  const { values, flags } = parseArgs(argv);
  const cycle = values.cycle ?? "";
  const numberRaw = values.number ?? "";
  if (!/^\d{4}$/.test(cycle) || Number(cycle.slice(2)) < 1 || Number(cycle.slice(2)) > 12) {
    out.stderr.push(`--cycle inválido ou ausente ("${cycle}"): esperado AAMM, ex. 2611.`, USAGE);
    out.code = 2;
    return out;
  }
  if (!/^\d+$/.test(numberRaw) || Number(numberRaw) < 1) {
    out.stderr.push(`--number inválido ou ausente ("${numberRaw}"): esperado inteiro ≥ 1.`, USAGE);
    out.code = 2;
    return out;
  }
  const number = Number(numberRaw);
  const registry = values.registry ? resolve(values.registry) : registryDefault;

  if (!existsSync(registry)) {
    out.stderr.push(`registro não encontrado: ${registry}`);
    out.code = 3;
    return out;
  }
  // Lê e valida aqui em vez de `loadRaffleRegistry`: aquele devolve [] em JSON
  // corrompido, o que aqui viraria um "número não existe" falso.
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(registry, "utf8"));
  } catch (err) {
    out.stderr.push(`registro ilegível (${registry}): ${(err as Error).message}`);
    out.code = 3;
    return out;
  }
  if (!Array.isArray(raw)) {
    out.stderr.push(`registro ilegível (${registry}): esperado um array de entradas.`);
    out.code = 3;
    return out;
  }
  const entries = parseRaffleRegistry(JSON.stringify(raw));
  const { matches, otherCycles } = lookupRaffleNumber(entries, cycle, number);

  if (flags.has("json")) {
    out.stdout.push(JSON.stringify({ cycle, number, matches, other_cycles: otherCycles }, null, 2));
  }

  if (matches.length === 0) {
    const where = otherCycles.length
      ? ` O número ${number} existe nos ciclos: ${otherCycles.join(", ")}.`
      : "";
    out.stderr.push(`número ${number} não encontrado no ciclo ${cycle}.${where}`);
    out.code = 1;
    return out;
  }
  if (matches.length > 1) {
    out.stderr.push(`colisão: ${matches.length} entradas com o número ${number} no ciclo ${cycle}:`);
    for (const m of matches) out.stderr.push(`  ${describeEntry(m)}`);
    out.code = 1;
    return out;
  }
  if (!flags.has("json")) out.stdout.push(describeEntry(matches[0]!));
  if (otherCycles.length) {
    out.stderr.push(`aviso: o número ${number} também existe nos ciclos ${otherCycles.join(", ")}.`);
  }
  return out;
}

if (isMainModule(import.meta.url)) {
  const r = runRaffleLookup(process.argv.slice(2));
  for (const l of r.stdout) console.log(l);
  for (const l of r.stderr) console.error(l);
  process.exit(r.code);
}
