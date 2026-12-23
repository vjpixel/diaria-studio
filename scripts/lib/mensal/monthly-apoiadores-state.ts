/**
 * scripts/lib/mensal/monthly-apoiadores-state.ts (#4521)
 *
 * Idempotência/dedup do envio extra Beehiiv pra apoiadores Mantenedor/Patrono
 * (#4482, render em `scripts/render-monthly-beehiiv.ts`) — ponto explicitamente
 * deixado em aberto pelo #4482 ("Escopo atual: só o primeiro envio, semi-manual")
 * e cobrado pela questão 3 do #4521: "registrar em algum estado... que a
 * edição X já foi enviada pros apoiadores, pra a skill não reenviar a mesma
 * edição 2x se rodada de novo."
 *
 * ## Por que não existe um estado "sent" automático
 *
 * (Exceção pontual desde #7867 item 1: `buildApoiadoresKitScheduledState`
 * abaixo grava "sent" automaticamente no caminho `--schedule` do canal Kit,
 * porque ali quem manda o `send_at` pra API É o próprio script — não há
 * ambiguidade de "o que o ESP fez" quando o script mandou o horário.)
 *
 * Este módulo hoje serve DOIS consumidores com disciplina de escrita
 * diferente — não generalizar a frase abaixo pro módulo inteiro:
 *
 *   - `send-monthly-apoiadores.ts` (Passo 1/3) NUNCA chama a API de escrita
 *     de nenhum ESP (guard de publicação, #4521 "Restrições invioláveis" +
 *     regra 1 de `context/overnight-dispatch-rules.md`) — o envio real
 *     continua manual (Custom HTML paste + Audience tab + Schedule, mesmo
 *     fluxo do #4482).
 *   - `publish-monthly-apoiadores-brevo.ts` (Passo 2, #4572/#4593, apagado no #14049) chamava a
 *     API de escrita da Brevo DE VERDADE (`POST /emailCampaigns`) pra criar
 *     a campanha — sempre como RASCUNHO, nunca agenda/envia sozinho. Este
 *     módulo é quem dá a idempotência dessa escrita (`brevoCampaignId`
 *     abaixo), justamente porque ela é real.
 *
 * Por isso o ciclo de vida tem 2 estados, não 1:
 *
 *   1. `draft_prepared` — HTML renderizado localmente (`renderMonthlyBeehiivEmail`),
 *      NADA foi enviado ainda. Rodar de novo nesse estado é seguro/idempotente
 *      (só regenera o HTML — reflete qualquer edição do `draft.md` desde a
 *      última preparação).
 *   2. `sent` — o EDITOR confirmou manualmente, via `--mark-sent`, que de fato
 *      enviou pela UI (Beehiiv originalmente; desde #4572/#4593 o mesmo
 *      `--mark-sent` também confirma o envio real pela UI da Brevo — o
 *      campo é channel-agnostic, só o texto desta docstring ficou preso à
 *      origem histórica). Este módulo não tem como observar isso sozinho
 *      (não há webhook/poll da campanha real aqui) — é uma decisão humana
 *      registrada, não inferida.
 *
 * O dedup real (#4521 questão 3) age na transição `sent → prepare de novo`:
 * bloqueada por padrão (`decidePrepareAction`), destravável com `--force`
 * pra cobrir o caso legítimo "preciso reenviar uma correção".
 *
 * Só arquivo AUSENTE vira `null` ("nunca preparado"). Arquivo presente mas
 * ilegível, JSON quebrado ou shape inesperado LANÇA
 * `ApoiadoresStateUnreadableError` (#16428): tratá-lo como "nunca preparado"
 * apagaria o `kitBroadcastId`/status `sent` e liberaria um segundo broadcast.
 */

import { readFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";

export type ApoiadoresSendStatus = "draft_prepared" | "sent";

export interface ApoiadoresState {
  cycle: string;
  status: ApoiadoresSendStatus;
  /** ISO timestamp da última vez que o HTML foi (re)gerado. */
  preparedAt: string;
  /** ISO timestamp de quando o editor confirmou o envio real (`--mark-sent`). `null` enquanto `status !== "sent"`. */
  sentAt: string | null;
  /** Path absoluto do HTML gerado (`_internal/beehiiv-preview.html`). */
  htmlPath: string;
  subject: string;
  /** Nomes dos segmentos/listas do ESP usados como audiência (auditoria — não reconstrói do zero em cada leitura; legado do fluxo Beehiiv original, hoje também usado pela lista Brevo dedicada). */
  segments: string[];
  /**
   * Id da campanha Brevo real criada por `scripts/publish-monthly-apoiadores-brevo.ts`
   * (Passo 2, #4572/#4593) — `null` enquanto nenhuma campanha Brevo foi criada
   * pra este ciclo (inclui todo state legado do fluxo Beehiiv, que nunca setava
   * este campo). Era o guard de idempotência do Passo 2 Brevo
   * (`decidePublishBrevoAction`, removido no #14102, depois que o publisher saiu no #14049):
   * uma vez não-null, uma nova invocação sem `--force` era bloqueada.
   */
  brevoCampaignId: number | null;
  /**
   * Id do broadcast Kit real criado por `scripts/publish-monthly-apoiadores-kit.ts`
   * (Passo 2 do canal ATUAL, #7633) — `null` enquanto nenhum broadcast Kit foi
   * criado pra este ciclo (inclui todo state legado dos fluxos Beehiiv/Brevo,
   * que nunca setavam este campo). Guard de idempotência do Passo 2 Kit
   * (`decidePublishKitAction`), gêmeo do `brevoCampaignId` acima.
   *
   * Os dois campos coexistem de propósito em vez de um campo genérico
   * `campaignId`: durante a transição um mesmo ciclo pode ter registro dos
   * dois canais, e colapsá-los faria o guard de um canal bloquear o outro (ou,
   * pior, um `--force` num canal apagar o rastro do rascunho órfão do outro).
   * Desde o #14049 (`brevo_apoiadores` e o publisher Brevo apagados) o campo
   * Brevo é só leitura de histórico: o único envio real foi a campanha 12
   * (ciclo 2607-08), registrada em `docs/brevo-apoiadores-registro.md`.
   */
  kitBroadcastId: number | null;
  /**
   * Resultado da RELEITURA pós-criação do broadcast Kit (#7633, achado do
   * silent-failure-hunter): `true` = `GET /v4/broadcasts/{id}` devolveu um
   * `subscriber_filter` igual ao enviado; `false` = divergiu (a API aceitou
   * 2xx sem aplicar o filtro certo — broadcast criado com audiência ERRADA,
   * possivelmente a base inteira); `null` = não confirmável (a releitura
   * falhou, ou não ecoou o campo) ou o broadcast nem foi criado por este
   * canal.
   *
   * Existe porque o 2xx da criação não é prova de que o filtro pegou —
   * mesma disciplina de `kit-diaria-stage5-dispatch.ts` (removido no #11225) (#6582), o canal
   * irmão de mesmo perfil de risco. `false` é registro de INCIDENTE, não
   * estado normal: significa que existe um rascunho no Kit cuja audiência
   * precisa ser conferida à mão antes de qualquer disparo.
   */
  kitAudienceVerified: boolean | null;
}

/** Nome do arquivo de estado, sob `_internal/` do ciclo — mesma convenção de `05-published.json`/`06-social-published.json`. */
const STATE_FILENAME = "beehiiv-apoiadores-state.json";

/** Path do state file para um `monthlyDir` já resolvido (`monthlyDir(cycle)` de `monthly-paths.ts`). */
export function apoiadoresStatePath(monthlyDir: string): string {
  return resolve(monthlyDir, "_internal", STATE_FILENAME);
}

export class ApoiadoresStateUnreadableError extends Error {
  constructor(path: string, reason: string) {
    super(
      `${path} existe mas ${reason}. Não dá para saber se o broadcast deste ciclo já foi criado ou enviado, ` +
        "então nada é feito. Confira o painel do Kit (Broadcasts) e corrija o arquivo (ou restaure pelo Drive) " +
        "antes de rodar de novo; só apague se nenhum broadcast existir para o ciclo.",
    );
    this.name = "ApoiadoresStateUnreadableError";
  }
}

/**
 * Lê o state file. `null` só quando o arquivo não existe ("nunca preparado").
 * Qualquer outro caso ilegível lança `ApoiadoresStateUnreadableError`.
 */
export function readApoiadoresState(monthlyDir: string): ApoiadoresState | null {
  const path = apoiadoresStatePath(monthlyDir);
  let parsed: Partial<ApoiadoresState>;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ApoiadoresState>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ApoiadoresStateUnreadableError(path, `não pôde ser lido/parseado como JSON (${(e as Error).message})`);
  }
  if (typeof parsed?.cycle !== "string" || typeof parsed.preparedAt !== "string") {
    throw new ApoiadoresStateUnreadableError(path, "tem shape inesperado (cycle/preparedAt ausente ou não-string)");
  }
  if (parsed.status !== "draft_prepared" && parsed.status !== "sent") {
    throw new ApoiadoresStateUnreadableError(path, `tem status inválido ("${String(parsed.status)}")`);
  }
    return {
      cycle: parsed.cycle,
      status: parsed.status,
      preparedAt: parsed.preparedAt,
      sentAt: typeof parsed.sentAt === "string" ? parsed.sentAt : null,
      htmlPath: typeof parsed.htmlPath === "string" ? parsed.htmlPath : "",
      subject: typeof parsed.subject === "string" ? parsed.subject : "",
      segments: Array.isArray(parsed.segments) ? parsed.segments.filter((s): s is string => typeof s === "string") : [],
      brevoCampaignId: typeof parsed.brevoCampaignId === "number" ? parsed.brevoCampaignId : null,
      kitBroadcastId: typeof parsed.kitBroadcastId === "number" ? parsed.kitBroadcastId : null,
      kitAudienceVerified: typeof parsed.kitAudienceVerified === "boolean" ? parsed.kitAudienceVerified : null,
    };
}

