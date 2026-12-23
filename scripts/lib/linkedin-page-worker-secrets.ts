/**
 * linkedin-page-worker-secrets.ts (#16112) — sobe o token da PÁGINA do LinkedIn
 * também para o Worker `linkedin-cron`, que não lê o Doppler (#8816).
 *
 * Antes a renovação tinha 2 passos manuais (OAuth grava Doppler/.env; depois
 * `wrangler secret put` à mão). Aqui os dois viram um só: `persistPageToken`
 * grava Doppler + `.env` e Worker, cada destino independente do outro, e
 * confere no fim que o Worker tem os dois secrets (`wrangler secret list`).
 *
 * Refresh programático: a troca deste app devolveu `refresh_token` (365 dias,
 * observado em 22/12/2026); a renovação automática é
 * `linkedin-page-token-renew.ts` (#16245). A doc do LinkedIn ("Refresh Tokens with
 * OAuth 2.0", learn.microsoft.com/linkedin/shared/authentication/programmatic-refresh-tokens)
 * reserva o refresh a "approved Marketing Developer Platform (MDP) partners" e
 * diz que, se o app for autorizado, a troca do código devolve `refresh_token` e
 * `refresh_token_expires_in`. O `linkedin-page-oauth.ts` reporta, a cada
 * renovação, se o campo veio (`describeRefreshToken`) e registra isso em `data/`
 * (`linkedin-page-renewal-record.ts`, #16242), sem o valor. O valor vai só para o
 * Doppler e o `.env` (#16245), nunca para o Worker nem para a saída.
 *
 * Tudo injetável (spawn); o valor do secret vai pelo stdin, nunca na linha de comando.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { resolveWranglerBin } from "./resolve-wrangler-bin.ts";

export const LINKEDIN_WORKER_NAME = "diaria-linkedin-cron";
/** Variáveis do Doppler/.env que o Worker recebe, com o nome do secret no Worker (o mesmo). */
export const WORKER_SECRET_NAMES = ["LINKEDIN_ACCESS_TOKEN", "LINKEDIN_AUTHOR_URN"] as const;

export type WranglerRun = (args: string[], opts: { input?: string }) => { status: number | null; stdout: string; stderr: string; error?: Error };
export type WorkerSecretPut = (name: string, value: string) => { ok: boolean; error?: string };
export type WorkerSecretList = () => { ok: true; names: string[] } | { ok: false; error: string };

/** Comando exato que o alarme de vencimento mostra ao editor (#16112). */
export const RENEW_COMMAND = "npx tsx scripts/linkedin-page-oauth.ts";

export function makeWranglerRun(rootDir: string): WranglerRun {
  return (args, opts) => {
    const r = spawnSync(process.execPath, [resolveWranglerBin(import.meta.url), ...args], {
      cwd: resolve(rootDir, "workers", "linkedin-cron"),
      input: opts.input,
      encoding: "utf8",
      timeout: 120_000,
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
  };
}

function failure(r: ReturnType<WranglerRun>): string {
  return (r.error?.message ?? (r.stderr || "").trim()) || `exit ${r.status}`;
}

export function makeWorkerSecretPut(run: WranglerRun): WorkerSecretPut {
  return (name, value) => {
    const r = run(["secret", "put", name, "--name", LINKEDIN_WORKER_NAME], { input: value + "\n" });
    return r.error || r.status !== 0 ? { ok: false, error: failure(r) } : { ok: true };
  };
}

export function makeWorkerSecretList(run: WranglerRun): WorkerSecretList {
  return () => {
    const r = run(["secret", "list", "--name", LINKEDIN_WORKER_NAME, "--format", "json"], {});
    if (r.error || r.status !== 0) return { ok: false, error: failure(r) };
    try {
      // O wrangler pode imprimir banner antes do JSON: pega a partir do primeiro "[".
      const start = r.stdout.indexOf("[");
      const parsed = JSON.parse(r.stdout.slice(start < 0 ? 0 : start)) as Array<{ name?: string }>;
      return { ok: true, names: parsed.map((s) => String(s.name)) };
    } catch {
      return { ok: false, error: "saída do `wrangler secret list` não é JSON" };
    }
  };
}

export type WorkerPersistResult = { put: string[]; failed: string[]; errors: string[]; verifyError?: string; missing: string[] };

/**
 * Sobe os secrets ao Worker e confere que ambos aparecem na lista. Um `put`
 * que falha não impede o outro. `ok` só com tudo subido E conferido.
 */
export function persistWorkerSecrets(args: {
  secrets: Record<string, string>;
  put: WorkerSecretPut;
  list: WorkerSecretList;
}): WorkerPersistResult & { ok: boolean } {
  const res: WorkerPersistResult = { put: [], failed: [], errors: [], missing: [] };
  for (const name of WORKER_SECRET_NAMES) {
    const value = args.secrets[name];
    if (!value) {
      res.failed.push(name);
      res.errors.push(`${name} ausente`);
      continue;
    }
    const r = args.put(name, value);
    if (r.ok) res.put.push(name);
    else {
      res.failed.push(name);
      if (r.error && !res.errors.includes(r.error)) res.errors.push(r.error);
    }
  }
  const listed = args.list();
  if (listed.ok) res.missing = WORKER_SECRET_NAMES.filter((n) => !listed.names.includes(n));
  else res.verifyError = listed.error;
  return { ...res, ok: res.failed.length === 0 && !res.verifyError && res.missing.length === 0 };
}

/** Linha para o editor: o refresh veio na troca do código? Nunca contém o valor (#16112). */
export function describeRefreshToken(t: { hasRefreshToken?: boolean; refreshTokenExpiresInSec?: number }): string {
  if (!t.hasRefreshToken) {
    return "ℹ A troca do código NÃO trouxe refresh_token: segue a renovação manual a cada 60 dias.";
  }
  const dias = t.refreshTokenExpiresInSec === undefined ? null : Math.floor(t.refreshTokenExpiresInSec / 86400);
  return (
    `ℹ A troca do código TROUXE refresh_token (valor nunca impresso; validade ${dias === null ? "não informada" : `${dias} dia(s)`}). ` +
    "A renovação automática usa ele: scripts/linkedin-page-token-renew.ts (#16245)."
  );
}
