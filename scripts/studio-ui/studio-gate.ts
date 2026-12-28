/**
 * studio-gate.ts (#6447 Fatia 1)
 *
 * Painel "Gate" do Studio — o resumo consolidado que hoje só existe no CHAT
 * (`orchestrator-stage-4.md` §4c/§4d) espelhado no painel de revisão, pra
 * permitir revisar/aprovar o Stage 4 sem abrir o terminal (achados 5 + 8 do
 * #6447). **Só leitura de JSON/MD já em disco — nenhuma chamada de LLM, nada
 * gerado aqui.** Cada campo é derivado de um arquivo que a pipeline REAL já
 * escreve nesses passos do orchestrator:
 *
 *   - Títulos original vs. final por destaque: `_internal/01-approved.json`
 *     (`highlights[n].title`, ou `highlights[n].article.title` no formato
 *     aninhado — mesmo fallback duplo de `url-bucket.ts`, #4c.1) +
 *     `countTitlesPerHighlight` sobre `02-reviewed.md` (mesmo parser de
 *     `titles-per-highlight`, #178).
 *   - URL do WhatsApp / sugestão de meta description: `_internal/
 *     stage4-capture-state.json` (§4c.1b/§4c.1c, #5414).
 *   - Fact-check: `_internal/fact-check.json` (resultado) e `_internal/
 *     fact-check-autofix.json` (correções automáticas aplicadas, §4c.6/6b).
 *   - Boxes de divulgação: `_internal/box-selection.json` (§4c.7, #4626).
 *   - Avisos de render: `_internal/render-warnings.json` (§4c.2, #4673).
 *   - Lints: `runReviewLints` (studio-review.ts) sobre `reviewed` e
 *     `social` — estendido nesta mesma issue (achado 4) pra incluir
 *     `validate-domain-diversity.ts` e `validate-lancamentos.ts` também
 *     pós-escrita, além do `intentional-error-flagged` (este último já é
 *     GATE-BLOCKING no gate real também — orchestrator-stage-4.md §4c.2
 *     roda os dois como backstop quando o Stage 2 pulou a declaração; não é
 *     um check "adiantado" do Stage 5, é o mesmo backstop, só antes).
 *
 * Fail-soft por campo: um arquivo ausente/corrompido nunca lança — vira
 * `{ available: false, note }` (mensagem clara pro editor, nunca um painel
 * quebrado). Edição antiga/retomada de checkpoint anterior a algum desses
 * arquivos existir é o caso normal, não um bug. Os 4 estados `Gate*State`
 * abaixo são discriminated unions por `available` — TypeScript não deixa ler
 * `summary`/`slots`/`events` sem antes narrowar em `available === true`,
 * então um arquivo com shape inesperado (JSON válido mas campo faltando)
 * não pode silenciosamente virar "0 problemas, tudo ok" em algum consumidor
 * futuro (achado de review #6449: `factCheck.summary?.attention_items ?? 0`
 * SEM checar `available` antes seria exatamente esse bug).
 *
 * Erros de leitura são logados (nunca engolidos em silêncio) e distinguidos
 * por classe: `ENOENT` (arquivo ausente — caso normal, sem log) vs. outro
 * erro de FS real (`EACCES`/`EPERM`/lock do Google Drive — logado via
 * `console.error`, mesmo padrão de `stage4-capture-state.ts`) vs. JSON
 * corrompido (logado, degrada). Nenhuma dessas 3 classes lança.
 *
 * Fora de escopo desta fatia (ver corpo do PR): editor por destaque (fatia
 * 2), seleção de título por clique (fatia 2), split view reativo (fatia 3).
 *
 * #6447 Fatia 4 (achado 7): `decision` (abaixo) foi acrescentado a este
 * módulo — leitura de `.step-4-decision.json` via `stage4-decision.ts` — pra
 * o painel refletir se o botão "Aprovar gate" (rv-gate.js) já foi clicado
 * nesta edição. A escrita (`POST /api/editions/:aammdd/gate/approve`) vive
 * em `server.ts`, não aqui — este módulo continua só leitura.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { resolveEditionDir } from "../lib/find-current-edition.ts";
import { readStage4CaptureState, type Stage4CaptureState } from "../lib/stage4-capture-state.ts";
import {
  computeGateContentHashes,
  readStage4Decision,
  type GateContentHashes,
  type Stage4DecisionState,
} from "../lib/stage4-decision.ts";
import { countTitlesPerHighlight } from "../lint-newsletter-md.ts";
import type { ApprovedJson } from "../lib/lint-checks/url-bucket.ts";
import { getBlockingClaims, type FactCheckResult } from "../run-fact-checker.ts";
import { computeContentHash, factCheckStaleness, parseContentHash, partitionBlockingByContent } from "../lib/fact-check-staleness.ts";
import type { AutofixResult } from "../apply-factcheck-autofix.ts";
import type { SlotSelectionRecord } from "../select-boxes-by-clicks.ts";
import type { RenderWarningEvent } from "../lib/newsletter-render-html.ts";
import { runReviewLints, type LintReport } from "./studio-review.ts";
import { readClariceGateBlock } from "../lib/stage4-clarice-gate-banner.ts"; // #15163
import { DEDUP_BLOCK_HEADER, readDedupBlock } from "../lib/stage4-dedup.ts"; // #17359
import {
  questionText,
  readFeedbackFile,
  readShadowItems,
  recordGenericStudyFeedback,
  type GenericStudyAnswer,
} from "../lib/generic-study-feedback.ts";

// ── Leituras individuais de arquivo — cada uma fail-soft ───────────────────

/**
 * Lê e faz `JSON.parse` de `path`, distinguindo as 3 classes de resultado
 * possíveis (nunca lança):
 *   - arquivo ausente (`ENOENT`) → `null`, silencioso (caso normal — stage
 *     que gera esse arquivo ainda não rodou nesta edição);
 *   - erro de FS real (`EACCES`/`EPERM`/`EISDIR`/lock do Google Drive) → `null`,
 *     mas logado via `console.error` (mesmo padrão de
 *     `readStage4CaptureState`) — é um problema operacional, não "ainda não
 *     rodou", e silenciá-lo faria o painel mostrar a mensagem errada;
 *   - JSON corrompido/mid-write → `null`, logado.
 */
