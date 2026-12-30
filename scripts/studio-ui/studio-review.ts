/**
 * studio-review.ts (#3559 — Studio UI fatia 5: revisão de conteúdo rica)
 *
 * Camada de leitura/escrita + lint + diff + preview pro painel de revisão
 * dos 3 arquivos gate-facing de uma edição (`01-categorized.md`,
 * `02-reviewed.md`, `03-social.md`) — a fatia de AÇÃO do epic #3554 (as
 * fatias anteriores, #3555/#3558/#3562/#3563, são todas read-only).
 *
 * Arquivos PRÓPRIOS desta fatia (convenção pedida no dispatch: não tocar
 * `server.ts` além de registro aditivo de rotas, pra não colidir com os
 * outros painéis em construção em paralelo, #3556/#3562).
 *
 * Design (ver PR body pra rationale completo):
 *   - Baseline "versão do agente": capturada preguiçosamente na 1ª leitura
 *     de um arquivo pelo painel (`_internal/studio-review-baseline/{arquivo}.md`,
 *     nunca sincronizado pro Drive — é acessório interno do Studio, análogo
 *     a `_internal/*`). O editor pode resetar explicitamente
 *     (`resetBaseline`) se quiser tratar o estado atual como novo baseline
 *     (ex: depois de um re-run de Stage 2).
 *   - Save é ESCRITA DIRETA do conteúdo inteiro — o Studio *é* a sessão local
 *     do editor (não um agente fazendo edição cirúrgica de terceiros); #495
 *     mira em agentes editando por cima do editor, não o editor editando o
 *     próprio conteúdo. #494 (pull do Drive antes de abrir) foi removido em
 *     #3723 — #3636 já tinha aposentado o Drive sync do fluxo diário, então
 *     a pasta da edição não existe mais lá pra puxar.
 *   - Lints reusam as funções PURAS já exportadas por
 *     `lint-newsletter-md.ts` / `lint-social-md.ts` / `validate-lancamentos.ts`
 *     — nenhuma regra é reimplementada aqui, só orquestrada. Fail-soft por
 *     check: uma exceção num check vira `{ ok: false, crashed: true, error }`
 *     em vez de derrubar o batch inteiro (#3559 princípio "erro de lint não
 *     derruba o Studio").
 *   - Preview reusa `extractContent` + `renderHTML({ fullDocument: true })`
 *     do pipeline (mesmo render usado no Stage 4) — zero reimplementação de
 *     template.
 *   - #3635: 4º slug `html-final` → `_internal/newsletter-final.html`, o
 *     HTML que a Etapa 4 pré-renderiza e a Etapa 5 PUBLICA de verdade (não é
 *     só o preview acima, que é derivado do MD). Opt-in, "última milha":
 *     reusa a mesma máquina de read/save/diff/baseline dos outros 3 slugs
 *     (generalizada via `REVIEW_FILES`), mas SEM lints (HTML não-Markdown,
 *     ver `lintHtmlFinal`). Risco explícito: qualquer re-render a
 *     partir do MD (rodar a Etapa 4 de novo) sobrescreve edições manuais
 *     feitas aqui sem aviso automático da pipeline — o guard de divergência
 *     fica do lado do cliente (`revisao.js`), que consulta
 *     `GET .../review/html-final/diff` (mesma rota genérica de diff, já
 *     roteada por `isReviewSlug`) e avisa antes de salvar um dos outros 3
 *     slugs quando o HTML final diverge do baseline (= foi editado
 *     manualmente desde a última vez que a Etapa 4 rodou).
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { resolve, dirname, basename, extname } from "node:path";
import { resolveEditionDir } from "../lib/find-current-edition.ts";
import { diffLines, diffIsEmpty, type DiffLine } from "./text-diff.ts";
import { extractContent } from "../lib/newsletter-parse.ts";
import { findOrphanBoxWarnings } from "../lib/newsletter-parse.ts";
import { renderHTML } from "../lib/newsletter-render-html.ts";
import { adicionarPerguntaNaPrevia, lerPerguntaFrequencia } from "../lib/pergunta-frequencia-previa.ts";
import { substituteImagePlaceholders } from "../substitute-image-urls.ts";
// #3663: preview do conteúdo social (03-social.md) — reusa o MESMO
// parser/renderer que a pipeline REAL usa no Stage 4 (§4b step 3 de
// orchestrator-stage-4.md) pra gerar `_internal/social-preview.html`, em vez
// de reimplementar o parsing de `## d1/d2/d3` por plataforma aqui.
import { parsePlatforms, buildSocialHtml, resolveUseMelhorCaptionTitle, type ImageMap } from "../render-social-html.ts";
import { previewInstagramFormats } from "../lib/carousel-rotation-edition.ts"; // #16644
import { USE_MELHOR_POST_ID, describeUseMelhorPostStatus, loadUseMelhorPostConfigState } from "../lib/use-melhor-post.ts"; // #9568
import { gatherUseMelhorStatusInput } from "../lib/use-melhor-status.ts"; // #9568
import { readUseMelhorCarouselStamp } from "../lib/use-melhor-carousel.ts"; // #9568
import {
  CAROUSEL_SLIDE_SLOTS,
  carouselCoverFilename,
  carouselImageKeys,
  carouselSlideFilename,
} from "../lib/daily-carousel-card.ts"; // #17904
import { carouselSwipeCoverFilename } from "../lib/social-card-4x5.ts"; // #17904
import {
  countTitlesPerHighlight,
  checkWhyMattersFormat,
  checkEaiSection,
  lintIntroCount,
  checkCoverageLine,
  checkDestaqueMinChars,
  checkDestaqueMaxChars,
  checkSectionItemFormat,
  lintMultilineLinks,
  lintRelativeTime as lintNewsletterRelativeTime,
  checkUseMelhorSemTempo,
  checkSecondaryItemsHaveSummary,
  checkTitlePublisherSuffix,
  checkTitleTrailingPeriod,
  checkNoTrailingEllipsis,
  checkMidSentenceEllipsis,
  checkRadarSummaryMatchesTitle, // #8594
  checkTitleMentionsIA,
  checkNoUntranslatedSummary,
  checkVideoLinksAreYoutube,
  lintCalloutPlacement,
  lintStackedIntroCallouts,
  checkSectionCounts,
  lintNewsletter,
  checkNoXmlArtifacts,
  checkBannedLexicon,
} from "../lint-newsletter-md.ts";
// #4077: guard de tool-call-artifact vazado no fim do arquivo — mesma
// definição de padrão usada pelo lint acima (`checkNoXmlArtifacts`) E pelo
// guard de escrita (`saveReviewFile` abaixo), pra nunca divergir as duas
// redes de segurança.
import { stripTrailingToolCallArtifact } from "../lib/lint-checks/no-xml-artifacts.ts";
import type { ApprovedJson } from "../lib/lint-checks/url-bucket.ts";
import {
  lintSocialMd,
  lintRelativeTime as lintSocialRelativeTime,
  lintTrailingQuestion,
  lintLinkedinSchema,
  lintPostPixelMatchesD1,
  lintPersonalPostNewsletterDeixis,
  lintLinkedinEmailCTA,
  lintInstagramEmailCTA,
  lintLinkedinPageLink,
  lintPlatformHeadersUnique,
  lintCredentialBio,
  lintAntithesisReveal,
  lintTrailingEditorialHook,
  checkBannedLexicon as checkSocialBannedLexicon,
} from "../lint-social-md.ts";
import { validateLancamentos, loadToolAllowlist } from "../validate-lancamentos.ts";
// #6447 Fatia 1 (achado 4): o Studio não rodava os mesmos 2 lints
// GATE-BLOCKING do gate real sobre `02-reviewed.md` — `validate-domain-diversity.ts`
// (só existia no orchestrator §4c.2) e `validate-lancamentos.ts` (só rodava
// aqui sobre `01-categorized.md`, nunca sobre a versão pós-escrita). Reusa as
// mesmas funções puras, sem reimplementar regra nenhuma — mesmo princípio já
// documentado no topo do arquivo ("Lints reusam as funções PURAS...").
import { validateDomainDiversity } from "../validate-domain-diversity.ts";
import { checkIntentionalError } from "../lib/lint-checks/intentional-error.ts";
// #3806 (Opção B spike): mapeamento determinístico campo -> região do MD
// pro título de destaque, editável na visão renderizada.
import { replaceDestaqueTitleInMd } from "../extract-destaques.ts";
// #6447 Fatia 2: editor estruturado por destaque (título por opção + corpo +
// "por que isso importa" + URL) — parser/serializer puros, mesmo princípio
// de reuso de `replaceDestaqueTitleInMd` acima (edição cirúrgica, só o bloco
// do destaque tocado).
import {
  parseHighlightBlocks,
  applyHighlightEdit,
  type HighlightEdit,
} from "../lib/lint-checks/highlight-block-edit.ts";
// #6447 Fatia 2: limite de chars por opção de título — o painel client-side
// lê o valor da resposta HTTP em vez de repetir o número (ver rv-highlights.js).
// #11254: era o teto fixo de 52 (`MAX_TITLE_LENGTH`), sem justificativa; o único
// limite que é CONTAGEM de caracteres agora é o do assunto do e-mail (título do
// D1, `MAX_SUBJECT_LENGTH`). O do card 4x5 depende da quebra de linha e vem no
// lint `title-card-4x5`, não no contador.
import { MAX_SUBJECT_LENGTH, checkTitleCardFit, checkTitleEmailSubject } from "../lib/lint-checks/title-limits.ts";
import { SHORTS_FEED_VISIBLE_TITLE_CHARS, checkD1ShortsFrontLoad } from "../lib/lint-checks/title-shorts-front-load.ts"; // #12464

// ── Arquivos revisáveis ─────────────────────────────────────────────────

export type ReviewSlug = "categorized" | "reviewed" | "social" | "html-final" | "html-final-patronos";

export const REVIEW_FILES: Record<ReviewSlug, string> = {
  categorized: "01-categorized.md",
  reviewed: "02-reviewed.md",
  social: "03-social.md",
  // #3635: última milha — HTML final que a Etapa 4 pré-renderiza e a Etapa 5
  // publica de verdade (não é só preview). Editável diretamente no painel
  // como camada de acabamento OPT-IN, fora do fluxo de lint/Drive/MD — ver
  // nota de design no topo do arquivo.
  "html-final": "_internal/newsletter-final.html",
  // #4275 (Fase 1 — "Gerar e revisar"): variante Patronos do HTML final,
  // gerada manualmente via `npx tsx scripts/render-newsletter-html.ts
  // {edition-dir} --full --patronos --out {edition-dir}/_internal/newsletter-final-patronos.html`
  // (não auto-gerada pelo Stage 4 nesta fase — ver issue #4275 pro raciocínio).
  // MESMO mecanismo genérico de leitura/save/diff/baseline do slug
  // `html-final` acima — reusa `REVIEW_FILES`/`isReviewSlug`, sem endpoint
  // dedicado.
  "html-final-patronos": "_internal/newsletter-final-patronos.html",
};

export function isReviewSlug(v: string): v is ReviewSlug {
  return (
    v === "categorized" ||
    v === "reviewed" ||
    v === "social" ||
    v === "html-final" ||
    v === "html-final-patronos"
  );
}

const AAMMDD_RE = /^\d{6}$/;

export interface ResolvedReviewFile {
  aammdd: string;
  slug: ReviewSlug;
  filename: string;
  editionDir: string; // absoluto
  filePath: string; // absoluto
  baselinePath: string; // absoluto
}

/** Resolve os paths envolvidos — retorna `null` quando AAMMDD é inválido. */
export function resolveReviewFile(
  rootDir: string,
  aammdd: string,
  slug: string,
): ResolvedReviewFile | null {
  if (!AAMMDD_RE.test(aammdd) || !isReviewSlug(slug)) return null;
  const editionsRootAbs = resolve(rootDir, "data", "editions");
  const editionDir = resolveEditionDir(editionsRootAbs, aammdd);
  const filename = REVIEW_FILES[slug];
  const filePath = resolve(editionDir, filename);
  // basename(filename) — não `filename` cru — pra `html-final` não criar uma
  // subpasta `_internal/` aninhada dentro do baseline dir (`filename` para
  // esse slug é `_internal/newsletter-final.html`, com separador). Sem
  // efeito nos outros 3 slugs (já são basename puro, sem separador).
  // #3829: pro slug `html-final` especificamente, esta MESMA fórmula é
  // recalculada de forma independente em `htmlFinalBaselinePath`
  // (`scripts/substitute-image-urls.ts`) — é lá que a Etapa 4 refresca o
  // baseline logo após (re)escrever `newsletter-final.html`. Mudar o formato
  // do path aqui sem espelhar lá reabre o bug do banner travado.
  const baselinePath = resolve(
    editionDir,
    "_internal",
    "studio-review-baseline",
    `${basename(filename)}.md`,
  );
  return { aammdd, slug, filename, editionDir, filePath, baselinePath };
}

