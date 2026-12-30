/**
 * lint-monthly-draft.ts (#423, guardrail de render #2794)
 *
 * Valida limites de caracteres por destaque no digest mensal:
 *   D1 ≤ 1.500 chars, D2/D3 ≤ 1.200 chars
 *
 * Contagem: do primeiro parágrafo de prosa até o fim do "O fio condutor:",
 * excluindo a linha de cabeçalho (DESTAQUE N | TEMA), a linha de título
 * e os URLs de links ancorados [texto](url) — conta só o texto âncora.
 *
 * #2794: além do lint de chars (advisory), roda um guardrail CRÍTICO — simula
 * o render final (`draftToEmail`, o mesmo código que gera o email de verdade)
 * e verifica que (a) todos os labels de seção esperados foram reconhecidos
 * por `splitByLabels` e (b) o render produz pelo menos 1 `<img>` por destaque
 * quando URLs de imagem são fornecidas. Isso reproduz deterministicamente o
 * bug real do ciclo 2606-07 (writer-monthly emitiu labels em texto plano →
 * draft inteiro virou 1 parágrafo de fallback → zero imagens, zero seções) —
 * SEM depender de imagens reais (Etapa 3, que ainda não rodou neste ponto do
 * pipeline), usando URLs de imagem fictícias como sonda.
 *
 * #2818 (self-review finding 1): o guardrail crítico acima só cobre o
 * subconjunto de labels que causa zero-imagem/zero-seção se perdido. Um
 * segundo check (`checkOptionalSectionIntegrity`) generaliza pros labels
 * OPCIONAIS (CLARICE —, LIVROS, CADASTRO, PREVIEW, REMETENTE,
 * LABORATÓRIO CLARICE, OUTRAS NOTÍCIAS DO MÊS): se PRESENTES no draft,
 * exige que sejam reconhecidos como seção — sem exigir presença.
 *
 * #2913: APRESENTAÇÃO (preâmbulo Clarice × diar.ia.br) MIGROU de opcional pra
 * REQUIRED_SECTION_CHECKS — era boilerplate fixo mas opcional aqui, e faltou
 * de fato na edição real do ciclo 2606-07 sem que o lint acusasse nada.
 *
 * Uso:
 *   npx tsx scripts/lint-monthly-draft.ts --cycle YYMM-MM
 *   npx tsx scripts/lint-monthly-draft.ts 2604   (legado, --cycle preferido)
 *
 * #14709/#14710: o bloco ASSUNTO traz 1 assunto só, sem mês e ano e com até
 * 70 caracteres (`checkSubjectLine`); fora disso é falha crítica.
 *
 * #17928: `{{...}}` que não é merge tag conhecida de ESP
 * (`findUnknownTemplateMarkers`) também é falha crítica.
 *
 * Exit codes:
 *   0  Draft íntegro (warnings de char-limit, se houver, são advisory)
 *   1  FALHA CRÍTICA de render (#2794): label(s) esperado(s) não reconhecido(s)
 *      pelo parser, ou o render simulado produziria uma edição sem imagem —
 *      nunca deve passar silencioso; desde o #14703 também box de produto
 *      ausente entre D2 e D3 ou com link sem destino; desde o #14709 também
 *      ASSUNTO fora do formato
 *   2  Erro de I/O (draft não encontrado)
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeMonthlySendAt, cycleSendYearMonth, resolveMonthlySendSchedule } from "./lib/mensal/monthly-send-schedule.ts";
import {
  editionsFromRawDestaques,
  findDraftIntentionalErrorLeaks,
  formatIntentionalErrorAdvisory,
  formatIntentionalErrorLeaks,
  loadWindowIntentionalErrors,
} from "./lib/intentional-error-scrub.ts"; // #13105 item 3
import {
  parseMonthlyCycleArg,
  monthlyDir as resolveMonthlyDir,
  cycleToYymm,
} from "./lib/mensal/monthly-paths.ts";
import { splitByLabels, normalizeLabel, draftToEmail } from "./lib/mensal/monthly-render.ts";
import { findSubjectMonthYear, MONTHLY_SUBJECT_MAX_CHARS } from "./lib/mensal/monthly-subject.ts";
import { isMainModule } from "./lib/cli-args.ts";
import { produtoBoxLinkProblems, PRODUTO_BOX_RECORD } from "./lib/mensal/monthly-produto-box.ts"; // #14703
import { RESIDUO_BEEHIIV_RE, CREDITO_KIT_RE, CREDITO_BREVO_MENSAL } from "./lib/shared/sending-platform-credit.ts";
import { findUnknownTemplateMarkers, type TemplateMarkerHit } from "./lib/lint-checks/reviewed-md-template-leaks.ts"; // #17928

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const LIMITS: Record<string, number> = { D1: 1500, D2: 1200, D3: 1200 };

function stripInlineLinks(text: string): string {
  return text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
}

// ─── Guardrail crítico (#2794) ──────────────────────────────────────────────

export interface SectionIntegrityResult {
  ok: boolean;
  missing: string[];
  sectionCount: number;
}

/** Vocabulário mínimo de labels que TODO draft mensal deve conter (independente
 * de estarem em negrito ou não — `splitByLabels` já tolera ambos, #2794). */
