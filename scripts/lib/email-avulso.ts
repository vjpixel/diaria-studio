/**
 * scripts/lib/email-avulso.ts (#15793)
 *
 * Miolo do e-mail AVULSO aos assinantes (convite, aviso): um assunto, um corpo,
 * um público e um horário, entregue pelo Kit (broadcast `public: false`) e,
 * opcionalmente, pela Brevo (quem só recebe por lá, lista `brevo_diaria`).
 * Antes disto o e-mail da aula "Delegue ao Claude" (15/12/2026) saiu de dois
 * scripts escritos na hora, fora do repo e sem teste.
 *
 * ## Premissas (declaradas no corpo da PR #15793)
 *
 * 1. **Dry-run por padrão.** Nada é escrito sem `--push`. O dry-run só LÊ.
 * 2. **O público aparece em números COM e SEM frios**, antes de qualquer
 *    escrita. "Assinantes ativos" tem dois sentidos: no caso real o segmento da
 *    diária dava 799 e todos os ativos, 1.192, com 393 `frio`. O agendamento
 *    exige `--confirmo-total N` igual ao total do público escolhido, para o
 *    editor ter visto o número.
 * 3. **Quem está nos dois canais recebe uma vez só**, pelo Kit. A Brevo ganha
 *    uma lista própria do envio (`avulso-{slug}`) com os e-mails da lista da
 *    diária MENOS os que o Kit vai entregar (`computeKitActiveExclusions`,
 *    sondas do editor isentas de propósito).
 * 4. **No Kit, todo PATCH reenvia `send_at` e relê.** Um PATCH sem `send_at`
 *    zerou o agendamento ao vivo (15/12/2026). `patchKitBroadcastKeepingSchedule`
 *    é o único caminho de escrita sobre um broadcast existente.
 * 5. **`description` com prefixo registrado** em `shared/kit-extra-send.ts`
 *    (`KIT_EMAIL_AVULSO_DESCRIPTION_PREFIX`), senão o `hub-sources.ts` acusa
 *    "sem slug resolvível" depois do envio (classe de #15079/#15087).
 * 6. **`recipients` do `/stats` não é prova** de público (segue no número antigo
 *    depois de descadastros); vira aviso de divergência, nunca falha.
 *
 * ## Orçamento da Brevo (docs/brevo-rate-limits.md)
 *
 * 100 req/h por CONTA na família `/emailCampaigns`. Uma rodada completa gasta
 * no máximo `BREVO_AVULSO_CAMPAIGN_REQUESTS_MAX` dessas (criar ou atualizar, teste, PUT de
 * agenda, GET de releitura) mais, quando a campanha já existia de uma rodada
 * anterior, o GET de status (#15822), o PUT do texto atual e o GET que o confere (#15801). A lista e os contatos são `/contacts` (36.000 RPH).
 *
 * Tudo aqui é puro ou recebe as dependências por injeção (`AvulsoDeps`): os
 * testes nunca tocam Kit nem Brevo.
 */

import { loadForgetGuard, type ForgetGuard } from "./lgpd-forget-ledger.ts"; // #16499
import { EDITOR_SEED_EMAILS } from "./editor-copy.ts";
import { computeKitActiveExclusions } from "./brevo-kit-active-exclusion.ts";
import { normalizeEmail } from "./brevo-diaria-store.ts";
import { KIT_FRIO_TAG_NAME, KIT_SUPRIMIDO_TAG_NAME } from "./kit-frio.ts";
import { KIT_ENVIO_BREVO_TAG_NAME, verifyDiariaAudienceFilter } from "./kit-diaria-audience.ts";
import {
  buildAllSubscribersFilter,
  buildSegmentFilter,
  buildTagFilter,
  KIT_TEST_SEND_TAG_NAME,
  type AllSubscribersFilter,
  type CreateBroadcastInput,
  type KitAudienceFilter,
  type KitSubscriberFilter,
  type UpdateBroadcastInput,
} from "./kit-broadcasts.ts";
import type { KitBroadcastDetail, KitBroadcastStats } from "./kit-client.ts";
import { KIT_EMAIL_AVULSO_DESCRIPTION_PREFIX } from "./shared/kit-extra-send.ts";
import { describeHtmlDivergence } from "./brevo-html-verify.ts";
import { lintBrevoCampaignPayload, formatBrevoTemplateIssues } from "./brevo-template-lint.ts";

/** Tag que tira o apoiador do piloto da diária (#15389); o segmento 599796 a exclui. */
export const KIT_OPTOUT_DIARIA_TAG_NAME = "optout-diaria";

/**
 * Requisições `/emailCampaigns` de uma rodada completa: a pior é a de campanha já
 * existente (GET de status, PUT do texto, GET que o confere, sendTest, PUT agenda,
 * GET) = 6; a que cria gasta criar, sendTest, PUT agenda, GET = 4. Campanha
 * `queued` com o texto igual pula o PUT e o GET que o confere (#15801, #15822).
 */
export const BREVO_AVULSO_CAMPAIGN_REQUESTS_MAX = 6;

export type AvulsoPublico = "todos" | "sem-frios";

export const AVULSO_PUBLICOS: readonly AvulsoPublico[] = ["todos", "sem-frios"];

