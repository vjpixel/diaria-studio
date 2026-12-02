/**
 * run-log-segments.ts (#14560, continuação da #14525) — rotação por tamanho do
 * `data/run-log.jsonl` e leitura do histórico inteiro (segmentos + ativo).
 *
 * Por que existe: o Drive for desktop não sincroniza por diferença. Cada
 * append relê e reenvia o arquivo inteiro, e o run-log tinha 14,6 MB sem
 * rotação nenhuma (#14525). Com o arquivo ativo limitado a ~2 MB, cada append
 * custa no máximo isso.
 *
 * Layout (decisão: o arquivo ATIVO não muda de lugar):
 *   - ativo: o path de sempre (`platform.config.json > logging.path`, default
 *     `data/run-log.jsonl`). Todo escritor que já existe (hooks, CLI,
 *     `logEvent`, appends crus) continua gravando nele sem mudança.
 *   - segmentos: `{dir do ativo}/{stem}-segments/{stem}.{AAAAMMDDTHHMMSSmmmZ}-{pid}.jsonl`,
 *     ex. `data/run-log-segments/run-log.20261201T182600123Z-4242.jsonl`.
 *     Ficam dentro de `data/` (os logs continuam no Drive, decisão do editor
 *     de 01/12 na #14525) e o nome começa com `run-log`, então casam o mesmo
 *     padrão `run-log*.jsonl` de `data-sync-exclusions.ts` que o ativo.
 *     Subpasta, e não irmãos em `data/`, porque `run-log-*.jsonl` na raiz de
 *     `data/` é lido como cópia de conflito do sync
 *     (`audience-profile-staleness-alarm.ts#selectRunLogFiles`).
 *
 * O carimbo no nome é o instante da ROTAÇÃO: todo evento de um segmento foi
 * gravado antes dele. Ordem lexicográfica dos nomes = ordem cronológica, e o
 * ativo vem sempre por último.
 *
 * Teto: `rotateRunLogIfNeeded` roda antes do append e move o ativo para um
 * segmento quando `tamanho atual + evento novo` passaria do teto. Com um
 * escritor por vez o segmento nunca passa do teto, salvo um evento sozinho
 * maior que ele. Com escritores concorrentes, cada um pode acrescentar o seu
 * evento depois da checagem do outro, e quem encontra o lock ocupado grava
 * sem rotacionar, então o ativo passa do teto pelo que foi gravado enquanto o
 * dono do lock trabalhava (pouco, mas sem limite fixo). Escritores que não chamam a rotação (hooks em `.claude/`)
 * só acrescentam ao ativo; a próxima chamada de `logEvent` ou `log-event.ts`
 * rotaciona. O arquivo legado (14,6 MB antes da #14560) vira um segmento
 * único na primeira rotação, acima do teto por construção.
 *
 * Concorrência: a rotação é um `rename` (atômico no mesmo volume) sob um
 * lock exclusivo (`.rotate.lock`, `open wx`). Quem não pega o lock pula a
 * rotação e apenas faz o append; a próxima chamada tenta de novo. Um
 * `rename` que falha (Windows com o arquivo aberto por outro processo,
 * `EPERM`/`EBUSY`) também só pula a rotação. Nada disso lança: logging nunca
 * derruba o stage (#8634).
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** Teto do arquivo ativo (~2 MB, #14560). */
export const RUN_LOG_SEGMENT_MAX_BYTES = 2 * 1024 * 1024;

/** Lock de rotação mais velho que isso é de um processo que morreu no meio. */
export const RUN_LOG_ROTATE_LOCK_STALE_MS = 60_000;

const SEGMENT_STAMP_RE = /^(\d{8}T\d{9}Z)(?:-[A-Za-z0-9]+)?$/;

function stemOf(logPath: string): string {
  return basename(logPath).replace(/\.jsonl$/i, "");
}

/** Diretório dos segmentos de um run-log (`data/run-log.jsonl` → `data/run-log-segments`). */
export function runLogSegmentsDir(logPath: string): string {
  return join(dirname(logPath), `${stemOf(logPath)}-segments`);
}

/** `2026-12-01T18:26:00.123Z` → `20261201T182600123Z` (largura fixa, ordena como texto). */
export function compactStamp(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, "");
}

/** Pure: nome do segmento criado por uma rotação em `now`. */
export function segmentFileName(logPath: string, now: Date, tag: string | number = process.pid): string {
  return `${stemOf(logPath)}.${compactStamp(now)}-${tag}.jsonl`;
}

/**
 * Pure: instante da rotação codificado no nome do segmento, em ms. `null` se o
 * nome não é de um segmento deste run-log.
 */
