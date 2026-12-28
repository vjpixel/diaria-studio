/**
 * clarice-avulsa-report.ts (#14339) — relatório de uma campanha AVULSA da
 * Clarice (a 1ª foi a Black Friday 2026: #438 + #439, cupom NEWS65).
 *
 * Funções puras; a busca ao vivo (Brevo `globalStats`, Stripe) fica no CLI
 * `scripts/clarice-avulsa-report.ts`. Duas partes:
 *
 *   1. Entrega por campanha (e o total): entregues, aberturas e cliques sobre
 *      ENTREGUES (nunca sobre enviados), bounces, descadastros e spam.
 *   2. Resgates do cupom por JANELA de tempo. O mesmo cupom saiu nas duas
 *      partes da avulsa e no box da diária 261130 (#14334), e o CTA é o mesmo
 *      `via=diaria` nos dois canais, então o único sinal que separa as
 *      origens é QUANDO o resgate aconteceu. A janela de cada envio vai do
 *      envio dele até o envio seguinte (ou o vencimento do cupom). É
 *      atribuição por proximidade, não causal: um resgate na janela da #439
 *      pode ter vindo de quem abriu a #438 no dia seguinte. O relatório diz
 *      isso no próprio texto.
 *
 * O cupom de comparação (`BLACKFRIDAY60`, cupom público da Clarice) entra nas
 * mesmas janelas: os resgates dele no período mostram quem chegou pela
 * oferta e não trocou de cupom.
 */

import type { RedemptionRow } from "./stripe-coupons.ts";
import { redemptionEpoch } from "./stripe-coupons.ts";

/** Um envio que pode ter originado um resgate (campanha avulsa ou edição diária). */
export interface AttributionSend {
  /** Chave curta (`438`, `439`, `diaria-261130`). */
  key: string;
  label: string;
  /** Instante do envio, ISO. */
  sentAt: string;
}

