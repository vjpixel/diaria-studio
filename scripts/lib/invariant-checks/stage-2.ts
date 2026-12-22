/**
 * Invariants de Stage 2 — Escrita (#1007 Fase 1).
 *
 * Checks rodados antes do gate humano de Stage 2 e antes de Stage 3 começar.
 * Delegam pros lints canônicos via `child_process` — assim qualquer regressão
 * em lint-newsletter-md.ts ou lint-social-md.ts é capturada como invariant.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import type { InvariantRule, InvariantViolation } from "./types.ts";
import { describeProvenance, readRunRecord } from "../humanizer-run-record.ts";
import { hashSocialContent, HUMANIZER_SOCIAL_SENTINEL } from "../humanizer-social-seal.ts"; // #12361
import { computeSectionHashes, isCardsSection } from "../social-lint-rules.ts"; // #12361, #12383
import { assertHumanized } from "../assert-humanized.ts";
import { checkSentinel as checkSocialHumanizerSentinel } from "../../check-humanizer-social.ts"; // #6305
import {
  checkHumanizadorRan as checkNewsletterHumanizadorDiffPure,
  checkClariceRan as checkClariceRanPure,
  checkErroIntencionalRendered as checkErroIntencionalRenderedPure,
  checkIntentionalErrorFrontmatter as checkIntentionalErrorFrontmatterPure,
  checkRevealTemporalPrefix as checkRevealTemporalPrefixPure,
  type CheckResult as Stage2InvariantCheckResult,
} from "../../check-stage2-invariants.ts"; // #6337
import { lintTrailingEditorialHook } from "../../lint-social-md.ts";
import {
  checkUseMelhorBeginnerMinimum,
  type BeginnerMinimumItem,
} from "../lint-checks/use-melhor-beginner-minimum.ts";
import {
  checkCarouselTextOverflow,
  checkBoxDivulgacaoExpiry,
  checkReviewedUnknownTemplateMarkers,
  checkReviewedDuplicateClosingBlock,
  checkReviewedHtmlEntityLeak,
} from "./stage-4.ts"; // #6439; #10174; #13252; #14680
import { checkIntentionalErrorNotRecentRepeat } from "../intentional-error-repeat.ts"; // #9101

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function runCheck(
  script: string,
  args: string[],
  ruleId: string,
  sourceIssue: string,
  file: string,
): InvariantViolation[] {
  if (!existsSync(file)) {
    return [
      {
        rule: `${ruleId}-file-exists`,
        message: `${file} ausente`,
        source_issue: sourceIssue,
        severity: "error",
        file,
      },
    ];
  }
  // Chama tsx via `node --import tsx` direto (não `npx tsx` com shell:true)
  // — evita mangling de args quando edition-dir tem espaços (#1010).
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", resolve(ROOT, "scripts", script), ...args],
    { encoding: "utf8" },
  );
  if (result.status === 0) return [];
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  return [
    {
      rule: ruleId,
      message: `${script} ${args.join(" ")} falhou (exit ${result.status}): ${(stderr || stdout).slice(0, 400)}`,
      source_issue: sourceIssue,
      severity: "error",
      file,
    },
  ];
}

/**
 * `02-reviewed.md` deve passar todos os checks granulares de
 * lint-newsletter-md (why-matters-format,
 * destaque-min-chars, destaque-max-chars, why-matters-length (#3993),
 * intro-count, coverage-line-format (#1207), eai-section,
 * destaque-category-noticias (#8200, cedo no Stage 2 desde #9105),
 * section-links-resolve (#3821, cedo no Stage 2 desde #10311)).
 *
 * Cada check é invocado individualmente pra produzir mensagens específicas.
 * Não chamamos o modo "default" (que exige `--approved` JSON) porque o
 * approved.json já foi consumido upstream.
 *
 * Nota (#2372): `use-melhor-tempo` NÃO entra aqui — `check-invariants --stage 2`
 * roda PRÉ-gate, e `stitch-newsletter.ts` renderiza a descrição do USE MELHOR a
 * partir do `summary` (sem injetar `(N min)`). O editor adiciona o tempo no gate.
 * O check é blocking no CLI (exit 1) e roda no Stage 4 (pós-gate), onde a
 * descrição já tem o tempo. Wirar aqui quebraria toda edição do fluxo default.
 */
