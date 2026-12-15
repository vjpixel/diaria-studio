/**
 * lint-social-md.ts (#602, #877)
 *
 * Valida regras invariáveis do `03-social.md`. Dois modos:
 *
 * 1. Default (sem `--check`): valida CTAs (#602)
 *    - LinkedIn CTA termina com `diar.ia.br` (sem `https://`, sem `.` final)
 *    - Facebook CTA termina com `https://diar.ia.br.` (com prefixo + ponto)
 *
 *    Regras opostas entre plataformas — agent confunde sem validação
 *    determinística.
 *
 * 2. `--check relative-time` (#877): valida timestamps relativos (defense-in-depth)
 *    - Detecta "hoje", "ontem", "há N dias", "esta semana", etc.
 *    - Posts vão pra fila com D+1+ delay; relativos envelhecem mal.
 *
 * 3. `--check no-xml-artifacts` (#4118 finding 2, #4077): tag de tool-call crua
 *    (`</content>`, `</invoke>`, `</function_calls>`) grudada no FIM do
 *    documento — mesmo backstop GATE-BLOCKING já aplicado a 02-reviewed.md
 *    via lint-newsletter-md.ts, reusando `scripts/lib/lint-checks/no-xml-artifacts.ts`.
 *
 * IMPORTANTE: o flag `--check relative-time` é OBRIGATÓRIO pra validação de
 * timestamps. SEM o flag, o lint só checa CTAs e ignora qualquer "hoje" /
 * "ontem" no MD. Se o orchestrator esquecer o flag, posts com timestamps
 * relativos passam pelo gate sem warning.
 *
 * Uso:
 *   # Default — checa CTAs
 *   npx tsx scripts/lint-social-md.ts --md data/editions/260505/03-social.md
 *
 *   # Modo relative-time — checa timestamps narrativos
 *   npx tsx scripts/lint-social-md.ts --check relative-time --md <path>
 *
 * Exit code:
 *   0 = ok
 *   1 = lint errors (bloqueia gate)
 *   2 = uso inválido
 *
 * #2833: as regras individuais de lint (cada `lint*`/`check*`) foram
 * extraídas pra scripts/lib/social-lint-rules.ts — movimentação pura,
 * re-exportadas abaixo pra manter compat com importadores existentes. Este
 * arquivo mantém só o parser de args e o runner/CLI (`main`).
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs as parseArgsStructured, isMainModule } from "./lib/cli-args.ts"; // #2834
import {
  type LintError,
  extractPlatformSection,
  parseDestaqueHeaders,
  lintLinkedinCTAs,
  lintFacebookCTAs,
  type LintResult,
  lintSocialMd,
  type RelativeTimeMatch,
  type RelativeTimeResult,
  lintRelativeTime,
  type LinkedinSchemaError,
  type LinkedinSchemaResult,
  lintLinkedinSchema,
  type LinkedinEmailCtaError,
  type LinkedinEmailCtaResult,
  lintLinkedinEmailCTA,
  lintInstagramEmailCTA,
  DIARIA_LINKEDIN_PAGE_SLUG,
  type LinkedinPageLinkError,
  type LinkedinPageLinkResult,
  lintLinkedinPageLink,
  CREDENTIAL_BIO_RE,
  type CredentialBioMatch,
  type CredentialBioResult,
  lintCredentialBio,
  type AntithesisRevealMatch,
  type AntithesisRevealResult,
  lintAntithesisReveal,
  type TrailingEditorialHookMatch,
  type TrailingEditorialHookResult,
  lintTrailingEditorialHook,
  type UnanchoredOpeningMatch,
  type UnanchoredOpeningResult,
  lintUnanchoredOpening,
  EDITORIAL_HOOK_TRIGGER_RE,
  type TrailingQuestionMatch,
  type TrailingQuestionResult,
  type PostPixelMatchResult,
  lintPostPixelMatchesD1,
  lastMeaningfulSentence,
  endsWithTrailingQuestion,
  lintTrailingQuestion,
  type PersonalPostDeixisMatch,
  type PersonalPostDeixisResult,
  lintPersonalPostNewsletterDeixis,
  type SectionCoverageResult,
  checkHumanizerSectionCoverage,
  type PlatformHeaderDuplicateError,
  type PlatformHeaderUniqueResult,
  lintPlatformHeadersUnique,
  extractSocialSections,
  computeSectionHashes,
  type ScopedCoverageResult,
  checkScopedHumanizerCoverage,
  isFailSoftSocialSection,
  isCardsSection,
  lintUseMelhorFailSoft,
} from "./lib/social-lint-rules.ts"; // #2833: extraído — movimentação pura
import {
  checkNoXmlArtifacts,
  type NoXmlArtifactsError,
  type NoXmlArtifactsReport,
} from "./lib/lint-checks/no-xml-artifacts.ts"; // #4118 finding 2 (#4077): mesmo backstop do lint-newsletter-md.ts, agora também em 03-social.md
import {
  checkBannedLexicon,
  type BannedLexiconError,
  type BannedLexiconReport,
} from "./lib/lint-checks/banned-lexicon.ts"; // #7260: mesmo backstop do lint-newsletter-md.ts, agora também em 03-social.md
import {
  checkCurtoXWeight,
  type CurtoXWeightError,
  type CurtoXWeightReport,
} from "./lib/lint-checks/curto-x-weight.ts"; // #10180: peso X (280) do # Curto, mesmo cálculo do prep-twitter-posts.ts

export type { LintError };
export { extractPlatformSection, parseDestaqueHeaders, lintLinkedinCTAs, lintFacebookCTAs };
export type { LintResult };
export { lintSocialMd };
export type { RelativeTimeMatch, RelativeTimeResult };
export { lintRelativeTime };
export type { LinkedinSchemaError, LinkedinSchemaResult };
export { lintLinkedinSchema };
export type { LinkedinEmailCtaError, LinkedinEmailCtaResult };
export { lintLinkedinEmailCTA, lintInstagramEmailCTA };
export { DIARIA_LINKEDIN_PAGE_SLUG };
export type { LinkedinPageLinkError, LinkedinPageLinkResult };
export { lintLinkedinPageLink };
export { CREDENTIAL_BIO_RE };
export type { CredentialBioMatch, CredentialBioResult };
export { lintCredentialBio };
export type { AntithesisRevealMatch, AntithesisRevealResult };
export { lintAntithesisReveal };
export type { TrailingEditorialHookMatch, TrailingEditorialHookResult };
export { lintTrailingEditorialHook };
export type { UnanchoredOpeningMatch, UnanchoredOpeningResult };
export { lintUnanchoredOpening };
export { EDITORIAL_HOOK_TRIGGER_RE };
export type { TrailingQuestionMatch, TrailingQuestionResult };
export type { PostPixelMatchResult };
export { lintPostPixelMatchesD1, lastMeaningfulSentence, endsWithTrailingQuestion, lintTrailingQuestion };
export type { PersonalPostDeixisMatch, PersonalPostDeixisResult };
export { lintPersonalPostNewsletterDeixis };
export type { SectionCoverageResult };
export { checkHumanizerSectionCoverage };
export type { PlatformHeaderDuplicateError, PlatformHeaderUniqueResult };
export { lintPlatformHeadersUnique };
export { extractSocialSections, computeSectionHashes };
export type { ScopedCoverageResult };
export { checkScopedHumanizerCoverage, isFailSoftSocialSection, lintUseMelhorFailSoft };
export { checkNoXmlArtifacts };
export type { NoXmlArtifactsError, NoXmlArtifactsReport };
export { checkBannedLexicon };
export type { BannedLexiconError, BannedLexiconReport };
export { checkCurtoXWeight };
export type { CurtoXWeightError, CurtoXWeightReport };

// ---------------------------------------------------------------------------
// #5416 — Modo agregador `--stage 4 --json`
// ---------------------------------------------------------------------------
//
// Mesmo tratamento dado a `lint-newsletter-md.ts` (#5416): agrega os checks
// que `.claude/agents/orchestrator-stage-4.md` §4c.2b dispara em invocações
// separadas de `lint-social-md.ts --check X --md 03-social.md` — todos
// GATE-BLOCKING (`process.exit(1)` quando o check falha, comportamento real
// hoje em cada bloco `--check` correspondente abaixo). Aditivo: os modos
// `--check X` continuam existindo e funcionando exatamente como antes.

export type SocialStageCheckSeverity = "gate-blocking" | "warn-only";

export interface SocialStageCheckResult {
  id: string;
  source_issue: string;
  severity: SocialStageCheckSeverity;
  ok: boolean;
  result: unknown;
}

export interface SocialStageLintReport {
  stage: 2 | 4;
  passed: boolean;
  checks: SocialStageCheckResult[];
}

type SocialPushCheckFn = (
  id: string,
  sourceIssue: string,
  severity: SocialStageCheckSeverity,
  ok: boolean,
  result: unknown,
) => void;

/**
 * Mesmo padrão defensivo de `runCheckSafely` em `lint-newsletter-md.ts`
 * (#5455 fix, review de #5416) — aplicado aqui por consistência mesmo com
 * superfície de exceção mais estreita (nenhum check abaixo faz JSON.parse
 * ou I/O externo além da leitura do próprio `md`, já guardada por
 * `existsSync`). Isola cada check para que uma exceção inesperada em um
 * deles não derrube o agregador inteiro nem engula o veredito dos demais.
 */
