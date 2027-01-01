#!/usr/bin/env npx tsx
/**
 * lint-annual-draft.ts (#7569) — Etapa 2b/4c da `/diaria-anual`.
 *
 * Duas camadas, como no lint do mensal (#423 + guardrail #2794):
 *
 *   - **Advisory (exit 0):** tetos de caracteres por bloco. Passar do teto é
 *     um aviso que vai pro resumo do gate, não um bloqueio.
 *   - **Crítico (exit 1):** o que faria a edição sair QUEBRADA. Simula o
 *     render final com imagens fictícias e reprova se um label não foi
 *     reconhecido, se algum tema sairia sem imagem, se o N de temas está
 *     fora de 3–8, se uma seção proibida (Use Melhor, Radar, "É IA?", "O que mudou")
 *     apareceu, ou se o bloco de aniversário está no lugar errado para o
 *     tipo de rodada.
 *
 * Uso:
 *   npx tsx scripts/lint-annual-draft.ts --slug 2026-aniversario
 *   npx tsx scripts/lint-annual-draft.ts --draft caminho/draft.md --tipo aniversario [--raw-destaques caminho/raw-destaques.json]
 *
 * #13105 item 3: também reprova o `wrong_value` do erro intencional de uma
 * edição do período que reapareça no texto final (as edições saem do
 * `raw-destaques.json`; com `--draft` sem `--raw-destaques` o guard fica sem
 * insumo e só avisa).
 *
 * Modo curto (#18120): `--curto --slug 2026-janeiro` confere só o e-mail curto
 * (`email-curto.json` + temas e datas da série), sem ler o `draft.md`.
 *
 * Exit codes: 0 íntegro · 1 falha crítica · 2 draft não encontrado.
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { annualPaths } from "./lib/anual/annual-paths.ts";
import { parseAnnualDraft, themeCharCount, textCharCount, FORBIDDEN_LABELS, type AnnualDraft } from "./lib/anual/annual-parse.ts";
import { renderAnnualEmail } from "./lib/anual/annual-render.ts";
import { lintEmailCurto, parseEmailCurtoTexto } from "./lib/anual/annual-email-curto.ts";
import { serieAgenda } from "./lib/diaria/serie-vertical.ts";
import { tipoFromSlug, type AnnualTipo } from "./lib/anual/annual-window.ts";
import {
  editionsFromRawDestaques,
  findDraftIntentionalErrorLeaks,
  formatIntentionalErrorAdvisory,
  formatIntentionalErrorLeaks,
  loadWindowIntentionalErrors,
  type IntentionalErrorPair,
} from "./lib/intentional-error-scrub.ts"; // #13105 item 3

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Tetos por bloco — advisory. Ver `context/templates/newsletter-anual.md`. */
export const LIMITS = {
  // 1.500 = o teto do D1 da mensal (decisão do editor, 12/09/2026): o tema
  // anual cobre mais tempo, mas não precisa de mais texto pra ser lido.
  theme: 1500,
  predictions: 2000,
  anniversary: 1500,
} as const;

export const MIN_THEMES = 3;
/** 8 desde o #18179. O `analyst-anual` propõe até 7; o 8º entra só a pedido do editor. */
export const MAX_THEMES = 8;

export interface LintAnnualResult {
  ok: boolean;
  themes: number;
  errors: string[];
  warnings: string[];
  render: { imageCount: number; missingImages: number[] };
}