/** Escreve o state file (escrita atômica, mesmo padrão do resto do projeto). Cria `_internal/` se faltar. */
export function writeApoiadoresState(monthlyDir: string, state: ApoiadoresState): void {
  mkdirSync(resolve(monthlyDir, "_internal"), { recursive: true });
  writeFileAtomic(apoiadoresStatePath(monthlyDir), JSON.stringify(state, null, 2) + "\n");
}

// ── Intenção de criação do broadcast Kit (#16449) ──────────────────────────
//
// Arquivo separado do state de propósito: o Passo 1 (`buildPreparedState`)
// reescreve o state inteiro e apagaria a marca de "criação sem confirmação".

export interface ApoiadoresCreateIntent {
  cycle: string;
  /** `description` do broadcast pedido: é por ela que se procura no Kit. */
  description: string;
  attemptedAt: string;
  /** `send_at` pedido; `null` = rascunho. */
  scheduleAt: string | null;
  /** `kitBroadcastId` do state antes do pedido (só existe num `--force`): não conta como achado. */
  previousBroadcastId: number | null;
}

export function apoiadoresCreateIntentPath(monthlyDir: string): string {
  return resolve(monthlyDir, "_internal", "apoiadores-kit-create-intent.json");
}

/** `null` só quando o arquivo não existe; ilegível lança (mesma regra do state, #16428). */
export function readApoiadoresCreateIntent(monthlyDir: string): ApoiadoresCreateIntent | null {
  const path = apoiadoresCreateIntentPath(monthlyDir);
  let p: Partial<ApoiadoresCreateIntent>;
  try {
    p = JSON.parse(readFileSync(path, "utf8")) as Partial<ApoiadoresCreateIntent>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ApoiadoresStateUnreadableError(path, `não pôde ser lido/parseado como JSON (${(e as Error).message})`);
  }
  if (typeof p?.cycle !== "string" || typeof p.description !== "string") {
    throw new ApoiadoresStateUnreadableError(path, "tem shape inesperado (cycle/description)");
  }
  return {
    cycle: p.cycle,
    description: p.description,
    // ausente/inválido = tentativa recente para quem reconcilia.
    attemptedAt: typeof p.attemptedAt === "string" ? p.attemptedAt : "",
    scheduleAt: typeof p.scheduleAt === "string" ? p.scheduleAt : null,
    previousBroadcastId: typeof p.previousBroadcastId === "number" ? p.previousBroadcastId : null,
  };
}

export function writeApoiadoresCreateIntent(monthlyDir: string, intent: ApoiadoresCreateIntent): void {
  mkdirSync(resolve(monthlyDir, "_internal"), { recursive: true });
  writeFileAtomic(apoiadoresCreateIntentPath(monthlyDir), JSON.stringify(intent, null, 2) + "\n");
}

export function clearApoiadoresCreateIntent(monthlyDir: string): void {
  rmSync(apoiadoresCreateIntentPath(monthlyDir), { force: true });
}

export type PrepareDecision = { action: "prepare" } | { action: "blocked"; reason: string };

