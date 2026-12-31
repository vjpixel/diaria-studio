/**
 * fact-check-presence.ts (#16738) — a edição saiu com checagem de fatos?
 * Aviso apenas: nada aqui bloqueia.
 *
 * O veredito de defasagem só vale na Etapa 4: depois dela o `02-reviewed.md`
 * muda por desenho (link do vídeo no D1, URL da edição), então o fim da Etapa 4
 * grava o aviso em `_internal/fact-check-warning.json` e a Etapa 6 o repete em
 * vez de recalcular.
 *
 * Uso (Etapa 6; imprime a linha do aviso, ou nada):
 *   npx tsx scripts/lib/fact-check-presence.ts --edition-dir {EDITION_DIR}
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getArg, isMainModule } from "./cli-args.ts";
import { computeContentHash, factCheckStaleness, parseContentHash } from "./fact-check-staleness.ts";
import { computeUnitHashes, parseUnitHashes, POOL_UNIT, readUnitSourceInputs, sortUnits } from "./fact-check-units.ts";
import { editionUrlCandidates, normalizeForApprovedHash } from "./stage5-freshness.ts";
import { loadProjectEnvForCli } from "./env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const FACT_CHECK_REL = "_internal/fact-check.json";
export const FACT_CHECK_WARNING_REL = "_internal/fact-check-warning.json";

export interface FactCheckProblem {
  kind: "missing" | "unreadable" | "unvalidated" | "stale";
  message: string;
  /** Carimbo do fact-check avaliado: muda quando o fact-checker roda de novo. */
  stamp?: string;
}

function problem(kind: FactCheckProblem["kind"], what: string): FactCheckProblem {
  return { kind, message: `⚠ Checagem de fatos: ${what}. Conferir números, datas e superlativos à mão.` };
}

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * Unidades (`d1`…, `pool`) cujo texto ou fonte mudou desde a checagem; null = sem
 * como saber por unidade (carimbo ausente ou partição ambígua). `pool` é tudo
 * fora dos destaques: LANÇAMENTOS, RADAR, USE MELHOR, boxes.
 */
function changedUnits(
  editionDir: string,
  rawStamp: unknown,
  newsletter: string,
  socials: Array<string | null>,
): string[] | null {
  const stamp = parseUnitHashes(rawStamp);
  if (!stamp) return null;
  const sources = readUnitSourceInputs(join(editionDir, "_internal"));
  // Espaço sobrando no fim do arquivo entra no último bloco: compara também sem ele.
  const tails = (text: string) => [text, text.trimEnd(), `${text.trimEnd()}\n`];
  let changed: string[] | null = null;
  for (const n of tails(newsletter)) {
    for (const s of socials.flatMap((x) => (x === null ? [null] : tails(x)))) {
      const current = computeUnitHashes(n, s, sources);
      if (current.ambiguous) return null;
      const diff: string[] = sortUnits([...Object.keys(stamp.units), ...Object.keys(current.units)]).filter(
        (u) => stamp.units[u] !== current.units[u],
      );
      changed = changed === null ? diff : changed.filter((u) => diff.includes(u));
    }
  }
  return changed ?? [];
}

/** null = em dia, ou edição sem `02-reviewed.md` (não há texto a checar). */
export function checkFactCheckPresence(editionDir: string): FactCheckProblem | null {
  const newsletter = readIfExists(join(editionDir, "02-reviewed.md"));
  if (newsletter === null) return null;
  const path = join(editionDir, FACT_CHECK_REL);
  if (!existsSync(path)) {
    return problem("missing", `${FACT_CHECK_REL} ausente, a edição não passou pelo fact-checker`);
  }
  let raw: { claims?: unknown; content_hash?: unknown; unit_hashes?: unknown; checked_at?: unknown };
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(raw?.claims)) throw new Error("sem claims[]");
  } catch {
    return problem("unreadable", `${FACT_CHECK_REL} ilegível, o resultado do fact-checker se perdeu`);
  }

  const stamp = parseContentHash(raw.content_hash);
  // O carimbo só entra depois da validação: sem ele o arquivo é a saída crua do agente.
  if (!stamp) {
    return problem("unvalidated", `resultado do fact-checker não foi validado (${FACT_CHECK_REL} sem carimbo)`);
  }
  const social = readIfExists(join(editionDir, "03-social.md"));
  let report = factCheckStaleness(stamp, computeContentHash(newsletter, social));
  const socials = [social];
  if (report.stale && social !== null) {
    // A Etapa 5 troca `{edition_url}` pela URL no social: não é texto novo.
    const reverted = normalizeForApprovedHash(
      "03-social.md",
      Buffer.from(social, "utf8"),
      editionUrlCandidates(editionDir).urls,
    ).toString("utf8");
    socials.push(reverted);
    report = factCheckStaleness(stamp, computeContentHash(newsletter, reverted));
  }
  if (!report.stale) return null;
  const units = changedUnits(editionDir, raw.unit_hashes, newsletter, socials);
  if (units?.length === 0) return null;
  let what = `${report.changed.join(" e ")} ${report.changed.length > 1 ? "mudaram" : "mudou"}`;
  if (units) {
    const highlights = units.filter((u) => u !== POOL_UNIT).map((u) => u.toUpperCase());
    const parts: string[] = [];
    if (highlights.length > 0) {
      parts.push(`${highlights.length > 1 ? "os destaques" : "o destaque"} ${highlights.join(" e ")}`);
    }
    if (units.includes(POOL_UNIT)) parts.push("o texto fora dos destaques (Lançamentos, Radar, Use Melhor, boxes)");
    what = `${parts.join(" e ")} ${parts.length > 1 || highlights.length > 1 ? "mudaram" : "mudou"}`;
  }
  return {
    ...problem("stale", `defasada, ${what} depois do fact-checker`),
    stamp: JSON.stringify([raw.checked_at, raw.content_hash]),
  };
}

/** Fim da Etapa 4: grava (ou apaga) o aviso que a Etapa 6 repete. Devolve a linha. */
export function recordFactCheckWarning(editionDir: string): string | null {
  const found = checkFactCheckPresence(editionDir);
  const out = join(editionDir, FACT_CHECK_WARNING_REL);
  if (!found) {
    rmSync(out, { force: true });
    return null;
  }
  try {
    writeFileSync(out, JSON.stringify(found, null, 2), "utf8");
  } catch (e) {
    console.warn(`[warn] ${FACT_CHECK_WARNING_REL} não gravado (#16738): ${(e as Error).message}`);
  }
  return found.message;
}

/**
 * Linha para a Etapa 6. Ausente, ilegível ou sem carimbo sai sempre; defasado só se
 * a Etapa 4 gravou o aviso sobre este mesmo fact-check (um re-run o caduca).
 */
export function stage6FactCheckWarning(editionDir: string): string | null {
  const now = checkFactCheckPresence(editionDir);
  if (!now) return null;
  if (now.kind !== "stale") return now.message;
  const path = join(editionDir, FACT_CHECK_WARNING_REL);
  if (!existsSync(path)) return null;
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as FactCheckProblem;
    return saved.kind === "stale" && saved.stamp === now.stamp ? saved.message : null;
  } catch {
    return now.message;
  }
}

if (isMainModule(import.meta.url)) {
  const dir = getArg(process.argv.slice(2), "edition-dir");
  if (!dir) {
    console.error("Uso: fact-check-presence.ts --edition-dir <path>");
    process.exit(2);
  }
  const line = stage6FactCheckWarning(resolve(dir));
  if (line) console.log(line);
}