/** Garante que existe um baseline capturado — cria a partir do conteúdo
 * ATUAL na 1ª chamada (arquivo do baseline ausente). Idempotente: chamadas
 * seguintes não sobrescrevem (a captura é "a versão que o agente entregou",
 * não "a última vez que alguém leu"). */
function ensureBaseline(resolved: ResolvedReviewFile, currentContent: string): string {
  if (existsSync(resolved.baselinePath)) {
    return readFileSync(resolved.baselinePath, "utf8");
  }
  mkdirSync(dirname(resolved.baselinePath), { recursive: true });
  writeFileSync(resolved.baselinePath, currentContent, "utf8");
  return currentContent;
}

export interface ReviewFileState {
  ok: boolean;
  error?: string;
  aammdd: string;
  slug: ReviewSlug;
  filename: string;
  exists: boolean;
  content: string;
  baseline: string;
  modifiedAt: string | null;
}

/** Lê o estado atual de um arquivo revisável — captura baseline se ausente. */
export function readReviewFile(rootDir: string, aammdd: string, slug: string): ReviewFileState {
  const resolved = resolveReviewFile(rootDir, aammdd, slug);
  if (!resolved) {
    return {
      ok: false,
      error: "AAMMDD ou arquivo inválido",
      aammdd,
      slug: (isReviewSlug(slug) ? slug : "reviewed") as ReviewSlug,
      filename: "",
      exists: false,
      content: "",
      baseline: "",
      modifiedAt: null,
    };
  }
  if (!existsSync(resolved.filePath)) {
    return {
      ok: true,
      aammdd,
      slug: resolved.slug,
      filename: resolved.filename,
      exists: false,
      content: "",
      baseline: "",
      modifiedAt: null,
    };
  }
  const content = readFileSync(resolved.filePath, "utf8");
  const baseline = ensureBaseline(resolved, content);
  const modifiedAt = statSync(resolved.filePath).mtime.toISOString();
  return {
    ok: true,
    aammdd,
    slug: resolved.slug,
    filename: resolved.filename,
    exists: true,
    content,
    baseline,
    modifiedAt,
  };
}

