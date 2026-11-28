/**
 * Créditos/limite de envio do plano Brevo a partir da resposta de
 * `GET /v3/account` (#2910). Movido de `workers/brevo-dashboard/src/brevo-api.ts`
 * (#13994), que reexporta `extractPlanCredits`: o Worker (denominador da seção
 * "Volume enviado no ciclo") e o pipeline (`clarice-plan-wave.ts`,
 * `clarice-schedule-ramp.ts`, `weekly-send-plan-audience.ts`, que até aqui
 * mantinha uma cópia à mão) leem o plano do mesmo jeito sem que `scripts/`
 * importe código de Worker. Sem I/O e Workers-safe. Entra no bundle do Worker:
 * listado no `paths:` de `.github/workflows/deploy-brevo-dashboard.yml`.
 */

export interface BrevoAccountPlan {
  type?: string;
  credits?: number;
  creditsType?: string;
}

export interface BrevoAccountResponse {
  plan?: BrevoAccountPlan[];
}

/**
 * #2910: extrai o limite/crédito de envio do plano Brevo corrente da
 * resposta de `GET /v3/account`. Prioriza a entrada `creditsType ===
 * "sendLimit"` (planos de assinatura mensal, como o da Clarice — a API
 * Brevo documenta esse campo em `GetAccount`); cai pro primeiro item com
 * `credits` numérico se não achar (planos pay-as-you-go só têm `credits`
 * genérico). `null` quando o array vem vazio/ausente (shape inesperado) — o
 * caller trata como "indisponível", NUNCA cai pra um total hardcoded
 * (era o bug do #2910: 40.000 fixo da migração de junho). Pura — exportada
 * pra teste unitário sem precisar mockar `fetch`.
 */
export function extractPlanCredits(account: BrevoAccountResponse | null | undefined): number | null {
  const plans = account?.plan;
  if (!Array.isArray(plans) || plans.length === 0) return null;
  const sendLimit = plans.find((p) => p.creditsType === "sendLimit" && typeof p.credits === "number");
  if (sendLimit) return sendLimit.credits as number;
  const first = plans.find((p) => typeof p.credits === "number");
  return typeof first?.credits === "number" ? first.credits : null;
}
