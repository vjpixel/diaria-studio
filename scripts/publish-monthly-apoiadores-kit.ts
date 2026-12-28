#!/usr/bin/env node
/**
 * scripts/publish-monthly-apoiadores-kit.ts (#7633, Passo 2 da skill
 * `/diaria-mensal-apoiadores`)
 *
 * Cria o broadcast do envio extra pros apoiadores Clube/Conselho/Núcleo (#12613) na base
 * própria (Kit) — **agendado por padrão no 1º sábado do mês de envio, 06:00
 * BRT (#9473) quando faltam >=24h; rascunho caso contrário ou com `--draft`**.
 * Sucessor de
 * `publish-monthly-apoiadores-brevo.ts` (#4593), que por sua vez sucede o
 * paste manual no Beehiiv do #4482.
 *
 * O canal Brevo **enviou uma edição de verdade** (ciclo 2607-08, 04/08/2026,
 * 10 entregues — #7655), ainda que a campanha tenha sido criada à mão no
 * painel, não por este script.
 *
 * ## Pipeline
 *
 *   1. `renderMonthlyApoiadoresKitEmail(cycle)` (injetável) monta o HTML
 *      final a partir do MESMO `draft.md` do envio Clarice — filtro de seções
 *      Clarice-only, UTM próprio (`mensal-apoiadores-kit`), merge tag Liquid
 *      do Kit no voto do "É IA?", relink pra edição diária de origem.
 *   2. Guards de pré-condição fora de `--dry-run`: nome da tag configurado,
 *      credencial do Kit no ambiente, idempotência (state do ciclo).
 *   3. Audiência: resolve a tag POR NOME (`findTagIdByName`, que nunca cria) e
 *      recusa se ela não existir ou estiver vazia.
 *   4. Cria o broadcast (`POST /v4/broadcasts`). **Desde o #9473, agendado
 *      por padrão pela REGRA** — 1º sábado do mês de ENVIO, 06:00 BRT
 *      (`platform.config.json` → `monthly_send_schedule`, helper
 *      `lib/mensal/monthly-send-schedule.ts`). Se o instante da regra estiver
 *      a menos de 24h (#8205) ou já tiver passado, cai pra **rascunho** com
 *      aviso (nunca agenda em cima da hora). `--draft` força rascunho
 *      (`send_at: null`); `--schedule ISO` (#7867 item 1) força um horário
 *      explícito. Agendado (pela regra ou por `--schedule`) E confirmado na
 *      releitura (status `scheduled` com `send_at`, #12739), grava
 *      `status: "sent"` direto no state,
 *      dispensando `--mark-sent` (`send-monthly-apoiadores.ts`) no caminho
 *      automatizado — que continua existindo pro caminho manual. Sem guard
 *      de data (decisão explícita do editor, #7867): o script não checa
 *      `data/editions/` nem opina sobre colisão com a edição diária do dia —
 *      a escolha do horário é julgamento do editor.
 *   5. **Relê o broadcast e confere o `subscriber_filter` aplicado** — o 2xx
 *      da criação não é prova de que o filtro pegou, e o erro que passaria
 *      batido aqui é o pior do domínio (rascunho mirando a base inteira).
 *      Divergência aborta ALTO, depois de gravar o id no state pra que uma
 *      reexecução não crie um 2º rascunho por cima do problema; falha de rede
 *      na releitura é fail-soft (vira `kitAudienceVerified: null` + aviso).
 *      Mesma disciplina de `kit-diaria-stage5-dispatch.ts` (removido no #11225) (#6582).
 *
 * ## Duas escolhas de payload que não são detalhe
 *
 * - **`subscriber_filter` sempre resolvido antes de montar o payload.** Filtro
 *   ausente/vazio no Kit significa **base INTEIRA** (#6126), não audiência
 *   nenhuma: o modo de falha deste canal é mandar o conteúdo exclusivo de
 *   apoiador pra todo mundo. Por isso a tag é resolvida, validada
 *   (`resolveApoiadoresTagId`) e conferida como não-vazia
 *   (`checkApoiadoresAudienceNotEmpty`) ANTES de qualquer criação.
 * - **`public: false`, ao contrário da anual e da diária.** Aquelas passam
 *   `public: true` justamente pra ganhar `public_url` com slug (#6323). Aqui
 *   isso seria publicar na web a recompensa que só quem apoia deveria
 *   receber. Sem `public_url`, o arquivo do envio não fica acessível fora da
 *   caixa de entrada de quem recebeu — que é o ponto.
 *
 * ## Por que NÃO checa `publishing.newsletter.backend`
 *
 * `publish-annual-kit.ts` recusa rodar quando o backend da newsletter não é
 * `"kit"` — faz sentido lá, porque a anual vai pra MESMA audiência da diária,
 * e um backend em `"beehiiv"` significaria a base estar do outro lado. Aqui
 * não: a audiência é uma tag de apoiadores no Kit, mantida por
 * `sync-apoio-mensal-tag-kit.ts`, e existe independente de qual ESP manda a
 * diária. Amarrar os dois faria uma reversão temporária do canal diário
 * bloquear um envio que não tem nada a ver com ela. O guard equivalente aqui
 * é a audiência: sem tag resolvida e não-vazia, nada é criado.
 *
 * ## Idempotência (Passo 1 ↔ Passo 2)
 *
 * Fora de `--dry-run`, lê `data/monthly/{ciclo}/_internal/beehiiv-apoiadores-state.json`
 * (nome do arquivo é resíduo histórico, conteúdo é channel-agnostic) ANTES de
 * criar: se já existe `kitBroadcastId` pro ciclo ou o ciclo está `sent`,
 * aborta (exit 2). `--force` ignora os dois. Depois de criar, grava o id de
 * volta. `--dry-run` nunca lê nem grava o state.
 *
 * **Criação sem confirmação (#16449).** Antes do POST grava
 * `_internal/apoiadores-kit-create-intent.json`; o arquivo sai quando o id vai
 * para o state, ou quando a falha é certa (4xx, conexão recusada). Com ele
 * aberto, a reexecução procura no Kit pela `description` do ciclo: um achado é
 * adotado (e passa pela verificação de audiência); mais de um, ou consulta
 * impossível, recusa (exit 2). Nenhum achado com a tentativa há menos de 10
 * minutos (ou sem data válida) também recusa: a listagem pode atrasar e o POST
 * pode ainda estar em processamento. Adotado com horário diferente do pedido, o
 * state segue o que o Kit tem e o script sai com 3, mostrando o `--update`.
 *
 * ## `--update`: corrigir sem criar outro (#11813)
 *
 * `--force` cria um broadcast NOVO e deixa o anterior órfão — agendado, se já
 * estava, com risco de envio duplo (01/11/2026: tirar os boxes do broadcast
 * 26741332 exigiu PATCH manual por isso). `--update` faz `PATCH` no
 * `kitBroadcastId` já registrado: relê antes (só draft/scheduled), manda
 * conteúdo + filtro + `send_at` explícito (editar broadcast agendado zera o
 * `send_at`, armadilha 4 de `kit-client.ts`) e relê depois conferindo filtro,
 * horário e conteúdo (`updateApoiadoresKitBroadcast`). O horário padrão é o
 * atual do broadcast; `--schedule`/`--draft` sobrepõem. `--update` + `--force`
 * é erro.
 *
 * Exit codes: 1 uso/erro fatal · 2 guard de config/audiência/idempotência.
 *
 * Uso:
 *   npx tsx scripts/publish-monthly-apoiadores-kit.ts --cycle 2607-08 --dry-run
 *   npx tsx scripts/publish-monthly-apoiadores-kit.ts --cycle 2607-08
 *   npx tsx scripts/publish-monthly-apoiadores-kit.ts --cycle 2607-08 --force
 *   npx tsx scripts/publish-monthly-apoiadores-kit.ts --cycle 2607-08 --schedule "2026-09-15T10:00:00-03:00"
 *   npx tsx scripts/publish-monthly-apoiadores-kit.ts --cycle 2607-08 --draft
 *   npx tsx scripts/publish-monthly-apoiadores-kit.ts --cycle 2607-08 --update
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, getStringArg, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { requireMonthlyCycleArg, monthlyDir } from "./lib/mensal/monthly-paths.ts";
import { APOIO_EXCLUSIVE_PREVIEW_TEXT } from "./lib/shared/apoio-preview-text.ts";
import { KIT_MENSAL_APOIADORES_DESCRIPTION_PREFIX } from "./lib/shared/kit-extra-send.ts"; // #15079
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import {
  createBroadcast,
  updateBroadcast,
  KitCorruptedTextError,
  findTagIdByName,
  countKitTagMembers,
  buildTagFilter,
  type CreateBroadcastInput,
  type UpdateBroadcastInput,
  type KitSubscriberFilter,
} from "./lib/kit-broadcasts.ts";
import { getBroadcast, listAllBroadcasts } from "./lib/kit-client.ts";
import { findKitBroadcastsByDescription, isKitCreateCertainlyNotApplied } from "./lib/kit-create-reconcile.ts"; // #16449
import { confirmKitBroadcastSent, type KitSentConfirmation } from "./lib/mensal/apoiadores-kit-sent-confirmation.ts";
import {
  renderMonthlyApoiadoresKitEmail,
  type RenderedMonthlyApoiadoresKitEmail,
} from "./render-monthly-apoiadores-kit.ts";
import {
  resolveApoiadoresTagName,
  resolveApoiadoresTagId,
  checkApoiadoresAudienceNotEmpty,
  resolveApoiadoresAudience,
  type ResolvedAudienceTag,
  type KitApoiadoresChannelConfig,
} from "./lib/mensal/apoiadores-kit-channel.ts";
import {
  readApoiadoresState,
  writeApoiadoresState,
  decidePublishKitAction,
  buildApoiadoresKitPublishedState,
  buildApoiadoresKitScheduledState,
  type ApoiadoresState,
  readApoiadoresCreateIntent,
  writeApoiadoresCreateIntent,
  clearApoiadoresCreateIntent,
  apoiadoresCreateIntentPath,
  type ApoiadoresCreateIntent,
} from "./lib/mensal/monthly-apoiadores-state.ts";
import {
  decideMonthlySendAt,
  resolveMonthlySendSchedule,
  type MonthlySendScheduleConfig,
  type MonthlySendScheduleRule,
} from "./lib/mensal/monthly-send-schedule.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[publish-monthly-apoiadores-kit]";

export type ApoiadoresKitEmailContent = Pick<RenderedMonthlyApoiadoresKitEmail, "subject" | "previewText" | "html">;

/**
 * Nome do broadcast no painel do Kit. O Kit não tem campo "nome" separado do
 * assunto (diferente da Brevo, onde `name` é interno) — o que identifica o
 * envio no painel é o próprio `subject`, então o ciclo entra na `description`,
 * que é interna e não vai pro e-mail.
 */