export interface SaveReviewOptions {
  /**
   * mtime (ISO 8601) do arquivo tal como o client o viu quando abriu/carregou
   * o painel (`GET .../review/:slug` → `modifiedAt`, `null` quando o arquivo
   * ainda não existia naquele momento) — usado pra detectar escrita
   * concorrente (#3729: editor salva no Studio no exato momento em que o
   * pipeline reescreveu o mesmo arquivo por baixo — title-picker, Clarice,
   * humanizador). `undefined` (campo omitido) pula a checagem inteiramente —
   * mantém compat com chamadas que não têm noção de baseline temporal (scripts
   * internos, `resetBaseline`, chamadas de teste pré-#3729).
   */
  expectedModifiedAt?: string | null;
  /**
   * `true` = ignora divergência detectada e sobrescreve mesmo assim — usado
   * quando o client já avisou o editor (dialog de conflito) e ele confirmou
   * explicitamente que quer sobrescrever (#3729).
   */
  force?: boolean;
}

export interface SaveReviewResult {
  ok: boolean;
  error?: string;
  filename: string;
  modifiedAt: string | null;
  /**
   * `true` quando o save foi recusado por divergência entre
   * `expectedModifiedAt` e o mtime atual em disco (#3729) — o caller HTTP
   * responde 409 (não 400) nesse caso, pro client distinguir "erro" de
   * "conflito, decida o que fazer".
   */
  conflict?: boolean;
  /** mtime atual em disco no momento da tentativa — só presente quando
   * `conflict` é `true`, pro client decidir entre sobrescrever (force) ou
   * recarregar a versão do disco. */
  currentModifiedAt?: string | null;
  /**
   * #4077: presente quando `saveReviewFile` detectou e removeu uma tag de
   * tool-call crua (`</content>`, `</invoke>`, `</function_calls>`) grudada
   * no fim do conteúdo recebido, ANTES de escrever em disco — o painel de
   * revisão nunca escreve XML legítimo, então isso só acontece quando um
   * payload de tool-call vazou no caminho de save (ex: chat drawer). O save
   * prossegue normalmente com o conteúdo sanitizado (`ok: true`) — não é um
   * `conflict`, é uma correção silenciosa na origem; o texto removido fica
   * aqui pra quem quiser logar/alertar.
   */
  sanitizedArtifact?: string;
}

/** mtime (ISO) do arquivo em disco agora, ou `null` se ele não existe. */
function currentMtimeOf(filePath: string): string | null {
  return existsSync(filePath) ? statSync(filePath).mtime.toISOString() : null;
}

/** Escreve o conteúdo inteiro do editor de volta no arquivo — o Studio é a
 * sessão local ativa do editor (ver nota de design no topo do arquivo).
 *
 * #3729 (warn-before-save): quando `opts.expectedModifiedAt` é fornecido (não
 * `undefined`) e `opts.force` não é `true`, compara contra o mtime ATUAL em
 * disco antes de escrever. Divergência (ex: pipeline reescreveu o arquivo
 * depois que o editor abriu o painel) aborta o write e retorna
 * `{ conflict: true }` em vez de sobrescrever silenciosamente — mesmo padrão
 * de reference do guard de divergência client-side já usado pro slug
 * `html-final` desde #3635, mas aqui detectando divergência do PRÓPRIO
 * arquivo sendo salvo, não de um arquivo derivado. Escopo explícito: protege
 * o save do EDITOR de sobrescrever uma escrita do PIPELINE — não o inverso
 * (ver CLAUDE.md, risco residual documentado). */
export function saveReviewFile(
  rootDir: string,
  aammdd: string,
  slug: string,
  content: string,
  opts: SaveReviewOptions = {},
): SaveReviewResult {
  const resolved = resolveReviewFile(rootDir, aammdd, slug);
  if (!resolved) return { ok: false, error: "AAMMDD ou arquivo inválido", filename: "", modifiedAt: null };
  if (!existsSync(resolved.editionDir)) {
    return { ok: false, error: `edição não encontrada: ${aammdd}`, filename: resolved.filename, modifiedAt: null };
  }
  if (!opts.force && opts.expectedModifiedAt !== undefined) {
    const currentModifiedAt = currentMtimeOf(resolved.filePath);
    if (currentModifiedAt !== opts.expectedModifiedAt) {
      return {
        ok: false,
        error: "o arquivo foi modificado desde que você abriu o painel — recarregue ou sobrescreva explicitamente",
        filename: resolved.filename,
        modifiedAt: currentModifiedAt,
        conflict: true,
        currentModifiedAt,
      };
    }
  }
  // #4077: guard contra tag de tool-call crua grudada no fim do conteúdo —
  // o painel de revisão nunca escreve XML legítimo, então isso só pode ser
  // um payload de tool-call vazado num caminho de save assistido (chat
  // drawer, etc). Strippa em vez de recusar o save inteiro: o conteúdo
  // editorial legítimo antes do artefato é preservado, o editor não perde a
  // edição por causa de 21 bytes de lixo que ele nem colocou lá. Roda pra
  // TODOS os slugs (não só `reviewed`) — o mesmo caminho de escrita serve
  // `categorized`/`social`/`html-final` também.
  const { content: sanitizedContent, stripped } = stripTrailingToolCallArtifact(content);
  try {
    // mkdir recursivo do dirname — no-op pros 3 slugs de raiz (dirname já é
    // editionDir, sempre existente), mas necessário pro slug `html-final`
    // (dirname = editionDir/_internal, que pode não existir se o editor
    // salvar antes de qualquer stage ter rodado, ex: edição recém-criada).
    mkdirSync(dirname(resolved.filePath), { recursive: true });
    writeFileSync(resolved.filePath, sanitizedContent, "utf8");
    const modifiedAt = statSync(resolved.filePath).mtime.toISOString();
    return {
      ok: true,
      filename: resolved.filename,
      modifiedAt,
      ...(stripped !== null ? { sanitizedArtifact: stripped } : {}),
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message, filename: resolved.filename, modifiedAt: null };
  }
}

// ── Edição visual de campo (#3806, Opção B — spike título de destaque) ────

export interface ApplyDestaqueTitleEditResult extends SaveReviewResult {
  /** Lint do conteúdo NOVO (pós-edição), rodado com o mesmo `runReviewLints`
   * de sempre — ausente quando o save falhou/teve conflito (nada foi escrito,
   * lint sobre um conteúdo descartado não ajudaria o caller). */
  lint?: LintReport;
}

/**
 * Aplica a edição visual do título do destaque `n` em `02-reviewed.md`: lê o
 * conteúdo atual, reescreve SÓ a região do título via
 * `replaceDestaqueTitleInMd` (preserva o resto do arquivo), roda os lints de
 * sempre sobre o resultado, e salva via `saveReviewFile` — reusando o MESMO
 * guard de conflito mtime (`expectedModifiedAt`/`force`, #3729) sem
 * duplicá-lo: se o conteúdo lido aqui já estiver obsoleto (o painel salvou
 * uma versão mais nova entre o GET que o client fez e este PUT), a MESMA
 * checagem de `saveReviewFile` recusa o write antes de qualquer coisa chegar
 * no disco — não precisa de uma checagem extra "antes de ler" (ver PR body
 * do #3806 pra rationale).
 *
 * Só o slug `reviewed` é suportado (a única região mapeada nesta 1ª fatia,
 * ver escopo do #3806) — chamado sempre com esse slug fixo pelo caller HTTP.
 */