function readJsonFile<T>(path: string): T | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error(`studio-gate: falha ao ler ${path}: ${(err as Error).message} — tratando como indisponível`);
    }
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    console.error(`studio-gate: JSON inválido em ${path}: ${(err as Error).message} — tratando como indisponível`);
    return null;
  }
}

export interface GateHighlightTitle {
  n: 1 | 2 | 3;
  /** Categoria do destaque (LANÇAMENTO/PESQUISA/etc), lida do header do
   * DESTAQUE em `02-reviewed.md` via `countTitlesPerHighlight` — `null`
   * quando o destaque `n` não existe ainda (edição com 2 destaques, #3369). */
  category: string | null;
  /** Título original (categorizado/fonte), de `01-approved.json` →
   * `highlights[n-1].title` (ou `.article.title` no formato aninhado) —
   * `null` quando `01-approved.json` está ausente ou o índice não existe. */
  originalTitle: string | null;
  /** Título final escolhido — só presente quando `titleCount === 1` (poda já
   * feita); `null` enquanto houver mais de 1 opção. */
  finalTitle: string | null;
  /** Quantas opções de título ainda estão em `02-reviewed.md` pra este
   * destaque — `null` = destaque não encontrado no MD. */
  titleCount: number | null;
  /** Equivalente a `titleCount === 1` — campo derivado, não uma fonte de
   * verdade adicional (mantido por conveniência de leitura no client). */
  resolved: boolean;
}

