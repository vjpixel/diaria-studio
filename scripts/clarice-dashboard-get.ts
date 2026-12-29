#!/usr/bin/env node
/**
 * scripts/clarice-dashboard-get.ts (#16360)
 *
 * GET somente leitura no dashboard Clarice, para a consulta manual que o
 * CLAUDE.md pede (#1172). As rotas exigem credencial; este script a lê do
 * `.env`, para o token nunca ir para a linha de comando.
 *
 * Uso:
 *   npx tsx scripts/clarice-dashboard-get.ts                    # /api/campaigns?limit=5
 *   npx tsx scripts/clarice-dashboard-get.ts --limit 20 --include-scheduled
 *   npx tsx scripts/clarice-dashboard-get.ts --postmaster       # /api/postmaster-spam
 *
 * O corpo (JSON) sai em stdout; aviso de dado em cache sai em stderr. Status
 * não-2xx sai 1.
 */
import { dashboardRequestInit, DASHBOARD_TOKEN_ENV, DASHBOARD_TRUSTED_ORIGIN } from "./lib/clarice-dashboard-auth.ts";
import { getIntArg, hasFlag, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
refuseDryRunEntrypoint(import.meta.url, "clarice-dashboard-get.ts"); // #17821

export async function main(argv: string[] = process.argv.slice(2), fetchImpl: typeof fetch = fetch): Promise<number> {
  const limit = getIntArg(argv, "limit", { min: 1 }) ?? 5;
  const scheduled = hasFlag(argv, "include-scheduled") ? "&includeScheduled=1" : "";
  const path = hasFlag(argv, "postmaster") ? "/api/postmaster-spam" : `/api/campaigns?limit=${limit}${scheduled}`;
  const res = await fetchImpl(`${DASHBOARD_TRUSTED_ORIGIN}${path}`, dashboardRequestInit(DASHBOARD_TRUSTED_ORIGIN));
  const body = await res.text();
  if (!res.ok) {
    const hint = res.status === 401 ? ` — confira ${DASHBOARD_TOKEN_ENV} no .env` : "";
    console.error(`GET ${path} falhou (${res.status})${hint}`);
    return 1;
  }
  const stale = res.headers.get("X-Dashboard-Stale");
  if (stale) console.error(`⚠️  dashboard serviu dado em cache (${stale})`);
  if (res.headers.get("X-Dashboard-Scheduled-Fetch") === "failed") {
    console.error("⚠️  agendadas não foram lidas: a lista traz só as enviadas");
  }
  console.log(body);
  return 0;
}

if (isMainModule(import.meta.url)) {
  loadProjectEnv();
  runCli(main);
}