function checkReviewedPassesAllLints(editionDir: string): InvariantViolation[] {
  const file = resolve(editionDir, "02-reviewed.md");
  const checks: Array<{ name: string; issue: string; extraArgs?: string[] }> = [
    // #14266: `titles-per-highlight` saiu daqui para a regra própria
    // `reviewed-titles-per-highlight` (postGateOnly) — antes do gate o
    // 02-reviewed.md tem 3 títulos por destaque por desenho (#159/#589).
    // #11254: o teto fixo de 52 chars saiu — os limites reais são o card 4x5
    // (3 linhas a 62px) e o assunto do e-mail (D1 ≤70). Bloqueiam aqui, na
    // saída do writer; ficam fora do gate 4 (decisão do editor, 261027d).
    { name: "title-card-4x5", issue: "#11254" },
    { name: "title-email-subject", issue: "#11254" },
    { name: "why-matters-format", issue: "#editorial-rules" },
    { name: "destaque-min-chars", issue: "#914" },
    { name: "destaque-max-chars", issue: "#964" },
    { name: "why-matters-length", issue: "#3993" },
    { name: "intro-count", issue: "#743" },
    { name: "coverage-line-format", issue: "#1207" },
    { name: "multiline-links", issue: "#1213" },
    { name: "eai-section", issue: "#481" },
    { name: "relative-time", issue: "#editorial-rules" },
    { name: "erro-intencional-placeholder", issue: "#2078" },
    // #9105: categoria literal "NOTÍCIAS" no header de destaque (#6083/#8200)
    // era barrada só no agregador do Stage 4 — tarde demais pra re-disparar o
    // writer barato. Rodar aqui também faz `pipeline-sentinel.ts write --step 2`
    // recusar o sentinel (inclusive no spawn headless) enquanto o fix ainda é
    // barato: recalcular o category_label e editar só a linha do header
    // (orchestrator-stage-2.md §2d) em vez de corrigir à mão no gate.
    { name: "destaque-category-noticias", issue: "#8200" },
    // #9358: resumo do pool teaser/cortado/curto/boilerplate (+ [TRADUZIR] e
    // descrição ausente, antes só barrados no gate do Stage 4). Mesmo padrão
    // do `carousel-text-overflow` (#6439): pegar aqui, com o texto ainda da
    // pipeline, faz o orchestrator reescrever a partir da fonte ANTES do
    // editor — em vez de o editor abrir a fonte e reescrever à mão no gate
    // (~3 itens/edição medidos no #9358). No Stage 4 o check é warn-only.
    { name: "pool-summary-quality", issue: "#9358" },
    { name: "no-untranslated-summary", issue: "#3196" },
    { name: "secondary-items-have-summary", issue: "#2545" },
    // #10311: roda o parser REAL (`parseSections`) e barra item de seção
    // secundária com url vazia — caso 261016: VÍDEO com linha em branco entre
    // `**[Título](URL)**` e a descrição vira 2 blocos, o 2º sem URL. Era
    // gate-blocking só no agregador do Stage 4; aqui o sentinel do Stage 2
    // recusa enquanto o fix (tirar a linha em branco) ainda é da pipeline.
    { name: "section-links-resolve", issue: "#3821" },
  ];
  const violations: InvariantViolation[] = [];
  for (const check of checks) {
    violations.push(
      ...runCheck(
        "lint-newsletter-md.ts",
        ["--check", check.name, "--md", file, ...(check.extraArgs ?? [])],
        `reviewed-${check.name}`,
        check.issue,
        file,
      ),
    );
  }
  return violations;
}

/**
 * #14266: 1 título por destaque em `02-reviewed.md` (#159). Regra separada de
 * `reviewed-passes-all-lints` e marcada `postGateOnly`: antes do gate o
 * arquivo tem 3 opções de título por destaque POR DESENHO (o editor poda no
 * gate; o title-picker é o fallback pós-gate, `stage-2-run.ts --phase
 * post-gate`). O `post-checks` roda `--phase pre-gate` e a pula — antes ela
 * barrava toda edição e o `post-gate` recusava sem um `post-checks` que
 * passou (deadlock). O `pipeline-sentinel write --step 2` (pós-gate) segue
 * rodando a regra, então o sentinel continua recusando 3 títulos.
 * Arquivo ausente: `reviewed-passes-all-lints` já reporta o `file-exists`.
 */
function checkReviewedTitlesPerHighlight(editionDir: string): InvariantViolation[] {
  const file = resolve(editionDir, "02-reviewed.md");
  if (!existsSync(file)) return [];
  return runCheck(
    "lint-newsletter-md.ts",
    ["--check", "titles-per-highlight", "--md", file],
    "reviewed-titles-per-highlight",
    "#159",
    file,
  );
}

/**
 * `03-social.md` deve passar lint social. Roda checks granulares:
 * `linkedin-schema` (#595), `relative-time` (qualidade editorial),
 * `post_pixel-matches-d1` (#1861), `personal-post-no-newsletter-deixis` (#2148),
 * `no-email-cta-linkedin` (#2458), `linkedin-page-link` (#2458),
 * `no-credential-bio` (#2494), `no-email-cta-instagram` (#2486),
 * `platform-headers-unicos` (#3388),
 * e `humanizer-section-coverage` (#2148, quando snapshot pré-humanizador existe).
 */