/**
 * Pura/testável: decide se `send-monthly-apoiadores.ts` (sem `--mark-sent`)
 * pode prosseguir a preparar/regenerar o HTML.
 *
 *   - Sem estado prévio, ou `status === "draft_prepared"` → sempre permitido
 *     (idempotente/inofensivo — só regenera o HTML a partir do `draft.md`
 *     atual, nunca envia nada).
 *   - `status === "sent"` sem `--force` → BLOQUEADO (dedup real, #4521
 *     questão 3): evita reprocessar/reabrir o fluxo de uma edição já
 *     confirmada como enviada por engano.
 *   - `status === "sent"` com `--force` → permitido (caso legítimo: reenviar
 *     uma correção).
 */
export function decidePrepareAction(state: ApoiadoresState | null, force: boolean): PrepareDecision {
  if (state?.status === "sent" && !force) {
    return {
      action: "blocked",
      reason:
        `Ciclo ${state.cycle} já foi marcado como ENVIADO pros apoiadores em ${state.sentAt}. ` +
        "Rodar de novo sem --force é bloqueado pra não reabrir por engano o fluxo de uma edição já confirmada " +
        "como enviada. Use --force se realmente precisa gerar o HTML de novo (ex: reenviar uma correção).",
    };
  }
  return { action: "prepare" };
}

/**
 * Pura/testável: monta o `ApoiadoresState` gravado após um `prepare`
 * bem-sucedido (`renderMonthlyBeehiivEmail` já rodou). Deliberadamente NÃO
 * recebe o state ANTERIOR — `sentAt` é sempre `null` aqui, nunca herdado.
 *
 * #4521 self-review: a 1ª versão deste script fazia `sentAt: state?.sentAt
 * ?? null` (herdava o `sentAt` do state anterior), o que violava o próprio
 * contrato de `ApiadoresState.sentAt` ("null enquanto status !== 'sent'")
 * no caso `--force` sobre um ciclo já `sent`: o registro virava um
 * `draft_prepared` com uma data de envio antiga carimbada — contraditório, e
 * perigoso pra qualquer consumidor futuro que checasse `sentAt` em vez de
 * `status` pra decidir "já foi enviado" (leria "sim" mesmo depois do
 * `--force` reabrir o ciclo pra uma correção). Extraído como função pura
 * pra travar esse contrato com teste, em vez de confiar em revisão visual da
 * linha inline no `main()`.
 *
 * `previousChannelIds` (#4572/#4593 pro Brevo, #7633 pro Kit) é a exceção
 * deliberada ao "não recebe o state anterior" — e o critério pra entrar nela
 * é específico, não "já existe exceção, então tudo bem": só FATO MONOTÔNICO,
 * nunca valor derivado do `status`. Passo 1 (este `prepare`) e Passo 2
 * (`publish-monthly-apoiadores-kit.ts`, ou o `-brevo.ts` legado) escrevem no
 * MESMO state file — sem repassar esses ids, rodar o Passo 1 depois do Passo
 * 2 apagaria o registro de que já existe campanha/broadcast criado pro ciclo,
 * reabrindo a janela do "Gap conhecido" do SKILL.md (2 rascunhos duplicados
 * no ESP). Diferente de `sentAt` (que É derivado do `status` e por isso pode
 * ficar contraditório numa transição), estes campos são passados por VALOR:
 * registram um fato ("esse rascunho já existe") que continua verdadeiro
 * independente do que o Passo 1 faz.
 *
 * #7633: o parâmetro virou OBJETO (era o número solto `previousBrevoCampaignId`)
 * quando o 2º id apareceu — dois `number | null` posicionais seguidos são
 * exatamente a assinatura em que trocar a ordem por engano compila e grava o
 * id do canal errado, num campo cuja função é justamente impedir duplicata.
 */
export function buildPreparedState(
  cycle: string,
  preparedAt: string,
  htmlPath: string,
  subject: string,
  segments: readonly string[],
  previousChannelIds: {
    brevoCampaignId?: number | null;
    kitBroadcastId?: number | null;
    kitAudienceVerified?: boolean | null;
  } = {},
): ApoiadoresState {
  return {
    cycle,
    status: "draft_prepared",
    preparedAt,
    sentAt: null,
    htmlPath,
    subject,
    segments: [...segments],
    brevoCampaignId: previousChannelIds.brevoCampaignId ?? null,
    kitBroadcastId: previousChannelIds.kitBroadcastId ?? null,
    // Fato do broadcast que já existe, não deste `prepare` — nunca "melhora"
    // sozinho: um re-prepare não re-verifica audiência nenhuma, então
    // sobrescrever um `false` aqui apagaria o registro de um incidente real.
    kitAudienceVerified: previousChannelIds.kitAudienceVerified ?? null,
  };
}

