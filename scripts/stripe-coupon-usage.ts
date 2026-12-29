#!/usr/bin/env node
/**
 * stripe-coupon-usage.ts (#2717)
 *
 * Consulta a Stripe API para ver o uso dos cupons de desconto (`TARGET_CODES`:
 * NEWS50, NEWS25, NEWS65) e, só como comparação, dos cupons públicos da
 * Clarice (`COMPARISON_CODES`: BLACKFRIDAY60, #14339). Os de comparação saem
 * numa seção própria do stdout e nunca entram na comissão, no CSV nem no KV.
 * Read-only: apenas GET requests. Nunca escreve nem publica nada.
 *
 * Uso:
 *   npx tsx scripts/stripe-coupon-usage.ts [--write-kv] [--no-pii]
 *
 * Flags:
 *   --write-kv  sobe o report pro KV `coupons:usage` do dashboard.
 *   --no-pii    não imprime dado nenhum do report (valores, contagens, códigos
 *               de cliente e assinatura, e-mail) e não grava o CSV local. Usar
 *               em CI: o repositório é público, e os logs do Actions também.
 *
 * Env:
 *   STRIPE_API_KEY  chave restrita (read-only: Coupons, Promotion Codes,
 *                   Customers, Subscriptions, Charges = Read). Valor em .env.
 *
 * Output:
 *   data/stripe-coupon-usage-YYYY-MM-DD.csv  (gitignored via data/; pulado c/ --no-pii)
 *   Resumo por cupom no stdout.
 */

import { writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";

// Re-exports da lib compartilhada — tipos e funções puras disponíveis para testes
// que importam deste módulo (#2718: extraídos pra scripts/lib/stripe-coupons.ts).
export {
  TARGET_CODES,
  COMPARISON_CODES,
  splitComparisonCodes,
  isCouponExpired,
  aggregateCouponUsage,
  fetchCouponUsage,
  // #2743: comissão sobre o realizado
  COMMISSION_RATE,
  COMMISSION_WINDOW_MONTHS,
  commissionWindowEnd,
  computePaidCents,
  commissionCents,
  // #2749: data do 1º pagamento (real vs previsão)
  firstPaymentInfo,
  // #2750: normalização de shape do coupon id (versões da Stripe API)
  couponIdFrom,
  StripeApiError,
  // #2758: lista completa de pagamentos (não só o 1º)
  paymentsInWindow,
  // #2879: enumeração durável via invoices (cupom `once` some de sub.discounts
  // assim que a 1ª fatura é paga)
  invoiceDiscounts,
  type PaymentEntry,
  type CouponRef,
  type PromoCodeRaw,
  type CouponRaw,
  type DiscountRaw,
  type SubscriptionRaw,
  type CustomerRaw,
  type ChargeRaw,
  type RedemptionRow,
  type CouponCodeReport,
  type CouponUsageReport,
  type InvoiceRaw,
  type InvoiceDiscountRaw,
} from "./lib/stripe-coupons.ts";

import {
  TARGET_CODES,
  COMPARISON_CODES,
  COUPON_EXPIRES_AT,
  fetchCouponUsage,
  isCouponExpired,
  splitComparisonCodes,
  StripeApiError,
} from "./lib/stripe-coupons.ts";
import type { CouponUsageReport, RedemptionRow } from "./lib/stripe-coupons.ts";
import { uploadTextToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { DASHBOARD_KV_NAMESPACE_ID } from "./lib/dashboard-kv.ts";
import { refuseDryRun } from "./lib/cli-args.ts";

// #2743: chave KV canônica do relatório de cupons (== COUPONS_KV_KEY no worker).
const COUPONS_KV_KEY = "coupons:usage";

const __dir = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dir, "..");

// ---------------------------------------------------------------------------
// CSV + print helpers (CLI-only — não entram no bundle do Worker)
// ---------------------------------------------------------------------------

function fmtBRL(cents: number): string {
  const abs = Math.abs(cents);
  return `R$${Math.floor(abs / 100)},${String(abs % 100).padStart(2, "0")}`;
}

/**
 * Quota um campo CSV conforme RFC 4180: se contém vírgula, aspas ou quebra de
 * linha, envolve em aspas duplas e escapa aspas internas dobrando-as. Campos
 * "limpos" passam sem alteração. Protege contra corrupção de colunas quando um
 * email vem com display name (`"Sobrenome, Nome" <a@b.com>`) ou qualquer campo
 * externo trouxer vírgula/aspas/newline (#2719).
 */
export function csvField(value: string | number | null): string {
  const s = value == null ? "" : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function redemptionWho(r: RedemptionRow): string {
  return r.customer_email || r.customer;
}

/**
 * Linhas do resumo no stdout. Com `noPii` (CI) sai só a confirmação de que o
 * report foi montado: o log do Actions deste repositório é público.
 */
export function summaryLines(
  report: CouponUsageReport,
  comparison: CouponUsageReport,
  now: Date,
  noPii: boolean,
): string[] {
  if (noPii) return ["Report montado (--no-pii: conteúdo omitido; ver o painel de cupons)."];
  const out: string[] = [];
  out.push("\n=== Uso de Cupons ===\n");
  for (const code of TARGET_CODES) {
    const entry = report[code];
    if (!entry) {
      out.push(`${code}: nenhum promotion_code encontrado.`);
      continue;
    }
    const expired = entry.couponIds
      .filter((id) => isCouponExpired(id, now))
      .map((id) => `  [coupon ${id} expirado em ${COUPON_EXPIRES_AT[id]}, histórico mantido]`)
      .join("");
    out.push(`${code} (coupon: ${entry.couponIds.join(", ")})${expired}`);
    out.push(`  Resgates (times_redeemed): ${entry.timesRedeemed}`);
    out.push(`  Assinaturas encontradas:   ${entry.rowCount}`);
    out.push(`  Pago total (12m):          ${fmtBRL(entry.totalPaidCents ?? 0)}`);
    out.push(`  Comissão total (40%):      ${fmtBRL(entry.totalCommissionCents ?? 0)}`);
    for (const r of entry.redemptions) {
      const trial = r.status === "trialing" ? " [pending/trial]" : "";
      // #2758: lista TODOS os pagamentos (não só o 1º) — "*" quando ainda não
      // há nenhum (previsão do 1º pagamento, trial sem cobrança).
      const payments = r.payments;
      const paymentsLabel = payments && payments.length > 0
        ? payments.map((p) => new Date(p.epoch * 1000).toISOString().slice(0, 10)).join(",")
        : r.first_payment_epoch != null
          ? new Date(r.first_payment_epoch * 1000).toISOString().slice(0, 10) +
            (r.first_payment_is_forecast ? "*" : "")
          : "—";
      out.push(
        `    ${r.subscription}  ${redemptionWho(r)}  ` +
          `${r.status}${trial}  plan=${fmtBRL(r.plan_amount_cents)}/${r.interval}  ` +
          `pago=${fmtBRL(r.paid_cents ?? 0)}  comissão=${fmtBRL(r.commission_cents ?? 0)}  ` +
          `pagamentos=${paymentsLabel}`,
      );
    }
    out.push("");
  }

  // #2743: total geral de comissão a receber (todos os cupons).
  const grandCommission = TARGET_CODES.reduce(
    (sum, c) => sum + (report[c]?.totalCommissionCents ?? 0),
    0,
  );
  out.push(`>>> Comissão total a receber (40% do pago em 12m): ${fmtBRL(grandCommission)}\n`);

  // #14339: comparação — resgates do cupom público, sem comissão, sem PII.
  out.push("=== Comparação (cupons públicos, fora da comissão) ===\n");
  for (const code of COMPARISON_CODES) {
    const entry = comparison[code];
    if (!entry) {
      out.push(`${code}: nenhum promotion_code encontrado.`);
      continue;
    }
    out.push(`${code}: resgates (times_redeemed) ${entry.timesRedeemed}, assinaturas encontradas ${entry.rowCount}`);
  }
  out.push("");
  return out;
}

/**
 * Erro pro stderr. Com `noPii` só passa o que não carrega dado: recurso, status
 * e código de erro da Stripe, status HTTP, código de rede e as linhas da pilha.
 * A mensagem crua fica de fora, porque pode citar ids ou o corpo da resposta.
 */
export function errorForLog(err: unknown, noPii: boolean): unknown {
  if (!noPii) return err;
  if (!(err instanceof Error)) return "erro desconhecido";
  const partes = [err.name];
  if (err instanceof StripeApiError) {
    partes.push(/GET (\/[a-z_]+)/.exec(err.message)?.[1] ?? "?", String(err.status));
    const code = /"code":\s*"([a-z_]+)"/.exec(err.message)?.[1];
    if (code) partes.push(code);
  } else {
    const http = /falhou \((\d{3})\)/.exec(err.message)?.[1];
    if (http) partes.push(`HTTP ${http}`);
  }
  const rede = (err.cause as { code?: unknown } | undefined)?.code ?? (err as { code?: unknown }).code;
  if (typeof rede === "string" && /^[A-Z_]+$/.test(rede)) partes.push(rede);
  const pilha = (err.stack ?? "").split("\n").filter((l) => /^ {4}at .*:\d+:\d+\)?$/.test(l));
  return [partes.join(" "), ...pilha].join("\n");
}

export function toCSV(rows: RedemptionRow[]): string {
  const header =
    "coupon_code,coupon_id,percent_off,duration,customer,customer_email,subscription,status,created,plan_amount_cents,currency,interval,discount_value_cents,paid_cents,commission_cents,first_payment_epoch,first_payment_is_forecast";
  const lines = rows.map((r) =>
    [
      r.coupon_code,
      r.coupon_id,
      r.percent_off ?? "",
      r.duration,
      r.customer,
      r.customer_email,
      r.subscription,
      r.status,
      r.created,
      r.plan_amount_cents,
      r.currency,
      r.interval,
      r.discount_value_cents,
      r.paid_cents ?? 0,
      r.commission_cents ?? 0,
      // #2749: data do 1º pagamento (epoch) + se é previsão (trial) — mantém o
      // CSV em sincronia com o report JSON gravado no KV.
      r.first_payment_epoch ?? "",
      r.first_payment_is_forecast == null ? "" : String(r.first_payment_is_forecast),
    ]
      .map(csvField)
      .join(","),
  );
  // Trailing newline — arquivos de texto POSIX terminam em \n (#2719)
  return [header, ...lines].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// KV write (#2743) — repopula `coupons:usage` do dashboard, reproduzível.
// ---------------------------------------------------------------------------

/**
 * Valida as credenciais do Cloudflare exigidas por `--write-kv`. Chamado cedo
 * (antes do fetch caro na Stripe) pra fail-fast num run mal configurado, e de
 * novo dentro de writeReportToKv. Se faltarem, sai com código 1.
 */
function assertKvCreds(): { accountId: string; token: string } {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
  const token = process.env.CLOUDFLARE_WORKERS_TOKEN ?? "";
  if (!accountId || !token) {
    console.error(
      "[--write-kv] erro: CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_WORKERS_TOKEN ausentes — " +
        "não consegui subir o relatório ao KV. Defina-os no ambiente e rode de novo.",
    );
    process.exit(1);
  }
  return { accountId, token };
}

/**
 * Sobe o relatório de cupons pro KV do dashboard. Roda ANTES do early-return de
 * "0 resgates" (#2743): um report vazio ainda é válido e deve zerar o KV, em vez
 * de deixar dados velhos no dashboard.
 */
async function writeReportToKv(report: unknown): Promise<void> {
  const { accountId, token } = assertKvCreds();
  await uploadTextToWorkerKV(JSON.stringify(report), COUPONS_KV_KEY, {
    kvNamespaceId: DASHBOARD_KV_NAMESPACE_ID,
    accountId,
    token,
    contentType: "application/json",
  });
  console.log(`KV atualizado: ${COUPONS_KV_KEY} (dashboard de cupons).`);
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

/** Busca, resumo, KV e CSV. `fetchImpl` e `writeReport` são injetáveis pros testes. */
export async function run(opts: {
  apiKey: string;
  writeKv: boolean;
  noPii: boolean;
  fetchImpl?: typeof fetch;
  writeReport?: (report: CouponUsageReport) => Promise<void>;
}): Promise<void> {
  const { apiKey, writeKv, noPii, fetchImpl, writeReport = writeReportToKv } = opts;
  console.log("Buscando dados na Stripe API…");
  // #14339: uma busca só (a listagem de assinaturas é a parte cara) com os
  // códigos de comparação junto; `report` (o que vai pro KV/CSV/comissão)
  // fica só com os nossos.
  let avisou = false;
  const warnSemDados = (): void => {
    // Uma vez só: uma linha por aviso contaria quantos cupons estão com problema.
    if (!avisou) console.warn("[coupon-usage] há aviso no report (--no-pii: rodar local para ver).");
    avisou = true;
  };
  const fullReport = await fetchCouponUsage(
    apiKey,
    fetchImpl,
    undefined,
    [...TARGET_CODES, ...COMPARISON_CODES],
    noPii ? warnSemDados : undefined,
  );
  const { target: report, comparison } = splitComparisonCodes(fullReport);
  const now = new Date();

  for (const line of summaryLines(report, comparison, now, noPii)) console.log(line);

  // #2743: `--write-kv` repopula o KV `coupons:usage` do dashboard (reproduzível,
  // em vez de wrangler kv put manual). Roda ANTES do early-return de "0 resgates"
  // — um report vazio ainda é válido e deve refletir no dashboard.
  if (writeKv) {
    await writeReport(report);
  }

  const allRows = TARGET_CODES.flatMap((c) => report[c]?.redemptions ?? []);
  if (allRows.length === 0 && !noPii) {
    console.log("Nenhuma assinatura com esses cupons encontrada.");
    return;
  }

  // #2750: o CSV carrega customer_email (PII). Em CI (--no-pii) não gravamos o
  // arquivo — evita PII em disco no runner e em eventuais artifacts.
  if (noPii) {
    console.log("CSV pulado (--no-pii).");
    return;
  }

  const date = new Date().toISOString().slice(0, 10);
  const outDir = resolve(PROJECT_ROOT, "data");
  mkdirSync(outDir, { recursive: true });
  const outPath = resolve(outDir, `stripe-coupon-usage-${date}.csv`);
  writeFileSync(outPath, toCSV(allRows), "utf8");
  console.log(`CSV salvo em: ${outPath}`);
}

async function main(): Promise<void> {
  loadProjectEnv();

  const apiKey = process.env.STRIPE_API_KEY;
  if (!apiKey) {
    console.error(
      "Erro: STRIPE_API_KEY não definida.\n" +
        "Defina a chave restrita (read-only) em .env — ver .env.example.",
    );
    process.exit(1);
  }

  const writeKv = process.argv.includes("--write-kv");
  const noPii = process.argv.includes("--no-pii");

  // #2750: se vamos escrever no KV, validar credenciais do Cloudflare ANTES do
  // fetch caro na Stripe — fail-fast, sem gastar quota da Stripe num run mal
  // configurado.
  if (writeKv) assertKvCreds();

  await run({ apiKey, writeKv, noPii });
}

/**
 * Detecta se o módulo foi invocado diretamente (vs. importado por um teste).
 *
 * Comparação case-insensitive (#2719): no Windows, `process.argv[1]` pode vir
 * com casing diferente de `fileURLToPath(import.meta.url)` (ex.: letra do drive
 * `c:` vs `C:`). Uma comparação estrita case-sensitive daria `false` no Windows
 * e o script sairia silenciosamente sem rodar `main()`. Normalizamos ambos os
 * lados com `resolve()` + `toLowerCase()` antes de comparar.
 */
export function isMainModule(argv1: string | undefined, moduleUrl: string): boolean {
  if (argv1 == null) return false;
  const modulePath = fileURLToPath(moduleUrl);
  if (resolve(argv1).toLowerCase() === resolve(modulePath).toLowerCase()) return true;
  // #15026: invocado por caminho com symlink/junction — `import.meta.url` já
  // vem resolvido pelo Node, `argv1` não. Compara os caminhos reais.
  try {
    return realpathSync(argv1).toLowerCase() === realpathSync(modulePath).toLowerCase();
  } catch {
    return false;
  }
}

if (isMainModule(process.argv[1], import.meta.url) && refuseDryRun(process.argv.slice(2), "stripe-coupon-usage.ts", ["write-kv"])) process.exit(2); // #17730
if (isMainModule(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    console.error(errorForLog(err, process.argv.includes("--no-pii")));
    process.exit(1);
  });
}