function checkSocialPassesLints(editionDir: string): InvariantViolation[] {
  const file = resolve(editionDir, "03-social.md");
  const violations: InvariantViolation[] = [];
  violations.push(
    ...runCheck(
      "lint-social-md.ts",
      ["--check", "linkedin-schema", "--md", file],
      "social-linkedin-schema",
      "#595",
      file,
    ),
  );
  violations.push(
    ...runCheck(
      "lint-social-md.ts",
      ["--check", "relative-time", "--md", file],
      "social-relative-time",
      "#editorial-rules",
      file,
    ),
  );
  // #1861: post_pixel (post pessoal do Pixel) deve ser sobre o D1 atual — pega
  // stale após reorder dos destaques pós-geração do social.
  violations.push(
    ...runCheck(
      "lint-social-md.ts",
      ["--check", "post_pixel-matches-d1", "--md", file],
      "social-post-pixel-matches-d1",
      "#1861",
      file,
    ),
  );
  // #2148: post_pixel e comment_pixel não devem usar deixis pessoal referindo-se
  // à newsletter/boletim como "esta newsletter" / "nossa newsletter" etc.
  // (framing inválido em post pessoal de perfil — o leitor não sabe qual newsletter).
  violations.push(
    ...runCheck(
      "lint-social-md.ts",
      ["--check", "personal-post-no-newsletter-deixis", "--md", file],
      "social-personal-post-no-newsletter-deixis",
      "#2148",
      file,
    ),
  );
  // #2458: posts do LinkedIn não devem conter CTA de assinatura por e-mail —
  // substituído por CTA de seguir a página da diar.ia.br.
  violations.push(
    ...runCheck(
      "lint-social-md.ts",
      ["--check", "no-email-cta-linkedin", "--md", file],
      "social-no-email-cta-linkedin",
      "#2458",
      file,
    ),
  );
  // #2458: post_pixel deve conter link da página da diar.ia.br no LinkedIn
  // (linkedin.com/company/diar.ia.br) como CTA de follow. #3645: até #3627
  // este check também cobria comment_diaria (CTA de follow nos 3 posts
  // principais) — removido junto com a subseção comment_diaria, que #3627
  // parou de gerar; ver docstring de lintLinkedinPageLink.
  violations.push(
    ...runCheck(
      "lint-social-md.ts",
      ["--check", "linkedin-page-link", "--md", file],
      "social-linkedin-page-link",
      "#2458",
      file,
    ),
  );
  // #2494: post_pixel e comment_pixel não devem conter frases de credencial/bio
  // auto-referenciais ("trabalho com IA há anos", "faço uma newsletter") — o ponto
  // se sustenta pelo conteúdo, não pela bio. Wira o check no gate (sem isso o lint
  // ficaria dormente e a instrução do agent seria a única proteção).
  violations.push(
    ...runCheck(
      "lint-social-md.ts",
      ["--check", "no-credential-bio", "--md", file],
      "social-no-credential-bio",
      "#2494",
      file,
    ),
  );
  // #2486: a seção que o Instagram consome (Instagram própria ou fallback Facebook)
  // não deve conter CTA de assinatura por e-mail. lintLinkedinEmailCTA só cobre
  // # LinkedIn, então sem este check o CTA banido chegava ao IG sem flag.
  violations.push(
    ...runCheck(
      "lint-social-md.ts",
      ["--check", "no-email-cta-instagram", "--md", file],
      "social-no-email-cta-instagram",
      "#2486",
      file,
    ),
  );
  // #3388: `# LinkedIn`/`# Facebook` não pode aparecer mais de 1 vez —
  // merge-social-md.ts prepende o header no merge; se o tmp file do agent
  // social-linkedin/social-facebook já contiver esse header embutido, o
  // parser (extractPlatformSection/extractDestaqueBlock) para no 2º header
  // como fim de seção e publish-linkedin.ts/publish-facebook.ts reportam
  // "Destaque não encontrado" pros 3 destaques (edição 260713). Wira o check
  // no gate — sem isso o lint ficaria dormente e a instrução do agent
  // no orchestrator seria a única proteção.
  violations.push(
    ...runCheck(
      "lint-social-md.ts",
      ["--check", "platform-headers-unicos", "--md", file],
      "social-platform-headers-unicos",
      "#3388",
      file,
    ),
  );
  // #2148: humanizador deve ter coberto todas as seções de 03-social.md (main,
  // comment_pixel, post_pixel). Snapshot pré-humanizador pode não existir em
  // edições antigas ou quando o humanizador foi pulado — nesse caso o guard
  // humanizer-ran (checkHumanizerRan) já captura. Aqui: só roda se o snapshot existe.
  //
  // #3929: comparar contra o snapshot PÓS-humanizador/PRÉ-Clarice
  // (`_internal/03-social-post-humanizador.md`, escrito pelo orchestrator logo
  // antes de invocar a Clarice — orchestrator-stage-2-fallback.md §2c) quando ele
  // existir, em vez do `03-social.md` final (que já passou pela Clarice). Esse
  // check roda em `check-invariants.ts --stage 2`, que é disparado DEPOIS da
  // Clarice (§2d) — comparar contra o arquivo final tratava uma reversão
  // legítima da Clarice (ela desfaz uma edição do Humanizador, produzindo texto
  // igual ao pré-humanizador) como se o Humanizador tivesse pulado a seção,
  // disparando re-humanização/bloqueio indevido do gate (#3929). O snapshot
  // pós-humanizador é imune a isso porque é gravado ANTES da Clarice tocar o
  // arquivo. Fallback pro `03-social.md` final quando o snapshot não existir
  // (edições antigas sem o passo, ou resume no meio de uma sessão anterior a
  // #3929) — preserva o comportamento legado nesse caso degradado.
  const preSnapshot = resolve(editionDir, "_internal", "03-social-pre-humanizador.md");
  const postHumanizerSnapshot = resolve(editionDir, "_internal", "03-social-post-humanizador.md");
  if (existsSync(preSnapshot)) {
    const coverageCheckFile = existsSync(postHumanizerSnapshot) ? postHumanizerSnapshot : file;
    violations.push(
      ...runCheck(
        "lint-social-md.ts",
        ["--check", "humanizer-section-coverage", "--pre", preSnapshot, "--md", coverageCheckFile],
        "social-humanizer-section-coverage",
        "#2148",
        coverageCheckFile,
      ),
    );
  }
  return violations;
}

/**
 * Sanity check: editorial-rules requer "Por que isso importa:" em linha
 * separada. Lint cobre, mas guard barato pra detectar early.
 */
function checkPorQueIssoImportaSeparate(editionDir: string): InvariantViolation[] {
  const path = resolve(editionDir, "02-reviewed.md");
  if (!existsSync(path)) return [];
  const md = readFileSync(path, "utf8");
  const lines = md.split("\n");
  const violations: InvariantViolation[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(.+?)Por que isso importa:/);
    if (m && m[1].trim().length > 0) {
      violations.push({
        rule: "por-que-isso-importa-separate-line",
        message: `"Por que isso importa:" deve estar em linha separada (linha ${i + 1})`,
        source_issue: "#editorial-rules",
        severity: "error",
        file: path,
        line: i + 1,
      });
    }
  }
  return violations;
}