export const REQUIRED_SECTION_CHECKS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "ASSUNTO", re: /^ASSUNTO\b/i },
  // #2913: APRESENTAÇÃO (preâmbulo Clarice × diar.ia.br) é boilerplate fixo
  // emitido todo mês pelo template/writer — faltou no ciclo 2606-07 justamente
  // porque era opcional aqui (OPTIONAL_SECTION_CHECKS) e não bloqueava o lint.
  { name: "APRESENTAÇÃO", re: /^APRESENTA[ÇC][ÃA]O\b/i },
  { name: "INTRO", re: /^INTRO$/i },
  { name: "DESTAQUE 1", re: /^DESTAQUE\s+1\b/i },
  { name: "DESTAQUE 2", re: /^DESTAQUE\s+2\b/i },
  { name: "DESTAQUE 3", re: /^DESTAQUE\s+3\b/i },
  { name: "USE MELHOR", re: /^USE\s+MELHOR/i },
  { name: "RADAR", re: /^RADAR/i },
  { name: "É IA?", re: /^É\s*IA\?/i },
  { name: "ENCERRAMENTO", re: /^(ENCERRAMENTO|PARA\s+ENCERRAR)$/i },
];

/**
 * Pure: verifica se `splitByLabels` reconhece todos os labels obrigatórios do
 * draft como fronteiras de seção distintas. `sectionCount` baixo (ex: 1) é o
 * sintoma direto do bug #2794 — o draft inteiro caiu no fallback de 1 chunk.
 */
export function checkSectionIntegrity(draft: string): SectionIntegrityResult {
  const sections = splitByLabels(draft);
  const firstLines = sections.map((s) => normalizeLabel(s.split("\n")[0] ?? ""));
  const missing = REQUIRED_SECTION_CHECKS.filter(
    (c) => !firstLines.some((l) => c.re.test(l)),
  ).map((c) => c.name);
  return { ok: missing.length === 0, missing, sectionCount: sections.length };
}

/**
 * Labels OPCIONAIS — podem faltar em drafts legítimos (CLARICE é mensal e às
 * vezes omitida, LIVROS/CADASTRO são boxes promocionais opcionais, PREVIEW/REMETENTE só
 * existem no header, LABORATÓRIO CLARICE nem sempre roda). Diferente de
 * REQUIRED_SECTION_CHECKS, a AUSÊNCIA aqui nunca é falha.
 *
 * `presentRe` é um detector independente de "isso parece uma tentativa desse
 * label" (nome exato, com ou sem `**`/`*` ao redor, tolerando negrito
 * assimétrico/malformado — ex: `**LIVROS` sem fechar). `re` é o mesmo padrão
 * usado em REQUIRED_SECTION_CHECKS pra verificar se o label de fato virou
 * fronteira de seção reconhecida por `splitByLabels`.
 *
 * Self-review finding #1 do PR #2818 (#2794 follow-up): o guardrail original
 * só cobria o subconjunto crítico de labels (os que causam zero-imagem/
 * zero-seção se perdidos). Uma perda de negrito ISOLADA numa seção CLARICE/
 * LIVROS/PREVIEW/REMETENTE (ex: negrito assimétrico do Drive export) não
 * derrubava sectionCount nem zerava <img>, então passava despercebida — a
 * seção só caía silenciosamente no fallback `renderParagraphs` (perde o box
 * estilizado, listas numeradas, botão CTA). Este check generaliza: para
 * QUALQUER label desse vocabulário que esteja PRESENTE no draft, exige que
 * `splitByLabels` o reconheça como seção própria — sem tornar nenhum deles
 * obrigatório.
 */
