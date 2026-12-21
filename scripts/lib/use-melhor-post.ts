/**
 * use-melhor-post.ts (#9568)
 *
 * 4º post social diário: o item de MAIOR `score` da seção USE MELHOR vira um
 * post próprio (além de D1/D2/D3) em LinkedIn página, Facebook, Instagram
 * (carrossel tipográfico de N slides), Threads e X — num slot único, igual nas
 * 5 redes. Decisões do editor (04/10/2026) no corpo da #9568.
 *
 * ── Ligada/desligada pelo slot `use_melhor_time` ──────────────────────────
 * O horário (`publishing.social.use_melhor_time`) foi fixado em 08:00 BRT
 * pelo editor em 04/10/2026 (comentário `decisao-editor` na #9568) e movido
 * para 07:45 em 05/10/2026 (15min antes da hora cheia); desde 25/11/2026 é
 * 09:00, na grade fixa que encerrou o teste rotativo do #10305. Se a
 * chave voltar a ficar ausente/`null` em
 * `platform.config.json`, TODA a feature fica desligada: o Stage 2 não pede
 * a seção `## um` aos writers, o Stage 3 não gera cards, o Stage 4 mostra só
 * a linha "4º post desligado" e nada é agendado. O fluxo de D1/D2/D3 é o de
 * sempre, byte a byte. A chave vive em `publishing.social` (a issue escreve
 * `publishing.socials`, mas a chave real do config é `social` — é lá que já
 * moram `fallback_schedule` e `timezone`).
 *
 * ── Qual item ──────────────────────────────────────────────────────────────
 * O de maior `score` entre os USE MELHOR RENDERIZADOS na edição final
 * (`02-reviewed.md`). No Stage 2 o `02-reviewed.md` ainda não existe (os
 * social agents rodam em paralelo com o writer), então a 1ª seleção usa o
 * `use_melhor` de `01-approved-capped.json` — que é exatamente o que o
 * `stitch-newsletter.ts` renderiza. Os Stages 4/5 re-selecionam contra o
 * `02-reviewed.md` final e acusam divergência (editor mexeu na seção no gate).
 * Score vem sempre do JSON aprovado: item que o editor colou à mão no
 * `02-reviewed.md`, sem entrada no JSON, não tem score e não é elegível.
 *
 * ── A escolha gravada vale enquanto o item estiver na edição (#9592) ──────
 * O maior score só decide a 1ª escolha. Depois de gravada em
 * `_internal/use-melhor-post.json` — e o `## um` escrito pra ela —, os
 * Stages 4/5 só exigem que o item ESCOLHIDO continue renderizado no USE
 * MELHOR final. Edição 261005: o editor trocou o item à mão (preferiu um
 * passo a passo de score 60 a um de 62) e os 5 canais pularam o 4º post
 * porque a re-seleção por score apontava o outro. Item de score maior na
 * edição final vira só nota informativa no gate; pular continua reservado ao
 * caso em que o item escolhido saiu da edição (o texto falaria de um link que
 * o leitor não vê).
 *
 * ── Tutorial de recurso em descontinuação (#9599) ─────────────────────────
 * A seleção do Stage 2 aceita um filtro de exclusão (`selectUseMelhorItem`
 * `opts.exclude`); o CLI passa o casamento contra notícias de descontinuação
 * das últimas edições (`use-melhor-discontinued.ts`). Item excluído nunca vira
 * o 4º post, mas continua no USE MELHOR (quem tira da edição é o editor).
 *
 * ── Fail-soft ──────────────────────────────────────────────────────────────
 * Sem item elegível → `item: null` + `reason`, o 4º post é pulado com aviso
 * no gate. Nada aqui lança por falta de item: a edição nunca bloqueia por
 * causa do 4º post.
 */

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseSections } from "./newsletter-parse.ts";

/** Id da seção do 4º post em `03-social.md` (`## um`) — definido no módulo folha. */
export { USE_MELHOR_POST_ID } from "./use-melhor-slide-files.ts";
import { USE_MELHOR_POST_ID } from "./use-melhor-slide-files.ts";
import { formatCivilDate, publishDateForEdition, resolveDailyPostTime } from "./social-schedule-rotation.ts";
import { clearedDailyPostTimes } from "./diaria/vertical-social-clearance.ts";
import { isNoVideoEdition } from "./diaria/d1-no-video.ts"; // #15025
import { editionDir as editionDirFor } from "./edition-paths.ts";

/** `utm_content` próprio do 4º post — mede separado dos destaques. Definido em
 * `shared/utm-registry.ts` desde o #13998; reexportado aqui para os
 * importadores existentes. */
export { USE_MELHOR_UTM_CONTENT } from "./shared/utm-registry.ts";
import { USE_MELHOR_UTM_CONTENT } from "./shared/utm-registry.ts";

/**
 * Os publicadores do Stage 5 (LinkedIn página/Facebook/Instagram/Threads/X)
 * despacham o `## um` desde o PR de Stage 5 da #9568 — ver
 * `scripts/lib/use-melhor-dispatch.ts`. O LinkedIn PESSOAL (vjpixel) não recebe
 * mais o `## um` (aposentado, #11398 — nem automático nem lembrete no Stage 6).
 */
export const USE_MELHOR_STAGE5_DISPATCH_IMPLEMENTED = true;

/**
 * Menção à marca/URL no `## um` (#9628): mesma regra de
 * `main_post_mentions_diaria(_url)` (#595) — "Diar.ia" ou "diar.ia.br". O
 * Stage 5 pula o 4º post quando casa; o gate do Stage 4 avisa antes (#9756).
 * Fonte única pros dois — nunca duplicar a regex.
 */
export const USE_MELHOR_BRAND_RE = /\bdiar\.ia\b/i;

/** Pure: o texto do `## um` cita a marca/URL (→ 4º post pulado no Stage 5)? */
export function useMelhorUmMentionsBrand(text: string | null | undefined): boolean {
  return !!text && USE_MELHOR_BRAND_RE.test(text);
}

/** Linha do gate/preview enquanto o slot não foi definido. */
export const USE_MELHOR_DISABLED_LABEL = "4º post desligado (use_melhor_time não definido)";

/** Arquivo de estado escrito no Stage 2 pelo seletor. */
export function useMelhorPostStatePath(editionDir: string): string {
  return resolve(editionDir, "_internal", "use-melhor-post.json");
}

/**
 * #9871: texto COMPLETO da fonte do item (sem o corte de `USE_MELHOR_BODY_MAX_CHARS`),
 * relativo ao diretório da edição. Os social agents não têm WebFetch — é este
 * arquivo que eles leem pro `## um`, como os `fact-check-sources/d{N}.txt` dos destaques.
 */
export const USE_MELHOR_SOURCE_TEXT_REL = "_internal/use-melhor-source.txt";

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface UseMelhorPostConfigState {
  enabled: boolean;
  /**
   * "HH:MM" (BRT) quando `enabled`; `null` caso contrário. Com `edition`
   * informado e o teste rotativo (#10305) ativo no dia, é o horário
   * ROTACIONADO (o mesmo que `computeScheduledAt` agenda), e `baseTime` guarda
   * o fixo `use_melhor_time`.
   */
  time: string | null;
  /** #10305: horário fixo quando `time` veio da rotação; ausente caso contrário. */
  baseTime?: string;
  /**
   * #10443: dia de PUBLICAÇÃO (AAAA-MM-DD) cuja rotação deu `time` — presente
   * junto com `baseTime`. É a edição + `day_offset` (o do config, ou o
   * `dayOffsetOverride` quando o chamador conhece o `--day-offset` manual).
   */
  publishDate?: string;
  /** Por que está desligado — sempre presente quando `enabled === false`. */
  reason?: string;
}

/**
 * Pure: lê `publishing.social.use_melhor_time` do config já parseado.
 *
 * Desligado quando: chave ausente/`null`/vazia (estado default — slot ainda
 * não medido); valor fora do formato `HH:MM`; ou valor igual a um dos slots
 * de destaque (`fallback_schedule.d{1,2,3}_time`) — a #9568 pede um slot
 * FORA dos atuais, e cair em cima de um deles publicaria 2 posts no mesmo
 * minuto em cada rede.
 */