// #6449 review: os 4 estados abaixo são discriminated unions por
// `available` — o branch `false` SEMPRE carrega `note`, o branch `true`
// SEMPRE carrega o(s) payload(s). Isso torna ilegal em tempo de compilação
// ler `summary`/`slots`/`events` sem antes narrowar em `available`, o que
// evita a classe de bug "arquivo com shape inesperado passa por available:
// true com payload undefined, e um `?? 0` em algum lugar lê isso como '0
// problemas'".
export type GateFactCheckState =
  | {
      available: true;
      summary: FactCheckResult["summary"];
      /** #6449 review (code-reviewer): quantidade de claims que de fato
       * BLOQUEIAM o gate real (`getBlockingClaims` — só
       * NOT_FOUND_IN_SOURCE não-superlativo), distinto de
       * `summary.attention_items` (mais amplo — inclui DIVERGENT já
       * corrigidas via autofix e superlativos não sustidos, que são
       * informativos e nunca bloqueiam de verdade). Usar este campo pro
       * checklist; `attention_items` continua exposto pra exibição
       * informativa completa. */
      blockingCount: number;
      /** #11685 item 1: claims bloqueantes cujo trecho sumiu do texto com o
       * fact-check defasado — removidos OU reescritos, sem re-checagem.
       * Mantêm o item não-ok até o fact-checker rodar de novo. */
      vanishedCount: number;
      /** #11671: 02-reviewed.md/03-social.md mudaram depois da checagem
       * (carimbo `content_hash` divergente) — re-rodar o fact-checker. */
      stale: boolean;
    }
  | { available: false; note: string };

export type GateFactCheckAutofixState =
  | { available: true; summary: AutofixResult["summary"]; socialModified: boolean }
  | { available: false; note: string };

export type GateBoxSelectionState =
  | { available: true; slots: SlotSelectionRecord[] }
  | { available: false; note: string };

export type GateRenderWarningsState =
  | { available: true; events: RenderWarningEvent[] }
  | { available: false; note: string };

export interface GateChecklistItem {
  id: string;
  label: string;
  ok: boolean;
  /** Detalhe legível pro editor — sempre presente quando `ok === false`,
   * omitido (string vazia) quando não há nada a acrescentar ao `label`. */
  detail: string;
}

/** #13314: links citados em 2+ newsletters (informativo), lidos do relatório do intake. */
export interface GateMultiCited {
  available: boolean;
  note?: string;
  items: Array<{ url: string; title: string; score: number | null; destino: string; count: number; newsletters: string[] }>;
}

export function buildMultiCited(editionDir: string): GateMultiCited {
  const path = resolve(editionDir, "_internal", "newsletter-link-scores.json");
  if (!existsSync(path)) return { available: false, note: "intake de newsletters ainda não rodou nesta edição", items: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { cited_multi?: unknown };
    if (!Array.isArray(parsed.cited_multi)) return { available: false, note: "relatório do intake sem a seção (rodar a auditoria de novo)", items: [] };
    return { available: true, items: parsed.cited_multi as GateMultiCited["items"] };
  } catch {
    return { available: false, note: "relatório do intake ilegível", items: [] };
  }
}

export interface GateSummary {
  ok: boolean; // agregado: true quando TODO item do checklist está ok
  aammdd: string;
  editionExists: boolean;
  highlights: GateHighlightTitle[];
  whatsappUrl: string | null;
  metaDescriptionSuggestion: string | null;
  factCheck: GateFactCheckState;
  factCheckAutofix: GateFactCheckAutofixState;
  boxSelection: GateBoxSelectionState;
  renderWarnings: GateRenderWarningsState;
  lintReviewed: LintReport;
  lintSocial: LintReport;
  checklist: GateChecklistItem[];
  /** #6447 Fatia 4 (achado 7): decisão "aprovado pelo painel" gravada por
   * `POST /api/editions/:aammdd/gate/approve` — `null` = nunca aprovado por
   * este canal (não significa "gate real ainda pendente": a leitura desse
   * arquivo pelo orchestrator real está fora de escopo, ver docstring de
   * `stage4-decision.ts`). */
  decision: Stage4DecisionState | null;
  /** #14134: sha256 de `02-reviewed.md`/`03-social.md` como este resumo os
   * leu. O painel devolve estes hashes no clique em "Aprovar gate"; o
   * servidor recusa (409) se o disco mudou desde então, e a decisão grava
   * os hashes para o consumo no gate conferir na máquina da sessão. */
  contentHashes: GateContentHashes;
  /** #9673: pergunta explícita sim/não por item 🔎 (modo sombra da penalidade
   * de estudo/case genérico, #9462). Vazio = nada a perguntar. */
  genericStudy: GateGenericStudyQuestion[];
  /** #13314: links citados em 2+ newsletters distintas. */
  multiCited: GateMultiCited;
  /** #15163: banner "a Clarice não revisou esta edição" (#15133), o mesmo
   * texto do `{clarice_unavailable_block}` do gate no terminal. "" = Clarice
   * em dia. Aviso forte, nunca bloqueia (não entra no `checklist`/`ok`). */
  clariceUnavailable: string;
  /** #17359: corpo do bloco "Dedup" do gate no terminal (`readDedupBlock`, sem
   * o cabeçalho). "" = edição sem `02-reviewed.md`. Texto cru (tem título de
   * matéria): o client só escreve via `textContent`. Nunca bloqueia (fora do
   * `checklist`/`ok`). */
  dedupBlock: string;
}

