/**
 * scripts/lib/shared/quiz-nivel.ts
 *
 * Registro dos resultados do quiz "Qual seu nível no uso de chatbots de IA?"
 * (`/quiz/nivel-ia`, porta de entrada da aula gratuita de 17/12/2026 do
 * curso Delegue ao Claude). Pedido do editor em 04/12/2026: gravar o nível de
 * quem fez, com data e hora, e marcar à parte os testes do próprio editor.
 *
 * A página manda `POST /quiz/nivel-ia/resultado` ao mostrar cada
 * resultado (inclusive o das rodadas extras). Nada pessoal é gravado: o
 * registro é montado por ALLOWLIST (nível, acertos, total, rodada, um id de
 * sessão aleatório gerado no navegador, a marca de teste do editor e, desde
 * 05/12/2026, a autoavaliação e as respostas da rodada; desde 07/12/2026,
 * as UTMs da visita e o domínio de onde a pessoa veio). A data
 * e a hora são as do servidor, não as do navegador.
 *
 * A marca `dono` vem da própria página (o editor abre uma vez
 * `/quiz/nivel-ia?teste=1`, que marca aquele navegador). Qualquer pessoa
 * que descubra o parâmetro pode marcar o próprio navegador: a marca só serve
 * para separar os testes do editor na leitura, não é autenticação.
 *
 * Miolo PURO (validação, chave do KV, leitura de um período): testável sem
 * `Request`/`Env`. Mesmo desenho do `hotmart-abandono.ts` (#10082): KV
 * `CURSOS_SUBSCRIBERS` com prefixo próprio, registro também como metadata,
 * leitura por dia listando um prefixo.
 */

import { brtDay, type AbandonoKvReader } from "./hotmart-abandono.ts";

export const QUIZ_NIVEL_RESULTADO_PATH = "/quiz/nivel-ia/resultado";
export const QUIZ_NIVEL_RESULTADOS_PATH = "/quiz/nivel-ia/resultados";
export const QUIZ_NIVEL_CONTAGEM_PATH = "/quiz/nivel-ia/contagem";
/** Primeiro dia com resultados gravados; a contagem soma dele até hoje. */
export const QUIZ_NIVEL_PRIMEIRO_DIA = "2026-12-04";
/** Quanto tempo a contagem calculada é reaproveitada (vjpixel/fluxo-criativo#26). */
export const QUIZ_NIVEL_CONTAGEM_CACHE_SEC = 600;

/** Chave completa: `quiz:nivel-ia:{AAAA-MM-DD}:{sessao}-{rodada}` (desde o
 * #14826; antes, `{ms}-{aleatório}`, que a leitura continua aceitando). */
export const QUIZ_NIVEL_KV_PREFIX = "quiz:nivel-ia:";

/** Única origem aceita no POST (#14826): a página do quiz mora no apex. */
export const QUIZ_NIVEL_ALLOWED_ORIGIN = "https://diar.ia.br";

/** Teto de POSTs aceitos por IP numa janela (#14826). Uma pessoa manda até 3
 * (uma por rodada); o teto folgado cobre quem refaz o quiz e redes que
 * compartilham IP (escritório, operadora). */
export const QUIZ_NIVEL_RATE_LIMIT = 30;
export const QUIZ_NIVEL_RATE_WINDOW_SEC = 3600;

/** Chave do contador de rate limit. Fora do prefixo dos registros, para a
 * leitura por dia não a listar. */
export function quizNivelRateLimitKey(ip: string): string {
  return ip ? `rl:quiz-nivel:${ip}` : "";
}

export type QuizNivelRequestCheck =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 415; reason: "forbidden_origin" | "unsupported_media_type" | "invalid_body" };

/**
 * Checagens baratas do POST antes de ler o corpo (#14826):
 * - `Origin` igual a `QUIZ_NIVEL_ALLOWED_ORIGIN` (o navegador sempre manda
 *   `Origin` num POST de `fetch`; outra página não consegue forjá-lo);
 * - `Content-Type: application/json`, que faz um POST cross-origin exigir
 *   preflight (o Worker não responde CORS, então o navegador barra) em vez
 *   de passar como `text/plain` "simples";
 * - `Content-Length`, quando presente, dentro de `maxBytes` (cada rota passa o seu)
 *   (recusa sem ler o corpo; o teto real continua conferido depois da leitura).
 *
 * Não é autenticação: um script fora do navegador forja os três cabeçalhos.
 * Contra ele valem o rate limit por IP e a chave determinística por sessão.
 */