/**
 * #1385: assert humanizador rodou em 02-reviewed.md + 03-social.md.
 * Critério mecânico: snapshot pre-humanizer (_internal/02-humanized.md +
 * _internal/03-social-pre-humanizador.md) presente com mtime >= anchor
 * (com tolerance 1h pra edições leves manuais). Para o par newsletter, o
 * anchor é `_internal/02-pre-clarice.md` (não `02-reviewed.md`) desde o
 * #7230 — decorrelaciona a checagem de quanto tempo o editor leva no gate
 * humano do erro intencional, que continua tocando `02-reviewed.md` bem
 * depois do humanizador ter rodado (ver `SnapshotPair.anchor` em
 * assert-humanized.ts). Sem essa decorrelação, um gate de >1h produzia
 * falso positivo mesmo com o humanizador tendo rodado normalmente.
 *
 * Caso real 260519: editor pulou humanizer no social por timeout Clarice.
 * Sem este gate, padrões IA no copy ficam invisíveis ao orchestrator.
 */
function checkHumanizerRan(editionDir: string): InvariantViolation[] {
  const result = assertHumanized(editionDir);
  if (result.ok) return [];
  return result.missing.map((m) => ({
    rule: "humanizer-ran",
    message:
      m.reason === "snapshot_missing"
        ? `${m.final}: snapshot ${m.snapshot} ausente — humanizer foi pulado. ` +
          `Rodar Skill("humanizador", "Leia ${m.final}, humanize..., salve em ${m.final}.") e re-commitar snapshot.`
        : `${m.final}: snapshot ${m.snapshot} stale (anchor mais recente que o snapshot + 1h) — ` +
          `sinal de que o humanizer NÃO rodou na run atual (snapshot é de uma run anterior). ` +
          `Antes de re-rodar o humanizador, confira se ${m.final} já tem o erro intencional plantado ` +
          `(_internal/intentional-error.json) — re-rodar o humanizador PODE desfazer o erro plantado ` +
          `silenciosamente (#7230). Se o erro já estiver plantado, NÃO re-rode o humanizador: alinhe o ` +
          `mtime do snapshot ao momento em que ele de fato rodou, ou investigue por que o anchor não reflete ` +
          `a run atual antes de qualquer ação.`,
    source_issue: "#1385",
    severity: "error" as const,
    file: m.final,
  }));
}

/**
 * #6305: confirma que `check-humanizer-social.ts --write` de fato rodou no
 * fim do Stage 2, gravando `_internal/.humanizer-social-done.json` com o
 * sha256 de `03-social.md` atual.
 *
 * Gap distinto de `checkHumanizerRan` acima: aquele verifica um SINAL
 * indireto (snapshot pré-humanizador presente + mtime não-stale), que prova
 * que a skill `humanizador` foi invocada, mas NÃO prova que o passo final em
 * prosa do playbook (§2c, "Gravar sentinel de humanizador social") rodou —
 * são dois passos sequenciais e independentes na sessão LLM. Caso real
 * (#6305, edição 260827): o snapshot `03-social-pre-humanizador.md` existia
 * e o diff confirmava que o humanizador reescreveu o texto — `humanizer-ran`
 * passava — mas a chamada `--write` nunca aconteceu, e o Stage 2 seguiu pra
 * Etapa 3 sem o sentinel. O gate do Stage 4 (`check-humanizer-social.ts
 * --check`) só descobriu isso depois, exit 1, já tarde pra ser um erro de
 * "conteúdo ainda não pronto" barato de corrigir.
 *
 * Roda via `checkSentinel` (mesma função usada pelo Stage 4) direto no
 * processo — sem sentinel gravado (ou hash divergente do `03-social.md`
 * atual), `severity: error` bloqueia `pipeline-sentinel.ts write --step 2`
 * (#6009) antes que o Stage 2 possa se declarar concluído.
 */
function checkSocialHumanizerSentinelWritten(editionDir: string): InvariantViolation[] {
  const socialPath = resolve(editionDir, "03-social.md");
  if (!existsSync(socialPath)) return []; // Stage 2 ainda não produziu — outro check captura isso

  const result = checkSocialHumanizerSentinel(editionDir);
  if (result.ok) return [];

  // Ação concreta nomeada explicitamente em ambos os ramos (#6305 finding 1 do self-review) —
  // uma mensagem que só diz "diverge"/"ausente" sem dizer o que rodar custa
  // uma sessão inteira de investigação. O ramo hash_mismatch é o caso comum
  // do fluxo legítimo pós-gate humano de §2d (editor edita 03-social.md no
  // gate; nada re-hashava até o orchestrator-stage-2.md ganhar o passo
  // dedicado) — por isso nomeia a causa (texto mudou) e a ação (re-rodar
  // --write) juntas, sem depender só do sufixo genérico abaixo.
  const action = `rode \`npx tsx scripts/check-humanizer-social.ts --write --edition-dir ${editionDir}/\``;
  const detail =
    result.reason === "sentinel_missing"
      ? `_internal/.humanizer-social-done.json ausente — check-humanizer-social.ts --write não rodou no fim do Stage 2 (#6305). ${action} (o sentinel nunca foi registrado)`
      : `_internal/.humanizer-social-done.json hash diverge (stored=${result.stored.slice(0, 12)}… ` +
        `current=${result.current.slice(0, 12)}…) — 03-social.md mudou após o último registro do sentinel. ` +
        `${action} (o texto de 03-social.md mudou depois do último registro do sentinel)`;

  return [
    {
      rule: "social-humanizer-sentinel-written",
      message: `03-social.md: ${detail}.`,
      source_issue: "#6305",
      severity: "error" as const,
      file: "03-social.md",
    },
  ];
}