/** #17359: fail-soft como o banner da Clarice. */
export function buildDedupBlock(editionDir: string): string {
  try {
    return readDedupBlock(editionDir).replace(`${DEDUP_BLOCK_HEADER}\n`, "");
  } catch (err) {
    console.error(`studio-gate: bloco Dedup não lido (${(err as Error).message})`);
    return "⚠️ Não deu para ler o resultado do dedup nesta edição: conferir antes de aprovar.";
  }
}

/** #15163: banner da Clarice para o painel, fail-soft (erro de leitura vira
 * uma linha de aviso, nunca some em silêncio nem derruba o resumo). */
export function buildClariceUnavailable(editionDir: string): string {
  try {
    return readClariceGateBlock(editionDir);
  } catch (err) {
    console.error(`studio-gate: banner da Clarice não lido (${(err as Error).message})`);
    return "⚠️ Não deu para ler o estado da Clarice nesta edição: conferir antes de aprovar.";
  }
}

export interface GateGenericStudyQuestion {
  index: number;
  url: string;
  titulo: string;
  /** Mesmo texto do gate no terminal (`questionText`). */
  pergunta: string;
  /** `nao_lido` enquanto o editor não responder sim/não. */
  resposta: GenericStudyAnswer;
  respondido_em: string | null;
}

/** Perguntas 🔎 do gate + resposta já gravada (fail-soft: sem log ⇒ []). */
export function buildGenericStudyQuestions(editionDir: string): GateGenericStudyQuestion[] {
  const items = readShadowItems(editionDir);
  if (items.length === 0) return [];
  const prev = new Map((readFeedbackFile(editionDir)?.items ?? []).map((f) => [f.url, f]));
  return items.map((it, i) => {
    const f = prev.get(it.url);
    return {
      index: i + 1,
      url: it.url,
      titulo: it.titulo,
      pergunta: questionText(it),
      resposta: f?.resposta ?? "nao_lido",
      respondido_em: f?.respondido_em ?? null,
    };
  });
}

/**
 * #9673: núcleo do `POST /api/editions/:aammdd/gate/generic-study` — grava a
 * resposta sim/não de UM item pela mesma lógica do gate no terminal
 * (`recordGenericStudyFeedback`). Os demais itens mantêm a resposta já
 * gravada ou ficam `nao_lido`. Nunca lança: devolve status + corpo.
 */
export function recordGenericStudyAnswerFromPanel(
  editionDir: string,
  body: unknown,
  now?: string,
): { status: number; body: Record<string, unknown> } {
  const b = (body ?? {}) as { url?: unknown; resposta?: unknown };
  if (typeof b.url !== "string" || b.url === "") {
    return { status: 400, body: { ok: false, error: "campo `url` obrigatório" } };
  }
  if (b.resposta !== "sim" && b.resposta !== "nao") {
    return { status: 400, body: { ok: false, error: "campo `resposta` precisa ser \"sim\" ou \"nao\"" } };
  }
  if (!readShadowItems(editionDir).some((it) => it.url === b.url)) {
    return { status: 404, body: { ok: false, error: "item não está entre as perguntas 🔎 desta edição" } };
  }
  try {
    recordGenericStudyFeedback({ editionDir, answersByUrl: new Map([[b.url, b.resposta]]), now });
  } catch (err) {
    return { status: 500, body: { ok: false, error: (err as Error).message } };
  }
  return { status: 200, body: { ok: true, genericStudy: buildGenericStudyQuestions(editionDir) } };
}

