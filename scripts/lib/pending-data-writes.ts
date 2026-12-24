/**
 * scripts/lib/pending-data-writes.ts (#12026, #12034)
 *
 * Parser da seção `## Escrita pendente em \`data/\` (#11780)` do corpo de uma
 * PR — o formato do item 35 de `context/overnight-dispatch-rules.md`: o
 * implementador não grava no `data/` real a partir do worktree e declara a
 * escrita no corpo, uma linha de lista por arquivo; quem mergeia aplica
 * depois do merge.
 *
 * Dois consumidores mecânicos, para a escrita não depender de memória:
 * - o trem de merge (#12026, `run-merge-train.ts`): o PR que mergeia é o
 *   PR-trem descartável e as PRs originais terminam FECHADAS, então o corpo
 *   da PR mergeada não traz a seção. O trem coleta as seções das originais,
 *   replica no corpo do PR-trem e imprime no fim do run.
 * - o `hermes/scripts/continuo-pr-review.sh` (#12034): depois de um merge
 *   confirmado, `register-pending-data-writes.ts` abre uma issue de alarme
 *   com as linhas pendentes.
 *
 * Só leitura de texto: nada aqui grava em `data/`. O formato da linha é
 * prosa ("chave de X para Y", ou o conteúdo inteiro de um arquivo novo), sem
 * gramática que permita aplicar a escrita sem julgamento — por isso o
 * consumidor registra e mostra, nunca aplica sozinho.
 */

import { posix } from "node:path";

/** Título da seção: `##`/`###`, "Escrita pendente em", `data/` com ou sem
 * crase, sufixo livre (o `(#11780)` do formato canônico é opcional aqui). */
const HEADING_RE = /^ {0,3}#{2,3}[ \t]+Escrita pendente em[ \t]+`?data\/`?/i;
/** Qualquer heading ATX — fecha a seção quando tem nível <= ao do título. */
const ANY_HEADING_RE = /^ {0,3}(#{1,6})[ \t]+/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const LIST_ITEM_RE = /^[ \t]*[-*+][ \t]+(.*\S)[ \t]*$/;
/** Conteúdo de cada code span da linha. */
const CODE_SPAN_RE = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
/** Pastas/arquivos de `data/` que uma linha de PR nunca pode mandar gravar. */
const SENSITIVE_SEGMENT_RE = /^\.|credential|^sessions$|^auditoria-seguranca$/i;
/** Cabeçalho por PR do bloco agregado (`buildAggregatedPendingDataWritesSection`). */
const AGGREGATE_HEADER_RE = /^PR #\d+:$/;

/** Code span que é comando, não caminho: o parser não aprova comando vindo de corpo de PR. */
const COMMAND_RE = /^(?:\w+=\S*\s+)*(?:npx|npm|node|tsx|bash|sh|zsh|python3?|git|gh|curl|wget|rm|mv|cp|tee|sed|rsync|ln|chmod|dd)\s/;
/** Começo de destino fora de `data/`. Rota de site (`/painel/x`) fica de fora de propósito. */
const OUTSIDE_PREFIX_RE =
  /^(?:~|\.[\\/]|[A-Za-z]:[\\/]|\\|\/(?:bin|boot|dev|etc|home|lib|media|mnt|opt|proc|root|run|sbin|srv|tmp|usr|var|Users)(?:\/|$)|\.(?:claude|config|env|git|github|ssh|bashrc|profile)(?:[\\/.]|$)|(?:context|docs|hermes|scripts|seed|test|workers)\/)/;
/** Span de um só token com extensão de arquivo (URL com esquema não conta). */
const OUTSIDE_FILE_RE = /^(?!\w+:\/\/)\S+\.(?:json|jsonl|md|ts|js|mjs|cjs|ya?ml|env|toml|txt|csv|sh|py|html)$/i;
/** O aviso de `formatPendingDataWrite`, relido no corpo do PR-trem. */
const REFUSED_PREFIX_RE = /^RECUSADA, não aplicar \(([^)]+)\): (.*)$/;

/** Caminho declarado na linha, ou o motivo da recusa (#16739). Só texto: não segue symlink. */
function checkDeclaredPath(text: string): { path: string | null; refusal: string | null } {
  const refuse = (refusal: string) => ({ path: null, refusal });
  const spans = [...text.matchAll(CODE_SPAN_RE)].map((m) => m[2].trim());
  if (spans.some((s) => COMMAND_RE.test(s))) return refuse("comando em crase, não caminho");
  if (spans.some((s) => s.split(/[\\/]/).includes(".."))) return refuse("caminho com `..`");
  let path: string | null = null;
  for (const span of spans) {
    const normalized = posix.normalize(span);
    if (!normalized.startsWith("data/")) {
      if (OUTSIDE_PREFIX_RE.test(span) || OUTSIDE_FILE_RE.test(span)) return refuse("caminho fora de `data/`");
      continue;
    }
    if (span.includes("\\")) return refuse("caminho com barra invertida");
    const segments = normalized.split("/").slice(1).filter(Boolean);
    if (segments.length === 0) return refuse("a pasta `data/` inteira");
    if (segments.some((s) => SENSITIVE_SEGMENT_RE.test(s))) return refuse("arquivo ou pasta sensível de `data/`");
    path ??= normalized;
  }
  return path ? { path, refusal: null } : refuse("sem caminho `data/...` em crase");
}