export function checkQuizNivelRequest(headers: Headers, maxBytes = QUIZ_NIVEL_BODY_MAX_BYTES): QuizNivelRequestCheck {
  if (headers.get("Origin") !== QUIZ_NIVEL_ALLOWED_ORIGIN) {
    return { ok: false, status: 403, reason: "forbidden_origin" };
  }
  const ct = (headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (ct !== "application/json") return { ok: false, status: 415, reason: "unsupported_media_type" };
  const len = headers.get("Content-Length");
  if (len !== null) {
    const n = Number(len);
    if (!Number.isFinite(n) || n < 0 || n > maxBytes) {
      return { ok: false, status: 400, reason: "invalid_body" };
    }
  }
  return { ok: true };
}

/** ~13 meses, como os abandonos. */
export const QUIZ_NIVEL_TTL_SECONDS = 400 * 24 * 60 * 60;

/** Maior corpo aceito no POST, em bytes. O corpo válido tem uns 100. */
export const QUIZ_NIVEL_BODY_MAX_BYTES = 1024;

export const QUIZ_NIVEL_RECORD_VERSION = 1;

export interface QuizNivelRecord {
  v: number;
  /** ISO 8601 (UTC), hora do servidor. */
  criado_em: string;
  /** Dia em Brasília (AAAA-MM-DD). */
  dia: string;
  /** Hora em Brasília (HH:MM). */
  hora: string;
  /** 1 básico, 2 intermediário, 3 avançado. */
  nivel: 1 | 2 | 3;
  acertos: number;
  total: number;
  /** 1 na primeira rodada; 2, 3… nas rodadas extras da mesma sessão. */
  rodada: number;
  /** Id aleatório gerado pelo navegador a cada "Começar"; agrupa as rodadas. */
  sessao: string;
  /** Teste do editor (navegador marcado com `?teste=1`). */
  dono: boolean;
  /** Autoavaliação feita antes da primeira pergunta (1 básico, 2
   * intermediário, 3 avançado). Pedido do editor em 05/12/2026, para medir a
   * dificuldade do teste. Ausente nos registros de antes disso. */
  auto?: 1 | 2 | 3;
  /** Respostas DESTA rodada: [número da pergunta no pool, alternativa
   * escolhida (0 = A … 3 = D), 1 se acertou]. Mede a dificuldade de cada
   * pergunta. Ausente nos registros de antes de 05/12/2026. */
  respostas?: QuizNivelResposta[];
  /** De onde a pessoa veio (pedido do editor em 07/12/2026): as UTMs da
   * visita e, sem UTM, o domínio do `document.referrer`. Só texto curto de
   * campanha, nada pessoal. Ausente nos registros de antes disso. */
  origem?: QuizNivelOrigem;
  /** Id da visita (cookie `_dia_vid`, o mesmo da inscrição e do pixel),
   * pedido do editor em 07/12/2026 (vjpixel/fluxo-criativo#16): liga o
   * resultado do quiz à inscrição feita no mesmo navegador. */
  vid?: string;
}

/** Campos de origem: `src` (utm_source), `meio` (utm_medium), `campanha`
 * (utm_campaign), `conteudo` (utm_content) e `ref` (domínio de onde veio). */
export interface QuizNivelOrigem {
  src?: string;
  meio?: string;
  campanha?: string;
  conteudo?: string;
  ref?: string;
}

const ORIGEM_CAMPOS = ["src", "meio", "campanha", "conteudo", "ref"] as const;
/** Valor de UTM ou domínio: letras, números, `.`, `_`, `-` e `+`, até 60. */
const ORIGEM_RE = /^[A-Za-z0-9._+-]{1,60}$/;

/** Valida a origem por allowlist. `null` se vier com forma errada; campo
 * fora do padrão invalida o corpo (a página só manda valores limpos). */
function parseOrigem(v: unknown): QuizNivelOrigem | null {
  const o = obj(v);
  if (!o) return null;
  const out: QuizNivelOrigem = {};
  for (const k of ORIGEM_CAMPOS) {
    const x = o[k];
    if (x === undefined) continue;
    if (typeof x !== "string" || !ORIGEM_RE.test(x)) return null;
    out[k] = x;
  }
  return Object.keys(out).length ? out : null;
}

export type QuizNivelResposta = [number, number, 0 | 1];

/** Maior número de respostas numa rodada (a página manda até 8). */
export const QUIZ_NIVEL_MAX_RESPOSTAS = 10;

function parseRespostas(v: unknown): QuizNivelResposta[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > QUIZ_NIVEL_MAX_RESPOSTAS) return null;
  const out: QuizNivelResposta[] = [];
  const vistas = new Set<number>();
  for (const r of v) {
    if (!Array.isArray(r) || r.length !== 3) return null;
    const [n, k, ok] = r;
    if (!isInt(n) || n < 1 || n > 999 || vistas.has(n)) return null;
    if (!isInt(k) || k < 0 || k > 3) return null;
    if (ok !== 0 && ok !== 1) return null;
    vistas.add(n);
    out.push([n, k, ok]);
  }
  return out;
}

