/**
 * onboarding-state.ts (#5908)
 *
 * Lógica PURA de decisão do onboarding por Brevo transacional — quem recebe
 * o quê e quando. Sem I/O: tudo recebe valores e devolve valores, pra testes
 * unitários cobrirem as regras sem mockar rede.
 *
 * Regras (decisão do editor 22/08/2026, #5908):
 *   - E-mail 1 transacional imediato na detecção (só se status Beehiiv for
 *     `active` — `pending` aguarda confirmação do double opt-in; nunca
 *     e-mail para quem ainda não confirmou assinatura).
 *   - E-mail 2 transacional em D+3 — desde #7723, contado da CONFIRMAÇÃO
 *     (`reguaAnchorSec` = `email1_sent_at`), não do cadastro. Idem o D+10 do
 *     e-mail 3. Ver o docstring de `reguaAnchorSec` para o porquê.
 *   - E-mail 3 em D+10, CONDICIONAL a zero aberturas E zero cliques (mesma
 *     condição da automação descartada da #5808: "Days Without Opens And
 *     Clicks >= 10"). É marketing → campanha Brevo, NUNCA transacional, e o
 *     script cria SEMPRE rascunho (envio é ação humana/futura explícita).
 *
 * GUARD DURO DE CONTEÚDO: os corpos definitivos vivem na automação Beehiiv
 * em Draft (#5808) e precisam ser exportados pra
 * `data/snippets/onboarding-{1,2,3}.md`. Enquanto o snippet carregar o
 * marcador `ONBOARDING-CORPO-PENDENTE`, a ação correspondente NÃO entra no
 * plano de execução (`buildRunPlan` vira skip com motivo `corpo_pendente`) —
 * copy não-definitiva jamais sai por engano, mesmo com `--send`.
 */

import type { OnboardingEntry, OnboardingStore } from "./onboarding-store.ts";
import { findKitLotForEntry, hasConfirmedKitLotForEntry, type OnboardingKitLot, type OnboardingKitLotKind } from "./onboarding-kit-transport.ts";
import { resolveTopVideoPlaceholder, type TopVideoLink } from "./onboarding-top-video.ts";

// ---------------------------------------------------------------------------
// Snippets (data/snippets/onboarding-{1,2,3}.md)
// ---------------------------------------------------------------------------

export const PENDING_BODY_MARKER = "ONBOARDING-CORPO-PENDENTE";

export interface OnboardingSnippet {
  /** 1 | 2 | 3 — qual e-mail da sequência. */
  numero: number;
  assunto: string | null;
  previewText: string | null;
  /** Corpo após o cabeçalho — esperado HTML definitivo exportado da automação. */
  body: string;
  hasPendingMarker: boolean;
}

/**
 * Parse do snippet: cabeçalho é comentário HTML com metadados
 * (`assunto:` / `preview_text:`), corpo vem depois do comentário.
 * Tolerante a arquivo ausente (caller decide o que fazer com `null`).
 *
 * #12542: o placeholder `{{VIDEO_MAIS_ASSISTIDO}}` do corpo é SEMPRE trocado
 * aqui, pelo vídeo medido (`topVideo`, lido de `data/youtube/top-video.json`
 * pelos executores) ou, sem ele, pelo último valor conhecido
 * (`FALLBACK_TOP_VIDEO`). Resolver no parse, e não no envio, garante que
 * nenhum caminho de envio (Brevo, Kit, piloto) manda o placeholder cru.
 */
export function parseOnboardingSnippet(
  raw: string | null,
  numero: number,
  topVideo?: TopVideoLink | null,
): OnboardingSnippet | null {
  if (raw == null) return null;
  const hasPendingMarker = raw.includes(PENDING_BODY_MARKER);
  const assuntoMatch = raw.match(/assunto:\s*"([^"]*)"/);
  const previewMatch = raw.match(/preview_text:\s*"([^"]*)"/);
  // Corpo = tudo depois do FECHAMENTO do primeiro comentário HTML do arquivo.
  const endComment = raw.indexOf("-->");
  const rawBody = endComment >= 0 ? raw.slice(endComment + 3).trim() : raw.trim();
  const body = resolveTopVideoPlaceholder(rawBody, topVideo);
  return {
    numero,
    assunto: assuntoMatch ? assuntoMatch[1] : null,
    previewText: previewMatch ? previewMatch[1] : null,
    body,
    hasPendingMarker,
  };
}

/**
 * Guard duro: lança se o snippet não pode sair (marcador pendente, assunto
 * ausente ou corpo vazio). Chamado por `buildRunPlan` — um throw aqui NUNCA
 * derruba o run inteiro, vira skip `corpo_pendente`/`snippet_invalido`.
 */
export function assertSnippetSendable(snippet: OnboardingSnippet): void {
  if (snippet.hasPendingMarker) {
    throw new Error(
      `corpo pendente: data/snippets/onboarding-${snippet.numero}.md contém ${PENDING_BODY_MARKER} — ` +
      `exportar o conteúdo definitivo da automação Beehiiv 'Onboarding — Boas-vindas' ` +
      `(aut_48bcae89-e812-4711-a6ea-1f0729e7e6d8, #5808) antes de enviar.`,
    );
  }
  if (!snippet.assunto) {
    throw new Error(`snippet onboarding-${snippet.numero}.md sem 'assunto:' no cabeçalho`);
  }
  if (!snippet.body) {
    throw new Error(`snippet onboarding-${snippet.numero}.md sem corpo`);
  }
}

// ---------------------------------------------------------------------------
// Detecção de novos assinantes
// ---------------------------------------------------------------------------

/** Subcampos da subscription Beehiiv que a detecção consome. */
export interface DetectedSubscription {
  id: string;
  email: string;
  status: string;
  /** Epoch segundos (campo `created`). */
  created: number | null;
}

/**
 * Separa assinantes novos dos já conhecidos (dedupe por id contra o store).
 * Entrada duplicada dentro do MESMO lote também colapsa (id repetido entre
 * páginas por paginação concorrente não pode gerar 2 entradas).
 */
export function classifyNewSubscribers(
  subs: DetectedSubscription[],
  knownIds: Set<string>,
): { novos: DetectedSubscription[]; conhecidos: number } {
  const novos: DetectedSubscription[] = [];
  let conhecidos = 0;
  const seenInBatch = new Set<string>();
  for (const s of subs) {
    if (knownIds.has(s.id)) {
      conhecidos++;
      continue;
    }
    if (seenInBatch.has(s.id)) {
      conhecidos++;
      continue;
    }
    seenInBatch.add(s.id);
    novos.push(s);
  }
  return { novos, conhecidos };
}

// ---------------------------------------------------------------------------
// Vencimentos D+3 / D+10
// ---------------------------------------------------------------------------

const DAY_S = 86_400;

