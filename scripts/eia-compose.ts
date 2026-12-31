// Migrado de eai-compose.ts em PR #428 (rename EAI→EIA).
/**
 * eia-compose.ts (#110 fix 2)
 *
 * Substitui o agent `eia-composer` por script TS determinístico.
 * Mata silent failure: orchestrator chama via Bash (não Agent), sem
 * dependência de Task tool aninhado.
 *
 * Trade-off vs agent LLM: credit line e SD prompt são template-based
 * (não natural-language poetry). Editor pode polir 01-eia.md no gate
 * se quiser.
 *
 * Pipeline:
 *   1. Fetch Wikimedia POTD com eligibility loop (orientação + dedup, max 7 tentativas)
 *   2. Download + crop-resize 800×450
 *   3. Log em data/eia-used.json
 *   4. Gerar SD prompt (positive = description, negative = boilerplate)
 *   5. Chamar backend de imagem (gemini/cloudflare/comfyui via platform.config.json)
 *   6. Escrever 01-eia.md (template) + _internal/01-eia-meta.json
 *
 * Uso:
 *   npx tsx scripts/eia-compose.ts --edition AAMMDD [--out-dir <path>] [--force] \
 *     [--selection criterion|fallback_last|manual] [--pct-correct <number|null>] \
 *     [--sd-prompt-text "<texto>"]
 *
 * `--sd-prompt-text` (#14269) substitui o texto da Wikimedia no prompt positivo
 * da imagem de IA (o sufixo de estilo/enquadramento continua) — correção do
 * editor quando a descrição fala do preparo da amostra e não da imagem. Para
 * regerar a mesma edição, combinar com `--force`.
 *
 * `--selection`/`--pct-correct` (#2869) são só pro caller mensal — gravados em
 * `_internal/01-eia-meta.json` pra rastreabilidade de COMO a edição do É IA?
 * do recap foi escolhida (ver scripts/select-eia-edition.ts). Omitidos na
 * composição diária (Stage 3 da diária não seleciona entre candidatas).
 *
 * Output JSON em stdout: { out_md, out_real, out_ia, out_meta, image_title, image_credit, image_date_used, rejections[], sd_prompt_locale }
 * (#4625: sd_prompt_locale é "pt" | "en" | "pt_fallback" — ver resolveSdPromptDescription.)
 * (#14269: sd_prompt_source é "override" | "caption" | "caption+description" | "description" — ver chooseSdPromptText.)
 * Exit code != 0 em qualquer falha bloqueante (Wikimedia API down, sem POTD elegível, Gemini down).
 *
 * Resume-aware (#192): se Stage 4 já completo (md + meta + par de imagens
 * A/B ou legacy real/ia), aborta cedo com `{ skipped: true, ... }` e exit 0.
 * Use `--force` pra forçar regeneração. Importante porque re-run faz novo
 * coin flip — sem skip, o mapping A↔B pode trocar entre runs e divergir do
 * que foi aprovado no gate.
 */

import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { editionDir } from "./lib/edition-paths.ts";
import { CONFIG } from "./lib/config.ts";
import { runCli } from "./lib/cli-exit.ts";
import { writeEiaAnswerSidecar, eiaAnswerSidecarPath } from "./lib/eia-answer.ts";
import { runTsx } from "./lib/run-tsx.ts"; // #1811
import { parseArgsSimple as parseArgs, assertSimpleArgValues, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { logEvent } from "./lib/run-log.ts"; // #4620
import { knownAgyVersion } from "./lib/agy-version.ts";
import { redactSecrets } from "./lib/redact-secrets.ts";
import { generatorFailureLog, IMAGE_FALLBACK_SCRIPTS, backendNeedsEnglishPrompt, noPaidFallbackMessage, resolveImageFallbackForUse, resolveImageGenerator, runWithImageFallback, resolveImageLastResort, LAST_RESORT_SCRIPT, retryOnce, withoutLastResort, signalFromExit, type ImageFallback, type ImageLastResort, type ImageGeneratorName } from "./lib/image-backends.ts"; // #9110 item 5, #15090, #16125, #17649
import { CODEX_SHORT_SLOT_WAIT_S, CODEX_SOLO_WAIT_S, RETRY_SOLO_MAX_FAILURE_MS, codexLockArgs } from "./lib/codex-solo-lock.ts";
import { logPaidImageUsage, paidImageLedgerPath, readPaidImageUsage } from "./lib/paid-image-usage.ts";
// @ts-expect-error — módulo JS sem tipos
import { PIPELINE_LAST_RESORT_FLAG } from "./lib/paid-image-flag.js";
import { parsePlatformConfig } from "./lib/schemas/platform-config.ts"; // #4625 item 4
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

// Geradores de `platform.config.json > image_generator` que este arquivo
// dispatcha (ver resolveImageScriptName, #4625): os mesmos aceitos pelo schema,
// só assinatura ou local (#16277).
type ImageGenerator = ImageGeneratorName;

export interface WikimediaImage {
  title?: string;
  // #4618: `lang` vem preenchido pela Wikimedia feed API (ex: "pt", "en") —
  // usado por main() pra decidir se a description já chegou nativa em pt
  // (feed pedida em /wikipedia/pt/featured/..., ver fetchPotd) e portanto
  // dispensa tradução via Gemini + lookup de langlinks.
  description?: { text?: string; html?: string; lang?: string };
  // #8198: alguns POTDs (achado ao vivo: título em bengali, edição 260917)
  // vêm SEM `description` nenhum (nem `.text`, `.html`, `.lang`) — só esse
  // formato mais novo (Wikibase/Commons), um mapa de legendas por idioma.
  // `resolveDescriptionText` abaixo é o único ponto que sabe cair pra cá.
  structured?: { captions?: Record<string, string> };
  thumbnail?: { source?: string; width?: number; height?: number };
  image?: { source?: string; width?: number; height?: number };
  artist?: { text?: string; html?: string };
  credit?: { text?: string; html?: string };
  license?: { type?: string; url?: string };
}

/**
 * #8198: único ponto de leitura do texto de descrição da imagem — antes
 * cada call site lia `image.description?.text` direto, resolvendo sempre
 * `undefined` quando a Wikimedia respondia só com `structured.captions`
 * (formato Wikibase/Commons mais novo, sem `description` nenhum). Isso
 * propagava vazio em cascata: `resolveTranslatedSentence` mandava string
 * vazia pro Gemini traduzir, e a resposta do Gemini pedindo o texto virava
 * a "tradução" — tanto a credit line visível ao leitor quanto o prompt
 * positivo de `buildSdPrompt` (achado ao vivo, edição 260917: legenda saiu
 * "Por favor, envie o texto que deseja que seja traduzido." e a imagem IA
 * saiu sem nenhuma relação com o tema da foto real).
 *
 * Fallback: `description.text` quando presente, senão
 * `structured.captions.pt ?? .["pt-br"] ?? .en ?? primeira legenda
 * disponível` — nessa ordem, pt/pt-br preferidos por já vir no idioma certo
 * (evita tradução desnecessária, mesmo espírito de `isPtDescription`).
 */
export function resolveDescriptionText(
  image: Pick<WikimediaImage, "description" | "structured">,
): string | undefined {
  if (image.description?.text) return image.description.text;
  const captions = image.structured?.captions;
  if (!captions) return undefined;
  return (
    captions.pt ??
    captions["pt-br"] ??
    captions.en ??
    Object.values(captions).find((v) => v !== undefined && v !== "")
  );
}

interface WikimediaResponse {
  image?: WikimediaImage;
}

/**
 * #4618: único ponto de leitura/interpretação de `image.description.lang` —
 * centraliza a comparação (antes inline em `main()` como
 * `image.description?.lang === "pt"`) e loga em stderr quando o valor
 * observado foge do conjunto esperado (`"pt"`, `"en"`, ausente). `"en"` e
 * ausente são tratados como fallback silenciosamente (comportamento
 * conhecido/esperado — a Wikimedia usa `"en"` como default quando não há
 * versão pt); qualquer OUTRO valor (ex: a Wikimedia passar a devolver
 * `"pt-BR"` em vez de `"pt"`) é sinal de que o formato do código de idioma
 * mudou — sem esse warn, cairíamos no fallback Gemini+langlinks silenciosamente
 * mesmo com texto já nativo em português.
 */
export function isPtDescription(image: Pick<WikimediaImage, "description" | "structured">): boolean {
  const lang = image.description?.lang;
  if (lang === "pt") return true;
  if (lang !== undefined && lang !== "en") {
    process.stderr.write(
      `[eia-compose] warn: description.lang="${lang}" não é "pt" nem "en" nem ausente — ` +
        "tratando como não-pt (fallback Gemini+langlinks). Se a Wikimedia mudou o formato " +
        "do código de idioma, isPtDescription() pode precisar de ajuste.\n",
    );
  }
  // Achado do review consolidado sobre a PR #4619 (silent-failure-hunter):
  // `lang` ausente é tratado acima como "sem versão pt, cai pra en" — caso
  // esperado, sem warning (a Wikimedia usa ausência como default quando não
  // há langlink pt). Mas o MESMO código roda se a Wikimedia mantiver a
  // resposta em pt e só renomear/remover o campo `lang` (shape drift):
  // description.text/html continuariam em português, e mesmo assim
  // cairíamos no fallback Gemini+langlinks silenciosamente, tentando
  // traduzir um texto que já está em pt. Sinal secundário: se `lang` está
  // ausente MAS description.html contém um link pt.wikipedia.org (mesmo
  // padrão que `pickSubjectWikipediaLink` reconhece), é evidência forte de
  // que a resposta é pt apesar do campo ausente — emite warning pra tornar
  // essa inconsistência visível. Não muda o retorno (main() continua no
  // fallback), só torna o caso observável em vez de silencioso.
  if (lang === undefined) {
    const hasPtLink = pickSubjectWikipediaLink(image.description?.html)?.url.includes("pt.wikipedia.org") ?? false;
    if (hasPtLink) {
      process.stderr.write(
        "[eia-compose] warn: description.lang ausente MAS description.html contém link " +
          "pt.wikipedia.org — possível shape drift da Wikimedia (campo lang renomeado/removido, " +
          "resposta ainda em pt); isPtDescription() retorna false e main() cai no fallback " +
          "Gemini+langlinks, que pode tentar traduzir um texto já em português.\n",
      );
    }
    // #8198: `description` totalmente ausente (só `structured.captions`) não
    // tem `lang` nenhum pra ler — mas se `structured.captions.pt` existe, a
    // legenda já chegou nativa em pt, mesmo sem o campo `description.lang`
    // de antes. Tratar como pt evita mandar essa legenda pro fallback
    // Gemini+langlinks (que tentaria traduzir um texto já em português, ou
    // pior, ficaria sem texto nenhum pra ler já que esse fallback só olha
    // `description.html`/`.text`).
    if (image.structured?.captions?.pt) return true;
  }
  return false;
}

interface GeminiGenerateResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  [k: string]: unknown;
}

interface UsedEntry {
  edition_date: string;
  image_date: string;
  title: string;
  url: string;
}

interface Rejection {
  date: string;
  reason: string;
  width?: number;
  height?: number;
}

interface EiaMeta {
  edition: string;
  composed_at: string;
  ai_image_file: string;
  real_image_file: string;
  ai_side: "A" | "B" | null;
  // #16032: rastro de QUEM gerou o lado IA. `ai_backend` é o backend que de
  // fato gerou (depois de um eventual fallback), nunca o configurado.
  ai_backend?: string;
  ai_model?: string;
  sd_prompt_positive?: string;
  wikimedia: {
    title: string;
    image_url: string;
    credit: string;
    artist_url: string | null;
    subject_wikipedia_url: string | null;
    license_url: string | null;
    image_date_used: string;
    // #3984: frase de descrição em texto plano (pt-BR traduzida quando
    // disponível) — ver `description` em EiaMetaSchema.
    description?: string;
  };
  // #2869: rastreabilidade de COMO `edition` foi escolhida — só presente
  // quando o caller (mensal) passa `--selection`/`--pct-correct`. Ausente na
  // composição diária (não há seleção entre candidatas, só a própria edição).
  selection?: "criterion" | "fallback_last" | "manual";
  pct_correct?: number | null;
}

export interface EiaSides {
  realSide: "A" | "B";
  aiSide: "A" | "B";
}