/** Lê um `.md` fail-soft — mesma disciplina de `readJsonFile` acima (#6449
 * review): ausência (ENOENT, arquivo do stage seguinte ainda não rodou) é
 * silenciosa por design, mas um erro de FS REAL (EACCES/EPERM, lock do
 * Google Drive — classe recorrente neste repo) é logado em vez de se propagar
 * sem contexto até o catch genérico do server. */
function readMdFailSoft(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error(`studio-gate: falha ao ler ${path}: ${(err as Error).message} — tratando como ausente`);
    }
    return "";
  }
}

function readReviewedMd(editionDir: string): string {
  return readMdFailSoft(resolve(editionDir, "02-reviewed.md"));
}

function readSocialMd(editionDir: string): string {
  return readMdFailSoft(resolve(editionDir, "03-social.md"));
}

/** `countTitlesPerHighlight` é usado sem guard em todo outro call site
 * (sempre dentro de `runCheck`, que tem seu próprio try/catch — ver
 * `studio-review.ts`). Aqui é chamado direto, fora de `runCheck`, então
 * precisa do próprio try/catch pra honrar o "fail-soft por campo" que o
 * docstring do módulo promete — uma falha aqui não deveria derrubar
 * fact-check/lints/boxes junto (#6449 review). */
function safeCountTitlesPerHighlight(md: string): ReturnType<typeof countTitlesPerHighlight> | null {
  if (!md) return null;
  try {
    return countTitlesPerHighlight(md);
  } catch (err) {
    console.error(`studio-gate: countTitlesPerHighlight falhou: ${(err as Error).message} — títulos indisponíveis`);
    return null;
  }
}

function buildHighlightTitles(editionDir: string): GateHighlightTitle[] {
  const approved = readJsonFile<ApprovedJson>(resolve(editionDir, "_internal", "01-approved.json"));
  const md = readReviewedMd(editionDir);
  const titleReport = safeCountTitlesPerHighlight(md);

  const highlights: GateHighlightTitle[] = [];
  for (let n = 1; n <= 3; n++) {
    const destaqueEntry = titleReport?.destaques.find((d) => d.destaque === n) ?? null;
    const approvedEntry = approved?.highlights?.[n - 1] ?? null;
    const originalTitle = approvedEntry?.title ?? approvedEntry?.article?.title ?? null;
    const titleCount = destaqueEntry ? destaqueEntry.title_count : null;
    const finalTitle = destaqueEntry && destaqueEntry.title_count === 1 ? destaqueEntry.titles[0] : null;
    // Destaque `n` "não existe" quando nem o approved.json nem o MD têm nada
    // pra ele — edições com 2 destaques (#3369) legitimamente não têm D3.
    if (!destaqueEntry && !approvedEntry) continue;
    highlights.push({
      n: n as 1 | 2 | 3,
      category: destaqueEntry?.category ?? null,
      originalTitle,
      finalTitle,
      titleCount,
      resolved: titleCount === 1,
    });
  }
  return highlights;
}