export function segmentRotatedAtMs(logPath: string, fileName: string): number | null {
  const prefix = `${stemOf(logPath)}.`;
  if (!fileName.startsWith(prefix) || !fileName.endsWith(".jsonl")) return null;
  const middle = fileName.slice(prefix.length, -".jsonl".length);
  const m = SEGMENT_STAMP_RE.exec(middle);
  if (!m) return null;
  const s = m[1];
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}.${s.slice(15, 18)}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export interface ListRunLogOptions {
  /**
   * Pula segmentos rotacionados antes deste instante (ms). Um segmento só tem
   * eventos anteriores à própria rotação, então nenhum evento >= `sinceMs` se
   * perde. Ausente = histórico inteiro.
   */
  sinceMs?: number;
}

/** Segmentos arquivados (sem o ativo), do mais velho ao mais novo. */
export function listRunLogSegments(logPath: string, opts: ListRunLogOptions = {}): string[] {
  const dir = runLogSegmentsDir(logPath);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => ({ name, at: segmentRotatedAtMs(logPath, name) }))
    .filter((e): e is { name: string; at: number } => e.at !== null)
    .filter((e) => opts.sinceMs === undefined || e.at >= opts.sinceMs)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((e) => join(dir, e.name));
}

/** Todos os arquivos do run-log em ordem cronológica: segmentos e, por último, o ativo (se existir). */
export function listRunLogFiles(logPath: string, opts: ListRunLogOptions = {}): string[] {
  const files = listRunLogSegments(logPath, opts);
  if (existsSync(logPath)) files.push(logPath);
  return files;
}

/**
 * Identidade do arquivo ativo (inode + criação), `null` se ele não existe.
 * Rotação é um `rename`: o arquivo antigo leva o inode para o segmento e o
 * próximo append cria um ativo novo, com outro inode. `birthtimeMs` cobre a
 * plataforma que devolve `ino` 0.
 */
function activeIdentity(logPath: string): string | null {
  try {
    const st = statSync(logPath);
    return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
  } catch {
    return null;
  }
}

/** Deps de teste de `readRunLogText`. */
export interface ReadRunLogDeps {
  /** Leitura de um arquivo (default `readFileSync(p, "utf8")`). */
  readFile?: (p: string) => string;
}

function readRunLogTextOnce(
  logPath: string,
  opts: ListRunLogOptions,
  readFile: (p: string) => string,
): string {
  const parts: string[] = [];
  for (const file of listRunLogFiles(logPath, opts)) {
    let text: string;
    try {
      text = readFile(file);
    } catch {
      continue;
    }
    if (text.length === 0) continue;
    parts.push(text.endsWith("\n") ? text : text + "\n");
  }
  return parts.join("");
}

/**
 * Texto do run-log inteiro (segmentos + ativo), na ordem em que foi gravado.
 * Substitui `readFileSync(logPath, "utf8")` nos leitores de histórico.
 *
 * Rotação concorrente (#14656): a listagem dos segmentos é um retrato. Se
 * outro processo rotaciona depois dela, o segmento novo fica fora da lista e
 * o ativo lido já é o arquivo novo, quase vazio: até ~2 MB dos eventos mais
 * recentes sumiriam da leitura. Por isso a identidade do ativo é guardada
 * ANTES de listar e conferida depois de ler; se ela mudou (o ativo sumiu,
 * apareceu ou é outro arquivo), a leitura inteira é refeita uma vez. Uma
 * segunda rotação dentro da releitura (~2 MB de append no meio) não é
 * tratada. Arquivo que falha na leitura é pulado. Devolve `""` quando não há
 * nada, como um arquivo vazio.
 */
export function readRunLogText(
  logPath: string,
  opts: ListRunLogOptions = {},
  deps: ReadRunLogDeps = {},
): string {
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const before = activeIdentity(logPath);
  const text = readRunLogTextOnce(logPath, opts, readFile);
  if (activeIdentity(logPath) === before) return text;
  return readRunLogTextOnce(logPath, opts, readFile);
}

/**
 * `readRunLogText(...).split("\n")` — a forma que a maioria dos leitores já
 * usa. Sem arquivo nenhum devolve `[]`, como o `existsSync ? ... : []` que
 * ela substitui.
 */
export function readRunLogLines(logPath: string, opts: ListRunLogOptions = {}): string[] {
  const text = readRunLogText(logPath, opts);
  return text === "" ? [] : text.split("\n");
}

