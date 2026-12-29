/**
 * scripts/google-ads-ingest-spend.ts (#5237)
 *
 * CLI fino em cima de `scripts/lib/google-ads-ingest.ts` (núcleo puro/
 * testável). Busca custo por dia via GAQL na Google Ads API, agrega por mês
 * e atualiza `data/aquisicao/spend.csv` (#5236) com as linhas do canal
 * "Google Ads" — mantendo LinkedIn/Beehiiv Boosts e qualquer mês fora do
 * range consultado intocados.
 *
 * ## Fail-soft (item 5 do checklist #5237) — MCP/API indisponível NUNCA
 * quebra o relatório
 *
 * Na origem (#5237) o developer token estava no nível "Conta de teste"
 * (Basic Access em fila, #5262) e toda chamada de produção falhava com
 * `DEVELOPER_TOKEN_NOT_APPROVED`; o Basic Access foi aprovado em
 * 19/08/2026, então esse estado virou exceção a investigar. Sem
 * qualquer variável de ambiente `GOOGLE_ADS_*` presente, ou com a chamada
 * falhando por qualquer motivo (rede, auth, quota), este script imprime um
 * aviso e deixa `data/aquisicao/spend.csv` como estava — o fallback é o
 * CSV importado manualmente (`seed-spend-csv.ts` / edição direta), que
 * `cac-report.ts` já lê e nunca deixa de rodar por causa disto.
 *
 * **Fail-soft nos DADOS, fail-loud no exit code (#9071, espelha o #9012 do
 * Meta):** toda falha real sai com `SPEND_INGEST_FAILURE_EXIT_CODE`
 * (não-zero) pra a unit systemd aparecer `failed`; só "API respondeu, sem
 * gasto no período" (`empty`) sai 0. Cada chamada de rede (token OAuth,
 * `googleAds:search`) passa por `withFetchRetry` (erro de rede/5xx).
 *
 * ## Uso
 *
 *   npx tsx scripts/google-ads-ingest-spend.ts
 *   npx tsx scripts/google-ads-ingest-spend.ts --spend data/aquisicao/spend.csv
 *
 * Requer no ambiente (via `doppler run --` ou `.env`):
 * GOOGLE_ADS_DEVELOPER_TOKEN, GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET,
 * GOOGLE_ADS_REFRESH_TOKEN, GOOGLE_ADS_LOGIN_CUSTOMER_ID, GOOGLE_ADS_CUSTOMER_ID
 * — ver docs/google-ads-api-setup.md. **NÃO** requer `GOOGLE_PROJECT_ID`, que
 * é do servidor MCP e não deste caminho REST (ver `REQUIRED_ENV_VARS`).
 * **NUNCA aborta se algum faltar** — degrada pro fallback acima, com o(s)
 * nome(s) da(s) variável(is) ausente(s) no aviso.
 */

import { existsSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, getStringArg, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { readSpendCsv, formatSpendCsv, type SpendRow } from "./lib/aquisicao-spend.ts";
import { GOOGLE_ADS_UTM_CANAL } from "./lib/shared/channel-key-specs.ts";
import {
  runGoogleAdsIngest,
  type FetchLike,
  type GoogleAdsAuthConfig,
  type GoogleAdsFailureClass,
} from "./lib/google-ads-ingest.ts";
import { SPEND_INGEST_FAILURE_EXIT_CODE, spendIngestRetryOptions } from "./lib/spend-ingest.ts";
import { withFetchRetry } from "./lib/fetch-retry.ts";
refuseDryRunEntrypoint(import.meta.url, "google-ads-ingest-spend.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_SPEND_CSV_PATH = resolve(ROOT, "data", "aquisicao", "spend.csv");

/**
 * Canal escrito em `spend.csv` (#8210 Bug 1) — precisa bater EXATO com a
 * entrada correspondente em `CHANNEL_KEY_SPECS`
 * (`scripts/lib/shared/channel-key-specs.ts`), senão a linha cai no caminho
 * "canal desconhecido" (aviso em stderr + n=0 no relatório) mesmo com gasto
 * real acontecendo. Antes desta constante, `runGoogleAdsIngest` usava o
 * default `"Google Ads"` (`opts.canal ?? "Google Ads"` em
 * `scripts/lib/google-ads-ingest.ts`) — nome DIFERENTE do braço `"Google Ads
 * (teste 2608)"` que a reconciliação manual grava pro mesmo gasto real
 * (`CHANNEL_KEY_SPECS`, #5862 §8.2). Resultado: 2 linhas por mês pro MESMO
 * gasto (`Google Ads` da ingestão automática + `Google Ads (teste 2608)` da
 * reconciliação manual), somadas silenciosamente no tile "Orçamento" do
 * Studio `/ads` — gasto contado 2× (achado ao vivo #8210, 17/09/2026:
 * R$ 1.807,34 exibido contra R$ 1.306,44 real). Mesmo padrão que o
 * `MICROSOFT_ADS_CANAL` seguia antes do encerramento do canal (#10755).
 * Desde o #5862 é o nome PERMANENTE `"Google Ads (UTM)"` (era `"Google Ads
 * (teste 2608)"`, temporário do teste) — `test/google-ads-ingest-spend.test.ts`
 * trava que ele sempre bate com uma entrada real de `CHANNEL_KEY_SPECS`. As
 * linhas antigas de `spend.csv` são lidas com o nome novo por `parseSpendCsv`
 * e regravadas com ele na próxima ingestão.
 */
export const GOOGLE_ADS_CANAL = GOOGLE_ADS_UTM_CANAL;

/**
 * `GOOGLE_PROJECT_ID` NÃO entra aqui de propósito (corrigido em 17/08/2026).
 * Ele é exigido pelo servidor MCP oficial (`.mcp.json`, caminho ADC), não
 * por esta chamada REST — que autentica com CLIENT_ID/SECRET/REFRESH_TOKEN.
 * Exigi-lo fazia o script cair no fallback com o motivo ENGANOSO
 * "variável de ambiente ausente: GOOGLE_PROJECT_ID" antes de tentar a
 * chamada, escondendo o estado real da API (a var está pendente de sync no
 * Doppler — ver docs/google-ads-api-setup.md).
 */
const REQUIRED_ENV_VARS = [
  "GOOGLE_ADS_DEVELOPER_TOKEN",
  "GOOGLE_ADS_CLIENT_ID",
  "GOOGLE_ADS_CLIENT_SECRET",
  "GOOGLE_ADS_REFRESH_TOKEN",
  "GOOGLE_ADS_LOGIN_CUSTOMER_ID",
  "GOOGLE_ADS_CUSTOMER_ID",
] as const;

/** Monta a config de auth a partir do ambiente, ou devolve os nomes das
 *  variáveis ausentes — nunca lança. Sobre `GOOGLE_PROJECT_ID` NÃO estar
 *  entre elas, ver o comentário de `REQUIRED_ENV_VARS` acima. */
function authConfigFromEnv(): { auth: GoogleAdsAuthConfig } | { missing: string[] } {
  const missing = REQUIRED_ENV_VARS.filter((name) => !process.env[name]);
  if (missing.length > 0) return { missing };

  return {
    auth: {
      clientId: process.env.GOOGLE_ADS_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_ADS_CLIENT_SECRET!,
      refreshToken: process.env.GOOGLE_ADS_REFRESH_TOKEN!,
      developerToken: process.env.GOOGLE_ADS_DEVELOPER_TOKEN!,
      loginCustomerId: process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID!,
      customerId: process.env.GOOGLE_ADS_CUSTOMER_ID!,
      apiVersion: process.env.GOOGLE_ADS_API_VERSION,
    },
  };
}

function fallback(reason: string): void {
  console.warn(`[google-ads-ingest-spend] fallback pro CSV manual — ${reason}`);
  console.warn("  spend.csv não foi alterado. Editar manualmente ou rodar seed-spend-csv.ts se necessário.");
}

/**
 * Reporta a falha de acordo com a classe, para que o caso ESPERADO e o BUG
 * não saiam com a mesma cara (exigência explícita do #5237).
 *
 * O banner distingue a CLASSE (`defect` sai com DEFEITO + instrução de
 * ação); o exit code distingue só falha × não-falha — ver
 * `exitCodeForFailureClass`. (Até o #9071 o exit era 0 em todas as classes,
 * porque a task encadeava `google && microsoft` e sair não-zero calaria o
 * outro canal; hoje cada canal é task independente de step único.)
 */
function reportFallback(reason: string, failureClass: GoogleAdsFailureClass): void {
  if (failureClass === "defect") {
    console.error("[google-ads-ingest-spend] ✖ DEFEITO na ingestão — NÃO é indisponibilidade externa.");
    console.error(`  ${reason}`);
    console.error("  A requisição está malformada ou a versão da API morreu; esperar não resolve.");
    console.error("  Corrigir em scripts/lib/google-ads-ingest.ts (query GAQL / apiVersion).");
    return;
  }
  if (failureClass === "empty") {
    console.log("[google-ads-ingest-spend] ✔ API respondeu, sem gasto no período consultado.");
    console.log("  Não é falha: spend.csv fica como está porque não há gasto a registrar.");
    return;
  }
  if (failureClass === "auth-pending") {
    console.warn("[google-ads-ingest-spend] acesso ainda não liberado (Basic Access na fila, #5262).");
  }
  fallback(reason);
}

/**
 * Exit code por classe de fallback (#9071): `empty` (API respondeu, sem
 * gasto) é o único caso não-falha → 0. `defect`, `transient` (rede/5xx
 * mesmo depois do retry) e `auth-pending` (Basic Access aprovado em
 * 19/08/2026 — voltar a esse estado é exceção a investigar, não rotina) →
 * `SPEND_INGEST_FAILURE_EXIT_CODE`.
 *
 * @pure
 */
export function exitCodeForFailureClass(failureClass: GoogleAdsFailureClass): number {
  return failureClass === "empty" ? 0 : SPEND_INGEST_FAILURE_EXIT_CODE;
}

export interface GoogleAdsIngestCliOptions {
  /** Injetável só pra teste (default `fetch` global). */
  fetchImpl?: FetchLike;
  /** Injetável só pra teste — nunca espera de verdade fora de produção. */
  sleep?: (ms: number) => Promise<void>;
}

export async function main(
  argv: string[] = process.argv.slice(2),
  opts: GoogleAdsIngestCliOptions = {},
): Promise<number> {
  const spendPath = getStringArg(argv, "spend") ?? DEFAULT_SPEND_CSV_PATH;

  const configResult = authConfigFromEnv();
  if ("missing" in configResult) {
    fallback(`variável(is) de ambiente ausente(s): ${configResult.missing.join(", ")}`);
    return SPEND_INGEST_FAILURE_EXIT_CODE;
  }

  const existingRows: SpendRow[] = existsSync(spendPath) ? readSpendCsv(spendPath).rows : [];
  const retryingFetch = withFetchRetry(opts.fetchImpl ?? fetch, spendIngestRetryOptions(opts.sleep));

  const result = await runGoogleAdsIngest(retryingFetch, {
    auth: configResult.auth,
    existingRows,
    canal: GOOGLE_ADS_CANAL,
  });

  if (result.kind === "fallback") {
    reportFallback(result.reason, result.failureClass);
    return exitCodeForFailureClass(result.failureClass);
  }

  writeFileSync(spendPath, formatSpendCsv(result.rows), "utf8");
  console.log(
    `[google-ads-ingest-spend] ✔ ${spendPath} atualizado (${result.fetchedRows} linha(s) GAQL agregadas).`,
  );
  // Perda PARCIAL (#5598) já saiu como console.warn de dentro de
  // runGoogleAdsIngest — este eco só garante que o CAMINHO DA CSV também
  // carregue o sinal, pra não ler como "✔ atualizado" limpo em quem só olha
  // o log do CLI (o warn da lib pode ficar longe da linha de sucesso em
  // scrollback/CI).
  if (result.discardedCount > 0) {
    console.warn(
      `[google-ads-ingest-spend] ⚠ ${result.discardedCount} linha(s) descartada(s) por malformação — ${spendPath} pode estar SUBESTIMADO. Ver aviso acima.`,
    );
  }
  return 0;
}

if (isMainModule(import.meta.url)) {
  runCli(main, {
    onError: (e) => {
      // Último caminho que escaparia como stack cru — nunca deveria chegar
      // aqui (as duas etapas de rede já são fail-soft), mas mantém
      // spend.csv intocado mesmo diante de um bug aqui; exit não-zero
      // (#9071) pra a unit não reportar sucesso.
      // `defect`, não `fallback()` puro: por definição, uma exceção que
      // escapou dos dois caminhos fail-soft É um bug nosso, não estado
      // externo esperado — achado do review do PR #5591.
      reportFallback(`erro inesperado: ${e instanceof Error ? e.message : e}`, "defect");
    },
    errorCode: SPEND_INGEST_FAILURE_EXIT_CODE,
  });
}
