#!/usr/bin/env tsx
/**
 * publish-circle-stack.ts (#10904)
 *
 * Publica a edição semanal da diar.ia.br no espaço "Radar de Notícias Stack"
 * da comunidade Circle da Stack (`plataforma.stack.com.br/c/radar-de-noticias-stack`),
 * toda segunda, como a conta diar.ia.br — com curadoria voltada aos alunos
 * da Stack (quem constrói produto com IA: Lovable, n8n, Claude Code, Cursor,
 * Replit, agentes, automação).
 *
 * Passos:
 *   1. Lê o `02-reviewed.md` das 5 edições da semana de conteúdo (segunda a
 *      sexta anteriores à segunda de publicação).
 *   2. Seleciona por interesse (`circle-stack-select.ts`) e grava
 *      `data/weekly/{cycle}/_internal/circle-stack-selection.json`. Se o
 *      arquivo já existe, é REUSADO (preserva ajustes manuais e `stackNote`
 *      escritos depois) — `--reselect` refaz do zero. Seleção nova passa pelo
 *      agente `stack-title-translator` (#11005, `lib/circle-stack-translate.ts`):
 *      título sem sinal de português é traduzido e gravado em `title`, o da
 *      fonte fica em `titleOriginal`, e cada tradução vira aviso para o editor
 *      revisar. `--no-translate` pula; `--translate-titles` roda sobre uma
 *      seleção já gravada. `--publish` que montou a seleção agora com título
 *      sem sinal de português (traduzido ou não) recusa até o editor revisar.
 *      Seleção já gravada também recusa título sem sinal de português (tradução
 *      que falhou na prévia, `--no-translate`) até o editor reescrever, rodar
 *      `--translate-titles` ou marcar `"titleReviewed": true` no item (#11161).
 *   3. Renderiza a prévia em Markdown `data/weekly/{cycle}/circle-stack-{cycle}.md`.
 *      Abertura (#11186): `--opening-file` > campo `opening` da seleção (escrito
 *      à mão) > resumo automático com a 1ª frase de cada destaque. O dry-run
 *      grava também a prévia HTML `_internal/circle-stack-preview.html` (#12555),
 *      que o `/diaria-stack` publica como Artifact. Os avisos são recalculados a
 *      cada execução sobre a seleção atual (#12553) e os itens do campo
 *      `excluded` não saem em seção nenhuma (#12557).
 *   4. Só com `--publish`: envia ao webhook n8n da Stack
 *      (`scripts/lib/stack-webhook.ts`), que
 *      publica NA HORA — não há rascunho. Idempotente por ciclo via
 *      `_internal/circle-stack-published.json`, lido pelo resolver
 *      determinístico `resolveCircleStackState` (`lib/publish-state.ts`, #573):
 *      só "draft" (nada enviado) libera; "published"/"unknown" exigem `--force`.
 *      A tentativa é gravada ANTES do envio e confirmada (`published_at`) só
 *      depois do `{"ok": true}` — envio que rejeita ou estoura o timeout deixa
 *      o ciclo "unknown" (o post pode ter saído), nunca "draft".
 *      Após publicar, fecha a issue de aviso do ciclo (fail-soft).
 *
 * Task semanal `Diaria-Circle-Stack-Weekly-Preview` (sábado 10:00 BRT desde a
 * #11778, `scripts/lib/scheduled-tasks.ts`): roda em DRY-RUN com `--notify
 * --next-monday` — gera a seleção + prévia do ciclo da PRÓXIMA segunda e
 * abre/reusa uma issue `bloqueio-execucao` avisando o editor. A prévia nunca
 * publica. O envio de segunda 06:00 BRT é outra task
 * (`Diaria-Circle-Stack-Weekly-Publish`, `publish-circle-stack-scheduled.ts`,
 * #11778), que só envia ciclo aprovado pelo editor e avisa o resultado por
 * e-mail. Sem `--publish-monday` nem `--next-monday`, assume a segunda de hoje
 * ou a anterior (≤ hoje). Com estado "unknown" o aviso
 * é outro ("estado ambíguo, conferir no Radar antes de --publish"); com
 * `circle_stack.enabled = false` o aviso é pulado (e isso é logado). O mesmo
 * `--notify` fecha os avisos de ciclos ANTERIORES ainda abertos (#10965):
 * semana não publicada ("draft") ou já publicada fecha; estado ambíguo fica.
 *
 * `--hello` envia um post curto de teste ("Olá, mundo") — também publicado
 * na hora; combine com a Stack antes, eles acompanham o 1º envio. Sai uma vez
 * só: o marcador `data/weekly/_internal/circle-stack-hello.json` recusa o 2º
 * envio sem `--force` (#10977). O `--publish` do ciclo pega um lock exclusivo
 * (`circle-stack-published.json.lock`) antes de ler o estado (#10977), e recusa
 * seleção com link não oficial em Lançamentos/Use melhor (#11004) ou título em
 * inglês (#11005) — no dry-run essas linhas saem como avisos. Toda trava que
 * recusa o envio antes da rede lança `CircleStackPublishRefusal` (#11778).
 *
 * Doppler/.env: `STACK_WEBHOOK_URL` (URL do webhook n8n — fora do repo, que é
 * público) e `STACK_WEBHOOK_KEY` (enviado em `X-Webhook-Key`).
 *
 * Uso:
 *   npx tsx scripts/publish-circle-stack.ts --publish-monday 261026
 *   npx tsx scripts/publish-circle-stack.ts --publish-monday 261026 --publish
 *   npx tsx scripts/publish-circle-stack.ts --hello   (post de teste "Olá, mundo")
 *   npx tsx scripts/publish-circle-stack.ts --notify   (task semanal: dry-run + aviso ao editor;
 *                                                       ignorado junto com --publish)
 *   npx tsx scripts/publish-circle-stack.ts --notify --next-monday   (prévia de sábado, #11778)
 *   npx tsx scripts/publish-circle-stack.ts --resolve-skill-default-monday
 *       (data padrão do /diaria-stack sem AAMMDD, em JSON; pula ciclo já publicado, #11784)
 *   npx tsx scripts/publish-circle-stack.ts --publish-monday 261026 --swap URL_SAI --with URL_ENTRA
 *       (#14851: troca um item da seleção gravada, na mesma seção e posição; o novo sai `manual: true`
 *        e os avisos apontam o `circle-stack-copy.ts --manifest` quando a abertura ou o `stackNote`
 *        precisam ser reescritos. Não roda com --publish nem --reselect.)
 *   npx tsx scripts/publish-circle-stack.ts --publish-monday 261026 --add URL --section lancamentos|radar|useMelhor
 *   npx tsx scripts/publish-circle-stack.ts --publish-monday 261026 --remove URL
 *       (#15396: acrescenta um candidato da semana no fim da seção, até o teto de `DEFAULT_CAPS`, ou tira um item,
 *        gravando-o em `excluded` e limpando a nota dele de `circle-stack-copy.json`. Mesmas restrições do --swap.)
 *   (opcionais: --reselect, --opening-file <path>, --closing-file <path>, --force, --data-root <dir>)
 *   --closing-file: a ÚLTIMA linha do arquivo vira a cauda de "[Assine a diar.ia.br](url). {linha}";
 *   linhas anteriores saem como parágrafos antes dela.
 *
 * Argv inválido (flag desconhecida, argumento solto, flag de valor sem valor)
 * sai 1 antes de qualquer I/O; `--help` sai 0 (#12528). Antes, `--publsh` ou
 * `--next-mondy` eram ignorados em silêncio e a rodada seguia com o default.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, type CliSpec, getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import {
  currentOrPreviousMondayAAMMDD,
  formatAAMMDD,
  isValidWeeklyCycle,
  nextMondayAAMMDD,
  parseAAMMDD,
  resolveWeeklyLinkedinCycle,
  weeklyLinkedinRelDir,
} from "./lib/weekly-linkedin-cycle.ts";
import {
  resolveCircleStackState,
  type CircleStackPublishedLike,
  type CircleStackPublishedState,
  type PublishState,
} from "./lib/publish-state.ts";
import { notifyEditor, type NotifyEditorFinding } from "./lib/editor-notify.ts";
import { CIRCLE_STACK_PUBLISH_HOUR, circleStackPostLinkLine, isCircleStackScheduledRunPast } from "./lib/circle-stack-schedule.ts";
import {
  ALARM_LABEL,
  defaultAlarmGhRun,
  extractAlarmFingerprintForCheck,
  findExistingAlarmIssue,
  type GhRunFn,
} from "./lib/alarm-issues.ts";
import { resolveEditionDir } from "./lib/find-current-edition.ts";
import {
  findScopedIntentionalErrorLeaks,
  formatIntentionalErrorAdvisory,
  formatIntentionalErrorLeaks,
  loadIntentionalErrorPair,
  loadWindowIntentionalErrors,
  scrubIntentionalError,
  segmentTextByEdition,
} from "./lib/intentional-error-scrub.ts";
import { deriveEditionUrl } from "./lib/edition-url.ts";
import { extractWeeklyCandidates, type WeeklyRawCandidate } from "./lib/weekly-linkedin-parse.ts";
import { parseDestaques } from "./extract-destaques.ts";
import {
  assertStackWebhookConfig,
  buildStackPostPayload,
  sendStackPost,
  STACK_WEBHOOK_KEY_ENV,
  STACK_WEBHOOK_URL_ENV,
  stackN8nVisibleText,
  type StackPostPayload,
} from "./lib/stack-webhook.ts";
import {
  circleStackSelectionViolations,
  circleStackUnreviewedTitles,
  DEFAULT_CAPS,
  isWeakStackDestaque,
  scoreCandidate,
  selectCircleStack,
  parseInterestProfile,
  STACK_INTEREST_PROFILE,
  type InterestTerm,
  type StackScoredCandidate,
} from "./lib/circle-stack-select.ts";
import {
  applyCircleStackExclusions,
  circleStackSelectionAttributedTexts,
  renderCircleStackPost,
  type CircleStackEdition,
  type CircleStackExclusion,
  type CircleStackItem,
  type CircleStackSelection,
  type CircleStackVideo,
} from "./lib/circle-stack-render.ts";
import {
  circleStackMissingEditionsWarning,
  circleStackWeakAffinityDestaquesWarning,
  circleStackWeakDestaquesWarning,
  refreshCircleStackWarnings,
} from "./lib/circle-stack-warnings.ts";
import { renderCircleStackPreviewHtml } from "./lib/circle-stack-preview-html.ts";
import {
  addCircleStackItem,
  CIRCLE_STACK_ADD_SECTIONS,
  dropStackCopyNote,
  isCircleStackAddSection,
  removeCircleStackItem,
  swapCircleStackItem,
} from "./lib/circle-stack-swap.ts"; // #14851, #15396
import { normalizeUrl } from "./lib/weekly-linkedin-clicks.ts";
import { stackPlanoGratuitoProblems } from "./lib/circle-stack-copy.ts";
import { parsePlanoGratuitoSelo } from "./lib/plano-gratuito-selo.ts";
import { readUtf8WithContext } from "./lib/read-file-with-context.ts";
import type { StackPostResult } from "./lib/stack-webhook.ts";
import { applyVideoOverride, readVideoOverrideMarker, resolveVideoOverride, type WeeklyVideoOverrideMarker } from "./lib/weekly-video-override.ts"; // #13820
import { resolveTopEditionVideo, type TopEditionVideo } from "./lib/top-edition-video.ts"; // #12081
import {
  stackTitleTranslationCandidates,
  translateCircleStackTitles,
  type TranslateStackTitlesOptions,
} from "./lib/circle-stack-translate.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Recusa de uma trava do `--publish` (#11778): nada foi enviado porque o config,
 * a seleção, o estado do ciclo ou o lock barraram o envio ANTES da rede. A task
 * agendada de segunda (`publish-circle-stack-scheduled.ts`) separa isto de uma
 * falha real ("Não enviado" x "Falhou") pela classe do erro, nunca pelo texto.
 */