export function useMelhorPostConfigState(
  config: unknown,
  edition?: string,
  /** #10443: `--day-offset` manual do Stage 5, quando o chamador o conhece — vence o do config. */
  dayOffsetOverride?: number,
  /** #15025: edição sem vídeo (`_internal/no-video.json`) — o horário exibido não desvia do vertical. */
  noVideo?: boolean,
): UseMelhorPostConfigState {
  const social = (config as { publishing?: { social?: Record<string, unknown> } } | null)?.publishing?.social;
  const raw = social?.use_melhor_time;
  if (raw === undefined || raw === null || raw === "") {
    return { enabled: false, time: null, reason: USE_MELHOR_DISABLED_LABEL };
  }
  if (typeof raw !== "string" || !HHMM_RE.test(raw.trim())) {
    return {
      enabled: false,
      time: null,
      reason: `4º post desligado (use_melhor_time inválido: ${JSON.stringify(raw)} — esperado "HH:MM")`,
    };
  }
  const time = raw.trim();
  const fallback = (social?.fallback_schedule ?? {}) as Record<string, unknown>;
  const clash = (["d1_time", "d2_time", "d3_time"] as const).find((k) => fallback[k] === time);
  if (clash) {
    return {
      enabled: false,
      time: null,
      reason: `4º post desligado (use_melhor_time ${time} colide com fallback_schedule.${clash} — escolha um slot fora dos destaques)`,
    };
  }
  // #10305 (self-review #10417 finding 1): superfície de exibição com a edição
  // em mãos mostra o horário rotacionado do dia, não o fixo. Rotação malformada
  // lança aqui também — mas o agendamento (computeScheduledAt) lança igual.
  // #10443: o `--day-offset` manual (quando conhecido) muda o dia de publicação
  // e, com ele, o horário rotacionado — mesma conta do registro dos publicadores.
  const publishDate = edition ? publishDateForEdition(edition, social, dayOffsetOverride) : null;
  if (publishDate) {
    const r = resolveDailyPostTime(social, publishDate, "um");
    // #12748: o horário exibido é o do agendamento, já desviado do vertical.
    const cleared = clearedDailyPostTimes(config, publishDate, edition as string, { noVideo: noVideo === true })?.um;
    const shown = cleared?.shifted && cleared.time ? cleared.time : r.time;
    if ((r.source === "rotation" || cleared?.shifted) && shown && shown !== time) {
      return { enabled: true, time: shown, baseTime: time, publishDate: formatCivilDate(publishDate) };
    }
  }
  return { enabled: true, time };
}

/**
 * Lê `platform.config.json` de `rootDir` e devolve o estado. Config ilegível = desligado.
 * `edition` (AAMMDD, opcional): aplica o teste rotativo do dia ao `time` (#10305).
 * #15025: com `edition`, lê o marcador sem vídeo em `{rootDir}/data/editions/{AAMM}/{AAMMDD}`
 * (o mesmo que os publicadores leem): sem vídeo, o horário exibido não desvia do vertical.
 */
export function loadUseMelhorPostConfigState(
  rootDir: string,
  edition?: string,
  dayOffsetOverride?: number,
): UseMelhorPostConfigState {
  const path = resolve(rootDir, "platform.config.json");
  try {
    const noVideo = edition !== undefined && /^\d{6}$/.test(edition) && isNoVideoEdition(resolve(rootDir, editionDirFor(edition)));
    return useMelhorPostConfigState(JSON.parse(readFileSync(path, "utf8")), edition, dayOffsetOverride, noVideo);
  } catch (err) {
    return {
      enabled: false,
      time: null,
      reason: `4º post desligado (platform.config.json ilegível: ${(err as Error).message})`,
    };
  }
}

export interface UseMelhorCandidate {
  url: string;
  title: string;
  summary: string;
  score: number;
  /**
   * Título da capa do carrossel (#9600), opcional — o editor pode gravar à mão
   * em `_internal/use-melhor-post.json`. Ver `resolveUseMelhorCoverTitle`.
   */
  cover_title?: string;
  /**
   * #14720: `"auto-pt"` quando `cover_title` foi traduzido pela pipeline
   * (`ensureUseMelhorCoverTitlePt`), não escrito pelo editor. Ausente = manual.
   */
  cover_title_source?: typeof USE_MELHOR_COVER_TITLE_AUTO_PT;
  /**
   * #14720: título automático (inglês) de que a tradução `auto-pt` partiu. A
   * tradução só vale enquanto o título automático for este: editor que muda o
   * título no gate invalida a tradução velha sem precisar apagá-la.
   */
  cover_title_from?: string;
  /** #9585: passos do tutorial extraídos da fonte, na ordem. Ausente = fonte sem passos (formato atual). */
  steps?: string[];
  /** #9585: trecho do corpo da fonte (contexto pro writer; nunca fonte de fatos além dos passos). */
  body?: string;
  /**
   * #9871: `USE_MELHOR_SOURCE_TEXT_REL` quando o texto completo da fonte DESTE item
   * foi gravado. Ausente = fetch falhou (ou estado anterior ao #9871); o writer segue com
   * `title`/`summary`/`steps`/`body`.
   */
  source_text_path?: string;
  /**
   * #13849: bucket do pool de onde o item veio quando NÃO é o `use_melhor`
   * (ex.: `radar`, item movido para o USE MELHOR no gate). Ausente = bucket
   * `use_melhor`. Também presente no item que já está no bucket `use_melhor`
   * mas foi movido para lá por `move-pool-item.ts` (`moved_from`, #13878).
   * Na disputa por score o item desse bucket compete com o score
   * limitado ao maior score do bucket `use_melhor` e perde o empate
   * (`comparableUseMelhorScore`): as escalas do scorer não são comparáveis
   * entre buckets (o RADAR chega a 105).
   */
  pool_bucket?: string;
}

const STEP_LINE = /^(?:(?:passo|etapa|step)\s*(\d{1,2})\b\s*[:.)\-–—]?\s*|(\d{1,2})\s*[.)]\s+)(.{3,})$/i;

/**
 * #10276: verbos de ação no imperativo (PT "você" + EN) que abrem um passo de
 * tutorial. Comparação sem acento e em minúsculas. Infinitivo ("Ter conta",
 * "Enviar até 30/10") de propósito NÃO entra — é o formato típico de
 * requisito/prazo, que não deve virar passo.
 */
const IMPERATIVE_VERBS = new Set(
  (
    "abra acesse adicione ajuste anote aperte arraste ative autorize baixe busque cadastre calcule carregue clique cole " +
    "compare compartilhe configure confirme conecte copie crie defina descreva desative digite edite entre envie escolha " +
    "escreva estime execute experimente explique exporte faca gere habilite importe informe insira inicie instale leia " +
    "liste marque mude navegue organize peca pergunte pesquise preencha pressione procure publique registre revise rode " +
    "salve selecione separe some teste toque troque use va verifique volte " +
    "add ask check choose click compare configure connect copy create define describe disable download drag edit enable " +
    "enter export find follow generate give go import insert install launch list log make navigate open paste pick press " +
    "review run save search select send set sign start tap test try turn type update upload use visit write"
  ).split(/\s+/),
);

/**
 * #10352: palavras da lista acima que, no início de um item, muitas vezes NÃO
 * são verbo — "entre" (preposição: "Entre 18 e 29 anos"), "peca" ("peça" sem
 * acento, substantivo), e "use/set/list/test/type/make" (substantivos em
 * inglês: "Use cases", "List of tools"). Só contam como imperativo seguidas de
 * um objeto plausível (`AMBIGUOUS_NOT_OBJECT`). "entre" e "some" (determinante
 * em inglês: "Some users...") exigem a palavra seguinte de uma lista fechada
 * (`STRICT_NEXT`): "Entre no site", "Some o custo".
 */