/**
 * Sorteia qual slot (A/B) recebe a foto real e qual recebe a IA. Recebe um
 * número aleatório [0, 1) — em produção `Math.random()`, em teste valor fixo
 * pra cobrir os dois ramos de forma determinística.
 */
export function chooseSides(rand: number): EiaSides {
  return rand < 0.5
    ? { realSide: "A", aiSide: "B" }
    : { realSide: "B", aiSide: "A" };
}

/**
 * Stats do poll da edição anterior — formato emitido por
 * `fetch-poll-stats.ts`. Subset usado aqui pra construir
 * a linha "Resultado da última edição" (#107).
 */
export interface PrevPollStats {
  total_responses?: number;
  pct_correct?: number | null;
  below_threshold?: boolean;
  skipped?: string;
}

// Prefixo literal da prevResultLine — exportado (não só usado inline aqui)
// porque scripts/apply-eia-description.ts precisa do MESMO texto pra
// localizar o fim da creditLine em 01-eia.md sem depender de um "\n\n"
// genérico (que poderia casar com uma quebra de linha interna à própria
// creditLine, caso humanizador/Clarice algum dia produza uma — #4258 item 3).
export const PREV_RESULT_LINE_PREFIX = "Resultado da última edição:";

/**
 * Constrói a linha "Resultado da última edição" (#107) a partir das stats
 * do poll. Retorna `null` quando não há nada útil pra reportar (skipped,
 * 0 respostas, ou abaixo do threshold de confiabilidade).
 */
export function buildPrevResultLine(stats: PrevPollStats | null): string | null {
  if (!stats) return null;
  if (stats.skipped) return null;
  if (!stats.total_responses || stats.total_responses === 0) return null;
  if (stats.below_threshold) return null;
  if (stats.pct_correct === null || stats.pct_correct === undefined) return null;
  return `${PREV_RESULT_LINE_PREFIX} ${stats.pct_correct}% das pessoas acertaram.`;
}

/**
 * Lê stats da edição anterior do canonical path
 * (`{outDir}/_internal/04-eia-poll-stats.json`). Retorna null quando o
 * arquivo não existe ou não parseia — caller lida com ausência.
 */
export function readPrevPollStats(outDir: string): PrevPollStats | null {
  const path = resolve(outDir, "_internal/04-eia-poll-stats.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PrevPollStats;
  } catch {
    return null;
  }
}

/**
 * Monta o conteúdo do 01-eia.md com frontmatter YAML revelando A/B → real/ia.
 * O frontmatter é pra leitura humana (editor no gate); scripts leem
 * `_internal/01-eia-meta.json` para dados estruturados.
 *
 * Quando `prevResultLine` é fornecido (#107), inclui após o crédito:
 * "Resultado da última edição: X% das pessoas acertaram."
 */
export function buildEiaMd(
  sides: EiaSides,
  creditLine: string,
  prevResultLine: string | null = null,
): string {
  const aMapping = sides.realSide === "A" ? "real" : "ia";
  const bMapping = sides.realSide === "B" ? "real" : "ia";
  const lines = [
    "---",
    "eia_answer:",
    `  A: ${aMapping}`,
    `  B: ${bMapping}`,
    "---",
    "",
    // #1100: header em negrito pra consistência com os outros headers de
    // seção (LANÇAMENTOS, PESQUISAS, OUTRAS NOTÍCIAS, ERRO INTENCIONAL,
    // SORTEIO, PARA ENCERRAR — todos em **...**). Parsers downstream
    // (render-newsletter-html, render-categorized-md, lint-newsletter-md)
    // aceitam ambas as formas pra back-compat com edições antigas.
    "**É IA?**",
    "",
    creditLine,
  ];
  if (prevResultLine) {
    lines.push("", prevResultLine);
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Pure (#1325): detecta partial state — algum output presente mas não todos.
 * Diferente de `isStage4Complete` (que retorna true só se TUDO presente),
 * `isStage4Partial` retorna true se algum subset existe sem ser completo.
 *
 * Em partial state, regenerar = perder o trabalho parcial + mudar POTD se A
 * existe mas B falhou. Caller (main()) deve halt + pedir confirmação explícita
 * ao invés de regenerar silenciosamente.
 */
export function isStage4Partial(outDir: string): boolean {
  const md = existsSync(resolve(outDir, "01-eia.md"));
  const meta = existsSync(resolve(outDir, "_internal/01-eia-meta.json"));
  const aJpg = existsSync(resolve(outDir, "01-eia-A.jpg"));
  const bJpg = existsSync(resolve(outDir, "01-eia-B.jpg"));
  const realJpg = existsSync(resolve(outDir, "01-eia-real.jpg"));
  const iaJpg = existsSync(resolve(outDir, "01-eia-ia.jpg"));
  const presentCount = [md, meta, aJpg, bJpg, realJpg, iaJpg].filter(Boolean).length;
  // Partial = pelo menos 1 existe mas Stage 4 não está completo
  if (presentCount === 0) return false;
  return !isStage4Complete(outDir);
}

/**
 * Detecta se o Stage 4 está completo num outDir (resume-aware): os 4 outputs
 * precisam existir em conjunto — `01-eia.md`, `_internal/01-eia-meta.json`, e
 * o par de imagens (A/B novo padrão #192 OU legacy real/ia).
 *
 * Usado pra evitar re-run não-determinístico: re-rodar `eia-compose` faz novo
 * coin flip e troca o mapping A↔B vs o que já foi aprovado no gate / publicado.
 */
export function isStage4Complete(outDir: string): boolean {
  const md = existsSync(resolve(outDir, "01-eia.md"));
  const meta = existsSync(resolve(outDir, "_internal/01-eia-meta.json"));
  // #436: legacy path — editions before PR #428 used "01-eai.*" naming
  const legacyMd = existsSync(resolve(outDir, "01-eai.md"));
  const legacyMeta = existsSync(resolve(outDir, "_internal/01-eai-meta.json"));
  const newAB =
    existsSync(resolve(outDir, "01-eia-A.jpg")) &&
    existsSync(resolve(outDir, "01-eia-B.jpg"));
  const legacyAB =
    existsSync(resolve(outDir, "01-eia-real.jpg")) &&
    existsSync(resolve(outDir, "01-eia-ia.jpg"));
  // #436: also accept the pre-PR#428 file names (01-eai-real.jpg / 01-eai-ia.jpg)
  // #489: also accept the naming used between PR#192 and PR#428 (01-eai-A.jpg / 01-eai-B.jpg)
  const eaiLegacyAB =
    (existsSync(resolve(outDir, "01-eai-real.jpg")) &&
     existsSync(resolve(outDir, "01-eai-ia.jpg"))) ||
    (existsSync(resolve(outDir, "01-eai-A.jpg")) &&
     existsSync(resolve(outDir, "01-eai-B.jpg")));
  return ((md && meta) || (legacyMd && legacyMeta)) && (newAB || legacyAB || eaiLegacyAB);
}

const NEGATIVE_PROMPT =
  "text, watermark, signature, logo, painting, illustration, drawing, cartoon, anime, cgi, 3d render, oil paint, watercolor, sketch, artistic, stylized, impressionist, brushstrokes, low quality, blurry subject, deformed, warped, border, frame, oversaturated, overexposed, studio backdrop, plain background, symmetrical composition, all subjects facing camera, posed, stock photo";

function editionToIso(edition: string): string {
  // 260418 → 2026-04-18
  return `20${edition.slice(0, 2)}-${edition.slice(2, 4)}-${edition.slice(4, 6)}`;
}

function decrementDate(iso: string): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

const SENTENCE_ABBREVIATIONS = [
  "U.S", "U.K", "U.N", "E.U", "D.C",
  "Mr", "Mrs", "Ms", "Dr", "Prof",
  "St", "Mt", "Ft",
  "Jr", "Sr",
  "Inc", "Ltd", "Co", "Corp",
];

export function firstSentence(text: string): string {
  // Procura [.!?] seguido de espaço+Maiúscula (ou fim).
  // Ignora `.` precedido de abreviação conhecida (#299).
  // \p{Lu} cobre maiúsculas Unicode (Á, É, Ç) — POTD descriptions são EN
  // mas firstSentence é exportado e pode ser reusado em contexto pt-BR.
  const re = /([.!?])(?=\s+\p{Lu}|\s*$)/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1] === ".") {
      const before = text.slice(Math.max(0, m.index - 5), m.index);
      const isAbbrev = SENTENCE_ABBREVIATIONS.some((abbr) => before.endsWith(abbr));
      if (isAbbrev) continue;
    }
    return text.slice(0, m.index + 1).trim();
  }
  return text.trim();
}

async function fetchPotd(
  iso: string,
  retryOnRateLimit = 3,
  locale: "pt" | "en" = "pt",
): Promise<WikimediaImage | null> {
  const [yyyy, mm, dd] = iso.split("-");
  // #4618: locale `pt` como DEFAULT (era `en`) — mesmo endpoint, mesma imagem
  // POTD (title, image/thumbnail source, artist, credit, license idênticos;
  // confirmado ao vivo comparando as duas respostas pra várias datas), mas a
  // Wikimedia serve a `description` já traduzida nativamente (com links pra
  // pt.wikipedia.org de fábrica) quando existe versão pt — elimina a
  // necessidade de traduzir por conta própria no caso comum. Caso real #4618
  // (edição 260804): pedir em `en` e tentar traduzir depois via Gemini deixava
  // topônimos (Rome, Tiber, Vatican City) vazando em inglês porque o prompt de
  // tradução instruía "manter nomes próprios em inglês" — a Wikimedia, ao
  // contrário, já entrega "Roma", "rio Tibre", "Cidade do Vaticano" prontos.
  //
  // Cobertura do `pt` NÃO é uma garantia formal da API — é uma observação
  // empírica (amostragem manual de ~10 datas espalhadas pelo ano, sempre
  // `description.lang === "pt"`). `main()` loga em stderr toda vez que o
  // fallback (Gemini + langlinks, ver `sourceIsPt`) dispara, então essa nota
  // fica verificável contra `data/run-log.jsonl`/stderr real em vez de só
  // "nunca observado" — se o fallback começar a disparar com frequência,
  // aparece lá.
  //
  // `locale: "en"` explícito (#4620): usado só por `resolveSdPromptDescription`
  // pra buscar a description ORIGINAL em inglês da MESMA data, quando o prompt
  // de geração de imagem precisa de texto em EN (backends comfyui/cloudflare).
  const url = `https://api.wikimedia.org/feed/v1/wikipedia/${locale}/featured/${yyyy}/${mm}/${dd}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "diaria-studio/1.0 (diariaeditor@gmail.com)" },
  });
  // 429 com retry/backoff: não iterar pro dia anterior (seria desperdiçar tentativas
  // se Wikimedia está rate-limitando o IP — todas as chamadas imediatas também batem).
  if (res.status === 429 && retryOnRateLimit > 0) {
    // #9991: libera o socket antes de esperar/retentar (runCli só sai com o loop vazio).
    await res.body?.cancel().catch(() => {});
    const retryAfter = parseInt(res.headers.get("retry-after") ?? "2", 10);
    const delaySec = Number.isFinite(retryAfter) ? retryAfter : Math.pow(2, 4 - retryOnRateLimit);
    await new Promise((r) => setTimeout(r, delaySec * 1000));
    return fetchPotd(iso, retryOnRateLimit - 1, locale);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const data = (await res.json()) as WikimediaResponse;
  return data.image ?? null;
}

export function readUsedTitles(
  excludeEdition?: string,
  candidatePaths?: string[],
): Set<string> {
  // #257 migration: ler new path primeiro, fallback p/ legacy `eai-used.json`
  // se o novo arquivo não existir. Garante dedup contínuo até que o editor
  // delete o arquivo antigo (ou rode `sync-eai-used.ts`).
  //
  // #1417: `excludeEdition` filtra entries da própria edição em re-runs
  // (--force). Caso 260520: 4 re-runs consecutivos acumulavam 4 entries
  // da edição, e cada re-run via os anteriores como "already_used", forçando
  // POTDs muito antigos. Excluir entries da própria edição faz re-run
  // idempotente — escolhe a mesma POTD que escolheria no primeiro run.
  //
  // `candidatePaths` é override pra testes; produção usa o default ROOT-relative.
  const dir = dirname(fileURLToPath(import.meta.url));
  const candidates = candidatePaths ?? [
    resolve(dir, "../data/eia-used.json"),
    resolve(dir, "../data/eai-used.json"),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const arr = JSON.parse(readFileSync(path, "utf8")) as UsedEntry[];
      const filtered = excludeEdition
        ? arr.filter((e) => e.edition_date !== excludeEdition)
        : arr;
      return new Set(filtered.map((e) => e.title.toLowerCase()));
    } catch {
      continue;
    }
  }
  return new Set();
}

interface EligibilityResult {
  image: WikimediaImage;
  imageDate: string;
  rejections: Rejection[];
}

export async function findEligiblePotd(
  startIso: string,
  usedTitles: Set<string>,
  maxAttempts = CONFIG.eiaCompose.maxWikiAttempts,
  fetcher: (iso: string) => Promise<WikimediaImage | null> = fetchPotd,
): Promise<EligibilityResult> {
  const rejections: Rejection[] = [];
  let iso = startIso;
  for (let i = 0; i < maxAttempts; i++) {
    const image = await fetcher(iso);
    if (!image) {
      rejections.push({ date: iso, reason: "api_no_image" });
      iso = decrementDate(iso);
      continue;
    }
    const w = image.image?.width ?? image.thumbnail?.width ?? 0;
    const h = image.image?.height ?? image.thumbnail?.height ?? 0;
    if (h > w) {
      rejections.push({ date: iso, reason: "vertical", width: w, height: h });
      iso = decrementDate(iso);
      continue;
    }
    const title = image.title ?? "";
    if (title && usedTitles.has(title.toLowerCase())) {
      rejections.push({ date: iso, reason: "already_used" });
      iso = decrementDate(iso);
      continue;
    }
    return { image, imageDate: iso, rejections };
  }
  throw new Error(
    `no_eligible_potd: tentei ${maxAttempts} dia(s); rejeições: ${JSON.stringify(rejections)}`,
  );
}

/**
 * Extrai a primeira `href="..."` de um trecho HTML. Normaliza URLs
 * protocol-relative (`//foo.com/...`) pra `https://foo.com/...`. Retorna
 * null se não houver href ou input ausente.
 */
export function extractFirstHref(html: string | undefined): string | null {
  if (!html) return null;
  const m = html.match(/href="([^"]+)"/);
  if (!m) return null;
  const url = m[1];
  if (url.startsWith("//")) return `https:${url}`;
  if (url.startsWith("/wiki/")) return `https://en.wikipedia.org${url}`;
  return url;
}