function buildFactCheck(editionDir: string): GateFactCheckState {
  const result = readJsonFile<FactCheckResult>(resolve(editionDir, "_internal", "fact-check.json"));
  if (!result || typeof result.summary !== "object" || result.summary === null) {
    return { available: false, note: "fact-check.json indisponível — rode o fact-checker (§4c.6) antes de aprovar." };
  }
  // #9985: mesmo critério do `--check-blocking` — isenção de tempo de
  // leitura conferida contra o `02-reviewed.md` real.
  // #11703: aqui a leitura NÃO é fail-soft. `""` de uma leitura falha (EBUSY
  // do Google Drive, ENOENT) divergia do carimbo e jogava todo claim bloqueante
  // em "sumiu" — checklist verde com claim sem suporte no texto. O CLI lança
  // na mesma situação; aqui o item fica indisponível (não-ok). Sem carimbo
  // não há partição por conteúdo, e a leitura falha não muda a contagem.
  const stamp = parseContentHash(result.content_hash);
  const newsletter = readMdStrict(resolve(editionDir, "02-reviewed.md"));
  const social = readMdStrict(resolve(editionDir, "03-social.md"));
  if (stamp && (!newsletter.ok || !social.ok || !newsletter.text.trim())) {
    const why = !newsletter.ok ? newsletter.error : !social.ok ? social.error : "02-reviewed.md vazio";
    return {
      available: false,
      note: `não foi possível ler o texto da edição para conferir o fact-check (${why}) — atualize a página ou rode o --check-blocking.`,
    };
  }
  const newsletterMd = newsletter.ok ? newsletter.text : "";
  const socialMd = social.ok ? social.text : "";
  // #11671: mesmo critério do `--check-blocking` — com o fact-check
  // defasado, claim cujo trecho sumiu do texto atual sai do exit 2, mas
  // (#11685 item 1) sem re-checagem não deixa o item ok.
  const staleness = factCheckStaleness(stamp, computeContentHash(newsletterMd, socialMd));
  const { blocking, vanished } = partitionBlockingByContent(
    getBlockingClaims(result.claims ?? [], { newsletterMd }),
    staleness,
    [newsletterMd, socialMd],
  );
  return {
    available: true,
    summary: result.summary,
    blockingCount: blocking.length,
    vanishedCount: vanished.length,
    stale: staleness.stale,
  };
}