export function lintAnnualDraft(
  md: string,
  tipo: AnnualTipo,
  opts: { intentionalErrors?: readonly IntentionalErrorPair[] } = {},
): LintAnnualResult {
  const draft: AnnualDraft = parseAnnualDraft(md);
  const errors: string[] = [];
  const warnings: string[] = [...draft.warnings];

  // ── Crítico: erro intencional de edição do período (#13105 item 3) ──
  // O insumo já vem limpo do collect-annual (#13051); isto confere o texto
  // FINAL do writer-anual. Valor ambíguo (número, palavra curta) só avisa.
  if (opts.intentionalErrors && opts.intentionalErrors.length > 0) {
    const { blocking, advisory } = findDraftIntentionalErrorLeaks(md, opts.intentionalErrors);
    if (blocking.length > 0) errors.push(formatIntentionalErrorLeaks(blocking, "draft.md"));
    if (advisory.length > 0) warnings.push(formatIntentionalErrorAdvisory(advisory, "draft.md"));
  }

  // ── Crítico: labels reconhecidos ────────────────────────────────────
  for (const w of draft.warnings) {
    if (w.startsWith("label não reconhecido")) {
      errors.push(
        `${w} — o render não sabe onde essa seção começa; confira o negrito do label ou remova a seção.`,
      );
    }
  }

  // ── Crítico: seções que a anual não tem ─────────────────────────────
  for (const label of draft.labels) {
    const upper = label.toUpperCase();
    if (FORBIDDEN_LABELS.some((f) => upper.startsWith(f))) {
      errors.push(`seção "${label}" não existe na edição anual (decisão do editor, 07/09/2026)`);
    }
  }

  // ── Crítico: N de temas ─────────────────────────────────────────────
  if (draft.themes.length < MIN_THEMES || draft.themes.length > MAX_THEMES) {
    errors.push(
      `${draft.themes.length} tema(s) — a anual tem entre ${MIN_THEMES} e ${MAX_THEMES}. ` +
        `Se o material do período não sustenta ${MIN_THEMES}, o problema é a coleta, não o texto.`,
    );
  }
  const expected = draft.themes.map((_, i) => i + 1);
  const got = draft.themes.map((t) => t.index);
  if (JSON.stringify(expected) !== JSON.stringify(got)) {
    errors.push(`numeração dos temas fora de sequência: ${got.join(",")} (esperado ${expected.join(",")})`);
  }

  // ── Crítico: bloco de aniversário no lugar certo ────────────────────
  if (tipo === "aniversario" && !draft.anniversary) {
    errors.push("rodada de aniversário sem bloco ANIVERSÁRIO");
  }
  if (tipo === "janeiro" && draft.anniversary) {
    errors.push("rodada de janeiro não leva bloco ANIVERSÁRIO — remova a seção");
  }
  // ── Crítico: sonda de render ────────────────────────────────────────
  // Imagens fictícias: na Etapa 2 as reais ainda não existem, e o que se está
  // testando é se o RENDER as colocaria, não se elas já foram geradas.
  const probeImages = Object.fromEntries(draft.themes.map((t) => [t.index, `https://exemplo.invalid/${t.index}.jpg`]));
  const render = renderAnnualEmail(draft, {
    windowLabel: "sonda",
    tipo,
    images: probeImages,
  });
  if (draft.themes.length > 0 && render.imageCount < draft.themes.length) {
    errors.push(
      `sonda de render: ${render.imageCount} <img> para ${draft.themes.length} temas — ` +
        `a edição sairia com tema sem imagem.`,
    );
  }
  warnings.push(...render.warnings);

  // ── Advisory: tetos de caracteres ───────────────────────────────────
  for (const theme of draft.themes) {
    const n = themeCharCount(theme);
    if (n > LIMITS.theme) warnings.push(`TEMA ${theme.index}: ${n} chars (teto ${LIMITS.theme})`);
    if (theme.paragraphs.length === 0) warnings.push(`TEMA ${theme.index}: sem parágrafo de corpo`);
  }
  // #7587 item 3: mesmo desconto de URL que `themeCharCount` já aplica —
  // sem ele, o relink (#7587 item 2) infla a contagem só pelo comprimento
  // das URLs, que ninguém lê (medido na 1ª rodada: 3.670 chars pós-relink
  // contra 2.705 antes, mesmo texto).
  const predictionsChars = textCharCount(draft.predictions);
  if (predictionsChars > LIMITS.predictions) {
    warnings.push(`PREVISÕES: ${predictionsChars} chars (teto ${LIMITS.predictions})`);
  }
  if (draft.anniversary && draft.anniversary.length > LIMITS.anniversary) {
    warnings.push(`ANIVERSÁRIO: ${draft.anniversary.length} chars (teto ${LIMITS.anniversary})`);
  }

  // ── Advisory: blocos vazios que o template pede ─────────────────────
  if (!draft.predictions) warnings.push('seção "PREVISÕES" ausente ou vazia');
  if (draft.subjects.length < 3) warnings.push(`ASSUNTO com ${draft.subjects.length} opção(ões) — o template pede 3`);

  return {
    ok: errors.length === 0,
    themes: draft.themes.length,
    errors,
    warnings,
    render: { imageCount: render.imageCount, missingImages: render.missingImages },
  };
}