const AMBIGUOUS_IMPERATIVES = new Set(["entre", "some", "peca", "use", "set", "list", "test", "type", "make"]);
/** Palavra seguinte que denuncia leitura NÃO-verbal da palavra ambígua. */
const AMBIGUOUS_NOT_OBJECT = new Set([
  "of", "cases", "case", "results", "result", "and", "or", "de", "do", "da", "dos", "das", "e", "ou",
]);
/** Palavra seguinte obrigatória para "entre"/"some" contarem como imperativo. */
const STRICT_NEXT: Record<string, Set<string>> = {
  entre: new Set(["no", "na", "nos", "nas", "em", "num", "numa", "com", "pelo", "pela"]),
  some: new Set(["o", "a", "os", "as", "um", "uma", "todos", "todas", "esse", "essa", "esses", "essas", "seu", "sua", "seus", "suas"]),
};

/**
 * Sinal de tutorial num cabeçalho logo antes da lista (#10276). "Como" só no
 * início da linha ("Como configurar..."), pra não casar prosa ("como resultado").
 * #10352: "passos"/"steps" soltos casavam "Próximos passos" antes de um roadmap —
 * agora só "N passos"/"N steps" ou o cabeçalho que ABRE com "Passos"/"Steps".
 */
const TUTORIAL_HEADING =
  /^[#*_\s]*como\b|passo[\s-]+a[\s-]+passo|step[\s-]+by[\s-]+step|\bhow\s+to\b|\btutorial\b|\binstru[cç][oõ]es\b|\binstructions\b|\b\d{1,2}\s+(?:passos|steps)\b|^[#*_\s]*(?:passos|steps)\b/i;

function foldAccents(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Pure (#10276): o item abre com verbo de ação no imperativo? */
export function startsWithImperative(item: string): boolean {
  const folded = foldAccents(item.replace(/^[\s*_"“'`\[(]+/, ""));
  const first = folded.match(/^[a-z]+/);
  if (first === null || !IMPERATIVE_VERBS.has(first[0])) return false;
  if (!AMBIGUOUS_IMPERATIVES.has(first[0])) return true;
  // #10352: palavra ambígua só é verbo se vier seguida de objeto ("Use o atalho",
  // "Entre no site"); número, pontuação, fim de item ou "of/de/e" → não é.
  const next = folded.slice(first[0].length).match(/^[\s*_]+([a-z]+)/);
  if (next === null || AMBIGUOUS_NOT_OBJECT.has(next[1])) return false;
  const strict = STRICT_NEXT[first[0]];
  return strict === undefined || strict.has(next[1]);
}

interface StepRun {
  items: string[];
  /** Todos os itens vieram marcados "Passo/Etapa/Step N" (sinal explícito de tutorial). */
  explicit: boolean;
  /** Até 2 linhas não-vazias antes do 1º item (candidatas a cabeçalho). */
  before: string[];
}

/**
 * #14726: lista "curta" — até este número de passos, a lista pode ser só a
 * mecânica de um sub-trecho do guia (ex.: "Allow access" no guia do dot).
 */
export const USE_MELHOR_SUBSECTION_MAX_STEPS = 4;


/** #16078: cabeçalho de FAQ logo antes da lista ("FAQ", "Perguntas frequentes", "Dúvidas comuns"). */
const FAQ_HEADING =
  /\bfaq\b|\bperguntas?\s+(?:frequentes|comuns|mais\s+comuns)\b|\bd[uú]vidas\s+(?:frequentes|comuns)\b|\bfrequently\s+asked\b/i;

/** #16078: o item é uma pergunta (termina em "?", ignorando aspas/negrito de fechamento). */
function endsWithQuestionMark(item: string): boolean {
  return /\?[\s*_"”'’)\]]*$/.test(item.trim());
}

/**
 * Pure (#16078): a lista numerada é um FAQ, não passos — cabeçalho curto de FAQ
 * antes dela, ou a maioria dos itens é pergunta ("?"). Passo de tutorial é
 * instrução; só um item ou outro vira pergunta retórica ("Pronto?").
 */
function isFaqRun(run: StepRun): boolean {
  if (run.before.some((l) => l.length <= 80 && FAQ_HEADING.test(l))) return true;
  const questions = run.items.filter(endsWithQuestionMark).length;
  return questions * 2 > run.items.length;
}

/**
 * Pure (#10276): a lista numerada é um tutorial, não um sumário/lista de
 * requisitos/etapas de inscrição? Basta um sinal:
 *   - todos os itens marcados "Passo N"/"Etapa N"/"Step N";
 *   - um cabeçalho curto logo antes ("Passo a passo", "Como ...", "How to",
 *     "Tutorial", "Instruções");
 *   - a maioria dos itens abre com verbo de ação no imperativo ("Abra",
 *     "Clique", "Copie", "Open"...).
 */
function isTutorialRun(run: StepRun): boolean {
  if (run.explicit) return true;
  // #16078: lista numerada de FAQ (perguntas) não é tutorial, mesmo que um
  // cabeçalho próximo case com TUTORIAL_HEADING ("Como ..."), e mesmo que seja
  // a mais longa da página (261222: as 6 perguntas venceram os passos reais).
  if (isFaqRun(run)) return false;
  if (run.before.some((l) => l.length <= 80 && TUTORIAL_HEADING.test(l))) return true;
  const verbs = run.items.filter(startsWithImperative).length;
  return verbs * 2 > run.items.length;
}

/**
 * #13976: linha curta que abre uma subdivisão numerada do guia — "Exercise 5: Trace
 * an Approval", "Exercício 2", "Módulo 3 — ...", "Part 1", "Lab 4". É o H2/H3 da
 * página depois do strip de tags (`htmlToText` põe cada cabeçalho numa linha).
 * "Passo/Etapa/Step N" fica de fora: é o próprio passo do tutorial (`STEP_LINE`).
 */
const SUB_EXERCISE_HEADING =
  /^(?:exerc[ií]cios?|exercises?|m[oó]dulos?|modules?|li[cç][aã]o|lessons?|aulas?|labs?|laborat[oó]rio|desafios?|challenges?|partes?|parts?|cap[ií]tulos?|chapters?)\s*(\d{1,2})\b(?:\s*[:.)\-–—]|\s*$)/i;
const SUB_EXERCISE_HEADING_MAX_CHARS = 80;

/**
 * Pure (#13976): quantos cabeçalhos de subdivisão numerada DISTINTOS (por número)
 * o texto tem. Menção solta no corpo ("Import the Exercise 1 template") não conta:
 * só linha curta que COMEÇA pelo rótulo + número e é seguida de separador ou fim.
 */
export function countSubExerciseHeadings(text: string): number {
  const seen = new Set<number>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.length > SUB_EXERCISE_HEADING_MAX_CHARS) continue;
    const m = line.match(SUB_EXERCISE_HEADING);
    if (m) seen.add(Number(m[1]));
  }
  return seen.size;
}

/**
 * Pure (#9585): extrai os passos numerados do texto da fonte, na ordem.
 * Aceita "Passo 1: ...", "Etapa 2 ...", "Step 3 ..." e "1. ..."/"1) ...".
 * Só devolve uma sequência que comece em 1 e seja consecutiva (>=2 passos) —
 * numeração solta (ano, ranking) não vira passo. Sem passos → `[]`.
 *
 * #10276: só conta lista que tenha sinal de TUTORIAL (`isTutorialRun`) — lista
 * numerada de requisitos, prazos ou sumário não vira `steps`, senão o
 * `## um` sai em formato lista com passos inventados (o que o #10246 evita).
 *
 * #16078: lista numerada de FAQ (maioria dos itens termina em "?", ou cabeçalho
 * de FAQ/Perguntas frequentes antes) nunca é tutorial, mesmo sendo a mais longa.
 *
 * #13976: página com 2+ cabeçalhos "Exercise N"/"Módulo N"/"Parte N"
 * (`countSubExerciseHeadings`) → `[]`. Cada lista ali é a mecânica de um
 * sub-exercício (guia do n8n, edição 261126: 8 passos, todos do Exercício 5),
 * e nenhuma cobre o guia inteiro.
 *
 * #14726: lista CURTA (até `USE_MELHOR_SUBSECTION_MAX_STEPS` passos) num guia
 * com 2+ listas-tutorial separadas → `[]`. Cada lista ali é um
 * sub-procedimento (guia do dot, edição 261204: listas de 2-3 passos em
 * "Texting", "reset" e "Troubleshooting"; a extraída era só o "Allow
 * access"), e nenhuma representa o guia. Lista longa segue valendo (é o
 * roteiro), e lista curta ÚNICA também, mesmo em página grande: medir pela
 * fração do texto derrubava guias bons (261201: 4 passos num texto de 18 mil
 * caracteres, com fontes e FAQ), então ficou de fora.
 */
export function extractUseMelhorSteps(text: string): string[] {
  // #13976: guia dividido em exercícios/módulos/partes numerados — cada lista é a
  // mecânica de UM sub-exercício, não o roteiro do guia. Na dúvida, sem `steps`
  // (texto corrido é o fallback correto, §3c do social-writer).
  if (countSubExerciseHeadings(text) >= 2) return [];
  // Várias listas numeradas (sumário, requisitos, passos): coleta cada run 1..N
  // consecutivo e fica com a mais longa entre as que são tutorial (empate → a
  // última). Linha não-passo entre dois passos não quebra o run (passos têm
  // parágrafos de explicação).
  const runs: StepRun[] = [];
  let cur: StepRun | null = null;
  const recent: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(STEP_LINE);
    if (!m) {
      if (line) {
        recent.push(line);
        if (recent.length > 2) recent.shift();
      }
      continue;
    }
    const n = Number(m[1] ?? m[2]);
    const explicit = m[1] !== undefined;
    if (n === 1) {
      if (cur) runs.push(cur);
      cur = { items: [m[3].trim()], explicit, before: [...recent] };
    } else if (cur && n === cur.items.length + 1) {
      cur.items.push(m[3].trim());
      cur.explicit = cur.explicit && explicit;
    }
    recent.length = 0;
  }
  if (cur) runs.push(cur);
  const tutorialRuns = runs.filter((r) => r.items.length >= 2 && isTutorialRun(r));
  let best: StepRun | null = null;
  for (const r of tutorialRuns) if (best === null || r.items.length >= best.items.length) best = r;
  if (best === null) return [];
  // #14726: lista curta que é só um sub-procedimento entre vários → sem `steps` (texto corrido).
  if (best.items.length <= USE_MELHOR_SUBSECTION_MAX_STEPS && tutorialRuns.length >= 2) return [];
  return best.items;
}

/**
 * Formato do `## um` (#10246). `"lista"` quando o item tem `steps` (tutorial:
 * os passos da fonte viram a lista numerada `1) ...`, #9789); `"prosa"` quando
 * não tem (anúncio, notícia de produto, guia sem passos — o writer escreve
 * texto corrido curto em vez de inventar passos a partir de requisitos/prazos).
 * Fetch da fonte falho também deixa o item sem `steps` → prosa.
 */
export type UseMelhorUmFormat = "lista" | "prosa";

export function useMelhorUmFormat(item: Pick<UseMelhorCandidate, "steps"> | null | undefined): UseMelhorUmFormat {
  return Array.isArray(item?.steps) && item.steps.length > 0 ? "lista" : "prosa";
}

export const USE_MELHOR_BODY_MAX_CHARS = 6000;

/** Pure (#9585): anexa `steps` (só se houver) e `body` ao item. */
export function enrichUseMelhorItem(item: UseMelhorCandidate, text: string): UseMelhorCandidate {
  const steps = extractUseMelhorSteps(text);
  const out: UseMelhorCandidate = { ...item, body: text.slice(0, USE_MELHOR_BODY_MAX_CHARS) };
  if (steps.length) out.steps = steps;
  return out;
}

/**
 * Pure: candidatos do bucket `use_melhor` do JSON aprovado. Item sem `score`
 * numérico ou sem `url` não é candidato (não dá pra ranquear).
 */
export function useMelhorCandidatesFromApproved(approved: unknown): UseMelhorCandidate[] {
  return candidatesFromBucket((approved as { use_melhor?: unknown } | null)?.use_melhor);
}

/**
 * #13878: chave gravada por `move-pool-item.ts` no objeto do item em
 * `01-approved*.json` quando ele sai do bucket em que o scorer o pontuou
 * (ex.: `"radar"`). Mover de volta ao bucket de origem apaga a chave.
 */
export const USE_MELHOR_MOVED_FROM_KEY = "moved_from";

/** Pure (#13878): bucket de origem gravado no item pelo move, quando não é o próprio `use_melhor`. */
function movedFromBucket(raw: Record<string, unknown>, it: Record<string, unknown>): string | undefined {
  const v = raw[USE_MELHOR_MOVED_FROM_KEY] ?? it[USE_MELHOR_MOVED_FROM_KEY];
  if (typeof v !== "string" || !v.trim()) return undefined;
  const b = v.trim();
  return b === "use_melhor" || b === "tutorial" ? undefined : b;
}

/**
 * Itens com `url` + `score` numérico de uma lista de bucket (aceita o wrapper `{article}`).
 * Item com `moved_from` (#13878, movido por `move-pool-item.ts`) sai com
 * `pool_bucket` = bucket de origem, para a disputa limitar o score dele.
 */
function candidatesFromBucket(list: unknown): UseMelhorCandidate[] {
  if (!Array.isArray(list)) return [];
  const out: UseMelhorCandidate[] = [];
  for (const raw of list) {
    // Tolera o wrapper {article} (formato de highlights) além do item flat.
    const it = (raw && typeof raw === "object" && "article" in raw ? (raw as { article: unknown }).article : raw) as
      | Record<string, unknown>
      | null;
    if (!it || typeof it !== "object") continue;
    const score = (raw as Record<string, unknown>).score ?? it.score;
    if (typeof it.url !== "string" || !it.url || typeof score !== "number" || !Number.isFinite(score)) continue;
    const c: UseMelhorCandidate = {
      url: it.url,
      title: typeof it.title === "string" ? it.title : "",
      summary: typeof it.summary === "string" ? it.summary : "",
      score,
    };
    const movedFrom = movedFromBucket(raw as Record<string, unknown>, it);
    if (movedFrom) c.pool_bucket = movedFrom;
    out.push(c);
  }
  return out;
}

/**
 * Pure (#13849): candidatos com score de QUALQUER bucket dos JSONs aprovados,
 * para a conferência contra o `02-reviewed.md` final. O editor pode mover um
 * item do RADAR (ou outro bucket) para o USE MELHOR no gate
 * (`move-pool-item.ts`); ele nunca esteve no bucket `use_melhor`, mas tem score
 * no pool. Ordem: `use_melhor` de cada fonte primeiro (mesma ordem de
 * `mergeUseMelhorPools`), depois os demais buckets; URL repetida fica com a 1ª
 * ocorrência. Só entra na disputa quem estiver renderizado no USE MELHOR final
 * (`selectUseMelhorItem` filtra), então item do RADAR que ficou no RADAR nunca
 * vira o 4º post. Item de outro bucket sai com `pool_bucket` (a disputa limita
 * o score dele, ver `comparableUseMelhorScore`).
 */
export function poolCandidatesForReviewed(sources: readonly unknown[]): UseMelhorCandidate[] {
  const out: UseMelhorCandidate[] = [];
  const seen = new Set<string>();
  const push = (cs: UseMelhorCandidate[]): void => {
    for (const c of cs) {
      const k = normalizeUseMelhorUrl(c.url);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(c);
    }
  };
  for (const s of sources) push(useMelhorCandidatesFromApproved(s));
  for (const s of sources) {
    if (!s || typeof s !== "object") continue;
    for (const [key, list] of Object.entries(s as Record<string, unknown>)) {
      if (key !== "use_melhor") push(candidatesFromBucket(list).map((c) => ({ ...c, pool_bucket: key })));
    }
  }
  return out;
}

/** `selected_from` gravado por `--url`/`--pick` (#13849). Prefixo `editor-override-` = troca do editor (#9592). */
export const USE_MELHOR_PICK_SELECTED_FROM = "editor-override-pick";

export type UseMelhorPickResult = { ok: true; item: UseMelhorCandidate } | { ok: false; reason: string };

/**
 * Pure (#13849): o editor escolhe o item do 4º post pela URL. Aceita qualquer
 * item renderizado no USE MELHOR do `02-reviewed.md` final, venha ele do bucket
 * `use_melhor`, de outro bucket do pool (movido no gate) ou colado à mão.
 * Título/resumo/score saem do pool quando a URL está lá; senão, do item
 * renderizado (título sem `**`, resumo sem o "(N min)" final, score 0).
 */
export function pickUseMelhorItem(
  url: string,
  reviewedMd: string,
  sources: readonly unknown[],
): UseMelhorPickResult {
  const target = normalizeUseMelhorUrl(url);
  const section = parseSections(reviewedMd).find((s) => s.name === "USE MELHOR");
  if (!section) return { ok: false, reason: "edição sem seção USE MELHOR renderizada no 02-reviewed.md" };
  const rendered = section.items.find((i) => normalizeUseMelhorUrl(i.url) === target);
  if (!rendered) {
    return {
      ok: false,
      reason:
        `a URL ${url} não está no USE MELHOR do 02-reviewed.md (itens: ` +
        section.items.map((i) => i.url).join(", ") +
        ") — mover o item para o USE MELHOR antes (move-pool-item.ts)",
    };
  }
  const fromPool = poolCandidatesForReviewed(sources).find((c) => normalizeUseMelhorUrl(c.url) === target);
  if (fromPool) return { ok: true, item: { ...fromPool } };
  return {
    ok: true,
    item: {
      url: rendered.url,
      title: rendered.title.replace(/\*\*/g, "").trim(),
      summary: (rendered.description ?? "").replace(/\s*\(\d+\s*min\)\s*$/i, "").trim(),
      score: 0,
    },
  };
}

/**
 * Pure: normalização mínima pra casar a URL do JSON com a do markdown —
 * host minúsculo, sem `www.`, sem fragmento, sem parâmetros `utm_*`, sem
 * barra final. Não segue redirect nem resolve canônica.
 */
export function normalizeUseMelhorUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (/^utm_/i.test(k)) u.searchParams.delete(k);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "");
    const qs = u.searchParams.toString();
    return `${host}${path}${qs ? `?${qs}` : ""}`;
  } catch {
    return raw.trim().replace(/\/+$/, "").toLowerCase();
  }
}