const isAuto = (v: unknown): v is 1 | 2 | 3 => v === 1 || v === 2 || v === 3;

const SESSAO_RE = /^[a-z0-9]{8,32}$/;
/** Mesmo formato aceito pela página para o `_dia_vid` (#8978). */
const VID_RE = /^[0-9a-fA-F-]{16,64}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HORA_RE = /^\d{2}:\d{2}$/;

function obj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Hora (HH:MM) em Brasília. O Brasil não tem horário de verão desde 2019. */
export function brtHora(ms: number): string {
  return new Date(ms - 3 * 60 * 60 * 1000).toISOString().slice(11, 16);
}

/** Nível pela proporção de acertos, a mesma regra da página. */
export function nivelPorAcertos(acertos: number, total: number): 1 | 2 | 3 {
  const taxa = acertos / total;
  if (taxa <= 4 / 8) return 1;
  if (taxa <= 6 / 8) return 2;
  return 3;
}

export type QuizNivelBuild =
  | { ok: true; record: QuizNivelRecord }
  | { ok: false; reason: "invalid_body" };

/**
 * Valida o corpo do POST e monta o registro. O nível é recalculado pelos
 * acertos e pelo total; o enviado pela página precisa bater com ele, senão o
 * corpo é recusado (evita gravar combinação impossível).
 */
export function buildQuizNivelRecord(body: unknown, nowMs: number): QuizNivelBuild {
  const o = obj(body);
  if (!o) return { ok: false, reason: "invalid_body" };
  const { nivel, acertos, total, rodada, sessao, dono, auto, respostas, origem, vid } = o;
  if (!isInt(total) || total < 1 || total > 100) return { ok: false, reason: "invalid_body" };
  if (!isInt(acertos) || acertos < 0 || acertos > total) return { ok: false, reason: "invalid_body" };
  if (!isInt(rodada) || rodada < 1 || rodada > 20) return { ok: false, reason: "invalid_body" };
  if (typeof sessao !== "string" || !SESSAO_RE.test(sessao)) return { ok: false, reason: "invalid_body" };
  if (typeof dono !== "boolean") return { ok: false, reason: "invalid_body" };
  if (nivel !== nivelPorAcertos(acertos, total)) return { ok: false, reason: "invalid_body" };
  // Campos novos (05/12/2026) são opcionais: a página antiga em cache não manda.
  if (auto !== undefined && !isAuto(auto)) return { ok: false, reason: "invalid_body" };
  let resp: QuizNivelResposta[] | undefined;
  if (respostas !== undefined) {
    const r = parseRespostas(respostas);
    if (!r || r.length > total) return { ok: false, reason: "invalid_body" };
    resp = r;
  }
  let orig: QuizNivelOrigem | undefined;
  if (origem !== undefined) {
    const r = parseOrigem(origem);
    if (!r) return { ok: false, reason: "invalid_body" };
    orig = r;
  }
  if (vid !== undefined && (typeof vid !== "string" || !VID_RE.test(vid))) return { ok: false, reason: "invalid_body" };
  return {
    ok: true,
    record: {
      v: QUIZ_NIVEL_RECORD_VERSION,
      criado_em: new Date(nowMs).toISOString(),
      dia: brtDay(nowMs),
      hora: brtHora(nowMs),
      nivel: nivel as 1 | 2 | 3,
      acertos,
      total,
      rodada,
      sessao,
      dono,
      ...(auto !== undefined ? { auto } : {}),
      ...(resp ? { respostas: resp } : {}),
      ...(orig ? { origem: orig } : {}),
      ...(typeof vid === "string" ? { vid } : {}),
    },
  };
}