/** Leitura que distingue falha de conteúdo vazio (#11703). */
function readMdStrict(path: string): { ok: true; text: string } | { ok: false; error: string } {
  try {
    return { ok: true, text: readFileSync(path, "utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") console.error(`studio-gate: falha ao ler ${path}: ${(err as Error).message}`);
    return { ok: false, error: `${basename(path)}: ${code ?? (err as Error).message}` };
  }
}

function buildFactCheckAutofix(editionDir: string): GateFactCheckAutofixState {
  const result = readJsonFile<AutofixResult>(resolve(editionDir, "_internal", "fact-check-autofix.json"));
  if (!result || typeof result.summary !== "object" || result.summary === null) {
    return { available: false, note: "fact-check-autofix.json indisponível — nenhuma correção automática registrada ainda." };
  }
  return { available: true, summary: result.summary, socialModified: result.social_modified === true };
}

function buildBoxSelection(editionDir: string): GateBoxSelectionState {
  const slots = readJsonFile<SlotSelectionRecord[]>(resolve(editionDir, "_internal", "box-selection.json"));
  if (!Array.isArray(slots)) {
    return { available: false, note: "box-selection.json indisponível — edição retomada de checkpoint anterior ao #4626, ou Stage 2 ainda não rodou." };
  }
  return { available: true, slots };
}

function buildRenderWarnings(editionDir: string): GateRenderWarningsState {
  const parsed = readJsonFile<{ generated_at?: string; warnings?: RenderWarningEvent[] }>(
    resolve(editionDir, "_internal", "render-warnings.json"),
  );
  if (!parsed || !Array.isArray(parsed.warnings)) {
    return { available: false, note: "render-warnings.json indisponível — pré-render (§4b) ainda não rodou nesta edição." };
  }
  return { available: true, events: parsed.warnings };
}

/** `runReviewLints` roda checks individuais fail-soft (`runCheck`), mas não
 * tem um try/catch próprio ao redor de si mesma — uma exceção fora do laço
 * de checks (ex: leitura de `01-approved.json` malformada dentro de um
 * check não coberto por `runCheck`) não deveria derrubar o resumo do Gate
 * inteiro. Degrada pro mesmo shape de "sem lints aplicáveis" com uma nota
 * explicando o que houve (#6449 review). */
function safeRunReviewLints(
  rootDir: string,
  editionDir: string,
  slug: "reviewed" | "social",
  content: string,
): LintReport {
  try {
    return runReviewLints(rootDir, editionDir, slug, content);
  } catch (err) {
    console.error(`studio-gate: runReviewLints(${slug}) falhou: ${(err as Error).message}`);
    return {
      ok: false,
      checks: [],
      skipped: [],
      note: `Lints indisponíveis (erro inesperado ao rodar): ${(err as Error).message}`,
    };
  }
}

/** Conta quantos checks BLOQUEANTES falharam num `LintReport` (mesma
 * definição de "bloqueia o gate" já usada pelo agregador `lint-newsletter-md.ts
 * --stage 4 --json`: `severity: gate-blocking` com `ok:false`). `runCheck`
 * (studio-review.ts) já seta `ok: false` no branch `crashed`, então checar
 * só `!c.ok` já cobre os dois casos — sem precisar de `|| c.crashed`. */
function countBlockingFailures(report: LintReport): number {
  return report.checks.filter((c) => c.blocking && !c.ok).length;
}

/** #6449 review (code-reviewer, retry): `countBlockingFailures` sozinho não
 * cobre o crash de `safeRunReviewLints` — nesse caminho `checks: []` (nada
 * pra filtrar) mas `report.ok === false` (o próprio agregador sabe que
 * falhou). Sem este guard, o checklist mostraria "Sem violations
 * bloqueantes" (verde) durante um crash real do runner de lints — a mesma
 * classe de bug que os discriminated unions do módulo existem pra fechar,
 * só que aqui via `checks` vazio em vez de `available: true` com payload
 * ausente. `report.ok` já é a fonte de verdade agregada — nunca reconstruir
 * "crashou" a partir de checks vazio quando ok já diz isso. */
function reportCrashed(report: LintReport): boolean {
  return !report.ok && report.checks.length === 0;
}

/** Exportada pra teste direto (#6449 review) — o cenário de crash do lint
 * runner (`checks: []` + `ok: false`) é mais fácil de exercitar direto aqui
 * do que forçando `runReviewLints` de verdade a lançar via `buildGateSummary`. */
export function buildChecklist(
  highlights: GateHighlightTitle[],
  lintReviewed: LintReport,
  lintSocial: LintReport,
  factCheck: GateFactCheckState,
): GateChecklistItem[] {
  const unresolved = highlights.filter((h) => !h.resolved);
  const titlesOk = unresolved.length === 0;
  const titlesDetail = titlesOk
    ? ""
    : unresolved
        .map((h) => `D${h.n} ainda com ${h.titleCount ?? "?"} título(s) sem escolha`)
        .join("; ");

  const violations = countBlockingFailures(lintReviewed) + countBlockingFailures(lintSocial);
  const lintCrashed = reportCrashed(lintReviewed) || reportCrashed(lintSocial);
  const violationsOk = violations === 0 && !lintCrashed;

  // #6449 review (code-reviewer): usa blockingCount (mesmo critério do gate
  // real, getBlockingClaims), não attention_items — este último é mais
  // amplo (inclui DIVERGENT já corrigida por autofix e superlativos, que
  // nunca bloqueiam de verdade) e gerava falso-negativo no checklist.
  const factCheckOk = factCheck.available && factCheck.blockingCount === 0 && factCheck.vanishedCount === 0;
  const factCheckDetail = !factCheck.available
    ? factCheck.note
    : [
        factCheck.blockingCount > 0 ? `${factCheck.blockingCount} claim(s) bloqueante(s)` : "",
        factCheck.vanishedCount > 0
          ? `${factCheck.vanishedCount} claim(s) bloqueante(s) sumiram do texto sem re-checagem (removidos ou reescritos)`
          : "",
        factCheck.stale ? "fact-check defasado (texto mudou depois da checagem) — re-rodar o fact-checker" : "",
      ]
        .filter(Boolean)
        .join("; ");

  // #6449 achado ao vivo (editor, 260828): os labels antigos eram afirmações
  // positivas ("Sem violations bloqueantes", "Fact-check ok") que continuavam
  // exibidas junto do badge ATENÇÃO + detail quando o item falhava — o texto
  // resultante ("ATENÇÃO Sem violations bloqueantes 2 violation(ões)
  // bloqueante(s) aberta(s)") lia como uma contradição literal. Labels agora
  // nomeiam o CRITÉRIO sendo checado (neutro), nunca afirmam o resultado — o
  // badge (OK/ATENÇÃO) + detail é que carregam o veredito.
  return [
    {
      id: "titles-per-highlight",
      label: "Título único por destaque",
      ok: titlesOk,
      detail: titlesDetail,
    },
    {
      id: "lint-violations",
      label: "Violations bloqueantes",
      ok: violationsOk,
      detail: violationsOk
        ? ""
        : lintCrashed
        ? [lintReviewed.note, lintSocial.note].filter(Boolean).join(" | ") || "lints indisponíveis (erro inesperado ao rodar)"
        : `${violations} violation(ões) bloqueante(s) aberta(s)`,
    },
    {
      id: "fact-check",
      label: "Fact-check",
      ok: factCheckOk,
      detail: factCheckDetail,
    },
  ];
}

/** Constrói o resumo completo do painel Gate pra `aammdd`. `rootDir` é a
 * raiz do projeto (mesmo parâmetro de `resolveReviewFile`/`readReviewFile`
 * em studio-review.ts) — resolve `data/editions/{aammdd}` por baixo. */
export function buildGateSummary(rootDir: string, aammdd: string): GateSummary {
  const editionsRootAbs = resolve(rootDir, "data", "editions");
  const editionDir = resolveEditionDir(editionsRootAbs, aammdd);
  const editionExists = existsSync(editionDir);

  if (!editionExists) {
    // `ok: false` é setado direto aqui (não derivado de `checklist.every(...)`,
    // que daria `true` vacuamente sobre um array vazio) — de propósito: uma
    // edição inexistente nunca é "pronta pra aprovar". Se este branch algum
    // dia for "simplificado" pra reusar a mesma derivação do branch principal
    // abaixo, o significado inverte silenciosamente (#6449 review).
    return {
      ok: false,
      aammdd,
      editionExists: false,
      highlights: [],
      whatsappUrl: null,
      metaDescriptionSuggestion: null,
      factCheck: { available: false, note: "edição não encontrada" },
      factCheckAutofix: { available: false, note: "edição não encontrada" },
      boxSelection: { available: false, note: "edição não encontrada" },
      renderWarnings: { available: false, note: "edição não encontrada" },
      lintReviewed: { ok: true, checks: [], skipped: [] },
      lintSocial: { ok: true, checks: [], skipped: [] },
      checklist: [],
      decision: null,
      contentHashes: {},
      genericStudy: [],
      multiCited: { available: false, note: "edição não encontrada", items: [] },
      clariceUnavailable: "",
      dedupBlock: "",
    };
  }

  // #14134: hash ANTES das leituras do resumo — se um arquivo mudar no meio
  // da montagem, o hash é o da versão mais antiga e o approve recusa (409),
  // nunca o contrário (hash novo sobre resumo montado da versão velha).
  const contentHashes = computeGateContentHashes(editionDir);
  const highlights = buildHighlightTitles(editionDir);
  const captureState: Stage4CaptureState = readStage4CaptureState(editionDir);
  const factCheck = buildFactCheck(editionDir);
  const factCheckAutofix = buildFactCheckAutofix(editionDir);
  const boxSelection = buildBoxSelection(editionDir);
  const renderWarnings = buildRenderWarnings(editionDir);
  const lintReviewed = safeRunReviewLints(rootDir, editionDir, "reviewed", readReviewedMd(editionDir));
  const lintSocial = safeRunReviewLints(rootDir, editionDir, "social", readSocialMd(editionDir));
  const checklist = buildChecklist(highlights, lintReviewed, lintSocial, factCheck);

  return {
    ok: checklist.every((c) => c.ok),
    aammdd,
    editionExists: true,
    highlights,
    whatsappUrl: captureState.whatsappUrl,
    metaDescriptionSuggestion: captureState.metaDescriptionSuggestion,
    factCheck,
    factCheckAutofix,
    boxSelection,
    renderWarnings,
    lintReviewed,
    lintSocial,
    checklist,
    decision: readStage4Decision(editionDir),
    contentHashes,
    genericStudy: buildGenericStudyQuestions(editionDir),
    multiCited: buildMultiCited(editionDir),
    clariceUnavailable: buildClariceUnavailable(editionDir),
    dedupBlock: buildDedupBlock(editionDir),
  };
}