export type MarkSentDecision =
  // `state` vai junto no branch "mark" (#4521 self-review) — o caller
  // (`send-monthly-apoiadores.ts`) precisava de um `state as ApoiadoresState`
  // pra montar o update, mesmo já tendo checado `decision.action === "mark"`;
  // TS não correlaciona automaticamente o discriminante de `MarkSentDecision`
  // com a nulidade do `state` passado como argumento separado. Devolver o
  // state (não-null, garantido pelo próprio branch) no resultado elimina o
  // cast no call site.
  | { action: "mark"; state: ApoiadoresState }
  | { action: "noop"; reason: string }
  | { action: "error"; reason: string };

/**
 * Pura/testável: decide o efeito de `--mark-sent` (confirmação manual do
 * editor de que o envio real já aconteceu pela UI do ESP — Beehiiv
 * originalmente; hoje Brevo, #4572/#4593. O campo é channel-agnostic).
 *
 *   - Sem estado (`prepare` nunca rodou) → erro: não há o que marcar como
 *     enviado, e marcar sem um `htmlPath`/`subject` reais deixaria o estado
 *     inconsistente.
 *   - `status === "sent"` → noop (idempotente — já estava marcado; não é erro
 *     rodar `--mark-sent` 2x por engano).
 *   - `status === "draft_prepared"` → `mark` (transição válida).
 */
export function decideMarkSentAction(state: ApoiadoresState | null): MarkSentDecision {
  if (!state) {
    return {
      action: "error",
      reason:
        "Nenhum draft preparado ainda pra este ciclo. Rode sem --mark-sent primeiro " +
        "(gera o HTML e grava o estado 'draft_prepared'), depois de enviar de verdade pela UI do ESP " +
        "(Beehiiv originalmente; hoje Brevo, #4572/#4593), rode de novo com --mark-sent.",
    };
  }
  if (state.status === "sent") {
    return { action: "noop", reason: `Ciclo ${state.cycle} já estava marcado como enviado em ${state.sentAt} — nada a fazer.` };
  }
  return { action: "mark", state };
}

/**
 * Pura/testável: monta o `ApoiadoresState` gravado depois de um `--mark-sent`
 * bem-sucedido (transição `draft_prepared -> sent`, `decideMarkSentAction`
 * já validou que `state.status !== "sent"`). Extraída do que era um object
 * spread inline em `send-monthly-apoiadores.ts::main()`
 * (`{ ...decision.state, status: "sent", sentAt: ... }`) — mesma disciplina
 * que este módulo já cobra de si mesmo (`buildPreparedState`,
 * `buildApoiadoresKitPublishedState`): construir `ApoiadoresState` só via
 * builder testado, nunca ad hoc no `main()` de um script (o bug histórico do
 * #4521 self-review, documentado acima em `buildPreparedState`, é exatamente
 * o tipo de erro que um spread inline sem teste pode reintroduzir). Preserva
 * TODOS os campos de `state` por spread — inclusive `brevoCampaignId`
 * (#4572/#4593): marcar um ciclo como enviado não apaga o registro de que
 * uma campanha Brevo foi criada pra ele.
 */
export function buildSentState(state: ApoiadoresState, sentAt: string): ApoiadoresState {
  return { ...state, status: "sent", sentAt };
}

// ─────────────────────────────────────────────────────────────────────────
// #7633 — guard de idempotência Passo 1 ↔ Passo 2, canal Kit
// (`publish-monthly-apoiadores-kit.ts`). Nasceu gêmeo dos guards do canal
// Brevo (#4572/#4593), removidos no #14102 depois que o publisher Brevo saiu
// (#14049).
// ─────────────────────────────────────────────────────────────────────────

export type PublishKitDecision = { action: "create" } | { action: "blocked"; reason: string };