/**
 * Tags cujo portador NÃO recebe pelo Kit em cada público. `sem-frios` espelha o
 * segmento da diária (599796: ativos sem `envio-brevo`, `frio`, `suprimido` e
 * `optout-diaria`), cuja membresia a API não lista; é uma aproximação local
 * para contar e para decidir quem a Brevo cobre.
 *
 * ATENÇÃO (decisão do editor, 16/12/2026, #15811): com `--brevo`, a lista Brevo
 * é a lista da diária (`brevo_diaria`) menos quem o Kit ENTREGA. Quem o
 * `sem-frios` tira do Kit por `suprimido` ou `optout-diaria` (e também por
 * `frio` e `envio-brevo`) deixa de contar como "entregue pelo Kit" e, se estiver
 * na lista `brevo_diaria`, VOLTA a receber o avulso pela Brevo. É o
 * comportamento mantido de propósito: sem mudança de público. Fixado em
 * `test/email-avulso-15793.test.ts`.
 */
export const AVULSO_KIT_EXCLUDED_TAGS: Record<AvulsoPublico, readonly string[]> = {
  todos: [],
  "sem-frios": [KIT_FRIO_TAG_NAME, KIT_SUPRIMIDO_TAG_NAME, KIT_ENVIO_BREVO_TAG_NAME, KIT_OPTOUT_DIARIA_TAG_NAME],
};

// ---------------------------------------------------------------------------
// Entrada
// ---------------------------------------------------------------------------

export interface AvulsoInput {
  /** Identificador curto do envio (minúsculas, dígitos, hífen). Vai na `description` e no nome da lista Brevo. */
  slug: string;
  subject: string;
  previewText: string;
  /** HTML do corpo (o mesmo vai para o Kit e para a Brevo). */
  bodyHtml: string;
  publico: AvulsoPublico;
}

export function isValidAvulsoSlug(slug: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= 48;
}

export function validateAvulsoInput(input: AvulsoInput): string[] {
  const errs: string[] = [];
  if (!isValidAvulsoSlug(input.slug)) errs.push(`slug inválido (${JSON.stringify(input.slug)}): use minúsculas, dígitos e hífen, até 48 caracteres.`);
  if (!input.subject.trim()) errs.push("assunto vazio.");
  // Limite do assunto do e-mail (CLAUDE.md, destaques do D1): 70 caracteres.
  if (input.subject.length > 70) errs.push(`assunto com ${input.subject.length} caracteres (máx. 70).`);
  if (!input.previewText.trim()) errs.push("pré-cabeçalho vazio.");
  if (!input.bodyHtml.trim()) errs.push("corpo vazio.");
  if (!AVULSO_PUBLICOS.includes(input.publico)) errs.push(`público inválido (${JSON.stringify(input.publico)}): use ${AVULSO_PUBLICOS.join(" ou ")}.`);
  return errs;
}

const BRT_OFFSET = "-03:00";

/**
 * Pura — horário do envio como instante UTC ISO. Aceita ISO com offset
 * (`2026-12-16T12:00:00-03:00`, `...Z`) ou `AAAA-MM-DDTHH:mm` sem offset, lido
 * em BRT (UTC-3, sem horário de verão desde 2019). Recusa inválido e passado.
 */
export function parseAvulsoSendAt(raw: string, now: Date = new Date()): { ok: true; iso: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  const hasOffset = /(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed);
  const shaped = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?/.test(trimmed);
  if (!shaped) return { ok: false, reason: `horário ${JSON.stringify(raw)} fora do formato AAAA-MM-DDTHH:mm (BRT) ou ISO com offset.` };
  const withOffset = hasOffset ? trimmed : `${trimmed.length === 16 ? `${trimmed}:00` : trimmed}${BRT_OFFSET}`;
  const ms = Date.parse(withOffset);
  if (Number.isNaN(ms)) return { ok: false, reason: `horário ${JSON.stringify(raw)} não é uma data válida.` };
  if (ms <= now.getTime()) return { ok: false, reason: `horário ${new Date(ms).toISOString()} já passou.` };
  return { ok: true, iso: new Date(ms).toISOString() };
}

/** Pura — dois timestamps ISO são o MESMO instante? (a Brevo devolve no offset da conta, #5851.) */
export function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = Date.parse(a);
  const y = Date.parse(b);
  return !Number.isNaN(x) && !Number.isNaN(y) && x === y;
}

// ---------------------------------------------------------------------------
// Público
// ---------------------------------------------------------------------------

export interface KitActiveSubscriber {
  email: string;
  /** Nomes das tags do assinante. */
  tags: readonly string[];
}

export interface AudienceModeCounts {
  kit: number;
  brevo: number;
  total: number;
  /** E-mails que o Kit entrega neste público (normalizados). */
  kitEmails: string[];
  /** E-mails da lista da Brevo que ficam de fora porque o Kit já entrega. */
  brevoExcluded: string[];
  /** E-mails que a Brevo entrega neste público (normalizados, sem os que o Kit cobre). */
  brevoEmails: string[];
}

export interface AudiencePreview {
  /** Ativos no Kit, todos os públicos. */
  kitAtivos: number;
  /** Ativos com `frio` ou `suprimido`. */
  kitFrios: number;
  brevoLista: number;
  todos: AudienceModeCounts;
  semFrios: AudienceModeCounts;
}

function kitEmailsFor(kitActive: readonly KitActiveSubscriber[], publico: AvulsoPublico): string[] {
  const excluded = new Set(AVULSO_KIT_EXCLUDED_TAGS[publico]);
  const out = new Set<string>();
  for (const s of kitActive) {
    if (s.tags.some((t) => excluded.has(t))) continue;
    out.add(normalizeEmail(s.email));
  }
  return [...out].sort();
}

