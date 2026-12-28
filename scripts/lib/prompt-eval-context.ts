/**
 * scripts/lib/prompt-eval-context.ts (#17360)
 *
 * Coloca no diretório do replay o que o agent recebe em produção e o fixture
 * não copia: o texto-fonte dos destaques e os arquivos de `REQUIRED_READS`
 * (a lista vem do hook, sem cópia). Tudo o que faltar volta em `missing`, e a
 * edição sai como não comparável no relatório.
 *
 * A edição de referência é só LIDA; a escrita vai toda para `testDir`.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { REQUIRED_READS } from "../../.claude/hooks/require-writer-context-reads.mjs";
import { readExistingManifest } from "./fact-check-manifest.ts";
import { buildVoiceExcerpt, VOICE_EDITION_COUNT, VOICE_FILE_NAME } from "./past-editions-voice.ts";
import { resolveRepoRoot } from "./session-registry.ts";
import { urlsMatch } from "./url-utils.ts";
import { classifySourceText, readWriterInputsRecord, type WriterInputsRecording } from "./writer-inputs-record.ts";

export interface MissingItem {
  kind: "source" | "context";
  /** `d1`..`d3` para fonte; caminho relativo para contexto. */
  what: string;
  reason: string;
}

export type SourceLookup = { ok: true; text: Buffer } | { ok: false; reason: string };

/**
 * Texto-fonte de um destaque, casado pela URL, nunca pela posição: o destaque
 * pode ter sido trocado ou reordenado depois da escrita. 1º o registro do que o
 * writer recebeu (`02-writer-inputs.json`, gravação atual e depois o
 * histórico), depois `fact-check-sources/`. Texto abaixo do mínimo (teaser,
 * cookie wall) não conta.
 */
export function findSourceText(editionDir: string, url: string): SourceLookup {
  const rejected: string[] = [];
  const read = (path: string): Buffer | null => {
    let text: Buffer;
    try {
      text = readFileSync(path);
    } catch (e) {
      rejected.push(`${path} ilegível (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
      return null;
    }
    if (classifySourceText(text.length) !== "ok") {
      rejected.push(`${path} curto demais (${text.length} bytes)`);
      return null;
    }
    return text;
  };

  const inputs = readWriterInputsRecord(editionDir);
  if (inputs.kind === "ok") {
    const recordings: WriterInputsRecording[] = [inputs.record, ...[...(inputs.record.history ?? [])].reverse()];
    for (const recording of recordings) {
      for (const d of recording.destaques) {
        if (d.status !== "ok" || !d.snapshot_path || !urlsMatch(d.url, url)) continue;
        const text = read(isAbsolute(d.snapshot_path) ? d.snapshot_path : join(editionDir, d.snapshot_path));
        if (text) return { ok: true, text };
      }
    }
  } else if (inputs.kind === "corrupt") {
    rejected.push(`02-writer-inputs.json corrompido (${inputs.error})`);
  }

  const sourcesDir = join(editionDir, "_internal", "fact-check-sources");
  for (const entry of readExistingManifest(sourcesDir) ?? []) {
    if (entry.status !== "ok" || !urlsMatch(entry.url, url)) continue;
    const text = read(join(sourcesDir, `d${entry.destaque}.txt`));
    if (text) return { ok: true, text };
  }

  const detail = rejected.length > 0 ? `: ${rejected.join("; ")}` : "";
  return { ok: false, reason: `sem texto utilizável para ${url} em 02-writer-inputs.json nem em fact-check-sources/${detail}` };
}

/**
 * Copia a fonte de cada slot pedido para `testDir`, no mesmo caminho relativo
 * da produção. `slots` é `[N, url]` pela posição ATUAL no approved.
 */
export function materializeSources(
  editionDir: string,
  testDir: string,
  slots: ReadonlyArray<readonly [number, string]>,
): { paths: Record<string, string>; missing: MissingItem[] } {
  const paths: Record<string, string> = {};
  const missing: MissingItem[] = [];
  for (const [n, url] of slots) {
    const found = findSourceText(editionDir, url);
    if (!found.ok) {
      missing.push({ kind: "source", what: `d${n}`, reason: found.reason });
      continue;
    }
    const rel = `_internal/fact-check-sources/d${n}.txt`;
    mkdirSync(dirname(join(testDir, rel)), { recursive: true });
    writeFileSync(join(testDir, rel), found.text);
    paths[`d${n}`] = rel;
  }
  return { paths, missing };
}

const RECENT_EDITIONS_REL = `data/${VOICE_FILE_NAME}`;

/** `AAMMDD` → `20AA-MM-DD`, o formato dos cabeçalhos de `past-editions.md`. */
export function editionIsoDate(aammdd: string): string {
  return `20${aammdd.slice(0, 2)}-${aammdd.slice(2, 4)}-${aammdd.slice(4, 6)}`;
}

/**
 * Grava em `testDir` os arquivos obrigatórios do agent. Cada um sai de
 * `rootDir` e, na falta, do checkout principal (worktree não tem `data/`).
 * `past-editions-recent.md` nunca é copiado: o de hoje contém a edição refeita,
 * então é derivado de `past-editions.md` só com edições anteriores a ela.
 */
export function materializeContext(params: {
  agent: string;
  rootDir: string;
  testDir: string;
  edition: string;
  resolveMainRoot?: (cwd: string) => string;
}): { missing: MissingItem[]; notes: string[] } {
  const required = REQUIRED_READS[params.agent];
  if (!required) throw new Error(`prompt-eval-context: agent "${params.agent}" sem REQUIRED_READS no hook`);

  const roots = [params.rootDir];
  try {
    const main = (params.resolveMainRoot ?? resolveRepoRoot)(params.rootDir);
    if (main !== params.rootDir) roots.push(main);
  } catch {
    // fora de um repo git: só rootDir
  }
  const locate = (rel: string): string | null =>
    roots.map((r) => join(r, rel)).find((p) => existsSync(p) && statSync(p).size > 0) ?? null;

  const missing: MissingItem[] = [];
  const notes: string[] = [];
  for (const rel of required) {
    const derived = rel === RECENT_EDITIONS_REL;
    const sourceRel = derived ? "data/past-editions.md" : rel;
    const source = locate(sourceRel);
    if (!source) {
      missing.push({ kind: "context", what: rel, reason: `${sourceRel} ausente ou vazio` });
      continue;
    }
    const target = join(params.testDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    if (!derived) {
      copyFileSync(source, target);
      continue;
    }
    const iso = editionIsoDate(params.edition);
    const excerpt = buildVoiceExcerpt(readFileSync(source, "utf8"), VOICE_EDITION_COUNT, iso);
    const count = excerpt.match(/^## \d{4}-\d{2}-\d{2}/gm)?.length ?? 0;
    if (count === 0) {
      missing.push({ kind: "context", what: rel, reason: `nenhuma edição anterior a ${iso} em ${sourceRel}` });
      continue;
    }
    if (count < VOICE_EDITION_COUNT) {
      notes.push(`${rel}: só ${count} edição(ões) anteriores a ${iso} (produção usa ${VOICE_EDITION_COUNT})`);
    }
    writeFileSync(target, excerpt, "utf8");
  }
  return { missing, notes };
}
