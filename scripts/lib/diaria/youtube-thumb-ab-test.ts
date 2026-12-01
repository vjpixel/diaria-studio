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
 *    início e data da releitura, 14 dias depois) e o texto do comentário na
 *    #13192 que agenda a releitura sem task nova;
 *  - a lista dos testes com releitura vencida (`due`).
 *
 * Não chama YouTube, Studio nem Chrome.
 */

export const THUMB_AB_TEST_ISSUE = 13192;
export const THUMB_AB_TEST_SCHEMA = "diaria-youtube-thumb-ab-test/v1";
/** Pasta das variantes, relativa à pasta da edição (mesmo nome da #13237). */
export const THUMB_AB_TEST_DIR = "capa-teste-13192";
/** Registro do teste, relativo à pasta da edição. */
export const THUMB_AB_TEST_FILE = "_internal/youtube-thumb-ab-test.json";
/** O YouTube leva até ~2 semanas para decidir (#13237: os dois testes rodaram 14 dias). */
export const THUMB_AB_TEST_READ_AFTER_DAYS = 14;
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
  /** Pode subir o teste: a atual e a Van Gogh existem e cabem em 2 MB. */
  ready: boolean;
  /** Variantes que entram no teste, na ordem do upload no Studio. */
  variants: ThumbAbVariantKey[];
  /** Arquivos dessas variantes, relativos à pasta da edição. */
  files: string[];
  /** Motivos de não estar pronto (variante obrigatória ausente, arquivo acima de 2 MB). */
  problems: string[];
  /** Observações que não impedem o teste (sem logo: 2 variantes). */
  notes: string[];
}

export function variantFilePath(key: ThumbAbVariantKey): string {
  const v = THUMB_AB_VARIANTS.find((x) => x.key === key);
  if (!v) throw new Error(`variante desconhecida: ${key}`);
  return `${THUMB_AB_TEST_DIR}/${v.file}`;
}

/**
 * Decide quais variantes entram no teste. A atual e a Van Gogh são
 * obrigatórias; a Van Gogh + logo entra quando existe (sem logo do
 * protagonista, o teste sai com 2 capas). Arquivo acima de 2 MB não sobe no
 * Studio: é problema, e a variante fica de fora.
 */