export function applyDestaqueTitleEdit(
  rootDir: string,
  aammdd: string,
  n: 1 | 2 | 3,
  newTitle: string,
  opts: SaveReviewOptions = {},
): ApplyDestaqueTitleEditResult {
  const resolved = resolveReviewFile(rootDir, aammdd, "reviewed");
  if (!resolved) return { ok: false, error: "AAMMDD inválido", filename: "", modifiedAt: null };
  if (!existsSync(resolved.filePath)) {
    return {
      ok: false,
      error: "02-reviewed.md ainda não existe nesta edição",
      filename: resolved.filename,
      modifiedAt: null,
    };
  }
  const current = readFileSync(resolved.filePath, "utf8");
  const replaced = replaceDestaqueTitleInMd(current, n, newTitle);
  if (!replaced.ok || replaced.md === undefined) {
    return {
      ok: false,
      error: replaced.error ?? "falha ao aplicar edição de título",
      filename: resolved.filename,
      modifiedAt: null,
    };
  }
  const saveResult = saveReviewFile(rootDir, aammdd, "reviewed", replaced.md, opts);
  if (!saveResult.ok) return saveResult;
  return { ...saveResult, lint: runReviewLints(rootDir, resolved.editionDir, "reviewed", replaced.md) };
}

// ── Editor estruturado por destaque (#6447 Fatia 2) ────────────────────────

export interface HighlightsSummary {
  available: boolean;
  /** Ausente quando `available` é `false`. */
  highlights?: ReturnType<typeof parseHighlightBlocks>["blocks"];
  /** mtime (ISO) de `02-reviewed.md` — mesmo campo/mecanismo de
   * `GET .../review/:slug`, reusado pra alimentar o MESMO guard de conflito
   * 409 (`expectedModifiedAt`) que `saveReviewFile` já implementa (#3729),
   * sem duplicar o mecanismo pro editor estruturado. */
  modifiedAt?: string | null;
  /** Presente quando `available` é `false` — motivo (arquivo ainda não
   * existe nesta edição, ou AAMMDD inválido). */
  note?: string;
  /** #6447 Fatia 2: limite de chars por opção de título (`MAX_SUBJECT_LENGTH`
   * desde #11254 — teto do assunto do e-mail, aviso, nunca bloqueio) — sempre presente
   * (independe de `available`), pro client nunca precisar hardcodar o número.
   * Vale só para o D1, o único título que vira assunto: o client aplica via
   * `titleLimitForHighlight` e mostra D2/D3 sem teto (#11329). */
  maxTitleLength: number;
}

/** Lê `02-reviewed.md` e devolve os blocos DESTAQUE já estruturados —
 * fail-soft, mesmo padrão de `studio-gate.ts` (arquivo ausente nunca lança,
 * vira `{ available: false, note }`). */
export function readHighlightsSummary(rootDir: string, aammdd: string): HighlightsSummary {
  const state = readReviewFile(rootDir, aammdd, "reviewed");
  if (!state.ok) {
    return { available: false, note: state.error ?? "AAMMDD ou arquivo inválido", maxTitleLength: MAX_SUBJECT_LENGTH };
  }
  if (!state.exists) {
    return {
      available: false,
      note: "02-reviewed.md ainda não existe nesta edição",
      maxTitleLength: MAX_SUBJECT_LENGTH,
    };
  }
  const { blocks } = parseHighlightBlocks(state.content);
  return { available: true, highlights: blocks, modifiedAt: state.modifiedAt, maxTitleLength: MAX_SUBJECT_LENGTH };
}

export interface ApplyHighlightBlockEditResult extends SaveReviewResult {
  /** Lint do conteúdo NOVO (pós-edição) — mesmo padrão de
   * `ApplyDestaqueTitleEditResult.lint` (#3806): ausente quando o save falhou
   * ou teve conflito (nada foi escrito). */
  lint?: LintReport;
}

/**
 * Aplica a edição estruturada do destaque `n` em `02-reviewed.md`: lê o
 * conteúdo atual, reescreve SÓ o bloco daquele destaque via
 * `applyHighlightEdit` (preserva o resto do arquivo byte a byte), roda os
 * lints de sempre sobre o resultado, e salva via `saveReviewFile` — reusando
 * o MESMO guard de conflito mtime (`expectedModifiedAt`/`force`, #3729) que
 * `applyDestaqueTitleEdit` já reusa, sem duplicá-lo (ver docstring de lá).
 */
export function applyHighlightBlockEdit(
  rootDir: string,
  aammdd: string,
  n: number,
  edit: HighlightEdit,
  opts: SaveReviewOptions = {},
): ApplyHighlightBlockEditResult {
  const resolved = resolveReviewFile(rootDir, aammdd, "reviewed");
  if (!resolved) return { ok: false, error: "AAMMDD inválido", filename: "", modifiedAt: null };
  if (!existsSync(resolved.filePath)) {
    return {
      ok: false,
      error: "02-reviewed.md ainda não existe nesta edição",
      filename: resolved.filename,
      modifiedAt: null,
    };
  }
  const current = readFileSync(resolved.filePath, "utf8");
  const applied = applyHighlightEdit(current, n, edit);
  if (!applied.ok || applied.md === undefined) {
    return {
      ok: false,
      error: applied.error ?? "falha ao aplicar edição do destaque",
      filename: resolved.filename,
      modifiedAt: null,
    };
  }
  const saveResult = saveReviewFile(rootDir, aammdd, "reviewed", applied.md, opts);
  if (!saveResult.ok) return saveResult;
  return { ...saveResult, lint: runReviewLints(rootDir, resolved.editionDir, "reviewed", applied.md) };
}

/** Reseta o baseline pro conteúdo atual (editor decide "isto agora é a nova
 * versão de referência" — ex: depois de um re-run manual de Stage 2). */
export function resetBaseline(rootDir: string, aammdd: string, slug: string): SaveReviewResult {
  const resolved = resolveReviewFile(rootDir, aammdd, slug);
  if (!resolved) return { ok: false, error: "AAMMDD ou arquivo inválido", filename: "", modifiedAt: null };
  if (!existsSync(resolved.filePath)) {
    return { ok: false, error: `arquivo ainda não existe: ${resolved.filename}`, filename: resolved.filename, modifiedAt: null };
  }
  const content = readFileSync(resolved.filePath, "utf8");
  mkdirSync(dirname(resolved.baselinePath), { recursive: true });
  writeFileSync(resolved.baselinePath, content, "utf8");
  return { ok: true, filename: resolved.filename, modifiedAt: new Date().toISOString() };
}

export interface ReviewDiffResult {
  ok: boolean;
  error?: string;
  filename: string;
  isEmpty: boolean;
  lines: DiffLine[];
}

/** Diff do conteúdo ATUAL em disco vs. o baseline capturado. */
export function computeReviewDiff(rootDir: string, aammdd: string, slug: string): ReviewDiffResult {
  const state = readReviewFile(rootDir, aammdd, slug);
  if (!state.ok) return { ok: false, error: state.error, filename: state.filename, isEmpty: true, lines: [] };
  if (!state.exists) {
    return { ok: true, filename: state.filename, isEmpty: true, lines: [] };
  }
  const lines = diffLines(state.baseline, state.content);
  return { ok: true, filename: state.filename, isEmpty: diffIsEmpty(lines), lines };
}

// ── Lints ────────────────────────────────────────────────────────────────

export interface LintCheckResult {
  id: string;
  label: string;
  /** `false` = achado bloqueia o gate na pipeline real; `true` = warn-only
   * (mesma classificação documentada em lint-newsletter-md.ts/lint-social-md.ts). */
  blocking: boolean;
  ok: boolean;
  /** `true` quando o check lançou exceção — fail-soft, não derruba o batch. */
  crashed: boolean;
  detail?: unknown;
  error?: string;
}