/**
 * Pure: URLs dos itens da seção USE MELHOR renderizada em `02-reviewed.md`,
 * na ordem em que aparecem. `[]` quando a seção não existe ou está vazia.
 */
export function renderedUseMelhorUrls(reviewedMd: string): string[] {
  const section = parseSections(reviewedMd).find((s) => s.name === "USE MELHOR");
  return section ? section.items.map((i) => i.url) : [];
}

export interface UseMelhorSelection {
  item: UseMelhorCandidate | null;
  /** Presente quando `item === null`. */
  reason?: string;
  /** De onde veio a lista de elegíveis. */
  selected_from: "approved" | "reviewed";
  /** Candidatos que o filtro `opts.exclude` tirou da disputa (#9599). */
  excluded?: Array<{ url: string; title: string; reason: string }>;
}

export interface UseMelhorSelectOptions {
  /**
   * Devolve um motivo (string) pra tirar o candidato da disputa do 4º post, ou
   * `null` pra mantê-lo. Usado pelo filtro de recurso em descontinuação (#9599).
   */
  exclude?: (c: UseMelhorCandidate) => string | null;
}

/**
 * Pure: escolhe o candidato de maior score.
 *
 * `renderedUrls === null` → ainda não há `02-reviewed.md` (Stage 2): todos os
 * candidatos do JSON aprovado são elegíveis. Lista presente (Stages 4/5) →
 * só os candidatos cuja URL aparece renderizada. Empate de score → o que vem
 * primeiro na ordem renderizada (ou na ordem do JSON, no Stage 2).
 */