export const OPTIONAL_SECTION_CHECKS: ReadonlyArray<{ name: string; presentRe: RegExp; re: RegExp }> = [
  { name: "REMETENTE", presentRe: /^\**REMETENTE\**\s*$/m, re: /^REMETENTE\b/i },
  { name: "PREVIEW", presentRe: /^\**PREVIEW\**\s*$/m, re: /^PREVIEW\b/i },
  { name: "LIVROS", presentRe: /^\**LIVROS\**\s*$/m, re: /^LIVROS\b/i },
  { name: "CADASTRO", presentRe: /^\**CADASTRO\**\s*$/m, re: /^CADASTRO\b/i }, // #12040
  // #14708: seção do vídeo do mês, inserida por monthly-video-do-mes.ts antes do DESTAQUE 1.
  { name: "VÍDEO DO MÊS", presentRe: /^\**V[ÍI]DEO\s+DO\s+M[ÊE]S\**\s*$/m, re: /^V[ÍI]DEO\s+DO\s+M[ÊE]S\b/i },
  // #8824: label puro "DIVULGAÇÃO" (ex: box da imersão, context/templates/
  // newsletter-monthly.md) — distinto de "CLARICE — DIVULGAÇÃO" (checado
  // abaixo por "CLARICE —"). presentRe exige que a linha comece com
  // DIVULGAÇÃO (sem o prefixo "CLARICE —"), senão as duas entradas colidiriam
  // no mesmo draft.
  { name: "DIVULGAÇÃO", presentRe: /^\**DIVULGA[ÇC][ÃA]O\**\s*$/m, re: /^DIVULGA[ÇC][ÃA]O\b/i },
  { name: "CLARICE —", presentRe: /^\**CLARICE\s+—/m, re: /^CLARICE\s+—/i },
  { name: "LABORATÓRIO CLARICE", presentRe: /^\**LABORAT[ÓO]RIO\s+CLARICE\**\s*$/m, re: /^LABORAT[ÓO]RIO\s+CLARICE\b/i },
  { name: "OUTRAS NOTÍCIAS DO MÊS", presentRe: /^\**OUTRAS\s+NOT[ÍI]CIAS\s+DO\s+M[ÊE]S\**\s*$/m, re: /^OUTRAS\s+NOT[ÍI]CIAS\s+DO\s+M[ÊE]S\b/i },
];

/**
 * Pure: para cada label OPCIONAL cuja presença é detectada no draft (bold,
 * sem bold ou negrito malformado), verifica se `splitByLabels` de fato o
 * reconheceu como fronteira de seção. Ausência total do label (`presentRe`
 * não bate em nenhuma linha) nunca entra em `missing` — só presença sem
 * reconhecimento.
 */
export function checkOptionalSectionIntegrity(draft: string): SectionIntegrityResult {
  const sections = splitByLabels(draft);
  const firstLines = sections.map((s) => normalizeLabel(s.split("\n")[0] ?? ""));
  const missing = OPTIONAL_SECTION_CHECKS.filter((c) => c.presentRe.test(draft))
    .filter((c) => !firstLines.some((l) => c.re.test(l)))
    .map((c) => c.name);
  return { ok: missing.length === 0, missing, sectionCount: sections.length };
}

// ─── Box de produto entre D2 e D3 — #14703 ──────────────────────────────────

export interface ProdutoBoxCheckResult {
  ok: boolean;
  problems: string[];
}

/**
 * #14703: o slot entre o D2 e o D3 é sempre um box de produto nosso
 * (`**DIVULGAÇÃO**`, posto por `scripts/monthly-produto-box.ts` a partir do
 * snippet de `platform.config.json` → `monthly_produto_box`). FATAL se o box
 * faltar (inclusive quando o slot ainda tem o `**CADASTRO**` antigo, #12040)
 * ou se tiver link sem destino. Draft sem D2/D3 reconhecidos não entra aqui:
 * `checkSectionIntegrity` já acusa.
 */
export function checkProdutoBox(draft: string): ProdutoBoxCheckResult {
  const sections = splitByLabels(draft.replace(/\r\n/g, "\n"));
  const labels = sections.map((s) => normalizeLabel(s.split("\n")[0] ?? ""));
  const iD2 = labels.findIndex((l) => /^DESTAQUE\s+2\b/i.test(l));
  const iD3 = labels.findIndex((l) => /^DESTAQUE\s+3\b/i.test(l));
  if (iD2 < 0 || iD3 < 0 || iD3 < iD2) return { ok: true, problems: [] };
  const between = sections.slice(iD2 + 1, iD3);
  const betweenLabels = labels.slice(iD2 + 1, iD3);
  const idx = betweenLabels.findIndex((l) => /^DIVULGA[ÇC][ÃA]O$/i.test(l));
  if (idx < 0) {
    const cadastro = betweenLabels.some((l) => /^CADASTRO$/i.test(l));
    return {
      ok: false,
      problems: [
        `box de produto ausente entre D2 e D3${cadastro ? " (o slot ainda tem o CADASTRO antigo)" : ""}`,
      ],
    };
  }
  const problems = produtoBoxLinkProblems(between[idx]);
  return { ok: problems.length === 0, problems };
}

/** #14703: aviso de validade gravado por `monthly-produto-box.ts`, ou `null`. */
export function readProdutoBoxWarning(monthDir: string): string | null {
  const p = join(monthDir, "_internal", PRODUTO_BOX_RECORD);
  if (!existsSync(p)) return null;
  try {
    const w = (JSON.parse(readFileSync(p, "utf8")) as { warning?: unknown }).warning;
    return typeof w === "string" && w ? w : null;
  } catch {
    return `_internal/${PRODUTO_BOX_RECORD} ilegível — rodar de novo scripts/monthly-produto-box.ts`;
  }
}

// ─── Rótulos do rodapé (Curadorias:/Da diar.ia.br:) — #6881 item 4 ─────────