export interface LintReport {
  ok: boolean; // agregado: false se algum check BLOCKING falhou ou crashou
  checks: LintCheckResult[];
  skipped: string[]; // checks pulados (ex: falta 01-approved.json)
  /** Nota exibida no lugar da lista de checks quando não há nenhum aplicável
   * por design (não por falta de pré-requisito) — ex: `html-final` (#3635).
   * Mesmo campo que `handleReviewLint` (server.ts) já sintetiza ad-hoc pro
   * caso "arquivo ainda não existe". */
  note?: string;
}

function runCheck<T extends { ok: boolean }>(
  id: string,
  label: string,
  blocking: boolean,
  fn: () => T,
): LintCheckResult {
  try {
    const result = fn();
    return { id, label, blocking, ok: result.ok, crashed: false, detail: result };
  } catch (e) {
    return { id, label, blocking, ok: false, crashed: true, error: (e as Error).message };
  }
}

function readApprovedJson(editionDir: string): ApprovedJson | null {
  const p = resolve(editionDir, "_internal", "01-approved.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as ApprovedJson;
  } catch {
    return null;
  }
}

function lintCategorized(md: string, rootDir: string, editionDir: string): LintReport {
  const skipped: string[] = [];
  const checks: LintCheckResult[] = [
    runCheck("lancamentos-oficiais", "LANÇAMENTOS só com link oficial (#160)", true, () => {
      const allowlist = loadToolAllowlist(rootDir, editionDir); // #12442: + pendentes da edição
      const r = validateLancamentos(md, allowlist);
      return { ok: r.status === "ok" && r.invalid_urls.length === 0 && r.not_a_tool.length === 0, ...r };
    }),
  ];
  return { ok: checks.every((c) => !c.blocking || c.ok), checks, skipped };
}

function lintReviewed(md: string, rootDir: string, editionDir: string): LintReport {
  const skipped: string[] = [];
  const approved = readApprovedJson(editionDir);

  const checks: LintCheckResult[] = [
    runCheck("titles-per-highlight", "1 título por destaque após poda (#178)", true, () => countTitlesPerHighlight(md)),
    // #11254: os dois limites reais do título, fora do gate 4 (aviso, nunca bloqueio).
    runCheck("title-card-4x5", "Título cabe no card 4x5 (3 linhas a 62px)", false, () => checkTitleCardFit(md)),
    runCheck("title-email-subject", "Título do D1 cabe no assunto do e-mail (≤70 chars)", false, () => checkTitleEmailSubject(md)),
    // #12464: o D1 é o título do Short; o detalhe traz a fatia visível (`visible`) que o feed mostra. Aviso, nunca bloqueio.
    runCheck(
      "title-shorts-front-load",
      `Título do D1 se lê sozinho nos ~${SHORTS_FEED_VISIBLE_TITLE_CHARS} chars do feed de Shorts`,
      false,
      () => checkD1ShortsFrontLoad(md),
    ),
    runCheck("why-matters-format", "'Por que isso importa' sem abertura 'Para [audiência],'", true, () => checkWhyMattersFormat(md)),
    runCheck("eai-section", "Seção É IA? presente", true, () => checkEaiSection(md)),
    runCheck("intro-count", "Intro bate com contagem real de itens (#743)", true, () => lintIntroCount(md)),
    runCheck("coverage-line-format", "Abertura: nota do dia marcada ou nenhuma (#15721)", true, () => checkCoverageLine(md)),
    runCheck("destaque-min-chars", "Destaque acima do mínimo de chars", true, () => checkDestaqueMinChars(md)),
    runCheck("destaque-max-chars", "Destaque abaixo do máximo de chars", true, () => checkDestaqueMaxChars(md)),
    runCheck("section-item-format", "Itens de seção secundária no formato esperado", true, () => checkSectionItemFormat(md)),
    runCheck("multiline-links", "Sem links markdown quebrados em múltiplas linhas", true, () => lintMultilineLinks(md)),
    runCheck("relative-time", "Sem referência temporal relativa (edição publica D+1)", true, () => lintNewsletterRelativeTime(md)),
    runCheck("use-melhor-sem-tempo", "Itens USE MELHOR sem tempo estimado (#14718)", false, () => checkUseMelhorSemTempo(md)),
    runCheck("secondary-items-have-summary", "Itens de seção secundária com descrição", true, () => checkSecondaryItemsHaveSummary(md)),
    runCheck("no-untranslated-summary", "Sem descrição não-traduzida", true, () => checkNoUntranslatedSummary(md)),
    runCheck("video-links-are-youtube", "Links de VÍDEOS são do YouTube", true, () => checkVideoLinksAreYoutube(md)),
    runCheck("callout-placement", "Callout isolado (não colado dentro de destaque)", true, () => lintCalloutPlacement(md)),
    runCheck("stacked-intro-callouts", "Sem callouts empilhados na intro", true, () => lintStackedIntroCallouts(md)),
    runCheck("orphan-box-in-gap", "Sem box de divulgação órfão numa lacuna", true, () => {
      const placement = lintCalloutPlacement(md);
      const orphanGaps = findOrphanBoxWarnings(md);
      return { ok: placement.ok && orphanGaps.length === 0, placement, orphanGaps };
    }),
    runCheck("no-xml-artifacts", "Sem tag de tool-call grudada no fim do arquivo (#4077)", true, () => checkNoXmlArtifacts(md)),
    runCheck("banned-lexicon", "Sem vocabulário banido — ex: 'agentivo' em vez de 'agêntico' (#7260)", true, () => checkBannedLexicon(md)),
    // #6447 Fatia 1 (achado 4): faltavam no Studio, apesar de GATE-BLOCKING
    // no gate real (orchestrator-stage-4.md §4c.2).
    runCheck("domain-diversity", "Máx. 2 URLs do mesmo domínio registrável (#5735)", true, () => validateDomainDiversity(md)),
    runCheck("lancamentos-oficiais", "LANÇAMENTOS só com link oficial (#160)", true, () => {
      const allowlist = loadToolAllowlist(rootDir, editionDir); // #12442: + pendentes da edição
      const r = validateLancamentos(md, allowlist);
      return { ok: r.status === "ok" && r.invalid_urls.length === 0 && r.not_a_tool.length === 0, ...r };
    }),
    // #6447 Fatia 1: `intentional-error-flagged` roda oficialmente no
    // Stage 5 (`beehiiv-playbook.md`) E, como BACKSTOP GATE-BLOCKING, já no
    // Stage 4 real (orchestrator-stage-4.md §4c.2 — "Nenhum dos dois deveria
    // sobreviver sem resolução até o Stage 4... rodar os dois aqui também,
    // GATE-BLOCKING"). No fluxo normal o editor já declarou o erro no
    // Stage 2 (§2b), então por padrão isto já vem `ok:true` quando o editor
    // abre o painel — não é uma barra nova que o Studio inventa, é o mesmo
    // backstop do gate real, só espelhado aqui. Lê
    // `_internal/intentional-error.json` direto de `editionDir` — ignora
    // `md`/conteúdo ainda não salvo do editor de propósito (o JSON é um
    // arquivo irmão independente, sempre lido do disco).
    runCheck("intentional-error-flagged", "Erro intencional declarado e completo (#3222)", true, () =>
      checkIntentionalError(resolve(editionDir, "02-reviewed.md")),
    ),
    // Warn-only (#2715) — mesma classificação da pipeline: nunca bloqueiam,
    // só surfaçam pro editor decidir.
    runCheck("title-publisher-suffix", "Título sem sufixo de veículo (warn)", false, () => checkTitlePublisherSuffix(md)),
    runCheck("title-trailing-period", "Título sem ponto final (warn)", false, () => checkTitleTrailingPeriod(md)),
    runCheck("no-trailing-ellipsis", "Descrição sem reticências finais (warn)", false, () => checkNoTrailingEllipsis(md)),
    runCheck("mid-sentence-ellipsis", "Descrição sem reticências no meio (warn)", false, () => checkMidSentenceEllipsis(md)),
    runCheck("radar-summary-matches-title", "Descrição tem relação com o título/URL (warn)", false, () => checkRadarSummaryMatchesTitle(md)),
    runCheck("title-mentions-ia", "Título de destaque sem 'IA'/'inteligência artificial' evitável (warn, #4825)", false, () => checkTitleMentionsIA(md)),
  ];

  if (approved) {
    checks.push(
      runCheck("section-counts", "Seções secundárias respeitam caps (#358)", true, () => checkSectionCounts(md, approved)),
      runCheck("url-bucket", "URL na seção certa (bucket do 01-approved.json)", true, () => lintNewsletter(md, approved)),
    );
  } else {
    skipped.push("section-counts", "url-bucket");
  }

  return { ok: checks.every((c) => !c.blocking || c.ok), checks, skipped };
}