export function selectUseMelhorItem(
  candidates: UseMelhorCandidate[],
  renderedUrls: string[] | null,
  opts: UseMelhorSelectOptions = {},
): UseMelhorSelection {
  const selected_from = renderedUrls === null ? "approved" : "reviewed";
  const excluded: NonNullable<UseMelhorSelection["excluded"]> = [];
  if (opts.exclude) {
    candidates = candidates.filter((c) => {
      const why = opts.exclude!(c);
      if (why === null) return true;
      excluded.push({ url: c.url, title: c.title, reason: why });
      return false;
    });
  }
  const withExcluded = (sel: UseMelhorSelection): UseMelhorSelection =>
    excluded.length > 0 ? { ...sel, excluded } : sel;
  let pool: UseMelhorCandidate[];
  if (renderedUrls === null) {
    pool = candidates;
  } else {
    if (renderedUrls.length === 0) {
      return { item: null, reason: "edição sem seção USE MELHOR renderizada", selected_from };
    }
    const byUrl = new Map(candidates.map((c) => [normalizeUseMelhorUrl(c.url), c]));
    pool = renderedUrls
      .map((u) => byUrl.get(normalizeUseMelhorUrl(u)))
      .filter((c): c is UseMelhorCandidate => c !== undefined);
    if (pool.length === 0) {
      return withExcluded({
        item: null,
        reason:
          excluded.length > 0
            ? "nenhum item USE MELHOR renderizado elegível (os com score foram excluídos: " +
              excluded.map((e) => `"${e.title}" — ${e.reason}`).join("; ") +
              ")"
            : "nenhum item USE MELHOR renderizado tem score no JSON aprovado (itens colados à mão não são elegíveis)",
        selected_from,
      });
    }
  }
  if (pool.length === 0) {
    return withExcluded({
      item: null,
      reason:
        excluded.length > 0
          ? "todos os itens USE MELHOR com score foram excluídos (" +
            excluded.map((e) => `"${e.title}" — ${e.reason}`).join("; ") +
            ")"
          : "edição sem item USE MELHOR com score",
      selected_from,
    });
  }
  // #13878: o teto sai só dos itens em disputa (`pool`), nunca de um item do
  // `use_melhor` que o editor cortou do USE MELHOR final.
  const comparable = comparableUseMelhorScore(pool);
  let best = pool[0];
  for (const c of pool.slice(1)) {
    const d = comparable(c) - comparable(best);
    // Empate: o item do bucket `use_melhor` vence o movido de outro bucket (#13849).
    if (d > 0 || (d === 0 && best.pool_bucket !== undefined && c.pool_bucket === undefined)) best = c;
  }
  return withExcluded({ item: best, selected_from });
}

/**
 * Pure (#13849): score usado na disputa. Item do bucket `use_melhor` compete
 * com o score dele; item de outro bucket (`pool_bucket`, movido no gate —
 * inclusive pelo `move-pool-item.ts`, que grava `moved_from` no objeto, #13878)
 * compete com o score limitado ao maior score do bucket `use_melhor` entre os
 * candidatos recebidos (`selectUseMelhorItem` passa só os em disputa). As escalas do scorer não são comparáveis entre buckets (na
 * 261123 o RADAR chegou a 105, o `use_melhor` costuma ficar abaixo de 80), e
 * sem o limite o item movido ganharia só por vir do RADAR. Sem nenhum
 * candidato do bucket `use_melhor`, não há limite.
 */
export function comparableUseMelhorScore(
  candidates: readonly UseMelhorCandidate[],
): (c: UseMelhorCandidate) => number {
  let nativeMax = -Infinity;
  for (const c of candidates) if (c.pool_bucket === undefined && c.score > nativeMax) nativeMax = c.score;
  return (c) => (c.pool_bucket !== undefined && nativeMax > -Infinity ? Math.min(c.score, nativeMax) : c.score);
}

export type UseMelhorFinalCheck =
  | { ok: true; rendered_urls: string[] }
  | { ok: false; reason: string };

/**
 * Pure (#9592): o item ESCOLHIDO (gravado no Stage 2, ou trocado à mão pelo
 * editor) ainda está renderizado no USE MELHOR do `02-reviewed.md` final?
 * É essa a condição pra o 4º post sair — não "ser o de maior score".
 */