/**
 * #12361: hashes aceitos sem prova (`accepted_section_hashes`) do selo social,
 * só quando o selo bate com o `03-social.md` atual — selo velho não aceita nada
 * (a regra `social-humanizer-sentinel-written` já acusa o hash divergente).
 */
interface SealView {
  /** Hashes aceitos sem prova, só quando o selo bate com o texto atual. */
  accepted: Set<string>;
  /** O selo bate com o `03-social.md` atual. */
  fresh: boolean;
  /**
   * #12383: o selo foi gravado com `main_d{N}-cards` nos hashes. `false` = selo
   * anterior à #12383 (edição em curso na transição): o registro dela não tem
   * prova dos cards, e a falta vira aviso em vez de erro. Sem selo = `true`
   * (edição nova; a regra `social-humanizer-sentinel-written` já acusa a ausência).
   */
  tracksCards: boolean;
}

function readSealView(editionDir: string, socialMd: string): SealView {
  const sealPath = resolve(editionDir, "_internal", HUMANIZER_SOCIAL_SENTINEL);
  if (!existsSync(sealPath)) return { accepted: new Set(), fresh: false, tracksCards: true };
  try {
    const seal = JSON.parse(readFileSync(sealPath, "utf8")) as {
      social_sha256?: unknown;
      accepted_section_hashes?: unknown;
      cards_sections_tracked?: unknown;
    };
    const tracksCards = seal.cards_sections_tracked === true;
    if (seal.social_sha256 !== hashSocialContent(socialMd)) return { accepted: new Set(), fresh: false, tracksCards };
    const acc = seal.accepted_section_hashes;
    if (!acc || typeof acc !== "object") return { accepted: new Set(), fresh: true, tracksCards };
    return {
      accepted: new Set(
        Object.entries(acc as Record<string, unknown>)
          .filter(([, reason]) => reason === "formatting" || reason === "unproven_ok")
          .map(([hash]) => hash),
      ),
      fresh: true,
      tracksCards,
    };
  } catch {
    // selo ilegível: nenhum aceite (fail-closed; a regra do selo acusa)
    return { accepted: new Set(), fresh: false, tracksCards: true };
  }
}

/** #12331: o primeiro --write sela o hash mesmo sem --record-run.
 * Exigir o registro no gate do Stage 2 impede que esse selo sozinho seja
 * confundido com prova dos dois passos. Não inferir execução dos snapshots.
 */
function checkSocialHumanizerProvenance(editionDir: string): InvariantViolation[] {
  const socialPath = resolve(editionDir, "03-social.md");
  if (!existsSync(socialPath)) return [];
  const socialMd = readFileSync(socialPath, "utf8");
  const seal = readSealView(editionDir, socialMd);
  const hashes = computeSectionHashes(socialMd);
  // #12398: com o selo batendo com o texto, o --write não precisa de
  // --bypass-reason (antes a dica saía exit 0 sem efeito). Com o selo divergente, os dois.
  // #12511: a dica nomeia a seção da linha (--unproven-ok-section), nunca um
  // --unproven-ok solto que aceitaria D1/D2/D3 de uma vez.
  const keepCmd = (section: string) =>
    seal.fresh
      ? `\`check-humanizer-social.ts --write --unproven-ok "<motivo>" --unproven-ok-section ${section} --edition-dir ${editionDir}/\``
      : `\`check-humanizer-social.ts --write --bypass-reason "<motivo>" --unproven-ok "<motivo>" --unproven-ok-section ${section} --edition-dir ${editionDir}/\``;
  return describeProvenance(socialMd, readRunRecord(editionDir))
    .filter((row) => !row.humanizador || !row.clarice)
    // #12361: seção aceita pelo selo atual (--unproven-ok do editor no gate §2d,
    // ou mudança só de formatação sobre texto provado) não é falta de prova.
    // #16033: seção aceita sem prova mas com a Clarice PENDENTE continua aparecendo (aviso).
    .filter((row) => !seal.accepted.has(hashes[row.section]) || row.clarice_pending === true)
    .map((row) => {
      // #12383: cards de edição selada antes de a prova cobri-los não bloqueiam.
      const legacyCards = isCardsSection(row.section) && !seal.tracksCards;
      // #13848: Clarice fora do ar com a pendência registrada é aviso (o gate mostra), não falta de prova.
      if (row.clarice_pending) {
        return {
          rule: "social-humanizer-provenance-recorded",
          message: `${row.section}: humanizador sim · Clarice PENDENTE (registrada com --record-clarice-pending, #13848). ` +
            "Levar ao resumo do gate; quando a Clarice voltar, rodá-la na seção e registrar com --record-run --step clarice.",
          source_issue: "#13848",
          severity: "warning" as const,
          file: "03-social.md",
        };
      }
      return {
        rule: "social-humanizer-provenance-recorded",
        message: `${row.section}: humanizador ${row.humanizador ? "sim" : "NÃO"} · Clarice ${row.clarice ? "sim" : "NÃO"}. ` +
          "Registre os passos executados com check-humanizer-social.ts --record-run --step humanizador|clarice " +
          "usando os snapshots pré/pós do arquivo inteiro (Stage 2 §2c); o selo --write sozinho não prova execução. " +
          `Se o editor editou esta seção no gate e quer manter o texto dele, rode ${keepCmd(row.section)} (#12361, #12398, #12511).` +
          (legacyCards
            ? " Aviso, não erro: o selo desta edição é anterior à prova dos cards (#12383)."
            : ""),
        source_issue: "#12331",
        // #9619: o post opcional UM não bloqueia os destaques.
        severity: row.section === "main_um" || legacyCards ? "warning" as const : "error" as const,
        file: "03-social.md",
      };
    });
}