export interface FooterLabelsCheckResult {
  ok: boolean;
  missing: string[];
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Os 2 rótulos do rodapé PARA ENCERRAR (`CURADORIA_PILLS`,
 * `scripts/lib/shared/encerramento-snippet.ts`) — cada um precisa estar na
 * linha IMEDIATAMENTE anterior à sua lista `- [texto](url)`. */
const FOOTER_LABELS: readonly string[] = ["Curadorias:", "Da diar.ia.br:"];

/**
 * #6881 item 4: o template já documenta que os 2 rótulos do rodapé
 * (`Curadorias:`/`Da diar.ia.br:`) precisam sair na linha imediatamente
 * anterior à sua lista — sem isso, `monthly-render.ts` cai no fallback
 * genérico "Acesse nossas curadorias:" (comportamento documentado, não bug de
 * render). O reminder em prosa não impediu o desvio do writer no ciclo
 * 2608-09 (draft saiu sem os 2 rótulos) — este check torna o desvio um FATAL
 * mecânico do lint, em vez de depender de leitura manual no gate.
 *
 * Ausência da seção PARA ENCERRAR inteira não é responsabilidade deste
 * check (coberta por `REQUIRED_SECTION_CHECKS`/`checkSectionIntegrity`
 * acima) — aqui só falha quando a seção EXISTE mas um ou os dois rótulos
 * não precedem imediatamente sua lista.
 */
export function checkFooterLabels(draft: string): FooterLabelsCheckResult {
  const sections = splitByLabels(draft);
  const encerrar = sections.find((s) => {
    const firstLine = normalizeLabel(s.split("\n")[0] ?? "");
    return /^(ENCERRAMENTO|PARA\s+ENCERRAR)$/i.test(firstLine);
  });
  if (!encerrar) return { ok: true, missing: [] };
  const missing = FOOTER_LABELS.filter((label) => {
    // Rótulo na sua própria linha, seguido (linha seguinte, sem linha em
    // branco entre os dois — mesma exigência do template/render) por uma
    // linha de lista `- [...]`. `[ \t]*` (não `\s*`) antes de CADA `\n` — `\s`
    // casaria newline também, absorvendo silenciosamente uma linha em
    // branco entre rótulo e lista (ou antes do `[` da lista), que é justo o
    // caso que precisa falhar. Mesmo cuidado nos 2 lados (review PR #7004,
    // finding 3): o lado do rótulo já usava `[ \t]*`, o lado da lista usava
    // `\s*` por inconsistência.
    const re = new RegExp(`^${escapeRegex(label)}[ \\t]*\\r?\\n-[ \\t]*\\[`, "m");
    return !re.test(encerrar);
  });
  return { ok: missing.length === 0, missing };
}

// ─── Crédito de envio do rodapé (Brevo, não Beehiiv) — #9307 ───────────────

export interface MonthlySendingCreditResult {
  ok: boolean;
  /** Trecho (linha) do PARA ENCERRAR que ainda credita a Beehiiv ou o Kit. */
  offending: string[];
}

/**
 * #9307: o snippet de encerramento é compartilhado com a diária e credita
 * "enviei via Kit" (#17627; antes, a Beehiiv com link). O digest mensal sai
 * pela Brevo — o `writer-monthly` precisa trocar o crédito por
 * `CREDITO_BREVO_MENSAL` ("enviei via Brevo", sem link). No ciclo 2609-10 o
 * draft saiu com o texto da Beehiiv e foi corrigido à mão; este check torna o
 * desvio FATAL (mesmo critério do `checkFooterLabels` acima: o reminder em
 * prosa sozinho não segura o writer).
 *
 * Escopo: só a seção PARA ENCERRAR — um item de Radar/destaque pode citar a
 * Beehiiv legitimamente como notícia. Menção à Beehiiv, ou crédito "via Kit", no rodapé é
 * resíduo (o rodapé mensal não tem outra razão para citá-la).
 */
export function checkMonthlySendingCredit(draft: string): MonthlySendingCreditResult {
  const sections = splitByLabels(draft);
  const encerrar = sections.find((s) => {
    const firstLine = normalizeLabel(s.split("\n")[0] ?? "");
    return /^(ENCERRAMENTO|PARA\s+ENCERRAR)$/i.test(firstLine);
  });
  if (!encerrar) return { ok: true, offending: [] };
  const offending = encerrar
    .split("\n")
    .filter((l) => RESIDUO_BEEHIIV_RE.test(l) || l.search(CREDITO_KIT_RE) !== -1)
    .map((l) => l.trim());
  return { ok: offending.length === 0, offending };
}

// ─── Desconto da Clarice: sem total acumulado — #11810, #17342 ─────────────────

export interface DiscountConsistencyResult {
  ok: boolean;
  /** Percentuais distintos achados em "até N% de desconto", em ordem de aparição. */
  percents: number[];
}

/** "até 67% de desconto", "até 63% de desconto", tolerando "ate", vírgula
 * decimal e espaço antes do `%`. Exige "até" para não pegar os descontos de
 * cupom ("25% de desconto no plano mensal"), que são outra coisa. */
const UP_TO_DISCOUNT_RE = /\bat[ée]\s+(\d{1,3}(?:[.,]\d+)?)\s*%\s+de\s+desconto/gi;

/**
 * #17342 (antes #11810): o CLARICE — DIVULGAÇÃO não cita total acumulado, mas
 * o CTA do CLARICE — TUTORIAL vem do Doc "Laboratório Clarice", que pode
 * trazer "até 63% de desconto". Qualquer "até N% de desconto" fora do box de
 * produto próprio (`**DIVULGAÇÃO**`, oferta de outro produto) é apontado.
 * Advisory, não FATAL: copy de parceiro não trava a Etapa 2.
 */
export function checkDiscountConsistency(draft: string): DiscountConsistencyResult {
  const clariceText = draft
    .split(/^---\s*$/m)
    .filter((section) => !/^\**DIVULGA[ÇC][ÃA]O\**\s*$/i.test(section.trim().split("\n")[0] ?? ""))
    .join("\n");
  const percents: number[] = [];
  for (const m of clariceText.matchAll(UP_TO_DISCOUNT_RE)) {
    const n = Number(m[1].replace(",", "."));
    if (!percents.includes(n)) percents.push(n);
  }
  return { ok: percents.length === 0, percents };
}

export interface ImageRenderProbeResult {
  ok: boolean;
  imgCount: number;
}

/**
 * Pure: simula o render final com URLs de imagem FICTÍCIAS pros 3 destaques
 * (a Etapa 3 real ainda não rodou neste ponto do pipeline — Etapa 2). Se o
 * HTML resultante tiver menos de 3 `<img>`, os labels DESTAQUE N não foram
 * corretamente separados por `splitByLabels` e a edição sairia sem imagem em
 * produção — a causa raiz real do ciclo 2606-07.
 */
export function checkImageRenderProbe(draft: string, yymm: string): ImageRenderProbeResult {
  const probeUrls = {
    1: "https://probe.invalid/lint-monthly-d1.jpg",
    2: "https://probe.invalid/lint-monthly-d2.jpg",
    3: "https://probe.invalid/lint-monthly-d3.jpg",
  };
  const { html } = draftToEmail(
    draft,
    "Assunto de sonda (lint-monthly-draft)",
    yymm,
    undefined,
    undefined,
    undefined,
    probeUrls,
    "Criada com IA",
  );
  const imgCount = (html.match(/<img\b/g) ?? []).length;
  return { ok: imgCount >= 3, imgCount };
}

// ─── Data dentro de box de divulgação (#16290) ─────────────────────────────

const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
const BOX_LABEL_RE = /^(CLARICE\s+—\s+)?(DIVULGA[ÇC][ÃA]O|CADASTRO|LIVROS?)\b/i;
const BOX_DATE_RE = new RegExp(
  `(?<![\\d/])(\\d{1,2})(?:/(\\d{1,2})(?:/(\\d{4}|\\d{2}))?(?![\\d/])|[ºo]? de (${MESES.join("|")})(?: de (\\d{4}))?)`,
  "gi",
);

/** Circulação do ciclo: do 1º dia do mês de envio até a véspera do envio seguinte. */
export function cycleCirculationWindow(cycle: string, schedule: unknown): { from: string; to: string } {
  const rule = resolveMonthlySendSchedule(schedule as Parameters<typeof resolveMonthlySendSchedule>[0]);
  const { year, month } = cycleSendYearMonth(cycle);
  const yymm = (y: number, m: number): string => `${String(y % 100).padStart(2, "0")}${String(m).padStart(2, "0")}`;
  const nextContent = yymm(year, month);
  const nextSendMonth = String((month % 12) + 1).padStart(2, "0");
  const next = computeMonthlySendAt(`${nextContent}-${nextSendMonth}`, rule).iso.slice(0, 10);
  return { from: `${year}-${String(month).padStart(2, "0")}-01`, to: next };
}

/**
 * #16290: datas citadas em box de divulgação que caem enquanto o ciclo ainda
 * circula (`novos` e rampa seguem saindo com o mesmo HTML). Advisory.
 */
export function findBoxDatesInCirculation(draft: string, window: { from: string; to: string }): string[] {
  const out: string[] = [];
  for (const section of splitByLabels(draft.replace(/\r\n/g, "\n"))) {
    const label = normalizeLabel(section.split("\n")[0] ?? "");
    if (!BOX_LABEL_RE.test(label)) continue;
    const text = section.replace(/\]\([^)]*\)/g, "]").replace(/\b24\/7\b/g, "");
    for (const m of text.matchAll(BOX_DATE_RE)) {
      const day = Number(m[1]);
      const month = m[2] ? Number(m[2]) : MESES.indexOf(m[4].toLowerCase()) + 1;
      if (day < 1 || day > 31 || month < 1 || month > 12) continue;
      const rest = `-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const explicit = m[3] ?? m[5];
      const years = explicit ? [explicit.length === 2 ? `20${explicit}` : explicit] : [window.from.slice(0, 4), window.to.slice(0, 4)];
      if (years.some((y) => `${y}${rest}` >= window.from && `${y}${rest}` < window.to)) out.push(`${label}: "${m[0]}"`);
    }
  }
  return out;
}

// ─── Assunto (#14709, #14710) ──────────────────────────────────────────────

/** Limite do assunto: mesmo teto de 70 caracteres que o writer-monthly já seguia. */
export { MONTHLY_SUBJECT_MAX_CHARS };

export interface SubjectLineCheckResult {
  ok: boolean;
  /** Assuntos lidos do bloco ASSUNTO (itens numerados, ou as linhas não vazias). */
  subjects: string[];
  problems: string[];
}

/** #17928: `{{...}}` que não é merge tag de ESP chegaria cru ao leitor. */
export function checkLeftoverTemplateMarkers(draft: string): { ok: boolean; hits: TemplateMarkerHit[] } {
  const hits = findUnknownTemplateMarkers(draft);
  return { ok: hits.length === 0, hits };
}

/**
 * Pure: o bloco ASSUNTO do draft traz UM assunto só (#14710: sem teste de
 * assunto, o writer gera 1 em vez de 3), sem mês e ano (#14709: o formato é
 * `diar.ia.br | {ângulo}`, não `diar.ia.br | Novembro 2026 — {ângulo}`) e com
 * no máximo 70 caracteres. Qualquer problema é falha: o assunto vai igual para
 * todo envio do ciclo.
 */
export function checkSubjectLine(draft: string): SubjectLineCheckResult {
  const section = splitByLabels(draft).find((s) => /^ASSUNTO\b/i.test(normalizeLabel(s.split("\n")[0] ?? "")));
  if (!section) return { ok: false, subjects: [], problems: ["bloco ASSUNTO não encontrado"] };
  const lines = section
    .split("\n")
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l !== "" && l !== "---");
  const numbered = lines.map((l) => l.match(/^\d+\.\s+(.+)$/)?.[1]?.trim()).filter((s): s is string => !!s);
  const subjects = numbered.length > 0 ? numbered : lines;
  const problems: string[] = [];
  if (subjects.length === 0) problems.push("bloco ASSUNTO vazio");
  if (subjects.length > 1) {
    problems.push(`${subjects.length} opções de assunto; o ciclo leva 1 assunto só, sem teste A/B/C (#14710)`);
  }
  for (const s of subjects) {
    const m = findSubjectMonthYear(s);
    if (m) problems.push(`assunto com mês e ano ("${m}"): ${JSON.stringify(s)} — usar \`diar.ia.br | {ângulo}\` (#14709)`);
    if (s.length > MONTHLY_SUBJECT_MAX_CHARS) {
      problems.push(`assunto com ${s.length} caracteres (máx. ${MONTHLY_SUBJECT_MAX_CHARS}): ${JSON.stringify(s)}`);
    }
  }
  return { ok: problems.length === 0, subjects, problems };
}

function extractBody(section: string): string {
  const lines = section.trim().split("\n");
  // line 0: "DESTAQUE N | TEMA", line 1: blank, line 2: título — skip both
  const start = lines.findIndex((l, i) => i >= 2 && l.trim() !== "");
  if (start === -1) return "";

  const body = lines.slice(start);

  // Find end: last non-empty line that is part of "O fio condutor:" block
  let fioStart = -1;
  for (let i = 0; i < body.length; i++) {
    if (body[i].startsWith("O fio condutor:")) { fioStart = i; break; }
  }
  if (fioStart === -1) return body.join("\n");

  // Include fio condutor label + its paragraph (next non-empty block)
  let end = fioStart + 1;
  while (end < body.length && body[end].trim() !== "") end++;

  return body.slice(0, end).join("\n");
}

/**
 * #13105 item 3: gabaritos das edições do mês (lidas de
 * `_internal/raw-destaques.json`) e os vazamentos no texto final. `note` quando
 * não há gabarito para conferir (sem raw-destaques, ou nenhuma edição com erro
 * declarado) — o lint segue, só registra que o guard ficou sem insumo.
 * Exportado para o render da mensal-apoiadores, que lê o mesmo `draft.md`.
 */
export function monthlyDraftIntentionalErrors(
  draft: string,
  monthDir: string,
): { leaks: ReturnType<typeof findDraftIntentionalErrorLeaks>; note: string | null } {
  const editions = editionsFromRawDestaques(join(monthDir, "_internal", "raw-destaques.json"));
  if (editions.length === 0) {
    return {
      leaks: { blocking: [], advisory: [] },
      note: "guard do erro intencional sem insumo: _internal/raw-destaques.json ausente ou sem edições (#13105).",
    };
  }
  // data/monthly/{ciclo} → data/editions
  const editionsRoot = join(dirname(dirname(monthDir)), "editions");
  const pairs = loadWindowIntentionalErrors(editionsRoot, editions);
  return { leaks: findDraftIntentionalErrorLeaks(draft, pairs), note: null };
}

function main(): void {
  // Aceita --cycle 2605-06 (novo) ou argumento posicional 2604 (legado compat).
  const cycle = parseMonthlyCycleArg(process.argv.slice(2));
  if (!cycle) {
    console.error(
      "Uso: npx tsx scripts/lint-monthly-draft.ts --cycle YYMM-MM\n" +
      "Compat: npx tsx scripts/lint-monthly-draft.ts <YYMM>",
    );
    process.exit(2);
  }

  const monthDir = resolveMonthlyDir(cycle);
  const path = join(monthDir, "draft.md");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    console.error(`[lint-monthly] Erro lendo ${path}: ${(e as Error).message}`);
    process.exit(2);
  }

