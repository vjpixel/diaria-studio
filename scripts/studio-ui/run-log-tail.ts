/**
 * run-log-tail.ts (#3555)
 *
 * Leitura + watch incremental de `data/run-log.jsonl` (path resolvido via
 * `scripts/lib/run-log.ts` — mesmo helper usado por `logEvent`, respeita
 * `platform.config.json > logging.path`). Alimenta `GET /api/events` (SSE):
 * tail inicial no connect + push de linhas novas conforme são appendadas.
 *
 * Duas camadas de detecção de mudança, deliberadamente redundantes:
 *   1. `fs.watch` no diretório-pai — reação quase instantânea na maioria dos
 *      setups.
 *   2. Polling de baixa frequência (default 1s, ajustável) — rede de
 *      segurança. `data/` é uma directory junction pro Google Drive (ver
 *      CLAUDE.md § Setup) e o comportamento de `fs.watch` sobre junctions /
 *      pastas sincronizadas varia por SO e client de sync; nunca confiar
 *      só nele pra um requisito de latência (#3555 aceite: "<2s").
 *
 * Tudo aqui é testável sem subir um servidor HTTP: `readNewRunLogEvents` é
 * uma função pura de leitura por offset; `watchRunLogAppends` aceita
 * `pollIntervalMs` injetável pra testes rápidos.
 */

import {
  existsSync,
  readFileSync,
  statSync,
  openSync,
  readSync,
  closeSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { dirname, basename } from "node:path";
import { listRunLogSegments } from "../lib/run-log-segments.ts";

/** Parseia um chunk de texto JSONL em objetos, ignorando linhas em branco e malformadas. */
function parseJsonlChunk(chunk: string): unknown[] {
  return chunk
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e !== null);
}