export function checkUseMelhorItemInFinal(item: UseMelhorCandidate, reviewedMd: string): UseMelhorFinalCheck {
  const rendered = renderedUseMelhorUrls(reviewedMd);
  if (rendered.length === 0) return { ok: false, reason: "edição sem seção USE MELHOR renderizada" };
  const target = normalizeUseMelhorUrl(item.url);
  if (!rendered.some((u) => normalizeUseMelhorUrl(u) === target)) {
    return {
      ok: false,
      reason:
        `o item para o qual '## ${USE_MELHOR_POST_ID}' foi escrito ("${item.title}") não está mais no USE MELHOR ` +
        `da edição final — re-rodar a seleção (select-use-melhor-post.ts --reviewed) + social-writer/social-curto ` +
        `só pro '## ${USE_MELHOR_POST_ID}'`,
    };
  }
  return { ok: true, rendered_urls: rendered };
}

/**
 * Pure (#9592): quando o item escolhido segue na edição mas NÃO é o de maior
 * score entre os renderizados (escolha do editor, ou item novo colado no
 * gate), devolve o de maior score pra uma nota informativa. `null` caso
 * contrário.
 *
 * #13849: olha todos os buckets, como a seleção `--reviewed`
 * (`poolCandidatesForReviewed` + `selectUseMelhorItem`): item movido do RADAR
 * para o USE MELHOR também conta. `approved` aceita um JSON aprovado ou a lista
 * de fontes (`readApprovedSourcesForUseMelhor`).
 */
export function higherScoredRenderedItem(
  item: UseMelhorCandidate,
  approved: unknown,
  reviewedMd: string,
): UseMelhorCandidate | null {
  const sources = Array.isArray(approved) ? approved : approved === null || approved === undefined ? [] : [approved];
  const top = selectUseMelhorItem(poolCandidatesForReviewed(sources), renderedUseMelhorUrls(reviewedMd)).item;
  if (!top || normalizeUseMelhorUrl(top.url) === normalizeUseMelhorUrl(item.url)) return null;
  return top;
}

/**
 * Segmento final de título que descreve o FORMATO da peça no veículo, não o
 * assunto (#9789): "guia prático para profissionais em 2026", "passo a passo",
 * "tutorial completo", "a complete guide", "for beginners". Só é removido
 * quando vem depois de um separador (`: `, ` - `, ` – `, ` — `, ` | `).
 */
