/**
 * scripts/lib/diaria/youtube-thumb-ab-test.ts (#13192) — miolo puro do teste
 * A/B de capa do horizontal no lançamento ("Testar e comparar" do YouTube
 * Studio), passo da Parte A do `/diaria-publica`.
 *
 * Decisão do editor de 01/12/2026: os testes nos horizontais já publicados
 * (#13237) terminaram sem vencedor por falta de impressões; o teste das 3
 * capas (atual, Van Gogh, Van Gogh + logo) passa a subir no lançamento de cada
 * horizontal, quando o vídeo recebe a maior parte das impressões. O
 * "Testar e comparar" só existe no Studio web (a Data API não o expõe), então
 * o agente aplica pelo Chrome logado; aqui fica só o que é determinístico:
 *
 *  - os nomes estáveis das variantes, na pasta `capa-teste-13192/` da edição
 *    (o mesmo nome e os mesmos arquivos da #13237);
 *  - a conferência de que as variantes cabem no limite da miniatura (2 MB);
 *  - o registro `_internal/youtube-thumb-ab-test.json` (vídeo, variantes,
 *    início e data da releitura, 14 dias depois), as transições de estado
 *    permitidas e o texto do comentário na #13192 que agenda a releitura sem
 *    task nova;
 *  - a lista dos testes com releitura vencida e dos pendentes (`due`), com a
 *    expiração do pendente velho.
 *
 *  - a seção do relatório do snapshot do canal (`youtube-analytics-snapshot.ts
 *    --report`, #12075) com o resultado de cada teste ao lado da taxa de
 *    cliques medida do vídeo, insumo do item 3 da #13192 (decidir o padrão).
 *
 * Não chama YouTube, Studio nem Chrome.
 */

import type { VideoSnapshotLine } from "./youtube-analytics.ts";

export const THUMB_AB_TEST_ISSUE = 13192;
export const THUMB_AB_TEST_SCHEMA = "diaria-youtube-thumb-ab-test/v1";
/** Pasta das variantes, relativa à pasta da edição (mesmo nome da #13237). */
export const THUMB_AB_TEST_DIR = "capa-teste-13192";
/** Registro do teste, relativo à pasta da edição. */
export const THUMB_AB_TEST_FILE = "_internal/youtube-thumb-ab-test.json";
/** O YouTube leva até ~2 semanas para decidir (#13237: os dois testes rodaram 14 dias). */
export const THUMB_AB_TEST_READ_AFTER_DAYS = 14;
/** Pendente mais velho que isso vira `failed`: o lançamento (quando vêm as impressões) já passou. */
export const THUMB_AB_PENDING_MAX_DAYS = 7;
/** Limite de arquivo da miniatura no YouTube. */
export const THUMB_MAX_BYTES = 2 * 1024 * 1024;

export const THUMB_AB_VARIANTS = [
  { key: "atual", file: "capa-atual.jpg", label: "capa padrão (a do upload)", required: true },
  { key: "van-gogh", file: "capa-van-gogh.jpg", label: "fórmula Van Gogh", required: true },
  { key: "van-gogh-logo", file: "capa-van-gogh-logo.jpg", label: "Van Gogh + logo do protagonista", required: false },
] as const;

export type ThumbAbVariantKey = (typeof THUMB_AB_VARIANTS)[number]["key"];
export type ThumbAbWinner = ThumbAbVariantKey | "none";
export type ThumbAbStatus = "active" | "pending" | "failed" | "read";

export const THUMB_AB_STATUSES: readonly ThumbAbStatus[] = ["active", "pending", "failed", "read"];

/** Recusa esperada (entrada inválida, transição proibida): a CLI sai 1, não 3. */
export class ThumbAbError extends Error {}

export function isThumbAbVariantKey(v: string): v is ThumbAbVariantKey {
  return THUMB_AB_VARIANTS.some((x) => x.key === v);
}

/** O que a CLI leu do disco para cada variante. */
export interface ThumbAbVariantFile {
  key: ThumbAbVariantKey;
  /** `null` = o arquivo não existe. */
  bytes: number | null;
}

export interface ThumbAbPlan {
  /**
   * Pode subir o teste: as variantes obrigatórias (atual e Van Gogh) existem,
   * não estão vazias e cabem em 2 MB. A opcional (Van Gogh + logo) ausente,
   * vazia ou grande demais só sai do teste, que segue com 2 capas.
   */
  ready: boolean;
  /** Variantes que entram no teste, na ordem do upload no Studio. */
  variants: ThumbAbVariantKey[];
  /** Arquivos dessas variantes, relativos à pasta da edição. */
  files: string[];
  /** Motivos de não estar pronto (variante obrigatória ausente, vazia ou acima de 2 MB). */
  problems: string[];
  /** Observações que não impedem o teste (variante opcional fora: 2 capas). */
  notes: string[];
}