  // #2794: guardrail crítico ANTES do lint de chars — nunca deve passar
  // silencioso. Roda incondicionalmente (não é advisory como o resto deste
  // script).
  const yymm = cycleToYymm(cycle);
  const sectionCheck = checkSectionIntegrity(text);
  const optionalSectionCheck = checkOptionalSectionIntegrity(text);
  const imageCheck = checkImageRenderProbe(text, yymm);
  const footerLabelsCheck = checkFooterLabels(text);
  const sendingCreditCheck = checkMonthlySendingCredit(text);
  const produtoBoxCheck = checkProdutoBox(text);
  const subjectCheck = checkSubjectLine(text);
  const leftoverCheck = checkLeftoverTemplateMarkers(text);
  let hasFatal = false;

  if (!leftoverCheck.ok) {
    hasFatal = true;
    console.error(
      `[lint-monthly] FATAL: marcador de template sem resolver no draft.md: ` +
      `${leftoverCheck.hits.map((h) => `${h.marker} (linha ${h.line})`).join(", ")}. ` +
      "Marcadores de ferramenta saem com `npx tsx scripts/monthly-image-tool-credit.ts --cycle " + cycle +
      "`; os demais, trocar pelo texto final. Ver #17928.",
    );
  }

  if (!subjectCheck.ok) {
    hasFatal = true;
    console.error(`[lint-monthly] FATAL: ASSUNTO fora do formato — ${subjectCheck.problems.join("; ")}.`);
  }