const FORMAT_SUFFIX_RE =
  /^(?:(?:um|uma|o|a|seu|the|an|your)\s+)?(?:(?:guia|tutorial|manual|passo a passo|dicas|guide|step[- ]by[- ]step|how[- ]to|cheat ?sheet|checklist)\b|(?:(?:complete|ultimate|practical|definitive|beginner'?s?)\s+guide)\b|(?:for|para)\s+(?:beginners|iniciantes|leigos|profissionais)\b)/i;
const TITLE_SEPARATOR_RE = /\s*(?::|\s[-–—|])\s+/g;
/** Abaixo disso o título que sobra é curto demais pra ser capa — mantém o original. */
const MIN_COVER_TITLE_CHARS = 12;

/**
 * Pure (#9789): tira do título da capa o sufixo de formato do veículo
 * ("Como usar IA no trabalho: guia prático para profissionais em 2026" →
 * "Como usar IA no trabalho"). Remove só o ÚLTIMO segmento, e só quando ele
 * casa `FORMAT_SUFFIX_RE` e o que sobra tem pelo menos `MIN_COVER_TITLE_CHARS`
 * — título sem separador, ou cujo sufixo é assunto, volta intacto.
 */
export function stripUseMelhorTitleFormatSuffix(title: string): string {
  const t = title.trim();
  let lastSepStart = -1;
  let lastSepEnd = -1;
  for (const m of t.matchAll(TITLE_SEPARATOR_RE)) {
    lastSepStart = m.index ?? -1;
    lastSepEnd = lastSepStart + m[0].length;
  }
  if (lastSepStart <= 0) return t;
  const head = t.slice(0, lastSepStart).trim();
  const tail = t.slice(lastSepEnd).trim();
  if (!FORMAT_SUFFIX_RE.test(tail) || head.length < MIN_COVER_TITLE_CHARS) return t;
  return head;
}

/** #14720: marca de `cover_title` traduzido pela pipeline (não manual). */
export const USE_MELHOR_COVER_TITLE_AUTO_PT = "auto-pt" as const;

/**
 * Pure (#14720): `cover_title` escrito pelo editor (não a tradução automática).
 * `""` quando não há.
 */
export function manualUseMelhorCoverTitle(item: UseMelhorCandidate): string {
  if (item.cover_title_source === USE_MELHOR_COVER_TITLE_AUTO_PT) return "";
  return typeof item.cover_title === "string" ? item.cover_title.trim() : "";
}

/**
 * Pure (#14720): título automático da capa, sem `cover_title` (passos 2-4 de
 * `resolveUseMelhorCoverTitle`). É o que a tradução automática traduz.
 */
export function resolveUseMelhorAutoCoverTitle(
  item: UseMelhorCandidate,
  ctx: { reviewedMd: string | null; approved: unknown | null },
): string {
  const key = normalizeUseMelhorUrl(item.url);
  if (ctx.approved !== null) {
    const source = useMelhorCandidatesFromApproved(ctx.approved).find((c) => normalizeUseMelhorUrl(c.url) === key);
    if (source && source.title.trim() && source.title.trim() !== item.title.trim()) return item.title;
  }
  if (ctx.reviewedMd !== null) {
    const section = parseSections(ctx.reviewedMd).find((s) => s.name === "USE MELHOR");
    const rendered = section?.items.find((i) => normalizeUseMelhorUrl(i.url) === key);
    const t = rendered?.title.replace(/\*\*/g, "").trim();
    if (t) return stripUseMelhorTitleFormatSuffix(t);
  }
  return stripUseMelhorTitleFormatSuffix(item.title);
}

/**
 * Pure (#9600): título da capa do carrossel do 4º post. Ordem:
 *   1. `item.cover_title` — gravado à mão em `use-melhor-post.json`;
 *   2. `item.title`, quando o editor o editou (difere do título do mesmo link
 *      no JSON aprovado) — o contorno usado na 261005 continua valendo;
 *   3. o título do item no USE MELHOR do `02-reviewed.md` — é o texto que o
 *      leitor vê na edição (revisado/traduzido no gate), não o da fonte;
 *   4. `item.title` (título da fonte).
 * Mesma função pra quem GERA (Stage 3) e pra quem confere o carimbo
 * (Stages 4/5) — divergir aqui marcaria toda arte como defasada. Desde o
 * #9630 o Stage 3 grava o título resolvido no carimbo (`cover_title`) e a
 * conferência usa o gravado; o resolvido aqui só vale pra carimbo antigo.
 *
 * #9789: nos passos 3 e 4 (títulos automáticos) o sufixo de formato do
 * veículo sai (`stripUseMelhorTitleFormatSuffix`); os passos 1 e 2 são
 * escolha do editor e voltam intactos.
 *
 * #14720: a capa sai sempre em português. `cover_title` com
 * `cover_title_source: "auto-pt"` é a tradução que a pipeline gravou do
 * título automático (`ensureUseMelhorCoverTitlePt`); ela substitui o título
 * automático só enquanto ele for o mesmo de que a tradução partiu
 * (`cover_title_from`). O `cover_title` manual continua vencendo tudo.
 */
export function resolveUseMelhorCoverTitle(
  item: UseMelhorCandidate,
  ctx: { reviewedMd: string | null; approved: unknown | null },
): string {
  const manual = manualUseMelhorCoverTitle(item);
  if (manual) return manual;
  const auto = resolveUseMelhorAutoCoverTitle(item, ctx);
  const translated = item.cover_title_source === USE_MELHOR_COVER_TITLE_AUTO_PT && typeof item.cover_title === "string" ? item.cover_title.trim() : "";
  if (translated && item.cover_title_from === auto) return translated;
  return auto;
}

export interface UseMelhorPostState {
  enabled: boolean;
  time: string | null;
  item: UseMelhorCandidate | null;
  reason?: string;
  /**
   * `approved`/`reviewed` quando gravado pelo seletor. Outros valores (ex.:
   * `editor-override-*`) marcam troca manual do editor — vale igual (#9592).
   */
  selected_from?: string;
  excluded?: UseMelhorSelection["excluded"];
  generated_at: string;
  /**
   * #13977: `true` quando o editor desligou o 4º post desta edição
   * (`refresh-use-melhor-post.ts --off`). `item` fica `null` e nenhuma seleção
   * (Stage 2, `--reviewed`, `--force`, `--url`) o religa; só `--on` limpa.
   */
  editor_off?: boolean;
  /** #13977: URL do item que estava escolhido quando o editor desligou (`--off`), só informativo. */
  off_item_url?: string;
}

/** #13977: `selected_from` gravado por `refresh-use-melhor-post.ts --off`. */
export const USE_MELHOR_OFF_SELECTED_FROM = "editor-off";

/**
 * Pure (#13977): tira de `03-social.md` todo bloco `## um` (em `# Social` e em
 * `# Curto`), do cabeçalho até o próximo `## `/`# ` ou o fim do arquivo. O texto
 * das outras seções fica byte a byte igual (o selo do humanizador compara por
 * seção). Sem `## um` → `removed: 0` e o mesmo texto.
 */
export function removeUseMelhorUmSections(md: string): { md: string; removed: number } {
  const eol = md.includes("\r\n") ? "\r\n" : "\n";
  const normalized = md.replace(/\r\n/g, "\n");
  const re = new RegExp(`(^|\\n)## ${USE_MELHOR_POST_ID}[ \\t]*\\n[\\s\\S]*?(?=\\n## |\\n# |$)`, "g");
  let removed = 0;
  // O `\n` antes do cabeçalho sai junto: a linha em branco que separava a seção
  // anterior fica (ela termina em `\n\n`), e o bloco leva o próprio `\n` final.
  const out = normalized.replace(re, () => {
    removed++;
    return "";
  });
  if (removed === 0) return { md, removed: 0 };
  return { md: eol === "\n" ? out : out.replace(/\n/g, "\r\n"), removed };
}

/** Lê o estado gravado pelo Stage 2. Ausente/ilegível → `null`. */
export function readUseMelhorPostState(editionDir: string): UseMelhorPostState | null {
  const path = useMelhorPostStatePath(editionDir);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as UseMelhorPostState;
    return data && typeof data === "object" ? data : null;
  } catch (err) {
    console.warn(`use-melhor-post: warn — ${path} não parseou (${(err as Error).message}); tratando como ausente.`);
    return null;
  }
}

export function writeUseMelhorPostState(editionDir: string, state: UseMelhorPostState): string {
  const path = useMelhorPostStatePath(editionDir);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
  return path;
}

/**
 * #9755: passo de re-seleção do 4º post social (`## um`, #9568) quando `url`
 * — um item que SAIU do pool (promovido a destaque por `swap-destaque.ts` /
 * `promote-to-destaque.ts`) — era o item escolhido para esse post. `null`
 * quando não há estado gravado ou o escolhido é outro. Mesmo texto-base que
 * `move-pool-item.ts` já imprime.
 */
export function useMelhorPostReselectStep(editionDir: string, url: string): string | null {
  const state = readUseMelhorPostState(editionDir);
  const chosen = state?.item && typeof state.item.url === "string" ? state.item.url : null;
  if (!chosen || normalizeUseMelhorUrl(chosen) !== normalizeUseMelhorUrl(url)) return null;
  const dir = editionDir.replace(/\/+$/, "");
  return (
    `O item promovido era o do 4º post social (## um, #9568) e saiu do USE MELHOR. Re-selecionar: ` +
    `npx tsx scripts/select-use-melhor-post.ts --edition-dir ${dir}/ --reviewed — depois reescrever ` +
    `## um em # Social e # Curto (social-writer/social-curto com use_melhor_post_path), humanizar e ` +
    `regerar os cards (gen-carousel-cards.ts).`
  );
}

/**
 * Lê o JSON aprovado da edição — `01-approved-capped.json` (o que o stitch
 * renderiza) com fallback pro `01-approved.json`. `null` se nenhum existir.
 */
export function readApprovedForUseMelhor(editionDir: string): unknown | null {
  for (const name of ["01-approved-capped.json", "01-approved.json"]) {
    const p = resolve(editionDir, "_internal", name);
    if (!existsSync(p)) continue;
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Pure (#9869): junta o `use_melhor` do capped com o do pool completo — capped
 * primeiro (mesma ordem/score de sempre), depois os itens do pool cuja URL não
 * está no capped. `null` só quando os dois são `null`.
 */
export function mergeUseMelhorPools(capped: unknown | null, full: unknown | null): unknown | null {
  if (capped === null && full === null) return null;
  const listOf = (a: unknown | null): unknown[] => {
    const l = (a as { use_melhor?: unknown } | null)?.use_melhor;
    return Array.isArray(l) ? l : [];
  };
  const urlOf = (raw: unknown): string | null => {
    const it = (raw && typeof raw === "object" && "article" in raw ? (raw as { article: unknown }).article : raw) as
      | { url?: unknown }
      | null;
    return it && typeof it.url === "string" && it.url ? normalizeUseMelhorUrl(it.url) : null;
  };
  const cappedList = listOf(capped);
  const seen = new Set(cappedList.map(urlOf).filter((u): u is string => u !== null));
  const extra = listOf(full).filter((raw) => {
    const u = urlOf(raw);
    if (u === null || seen.has(u)) return false;
    seen.add(u);
    return true;
  });
  return { ...((capped ?? full) as object), use_melhor: [...cappedList, ...extra] };
}

/**
 * (#9869) JSON aprovado para conferir contra o `02-reviewed.md`: o `use_melhor`
 * do `01-approved-capped.json` + o do pool completo (`01-approved.json`).
 *
 * O capped só tem os USE MELHOR de maior score que o stitch renderizou; um
 * item do pool que o editor inclui no USE MELHOR no gate (edição 261008) não
 * estava lá e era tratado como "colado à mão" — não elegível ao 4º post. Ele
 * TEM score no pool, então é elegível. Só para leitura contra a edição
 * renderizada — a seleção do Stage 2 (sem `02-reviewed.md`) segue no capped,
 * senão escolheria um item que nem foi renderizado.
 */
export function readApprovedPoolForUseMelhor(editionDir: string): unknown | null {
  const [capped, full] = readApprovedJsonPair(editionDir);
  return mergeUseMelhorPools(capped, full);
}

/** `[01-approved-capped.json, 01-approved.json]`, cada um `null` se ausente/ilegível. */
function readApprovedJsonPair(editionDir: string): [unknown | null, unknown | null] {
  const readOne = (name: string): unknown | null => {
    const p = resolve(editionDir, "_internal", name);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  };
  return [readOne("01-approved-capped.json"), readOne("01-approved.json")];
}

/**
 * (#13849) Fontes para `poolCandidatesForReviewed`/`pickUseMelhorItem`: capped e
 * pool completo, os que existirem, nessa ordem. O capped sozinho não basta: o
 * RADAR dele é só o renderizado no Stage 2.
 */
export function readApprovedSourcesForUseMelhor(editionDir: string): unknown[] {
  return readApprovedJsonPair(editionDir).filter((a) => a !== null);
}

/**
 * Seleção do Stage 2 (sem `02-reviewed.md`). Devolve o estado a gravar.
 * Desligado no config → `enabled: false`, sem item (o chamador não grava nada).
 */
export function computeStage2UseMelhorPostState(
  editionDir: string,
  configState: UseMelhorPostConfigState,
  now: Date = new Date(),
  selectOpts: UseMelhorSelectOptions = {},
): UseMelhorPostState {
  const generated_at = now.toISOString();
  if (!configState.enabled) {
    return { enabled: false, time: null, item: null, reason: configState.reason, generated_at };
  }
  const approved = readApprovedForUseMelhor(editionDir);
  if (approved === null) {
    return {
      enabled: true,
      time: configState.time,
      item: null,
      reason: "01-approved(-capped).json ausente — 4º post pulado",
      generated_at,
    };
  }
  const sel = selectUseMelhorItem(useMelhorCandidatesFromApproved(approved), null, selectOpts);
  return { enabled: true, time: configState.time, ...sel, generated_at };
}

export interface UseMelhorPostStatusInput {
  config: UseMelhorPostConfigState;
  /** Estado gravado no Stage 2 (`_internal/use-melhor-post.json`), ou `null`. */
  state: UseMelhorPostState | null;
  /** `02-reviewed.md` final, ou `null` se ainda não existe. */
  reviewedMd: string | null;
  /** JSON aprovado (scores), ou `null`. */
  approved: unknown | null;
  /**
   * #13849: capped + pool completo (`readApprovedSourcesForUseMelhor`), para a
   * nota "há item de maior score" olhar todos os buckets, como a seleção.
   * Ausente = só `approved`.
   */
  approvedSources?: readonly unknown[];
  /** `## um` presente em `# Social` / `# Curto` de `03-social.md`. */
  hasSocialSection: boolean;
  hasCurtoSection: boolean;
  /**
   * #9756: `## um` de `# Social` cita a marca/URL (`useMelhorUmMentionsBrand`).
   * O Stage 5 pula o 4º post nesse caso (#9628) — o gate precisa mostrar isso
   * enquanto o editor ainda pode reescrever. Ausente = `false`.
   */
  socialUmMentionsBrand?: boolean;
  /** Slots do carrossel gerado no Stage 3 (carimbo), ou `null` se não gerado. */
  carouselSlots: string[] | null;
  /**
   * `true` quando o `## um` mudou depois do Stage 3 (hash do texto atual ≠
   * carimbo) — a arte gerada tem o texto antigo. Self-review #9572, finding 1.
   */
  carouselStale?: boolean;
  /**
   * #9635: aviso pronto quando a capa gravada no carimbo (`cover_title`, #9630)
   * traz um título diferente do item na edição final — o carrossel segue
   * valendo, mas a capa está no título anterior. `null`/ausente = sem aviso.
   */
  coverTitleDrift?: string | null;
}

export interface UseMelhorPostStatus {
  /** `off` = desligado no config ou omitido pelo editor nesta edição (#14956); `ok` = pronto; `warn` = vai ser pulado/degradado. */
  level: "off" | "ok" | "warn";
  lines: string[];
}

/**
 * Pure: linha(s) do 4º post pro resumo do gate do Stage 4 e pro preview.
 * Nunca bloqueia — `warn` é aviso visível, o 4º post é fail-soft.
 */
export function describeUseMelhorPostStatus(input: UseMelhorPostStatusInput): UseMelhorPostStatus {
  const { config } = input;
  if (!config.enabled) return { level: "off", lines: [config.reason ?? USE_MELHOR_DISABLED_LABEL] };
  // #10443: o horário rotacionado é o do dia de publicação calculado aqui (edição +
  // day_offset do config). Um `--day-offset` manual no Stage 5 muda o dia e o
  // horário real — o aviso diz isso em vez de afirmar um horário que pode não valer.
  const rotNote = config.baseTime
    ? ` (teste rotativo #10305; fixo ${config.baseTime}` +
      (config.publishDate ? `; horário do dia ${config.publishDate}, um --day-offset manual no Stage 5 muda o horário` : "") +
      ")"
    : "";
  const head = `4º post (USE MELHOR) às ${config.time} BRT${rotNote}`;
  if (!input.state) {
    return {
      level: "warn",
      lines: [`⚠️ ${head}: _internal/use-melhor-post.json ausente — o Stage 2 não selecionou o item; 4º post será pulado.`],
    };
  }
  if (!input.state.item && input.state.editor_off === true) {
    // #14956: omissão decidida pelo editor (`skip-use-melhor-post.ts` /
    // `refresh-use-melhor-post.ts --off`) não é falha — sem ⚠️ no gate.
    return {
      level: "off",
      lines: [`4º post (USE MELHOR) omitido pelo editor nesta edição: ${input.state.reason ?? "sem motivo gravado"}.`],
    };
  }
  if (!input.state.item) {
    return { level: "warn", lines: [`⚠️ ${head} PULADO: ${input.state.reason ?? "sem item USE MELHOR elegível"}.`] };
  }
  const item = input.state.item;
  const lines: string[] = [`${head}: "${item.title}" (score ${item.score})`, `   ${item.url}`];
  let level: "ok" | "warn" = "ok";

  // Conferência contra a edição FINAL (#9592): o item ESCOLHIDO precisa seguir
  // renderizado no USE MELHOR. Ser o de maior score não é exigido — a escolha
  // do editor vale; score maior vira só nota.
  if (input.reviewedMd !== null) {
    const final = checkUseMelhorItemInFinal(item, input.reviewedMd);
    if (!final.ok) {
      level = "warn";
      lines.push(`   ⚠️ na edição final: ${final.reason} — 4º post será pulado.`);
    } else if (input.approved !== null || (input.approvedSources?.length ?? 0) > 0) {
      const top = higherScoredRenderedItem(item, input.approvedSources ?? input.approved, input.reviewedMd);
      if (top) {
        lines.push(
          `   ℹ️ "${top.title}" (score ${top.score}) tem score maior na edição final — o 4º post segue com o ` +
            `item escolhido, pro qual '## ${USE_MELHOR_POST_ID}' foi escrito.`,
        );
      }
    }
  }
  if (!input.hasSocialSection) {
    level = "warn";
    lines.push(`   ⚠️ '## ${USE_MELHOR_POST_ID}' ausente em '# Social' — LinkedIn/Facebook/Instagram pulam o 4º post.`);
  } else if (input.socialUmMentionsBrand) {
    // #9756: mesmo critério do skip do Stage 5 (`planUseMelhorDispatchFrom`, #9628).
    level = "warn";
    lines.push(
      `   ⚠️ 4º post será pulado: '## ${USE_MELHOR_POST_ID}' cita a marca/URL diar.ia (#9628) — ` +
        `reescrever o '## ${USE_MELHOR_POST_ID}' de '# Social' sem a menção pra ele sair.`,
    );
  }
  if (!input.hasCurtoSection) {
    level = "warn";
    lines.push(`   ⚠️ '## ${USE_MELHOR_POST_ID}' ausente em '# Curto' — X/Threads pulam o 4º post.`);
  }
  if (input.carouselSlots === null) {
    level = "warn";
    lines.push(`   ⚠️ carrossel tipográfico não gerado (Stage 3) — Instagram cai pra imagem única/pula.`);
  } else if (input.carouselStale) {
    level = "warn";
    lines.push(
      `   ⚠️ carrossel (${input.carouselSlots.length} slides) DEFASADO: '## ${USE_MELHOR_POST_ID}' mudou depois do Stage 3 — ` +
        `a arte tem o texto antigo. Re-rodar "npx tsx scripts/gen-carousel-cards.ts --edition-dir {edição}".`,
    );
  } else {
    lines.push(`   carrossel: ${input.carouselSlots.length} slides (${input.carouselSlots.join(" → ")})`);
    if (input.coverTitleDrift) {
      level = "warn";
      lines.push(`   ⚠️ ${input.coverTitleDrift}`);
    }
  }
  if (!USE_MELHOR_STAGE5_DISPATCH_IMPLEMENTED) {
    lines.push(`   ℹ️ dispatch do 4º post no Stage 5 ainda não implementado (#9568) — nada é publicado/agendado por enquanto.`);
  } else {
    lines.push(
      `   ℹ️ Stage 5 agenda às ${config.time} BRT em LinkedIn página/Facebook/Instagram/Threads/X; ` +
        `LinkedIn pessoal (vjpixel): mesmo texto, automático com o token do app pessoal (#9568), senão lembrete no gate do Stage 6.`,
    );
  }
  return { level, lines };
}

/** Pure: adiciona `utm_content=usemelhor` à URL (substitui um `utm_content` existente). */
export function withUseMelhorUtm(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("utm_content", USE_MELHOR_UTM_CONTENT);
    return u.toString();
  } catch {
    return url;
  }
}
