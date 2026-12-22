/**
 * linkedin-page-oauth.ts (#8055 — token da PÁGINA diar.ia.br no LinkedIn)
 *
 * OAuth one-shot (authorization code + redirect local) do app da PÁGINA
 * (77tlvy0623oq84, Community Management API). Mesmo desenho de
 * `scripts/linkedin-personal-oauth.ts`, que é o do perfil pessoal. Rodar na
 * máquina do editor, logado no LinkedIn como admin da página.
 *
 * Lê do ambiente (Doppler → `.env`):
 *   LINKEDIN_PAGE_CLIENT_SECRET   (aba Auth do app → Primary Client Secret)
 *   LINKEDIN_PAGE_CLIENT_ID       opcional; default 77tlvy0623oq84
 *
 * Grava, SEM nunca imprimir valor, no Doppler e no `.env` local:
 *   LINKEDIN_ACCESS_TOKEN       token w_organization_social (60 dias; refresh_token indefinido, ver abaixo)
 *   LINKEDIN_AUTHOR_URN         urn:li:organization:{id} (via organizationAcls)
 *   LINKEDIN_TOKEN_EXPIRES_AT   ISO — o `doppler-token-expiry-alarm` vigia todo *_EXPIRES_AT
 *
 * Redirect URL a cadastrar no app (aba Auth → "Authorized redirect URLs"):
 *   http://localhost:8767/linkedin/page-callback
 *
 * O Worker `linkedin-cron` não lê o Doppler: o script também sobe o token e o
 * URN com `wrangler secret put` e confere com `wrangler secret list` (#8816,
 * #16112). Refresh programático é INDEFINIDO pela doc (vale para parceiros MDP
 * aprovados; nada diz se este app conta): o script imprime se a troca trouxe
 * `refresh_token`, sem gravar nem mostrar o valor. `--skip-worker` pula o Worker.
 *
 * Uso:  npx tsx scripts/linkedin-page-oauth.ts [--org urn:li:organization:{id}]
 */

import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { defaultDopplerSet, persistSecrets } from "./lib/secret-persist.ts";
import { describeRefreshToken, makeWorkerSecretList, makeWorkerSecretPut, makeWranglerRun, persistWorkerSecrets, type WorkerSecretList, type WorkerSecretPut } from "./lib/linkedin-page-worker-secrets.ts";
import { waitForCode } from "./lib/oauth-local-redirect.ts";
import { buildAuthorizeUrl, computeExpiresAt, defaultLinkedInApiVersion, exchangeCodeForToken } from "./lib/linkedin-personal.ts";
import {
  LINKEDIN_PAGE_DEFAULT_CLIENT_ID,
  LINKEDIN_PAGE_ENV,
  LINKEDIN_PAGE_REDIRECT_PATH,
  LINKEDIN_PAGE_REDIRECT_PORT,
  LINKEDIN_PAGE_REDIRECT_URI,
  LINKEDIN_PAGE_SCOPES,
  fetchAdministeredOrgUrns,
  isOrganizationUrn,
  pickOrgUrn,
} from "./lib/linkedin-page-oauth.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONSENT_TIMEOUT_MS = 5 * 60 * 1000;

export type PageTokenSecrets = Record<string, string>;

/** Persistência dupla (#16112): Doppler+.env e Worker, independentes. 0 ok, 2 Doppler, 3 Worker, 4 os dois. */
export function persistEverywhere(a: {
  secrets: PageTokenSecrets;
  dopplerSet: Parameters<typeof persistSecrets>[0]["dopplerSet"];
  envPath: string;
  readEnv: (p: string) => string | null;
  writeEnv: (p: string, c: string) => void;
  workerPut: WorkerSecretPut;
  workerList: WorkerSecretList;
  skipWorker?: boolean;
  log?: (m: string) => void;
  err?: (m: string) => void;
}): number {
  const log = a.log ?? console.log;
  const err = a.err ?? console.error;
  const r = persistSecrets({ secrets: a.secrets, dopplerSet: a.dopplerSet, envPath: a.envPath, readEnv: a.readEnv, writeEnv: a.writeEnv });
  log("✔ .env local atualizado (token, URN e expiração).");
  let code = 0;
  if (r.dopplerFailed.length > 0) {
    err(
      `✖ Doppler NÃO recebeu: ${r.dopplerFailed.join(", ")} (cwd ${process.cwd()}).\n` +
        `  Doppler disse: ${r.dopplerErrors.join(" | ") || "sem stderr"}\n` +
        "  Corrija (`doppler login`/`doppler configure`) e rode este script de novo. Até lá o próximo `npm run sync-env` desta máquina aborta (#5155).",
    );
    code = 2;
  } else log(`✔ Doppler: ${r.doppler.join(", ")}.`);
  if (a.skipWorker) {
    log("⚠ --skip-worker: Worker linkedin-cron NÃO atualizado; a publicação da página segue com o token velho.");
    return code;
  }
  const w = persistWorkerSecrets({ secrets: a.secrets, put: a.workerPut, list: a.workerList });
  if (w.ok) log(`✔ Worker linkedin-cron: ${w.put.join(", ")} gravados e conferidos (wrangler secret list).`);
  else {
    const causas = [
      w.failed.length ? `falhou o put de ${w.failed.join(", ")}` : "",
      w.verifyError ? `conferência falhou: ${w.verifyError}` : "",
      w.missing.length ? `ausentes na lista do Worker: ${w.missing.join(", ")}` : "",
    ].filter(Boolean);
    err(
      `✖ Worker linkedin-cron NÃO está em dia: ${causas.join("; ")}.\n` +
        `  Wrangler disse: ${w.errors.join(" | ") || "sem stderr"}\n` +
        "  Corrija (`wrangler login`/CLOUDFLARE_API_TOKEN) e rode este script de novo, ou `cd workers/linkedin-cron && npx wrangler secret put LINKEDIN_ACCESS_TOKEN` e `LINKEDIN_AUTHOR_URN`.",
    );
    code = code === 0 ? 3 : 4;
  }
  return code;
}