function runSocialCheckSafely<T extends { ok: boolean }>(
  push: SocialPushCheckFn,
  id: string,
  sourceIssue: string,
  severity: SocialStageCheckSeverity,
  fn: () => T,
): void {
  try {
    const result = fn();
    push(id, sourceIssue, severity, result.ok, result);
  } catch (err) {
    push(id, sourceIssue, "gate-blocking", false, {
      error: `exceção não tratada em ${id}: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/**
 * Roda os checks de `.claude/agents/orchestrator-stage-4.md` §4c.2b sobre
 * `{editionDir}/03-social.md` numa única chamada.
 */
export function runStage4SocialLintReport(editionDir: string): SocialStageLintReport {
  const mdPath = resolve(editionDir, "03-social.md");
  const checks: SocialStageCheckResult[] = [];
  const push = (
    id: string,
    sourceIssue: string,
    severity: SocialStageCheckSeverity,
    ok: boolean,
    result: unknown,
  ) => {
    checks.push({ id, source_issue: sourceIssue, severity, ok, result });
  };

  if (!existsSync(mdPath)) {
    push("md-exists", "#5416", "gate-blocking", false, {
      error: `arquivo não encontrado: ${mdPath}`,
    });
    return { stage: 4, passed: false, checks };
  }
  const md = readFileSync(mdPath, "utf8");

  runSocialCheckSafely(push, "post_pixel-matches-d1", "#1861", "gate-blocking", () =>
    lintPostPixelMatchesD1(md),
  );

  runSocialCheckSafely(push, "no-xml-artifacts", "#4077", "gate-blocking", () =>
    checkNoXmlArtifacts(md),
  );

  // #7260: léxico banido ("agentivo" → "agêntico") — GATE-BLOCKING, mesmo
  // backstop já aplicado a 02-reviewed.md (lint-newsletter-md.ts).
  runSocialCheckSafely(push, "banned-lexicon", "#7260", "gate-blocking", () =>
    checkBannedLexicon(md),
  );

  // #10180: cada post do `# Curto` (d1/d2/d3 e o `## um`) cabe nos 280 do X,
  // pelo mesmo peso do Stage 5 (prep-twitter-posts.ts). Sem isto o gate
  // aprovava um post que o Stage 5 depois pulava no X sem aviso (261014).
  runSocialCheckSafely(push, "curto-x-weight", "#10180", "gate-blocking", () =>
    checkCurtoXWeight(md),
  );

  // #2526/#4352: `lintAntithesisReveal`/`lintTrailingEditorialHook` sempre
  // retornam `ok: true` (são relatórios, não veredito) — o bloqueio é
  // decidido pelo CLI via `matches.length > 0`, mesma lógica replicada aqui.
  // Não usa `runSocialCheckSafely` (o `ok` do push diverge do `.ok` interno
  // do `result` de propósito — ver comentário acima; o helper genérico
  // assume que os dois coincidem) — try/catch explícito preserva o `result`
  // exatamente como a função pura retorna (contrato coberto por teste,
  // `test/lint-social-md-stage-json.test.ts`).
  try {
    const antithesis = lintAntithesisReveal(md);
    push(
      "no-antithesis-reveal",
      "#2526",
      "gate-blocking",
      antithesis.matches.length === 0,
      antithesis,
    );
  } catch (err) {
    push("no-antithesis-reveal", "#2526", "gate-blocking", false, {
      error: `exceção não tratada em no-antithesis-reveal: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  try {
    const editorialHook = lintTrailingEditorialHook(md);
    push(
      "no-trailing-editorial-hook",
      "#2658",
      "gate-blocking",
      editorialHook.matches.length === 0,
      editorialHook,
    );
  } catch (err) {
    push("no-trailing-editorial-hook", "#2658", "gate-blocking", false, {
      error: `exceção não tratada em no-trailing-editorial-hook: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const passed = checks.every((c) => c.severity !== "gate-blocking" || c.ok);
  return { stage: 4, passed, checks };
}

/**
 * Roda os checks de `.claude/agents/orchestrator-stage-2.md` §2c (cluster
 * pré-gate, depois de humanizar+Clarice) sobre `{editionDir}/03-social.md`
 * numa única chamada. **Não inclui** `platform-headers-unicos` (roda logo
 * após o merge, ANTES do humanizador — ponto distinto, não faz parte deste
 * cluster) nem `humanizer-section-coverage` (precisa de `--pre`, um snapshot
 * por invocação do humanizador — não é um check independente do estado atual
 * do arquivo, não cabe num agregador sem argumento extra).
 *
 * Severity espelha a prosa do playbook (não o exit code do CLI — TODOS os
 * `--check` abaixo fazem `process.exit(1)` em qualquer violação; a distinção
 * gate-blocking/warn-only é sobre o que o ORCHESTRATOR faz a seguir):
 * `linkedin-schema` e `no-email-cta-instagram` re-disparam o `social-writer`
 * automaticamente (gate-blocking); `relative-time`, `no-trailing-question` e
 * `personal-post-no-newsletter-deixis` são mostrados no gate como aviso e o
 * editor decide se reescreve (warn-only, prosa explícita "não bloquear
 * automaticamente — editor decide" nos 3 casos). `use-melhor-um-fail-soft`
 * (#9619) é warn-only: reporta o que `linkedin-schema`/`no-credential-bio`
 * acham no `## um` (4º post, fail-soft) sem derrubar `passed`.
 */
export function runStage2SocialLintReport(editionDir: string): SocialStageLintReport {
  const mdPath = resolve(editionDir, "03-social.md");
  const checks: SocialStageCheckResult[] = [];
  const push = (
    id: string,
    sourceIssue: string,
    severity: SocialStageCheckSeverity,
    ok: boolean,
    result: unknown,
  ) => {
    checks.push({ id, source_issue: sourceIssue, severity, ok, result });
  };

  if (!existsSync(mdPath)) {
    push("md-exists", "#5416", "gate-blocking", false, {
      error: `arquivo não encontrado: ${mdPath}`,
    });
    return { stage: 2, passed: false, checks };
  }
  const md = readFileSync(mdPath, "utf8");

  runSocialCheckSafely(push, "relative-time", "#877", "warn-only", () => lintRelativeTime(md));

  runSocialCheckSafely(push, "linkedin-schema", "#595", "gate-blocking", () =>
    lintLinkedinSchema(md),
  );

  runSocialCheckSafely(push, "no-email-cta-instagram", "#2486", "gate-blocking", () =>
    lintInstagramEmailCTA(md),
  );

  runSocialCheckSafely(push, "no-trailing-question", "#1762", "warn-only", () =>
    lintTrailingQuestion(md),
  );

  runSocialCheckSafely(
    push,
    "personal-post-no-newsletter-deixis",
    "#2148",
    "warn-only",
    () => lintPersonalPostNewsletterDeixis(md),
  );

  // #9619: violações do `## um` (4º post USE MELHOR) não derrubam
  // `linkedin-schema` (fail-soft) — aparecem aqui como aviso.
  runSocialCheckSafely(push, "use-melhor-um-fail-soft", "#9619", "warn-only", () =>
    lintUseMelhorFailSoft(md),
  );

  // #10180: mesmo check do Stage 4, já no Stage 2 — o `# Curto` acabou de ser
  // escrito pelo social-curto e é aqui que encurtar custa menos.
  runSocialCheckSafely(push, "curto-x-weight", "#10180", "gate-blocking", () =>
    checkCurtoXWeight(md),
  );

  // #13427: 1ª frase de legenda/card sem antecedente ("O estudo parte de...").
  // Relatório (`ok: true` sempre) — o aviso vem de `matches`, como nos checks
  // acima; warn-only no início (#7401), o editor decide a reescrita.
  try {
    const unanchored = lintUnanchoredOpening(md);
    push("no-unanchored-opening", "#13427", "warn-only", unanchored.matches.length === 0, unanchored);
  } catch (err) {
    push("no-unanchored-opening", "#13427", "warn-only", false, {
      error: `exceção não tratada em no-unanchored-opening: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const passed = checks.every((c) => c.severity !== "gate-blocking" || c.ok);
  return { stage: 2, passed, checks };
}

/** CLI exportada para os runners (#14599, `scripts/lib/cli-in-process.ts`); `argv` default = `process.argv.slice(2)`. */
export function main(argv: string[] = process.argv.slice(2)): void {
  const parsedArgs = parseArgsStructured(argv);
  const args = parsedArgs.values;

  // Modo --stage <2|4> --json (#5416) — agregador em lote, ver docstring de
  // runStage2SocialLintReport/runStage4SocialLintReport acima. Aditivo: não
  // interfere com nenhum modo --check abaixo.
  if (parsedArgs.flags.has("json") && (args.stage === "2" || args.stage === "4")) {
    if (!args["edition-dir"]) {
      console.error(
        "Uso: lint-social-md.ts --stage <2|4> --json --edition-dir <edition-dir-path>",
      );
      process.exit(2);
    }
    const editionDir = resolve(process.cwd(), args["edition-dir"]);
    const report =
      args.stage === "4" ? runStage4SocialLintReport(editionDir) : runStage2SocialLintReport(editionDir);
    console.log(JSON.stringify(report, null, 2));
    const failing = report.checks.filter((c) => !c.ok);
    console.error(`\n=== lint-social-md --stage ${args.stage} --json ===`);
    console.error(
      `Checks: ${report.checks.length} (${failing.length} com violação, ${failing.filter((c) => c.severity === "gate-blocking").length} gate-blocking)`,
    );
    for (const c of failing) {
      const tag = c.severity === "gate-blocking" ? "❌" : "⚠️";
      console.error(`  ${tag} [${c.id}/${c.source_issue}] severity=${c.severity}`);
    }
    process.exit(report.passed ? 0 : 1);
  }

  if (!args.md) {
    console.error(
      "Uso: lint-social-md.ts --md <path>\n" +
        "  ou: lint-social-md.ts --check relative-time --md <path>\n" +
        "  ou: lint-social-md.ts --check linkedin-schema --md <path>\n" +
        "  ou: lint-social-md.ts --check post_pixel-matches-d1 --md <path>\n" +
        "  ou: lint-social-md.ts --check personal-post-no-newsletter-deixis --md <path>\n" +
        "  ou: lint-social-md.ts --check humanizer-section-coverage --pre <path-pre> --md <path-post>\n" +
        "  ou: lint-social-md.ts --check no-email-cta-linkedin --md <path>\n" +
        "  ou: lint-social-md.ts --check linkedin-page-link --md <path>\n" +
        "  ou: lint-social-md.ts --check no-credential-bio --md <path>\n" +
        "  ou: lint-social-md.ts --check no-email-cta-instagram --md <path>\n" +
        "  ou: lint-social-md.ts --check no-antithesis-reveal --md <path>\n" +
        "  ou: lint-social-md.ts --check no-trailing-editorial-hook --md <path>\n" +
        "  ou: lint-social-md.ts --check no-unanchored-opening --md <path>\n" +
        "  ou: lint-social-md.ts --check platform-headers-unicos --md <path>\n" +
        "  ou: lint-social-md.ts --check no-xml-artifacts --md <path>\n" +
        "  ou: lint-social-md.ts --check banned-lexicon --md <path>\n" +
        "  ou: lint-social-md.ts --check curto-x-weight --md <path>",
    );
    process.exit(2);
  }
  const ROOT = process.cwd();
  const mdPath = resolve(ROOT, args.md);
  if (!existsSync(mdPath)) {
    console.error(`Arquivo não existe: ${mdPath}`);
    process.exit(2);
  }
  const md = readFileSync(mdPath, "utf8");

  // Modo --check relative-time (#877) — detecta timestamps relativos em posts social
  if (args.check === "relative-time") {
    const result = lintRelativeTime(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(
        `\n❌ ${result.matches.length} referência(s) temporal(is) relativa(s) detectada(s) em posts social:`,
      );
      for (const m of result.matches) {
        console.error(
          `  linha ${m.line}: relative_time: '${m.word}' encontrado — posts publicam D+1+, use data absoluta\n    contexto: "...${m.context}..."`,
        );
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check no-trailing-question (#1762) — posts não encerram com pergunta
  if (args.check === "no-trailing-question") {
    const result = lintTrailingQuestion(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(
        `\n❌ ${result.matches.length} post(s) social encerrando com pergunta (#1762 — fechar com afirmação, não CTA-pergunta):`,
      );
      for (const m of result.matches) {
        console.error(`  [${m.platform} ${m.destaque}] termina em pergunta: "...${m.sentence}"`);
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check linkedin-schema (#595, #3627) — valida o post principal por destaque
  if (args.check === "linkedin-schema") {
    const result = lintLinkedinSchema(md);
    console.log(JSON.stringify(result, null, 2));
    // #9619: erros do `## um` (4º post, fail-soft) são só aviso — nunca exit 1.
    const blocking = result.errors.filter((e) => !isFailSoftSocialSection(e.destaque));
    const failSoft = result.errors.filter((e) => isFailSoftSocialSection(e.destaque));
    if (failSoft.length > 0) {
      console.error(
        `\n⚠️ ${failSoft.length} aviso(s) no ## um (4º post USE MELHOR, fail-soft #9619 — não bloqueia):`,
      );
      for (const e of failSoft) console.error(`  [${e.destaque}] ${e.rule}: ${e.detail}`);
    }
    if (!result.ok) {
      console.error(
        `\n❌ ${blocking.length} erro(s) no schema LinkedIn (main post por destaque):`,
      );
      for (const e of blocking) console.error(`  [${e.destaque}] ${e.rule}: ${e.detail}`);
      process.exit(1);
    }
    return;
  }

  // Modo --check post_pixel-matches-d1 (#1861) — post pessoal do Pixel deve ser
  // sobre o D1 atual (não ficar stale após reorder dos destaques).
  if (args.check === "post_pixel-matches-d1") {
    const result = lintPostPixelMatchesD1(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(`\n❌ post_pixel desalinhado com D1 (#1861):\n  ${result.detail}`);
      process.exit(1);
    }
    return;
  }

  // Modo --check personal-post-no-newsletter-deixis (#2148) — post_pixel e
  // comment_pixel não devem usar "esta/essa/nossa newsletter" (deixis de marca
  // em post pessoal sem contexto compartilhado).
  if (args.check === "personal-post-no-newsletter-deixis") {
    const result = lintPersonalPostNewsletterDeixis(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(
        `\n❌ ${result.matches.length} ocorrência(s) de deixis de newsletter em post/comment pessoal (#2148):`,
      );
      for (const m of result.matches) {
        console.error(
          `  [${m.section}] linha ${m.line}: '${m.phrase}' — use "a newsletter de IA que escrevo", não "esta/nossa newsletter"\n    contexto: "...${m.context}..."`,
        );
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check humanizer-section-coverage (#2148) — verifica cobertura
  // por-seção do humanizador social (comments/post_pixel). Requer --pre <path>.
  if (args.check === "humanizer-section-coverage") {
    if (!args.pre) {
      console.error("Uso: lint-social-md.ts --check humanizer-section-coverage --pre <pré-humanizador> --md <pós-humanizador>");
      process.exit(2);
    }
    const prePath = resolve(process.cwd(), args.pre);
    if (!existsSync(prePath)) {
      console.error(`Arquivo pré-humanizador não existe: ${prePath}`);
      process.exit(2);
    }
    const preMd = readFileSync(prePath, "utf8");
    const result = checkHumanizerSectionCoverage(preMd, md);
    console.log(JSON.stringify(result, null, 2));
    // #9619: `main_um` não tocado (4º post, fail-soft) é só aviso.
    const failSoftUntouched = result.untouched.filter((s) => isFailSoftSocialSection(s));
    if (failSoftUntouched.length > 0) {
      console.error(
        `\n⚠️ ${failSoftUntouched.join(", ")} não coberta(s) pelo humanizador (4º post USE MELHOR, fail-soft #9619 — não bloqueia).`,
      );
    }
    if (!result.ok) {
      if (result.deleted.length > 0) {
        console.error(
          `\n❌ ${result.deleted.length} seção(ões) deletada(s) pelo humanizador (corrupção estrutural, #2148):`,
        );
        for (const s of result.deleted) {
          console.error(`  ${s}: presente antes do humanizador, ausente depois`);
        }
      }
      // #12383: cards idênticos também não bloqueiam (ver checkHumanizerSectionCoverage).
      const blockingUntouched = result.untouched.filter((s) => !isFailSoftSocialSection(s) && !isCardsSection(s));
      if (blockingUntouched.length > 0) {
        console.error(
          `\n❌ ${blockingUntouched.length} seção(ões) não coberta(s) pelo humanizador (#2148):`,
        );
        for (const s of blockingUntouched) {
          console.error(`  ${s}: idêntica antes/depois do humanizador`);
        }
        console.error(`\n  Re-invocar humanizador mirando: ${blockingUntouched.join(", ")}`);
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check no-email-cta-linkedin (#2458) — proibe CTA de assinatura por e-mail no LinkedIn
  if (args.check === "no-email-cta-linkedin") {
    const result = lintLinkedinEmailCTA(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(
        `\n❌ ${result.errors.length} CTA(s) de e-mail encontrado(s) em posts LinkedIn (#2458 — use CTA de seguir a página, não assinatura por e-mail):`,
      );
      for (const e of result.errors) {
        console.error(`  [${e.section}] linha ${e.line}: '${e.phrase}' — substituir pelo CTA da página`);
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check no-email-cta-instagram (#2486) — proibe CTA de assinatura por e-mail
  // na seção que o Instagram consome (Instagram própria ou fallback Facebook).
  if (args.check === "no-email-cta-instagram") {
    const result = lintInstagramEmailCTA(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(
        `\n❌ ${result.errors.length} CTA(s) de e-mail encontrado(s) na copy do Instagram (#2486 — adapte o caption, sem CTA de assinatura por e-mail):`,
      );
      for (const e of result.errors) {
        console.error(`  [${e.section}] linha ${e.line}: '${e.phrase}' — remover/adaptar o CTA de e-mail`);
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check linkedin-page-link (#2458) — valida link da página em post_pixel
  // (#3645: comment_diaria deixou de ser checado — subseção não é mais gerada desde #3627)
  if (args.check === "linkedin-page-link") {
    const result = lintLinkedinPageLink(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(
        `\n❌ ${result.errors.length} seção(ões) sem link da página da diar.ia.br no LinkedIn (#2458):`,
      );
      for (const e of result.errors) {
        console.error(`  [${e.section}${e.destaque ? `/${e.destaque}` : ""}]: ${e.detail}`);
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check no-credential-bio (#2494) — detecta frases de credencial/bio
  // auto-referenciais em post_pixel e comment_pixel. Warn-only (exit 1 para
  // bloquear e forçar revisão).
  if (args.check === "no-credential-bio") {
    const result = lintCredentialBio(md);
    console.log(JSON.stringify(result, null, 2));
    // #9619: match no `## um` (4º post, fail-soft) é só aviso — nunca exit 1.
    const failSoft = result.matches.filter((m) => isFailSoftSocialSection(m.section));
    if (failSoft.length > 0) {
      console.error(
        `\n⚠️ ${failSoft.length} frase(s) de credencial/bio no ## um (4º post USE MELHOR, fail-soft #9619 — não bloqueia):`,
      );
      for (const m of failSoft) console.error(`  [${m.section}] linha ${m.line}: '${m.phrase}'`);
    }
    if (!result.ok) {
      const blocking = result.matches.filter((m) => !isFailSoftSocialSection(m.section));
      console.error(
        `\n❌ ${blocking.length} frase(s) de credencial/bio auto-referencial detectada(s) em post/comment pessoal (#2494):`,
      );
      for (const m of blocking) {
        console.error(
          `  [${m.section}] linha ${m.line}: '${m.phrase}' — o ponto se sustenta pelo conteúdo, não pela bio\n    contexto: "...${m.context}..."`,
        );
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check no-antithesis-reveal (#2526, GATE-BLOCKING desde #4352) —
  // detecta construções de antítese-revelação em posts social.
  // Promovido de WARN-ONLY para GATE-BLOCKING no #4352: 2 ocorrências deste
  // tique sobreviveram a uma edição publicada (introduzidas por uma correção
  // mecânica de travessão→pontuação DEPOIS do humanizador já ter rodado) e só
  // foram notadas pelo editor na revisão manual, porque o warn não parava o
  // gate. `lintAntithesisReveal` em si continua retornando `ok: true` sempre
  // (é um relatório, não um veredito) — o bloqueio é decidido aqui no CLI.
  if (args.check === "no-antithesis-reveal") {
    const result = lintAntithesisReveal(md);
    console.log(JSON.stringify(result, null, 2));
    if (result.matches.length > 0) {
      console.error(
        `\n❌ ${result.matches.length} construção(ões) de antítese-revelação detectada(s) (#2526/#4352 — reescreva direto, sem negar pra revelar):`,
      );
      for (const m of result.matches) {
        console.error(
          `  linha ${m.line} [${m.pattern}]: "...${m.context}..."`,
        );
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check no-trailing-editorial-hook (#2658, GATE-BLOCKING desde #4352) —
  // detecta ", e [gancho editorial]" em posts social. Mesma promoção e mesmo
  // racional do check acima (#4352) — `lintTrailingEditorialHook` continua
  // retornando `ok: true` sempre; o bloqueio é decidido aqui no CLI.
  if (args.check === "no-trailing-editorial-hook") {
    const result = lintTrailingEditorialHook(md);
    console.log(JSON.stringify(result, null, 2));
    if (result.matches.length > 0) {
      console.error(
        `\n❌ ${result.matches.length} gancho(s) editorial(is) detectado(s) (#2658/#4352 — mover o gancho pro corpo ou cortar a oração emendada):`,
      );
      for (const m of result.matches) {
        console.error(
          `  linha ${m.line}: "...${m.context}..."`,
        );
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check no-unanchored-opening (#13427, WARN-ONLY) — 1ª frase de
  // `## d{N}`/`## d{N}-cards` sem antecedente. Sai 0 sempre, só avisa.
  if (args.check === "no-unanchored-opening") {
    const result = lintUnanchoredOpening(md);
    console.log(JSON.stringify(result, null, 2));
    if (result.matches.length > 0) {
      console.error(
        `\n⚠️ ${result.matches.length} abertura(s) sem antecedente (#13427 — a 1ª frase precisa se sustentar sozinha):`,
      );
      for (const m of result.matches) {
        console.error(`  linha ${m.line} [${m.section}] '${m.opener}': "${m.sentence}"`);
      }
    }
    return;
  }

  // Modo --check platform-headers-unicos (#3388) — falha se `# LinkedIn` ou
  // `# Facebook` aparecer mais de 1 vez em 03-social.md (header duplicado faz
  // extractPlatformSection/extractDestaqueBlock pararem cedo — ver doc em
  // lib/social-lint-rules.ts:lintPlatformHeadersUnique).
  if (args.check === "platform-headers-unicos") {
    const result = lintPlatformHeadersUnique(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(
        `\n❌ ${result.errors.length} plataforma(s) com header duplicado em 03-social.md:`,
      );
      for (const e of result.errors) {
        console.error(
          `  '${e.header}' aparece ${e.count}x (esperado: 1) — linhas ${e.lines.join(", ")}. ` +
            `Remova o(s) header(s) duplicado(s) antes de prosseguir — publish-${e.platform}.ts para de parsear no 2º header, tratando-o como o fim da seção, e reporta "Destaque não encontrado" pra todos os destaques.`,
        );
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check no-xml-artifacts (#4118 finding 2, #4077) — mesmo backstop
  // GATE-BLOCKING já aplicado a 02-reviewed.md em lint-newsletter-md.ts:
  // tag de tool-call crua (`</content>`, `</invoke>`, `</function_calls>`)
  // grudada no FIM do documento. 03-social.md tem sua própria seção de lints
  // gate-blocking no Stage 4 (§4c.2b) e ficava sem backstop pra essa classe
  // de corrupção — o `saveReviewFile` (studio-review.ts) já strippa o mesmo
  // padrão pra TODOS os slugs (inclusive `social`), mas esse lint é a rede de
  // segurança independente da origem.
  if (args.check === "no-xml-artifacts") {
    const result = checkNoXmlArtifacts(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(`\n❌ no-xml-artifacts: tag de tool-call grudada no fim do arquivo:`);
      for (const e of result.errors) {
        console.error(`  ${JSON.stringify(e.artifact)}`);
      }
      console.error(
        `\nFix: remova o trecho de tag XML solta do fim de ${args.md} — nunca é markdown editorial legítimo (ver #4077).`,
      );
      process.exit(1);
    }
    return;
  }

  // Modo --check banned-lexicon (#7260) — mesmo backstop GATE-BLOCKING já
  // aplicado a 02-reviewed.md em lint-newsletter-md.ts: vocabulário PROIBIDO
  // sem exceção legítima (ex: "agentivo" em vez de "agêntico").
  if (args.check === "banned-lexicon") {
    const result = checkBannedLexicon(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(`\n❌ ${result.errors.length} termo(s) de léxico banido em ${args.md}:`);
      for (const e of result.errors) {
        console.error(
          `  linha ${e.line}: "${e.matched}" → use "${e.correct}" (${e.sourceIssue}) — "${e.excerpt}"`,
        );
      }
      process.exit(1);
    }
    return;
  }

  // Modo --check curto-x-weight (#10180) — cada post do `# Curto` (d1/d2/d3 e
  // `## um`) cabe nos 280 do X pelo peso do Stage 5 (URL = 23).
  if (args.check === "curto-x-weight") {
    const result = checkCurtoXWeight(md);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(`\n❌ ${result.errors.length} post(s) do # Curto acima de ${result.limit} no peso do X em ${args.md}:`);
      for (const e of result.errors) console.error(`  ${e.message}`);
      process.exit(1);
    }
    return;
  }

  // Modo default: validação de CTAs (#602)
  const result = lintSocialMd(md);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    console.error(`\n❌ ${result.errors.length} erro(s) em CTAs social:`);
    for (const e of result.errors) console.error(`  [${e.platform}] ${e.rule}: ${e.detail}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}

