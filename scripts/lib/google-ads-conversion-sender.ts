/**
 * scripts/lib/google-ads-conversion-sender.ts (#8555)
 *
 * Montagem da config de auth da Google Ads API a partir do ambiente. Nasceu
 * junto do envio extraído do uploader da #7770; o uploader e as funções de
 * envio sem chamador foram removidos na #16520.
 *
 * Nada aqui lê o ambiente sozinho nem toca disco: `env` é injetado.
 */

import type { GoogleAdsAuthConfig } from "./google-ads-ingest.ts";

export const REQUIRED_SEND_ENV_VARS = [
  "GOOGLE_ADS_CLIENT_ID",
  "GOOGLE_ADS_CLIENT_SECRET",
  "GOOGLE_ADS_REFRESH_TOKEN",
  "GOOGLE_ADS_DEVELOPER_TOKEN",
  "GOOGLE_ADS_LOGIN_CUSTOMER_ID",
] as const;

type Env = Record<string, string | undefined>;

/** Monta a config de auth a partir do `env` injetado; devolve as variáveis
 *  ausentes quando incompleto. @pure */
export function authConfigFromEnv(
  env: Env,
  customerId: string,
): { auth: GoogleAdsAuthConfig } | { missing: string[] } {
  const missing = REQUIRED_SEND_ENV_VARS.filter((name) => !env[name]);
  if (missing.length > 0) return { missing };
  return {
    auth: {
      clientId: env.GOOGLE_ADS_CLIENT_ID!,
      clientSecret: env.GOOGLE_ADS_CLIENT_SECRET!,
      refreshToken: env.GOOGLE_ADS_REFRESH_TOKEN!,
      developerToken: env.GOOGLE_ADS_DEVELOPER_TOKEN!,
      loginCustomerId: env.GOOGLE_ADS_LOGIN_CUSTOMER_ID!,
      customerId,
      apiVersion: env.GOOGLE_ADS_API_VERSION,
    },
  };
}
