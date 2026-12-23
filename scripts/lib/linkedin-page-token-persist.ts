/**
 * linkedin-page-token-persist.ts (#16245) — grava os segredos do token da PÁGINA
 * do LinkedIn no Doppler e no `.env`. Usado pelo OAuth manual
 * (`linkedin-page-oauth.ts`) e pela renovação (`linkedin-page-token-renew.ts`).
 *
 * No Doppler a gravação tem ordem: a validade e o refresh_token só entram depois
 * do access token, e a validade do refresh_token só depois dele. No `.env`, o
 * arquivo é relido: chave duplicada (o upsert troca a 1ª, o dotenv lê a última)
 * conta como falha.
 */
import { parse } from "dotenv";
import { upsertEnvVar } from "./google-ads-credentials.ts";
import { LINKEDIN_PAGE_ENV as K } from "./linkedin-page-oauth.ts";
import type { DopplerSet } from "./secret-persist.ts";

const ORDER: string[] = [K.accessToken, K.authorUrn, K.expiresAt, K.refreshToken, K.refreshExpiresAt];
/** Chave → a que o Doppler precisa ter aceitado antes dela. */
const REQUIRES: Record<string, string> = {
  [K.expiresAt]: K.accessToken,
  [K.refreshToken]: K.accessToken,
  [K.refreshExpiresAt]: K.refreshToken,
};

export type PagePersistResult = { doppler: string[]; dopplerFailed: string[]; dopplerErrors: string[]; envError?: string };

export function persistPageSecrets(args: {
  secrets: Record<string, string>;
  dopplerSet: DopplerSet;
  envPath: string;
  readEnv: (p: string) => string | null;
  writeEnv: (p: string, content: string) => void;
}): PagePersistResult {
  const res: PagePersistResult = { doppler: [], dopplerFailed: [], dopplerErrors: [] };
  const entries = Object.entries(args.secrets).sort(([a], [b]) => ORDER.indexOf(a) - ORDER.indexOf(b));
  for (const [name, value] of entries) {
    let r: { ok: boolean; error?: string } = { ok: false };
    if (!res.dopplerFailed.includes(REQUIRES[name])) {
      try {
        r = args.dopplerSet(name, value);
      } catch (e) {
        r = { ok: false, error: (e as Error).message };
      }
    }
    if (r.ok) res.doppler.push(name);
    else {
      res.dopplerFailed.push(name);
      if (r.error && !res.dopplerErrors.includes(r.error)) res.dopplerErrors.push(r.error);
    }
  }
  try {
    let content = args.readEnv(args.envPath) ?? "";
    for (const [name, value] of entries) content = upsertEnvVar(content, name, value);
    args.writeEnv(args.envPath, content.endsWith("\n") ? content : content + "\n");
    const read = parse(args.readEnv(args.envPath) ?? "");
    const stale = entries.filter(([name, value]) => read[name] !== value).map(([name]) => name);
    if (stale.length) res.envError = `o .env relido não bate em ${stale.join(", ")} (chave duplicada?)`;
  } catch (e) {
    res.envError = (e as Error).message;
  }
  return res;
}