export function buildApoiadoresKitDescription(cycle: string): string {
  return `${KIT_MENSAL_APOIADORES_DESCRIPTION_PREFIX}${cycle}`;
}

/**
 * Pura — monta o payload de `POST /v4/broadcasts`. `send_at` é `null`
 * (rascunho) quando `scheduleAt` é omitido; o `main()` passa o ISO da regra
 * (#9473) ou de `--schedule` (#7867 item 1) pra agendar via API — sem checagem de colisão com a edição diária, decisão
 * explícita do editor (ver docstring do módulo). SEMPRE inclui um
 * `subscriber_filter` de tag resolvida. `public: false` de propósito — ver
 * docstring do módulo.
 *
 * #7651: recebe `ResolvedAudienceTag`, não um `tagId: number` cru. O tipo é
 * construtível só por `resolveApoiadoresAudience`, que exige os três guards
 * de audiência — então "montei o payload sem ter conferido a audiência"
 * deixou de compilar, em vez de depender da ordem das chamadas no `main()`.
 */
export function buildApoiadoresKitBroadcastInput(
  content: ApoiadoresKitEmailContent,
  cycle: string,
  audience: ResolvedAudienceTag,
  /** ISO 8601, ou `null`/omitido = rascunho (#7867 item 1). */
  scheduleAt: string | null = null,
): CreateBroadcastInput {
  return {
    subject: content.subject,
    content: content.html,
    preview_text: content.previewText,
    description: buildApoiadoresKitDescription(cycle),
    send_at: scheduleAt,
    subscriber_filter: buildTagFilter(audience.tagId),
    public: false,
  };
}

export interface ApoiadoresKitDeps {
  /** Injetável pra teste — produção chama o render real (toca `data/monthly/`). */
  renderEmail: (cycle: string) => RenderedMonthlyApoiadoresKitEmail;
  readState: (monthlyDirPath: string) => ApoiadoresState | null;
  writeState: (monthlyDirPath: string, state: ApoiadoresState) => void;
  findTagId: (name: string, config?: KitConfig) => Promise<number | null>;
  countTagMembers: (tagId: number, config?: KitConfig) => Promise<number>;
  createBroadcast: (input: CreateBroadcastInput, config?: KitConfig) => Promise<{ id: number }>;
  /** #16449: intenção gravada antes do POST e a consulta que a reconcilia. */
  readIntent: (monthlyDirPath: string) => ApoiadoresCreateIntent | null;
  writeIntent: (monthlyDirPath: string, intent: ApoiadoresCreateIntent) => void;
  clearIntent: (monthlyDirPath: string) => void;
  listBroadcasts: (config?: KitConfig) => Promise<{
    broadcasts: Array<{ id: number; description?: string | null; status?: string; send_at?: string | null; subject?: string }>;
    truncated: boolean;
  }>;
  /**
   * Releitura pós-criação (#7633) — o 2xx da criação NÃO é prova de que o
   * `subscriber_filter` pegou. Mesmo dep e mesma disciplina de
   * `kit-diaria-stage5-dispatch.ts` (removido no #11225) (#6582), o canal irmão de mesmo perfil de
   * risco. Tipado como `{ subscriber_filter?: unknown }` de propósito: só
   * este campo importa aqui, e a API pode não ecoá-lo.
   */
  getBroadcast: (id: number, config?: KitConfig) => Promise<RereadBroadcast>;
  /**
   * `PATCH /v4/broadcasts/{id}` — só o modo `--update` (#11813) chama. O
   * caminho de criação nunca atualiza nada.
   */
  updateBroadcast: (id: number, input: UpdateBroadcastInput, config?: KitConfig) => Promise<unknown>;
  /** Relógio injetável (#9473) — a regra de envio compara contra "agora". */
  now?: () => Date;
}

/**
 * Resultado de `resolveApoiadoresSendAt` (#9473). `source` diz DE ONDE veio o
 * horário — o log e o PR body precisam distinguir "a regra agendou" de "o
 * editor passou --schedule" de "caiu pra rascunho porque era tarde demais".
 */
export type ApoiadoresSendAtResolution =
  | { source: "explicit"; scheduleAt: string; warning?: undefined }
  | { source: "rule"; scheduleAt: string; warning?: undefined }
  | { source: "draft_flag"; scheduleAt: null; warning?: undefined }
  | { source: "rule_too_late"; scheduleAt: null; ruleSendAt: string; warning: string };

/**
 * Pura (#9473): decide o `send_at` do broadcast.
 *
 *   - `--schedule ISO` → usa o ISO (comportamento #7867 item 1, sem guard).
 *   - `--draft` → rascunho (`send_at: null`), o default antigo.
 *   - nenhum dos dois → REGRA (`monthly_send_schedule`, 1º sábado do mês de
 *     ENVIO, 06:00 BRT). Se o instante da regra está a menos de
 *     `minLeadHours` (#8205, 24h) ou já passou → **cai pra RASCUNHO com
 *     aviso**, nunca agenda. Escolha segura: rascunho é inerte e reversível;
 *     agendar para dali a poucas horas (ou no passado, que o Kit dispara na
 *     hora) tiraria a janela de conferência. Falhar em vez de cair pra
 *     rascunho travaria o caminho manual que sempre funcionou.
 *
 * `--schedule` + `--draft` juntos é contraditório → lança.
 *
 * #9485: `rule` aceita um thunk, avaliado SÓ quando nenhum override foi
 * passado — `monthly_send_schedule` inválido em `platform.config.json` não
 * pode travar `--schedule`/`--draft` (o caminho manual de contingência).
 */
export function resolveApoiadoresSendAt(opts: {
  cycle: string;
  scheduleRaw: string | undefined;
  draft: boolean;
  now: Date;
  rule: MonthlySendScheduleRule | (() => MonthlySendScheduleRule);
}): ApoiadoresSendAtResolution {
  if (opts.scheduleRaw !== undefined && opts.draft) {
    throw new Error("--schedule e --draft são mutuamente exclusivos — passe só um.");
  }
  if (opts.scheduleRaw !== undefined) {
    if (Number.isNaN(Date.parse(opts.scheduleRaw))) {
      throw new Error(
        `--schedule "${opts.scheduleRaw}" não é uma data/hora ISO 8601 válida (ex: 2026-09-15T10:00:00-03:00).`,
      );
    }
    return { source: "explicit", scheduleAt: opts.scheduleRaw };
  }
  if (opts.draft) return { source: "draft_flag", scheduleAt: null };
  const rule = typeof opts.rule === "function" ? opts.rule() : opts.rule;
  const decision = decideMonthlySendAt(opts.cycle, opts.now, rule);
  if (decision.kind === "schedule") return { source: "rule", scheduleAt: decision.sendAt };
  return {
    source: "rule_too_late",
    scheduleAt: null,
    ruleSendAt: decision.sendAt,
    warning:
      `${decision.reason} — criando RASCUNHO (send_at: null) em vez de agendar. Escolha o horário no painel ` +
      "do Kit ou reexecute com --schedule ISO explícito.",
  };
}