/**
 * Âncora da régua: o instante a partir do qual D+3 e D+10 contam.
 *
 * É o `email1_sent_at` — que, com o double opt-in ligado (#7723), é o
 * primeiro momento em que sabemos que a pessoa CONFIRMOU: o e-mail 1 só sai
 * quando o status no Kit está `active`.
 *
 * **Por que não `created_at` (#7723, 09/09/2026).** Até o DOI entrar, todo
 * cadastro nascia `active` e o e-mail 1 saía na primeira rodada — a distância
 * entre cadastro e confirmação era de horas, e ancorar em `created_at` dava no
 * mesmo. Com o DOI, o relógio passaria a correr enquanto a pessoa ainda não
 * confirmou: quem confirmasse no 4º dia receberia o e-mail 2 ANTES do 1, e
 * quem confirmasse depois do D+10 receberia a régua inteira de uma vez.
 *
 * Devolve `null` quando o e-mail 1 ainda não saiu — e nesse caso a régua não
 * anda. Isso REVISA a premissa do #5908 ("não exige email1 — falha de um toque
 * não trava a escada"), que foi escrita quando `email1_sent_at == null`
 * significava "o envio falhou". Hoje significa, quase sempre, "a pessoa não
 * confirmou", que é outra coisa: mandar o toque 2 para quem nunca confirmou
 * atravessa exatamente a fronteira que o double opt-in existe para proteger.
 *
 * O caso "envio falhou de verdade" não pode virar silêncio — era a
 * preocupação legítima do #5908. Ele aparece de duas formas, dependendo de
 * onde a entrada está: enquanto ela ainda é NOVA, o bloco do e-mail 1 já a
 * cobre (vira ação, ou skip `status_nao_active`); depois disso,
 * `buildRunPlan` emite skip `aguardando_confirmacao` explícito. Nunca
 * ausência de registro — checado por teste.
 */