function nonEmptyLines(path: string): string[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

/**
 * Lê as últimas `n` linhas válidas de um JSONL (usado no tail inicial do SSE).
 * Desde o #14560 o run-log rotaciona: logo depois de uma rotação o ativo tem
 * poucas linhas, então o tail completa com o fim dos segmentos
 * (`run-log-segments/`), do mais novo para o mais velho.
 */
export function tailJsonl(logPath: string, n: number): unknown[] {
  let lines = existsSync(logPath) ? nonEmptyLines(logPath) : [];
  if (lines.length < n) {
    const segments = listRunLogSegments(logPath);
    for (let i = segments.length - 1; i >= 0 && lines.length < n; i--) {
      lines = [...nonEmptyLines(segments[i]), ...lines];
    }
  }
  if (lines.length === 0) return [];
  return parseJsonlChunk(lines.slice(-n).join("\n"));
}

export interface ReadResult {
  events: unknown[];
  newSize: number;
  /** Inode do ativo lido agora (0 quando o FS não informa). Passar de volta como `lastIno`. */
  ino?: number;
}

/** Bytes de `path` a partir de `from` até o fim, como texto. `null` se não deu pra ler. */
function readFrom(path: string, from: number, size: number): string | null {
  const len = size - from;
  if (len <= 0) return "";
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, from);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Segmento em que o ativo lido por último virou após uma rotação (#14560):
 * o de mesmo inode quando o FS informa inode, senão o segmento mais novo, se
 * for grande o bastante para conter o que já foi lido.
 */
function findRotatedSegment(logPath: string, lastSize: number, lastIno: number): { path: string; size: number } | null {
  const segments = listRunLogSegments(logPath);
  for (let i = segments.length - 1; i >= 0; i--) {
    let st: { size: number; ino: number };
    try {
      st = statSync(segments[i]);
    } catch {
      continue;
    }
    if (lastIno !== 0) {
      if (st.ino === lastIno) return { path: segments[i], size: st.size };
      continue;
    }
    // Sem inode: só o mais novo é candidato.
    return st.size >= lastSize ? { path: segments[i], size: st.size } : null;
  }
  return null;
}

/**
 * Lê o que foi appendado a `logPath` desde `lastSize` bytes.
 *
 * Rotação (#14560): quando o ativo foi movido para `run-log-segments/` (inode
 * diferente do `lastIno`, ou arquivo menor que `lastSize`), lê o resto do
 * segmento a partir de `lastSize` e depois o ativo novo desde o byte 0, para
 * não perder as linhas gravadas entre a última leitura e a rotação. Sem
 * segmento correspondente (truncamento externo), reinicia do byte 0 — nunca
 * lança por causa disso, apenas relê o que existe.
 */
export function readNewRunLogEvents(logPath: string, lastSize: number, lastIno = 0): ReadResult {
  if (!existsSync(logPath)) {
    // Janela entre o rename da rotação e o próximo append: o ativo some. Lê
    // agora o resto do segmento e recomeça do zero (sem inode) no ativo novo.
    const seg = lastSize > 0 ? findRotatedSegment(logPath, lastSize, lastIno) : null;
    const rest = seg ? readFrom(seg.path, lastSize, seg.size) ?? "" : "";
    return { events: parseJsonlChunk(rest), newSize: 0, ino: 0 };
  }
  let size: number;
  let ino: number;
  try {
    const st = statSync(logPath);
    size = st.size;
    ino = st.ino;
  } catch {
    return { events: [], newSize: lastSize, ino: lastIno };
  }
  const replaced = (lastIno !== 0 && ino !== 0 && ino !== lastIno) || size < lastSize;
  let prefix = "";
  let from = lastSize;
  if (replaced) {
    from = 0;
    const seg = lastSize > 0 ? findRotatedSegment(logPath, lastSize, lastIno) : null;
    if (seg) prefix = readFrom(seg.path, lastSize, seg.size) ?? "";
  }
  if (size === from && prefix === "") return { events: [], newSize: size, ino };

  const text = readFrom(logPath, from, size);
  if (text === null) return { events: parseJsonlChunk(prefix), newSize: from, ino };
  return { events: parseJsonlChunk(prefix + text), newSize: size, ino };
}

export interface RunLogWatchHandle {
  close: () => void;
}

/**
 * Observa `logPath` e chama `onEvents` com o array de eventos novos sempre
 * que o arquivo cresce. `startSize` permite ao caller decidir se quer
 * incluir eventos já existentes no primeiro disparo (passe `0`) ou só
 * eventos futuros (passe o tamanho atual, o default).
 */
export function watchRunLogAppends(
  logPath: string,
  onEvents: (events: unknown[]) => void,
  opts: { pollIntervalMs?: number; startSize?: number } = {},
): RunLogWatchHandle {
  let lastSize = opts.startSize ?? (existsSync(logPath) ? statSync(logPath).size : 0);
  let lastIno = 0;
  try {
    lastIno = existsSync(logPath) ? statSync(logPath).ino : 0;
  } catch {
    lastIno = 0;
  }

  const poll = () => {
    const { events, newSize, ino } = readNewRunLogEvents(logPath, lastSize, lastIno);
    lastSize = newSize;
    lastIno = ino ?? 0;
    if (events.length > 0) onEvents(events);
  };

  let watcher: FSWatcher | null = null;
  try {
    const dir = dirname(logPath);
    const target = basename(logPath);
    if (existsSync(dir)) {
      watcher = watch(dir, (_eventType, filename) => {
        if (filename && filename !== target) return;
        poll();
      });
      watcher.on("error", () => {
        // fs.watch pode falhar mid-stream (ex: dir removido) — o polling
        // de baixa frequência abaixo continua cobrindo.
      });
    }
  } catch {
    watcher = null;
  }

  const interval = setInterval(poll, opts.pollIntervalMs ?? 1000);

  return {
    close: () => {
      clearInterval(interval);
      try {
        watcher?.close();
      } catch {
        // no-op
      }
    },
  };
}