export class CircleStackPublishRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CircleStackPublishRefusal";
  }
}

export interface CircleStackConfig {
  enabled: boolean;
  subscribeUrl: string | null;
  interests: readonly InterestTerm[];
}

/** Pure: lê o bloco `circle_stack` do config. */
export function resolveCircleStackConfig(platformConfig: Record<string, unknown>): CircleStackConfig {
  const raw = (platformConfig.circle_stack ?? {}) as Record<string, unknown>;
  return {
    enabled: raw.enabled !== false,
    subscribeUrl: typeof raw.subscribe_url === "string" && raw.subscribe_url ? raw.subscribe_url : null,
    interests: parseInterestProfile(raw.interests) ?? STACK_INTEREST_PROFILE,
  };
}

/**
 * Lê o state local de idempotência do ciclo. `null` = arquivo ausente;
 * JSON ilegível vira `{}` (o resolver o classifica "unknown", nunca "draft").
 */
export function readCircleStackPublishedState(statePath: string): CircleStackPublishedLike | null {
  if (!existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    if (parsed && typeof parsed === "object") return parsed as CircleStackPublishedLike;
    console.warn(`⚠ State de publicação da Stack sem objeto JSON (${statePath}) — tratado como estado ambíguo`);
    return {};
  } catch (err) {
    console.warn(
      `⚠ State de publicação da Stack ilegível (${statePath}): ${err instanceof Error ? err.message : String(err)} — tratado como estado ambíguo`,
    );
    return {};
  }
}

/**
 * Pure: decide se o `--publish` pode enviar, a partir do estado normalizado
 * (`resolveCircleStackState`, #573). Só "draft" (nada enviado) libera sem
 * `--force`; "published" e "unknown" bloqueiam — o webhook publica na hora e
 * não há como apagar um post duplicado pela API.
 */
export function circleStackPublishBlockReason(state: PublishState, cycle: string, statePath: string): string | null {
  if (state === "draft") return null;
  if (state === "published") {
    return `Ciclo ${cycle} já publicado na Stack (${statePath}). Use --force para publicar de novo.`;
  }
  return `State de publicação do ciclo ${cycle} existe mas não confirma o envio (${statePath}) — ` +
    "conferir no Radar de Notícias Stack antes; --force publica mesmo assim.";
}

/**
 * Pure (#11005): `--publish` que acabou de montar a seleção não envia se ela tem
 * título sem sinal de português — traduzido pela LLM agora, ou deixado como na
 * fonte porque a tradução falhou/foi pulada. Nos dois casos o editor ainda não
 * revisou (decisão do briefing 261025b), e o guard de inglês sozinho não pega
 * título sem palavra funcional ("Codex Launch Notes"). Na seleção já gravada
 * (prévia da task), o título traduzido conta como revisado; o que segue sem
 * sinal de português é barrado por `circleStackUnreviewedTitles` (#11161).
 */
export function circleStackFreshTranslationBlockReason(pendingReview: number, selectionPath: string): string | null {
  if (pendingReview <= 0) return null;
  return (
    `${pendingReview} título(s) sem sinal de português entraram numa seleção montada agora e ainda não foram revisados — ` +
    `confira o campo title em ${selectionPath} (original em titleOriginal) e rode o --publish de novo.`
  );
}

export const CIRCLE_STACK_NOTIFY_CHECK = "circle-stack-weekly";

/** Fingerprint do aviso de estado ambíguo — distinto do "prévia pronta" do mesmo ciclo. */
export function circleStackAmbiguousFingerprint(cycle: string): string {
  return `${cycle}-ambiguo`;
}

function warningsSection(warnings: readonly string[]): string[] {
  if (warnings.length === 0) return [];
  return ["", "Avisos da seleção (revisar antes de publicar):", "", ...warnings.map((w) => `- ${w}`)];
}

/** O que o `--notify` faz com o estado normalizado do ciclo. */
export type CircleStackNotifyDecision = "ready" | "ambiguous" | "skip-published" | "skip-disabled";

/**
 * Pure: decisão do aviso ao editor na task semanal (dry-run). Publicação
 * desligada no config pula; ciclo já publicado pula; "draft" avisa que a
 * prévia está pronta; "unknown" (tentativa sem confirmação, state ilegível ou
 * de outro ciclo) gera aviso DIFERENTE — conferir no Radar antes de publicar.
 */
export function decideCircleStackNotify(state: PublishState, enabled: boolean): CircleStackNotifyDecision {
  if (!enabled) return "skip-disabled";
  if (state === "published") return "skip-published";
  if (state === "draft") return "ready";
  return "ambiguous";
}

/** Pure: aviso de estado ambíguo — o state do ciclo existe mas não confirma o envio. */
export function buildCircleStackAmbiguousFinding(
  cycle: string,
  title: string,
  statePath: string,
  publishMonday: string,
  warnings: readonly string[] = [],
): NotifyEditorFinding {
  return {
    check: CIRCLE_STACK_NOTIFY_CHECK,
    fingerprint: circleStackAmbiguousFingerprint(cycle),
    severity: "acao",
    family: "estado",
    subject: `Radar de Notícias Stack ${cycle}: estado ambíguo, conferir no Radar antes de --publish`,
    body: [
      `O state de publicação do ciclo existe mas não confirma o envio de **${title}** — uma tentativa pode ter saído sem confirmação (timeout, erro do webhook) ou o arquivo está ilegível.`,
      "",
      `- State: \`${statePath}\``,
      "",
      "Conferir no Radar de Notícias Stack se o post do ciclo já está lá ANTES de publicar:",
      "",
      "- se está: regravar o state com `published_at` (ou só fechar esta issue);",
      "- se não está: publicar com `--force`:",
      "",
      "```",
      `npx tsx scripts/publish-circle-stack.ts --publish-monday ${publishMonday} --publish --force`,
      "```",
      ...warningsSection(warnings),
      "",
      "Ação manual do editor — publicar é guard de execução, rodadas autônomas não executam.",
    ].join("\n"),
    labels: ["bloqueio-execucao"],
    priority: "P2",
    legacyResendIntent: "dedupe-new-occurrences-only",
  };
}

/** Pure: aviso ao editor de que a prévia semanal está pronta (task de segunda, dry-run). */
export function buildCircleStackReadyFinding(
  cycle: string,
  title: string,
  mdPath: string,
  publishMonday: string,
  warnings: readonly string[] = [],
): NotifyEditorFinding {
  return {
    check: CIRCLE_STACK_NOTIFY_CHECK,
    fingerprint: cycle,
    severity: "acao",
    // "estado": a condição ("ciclo ainda não publicado") é re-checável.
    family: "estado",
    subject: `Radar de Notícias Stack ${cycle}: prévia pronta para revisar e publicar`,
    body: [
      `A task semanal gerou a prévia do post da Stack (dry-run, nada foi enviado): **${title}**.`,
      "",
      `- Prévia: \`${mdPath}\``,
      `- Seleção editável: \`data/weekly/${cycle}/_internal/circle-stack-selection.json\``,
      "",
      "O envio é automático na segunda às 06:00 BRT (task `Diaria-Circle-Stack-Weekly-Publish`, #11778), mas só sai se o ciclo estiver APROVADO. Escrever o texto próprio e aprovar com `/diaria-stack`, que termina em:",
      "",
      "```",
      `npx tsx scripts/publish-circle-stack-scheduled.ts --approve --publish-monday ${publishMonday}`,
      "```",
      "",
      "Sem aprovação, a task não envia e manda o e-mail \"Não enviado\". Envio manual na hora (sai PUBLICADO, sem rascunho):",
      "",
      "```",
      `npx tsx scripts/publish-circle-stack.ts --publish-monday ${publishMonday} --publish`,
      "```",
      ...warningsSection(warnings),
      "",
      "Ação manual do editor — publicar é guard de execução, rodadas autônomas não executam.",
    ].join("\n"),
    labels: ["bloqueio-execucao"],
    priority: "P2",
    legacyResendIntent: "dedupe-new-occurrences-only",
  };
}

/**
 * Pure (#11237): título exibido na prévia (`circle-stack-{cycle}.md`, log do
 * dry-run, issue de aviso), como o n8n da Stack vai publicá-lo: o
 * `payload.titulo` (texto puro, sem escape) menos o trecho entre `<` e `>`,
 * que o n8n remove. O aviso do que sumiu sai de `circleStackN8nStripWarnings`.
 */
export function circleStackPreviewTitle(payload: Pick<StackPostPayload, "titulo">): string {
  return stackN8nVisibleText(payload.titulo).text;
}

/** Pure (#11237): corpo como o n8n o deixa antes da conversão do Markdown (prévia `.md`). */
export function circleStackPreviewBody(payload: Pick<StackPostPayload, "corpo">): string {
  return stackN8nVisibleText(payload.corpo).text;
}

/**
 * Pure (#11237): avisos para cada campo em que o n8n vai apagar texto (trecho
 * entre `<` e `>`). Vazio quando nada some. Entra nos avisos da prévia, do log
 * e da issue de aviso ao editor; a correção é tirar o `>` (ou o `<`) do texto.
 */
export function circleStackN8nStripWarnings(payload: Pick<StackPostPayload, "titulo" | "corpo">): string[] {
  const out: string[] = [];
  const fields: Array<[string, string]> = [
    ["Título", payload.titulo],
    ["Corpo", payload.corpo],
  ];
  for (const [label, value] of fields) {
    const { removed } = stackN8nVisibleText(value);
    if (removed.length === 0) continue;
    const quoted = removed.map((r) => JSON.stringify(r.length > 80 ? `${r.slice(0, 77)}...` : r)).join(", ");
    out.push(
      `${label}: o n8n da Stack apaga o trecho entre \`<\` e \`>\` (${quoted}). Para manter um \`<\` literal, tire o \`>\` que vem depois dele no mesmo campo.`,
    );
  }
  return out;
}