/**
 * Tokeniza o title da imagem em palavras significativas para o ranking
 * de subject (#284). Lowercase, normaliza separadores (`_`, `-`), remove
 * extensões e tokens curtos (≤3 chars).
 *
 * Ex: `"File:Pilot_boat_at_Landsort_April_2012.jpg"` →
 *     `["pilot", "boat", "landsort", "april", "2012"]`.
 */
export function tokenizeImageTitle(imageTitle: string | undefined): string[] {
  if (!imageTitle) return [];
  return imageTitle
    .toLowerCase()
    .replace(/^file:/i, "")           // remove "File:" prefix
    .replace(/\.(jpg|jpeg|png|gif|webp|svg)$/i, "")  // remove extensão
    .replace(/[_\-/]/g, " ")          // separadores → espaço
    .split(/\s+/)
    .filter((t) => t.length > 3);
}

interface WikipediaLinkCandidate {
  url: string;
  text: string;
  position: number;
}

/**
 * Stop words para `pickSubjectWikipediaLink` (#301): termos genéricos que
 * penalizam em -5 cada quando presentes no texto do link (case-insensitive).
 * Conceitos como "Pilot boat" ou "Bridge" são descrições do tipo de objeto,
 * não o subject editorial específico (o lugar ou espécie concreta).
 */
const SUBJECT_STOP_WORDS = new Set([
  "pilot", "boat", "view", "building", "bridge", "mountain", "river", "lake",
  "sky", "landscape", "panorama", "sunset", "sunrise", "beach", "forest",
  "road", "street", "field", "garden", "park",
  // #434: extended stop words (generics that describe object type, not specific subject)
  "tower", "dome", "gate", "statue", "fountain", "flower", "bird",
  "animal", "frog", "fish", "butterfly", "leaf", "tree", "cloud",
  "night", "morning", "evening", "scene",
  // #4618: equivalentes em pt — a lista acima é 100% inglesa; desde que
  // fetchPotd passou a pedir a feed em locale `pt` como PRIMÁRIO (não mais
  // fallback raro), o texto dos links candidatos normalmente vem em
  // português, então os termos genéricos em pt precisam do mesmo -5 que
  // "bridge"/"tower"/etc. já davam em inglês — sem isso a heurística de
  // desambiguação (#301/#434) fica sistematicamente mais fraca no caminho
  // que agora é o comum, não o raro. Cobre só os mesmos conceitos da lista
  // EN (tradução 1:1), não uma lista pt independente.
  "piloto", "barco", "vista", "prédio", "edifício", "ponte", "montanha",
  "rio", "lago", "céu", "paisagem", "panorama", "entardecer", "amanhecer",
  "praia", "floresta", "estrada", "rua", "campo", "jardim", "parque",
  "torre", "cúpula", "portão", "estátua", "fonte", "flor", "pássaro",
  "ave", "animal", "sapo", "rã", "peixe", "borboleta", "folha", "árvore",
  "nuvem", "noite", "manhã", "tarde", "cena",
]);

/**
 * Escolhe o melhor link Wikipedia da description.html pra usar como
 * subject (#284). Substitui `extractFirstWikipediaUrl` que pegava sempre
 * o primeiro — comum em POTDs ser conceito genérico (\"Pilot boat\") em
 * vez do sujeito específico (\"Landsort\").
 *
 * Heurística (#284 + #301):
 * 1. Match com title da imagem — tokens do title (sem File:, extensão,
 *    separadores) que aparecem no text do link → +10 cada (sinal forte).
 * 2. Texto curto (≤12 chars) → +2 (lugares específicos costumam ter
 *    nomes curtos; conceitos genéricos costumam ter textos longos).
 * 3. Stop words (#301): cada termo genérico presente no texto do link → -5
 *    (penaliza "Pilot boat", "Bridge", etc. em favor do subject específico).
 * 4. Proper noun bias (#301): se o texto do link começa com letra maiúscula
 *    e não está na stop words list → +3 (proper nouns são mais específicos).
 * 5. Tie-break: posição (primeiro link mantém o pattern original).
 *
 * Retorna `{ url, text }` (texto do link em html) ou `null` se nenhum
 * link Wikipedia encontrado.
 */
export function pickSubjectWikipediaLink(
  html: string | undefined,
  imageTitle?: string,
): { url: string; text: string } | null {
  if (!html) return null;

  const links: WikipediaLinkCandidate[] = [];
  // #4618: aceita en.wikipedia.org OU pt.wikipedia.org — desde a troca de
  // locale em fetchPotd (pt primário), description.html normalmente já traz
  // links pra pt.wikipedia.org nativamente; en.wikipedia.org continua aceito
  // pra cobrir o fallback raro (description.lang !== "pt", ver main()) e
  // manter os testes/fixtures existentes (que usam html em en) sem mudança.
  const re = /<a[^>]+href="(https:\/\/(?:en|pt)\.wikipedia\.org\/wiki\/[^"]+)"[^>]*>([^<]+)<\/a>/g;
  let m: RegExpExecArray | null;
  let pos = 0;
  while ((m = re.exec(html)) !== null) {
    links.push({ url: m[1], text: m[2], position: pos++ });
  }

  if (links.length === 0) return null;
  if (links.length === 1) return { url: links[0].url, text: links[0].text };

  const titleTokens = tokenizeImageTitle(imageTitle);

  const scored = links
    .map((l) => {
      const lowerText = l.text.toLowerCase();
      // 1. Title match
      const titleMatch = titleTokens.filter((t) => lowerText.includes(t)).length;
      // 2. Short text bonus
      const shortBonus = l.text.length <= 12 ? 2 : 0;
      // 3. Stop word penalty (#301): -5 per stop word token present in text
      const textTokens = lowerText.split(/\s+/);
      const stopPenalty = textTokens.filter((t) => SUBJECT_STOP_WORDS.has(t)).length * -5;
      // 4. Proper noun bias (#301): +3 if text starts with uppercase and no stop words in first word
      const firstWord = lowerText.split(/\s+/)[0] ?? "";
      const properNounBonus =
        /^\p{Lu}/u.test(l.text) && !SUBJECT_STOP_WORDS.has(firstWord) ? 3 : 0;
      const score = titleMatch * 10 + shortBonus + stopPenalty + properNounBonus;
      return { ...l, score };
    })
    .sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.position - b.position,
    );

  return { url: scored[0].url, text: scored[0].text };
}

/**
 * Backward-compat wrapper: retorna só a URL do link escolhido por
 * `pickSubjectWikipediaLink`. Quando `imageTitle` não é passado, cai pro
 * pattern original (primeiro link).
 *
 * #4618: desde a troca de `main()` pra chamar `pickSubjectWikipediaLink`
 * diretamente (precisa do par `{url, text}`, não só a URL — ver `subj` em
 * `main()`), este wrapper não é mais chamado pelo caminho de produção.
 * Mantido exportado por back-compat de API e porque os testes
 * (`test/eia-compose.test.ts`, `test/eia-compose-credit-regression.test.ts`)
 * ainda o exercitam diretamente.
 */
export function extractFirstWikipediaUrl(
  html: string | undefined,
  imageTitle?: string,
): string | null {
  return pickSubjectWikipediaLink(html, imageTitle)?.url ?? null;
}

/**
 * Resolve `wikimedia.subject_wikipedia_url` do meta final da edição —
 * extraído do inline `ptWikipediaUrl ?? subjectEnUrl ?? subj?.url ?? null`
 * de `main()` (#4619 item 3, achado do review consolidado pr-test-analyzer)
 * pra permitir teste direto dos 3 casos sem depender de `main()`, que não é
 * exportada:
 *
 * 1. Fonte já em pt nativamente (`sourceIsPt`): `ptWikipediaUrl` e
 *    `subjectEnUrl` ficam `null` (não passa pelo lookup de langlinks) — usa
 *    `subjUrl`, extraído direto de `description.html` via
 *    `pickSubjectWikipediaLink`.
 * 2. Fallback (`!sourceIsPt`) com tradução pt bem-sucedida: `ptWikipediaUrl`
 *    veio de `findPtWikipediaUrl` — tem prioridade.
 * 3. Fallback sem tradução (langlink pt não encontrado ou lookup falhou):
 *    cai pro `subjectEnUrl` (o próprio link en original).
 */
export function resolveSubjectWikipediaUrl(
  ptWikipediaUrl: string | null,
  subjectEnUrl: string | null,
  subjUrl: string | null | undefined,
): string | null {
  return ptWikipediaUrl ?? subjectEnUrl ?? subjUrl ?? null;
}

/**
 * Dado um URL de en.wikipedia.org, tenta encontrar a página equivalente em
 * pt.wikipedia.org via Wikipedia API `langlinks`. Retorna a URL em pt ou null
 * se não existir (#337).
 *
 * Ex: https://en.wikipedia.org/wiki/Glyphoglossus_molossus
 *   → https://pt.wikipedia.org/wiki/Sapo-escavador-de-cabe%C3%A7a-chata
 *
 * #4618: só chamada no fallback (`!sourceIsPt` em main()) — a fonte primária
 * de subject/label pt passou a ser `description.html` da própria Wikimedia
 * feed (já pedida em `pt`, ver fetchPotd), que já traz o link direto pra
 * pt.wikipedia.org sem precisar desse lookup de langlinks.
 */