  if (!sectionCheck.ok) {
    hasFatal = true;
    console.error(
      `[lint-monthly] FATAL: labels de seção não reconhecidos: ${sectionCheck.missing.join(", ")} ` +
      `(apenas ${sectionCheck.sectionCount} seção(ões) detectada(s) no total). ` +
      "O writer-monthly provavelmente emitiu labels em texto plano (sem **negrito**) — ver #2794.",
    );
  }
  if (!optionalSectionCheck.ok) {
    hasFatal = true;
    console.error(
      `[lint-monthly] FATAL: label(s) opcional(is) presente(s) no draft mas não reconhecido(s) como seção: ` +
      `${optionalSectionCheck.missing.join(", ")}. Provavelmente negrito perdido ou malformado (assimétrico) — ` +
      "a seção vai cair silenciosamente no fallback renderParagraphs (perde box estilizado/CTA/lista). Ver #2794, #2818.",
    );
  }
  if (!imageCheck.ok) {
    hasFatal = true;
    console.error(
      `[lint-monthly] FATAL: render simulado (draftToEmail com URLs de sonda) produziu apenas ` +
      `${imageCheck.imgCount}/3 <img> para os destaques — a edição sairia SEM IMAGEM em produção. Ver #2794.`,
    );
  }
  if (!footerLabelsCheck.ok) {
    hasFatal = true;
    console.error(
      `[lint-monthly] FATAL: rótulo(s) de rodapé ausente(s) ou desalinhado(s) em PARA ENCERRAR: ` +
      `${footerLabelsCheck.missing.join(", ")} — cada rótulo precisa ficar na linha imediatamente ` +
      "anterior à sua lista `- [texto](url)`, sem linha em branco entre os dois. Sem isso o render " +
      "cai no fallback genérico 'Acesse nossas curadorias:'. Ver #6881.",
    );
  }
  if (!sendingCreditCheck.ok) {
    hasFatal = true;
    console.error(
      `[lint-monthly] FATAL: PARA ENCERRAR ainda credita a Beehiiv ou o Kit — o digest mensal sai pela Brevo. ` +
      `Trocar o crédito de envio por "${CREDITO_BREVO_MENSAL}" (sem link de afiliado). Trecho(s): ` +
      `${sendingCreditCheck.offending.map((l) => JSON.stringify(l.slice(0, 160))).join(" | ")}. Ver #9307.`,
    );
  }
  if (!produtoBoxCheck.ok) {
    hasFatal = true;
    console.error(
      `[lint-monthly] FATAL: box de produto entre D2 e D3: ${produtoBoxCheck.problems.join("; ")}. ` +
      "Rodar `npx tsx scripts/monthly-produto-box.ts --cycle " + cycle + "` (produto em " +
      "platform.config.json → monthly_produto_box.snippet). Ver #14703.",
    );
  }
  // #14703 item 4: cupom/oferta que vence antes do envio é aviso no gate 4.
  const produtoBoxWarning = readProdutoBoxWarning(monthDir);
  if (produtoBoxWarning) console.log(`[lint-monthly] ⚠  box de produto: ${produtoBoxWarning} (#14703)`);
  // #13105 item 3: o erro intencional de cada edição do mês nunca sai dela
  // (#13051). O insumo já vem limpo do collect-monthly; aqui o guard olha o
  // texto FINAL que o writer-monthly escreveu (o mesmo draft.md serve a
  // mensal-apoiadores).
  const intentional = monthlyDraftIntentionalErrors(text, monthDir);
  if (intentional.note) console.log(`[lint-monthly] ${intentional.note}`);
  if (intentional.leaks.blocking.length > 0) {
    hasFatal = true;
    console.error(`[lint-monthly] FATAL: ${formatIntentionalErrorLeaks(intentional.leaks.blocking, "draft.md")}`);
  }
  if (intentional.leaks.advisory.length > 0) {
    console.log(`[lint-monthly] ⚠  ${formatIntentionalErrorAdvisory(intentional.leaks.advisory, "draft.md")}`);
  }
  // #16290: convite com data num box que o ciclo ainda vai levar depois dela.
  let sendSchedule: unknown;
  try {
    sendSchedule = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")).monthly_send_schedule;
  } catch {
    sendSchedule = undefined;
  }
  const window = cycleCirculationWindow(cycle, sendSchedule);
  const boxDates = findBoxDatesInCirculation(text, window);
  if (boxDates.length > 0) {
    console.log(
      `[lint-monthly] ⚠  box com data que cai na circulação do ciclo (${window.from} a ${window.to}): ${boxDates.join("; ")} — ` +
      "os envios seguem depois dela; usar snippet com expires: (platform.config.json → monthly_segundo_box) ou tirar a data. Ver #16290.",
    );
  }
  if (hasFatal) {
    console.error("[lint-monthly] ══════════════════════════════════════════════════════════════");
    console.error("[lint-monthly] DRAFT COM FALHA CRÍTICA DE RENDER — NÃO PROSSEGUIR SEM CORRIGIR O DRAFT.");
    console.error("[lint-monthly] ══════════════════════════════════════════════════════════════");
    process.exit(1);
  }
  console.log(`[lint-monthly] guardrail de render OK — ${sectionCheck.sectionCount} seções reconhecidas, ${imageCheck.imgCount}/3 <img> na sonda.`);

