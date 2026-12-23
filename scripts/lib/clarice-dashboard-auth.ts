/**
 * scripts/lib/clarice-dashboard-auth.ts (#16360)
 *
 * Credencial que os consumidores de `/api/campaigns` e `/api/postmaster-spam`
 * (Worker `brevo-dashboard`) mandam: `Authorization: Bearer`, com o MESMO valor
 * do secret `AUTH_TOKEN` do Worker (#5217).
 *
 * Nunca lança e nunca deixa de fazer a requisição: sem a credencial no
 * ambiente, o `init` volta como veio e o aviso (com o NOME da variável) sai em
 * stderr, uma vez por processo. O token só vai para a origem do dashboard de
 * produção: um `--dashboard-url` apontando para outro host não o recebe.
 */
export const DASHBOARD_TOKEN_ENV = "CLARICE_DASHBOARD_AUTH_TOKEN";
export const DASHBOARD_TRUSTED_ORIGIN = "https://clarice-dashboard.diaria.workers.dev";

const warned = new Set<string>();

/** Só para teste: o aviso é emitido uma vez por processo. */
export function resetDashboardAuthWarnings(): void {
  warned.clear();
}

function warnOnce(message: string, warn: (message: string) => void): void {
  if (warned.has(message)) return;
  warned.add(message);
  warn(message);
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function dashboardRequestInit(
  dashboardUrl: string,
  init: RequestInit = {},
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (m) => console.error(m),
): RequestInit {
  const token = env[DASHBOARD_TOKEN_ENV]?.trim();
  if (!token) {
    warnOnce(`⚠️  ${DASHBOARD_TOKEN_ENV} ausente no ambiente: consultando o dashboard sem credencial (#16360).`, warn);
    return init;
  }
  // Valor com caractere fora do ASCII visível faria o `fetch` lançar.
  if (!/^[\x21-\x7e]+$/.test(token)) {
    warnOnce(`⚠️  ${DASHBOARD_TOKEN_ENV} com caractere inválido: consultando o dashboard sem credencial (#16360).`, warn);
    return init;
  }
  if (originOf(dashboardUrl) !== DASHBOARD_TRUSTED_ORIGIN) {
    warnOnce(`⚠️  ${DASHBOARD_TOKEN_ENV} não é enviada para origem diferente de ${DASHBOARD_TRUSTED_ORIGIN} (#16360).`, warn);
    return init;
  }
  return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } };
}