export async function findPtWikipediaUrl(enUrl: string): Promise<string | null> {
  try {
    const pageTitle = decodeURIComponent(enUrl.split("/wiki/")[1] ?? "");
    if (!pageTitle) return null;
    const apiUrl =
      `https://en.wikipedia.org/w/api.php?action=query&prop=langlinks&titles=${encodeURIComponent(pageTitle)}&lllang=pt&format=json&formatversion=2`;
    const res = await fetch(apiUrl, {
      headers: { "User-Agent": "diaria-studio/1.0 (diariaeditor@gmail.com)" },
      signal: AbortSignal.timeout(CONFIG.timeouts.wikimedia),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const data = await res.json() as {
      query?: { pages?: Array<{ langlinks?: Array<{ lang: string; title: string }> }> }
    };
    const pages = data.query?.pages ?? [];
    const ptLink = pages[0]?.langlinks?.find((l) => l.lang === "pt");
    if (!ptLink) return null;
    return `https://pt.wikipedia.org/wiki/${encodeURIComponent(ptLink.title.replace(/ /g, "_"))}`;
  } catch {
    return null;
  }
}

/**
 * Traduz texto EN para pt-BR via Gemini Flash (#480).
 *
 * #4618 (bug de raiz, edição 260804): o prompt ANTES instruía "manter nomes
 * próprios em inglês" de forma genérica — topônimos (Rome, Tiber, Vatican
 * City) SÃO nomes próprios tecnicamente, então o modelo os deixava intactos,
 * vazando inglês pro corpo pt-BR. A instrução agora distingue: topônimos e
 * nomes de lugares DEVEM virar a forma consagrada em português quando existir
 * (Rome→Roma, Tiber→Tibre); só nomes de pessoas, nomes científicos/
 * taxonômicos e siglas ficam no idioma original.
 *
 * Desde #4618 este caminho só é chamado como FALLBACK — a fonte primária de
 * tradução passou a ser a própria Wikimedia (`fetchPotd` pede a description
 * em `pt` nativamente, ver `sourceIsPt` em main()). Corrigido mesmo assim
 * porque é o mecanismo que ainda cobre o caso raro de `description.lang`
 * vir diferente de "pt".
 *
 * Modelo lido de `platform.config.json > gemini.translate_model` com fallback
 * `gemini-flash-latest` (alias rolling do Google, evita regressão silenciosa
 * quando um modelo pinned é descontinuado — #718).
 *
 * Retorna null se GEMINI_API_KEY ausente ou em falha. Em caso de falha,
 * loga o motivo concreto (HTTP status + body excerpt) em stderr — antes era
 * fallback silencioso, mascarando regressões em produção.
 *
 * Exportado (era privada) desde #4618 pra permitir teste comportamental do
 * prompt via mock de `fetch` — o texto exato enviado ao Gemini era coberto
 * só por um guard de source-text (grep no arquivo), gameable por qualquer
 * refactor cosmético do template literal.
 */
export async function translateToPtBR(text: string): Promise<string | null> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    process.stderr.write('[eia-compose] translate: GEMINI_API_KEY ausente — fallback EN\n');
    return null;
  }
  let model = 'gemini-flash-latest';
  try {
    const cfgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'platform.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    if (typeof cfg?.gemini?.translate_model === 'string' && cfg.gemini.translate_model.length > 0) {
      model = cfg.gemini.translate_model;
    }
  } catch (e) {
    // #996: mantém default mas loga warn — config corrompida silenciosa
    // dificultava debug ("por que está usando o default?").
    process.stderr.write(
      `[eia-compose] warn: platform.config.json não lido (${(e as Error).message}); usando translate_model default '${model}'\n`,
    );
  }
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [{
              text: `Traduza para português brasileiro. Traduza topônimos e nomes de lugares para a forma consagrada em português quando ela existir (ex: "Rome" → "Roma", "Tiber" → "Tibre", "Vatican City" → "Vaticano", "Venice" → "Veneza"). Mantenha nomes de pessoas, nomes científicos/taxonômicos e siglas no idioma original. Retorne apenas a tradução, sem explicações.

${text}`
            }]
          }],
          generationConfig: {
            temperature: 0.1,
            // 2000 (era 500): com o alias rolling `gemini-flash-latest` em
            // gemini-3.6-flash, os tokens de thinking contam contra
            // maxOutputTokens mesmo com thinkingBudget baixo — 500 estourava
            // (finishReason=MAX_TOKENS) e cortava a tradução no meio da frase
            // antes de emitir texto nenhum de resposta. Achado e reproduzido
            // ao vivo no ciclo 2607-08.
            maxOutputTokens: 2000,
            // thinkingBudget=0 funcionava em Gemini 2.5, mas passou a ser
            // rejeitado com HTTP 400 "invalid argument" no gemini-3.6-flash
            // (reproduzido isolando generationConfig: budget 0 → 400, 1 e
            // 100 → 200). 64 é folga pequena o bastante pra não competir com
            // o output real agora que maxOutputTokens tem espaço de sobra.
            thinkingConfig: { thinkingBudget: 64 },
          }
        }),
        signal: AbortSignal.timeout(CONFIG.timeouts.gemini),
      }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      process.stderr.write(
        `[eia-compose] translate: Gemini ${model} retornou HTTP ${res.status} — fallback EN. body: ${body.slice(0, 200)}\n`,
      );
      return null;
    }
    const data = await res.json() as GeminiGenerateResponse;
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? null;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`[eia-compose] translate: Gemini ${model} falhou — ${msg} — fallback EN\n`);
    return null;
  }
}

/**
 * Decide se `translatedSentence` deve vir de `translateToPtBR` (fallback
 * Gemini) ou ficar `null` (caminho comum, `sourceIsPt`) — extraído do bloco
 * `if (!sourceIsPt) { ... }` em `main()` (#4619 item 2, achado do review
 * consolidado pr-test-analyzer) pra permitir provar comportamentalmente que
 * o gate central desta issue (#4618: não gastar chamada ao Gemini quando a
 * descrição já vem em pt) de fato existe e funciona, sem depender de
 * `main()`, que não é exportada.
 *
 * `sourceIsPt=true` → NUNCA chama `translateToPtBR` (zero fetch — o texto já
 * está em pt, traduzir de novo seria trabalho desperdiçado e risco de
 * degradar o texto). `sourceIsPt=false` → chama, com o mesmo fallback
 * silencioso (warn em stderr, retorna null) que `main()` já tinha inline.
 */
export async function resolveTranslatedSentence(
  sourceIsPt: boolean,
  descriptionText: string | undefined,
): Promise<string | null> {
  if (sourceIsPt) return null;
  let translated: string | null = null;
  try {
    translated = await translateToPtBR(firstSentence(stripHtml(descriptionText ?? '')));
  } catch (e) {
    // #996: log warn — antes engolido, dificultava debug.
    process.stderr.write(
      `[eia-compose] warn: translateToPtBR falhou (${(e as Error).message}); fallback pra EN\n`,
    );
  }
  if (translated === null) {
    process.stderr.write('[eia-compose] warn: tradução pt-BR indisponível — usando firstSentence EN\n');
  }
  return translated;
}

/**
 * Dado um URL de en.wikipedia.org, retorna o label em português a partir do
 * título da página pt equivalente (substitui "Blunt-headed burrowing frog" por
 * "Sapo-escavador-de-cabeça-chata", etc.) (#337).
 *
 * Usa o título da página pt como label — Wikidata labels pt são curados e
 * exatamente o texto do título em português.
 *
 * Retorna null se página pt não existir.
 */
export async function getPtLabel(enUrl: string): Promise<string | null> {
  try {
    const ptUrl = await findPtWikipediaUrl(enUrl);
    if (!ptUrl) return null;
    const ptTitle = decodeURIComponent(ptUrl.split("/wiki/")[1] ?? "")
      .replace(/_/g, " ")
      .trim();
    return ptTitle || null;
  } catch {
    return null;
  }
}

/**
 * Extrai href específica de páginas User: do Wikimedia Commons. Cobre
 * ambos formatos: `//commons.wikimedia.org/wiki/User:Foo` (protocol-rel,
 * típico da response API) e `https://commons.wikimedia.org/wiki/User:Foo`.
 */
export function extractCommonsUserUrl(artistRaw: string | undefined): string | null {
  if (!artistRaw) return null;
  // Caminho preferido (#256, #283): href em html field — captura group pra evitar
  // slice mágico acoplado ao regex.
  const hrefMatch = artistRaw.match(
    /href="((?:\/\/|https:\/\/)?commons\.wikimedia\.org\/wiki\/User:[^"]+)"/,
  );
  if (hrefMatch) {
    const url = hrefMatch[1]; // capture group — sem slice magic (#283)
    return url.startsWith("//") ? `https:${url}` : url;
  }
  // Fallback legacy: URL bare em text plain.
  const bare = artistRaw.match(
    /https:\/\/commons\.wikimedia\.org\/wiki\/User:[^\s"'<>]+/,
  );
  return bare ? bare[0] : null;
}

/**
 * Lead-ins comuns de atribuição fotográfica que precedem o nome próprio
 * quando o campo `artist.text` vem como frase completa em vez de só o nome
 * (ex: "This Photo was taken by Timothy A. Gonsalves") (#3367). Removidos
 * pra sobrar só o nome depois do corte de sentença.
 */
const ARTIST_LEAD_IN_RE =
  /^(this\s+photo\s+was\s+taken\s+by|photo\s+(taken\s+)?by|taken\s+by|by)\s+/i;

/**
 * Trunca textos verbosos de autor (#3367): fotógrafos do Wikimedia Commons
 * às vezes colam uma nota de uso/permissão inteira no campo `artist.text`
 * (ex: "This Photo was taken by Timothy A. Gonsalves. Feel free to use my
 * photos, but please mention me as the author...") em vez de só o nome. Sem
 * corte, o texto inteiro vira o link text do crédito na newsletter.
 *
 * Estratégia:
 * 1. Texto curto (≤60 chars) → devolve intacto. Cobre o caso saudável
 *    ("Tisha Mukherjee") sem risco de falso-corte.
 * 2. Localiza o primeiro `.` seguido de espaço/fim que NÃO seja precedido
 *    por uma única letra maiúscula — inicial do meio de nome (ex: o "A." em
 *    "Timothy A. Gonsalves" não conta como fim de frase). Isola assim a
 *    primeira frase "útil".
 * 3. Remove lead-ins comuns de atribuição ("this photo was taken by",
 *    "photo by", "taken by", "by") do início da frase, deixando só o nome.
 * 4. Fallback conservador: se ainda sobrar texto longo (sem ponto de corte
 *    seguro, ou sem lead-in reconhecido), trunca nas 6 primeiras palavras.
 */
function truncateVerboseArtistText(text: string): string {
  if (text.length <= 60) return text;

  let cutIndex: number | null = null;
  const sentenceEndRe = /\.(?=\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = sentenceEndRe.exec(text)) !== null) {
    // #3367 self-review: cutIndex=0 (texto malformado começando com ".")
    // produziria firstSentence/candidate vazios — tratar como "sem corte
    // seguro" em vez de aceitar um corte vazio.
    if (m.index === 0) continue;
    const before = text.slice(0, m.index);
    const lastWord = before.match(/(\S+)$/)?.[1] ?? "";
    if (/^\p{Lu}$/u.test(lastWord)) continue; // inicial do meio — não é fim de frase
    cutIndex = m.index;
    break;
  }
  const firstSentence = cutIndex !== null ? text.slice(0, cutIndex).trim() : text;
  const withoutLeadIn = firstSentence.replace(ARTIST_LEAD_IN_RE, "").trim();
  let candidate = withoutLeadIn || firstSentence || text;

  // #3390: quando não há nenhum ponto de corte de sentença seguro (ex: texto
  // malformado começando com "."), `candidate` ainda carrega a pontuação/
  // espaço solto do início. Remover antes do fallback de 6 palavras — sem
  // isso, o "." isolado sobrevive como token próprio no crédito publicado.
  const withoutLeadingPunct = candidate.replace(/^[.\s]+/, "").trim();
  if (withoutLeadingPunct) candidate = withoutLeadingPunct;

  if (candidate.length > 60) {
    return candidate.split(/\s+/).slice(0, 6).join(" ");
  }
  return candidate;
}

// #4258 item 2: Wikimedia grava "Own work" (e variantes localizadas/em inglês
// equivalentes) no campo `credit`/`artist` quando quem enviou a imagem é o
// próprio fotógrafo, sem propagar um nome de verdade pra API — pro leitor não
// é informação nenhuma, é ruído ("Own work" não diz QUEM tirou a foto).
// Exportado pra reuso: mesmo predicado precisa rodar no Worker
// (`renderEiaMetaHtml`, index.ts) pra suprimir credit já gravado no KV de
// edições antigas — bundle do Worker não alcança scripts/**, ver mesmo
// padrão de espelhamento em session-cookie.ts/subscriber-verify.ts.
export function isOwnWorkOnlyCredit(text: string): boolean {
  return /^(own work|trabalho próprio|self-photographed)$/i.test(text.trim());
}

