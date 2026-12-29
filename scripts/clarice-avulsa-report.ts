#!/usr/bin/env node
/**
 * clarice-avulsa-report.ts (#14339) — relatório curto de uma campanha AVULSA
 * da Clarice: entrega por campanha (sobre entregues) e resgates do cupom por
 * janela de envio, com o cupom público de comparação ao lado.
 *
 * A 1ª avulsa foi a Black Friday 2026 (#438 lista 431, 27/11; #439 lista 432,
 * 28/11; cupom NEWS65, vencido em 30/11 23:59 BRT). O mesmo NEWS65 saiu no box
 * da diária 261130 (#14334), por isso a diária entra como mais uma janela de
 * atribuição (ver `scripts/lib/clarice-avulsa-report.ts`).
 *
 * O código NEWS65 voltou num coupon novo (#17342): só contam os resgates dos
 * coupon ids registrados nas campanhas (`couponId`).
 *
 * SOMENTE LEITURA nas contas: `GET /v3/emailCampaigns/{id}?statistics=globalStats`
 * na Brevo da Clarice e GETs da Stripe (os mesmos do `stripe-coupon-usage.ts`).
 * Não agenda, não envia, não escreve em KV.
 *
 * Uso:
 *   npx tsx scripts/clarice-avulsa-report.ts [--coupon NEWS65] [--coupons-json arquivo.json]
 *     [--diaria-sent-at ISO] [--write]
 *
 *   --coupon         cupom da avulsa (default: NEWS65). As campanhas do
 *                    relatório são as de `CLARICE_AVULSA_CAMPAIGNS` com esse cupom.
 *   --coupons-json   usa um `CouponUsageReport` salvo (o JSON do KV
 *                    `coupons:usage`, ou de `fetchCouponUsage`) em vez de buscar
 *                    na Stripe. O cupom de comparação só aparece se estiver nele.
 *   --diaria-sent-at instante do envio da diária que levou o box do cupom
 *                    (default do NEWS65: 2026-11-30T09:00:00Z, 06:00 BRT, o
 *                    horário padrão do Schedule da Etapa 6; premissa registrada).
 *   --write          grava `data/reports/avulso/{AAMMDD}-clarice-avulsa-{cupom}.md`
 *                    e registra na superfície de Relatórios do Studio (kind
 *                    `avulso`). Sem a flag, só imprime o markdown.
 *
 * Env: BREVO_CLARICE_API_KEY; STRIPE_API_KEY (dispensada com --coupons-json).
 *
 * @uso-manual: relatório de cada campanha avulsa da Clarice
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { brevoGetCampaignGlobalStats } from "./lib/brevo-client.ts";
import {
  COMPARISON_CODES,
  COUPON_EXPIRES_AT,
  fetchCouponUsage,
  type CouponUsageReport,
  type RedemptionRow,
} from "./lib/stripe-coupons.ts";
import {
  CLARICE_AVULSA_CAMPAIGNS,
  brtDateOf,
  type ClariceAvulsaCampaign,
} from "./lib/shared/clarice-avulsa.ts";
import {
  buildRedemptionWindows,
  parseCampaignGlobalStats,
  renderAvulsaReportMarkdown,
  tallyRedemptionsByWindow,
  type AttributionSend,
  type CampaignDeliveryStats,
} from "./lib/clarice-avulsa-report.ts";
import { registerReport } from "./lib/reports-registry.ts";
import { runCli } from "./lib/cli-exit.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Envios fora da Brevo da Clarice que levaram o mesmo cupom (por cupom). */
export const EXTRA_SENDS_BY_COUPON: Readonly<Record<string, readonly AttributionSend[]>> = {
  NEWS65: [
    { key: "diaria-261130", label: "Box na diária 261130 (#14334)", sentAt: "2026-11-30T09:00:00.000Z" },
  ],
};

/** As avulsas do registro com o cupom pedido. Pura. */
export function avulsasForCoupon(
  coupon: string,
  registry: readonly ClariceAvulsaCampaign[] = CLARICE_AVULSA_CAMPAIGNS,
): ClariceAvulsaCampaign[] {
  return registry.filter((a) => (a.coupon ?? "").toUpperCase() === coupon.toUpperCase());
}

