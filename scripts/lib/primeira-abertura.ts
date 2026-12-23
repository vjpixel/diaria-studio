/**
 * scripts/lib/primeira-abertura.ts (#16571)
 *
 * "Quem abriu alguma edição em até 7 e 30 dias do cadastro", por assinante do
 * Kit. Substitui a confirmação do double opt-in como medida de ativação: desde
 * o #16563 o cadastro do Brasil nasce `active`, sem confirmar o e-mail.
 *
 * ## Fonte
 *
 * Eventos `sent`/`open` do Kit no store de assinantes
 * (`data/diaria-subscribers/`, escritos por `diaria-subscribers-ingest-kit.ts`).
 * O `ts` do evento é o do ENVIO, então a janela é "edições enviadas nos
 * primeiros N dias do cadastro". Cada envio é lido uma vez, na ingestão
 * seguinte: abertura posterior à leitura não entra, por isso a taxa é um PISO.
 * A abertura é a que o Kit registra (inclui abertura automática do Apple Mail).
 *
 * ## "Sem dado" nunca é zero
 *
 * Quem não tem nenhum envio com abertura lida na janela sai `sem-dado` (fora do
 * denominador). Janela que o store ainda não alcançou sai `janela-aberta`.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";

/** Dia BRT do cadastro a partir do qual a definição é a primeira abertura
 *  (merge do #16563). Safras anteriores seguem medidas pela confirmação. */
export const ABERTURA_DEFINICAO_DESDE = "2026-12-23";

export const JANELAS_ABERTURA_DIAS = [7, 30] as const;

const DIA_MS = 86_400_000;

export interface AberturaData {
  /** id do assinante no Kit → envios (broadcast) recebidos ou abertos. */
  porAssinante: ReadonlyMap<number, { enviados: ReadonlySet<string>; abertos: ReadonlySet<string> }>;
  /** Envios com abertura lida (≥1 abertura no store) → instante do envio. */
  envios: ReadonlyMap<string, number>;
  /** Instante do envio mais recente com abertura lida; `null` = nenhum. */
  alcanceMs: number | null;
}

export type AberturaStatus = "abriu" | "nao-abriu" | "sem-dado" | "janela-aberta";

/** Lê o store (só SELECT). O casamento é pelo id do Kit, estendido pelo e-mail
 *  pra cobrir identidade partida dentro do Kit (#8236). */
export function loadAberturaData(db: DatabaseSync): AberturaData {
  const rows = db
    .prepare(
      `WITH alias AS (
         SELECT external_id AS kit_id, subscriber_id
           FROM identity_alias WHERE platform = 'kit' AND external_id IS NOT NULL
         UNION
         SELECT a.external_id, b.subscriber_id
           FROM identity_alias a
           JOIN identity_alias b ON b.platform = 'kit' AND b.email = a.email
          WHERE a.platform = 'kit' AND a.external_id IS NOT NULL
       )
       SELECT alias.kit_id AS kit_id, e.type AS type, e.edicao AS edicao, e.ts AS ts
         FROM alias
         JOIN event e ON e.subscriber_id = alias.subscriber_id
        WHERE e.platform = 'kit' AND e.type IN ('sent', 'open') AND e.edicao IS NOT NULL`,
    )
    .all() as Array<{ kit_id: string; type: string; edicao: string; ts: string }>;

  const porAssinante = new Map<number, { enviados: Set<string>; abertos: Set<string> }>();
  const tsPorEnvio = new Map<string, number>();
  const comAbertura = new Set<string>();
  for (const r of rows) {
    const id = Number(r.kit_id);
    const ts = Date.parse(r.ts);
    if (!Number.isFinite(id) || Number.isNaN(ts)) continue;
    let acc = porAssinante.get(id);
    if (!acc) porAssinante.set(id, (acc = { enviados: new Set(), abertos: new Set() }));
    acc.enviados.add(r.edicao);
    if (r.type === "open") {
      acc.abertos.add(r.edicao);
      comAbertura.add(r.edicao);
    }
    tsPorEnvio.set(r.edicao, Math.min(ts, tsPorEnvio.get(r.edicao) ?? ts));
  }
  const envios = new Map([...tsPorEnvio].filter(([edicao]) => comAbertura.has(edicao)));
  const alcanceMs = envios.size > 0 ? Math.max(...envios.values()) : null;
  return { porAssinante, envios, alcanceMs };
}

/** `loadAberturaData` de um caminho, somente leitura. Store ausente ou
 *  ilegível = `null` ("sem dado"), nunca lança; o motivo vai pro stderr. */
export function loadAberturaDataSafe(dbPath: string): AberturaData | null {
  if (!existsSync(dbPath)) return null;
  try {
    const { DatabaseSync: Ctor } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSync };
    const db = new Ctor(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      return loadAberturaData(db);
    } finally {
      db.close();
    }
  } catch (e) {
    console.error(`[primeira-abertura] store ilegível (${dbPath}): ${(e as Error).message}`);
    return null;
  }
}

/** Situação de um assinante na janela de `dias` a partir do cadastro. @pure */
export function statusAbertura(data: AberturaData, kitId: number, createdAt: string, dias: number): AberturaStatus {
  const inicio = Date.parse(createdAt);
  if (Number.isNaN(inicio)) return "sem-dado";
  if (data.alcanceMs === null) return "sem-dado";
  const fim = inicio + dias * DIA_MS;
  if (data.alcanceMs < fim) return "janela-aberta";
  const acc = data.porAssinante.get(kitId);
  if (!acc) return "sem-dado";
  let recebeu = false;
  for (const edicao of acc.enviados) {
    const ts = data.envios.get(edicao);
    if (ts === undefined || ts < inicio || ts > fim) continue;
    if (acc.abertos.has(edicao)) return "abriu";
    recebeu = true;
  }
  return recebeu ? "nao-abriu" : "sem-dado";
}

/** Fim da janela da safra inteira do dia `dia` (BRT): o último cadastro
 *  possível do dia mais `dias`. A safra só entra quando o store alcança isto. @pure */
export function fimJanelaSafraMs(dia: string, dias: number): number {
  return Date.parse(`${dia}T00:00:00-03:00`) + (dias + 1) * DIA_MS;
}