/**
 * #6337: registra em `STAGE_2_RULES` os checks de
 * `scripts/check-stage2-invariants.ts` (#1072/#1073) que até aqui só rodavam
 * como passo em prosa do playbook (`orchestrator-stage-2-fallback.md` §2b, "Validator final Stage 2").
 * Mesma classe de gap que o #6305 fechou para o sentinel do humanizador
 * social (`checkSocialHumanizerSentinelWritten` acima): `pipeline-sentinel.ts
 * write --step 2` (#6009) não cobria nenhum destes 5 — uma sessão que
 * pulasse a chamada em prosa passava pelo gate mecânico sem detecção. O
 * passo em prosa continua existindo (roda mais cedo no Stage 2, dá erro com
 * mais contexto), mas deixa de ser a ÚNICA barreira.
 *
 * `checkUrlsAccessible` — o 6º check de `check-stage2-invariants.ts` — fica
 * de fora de propósito: é `async` e pode disparar rede (re-verificação de
 * URLs `needs_reverify` via `verify-accessibility.ts`); `InvariantRule.run`
 * é síncrono, e plugar um check de rede aqui mudaria a natureza do gate
 * `write --step 2` (hoje local/determinístico) sem necessidade — a issue
 * #6337 enumera 5 checks, não os 6.
 *
 * `toStage2InvariantViolation` traduz o `CheckResult` de
 * `check-stage2-invariants.ts` (`{ ok, label? }`) pro formato
 * `InvariantViolation[]` do registry — mesmo padrão de tradução usado pelos
 * demais checks desta seção.
 */
function toStage2InvariantViolation(
  result: Stage2InvariantCheckResult,
  ruleId: string,
  file: string,
): InvariantViolation[] {
  if (result.ok) return [];
  return [
    {
      rule: ruleId,
      message: result.label ?? `${ruleId}: check-stage2-invariants.ts reportou falha sem label`,
      source_issue: "#6337",
      severity: "error" as const,
      file,
    },
  ];
}

/**
 * #6337 (check 1/5): humanizador da newsletter rodou de fato —
 * `_internal/02-normalized.md` vs `_internal/02-humanized.md` não são
 * byte-idênticos. Distinto de `checkHumanizerRan`/`humanizer-ran` acima:
 * aquele valida um sinal indireto (snapshot presente + mtime não-stale) nos
 * arquivos FINAIS (`02-reviewed.md`); este diffa os dois intermediários
 * diretamente. Os dois se complementam — nenhum subsume o outro.
 */
function checkNewsletterHumanizadorDiffRan(editionDir: string): InvariantViolation[] {
  const internalDir = resolve(editionDir, "_internal");
  return toStage2InvariantViolation(
    checkNewsletterHumanizadorDiffPure(internalDir),
    "newsletter-humanizador-diff-ran",
    "_internal/02-humanized.md",
  );
}

/** #6337 (check 2/5): Clarice rodou de fato sobre `02-reviewed.md` (snapshot + suggestions.json presentes). */
function checkClariceRanInvariant(editionDir: string): InvariantViolation[] {
  return toStage2InvariantViolation(checkClariceRanPure(editionDir), "clarice-ran", "02-reviewed.md");
}

/** #6337 (check 3/5): `render-erro-intencional.ts` rodou — sem placeholder literal remanescente em `02-reviewed.md`. */
function checkErroIntencionalRenderedInvariant(editionDir: string): InvariantViolation[] {
  return toStage2InvariantViolation(checkErroIntencionalRenderedPure(editionDir), "erro-intencional-rendered", "02-reviewed.md");
}

/** #6337 (check 4/5): `_internal/intentional-error.json` existe (placeholder inserido por `render-erro-intencional.ts`). */
function checkIntentionalErrorJsonExistsInvariant(editionDir: string): InvariantViolation[] {
  return toStage2InvariantViolation(
    checkIntentionalErrorFrontmatterPure(editionDir),
    "intentional-error-json-exists",
    "_internal/intentional-error.json",
  );
}

/** #6337 (check 5/5): quando `reveal` já está preenchido, começa com prefixo temporal reconhecido pelo renderer da edição seguinte (#6139). */
function checkRevealTemporalPrefixInvariant(editionDir: string): InvariantViolation[] {
  return toStage2InvariantViolation(
    checkRevealTemporalPrefixPure(editionDir),
    "reveal-temporal-prefix",
    "_internal/intentional-error.json",
  );
}

/**
 * #2658: detecta ", e [gancho editorial]" em 03-social.md.
 * WARN-ONLY: chama a função diretamente (não via subprocess) para emitir
 * violations com `severity: "warning"` — visíveis no gate sem bloquear.
 *
 * Primo de #2526 (antítese-revelação) e #2494 (punchline de autoridade).
 */