/** Pura: linha humana de log pra a resolução. */
export function describeSendAtResolution(r: ApoiadoresSendAtResolution): string {
  switch (r.source) {
    case "explicit":
      return `${r.scheduleAt} (--schedule explícito)`;
    case "rule":
      return `${r.scheduleAt} (regra monthly_send_schedule — 1º sábado do mês de envio, #9473)`;
    case "draft_flag":
      return "rascunho (--draft)";
    case "rule_too_late":
      return `rascunho (regra daria ${r.ruleSendAt}, tarde demais para agendar)`;
  }
}

/** #16428: state ilegível depois de tocar o Kit — a mensagem precisa trazer o id. */
function rereadState(
  deps: Pick<ApoiadoresKitDeps, "readState">,
  dir: string,
  broadcastId: number,
  done: "CRIADO" | "ATUALIZADO",
): ApoiadoresState | null {
  try {
    return deps.readState(dir);
  } catch (e) {
    throw new Error(
      `o broadcast Kit id=${broadcastId} FOI ${done}, mas o state do ciclo não pôde ser relido e NÃO foi ` +
        `gravado. NÃO reexecute sem conferir o painel do Kit. ${(e as Error).message}`,
    );
  }
}

const defaultDeps: ApoiadoresKitDeps = {
  renderEmail: renderMonthlyApoiadoresKitEmail,
  readState: readApoiadoresState,
  writeState: writeApoiadoresState,
  findTagId: findTagIdByName,
  countTagMembers: countKitTagMembers,
  createBroadcast,
  getBroadcast,
  updateBroadcast,
  readIntent: readApoiadoresCreateIntent,
  writeIntent: writeApoiadoresCreateIntent,
  clearIntent: clearApoiadoresCreateIntent,
  listBroadcasts: (config) => listAllBroadcasts({ config }),
};

export type AudienceVerification =
  | { verified: true }
  | { verified: false; reason: string }
  | { verified: null; reason: string };

/**
 * Pura: compara o `subscriber_filter` relido contra o esperado (#7633, achado
 * do silent-failure-hunter; espelha `kit-diaria-stage5-dispatch.ts` (removido no #11225) #6582).
 *
 * Três resultados, e a distinção entre os dois últimos importa:
 *   - `true` — a API ecoou exatamente o filtro enviado.
 *   - `false` — ecoou algo DIFERENTE: o Kit aceitou 2xx sem aplicar o filtro
 *     certo, e existe um rascunho com audiência possivelmente ERRADA (no pior
 *     caso, a base inteira). É incidente, não aviso.
 *   - `null` — não confirmável: a releitura não trouxe o campo. Não é
 *     divergência (não há confirmação ao vivo de que `GET /broadcasts/{id}`
 *     ecoa `subscriber_filter`), mas também não é confirmação — e registrar
 *     isso como `true` seria afirmar uma verificação que não aconteceu.
 */
export function verifyAudienceFilter(rereadFilter: unknown, expected: KitSubscriberFilter): AudienceVerification {
  if (rereadFilter === undefined) {
    return {
      verified: null,
      reason: "a releitura do broadcast não trouxe 'subscriber_filter' — audiência NÃO confirmada por esta camada.",
    };
  }
  if (JSON.stringify(rereadFilter) === JSON.stringify(expected)) return { verified: true };
  return {
    verified: false,
    reason:
      `a releitura mostra subscriber_filter DIVERGENTE do enviado — o Kit respondeu 2xx sem aplicar o ` +
      `filtro certo. Esperado ${JSON.stringify(expected)}, recebido ${JSON.stringify(rereadFilter)}.`,
  };
}

// ── modo --update (#11813) ─────────────────────────────────────────────────

/**
 * Shape da releitura (`GET /v4/broadcasts/{id}`) que este script usa. Todos
 * opcionais: o caminho de criação só lê `subscriber_filter`, e a API não
 * garante ecoar cada campo.
 */
export interface RereadBroadcast {
  subscriber_filter?: unknown;
  send_at?: string | null;
  status?: string;
  subject?: string;
  content?: string | null;
}

/** Status do Kit em que o broadcast ainda pode ser editado sem reenviar nada. */
const UPDATABLE_STATUSES = new Set(["draft", "scheduled"]);

/**
 * Pura (#11813): decide se o state permite `--update`. O bloqueio é só a
 * AUSÊNCIA de `kitBroadcastId`: `status: "sent"` no state não bloqueia aqui,
 * porque o próprio script grava "sent" ao AGENDAR (#7867 item 1) e corrigir um
 * broadcast agendado é justamente o caso da issue. Quem decide se o envio já
 * saiu é a releitura ao vivo (`checkLiveBroadcastUpdatable`), nunca o state.
 */
export function decideUpdateKitAction(
  state: ApoiadoresState | null,
): { action: "update"; broadcastId: number } | { action: "blocked"; reason: string } {
  if (state?.kitBroadcastId == null) {
    return {
      action: "blocked",
      reason:
        "--update precisa de um broadcast Kit já registrado no state do ciclo (kitBroadcastId), e não há nenhum. " +
        "Rode sem --update para criar o broadcast.",
    };
  }
  return { action: "update", broadcastId: state.kitBroadcastId };
}

/**
 * Pura (#11813): o broadcast relido ainda aceita edição? Só `draft` e
 * `scheduled`. Status ausente na releitura recusa (fail-safe): sem saber se o
 * envio já saiu, editar às cegas pode "corrigir" um e-mail já entregue e
 * deixar o state dizendo o contrário. Agendado com `send_at` já no passado
 * também recusa: o Kit pode estar disparando.
 */
export function checkLiveBroadcastUpdatable(
  live: RereadBroadcast,
  broadcastId: number,
  now: Date,
): { ok: true } | { ok: false; reason: string } {
  if (live.status === undefined || !UPDATABLE_STATUSES.has(live.status)) {
    return {
      ok: false,
      reason:
        `o broadcast Kit id=${broadcastId} está com status ${live.status === undefined ? "desconhecido (a releitura não trouxe o campo)" : `"${live.status}"`} — ` +
        "só draft/scheduled podem ser atualizados. Se ele já foi enviado, a correção é outro broadcast (--force).",
    };
  }
  if (live.status === "scheduled" && typeof live.send_at === "string") {
    const sendAtMs = Date.parse(live.send_at);
    if (!Number.isNaN(sendAtMs) && sendAtMs <= now.getTime()) {
      return {
        ok: false,
        reason:
          `o broadcast Kit id=${broadcastId} estava agendado para ${live.send_at}, que já passou — o Kit pode estar ` +
          "disparando. Confira o painel antes de qualquer correção.",
      };
    }
  }
  return { ok: true };
}

/** De onde veio o `send_at` do PATCH no modo `--update`. */
export type ApoiadoresUpdateSendAt =
  | { source: "explicit"; scheduleAt: string }
  | { source: "draft_flag"; scheduleAt: null }
  | { source: "preserve"; scheduleAt: string | null };

/**
 * Pura (#11813): no `--update`, o padrão é PRESERVAR o horário que o
 * broadcast tem ao vivo — corrigir o conteúdo não pode mudar quando ele sai.
 * A regra do 1º sábado (#9473) não se aplica: ela decide a criação, e
 * reaplicá-la numa correção poderia mover um envio que o editor ajustou à
 * mão. `--schedule`/`--draft` continuam valendo como override explícito.
 */
export function resolveApoiadoresUpdateSendAt(opts: {
  scheduleRaw: string | undefined;
  draft: boolean;
  liveSendAt: string | null | undefined;
}): ApoiadoresUpdateSendAt {
  if (opts.scheduleRaw !== undefined && opts.draft) {
    throw new Error("--schedule e --draft são mutuamente exclusivos — passe só um.");
  }
  if (opts.scheduleRaw !== undefined) {
    if (Number.isNaN(Date.parse(opts.scheduleRaw))) {
      throw new Error(
        `--schedule "${opts.scheduleRaw}" não é uma data/hora ISO 8601 válida (ex: 2026-09-15T10:00:00-03:00).`,
      );
    }
    return { source: "explicit", scheduleAt: opts.scheduleRaw };
  }
  if (opts.draft) return { source: "draft_flag", scheduleAt: null };
  return { source: "preserve", scheduleAt: opts.liveSendAt ?? null };
}

/** Pura: mesmo instante? O Kit pode devolver o ISO normalizado (UTC, `Z`). */
export function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return a == null && b == null;
  const ma = Date.parse(a);
  const mb = Date.parse(b);
  if (Number.isNaN(ma) || Number.isNaN(mb)) return a === b;
  return ma === mb;
}