/**
 * Pura/testável: decide se `publish-monthly-apoiadores-kit.ts` (Passo 2) pode
 * criar um broadcast Kit novo pra este ciclo. Dois motivos de bloqueio, lidos
 * do campo do PRÓPRIO canal:
 *
 *   1. `status === "sent"` — ciclo já confirmado como enviado (`--mark-sent`).
 *   2. `kitBroadcastId != null` — já existe broadcast criado pra este ciclo.
 *
 * `brevoCampaignId` de um ciclo antigo NÃO bloqueia aqui, de propósito: o que
 * aconteceu no ESP anterior — rascunho órfão ou até campanha enviada (o canal
 * Brevo enviou o ciclo 2607-08, #7655) — não é motivo pra impedir o envio pelo
 * canal atual. O guard de duplicata é POR CANAL; cruzar os dois bloquearia um
 * envio legítimo pelo Kit só porque a Brevo já tinha entregue aquele ciclo.
 *
 * `force: true` ignora os dois.
 */
export function decidePublishKitAction(state: ApoiadoresState | null, force: boolean): PublishKitDecision {
  if (force) return { action: "create" };
  if (state?.status === "sent") {
    return {
      action: "blocked",
      reason:
        `Ciclo ${state.cycle} já foi marcado como ENVIADO pros apoiadores em ${state.sentAt}. ` +
        "Criar um novo broadcast Kit pra um ciclo já confirmado como enviado é bloqueado por padrão " +
        "(mesmo dedup do Passo 1). Use --force se realmente precisa (ex: reenviar uma correção).",
    };
  }
  if (state?.kitBroadcastId != null) {
    return {
      action: "blocked",
      reason:
        `Já existe um broadcast Kit criado pro ciclo ${state.cycle} (id ${state.kitBroadcastId}, criado em ` +
        `${state.preparedAt}) — rodar de novo sem --force criaria um 2º rascunho duplicado no Kit. Confira o ` +
        "painel do Kit (Broadcasts → Drafts); use --force se realmente precisa criar outro.",
    };
  }
  return { action: "create" };
}

/**
 * Pura/testável: monta o `ApoiadoresState` gravado depois do Passo 2 Kit criar
 * o broadcast com sucesso. Mesma filosofia de `buildPreparedState`
 * (nunca herdar `sentAt`; preservar `segments` e o id do outro canal).
 */
export function buildApoiadoresKitPublishedState(
  previous: ApoiadoresState | null,
  cycle: string,
  preparedAt: string,
  htmlPath: string,
  subject: string,
  kitBroadcastId: number,
  /** Resultado da releitura pós-criação (#7633) — ver `ApoiadoresState.kitAudienceVerified`.
   *  Default `null` ("não confirmável") em vez de `true`: um caller que
   *  esquecer de passar o resultado nunca deve produzir um registro que
   *  AFIRMA audiência verificada sem ninguém ter verificado nada. */
  kitAudienceVerified: boolean | null = null,
): ApoiadoresState {
  return {
    cycle,
    status: "draft_prepared",
    preparedAt,
    sentAt: null,
    htmlPath,
    subject,
    segments: previous?.segments ?? [],
    brevoCampaignId: previous?.brevoCampaignId ?? null,
    kitBroadcastId,
    kitAudienceVerified,
  };
}

/**
 * Variante de `buildApoiadoresKitPublishedState` pro caminho `--schedule`
 * (#7867 item 1): grava `status: "sent"` DIRETO — dispensa o `--mark-sent`
 * manual (`send-monthly-apoiadores.ts`, Passo 1/3) no caminho automatizado,
 * que continua existindo pro caminho manual (rascunho + disparo pela UI).
 *
 * `sentAt` recebe o `send_at` que foi mandado pra API (o horário AGENDADO),
 * não o instante desta chamada — mesma semântica de "quando o envio
 * aconteceu" que `--mark-sent` registra manualmente, só que aqui o script
 * sabe por si mesmo porque foi ele quem mandou agendar.
 *
 * Só chamar isto depois de confirmar a audiência (`kitAudienceVerified !==
 * false`) — o caller (`publish-monthly-apoiadores-kit.ts`) nunca marca
 * "sent" quando a releitura do `subscriber_filter` divergiu, agendado ou
 * não: audiência errada não é sucesso só porque o envio está na fila.
 */
export function buildApoiadoresKitScheduledState(
  previous: ApoiadoresState | null,
  cycle: string,
  preparedAt: string,
  htmlPath: string,
  subject: string,
  kitBroadcastId: number,
  sentAt: string,
  kitAudienceVerified: boolean | null = null,
): ApoiadoresState {
  return {
    cycle,
    status: "sent",
    preparedAt,
    sentAt,
    htmlPath,
    subject,
    segments: previous?.segments ?? [],
    brevoCampaignId: previous?.brevoCampaignId ?? null,
    kitBroadcastId,
    kitAudienceVerified,
  };
}