/** `existsSync` sobre o histórico: `true` se o ativo ou algum segmento existe. */
export function runLogExists(logPath: string): boolean {
  return existsSync(logPath) || listRunLogSegments(logPath).length > 0;
}

export interface RotateDeps {
  now?: Date;
  maxBytes?: number;
  /** Tag do nome do segmento (default: pid). Injetável para teste. */
  tag?: string | number;
  statSize?: (p: string) => number | null;
  rename?: (from: string, to: string) => void;
}

export interface RotateResult {
  rotated: boolean;
  segmentPath?: string;
  /** Motivo de não ter rotacionado, para teste e diagnóstico. */
  reason?: "below-cap" | "missing" | "locked" | "rename-failed" | "empty";
}

function defaultStatSize(p: string): number | null {
  try {
    return statSync(p).size;
  } catch {
    return null;
  }
}

function acquireLock(lockPath: string, nowMs: number): number | null {
  try {
    return openSync(lockPath, "wx");
  } catch {
    // Lock velho: processo morreu entre o open e o unlink. Remove e tenta 1x.
    try {
      const age = nowMs - statSync(lockPath).mtimeMs;
      if (age > RUN_LOG_ROTATE_LOCK_STALE_MS) {
        unlinkSync(lockPath);
        return openSync(lockPath, "wx");
      }
    } catch {
      // outro processo ganhou a corrida ou o lock sumiu: pula esta rotação
    }
    return null;
  }
}

/**
 * Carimbo da rotação, lido SOB o lock: estritamente depois do segmento mais
 * novo que já existe. A ordem de leitura é a ordem dos nomes, então o carimbo
 * tem de crescer a cada rotação. Duas armadilhas que isso fecha (#14560, CI
 * da PR #14600): (1) carimbo lido antes do lock deixa um processo que esperou
 * nomear o segmento mais novo com um instante anterior ao do segmento que o
 * outro acabou de criar, e as linhas do mesmo escritor saem fora de ordem;
 * (2) duas rotações no mesmo milissegundo seriam ordenadas pelo pid, que não
 * é cronológico. Empurrar 1 ms para frente mantém o invariante do `sinceMs`
 * (todo evento do segmento é anterior ao carimbo).
 */
function rotationStamp(logPath: string, now: Date): Date {
  const segs = listRunLogSegments(logPath);
  if (segs.length === 0) return now;
  const lastMs = segmentRotatedAtMs(logPath, basename(segs[segs.length - 1]));
  if (lastMs === null || now.getTime() > lastMs) return now;
  return new Date(lastMs + 1);
}

/**
 * Move o ativo para um segmento quando `tamanho + incomingBytes` passaria de
 * `maxBytes`. Chamar ANTES do append. Nunca lança.
 */
export function rotateRunLogIfNeeded(
  logPath: string,
  incomingBytes: number,
  deps: RotateDeps = {},
): RotateResult {
  const maxBytes = deps.maxBytes ?? RUN_LOG_SEGMENT_MAX_BYTES;
  const statSize = deps.statSize ?? defaultStatSize;
  const size = statSize(logPath);
  if (size === null) return { rotated: false, reason: "missing" };
  if (size === 0) return { rotated: false, reason: "empty" };
  if (size + incomingBytes <= maxBytes) return { rotated: false, reason: "below-cap" };

  const dir = runLogSegmentsDir(logPath);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return { rotated: false, reason: "rename-failed" };
  }
  const lockPath = join(dir, ".rotate.lock");
  const fd = acquireLock(lockPath, (deps.now ?? new Date()).getTime());
  if (fd === null) return { rotated: false, reason: "locked" };
  try {
    // Rechecagem sob o lock: outro processo pode ter rotacionado entre o
    // stat acima e o lock, e aí o ativo já é o arquivo novo e pequeno.
    const again = statSize(logPath);
    if (again === null) return { rotated: false, reason: "missing" };
    if (again === 0) return { rotated: false, reason: "empty" };
    if (again + incomingBytes <= maxBytes) return { rotated: false, reason: "below-cap" };
    const now = rotationStamp(logPath, deps.now ?? new Date());
    let target = join(dir, segmentFileName(logPath, now, deps.tag ?? process.pid));
    // Nunca sobrescrever: no POSIX o rename substitui o destino em silêncio.
    for (let i = 1; existsSync(target); i++) {
      target = join(dir, segmentFileName(logPath, now, `${deps.tag ?? process.pid}n${i}`));
    }
    try {
      (deps.rename ?? renameSync)(logPath, target);
    } catch {
      return { rotated: false, reason: "rename-failed" };
    }
    return { rotated: true, segmentPath: target };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // no-op
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // no-op
    }
  }
}
