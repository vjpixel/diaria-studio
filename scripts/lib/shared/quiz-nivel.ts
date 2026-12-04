/**
 * scripts/lib/shared/quiz-nivel.ts
 *
 * Registro dos resultados do quiz "Qual seu nível no Claude?"
 * (`/quiz/nivel-claude`, porta de entrada da aula gratuita de 17/12/2026 do
 * curso Delegue ao Claude). Pedido do editor em 04/12/2026: gravar o nível de
 * quem fez, com data e hora, e marcar à parte os testes do próprio editor.
 *
 * A página manda `POST /quiz/nivel-claude/resultado` ao mostrar cada
 * resultado (inclusive o das rodadas extras). Nada pessoal é gravado: o
 * registro é montado por ALLOWLIST (nível, acertos, total, rodada, um id de
 * sessão aleatório gerado no navegador e a marca de teste do editor). A data
 * e a hora são as do servidor, não as do navegador.
 *
 * A marca `dono` vem da própria página (o editor abre uma vez
 * `/quiz/nivel-claude?teste=1`, que marca aquele navegador). Qualquer pessoa
 * que descubra o parâmetro pode marcar o próprio navegador: a marca só serve
 * para separar os testes do editor na leitura, não é autenticação.
 *
 * Miolo PURO (validação, chave do KV, leitura de um período): testável sem
 * `Request`/`Env`. Mesmo desenho do `hotmart-abandono.ts` (#10082): KV
 * `CURSOS_SUBSCRIBERS` com prefixo próprio, registro também como metadata,
 * leitura por dia listando um prefixo.
 */

import { brtDay, type AbandonoKvReader } from "./hotmart-abandono.ts";

export const QUIZ_NIVEL_PAGE_PATH = "/quiz/nivel-claude";
export const QUIZ_NIVEL_RESULTADO_PATH = "/quiz/nivel-claude/resultado";
export const QUIZ_NIVEL_RESULTADOS_PATH = "/quiz/nivel-claude/resultados";

/** Chave completa: `quiz:nivel-claude:{AAAA-MM-DD}:{ms}-{aleatório}`. */
export const QUIZ_NIVEL_KV_PREFIX = "quiz:nivel-claude:";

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
  /** 1 conversa, 2 método, 3 delegação. */
  nivel: 1 | 2 | 3;
  acertos: number;
  total: number;
  /** 1 na primeira rodada; 2, 3… nas rodadas extras da mesma sessão. */
  rodada: number;
  /** Id aleatório gerado pelo navegador a cada "Começar"; agrupa as rodadas. */
  sessao: string;
  /** Teste do editor (navegador marcado com `?teste=1`). */
  dono: boolean;
}

const SESSAO_RE = /^[a-z0-9]{8,32}$/;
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
  if (taxa <= 3 / 8) return 1;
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
  const { nivel, acertos, total, rodada, sessao, dono } = o;
  if (!isInt(total) || total < 1 || total > 100) return { ok: false, reason: "invalid_body" };
  if (!isInt(acertos) || acertos < 0 || acertos > total) return { ok: false, reason: "invalid_body" };
  if (!isInt(rodada) || rodada < 1 || rodada > 20) return { ok: false, reason: "invalid_body" };
  if (typeof sessao !== "string" || !SESSAO_RE.test(sessao)) return { ok: false, reason: "invalid_body" };
  if (typeof dono !== "boolean") return { ok: false, reason: "invalid_body" };
  if (nivel !== nivelPorAcertos(acertos, total)) return { ok: false, reason: "invalid_body" };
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
    },
  };
}

export function quizNivelKvKey(record: QuizNivelRecord, sufixo: string): string {
  return `${QUIZ_NIVEL_KV_PREFIX}${record.dia}:${Date.parse(record.criado_em)}-${sufixo}`;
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