/** Pure: post curto de teste combinado com a Stack (1º envio). */
export const HELLO_POST = { titulo: "Olá, mundo", corpo: "Olá, mundo. Teste de publicação da **diar.ia.br** no Radar de Notícias Stack." };

interface EditionRead {
  date: string;
  d1Title?: string;
  destaqueTitles: string[];
  candidates: WeeklyRawCandidate[];
}

/**
 * Lê o `02-reviewed.md` de uma edição. `"sem-edicao"` = o diretório da edição
 * não existe (feriado, dia sem publicação — #12553: não é aviso); `null` = o
 * diretório existe e o arquivo não. Erro de leitura (arquivo offline no
 * OneDrive) sai com o caminho e a dica (#12554), nunca só `UNKNOWN`.
 */
export function readEdition(editionsRootDir: string, date: string, read?: (p: string, enc: "utf8") => string): EditionRead | null | "sem-edicao" {
  const dir = resolveEditionDir(editionsRootDir, date);
  if (!existsSync(dir)) return "sem-edicao";
  const mdPath = join(dir, "02-reviewed.md");
  if (!existsSync(mdPath)) return null;
  // #13051: o erro intencional da edição nunca sai dela — título, corpo e
  // descrição da Stack usam a grafia correta.
  const md = scrubIntentionalError(readUtf8WithContext(mdPath, read), loadIntentionalErrorPair(dir, date));
  const destaques = parseDestaques(md)
    .filter((d) => d.n >= 1 && d.n <= 3)
    .sort((a, b) => a.n - b.n);
  return {
    date,
    d1Title: destaques.find((d) => d.n === 1)?.title,
    destaqueTitles: destaques.map((d) => d.title),
    candidates: extractWeeklyCandidates(md, date),
  };
}

function toItem(
  c: StackScoredCandidate,
): CircleStackItem & { titleOriginal: string; score: number; matchedTerms: string[]; signal: StackScoredCandidate["signal"]; offTopic: boolean } {
  // `titleOriginal` (#11005): o título como veio da edição, para auditoria — o
  // editor reescreve `title` em português na seleção quando a fonte é em inglês.
  return {
    editionDate: c.editionDate,
    url: c.url,
    title: c.title,
    titleOriginal: c.title,
    body: c.body,
    why: c.why,
    // #11003: só destaques carregam a posição; vira a âncora #dN do link da edição.
    ...(c.kind === "destaque" && c.destaqueN !== undefined ? { destaqueN: c.destaqueN } : {}),
    score: c.score,
    matchedTerms: c.matchedTerms,
    // #12549: força do sinal, para o aviso de destaque sem aderência ser recontado.
    signal: c.signal,
    offTopic: c.offTopic,
  };
}

/**
 * Pure (#14851): o item que ENTRA num `--swap/--with`, procurado entre os
 * candidatos da semana e montado pelo mesmo `toItem` da seleção automática.
 * Mesma URL em 2 lugares: fica a versão destaque (texto mais rico), como em
 * `selectCircleStack`. `null` = a URL não saiu em nenhuma edição da semana.
 */
export function circleStackSwapIncoming(
  candidates: readonly WeeklyRawCandidate[],
  url: string,
  interests: readonly InterestTerm[],
): CircleStackItem | null {
  const key = normalizeUrl(url);
  const matches = candidates.filter((c) => c.url && normalizeUrl(c.url) === key);
  if (matches.length === 0) return null;
  const pick = matches.find((c) => c.kind === "destaque") ?? matches[0];
  return toItem(scoreCandidate(pick, interests));
}

/**
 * #14851: aplica `--swap URL_SAI --with URL_ENTRA` na seleção JÁ gravada e
 * regrava o arquivo. Devolve os avisos da troca; lança se a troca não cabe.
 */
function applyCircleStackSwapArgs(
  argv: string[],
  selectionPath: string,
  dataRoot: string,
  contentWindow: readonly string[],
  interests: readonly InterestTerm[],
): { warnings: string[] } | null {
  const outUrl = (getStringArg(argv, "swap") ?? "").trim();
  const inUrl = (getStringArg(argv, "with") ?? "").trim();
  if (!outUrl && !inUrl) return null;
  const editionsRoot = join(dataRoot, "data", "editions");
  const candidates = contentWindow.flatMap((d) => {
    const read = readEdition(editionsRoot, d);
    return read && read !== "sem-edicao" ? read.candidates : [];
  });
  const incoming = circleStackSwapIncoming(candidates, inUrl, interests);
  if (!incoming) {
    throw new Error(`--with (#14851): ${inUrl} não saiu em nenhuma edição da semana (${contentWindow.join(", ")}) — confira a URL.`);
  }
  const stored = JSON.parse(readUtf8WithContext(selectionPath)) as CircleStackSelection;
  const res = swapCircleStackItem(stored, outUrl, incoming);
  writeFileAtomic(selectionPath, JSON.stringify(res.selection, null, 2));
  console.log(`Item trocado (${res.section}): saiu "${res.removed.title}", entrou "${res.added.title}"`);
  return { warnings: res.warnings };
}

/**
 * #15396: aplica `--add URL --section S` ou `--remove URL` na seleção JÁ
 * gravada e regrava o arquivo. O `--remove` também tira a nota do item de
 * `_internal/circle-stack-copy.json`, senão o `circle-stack-copy.ts --apply`
 * recusaria a nota órfã. Devolve os avisos; lança se a mudança não cabe.
 */
function applyCircleStackAddRemoveArgs(
  argv: string[],
  selectionPath: string,
  dataRoot: string,
  contentWindow: readonly string[],
  interests: readonly InterestTerm[],
): { warnings: string[] } | null {
  const addUrl = (getStringArg(argv, "add") ?? "").trim();
  const removeUrl = (getStringArg(argv, "remove") ?? "").trim();
  if (!addUrl && !removeUrl) return null;
  const stored = JSON.parse(readUtf8WithContext(selectionPath)) as CircleStackSelection;
  if (addUrl) {
    const section = (getStringArg(argv, "section") ?? "").trim();
    if (!isCircleStackAddSection(section)) throw new Error(`--section (#15396): esperado ${CIRCLE_STACK_ADD_SECTIONS.join(", ")} (recebido "${section}").`);
    const editionsRoot = join(dataRoot, "data", "editions");
    const candidates = contentWindow.flatMap((d) => {
      const read = readEdition(editionsRoot, d);
      return read && read !== "sem-edicao" ? read.candidates : [];
    });
    const incoming = circleStackSwapIncoming(candidates, addUrl, interests);
    if (!incoming) {
      throw new Error(`--add (#15396): ${addUrl} não saiu em nenhuma edição da semana (${contentWindow.join(", ")}) — confira a URL.`);
    }
    const res = addCircleStackItem(stored, section, incoming, DEFAULT_CAPS);
    writeFileAtomic(selectionPath, JSON.stringify(res.selection, null, 2));
    console.log(`Item acrescentado (${section}): "${res.added.title}"`);
    return { warnings: res.warnings };
  }
  const res = removeCircleStackItem(stored, removeUrl);
  const copyPath = join(dirname(selectionPath), "circle-stack-copy.json");
  // Cópia ilegível lança ANTES de gravar a seleção: nada muda pela metade.
  const copyNext = existsSync(copyPath) ? dropStackCopyNote(readUtf8WithContext(copyPath), res.removed.url) : null;
  writeFileAtomic(selectionPath, JSON.stringify(res.selection, null, 2));
  if (copyNext !== null) writeFileAtomic(copyPath, copyNext);
  console.log(
    `Item removido (${res.section}): "${res.removed.title}"` + (copyNext !== null ? ` — nota tirada de ${copyPath}` : ""),
  );
  return { warnings: res.warnings };
}

/** Lê as edições da semana e monta a seleção (sem gravar). */
export function buildCircleStackSelection(
  dataRoot: string,
  publishMonday: string,
  interests: readonly InterestTerm[],
): CircleStackSelection & {
  publishMonday: string;
  editionsFound: string[];
  editionsMissing: string[];
  editionsWithoutEdition: string[];
  warnings: string[];
  generatedAt: string;
} {
  const r = resolveWeeklyLinkedinCycle(publishMonday);
  if (!r) throw new Error(`--publish-monday inválido: ${publishMonday} (esperado AAMMDD)`);
  const editionsRoot = join(dataRoot, "data", "editions");
  const reads = r.contentWindow.map((d) => ({ date: d, read: readEdition(editionsRoot, d) }));
  const found = reads
    .map((x) => x.read)
    .filter((x): x is EditionRead => x !== null && x !== "sem-edicao");
  const missing = reads.filter((x) => x.read === null).map((x) => x.date);
  // #12553: dia sem diretório de edição (feriado, sem publicação) não é arquivo faltando.
  const withoutEdition = reads.filter((x) => x.read === "sem-edicao").map((x) => x.date);
  if (found.length === 0) throw new Error(`Nenhuma edição da semana ${r.cycle} tem 02-reviewed.md em ${editionsRoot}`);

  const picks = selectCircleStack(found.flatMap((e) => e.candidates), { profile: interests });
  const warnings: string[] = [];
  const missingWarning = circleStackMissingEditionsWarning(missing);
  if (missingWarning) warnings.push(missingWarning);
  const weakWarning = circleStackWeakDestaquesWarning(picks.destaques.filter((d) => d.score === 0).length);
  if (weakWarning) warnings.push(weakWarning);
  const weakAffinity = circleStackWeakAffinityDestaquesWarning(picks.destaques.filter(isWeakStackDestaque).map((d) => d.title));
  if (weakAffinity) warnings.push(weakAffinity);

  const weeklyEditions: CircleStackEdition[] = found
    .filter((e) => e.d1Title)
    .map((e) => ({ editionDate: e.date, url: deriveEditionUrl(e.d1Title as string), destaques: e.destaqueTitles }));

  return {
    cycle: r.cycle,
    publishMonday,
    contentWindow: r.contentWindow,
    editionsFound: found.map((e) => e.date),
    editionsMissing: missing,
    editionsWithoutEdition: withoutEdition,
    destaques: picks.destaques.map(toItem),
    lancamentos: picks.lancamentos.map(toItem),
    useMelhor: picks.useMelhor.map(toItem),
    radar: picks.radar.map(toItem),
    weeklyEditions,
    warnings,
    generatedAt: new Date().toISOString(),
  };
}

const ITEM_STRING_FIELDS = ["editionDate", "url", "title", "body", "why"] as const;
const ITEM_SECTIONS = ["destaques", "lancamentos", "useMelhor", "radar"] as const;