export type ContentVerification =
  | { verified: true }
  | { verified: false; reason: string }
  | { verified: null; reason: string };

/**
 * Pura (#11813): o conteúdo relido bate com o enviado? Só informa: o Kit pode
 * normalizar o HTML ao salvar, então divergência vira AVISO, não aborto. O
 * que aborta é audiência e horário, os dois erros que mandam e-mail errado.
 */
export function verifyUpdatedContent(
  reread: RereadBroadcast,
  expected: { subject: string; html: string },
): ContentVerification {
  if (reread.subject === undefined && (reread.content === undefined || reread.content === null)) {
    return { verified: null, reason: "a releitura não trouxe subject nem content — conteúdo NÃO confirmado." };
  }
  const problems: string[] = [];
  if (reread.subject !== undefined && reread.subject !== expected.subject) {
    problems.push(`subject relido "${reread.subject}" ≠ enviado "${expected.subject}"`);
  }
  if (typeof reread.content === "string" && reread.content !== expected.html) {
    problems.push(
      `content relido (${reread.content.length} chars) ≠ enviado (${expected.html.length} chars; o Kit pode normalizar o HTML)`,
    );
  }
  if (problems.length > 0) return { verified: false, reason: problems.join("; ") };
  return { verified: true };
}

export type UpdateApoiadoresKitResult =
  | {
      ok: true;
      broadcastId: number;
      sendAt: string | null;
      sendAtSource: ApoiadoresUpdateSendAt["source"];
      audience: AudienceVerification;
      content: ContentVerification;
      sendAtRescued: boolean;
    }
  | {
      ok: false;
      broadcastId: number;
      /** `true` = nada foi alterado no Kit (recusa antes do PATCH). */
      untouched: boolean;
      /**
       * `true` = o próprio PATCH principal lançou (rede/4xx): o Kit
       * provavelmente não mudou nada, então o state anterior é preservado em
       * vez de rebaixado para `draft_prepared` (review do #11861).
       */
      patchRejected?: true;
      /** Audiência relida (só quando o PATCH aconteceu). */
      audience?: AudienceVerification;
      reason: string;
    };

/**
 * Resultado de `unscheduleOnAudienceMismatch` (#14012).
 * - `unscheduled`: PATCH `send_at: null` aceito e a releitura confirmou
 *   `send_at` vazio — nada será enviado.
 * - `still_scheduled`: PATCH aceito, mas a releitura ainda mostra `send_at`.
 * - `failed`: o PATCH ou a releitura lançou; estado no Kit incerto.
 * - `was_draft`: já não havia agendamento, nada a desagendar.
 */
export type UnscheduleOutcome = "unscheduled" | "still_scheduled" | "failed" | "was_draft";

/**
 * Desagenda (`send_at: null`) um broadcast cuja audiência relida diverge da
 * tag e confirma por releitura (#14012). Usado pela criação e pelo `--update`:
 * o código que detecta audiência errada não pode deixar o envio na fila,
 * porque a rodada pode ser desassistida e o pior caso é a base INTEIRA receber
 * a recompensa paga (#6126). Nunca lança: falha vira `failed`/`still_scheduled`
 * com uma nota que nomeia o broadcast id para o editor agir à mão.
 */
export async function unscheduleOnAudienceMismatch(opts: {
  broadcastId: number;
  /** `send_at` visto na releitura (ou pedido na criação). Vazio = rascunho. */
  liveSendAt: string | null | undefined;
  deps: Pick<ApoiadoresKitDeps, "getBroadcast" | "updateBroadcast">;
  kitConfig?: KitConfig;
}): Promise<{ outcome: UnscheduleOutcome; note: string }> {
  const { broadcastId, deps, kitConfig } = opts;
  if (!opts.liveSendAt) {
    return {
      outcome: "was_draft",
      note: ` O broadcast id=${broadcastId} está como rascunho, sem envio na fila — NÃO dispare sem conferir a audiência.`,
    };
  }
  try {
    await deps.updateBroadcast(broadcastId, { send_at: null }, kitConfig);
    const after = await deps.getBroadcast(broadcastId, kitConfig);
    if (after.send_at) {
      return {
        outcome: "still_scheduled",
        note:
          ` A tentativa de desagendar NÃO pegou (send_at=${after.send_at}) — o broadcast id=${broadcastId} ` +
          "SEGUE AGENDADO e VAI DISPARAR: DESAGENDE À MÃO no Kit AGORA.",
      };
    }
    return {
      outcome: "unscheduled",
      note:
        ` O broadcast id=${broadcastId} foi DESAGENDADO (send_at: null, confirmado por releitura) — ` +
        "nada será enviado até alguém reagendar.",
    };
  } catch (e) {
    return {
      outcome: "failed",
      note:
        ` A tentativa de desagendar FALHOU (${(e as Error).message}) — o broadcast id=${broadcastId} pode ` +
        "SEGUIR AGENDADO e DISPARAR: DESAGENDE À MÃO no Kit AGORA.",
    };
  }
}

/**
 * Rede (deps injetados, #11813): atualiza o broadcast JÁ registrado em vez de
 * criar outro. Antes, corrigir um broadcast agendado exigia `--force`, que
 * cria um 2º e deixa o 1º órfão e AGENDADO: envio duplo se ninguém apagar à
 * mão (caso real do broadcast 26741332, 01/11/2026, corrigido por PATCH manual).
 *
 * Passos, cada um relido ao vivo (2xx não prova efeito, #573):
 *   1. Relê o broadcast e recusa se não estiver em draft/scheduled.
 *   2. PATCH com conteúdo + `subscriber_filter` + `public: false` + `send_at`
 *      SEMPRE explícito: editar um broadcast agendado zera o `send_at` em
 *      silêncio (armadilha 4 de `kit-client.ts`, #8208).
 *   3. Relê de novo e confere filtro, horário e conteúdo. `send_at` que voltou
 *      `null` com alvo agendado é reagendado uma vez e conferido; continuando
 *      errado, falha com instrução manual. Com alvo agendado, a releitura
 *      final ainda passa por `confirmKitBroadcastSent` (#12739, #14212):
 *      status fora de scheduled/sending/completed falha sem gravar `sent`.
 *   4. Filtro DIVERGENTE num broadcast agendado: desagenda (`send_at: null`)
 *      antes de devolver a falha — o pior caso é a base inteira receber a
 *      recompensa de apoiador.
 */