function extractArtistName(artistText: string | undefined): string {
  // Campo ausente → creditar a instituição (comportamento anterior preservado)
  if (!artistText) return "Wikimedia Commons";
  const stripped = stripHtml(artistText).replace(/^by\s+/i, "").trim();
  // Wikimedia frequentemente retorna "Unknown" ou "Unknown author" para domínio
  // público antigo sem atribuição — tratar como desconhecido em vez de publicar "Unknown".
  if (!stripped || /^unknown(\s+author)?$/i.test(stripped)) return "autor desconhecido";
  // #4258 item 2: "Own work" caindo aqui (via fallback `artist?.text ??
  // credit?.text` no call site) não é um NOME de artista — mesmo
  // tratamento do campo ausente, creditar a instituição.
  if (isOwnWorkOnlyCredit(stripped)) return "Wikimedia Commons";
  return truncateVerboseArtistText(stripped);
}

/**
 * Constrói a linha de crédito do `01-eia.md` com markdown links inline (#256).
 *
 * Antes: plain text sem hyperlinks. Editor precisava buscar e adicionar à mão
 * URLs do artista, do subject Wikipedia e da license em toda edição.
 *
 * Agora: extrai hrefs da response Wikimedia (`description.html`, `artist.html`,
 * `license.url`) e renderiza como markdown links. Editor ainda pode polir,
 * mas o caso normal sai pronto.
 */
export function buildCreditLine(
  image: WikimediaImage,
  opts?: { ptLabel?: string | null; ptWikipediaUrl?: string | null; translatedSentence?: string | null },
): string {
  const description = stripHtml(resolveDescriptionText(image) ?? "");
  const firstSent = firstSentence(description) || "Imagem do dia da Wikimedia Commons.";

  // #285: substituir o texto exato do link no html (em vez de regex de
  // primeiras 1-2 palavras). Garante que o texto wrappado bate com o link
  // semanticamente. #284: heurística smarter pra escolher o subject (não
  // o primeiro link genérico).
  const subj = pickSubjectWikipediaLink(image.description?.html, image.title);

  // #337: substituir label en por pt quando disponível, e usar pt Wikipedia URL.
  const displayLabel = opts?.ptLabel ?? subj?.text;
  const displayUrl = opts?.ptWikipediaUrl ?? subj?.url;

  // #480: usar frase traduzida pra pt-BR se disponível; fallback para EN.
  const baseSentence = opts?.translatedSentence ?? null;

  // Fallback: se firstSentence cortou no meio de uma abreviação (ex: "U.S.")
  // e perdeu o subject text, usar a description completa. Caso típico: subject
  // text contém ponto interno → firstSentence regex termina no primeiro `.`.
  // Para o texto traduzido, não temos essa garantia — usamos diretamente.
  const sentence =
    baseSentence ??
    (subj && !firstSent.includes(subj.text) && description.includes(subj.text)
      ? description
      : firstSent);

  let sentenceMd: string;
  if (baseSentence && displayLabel && displayUrl) {
    // #480: frase traduzida — substituir ptLabel no texto traduzido se presente.
    if (baseSentence.includes(displayLabel)) {
      const mdLink = `[${displayLabel}](${displayUrl})`;
      sentenceMd = baseSentence.replace(displayLabel, () => mdLink);
    } else {
      sentenceMd = baseSentence;
    }
  } else if (displayLabel && displayUrl && subj && sentence.includes(subj.text)) {
    // Substituir o texto en pelo label pt no link, apontando pra URL pt (#337).
    // Usar callback pra evitar interpretação de `$` em replacement string (#300).
    const mdLink = `[${displayLabel}](${displayUrl})`;
    sentenceMd = sentence.replace(subj.text, () => mdLink);
  } else if (subj && sentence.includes(subj.text)) {
    // Usar callback pra evitar interpretação de `$` em replacement string (#300).
    const mdLink = `[${subj.text}](${subj.url})`;
    sentenceMd = sentence.replace(subj.text, () => mdLink);
  } else {
    sentenceMd = sentence;
  }

  const artistRaw = image.artist?.html ?? image.artist?.text ?? image.credit?.text;
  const artistName = extractArtistName(image.artist?.text ?? image.credit?.text);
  const artistUrl =
    extractCommonsUserUrl(image.artist?.html) ??
    extractFirstHref(image.artist?.html) ??
    extractCommonsUserUrl(artistRaw);
  const artistMd = artistUrl ? `[${artistName}](${artistUrl})` : artistName;

  const licenseType = image.license?.type ?? "CC BY-SA 4.0";
  const licenseUrl = image.license?.url ?? null;
  const licenseMd = licenseUrl ? `[${licenseType}](${licenseUrl})` : licenseType;

  return `${sentenceMd} — ${artistMd} / ${licenseMd}.`;
}

/**
 * #16032: backend efetivo de um gerador configurado. Valor fora do domínio cai
 * no Codex, igual a `resolveImageScriptName` (#16277: nunca numa API paga).
 */
export function effectiveImageBackend(imageGenerator: string): ImageGeneratorName {
  return imageGenerator === "comfyui" || imageGenerator === "antigravity" ? imageGenerator : "codex";
}

/**
 * #16032: `ai_backend`/`ai_model` gravados no 01-eia-meta.json. `usedBackend`
 * é o que de fato gerou a imagem (o fallback, quando o primário falhou).
 * `ai_model` só sai quando o config sabe (comfyui não tem modelo no config).
 */
export function resolveAiImageProvenance(
  usedBackend: string,
  cfg: unknown,
): { ai_backend: string; ai_model?: string } {
  const section = (cfg as Record<string, { model?: unknown } | undefined> | null | undefined)?.[usedBackend];
  const model = section && typeof section.model === "string" && section.model ? section.model : undefined;
  return { ai_backend: usedBackend, ...(model ? { ai_model: model } : {}) };
}

/**
 * #4625 (achado 3 do fleet review do #4623): único ponto de decisão "qual
 * script de backend de imagem esta config dispatcha", usado tanto pelo dispatch
 * real em `main()` quanto pelo fallback. #16277: valor inesperado cai no Codex
 * (assinatura), nunca numa API paga.
 */
export function resolveImageScriptName(imageGenerator: ImageGenerator): string {
  return `scripts/${IMAGE_FALLBACK_SCRIPTS[effectiveImageBackend(imageGenerator)]}`;
}

/**
 * #4620: decide qual texto alimenta `buildSdPrompt()`. `image.description.text`
 * (pt-BR nativo desde #4618) serve ao Codex e ao `agy`, multilíngues, mas
 * degradaria a fidelidade de `comfyui-run.js` (o texto vai direto pro
 * `CLIPTextEncode`, modelo treinado majoritariamente em EN). Só paga o custo de
 * uma 2ª chamada à Wikimedia (mesma data, locale `en`) quando o backend precisa
 * de EN (`backendNeedsEnglishPrompt`) E a description veio nativa em pt
 * (`isPtDescription`). Fail-soft: se a chamada EN falhar ou vier sem texto, cai
 * no texto existente e registra em stderr e no run-log (`logEvent`, #612).
 *
 * #4625 (achado 1): o retorno inclui `locale`, propagado no JSON final
 * (`sd_prompt_locale`): `"pt"` = backend multilíngue; `"en"` = fonte EN;
 * `"pt_fallback"` = backend que precisa de EN ficou sem ele.
 */
export async function resolveSdPromptDescription(
  imageGenerator: string,
  image: Pick<WikimediaImage, "description" | "structured">,
  imageDate: string,
  edition: string,
  fetchEn: (iso: string) => Promise<WikimediaImage | null> = (iso) => fetchPotd(iso, 3, "en"),
  rootDir: string = process.cwd(), // injetável em teste, mesmo padrão de logEvent (#612)
): Promise<{ text: string; locale: "pt" | "en" | "pt_fallback" }> {
  const fallbackText = resolveDescriptionText(image) ?? "";
  const sourceIsPt = isPtDescription(image);
  const needsEn = backendNeedsEnglishPrompt(imageGenerator) && sourceIsPt;
  if (!needsEn) {
    return { text: fallbackText, locale: sourceIsPt ? "pt" : "en" };
  }
  let fetchError: string | null = null;
  const enImage = await fetchEn(imageDate).catch((e) => {
    fetchError = e instanceof Error ? e.message : String(e);
    return null;
  });
  // #8198 (mesma causa, superfície do fetch EN): o POTD em `en` pode vir
  // com o mesmo shape novo (só `structured.captions`), então ler
  // `.description.text` direto aqui cairia em `pt_fallback` mesmo havendo
  // legenda EN disponível.
  const enText = enImage ? resolveDescriptionText(enImage) : undefined;
  if (enText) {
    return { text: enText, locale: "en" };
  }
  const message = fetchError
    ? `image_generator="${imageGenerator}" (precisa de EN) e description é pt, mas o fetch EN de fallback FALHOU (${fetchError}) — prompt SD seguirá em pt-BR (#4620), pode degradar fidelidade do backend Stable Diffusion.`
    : `image_generator="${imageGenerator}" (precisa de EN) e description é pt, mas o fetch EN de fallback veio SEM texto de descrição (nem description.text nem structured.captions; sem erro — provavelmente não há POTD nessa data no locale en) — prompt SD seguirá em pt-BR (#4620), pode degradar fidelidade do backend Stable Diffusion.`;
  process.stderr.write(`[eia-compose] warn: ${message}\n`);
  logEvent({ edition, stage: 3, agent: "eia-compose", level: "warn", message, details: { imageDate, imageGenerator, fetchError } }, rootDir);
  return { text: fallbackText, locale: "pt_fallback" };
}

// #8147: mesmo espírito da regra de enquadramento de `writer-destaque.md`
// ("agrupar múltiplos sujeitos no terço central — nunca espalhados pelas
// bordas laterais"), mas adaptada ao caso do É IA?: a imagem A/B final (800×450)
// NUNCA é recortada pra outro ratio depois (ao contrário dos heroes de
// destaque, que viram 1:1/4:5) — por isso a instrução aqui é sobre margem
// nas 4 bordas do próprio frame final, não sobre "sobreviver a um crop
// futuro". Achado ao vivo (edição 260916): a imagem B recriou a composição
// do Wikimedia POTD mas posicionou os sujeitos (filhotes) rente à borda
// inferior, cortados — sem NENHUMA instrução de margem no prompt até aqui.
//
// #8201 (2ª ocorrência, edição 260917): mesmo padrão de falha recorreu —
// monges espremidos na borda inferior, ~70% do quadro em árvores/estrutura
// vazia — MESMO com o texto acima presente no prompt (o Gemini simplesmente
// não seguiu a instrução de margem de forma confiável). Reforço aplicado:
// margem QUANTIFICADA (percentual explícito) em vez de só "generous margin"
// (subjetivo, sem número pro modelo ancorar) + teto de altura do sujeito
// (não mais que os dois terços superiores do frame) — mudança barata e
// reversível no mesmo padrão já existente (opção 1 das 3 possíveis; a
// verificação determinística pós-geração tipo image-crop-reviewer, opção 2,
// e aceitar risco residual documentado, opção 3, seguem em aberto como
// próximo passo se o problema recorrer uma 3ª vez).
const FRAMING_SUFFIX =
  ". Leave at least 12% empty margin on all four edges of the frame; the main subjects — especially any that readers are meant to compare closely — must occupy no more than the upper two-thirds of the frame height, fully visible and never touching or cropped by the top, bottom, left or right edge.";

/**
 * #14269: padrões de descrição que falam do PREPARO da amostra ("como a foto
 * foi feita") em vez do conteúdo visual. Caso real (edição 261127, POTD
 * "Liquid Crystal Phase Transition"): "Após ampliar a imagem 100 vezes, uma
 * gota de cristal líquido foi colocada em uma lâmina de vidro e uma lamela
 * foi colocada por cima." — o gerador desenhou uma lâmina de vidro sobre uma
 * mesa, e a foto real é uma micrografia de luz polarizada. Heurística
 * deliberadamente simples (PT e EN); errar para o lado de "parece preparo"
 * só troca a fonte para a legenda, que também descreve a imagem.
 */