/**
 * Pure: lê e valida a seleção editável (`circle-stack-selection.json`). O
 * arquivo é editado à mão, então erro de sintaxe/shape vira mensagem com o
 * caminho e a saída (`--reselect`), nunca um TypeError no render. Também
 * recusa seleção de outro ciclo (arquivo copiado de outra semana).
 */
export function parseStoredCircleStackSelection(
  raw: string,
  selectionPath: string,
  cycle: string,
): { selection: CircleStackSelection; warnings: string[] } {
  const fail = (why: string): never => {
    throw new Error(`Seleção editável inválida (${selectionPath}): ${why}. Corrija o arquivo ou rode com --reselect para refazê-la.`);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return fail(`JSON ilegível — ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail("esperado um objeto JSON");
  const sel = parsed as Record<string, unknown>;
  if (sel.cycle !== cycle) return fail(`ciclo ${JSON.stringify(sel.cycle)} diferente do esperado ${cycle}`);
  if (!Array.isArray(sel.contentWindow)) return fail("campo contentWindow ausente");
  if (!Array.isArray(sel.weeklyEditions)) return fail("campo weeklyEditions ausente");
  if (sel.opening !== undefined && typeof sel.opening !== "string") return fail("campo opening não é texto");
  // #12081: principal vídeo da semana (o mais visto; opcional, editável à mão).
  if (sel.video !== undefined) {
    const v = sel.video as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || typeof v.title !== "string" || typeof v.url !== "string" || typeof v.editionDate !== "string") {
      return fail("campo video precisa de title, url e editionDate (texto) — ou apague o campo");
    }
    if (v.description !== undefined && typeof v.description !== "string") return fail("campo video.description não é texto");
  }
  for (const section of ITEM_SECTIONS) {
    const items = sel[section];
    if (!Array.isArray(items)) return fail(`seção ${section} ausente (esperada uma lista)`);
    items.forEach((it: unknown, i: number) => {
      if (!it || typeof it !== "object") fail(`${section}[${i}] não é um objeto`);
      const rec = it as Record<string, unknown>;
      for (const f of ITEM_STRING_FIELDS) {
        if (typeof rec[f] !== "string") fail(`${section}[${i}].${f} ausente ou não é texto`);
      }
      if (rec.stackNote !== undefined && typeof rec.stackNote !== "string") fail(`${section}[${i}].stackNote não é texto`);
      // #14538: selo de plano gratuito (posto pelo /diaria-stack ou à mão) só com o trecho da fonte oficial.
      if (rec.planoGratuito !== undefined) {
        const selo = parsePlanoGratuitoSelo(rec.planoGratuito);
        if (selo.kind === "erro") fail(`${section}[${i}].planoGratuito: ${selo.error}`);
        if (selo.kind === "ok" && typeof rec.url === "string" && typeof rec.title === "string" && typeof rec.body === "string" && typeof rec.why === "string") {
          const problems = stackPlanoGratuitoProblems(
            selo.selo,
            {
              url: rec.url,
              title: rec.title,
              body: rec.body,
              why: rec.why,
              ...(typeof rec.titleOriginal === "string" ? { titleOriginal: rec.titleOriginal } : {}),
            },
            `${section}[${i}]`,
          );
          if (problems.length > 0) fail(problems.join("; "));
        }
      }
      if (rec.titleOriginal !== undefined && typeof rec.titleOriginal !== "string") fail(`${section}[${i}].titleOriginal não é texto`);
      if (rec.titleReviewed !== undefined && typeof rec.titleReviewed !== "boolean") fail(`${section}[${i}].titleReviewed precisa ser true ou false`);
      if (rec.titleTranslated !== undefined && typeof rec.titleTranslated !== "string") fail(`${section}[${i}].titleTranslated não é texto`);
      if (rec.manual !== undefined && typeof rec.manual !== "boolean") fail(`${section}[${i}].manual precisa ser true ou false`);
      if (rec.destaqueN !== undefined && !(Number.isInteger(rec.destaqueN) && (rec.destaqueN as number) >= 1 && (rec.destaqueN as number) <= 3)) {
        fail(`${section}[${i}].destaqueN precisa ser 1, 2 ou 3`);
      }
    });
  }
  // #12557: itens descartados pelo editor — cada um com `url` ou `title`.
  if (sel.excluded !== undefined) {
    if (!Array.isArray(sel.excluded)) return fail("campo excluded precisa ser uma lista de { url | title }");
    sel.excluded.forEach((e: unknown, i: number) => {
      const rec = e as Record<string, unknown> | null;
      if (!rec || typeof rec !== "object") return fail(`excluded[${i}] não é um objeto`);
      for (const f of ["url", "title", "note"]) {
        if (rec[f] !== undefined && typeof rec[f] !== "string") fail(`excluded[${i}].${f} não é texto`);
      }
      const hasKey = (typeof rec.url === "string" && rec.url.trim() !== "") || (typeof rec.title === "string" && rec.title.trim() !== "");
      if (!hasKey) fail(`excluded[${i}] precisa de url ou title`);
    });
  }
  const warnings = Array.isArray(sel.warnings) ? sel.warnings.filter((w): w is string => typeof w === "string") : [];
  // A seleção devolvida já vem sem os descartados (#12557): travas, aprovação e render veem o que sai.
  return { selection: applyCircleStackExclusions(parsed as CircleStackSelection), warnings };
}

/**
 * #12557: `excluded` da seleção gravada, para o `--reselect` não apagar os
 * descartados do editor. Arquivo ilegível ou sem o campo = lista vazia (o
 * `--reselect` existe justamente para refazer seleção quebrada); entrada sem
 * `url` nem `title` é ignorada.
 */
export function readStoredCircleStackExclusions(selectionPath: string, read?: (p: string, enc: "utf8") => string): CircleStackExclusion[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readUtf8WithContext(selectionPath, read));
  } catch (err) {
    console.warn(`⚠ --reselect: não consegui ler os descartados da seleção anterior (${err instanceof Error ? err.message : String(err)}).`);
    return [];
  }
  const ex = (parsed as { excluded?: unknown } | null)?.excluded;
  if (!Array.isArray(ex)) return [];
  return ex.flatMap((e): CircleStackExclusion[] => {
    if (!e || typeof e !== "object") return [];
    const rec = e as Record<string, unknown>;
    const url = typeof rec.url === "string" && rec.url.trim() ? rec.url : undefined;
    const title = typeof rec.title === "string" && rec.title.trim() ? rec.title : undefined;
    if (!url && !title) return [];
    const note = typeof rec.note === "string" ? rec.note : undefined;
    return [{ ...(url ? { url } : {}), ...(title ? { title } : {}), ...(note ? { note } : {}) }];
  });
}

export interface PublishCircleStackCycleInput {
  statePath: string;
  cycle: string;
  title: string;
  payload: StackPostPayload;
  force: boolean;
  /** Envio injetável (produção: `sendStackPost` com URL/chave já validadas). */
  send: (payload: StackPostPayload) => Promise<StackPostResult | void>;
  now?: () => Date;
}

/**
 * Publica o ciclo com idempotência em dois tempos (#10904):
 *   1. resolve o estado normalizado — "published"/"unknown" bloqueiam sem `force`;
 *   2. grava `{cycle, title, attempted_at}` ANTES do envio;
 *   3. envia; só depois do `{ok:true}` regrava com `published_at`.
 * Se o envio rejeitar (erro HTTP, timeout, processo morto no meio), o state
 * fica sem `published_at` → "unknown" → a próxima execução bloqueia sem
 * `--force`. O post pode ter saído; preferimos exigir conferência humana a
 * duplicar um post numa comunidade de terceiro.
 */
export async function publishCircleStackCycle(
  input: PublishCircleStackCycleInput,
): Promise<{ publishedAt: string; forced: boolean; postUrl: string | null; postId: number | null }> {
  const { statePath, cycle, title, payload, force, send } = input;
  const now = input.now ?? (() => new Date());
  // #10977: o lock vem ANTES da leitura do estado — dois --publish simultâneos
  // não podem ver "draft" ao mesmo tempo. O estado é lido já com o lock na mão.
  const release = acquireCircleStackPublishLock(circleStackPublishLockPath(statePath));
  try {
    const state = resolveCircleStackState(readCircleStackPublishedState(statePath), cycle);
    const blockReason = circleStackPublishBlockReason(state, cycle, statePath);
    if (blockReason && !force) throw new CircleStackPublishRefusal(blockReason);

    const attempt: CircleStackPublishedState = { cycle, title, attempted_at: now().toISOString() };
    writeFileAtomic(statePath, JSON.stringify(attempt, null, 2));
    const result = await send(payload);
    const publishedAt = now().toISOString();
    // #12556: o link do post só existe se o webhook o devolver (contrato {"ok": true, "url", "id"}; resposta antiga sem url segue aceita).
    const postUrl = result && typeof result.postUrl === "string" && result.postUrl ? result.postUrl : null;
    // #13104: identidade do post no Circle (resposta da Admin API repassada), se veio.
    const postId = result && typeof result.postId === "number" ? result.postId : null;
    const postSlug = result && typeof result.postSlug === "string" && result.postSlug ? result.postSlug : null;
    const confirmed: CircleStackPublishedState = {
      ...attempt,
      published_at: publishedAt,
      ...(postUrl ? { post_url: postUrl } : {}),
      ...(postId !== null ? { post_id: postId } : {}),
      ...(postSlug ? { post_slug: postSlug } : {}),
    };
    writeFileAtomic(statePath, JSON.stringify(confirmed, null, 2));
    return { publishedAt, forced: blockReason !== null, postUrl, postId };
  } finally {
    release();
  }
}

/** Lock do `--publish` do ciclo, ao lado do state (#10977). */
export function circleStackPublishLockPath(statePath: string): string {
  return `${statePath}.lock`;
}

/**
 * Lock exclusivo (`O_CREAT | O_EXCL`, flag `wx`) contra `--publish`
 * concorrente na mesma máquina (#10977). Devolve a função que o libera.
 *
 * Lock já existente recusa SEMPRE — sem tomada automática de lock antigo: dois
 * processos que achassem o lock velho ao mesmo tempo poderiam apagar um o do
 * outro. Um lock que sobrou de processo morto só custa apagar o arquivo à mão,
 * e o state continua protegendo contra duplicata (tentativa sem confirmação →
 * "unknown"). Limite conhecido: entre máquinas (Windows e `300` pelo
 * Google Drive) o lock só vale depois que o arquivo replica.
 */
export function acquireCircleStackPublishLock(lockPath: string): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    let age = "";
    try {
      age = `, criado há ${Math.max(0, Math.round((Date.now() - statSync(lockPath).mtimeMs) / 1000))}s`;
    } catch {
      // sumiu entre o open e o stat: outro processo acabou de liberar.
    }
    throw new CircleStackPublishRefusal(
      `Outro --publish da Stack está em andamento (lock ${lockPath}${age}). ` +
        "Se nenhum está rodando (processo morto), confira o Radar e apague o arquivo antes de tentar de novo.",
    );
  }
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  } finally {
    closeSync(fd);
  }
  return () => rmSync(lockPath, { force: true });
}

/** Marcador do `--hello` (#10977) — fora dos ciclos, em `data/weekly/_internal/`. */
export function circleStackHelloMarkerPath(dataRoot: string): string {
  return join(dataRoot, "data", "weekly", "_internal", "circle-stack-hello.json");
}

/**
 * Envia o post de teste "Olá, mundo" uma vez só (#10977). Todo `--hello`
 * publica na hora numa comunidade de terceiro, então um 2º envio sem querer
 * vira post duplicado. O marcador é gravado ANTES do envio (`attempted_at`) e
 * confirmado (`sent_at`) depois — marcador presente, confirmado ou não,
 * recusa sem `force`.
 */
export async function publishCircleStackHello(input: {
  markerPath: string;
  force: boolean;
  send: () => Promise<void>;
  now?: () => Date;
}): Promise<{ sentAt: string; forced: boolean }> {
  const now = input.now ?? (() => new Date());
  const exists = existsSync(input.markerPath);
  if (exists && !input.force) {
    let prev = "";
    try {
      prev = ` (${readFileSync(input.markerPath, "utf8").replace(/\s+/g, " ").trim().slice(0, 200)})`;
    } catch {
      // ilegível: a recusa vale do mesmo jeito.
    }
    throw new Error(
      `O --hello já foi enviado ou tentado${prev} — marcador ${input.markerPath}. ` +
        'Ele publica "Olá, mundo" na hora; use --force para enviar de novo.',
    );
  }
  mkdirSync(dirname(input.markerPath), { recursive: true });
  const attempt = { attempted_at: now().toISOString() };
  writeFileAtomic(input.markerPath, JSON.stringify(attempt, null, 2));
  await input.send();
  const sentAt = now().toISOString();
  writeFileAtomic(input.markerPath, JSON.stringify({ ...attempt, sent_at: sentAt }, null, 2));
  return { sentAt, forced: exists };
}

/**
 * Fecha as issues de aviso do ciclo (prévia pronta + estado ambíguo) depois de
 * um publish confirmado — a condição que elas sinalizavam deixou de valer.
 * Fail-soft: falha de `gh` só vira aviso no log; o post já saiu.
 */
export function closeCircleStackNotifyIssues(
  cycle: string,
  publishedAt: string,
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
): { closed: number[]; failed: string[] } {
  const closed: number[] = [];
  const failed: string[] = [];
  for (const fingerprint of [cycle, circleStackAmbiguousFingerprint(cycle)]) {
    const existing = findExistingAlarmIssue(CIRCLE_STACK_NOTIFY_CHECK, fingerprint, cwd, run);
    if (!existing || existing.state !== "OPEN") continue;
    const comment = `Ciclo ${cycle} publicado no Radar de Notícias Stack em ${publishedAt} (state confirmado pelo webhook).`;
    const res = run(["issue", "close", String(existing.issueNumber), "--comment", comment, "--reason", "completed"], cwd);
    if (res.status === 0) closed.push(existing.issueNumber);
    else failed.push(`#${existing.issueNumber}`);
  }
  return { closed, failed };
}

/** Ciclo (`26w42`) a que o fingerprint de um aviso se refere (prévia ou ambíguo). */
export function circleStackCycleFromFingerprint(fingerprint: string): string | null {
  const cycle = fingerprint.endsWith("-ambiguo") ? fingerprint.slice(0, -"-ambiguo".length) : fingerprint;
  return isValidWeeklyCycle(cycle) ? cycle.toLowerCase() : null;
}

export interface StaleCircleStackNotifyPlan {
  /** Avisos de ciclos anteriores a fechar, com o motivo. */
  close: { issueNumber: number; cycle: string; kind: "unpublished" | "published" }[];
  /** Avisos de ciclos anteriores mantidos abertos (estado ambíguo — exige conferência humana). */
  keep: { issueNumber: number; cycle: string }[];
}

/**
 * Pure (#10965): decide o destino dos avisos abertos de ciclos ANTERIORES ao
 * `currentCycle`. Sem isso, a semana que o editor pula deixa a issue
 * `bloqueio-execucao` do ciclo aberta para sempre (só o `--publish` do próprio
 * ciclo a fechava). Por estado do ciclo antigo:
 *   - "draft" (nada enviado) → fecha como "semana não publicada";
 *   - "published" (o close pós-publish falhou) → fecha como publicado;
 *   - "unknown" → MANTÉM: o post pode ter saído sem confirmação, e só o
 *     editor confere no Radar (mesmo critério do `--publish`, #573).
 * Avisos do ciclo atual ou de ciclo posterior (relógio torto, `--publish-monday`
 * de uma semana antiga) nunca entram no plano.
 */
export function planStaleCircleStackNotifyCloses(
  issues: readonly { number: number; body?: string | null }[],
  currentCycle: string,
  stateOfCycle: (cycle: string) => PublishState,
): StaleCircleStackNotifyPlan {
  const plan: StaleCircleStackNotifyPlan = { close: [], keep: [] };
  const current = currentCycle.toLowerCase();
  for (const issue of issues) {
    const fp = extractAlarmFingerprintForCheck(issue.body ?? "", CIRCLE_STACK_NOTIFY_CHECK);
    const cycle = fp === null ? null : circleStackCycleFromFingerprint(fp);
    if (cycle === null || cycle >= current) continue;
    const state = stateOfCycle(cycle);
    if (state === "draft") plan.close.push({ issueNumber: issue.number, cycle, kind: "unpublished" });
    else if (state === "published") plan.close.push({ issueNumber: issue.number, cycle, kind: "published" });
    else plan.keep.push({ issueNumber: issue.number, cycle });
  }
  return plan;
}

/**
 * Fecha os avisos de ciclos anteriores conforme `planStaleCircleStackNotifyCloses`
 * (#10965). Roda no `--notify` da task semanal. Fail-soft: falha de listagem ou
 * de fechamento só volta no resultado (a próxima segunda tenta de novo).
 */
export function closeStaleCircleStackNotifyIssues(
  currentCycle: string,
  stateOfCycle: (cycle: string) => PublishState,
  cwd: string,
  run: GhRunFn = defaultAlarmGhRun,
): { closed: number[]; failed: number[]; kept: number[]; listed: boolean } {
  const res = run(
    ["issue", "list", "--label", ALARM_LABEL, "--state", "open", "--json", "number,body", "--limit", "200"],
    cwd,
  );
  if (res.status !== 0) return { closed: [], failed: [], kept: [], listed: false };
  let issues: { number: number; body?: string | null }[];
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (!Array.isArray(parsed)) return { closed: [], failed: [], kept: [], listed: false };
    issues = parsed as { number: number; body?: string | null }[];
  } catch {
    return { closed: [], failed: [], kept: [], listed: false };
  }
  const plan = planStaleCircleStackNotifyCloses(issues, currentCycle, stateOfCycle);
  const closed: number[] = [];
  const failed: number[] = [];
  for (const item of plan.close) {
    const args =
      item.kind === "unpublished"
        ? [
            "issue", "close", String(item.issueNumber),
            "--comment", `Semana não publicada: o ciclo ${item.cycle} não foi enviado ao Radar de Notícias Stack e a prévia do ciclo ${currentCycle} já substituiu esta (fechada automaticamente, #10965).`,
            "--reason", "not planned",
          ]
        : [
            "issue", "close", String(item.issueNumber),
            "--comment", `Ciclo ${item.cycle} consta como publicado no state local — fechada automaticamente pela task do ciclo ${currentCycle} (#10965).`,
            "--reason", "completed",
          ];
    (run(args, cwd).status === 0 ? closed : failed).push(item.issueNumber);
  }
  return { closed, failed, kept: plan.keep.map((k) => k.issueNumber), listed: true };
}