/** Chave determinística por sessão e rodada (#14826): o mesmo POST repetido
 * sobrescreve o registro em vez de acumular. */
export function quizNivelKvKey(record: QuizNivelRecord): string {
  return `${QUIZ_NIVEL_KV_PREFIX}${record.dia}:${record.sessao}-${record.rodada}`;
}

/** Forma do id de sessão. O campo `quiz_sessao` do Kit vem de um formulário
 * que o visitante controla: conferir antes de usar. */
export function isQuizNivelSessao(v: unknown): v is string {
  return typeof v === "string" && SESSAO_RE.test(v);
}

/** Mesma regra para o `_dia_vid` lido de um campo do Kit. */
export function isQuizNivelVid(v: unknown): v is string {
  return typeof v === "string" && VID_RE.test(v);
}

/** Sessão de uma chave de registro, inteira; `null` se a chave tem outra forma
 * (inclusive a anterior ao #14826, sem sessão). */
export function quizNivelKeySessao(key: string): string | null {
  return /^quiz:nivel-ia:\d{4}-\d{2}-\d{2}:([a-z0-9]{8,32})-\d+$/.exec(key)?.[1] ?? null;
}

export function quizNivelDayPrefix(dia: string): string {
  return `${QUIZ_NIVEL_KV_PREFIX}${dia}:`;
}

/** Confere a forma de um registro lido do KV e devolve um objeto novo só com
 * os campos da allowlist. `null` se não servir. */
export function parseQuizNivelRecord(x: unknown): QuizNivelRecord | null {
  const o = obj(x);
  if (!o) return null;
  if (typeof o.criado_em !== "string" || !Number.isFinite(Date.parse(o.criado_em))) return null;
  if (typeof o.dia !== "string" || !DAY_RE.test(o.dia)) return null;
  if (typeof o.hora !== "string" || !HORA_RE.test(o.hora)) return null;
  if (o.nivel !== 1 && o.nivel !== 2 && o.nivel !== 3) return null;
  if (!isInt(o.acertos) || !isInt(o.total) || !isInt(o.rodada)) return null;
  if (typeof o.sessao !== "string" || typeof o.dono !== "boolean") return null;
  const resp = o.respostas === undefined ? undefined : parseRespostas(o.respostas);
  const orig = o.origem === undefined ? null : parseOrigem(o.origem);
  return {
    v: QUIZ_NIVEL_RECORD_VERSION,
    criado_em: o.criado_em,
    dia: o.dia,
    hora: o.hora,
    nivel: o.nivel,
    acertos: o.acertos,
    total: o.total,
    rodada: o.rodada,
    sessao: o.sessao,
    dono: o.dono,
    ...(isAuto(o.auto) ? { auto: o.auto } : {}),
    ...(resp ? { respostas: resp } : {}),
    ...(orig ? { origem: orig } : {}),
    ...(typeof o.vid === "string" && VID_RE.test(o.vid) ? { vid: o.vid } : {}),
  };
}

export interface QuizNivelLidos {
  /** Resultados de quem fez o quiz (sem os testes do editor). */
  registros: QuizNivelRecord[];
  /** Testes do editor, à parte. */
  testes_do_dono: QuizNivelRecord[];
  /** Chaves listadas cujo conteúdo não tem a forma de um registro. */
  ignorados: string[];
}

/** Lê os registros dos dias pedidos, separando os testes do editor. Erro do
 * próprio KV sobe para o handler. */