function lintSocial(md: string): LintReport {
  const skipped: string[] = [];
  const checks: LintCheckResult[] = [
    runCheck("cta-format", "CTAs LinkedIn/Facebook no formato certo (#602)", true, () => lintSocialMd(md)),
    runCheck("relative-time", "Sem timestamp relativo em post social (#877)", true, () => lintSocialRelativeTime(md)),
    runCheck("no-trailing-question", "Post não encerra com pergunta (#1762)", true, () => lintTrailingQuestion(md)),
    runCheck("linkedin-schema", "Post principal por destaque no LinkedIn (#595, #3627)", true, () => lintLinkedinSchema(md)),
    runCheck("post-pixel-matches-d1", "Post pessoal do Pixel alinhado ao D1 (#1861)", true, () => lintPostPixelMatchesD1(md)),
    runCheck("personal-post-deixis", "Sem deixis de newsletter em post pessoal (#2148)", true, () => lintPersonalPostNewsletterDeixis(md)),
    runCheck("no-email-cta-linkedin", "Sem CTA de e-mail no LinkedIn (#2458)", true, () => lintLinkedinEmailCTA(md)),
    runCheck("no-email-cta-instagram", "Sem CTA de e-mail no Instagram (#2486)", true, () => lintInstagramEmailCTA(md)),
    runCheck("linkedin-page-link", "Link da página da diar.ia.br presente (#2458)", true, () => lintLinkedinPageLink(md)),
    runCheck("platform-headers-unicos", "Headers # LinkedIn / # Facebook únicos (#3388)", true, () => lintPlatformHeadersUnique(md)),
    runCheck("no-credential-bio", "Sem frase de credencial/bio auto-referencial (#2494)", true, () => lintCredentialBio(md)),
    // GATE-BLOCKING desde #4352 (era warn-only) — CLI (`lint-social-md.ts`)
    // e orchestrator-stage-4.md §4c.2b promovidos no mesmo issue; espelhado
    // aqui pra manter o painel do Studio consistente com o gate real.
    runCheck("no-antithesis-reveal", "Sem construção de antítese-revelação (#2526/#4352)", true, () => {
      const r = lintAntithesisReveal(md);
      return { ...r, ok: r.matches.length === 0 };
    }),
    runCheck("no-trailing-editorial-hook", "Sem gancho editorial emendado (#2658/#4352)", true, () => {
      const r = lintTrailingEditorialHook(md);
      return { ...r, ok: r.matches.length === 0 };
    }),
    runCheck("banned-lexicon", "Sem vocabulário banido — ex: 'agentivo' em vez de 'agêntico' (#7260)", true, () =>
      checkSocialBannedLexicon(md),
    ),
  ];
  return { ok: checks.every((c) => !c.blocking || c.ok), checks, skipped };
}

/** #3635: `html-final` não tem lints — é edição de última milha do HTML já
 * pré-renderizado, deliberadamente FORA do fluxo de lint/Drive/MD (ver nota
 * de design no topo do arquivo). `note` deixa isso explícito na UI em vez de
 * simplesmente não mostrar nada (ambíguo — pareceria um bug/lista vazia).
 * #4275: mesmo texto serve o slug `html-final-patronos` (mesma natureza —
 * HTML já pré-renderizado, sem lints de Markdown aplicáveis). */
function lintHtmlFinal(): LintReport {
  return {
    ok: true,
    checks: [],
    skipped: [],
    note:
      "newsletter-final.html é edição de última milha — NÃO passa pelos lints de " +
      "Markdown (títulos, formato de seções, etc). Sem rede de segurança automática " +
      "aqui: revise visualmente (aba Preview/HTML renderizado) antes de publicar.",
  };
}

/** Roda o conjunto de lints aplicável ao `slug`, sobre `content` (o que está
 * no editor/disco agora — não precisa ter sido salvo ainda). Fail-soft por
 * check (ver `runCheck`); nunca lança. */
export function runReviewLints(
  rootDir: string,
  editionDir: string,
  slug: ReviewSlug,
  content: string,
): LintReport {
  if (slug === "categorized") return lintCategorized(content, rootDir, editionDir);
  if (slug === "reviewed") return lintReviewed(content, rootDir, editionDir);
  if (slug === "html-final" || slug === "html-final-patronos") return lintHtmlFinal();
  return lintSocial(content);
}

// ── Preview do e-mail ───────────────────────────────────────────────────

export interface PreviewResult {
  ok: boolean;
  html: string;
  error?: string;
}

/** Extensões de imagem servidas pelo preview local — mesmo conjunto que a
 * pipeline gera pros destaques/É IA (`.jpg`/`.jpeg`/`.png`). */
const REVIEW_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png"]);

/** Nomes de arquivo de imagem presentes DIRETO em `editionDir` (não recursivo
 * — os arquivos de imagem da edição sempre ficam na raiz do diretório, nunca
 * em `_internal/`). Usado tanto pra montar o mapa de substituição do preview
 * quanto (via `resolveReviewImagePath`) pra validar que uma requisição de
 * imagem só serve arquivo que genuinamente pertence à edição. */
function listReviewImageFilenames(editionDir: string): string[] {
  if (!existsSync(editionDir)) return [];
  return readdirSync(editionDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && REVIEW_IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase()))
    .map((entry) => entry.name);
}

/** Resolve o path absoluto de uma imagem da edição, validando que `filename`
 * (vindo de request HTTP) é exatamente um arquivo de imagem presente na raiz
 * de `editionDir` — nunca um path (basename-only, sem `..`/separador), nunca
 * uma extensão fora da allowlist. Retorna `null` se inválido/inexistente
 * (caller responde 404, nunca serve fora do diretório da edição). */
export function resolveReviewImagePath(editionDir: string, filename: string): string | null {
  const safeName = basename(filename);
  if (safeName !== filename) return null; // continha separador de path
  if (!REVIEW_IMAGE_EXTENSIONS.has(extname(safeName).toLowerCase())) return null;
  const fullPath = resolve(editionDir, safeName);
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) return null;
  return fullPath;
}