/**
 * Estado de publicação de um ciclo pelo state local. Diretório do ciclo
 * ausente vira "unknown" (nunca "draft"): todo ciclo que gerou aviso criou o
 * diretório, então a ausência indica `data/` não sincronizado nesta máquina —
 * fechar como "não publicada" seria afirmar algo que não se sabe.
 */
export function circleStackCycleStateFromDisk(dataRoot: string, cycle: string): PublishState {
  const cycleDir = join(dataRoot, weeklyLinkedinRelDir(cycle));
  if (!existsSync(cycleDir)) return "unknown";
  return resolveCircleStackState(readCircleStackPublishedState(join(cycleDir, "_internal", "circle-stack-published.json")), cycle);
}

export interface SkillDefaultMonday {
  publishMonday: string;
  cycle: string;
  /** Ciclo da regra base (segunda de hoje ou a anterior) e o estado dele. */
  baseMonday: string;
  baseCycle: string;
  baseState: PublishState;
  /** true = a skill passou para a segunda seguinte (sexta a domingo, #11868). */
  advanced: boolean;
  /**
   * true = a execução agendada de `publishMonday` (06:00) já rodou (#11877):
   * na própria segunda a partir das 06:00 e de terça a quinta. A aprovação do
   * Passo 6 seria recusada; o ciclo só sai na hora, com `--publish`.
   */
  scheduledRunPast: boolean;
  banner: string;
}

/**
 * Pure (#11784, #11868): data padrão do `/diaria-stack` sem `AAMMDD`. De
 * segunda a quinta usa a regra do publicador (segunda de hoje ou a anterior).
 * De sexta a domingo assume SEMPRE a segunda seguinte, qualquer que seja o
 * estado do ciclo base: a task de segunda 06:00 só envia o ciclo da própria
 * segunda, então aprovar o ciclo base (já vencido) no fim de semana gravaria
 * uma aprovação que nada consome (#11868 — o editor acha que aprovou e o
 * post não sai). Caso de origem do #11784: domingo 01/11/2026 sem data caiu
 * em 261026, publicado desde 26/10. Envio atrasado do ciclo base continua
 * possível passando `AAMMDD` explícito. Na segunda a partir das 06:00 e de
 * terça a quinta, `scheduledRunPast` marca que a task deste ciclo já rodou
 * (#11877): o banner diz que só o `--publish` envia. O publicador sem `--publish-monday`
 * NÃO usa isto: o catch-up do timer (Persistent=true) precisa da regra antiga.
 */