export async function lerQuizNivel(kv: AbandonoKvReader, dias: string[]): Promise<QuizNivelLidos> {
  const todos: QuizNivelRecord[] = [];
  const ignorados: string[] = [];
  for (const dia of dias) {
    let cursor: string | undefined;
    do {
      const page = await kv.list({ prefix: quizNivelDayPrefix(dia), cursor });
      for (const k of page.keys) {
        let candidate: unknown = k.metadata;
        if (!candidate) {
          const raw = await kv.get(k.name);
          if (raw === null) continue;
          try {
            candidate = JSON.parse(raw);
          } catch {
            candidate = null;
          }
        }
        const rec = parseQuizNivelRecord(candidate);
        if (rec) todos.push(rec);
        else ignorados.push(k.name);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  todos.sort((a, b) => a.criado_em.localeCompare(b.criado_em));
  return {
    registros: todos.filter((r) => !r.dono),
    testes_do_dono: todos.filter((r) => r.dono),
    ignorados,
  };
}

/** Respostas e acertos por pergunta do pool, sem os testes do editor. Só o
 * agregado: a página usa as respostas no sorteio (vjpixel/fluxo-criativo#26) e
 * os acertos na dificuldade (vjpixel/fluxo-criativo#28).
 *
 * `resultados` (vjpixel/fluxo-criativo#34): quantas sessões terminaram em cada
 * resultado, pela última rodada de cada sessão (os acertos e o total já somam
 * as rodadas), com a chave `acertos/total/rodadas`. Sem sessão, data nem
 * nenhum outro dado: a página só calcula de quantas pessoas a atual foi melhor. */
export async function contarRespostasQuizNivel(
  kv: AbandonoKvReader,
  nowMs: number,
): Promise<{ contagem: Record<string, number>; acertos: Record<string, number>; resultados: Record<string, number> }> {
  const dias: string[] = [];
  const fim = brtDay(nowMs);
  for (let ms = Date.parse(`${QUIZ_NIVEL_PRIMEIRO_DIA}T12:00:00Z`); ; ms += 24 * 60 * 60 * 1000) {
    const dia = new Date(ms).toISOString().slice(0, 10);
    if (dia > fim) break;
    dias.push(dia);
  }
  const contagem: Record<string, number> = {};
  const acertos: Record<string, number> = {};
  const ultima = new Map<string, QuizNivelRecord>();
  for (const rec of (await lerQuizNivel(kv, dias)).registros) {
    for (const [n, , ok] of rec.respostas ?? []) {
      contagem[n] = (contagem[n] ?? 0) + 1;
      acertos[n] = (acertos[n] ?? 0) + ok;
    }
    const antes = ultima.get(rec.sessao);
    if (!antes || rec.rodada > antes.rodada) ultima.set(rec.sessao, rec);
  }
  const resultados: Record<string, number> = {};
  for (const rec of ultima.values()) {
    if (rec.total < 1) continue;
    const k = `${rec.acertos}/${rec.total}/${rec.rodada}`;
    resultados[k] = (resultados[k] ?? 0) + 1;
  }
  return { contagem, acertos, resultados };
}

// ── Comentário no fim do quiz (#17995) ────────────────────────────────────
//
// Texto livre, opcional e privado (só o editor lê). Registro à parte do
// resultado, com a mesma retenção. Pode trazer dado pessoal: nunca vai para
// log, metadata de chave nem lugar público.

export const QUIZ_NIVEL_COMENTARIO_PATH = "/quiz/nivel-ia/comentario";
/** Chave completa: `quiz:nivel-ia-comentario:{sessao}`. Uma por sessão: o
 * reenvio substitui o anterior (vale o último). Não começa por
 * `QUIZ_NIVEL_KV_PREFIX`, então a leitura dos resultados não a lista. */
export const QUIZ_NIVEL_COMENTARIO_KV_PREFIX = "quiz:nivel-ia-comentario:";
/** Em unidades UTF-16, a mesma conta do `maxlength` do textarea. */
export const QUIZ_NIVEL_COMENTARIO_MAX_CHARS = 1000;
/** Cabe o comentário no teto em UTF-8 (3 bytes por unidade) e os demais campos. */
export const QUIZ_NIVEL_COMENTARIO_BODY_MAX_BYTES = 4096;
/** Contador próprio: comentar não consome o teto do resultado. */
export const QUIZ_NIVEL_COMENTARIO_RATE_LIMIT = 10;

export function quizNivelComentarioRateLimitKey(ip: string): string {
  return ip ? `rl:quiz-nivel-coment:${ip}` : "";
}

export function quizNivelComentarioKvKey(sessao: string): string {
  return `${QUIZ_NIVEL_COMENTARIO_KV_PREFIX}${sessao}`;
}

export interface QuizNivelComentario {
  v: number;
  /** ISO 8601 (UTC), hora do servidor. */
  criado_em: string;
  dia: string;
  hora: string;
  sessao: string;
  nivel: 1 | 2 | 3;
  rodada: number;
  dono: boolean;
  comentario: string;
  /** Id da visita, o mesmo do resultado: localiza no pedido de exclusão. */
  vid?: string;
}

/** Tira os caracteres de controle (menos quebra de linha e tabulação) e as
 * bordas. `\r\n` vira `\n`. */
function limparComentario(v: string): string {
  return v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "").trim();
}

export type QuizNivelComentarioBuild =
  | { ok: true; record: QuizNivelComentario }
  | { ok: false; reason: "invalid_body" | "empty_comment" | "comment_too_long" };

/** Valida o corpo do POST do comentário e monta o registro por allowlist. */
export function buildQuizNivelComentario(body: unknown, nowMs: number): QuizNivelComentarioBuild {
  const o = obj(body);
  const invalid = { ok: false, reason: "invalid_body" } as const;
  if (!o) return invalid;
  const { sessao, nivel, rodada, dono, comentario, vid } = o;
  if (typeof sessao !== "string" || !SESSAO_RE.test(sessao)) return invalid;
  if (!isAuto(nivel)) return invalid;
  if (!isInt(rodada) || rodada < 1 || rodada > 20) return invalid;
  if (typeof dono !== "boolean" || typeof comentario !== "string") return invalid;
  if (vid !== undefined && (typeof vid !== "string" || !VID_RE.test(vid))) return invalid;
  const texto = limparComentario(comentario);
  if (!texto) return { ok: false, reason: "empty_comment" };
  if (texto.length > QUIZ_NIVEL_COMENTARIO_MAX_CHARS) return { ok: false, reason: "comment_too_long" };
  return {
    ok: true,
    record: {
      v: QUIZ_NIVEL_RECORD_VERSION,
      criado_em: new Date(nowMs).toISOString(),
      dia: brtDay(nowMs),
      hora: brtHora(nowMs),
      sessao,
      nivel,
      rodada,
      dono,
      comentario: texto,
      ...(typeof vid === "string" ? { vid } : {}),
    },
  };
}

export function parseQuizNivelComentario(x: unknown): QuizNivelComentario | null {
  const o = obj(x);
  if (!o) return null;
  if (typeof o.criado_em !== "string" || !Number.isFinite(Date.parse(o.criado_em))) return null;
  if (typeof o.dia !== "string" || !DAY_RE.test(o.dia)) return null;
  if (typeof o.hora !== "string" || !HORA_RE.test(o.hora)) return null;
  if (!isAuto(o.nivel) || !isInt(o.rodada)) return null;
  if (typeof o.sessao !== "string" || typeof o.dono !== "boolean" || typeof o.comentario !== "string") return null;
  return {
    v: QUIZ_NIVEL_RECORD_VERSION,
    criado_em: o.criado_em,
    dia: o.dia,
    hora: o.hora,
    sessao: o.sessao,
    nivel: o.nivel,
    rodada: o.rodada,
    dono: o.dono,
    comentario: o.comentario,
    ...(typeof o.vid === "string" && VID_RE.test(o.vid) ? { vid: o.vid } : {}),
  };
}

export interface QuizNivelComentariosLidos {
  comentarios: QuizNivelComentario[];
  comentarios_do_dono: QuizNivelComentario[];
  /** Chaves cujo conteúdo não tem a forma de um comentário. */
  ignorados: string[];
}

/** Lê os comentários dos dias pedidos, separando os testes do editor. A chave
 * não tem a data: o `dia` vai na metadata, para só ler o valor do período
 * (a metadata do KV tem teto de 1024 bytes e nunca leva o texto). */
export async function lerQuizNivelComentarios(kv: AbandonoKvReader, dias: string[]): Promise<QuizNivelComentariosLidos> {
  const periodo = new Set(dias);
  const todos: QuizNivelComentario[] = [];
  const ignorados: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: QUIZ_NIVEL_COMENTARIO_KV_PREFIX, cursor });
    for (const k of page.keys) {
      const dia = obj(k.metadata)?.dia;
      if (typeof dia === "string" && !periodo.has(dia)) continue;
      const raw = await kv.get(k.name);
      if (raw === null) continue;
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        value = null;
      }
      const rec = parseQuizNivelComentario(value);
      if (!rec) ignorados.push(k.name);
      else if (periodo.has(rec.dia)) todos.push(rec);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  todos.sort((a, b) => a.criado_em.localeCompare(b.criado_em));
  return {
    comentarios: todos.filter((r) => !r.dono),
    comentarios_do_dono: todos.filter((r) => r.dono),
    ignorados,
  };
}