export async function updateApoiadoresKitBroadcast(opts: {
  broadcastId: number;
  content: ApoiadoresKitEmailContent;
  cycle: string;
  audience: ResolvedAudienceTag;
  scheduleRaw: string | undefined;
  draft: boolean;
  now: Date;
  deps: Pick<ApoiadoresKitDeps, "getBroadcast" | "updateBroadcast">;
  kitConfig?: KitConfig;
  log: (msg: string) => void;
}): Promise<UpdateApoiadoresKitResult> {
  const { broadcastId, deps, kitConfig, log } = opts;

  let live: RereadBroadcast;
  try {
    live = await deps.getBroadcast(broadcastId, kitConfig);
  } catch (e) {
    return {
      ok: false,
      broadcastId,
      untouched: true,
      reason: `a releitura do broadcast id=${broadcastId} ANTES do update falhou (${(e as Error).message}) — nada foi alterado.`,
    };
  }
  const updatable = checkLiveBroadcastUpdatable(live, broadcastId, opts.now);
  if (!updatable.ok) return { ok: false, broadcastId, untouched: true, reason: updatable.reason };

  const target = resolveApoiadoresUpdateSendAt({
    scheduleRaw: opts.scheduleRaw,
    draft: opts.draft,
    liveSendAt: live.send_at,
  });
  const expectedFilter = buildTagFilter(opts.audience.tagId);
  const base = buildApoiadoresKitBroadcastInput(opts.content, opts.cycle, opts.audience, target.scheduleAt);
  const patch: UpdateBroadcastInput = {
    subject: base.subject,
    content: base.content,
    preview_text: base.preview_text,
    description: base.description,
    subscriber_filter: base.subscriber_filter,
    public: base.public,
    send_at: target.scheduleAt,
  };

  try {
    await deps.updateBroadcast(broadcastId, patch, kitConfig);
  } catch (e) {
    // #17412: recusa local, antes do PATCH — o estado no Kit não é incerto.
    if (e instanceof KitCorruptedTextError) {
      return { ok: false, broadcastId, untouched: true, reason: `${e.message} Nada foi alterado.` };
    }
    return {
      ok: false,
      broadcastId,
      untouched: false,
      patchRejected: true,
      reason:
        `PATCH /broadcasts/${broadcastId} falhou (${(e as Error).message}). O estado no Kit é incerto — confira ` +
        "no painel se o conteúdo e o agendamento ficaram como antes.",
    };
  }

  let reread: RereadBroadcast;
  try {
    reread = await deps.getBroadcast(broadcastId, kitConfig);
  } catch (e) {
    // #16427: audiência não confirmada com envio na fila → desagendar.
    const note = target.scheduleAt
      ? (await unscheduleOnAudienceMismatch({ broadcastId, liveSendAt: target.scheduleAt, deps, kitConfig })).note
      : "";
    return {
      ok: false,
      broadcastId,
      untouched: false,
      reason:
        `o PATCH foi aceito, mas a releitura falhou (${(e as Error).message}) — audiência e horário NÃO ` +
        `conferidos. Confira o broadcast id=${broadcastId} no painel do Kit antes do envio.${note}`,
    };
  }

  const audience = verifyAudienceFilter(reread.subscriber_filter, expectedFilter);
  if (audience.verified === false || (audience.verified === null && target.scheduleAt)) {
    // Desagendar é o que impede o disparo com audiência errada ou não confirmada (#16427).
    const unschedule = await unscheduleOnAudienceMismatch({
      broadcastId,
      liveSendAt: reread.send_at || target.scheduleAt,
      deps,
      kitConfig,
    });
    return { ok: false, broadcastId, untouched: false, audience, reason: `${audience.reason}${unschedule.note}` };
  }

  let sendAtRescued = false;
  // #14212: a conferência de status usa a releitura FINAL (a do resgate do
  // send_at, quando houve), não a primeira.
  let finalReread: RereadBroadcast = reread;
  let finalSendAt: string | null | undefined = reread.send_at;
  if (!sameInstant(finalSendAt ?? null, target.scheduleAt)) {
    log(
      `AVISO: a releitura mostra send_at=${String(finalSendAt)}, esperado ${String(target.scheduleAt)} ` +
        "(editar broadcast agendado zera o send_at, #8208) — reaplicando o horário.",
    );
    try {
      await deps.updateBroadcast(broadcastId, { send_at: target.scheduleAt }, kitConfig);
      finalReread = await deps.getBroadcast(broadcastId, kitConfig);
      finalSendAt = finalReread.send_at;
    } catch (e) {
      return {
        ok: false,
        broadcastId,
        untouched: false,
        audience,
        reason:
          `o horário ficou errado depois do PATCH e a correção falhou (${(e as Error).message}). Esperado ` +
          `send_at=${String(target.scheduleAt)} — ajuste à mão no painel do Kit.`,
      };
    }
    if (!sameInstant(finalSendAt ?? null, target.scheduleAt)) {
      return {
        ok: false,
        broadcastId,
        untouched: false,
        audience,
        reason:
          `send_at continua ${String(finalSendAt)} depois da correção, esperado ${String(target.scheduleAt)} — ` +
          "ajuste à mão no painel do Kit.",
      };
    }
    sendAtRescued = true;
  }

  // #14212: mesma regra do caminho de criação (#12739) — o horário certo na
  // releitura não prova agendamento. Com alvo agendado, só segue `ok` (e o
  // state só vira `sent`) se o Kit devolver scheduled/sending/completed.
  if (target.scheduleAt !== null) {
    const confirmation = confirmKitBroadcastSent(finalReread, broadcastId);
    if (!confirmation.ok) {
      return {
        ok: false,
        broadcastId,
        untouched: false,
        audience,
        reason:
          `send_at=${String(finalSendAt)} confere, mas a releitura NÃO confirma o agendamento: ${confirmation.reason} ` +
          "O state fica em draft_prepared (não 'sent'); confira no painel e rode " +
          "'send-monthly-apoiadores.ts --mark-sent' depois de agendar.",
      };
    }
  }

  return {
    ok: true,
    broadcastId,
    sendAt: target.scheduleAt,
    sendAtSource: target.source,
    audience,
    content: verifyUpdatedContent(reread, { subject: opts.content.subject, html: opts.content.html }),
    sendAtRescued,
  };
}

/**
 * Orquestra o `--update` (#11813) a partir do `main()`: chama
 * `updateApoiadoresKitBroadcast` e grava o state. Mesmo id de broadcast,
 * nunca um novo. Recusa antes do PATCH sai com exit 2 sem tocar o state;
 * PATCH principal recusado lança preservando o state; falha depois de um
 * PATCH aceito grava `draft_prepared` (o state não pode continuar
 * dizendo "agendado/sent" quando o horário ou a audiência ficaram incertos) e
 * lança.
 */
async function runUpdate(opts: {
  broadcastId: number;
  cycle: string;
  dir: string;
  content: ApoiadoresKitEmailContent;
  htmlPath: string;
  audience: ResolvedAudienceTag;
  scheduleRaw: string | undefined;
  draft: boolean;
  existingState: ApoiadoresState | null;
  deps: ApoiadoresKitDeps;
  kitConfig: KitConfig;
  log: (msg: string) => void;
}): Promise<void> {
  const { broadcastId, cycle, dir, content, deps, log } = opts;
  const result = await updateApoiadoresKitBroadcast({
    broadcastId,
    content,
    cycle,
    audience: opts.audience,
    scheduleRaw: opts.scheduleRaw,
    draft: opts.draft,
    now: (deps.now ?? (() => new Date()))(),
    deps,
    kitConfig: opts.kitConfig,
    log,
  });

  if (!result.ok && result.untouched) {
    log(`ERRO: ${result.reason}`);
    process.exit(2);
    return;
  }

  // Mesma checagem de corrida do caminho de criação: outra invocação trocou o
  // id registrado enquanto esta atualizava? Não sobrescreve o registro dela.
  const freshState = rereadState(deps, dir, broadcastId, "ATUALIZADO");
  if (freshState?.kitBroadcastId != null && freshState.kitBroadcastId !== broadcastId) {
    throw new Error(
      `race de idempotência: esta invocação atualizou o broadcast Kit id=${broadcastId}, mas o state do ciclo ` +
        `${cycle} agora registra o id=${freshState.kitBroadcastId} — NÃO sobrescrevendo. Confira o painel do Kit.`,
    );
  }

  const nowIso = new Date().toISOString();
  if (!result.ok && result.patchRejected) {
    // O PATCH principal não foi aceito: nada indica mudança no Kit, então o
    // state anterior (inclusive `sent` de um agendado) continua o mais fiel.
    log("AVISO: o PATCH não foi aceito — state do ciclo preservado como estava.");
    throw new Error(`--update do broadcast Kit id=${broadcastId} NÃO confere: ${result.reason}`);
  }
  if (!result.ok) {
    try {
      deps.writeState(
        dir,
        buildApoiadoresKitPublishedState(
          opts.existingState,
          cycle,
          nowIso,
          opts.htmlPath,
          content.subject,
          broadcastId,
          result.audience?.verified ?? null,
        ),
      );
    } catch (e) {
      log(`AVISO: o state não pôde ser gravado depois da falha (${(e as Error).message}).`);
    }
    throw new Error(`--update do broadcast Kit id=${broadcastId} NÃO confere: ${result.reason}`);
  }

  if (result.audience.verified !== true) log(`AVISO: ${result.audience.reason}`);
  if (result.content.verified !== true) log(`AVISO: conteúdo — ${result.content.reason}`);
  if (result.sendAtRescued) log(`horário reaplicado e confirmado: send_at=${String(result.sendAt)}`);

  const markSent = result.sendAt !== null && result.audience.verified === true;
  if (result.sendAt !== null && !markSent) {
    log(
      `AVISO: broadcast AGENDADO para ${result.sendAt}, mas a audiência não pôde ser CONFIRMADA — o state fica em ` +
        "draft_prepared; confira no painel e rode 'send-monthly-apoiadores.ts --mark-sent' depois.",
    );
  }
  const state = markSent
    ? buildApoiadoresKitScheduledState(
        opts.existingState,
        cycle,
        nowIso,
        opts.htmlPath,
        content.subject,
        broadcastId,
        result.sendAt as string,
        result.audience.verified,
      )
    : buildApoiadoresKitPublishedState(
        opts.existingState,
        cycle,
        nowIso,
        opts.htmlPath,
        content.subject,
        broadcastId,
        result.audience.verified,
      );
  deps.writeState(dir, state);
  log(
    `broadcast ATUALIZADO: id=${broadcastId} (nenhum broadcast novo criado), ` +
      `${result.sendAt ? `agendado para ${result.sendAt}` : "rascunho"} ` +
      `[horário: ${result.sendAtSource === "preserve" ? "preservado" : result.sendAtSource === "explicit" ? "--schedule" : "--draft"}].`,
  );
}