/** Números de entrega de uma campanha (`statistics.globalStats` da Brevo). */
export interface CampaignDeliveryStats {
  id: number;
  label: string;
  sentAt: string | null;
  sent: number;
  delivered: number;
  uniqueOpens: number;
  uniqueClicks: number;
  hardBounces: number;
  softBounces: number;
  unsubscriptions: number;
  complaints: number;
  /** `globalStats` ausente ou zerado: nada medido (nunca tratar como zero real). */
  measured: boolean;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Converte o `globalStats` cru da Brevo. Bloco ausente, ou com `sent` e
 * `delivered` zerados, vira `measured: false`: a armadilha conhecida da Brevo
 * é devolver o bloco zerado quando o parâmetro `statistics=globalStats` falta,
 * indistinguível de "não enviou" (#7385). Pura.
 */
export function parseCampaignGlobalStats(
  id: number,
  label: string,
  sentAt: string | null,
  globalStats: Record<string, unknown> | null | undefined,
): CampaignDeliveryStats {
  const g = globalStats ?? {};
  const stats: CampaignDeliveryStats = {
    id,
    label,
    sentAt,
    sent: num(g.sent),
    delivered: num(g.delivered),
    uniqueOpens: num(g.uniqueViews),
    uniqueClicks: num(g.uniqueClicks),
    hardBounces: num(g.hardBounces),
    softBounces: num(g.softBounces),
    unsubscriptions: num(g.unsubscriptions),
    complaints: num(g.complaints),
    measured: false,
  };
  stats.measured = globalStats != null && (stats.sent > 0 || stats.delivered > 0);
  return stats;
}

/** Soma das campanhas medidas (as não medidas ficam fora, e o total diz quantas). Pura. */
export function sumDeliveryStats(rows: readonly CampaignDeliveryStats[]): CampaignDeliveryStats {
  const measured = rows.filter((r) => r.measured);
  const total: CampaignDeliveryStats = {
    id: 0,
    label: "Total",
    sentAt: null,
    sent: 0,
    delivered: 0,
    uniqueOpens: 0,
    uniqueClicks: 0,
    hardBounces: 0,
    softBounces: 0,
    unsubscriptions: 0,
    complaints: 0,
    measured: measured.length > 0,
  };
  for (const r of measured) {
    total.sent += r.sent;
    total.delivered += r.delivered;
    total.uniqueOpens += r.uniqueOpens;
    total.uniqueClicks += r.uniqueClicks;
    total.hardBounces += r.hardBounces;
    total.softBounces += r.softBounces;
    total.unsubscriptions += r.unsubscriptions;
    total.complaints += r.complaints;
  }
  return total;
}

/** `part / whole` em %, 2 casas; `whole` zero → `null` (sem denominador). */
export function pct(part: number, whole: number): number | null {
  if (!(whole > 0)) return null;
  return Math.round((part / whole) * 10000) / 100;
}

export type WindowKey = "antes" | "pos-vencimento" | string;

export interface RedemptionWindow {
  key: WindowKey;
  label: string;
  /** epoch s, inclusivo. `null` = sem limite. */
  startEpoch: number | null;
  /** epoch s, exclusivo. `null` = sem limite. */
  endEpoch: number | null;
}

function isoToEpoch(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`data inválida "${iso}" — esperado ISO 8601.`);
  return Math.floor(ms / 1000);
}

/**
 * Monta as janelas de atribuição: "antes" do 1º envio, uma janela por envio
 * (do envio até o seguinte) e "pós-vencimento" a partir de `expiresAt`. Os
 * envios são ordenados por instante; envio depois do vencimento é recusado
 * (não teria janela). Pura.
 */
export function buildRedemptionWindows(
  sends: readonly AttributionSend[],
  expiresAt: string,
): RedemptionWindow[] {
  if (sends.length === 0) throw new Error("buildRedemptionWindows: nenhum envio informado.");
  const expiry = isoToEpoch(expiresAt);
  const ordered = sends
    .map((s) => ({ ...s, epoch: isoToEpoch(s.sentAt) }))
    .sort((a, b) => a.epoch - b.epoch);
  const late = ordered.find((s) => s.epoch >= expiry);
  if (late) {
    throw new Error(`buildRedemptionWindows: envio "${late.key}" (${late.sentAt}) é depois do vencimento ${expiresAt}.`);
  }
  const windows: RedemptionWindow[] = [
    { key: "antes", label: "Antes do 1º envio", startEpoch: null, endEpoch: ordered[0]!.epoch },
  ];
  ordered.forEach((s, i) => {
    const next = ordered[i + 1];
    windows.push({
      key: s.key,
      label: s.label,
      startEpoch: s.epoch,
      endEpoch: next ? next.epoch : expiry,
    });
  });
  windows.push({ key: "pos-vencimento", label: "Depois do vencimento", startEpoch: expiry, endEpoch: null });
  return windows;
}

/** Janela que contém o epoch (s). Sempre acha uma: as janelas cobrem a reta inteira. Pura. */
export function windowFor(windows: readonly RedemptionWindow[], epoch: number): RedemptionWindow {
  const w = windows.find(
    (x) => (x.startEpoch == null || epoch >= x.startEpoch) && (x.endEpoch == null || epoch < x.endEpoch),
  );
  if (!w) throw new Error(`windowFor: epoch ${epoch} fora de todas as janelas.`);
  return w;
}

export interface WindowTally {
  key: WindowKey;
  label: string;
  redemptions: number;
  /** Soma do 1º pagamento previsto: preço do plano menos o desconto. */
  projectedFirstPaymentCents: number;
  /** Realizado (net de refunds) na janela de 12m, quando o report traz. */
  paidCents: number;
  commissionCents: number;
}

/**
 * Conta os resgates de UM cupom por janela, usando a data do resgate
 * (`redemptionEpoch`, #9617), nunca a da assinatura. Toda janela aparece, com
 * zero quando vazia. Pura.
 */
export function tallyRedemptionsByWindow(
  rows: readonly RedemptionRow[],
  windows: readonly RedemptionWindow[],
): WindowTally[] {
  const out = new Map<string, WindowTally>(
    windows.map((w) => [
      w.key,
      { key: w.key, label: w.label, redemptions: 0, projectedFirstPaymentCents: 0, paidCents: 0, commissionCents: 0 },
    ]),
  );
  for (const r of rows) {
    const t = out.get(windowFor(windows, redemptionEpoch(r)).key)!;
    t.redemptions += 1;
    t.projectedFirstPaymentCents += Math.max(0, r.plan_amount_cents - r.discount_value_cents);
    t.paidCents += r.paid_cents ?? 0;
    t.commissionCents += r.commission_cents ?? 0;
  }
  return windows.map((w) => out.get(w.key)!);
}

export interface AvulsaReportInput {
  title: string;
  generatedAt: string;
  coupon: string;
  /** Coupon da Stripe contado no relatório (#17342). */
  couponId: string;
  couponExpiresAt: string;
  comparisonCoupon: string | null;
  campaigns: readonly CampaignDeliveryStats[];
  windows: readonly RedemptionWindow[];
  couponTally: readonly WindowTally[];
  comparisonTally: readonly WindowTally[] | null;
  /** Premissas a registrar no relatório (ex.: horário assumido da diária). */
  assumptions: readonly string[];
}

function fmtInt(n: number): string {
  return n.toLocaleString("pt-BR");
}

function fmtPct(v: number | null): string {
  return v == null ? "n/d" : `${v.toFixed(2).replace(".", ",")}%`;
}

export function fmtBRLCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  const reais = Math.floor(abs / 100).toLocaleString("pt-BR");
  return `${sign}R$ ${reais},${String(abs % 100).padStart(2, "0")}`;
}