  const sections = text.split("\n---\n");
  const targets = [
    { label: "D1", prefix: "DESTAQUE 1 |" },
    { label: "D2", prefix: "DESTAQUE 2 |" },
    { label: "D3", prefix: "DESTAQUE 3 |" },
  ];

  let hasWarning = false;

  for (const { label, prefix } of targets) {
    // Aceita header plain ou em **negrito** (#590) — match prefix com ou sem `**` leading.
    const section = sections.find(s => {
      const trimmed = s.trim();
      return trimmed.startsWith(prefix) || trimmed.startsWith("**" + prefix);
    });
    if (!section) {
      console.log(`[lint-monthly] ${label}: não encontrado no draft`);
      continue;
    }
    const body = extractBody(section);
    const prose = stripInlineLinks(body);
    const chars = prose.replace(/\r/g, "").length;
    const limit = LIMITS[label];
    const ok = chars <= limit;
    console.log(`[lint-monthly] ${label}: ${chars} chars / ${limit} ${ok ? "✓" : "⚠  EXCEDE"}`);
    if (!ok) hasWarning = true;
  }

  if (hasWarning) {
    console.log("[lint-monthly] Um ou mais destaques excedem o limite — revisar antes de publicar.");
  }

  const discountCheck = checkDiscountConsistency(text);
  if (!discountCheck.ok) {
    console.log(
      `[lint-monthly] ⚠  total acumulado de desconto no e-mail: ${discountCheck.percents.map((p) => `até ${p}%`).join(", ")} ` +
      "— tirar antes de publicar (o CLARICE — DIVULGAÇÃO não cita acumulado, #17342).",
    );
  }

  process.exit(0);
}

// Só roda main() quando invocado como CLI — permite importar as funções puras
// (checkSectionIntegrity, checkImageRenderProbe) em testes sem disparar
// process.exit() no import (#2794).
if (isMainModule(import.meta.url)) {
  main();
}