export function resolveSkillDefaultMonday(now: Date, stateOf: (cycle: string) => PublishState): SkillDefaultMonday {
  const baseMonday = currentOrPreviousMondayAAMMDD(now);
  const base = resolveWeeklyLinkedinCycle(baseMonday);
  if (!base) throw new Error(`segunda base inválida: ${baseMonday}`);
  const baseState = stateOf(base.cycle);
  const dayNum = (now.getDay() + 6) % 7; // segunda=0 .. domingo=6
  const nextWeekNearlyClosed = dayNum >= 4;
  if (nextWeekNearlyClosed) {
    const d = parseAAMMDD(baseMonday) as Date;
    const nextMonday = formatAAMMDD(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7));
    const next = resolveWeeklyLinkedinCycle(nextMonday);
    if (!next) throw new Error(`segunda seguinte inválida: ${nextMonday}`);
    const why =
      baseState === "published"
        ? `o ciclo ${base.cycle} de ${baseMonday} já está publicado na Stack`
        : `o ciclo ${base.cycle} de ${baseMonday} está ${baseState === "unknown" ? "com state ambíguo" : "não publicado"} e a task de segunda só envia o ciclo da própria segunda; envio atrasado dele só com AAMMDD explícito`;
    return {
      publishMonday: nextMonday,
      cycle: next.cycle,
      baseMonday,
      baseCycle: base.cycle,
      baseState,
      advanced: true,
      scheduledRunPast: false,
      banner: `Data não informada — assumindo ${nextMonday} (segunda de publicação; ${why}). Passe AAMMDD explicitamente para outra semana.`,
    };
  }
  // #11877: na segunda a partir das 06:00 (e de terça a quinta) a execução
  // agendada deste ciclo já rodou e não roda de novo.
  const scheduledRunPast = isCircleStackScheduledRunPast(now, baseMonday);
  const note =
    baseState === "published"
      ? ` O ciclo ${base.cycle} já está publicado na Stack, e a semana seguinte ainda não fechou.`
      : scheduledRunPast
        ? ` O envio agendado de ${baseMonday} às ${String(CIRCLE_STACK_PUBLISH_HOUR).padStart(2, "0")}:00 já rodou e não roda de novo: aprovar este ciclo não serve, ele só sai na hora com --publish.`
        : "";
  return {
    publishMonday: baseMonday,
    cycle: base.cycle,
    baseMonday,
    baseCycle: base.cycle,
    baseState,
    advanced: false,
    scheduledRunPast,
    banner: `Data não informada — assumindo ${baseMonday} (segunda de publicação).${note} Passe AAMMDD explicitamente para outra semana.`,
  };
}

function readTextArg(argv: string[], key: string): string | undefined {
  const p = getStringArg(argv, key, { example: "caminho/arquivo.txt" });
  return p ? readFileSync(resolve(p), "utf8") : undefined;
}

export interface RunCircleStackDeps {
  /** Raiz do repo: `.claude/agents/`, cwd do `gh`/`claude`, e data-root default. */
  rootDir: string;
  platformConfig: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  /** Chamada da tradução (#11005); default `callClaudeCli`. */
  translateCall?: TranslateStackTitlesOptions["call"];
  /** Envio ao webhook; default `sendStackPost`. */
  send?: (webhookUrl: string, key: string, payload: StackPostPayload) => Promise<StackPostResult | void>;
  /** `gh` injetável (fechamento de avisos); default `defaultAlarmGhRun`. */
  ghRun?: GhRunFn;
  /**
   * #12081: vídeo mais visto entre as edições da semana; default
   * `resolveTopEditionVideo` (YouTube Data API, fail-soft → `null`).
   */
  topVideo?: (contentWindow: readonly string[], dataRoot: string) => Promise<TopEditionVideo | null>;
}

/** #12081: campo `video` da seleção a partir do mais visto da semana. */
export function circleStackVideoField(top: TopEditionVideo | null, fallbackTitleByDate: ReadonlyMap<string, string>): CircleStackVideo | null {
  if (!top) return null;
  const title = (top.title ?? "").trim() || (fallbackTitleByDate.get(top.aammdd) ?? "").trim();
  if (!title) return null;
  return { title, url: top.videoUrl, editionDate: top.aammdd, views: top.views };
}

function readStoredJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** #13820 review: identidade do vídeo da seleção (edição + URL), `null` sem vídeo. */
function videoIdentity(video: unknown): string | null {
  if (!video || typeof video !== "object") return null;
  const v = video as { editionDate?: unknown; url?: unknown };
  return `${String(v.editionDate ?? "")}|${String(v.url ?? "")}`;
}

/**
 * #13820 review: remove `videoDescription` do texto do ciclo (`circle-stack-copy.json`)
 * depois que o vídeo da semana mudou — a descrição era sobre o vídeo anterior e um
 * `circle-stack-copy.ts --apply` manual a reinjetaria (a validação só confere números).
 * Sem o campo, `--check`/`--apply` acusam a ausência até o stack-writer reescrever.
 * `true` se removeu. Arquivo ausente/ilegível ou sem o campo: nada muda.
 */
export function dropStaleStackCopyVideoDescription(copyPath: string): boolean {
  const copy = readStoredJson(copyPath);
  if (!copy || !("videoDescription" in copy)) return false;
  const { videoDescription: _stale, ...rest } = copy;
  writeFileAtomic(copyPath, JSON.stringify(rest, null, 2));
  console.warn(`⚠ Vídeo da semana mudou: videoDescription removida de ${copyPath} (era sobre o vídeo anterior) — re-dispare o stack-writer.`);
  return true;
}

/**
 * #13820: vídeo da semana escolhido pelo editor. Precedência: `--video-edition`/
 * `--video-url` > `videoOverride` da seleção gravada (sobrevive a `--reselect`) >
 * `null` (vale o mais visto). `--video-auto` descarta o gravado. Flag inválida lança.
 */
export function chosenStackVideo(
  argv: string[],
  selectionPath: string,
  dataRoot: string,
  d1Titles: ReadonlyMap<string, string>,
): { video: CircleStackVideo; marker: WeeklyVideoOverrideMarker; invalidated: string[] } | null {
  if (hasFlag(argv, "video-auto")) return null;
  const stored = readStoredJson(selectionPath);
  const videoEdition = (getStringArg(argv, "video-edition") ?? "").trim();
  const videoUrl = (getStringArg(argv, "video-url") ?? "").trim();
  const marker = readVideoOverrideMarker(stored);
  if (!videoEdition && !videoUrl && !marker) return null;
  const resolved = resolveVideoOverride({
    editionsRoot: join(dataRoot, "data", "editions"),
    videoEdition: videoEdition || (videoUrl ? "" : marker!.editionDate),
    videoUrl,
    fallbackTitle: (d) => d1Titles.get(d) ?? "",
  });
  if (!resolved.ok) throw new Error(`--video-edition/--video-url (#13820): ${resolved.error}`);
  const { selection, invalidated } = applyVideoOverride(stored ?? {}, resolved);
  return { video: selection.video as CircleStackVideo, marker: selection.videoOverride, invalidated };
}

/** #13820: aplica a flag de vídeo na seleção JÁ gravada (regrava o arquivo). `null` se não há flag. */
function applyStackVideoArgs(
  argv: string[],
  selectionPath: string,
  dataRoot: string,
  weeklyEditions: ReadonlyArray<{ editionDate: string; destaques: string[] }>,
): { warnings: string[] } | null {
  // `hasFlag` só enxerga flag sem valor: `--video-edition X`/`--video-url X` vêm por `getStringArg`.
  const has = Boolean(getStringArg(argv, "video-edition")) || Boolean(getStringArg(argv, "video-url")) || hasFlag(argv, "video-auto");
  if (!has) return null;
  const stored = readStoredJson(selectionPath);
  if (!stored) return null;
  if (hasFlag(argv, "video-auto")) {
    const { video: _v, videoOverride: _o, ...rest } = stored;
    writeFileAtomic(selectionPath, JSON.stringify(rest, null, 2));
    return { warnings: ["Vídeo da semana volta ao automático (--video-auto): rode com --reselect para medir o mais visto."] };
  }
  const chosen = chosenStackVideo(argv, selectionPath, dataRoot, new Map(weeklyEditions.map((e) => [e.editionDate, e.destaques[0] ?? ""])));
  if (!chosen) return null;
  const { selection } = applyVideoOverride(stored, { video: chosen.video, marker: chosen.marker });
  writeFileAtomic(selectionPath, JSON.stringify(selection, null, 2));
  console.log(`Vídeo da semana trocado: ${chosen.video.title} (edição ${chosen.video.editionDate})`);
  return {
    warnings: chosen.invalidated.length
      ? [`Vídeo da semana trocado: reescreva ${chosen.invalidated.join(" e ")} — era sobre o vídeo anterior.`]
      : [],
  };
}