function checkNoTrailingEditorialHookSocial(editionDir: string): InvariantViolation[] {
  const file = resolve(editionDir, "03-social.md");
  if (!existsSync(file)) return [];
  const md = readFileSync(file, "utf8");
  const result = lintTrailingEditorialHook(md);
  return result.matches.map((m) => ({
    rule: "social-no-trailing-editorial-hook",
    message:
      `linha ${m.line}: gancho editorial emendado via ", e" — mover o gancho pro corpo ou cortar (#2658): "...${m.context}..."`,
    source_issue: "#2658",
    severity: "warning" as const,
    file,
    line: m.line,
  }));
}

/**
 * #3213: USE MELHOR (pós `apply-stage2-caps.ts`, i.e. `01-approved-capped.json`)
 * deve ter pelo menos 2 itens acessíveis a quem está começando com IA (classe
 * `casual` ou `dev-iniciante` — ver `use-melhor-curation.ts` #2339). Reusa o
 * MESMO classificador que já alimenta `selectUseMelhorSplit` (cota 2+2) e o
 * warn de composição de `review-use-melhor.ts`, mas roda aqui — logo após os
 * caps de Stage 2 — sobre a seleção FINAL renderizada (não o pool bruto de
 * candidatos do Stage 1, onde `review-use-melhor.ts` já roda). Fecha o gap
 * real da edição 260710: o pool no Stage 1 podia ter candidato iniciante, mas
 * o cap/dedup de domínio do Stage 2 o descartou, e nenhum guard revalidava a
 * composição pós-cap antes do gate.
 *
 * WARN-ONLY (severity: warning) — mesma filosofia de toda a família de guards
 * de composição USE MELHOR (#1798/#2339/#3027/#3059): nunca bloqueia, porque
 * o pool do dia pode genuinamente não ter 2 candidatos iniciantes; o editor
 * decide no gate.
 */
function checkUseMelhorHasBeginnerMinimum(editionDir: string): InvariantViolation[] {
  const path = resolve(editionDir, "_internal", "01-approved-capped.json");
  if (!existsSync(path)) return [];
  let data: { use_melhor?: BeginnerMinimumItem[] };
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return [
      {
        rule: "use-melhor-beginner-minimum-parse-error",
        message: `Falha ao parsear ${path}: ${err instanceof Error ? err.message : String(err)}`,
        source_issue: "#3213",
        severity: "warning",
        file: path,
      },
    ];
  }
  const items = Array.isArray(data.use_melhor) ? data.use_melhor : [];
  const report = checkUseMelhorBeginnerMinimum(items);
  if (report.ok) return [];
  return [
    {
      rule: "use-melhor-beginner-minimum",
      message:
        `USE MELHOR tem só ${report.beginnerCount}/${report.min} item(ns) acessível(is) a ` +
        `iniciantes (casual/dev-iniciante) de ${report.total} no total. Revisar composição ` +
        `no gate — adicione um tutorial casual/dev-iniciante antes de aprovar (#3213).`,
      source_issue: "#3213",
      severity: "warning",
      file: path,
    },
  ];
}

/**
 * #6439: mesma checagem de `carousel-text-overflow` (Stage 4, `stage-4.ts`),
 * rodada aqui TAMBÉM no Stage 2 — logo após o `social-writer` escrever
 * `03-social.md`, em vez de só no gate de revisão. Reusa a MESMA função pura
 * (`checkCarouselTextOverflow`), nunca uma 2ª implementação: o objetivo do
 * #6439 é encurtar o loop de feedback (dispatch do agent é barato de repetir;
 * reescrita manual no gate + 2 rodadas de humanizador não é), não duplicar a
 * regra.
 *
 * Achado que motivou (edição 260828, issue #6439): o teto do prompt do
 * `social-writer` (`.claude/agents/social-writer.md`, "~260 caracteres") é
 * orientativo — o agente pode estourar mesmo assim (5 parágrafos entre 313 e
 * 368 chars nessa edição), e antes disso só era detectado no gate do Stage 4,
 * já tarde pra ser barato de corrigir.
 */
function checkCarouselTextOverflowStage2(editionDir: string): InvariantViolation[] {
  return checkCarouselTextOverflow(editionDir);
}