function fmtBrt(epoch: number | null): string {
  if (epoch == null) return "—";
  const d = new Date((epoch - 3 * 3600) * 1000);
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${dd}/${mm} ${hh}:${mi}`;
}

function deliveryRow(c: CampaignDeliveryStats): string {
  if (!c.measured) return `| ${c.label} | não medido | | | | | | |`;
  const bounces = c.hardBounces + c.softBounces;
  const cells = [
    c.label,
    fmtInt(c.delivered),
    `${fmtInt(c.uniqueOpens)} (${fmtPct(pct(c.uniqueOpens, c.delivered))})`,
    `${fmtInt(c.uniqueClicks)} (${fmtPct(pct(c.uniqueClicks, c.delivered))})`,
    `${fmtInt(bounces)} (${fmtPct(pct(bounces, c.sent))})`,
    `${fmtInt(c.hardBounces)}`,
    `${fmtInt(c.unsubscriptions)} (${fmtPct(pct(c.unsubscriptions, c.delivered))})`,
    `${fmtInt(c.complaints)} (${fmtPct(pct(c.complaints, c.delivered))})`,
  ];
  return `| ${cells.join(" | ")} |`;
}

/**
 * Markdown do relatório (o Studio renderiza `.md` em `/relatorios/{id}`).
 * Sem e-mail de cliente: só contagens e valores. Pura.
 */
export function renderAvulsaReportMarkdown(input: AvulsaReportInput): string {
  const lines: string[] = [];
  lines.push(`# ${input.title}`, "");
  lines.push(`Gerado em ${input.generatedAt}. Fonte: Brevo da Clarice (\`globalStats\`) e Stripe (cupom ${input.coupon}, só o coupon ${input.couponId}).`, "");

  lines.push("## Entrega", "");
  lines.push("Aberturas, cliques, descadastros e spam sobre ENTREGUES; bounces sobre enviados.", "");
  lines.push("| Campanha | Entregues | Aberturas únicas | Cliques únicos | Bounces | Hard | Descadastros | Spam |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const c of input.campaigns) lines.push(deliveryRow(c));
  const total = sumDeliveryStats(input.campaigns);
  const unmeasured = input.campaigns.filter((c) => !c.measured).length;
  if (input.campaigns.length > 1) lines.push(deliveryRow(total));
  lines.push("");
  if (unmeasured > 0) {
    lines.push(`${unmeasured} campanha(s) sem \`globalStats\` medido ficaram fora do total.`, "");
  }

  lines.push(`## Resgates do ${input.coupon} por janela`, "");
  lines.push(
    "Cada envio ganha a janela que vai dele até o envio seguinte (ou o vencimento do cupom). " +
      "O CTA é o mesmo nos dois canais, então a janela é o único sinal de origem: atribuição por proximidade, não causal.",
    "",
  );
  const comparison = input.comparisonTally && input.comparisonCoupon ? input.comparisonTally : null;
  const header = ["Janela", "De", "Até", `${input.coupon}`, "1º pagamento previsto", "Pago (12m)", "Comissão"];
  if (comparison) header.push(`${input.comparisonCoupon} (comparação)`);
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`|${header.map(() => "---").join("|")}|`);
  input.windows.forEach((w, i) => {
    const t = input.couponTally[i]!;
    const cells = [
      w.label,
      fmtBrt(w.startEpoch),
      fmtBrt(w.endEpoch),
      fmtInt(t.redemptions),
      fmtBRLCents(t.projectedFirstPaymentCents),
      fmtBRLCents(t.paidCents),
      fmtBRLCents(t.commissionCents),
    ];
    if (comparison) cells.push(fmtInt(comparison[i]!.redemptions));
    lines.push(`| ${cells.join(" | ")} |`);
  });
  const sum = (k: keyof Pick<WindowTally, "redemptions" | "projectedFirstPaymentCents" | "paidCents" | "commissionCents">) =>
    input.couponTally.reduce((acc, t) => acc + t[k], 0);
  const totalCells = [
    "Total",
    "",
    "",
    fmtInt(sum("redemptions")),
    fmtBRLCents(sum("projectedFirstPaymentCents")),
    fmtBRLCents(sum("paidCents")),
    fmtBRLCents(sum("commissionCents")),
  ];
  if (comparison) totalCells.push(fmtInt(comparison.reduce((a, t) => a + t.redemptions, 0)));
  lines.push(`| ${totalCells.join(" | ")} |`, "");
  lines.push(`Horários em BRT. ${input.coupon} venceu em ${input.couponExpiresAt}.`, "");

  if (total.measured && total.uniqueClicks > 0) {
    // Numerador e denominador do mesmo universo: só as janelas das campanhas
    // Brevo MEDIDAS (a chave da janela é o id da campanha). A janela da diária
    // e a de campanha sem `globalStats` ficam fora, senão os resgates delas
    // inflariam a razão sobre cliques que não as incluem.
    const measuredKeys = new Set(input.campaigns.filter((c) => c.measured).map((c) => String(c.id)));
    const inCampaigns = input.couponTally
      .filter((t) => measuredKeys.has(t.key))
      .reduce((a, t) => a + t.redemptions, 0);
    lines.push(
      `Resgates do ${input.coupon} nas janelas das campanhas Brevo sobre cliques únicos delas: ` +
        `${fmtInt(inCampaigns)} / ${fmtInt(total.uniqueClicks)} (${fmtPct(pct(inCampaigns, total.uniqueClicks))}).`,
      "",
    );
  }

  if (input.assumptions.length > 0) {
    lines.push("## Premissas", "");
    for (const a of input.assumptions) lines.push(`- ${a}`);
    lines.push("");
  }
  return lines.join("\n");
}
