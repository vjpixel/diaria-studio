/**
 * stage4-capture-state.ts (#5414)
 *
 * Persiste os 2 valores computados no meio do Stage 4 (§4c.1b `whatsapp_url`,
 * §4c.1c `meta_description_suggestion`, ambos em `orchestrator-stage-4.md`)
 * e só consumidos mais tarde, na apresentação do gate (§4d) — hoje
 * "capturados em sessão" na prosa do playbook (`Capturar como {whatsapp_url}`
 * / `Capturar como {meta_description_suggestion}`). O Stage 4 é o mais longo
 * do pipeline (587 turnos, ~424M tokens medidos na auditoria de 260816 do
 * #5414) — o objetivo desta issue é permitir contexto limpo mesmo DENTRO de
 * um stage longo, não só entre stages: sem persistir em disco, qualquer
 * corte/compaction de contexto entre §4c e §4d perderia os dois valores e o
 * gate reapresentaria sem eles.
 *
 * `whatsappUrl`/`metaDescriptionSuggestion` = `null` até serem computados;
 * string vazia É um valor legítimo já capturado (`meta_description_
 * suggestion` vem `''` quando `buildMetaDescriptionSuggestion` retorna
 * `null` — corpo do D1 sem prosa aproveitável, ver §4c.1c) — só `null`
 * significa "ainda não rodou nesta edição". Se o editor mudar o título do D1
 * via "ajustar" (§4d.1), `whatsapp_url` precisa ser recomputado e
 * regravado — este módulo não faz cache invalidation sozinho, é o playbook
 * quem decide recomputar. Exceção (#12589): os scripts que trocam a história
 * do D1 zeram os dois via `invalidateStage4D1Capture`.
 *
 * Fail-soft na leitura — arquivo ausente/corrompido/shape inesperado -> os
 * dois campos `null`.
 *
 * @see .claude/agents/orchestrator-stage-4.md §4c.1b, §4c.1c; .claude/agents/orchestrator-stage-4-gate.md §4d
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expandFileArgs, isMainModule, parseArgs, refuseDryRunEntrypoint } from "./cli-args.ts";
import { acquireLock, releaseLock } from "./file-lock.ts";
refuseDryRunEntrypoint(import.meta.url, "lib/stage4-capture-state.ts"); // #17821

export interface Stage4CaptureState {
  /** URL prevista do bloco WhatsApp do D1 (`buildWhatsappEditionUrl`, #4570).
   * Puramente informativa no gate — nunca bloqueia. `null` = ainda não
   * computada nesta edição. */
  whatsappUrl: string | null;
  /** Sugestão de meta description do D1 (`buildMetaDescriptionSuggestion`,
   * #5101 item 2). `''` = computada mas sem sugestão disponível (corpo sem
   * prosa aproveitável) — distinto de `null` = "ainda não computada". */
  metaDescriptionSuggestion: string | null;
  /** ISO — quando este estado foi gravado por último. `null` = nunca escrito. */
  capturedAt: string | null;
}

const DEFAULT_STATE: Stage4CaptureState = {
  whatsappUrl: null,
  metaDescriptionSuggestion: null,
  capturedAt: null,
};

function statePath(editionDir: string): string {
  return resolve(editionDir, "_internal", "stage4-capture-state.json");
}

/** `null` = arquivo ausente (legítimo, "nunca escrito"). Propaga qualquer
 * erro de FS real (EACCES/EPERM/EISDIR/lock do Google Drive) — quem chama decide
 * se isso é fail-soft (leitura) ou deve abortar (escrita, ver
 * `writeStage4CaptureState`). */
function tryReadRaw(p: string): string | null {
  if (!existsSync(p)) return null;
  return readFileSync(p, "utf8");
}

function normalizeState(raw: Partial<Stage4CaptureState>): Stage4CaptureState {
  return {
    whatsappUrl: typeof raw.whatsappUrl === "string" ? raw.whatsappUrl : null,
    metaDescriptionSuggestion:
      typeof raw.metaDescriptionSuggestion === "string" ? raw.metaDescriptionSuggestion : null,
    capturedAt: typeof raw.capturedAt === "string" ? raw.capturedAt : null,
  };
}

