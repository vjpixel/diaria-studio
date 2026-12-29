#!/usr/bin/env npx tsx
/**
 * stage4-social-reseal.ts (#14116 item 2)
 *
 * Comando composto da re-humanização do social na Etapa 4 (§4d.1 passo 6,
 * receita K do cartão, exit 1/2 de §4c.2b). Na 261126 o
 * `check-humanizer-social.ts` rodou 16 vezes em chamadas separadas
 * (`--check`, `--record-run`, `--write`, mais `cp`, lints e o verify). O
 * trabalho de LLM (a Skill humanizador e a Clarice) continua no playbook; este
 * script junta os passos determinísticos de cada lado deles em 3 chamadas:
 *
 *   prepare         antes da Skill: `--check`, lê `{ legacy, changed_sections }`,
 *                   grava o snapshot `_internal/.stage4-pre-scoped-humanize.md`.
 *   after-humanizer depois da Skill, antes da Clarice: lint
 *                   `no-unanchored-opening` (aviso), snapshot
 *                   `_internal/03-social-post-humanizador.md`,
 *                   `--record-run --step humanizador` e, no fluxo scoped,
 *                   `verify-scoped-humanization.ts`.
 *   seal            depois da Clarice: `--record-run --step clarice` (ou
 *                   `--record-clarice-pending`), `--write --bypass-reason`, os 7
 *                   lints do passo 6.7 e o `--check` final.
 *
 * Só orquestra: cada passo é o script de sempre, por spawn, com os argumentos
 * que o playbook mandava rodar à mão. As travas dos scripts (recusa do
 * `--record-run` com pre = post, exit 3/4/5 do `--write`) valem iguais: o
 * composto para no passo que recusou e devolve o stderr dele.
 *
 * Uso:
 *   npx tsx scripts/stage4-social-reseal.ts prepare --edition-dir DIR
 *   npx tsx scripts/stage4-social-reseal.ts after-humanizer --edition-dir DIR [--sections a,b]
 *   npx tsx scripts/stage4-social-reseal.ts seal --edition-dir DIR --reason "motivo" \
 *     [--sections a,b] [--clarice-no-suggestions | --clarice-rejected "motivo"
 *      | --clarice-unavailable ["exit e motivo"] | --clarice-pending "exit e motivo"] [--unproven-ok "motivo"]
 *
 * `--sections` vazio = fluxo FULL-FILE (sem `--sections` no `--record-run` e
 * sem verify). `after-humanizer` recusa `--note` (exit 6, nada roda): nota não
 * prova o humanizador (#11609, restaurado no #13933 depois do #13889). Run em
 * que a Skill devolveu todo o escopo idêntico sai exit 2 (`--record-run`
 * recusou); seção única mantida de fato vai para `--write --unproven-ok` à mão,
 * fora do composto. `--clarice-no-suggestions` registra a
 * Clarice com `--note "Clarice sem sugestões"` (#11674): só quando ela rodou de
 * fato. `--clarice-rejected "motivo"` (#17635) é a Clarice que rodou e teve as
 * sugestões recusadas: registrado como tal nas seções do escopo que saíram
 * idênticas. `--clarice-pending` é a Clarice fora do ar (#13848), com o desfecho
 * obrigatório; `--clarice-unavailable` é o mesmo registro com o desfecho
 * opcional (#14957). Registro da Clarice recusado por `noop_without_note`
 * (pre = post sem nota) sai com `hint` citando as duas saídas legítimas.
 *
 * Verify falho trava o selo (#15262): o `after-humanizer` grava o veredito do
 * verify em `_internal/.stage4-reseal-verify.json` (o `prepare` apaga). O
 * `seal` lê esse arquivo e recusa (exit 8, nada roda) as seções em que o verify
 * falhou; o bypass explícito é `--unproven-ok "<motivo>"`, repassado ao
 * `--write` com `--unproven-ok-section` nomeando só essas seções.
 *
 * Saída: uma linha JSON no stdout. Exit codes:
 *   prepare:          0 = pronto (`state`: `sealed` nada a fazer, `changed`,
 *                     `sentinel-missing` → fluxo full-file); 1 = erro do check
 *   after-humanizer:  0 = ok (com `scope_warning` se o humanizador mexeu fora
 *                     do escopo, #3446); 2 = `--record-run` recusou;
 *                     3 = verify acusou seção-alvo não tocada (`untouchedTargets`);
 *                     7 = o verify falhou sem veredito (erro de uso/I/O dele, sem
 *                     `untouchedTargets` nem `unexpectedChanges`, texto em
 *                     `verify_error`): NUNCA é "rode o humanizador de novo"
 *   seal:             0 = selado e limpo; 2 = registro da Clarice recusado;
 *                     3 = `--write` recusou (exit do filho em `steps`);
 *                     4 = lint GATE-BLOCKING do 6.7 falhou; 5 = `--check` final ≠ 0;
 *                     8 = o último `after-humanizer` falhou no verify (exit 3/7)
 *                     numa seção do selo e não veio `--unproven-ok` (#15262)
 *   qualquer:         6 = erro de uso ou de I/O deste script
 */