/**
 * #16449: procura no Kit o broadcast de uma criação sem confirmação. Devolve o
 * único achado, `null` se não há nenhum (listagem completa e tentativa antiga),
 * e recusa (exit 2, intenção mantida) se há mais de um, se não deu para
 * consultar ou se não há nenhum numa tentativa recente.
 */
/** Antes disto, "nada na listagem" não prova que o Kit não criou. */
const INTENT_SETTLE_MS = 10 * 60 * 1000;

async function findApoiadoresIntentBroadcast(
  intent: ApoiadoresCreateIntent,
  deps: Pick<ApoiadoresKitDeps, "listBroadcasts">,
  kitConfig: KitConfig,
  log: (msg: string) => void,
  now: Date,
): Promise<{ id: number; send_at?: string | null; subject?: string } | null> {
  const refuse = (why: string): null => {
    log(
      `ERRO: criação sem confirmação em ${intent.attemptedAt} e ${why}. Nada foi criado. Confira no painel do Kit ` +
        `(Broadcasts, descrição "${intent.description}"): deixe no máximo um e rode de novo. Só apague ` +
        `${apoiadoresCreateIntentPath(monthlyDir(intent.cycle))} se não houver nenhum.`,
    );
    process.exit(2);
    return null;
  };
  let found: { matches: Array<{ id: number; send_at?: string | null; subject?: string }>; truncated: boolean };
  try {
    found = await findKitBroadcastsByDescription(intent.description, () => deps.listBroadcasts(kitConfig));
  } catch (e) {
    return refuse(`não foi possível consultar o Kit (${(e as Error).message})`);
  }
  if (found.truncated) return refuse("a listagem de broadcasts do Kit veio truncada");
  const matches = found.matches.filter((b) => b.id !== intent.previousBroadcastId);
  if (matches.length > 1) return refuse(`o Kit tem ${matches.length} broadcasts do ciclo (ids ${matches.map((b) => b.id).join(", ")})`);
  if (matches.length === 0) {
    const attemptedMs = Date.parse(intent.attemptedAt);
    const recent = Number.isNaN(attemptedMs) || now.getTime() - attemptedMs < INTENT_SETTLE_MS;
    if (recent) {
      const saida = Number.isNaN(attemptedMs)
        ? `A data da tentativa é ilegível: confira no painel do Kit (Broadcasts, descrição "${intent.description}") e, ` +
          `se não houver nenhum depois de 10 minutos, apague ${apoiadoresCreateIntentPath(monthlyDir(intent.cycle))} e rode de novo.`
        : `Repita o mesmo comando a partir de ${new Date(attemptedMs + INTENT_SETTLE_MS).toISOString()} (UTC).`;
      log(
        `ERRO: criação sem confirmação há menos de 10 minutos e nada no Kit ainda; a listagem pode atrasar e o ` +
          `pedido pode estar em processamento. Nada foi criado. ${saida}`,
      );
      process.exit(2);
      return null;
    }
    log("criação anterior sem confirmação: nada no Kit com a descrição do ciclo; criando.");
  }
  return matches[0] ?? null;
}

