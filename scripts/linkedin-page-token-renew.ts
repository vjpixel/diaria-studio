#!/usr/bin/env node
/**
 * linkedin-page-token-renew.ts (#16245) — renova sozinho o token da PÁGINA do
 * LinkedIn com o `refresh_token` e grava no Doppler, no `.env` e no Worker
 * `diaria-linkedin-cron`. Regras e contrato da API:
 * `scripts/lib/linkedin-page-token-renewal.ts`. Roda no `300` pela task
 * `Diaria-LinkedIn-Page-Token`.
 *
 * Lê o vault do Doppler e o `.env`. Só age quando faltam ≤21 dias para o access
 * token vencer, quando a gravação anterior ficou incompleta ou quando Doppler e
 * `.env` divergem.
 *
 * Exit: 0 renovado, consertado, nada a fazer ou sem refresh_token configurado;
 * 1 precisa de atenção (a unit fica `failed` e o alarme de units avisa).
 *
 * Uso: npx tsx scripts/linkedin-page-token-renew.ts [--dry-run]
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import { applyCliAction, type CliSpec, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { defaultDopplerSet, DOPPLER_SCOPE_ARGS } from "./lib/secret-persist.ts";
import { upsertEnvVar } from "./lib/google-ads-credentials.ts";
import { defaultDopplerRunner } from "./sync-env.ts";
import { makeWorkerSecretList, makeWorkerSecretPut, makeWranglerRun, persistWorkerSecrets } from "./lib/linkedin-page-worker-secrets.ts";
import { RENEWAL_PENDING_REL, renewPageToken, type PendingRenewal, type RenewDeps } from "./lib/linkedin-page-token-renewal.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[linkedin-page-token-renew]";

export const CLI_SPEC: CliSpec = {
  script: "scripts/linkedin-page-token-renew.ts",
  booleans: ["dry-run"],
  usage:
    "uso: npx tsx scripts/linkedin-page-token-renew.ts [--dry-run] [--help | -h]\n" +
    "Sem --dry-run renova o token (se perto de vencer) e grava no Doppler, no .env e no Worker.",
};

/** Marcador em `data/`. Ilegível conta como pendente. Sem `data/` (link ausente) não lê nem escreve. */
export function makePendingStore(path: string): RenewDeps["pending"] {
  const requireData = () => {
    const data = dirname(dirname(path));
    if (!existsSync(data)) throw new Error(`${data} não existe (link data/ ausente?)`);
  };
  return {
    read: () => {
      requireData();
      if (!existsSync(path)) return null;
      try {
        const p = JSON.parse(readFileSync(path, "utf8")) as PendingRenewal;
        if (Number.isFinite(Date.parse(p.tokenExpiresAt))) return p;
      } catch {
        /* cai no marcador genérico */
      }
      return { since: "desconhecido", tokenExpiresAt: new Date(0).toISOString(), failed: ["marcador ilegível"] };
    },
    write: (p) => {
      requireData();
      mkdirSync(dirname(path), { recursive: true });
      writeFileAtomic(path, JSON.stringify(p, null, 2) + "\n");
    },
    clear: () => rmSync(path, { force: true }),
  };
}

function readVault(): Record<string, string> {
  try {
    const parsed = parse(defaultDopplerRunner(["secrets", "download", "--no-file", "--format", "env", ...DOPPLER_SCOPE_ARGS]));
    if (Object.keys(parsed).length === 0) throw new Error();
    return parsed;
  } catch {
    // Sem propagar stdout/stderr: podem conter secrets.
    throw new Error("não foi possível ler o Doppler diaria-studio/dev; nada foi alterado (confira CLI e `doppler login`)");
  }
}

async function main(): Promise<number> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) return cliExit;
  loadProjectEnv(ROOT);
  const envPath = resolve(ROOT, ".env");
  const readEnv = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
  const wrangler = makeWranglerRun(ROOT);
  const r = await renewPageToken({
    vault: readVault(),
    local: parse(readEnv(envPath) ?? ""),
    now: new Date(),
    fetchFn: fetch,
    dryRun: hasFlag(process.argv, "dry-run"),
    pending: makePendingStore(resolve(ROOT, RENEWAL_PENDING_REL)),
    dopplerSet: defaultDopplerSet,
    writeEnv: (secrets) => {
      let content = readEnv(envPath) ?? "";
      for (const [name, value] of Object.entries(secrets)) content = upsertEnvVar(content, name, value);
      writeFileAtomic(envPath, content.endsWith("\n") ? content : content + "\n", { mode: 0o600 });
    },
    persistWorker: (secrets) => {
      const w = persistWorkerSecrets({ secrets, put: makeWorkerSecretPut(wrangler), list: makeWorkerSecretList(wrangler) });
      const failed = [...w.failed, ...w.missing].map((n) => `Worker ${n}`);
      if (w.verifyError) failed.push("conferência do Worker");
      return { failed, errors: [...w.errors, ...(w.verifyError ? [w.verifyError] : [])] };
    },
  });
  (r.exitCode === 0 ? console.log : console.error)(`${LOG_PREFIX} ${r.outcome}: ${r.message}`);
  return r.exitCode;
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error(`${LOG_PREFIX} erro: ${(e as Error).message}`) });
}