import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { realExec, parseStepJson, type ExecFn, type StepResult } from "./stage-0-run.ts";
refuseDryRunEntrypoint(import.meta.url, "stage4-social-reseal.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const PRE_SNAPSHOT = "_internal/.stage4-pre-scoped-humanize.md";
export const POST_HUMANIZER_SNAPSHOT = "_internal/03-social-post-humanizador.md";
export const STAGE2_PRE_HUMANIZER = "_internal/03-social-pre-humanizador.md";
export const CLARICE_NO_SUGGESTIONS_NOTE = "Clarice sem sugestões";
/** Veredito do último verify do `after-humanizer`, lido pelo `seal` (#15262). */
export const VERIFY_STATE = "_internal/.stage4-reseal-verify.json";

/**
 * `ok` = verify passou (ou fluxo full-file, sem verify); `untouched` = exit 3
 * (seções em `untouched_targets`); `no-verdict` = exit 7 (nenhuma seção provada).
 */
export interface VerifyState {
  verdict: "ok" | "untouched" | "no-verdict";
  sections: string[];
  untouched_targets: string[];
}

/** Lints do passo 6.7; `blocking` = GATE-BLOCKING por exit 1 (#4636, #4505 item 2). */
export const SEAL_LINTS: ReadonlyArray<{ check: string; blocking: boolean }> = [
  { check: "humanizer-section-coverage", blocking: false },
  { check: "relative-time", blocking: false },
  { check: "linkedin-schema", blocking: false },
  { check: "platform-headers-unicos", blocking: false },
  { check: "no-antithesis-reveal", blocking: true },
  { check: "no-trailing-editorial-hook", blocking: true },
  { check: "no-xml-artifacts", blocking: true },
];

export interface StepRun {
  step: string;
  code: number;
  /** stdout+stderr do passo, só quando ≠ 0 ou quando o texto é o que o playbook lê. */
  output?: string;
  skipped?: string;
}

export interface ResealDeps {
  exec: ExecFn;
  exists: (path: string) => boolean;
  copyFile: (from: string, to: string) => void;
  /** `undefined` = arquivo ausente. */
  readText: (path: string) => string | undefined;
  writeText: (path: string, text: string) => void;
  /** Apaga sem erro se o arquivo não existe. */
  remove: (path: string) => void;
}

function out(r: StepResult): string {
  return [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join("\n");
}

function step(name: string, r: StepResult, always = false): StepRun {
  return r.code === 0 && !always ? { step: name, code: 0 } : { step: name, code: r.code, output: out(r) };
}

const HUMANIZER = "scripts/check-humanizer-social.ts";

// ---------------------------------------------------------------------------
// prepare
// ---------------------------------------------------------------------------

export interface PrepareReport {
  state: "sealed" | "changed" | "sentinel-missing" | "error";
  flow?: "scoped" | "full-file";
  changed_sections: string[];
  snapshot?: string;
  check: StepRun;
  exit: number;
}

export function runPrepare(editionDir: string, deps: ResealDeps): PrepareReport {
  // Ciclo novo: o veredito do verify anterior não vale mais (#15262).
  deps.remove(join(editionDir, VERIFY_STATE));
  const r = deps.exec(HUMANIZER, ["--check", "--edition-dir", editionDir]);
  const check = step("check", r, r.code !== 0);
  if (r.code === 0) return { state: "sealed", changed_sections: [], check, exit: 0 };
  let flow: "scoped" | "full-file";
  let changed: string[] = [];
  let state: PrepareReport["state"];
  if (r.code === 2) {
    const parsed = parseStepJson<{ legacy?: boolean; changed_sections?: string[] }>(r.stdout);
    if (!parsed) return { state: "error", changed_sections: [], check, exit: 1 };
    state = "changed";
    flow = parsed.legacy === true ? "full-file" : "scoped";
    changed = parsed.changed_sections ?? [];
  } else if (r.code === 1 && r.stderr.includes("sentinel ausente")) {
    state = "sentinel-missing";
    flow = "full-file";
  } else {
    return { state: "error", changed_sections: [], check, exit: 1 };
  }
  const snapshot = join(editionDir, PRE_SNAPSHOT);
  deps.copyFile(join(editionDir, "03-social.md"), snapshot);
  return { state, flow, changed_sections: changed, snapshot, check, exit: 0 };
}

// ---------------------------------------------------------------------------
// after-humanizer
// ---------------------------------------------------------------------------

export interface AfterHumanizerReport {
  steps: StepRun[];
  untouched_targets: string[];
  scope_warning?: string[];
  /** Exit 7: o verify falhou sem veredito (erro de uso ou de I/O do verify). */
  verify_error?: string;
  exit: number;
}

export function runAfterHumanizer(
  editionDir: string,
  opts: { sections: string[] },
  deps: ResealDeps,
): AfterHumanizerReport {
  const social = join(editionDir, "03-social.md");
  const pre = join(editionDir, PRE_SNAPSHOT);
  const post = join(editionDir, POST_HUMANIZER_SNAPSHOT);
  const steps: StepRun[] = [];
  // Aviso apenas (#13427): o texto vai para o resumo do gate.
  steps.push(step("no-unanchored-opening", deps.exec("scripts/lint-social-md.ts", ["--check", "no-unanchored-opening", "--md", social])));
  deps.copyFile(social, post);

  const recordArgs = ["--record-run", "--step", "humanizador", "--pre", pre, "--post", post];
  if (opts.sections.length) recordArgs.push("--sections", opts.sections.join(","));
  recordArgs.push("--edition-dir", editionDir);
  const rec = deps.exec(HUMANIZER, recordArgs);
  steps.push(step("record-run-humanizador", rec));
  if (rec.code !== 0) return { steps, untouched_targets: [], exit: 2 };

  const stateFile = join(editionDir, VERIFY_STATE);
  const save = (s: VerifyState) => deps.writeText(stateFile, JSON.stringify(s));
  if (!opts.sections.length) {
    save({ verdict: "ok", sections: [], untouched_targets: [] });
    return { steps, untouched_targets: [], exit: 0 };
  }
  const verifyArgs = ["--pre", pre, "--post", post, "--sections", opts.sections.join(",")];
  const v = deps.exec("scripts/verify-scoped-humanization.ts", verifyArgs);
  steps.push(step("verify-scoped-humanization", v));
  const parsed = parseStepJson<{ untouchedTargets?: string[]; unexpectedChanges?: string[] }>(v.stdout) ?? {};
  const untouched = parsed.untouchedTargets ?? [];
  const unexpected = parsed.unexpectedChanges ?? [];
  if (v.code !== 0 && untouched.length > 0) {
    save({ verdict: "untouched", sections: opts.sections, untouched_targets: untouched });
    return { steps, untouched_targets: untouched, exit: 3 };
  }
  if (v.code !== 0 && unexpected.length === 0) {
    // Sem veredito: erro de uso/I/O do verify, nunca "alvo não tocado" (exit 3).
    save({ verdict: "no-verdict", sections: opts.sections, untouched_targets: [] });
    return { steps, untouched_targets: [], verify_error: out(v) || `verify saiu ${v.code} sem saída`, exit: 7 };
  }
  save({ verdict: "ok", sections: opts.sections, untouched_targets: [] });
  return { steps, untouched_targets: [], ...(unexpected.length ? { scope_warning: unexpected } : {}), exit: 0 };
}

// ---------------------------------------------------------------------------
// seal
// ---------------------------------------------------------------------------

export interface SealOptions {
  reason: string;
  sections: string[];
  /** Clarice fora do ar (#13848): o desfecho vira `--detail`; `""` = sem desfecho (#14957). */
  claricePending?: string;
  clariceNoSuggestions?: boolean;
  /** #17635: a Clarice rodou e as sugestões foram recusadas (motivo). */
  clariceRejected?: string;
  /**
   * Bypass explícito do verify falho (#15262): vira `--unproven-ok` do
   * `--write`, com `--unproven-ok-section` nas seções que o verify não provou.
   */
  unprovenOk?: string;
}

export interface SealReport {
  steps: StepRun[];
  /** Lints informativos do 6.7 que acusaram algo (vão ao resumo do gate). */
  warnings: string[];
  /** Próximo passo quando o registro da Clarice recusou (#14957). */
  hint?: string;
  /** Seções do selo que o último verify não provou (#15262). */
  unproven_sections?: string[];
  exit: number;
}

/**
 * #15262: seções do selo que o último `after-humanizer` não provou. Selo sem
 * `--sections` (full-file) cobre todas. Estado ausente = nada a barrar (o
 * `prepare` apaga o arquivo; fluxo full-file ou verify ok gravam `ok`).
 */
export function unprovenSealSections(state: VerifyState | undefined, sealSections: string[]): string[] {
  if (!state || state.verdict === "ok") return [];
  const failed = state.verdict === "untouched" ? state.untouched_targets : state.sections;
  if (!sealSections.length) return [...failed];
  return failed.filter((s) => sealSections.includes(s));
}

export function readVerifyState(editionDir: string, deps: ResealDeps): VerifyState | undefined {
  const file = join(editionDir, VERIFY_STATE);
  const raw = deps.readText(file);
  if (raw === undefined) return undefined;
  let parsed: Partial<VerifyState>;
  try {
    parsed = JSON.parse(raw) as Partial<VerifyState>;
  } catch {
    throw new Error(`${VERIFY_STATE} ilegível; rode o after-humanizer de novo`);
  }
  if (parsed.verdict !== "ok" && parsed.verdict !== "untouched" && parsed.verdict !== "no-verdict") {
    throw new Error(`${VERIFY_STATE} sem veredito válido; rode o after-humanizer de novo`);
  }
  return {
    verdict: parsed.verdict,
    sections: Array.isArray(parsed.sections) ? parsed.sections : [],
    untouched_targets: Array.isArray(parsed.untouched_targets) ? parsed.untouched_targets : [],
  };
}

export const UNPROVEN_SEAL_HINT =
  "O último after-humanizer falhou no verify nessas seções (exit 3/7): re-rode a Skill nelas e o after-humanizer. " +
  'Seção que o humanizador manteve de fato: repita o seal com --unproven-ok "<motivo>" (#15262).';

/**
 * #14957: com a Clarice fora do ar, o `seal` sem flag cai no `--record-run
 * --step clarice` com pre = post e o filho recusa (`noop_without_note`). A
 * saída que o filho sugere (`--note`) afirmaria que ela rodou; a certa é a
 * pendência. Esta dica diz as duas.
 */
export const CLARICE_NOOP_HINT =
  "Registro da Clarice recusado: --pre e --post idênticos (noop_without_note). " +
  "Clarice fora do ar: repita o seal com --clarice-unavailable [\"<exit e motivo>\"] (grava a pendência, #13848) " +
  "e não use --note. Clarice rodou e não sugeriu nada: --clarice-no-suggestions (#11674). " +
  'Sugeriu e tudo foi recusado: --clarice-rejected "<motivo>" (#17635).';

export function runSeal(editionDir: string, opts: SealOptions, deps: ResealDeps): SealReport {
  const social = join(editionDir, "03-social.md");
  const post = join(editionDir, POST_HUMANIZER_SNAPSHOT);
  const steps: StepRun[] = [];
  const warnings: string[] = [];

  // #15262: verify falho não vira selo em silêncio.
  const unproven = unprovenSealSections(readVerifyState(editionDir, deps), opts.sections);
  const bypass = opts.unprovenOk?.trim();
  if (unproven.length && !bypass) {
    return { steps, warnings, unproven_sections: unproven, hint: UNPROVEN_SEAL_HINT, exit: 8 };
  }

  let clariceArgs: string[];
  if (opts.claricePending !== undefined) {
    clariceArgs = ["--record-clarice-pending", "--reason", "clarice_unavailable"];
    if (opts.claricePending.trim()) clariceArgs.push("--detail", opts.claricePending);
    if (opts.sections.length) clariceArgs.push("--sections", opts.sections.join(","));
  } else {
    clariceArgs = ["--record-run", "--step", "clarice", "--pre", post, "--post", social];
    // #17350: sem --sections o registro cobre o arquivo inteiro, inclusive seção em que a Clarice não rodou.
    if (opts.sections.length) clariceArgs.push("--sections", opts.sections.join(","));
    if (opts.clariceNoSuggestions) clariceArgs.push("--note", CLARICE_NO_SUGGESTIONS_NOTE);
    if (opts.clariceRejected) clariceArgs.push("--clarice-rejected", opts.clariceRejected);
  }
  clariceArgs.push("--edition-dir", editionDir);
  const c = deps.exec(HUMANIZER, clariceArgs);
  steps.push(step(opts.claricePending !== undefined ? "record-clarice-pending" : "record-run-clarice", c));
  // #16033: seção mantida idêntica pelo humanizador não tem prova, e o registro da
  // pendência recusa (`nothing_to_record`). Com `--unproven-ok` e `--sections`, o
  // `--write` aceita essas seções e grava a pendência da Clarice nelas.
  // #16056: só vale para as seções que o verify marcou como mantidas idênticas
  // (`untouched_targets`, pré = pós). Seção do `--sections` sem registro do
  // humanizador não entra: continua barrada pelo `--write`.
  const verifyState = readVerifyState(editionDir, deps);
  const keptIdentical =
    verifyState?.verdict === "untouched" ? unproven.filter((s) => verifyState.untouched_targets.includes(s)) : [];
  if (
    c.code !== 0 &&
    opts.claricePending !== undefined &&
    bypass &&
    opts.sections.length > 0 &&
    keptIdentical.length > 0 &&
    out(c).includes("nothing_to_record")
  ) {
    // segue: `keptIdentical` já está em `unproven`, que vai para o `--write`.
  } else if (c.code !== 0) {
    const noop = opts.claricePending === undefined && !opts.clariceNoSuggestions && !opts.clariceRejected && out(c).includes("noop_without_note");
    return { steps, warnings, ...(noop ? { hint: CLARICE_NOOP_HINT } : {}), exit: 2 };
  }

  const writeArgs = ["--write", "--bypass-reason", opts.reason];
  const unprovenAll = unproven;
  if (unprovenAll.length && bypass) {
    writeArgs.push("--unproven-ok", bypass, "--unproven-ok-section", unprovenAll.join(","));
    // #16033: Clarice fora do ar + seção aceita sem prova → pendência no rastro.
    if (opts.claricePending !== undefined) {
      writeArgs.push("--clarice-unavailable", opts.claricePending.trim() || "Clarice indisponível");
    }
  }
  writeArgs.push("--edition-dir", editionDir);
  const w = deps.exec(HUMANIZER, writeArgs);
  steps.push(step("write", w));
  if (w.code !== 0) return { steps, warnings, exit: 3 };

  let blockingFailed = false;
  for (const lint of SEAL_LINTS) {
    let args: string[];
    if (lint.check === "humanizer-section-coverage") {
      const stage2Pre = join(editionDir, STAGE2_PRE_HUMANIZER);
      if (!deps.exists(stage2Pre)) {
        steps.push({ step: lint.check, code: 0, skipped: `${STAGE2_PRE_HUMANIZER} ausente` });
        continue;
      }
      // #3947: contra o snapshot pós-humanizador, nunca o 03-social.md final.
      args = ["--check", lint.check, "--pre", stage2Pre, "--md", deps.exists(post) ? post : social];
    } else {
      args = ["--check", lint.check, "--md", social];
    }
    const r = deps.exec("scripts/lint-social-md.ts", args);
    steps.push(step(lint.check, r));
    if (r.code !== 0) {
      if (lint.blocking) blockingFailed = true;
      else warnings.push(lint.check);
    }
  }
  if (blockingFailed) return { steps, warnings, exit: 4 };

  const k = deps.exec(HUMANIZER, ["--check", "--edition-dir", editionDir]);
  steps.push(step("check", k));
  return { steps, warnings, exit: k.code === 0 ? 0 : 5 };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function realDeps(rootDir: string = ROOT): ResealDeps {
  return {
    exec: realExec(rootDir),
    exists: existsSync,
    copyFile: copyFileSync,
    readText: (p) => (existsSync(p) ? readFileSync(p, "utf8") : undefined),
    writeText: (p, t) => writeFileSync(p, t),
    remove: (p) => rmSync(p, { force: true }),
  };
}

function splitSections(v: string | undefined): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

const USAGE =
  "Uso: stage4-social-reseal.ts prepare|after-humanizer|seal --edition-dir DIR " +
  "[--sections a,b] [--reason M] [--clarice-no-suggestions | --clarice-rejected M | --clarice-unavailable [D] | --clarice-pending D] [--unproven-ok M]";

export function main(argv: string[], deps: ResealDeps = realDeps()): number {
  const { values, flags, positional } = parseArgs(argv);
  const cmd = positional[0];
  const dirArg = values["edition-dir"];
  if (!cmd || !dirArg) {
    console.error(USAGE);
    return 6;
  }
  const editionDir = resolve(dirArg);
  const sections = splitSections(values["sections"]);
  try {
    if (cmd === "prepare") {
      const r = runPrepare(editionDir, deps);
      console.log(JSON.stringify(r));
      return r.exit;
    }
    if (cmd === "after-humanizer") {
      if (values["note"] !== undefined || flags.has("note")) {
        console.error(
          "after-humanizer não aceita --note: nota não prova o humanizador (#11609, #13933). " +
            'Re-rode a Skill no escopo; seção única que ela manteve vai para --write --unproven-ok "<motivo>".',
        );
        return 6;
      }
      const r = runAfterHumanizer(editionDir, { sections }, deps);
      console.log(JSON.stringify(r));
      return r.exit;
    }
    if (cmd === "seal") {
      const reason = values["reason"];
      const pendingArg = values["clarice-pending"];
      // #14957: flag sem valor (desfecho opcional) ou com o desfecho como valor.
      const unavailable = flags.has("clarice-unavailable") || values["clarice-unavailable"] !== undefined;
      if (!reason) {
        console.error("seal exige --reason (vai como --bypass-reason do --write).");
        return 6;
      }
      const rejectedArg = values["clarice-rejected"];
      const rejected = flags.has("clarice-rejected") || rejectedArg !== undefined;
      const modes = [pendingArg !== undefined || flags.has("clarice-pending"), unavailable, flags.has("clarice-no-suggestions"), rejected];
      if (modes.filter(Boolean).length > 1) {
        console.error("--clarice-pending, --clarice-unavailable, --clarice-no-suggestions e --clarice-rejected são exclusivos.");
        return 6;
      }
      if (rejected && !rejectedArg?.trim()) {
        console.error('--clarice-rejected exige o motivo: --clarice-rejected "<motivo>" (#17635).');
        return 6;
      }
      if (flags.has("clarice-pending")) {
        console.error(
          "--clarice-pending exige o desfecho (exit e motivo do stderr). Sem desfecho em mãos: --clarice-unavailable (#14957).",
        );
        return 6;
      }
      if (flags.has("unproven-ok") || (values["unproven-ok"] !== undefined && !values["unproven-ok"].trim())) {
        console.error('--unproven-ok exige o motivo: --unproven-ok "<motivo>" (#15262).');
        return 6;
      }
      const pending = unavailable ? (values["clarice-unavailable"] ?? "") : pendingArg;
      const r = runSeal(
        editionDir,
        {
          reason,
          sections,
          claricePending: pending,
          clariceNoSuggestions: flags.has("clarice-no-suggestions"),
          clariceRejected: rejectedArg?.trim(),
          unprovenOk: values["unproven-ok"],
        },
        deps,
      );
      console.log(JSON.stringify(r));
      if (r.hint) console.error(`[stage4-social-reseal] ${r.hint}`);
      return r.exit;
    }
  } catch (e) {
    console.error(`[stage4-social-reseal] ERRO: ${(e as Error).message}`);
    return 6;
  }
  console.error(USAGE);
  return 6;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