const PREPARATION_PATTERNS: RegExp[] = [
  // PT
  /\b(foi|foram) (colocad|preparad|montad|depositad|aplicad|espalhad|tingid|corad)[oa]s?\b/i,
  /\bl[âa]mina(s)? de vidro\b/i,
  /\bl[âa]m[íi]nula\b/i,
  /\blamela\b/i,
  /\bap[óo]s (ampliar|preparar|colocar|montar)\b/i,
  /\bamostra (foi|era)\b/i,
  // EN
  /\b(was|were) (placed|prepared|mounted|deposited|applied|spread|stained)\b/i,
  /\b(glass|microscope) slides?\b/i,
  /\bcover ?slips?\b/i,
  /\bsample (was|is) (prepared|placed|mounted)\b/i,
  /\bafter (magnifying|preparing|placing|mounting)\b/i,
];

/** #14269: true quando o texto soa a "como a amostra foi preparada", não ao que se vê. */
export function looksLikePreparationText(text: string): boolean {
  const plain = stripHtml(text);
  return PREPARATION_PATTERNS.some((re) => re.test(plain));
}

/**
 * #14269: legenda estruturada (`structured.captions`) da imagem, que descreve
 * o conteúdo visual. Ordem: `en` primeiro (legenda do Commons costuma nascer
 * em inglês e serve a todos os backends, inclusive os treinados em EN), depois
 * `pt`, `pt-br` e a primeira não vazia.
 */
export function pickVisualCaption(
  image: Pick<WikimediaImage, "structured">,
  englishOnly = false,
): string | undefined {
  const captions = image.structured?.captions;
  if (!captions) return undefined;
  // Backend treinado em EN (comfyui/cloudflare, #4620): legenda em outra
  // língua misturada ao prompt EN degradaria o resultado — só `en` serve.
  const picked = englishOnly
    ? captions.en
    : captions.en ||
      captions.pt ||
      captions["pt-br"] ||
      Object.values(captions).find((v) => typeof v === "string" && v.trim() !== "");
  const clean = picked ? stripHtml(picked).trim() : "";
  return clean || undefined;
}

export type SdPromptSource = "override" | "caption" | "caption+description" | "description";

/**
 * #14269: decide o texto final que vira o prompt positivo, a partir do texto
 * já resolvido por `resolveSdPromptDescription` (idioma) e da legenda visual.
 *
 * - `override` (flag `--sd-prompt-text`) vence sempre: correção do editor sem
 *   editar JSON.
 * - descrição que soa a preparo + legenda disponível → só a legenda.
 * - legenda disponível e não contida na descrição → legenda + descrição (a
 *   legenda abre o prompt, ancorando o conteúdo visual).
 * - sem legenda (ou legenda igual à descrição) → descrição, como antes.
 *
 * `englishOnly`: backend que exige prompt EN (`backendNeedsEnglishPrompt`) só
 * aceita a legenda `en`.
 */
export function chooseSdPromptText(
  descriptionText: string,
  image: Pick<WikimediaImage, "structured">,
  opts: { overrideText?: string; englishOnly?: boolean } = {},
): { text: string; source: SdPromptSource } {
  const override = opts.overrideText?.trim();
  if (override) return { text: override, source: "override" };
  const description = stripHtml(descriptionText).trim();
  const caption = pickVisualCaption(image, opts.englishOnly ?? false);
  if (!caption) return { text: descriptionText, source: "description" };
  const norm = (s: string) => stripHtml(s).toLowerCase().replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim();
  // Sem `description` nativa, `resolveDescriptionText` já devolveu uma das
  // legendas (#8198): o texto já é legenda, não há o que combinar.
  const captionValues = Object.values(image.structured?.captions ?? {}).filter(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );
  if (description && captionValues.some((v) => norm(v) === norm(description))) {
    return { text: descriptionText, source: "caption" };
  }
  if (!description || looksLikePreparationText(description)) {
    return { text: caption, source: "caption" };
  }
  if (norm(description).includes(norm(caption))) {
    return { text: descriptionText, source: "description" };
  }
  const captionSentence = /[.!?]$/.test(caption) ? caption : `${caption}.`;
  return { text: `${captionSentence} ${description}`, source: "caption+description" };
}

/**
 * #14269 (review da PR #14282): `--sd-prompt-text` sem `--force` numa edição
 * com o Stage 4 completo cai no skip resume-aware (#192) e o override não é
 * aplicado. Devolve o aviso pro stderr nesse caso, `null` fora dele.
 */
export function sdPromptOverrideIgnoredWarning(
  overrideText: string | undefined,
  force: boolean,
): string | null {
  if (force || !overrideText?.trim()) return null;
  return (
    "[eia-compose] aviso: --sd-prompt-text foi ignorado porque o Stage 4 já está completo. " +
    "Rode de novo com --force para gerar a imagem com o texto novo (isso refaz o sorteio A/B)."
  );
}

/**
 * #14269 (review da PR #14282): escolha do texto do prompt quando o gerador
 * falha e o fallback (comfyui/cloudflare) exige EN. Re-resolve a descrição pro
 * backend do fallback e refaz a escolha da fonte; quando não precisa
 * re-resolver, devolve a escolha primária. `reResolved` diz se o prompt em
 * disco precisa ser reescrito. O `source` devolvido é o que vai pro
 * `sd_prompt_source` do JSON final: antes ele seguia o da escolha primária
 * mesmo com o prompt reescrito a partir de outra fonte.
 */
export async function resolveFallbackSdPromptChoice(
  fallbackBackend: string,
  primary: { text: string; source: SdPromptSource },
  primaryLocale: "pt" | "en" | "pt_fallback",
  image: Pick<WikimediaImage, "description" | "structured">,
  imageDate: string,
  edition: string,
  overrideText: string | undefined,
  fetchEn?: (iso: string) => Promise<WikimediaImage | null>,
): Promise<{ text: string; source: SdPromptSource; reResolved: boolean }> {
  if (!backendNeedsEnglishPrompt(fallbackBackend) || primaryLocale === "en") {
    return { ...primary, reResolved: false };
  }
  const { text } = await resolveSdPromptDescription(
    fallbackBackend as ImageGenerator,
    image,
    imageDate,
    edition,
    fetchEn,
  );
  const choice = chooseSdPromptText(text, image, { overrideText, englishOnly: true });
  return { ...choice, reResolved: true };
}

/** #4620: transform puro texto→prompt — caller resolve qual texto (idioma/fonte) passar, ver `resolveSdPromptDescription`. */
export function buildSdPrompt(descriptionText: string): {
  positive: string;
  negative: string;
  final_width: number;
  final_height: number;
} {
  const description = stripHtml(descriptionText);
  // Trim para prompt razoável (~500 chars)
  const positive =
    (description.length > 500 ? description.slice(0, 500) : description) +
    ", documentary photograph, natural light, candid composition, photorealistic" +
    FRAMING_SUFFIX;
  return {
    positive,
    negative: NEGATIVE_PROMPT,
    final_width: 800,
    final_height: 450,
  };
}

// stdout dos scripts filhos é descartado (não poluir o JSON final que o
// orchestrator parseia); stderr é repassado.

// Roda um script .ts via Node + tsx loader (sem npx middleware, sem shell:true).
// `--import tsx` registra o loader hooks do tsx (suportado em tsx 4.7+).
// Sem shell:true → args com espaços são preservados corretamente (#213).
function runScript(cmd: string, args: string[]): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  runTsx(cmd, args, { cwd: ROOT, stdout: "ignore" }); // #1811: helper compartilhado
}

/** #16125: fim do stderr do gerador, com chave de API mascarada, para a causa chegar ao run-log. */
export function stderrTail(stderr: string, max = 400): string {
  return redactSecrets(stderr).trim().slice(-max);
}

// Stage 3 espera 10 min pelo É IA?: agy 240 s + Codex 300 s deixam 60 s de folga,
// então o agy só é repetido quando falha rápido.
export const EIA_RETRY_MAX_FAILURE_MS = 30_000;

/**
 * #17783: segundos de espera pela trava solo que ainda cabem nos 10 min do É IA?,
 * descontados a vaga, a 1ª tentativa, a repetição e um pedido à API. `undefined`
 * = não cabe repetir.
 */
export function eiaSoloWaitS(elapsedS: number, codexTimeoutS: number): number | undefined {
  const free = Math.floor(600 - elapsedS - CODEX_SHORT_SLOT_WAIT_S - RETRY_SOLO_MAX_FAILURE_MS / 1000 - codexTimeoutS - 120);
  return free < 0 ? undefined : Math.min(CODEX_SOLO_WAIT_S, free);
}

/** #17783: flags de trava do É IA? (vazio para os outros geradores). */
export function eiaCodexLockArgs(script: string, lastResort: ImageLastResort | undefined, elapsedS: number, codexTimeoutS: number): string[] {
  const wait = lastResort ? eiaSoloWaitS(elapsedS, codexTimeoutS) : undefined;
  return wait === undefined
    ? codexLockArgs(script, undefined, CODEX_SHORT_SLOT_WAIT_S)
    : codexLockArgs(script, "retry-solo", wait);
}

/**
 * Os dois degraus por assinatura do É IA?. #17649: com a API paga ligada o
 * principal é repetido uma vez, e falha ao remontar o prompt da reserva é erro
 * próprio, que não autoriza a API.
 */
export function eiaImageSteps(
  lastResort: ImageLastResort | undefined,
  primaryGenerator: ImageGeneratorName,
  steps: { primary: () => void; preparePrompt: (fb: ImageFallback) => Promise<void>; fallback: (fb: ImageFallback) => void },
  now: () => number = Date.now,
): { runPrimary: () => void | Promise<void>; runFallback: (fb: ImageFallback) => Promise<void> } {
  return {
    // #17783: o Codex já repete no próprio CLI (`--retry-solo`); repetir aqui daria 4 chamadas.
    runPrimary: lastResort && primaryGenerator !== "codex" ? () => retryOnce(steps.primary, { maxFailureMs: EIA_RETRY_MAX_FAILURE_MS, now }) : steps.primary,
    runFallback: async (fb) => {
      try {
        await steps.preparePrompt(fb);
      } catch (e) {
        throw withoutLastResort(e);
      }
      steps.fallback(fb);
    },
  };
}

export function runNode(cmd: string, args: string[]): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // windowsHide (#13559): roda como filho destacado do stage-1-run, sem console.
  // stderr capturado e repassado (#16125): a causa entra no erro e no run-log.
  const r = spawnSync(process.execPath, [cmd, ...args], {
    cwd: ROOT, stdio: ["inherit", "ignore", "pipe"], windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.error || r.status !== 0) {
    // #1373: error generic "Command failed" não diz POR QUE. Detectar causas
    // comuns (missing env vars, exit codes específicos) e re-throw com hint
    // actionable.
    const status = r.status ?? null;
    const tail = stderrTail(r.stderr || r.error?.message || "");
    let hint = tail ? ` — ${tail}` : "";
    if (!tail && (status === 1 || status === 2)) {
      hint =
        " — possíveis causas: gerador de imagem sem login (Codex/agy) ou " +
        "arquivo de prompt sd não existe.";
    }
    throw Object.assign(new Error(
      `[runNode FATAL] ${cmd} exited ${status === null ? "abnormal" : `with code ${status}`}.${hint}`,
    ), { signal: r.signal ?? signalFromExit(r.status) });
  }
}