/**
 * Resgates dos coupons das campanhas. Sem isso, o coupon atual de um código
 * reaproveitado entraria na conta da campanha antiga (#17342). Pura.
 */
export function redemptionsOfCampaignCoupons(
  rows: readonly RedemptionRow[],
  avulsas: readonly ClariceAvulsaCampaign[],
): RedemptionRow[] {
  const ids = new Set(avulsas.map((a) => a.couponId));
  return rows.filter((r) => ids.has(r.coupon_id));
}

/**
 * Instante do envio: o `sentDate` que a Brevo devolve; sem ele, 00:00 BRT da
 * data do registro (com premissa registrada pelo chamador). Pura.
 */
export function resolveSentAt(brevoSentDate: unknown, registrySentDate: string): { iso: string; fromBrevo: boolean } {
  if (typeof brevoSentDate === "string" && Number.isFinite(Date.parse(brevoSentDate))) {
    return { iso: new Date(brevoSentDate).toISOString(), fromBrevo: true };
  }
  return { iso: `${registrySentDate}T03:00:00.000Z`, fromBrevo: false };
}

/**
 * Valida `--diaria-sent-at`: ISO normalizado, `null` quando ausente, ou
 * `{ error }` com a mensagem que nomeia a flag (o `RangeError` cru de
 * `toISOString()` não dizia qual argumento estava errado). Pura.
 */
export function parseDiariaSentAtArg(raw: string | undefined | null): { iso: string | null } | { error: string } {
  if (raw == null || raw === "") return { iso: null };
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    return { error: `erro: --diaria-sent-at "${raw}" não é uma data ISO 8601 válida (ex.: 2026-11-30T09:00:00Z).` };
  }
  return { iso: new Date(ms).toISOString() };
}

/** O GET da campanha também devolve `sentDate` (ISO), que o tipo do client não declara. */
interface BrevoCampaignWithSentDate {
  statistics?: { globalStats?: Record<string, unknown> } | null;
  sentDate?: unknown;
}

