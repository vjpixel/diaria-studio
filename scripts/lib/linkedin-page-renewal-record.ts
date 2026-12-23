/**
 * linkedin-page-renewal-record.ts (#16242) — o que cada renovação do token da
 * PÁGINA do LinkedIn disse sobre o `refresh_token`, para não se perder com o
 * fechamento do terminal. Uma linha JSON por renovação, em `data/`.
 *
 * **Nunca guarda valor de token**: o registro é montado campo a campo (datas e
 * um booleano), e a nota do alarme sai só de campos validados, nunca do texto
 * cru do arquivo.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export const RENEWAL_RECORD_REL = "data/linkedin-page-token-renewals.jsonl";

export type RenewalRecord = {
  renewedAt: string;
  tokenExpiresAt: string;
  hasRefreshToken: boolean;
  refreshTokenExpiresAt?: string;
};

export function buildRenewalRecord(
  now: Date,
  token: { hasRefreshToken?: boolean; refreshTokenExpiresInSec?: number },
  tokenExpiresAt: string,
): RenewalRecord {
  const sec = token.refreshTokenExpiresInSec;
  const until = sec === undefined ? null : new Date(now.getTime() + sec * 1000);
  return {
    renewedAt: now.toISOString(),
    tokenExpiresAt,
    hasRefreshToken: token.hasRefreshToken === true,
    ...(token.hasRefreshToken && until && Number.isFinite(until.getTime()) ? { refreshTokenExpiresAt: until.toISOString() } : {}),
  };
}

/** Não cria o diretório: sem o link `data/`, um `mkdir` criaria um `data/` local no lugar dele. */
export function appendRenewalRecord(path: string, record: RenewalRecord): void {
  if (!existsSync(dirname(path))) throw new Error(`diretório ${dirname(path)} não existe (link data/ ausente?)`);
  appendFileSync(path, JSON.stringify(record) + "\n", "utf8");
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
const isIso = (v: unknown): v is string => typeof v === "string" && ISO_RE.test(v) && Number.isFinite(Date.parse(v));

/** Frase para o corpo do alarme sobre a ÚLTIMA renovação registrada. Nunca lança. */
export function renewalRecordNote(path: string): string {
  const where = `\`${RENEWAL_RECORD_REL}\``;
  try {
    const last = readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).at(-1);
    if (!last) return `Registro das renovações (${where}): vazio. `;
    const r = JSON.parse(last) as Partial<RenewalRecord>;
    if (!isIso(r.renewedAt) || typeof r.hasRefreshToken !== "boolean") throw new Error("formato inesperado");
    const head = `Registro das renovações (${where}): a última, de ${r.renewedAt.slice(0, 10)},`;
    if (!r.hasRefreshToken) return `${head} NÃO trouxe refresh_token. `;
    const until = isIso(r.refreshTokenExpiresAt) ? `válido até ${r.refreshTokenExpiresAt.slice(0, 10)}` : "validade não informada";
    return `${head} trouxe refresh_token (${until}); renovação automática: \`linkedin-page-token-renew.ts\` (#16245). `;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return `Registro das renovações (${where}): ainda não há nenhum nesta máquina. `;
    return `Registro das renovações (${where}): ilegível. `;
  }
}