export function main(argv: string[] = process.argv.slice(2), rootDir: string = ROOT): void {
  const args = parseCliArgs(argv);
  const log = (m: string) => process.stderr.write(`[lint-annual-draft] ${m}\n`);

  let draftPath: string;
  let tipo: AnnualTipo;
  // #13105 item 3: de onde vêm as edições do período para o guard do erro intencional.
  let rawDestaquesPath: string | null = null;

  if (args.values.curto !== undefined || argv.some((a) => a.startsWith("--curto="))) {
    log("`--curto` não recebe valor.");
    process.exitCode = 2;
    return;
  }
  if (hasFlag(argv, "curto")) {
    const slug = args.values.slug;
    const paths = slug ? annualPaths(slug, resolve(rootDir, "data/annual")) : null;
    if (!slug || !paths || !existsSync(paths.emailCurto)) {
      log("uso: --curto --slug 2026-janeiro, com email-curto.json na pasta da edição");
      process.exitCode = 2;
      return;
    }
    const config = JSON.parse(readFileSync(resolve(rootDir, "platform.config.json"), "utf8"));
    const errors = lintEmailCurto(
      parseEmailCurtoTexto(readFileSync(paths.emailCurto, "utf8")),
      serieAgenda(config, `retrospectiva-${slug.slice(0, 4)}`),
    );
    process.stdout.write(JSON.stringify({ ok: errors.length === 0, errors }, null, 2) + "\n");
    for (const e of errors) log(`ERRO: ${e}`);
    if (errors.length > 0) process.exitCode = 1;
    return;
  }

  if (args.values.slug) {
    const slug = args.values.slug;
    const paths = annualPaths(slug, resolve(rootDir, "data/annual"));
    draftPath = paths.draft;
    rawDestaquesPath = paths.rawDestaques;
    tipo = tipoFromSlug(slug);
  } else if (args.values.draft) {
    draftPath = resolve(args.values.draft);
    tipo = (args.values.tipo as AnnualTipo) ?? "janeiro";
    rawDestaquesPath = args.values["raw-destaques"] ? resolve(args.values["raw-destaques"]) : null;
  } else {
    log("uso: --slug 2026-aniversario | --draft <caminho> [--tipo aniversario|janeiro] [--raw-destaques <caminho>]");
    process.exitCode = 2;
    return;
  }

  if (!existsSync(draftPath)) {
    log(`draft não encontrado: ${draftPath}`);
    process.exitCode = 2;
    return;
  }

  const editions = rawDestaquesPath ? editionsFromRawDestaques(rawDestaquesPath) : [];
  if (editions.length === 0) {
    log("aviso: guard do erro intencional sem insumo (raw-destaques.json ausente ou sem edições, #13105).");
  }
  const intentionalErrors =
    editions.length > 0 ? loadWindowIntentionalErrors(resolve(rootDir, "data/editions"), editions) : [];
  const result = lintAnnualDraft(readFileSync(draftPath, "utf8"), tipo, { intentionalErrors });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");

  for (const w of result.warnings) log(`aviso: ${w}`);
  for (const e of result.errors) log(`ERRO: ${e}`);
  if (!result.ok) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) main();