/** Renderiza o HTML completo do e-mail a partir do `02-reviewed.md` (+
 * `01-eia.md`) ATUALMENTE em disco — reusa `extractContent`/`renderHTML` do
 * pipeline (mesmo caminho do Stage 4). Fail-soft: qualquer exceção de parse
 * (ex: menos de 2 destaques, seção ausente) vira uma página de erro simples
 * em vez de derrubar a rota.
 *
 * `renderHTML` produz `<img src="{{IMG:filename}}">` — placeholders que a
 * pipeline REAL só resolve depois de subir as imagens publicamente
 * (`upload-images-public.ts` + `substitute-image-urls.ts`, fluxo Custom HTML
 * do Beehiiv). Pra um preview LOCAL no Studio isso é cedo demais (a edição
 * pode nem estar pronta pra publicar ainda) — em vez de subir nada, aponta
 * cada placeholder pra uma rota local (`GET /api/editions/:aammdd/image/:filename`,
 * ver `resolveReviewImagePath`) que serve o arquivo já gerado em disco pela
 * Etapa 3. `aammdd` é necessário só pra montar essa URL — se omitido
 * (chamada fora do contexto de rota HTTP), os placeholders ficam intactos
 * (mesmo comportamento de antes, sem imagem — não quebra, só sem preview
 * visual de imagem). */
// #4687 (fleet review do #4673) — este módulo roda dentro do
// `Diaria-Studio-Server`, um processo LONGO, e chama `renderHTML` sem
// consumir `getRenderWarnings()` (sem bug ativo hoje). Mas o coletor de
// avisos é estado MUTÁVEL DE PROCESSO (ver comentário em
// `collectedRenderWarnings`, scripts/lib/newsletter-render-html.ts) — se um
// endpoint futuro passar a surfaçar esses avisos no painel, NUNCA chamar
// `renderHTML()` seguido de `getRenderWarnings()` depois de um `await`
// (duas previews concorrentes podem interpor um reset no meio). Use
// `renderHTMLWithWarnings()` (mesmo módulo), que lê o coletor
// sincronamente logo após o render.
// #6447 Fatia 3: `overrideReviewedText` — mesmo mecanismo de `extractContent`
// (repassado sem alteração) — permite renderizar o preview a partir de texto
// AINDA NÃO SALVO (split view com debounce, ver `buildReviewPreviewDraftHtml`
// abaixo). `undefined` preserva o comportamento original: ler
// `02-reviewed.md` do disco.
export function buildReviewPreviewHtml(
  editionDir: string,
  aammdd?: string,
  overrideReviewedText?: string,
): PreviewResult {
  if (overrideReviewedText === undefined && !existsSync(resolve(editionDir, "02-reviewed.md"))) {
    return {
      ok: false,
      error: "02-reviewed.md ainda não existe nesta edição — nada pra pré-visualizar.",
      html: errorHtml("Sem preview", "02-reviewed.md ainda não existe nesta edição."),
    };
  }
  try {
    const content = extractContent(editionDir, overrideReviewedText);
    let html = renderHTML(content, { fullDocument: true });
    html = adicionarPerguntaNaPrevia(html, content.eia.edition, lerPerguntaFrequencia());
    if (aammdd) {
      const filenameMap = new Map<string, string>();
      for (const filename of listReviewImageFilenames(editionDir)) {
        filenameMap.set(filename, `/api/editions/${aammdd}/image/${filename}`);
      }
      html = substituteImagePlaceholders(html, filenameMap).html;
    }
    return { ok: true, html };
  } catch (e) {
    const message = (e as Error).message;
    return { ok: false, error: message, html: errorHtml("Erro ao renderizar preview", message) };
  }
}

/**
 * #3663: mapa de imagens LOCAL pro preview social — análogo em espírito ao
 * `filenameMap` de `buildReviewPreviewHtml` acima, mas resolvendo pras chaves
 * `d1`/`d2`/`d3` que `buildSocialHtml` (render-social-html.ts) espera em vez
 * de um placeholder `{{IMG:filename}}`.
 *
 * A pipeline REAL (`upload-images-public.ts`, rodado só na Etapa 4/5) sobe as
 * imagens pra Cloudflare e grava a URL pública em `06-public-images.json`, que
 * é o que `render-social-html.ts --images` consome no fluxo real. Esse upload
 * é cedo demais pra um preview local no Studio — em vez disso, aponta direto
 * pro arquivo já gerado em disco pela Etapa 3, servido pela MESMA rota local
 * de imagem que o preview de e-mail já usa (`GET /api/editions/:aammdd/image/:filename`,
 * `resolveReviewImagePath`). O card 4:5, quando existe, vence no preview (#17904); sem ele: `04-d{N}-2x1.jpg`; o `04-d{N}-1x1.jpg`
 * só como fallback de edição ANTIGA sem 2:1 (o 1:1 deixou de ser gerado no #12226). Destaque sem nenhum arquivo correspondente
 * simplesmente fica sem entry no mapa (`buildSocialHtml` já trata ausência
 * de imagem sem quebrar — mesmo fail-open do preview de e-mail).
 */
export function buildLocalSocialImageMap(editionDir: string, aammdd: string): ImageMap {
  const filenames = listReviewImageFilenames(editionDir);
  const map: ImageMap = {};
  for (let n = 1; n <= 3; n++) {
    const key = `d${n}`;
    const squareRe = new RegExp(`^04-d${n}-1x1\\.(jpe?g|png)$`, "i");
    const wideRe = new RegExp(`^04-d${n}-2x1\\.(jpe?g|png)$`, "i");
    // #12226: o 2:1 vem primeiro. O 1:1 deixou de ser gerado, e numa edição antiga ele não é regerado
    // junto com o 2:1 — preferi-lo mostraria a arte velha depois de um swap/regeneração.
    const filename = filenames.find((f) => wideRe.test(f)) ?? filenames.find((f) => squareRe.test(f));
    if (filename) {
      map[key] = { url: `/api/editions/${aammdd}/image/${filename}`, filename };
    }
    // #17904: card 4:5 + slides do carrossel diário, sob as chaves que `buildCarouselImages` lê.
    // O tudo-ou-nada fica lá; aqui só entra o que existe em disco.
    const keys = carouselImageKeys(key);
    const carouselFiles: [string, string][] = [
      [keys.cover, carouselCoverFilename(key)],
      [keys.swipeCover, carouselSwipeCoverFilename(key)],
      ...CAROUSEL_SLIDE_SLOTS.map((slot): [string, string] => [keys.slides[slot], carouselSlideFilename(key, slot)]),
    ];
    for (const [imageKey, f] of carouselFiles) {
      if (filenames.includes(f)) map[imageKey] = { url: `/api/editions/${aammdd}/image/${f}`, filename: f };
    }
  }
  // #9568: slides do carrossel tipográfico do 4º post (`04-um-carousel-{slot}-4x5.jpg`),
  // só quando o Stage 3 os gerou — sem eles, nenhuma entry (feature desligada = mapa igual ao de antes).
  // Self-review #9572 (finding 2): só os slots do CARIMBO — slide `p{k}` de um
  // render anterior com mais parágrafos não pode aparecer como slide fantasma.
  // Sem carimbo, nenhum slide (o publish também não teria lista de slots).
  const umSlots = new Set(readUseMelhorCarouselStamp(editionDir)?.slots ?? []);
  const umRe = new RegExp(`^04-${USE_MELHOR_POST_ID}-carousel-(cover|p\\d+|cta)-4x5\\.jpg$`, "i");
  for (const f of filenames) {
    const m = f.match(umRe);
    if (m && umSlots.has(m[1].toLowerCase())) map[`${USE_MELHOR_POST_ID}_carousel_${m[1].toLowerCase()}`] = { url: `/api/editions/${aammdd}/image/${f}`, filename: f };
  }
  return map;
}