/** Lê o estado capturado no Stage 4. Fail-soft — arquivo ausente, erro de FS
 * real (EACCES/EPERM/EISDIR/lock do Google Drive — logado, nunca engolido em
 * silêncio) ou JSON corrompido/shape inesperado -> os 2 campos `null`. */
export function readStage4CaptureState(editionDir: string): Stage4CaptureState {
  const p = statePath(editionDir);
  let raw: string | null;
  try {
    raw = tryReadRaw(p);
  } catch (err) {
    console.error(
      `stage4-capture-state: falha ao ler ${p}: ${(err as Error).message} — tratando como nunca capturado`,
    );
    return { ...DEFAULT_STATE };
  }
  if (raw === null) return { ...DEFAULT_STATE };
  try {
    return normalizeState(JSON.parse(raw) as Partial<Stage4CaptureState>);
  } catch (err) {
    console.error(
      `stage4-capture-state: JSON inválido em ${p}: ${(err as Error).message} — tratando como nunca capturado`,
    );
    return { ...DEFAULT_STATE };
  }
}

/** Grava um patch parcial por cima do estado já existente (upsert) — §4c.1b
 * e §4c.1c computam os 2 valores em passos separados, cada write só toca o
 * próprio campo. Sempre atualiza `capturedAt`. Propaga erro de escrita
 * real — e propaga também erro de LEITURA real do arquivo existente
 * (EACCES/EPERM/lock do Google Drive): sobrescrever um arquivo que existe mas
 * não pôde ser lido apagaria silenciosamente um valor já capturado por um
 * write anterior na mesma edição (ex: `whatsappUrl` de §4c.1b, se §4c.1c
 * falhar ao reler antes de gravar `metaDescriptionSuggestion`), então esse
 * caso aborta em vez de fazer merge sobre `DEFAULT_STATE`. Só JSON
 * corrompido é tolerado no caminho de escrita (aceitável sobrescrever —
 * mesmo comportamento já documentado). */
export function writeStage4CaptureState(
  editionDir: string,
  patch: Partial<Omit<Stage4CaptureState, "capturedAt">>,
  opts: { now?: () => Date } = {},
): Stage4CaptureState {
  const now = opts.now ?? (() => new Date());
  const p = statePath(editionDir);
  mkdirSync(dirname(p), { recursive: true });
  // #5434 item 2: lock + tmp-write + rename — mesma race de
  // `preflight-state.ts` (§4c.1b e §4c.1c gravam campos separados; sem
  // serialização, um write concorrente pode ler o estado antes do outro
  // gravar e apagar esse campo no rename seguinte). Lock via
  // `scripts/lib/file-lock.ts` (mesmo primitivo de `social-published-store.ts`).
  const lockPath = p + ".lock";
  acquireLock(lockPath);
  try {
    const raw = tryReadRaw(p); // propaga erro de FS real — NÃO captura aqui, de propósito
    let current: Stage4CaptureState;
    if (raw === null) {
      current = { ...DEFAULT_STATE };
    } else {
      try {
        current = normalizeState(JSON.parse(raw) as Partial<Stage4CaptureState>);
      } catch {
        current = { ...DEFAULT_STATE };
      }
    }
    const next: Stage4CaptureState = { ...current, ...patch, capturedAt: now().toISOString() };
    const tmpPath = p + ".tmp";
    writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
    renameSync(tmpPath, p);
    return next;
  } finally {
    releaseLock(lockPath);
  }
}

export interface InvalidateD1CaptureResult {
  /** Path gravado, quando algum campo foi zerado. */
  rewritten?: string;
  /** Linha para `warnings`/`next_steps` de quem chamou. */
  message?: string;
}