/** CLI inteira com dependências injetáveis (#11005: teste de integração do caminho de `main()`). */
export async function runCircleStack(argv: string[], deps: RunCircleStackDeps): Promise<void> {
  const ROOT = deps.rootDir;
  const sendPost = deps.send ?? sendStackPost;
  const ghRun = deps.ghRun ?? defaultAlarmGhRun;
  const translateOpts: TranslateStackTitlesOptions = { rootDir: ROOT, call: deps.translateCall };
  const cfg = resolveCircleStackConfig(deps.platformConfig);
  const key = deps.env[STACK_WEBHOOK_KEY_ENV] ?? "";
  const webhookUrl = deps.env[STACK_WEBHOOK_URL_ENV] ?? "";

  if (hasFlag(argv, "hello")) {
    if (!cfg.enabled) throw new Error("circle_stack.enabled = false — publicação desligada no config");
    assertStackWebhookConfig(webhookUrl, key);
    const helloPayload = buildStackPostPayload(HELLO_POST.titulo, HELLO_POST.corpo);
    await publishCircleStackHello({
      markerPath: circleStackHelloMarkerPath(resolve(getStringArg(argv, "data-root") ?? ROOT)),
      force: hasFlag(argv, "force"),
      send: async () => {
        await sendPost(webhookUrl, key, helloPayload);
      },
    });
    console.log(`Post de teste publicado no Radar de Notícias Stack: "${HELLO_POST.titulo}"`);
    return;
  }

  if (hasFlag(argv, "resolve-skill-default-monday")) {
    // #11784: só lê o state local e imprime JSON; nada é gravado nem enviado.
    const dataRootRead = resolve(getStringArg(argv, "data-root") ?? ROOT);
    const r = resolveSkillDefaultMonday(new Date(), (c) => circleStackCycleStateFromDisk(dataRootRead, c));
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  let publishMonday = getStringArg(argv, "publish-monday", { example: "261026" });
  if (!publishMonday && hasFlag(argv, "next-monday")) {
    // #11778: a prévia roda no sábado, antes do envio agendado de segunda 06:00,
    // então mira a PRÓXIMA segunda (a própria data, se hoje já for segunda —
    // catch-up do Persistent=true que caia na segunda cedo).
    publishMonday = nextMondayAAMMDD(new Date());
    console.log(`--next-monday: assumindo ${publishMonday} (próxima segunda de publicação).`);
  } else if (!publishMonday) {
    // Default manual (#10904): a segunda de hoje ou a anterior — um catch-up
    // numa terça não pode cair na segunda seguinte (semana de conteúdo ainda
    // incompleta).
    publishMonday = currentOrPreviousMondayAAMMDD(new Date());
    console.log(`--publish-monday não informado — assumindo ${publishMonday} (segunda de hoje ou a anterior).`);
  }
  const resolution = resolveWeeklyLinkedinCycle(publishMonday);
  if (!resolution) throw new Error(`--publish-monday inválido: ${publishMonday}`);
  const cycle = resolution.cycle;
  const dataRoot = resolve(getStringArg(argv, "data-root") ?? ROOT);
  const cycleDir = join(dataRoot, weeklyLinkedinRelDir(cycle));
  mkdirSync(join(cycleDir, "_internal"), { recursive: true });

  const selectionPath = join(cycleDir, "_internal", "circle-stack-selection.json");
  // #13820 review: na seleção já gravada, --video-auto só apaga o vídeo (o mais visto
  // é medido no --reselect); com --publish o post sairia sem a seção do vídeo.
  if (hasFlag(argv, "video-auto") && hasFlag(argv, "publish") && !hasFlag(argv, "reselect") && existsSync(selectionPath)) {
    throw new Error(
      "--video-auto com --publish exige --reselect (#13820): sem ele o vídeo da semana é apagado e não medido, e o post sairia sem a seção do vídeo.",
    );
  }
  // #14851: a troca mexe na seleção GRAVADA e o editor confere a prévia antes do envio.
  const swapOut = (getStringArg(argv, "swap") ?? "").trim();
  const swapIn = (getStringArg(argv, "with") ?? "").trim();
  if (swapOut || swapIn) {
    if (!swapOut || !swapIn) throw new Error("--swap e --with andam juntos (URL que sai, URL que entra) (#14851).");
    if (hasFlag(argv, "publish")) throw new Error("--swap não roda junto com --publish (#14851): troque, confira a prévia e publique depois.");
    if (hasFlag(argv, "reselect")) throw new Error("--swap não roda junto com --reselect (#14851): o --reselect refaz a seleção e apagaria a troca.");
    if (!existsSync(selectionPath)) throw new Error(`--swap (#14851): seleção ${selectionPath} ainda não existe — rode o dry-run primeiro.`);
  }
  // #15396: --add/--remove mexem na seleção GRAVADA, como o --swap, um por vez.
  const addUrl = (getStringArg(argv, "add") ?? "").trim();
  const removeUrl = (getStringArg(argv, "remove") ?? "").trim();
  const sectionArg = (getStringArg(argv, "section") ?? "").trim();
  if (addUrl || removeUrl || sectionArg) {
    if ([addUrl, removeUrl, swapOut || swapIn].filter(Boolean).length > 1) {
      throw new Error("--add, --remove e --swap são excludentes (#15396): uma mudança por vez, conferindo a prévia entre elas.");
    }
    if (addUrl && !sectionArg) throw new Error("--add exige --section lancamentos|radar|useMelhor (#15396).");
    if (!addUrl && sectionArg) throw new Error("--section só vale junto com --add (#15396).");
    if (hasFlag(argv, "publish")) throw new Error("--add/--remove não rodam junto com --publish (#15396): mude, confira a prévia e publique depois.");
    if (hasFlag(argv, "reselect")) throw new Error("--add/--remove não rodam junto com --reselect (#15396): o --reselect refaz a seleção e apagaria a mudança.");
    if (!existsSync(selectionPath)) throw new Error(`--add/--remove (#15396): seleção ${selectionPath} ainda não existe — rode o dry-run primeiro.`);
  }
  const previousStackVideo = videoIdentity(readStoredJson(selectionPath)?.video);
  let selection: CircleStackSelection;
  let warnings: string[];
  // Títulos sem sinal de português em seleção montada NESTA execução (#11005).
  let pendingReviewThisRun = 0;
  if (existsSync(selectionPath) && !hasFlag(argv, "reselect")) {
    ({ selection, warnings } = parseStoredCircleStackSelection(readUtf8WithContext(selectionPath), selectionPath, cycle));
    console.log(`Reusando seleção existente: ${selectionPath} (--reselect refaz)`);
    // #13820: --video-edition/--video-url troca o vídeo da semana na seleção já gravada.
    const swapped = applyStackVideoArgs(argv, selectionPath, dataRoot, selection.weeklyEditions);
    if (swapped) {
      ({ selection, warnings } = parseStoredCircleStackSelection(readUtf8WithContext(selectionPath), selectionPath, cycle));
      warnings = [...warnings, ...swapped.warnings];
    }
    // #14851: --swap URL_SAI --with URL_ENTRA troca um item da seleção já gravada.
    const itemSwap = applyCircleStackSwapArgs(argv, selectionPath, dataRoot, selection.contentWindow, cfg.interests);
    if (itemSwap) {
      ({ selection, warnings } = parseStoredCircleStackSelection(readUtf8WithContext(selectionPath), selectionPath, cycle));
      warnings = [...warnings, ...itemSwap.warnings];
    }
    // #15396: --add URL --section S acrescenta; --remove URL tira (e limpa a nota órfã).
    const itemAddRemove = applyCircleStackAddRemoveArgs(argv, selectionPath, dataRoot, selection.contentWindow, cfg.interests);
    if (itemAddRemove) {
      ({ selection, warnings } = parseStoredCircleStackSelection(readUtf8WithContext(selectionPath), selectionPath, cycle));
      warnings = [...warnings, ...itemAddRemove.warnings];
    }
    // #11005: --translate-titles traduz numa seleção já gravada (só o que segue sem
    // sinal de português; título reescrito à mão fica) e regrava o arquivo.
    if (hasFlag(argv, "translate-titles") && hasFlag(argv, "publish")) {
      console.warn("⚠ --translate-titles ignorado junto com --publish: a tradução precisa da revisão do editor antes do envio — rode sem --publish primeiro.");
    } else if (hasFlag(argv, "translate-titles")) {
      const stored = JSON.parse(readUtf8WithContext(selectionPath)) as CircleStackSelection & { warnings?: string[] };
      const tr = translateCircleStackTitles(stored, translateOpts);
      const merged = [...warnings, ...tr.warnings.filter((w) => !warnings.includes(w))];
      writeFileAtomic(selectionPath, JSON.stringify({ ...tr.selection, warnings: merged }, null, 2));
      selection = applyCircleStackExclusions(tr.selection);
      warnings = merged;
      console.log(`Títulos traduzidos: ${tr.translated}${tr.failed ? " (tradução falhou — ver avisos)" : ""}`);
    }
  } else {
    let built: ReturnType<typeof buildCircleStackSelection> = buildCircleStackSelection(dataRoot, publishMonday, cfg.interests);
    // #12557: --reselect refaz a seleção, mas os descartados pelo editor sobrevivem (e o log avisa).
    const carried = existsSync(selectionPath) ? readStoredCircleStackExclusions(selectionPath) : [];
    if (carried.length > 0) {
      built = { ...built, excluded: carried };
      console.warn(
        `⚠ --reselect manteve ${carried.length} item(ns) descartado(s) da seleção anterior (campo excluded): ` +
          `${carried.map((e) => e.title ?? e.url).join("; ")} — apague o campo na seleção para trazê-los de volta.`,
      );
    }
    // #12081: principal vídeo da semana (o mais visto), medido agora (o editor revisa na prévia).
    const topVideoFn =
      deps.topVideo ??
      ((days: readonly string[], root: string) =>
        resolveTopEditionVideo({
          aammdds: days,
          dirFor: (d) => resolveEditionDir(join(root, "data", "editions"), d),
          env: deps.env,
        }));
    // #13820: vídeo escolhido à mão (flag ou marcador da seleção anterior) vence o mais visto.
    const d1Titles = new Map(built.weeklyEditions.map((e) => [e.editionDate, e.destaques[0] ?? ""]));
    const chosen = chosenStackVideo(argv, selectionPath, dataRoot, d1Titles);
    const videoField =
      chosen?.video ??
      circleStackVideoField(await topVideoFn(built.contentWindow, dataRoot), d1Titles);
    if (chosen) built = { ...built, videoOverride: chosen.marker } as typeof built;
    if (videoField) {
      built = { ...built, video: videoField };
      // #13050: o número de views não é exibido (decisão do editor); segue só como critério de escolha.
      console.log(`Vídeo da semana: ${videoField.title} (edição ${videoField.editionDate})`);
    }
    // Títulos sem sinal de português montados agora ainda não passaram pela revisão
    // do editor — traduzidos ou não (tradução falha, --no-translate).
    pendingReviewThisRun = stackTitleTranslationCandidates(built).length;
    // #11005 (decisão do editor, 261025b): o agente traduz os títulos e grava na
    // seleção; o editor revisa (os traduzidos entram nos avisos). --no-translate pula.
    if (!hasFlag(argv, "no-translate")) {
      const tr = translateCircleStackTitles(built, translateOpts);
      built = { ...tr.selection, warnings: [...tr.selection.warnings, ...tr.warnings] };
      console.log(`Títulos traduzidos: ${tr.translated}${tr.failed ? " (tradução falhou — ver avisos)" : ""}`);
    }
    writeFileAtomic(selectionPath, JSON.stringify(built, null, 2));
    if (built.editionsWithoutEdition.length > 0) {
      console.log(`Dia(s) sem edição (sem diretório em data/editions — feriado ou sem publicação): ${built.editionsWithoutEdition.join(", ")}`);
    }
    selection = applyCircleStackExclusions(built);
    warnings = built.warnings;
  }
  // #13820 review: vídeo trocado (override, --video-auto ou outro mais visto) invalida a
  // descrição escrita para o anterior no texto do ciclo; um --apply manual a reinjetaria.
  if (previousStackVideo !== videoIdentity(selection.video)) {
    const copyPath = join(cycleDir, "_internal", "circle-stack-copy.json");
    dropStaleStackCopyVideoDescription(copyPath);
  }
  // #12553: os avisos gravados envelhecem (título reescrito à mão, feriado); recalcula sobre a seleção atual.
  const editionsRootForWarnings = join(dataRoot, "data", "editions");
  // Sem `data/editions` nesta máquina não dá para conferir: o aviso de edição faltando fica como gravado.
  warnings = refreshCircleStackWarnings(
    selection,
    warnings,
    existsSync(editionsRootForWarnings) ? { editionDirExists: (d) => existsSync(resolveEditionDir(editionsRootForWarnings, d)) } : {},
  );
  // #11004/#11005: checagem sobre a seleção que vai SAIR (inclusive editada à
  // mão e reaproveitada). Dry-run avisa; --publish recusa antes de qualquer envio.
  const violations = circleStackSelectionViolations(selection);
  // #11161: título sem sinal de português e sem `titleReviewed` — vale também
  // para a seleção já gravada (tradução que falhou, --no-translate), que o
  // `looksEnglishTitle` acima não pega quando não há palavra funcional do inglês.
  const unreviewedTitles = circleStackUnreviewedTitles(selection);
  warnings = [...warnings, ...[...violations, ...unreviewedTitles].filter((v) => !warnings.includes(v))];
  for (const w of warnings) console.warn(`⚠ ${w}`);

  const openingOverride = readTextArg(argv, "opening-file");
  const closingOverride = readTextArg(argv, "closing-file");
  const rendered = renderCircleStackPost(selection, {
    opening: openingOverride,
    closing: closingOverride,
    subscribeUrl: cfg.subscribeUrl ?? undefined,
  });

  // #13051: guard sobre o texto que vai SAIR — o erro intencional de qualquer
  // edição da janela (seleção gravada antes do scrub, título reescrito à mão,
  // título do vídeo). Dry-run avisa (prévia e aviso ao editor); --publish
  // recusa, como as demais violações. `titleOriginal`/`excluded` não entram:
  // não são renderizados.
  // #13105: escopado — o erro de cada edição só conta no item DAQUELA edição
  // (e no texto sem origem: abertura, fecho); número/palavra curta só avisa.
  const editionsRootForGuard = join(dataRoot, "data", "editions");
  if (existsSync(editionsRootForGuard)) {
    const { blocking, advisory } = findScopedIntentionalErrorLeaks(
      segmentTextByEdition(`${rendered.title}\n${rendered.markdown}`, circleStackSelectionAttributedTexts(selection)),
      loadWindowIntentionalErrors(editionsRootForGuard, resolution.contentWindow),
    );
    const where = `Post da Stack ${cycle} (seleção ${selectionPath})`;
    if (blocking.length > 0) {
      const leakMsg = formatIntentionalErrorLeaks(blocking, where);
      violations.push(leakMsg);
      warnings = [...warnings, leakMsg];
      console.warn(`⚠ ${leakMsg}`);
    }
    if (advisory.length > 0) {
      const adviceMsg = formatIntentionalErrorAdvisory(advisory, where);
      warnings = [...warnings, adviceMsg];
      console.warn(`⚠ ${adviceMsg}`);
    }
  }

  const payload = buildStackPostPayload(rendered.title, rendered.markdown);
  // #11237: a prévia mostra título e corpo como o n8n da Stack vai tratá-los
  // (sem escape; o trecho entre `<` e `>` some), com aviso quando algo some.
  const previewTitle = circleStackPreviewTitle(payload);
  const stripWarnings = circleStackN8nStripWarnings(payload);
  for (const w of stripWarnings) console.warn(`⚠ ${w}`);
  warnings = [...warnings, ...stripWarnings.filter((w) => !warnings.includes(w))];
  const mdPath = join(cycleDir, `circle-stack-${cycle}.md`);
  writeFileAtomic(mdPath, `# ${previewTitle}

${circleStackPreviewBody(payload)}
`);
  const statePath = join(cycleDir, "_internal", "circle-stack-published.json");
  const publishedRecord = readCircleStackPublishedState(statePath);
  const publishState = resolveCircleStackState(publishedRecord, cycle);

  if (!hasFlag(argv, "publish")) {
    writeFileAtomic(join(cycleDir, "_internal", "circle-stack-payload.json"), JSON.stringify(payload, null, 2));
    // #12555: a prévia HTML que o /diaria-stack publica como Artifact sai daqui, da mesma seleção.
    const htmlPath = join(cycleDir, "_internal", "circle-stack-preview.html");
    writeFileAtomic(
      htmlPath,
      renderCircleStackPreviewHtml({
        selection,
        excluded: selection.excluded,
        previewTitle,
        publishMonday,
        publishState,
        warnings,
        openingOverride,
        closing: closingOverride,
        postUrl: publishState === "published" && typeof publishedRecord?.post_url === "string" ? publishedRecord.post_url : null,
        mdPath: `${weeklyLinkedinRelDir(cycle)}/circle-stack-${cycle}.md`,
      }),
    );
    console.log(`[dry-run] ${previewTitle}`);
    console.log(`[dry-run] Estado do ciclo ${cycle} na Stack: ${publishState}`);
    console.log(`[dry-run] Seleção: ${selectionPath}`);
    console.log(`[dry-run] Prévia: ${mdPath}`);
    console.log(`[dry-run] Prévia HTML (Artifact do /diaria-stack): ${htmlPath}`);
    console.log("[dry-run] Passe --publish para enviar (o post sai PUBLICADO na hora).");
    // --notify (task semanal de segunda): avisa o editor conforme o estado do ciclo.
    if (hasFlag(argv, "notify")) {
      // #10965: avisos de semanas anteriores não publicadas se auto-resolvem aqui
      // (antes ficavam abertos para sempre). Fail-soft — nunca impede o aviso do ciclo atual.
      const stale = closeStaleCircleStackNotifyIssues(cycle, (c) => circleStackCycleStateFromDisk(dataRoot, c), ROOT, ghRun);
      if (!stale.listed) console.warn("⚠ Não consegui listar os avisos de ciclos anteriores — limpeza adiada para a próxima execução.");
      if (stale.closed.length > 0) console.log(`[dry-run] Aviso(s) de ciclos anteriores fechado(s): ${stale.closed.map((n) => `#${n}`).join(", ")}`);
      if (stale.failed.length > 0) console.warn(`⚠ Não consegui fechar o(s) aviso(s) de ciclos anteriores ${stale.failed.map((n) => `#${n}`).join(", ")}.`);
      if (stale.kept.length > 0) console.log(`[dry-run] Aviso(s) de ciclos anteriores mantido(s) — estado ambíguo, conferir no Radar: ${stale.kept.map((n) => `#${n}`).join(", ")}`);
      const decision = decideCircleStackNotify(publishState, cfg.enabled);
      if (decision === "skip-disabled") {
        console.log("[dry-run] Aviso ao editor pulado: circle_stack.enabled = false no config.");
      } else if (decision === "skip-published") {
        console.log(`[dry-run] Aviso ao editor pulado: ciclo ${cycle} já publicado.`);
      } else {
        const relDir = weeklyLinkedinRelDir(cycle);
        const finding =
          decision === "ready"
            ? buildCircleStackReadyFinding(cycle, previewTitle, `${relDir}/circle-stack-${cycle}.md`, publishMonday, warnings)
            : buildCircleStackAmbiguousFinding(cycle, previewTitle, `${relDir}/_internal/circle-stack-published.json`, publishMonday, warnings);
        const res = await notifyEditor(finding, { cwd: ROOT });
        if (res.issue?.action === "failed") throw new Error(`Aviso ao editor falhou: ${res.issue.error ?? "erro desconhecido"}`);
        if (res.emailError) console.warn(`⚠ Issue de aviso ok, mas o e-mail ao editor falhou: ${res.emailError}`);
        console.log(`[dry-run] Editor avisado (${decision})${res.issue?.url ? `: ${res.issue.url}` : ""}`);
      }
    }
    return;
  }

  if (hasFlag(argv, "notify")) console.log("--notify ignorado junto com --publish.");
  if (!cfg.enabled) throw new CircleStackPublishRefusal("circle_stack.enabled = false — publicação desligada no config");
  if (violations.length > 0) {
    throw new CircleStackPublishRefusal(
      `Seleção ${selectionPath} fora das regras do canal — corrija e rode de novo:\n` +
        violations.map((v) => `  - ${v}`).join("\n"),
    );
  }
  const reviewBlock = circleStackFreshTranslationBlockReason(pendingReviewThisRun, selectionPath);
  if (reviewBlock) throw new CircleStackPublishRefusal(reviewBlock);
  if (unreviewedTitles.length > 0) {
    throw new CircleStackPublishRefusal(
      `Seleção ${selectionPath} com título(s) sem sinal de português ainda não revisado(s) — corrija e rode de novo:\n` +
        unreviewedTitles.map((v) => `  - ${v}`).join("\n"),
    );
  }
  // Config validada ANTES de gravar a tentativa: erro de config nunca chegou à
  // rede e não pode deixar o ciclo em "unknown".
  assertStackWebhookConfig(webhookUrl, key);

  const { publishedAt, postUrl, postId } = await publishCircleStackCycle({
    statePath,
    cycle,
    title: rendered.title,
    payload,
    force: hasFlag(argv, "force"),
    send: (p) => sendPost(webhookUrl, key, p),
  });
  console.log(`Publicado no Radar de Notícias Stack: ${rendered.title}`);
  console.log(circleStackPostLinkLine(postUrl, rendered.title, postId));

  const closeRes = closeCircleStackNotifyIssues(cycle, publishedAt, ROOT, ghRun);
  if (closeRes.closed.length > 0) console.log(`Issue(s) de aviso do ciclo fechada(s): ${closeRes.closed.map((n) => `#${n}`).join(", ")}`);
  if (closeRes.failed.length > 0) console.warn(`⚠ Não consegui fechar a(s) issue(s) de aviso ${closeRes.failed.join(", ")} — fechar à mão.`);
}

/**
 * Flags aceitas (#12528); o resto sai 1 antes de qualquer I/O, `--help` sai 0.
 * Validado só no `main()`: `publish-circle-stack-scheduled.ts` chama
 * `runCircleStack` com um argv montado em código, não digitado.
 */
export const CLI_SPEC: CliSpec = {
  script: "scripts/publish-circle-stack.ts",
  booleans: ["publish", "notify", "next-monday", "hello", "force", "reselect", "translate-titles", "no-translate", "resolve-skill-default-monday", "video-auto"],
  values: ["publish-monday", "data-root", "opening-file", "closing-file", "video-edition", "video-url", "swap", "with", "add", "section", "remove"],
  usage: [
    "uso: npx tsx scripts/publish-circle-stack.ts [--publish-monday AAMMDD | --next-monday] [--publish] [--notify]",
    "  [--reselect] [--translate-titles | --no-translate] [--opening-file <path>] [--closing-file <path>]",
    "  [--swap URL_SAI --with URL_ENTRA]   (troca um item da seleção gravada; seção inferida do que sai, #14851)",
    "  [--add URL --section lancamentos|radar|useMelhor]   (acrescenta um item da semana, até o teto da seção, #15396)",
    "  [--remove URL]   (tira o item, grava em excluded e limpa a nota de circle-stack-copy.json, #15396)",
    "  [--video-edition AAMMDD | --video-url URL | --video-auto] [--force] [--data-root <dir>] [--hello] [--resolve-skill-default-monday] [--help | -h]",
    "",
    "Sem --publish só monta a seleção e a prévia (nada é enviado à Stack). --hello envia o post de teste.",
    "Flag desconhecida, argumento solto ou flag sem o valor esperado sai 1 sem rodar nada (#12528).",
  ].join("\n"),
};

async function main(): Promise<void> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv(ROOT);
  await runCircleStack(process.argv.slice(2), {
    rootDir: ROOT,
    platformConfig: JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")),
    env: process.env,
  });
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