/** Lê o marker opcional de override do destaque coberto pelo `## post_pixel`
 * (default D1, #1690/#2549) — mesmo arquivo que `render-social-html.ts`
 * (CLI) já lê antes de montar o HTML, mas aqui `editionDir` já É a raiz da
 * edição (o CLI reconstrói via `dirname(mdPath)`). */
function readPostPixelImageNum(editionDir: string): string {
  const ppMarker = resolve(editionDir, "_internal", "post-pixel-image.txt");
  if (!existsSync(ppMarker)) return "1";
  const v = readFileSync(ppMarker, "utf8").trim().replace(/\D/g, "");
  return v || "1";
}

/** Renderiza o HTML de preview do conteúdo social (`03-social.md`) —
 * análogo a `buildReviewPreviewHtml` acima, mas pro card LinkedIn/Facebook/
 * Instagram em vez do e-mail. Reusa `parsePlatforms` + `buildSocialHtml` de
 * `render-social-html.ts` (mesmo módulo que a Etapa 4 real invoca via CLI
 * pra gerar `_internal/social-preview.html`, #1800) — zero reimplementação
 * de parsing/template. Fail-soft: `03-social.md` ausente vira página de erro
 * clara (nunca lança); uma seção de plataforma ausente (ex: só LinkedIn, sem
 * Facebook ainda) ou um destaque faltando (edição com 2 destaques em vez de
 * 3, #3369) não quebra — `parsePlatforms`/`buildSocialHtml` já iteram sobre
 * o que existir, sem indexação fixa d1/d2/d3. */
// #6447 Fatia 3: `overrideSocialText` — mesmo mecanismo de
// `overrideReviewedText` em `buildReviewPreviewHtml` acima — permite
// renderizar a partir de texto ainda não salvo. `undefined` preserva o
// comportamento original: ler `03-social.md` do disco.
export function buildSocialPreviewHtml(
  editionDir: string,
  aammdd?: string,
  overrideSocialText?: string,
): PreviewResult {
  const socialPath = resolve(editionDir, "03-social.md");
  if (overrideSocialText === undefined && !existsSync(socialPath)) {
    return {
      ok: false,
      error: "03-social.md ainda não existe nesta edição — nada pra pré-visualizar.",
      html: errorHtml("Sem preview", "03-social.md ainda não existe nesta edição."),
    };
  }
  try {
    const md = overrideSocialText !== undefined ? overrideSocialText : readFileSync(socialPath, "utf8");
    const platforms = parsePlatforms(md);
    const imageMap = aammdd ? buildLocalSocialImageMap(editionDir, aammdd) : {};
    const postPixelImageNum = readPostPixelImageNum(editionDir);
    // #9568: status do 4º post (USE MELHOR) no topo — "desligado" enquanto
    // use_melhor_time não estiver definido. Fail-soft: erro vira preview sem o aviso.
    let useMelhorNotice: string[] | undefined;
    try {
      useMelhorNotice = describeUseMelhorPostStatus(
        gatherUseMelhorStatusInput(
          editionDir,
          // #10305: horário da rotação do dia (o que o Stage 5 agenda), não o fixo.
          loadUseMelhorPostConfigState(resolve(import.meta.dirname, "..", ".."), basename(resolve(editionDir))),
        ),
      ).lines;
    } catch {
      useMelhorNotice = undefined;
    }
    const html = buildSocialHtml(
      platforms,
      imageMap,
      postPixelImageNum,
      editionDir,
      useMelhorNotice,
      // #10451: título da 1ª linha da legenda do `## um`, como no publish.
      // Vem do plano do Stage 5, que lê o `03-social.md` SALVO: com texto
      // ainda não salvo (`overrideSocialText`), o título reflete o disco até o save.
      resolveUseMelhorCaptionTitle(editionDir, resolve(import.meta.dirname, "..", "..")),
      { instagramFormats: previewInstagramFormats(editionDir, resolve(import.meta.dirname, "..", "..")) }, // #16644
    );
    return { ok: true, html };
  } catch (e) {
    const message = (e as Error).message;
    return { ok: false, error: message, html: errorHtml("Erro ao renderizar preview social", message) };
  }
}

/** #6447 Fatia 3: slugs cujo preview é DERIVADO de um Markdown que o editor
 * está digitando neste painel — o único conjunto pra que "preview reativo por
 * debounce" faz sentido (o texto digitado tem correspondência 1:1 com o que o
 * preview mostra). `categorized` fica de fora de propósito: o preview daquela
 * aba SEMPRE mostra o e-mail derivado de `02-reviewed.md` (ver
 * `buildReviewPreviewHtml` — nunca de `01-categorized.md`), então digitar no
 * textarea de categorized não muda nada que este preview reflita; reagir a
 * esse texto seria enganoso (o editor veria um preview "vivo" que não é do
 * arquivo que ele está editando). `html-final`/`html-final-patronos` também
 * ficam fora — já SÃO o HTML final, sem parsing de Markdown envolvido; o
 * "preview" deles é o próprio conteúdo do editor, então a reatividade ali é
 * trivial (equivalente a ecoar o texto no `srcdoc`) e o cliente já faz isso
 * localmente sem custo de rede (ver `revisao.js` `refreshPreview()` pro
 * caminho `html-final` — nenhuma mudança nesta fatia). */
export function isDraftPreviewSlug(slug: string): slug is "reviewed" | "social" {
  return slug === "reviewed" || slug === "social";
}

/** Renderiza o preview a partir de texto AINDA NÃO SALVO em disco (`content`)
 * — o miolo pure da rota `POST .../review/:slug/preview-draft` (#6447 Fatia
 * 3, split view com preview reativo). NUNCA lê nem escreve
 * `REVIEW_FILES[slug]` em disco: `content` é tudo que este preview usa do
 * arquivo em edição; os demais artefatos da edição (`01-eia.md`, boxes,
 * imagens, leaderboard — usados por `buildReviewPreviewHtml`/
 * `buildSocialPreviewHtml` por baixo) continuam lidos normalmente de
 * `editionDir`, então o preview reflete o resto da edição como está em disco
 * AGORA — só o texto do slug em edição é o draft. `slug` fora de
 * `isDraftPreviewSlug` retorna erro explícito; o caller
 * (`handleReviewPreviewDraft` em `server.ts`) decide o status HTTP. */
export function buildReviewPreviewDraftHtml(
  editionDir: string,
  aammdd: string,
  slug: ReviewSlug,
  content: string,
): PreviewResult {
  if (slug === "reviewed") return buildReviewPreviewHtml(editionDir, aammdd, content);
  if (slug === "social") return buildSocialPreviewHtml(editionDir, aammdd, content);
  const message = `preview reativo não é suportado para o slug "${slug}" — só "reviewed" e "social" têm preview derivado 1:1 do próprio Markdown em edição.`;
  return { ok: false, error: message, html: errorHtml("Preview reativo indisponível", message) };
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function errorHtml(title: string, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escHtml(title)}</title></head>` +
    `<body style="font-family: sans-serif; padding: 2rem; color: #444;">` +
    `<h1>${escHtml(title)}</h1><p>${escHtml(message)}</p></body></html>`;
}

// #3723: pull do Drive antes de abrir (#494) foi removido — #3636 aposentou
// o Drive sync do fluxo diário (Studio grava direto no arquivo local via
// PUT, não há mais cópia externa no Drive pra puxar). A função
// `pullReviewFileBestEffort` chamava `scripts/drive-sync.ts --mode pull` a
// cada GET e sempre falhava fail-soft (pasta da edição não existe mais lá) —
// puro desperdício de latência, nunca um bug funcional. Ver PR de remoção.