function countsFor(
  kitActive: readonly KitActiveSubscriber[],
  brevoListEmails: readonly string[],
  publico: AvulsoPublico,
  seedEmails: readonly string[],
): AudienceModeCounts {
  const kitEmails = kitEmailsFor(kitActive, publico);
  // #15811: a exclusão da Brevo usa só quem o Kit entrega neste público, então
  // `suprimido`/`optout-diaria` fora do Kit voltam pela Brevo (mantido de propósito).
  const brevoExcluded = computeKitActiveExclusions({ brevoListEmails, kitActiveEmails: kitEmails, seedEmails });
  const excludedSet = new Set(brevoExcluded);
  const brevoEmails = [...new Set(brevoListEmails.map(normalizeEmail))].filter((e) => !excludedSet.has(e)).sort();
  // Sonda do editor nas duas pontas de propósito: conta nas duas, e o total é a
  // soma de ENTREGAS, não de pessoas distintas.
  return { kit: kitEmails.length, brevo: brevoEmails.length, total: kitEmails.length + brevoEmails.length, kitEmails, brevoExcluded, brevoEmails };
}

/** Pura — números do público COM e SEM frios, mais a exclusão entre canais. */
export function computeAudiencePreview(
  kitActive: readonly KitActiveSubscriber[],
  brevoListEmails: readonly string[],
  seedEmails: readonly string[] = EDITOR_SEED_EMAILS,
): AudiencePreview {
  const frios = kitActive.filter((s) => s.tags.includes(KIT_FRIO_TAG_NAME) || s.tags.includes(KIT_SUPRIMIDO_TAG_NAME)).length;
  return {
    kitAtivos: kitActive.length,
    kitFrios: frios,
    brevoLista: new Set(brevoListEmails.map(normalizeEmail)).size,
    todos: countsFor(kitActive, brevoListEmails, "todos", seedEmails),
    semFrios: countsFor(kitActive, brevoListEmails, "sem-frios", seedEmails),
  };
}

export function countsOf(preview: AudiencePreview, publico: AvulsoPublico): AudienceModeCounts {
  return publico === "todos" ? preview.todos : preview.semFrios;
}