export const STAGE_2_RULES: InvariantRule[] = [
  {
    id: "reviewed-passes-all-lints",
    description: "02-reviewed.md passa lint-newsletter-md granulares, incl. destaque sem categoria NOTÍCIAS (#964, #8200/#9105), resumos do pool completos/traduzidos (#9358) e itens de seção com URL resolvível pelo parser real (#3821/#10311)",
    source_issue: "#964",
    stage: 2,
    run: checkReviewedPassesAllLints,
  },
  {
    id: "reviewed-titles-per-highlight",
    description: "02-reviewed.md tem 1 título por destaque depois do gate/title-picker (#159); fora do pré-gate (`--phase pre-gate`), onde 3 opções são o esperado (#14266)",
    source_issue: "#159",
    stage: 2,
    postGateOnly: true,
    run: checkReviewedTitlesPerHighlight,
  },
  {
    id: "social-passes-lints",
    description: "03-social.md passa linkedin-schema + relative-time + post_pixel-matches-d1 + personal-post-no-newsletter-deixis + platform-headers-unicos + humanizer-section-coverage (#595, #1861, #2148, #3388)",
    source_issue: "#595",
    stage: 2,
    run: checkSocialPassesLints,
  },
  {
    id: "por-que-isso-importa-separate-line",
    description: "'Por que isso importa:' em linha separada (editorial-rules)",
    source_issue: "#editorial-rules",
    stage: 2,
    run: checkPorQueIssoImportaSeparate,
  },
  {
    id: "humanizer-ran",
    description: "humanizer rodou em 02-reviewed.md + 03-social.md (#1385)",
    source_issue: "#1385",
    stage: 2,
    run: checkHumanizerRan,
  },
  {
    id: "social-humanizer-sentinel-written",
    description: "check-humanizer-social.ts --write rodou de fato no fim do Stage 2 — sentinel .humanizer-social-done.json existe e bate com 03-social.md atual (#6305)",
    source_issue: "#6305",
    stage: 2,
    run: checkSocialHumanizerSentinelWritten,
  },
  {
    id: "social-humanizer-provenance-recorded",
    description: "Humanizador e Clarice registrados por conteúdo antes de concluir Stage 2 (#12331)",
    source_issue: "#12331",
    stage: 2,
    run: checkSocialHumanizerProvenance,
  },
  {
    id: "newsletter-humanizador-diff-ran",
    description: "humanizador da newsletter rodou (diff _internal/02-normalized.md vs _internal/02-humanized.md) (#6337, #1072)",
    source_issue: "#6337",
    stage: 2,
    run: checkNewsletterHumanizadorDiffRan,
  },
  {
    id: "clarice-ran",
    description: "Clarice rodou de fato sobre 02-reviewed.md (snapshot + suggestions.json presentes) (#6337, #1402)",
    source_issue: "#6337",
    stage: 2,
    run: checkClariceRanInvariant,
  },
  {
    id: "erro-intencional-rendered",
    description: "render-erro-intencional.ts rodou — sem placeholder literal remanescente em 02-reviewed.md (#6337, #1073)",
    source_issue: "#6337",
    stage: 2,
    run: checkErroIntencionalRenderedInvariant,
  },
  {
    id: "intentional-error-json-exists",
    description: "_internal/intentional-error.json existe — render-erro-intencional.ts inseriu o placeholder (#6337, #2284/#3222)",
    source_issue: "#6337",
    stage: 2,
    run: checkIntentionalErrorJsonExistsInvariant,
  },
  {
    id: "reveal-temporal-prefix",
    description: "intentional-error.json.reveal (quando preenchido) começa com prefixo temporal reconhecido pelo renderer da edição seguinte (#6337, #6139)",
    source_issue: "#6337",
    stage: 2,
    run: checkRevealTemporalPrefixInvariant,
  },
  {
    id: "intentional-error-not-recent-repeat",
    description: "erro intencional não reusa wrong_value nem correct_value (ambos error, #12612) de edição dos últimos 30 dias em data/intentional-errors.jsonl (#9101)",
    source_issue: "#9101",
    stage: 2,
    run: (editionDir) => checkIntentionalErrorNotRecentRepeat(editionDir),
  },
  {
    id: "social-no-trailing-editorial-hook",
    description: "03-social.md sem gancho editorial emendado via ', e' — warn-only (#2658)",
    source_issue: "#2658",
    stage: 2,
    run: checkNoTrailingEditorialHookSocial,
  },
  {
    id: "use-melhor-beginner-minimum",
    description: "USE MELHOR (pós-caps) tem ≥2 itens acessíveis a iniciantes — warn-only (#3213)",
    source_issue: "#3213",
    stage: 2,
    run: checkUseMelhorHasBeginnerMinimum,
  },
  {
    id: "carousel-text-overflow",
    description: "parágrafo de 03-social.md não cabe no card do carrossel diário em tamanho fixo, ou `## d{N}-cards` sem exatamente 3 parágrafos — mesma checagem do Stage 4, rodada cedo (#6439, #6078, #14019)",
    source_issue: "#6439",
    stage: 2,
    run: checkCarouselTextOverflowStage2,
  },
  {
    id: "box-divulgacao-expiry",
    description: "caixa de boxes_divulgacao (slot 0/1/2) com expires: vencido, perto de vencer (≤3 dias) ou malformado, e caixa vencida presente no box da edição — mesma checagem do Stage 4, rodada logo após o stitch (#10174, #10214, warning-only)",
    source_issue: "#10174",
    stage: 2,
    run: (editionDir: string) => checkBoxDivulgacaoExpiry(editionDir),
  },
  {
    id: "reviewed-unknown-template-marker",
    description: "02-reviewed.md com {{...}} que não é merge tag conhecida do ESP — mesma checagem do Stage 4, rodada logo após o stitch (#13252)",
    source_issue: "#13252",
    stage: 2,
    run: checkReviewedUnknownTemplateMarkers,
  },
  {
    id: "reviewed-duplicate-closing-block",
    description: "02-reviewed.md com o bloco Para encerrar duplicado — mesma checagem do Stage 4, rodada logo após o stitch (#13252)",
    source_issue: "#13252",
    stage: 2,
    run: checkReviewedDuplicateClosingBlock,
  },
  {
    id: "reviewed-html-entity-leak",
    description: "02-reviewed.md com entidade HTML literal no texto (&#215;, &#x27;) — mesma checagem do Stage 4, rodada logo após o stitch (#14680, warning-only)",
    source_issue: "#14680",
    stage: 2,
    run: checkReviewedHtmlEntityLeak,
  },
];

export {
  checkReviewedPassesAllLints,
  checkSocialPassesLints,
  checkPorQueIssoImportaSeparate,
  checkHumanizerRan,
  checkNewsletterHumanizadorDiffRan,
  checkClariceRanInvariant,
  checkErroIntencionalRenderedInvariant,
  checkIntentionalErrorJsonExistsInvariant,
  checkRevealTemporalPrefixInvariant,
  checkNoTrailingEditorialHookSocial,
  checkUseMelhorHasBeginnerMinimum,
  checkCarouselTextOverflowStage2,
};