/** Slug do relatório: `{AAMMDD}-clarice-avulsa-{cupom}`. Pura. */
export function reportSessionId(now: Date, coupon: string): string {
  const ymd = brtDateOf(now).replace(/-/g, "").slice(2);
  return `${ymd}-clarice-avulsa-${coupon.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

async function main(): Promise<number> {
  loadProjectEnv();
  const argv = process.argv.slice(2);
  const coupon = (getStringArg(argv, "coupon", { example: "NEWS65" }) ?? "NEWS65").toUpperCase();
  const couponsJson = getStringArg(argv, "coupons-json", { example: "coupons.json" });
  const diariaSentAtArg = parseDiariaSentAtArg(
    getStringArg(argv, "diaria-sent-at", { example: "2026-11-30T09:00:00Z" }),
  );
  if ("error" in diariaSentAtArg) {
    console.error(diariaSentAtArg.error);
    return 2;
  }
  const diariaSentAt = diariaSentAtArg.iso;
  const write = hasFlag(argv, "write");

  const avulsas = avulsasForCoupon(coupon);
  if (avulsas.length === 0) {
    console.error(`erro: nenhuma campanha avulsa com o cupom ${coupon} em CLARICE_AVULSA_CAMPAIGNS.`);
    return 2;
  }
  const couponId = avulsas[0]!.couponId;
  const expiresAt = couponId ? COUPON_EXPIRES_AT[couponId] : undefined;
  if (!couponId || !expiresAt) {
    console.error(
      `erro: campanha do ${coupon} sem couponId no registro ou sem vencimento em COUPON_EXPIRES_AT; a última janela não teria fim.`,
    );
    return 2;
  }

  const brevoKey = process.env.BREVO_CLARICE_API_KEY ?? "";
  if (!brevoKey) {
    console.error("erro: BREVO_CLARICE_API_KEY não definida.");
    return 2;
  }

  const assumptions: string[] = [];
  const campaigns: CampaignDeliveryStats[] = [];
  const sends: AttributionSend[] = [];
  for (const a of avulsas) {
    const label = `#${a.id} (${a.label})`;
    let raw: BrevoCampaignWithSentDate | null = null;
    try {
      raw = (await brevoGetCampaignGlobalStats(brevoKey, a.id)) as BrevoCampaignWithSentDate;
    } catch (err) {
      // Uma campanha que falha não derruba o relatório: a linha sai "não
      // medido" e o motivo vai para as premissas, nunca um zero silencioso.
      assumptions.push(`#${a.id}: leitura da Brevo falhou (${(err as Error).message}); entrega não medida.`);
    }
    const sentAt = resolveSentAt(raw?.sentDate, a.sentDate);
    if (!sentAt.fromBrevo) {
      assumptions.push(`#${a.id}: sem \`sentDate\` da Brevo; janela começa às 00:00 BRT de ${a.sentDate}.`);
    }
    campaigns.push(parseCampaignGlobalStats(a.id, label, sentAt.iso, raw?.statistics?.globalStats));
    sends.push({ key: String(a.id), label, sentAt: sentAt.iso });
  }

  for (const extra of EXTRA_SENDS_BY_COUPON[coupon] ?? []) {
    const sentAt = diariaSentAt ?? extra.sentAt;
    sends.push({ ...extra, sentAt });
    assumptions.push(
      `${extra.label}: envio em ${sentAt}` +
        (diariaSentAt ? " (informado em --diaria-sent-at)." : " (horário padrão do Schedule; confira o envio real no Kit)."),
    );
  }

  let report: CouponUsageReport;
  if (couponsJson) {
    report = JSON.parse(readFileSync(resolve(couponsJson), "utf8")) as CouponUsageReport;
  } else {
    const stripeKey = process.env.STRIPE_API_KEY ?? "";
    if (!stripeKey) {
      console.error("erro: STRIPE_API_KEY não definida (ou passe --coupons-json).");
      return 2;
    }
    report = await fetchCouponUsage(stripeKey, fetch, undefined, [coupon, ...COMPARISON_CODES]);
  }
  if (!report[coupon]) {
    console.error(`erro: o report de cupons não traz ${coupon}.`);
    return 1;
  }
  const comparisonCoupon = COMPARISON_CODES.find((c) => report[c]) ?? null;

  const windows = buildRedemptionWindows(sends, expiresAt);
  const now = new Date();
  const markdown = renderAvulsaReportMarkdown({
    title: `Clarice avulsa ${coupon}: entrega e resgates`,
    generatedAt: now.toISOString(),
    coupon,
    couponId,
    couponExpiresAt: expiresAt,
    comparisonCoupon,
    campaigns,
    windows,
    couponTally: tallyRedemptionsByWindow(redemptionsOfCampaignCoupons(report[coupon]!.redemptions, avulsas), windows),
    comparisonTally: comparisonCoupon ? tallyRedemptionsByWindow(report[comparisonCoupon]!.redemptions, windows) : null,
    assumptions,
  });

  if (!write) {
    process.stdout.write(markdown + "\n");
    return 0;
  }
  const sessionId = reportSessionId(now, coupon);
  const relPath = `data/reports/avulso/${sessionId}.md`;
  const abs = resolve(REPO_ROOT, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, markdown + "\n", "utf8");
  const res = registerReport(REPO_ROOT, {
    kind: "avulso",
    sessionId,
    title: `Clarice avulsa ${coupon}: entrega e resgates`,
    htmlPath: relPath,
  });
  console.log(`relatório gravado: ${relPath}`);
  console.log(res.ok ? `registrado: /relatorios/avulso-${sessionId}` : "aviso: registro no Studio falhou (ver stderr).");
  return 0;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "clarice-avulsa-report.ts", ["write"])) process.exitCode = 2; // #17730 (sem process.exit: #9911)
else if (isMainModule(import.meta.url)) {
  void runCli(main, { onError: (err) => console.error(`erro: ${(err as Error).message}`) });
}