export async function main(rootDirOverride?: string, deps: ApoiadoresKitDeps = defaultDeps): Promise<void> {
  const rootDir = rootDirOverride ?? ROOT;
  loadProjectEnv(rootDir);
  const argv = process.argv.slice(2);
  const dryRun = hasFlag(argv, "dry-run");
  if (refuseDryRunValue(argv, "publish-monthly-apoiadores-kit")) { process.exitCode = 1; return; }
  const force = hasFlag(argv, "force");
  const update = hasFlag(argv, "update");
  const cycle = requireMonthlyCycleArg(argv);
  const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);
  if (update && force) {
    log("ERRO: --update e --force são mutuamente exclusivos — --update corrige o broadcast existente, --force cria outro.");
    process.exit(1);
    return;
  }

  // #9473: o horário de envio vem da REGRA (1º sábado do mês de envio, 06:00
  // BRT — `platform.config.json` → `monthly_send_schedule`) por padrão.
  // Overrides explícitos: `--schedule ISO` (#7867 item 1, comportamento
  // inalterado — sem guard de data, decisão do editor) e `--draft` (rascunho,
  // o default antigo). Lido aqui só o argv; a regra é aplicada depois que a
  // config é carregada.
  let scheduleRaw: string | undefined;
  try {
    scheduleRaw = getStringArg(argv, "schedule", { example: "2026-09-15T10:00:00-03:00" });
  } catch (e) {
    log(`ERRO: ${(e as Error).message}`);
    process.exit(1);
    return;
  }
  const draftFlag = hasFlag(argv, "draft");

  const platformConfigPath = resolve(rootDir, "platform.config.json");
  const platformConfig = existsSync(platformConfigPath)
    ? (JSON.parse(readFileSync(platformConfigPath, "utf8")) as {
        kit_apoiadores?: KitApoiadoresChannelConfig;
        monthly_send_schedule?: MonthlySendScheduleConfig;
      })
    : {};

  // #11813: no --update o horário padrão é o do broadcast AO VIVO (preservado),
  // então a regra não entra; aqui só se valida --schedule/--draft antes de
  // qualquer render. O alvo final é resolvido depois da releitura.
  if (update) {
    try {
      const pre = resolveApoiadoresUpdateSendAt({ scheduleRaw, draft: draftFlag, liveSendAt: undefined });
      log(
        `horário de envio (--update): ${
          pre.source === "explicit"
            ? `${pre.scheduleAt} (--schedule explícito)`
            : pre.source === "draft_flag"
              ? "rascunho (--draft)"
              : "o atual do broadcast (preservado)"
        }`,
      );
    } catch (e) {
      log(`ERRO: ${(e as Error).message}`);
      process.exit(1);
      return;
    }
  }

  let sendAtResolution: ApoiadoresSendAtResolution | null = null;
  if (!update) {
    try {
      sendAtResolution = resolveApoiadoresSendAt({
        cycle,
        scheduleRaw,
        draft: draftFlag,
        now: (deps.now ?? (() => new Date()))(),
        // #9485: thunk — só resolvido sem --schedule/--draft.
        rule: () => resolveMonthlySendSchedule(platformConfig.monthly_send_schedule),
      });
    } catch (e) {
      log(`ERRO: ${(e as Error).message}`);
      process.exit(1);
      return;
    }
  }
  if (sendAtResolution?.warning) log(`AVISO: ${sendAtResolution.warning}`);
  const requestedScheduleAt = sendAtResolution?.scheduleAt ?? null;
  if (sendAtResolution) log(`horário de envio: ${describeSendAtResolution(sendAtResolution)}`);
  const tagNameResolution = resolveApoiadoresTagName(platformConfig.kit_apoiadores);
  if (!tagNameResolution.ok) {
    // Vale inclusive em --dry-run: sem nome de tag não há audiência possível,
    // e um preview que não diz isso convida a rodar o comando real depois.
    log(`ERRO: ${tagNameResolution.reason}`);
    process.exit(2);
    return;
  }
  const tagName = tagNameResolution.tagName;

  // Guard de idempotência (só fora de --dry-run — preview local é sempre
  // seguro de repetir e nunca toca o state).
  const dir = monthlyDir(cycle);
  const existingState = dryRun ? null : deps.readState(dir);
  let updateBroadcastId: number | null = null;
  // #16449: criação anterior sem confirmação. Tem precedência sobre o guard de
  // idempotência: o broadcast pode existir no Kit sem estar no state.
  let intent = dryRun ? null : deps.readIntent(dir);
  if (
    intent &&
    existingState?.kitBroadcastId != null &&
    existingState.kitBroadcastId !== intent.previousBroadcastId
  ) {
    deps.clearIntent(dir); // o state já registrou o broadcast daquela tentativa
    intent = null;
  }
  if (intent && update) {
    log(
      `ERRO: há uma criação sem confirmação (${intent.attemptedAt}) pro ciclo ${cycle}; o --update poderia corrigir ` +
        "o broadcast errado. Rode antes sem --update e sem --force: o script procura o broadcast no Kit.",
    );
    process.exit(2);
    return;
  }
  if (!dryRun && update) {
    const decision = decideUpdateKitAction(existingState);
    if (decision.action === "blocked") {
      log(`ERRO: ${decision.reason}`);
      process.exit(2);
      return;
    }
    updateBroadcastId = decision.broadcastId;
  } else if (!dryRun && !intent) {
    const decision = decidePublishKitAction(existingState, force);
    if (decision.action === "blocked") {
      log(`ERRO: ${decision.reason}`);
      process.exit(2);
      return;
    }
    if (force && existingState?.kitBroadcastId != null) {
      log(
        `AVISO: --force ignorando idempotência — broadcast anterior id=${existingState.kitBroadcastId} ` +
          `(criado em ${existingState.preparedAt}) NÃO será excluído automaticamente e ficará órfão como ` +
          "rascunho no Kit (ou AGENDADO, com risco de envio duplo). Confira o painel (Broadcasts) e exclua " +
          "manualmente se não for mais necessário. Para CORRIGIR o broadcast existente, use --update (#11813).",
      );
    }
  }

  const rendered = deps.renderEmail(cycle);
  const content: ApoiadoresKitEmailContent = {
    subject: rendered.subject,
    // #7867 item 2: preview fixo — sinalização de exclusividade, não teaser
    // derivado do conteúdo (`rendered.previewText`, descartado aqui de
    // propósito).
    previewText: APOIO_EXCLUSIVE_PREVIEW_TEXT,
    html: rendered.html,
  };

  if (dryRun) {
    log(`[DRY RUN] HTML já escrito em ${rendered.htmlPath}`);
    log(`  Assunto: ${content.subject}`);
    log(`  Preview: ${content.previewText}`);
    if (update) {
      log(
        `  Broadcast que SERIA atualizado: o kitBroadcastId registrado no state do ciclo (dry-run não lê o ` +
          `state), tag de audiência="${tagName}", public: false, horário conforme acima.`,
      );
      return;
    }
    log(
      `  Broadcast que SERIA criado: tag de audiência="${tagName}", ` +
        `${requestedScheduleAt ? `AGENDADO para ${requestedScheduleAt}` : "rascunho (send_at: null)"}, public: false.`,
    );
    return;
  }

  const kitConfigResult = resolveKitConfig();
  if (!kitConfigResult.ok) {
    log(`ERRO: ${kitConfigResult.reason}`);
    process.exit(2);
    return;
  }
  const kitConfig = kitConfigResult.config;

  const tagIdResolution = resolveApoiadoresTagId(tagName, await deps.findTagId(tagName, kitConfig));
  if (!tagIdResolution.ok) {
    log(`ERRO: ${tagIdResolution.reason}`);
    process.exit(2);
    return;
  }
  const tagId = tagIdResolution.tagId;

  const memberCheck = checkApoiadoresAudienceNotEmpty(tagName, await deps.countTagMembers(tagId, kitConfig));
  if (!memberCheck.ok) {
    log(`ERRO: ${memberCheck.reason}`);
    process.exit(2);
    return;
  }

  // #7651: junta os três guards numa prova de tipo. `null` aqui é
  // inalcançável (os três já foram checados acima, cada um com sua própria
  // mensagem) — o guard existe pra que a prova nunca seja fabricada sem eles.
  const audience = resolveApoiadoresAudience(tagNameResolution, tagIdResolution, memberCheck);
  if (!audience) {
    log("ERRO: audiência não resolvida — os guards de tag/membros não passaram.");
    process.exit(2);
    return;
  }

  if (update) {
    await runUpdate({
      broadcastId: updateBroadcastId as number, // decideUpdateKitAction garantiu acima (fora de dry-run)
      cycle,
      dir,
      content,
      htmlPath: rendered.htmlPath,
      audience,
      scheduleRaw,
      draft: draftFlag,
      existingState,
      deps,
      kitConfig,
      log,
    });
    return;
  }

  // #16449: com intenção aberta, procura no Kit antes de criar.
  let adopted: { id: number; send_at?: string | null; subject?: string } | null = null;
  if (intent) {
    adopted = await findApoiadoresIntentBroadcast(intent, deps, kitConfig, log, (deps.now ?? (() => new Date()))());
    if (!adopted) {
      // Nada no Kit: a tentativa não criou. Volta a valer o guard normal.
      deps.clearIntent(dir);
      const decision = decidePublishKitAction(existingState, force);
      if (decision.action === "blocked") {
        log(`ERRO: ${decision.reason}`);
        process.exit(2);
        return;
      }
    }
  }
  // Broadcast adotado: vale o horário que o Kit devolve, nunca o pedido. Sem
  // `send_at` ele é rascunho; marcar 'sent' esconderia que nada vai sair.
  const scheduleAt = adopted ? (adopted.send_at ?? null) : requestedScheduleAt;
  if (adopted && !adopted.send_at && intent?.scheduleAt) {
    log(`AVISO: a tentativa pediu envio em ${intent.scheduleAt}, mas o broadcast ${adopted.id} está sem data no Kit.`);
  }

  let created: { id: number };
  if (adopted) {
    created = { id: adopted.id };
    log(
      `broadcast da tentativa anterior ACHADO no Kit: id=${adopted.id} — adotado, nenhum broadcast novo criado. ` +
        "Conteúdo e horário são os que o Kit tem; para aplicar os desta, rode depois com --update.",
    );
  } else {
    try {
      deps.writeIntent(dir, {
        cycle,
        description: buildApoiadoresKitDescription(cycle),
        attemptedAt: (deps.now ?? (() => new Date()))().toISOString(),
        scheduleAt,
        previousBroadcastId: existingState?.kitBroadcastId ?? null,
      });
    } catch (e) {
      log(
        `ERRO: não foi possível gravar a intenção antes de criar (${(e as Error).message}). Sem ela não há ` +
          "proteção contra envio em dobro, então nada foi criado.",
      );
      process.exit(2);
      return;
    }
    try {
      created = await deps.createBroadcast(
        buildApoiadoresKitBroadcastInput(content, cycle, audience, scheduleAt),
        kitConfig,
      );
    } catch (e) {
      if (isKitCreateCertainlyNotApplied(e)) {
        deps.clearIntent(dir);
        throw new Error(`o Kit não criou o broadcast (${(e as Error).message}). Pode rodar de novo.`);
      }
      throw new Error(
        `o pedido de criação falhou sem confirmação (${(e as Error).message}): o Kit PODE ter criado o broadcast ` +
          `"${buildApoiadoresKitDescription(cycle)}"${scheduleAt ? `, AGENDADO para ${scheduleAt}` : ""}. Rode o mesmo ` +
          "comando de novo: o script procura no Kit e adota o que achar antes de criar outro.",
      );
    }
  }
  log(
    scheduleAt
      ? `broadcast ${adopted ? "adotado" : "criado"}: id=${created.id} (AGENDADO para ${scheduleAt}, audiência = tag "${tagName}" id=${tagId}) — ` +
          "sem --mark-sent necessário no caminho automatizado."
      : `broadcast ${adopted ? "adotado" : "criado"}: id=${created.id} (rascunho, audiência = tag "${tagName}" id=${tagId}) — test email, ` +
          "conferência visual e disparo continuam sendo ação manual no painel do Kit.",
  );

  // #7633 (achado do silent-failure-hunter) — o 2xx da criação NÃO é prova de
  // que o `subscriber_filter` pegou, e aqui o erro que passaria batido é o
  // pior do domínio: rascunho com a base INTEIRA em vez da tag de apoiadores.
  // Mesma releitura que `kit-diaria-stage5-dispatch.ts` (removido no #11225) faz desde o #6582.
  // Fail-soft na REDE (a releitura é camada adicional; o broadcast já existe
  // de qualquer jeito), fail-loud na DIVERGÊNCIA.
  let verification: AudienceVerification;
  // #12739: a mesma releitura decide se o agendamento PEGOU no Kit. Sem ela
  // (rede), "não confirmável" — o state nunca vira `sent` pelo 2xx da criação.
  let sendConfirmation: KitSentConfirmation | null = null;
  let rereadSendAt: string | null | undefined;
  let rereadSubject: string | undefined;
  try {
    const reread = await deps.getBroadcast(created.id, kitConfig);
    rereadSendAt = reread.send_at;
    rereadSubject = reread.subject;
    verification = verifyAudienceFilter(reread.subscriber_filter, buildTagFilter(tagId));
    if (scheduleAt) sendConfirmation = confirmKitBroadcastSent(reread, created.id);
  } catch (e) {
    verification = { verified: null, reason: `a releitura do broadcast falhou (${(e as Error).message}).` };
    if (scheduleAt) {
      sendConfirmation = { ok: false, reason: `a releitura do broadcast falhou (${(e as Error).message}).` };
    }
  }
  if (verification.verified !== true) log(`AVISO: ${verification.reason}`);

  // #16449: adotado, o assunto do state é o do broadcast, não o desta renderização.
  const stateSubject = adopted ? (rereadSubject ?? adopted.subject ?? content.subject) : content.subject;
  if (adopted && (stateSubject !== content.subject || (rereadSubject ?? adopted.subject) === undefined)) {
    log(
      `ATENÇÃO: o assunto do broadcast adotado ${stateSubject !== content.subject ? `é "${stateSubject}", DIFERENTE do atual "${content.subject}"` : "não veio do Kit (state grava o atual, sem confirmação)"}. ` +
        `O HTML local (${rendered.htmlPath}) é da renderização atual e pode não ser o do broadcast: confira no painel.`,
    );
  }

  // #7867 item 1: com --schedule, o caminho FELIZ grava status "sent" direto
  // (via buildApoiadoresKitScheduledState) — dispensa --mark-sent. A
  // divergência de audiência (abaixo) NUNCA marca "sent", agendado ou não:
  // um broadcast com audiência errada não é sucesso só porque foi agendado.
  const persistState = (audienceVerified: boolean | null, markSent: boolean): void => {
    const state = markSent
      ? buildApoiadoresKitScheduledState(
          existingState,
          cycle,
          new Date().toISOString(),
          rendered.htmlPath,
          stateSubject,
          created.id,
          scheduleAt as string, // markSent só é true quando scheduleAt existe (ver chamada abaixo)
          audienceVerified,
        )
      : buildApoiadoresKitPublishedState(
          existingState,
          cycle,
          new Date().toISOString(),
          rendered.htmlPath,
          stateSubject,
          created.id,
          audienceVerified,
        );
    deps.writeState(dir, state);
    // #16449: o id está no state; a intenção já cumpriu o papel.
    try {
      deps.clearIntent(dir);
    } catch (e) {
      log(`AVISO: a intenção de criação não pôde ser apagada (${(e as Error).message}); o state já tem o id.`);
    }
  };

  if (verification.verified === false || (scheduleAt && verification.verified === null)) {
    // #16427: com envio na fila, "não confirmável" também desagenda, como na diária.
    // O broadcast JÁ EXISTE — gravar o id ANTES de abortar é o que faz a
    // próxima invocação cair no guard de idempotência em vez de criar um 2º
    // rascunho por cima de um problema não resolvido (mesma disciplina do
    // #6693 no canal diário). `kitAudienceVerified: false` deixa o incidente
    // registrado no arquivo, não só no terminal desta sessão. NUNCA markSent
    // aqui — mesmo com --schedule, audiência divergente não é sucesso.
    let persistError: string | undefined;
    try {
      persistState(verification.verified, false);
    } catch (e) {
      persistError = (e as Error).message;
    }
    // #14012: com --schedule, o broadcast entrou AGENDADO — é um envio real na
    // fila do Kit, e a rodada pode ser desassistida. Desagendar aqui (mesmo
    // helper do --update) é o que impede o disparo pra audiência errada; o
    // aviso manual só sobra quando o desagendamento não se confirma. Na
    // dúvida (releitura sem send_at), tenta desagendar mesmo assim: PATCH
    // `send_at: null` num rascunho é inócuo.
    const acao = scheduleAt
      ? (
          await unscheduleOnAudienceMismatch({
            broadcastId: created.id,
            liveSendAt: rereadSendAt || scheduleAt,
            deps,
            kitConfig,
          })
        ).note.trim() + ` (horário pedido: AGENDADO para ${scheduleAt})`
      : "NÃO dispare esse rascunho sem antes conferir a audiência no painel do Kit";
    throw new Error(
      `${verification.verified === false ? "AUDIÊNCIA NÃO CONFERE" : "AUDIÊNCIA NÃO CONFIRMADA"}: o broadcast Kit id=${created.id} FOI CRIADO, mas ${verification.reason} ` +
        `${acao} — no pior caso ele estaria mirando a base INTEIRA em vez da tag de apoiadores.` +
        (persistError
          ? ` ADICIONALMENTE, o state local não pôde ser gravado (${persistError}) — o guard de idempotência ` +
            "não registra este broadcast; a reexecução o procura no Kit pela intenção gravada antes de criar."
          : ` O id ficou gravado no state com kitAudienceVerified:${verification.verified} — uma reexecução é bloqueada pelo guard.`),
    );
  }

  // Mesma janela TOCTOU que o publisher Brevo fecha (#4572 fleet review): o
  // state foi lido ANTES da chamada de rede. Se `--mark-sent` (Passo 3) rodou
  // nesse intervalo, sobrescrever agora apagaria a confirmação de envio do
  // editor. Re-lê e aborta sem escrever nesse caso — não é um lock, é um
  // re-check adequado a um CLI manual de baixa frequência.
  const freshState = rereadState(deps, dir, created.id, "CRIADO");

  // #7633 (2º achado do silent-failure-hunter): a corrida simétrica — duas
  // invocações passam pelo guard de idempotência lendo o MESMO state sem
  // `kitBroadcastId` e as duas criam um rascunho. Sem este check, o segundo
  // `writeState` sobrescreveria o id do primeiro em silêncio: um dos dois
  // rascunhos vira órfão, invisível pro guard, e nada acusa. Não é um lock
  // (não impede a 2ª criação), é o que garante que a duplicata seja RELATADA.
  if (
    freshState?.kitBroadcastId != null &&
    freshState.kitBroadcastId !== created.id &&
    existingState?.kitBroadcastId !== freshState.kitBroadcastId
  ) {
    throw new Error(
      `race de idempotência: o broadcast Kit id=${created.id} FOI CRIADO por esta invocação, mas outra ` +
        `invocação concorrente gravou o id=${freshState.kitBroadcastId} pro ciclo ${cycle} nesse meio-tempo — ` +
        "existem DOIS rascunhos no Kit. NÃO sobrescrevendo o registro do outro processo; confira o painel " +
        "(Broadcasts → Drafts), apague o duplicado e ajuste o state à mão.",
    );
  }

  if (freshState?.status === "sent" && existingState?.status !== "sent") {
    log(
      `ERRO CRÍTICO: o broadcast Kit id=${created.id} FOI CRIADO, mas o ciclo ${cycle} foi marcado como ` +
        `ENVIADO (--mark-sent, em ${freshState.sentAt}) por outra invocação concorrente enquanto esta criava ` +
        "o rascunho. NÃO sobrescrevendo o state 'sent' — confira o painel do Kit (Broadcasts → Drafts) e " +
        `decida manualmente se o broadcast id=${created.id} deve ser excluído.`,
    );
    throw new Error(
      `race de idempotência: ciclo ${cycle} marcado 'sent' concorrentemente enquanto o broadcast Kit ` +
        `id=${created.id} era criado — state NÃO foi sobrescrito.`,
    );
  }

  const scheduleConfirmed = sendConfirmation?.ok === true;
  if (scheduleAt && verification.verified === true && !scheduleConfirmed) {
    log(
      `AVISO: broadcast criado com send_at=${scheduleAt}, mas a releitura NÃO confirma o agendamento no Kit ` +
        `(${sendConfirmation && !sendConfirmation.ok ? sendConfirmation.reason : "sem releitura"}) — o state fica em ` +
        "draft_prepared (não 'sent', #12739). Confira no painel e rode 'send-monthly-apoiadores.ts --mark-sent' " +
        "depois de agendar.",
    );
  }

  try {
    // markSent = true só quando há horário agendado (regra #9473 ou
    // --schedule) E a audiência foi
    // CONFIRMADA (`verified === true`, estritamente — não `!== false`).
    // `verified === null` (releitura falhou/não ecoou o campo) chega até
    // aqui sem lançar, mas "não confirmável" não é "confirmado": marcar
    // "sent" nesse caso removeria o único checkpoint humano restante
    // (--mark-sent) sobre um broadcast cuja audiência ninguém verificou de
    // fato — achado do review da #7867 (PR #7882).
    // #12739: e o agendamento confirmado NA RELEITURA (status scheduled com
    // send_at), não só o `send_at` que este script mandou no POST.
    persistState(verification.verified, scheduleAt !== null && verification.verified === true && scheduleConfirmed);
  } catch (e) {
    log(
      `ERRO CRÍTICO: o broadcast Kit id=${created.id} FOI CRIADO, mas o registro de idempotência NÃO foi ` +
        `salvo (${(e as Error).message}). Confira o painel do Kit (Broadcasts). Uma reexecução procura o id=` +
        `${created.id} no Kit pela intenção gravada antes da criação e o adota, sem criar outro.`,
    );
    throw e;
  }

  // #16449: o Kit tem um horário diferente do pedido agora: o state já reflete o
  // Kit, mas sair 0 esconderia um envio que vai (ou não vai) acontecer.
  if (adopted && !sameInstant(scheduleAt, requestedScheduleAt)) {
    const kitTem = scheduleAt ? `AGENDADO para ${scheduleAt} (vai sair)` : "um RASCUNHO (nada sai sozinho)";
    const pedido = requestedScheduleAt ? `envio em ${requestedScheduleAt}` : "rascunho";
    log(
      `ERRO: o broadcast adotado id=${created.id} está como ${kitTem}, mas este comando pediu ${pedido}. ` +
        `Para acertar: npx tsx scripts/publish-monthly-apoiadores-kit.ts --cycle ${cycle} --update ` +
        (requestedScheduleAt ? `--schedule ${requestedScheduleAt}` : "--draft"),
    );
    process.exit(3);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`${LOG_PREFIX} erro fatal: ${(e as Error).message}\n`);
    process.exit(1);
  });
}