export interface PendingDataWrite {
  /** Texto do item de lista, sem o marcador `- ` (como o coordenador o lê). */
  readonly line: string;
  /** Caminho `data/...` citado em crase na linha; `null` quando recusada. */
  readonly path: string | null;
  /** Por que a linha não deve ser aplicada (#16739); `null` = caminho aceito. */
  readonly refusal: string | null;
}

/** A linha como sai para quem vai aplicar: recusada leva o aviso na frente. */
export function formatPendingDataWrite(w: PendingDataWrite): string {
  return w.refusal ? `RECUSADA, não aplicar (${w.refusal}): ${w.line}` : w.line;
}

export interface PendingDataWritesSection {
  /** A seção existe no corpo (mesmo vazia). */
  readonly present: boolean;
  /** Itens de lista da seção, na ordem em que aparecem. */
  readonly writes: readonly PendingDataWrite[];
}

/**
 * Pura — extrai a seção `Escrita pendente em data/` do corpo de uma PR.
 *
 * - Título dentro de bloco de código cercado ou de comentário HTML não conta
 *   (é citação do formato, ex.: um corpo que reproduz o item 35).
 * - A seção vai até o próximo heading de nível <= ao do título, ou o fim.
 * - Só itens de lista contam; prosa solta na seção é ignorada. Item de lista
 *   dentro de cerca, na seção, também é ignorado.
 * - Mais de uma seção no corpo: os itens são concatenados.
 *
 * `present: false` quando não há título; `present: true, writes: []` quando
 * o título existe sem itens (o consumidor decide se isso é sinal).
 */
export function extractPendingDataWrites(body: string): PendingDataWritesSection {
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  const writes: PendingDataWrite[] = [];
  let present = false;
  let sectionLevel: number | null = null;
  let fence: { ch: string; len: number } | null = null;

  for (const line of lines) {
    const fm = FENCE_RE.exec(line);
    if (fence) {
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len && line.trim() === fm[1]) fence = null;
      continue;
    }
    if (fm) {
      fence = { ch: fm[1][0], len: fm[1].length };
      continue;
    }

    if (HEADING_RE.test(line)) {
      present = true;
      sectionLevel = (ANY_HEADING_RE.exec(line) as RegExpExecArray)[1].length;
      continue;
    }
    const hm = ANY_HEADING_RE.exec(line);
    if (hm && sectionLevel !== null && hm[1].length <= sectionLevel) {
      sectionLevel = null;
      continue;
    }
    if (sectionLevel === null) continue;

    const item = LIST_ITEM_RE.exec(line);
    if (!item) continue;
    const text = item[1];
    if (AGGREGATE_HEADER_RE.test(text)) continue;
    const refused = REFUSED_PREFIX_RE.exec(text);
    writes.push(refused ? { line: refused[2], path: null, refusal: refused[1] } : { line: text, ...checkDeclaredPath(text) });
  }

  return { present, writes };
}

/** Escrita pendente de uma PR específica (agregação do trem, alarme do contínuo). */
export interface PrPendingDataWrites {
  readonly pr: number;
  readonly writes: readonly PendingDataWrite[];
}

/** Título canônico da seção (item 35) — reusado ao replicar no PR-trem. */
export const PENDING_DATA_WRITES_HEADING = "## Escrita pendente em `data/` (#11780)";

/**
 * Pura — a seção agregada para o corpo de uma PR que junta outras (o PR-trem,
 * #12026): mesmo título do item 35, um sub-bloco por PR de origem. String
 * vazia quando nenhuma PR declarou escrita — o corpo fica como antes.
 */
export function buildAggregatedPendingDataWritesSection(perPr: readonly PrPendingDataWrites[]): string {
  const withWrites = perPr.filter((p) => p.writes.length > 0);
  if (withWrites.length === 0) return "";
  const blocks = withWrites.map((p) => [`- PR #${p.pr}:`, ...p.writes.map((w) => `  - ${formatPendingDataWrite(w)}`)].join("\n"));
  return (
    `${PENDING_DATA_WRITES_HEADING}\n\n` +
    "Agregado das PRs do lote (#12026). Aplicar no checkout principal, depois do merge deste PR-trem, cada linha que não esteja marcada como RECUSADA.\n\n" +
    `${blocks.join("\n")}`
  );
}