export function variantFilePath(key: ThumbAbVariantKey): string {
  const v = THUMB_AB_VARIANTS.find((x) => x.key === key);
  if (!v) throw new ThumbAbError(`variante desconhecida: ${key}`);
  return `${THUMB_AB_TEST_DIR}/${v.file}`;
}

/** Decide quais variantes entram no teste (ver `ThumbAbPlan.ready`). */
export function planThumbAbTest(found: readonly ThumbAbVariantFile[]): ThumbAbPlan {
  const byKey = new Map(found.map((f) => [f.key, f.bytes] as const));
  const variants: ThumbAbVariantKey[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  for (const v of THUMB_AB_VARIANTS) {
    const bytes = byKey.get(v.key) ?? null;
    const path = variantFilePath(v.key);
    let defect: string | null = null;
    if (bytes === null) defect = `falta ${path} (${v.label})`;
    else if (bytes === 0) defect = `${path} está vazio`;
    else if (bytes > THUMB_MAX_BYTES) defect = `${path} tem ${bytes} bytes, acima do limite de ${THUMB_MAX_BYTES} da miniatura`;
    if (defect === null) {
      variants.push(v.key);
      continue;
    }
    if (v.required) problems.push(defect);
    else notes.push(`${defect}: fica fora, o teste sai com 2 capas`);
  }
  const ready = problems.length === 0 && variants.length >= 2;
  return { ready, variants, files: variants.map(variantFilePath), problems, notes };
}

interface ThumbAbRecordBase {
  schema: typeof THUMB_AB_TEST_SCHEMA;
  issue: typeof THUMB_AB_TEST_ISSUE;
  edition: string;
  video_id: string;
  studio_url: string;
  /** Variantes no teste (active/read) ou preparadas (pending/failed). */
  variants: ThumbAbVariantKey[];
  files: string[];
  recorded_at: string;
}

export interface ThumbAbResult {
  winner: ThumbAbWinner;
  detail: string;
  read_at: string;
}

/** Teste salvo no Studio e conferido no reload. */
export interface ThumbAbActiveRecord extends ThumbAbRecordBase {
  status: "active";
  /** ISO do momento em que o teste ficou ativo no Studio. */
  started_at: string;
  /** AAAA-MM-DD (BRT) a partir do qual reler o relatório. */
  read_after: string;
  reason: null;
  pending_since: null;
  result: null;
}

export interface ThumbAbReadRecord extends Omit<ThumbAbActiveRecord, "status" | "result"> {
  status: "read";
  result: ThumbAbResult;
}

/** O Studio não ofereceu o teste ainda (pending) ou o passo falhou (failed). */
export interface ThumbAbNotStartedRecord extends ThumbAbRecordBase {
  status: "pending" | "failed";
  started_at: null;
  read_after: null;
  reason: string;
  /** ISO do primeiro `pending` (preservado entre pendentes seguidos); base da expiração. */
  pending_since: string | null;
  result: null;
}

export type ThumbAbTestRecord = ThumbAbActiveRecord | ThumbAbReadRecord | ThumbAbNotStartedRecord;

export function studioEditUrl(videoId: string): string {
  return `https://studio.youtube.com/video/${videoId}/edit`;
}

/** AAAA-MM-DD no fuso de Brasília (UTC-3 fixo: o Brasil não tem horário de verão desde 2019). */
export function brtDateOf(d: Date): string {
  return new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
}

/** Data (BRT) da releitura: o dia do início mais `days`. */
export function readAfterDate(startedAt: Date, days: number = THUMB_AB_TEST_READ_AFTER_DAYS): string {
  return brtDateOf(new Date(startedAt.getTime() + days * 86_400_000));
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Transições permitidas do registro (`from = null`: sem registro):
 * nada/pending/failed → active/pending/failed; active → read; read é terminal.
 * active → active só com `force` (re-registro das variantes, sem refazer as
 * datas); active → pending/failed é recusado: o teste já está rodando no
 * Studio, e apagar as datas o tiraria do `due` (retomada do `/diaria-publica`
 * com o Chrome falhando).
 */
export function canTransition(from: ThumbAbStatus | null, to: ThumbAbStatus, opts: { force?: boolean } = {}): { ok: true } | { ok: false; reason: string } {
  if (from === "read") return { ok: false, reason: "o teste já tem o resultado lido (read é terminal)" };
  if (from === "active") {
    if (to === "read") return { ok: true };
    if (to === "active") return opts.force ? { ok: true } : { ok: false, reason: "já há um teste ativo; --force re-registra as variantes sem refazer as datas" };
    return { ok: false, reason: `já há um teste ativo no Studio: ${to} apagaria a releitura (o teste continua rodando)` };
  }
  if (to === "read") return { ok: false, reason: "só um teste ativo recebe resultado" };
  return { ok: true };
}

export interface BuildThumbAbRecordInput {
  edition: string;
  videoId: string;
  status: "active" | "pending" | "failed";
  variants: readonly ThumbAbVariantKey[];
  reason?: string | null;
  now: Date;
  /** Registro atual da edição, para as transições e o que se preserva. */
  previous?: ThumbAbTestRecord | null;
  force?: boolean;
}

/**
 * Monta o registro novo. `active` exige a atual e pelo menos mais uma
 * variante (o teste do Studio aceita de 2 a 3 capas) e calcula a releitura;
 * `pending` e `failed` exigem o motivo. Respeita `canTransition`.
 */
export function buildThumbAbTestRecord(input: BuildThumbAbRecordInput): ThumbAbTestRecord {
  if (!/^\d{6}$/.test(input.edition)) throw new ThumbAbError(`edição inválida: ${input.edition}`);
  if (!VIDEO_ID_RE.test(input.videoId)) throw new ThumbAbError(`id de vídeo do YouTube inválido: ${input.videoId}`);
  const prev = input.previous ?? null;
  const t = canTransition(prev?.status ?? null, input.status, { force: input.force });
  if (!t.ok) throw new ThumbAbError(t.reason);
  if (prev && prev.video_id !== input.videoId) throw new ThumbAbError(`o registro da edição é do vídeo ${prev.video_id}, não ${input.videoId}`);
  const variants = [...new Set(input.variants)];
  const reason = input.reason?.trim() || null;
  const base: ThumbAbRecordBase = {
    schema: THUMB_AB_TEST_SCHEMA,
    issue: THUMB_AB_TEST_ISSUE,
    edition: input.edition,
    video_id: input.videoId,
    studio_url: studioEditUrl(input.videoId),
    variants,
    files: variants.map(variantFilePath),
    recorded_at: input.now.toISOString(),
  };
  if (input.status === "active") {
    if (!variants.includes("atual")) throw new ThumbAbError("teste ativo sem a capa atual: o Studio compara a atual com as variantes");
    if (variants.length < 2) throw new ThumbAbError("teste ativo precisa de 2 ou 3 capas");
    // active → active (--force): só as variantes mudam; as datas ficam.
    const keep = prev?.status === "active" ? prev : null;
    return {
      ...base,
      status: "active",
      started_at: keep ? keep.started_at : input.now.toISOString(),
      read_after: keep ? keep.read_after : readAfterDate(input.now),
      reason: null,
      pending_since: null,
      result: null,
    };
  }
  if (!reason) throw new ThumbAbError(`status ${input.status} exige --reason (o que impediu o teste)`);
  const pendingSince = input.status === "pending" ? (prev?.status === "pending" && prev.pending_since ? prev.pending_since : input.now.toISOString()) : null;
  return { ...base, status: input.status, started_at: null, read_after: null, reason, pending_since: pendingSince, result: null };
}

/** Grava o resultado lido no "Abrir relatório do teste". Só sobre teste `active`. */
export function applyThumbAbResult(rec: ThumbAbTestRecord, winner: ThumbAbWinner, detail: string, now: Date): ThumbAbReadRecord {
  if (rec.status !== "active") throw new ThumbAbError(`teste ${rec.status}: só um teste ativo recebe resultado`);
  if (winner !== "none" && !rec.variants.includes(winner)) throw new ThumbAbError(`a variante ${winner} não está no teste (${rec.variants.join(", ")})`);
  const d = detail.trim();
  if (!d) throw new ThumbAbError("--detail obrigatório (porcentagens de tempo de exibição, ou a mensagem do Studio)");
  return { ...rec, status: "read", result: { winner, detail: d, read_at: now.toISOString() } };
}

/** Releitura vencida: teste ativo cuja data de leitura já chegou (BRT). */
export function isThumbAbReadDue(rec: ThumbAbTestRecord, now: Date): boolean {
  return rec.status === "active" && rec.read_after <= brtDateOf(now);
}

/**
 * Pendente há mais de `maxDays` vira `failed` ("expirou sem aplicar"): o
 * teste serve para o lançamento, e depois disso o vídeo já recebeu a maior
 * parte das impressões. `null` = nada a expirar.
 */
export function expireStalePending(rec: ThumbAbTestRecord, now: Date, maxDays: number = THUMB_AB_PENDING_MAX_DAYS): ThumbAbNotStartedRecord | null {
  if (rec.status !== "pending") return null;
  const since = Date.parse(rec.pending_since ?? rec.recorded_at);
  if (Number.isNaN(since) || now.getTime() - since <= maxDays * 86_400_000) return null;
  return {
    ...rec,
    status: "failed",
    reason: `expirou sem aplicar (pendente desde ${rec.pending_since ?? rec.recorded_at}, teto ${maxDays} dias): ${rec.reason}`,
    pending_since: null,
    recorded_at: now.toISOString(),
  };
}

/** Valida o JSON lido do disco, inclusive as invariantes por status. Lança com o defeito. */
export function parseThumbAbTestRecord(raw: unknown): ThumbAbTestRecord {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new ThumbAbError("registro não é um objeto");
  if (o.schema !== THUMB_AB_TEST_SCHEMA) throw new ThumbAbError(`schema ${JSON.stringify(o.schema)} (esperado ${THUMB_AB_TEST_SCHEMA})`);
  if (typeof o.edition !== "string" || !/^\d{6}$/.test(o.edition)) throw new ThumbAbError(`edition inválida: ${JSON.stringify(o.edition)}`);
  if (typeof o.video_id !== "string" || !VIDEO_ID_RE.test(o.video_id)) throw new ThumbAbError(`video_id inválido: ${JSON.stringify(o.video_id)}`);
  const status = o.status as ThumbAbStatus;
  if (!THUMB_AB_STATUSES.includes(status)) throw new ThumbAbError(`status inválido: ${JSON.stringify(o.status)}`);
  if (!Array.isArray(o.variants) || !o.variants.every((v) => typeof v === "string" && isThumbAbVariantKey(v))) throw new ThumbAbError("variants inválido");
  if (status === "active" || status === "read") {
    if (typeof o.started_at !== "string" || Number.isNaN(Date.parse(o.started_at))) throw new ThumbAbError(`${status} sem started_at válido`);
    if (typeof o.read_after !== "string" || !DATE_RE.test(o.read_after)) throw new ThumbAbError(`${status} sem read_after AAAA-MM-DD`);
  }
  if (status === "read") {
    const r = o.result as Partial<ThumbAbResult> | null;
    if (!r || typeof r !== "object" || typeof r.winner !== "string" || (r.winner !== "none" && !isThumbAbVariantKey(r.winner)) || typeof r.detail !== "string") {
      throw new ThumbAbError("read sem result válido");
    }
  }
  if ((status === "pending" || status === "failed") && (typeof o.reason !== "string" || !o.reason.trim())) throw new ThumbAbError(`${status} sem reason`);
  return o as unknown as ThumbAbTestRecord;
}

const VARIANT_LABEL: Record<ThumbAbVariantKey, string> = Object.fromEntries(THUMB_AB_VARIANTS.map((v) => [v.key, v.label])) as Record<ThumbAbVariantKey, string>;

/**
 * Comentário na #13192 que registra o teste e a data da releitura (no lugar
 * de uma task agendada): a issue segue aberta no track develop, e a
 * `/diaria-publica` seguinte roda `youtube-thumb-ab-test.ts due` e relê.
 */
export function buildThumbAbIssueComment(rec: ThumbAbTestRecord): string {
  const capas = rec.variants.map((k, i) => `${i + 1}. ${VARIANT_LABEL[k]}`).join(" · ");
  const head = `Teste de capa no lançamento (#${THUMB_AB_TEST_ISSUE}), edição ${rec.edition}, vídeo \`${rec.video_id}\` (${rec.studio_url}).`;
  if (rec.status === "active") {
    return [
      head,
      "",
      `"Testar e comparar" ativo desde ${rec.started_at}, modo "Somente miniatura". Capas: ${capas}. Arquivos: \`${THUMB_AB_TEST_DIR}/\` na pasta da edição.`,
      "",
      `**Releitura a partir de ${rec.read_after}**: no Studio, Miniatura → menu ⋮ → "Abrir relatório do teste"; gravar com \`npx tsx scripts/youtube-thumb-ab-test.ts result ${rec.edition} --winner {atual|van-gogh|van-gogh-logo|none} --detail "..."\` e comentar aqui a vencedora e as porcentagens. Os testes com releitura vencida saem em \`npx tsx scripts/youtube-thumb-ab-test.ts due\`.`,
    ].join("\n");
  }
  if (rec.status === "read") {
    return [head, "", `Resultado lido em ${rec.result.read_at}: vencedora **${rec.result.winner === "none" ? "nenhuma" : VARIANT_LABEL[rec.result.winner]}**. ${rec.result.detail}`].join("\n");
  }
  return [head, "", `Teste ${rec.status === "pending" ? "pendente" : "não aplicado"}: ${rec.reason}. Capas preparadas: ${capas}.`].join("\n");
}

const STATUS_LABEL: Record<ThumbAbStatus, string> = { active: "ativo", read: "lido", pending: "pendente", failed: "não aplicado" };

/** Contagem por vencedora entre os testes lidos (`none` = sem vencedor). */
export function tallyThumbAbWinners(records: readonly ThumbAbTestRecord[]): Record<ThumbAbWinner, number> {
  const out = { atual: 0, "van-gogh": 0, "van-gogh-logo": 0, none: 0 } as Record<ThumbAbWinner, number>;
  for (const r of records) if (r.status === "read") out[r.result.winner] += 1;
  return out;
}

/**
 * Seção "Teste de capa no lançamento (#13192)" do `--report` do snapshot do
 * canal (#12075): uma linha por teste registrado (edição, vídeo, status, capas,
 * releitura, vencedora e o detalhe do Studio), com as impressões e a taxa de
 * cliques da capa do vídeo na última captura do snapshot (casadas por
 * `videoId`), mais a contagem de vencedoras dos testes lidos. Só medição: a
 * decisão do padrão (item 3 da #13192) segue com o editor. Sem teste
 * registrado, a seção é omitida (lista vazia).
 */
export function renderThumbAbSection(records: readonly ThumbAbTestRecord[], snapshot: readonly VideoSnapshotLine[]): string[] {
  if (!records.length) return [];
  const byVideo = new Map(snapshot.map((l) => [l.videoId, l] as const));
  const ctr = (v: number | null | undefined) => (v == null ? "—" : `${(v * 100).toFixed(1).replace(".", ",")}%`);
  const int = (v: number | null | undefined) => (v == null ? "—" : Math.round(v).toLocaleString("pt-BR"));
  const cell = (s: string) => s.replace(/\|/g, "/").replace(/\s*\n\s*/g, " ");
  const out = [
    `## Teste de capa no lançamento (#${THUMB_AB_TEST_ISSUE})`,
    "",
    `Registro: \`${THUMB_AB_TEST_FILE}\` de cada edição (\`scripts/youtube-thumb-ab-test.ts\`). Impressões e CTR da capa = última captura deste snapshot, somadas desde a publicação (todas as capas do teste juntas). Só medição: a escolha da capa padrão (item 3 da #${THUMB_AB_TEST_ISSUE}) segue com o editor.`,
    "",
    "| Edição | Vídeo | Status | Capas | Releitura | Vencedora | Detalhe | Impressões da capa | CTR da capa |",
    "|---|---|---|---|---|---|---|---:|---:|",
  ];
  const sorted = [...records].sort((a, b) => a.edition.localeCompare(b.edition));
  for (const r of sorted) {
    const snap = byVideo.get(r.video_id);
    const label = snap?.title ? `${cell(snap.title)} (${r.video_id})` : r.video_id;
    const winner = r.status === "read" ? (r.result.winner === "none" ? "sem vencedor" : VARIANT_LABEL[r.result.winner]) : "—";
    const detail = r.status === "read" ? cell(r.result.detail) : r.reason ? cell(r.reason) : "—";
    out.push(
      `| ${r.edition} | ${label} | ${STATUS_LABEL[r.status]} | ${r.variants.join(", ") || "—"} | ${r.read_after ?? "—"} | ${winner} | ${detail} | ${int(snap?.thumbnailImpressions)} | ${ctr(snap?.thumbnailCtr)} |`,
    );
  }
  const t = tallyThumbAbWinners(records);
  const lidos = t.atual + t["van-gogh"] + t["van-gogh-logo"] + t.none;
  out.push(
    "",
    lidos
      ? `Testes lidos: ${lidos}. Vencedoras: ${THUMB_AB_VARIANTS.map((v) => `${v.label} ${t[v.key]}`).join(", ")}, sem vencedor ${t.none}.`
      : "Nenhum teste lido ainda (releitura 14 dias depois do início: `npx tsx scripts/youtube-thumb-ab-test.ts due`).",
    "",
  );
  return out;
}