export function planThumbAbTest(found: readonly ThumbAbVariantFile[]): ThumbAbPlan {
  const byKey = new Map(found.map((f) => [f.key, f.bytes] as const));
  const variants: ThumbAbVariantKey[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  for (const v of THUMB_AB_VARIANTS) {
    const bytes = byKey.get(v.key) ?? null;
    const path = variantFilePath(v.key);
    if (bytes === null) {
      if (v.required) problems.push(`falta ${path} (${v.label})`);
      else notes.push(`sem ${path} (${v.label}): o teste sai com 2 capas`);
      continue;
    }
    if (bytes > THUMB_MAX_BYTES) {
      problems.push(`${path} tem ${bytes} bytes, acima do limite de ${THUMB_MAX_BYTES} da miniatura`);
      continue;
    }
    if (bytes === 0) {
      problems.push(`${path} está vazio`);
      continue;
    }
    variants.push(v.key);
  }
  const ready = problems.length === 0 && variants.length >= 2;
  return { ready, variants, files: variants.map(variantFilePath), problems, notes };
}

export interface ThumbAbTestRecord {
  schema: typeof THUMB_AB_TEST_SCHEMA;
  issue: typeof THUMB_AB_TEST_ISSUE;
  edition: string;
  video_id: string;
  studio_url: string;
  status: ThumbAbStatus;
  /** Variantes no teste (active/read) ou preparadas (pending/failed). */
  variants: ThumbAbVariantKey[];
  files: string[];
  /** ISO do momento em que o teste ficou ativo no Studio; `null` fora de `active`/`read`. */
  started_at: string | null;
  /** AAAA-MM-DD (BRT) a partir do qual reler o relatório do teste; `null` fora de `active`/`read`. */
  read_after: string | null;
  /** Motivo de `pending`/`failed` (o que o Studio respondeu, o que falta). */
  reason: string | null;
  recorded_at: string;
  result: { winner: ThumbAbWinner; detail: string; read_at: string } | null;
}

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

export interface BuildThumbAbRecordInput {
  edition: string;
  videoId: string;
  status: Exclude<ThumbAbStatus, "read">;
  variants: readonly ThumbAbVariantKey[];
  reason?: string | null;
  now: Date;
}

/**
 * Monta o registro. `active` exige a atual e pelo menos mais uma variante (o
 * teste do Studio aceita de 2 a 3 capas) e calcula a releitura; `pending` e
 * `failed` exigem o motivo, que vai para o relato.
 */
export function buildThumbAbTestRecord(input: BuildThumbAbRecordInput): ThumbAbTestRecord {
  if (!/^\d{6}$/.test(input.edition)) throw new Error(`edição inválida: ${input.edition}`);
  if (!VIDEO_ID_RE.test(input.videoId)) throw new Error(`id de vídeo do YouTube inválido: ${input.videoId}`);
  const variants = [...new Set(input.variants)];
  const reason = input.reason?.trim() || null;
  if (input.status === "active") {
    if (!variants.includes("atual")) throw new Error("teste ativo sem a capa atual: o Studio compara a atual com as variantes");
    if (variants.length < 2) throw new Error("teste ativo precisa de 2 ou 3 capas");
  } else if (!reason) {
    throw new Error(`status ${input.status} exige --reason (o que impediu o teste)`);
  }
  const active = input.status === "active";
  return {
    schema: THUMB_AB_TEST_SCHEMA,
    issue: THUMB_AB_TEST_ISSUE,
    edition: input.edition,
    video_id: input.videoId,
    studio_url: studioEditUrl(input.videoId),
    status: input.status,
    variants,
    files: variants.map(variantFilePath),
    started_at: active ? input.now.toISOString() : null,
    read_after: active ? readAfterDate(input.now) : null,
    reason,
    recorded_at: input.now.toISOString(),
    result: null,
  };
}

/** Grava o resultado lido no "Abrir relatório do teste". Só sobre teste `active`. */
export function applyThumbAbResult(rec: ThumbAbTestRecord, winner: ThumbAbWinner, detail: string, now: Date): ThumbAbTestRecord {
  if (rec.status !== "active") throw new Error(`teste ${rec.status}: só um teste ativo recebe resultado`);
  if (winner !== "none" && !rec.variants.includes(winner)) throw new Error(`a variante ${winner} não está no teste (${rec.variants.join(", ")})`);
  const d = detail.trim();
  if (!d) throw new Error("--detail obrigatório (porcentagens de tempo de exibição, ou a mensagem do Studio)");
  return { ...rec, status: "read", result: { winner, detail: d, read_at: now.toISOString() } };
}

/** Releitura vencida: teste ativo cuja data de leitura já chegou (BRT). */
export function isThumbAbReadDue(rec: ThumbAbTestRecord, now: Date): boolean {
  return rec.status === "active" && rec.read_after !== null && rec.read_after <= brtDateOf(now);
}

/** Valida o JSON lido do disco. Lança com o defeito. */
export function parseThumbAbTestRecord(raw: unknown): ThumbAbTestRecord {
  const o = raw as Partial<ThumbAbTestRecord> | null;
  if (!o || typeof o !== "object") throw new Error("registro não é um objeto");
  if (o.schema !== THUMB_AB_TEST_SCHEMA) throw new Error(`schema ${JSON.stringify(o.schema)} (esperado ${THUMB_AB_TEST_SCHEMA})`);
  if (typeof o.edition !== "string" || typeof o.video_id !== "string") throw new Error("registro sem edition/video_id");
  if (!o.status || !THUMB_AB_STATUSES.includes(o.status)) throw new Error(`status inválido: ${JSON.stringify(o.status)}`);
  if (!Array.isArray(o.variants) || !o.variants.every((v) => typeof v === "string" && isThumbAbVariantKey(v))) throw new Error("variants inválido");
  return o as ThumbAbTestRecord;
}

const VARIANT_LABEL: Record<ThumbAbVariantKey, string> = Object.fromEntries(THUMB_AB_VARIANTS.map((v) => [v.key, v.label])) as Record<ThumbAbVariantKey, string>;

/**
 * Comentário na #13192 que registra o teste e a data da releitura (no lugar
 * de uma task agendada): a issue segue aberta no track develop, e quem pega a
 * issue depois dessa data roda `youtube-thumb-ab-test.ts due` e relê.
 */
export function buildThumbAbIssueComment(rec: ThumbAbTestRecord): string {
  const capas = rec.variants.map((k, i) => `${i + 1}. ${VARIANT_LABEL[k]}`).join(" · ");
  const head = `Teste de capa no lançamento (#${THUMB_AB_TEST_ISSUE}), edição ${rec.edition}, vídeo \`${rec.video_id}\` (${rec.studio_url}).`;
  if (rec.status === "active") {
    return [
      head,
      "",
      `"Testar e comparar" ativo desde ${rec.started_at}, modo "Somente miniatura". Capas: ${capas}. Arquivos: \`data/editions/${rec.edition.slice(0, 4)}/${rec.edition}/${THUMB_AB_TEST_DIR}/\`.`,
      "",
      `**Releitura a partir de ${rec.read_after}**: no Studio, Miniatura → menu ⋮ → "Abrir relatório do teste"; gravar com \`npx tsx scripts/youtube-thumb-ab-test.ts result ${rec.edition} --winner {atual|van-gogh|van-gogh-logo|none} --detail "..."\` e comentar aqui a vencedora e as porcentagens. Os testes com releitura vencida saem em \`npx tsx scripts/youtube-thumb-ab-test.ts due\`.`,
    ].join("\n");
  }
  if (rec.status === "read" && rec.result) {
    return [head, "", `Resultado lido em ${rec.result.read_at}: vencedora **${rec.result.winner === "none" ? "nenhuma" : VARIANT_LABEL[rec.result.winner]}**. ${rec.result.detail}`].join("\n");
  }
  return [head, "", `Teste ${rec.status === "pending" ? "pendente" : "não aplicado"}: ${rec.reason ?? "sem motivo registrado"}. Capas preparadas: ${capas}.`].join("\n");
}