// Baixa URL pra arquivo via fetch nativo (Node 20+) — substitui curl shell-out.
// Cross-platform sem depender de curl.exe no PATH e sem shell:true.
async function downloadFile(url: string, outPath: string): Promise<void> {
  // User-Agent conforme Wikimedia policy (#217); timeout de 30s evita pendurar Stage 1b.
  const res = await fetch(url, {
    headers: { "User-Agent": "diar.ia.br/1.0 (https://diar.ia.br; diariaeditor@gmail.com)" },
    signal: AbortSignal.timeout(CONFIG.timeouts.wikimediaDownload),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Download ${url} falhou: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(outPath, buf);
}

/**
 * #14304: argv do CLI. `--force` é booleana e lida à parte; as demais são
 * `--key valor`. A ordem do texto de uso (`--force --sd-prompt-text "..."`)
 * fazia o parser antigo engolir `--sd-prompt-text` como valor de `--force`
 * e descartar o texto do editor sem aviso. `--sd-prompt-text` sem valor é
 * recusado em vez de cair na descrição da Wikimedia.
 */
export function parseEiaComposeArgs(argv: string[]): {
  args: Record<string, string>;
  force: boolean;
} {
  const args = parseArgs(argv);
  assertSimpleArgValues(argv, args, ["sd-prompt-text"]);
  return { args, force: argv.includes("--force") };
}

async function main(): Promise<number | void> {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { args, force } = parseEiaComposeArgs(process.argv.slice(2));
  const edition = args.edition;
  if (!edition || !/^\d{6}$/.test(edition)) {
    console.error('Uso: eia-compose.ts --edition AAMMDD [--out-dir <path>] [--force] [--sd-prompt-text "<texto>"]');
    return 1;
  }
  const outDir =
    args["out-dir"] ?? resolve(ROOT, editionDir(edition));
  const internalDir = resolve(outDir, "_internal");
  mkdirSync(internalDir, { recursive: true });

  // #2869: rastreabilidade opcional de COMO `edition` foi escolhida — só o
  // caller mensal (`/diaria-mensal` Etapa 3, via select-eia-edition.ts) passa
  // isso. A composição diária nunca passa --selection (não há seleção entre
  // candidatas), então os campos ficam ausentes no meta como antes (#2869
  // self-review: back-compat preservado, schema trata como .optional()).
  const selectionArg = args["selection"];
  const validSelections = ["criterion", "fallback_last", "manual"] as const;
  if (
    selectionArg !== undefined &&
    !(validSelections as readonly string[]).includes(selectionArg)
  ) {
    console.error(
      `ERRO: --selection deve ser um de ${validSelections.join("|")} (recebi "${selectionArg}")`,
    );
    return 1;
  }
  const selection = selectionArg as (typeof validSelections)[number] | undefined;
  let pctCorrect: number | null | undefined;
  if (args["pct-correct"] !== undefined) {
    if (args["pct-correct"] === "null") {
      pctCorrect = null;
    } else {
      const n = Number(args["pct-correct"]);
      if (!Number.isFinite(n)) {
        console.error(
          `ERRO: --pct-correct deve ser numérico ou "null" (recebi "${args["pct-correct"]}")`,
        );
        return 1;
      }
      pctCorrect = n;
    }
  }

  // Resume-aware (#192): skip se Stage 4 já completo. Re-run faria novo
  // coin flip e quebraria consistência com o que foi aprovado no gate.
  if (!force && isStage4Complete(outDir)) {
    console.error(
      `[eia-compose] Stage 4 já completo em ${outDir}. ` +
        `Re-rodar mudaria o sorteio A/B (#192). Use --force pra regenerar.`,
    );
    const ignoredOverrideWarning = sdPromptOverrideIgnoredWarning(args["sd-prompt-text"], force);
    if (ignoredOverrideWarning) console.error(ignoredOverrideWarning);
    console.log(
      JSON.stringify({
        skipped: true,
        reason: "stage4_already_complete",
        out_dir: outDir,
      }),
    );
    return 0;
  }

  // Partial state guard (#1325): se algum output existe mas Stage 4 não está
  // completo, NÃO regenerar silenciosamente (regeneration trocaria POTD e
  // perdería trabalho parcial). Halt + pedir --force explícito.
  if (!force && isStage4Partial(outDir)) {
    console.error(
      `[eia-compose] Partial state detected em ${outDir} — alguns outputs existem mas não todos.\n` +
        `Re-rodar sem --force perdería trabalho parcial e potencialmente mudaria POTD.\n` +
        `Use --force pra regenerar do zero (vai escolher nova POTD).`,
    );
    console.log(
      JSON.stringify({
        skipped: true,
        reason: "stage4_partial_state",
        out_dir: outDir,
      }),
    );
    return 2;
  }

  // 1. Fetch POTD com eligibility
  // #1417: passa edition pra excluir entries da própria edição em re-runs.
  // Re-rodar eia-compose --force pra mesma edição não pode se auto-conflitar
  // marcando POTDs como already_used que foram só rejeitadas/regeneradas.
  const usedTitles = readUsedTitles(edition);
  const startIso = editionToIso(edition);
  const { image, imageDate, rejections } = await findEligiblePotd(
    startIso,
    usedTitles,
  );

  // 2. Coin flip (#192) — sorteia qual slot (A/B) recebe a foto real e qual recebe a IA.
  // Mantém o exercício "É IA?" cego: nem o leitor nem o nome do arquivo revelam a resposta.
  const sides = chooseSides(Math.random());
  const realFilename = `01-eia-${sides.realSide}.jpg`;
  const iaFilename = `01-eia-${sides.aiSide}.jpg`;

  // 3. Download + crop (real)
  const imageUrl = image.image?.source ?? image.thumbnail?.source;
  if (!imageUrl) {
    throw new Error("POTD sem URL de imagem");
  }
  const rawPath = resolve(outDir, "01-eia-real-raw.jpg");
  await downloadFile(imageUrl, rawPath);
  const realPath = resolve(outDir, realFilename);
  runScript("scripts/crop-resize.ts", [
    rawPath,
    realPath,
    "--width",
    "800",
    "--height",
    "450",
  ]);
  unlinkSync(rawPath);

  // 4. Log used
  // #4258 item 2: "Own work" cru vira "" — vazio omite o <p> de crédito na
  // revelação do jogo (renderEiaMetaHtml, workers/poll/src/index.ts já trata
  // "" como "sem crédito", nenhuma mudança necessária lá pra este caminho).
  const creditRaw = stripHtml(image.credit?.text ?? image.artist?.text ?? "");
  const credit = isOwnWorkOnlyCredit(creditRaw) ? "" : creditRaw;
  // Achado do review consolidado (silent-failure-hunter): eia-log-used.ts
  // grava `data/eia-used.json`, uma trilha de AUDITORIA humana ("que crédito
  // a Wikimedia deu pra essa imagem") — passar o `credit` já suprimido
  // conflaria "Own work" com "genuinamente sem crédito nenhum" (os dois
  // virariam "" no log, indistinguíveis). Log usa o valor CRU de propósito;
  // a supressão só vale pros caminhos voltados ao leitor (01-eia.md,
  // 01-eia-meta.json, revelação do jogo), nunca pra este audit trail.
  runScript("scripts/eia-log-used.ts", [
    "--edition",
    edition,
    "--image-date",
    imageDate,
    "--title",
    image.title ?? "",
    "--credit",
    creditRaw,
    "--url",
    imageUrl,
  ]);

  // 5. Build SD prompt + 6. Backend de imagem → escreve no slot oposto à foto real.
  // Dispatch via platform.config.json > image_generator (#329) — mesmo pattern de
  // scripts/image-generate.ts. Antes hardcodava gemini-image.js, o que fazia
  // o É IA? falhar mesmo com outro backend ativo.
  //
  // #4620: qual texto vira o prompt positivo (pt nativo vs. refetch EN) é
  // decidido por `resolveSdPromptDescription` — ver docstring lá (fecha o
  // risco documentado no #4618/PR #4619 de prompt pt-BR vazando pra
  // comfyui/cloudflare).
  //
  // #4625 item 4: valida o shape via `parsePlatformConfig` (schema Zod), que
  // também recusa gerador pago (#16277).
  const platformCfg = parsePlatformConfig(
    JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")),
  );
  // #16125: gerador do uso "eia" (`image_generator_by_use.eia`, senão o global).
  const imageGenerator = resolveImageGenerator(platformCfg, "eia") as ImageGenerator;
  // #4625 item 1: `sdPromptLocale` viaja no contrato JSON final (abaixo) pro
  // orchestrator saber quando o prompt SD degradou pra pt-BR num backend
  // que precisa de EN — antes só auditável no run-log (logEvent dentro de
  // resolveSdPromptDescription), não visível no caminho que
  // orchestrator-stage-3.md de fato lê.
  const { text: sdDescriptionText, locale: sdPromptLocale } = await resolveSdPromptDescription(
    imageGenerator,
    image,
    imageDate,
    edition,
  );
  // #14269: legenda visual vs. descrição (que às vezes fala do preparo da
  // amostra) vs. override do editor (`--sd-prompt-text`). A fonte usada vai
  // pro stderr (o stdout é o JSON que o orchestrator parseia) e pro contrato
  // JSON final (`sd_prompt_source`).
  const sdPromptOverride = args["sd-prompt-text"];
  const primaryChoice = chooseSdPromptText(sdDescriptionText, image, {
    overrideText: sdPromptOverride,
    englishOnly: backendNeedsEnglishPrompt(imageGenerator),
  });
  // `let`: o fallback do gerador pode reescrever o prompt a partir de outra
  // fonte, e o JSON final reporta a fonte do prompt que de fato gerou a imagem.
  let sdPromptSource: SdPromptSource = primaryChoice.source;
  process.stderr.write(`[eia-compose] info: prompt de imagem do É IA? — fonte do texto: ${sdPromptSource}\n`);
  const sdPrompt = buildSdPrompt(primaryChoice.text);
  // #16032: backend/prompt que de fato geraram a imagem (o fallback sobrescreve).
  let usedBackend: string = effectiveImageBackend(imageGenerator);
  let usedSdPromptPositive = sdPrompt.positive;
  const sdPromptPath = resolve(internalDir, "01-eia-sd-prompt.json");
  writeFileSync(sdPromptPath, JSON.stringify(sdPrompt, null, 2));
  const iaPath = resolve(outDir, iaFilename);
  // #4625 item 3: mesmo helper que o gate "precisa de EN?" de
  // resolveSdPromptDescription usa — nunca mais pode divergir por construção.
  const imageScriptName = resolveImageScriptName(imageGenerator);
  // #9088/#15090/#16125: fallback do gerador do uso quando ele falha (Codex com
  // login expirado, `agy` ausente, deslogado ou sem imagem válida). Falha dos
  // dois segue sendo erro, sem API paga (#16277). O backend que de fato
  // gerou vai para o 01-eia-meta.json (#16032).
  const lastResort = resolveImageLastResort(platformCfg, edition); // #17649
  // #17783: com a API paga à frente, a falha rápida do Codex é repetida sozinha.
  const codexTimeoutS = (platformCfg as { codex?: { timeout_seconds?: number } }).codex?.timeout_seconds ?? 300;
  const lockArgs = (script: string): string[] => eiaCodexLockArgs(script, lastResort, process.uptime(), codexTimeoutS);
  const outcome = await runWithImageFallback({
    lastResort,
    runLastResort: () => {
      const before = readPaidImageUsage(outDir).length;
      try {
        runNode(`scripts/${LAST_RESORT_SCRIPT}`, [
          sdPromptPath, iaPath, "diaria_eia_", PIPELINE_LAST_RESORT_FLAG,
          "--usage-ledger", paidImageLedgerPath(outDir), "--usage-use", "eia",
        ]);
      } finally {
        logPaidImageUsage(outDir, before, { edition, stage: 1, agent: "eia-compose" });
      }
      // #17649: o fallback pode ter reescrito o prompt; o arquivo em disco é o usado.
      usedSdPromptPositive = (JSON.parse(readFileSync(sdPromptPath, "utf8")) as { positive: string }).positive;
    },
    onLastResort: (causes) => {
      console.error(`eia-compose: todos os geradores por assinatura falharam — último recurso: API paga do Google. ${causes.join(" | ")}`);
    },
    generator: effectiveImageBackend(imageGenerator),
    fallback: resolveImageFallbackForUse(platformCfg, "eia"),
    onFallback: (fb, e) => {
      const agyVersion = effectiveImageBackend(imageGenerator) === "antigravity" ? knownAgyVersion() : undefined; // #17705
      const { note, details } = generatorFailureLog(effectiveImageBackend(imageGenerator), e); // #17893
      const failed = `${imageGenerator}${agyVersion ? ` (agy ${agyVersion})` : ""} falhou${note ? ` (${note})` : ""}`;
      console.error(`eia-compose: ${failed} (${(e as Error).message}) — fallback: ${fb}`);
      logEvent({ edition, stage: 1, agent: "eia-compose", level: "warn", message: `${failed}, fallback para ${fb}`, details });
    },
    ...eiaImageSteps(lastResort, effectiveImageBackend(imageGenerator), {
      primary: () => runNode(imageScriptName, [sdPromptPath, iaPath, "diaria_eia_", ...lockArgs(imageScriptName)]),
      // #9110 item 5 / #4620: o prompt foi resolvido pro gerador primário (multilíngue, pode
      // estar em pt-BR). Fallback comfyui/cloudflare precisa de EN — re-resolve
      // a descrição pro backend do fallback antes de gerar.
      preparePrompt: async (fb) => {
        const fbChoice = await resolveFallbackSdPromptChoice(
          fb,
          primaryChoice,
          sdPromptLocale,
          image,
          imageDate,
          edition,
          sdPromptOverride,
        );
        if (fbChoice.reResolved) {
          sdPromptSource = fbChoice.source;
          process.stderr.write(`[eia-compose] info: prompt do fallback ${fb} — fonte do texto: ${fbChoice.source}\n`);
          const fbPrompt = buildSdPrompt(fbChoice.text);
          writeFileSync(sdPromptPath, JSON.stringify(fbPrompt, null, 2));
          usedSdPromptPositive = fbPrompt.positive;
        }
      },
      // #9110 item 5: mapa único compartilhado com image-generate.ts.
      fallback: (fb) => runNode(`scripts/${IMAGE_FALLBACK_SCRIPTS[fb]}`, [sdPromptPath, iaPath, "diaria_eia_", ...lockArgs(IMAGE_FALLBACK_SCRIPTS[fb])]),
    }),
  }).catch((e: unknown) => {
    console.error(`eia-compose: ${noPaidFallbackMessage(effectiveImageBackend(imageGenerator), resolveImageFallbackForUse(platformCfg, "eia"), lastResort)}`);
    throw e;
  });
  usedBackend = outcome.backend; // #16032: só depois do gerador (ou do fallback) ter gerado de fato

  // 7. Write 01-eia.md (frontmatter + corpo + opcional resultado da edição anterior #107)
  //
  // #4618: `fetchPotd` já pede a description em `pt` (ver comentário na
  // função) — quando a Wikimedia responde com `description.lang === "pt"`,
  // a frase E os links de `description.html` já chegam nativos em pt, apontando
  // pra pt.wikipedia.org (pickSubjectWikipediaLink cobre esse formato desde
  // #4618). Nesse caso `ptLabel`/`ptWikipediaUrl`/`translatedSentence` ficam
  // `null` de propósito: `buildCreditLine` cai no próprio fallback interno
  // (`subj` recomputado a partir de `image.description.html`), que já produz
  // o resultado correto sem tradução nem lookup de langlinks nenhum.
  //
  // O caminho antigo (#337 langlinks + #480 Gemini) só roda no fallback —
  // `!isPtDescription(image)`. Loga em stderr toda vez que dispara (abaixo),
  // pra a nota de "cobertura pt não é garantida" em fetchPotd ficar
  // verificável ao longo do tempo, não só uma suposição.
  const sourceIsPt = isPtDescription(image);
  if (!sourceIsPt) {
    process.stderr.write(
      `[eia-compose] info: description.lang="${image.description?.lang ?? "ausente"}" (!= "pt") — ` +
        "usando fallback Gemini+langlinks (#4618).\n",
    );
  }
  const subj = pickSubjectWikipediaLink(image.description?.html, image.title);
  // #4618 (achado do review consolidado, silent-failure-hunter): antes desta
  // PR, `subj === null` só acontecia quando `description.html` genuinamente
  // não tinha link nenhum (caso raro/legítimo). Desde que pt virou o locale
  // PRIMÁRIO, `description.html` vem preenchido pra praticamente toda
  // edição — se `pickSubjectWikipediaLink` retornar null MESMO com html
  // presente, é sinal de que o regex (só aceita en|pt.wikipedia.org) não bate
  // com o shape real da resposta (ex: Wikimedia mudar pra link
  // protocol-relative ou subdomínio mobile) — sem este warn, o crédito
  // degradaria pra texto plano sem link, edição após edição, silenciosamente.
  if (image.description?.html && !subj) {
    process.stderr.write(
      "[eia-compose] warn: description.html não vazio mas nenhum link " +
        `en/pt.wikipedia.org extraído (lang="${image.description?.lang ?? "ausente"}") — ` +
        "crédito vai sair sem link de subject.\n",
    );
  }
  // `subjectEnUrl`: nome herdado do formato pré-#4618 (só existia o caminho
  // en) — no fallback (`!sourceIsPt`) normalmente é mesmo um en.wikipedia.org
  // (a Wikimedia cai pra EN quando não tem pt), mas tecnicamente pode ser
  // pt.wikipedia.org também (o regex de pickSubjectWikipediaLink aceita os
  // dois desde #4618). Isso é inofensivo: getPtLabel/findPtWikipediaUrl abaixo
  // assumem um en.wikipedia.org e, se receberem um pt.wikipedia.org por essa
  // via, simplesmente não encontram langlink e retornam null (fail-soft) —
  // `subjectWikipediaUrl` mais abaixo cai pro próprio `subj?.url`, que já
  // era pt e portanto correto.
  const subjectEnUrl = sourceIsPt ? null : subj?.url ?? null;
  let ptLabel: string | null = null;
  let ptWikipediaUrl: string | null = null;
  if (subjectEnUrl) {
    try {
      [ptLabel, ptWikipediaUrl] = await Promise.all([
        getPtLabel(subjectEnUrl),
        findPtWikipediaUrl(subjectEnUrl),
      ]);
    } catch (e) {
      // #996: tradução opcional — fallback silencioso EN, mas log warn pra
      // editor saber que algo falhou (debug vai mais rápido).
      process.stderr.write(
        `[eia-compose] warn: getPtLabel/findPtWikipediaUrl falhou (${(e as Error).message}); mantendo EN\n`,
      );
    }
  }
  // #480: traduzir firstSentence EN → pt-BR via Gemini Flash antes de buildCreditLine.
  // Fallback silencioso: se GEMINI_API_KEY ausente ou Gemini falhar, usa texto EN original.
  // #4619 item 2: gate (`!sourceIsPt` → chama Gemini; `sourceIsPt` → nunca)
  // extraído pra `resolveTranslatedSentence`, testável sem depender de
  // `main()` — ver docstring lá pro porquê.
  const translatedSentence = await resolveTranslatedSentence(sourceIsPt, resolveDescriptionText(image));
  const creditLine = buildCreditLine(image, { ptLabel, ptWikipediaUrl, translatedSentence });
  // #3984: frase de descrição em texto plano (sem markdown/links) — mesma
  // fonte que buildCreditLine usa internamente pra montar `sentence`
  // (traduzida pt-BR quando disponível, fallback EN), mas separada aqui pra
  // gravar em 01-eia-meta.json e viajar pipeline→KV→revelação do jogo (o
  // creditLine acima é só pro corpo de 01-eia.md, nunca chega no Worker).
  const descriptionSentence =
    translatedSentence ?? firstSentence(stripHtml(resolveDescriptionText(image) ?? ""));
  const prevStats = readPrevPollStats(outDir);
  const prevResultLine = buildPrevResultLine(prevStats);
  const mdPath = resolve(outDir, "01-eia.md");
  writeFileSync(mdPath, buildEiaMd(sides, creditLine, prevResultLine));

  // #4258 item 3: persiste o mínimo necessário pra `buildCreditLine` ser
  // re-invocada DEPOIS (Stage 3 do orchestrator, passo de humanizador+Clarice
  // sobre `descriptionSentence`) sem precisar refazer a chamada Wikimedia
  // (subject/pt-BR label) nem a tradução Gemini — ver
  // scripts/apply-eia-description.ts, que lê este arquivo pra regerar a
  // linha de crédito com a frase JÁ corrigida, mantendo 01-eia.md e
  // 01-eia-meta.json sincronizados (mesma fonte, nunca divergem).
  writeFileSync(
    resolve(internalDir, "01-eia-compose-context.json"),
    JSON.stringify({ image, ptLabel, ptWikipediaUrl }, null, 2) + "\n",
  );

  // 8. Write meta JSON
  // #256: artist_url + subject_wikipedia_url + license_url extraídos do
  // html field (não mais null silencioso). Editor não precisa adicionar à mão.
  const artistUrl =
    extractCommonsUserUrl(image.artist?.html) ??
    extractFirstHref(image.artist?.html) ??
    extractCommonsUserUrl(image.artist?.text ?? image.credit?.text);
  // #4618: no caminho comum (sourceIsPt) `ptWikipediaUrl`/`subjectEnUrl` ficam
  // null (não passamos pelo lookup de langlinks) — o link pt já foi extraído
  // direto de `description.html` em `subj`, calculado mais acima.
  // #4619 item 3: fallback chain extraída pra `resolveSubjectWikipediaUrl`,
  // testável nos 3 casos sem depender de `main()` — ver docstring lá.
  const subjectWikipediaUrl = resolveSubjectWikipediaUrl(ptWikipediaUrl, subjectEnUrl, subj?.url);
  const meta: EiaMeta = {
    edition,
    composed_at: new Date().toISOString(),
    ai_image_file: iaFilename,
    real_image_file: realFilename,
    ai_side: sides.aiSide,
    ...resolveAiImageProvenance(usedBackend, platformCfg), // #16032
    sd_prompt_positive: usedSdPromptPositive,
    wikimedia: {
      title: image.title ?? "",
      image_url: imageUrl,
      credit,
      artist_url: artistUrl,
      subject_wikipedia_url: subjectWikipediaUrl,
      license_url: image.license?.url ?? null,
      image_date_used: imageDate,
      // #3984: omite o campo por completo quando vazio, em vez de gravar ""
      // ruidoso — mesma disciplina do `selection`/`pct_correct` (#2869) logo
      // abaixo (spread condicional preserva 01-eia-meta.json idêntico ao
      // formato pré-#3984 quando não há descrição).
      ...(descriptionSentence ? { description: descriptionSentence } : {}),
    },
    // #2869: só grava quando o caller informou (mensal) — omitir os campos
    // por completo na composição diária, em vez de escrever undefined/null
    // ruidoso, mantém 01-eia-meta.json idêntico ao formato pré-#2869.
    ...(selection !== undefined ? { selection } : {}),
    ...(pctCorrect !== undefined ? { pct_correct: pctCorrect } : {}),
  };
  const metaPath = resolve(internalDir, "01-eia-meta.json");
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");

  // #927: gabarito também gravado em sidecar JSON dedicado. Drive strippa
  // YAML frontmatter no round-trip Markdown → Doc → Markdown, então
  // gabarito fica num arquivo que sobrevive (binário, em _internal/).
  // Defensive: realSide é tipado mas se vier "" ou null por bug upstream,
  // mapping silenciosamente vira ambos="ia" — falhar loud em vez disso.
  if (sides.realSide !== "A" && sides.realSide !== "B") {
    throw new Error(
      `eia-compose: sides.realSide deve ser "A" ou "B", recebido: ${JSON.stringify(sides.realSide)}`,
    );
  }
  const aMapping: "real" | "ia" = sides.realSide === "A" ? "real" : "ia";
  const bMapping: "real" | "ia" = sides.realSide === "B" ? "real" : "ia";
  writeEiaAnswerSidecar(outDir, edition, { A: aMapping, B: bMapping });
  const answerPath = eiaAnswerSidecarPath(outDir);

  // Output JSON pra orchestrator
  console.log(
    JSON.stringify({
      out_md: mdPath,
      out_real: realPath,
      out_ia: iaPath,
      out_meta: metaPath,
      out_answer: answerPath,
      ai_side: sides.aiSide,
      image_title: image.title ?? "",
      image_credit: credit,
      image_date_used: imageDate,
      rejections,
      // #4625 item 1: sinal de fallback do prompt SD, mesmo tratamento de
      // `rejections[]` — orchestrator-stage-3.md reporta quando vier
      // "pt_fallback" (ver docstring de resolveSdPromptDescription).
      sd_prompt_locale: sdPromptLocale,
      // #14269: de onde veio o texto do prompt positivo.
      sd_prompt_source: sdPromptSource,
    }),
  );
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "eia-compose.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  // #9911: main() devolve o código (1 uso, 0 skip, 2 estado parcial) e
  // runCli grava process.exitCode — process.exit() logo depois do fetch do
  // POTD/Wikipedia sai 127 no Windows. onError mantém o formato do runMain.
  runCli(main, {
    onError: (e) => {
      console.error("[error]", e instanceof Error ? e.message : String(e));
      if (e instanceof Error && e.stack) console.error(e.stack);
    },
  });
}