/**
 * #12589: os 2 valores deste estado derivam do D1 (`whatsappUrl` sai de
 * `seoSlug(título_d1)`, `metaDescriptionSuggestion` do corpo do D1). Um script
 * que troca a HISTÓRIA da posição 1 (`swap-destaques`, `swap-destaque`,
 * `reorder-destaques`, `promote-to-destaque`) chama isto para zerar os dois:
 * `null` volta a significar "ainda não computado", o §4c.1b/§4c.1c recomputa,
 * e o gate mostra "indisponível" em vez do link da notícia antiga (edição
 * 261109: o link de compartilhamento apontava para o D1 que saiu).
 *
 * No-op quando o arquivo não existe ou os 2 campos já são `null` — nunca cria
 * o estado. Erro de escrita propaga (mesma política de `writeStage4CaptureState`).
 */
export function invalidateStage4D1Capture(
  editionDir: string,
  opts: { now?: () => Date } = {},
): InvalidateD1CaptureResult {
  const p = statePath(editionDir);
  if (!existsSync(p)) return {};
  const current = readStage4CaptureState(editionDir);
  if (current.whatsappUrl === null && current.metaDescriptionSuggestion === null) return {};
  writeStage4CaptureState(editionDir, { whatsappUrl: null, metaDescriptionSuggestion: null }, opts);
  return {
    rewritten: p,
    message:
      "_internal/stage4-capture-state.json: whatsappUrl e metaDescriptionSuggestion zerados porque o D1 mudou (#12589) — " +
      "recomputar §4c.1b (buildWhatsappEditionUrl com o título do D1 novo) e §4c.1c antes do gate.",
  };
}

const FIELD_BY_FLAG: Record<string, keyof Omit<Stage4CaptureState, "capturedAt">> = {
  "whatsapp-url": "whatsappUrl",
  "meta-description-suggestion": "metaDescriptionSuggestion",
};

// CLI:
//   Escrever (1+ flags):
//     npx tsx scripts/lib/stage4-capture-state.ts --edition-dir <dir> \
//       --whatsapp-url "https://…" --meta-description-suggestion "…"
//   Ler (imprime o JSON completo em stdout):
//     npx tsx scripts/lib/stage4-capture-state.ts --edition-dir <dir> --read
/** CLI (#14599: `main(argv)` exportada; `scripts/stage-4-local-run.ts` a roda no mesmo
 * processo via `runCliInProcess`, mesmo contrato de exit/stdout/stderr). */
export function main(argv: string[] = process.argv.slice(2)): void {
  const parsed = parseArgs(expandFileArgs(argv, ["meta-description-suggestion"]));
  const editionDir = parsed.values["edition-dir"];
  if (!editionDir) {
    console.error(
      "uso: stage4-capture-state.ts --edition-dir <dir> [--read] " +
        '[--whatsapp-url "<url>"] [--meta-description-suggestion "<texto ou vazio>"]',
    );
    process.exit(1);
  }
  if (parsed.flags.has("read")) {
    console.log(JSON.stringify(readStage4CaptureState(editionDir)));
  } else {
    // (#5437, espelha o fix de #5434 em preflight-state.ts) Uma flag de
    // valor conhecida (--whatsapp-url, --meta-description-suggestion)
    // passada sem valor (fim dos args, ou seguida de outra `--flag`)
    // degrada em `parseArgs` para `flags.add(flag)` em vez de
    // `values[flag]` — sem este check, o write dessa flag específica seria
    // silenciosamente omitido do patch (indistinguível de "flag nem foi
    // passada"). Falhar alto (exit 2) em vez de degradar em silêncio.
    const missingValue = Object.keys(FIELD_BY_FLAG).filter((flag) => parsed.flags.has(flag));
    if (missingValue.length > 0) {
      console.error(
        `--${missingValue.join(" e --")} requer um valor (mesmo que vazio, use "") — recebido sem valor`,
      );
      process.exit(2);
    }
    const patch: Partial<Omit<Stage4CaptureState, "capturedAt">> = {};
    for (const [flag, field] of Object.entries(FIELD_BY_FLAG)) {
      const raw = parsed.values[flag];
      if (raw !== undefined) patch[field] = raw;
    }
    if (Object.keys(patch).length === 0) {
      console.error("nada para escrever — passe --whatsapp-url e/ou --meta-description-suggestion, ou --read");
      process.exit(1);
    }
    const next = writeStage4CaptureState(editionDir, patch);
    console.log(JSON.stringify(next));
  }
}

if (isMainModule(import.meta.url)) main();