export function reguaAnchorSec(entry: OnboardingEntry): number | null {
  if (entry.email1_sent_at == null) return null;
  const ms = Date.parse(entry.email1_sent_at);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

/** `true` quando o e-mail 2 venceu (≥ D+3 desde a CONFIRMAÇÃO e ainda não enviado). */
export function dueForEmail2(entry: OnboardingEntry, nowSec: number, days = 3): boolean {
  if (entry.email2_sent_at != null) return false;
  const anchor = reguaAnchorSec(entry);
  if (anchor == null) return false;
  return nowSec >= anchor + days * DAY_S;
}

/** Idade em dias completos desde a âncora da régua (`reguaAnchorSec`; null → null). */
export function ageDays(entry: OnboardingEntry, nowSec: number): number | null {
  const anchor = reguaAnchorSec(entry);
  if (anchor == null) return null;
  return Math.floor((nowSec - anchor) / DAY_S);
}

/**
 * Filtra as entries que precisam de refresh de status/stats nesta rodada —
 * mesmo critério que decide QUANDO buscar os dados que `buildRunPlan`
 * consome (#7922: extraído do `main()` de `onboarding-welcome-run.ts` pra
 * virar reusável — o executor de transporte Kit, #7922, precisa da MESMA
 * seleção; duplicá-la à mão arriscaria as duas discordarem sobre quando os
 * dados foram buscados, o mesmo bug de raiz que o #7741 já corrigiu uma vez
 * para o caminho Brevo). Comportamento preservado, exceto o #17275 — ver
 * `test/onboarding-state.test.ts` para os casos de regressão do #7741.
 */
export function selectCandidatesNeedingRefresh(
  entries: OnboardingEntry[],
  nowSec: number,
  email2Days: number,
  email3Days: number,
  opts: { staleUnconfirmedDays?: number } = {},
): OnboardingEntry[] {
  const staleDays = opts.staleUnconfirmedDays ?? STALE_UNCONFIRMED_DAYS;
  return entries.filter((e) => {
    const anchor = reguaAnchorSec(e);
    const awaitingConfirmation = e.email1_sent_at == null && e.status_detectado !== "active";
    // #10616: quem nunca confirmou o double opt-in há mais de N dias sai do
    // refresh DIÁRIO e passa a ser consultado 1×/semana (`isWeeklyRefreshSlot`).
    if (awaitingConfirmation && isStaleUnconfirmed(e, nowSec, staleDays) && !isWeeklyRefreshSlot(e.subscription_id, nowSec)) {
      return false;
    }
    // #17275: `active` sem e-mail 1 é status de rodada anterior (lote falho,
    // detecção) e autoriza envio: relê antes, senão quem cancelou entra no lote
    // e a conferência de audiência da tag barra o lote inteiro.
    const activeAwaitingEmail1 =
      e.email1_sent_at == null &&
      e.status_detectado === "active" &&
      e.email2_sent_at == null &&
      e.email3_state === "pending";
    const needsStatusRefresh =
      awaitingConfirmation ||
      activeAwaitingEmail1 ||
      (e.email2_sent_at == null && anchor != null && nowSec >= anchor + email2Days * DAY_S) ||
      (e.email3_state === "pending" && anchor != null && nowSec >= anchor + email3Days * DAY_S);
    return needsStatusRefresh;
  });
}

/**
 * #10616: dias sem confirmar o double opt-in depois dos quais a entrada sai
 * do refresh diário. Na 1ª rodada real do executor Kit (20/10/2026), 387 dos
 * candidatos eram cadastros `inactive` que nunca confirmaram — 192 detectados
 * há mais de 30 dias — e consultá-los todos, todo dia, em sequência, gerava
 * 429 no Kit (também concorrendo com a rodada Brevo).
 *
 * Premissa registrada (desenho mais simples dos dois sugeridos na issue):
 * refresh ESPAÇADO semanal, não estado terminal. Terminal exigiria um estado
 * novo no e-mail 1 (store + funil + Studio) e mataria a régua de quem
 * confirma tarde; o espaçamento mantém a pessoa alcançável — quem confirmar
 * depois do dia 30 recebe o e-mail 1 com até 7 dias de atraso.
 */
export const STALE_UNCONFIRMED_DAYS = 30;

/** `true` quando a entrada aguarda confirmação há mais de `staleDays`,
 *  medido de `detected_at` (data de entrada no store). `detected_at`
 *  ilegível → `false` (fail-safe: continua no refresh diário). @pure */
export function isStaleUnconfirmed(entry: OnboardingEntry, nowSec: number, staleDays = STALE_UNCONFIRMED_DAYS): boolean {
  const ms = Date.parse(entry.detected_at);
  if (!Number.isFinite(ms)) return false;
  return nowSec - Math.floor(ms / 1000) > staleDays * DAY_S;
}

/**
 * Dia da semana (0-6, por dia UTC) em que uma entrada "parada" é consultada.
 * Hash estável do `subscription_id`, não um dia fixo pra todas: espalha o
 * volume (~1/7 por dia) em vez de concentrar as ~200 consultas num dia só —
 * que recriaria o 429 que o espaçamento existe pra evitar. @pure
 */
export function isWeeklyRefreshSlot(subscriptionId: string, nowSec: number): boolean {
  let h = 0;
  for (let i = 0; i < subscriptionId.length; i++) h = (h * 31 + subscriptionId.charCodeAt(i)) >>> 0;
  return Math.floor(nowSec / DAY_S) % 7 === h % 7;
}

/** Stats por assinante que a decisão D+10 consome (expand[]=stats). */
export interface OpenStats {
  total_unique_opened?: number | null;
  total_clicked?: number | null;
}

export type Email3Decision =
  | { eligible: true }
  | { eligible: false; reason: "ja_decidido" | "aguardando_confirmacao" | "age<min" | "sem_abertura" | "stats_ausentes" };

/**
 * Decisão do e-mail 3 — condição INVERTIDA em #7599 (08/09/2026, decisão do
 * editor registrada na issue): o corpo trocou pela copy de apoio (ex-Kit),
 * e o pedido de apoio só faz sentido pra quem JÁ leu ao menos uma edição —
 * o oposto da condição anterior (reengajamento: zero aberturas+cliques).
 *
 * Elegível só se pendente, idade ≥ D+10, stats presentes e PELO MENOS UMA
 * abertura registrada (`total_unique_opened > 0`). Cliques deixaram de
 * fazer parte do critério — abertura é o sinal mínimo de "leu ao menos
 * uma edição" que a decisão do editor pede; exigir clique também seria mais
 * restritivo que o critério registrado. Stats ausentes → não elegível
 * (fail-safe: sem dado não há como checar a condição; após a janela de
 * tolerância o caller marca `skipped_sem_dados`). Zero aberturas em D+10 →
 * `sem_abertura`, que o caller trata como TERMINAL (`skipped_no_open`,
 * nunca reavaliado) — decisão explícita do editor: "quem tem zero
 * aberturas em D+10 simplesmente não recebe e-mail 3 nenhum por ora".
 */
export function email3Eligibility(
  entry: OnboardingEntry,
  stats: OpenStats | null | undefined,
  nowSec: number,
  days = 10,
): Email3Decision {
  if (entry.email3_state !== "pending") return { eligible: false, reason: "ja_decidido" };
  // #7723: D+10 conta da CONFIRMAÇÃO (`reguaAnchorSec`), não do cadastro —
  // mesmo motivo do D+3. Sem âncora, a régua não anda.
  const anchor = reguaAnchorSec(entry);
  if (anchor == null) return { eligible: false, reason: "aguardando_confirmacao" };
  const idade = nowSec - anchor;
  if (idade < days * DAY_S) return { eligible: false, reason: "age<min" };
  if (stats == null || stats.total_unique_opened == null) {
    return { eligible: false, reason: "stats_ausentes" };
  }
  if (stats.total_unique_opened <= 0) {
    return { eligible: false, reason: "sem_abertura" };
  }
  return { eligible: true };
}

/** Só envia e-mail pra quem confirmou assinatura na Beehiiv. */
export function shouldAttemptSend(beehiivStatus: string): boolean {
  return beehiivStatus === "active";
}

// ---------------------------------------------------------------------------
// Plano de execução (puro — o executor do script só performa ações)
// ---------------------------------------------------------------------------

export type RunAction =
  | { kind: "email1"; entry: OnboardingEntry }
  | { kind: "email2"; entry: OnboardingEntry }
  /**
   * UM campanha-rascunho Brevo pro cohort inteiro do dia (contatos são
   * criados/adicionados à lista D+10 pelo executor antes da campanha).
   */
  | { kind: "email3_campaign"; entries: OnboardingEntry[] };

export interface RunSkip {
  entry: OnboardingEntry;
  /** Onde parou: email1 | email2 | email3. */
  etapa: "email1" | "email2" | "email3";
  motivo:
    | "status_nao_active"
    | "corpo_pendente"
    | "snippet_invalido"
    | "snippet_ausente"
    | "age<min"
    | "sem_abertura"
    | "stats_ausentes"
    | "aguardando_confirmacao"
    | "kit_transport_ativo"
    | "escada_iniciada_na_brevo"
    | "kit_lot_existente"
    | "alterado_no_disco"
    | "envio_nao_confirmado";
  detalhe?: string;
}

export interface RunPlanResult {
  actions: RunAction[];
  skips: RunSkip[];
  /** Novos assinantes adicionados ao store nesta rodada (já como entries). */
  detectedEntries: OnboardingEntry[];
}

interface PlanSnippets {
  1: OnboardingSnippet | null;
  2: OnboardingSnippet | null;
  3: OnboardingSnippet | null;
}

/** #16427: envio anterior sem confirmação — nunca reenvia sozinho. */
function unconfirmedSkip(entry: OnboardingEntry, etapa: RunSkip["etapa"]): RunSkip | null {
  const at = entry[`${etapa}_unconfirmed_at`];
  if (!at) return null;
  return {
    entry,
    etapa,
    motivo: "envio_nao_confirmado",
    detalhe:
      `envio de ${at} sem confirmação: conferir na Brevo (logs transacionais ou campanhas); se não saiu, apagar ` +
      `${etapa}_unconfirmed_at no store; se saiu, preencher ${etapa === "email3" ? "email3_state=campaign_created" : `${etapa}_sent_at`} e apagar o campo`,
  };
}

function skipFor(
  entry: OnboardingEntry,
  etapa: RunSkip["etapa"],
  snippets: PlanSnippets,
  numero: 1 | 2 | 3,
): RunSkip | null {
  const snip = snippets[numero];
  if (snip == null) return { entry, etapa, motivo: "snippet_ausente", detalhe: `data/snippets/onboarding-${numero}.md não existe` };
  try {
    assertSnippetSendable(snip);
  } catch (e) {
    return {
      entry,
      etapa,
      motivo: snip.hasPendingMarker ? "corpo_pendente" : "snippet_invalido",
      detalhe: (e as Error).message,
    };
  }
  return null;
}

/**
 * Monta o plano da rodada a partir do estado JÁ ATUALIZADO das entries
 * (o executor refresha status/stats da Beehiiv antes de chamar isto).
 * Pureza garantida: nenhuma decisão de envio depende de I/O aqui —
 * exatamente o que os testes de segurança cobrem (plano com `--send`
 * implícito NUNCA contém ação cujo snippet esteja pendente).
 */
export function buildRunPlan(opts: {
  entries: OnboardingEntry[];
  /** Stats frescas por subscription_id (refreshadas da Beehiiv pelo executor antes do plano). */
  statsById: Record<string, OpenStats | null>;
  nowSec: number;
  email2Days: number;
  email3Days: number;
  email3GraceDays: number;
  snippets: PlanSnippets;
  /**
   * #7922 (fleet review da PR #10607): só o executor DONO do e-mail 3 da
   * entrada decide a elegibilidade e grava o estado final
   * (`skipped_no_open`/`skipped_sem_dados`) ou põe a entry no cohort. Sem
   * isto, a rodada Brevo (09:05) decidia e persistia o e-mail 3 de entradas
   * do Kit antes do filtro de dono. Ausente = decide pra todas (compat).
   */
  ownsEmail3?: (entry: OnboardingEntry) => boolean;
  /**
   * #10620: `true` quando os stats da entrada NÃO puderam ser lidos nesta
   * rodada por falha de consulta (refresh falho, 429/rede na leitura de
   * stats). Nesse caso "stats ausentes" não é falta de dado do assinante, é
   * falta de leitura — a entrada fica `pending` (retenta na próxima rodada,
   * com skip explícito) e NUNCA vira `skipped_sem_dados` terminal, mesmo
   * depois da janela de tolerância. Ausente = comportamento anterior.
   */
  statsUnavailable?: (entry: OnboardingEntry) => boolean;
}): RunPlanResult {
  const { entries, statsById, nowSec, email2Days, email3Days, email3GraceDays, snippets, ownsEmail3, statsUnavailable } = opts;
  const actions: RunAction[] = [];
  const skips: RunSkip[] = [];
  const detectedEntries: OnboardingEntry[] = [];

  // Cohort D+10 elegível acumula pra UMA campanha única no fim da rodada.
  const cohort3: OnboardingEntry[] = [];

  for (const entry of entries) {
    const isNovo = entry.email1_sent_at == null && entry.email2_sent_at == null && entry.email3_state === "pending";

    // --- E-mail 1: imediato na detecção ---
    if (isNovo && entry.status_detectado === "active") {
      // status ATUAL já foi refreshado pelo executor antes do plano; o campo
      // `status_detectado` carrega o valor fresco neste fluxo.
      const bloqueio = unconfirmedSkip(entry, "email1") ?? skipFor(entry, "email1", snippets, 1);
      if (bloqueio) skips.push(bloqueio);
      else actions.push({ kind: "email1", entry });
    } else if (isNovo && entry.status_detectado !== "active") {
      skips.push({ entry, etapa: "email1", motivo: "status_nao_active", detalhe: `status=${entry.status_detectado}` });
    }

    // #7723 (achado do review da PR #7741): entrada que já saiu de "nova" mas
    // não tem âncora fica FORA das duas escadas abaixo — `dueForEmail2` devolve
    // `false` e o gate do e-mail 3 não abre — e sairia da rodada sem ação E sem
    // skip, ou seja, invisível. Era exatamente o silêncio que o #5908 existe
    // pra evitar, e que o docstring de `reguaAnchorSec` promete não haver.
    // Emite o skip explícito. `isNovo` não entra aqui: quem ainda é novo já é
    // coberto pelo bloco do e-mail 1 acima (ação, ou skip `status_nao_active`).
    const semAncora = reguaAnchorSec(entry) == null;
    if (semAncora && !isNovo) {
      skips.push({
        entry,
        etapa: entry.email2_sent_at == null ? "email2" : "email3",
        motivo: "aguardando_confirmacao",
        detalhe: `email1_sent_at=${entry.email1_sent_at ?? "null"}`,
      });
    }

    // --- E-mail 2: D+3 ---
    if (dueForEmail2(entry, nowSec, email2Days) && !isNovo) {
      if (!shouldAttemptSend(entry.status_detectado)) {
        skips.push({ entry, etapa: "email2", motivo: "status_nao_active", detalhe: `status=${entry.status_detectado}` });
      } else {
        const bloqueio = unconfirmedSkip(entry, "email2") ?? skipFor(entry, "email2", snippets, 2);
        if (bloqueio) skips.push(bloqueio);
        else actions.push({ kind: "email2", entry });
      }
    }

    // --- E-mail 3: D+10 condicional ---
    // #7723: D+10 conta da CONFIRMAÇÃO (`reguaAnchorSec`), não do cadastro.
    const anchor3 = reguaAnchorSec(entry);
    if (
      entry.email3_state === "pending" &&
      anchor3 != null &&
      nowSec >= anchor3 + email3Days * DAY_S &&
      (ownsEmail3 == null || ownsEmail3(entry))
    ) {
      const dec = email3Eligibility(entry, statsById[entry.subscription_id] ?? null, nowSec, email3Days);
      const semConfirmacao = unconfirmedSkip(entry, "email3");
      if (semConfirmacao) {
        // #16427: nem cohort nem estado terminal enquanto o editor não conferir.
        skips.push(semConfirmacao);
      } else if (dec.eligible && nowSec >= anchor3 + (email3Days + email3GraceDays) * DAY_S) {
        // #10603: elegível mas já fora da janela D+10 + tolerância = backlog
        // que o bug do `folderId` represou. Decisão do editor (20/10/2026):
        // descartar, nunca enviar atrasado (o texto é da sequência de
        // boas-vindas). Sem isto, consertar a lista dispararia o backlog todo.
        entry.email3_state = "skipped_backlog_descartado";
        entry.email3_decided_at = new Date(nowSec * 1000).toISOString();
      } else if (dec.eligible) {
        cohort3.push(entry);
      } else if (dec.reason === "sem_abertura") {
        // #7599: condição invertida — zero aberturas em D+10 é TERMINAL
        // (nunca reavaliado), não mais o gatilho de envio.
        entry.email3_state = "skipped_no_open";
        entry.email3_decided_at = new Date(nowSec * 1000).toISOString();
      } else if (dec.reason === "stats_ausentes" && statsUnavailable?.(entry) === true) {
        // #10620: leitura falhou nesta rodada — retentável, nunca terminal.
        skips.push({ entry, etapa: "email3", motivo: "stats_ausentes", detalhe: "consulta de stats falhou nesta rodada — retenta na próxima" });
      } else if (
        dec.reason === "stats_ausentes" &&
        nowSec >= anchor3 + (email3Days + email3GraceDays) * DAY_S
      ) {
        entry.email3_state = "skipped_sem_dados";
        entry.email3_decided_at = new Date(nowSec * 1000).toISOString();
      }
      // "age<min" não deveria ocorrer (guard acima), "ja_decidido" idem;
      // "stats_ausentes" dentro da tolerância fica pendente pra próxima rodada.
    }

    if (isNovo) detectedEntries.push(entry);
  }

  if (cohort3.length > 0) {
    const bloqueio = skipFor(cohort3[0], "email3", snippets, 3);
    if (bloqueio) {
      // Um skip pro cohort inteiro (mesmo snippet) + registro individual leve.
      skips.push(bloqueio);
    } else {
      actions.push({ kind: "email3_campaign", entries: cohort3 });
    }
  }

  return { actions, skips, detectedEntries };
}

// ---------------------------------------------------------------------------
// #7599: troca de backend de detecção (Beehiiv → Kit) — cursor precisa
// re-bootstrapar, nunca reusar valor calculado sob a fonte antiga
// ---------------------------------------------------------------------------

/**
 * `true` quando o cursor persistido NÃO tem procedência CONHECIDA e SEGURA
 * contra o backend atual — Beehiiv usa `created` (epoch segundos da API
 * pública v2), Kit usa `created_at` (ISO, convertido) — e reusar o cursor
 * antigo sob a fonte nova é exatamente a classe de erro silencioso que
 * causou o #6043 (585 e-mails retroativos por um filtro que não fazia o
 * que parecia fazer). A #7599 é justamente essa migração acontecendo de
 * novo (Beehiiv → Kit em 04/09/2026, #7388) — inclusive com o mesmo risco
 * concreto de assinantes MIGRADOS em bloco carregarem `created_at` do
 * MOMENTO DA IMPORTAÇÃO em vez da data real de cadastro (mesma armadilha
 * documentada em CLAUDE.md pra `displayed_date`/`publish_date` da Beehiiv).
 *
 * `storedBackend == null` — store criado ANTES deste campo existir — é
 * exatamente o estado do store de PRODUÇÃO real na hora em que este guard
 * foi escrito (rodava há semanas sob Beehiiv sem nunca ter gravado
 * `last_detection_backend`). Tratar isso como "não é uma troca" (ausência
 * de sinal ≠ ausência de risco) deixaria o 1º `--send` pós-merge deste PR
 * comparar o cursor Beehiiv-era direto contra `created_at` do Kit sem
 * NENHUM re-bootstrap — reabrindo o #6043 pela porta dos fundos. Por isso
 * `null`/`undefined` conta como DESCONHECIDO, não como "mesmo backend": só
 * `storedBackend === currentBackend` (ambos conhecidos e iguais) evita o
 * reset. O custo de um falso positivo (bootstrap desnecessário quando o
 * backend nunca mudou de fato, só o campo nunca foi gravado) é 1 rodada
 * sem detectar ninguém — o de um falso negativo é reenvio em massa.
 *
 * @pure testável sem I/O
 */
export function shouldResetCursorForBackendSwitch(
  storedBackend: "beehiiv" | "kit" | null | undefined,
  currentBackend: "beehiiv" | "kit",
): boolean {
  return storedBackend !== currentBackend;
}

/**
 * Sentinela de "não deu pra contar a coorte órfã" — o fetch da janela entre
 * o cursor antigo e o bootstrap falhou (rede, auth, backend fora do ar).
 * NUNCA confundir com `0`, que é a afirmação positiva "contei, e não havia
 * ninguém na janela": a decisão do editor sobre reinscrever depende de saber
 * qual dos dois é (#7665).
 */
export const BOOTSTRAP_GAP_COUNT_UNKNOWN = -1;

/**
 * Monta a nota de bootstrap de troca de backend de detecção (#7599) com o
 * relato da coorte órfã (#7665 residual).
 *
 * **O que a nota NÃO promete, de propósito.** A decisão do editor no #7665
 * foi *reportar*, nunca reinscrever: quem caiu na janela entre o cursor
 * antigo e o bootstrap não recebe boas-vindas automaticamente — reinscrever
 * é ação externa, tomada por quem lê o aviso. Por isso o texto diz
 * "reinscrever só sob decisão do editor" e o teste de regressão trava a
 * AUSÊNCIA de qualquer promessa de ação automática, não só a presença do
 * número.
 *
 * @pure testável sem I/O
 */
export function buildBackendSwitchNote(
  backendAnterior: "beehiiv" | "kit" | null | undefined,
  backend: "beehiiv" | "kit",
  gapCount: number,
  /** `false` quando o re-bootstrap veio de campo AUSENTE (backend nunca
   *  registrado, #7599), não de uma troca real. Aí não existe janela a
   *  reportar — e afirmar "0 cadastros" seria pior que omitir, porque diz
   *  ao editor que se mediu e não havia ninguém, quando não se mediu nada. */
  houveTrocaReal = true,
): string {
  const gapReport = !houveTrocaReal
    ? "; sem janela de coorte órfã (backend anterior desconhecido — nada a comparar)"
    : gapCount >= 0
      ? `; janela entre cursor antigo e bootstrap: ${gapCount} cadastros ` +
        `(coorte órfã — reinscrever só sob decisão do editor, #7665)`
      : "; não foi possível contar coorte órfã";
  return (
    `bootstrap (troca de backend de detecção ${backendAnterior} → ${backend}): cursor remarcado em now; ` +
    `nenhuma entrada retroativa adicionada (#7599)${gapReport}`
  );
}

// ---------------------------------------------------------------------------
// #7599: alarme de detecção zerada — item 4 da issue
// ---------------------------------------------------------------------------

/** Rodadas `--send` consecutivas com `detected_new === 0` que disparam o alarme. */
export const ZERO_DETECTION_ALARM_THRESHOLD_RUNS = 3;

/**
 * Atualiza o contador de rodadas consecutivas sem detecção — zera a
 * qualquer `detectedNew > 0`, incrementa caso contrário.
 *
 * @pure testável sem I/O
 */
export function updateZeroDetectionStreak(previousStreak: number, detectedNew: number): number {
  return detectedNew > 0 ? 0 : previousStreak + 1;
}

/**
 * Mensagem de alarme quando o streak cruza o limiar — `null` abaixo dele.
 * A rodada de origem do #7599 é exatamente o cenário que este alarme
 * existe pra pegar: a detecção lendo da fonte errada saía "verde"
 * (`detected_new: 0`, exit 0) indefinidamente, sem nenhum sinal.
 *
 * @pure testável sem I/O
 */
export function zeroDetectionAlarm(
  streak: number,
  threshold: number = ZERO_DETECTION_ALARM_THRESHOLD_RUNS,
): string | null {
  if (streak < threshold) return null;
  return (
    `ALARME: ${streak} rodadas --send consecutivas com 0 novos assinantes detectados ` +
    `(limiar ${threshold}) — possível quebra silenciosa na detecção (fonte errada, filtro no-op, etc). ` +
    `Ver #7599.`
  );
}

/** #10603: rodadas `--send` seguidas com `email3_campaign` falhando que disparam o alarme. */
export const EMAIL3_FAILURE_ALARM_THRESHOLD_RUNS = 2;

/** Zera quando a rodada não falhou no e-mail 3; incrementa quando falhou. @pure */
export function updateEmail3FailureStreak(previousStreak: number, failedThisRun: boolean): number {
  return failedThisRun ? previousStreak + 1 : 0;
}

/** Mensagem de alarme quando o e-mail 3 falha em rodadas seguidas — `null` abaixo do limiar. @pure */
export function email3FailureAlarm(
  streak: number,
  lastError: string | null | undefined,
  threshold: number = EMAIL3_FAILURE_ALARM_THRESHOLD_RUNS,
): string | null {
  if (streak < threshold) return null;
  return (
    `ALARME: ${streak} rodadas --send consecutivas com falha em email3_campaign (limiar ${threshold})` +
    `${lastError ? ` — último erro: ${lastError}` : ""}. O pedido de apoio D+10 não está saindo. Ver #10603.`
  );
}

// ---------------------------------------------------------------------------
// #8966: guard de mútua-exclusão Brevo x Kit para candidatos NOVOS
// ---------------------------------------------------------------------------

export type OnboardingTransport = "brevo" | "kit";

/**
 * Decisão ÚNICA de qual transporte é dono do próximo passo (e-mail 1, 2 ou
 * 3) de uma entrada — fonte de verdade consultada pelos DOIS executores
 * (`onboarding-welcome-run.ts`/Brevo e `onboarding-kit-transport-run.ts`/Kit)
 * pra que a mútua-exclusão do corte Brevo→Kit (#7922 §2.4, #8966) nunca
 * dependa de duas implementações concordarem por acaso — a raiz do achado
 * original: os dois executores rodam sobre o mesmo `buildRunPlan` sem
 * checagem cruzada nenhuma.
 *
 * **Regra do corte é NUNCA retroativa (docs/onboarding-kit-cutover.md §2):
 * entrada que começou num transporte termina nesse transporte.** Não dá pra
 * decidir isso olhando só o snapshot do plano (`RunAction` não carrega
 * histórico de transporte) — por isso a decisão consulta o campo de
 * proveniência já persistido na entry:
 *
 *   - Kill switch desligado (`kitTransportEnabled === false` — o rollback
 *     do §6; ligado em produção desde 20/10/2026): Brevo é dona de tudo. O
 *     guard de lote Kit existente (#8979) continua impedindo a Brevo de
 *     reenviar o que o Kit já entregou.
 *   - Kill switch ligado — em ordem, a primeira regra que casa vence:
 *       1. `email1_transport` gravado na entry (#9015) → esse transporte,
 *          para e-mail 1, 2 e 3. É a proveniência EXPLÍCITA, gravada no envio
 *          (`applySendResult` → brevo, `applyKitLotToEntries` → kit) e na
 *          semeadura (→ brevo).
 *       2. `seeded_by` presente (#9015) → `brevo`. Seeds (#7660/#7674/
 *          #7675) existem justamente pra Brevo continuar a escada, e o Kit
 *          os exclui da seleção (`cohort_excluida_manual`) — resolver pra
 *          `kit` deixava NENHUM lado enviando. Cobre seeds legados sem
 *          `email1_transport`.
 *       3. `email1` → `kit`: é SEMPRE o primeiro toque de uma entrada NOVA
 *          (`buildRunPlan` só produz essa ação quando `email1_sent_at ==
 *          null`) — a partir do corte, toda entrada nova é do Kit.
 *       4. `email2`/`email3` sem proveniência gravada → `brevo`. Até o #9014 o Kit
 *          nunca gravava `email1_sent_at`, então todo e-mail 1 já enviado
 *          sem `email1_transport` foi da Brevo. A versão anterior inferia o
 *          dono de `email1_brevo_id != null` e errava pra seeds e pra envios
 *          Brevo com id nulo/zerado por `--cancel-pending` (#9015).
 *
 * **E-mail 3 entra na decisão de DONO desde 20/10/2026 (#7922)** — segue o
 * transporte do e-mail 1 da MESMA entrada, igual ao e-mail 2. Até ali o
 * `email3_campaign` ficava fora (o #8966 pedia só e-mail 1/2) e os DOIS
 * executores planejavam o e-mail 3 das mesmas entradas: como a Brevo roda
 * antes do Kit, o e-mail 3 de quem entrou pelo Kit acabava na campanha
 * Brevo (rascunho, quebrada na #10603). A elegibilidade e o estado final
 * também são só do dono (`buildRunPlan` com `ownsEmail3`,
 * `stripForeignEmail3Delta`). Continuam valendo, como
 * defesa em profundidade: o estado da entry (`email3_state` deixa de ser
 * `pending` quando um transporte cria a campanha/lote), a checagem de LOTE
 * Kit do e-mail 3 nos dois filtros (#9059 lado Kit, #9151 lado Brevo) e a
 * releitura do disco sob lock antes do envio Brevo
 * (`dropActionsCoveredOnDisk`).
 *
 * @pure testável sem I/O
 */
export function ownerTransportFor(
  entry: OnboardingEntry,
  kind: OnboardingKitLotKind,
  kitTransportEnabled: boolean,
): OnboardingTransport {
  if (!kitTransportEnabled) return "brevo";
  if (entry.email1_transport != null) return entry.email1_transport;
  if (entry.seeded_by) return "brevo";
  if (kind === "email1") return "kit";
  return "brevo";
}

/**
 * Dono do PRÓXIMO passo da entrada para decidir quem a refresca (#10677).
 * E-mail 2 e 3 seguem o mesmo dono (o do e-mail 1), então basta distinguir
 * "ainda no e-mail 1" de "escada já começou". Fonte única dos dois
 * executores: o Kit (`onboarding-kit-transport-run.ts`, fix P2 da PR #10607)
 * refresca só o que é dele, e a Brevo (`onboarding-welcome-run.ts`) também —
 * antes ela consultava `GET /subscribers/{id}` + `/stats` no Kit pras entradas
 * do transporte Kit e jogava o resultado fora (`kit_transport_ativo`),
 * gastando o balde de rate limit que o passo Kit seguinte precisa.
 *
 * @pure testável sem I/O
 */
export function refreshOwnerFor(entry: OnboardingEntry, kitTransportEnabled: boolean): OnboardingTransport {
  return ownerTransportFor(entry, entry.email1_sent_at == null ? "email1" : "email3", kitTransportEnabled);
}

/**
 * #10678: resultado do e-mail 3 numa rodada `--send` do executor Brevo.
 * `no_attempt` = a rodada não tentou `email3_campaign` (sem cohort elegível).
 */
export type Email3RunOutcome = "ok" | "failed" | "no_attempt";

/**
 * #10678: `true` enquanto existir entrada da BREVO com e-mail 3 ainda
 * alcançável — `pending` e com âncora da régua (sem âncora o gate do e-mail 3
 * nunca abre, ver `buildRunPlan`). É o que separa "não tentou HOJE" (cohort
 * pode aparecer amanhã) de "não há mais nada a tentar" (escadas Brevo
 * esgotadas depois do flip pro Kit, #7922).
 *
 * @pure testável sem I/O
 */
export function hasReachableBrevoEmail3(entries: readonly OnboardingEntry[], kitTransportEnabled: boolean): boolean {
  return entries.some(
    (e) =>
      e.email3_state === "pending" &&
      reguaAnchorSec(e) != null &&
      ownerTransportFor(e, "email3", kitTransportEnabled) === "brevo",
  );
}

/**
 * #10678: próximo valor do streak de falha do e-mail 3. Tentativa → zera
 * (ok) ou incrementa (falhou), como `updateEmail3FailureStreak`. Rodada SEM
 * tentativa mantém o streak enquanto ainda houver e-mail 3 Brevo alcançável
 * (a próxima tentativa decide) e ZERA quando não há mais nada a tentar —
 * antes o streak congelava em ≥2 e a issue do alarme (`EMAIL3_CHECK` do
 * `onboarding-continuity-alarm.ts`, avaliado toda rodada) nunca fechava.
 *
 * @pure testável sem I/O
 */
export function nextEmail3FailureStreak(
  previousStreak: number,
  outcome: Email3RunOutcome,
  attemptStillPossible: boolean,
): number {
  if (outcome === "no_attempt") return attemptStillPossible ? previousStreak : 0;
  return updateEmail3FailureStreak(previousStreak, outcome === "failed");
}

/** Campos do e-mail 3 que só o executor DONO da entrada pode gravar (#7922). */
export const EMAIL3_OWNED_FIELDS = ["email3_state", "email3_decided_at", "email3_campaign_id", "email3_kit_lot_id", "email3_scheduled_at"] as const;

/**
 * #7922 (fleet review da PR #10607): antes de persistir a rodada de um
 * executor, devolve os campos do e-mail 3 de toda entry ALHEIA (`isForeign`)
 * ao valor do `baseline` — o delta da rodada fica vazio nesses campos e o
 * merge (`persistStoreDelta`) nunca os escreve, nem num conflito em que o
 * valor desta rodada prevaleceria. Muta `updated`; devolve quantas entries
 * tiveram campo revertido.
 *
 * @pure (sem I/O — só muta o objeto recebido)
 */
export function stripForeignEmail3Delta(
  baseline: { entries: Record<string, OnboardingEntry> },
  updated: { entries: Record<string, OnboardingEntry> },
  isForeign: (entry: OnboardingEntry) => boolean,
): number {
  let n = 0;
  for (const [id, upd] of Object.entries(updated.entries)) {
    const base = baseline.entries[id];
    if (!base || !isForeign(base)) continue;
    const u = upd as unknown as Record<string, unknown>;
    const b = base as unknown as Record<string, unknown>;
    let touched = false;
    for (const k of EMAIL3_OWNED_FIELDS) {
      if (JSON.stringify(u[k]) === JSON.stringify(b[k])) continue;
      if (b[k] === undefined) delete u[k];
      else u[k] = b[k];
      touched = true;
    }
    if (touched) n++;
  }
  return n;
}

/**
 * Aplica, sobre o plano JÁ MONTADO pelo executor Brevo (`buildRunPlan`), o
 * lado BREVO do guard de mútua-exclusão: qualquer ação `email1`/`email2`
 * cujo dono (`ownerTransportFor`) não seja `"brevo"` vira skip
 * `kit_transport_ativo`, nunca ação. No `email3_campaign` a decisão é por
 * entry do cohort (desde 20/10/2026, #7922): entry de dono Kit sai com o
 * mesmo skip `kit_transport_ativo`; antes disso, e com o switch ligado OU
 * desligado, entries já num lote Kit de e-mail 3 não-cancelado saem com
 * `kit_lot_existente` (#9151).
 *
 * **#8979 — checagem de lote Kit é MECÂNICA e roda SEMPRE, independente do
 * kill switch (`kitTransportEnabled`).** Antes deste fix, o switch
 * desligado era passagem livre byte a byte — exatamente o "fallback cego"
 * que `docs/onboarding-kit-cutover.md` §6.3 proíbe no procedimento de
 * rollback: uma entrada que recebeu e-mail 1/2 por um lote Kit (até o
 * #9014 gravado só em `store.kit_transport.lots`, sem tocar
 * `email{1,2}_sent_at`; desde então os dois são gravados, e esta checagem
 * virou defesa em profundidade) ficaria `null` nesses campos pro lado Brevo,
 * que a reenviaria assim que o switch fosse desligado. Agora, para CADA ação `email1`/`email2`, primeiro
 * consultamos `findKitLotForEntry`: se existir um lote Kit para esta etapa
 * e ele não estiver `cancelled` (`pending`/`created`/`scheduled`/
 * `completed` todos contam — conservador, doc §6.3), a ação vira skip
 * `kit_lot_existente` e a Brevo nunca a alcança, com switch ligado OU
 * desligado. Só depois disso é que a lógica de proveniência baseada no
 * switch (abaixo) se aplica.
 *
 * Sem nenhum lote Kit para a entrada (`kitLots` vazio, ou nenhum lote cobre
 * esta etapa) e com o switch desligado, o comportamento é o de sempre:
 * passagem livre pro lado Brevo.
 *
 * @pure testável sem I/O
 */
export function filterBrevoPlanForKitCutover(
  plan: RunPlanResult,
  kitTransportEnabled: boolean,
  kitLots: readonly OnboardingKitLot[] = [],
): RunPlanResult {
  if (!kitTransportEnabled && kitLots.length === 0) return plan;

  const actions: RunAction[] = [];
  const skips: RunSkip[] = [...plan.skips];

  for (const action of plan.actions) {
    if (action.kind === "email3_campaign") {
      // #9151 item 2: espelho do #9059 (que só existia no lado Kit) — entry
      // já coberta por um lote Kit de e-mail 3 não-cancelado nunca entra no
      // rascunho D+10 da Brevo, mesmo com `email3_state` ainda `pending`
      // (marcação perdida, ou lote anterior ao #9058 sem `--reconcile`).
      // Conservador como o e-mail 1/2 deste lado: `pending` também conta.
      const remaining: OnboardingEntry[] = [];
      for (const entry of action.entries) {
        const lot3 = findKitLotForEntry(kitLots, "email3", entry.subscription_id);
        // #7922: `schedule_failed` = broadcast nunca agendado — não cobre nada.
        if (lot3 == null || lot3.status === "cancelled" || lot3.schedule_failed === true) {
          remaining.push(entry);
          continue;
        }
        skips.push({
          entry,
          etapa: "email3",
          motivo: "kit_lot_existente",
          detalhe:
            `lote Kit ${lot3.status} (${lot3.lot_id}) já cobre o e-mail 3 desta entrada — ` +
            `Brevo não cria rascunho (#9151)`,
        });
      }
      // #7922 (20/10/2026): dono do e-mail 3 = transporte do e-mail 1.
      const brevoOwned: OnboardingEntry[] = [];
      for (const entry of remaining) {
        if (kitTransportEnabled && ownerTransportFor(entry, "email3", kitTransportEnabled) !== "brevo") {
          skips.push({
            entry,
            etapa: "email3",
            motivo: "kit_transport_ativo",
            detalhe:
              "onboarding.kit_transport.enabled=true — e-mail 1 desta entrada foi servido pelo Kit " +
              "(email1_transport=kit); o e-mail 3 sai pelo Kit (#7922)",
          });
          continue;
        }
        brevoOwned.push(entry);
      }
      if (brevoOwned.length > 0) actions.push({ ...action, entries: brevoOwned });
      continue;
    }

    const kitLot = findKitLotForEntry(kitLots, action.kind, action.entry.subscription_id);
    if (kitLot != null && kitLot.status !== "cancelled" && kitLot.schedule_failed !== true) {
      skips.push({
        entry: action.entry,
        etapa: action.kind,
        motivo: "kit_lot_existente",
        detalhe:
          `lote Kit ${kitLot.status} (${kitLot.lot_id}) já cobre esta etapa — ` +
          `Brevo não reenvia (#8979, doc §6.3), inclusive com kit_transport.enabled=false`,
      });
      continue;
    }

    if (!kitTransportEnabled) {
      actions.push(action);
      continue;
    }

    if (ownerTransportFor(action.entry, action.kind, kitTransportEnabled) !== "brevo") {
      skips.push({
        entry: action.entry,
        etapa: action.kind,
        motivo: "kit_transport_ativo",
        detalhe:
          action.kind === "email1"
            ? "onboarding.kit_transport.enabled=true — candidato novo é servido pelo transporte Kit"
            : "onboarding.kit_transport.enabled=true — e-mail 1 desta entrada foi servido pelo Kit " +
              "(email1_transport=kit); a escada termina no transporte onde começou",
      });
      continue;
    }
    actions.push(action);
  }

  return { ...plan, actions, skips };
}

/**
 * Espelho de `filterBrevoPlanForKitCutover` pro lado KIT: aplicado por
 * `onboarding-kit-transport-run.ts` sobre o plano que ELE monta com o mesmo
 * `buildRunPlan`. Sem isto, uma entrada cujo e-mail 1 já saiu pela Brevo
 * (`email1_brevo_id != null`) — devida no e-mail 2 — seria planejada pelos
 * DOIS executores simultaneamente: o guard do lado Brevo já a mantém lá
 * (`ownerTransportFor` devolve `"brevo"`), mas nada IMPEDIA o executor Kit
 * de processar a mesma ação até este filtro existir (#8966, achado do
 * coordenador: metade Kit faltando na fatia original desta issue).
 *
 * Qualquer ação `email1`/`email2` cujo dono não seja `"kit"` vira skip
 * `escada_iniciada_na_brevo`. No `email3_campaign` a decisão de dono é por
 * entry do cohort desde 20/10/2026 (#7922, mesmo skip
 * `escada_iniciada_na_brevo`), depois da checagem do #9059: entries já num
 * lote Kit de e-mail 3 confirmado saem com `kit_lot_existente`.
 *
 * Nota: com o kill switch DESLIGADO, `ownerTransportFor` devolve `"brevo"`
 * pra tudo — este filtro esvaziaria o plano Kit por completo nesse estado.
 * Isso é correto pro propósito do guard (Kit desligado não é dono de
 * ninguém), e não conflita com o procedimento de dry-run pré-flip descrito
 * em docs/onboarding-kit-cutover.md §3 item 2, porque esse dry-run só roda
 * DEPOIS de `kit_transport.enabled` já ter sido ligado no config lido.
 *
 * **#9014 — `kitLots`:** além do dono, qualquer ação `email1`/`email2` cuja
 * entrada já esteja num lote Kit CONFIRMADO desta etapa, de qualquer dia
 * (`hasConfirmedKitLotForEntry`), vira skip `kit_lot_existente`. A dedup de
 * lote do executor é só por `kind+dateIso` (`findLatestLotForKindDate`) —
 * sem esta checagem, se a marcação de `email{1,2}_sent_at` falhasse, a mesma
 * pessoa entraria num lote novo no dia seguinte.
 *
 * @pure testável sem I/O
 */
export function filterKitPlanForBrevoInFlight(
  plan: RunPlanResult,
  kitTransportEnabled: boolean,
  kitLots: readonly OnboardingKitLot[] = [],
): RunPlanResult {
  const actions: RunAction[] = [];
  const skips: RunSkip[] = [...plan.skips];

  for (const action of plan.actions) {
    if (action.kind === "email3_campaign") {
      // #9059: defesa em profundidade, espelho do e-mail 1/2 — entrada já
      // num lote Kit de e-mail 3 confirmado (de qualquer dia) nunca entra num
      // rascunho novo, mesmo que a marcação de `email3_state` tenha se perdido.
      const remaining: OnboardingEntry[] = [];
      for (const entry of action.entries) {
        const confirmed3 = hasConfirmedKitLotForEntry(kitLots, "email3", entry.subscription_id);
        if (confirmed3 == null) {
          remaining.push(entry);
          continue;
        }
        skips.push({
          entry,
          etapa: "email3",
          motivo: "kit_lot_existente",
          detalhe:
            `lote Kit ${confirmed3.status} (${confirmed3.lot_id}) já preparou o e-mail 3 pra esta entrada — ` +
            `nunca entra num lote novo (#9059)`,
        });
      }
      // #7922 (20/10/2026): dono do e-mail 3 = transporte do e-mail 1.
      const kitOwned: OnboardingEntry[] = [];
      for (const entry of remaining) {
        if (ownerTransportFor(entry, "email3", kitTransportEnabled) !== "kit") {
          skips.push({
            entry,
            etapa: "email3",
            motivo: "escada_iniciada_na_brevo",
            detalhe: kitTransportEnabled
              ? "escada desta entrada começou na Brevo (email1_transport=brevo, seed, ou e-mail 1 legado) — o e-mail 3 sai lá"
              : "onboarding.kit_transport.enabled=false — Brevo é dono de todas as entradas",
          });
          continue;
        }
        kitOwned.push(entry);
      }
      if (kitOwned.length > 0) actions.push({ ...action, entries: kitOwned });
      continue;
    }
    const confirmedLot = hasConfirmedKitLotForEntry(kitLots, action.kind, action.entry.subscription_id);
    if (confirmedLot != null) {
      skips.push({
        entry: action.entry,
        etapa: action.kind,
        motivo: "kit_lot_existente",
        detalhe:
          `lote Kit ${confirmedLot.status} (${confirmedLot.lot_id}) já enviou esta etapa pra esta entrada — ` +
          `nunca entra num lote novo (#9014)`,
      });
      continue;
    }
    if (ownerTransportFor(action.entry, action.kind, kitTransportEnabled) !== "kit") {
      skips.push({
        entry: action.entry,
        etapa: action.kind,
        motivo: "escada_iniciada_na_brevo",
        detalhe: kitTransportEnabled
          ? "escada desta entrada começou na Brevo (email1_transport=brevo, seed, ou e-mail 1 legado) — termina lá"
          : "onboarding.kit_transport.enabled=false — Brevo é dono de todas as entradas",
      });
      continue;
    }
    actions.push(action);
  }

  return { ...plan, actions, skips };
}

/**
 * #9151 (review da PR #9181, achado 2): o plano Brevo é montado sobre o
 * snapshot lido no início do `main()`, que envelhece durante o refresh de
 * rede por candidato. Um `--send`/`--reconcile` Kit que grave lote ou
 * `email{1,2}_sent_at` nessa janela não é visto — e a Brevo enviaria a mesma
 * etapa na MESMA rodada. O caller relê o store do disco (sob o lock) logo
 * antes do loop de envio e passa aqui: ação cuja etapa já foi enviada/
 * decidida no disco, ou coberta por lote Kit não-cancelado, vira skip
 * `alterado_no_disco`.
 *
 * @pure — não muta `plan` nem `fresh`.
 */
export function dropActionsCoveredOnDisk(plan: RunPlanResult, fresh: OnboardingStore): RunPlanResult {
  const lots = Object.values(fresh.kit_transport?.lots ?? {});
  const actions: RunAction[] = [];
  const skips: RunSkip[] = [...plan.skips];
  const covered = (entry: OnboardingEntry, kind: "email1" | "email2" | "email3"): string | null => {
    const disk = fresh.entries[entry.subscription_id];
    if (disk?.[`${kind}_unconfirmed_at`]) return `${kind}_unconfirmed_at gravado no disco (#16427)`;
    if (kind === "email1" && disk?.email1_sent_at != null) return "email1_sent_at já gravado no disco";
    if (kind === "email2" && disk?.email2_sent_at != null) return "email2_sent_at já gravado no disco";
    if (kind === "email3" && disk != null && disk.email3_state !== "pending") return `email3_state=${disk.email3_state} no disco`;
    const lot = findKitLotForEntry(lots, kind, entry.subscription_id);
    if (lot != null && lot.status !== "cancelled") return `lote Kit ${lot.status} (${lot.lot_id}) gravado no disco`;
    return null;
  };
  for (const action of plan.actions) {
    if (action.kind === "email3_campaign") {
      const remaining: OnboardingEntry[] = [];
      for (const entry of action.entries) {
        const why = covered(entry, "email3");
        if (why == null) remaining.push(entry);
        else skips.push({ entry, etapa: "email3", motivo: "alterado_no_disco", detalhe: `${why} durante a rodada (#9151)` });
      }
      if (remaining.length > 0) actions.push({ ...action, entries: remaining });
      continue;
    }
    const why = covered(action.entry, action.kind);
    if (why == null) actions.push(action);
    else skips.push({ entry: action.entry, etapa: action.kind, motivo: "alterado_no_disco", detalhe: `${why} durante a rodada (#9151)` });
  }
  return { ...plan, actions, skips };
}