async function main(): Promise<number> {
  loadProjectEnv(ROOT);
  const clientId = (process.env[LINKEDIN_PAGE_ENV.clientId] ?? "").trim() || LINKEDIN_PAGE_DEFAULT_CLIENT_ID;
  const clientSecret = (process.env[LINKEDIN_PAGE_ENV.clientSecret] ?? "").trim();
  if (!clientSecret) {
    console.error(
      `✖ Falta ${LINKEDIN_PAGE_ENV.clientSecret} no ambiente.\n` +
        "  Copie o Primary Client Secret da aba Auth do app da página, grave no Doppler e rode `npm run sync-env`.",
    );
    return 1;
  }
  // --org validado ANTES do consentimento: errar aqui não custa uma ida ao navegador.
  const argv = process.argv.slice(2);
  const orgArg = getArg(argv, "org");
  if (hasFlag(argv, "org") && !isOrganizationUrn(orgArg)) {
    console.error(`✖ --org precisa de um valor urn:li:organization:{id} (veio "${orgArg}").`);
    return 1;
  }
  const wrangler = makeWranglerRun(ROOT);
  const opts = { redirectUri: LINKEDIN_PAGE_REDIRECT_URI, scopes: LINKEDIN_PAGE_SCOPES };
  const state = randomBytes(16).toString("hex");
  const code = await waitForCode({
    authUrl: buildAuthorizeUrl(clientId, state, opts),
    state,
    port: LINKEDIN_PAGE_REDIRECT_PORT,
    path: LINKEDIN_PAGE_REDIRECT_PATH,
    prompt: "Abra esta URL no navegador logado como ADMIN da página diar.ia.br (deve abrir sozinha):",
    timeoutMs: CONSENT_TIMEOUT_MS,
  });
  const token = await exchangeCodeForToken(fetch, {
    code,
    clientId,
    clientSecret,
    redirectUri: LINKEDIN_PAGE_REDIRECT_URI,
    requiredScope: "w_organization_social",
  });

  const apiVersion = (process.env.LINKEDIN_API_VERSION ?? "").trim() || defaultLinkedInApiVersion(new Date());
  let administered: string[] | null = null;
  try {
    administered = await fetchAdministeredOrgUrns(fetch, token.accessToken, apiVersion);
  } catch (e) {
    console.error(`⚠ ${(e as Error).message}`);
  }
  const picked = pickOrgUrn(administered, orgArg || undefined);
  if (!picked.ok) {
    console.error(`✖ ${picked.reason}. Nada foi gravado.`);
    return 1;
  }
  const expiresAt = computeExpiresAt(new Date(), token.expiresInSec).toISOString();

  console.log(`✔ Token obtido (valor nunca impresso). Página: ${picked.urn}. Escopos: ${token.scope}. Expira em ${expiresAt}.`);
  console.log(describeRefreshToken(token));
  return persistEverywhere({
    secrets: {
      [LINKEDIN_PAGE_ENV.accessToken]: token.accessToken,
      [LINKEDIN_PAGE_ENV.authorUrn]: picked.urn,
      [LINKEDIN_PAGE_ENV.expiresAt]: expiresAt,
    },
    dopplerSet: defaultDopplerSet,
    envPath: resolve(ROOT, ".env"),
    readEnv: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    writeEnv: (p, c) => writeFileAtomic(p, c),
    workerPut: makeWorkerSecretPut(wrangler),
    workerList: makeWorkerSecretList(wrangler),
    skipWorker: hasFlag(argv, "skip-worker"),
  });
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error(`✖ ${(e as Error).message}`) });
}
