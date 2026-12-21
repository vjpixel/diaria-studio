/**
 * scripts/lib/shared/apoiador-meses.ts (#15950)
 *
 * Contagem de meses do Núcleo para a página do apoiador (`apoiador.diar.ia.br`):
 * quantos meses a pessoa já tem no Núcleo (a Hora Prática é mensal) e quando a
 * caneca fecha (6 meses de calendário depois do início, #14546). Núcleo PURO e
 * worker-safe (sem I/O, sem `node:*`, fronteira `lib/shared/`, #2747).
 *
 * ## De onde vem o início
 *
 * O marco `nucleoStartedOn` mora em `data/apoios/contacts.jsonl`, que o Worker
 * não lê. `scripts/apoiador-nucleo-desde.ts` espalha o marco para o KV
 * `ARTIGOS_APOIO_NIVEL` na chave `apoiodesde:{sha256(email)}` (valor
 * `AAAA-MM-DD`), uma por e-mail do contato, no mesmo desenho do `apoio:{hash}` do
 * nível: quem apoia com um e-mail e lê com outro tem a contagem pelos dois.
 * O prefixo não começa com `apoio:`, então o sync do nível, que lista e apaga
 * esse prefixo, nunca encosta nestas chaves.
 *
 * ## Regra duplicada, trava por teste
 *
 * `nucleoMugDueOn` (`apoio-contacts-store.ts`, que importa `node:fs`) fica fora
 * do bundle do Worker, então `canecaDueOn` repete a conta (6 meses de calendário,
 * dia limitado ao último do mês de destino) e
 * `test/apoiador-meses-15950.test.ts` trava a igualdade contra o original.
 */
import { sha256Hex, normalizeEmail } from "./voto-tema-core.ts";

/** Meses de calendário até a caneca (mesma regra de `nucleoMugDueOn`). */
export const CANECA_MESES = 6;

/** O Núcleo com caneca começou em 01/12/2026 (#14546): início anterior conta
 *  como esse dia, a mesma regra de `validateNucleoDate` (o CRM nunca guarda
 *  data anterior). */
export const NUCLEO_DESDE_MINIMO = "2026-12-01";

/** Prefixo da chave do início no Núcleo, no KV `ARTIGOS_APOIO_NIVEL`. */
export const APOIO_DESDE_KV_PREFIX = "apoiodesde:";

/** Chave KV do início no Núcleo (mesmo hash do `apoio:{hash}` do nível). */
export async function apoioDesdeKvKey(email: string): Promise<string> {
  return `${APOIO_DESDE_KV_PREFIX}${await sha256Hex(normalizeEmail(email))}`;
}

const DATA_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `AAAA-MM-DD` de uma data real (rejeita `2026-02-30`), senão `null`. */
export function parseApoioDesde(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim();
  const m = DATA_RE.exec(v);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return v;
}

/** Data de hoje em Brasília (`AAAA-MM-DD`), a que o painel de Apoios usa. */
export function hojeBrasilia(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now);
}

/** `desde` mais 6 meses de calendário, com o dia limitado ao último do mês. */
export function canecaDueOn(desde: string): string {
  const parsed = parseApoioDesde(desde);
  if (!parsed) throw new Error(`canecaDueOn: data inválida "${desde}".`);
  const valido = parsed < NUCLEO_DESDE_MINIMO ? NUCLEO_DESDE_MINIMO : parsed;
  const date = new Date(valido);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + CANECA_MESES);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.toISOString().slice(0, 10);
}

/** Meses de calendário COMPLETOS entre `desde` e `hoje` (nunca negativo). */
export function mesesCompletos(desde: string, hoje: string): number {
  const a = parseApoioDesde(desde);
  const b = parseApoioDesde(hoje);
  if (!a || !b) return 0;
  const [ya, ma, da] = a.split("-").map(Number);
  const [yb, mb, db] = b.split("-").map(Number);
  const meses = (yb - ya) * 12 + (mb - ma) - (db < da ? 1 : 0);
  return Math.max(0, meses);
}

export interface NucleoContagem {
  desde: string;
  /** Meses completos no Núcleo (a Hora Prática é mensal). */
  meses: number;
  /** Quando os 6 meses da caneca fecham. */
  canecaEm: string;
  /** `hoje` já alcançou `canecaEm`. */
  canecaFechada: boolean;
}

/** Pure: a contagem da página. `null` sem início válido (a página então não
 *  mostra contagem, nunca um número inventado). */
export function nucleoContagem(desde: string | null | undefined, hoje: string): NucleoContagem | null {
  const parsed = parseApoioDesde(desde);
  if (!parsed || !parseApoioDesde(hoje)) return null;
  const valido = parsed < NUCLEO_DESDE_MINIMO ? NUCLEO_DESDE_MINIMO : parsed;
  const canecaEm = canecaDueOn(valido);
  return { desde: valido, meses: mesesCompletos(valido, hoje), canecaEm, canecaFechada: hoje >= canecaEm };
}

/** `AAAA-MM-DD` para `DD/MM/AAAA`. */
export function dataBr(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}
