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
 * ## Ingestão parcial
 *
 * O `kit-ingest-manifest.json` diz quais envios foram lidos. Janela com envio
 * não lido (ou manifest ausente/ilegível) sai `janela-aberta`, nunca taxa
 * baixa. Envio de teste (`[teste]`) não é edição nem avança o alcance. Envio
 * `partial` em que faltam no máximo 1% dos destinatários reportados (ou nenhum,
 * quando só o refinamento por link falhou, #7206) conta como lido: há envios
 * com contagem que nunca fecha por um destinatário. O status gravado pela
 * ingestão não muda (#16666).
 *
 * Limites conhecidos: envio lido cedo demais (poucas horas depois de sair) fica
 * `ok` e congelado, e as aberturas posteriores dele nunca entram; envio `ok`
 * com muitos enviados e zero aberturas (índice de aberturas do Kit atrasado)
 * também congela assim, e não avança o alcance.
 *
 * ## "Sem dado" nunca é zero
 *
 * Quem não tem nenhum envio com abertura lida na janela sai `sem-dado` (fora do
 * denominador). Janela que o store ainda não alcançou sai `janela-aberta`.
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { IngestManifest, IngestManifestEntry } from "./diaria-subscribers-ingest-manifest.ts";
import { hasKitTestSubjectPrefix } from "./shared/kit-test-broadcast.ts";

/** Dia BRT do cadastro a partir do qual a definição é a primeira abertura
 *  (merge do #16563). Safras anteriores seguem medidas pela confirmação. */
export const ABERTURA_DEFINICAO_DESDE = "2026-12-23";

const DIA_MS = 86_400_000;

export interface AberturaData {
  /** id do assinante no Kit → envios (broadcast) recebidos ou abertos. */
  porAssinante: ReadonlyMap<number, { enviados: ReadonlySet<string>; abertos: ReadonlySet<string> }>;
  /** Envios com abertura lida (≥1 abertura no store) → instante do envio. */
  envios: ReadonlyMap<string, number>;
  /** Instante do envio mais recente com abertura lida; `null` = nenhum. */
  alcanceMs: number | null;
  /** Manifest da ingestão ausente/ilegível: nada é confiável. */
  manifestErro: string | null;
  /** Envios do manifest não lidos por completo. */
  lacunas: ReadonlyArray<{ id: string; envioMs: number | null; tentadoMs: number | null }>;
}

export type AberturaStatus = "abriu" | "nao-abriu" | "sem-dado" | "janela-aberta";

/** Fração dos destinatários que um envio `partial` pode deixar de ter e ainda contar como lido. */
const FALTA_TOLERADA = 0.01;

/** Trecho do motivo de janela incompleta; o alarme conta as safras por ele. */
export const MOTIVO_ENVIO_NAO_LIDO = "ainda não lido(s) pela ingestão do Kit";

/** O envio entra na métrica como lido? */
function lido(e: IngestManifestEntry): boolean {
  if (e.status === "ok") return true;
  const enviados = e.counts?.sent;
  const reportados = e.counts?.recipients_reportados;
  if (e.status !== "partial" || !Number.isFinite(enviados) || !Number.isFinite(reportados)) return false;
  const falta = reportados! - enviados!;
  return falta >= 0 && falta <= reportados! * FALTA_TOLERADA;
}

export interface LoadAberturaOptions {
  /** `null` = manifest indisponível, com o motivo em `manifestErro`. */
  manifest: IngestManifest | null;
  manifestErro?: string;
  /** Dia (`AAAA-MM-DD`) do cadastro mais antigo que o chamador vai medir. */
  desde?: string;
}

/** Lê o store (só SELECT). O casamento é pelo id do Kit, estendido pelo e-mail
 *  pra cobrir identidade partida dentro do Kit (#8236). */
export function loadAberturaData(db: DatabaseSync, opts: LoadAberturaOptions): AberturaData {
  // Folga de 1 dia: o `ts` do Kit pode vir com offset diferente.
  const desdeMs = opts.desde ? Date.parse(`${opts.desde}T00:00:00Z`) - DIA_MS : NaN;
  const desde = Number.isNaN(desdeMs) ? "" : new Date(desdeMs).toISOString().slice(0, 10);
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
        WHERE e.platform = 'kit' AND e.type IN ('sent', 'open') AND e.edicao IS NOT NULL AND e.ts >= ?`,
    )
    .iterate(desde) as Iterable<{ kit_id: string; type: string; edicao: string; ts: string }>;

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
  const entries = opts.manifest?.entries ?? [];
  const testes = new Set(entries.filter((e) => hasKitTestSubjectPrefix(e.label)).map((e) => e.id));
  const envios = new Map([...tsPorEnvio].filter(([edicao]) => comAbertura.has(edicao) && !testes.has(edicao)));
  let alcanceMs: number | null = null;
  for (const ms of envios.values()) if (alcanceMs === null || ms > alcanceMs) alcanceMs = ms;
  const finito = (iso: string | undefined): number | null => {
    const ms = iso ? Date.parse(iso) : NaN;
    return Number.isNaN(ms) ? null : ms;
  };
  const lacunas = entries
    .filter((e) => !testes.has(e.id) && !lido(e))
    .map((e) => ({ id: e.id, envioMs: finito(e.sent_at) ?? tsPorEnvio.get(e.id) ?? null, tentadoMs: finito(e.fetched_at) }));
  const manifestErro = opts.manifest ? null : (opts.manifestErro ?? "manifest da ingestão do Kit indisponível");
  return { porAssinante, envios, alcanceMs, manifestErro, lacunas };
}

/**
 * Motivo pelo qual a janela [inicio, fim] não está completa, ou `null`.
 * `fetched_at` é a ÚLTIMA tentativa de leitura (reescrito a cada nova), e o
 * envio saiu antes dela: para envio não lido sem data, só uma última tentativa
 * anterior à janela prova que ele não pertence a ela. Nos demais casos ele
 * barra a janela, até a ingestão gravar `sent_at`. @pure
 */
export function lacunaNaJanela(data: AberturaData, inicioMs: number, fimMs: number): string | null {
  if (data.manifestErro) return data.manifestErro;
  const n = data.lacunas.filter((l) =>
    l.envioMs !== null ? l.envioMs >= inicioMs && l.envioMs <= fimMs : l.tentadoMs === null || l.tentadoMs >= inicioMs,
  ).length;
  return n > 0 ? `${n} envio(s) da janela ${MOTIVO_ENVIO_NAO_LIDO}` : null;
}

/** Lê o manifest irmão do store. Ausente/ilegível vira motivo, nunca lança. */
function lerManifest(dbPath: string): Pick<LoadAberturaOptions, "manifest" | "manifestErro"> {
  const path = join(dirname(dbPath), "kit-ingest-manifest.json");
  if (!existsSync(path)) return { manifest: null, manifestErro: "manifest da ingestão do Kit ausente" };
  try {
    const manifest = JSON.parse(readFileSync(path, "utf8")) as IngestManifest;
    if (!Array.isArray(manifest.entries)) throw new Error("sem entries");
    return { manifest };
  } catch (e) {
    console.error(`[primeira-abertura] manifest ilegível (${path}): ${(e as Error).message}`);
    return { manifest: null, manifestErro: "manifest da ingestão do Kit ilegível" };
  }
}

/** `loadAberturaData` de um caminho, somente leitura. Store ausente ou
 *  ilegível = `null` ("sem dado"), nunca lança; o motivo vai pro stderr. */
export function loadAberturaDataSafe(dbPath: string, desde?: string): AberturaData | null {
  if (!existsSync(dbPath)) return null;
  try {
    const { DatabaseSync: Ctor } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSync };
    const db = new Ctor(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      return loadAberturaData(db, { ...lerManifest(dbPath), desde });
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
  if (data.alcanceMs < fim || lacunaNaJanela(data, inicio, fim)) return "janela-aberta";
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