/** Pura — as linhas do quadro de público mostrado antes de qualquer escrita. */
export function formatAudienceTable(p: AudiencePreview): string[] {
  const row = (nome: string, c: AudienceModeCounts) =>
    `  ${nome.padEnd(10)} Kit ${String(c.kit).padStart(5)} + Brevo ${String(c.brevo).padStart(5)} = ${String(c.total).padStart(5)}` +
    `  (${c.brevoExcluded.length} da lista Brevo já cobertos pelo Kit)`;
  return [
    `Kit: ${p.kitAtivos} ativos, ${p.kitFrios} com tag ${KIT_FRIO_TAG_NAME}/${KIT_SUPRIMIDO_TAG_NAME}. Lista Brevo: ${p.brevoLista}.`,
    row("COM frios", p.todos),
    row("SEM frios", p.semFrios),
  ];
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

/** `description` do broadcast Kit: prefixo registrado + slug. */
export function buildAvulsoKitDescription(slug: string): string {
  return `${KIT_EMAIL_AVULSO_DESCRIPTION_PREFIX}${slug}`;
}

export function buildAvulsoKitBroadcastInput(
  input: AvulsoInput,
  filter: KitAudienceFilter,
  sendAtIso: string | null,
): CreateBroadcastInput {
  return {
    subject: input.subject,
    content: input.bodyHtml,
    description: buildAvulsoKitDescription(input.slug),
    public: false,
    send_at: sendAtIso,
    preview_text: input.previewText,
    subscriber_filter: filter,
  };
}

/** Link de descadastro da Brevo; acrescentado quando o corpo não o traz. */
export const BREVO_UNSUBSCRIBE_TAG = "{{ unsubscribe }}";

export function ensureBrevoUnsubscribe(html: string): string {
  if (/\{\{\s*unsubscribe\s*\}\}/.test(html)) return html;
  return `${html}\n<p style="font-size:12px;line-height:16px;">Para deixar de receber, <a href="${BREVO_UNSUBSCRIBE_TAG}">descadastre-se aqui</a>.</p>`;
}

export interface BrevoSenderConfig {
  sender_name: string;
  sender_email: string;
  reply_to?: string;
}

export function buildAvulsoBrevoCampaignInput(input: AvulsoInput, sender: BrevoSenderConfig, listId: number): Record<string, unknown> {
  return {
    name: `diar.ia.br e-mail avulso — ${input.slug}`,
    subject: input.subject,
    previewText: input.previewText,
    sender: { name: sender.sender_name, email: sender.sender_email },
    ...(sender.reply_to ? { replyTo: sender.reply_to } : {}),
    recipients: { listIds: [listId] },
    htmlContent: ensureBrevoUnsubscribe(input.bodyHtml),
  };
}

/** Corpo do PUT que põe na campanha da Brevo o texto da rodada atual (#15801). */
export function buildAvulsoBrevoContentUpdate(input: AvulsoInput): { subject: string; previewText: string; htmlContent: string } {
  return { subject: input.subject, previewText: input.previewText, htmlContent: ensureBrevoUnsubscribe(input.bodyHtml) };
}

function normalizeLineEndings(html: string): string {
  return html.replace(/\r\n?/g, "\n").trim();
}

/**
 * Pura — a releitura da campanha da Brevo traz o texto da rodada atual? Assunto,
 * pré-cabeçalho e HTML; campo ausente na releitura conta como divergência (não
 * dá para afirmar que o texto certo vai sair) (#15801).
 */
export function verifyBrevoCampaignContent(
  reread: Pick<BrevoCampaignRead, "subject" | "previewText" | "htmlContent">,
  expected: { subject: string; previewText: string; htmlContent: string },
): Verification {
  const bad: string[] = [];
  if (reread.subject !== expected.subject) bad.push(`subject (${JSON.stringify(reread.subject ?? null)})`);
  if (reread.previewText !== expected.previewText) bad.push(`previewText (${JSON.stringify(reread.previewText ?? null)})`);
  // A Brevo regrava o HTML ao salvar: `&amp;` de href vira `&` e o GA tracking reescreve o valor de
  // `utm_*`. Comparar cru reprovava texto igual e travava o agendamento (#15821).
  if (
    reread.htmlContent === undefined ||
    describeHtmlDivergence(normalizeLineEndings(expected.htmlContent), normalizeLineEndings(reread.htmlContent), { ignoreUtmValues: true }) !== null
  ) {
    bad.push("htmlContent");
  }
  if (bad.length > 0) return { ok: false, reason: `a releitura difere do texto da rodada em ${bad.join(", ")}.` };
  return { ok: true, warnings: [] };
}

/**
 * Pura — o que fazer com o texto de uma campanha Brevo que já existe, pelo status lido (#15822).
 * `refuse`: já saiu ou está saindo (`sent`, `in_process`, `archive`) ou status que não
 * conhecemos (mais seguro recusar que escrever às cegas). `write`: `draft`/`suspended`, ou
 * `queued`/`scheduled` com o texto diferente do gravado. `skip`: `queued`/`scheduled` com o texto
 * já igual (poupa o PUT e o GET que o confere).
 */
export function brevoContentAction(
  current: Pick<BrevoCampaignRead, "status" | "subject" | "previewText" | "htmlContent">,
  expected: { subject: string; previewText: string; htmlContent: string },
): "write" | "skip" | "refuse" {
  switch (current.status) {
    case "draft":
    case "suspended":
      return "write";
    case "queued":
    case "scheduled":
      return verifyBrevoCampaignContent(current, expected).ok ? "skip" : "write";
    default:
      return "refuse";
  }
}

/** Pura — problemas de Template Language do payload da Brevo, antes de qualquer escrita (#14357). */
export function lintAvulsoBrevoPayload(payload: Record<string, unknown>): string | null {
  const issues = lintBrevoCampaignPayload(payload);
  return issues.length === 0 ? null : formatBrevoTemplateIssues(issues);
}

export function avulsoBrevoListName(slug: string): string {
  return `avulso-${slug}`;
}

/** Brevo aceita até 150 e-mails por `contacts/add`. */
/**
 * Pura (#15804) — o que falta na lista `avulso-{slug}` para ela ser igual ao
 * público Brevo de agora (`toAdd`) e o que o Kit passou a cobrir ou saiu do
 * público (`toRemove`). Compara por e-mail normalizado.
 */
export function diffBrevoAvulsoList(current: readonly string[], desired: readonly string[]): { toAdd: string[]; toRemove: string[] } {
  const cur = new Set(current.map(normalizeEmail));
  const want = new Set(desired.map(normalizeEmail));
  return {
    toAdd: [...want].filter((e) => !cur.has(e)).sort(),
    toRemove: [...cur].filter((e) => !want.has(e)).sort(),
  };
}

export function chunkEmails(emails: readonly string[], size = 150): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < emails.length; i += size) out.push(emails.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Conferência por releitura
// ---------------------------------------------------------------------------

export type Verification = { ok: true; warnings: string[] } | { ok: false; reason: string };

/** Pura — o filtro relido do broadcast bate com o enviado? `todos` = `[]`; ausente vira aviso. */
export function verifyAvulsoKitFilter(reread: unknown, expected: KitAudienceFilter): Verification {
  if ((expected as readonly unknown[]).length === 0) {
    if (reread === undefined || reread === null) {
      return { ok: true, warnings: ["a releitura não trouxe subscriber_filter; base inteira é o que se queria, mas não foi confirmada."] };
    }
    if (Array.isArray(reread) && reread.length === 0) return { ok: true, warnings: [] };
    return { ok: false, reason: `esperava base inteira (subscriber_filter vazio) e a releitura trouxe ${JSON.stringify(reread)}.` };
  }
  const v = verifyDiariaAudienceFilter(reread, expected as KitSubscriberFilter);
  return v.ok ? { ok: true, warnings: [] } : { ok: false, reason: v.reason };
}

/**
 * Pura — a releitura do broadcast confirma o estado pedido? Com `sendAtIso`,
 * `status` precisa ser `scheduled` e `send_at` o mesmo instante; sem ele, o
 * broadcast precisa seguir rascunho (`send_at` nulo).
 */
export function verifyKitBroadcastSchedule(reread: Pick<KitBroadcastDetail, "send_at" | "status">, sendAtIso: string | null): Verification {
  if (sendAtIso === null) {
    if (reread.send_at !== null) return { ok: false, reason: `esperava rascunho sem send_at e a releitura trouxe send_at=${reread.send_at}.` };
    return { ok: true, warnings: [] };
  }
  if (!sameInstant(reread.send_at, sendAtIso)) {
    return { ok: false, reason: `send_at relido (${reread.send_at ?? "null"}) difere do pedido (${sendAtIso}): o PATCH zerou ou trocou o horário.` };
  }
  if (reread.status !== "scheduled") return { ok: false, reason: `broadcast com send_at correto, mas status=${reread.status} (esperado scheduled).` };
  return { ok: true, warnings: [] };
}

/** Pura — `recipients` do /stats contra o total do Kit calculado aqui; só aviso (item 6 das premissas). */
export function recipientsDivergenceWarning(recipients: number | undefined, expectedKit: number): string | null {
  if (typeof recipients !== "number") return null;
  if (recipients === expectedKit) return null;
  return (
    `recipients do /stats = ${recipients}, contagem local do Kit = ${expectedKit}. ` +
    "O /stats segue no número antigo depois de descadastros (#15793); confira o público no painel antes de agendar."
  );
}

// ---------------------------------------------------------------------------
// Casca com dependências injetadas
// ---------------------------------------------------------------------------

export interface AvulsoState {
  slug: string;
  publico: AvulsoPublico;
  kitBroadcastId?: number;
  brevoListId?: number;
  /** true só depois de TODOS os lotes de `contacts/add` terem passado; ausente = recarregar (a Brevo ignora e-mail repetido). */
  brevoListLoaded?: boolean;
  brevoCampaignId?: number;
  /** Ids dos broadcasts de teste do Kit (um por `--teste`), para o editor achar e apagar antes do disparo. */
  kitTestBroadcastIds?: number[];
}

export interface BrevoCampaignRead {
  status: string;
  scheduledAt?: string | null;
  subject?: string;
  previewText?: string;
  htmlContent?: string;
}

export interface AvulsoDeps {
  /** GET: ativos do Kit com as tags. */
  listKitActive(): Promise<KitActiveSubscriber[]>;
  /** GET: e-mails da lista da diária na Brevo. */
  listBrevoListEmails(): Promise<string[]>;
  /** GET: resolve o filtro do público no Kit (segmento da diária para `sem-frios`). */
  resolveKitFilter(publico: AvulsoPublico): Promise<KitAudienceFilter>;
  /** GET: id da tag de teste (`diaria-test-email`). */
  resolveTestTagId(): Promise<number>;
  kitCreateBroadcast(input: CreateBroadcastInput): Promise<KitBroadcastDetail>;
  kitUpdateBroadcast(id: number, input: UpdateBroadcastInput): Promise<KitBroadcastDetail>;
  kitGetBroadcast(id: number): Promise<KitBroadcastDetail>;
  kitGetStats(id: number): Promise<Pick<KitBroadcastStats, "recipients">>;
  brevoSender(): BrevoSenderConfig | null;
  brevoCreateList(name: string): Promise<number>;
  brevoAddContacts(listId: number, emails: string[]): Promise<void>;
  /** #16499 — registro de exclusão (LGPD); ausente ⇒ o de `data/lgpd/`. Lança se ilegível. */
  forgetGuard?: () => ForgetGuard;
  /** GET: e-mails hoje na lista `avulso-{slug}` (#15804). */
  brevoListContactsOf(listId: number): Promise<string[]>;
  /** POST: tira e-mails da lista `avulso-{slug}` (#15804). */
  brevoRemoveContacts(listId: number, emails: string[]): Promise<void>;
  brevoCreateCampaign(payload: Record<string, unknown>): Promise<number>;
  brevoSendTest(campaignId: number, emailTo: string[]): Promise<void>;
  /** PUT: troca assunto, pré-cabeçalho e HTML de uma campanha existente (#15801). */
  brevoUpdateContent(campaignId: number, content: { subject: string; previewText: string; htmlContent: string }): Promise<void>;
  brevoSchedule(campaignId: number, scheduledAtIso: string): Promise<void>;
  brevoGetCampaign(campaignId: number): Promise<BrevoCampaignRead>;
  readState(slug: string): AvulsoState | null;
  writeState(state: AvulsoState): void;
  log(msg: string): void;
}

/**
 * PATCH de um broadcast Kit que NUNCA deixa o `send_at` de fora e relê. O Kit
 * zera o agendamento de um PATCH sem `send_at` (15/12/2026). `sendAtIso = null`
 * mantém rascunho. Lança se a releitura não confirmar horário, status ou filtro.
 */
export async function patchKitBroadcastKeepingSchedule(
  deps: Pick<AvulsoDeps, "kitUpdateBroadcast" | "kitGetBroadcast">,
  id: number,
  patch: Omit<UpdateBroadcastInput, "send_at">,
  sendAtIso: string | null,
  expectedFilter?: KitAudienceFilter,
): Promise<{ broadcast: KitBroadcastDetail; warnings: string[] }> {
  await deps.kitUpdateBroadcast(id, { ...patch, send_at: sendAtIso });
  const reread = await deps.kitGetBroadcast(id);
  const sched = verifyKitBroadcastSchedule(reread, sendAtIso);
  if (!sched.ok) throw new Error(`[email-avulso] broadcast ${id}: ${sched.reason}`);
  const warnings = [...sched.warnings];
  if (expectedFilter) {
    const f = verifyAvulsoKitFilter(reread.subscriber_filter, expectedFilter);
    if (!f.ok) throw new Error(`[email-avulso] broadcast ${id}: ${f.reason}`);
    warnings.push(...f.warnings);
  }
  return { broadcast: reread, warnings };
}

export interface RunAvulsoOptions {
  /** Sem `push`, só lê e mostra: nenhuma escrita. */
  push: boolean;
  /** Cria o rascunho da Brevo (lista própria + campanha). */
  brevo: boolean;
  /** Dispara o teste (tag `diaria-test-email` no Kit; sendTest na Brevo). */
  teste: boolean;
  testeEmail?: string;
  /** Relógio injetável (teste do Kit sai em +2 min). */
  nowMs?: number;
  /** Agenda (instante UTC ISO). Exige `confirmoTotal`. */
  sendAtIso: string | null;
  confirmoTotal?: number;
}

export interface RunAvulsoReport {
  preview: AudiencePreview;
  publico: AvulsoPublico;
  /** Linhas do que seria/foi feito. */
  steps: string[];
  warnings: string[];
  state: AvulsoState | null;
}

export class AvulsoRefusal extends Error {
  constructor(message: string, readonly code: number) {
    super(message);
    this.name = "AvulsoRefusal";
  }
}

/**
 * Orquestra uma rodada. Lê sempre; escreve só com `push`. Ordem das escritas:
 * rascunho Kit, lista + rascunho Brevo, teste, agendamento — cada uma relida.
 * Qualquer recusa lança `AvulsoRefusal` ANTES de escrever (público, total,
 * lint da Brevo); falha de releitura lança depois, com o estado já gravado para
 * a próxima rodada retomar o mesmo broadcast em vez de criar outro.
 */
export async function runAvulso(input: AvulsoInput, opts: RunAvulsoOptions, deps: AvulsoDeps): Promise<RunAvulsoReport> {
  const errs = validateAvulsoInput(input);
  if (errs.length > 0) throw new AvulsoRefusal(errs.join(" "), 2);
  if (opts.sendAtIso !== null && !opts.push) throw new AvulsoRefusal("--horario só vale com --push.", 2);
  if (opts.teste && !opts.push) throw new AvulsoRefusal("--teste só vale com --push.", 2);

  const [kitActive, brevoListed] = await Promise.all([deps.listKitActive(), opts.brevo ? deps.listBrevoListEmails() : Promise.resolve([])]);
  // #16499: a lista da Brevo vira lista nova de envio; quem pediu exclusão fica fora dela.
  let brevoList = brevoListed;
  if (opts.brevo) {
    const guard = (deps.forgetGuard ?? loadForgetGuard)();
    brevoList = brevoListed.filter((e) => !guard.isForgotten(e));
    if (brevoList.length < brevoListed.length) deps.log(`${brevoListed.length - brevoList.length} pulado(s) por LGPD na lista Brevo.`);
  }
  const preview = computeAudiencePreview(kitActive, brevoList);
  const chosen = countsOf(preview, input.publico);
  const useBrevo = opts.brevo;
  const steps: string[] = [];
  const warnings: string[] = [];
  const total = useBrevo ? chosen.total : chosen.kit;

  for (const line of formatAudienceTable(preview)) deps.log(line);
  deps.log(`Público escolhido: ${input.publico} (${useBrevo ? "Kit + Brevo" : "só Kit"}): ${total} entregas.`);

  const filter = await deps.resolveKitFilter(input.publico);
  const sender = useBrevo ? deps.brevoSender() : null;
  if (useBrevo && !sender) throw new AvulsoRefusal("brevo_diaria ausente ou sem remetente em platform.config.json; rode sem --brevo.", 2);
  if (useBrevo && sender) {
    const lint = lintAvulsoBrevoPayload(buildAvulsoBrevoCampaignInput(input, sender, 0));
    if (lint) throw new AvulsoRefusal(`Template Language da Brevo inválido: ${lint}`, 2);
  }
  if (opts.sendAtIso !== null && opts.confirmoTotal !== total) {
    throw new AvulsoRefusal(
      `agendar exige --confirmo-total ${total} (o total do público ${input.publico}${useBrevo ? " com Brevo" : ""} acima); recebido ${opts.confirmoTotal ?? "nada"}.`,
      4,
    );
  }

  if (!opts.push) {
    steps.push(`dry-run: criaria rascunho Kit (${buildAvulsoKitDescription(input.slug)}, filtro ${input.publico})`);
    if (useBrevo) steps.push(`dry-run: criaria lista ${avulsoBrevoListName(input.slug)} com ${chosen.brevo} e-mails e a campanha Brevo (rascunho)`);
    if (opts.teste) steps.push("dry-run: dispararia o teste");
    steps.push("dry-run: nada foi escrito (use --push)");
    return { preview, publico: input.publico, steps, warnings, state: deps.readState(input.slug) };
  }

  if (chosen.kit === 0) throw new AvulsoRefusal("o público do Kit está vazio: recusando em vez de mandar para a base inteira.", 3);

  const state: AvulsoState = deps.readState(input.slug) ?? { slug: input.slug, publico: input.publico };
  if (state.publico !== input.publico) {
    throw new AvulsoRefusal(`o estado de ${input.slug} foi criado com o público ${state.publico}; passe o mesmo ou use outro --slug.`, 5);
  }
  // Agendar sem --brevo deixaria a campanha da Brevo em rascunho e confirmaria só o total do Kit (#15801).
  if (opts.sendAtIso !== null && !useBrevo && state.brevoCampaignId !== undefined) {
    throw new AvulsoRefusal(
      `o estado de ${input.slug} tem a campanha Brevo ${state.brevoCampaignId}: agendar sem --brevo deixaria o Kit agendado e a Brevo em rascunho. Passe --brevo (com o --confirmo-total de Kit + Brevo) ou use outro --slug.`,
      5,
    );
  }

  // 1. Kit: rascunho (ou o já criado), sempre com send_at conferido.
  if (state.kitBroadcastId === undefined) {
    const created = await deps.kitCreateBroadcast(buildAvulsoKitBroadcastInput(input, filter, null));
    state.kitBroadcastId = created.id;
    deps.writeState(state);
    steps.push(`Kit: rascunho ${created.id} criado`);
  }
  const kitId = state.kitBroadcastId;
  // O horário vigente é o do Kit AGORA (alguém pode ter mexido no painel), não o do estado local.
  const current = await deps.kitGetBroadcast(kitId);
  if (current.status === "sending" || current.status === "completed") {
    throw new AvulsoRefusal(`o broadcast ${kitId} já está ${current.status}; não há o que editar. Use outro --slug.`, 5);
  }
  const keep = current.send_at;
  // Releitura do rascunho: filtro e horário, antes de qualquer outra escrita.
  const first = await patchKitBroadcastKeepingSchedule(
    deps,
    kitId,
    { subject: input.subject, content: input.bodyHtml, preview_text: input.previewText, description: buildAvulsoKitDescription(input.slug) },
    keep,
    filter,
  );
  warnings.push(...first.warnings);
  steps.push(`Kit: broadcast ${kitId} conferido por releitura (filtro e send_at)`);
  const stats = await deps.kitGetStats(kitId).catch(() => ({ recipients: undefined }));
  const div = recipientsDivergenceWarning(stats.recipients, chosen.kit);
  if (div) warnings.push(div);

  // 2. Brevo: lista própria sem quem o Kit cobre + campanha em rascunho.
  if (useBrevo && sender) {
    if (state.brevoListId === undefined) {
      state.brevoListId = await deps.brevoCreateList(avulsoBrevoListName(input.slug));
      deps.writeState(state);
    }
    // A lista pode ter nascido numa rodada que caiu no meio da carga: só `brevoListLoaded`
    // prova que os contatos entraram. Recarregar é seguro (contacts/add ignora repetido).
    if (!state.brevoListLoaded) {
      for (const batch of chunkEmails(chosen.brevoEmails)) await deps.brevoAddContacts(state.brevoListId, batch);
      state.brevoListLoaded = true;
      deps.writeState(state);
      steps.push(`Brevo: lista ${state.brevoListId} com ${chosen.brevoEmails.length} e-mails (${chosen.brevoExcluded.length} ficaram de fora: o Kit entrega)`);
    }
    if (state.brevoCampaignId === undefined) {
      const campaignId = await deps.brevoCreateCampaign(buildAvulsoBrevoCampaignInput(input, sender, state.brevoListId));
      state.brevoCampaignId = campaignId;
      deps.writeState(state);
      steps.push(`Brevo: campanha ${campaignId} criada em rascunho`);
    } else {
      // Campanha de uma rodada anterior: o corpo pode ter sido corrigido desde então, e o Kit já
      // recebeu o texto novo acima. Lê o status ANTES de escrever (#15822): `sent`/`in_process`
      // recusa (o Kit já foi alterado, então o erro tem de ser claro); `queued`/`scheduled` só
      // recebe o PUT se o texto divergir do gravado; `draft`/`suspended` recebe o PUT. Depois do
      // PUT confere por releitura; divergência derruba a rodada (#15801).
      const campaignId = state.brevoCampaignId;
      const content = buildAvulsoBrevoContentUpdate(input);
      const before = await deps.brevoGetCampaign(campaignId);
      const action = brevoContentAction(before, content);
      if (action === "refuse") {
        throw new AvulsoRefusal(
          `a campanha Brevo ${campaignId} está ${before.status}: o texto não pode mais ser trocado. O Kit já recebeu o texto desta rodada; use outro --slug para um novo envio.`,
          5,
        );
      }
      if (action === "skip") {
        steps.push(`Brevo: campanha ${campaignId} (${before.status}) já tem o texto desta rodada; PUT pulado`);
      } else {
        await deps.brevoUpdateContent(campaignId, content);
        const reread = await deps.brevoGetCampaign(campaignId);
        const v = verifyBrevoCampaignContent(reread, content);
        if (!v.ok) throw new Error(`[email-avulso] campanha Brevo ${campaignId}: ${v.reason}`);
        warnings.push(...v.warnings);
        steps.push(`Brevo: campanha ${campaignId} atualizada com o texto desta rodada e confirmada por releitura`);
      }
    }
  }

  // 3. Teste.
  if (opts.teste) {
    const to = opts.testeEmail;
    if (!to) throw new AvulsoRefusal("--teste exige --teste-email (nunca um padrão silencioso).", 2);
    if (useBrevo && state.brevoCampaignId !== undefined) {
      await deps.brevoSendTest(state.brevoCampaignId, [to]);
      steps.push(`Brevo: teste enviado para ${to}`);
    }
    // O Kit não tem teste nativo: broadcast REAL escopado à tag de teste (kit-broadcasts.ts).
    const tagId = await deps.resolveTestTagId();
    const testFilter = buildTagFilter(tagId);
    const testAt = new Date((opts.nowMs ?? Date.now()) + 2 * 60_000).toISOString();
    // #15811: o teste nasce em RASCUNHO (como o principal), o filtro é relido e só então vem o
    // horário. Filtro descartado pelo Kit = base inteira; agendado de cara, o "[TESTE]" sairia em 2 min.
    const testInput = buildAvulsoKitBroadcastInput({ ...input, subject: `[TESTE] ${input.subject}` }, testFilter, null);
    testInput.description = `${buildAvulsoKitDescription(input.slug)} [TESTE]`;
    const testBroadcast = await deps.kitCreateBroadcast(testInput);
    state.kitTestBroadcastIds = [...(state.kitTestBroadcastIds ?? []), testBroadcast.id];
    deps.writeState(state);
    const draftRead = await deps.kitGetBroadcast(testBroadcast.id);
    const f = verifyAvulsoKitFilter(draftRead.subscriber_filter, testFilter);
    if (!f.ok) {
      throw new Error(
        `[email-avulso] broadcast de teste ${testBroadcast.id} NÃO foi agendado (fica em rascunho; apague-o no Kit): ${f.reason}`,
      );
    }
    try {
      await patchKitBroadcastKeepingSchedule(deps, testBroadcast.id, {}, testAt, testFilter);
    } catch (e) {
      // Releitura divergente depois do PATCH: devolve a rascunho (melhor esforço) para não sair.
      await deps.kitUpdateBroadcast(testBroadcast.id, { send_at: null }).catch(() => undefined);
      throw new Error(
        `[email-avulso] broadcast de teste ${testBroadcast.id} não confirmou o agendamento (devolvido a rascunho, melhor esforço; confira no Kit): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    steps.push(`Kit: broadcast de teste ${testBroadcast.id} agendado para ${testAt} (só a tag ${KIT_TEST_SEND_TAG_NAME})`);
  }

  // 4. Agendamento: Kit com send_at reenviado + releitura; Brevo com PUT + releitura.
  if (opts.sendAtIso !== null) {
    // #15804: a lista da Brevo foi montada no 1º --push; quem entrou ou saiu do Kit desde então
    // deixaria o total confirmado (chosen.total, de agora) diferente do que a Brevo vai enviar.
    // Relê a lista e iguala a chosen.brevoEmails ANTES de agendar o Kit (falha aqui não deixa o Kit agendado sozinho).
    if (useBrevo && state.brevoListId !== undefined) {
      const listId = state.brevoListId;
      const { toAdd, toRemove } = diffBrevoAvulsoList(await deps.brevoListContactsOf(listId), chosen.brevoEmails);
      for (const batch of chunkEmails(toAdd)) await deps.brevoAddContacts(listId, batch);
      for (const batch of chunkEmails(toRemove)) await deps.brevoRemoveContacts(listId, batch);
      const after = diffBrevoAvulsoList(await deps.brevoListContactsOf(listId), chosen.brevoEmails);
      if (after.toAdd.length > 0 || after.toRemove.length > 0) {
        throw new Error(
          `[email-avulso] lista Brevo ${listId} segue divergente do público confirmado (${after.toAdd.length} faltam, ${after.toRemove.length} sobram); nada foi agendado.`,
        );
      }
      steps.push(
        toAdd.length + toRemove.length === 0
          ? `Brevo: lista ${listId} já igual ao público confirmado`
          : `Brevo: lista ${listId} reconciliada antes de agendar (+${toAdd.length} / -${toRemove.length})`,
      );
    }
    const sched =await patchKitBroadcastKeepingSchedule(deps, kitId, {}, opts.sendAtIso, filter);
    warnings.push(...sched.warnings);
    steps.push(`Kit: broadcast ${kitId} agendado para ${opts.sendAtIso} e confirmado por releitura`);
    if (useBrevo && state.brevoCampaignId !== undefined) {
      await deps.brevoSchedule(state.brevoCampaignId, opts.sendAtIso);
      const re = await deps.brevoGetCampaign(state.brevoCampaignId);
      if (!sameInstant(re.scheduledAt, opts.sendAtIso) || re.status !== "queued") {
        throw new Error(
          `[email-avulso] campanha Brevo ${state.brevoCampaignId}: releitura com status=${re.status}, scheduledAt=${re.scheduledAt ?? "null"} (esperado queued em ${opts.sendAtIso}).`,
        );
      }
      steps.push(`Brevo: campanha ${state.brevoCampaignId} agendada e confirmada por releitura (queued)`);
    }
  }

  deps.writeState(state);
  return { preview, publico: input.publico, steps, warnings, state };
}

/** Pura — filtro Kit de cada público a partir do segmento da diária. */
export function kitFilterForPublico(publico: AvulsoPublico, segmentId: number | null): KitAudienceFilter {
  if (publico === "todos") return buildAllSubscribersFilter() satisfies AllSubscribersFilter;
  if (segmentId === null) {
    throw new AvulsoRefusal(
      "público sem-frios precisa de kit.diaria_exclusion_segment ligado em platform.config.json (o segmento exclui frio): recusando em vez de cair na base inteira.",
      2,
    );
  }
  return buildSegmentFilter(segmentId);
}
