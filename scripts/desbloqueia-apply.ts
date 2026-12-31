#!/usr/bin/env -S npx tsx
/**
 * desbloqueia-apply.ts (#16835) — grava e roteia em lote as respostas do
 * `/diaria-desbloqueia` (Passo 4), a partir de um plano JSON.
 *
 *   npx tsx scripts/desbloqueia-apply.ts --plan plano.json [--dry-run] [--state arquivo] [--session-id ID]
 *
 * ## Plano
 *
 * ```json
 * { "plano": "desbloqueia-AAMMDD-1234",
 *   "itens": [
 *     { "ref": "vjpixel/diaria-studio#12", "action": "decisao",
 *       "threadFile": "/scratch/threads/vjpixel__diaria-studio__12.json",
 *       "pergunta": "…", "resposta": "…", "texto": "…",
 *       "track": "overnight", "reason": "…" } ] }
 * ```
 *
 * - `plano`: id único da rodada. Vai num marcador oculto de cada comentário, e
 *   é o que impede comentar duas vezes ao retomar. Nunca reusar entre rodadas.
 * - `threadFile`: o arquivo do `desbloqueia-scan.ts --dump-threads` que a
 *   sessão leu. Comentário confiável que não está nele é "comentário novo".
 * - `action`:
 *   - `decisao`: `pergunta`, `resposta`; opcionais `texto`, `estadoEsperado`
 *     (`{toggle, enabled}`, #10105) ou `privado: true` (#16401: o teor vai
 *     para `data/decisoes-privadas/`, a issue recebe só o ponteiro). `track`
 *     opcional.
 *   - `adiamento`: `acao`; opcionais `adiamentoMotivo`, `cooldownHoras`.
 *     `track` só no caso "nem eu destravo" (Passo 3, item 5).
 *   - `comentario`: `texto` (revisão, resultado de probe). `track` opcional.
 *   - `rotear`: só `track`.
 * - Roteamento: `track`, `reason`, `motivo`, `until`, `dependsOn`, `origem`,
 *   `sessao`, `clearDecisionLabel`, `overrideDecision`.
 *
 * O plano pode conter teor privado: gravar fora da árvore do checkout.
 *
 * ## Retomada
 *
 * O resultado de cada item vai para `{plano}.estado.json`. Rodar de novo o
 * mesmo plano não toca o que saiu `ok`; o resto é reavaliado, e o comentário
 * já publicado é reconhecido pelo marcador do plano. O marcador (no privado, o
 * registro em `data/`) guarda o hash do conteúdo: mudar o conteúdo depois de
 * publicado falha o item, e a decisão nova vai com outro `plano`. A rota leva
 * um marcador próprio do plano: rota igual de outra rodada não conta como feita.
 *
 * Item barrado (comentário novo, claim, issue fechada) com só um dos dois passos
 * publicado, rota ou comentário, sai `falhou`; com os dois ou nenhum, `pulado`.
 * `decisao` é a exceção (#17341), para a resposta do editor não se perder:
 * - barrada só pela claim de outra sessão: o comentário com o marcador sai e a
 *   issue NÃO é roteada (`gravada-sem-rota`). Rodar o mesmo plano depois de
 *   solta a claim faz o roteamento, sem comentar de novo.
 * - barrada sem nada publicado (issue fechada, comentário novo): `nao-gravada`.
 * O resumo lista os refs dos dois casos; `nao-gravada` não muda o exit.
 * A rota é reconhecida pelo comentário dela: se o `route-issue.ts` mudou labels
 * e caiu antes de comentar, a retomada barrada não enxerga essa escrita.
 *
 * `gh issue comment` sem resposta (timeout) não vira `falhou` de cara: o script
 * relê a thread e só falha se o comentário não estiver lá; se a releitura também
 * falhar, a mensagem diz "resultado não conferido" (#17055).
 *
 * ## `--dry-run`
 *
 * Lê as threads e mostra os passos. Não avalia as regras de roteamento do
 * `route-issue.ts`: um item `simulado` ainda pode falhar ao rotear.
 *
 * Exit: 0 = nenhum item falhou (pulados contam à parte); 1 = algum falhou,
 * inclusive comentado e não roteado; 2 = uso, plano inválido ou `.env`
 * ilegível (nada escrito).
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findSecrets } from "../.claude/hooks/lib/secret-patterns.mjs";
import { applyCliAction, type CliSpec, isMainModule, parseArgs } from "./lib/cli-args.ts";
import { GH_SPAWN_TIMEOUT_MS, type GhSpawnResult, spawnGhSync } from "./lib/shared/gh-run.ts";
import { loadSecretsOrThrow } from "./lib/public-sanitize.ts";
import { isDefaultIssueRepo, loadIssueRepos, parseIssueRef } from "./lib/issue-repos.ts";
import { isTrustedCommentAuthor } from "./lib/trusted-comment-author.ts";
import {
  ACAO_ADIADA_COOLDOWN_DAYS,
  formatAcaoAdiadaMarker,
  formatDecisionMarker,
  isValidExpectedToggleState,
  PRIVATE_DECISION_PERGUNTA,
  PRIVATE_DECISION_RESPOSTA,
  privateDecisionPath,
  type ExpectedToggleState,
  type SessionKind,
} from "./lib/issue-decisions.ts";
import {
  motivoValidationError,
  parseRouteIssueMarkerAtStart,
  ROUTE_ORIGENS,
  ROUTE_TRACKS,
  type RouteMotivo,
  type RouteOrigem,
  type RouteTrack,
} from "./lib/issue-route.ts";
import { assessGithubClaims, endedSessionsFromLifecycle, isClaimLifecycleComment } from "./lib/github-claim-marker.ts";
import { readSessionLifecycleEvents } from "./lib/session-registry.ts";
import { readIssueThread, type IssueThread } from "./read-issue-thread.ts";
import {
  clearDecisionLabelError,
  defaultClaimRegistry,
  routeIssue,
  type ClaimRegistryPort,
  type GhRunFn,
} from "./route-issue.ts";

export type ApplyAction = "decisao" | "adiamento" | "comentario" | "rotear";

export interface ApplyItem {
  ref: string;
  action: ApplyAction;
  threadFile: string;
  texto?: string;
  pergunta?: string;
  resposta?: string;
  privado?: boolean;
  estadoEsperado?: ExpectedToggleState;
  acao?: string;
  adiamentoMotivo?: string;
  cooldownHoras?: number;
  track?: RouteTrack;
  reason?: string;
  motivo?: RouteMotivo;
  until?: string;
  dependsOn?: number;
  origem?: RouteOrigem;
  sessao?: SessionKind;
  clearDecisionLabel?: boolean;
  overrideDecision?: string;
}

export interface ApplyPlan {
  plano: string;
  itens: ApplyItem[];
}

const ROUTE_FIELDS = ["reason", "motivo", "until", "dependsOn", "origem", "sessao", "clearDecisionLabel", "overrideDecision"] as const;
const COMMON_FIELDS = ["ref", "action", "threadFile", "track", ...ROUTE_FIELDS];
/** Campo desconhecido é recusado: um `motvo` engolido rotearia sem o motivo. */
const ACTION_FIELDS: Record<ApplyAction, readonly string[]> = {
  decisao: ["pergunta", "resposta", "privado", "estadoEsperado", "texto"],
  adiamento: ["acao", "adiamentoMotivo", "cooldownHoras"],
  comentario: ["texto"],
  rotear: [],
};

const filled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Valida o plano inteiro antes de qualquer escrita. */
export function parsePlan(raw: unknown): { plan: ApplyPlan } | { errors: string[] } {
  const obj = raw as { plano?: unknown; itens?: unknown } | null;
  if (!obj || typeof obj.plano !== "string" || !/^[A-Za-z0-9._-]+$/.test(obj.plano)) {
    return { errors: ["`plano` é obrigatório (letras, números, ponto, hífen e _)"] };
  }
  if (!Array.isArray(obj.itens) || obj.itens.length === 0) return { errors: ["`itens` precisa ser uma lista não-vazia"] };
  const errors: string[] = [];
  const seen = new Set<string>();
  obj.itens.forEach((value, i) => {
    const item = (value ?? {}) as ApplyItem;
    const fail = (m: string) => errors.push(`item ${i + 1} (${item.ref ?? "sem ref"}): ${m}`);
    const ref = typeof item.ref === "string" ? parseIssueRef(item.ref) : null;
    if (!ref) return fail("`ref` precisa ser owner/repo#N");
    const key = `${ref.repo}#${ref.number}`;
    if (seen.has(key)) fail("issue repetida no plano");
    seen.add(key);
    const allowed = ACTION_FIELDS[item.action];
    if (!allowed) return fail(`\`action\` precisa ser um de: ${Object.keys(ACTION_FIELDS).join(", ")}`);
    const unknown = Object.keys(item).filter((k) => !COMMON_FIELDS.includes(k) && !allowed.includes(k));
    if (unknown.length > 0) fail(`campo(s) não aceito(s) em ${item.action}: ${unknown.join(", ")}`);
    if (!filled(item.threadFile)) fail("`threadFile` é obrigatório");
    const wrongType = (fields: ReadonlyArray<keyof ApplyItem>, type: "string" | "boolean") => {
      for (const f of fields) {
        if (item[f] !== undefined && typeof item[f] !== type) fail(`\`${f}\` precisa ser ${type}`);
      }
    };
    wrongType(["texto", "pergunta", "resposta", "acao", "adiamentoMotivo", "reason", "until", "overrideDecision"], "string");
    wrongType(["privado", "clearDecisionLabel"], "boolean");
    if (item.dependsOn !== undefined && !(Number.isInteger(item.dependsOn) && item.dependsOn > 0)) {
      fail("`dependsOn` precisa ser número inteiro > 0");
    }
    if (item.action === "decisao") {
      if (!filled(item.pergunta) || !filled(item.resposta)) fail("`pergunta` e `resposta` são obrigatórias");
      if (item.privado && (item.texto !== undefined || item.estadoEsperado !== undefined)) {
        fail("`privado` não aceita `texto` nem `estadoEsperado` (iriam para a issue pública)");
      }
      if (item.estadoEsperado !== undefined && !isValidExpectedToggleState(item.estadoEsperado)) fail("`estadoEsperado` inválido");
    }
    if (item.action === "adiamento") {
      if (!filled(item.acao)) fail("`acao` é obrigatória");
      const h = item.cooldownHoras;
      const max = ACAO_ADIADA_COOLDOWN_DAYS * 24;
      if (h !== undefined && !(typeof h === "number" && h > 0 && h <= max)) fail(`\`cooldownHoras\` precisa ser número > 0 e ≤ ${max}`);
    }
    if (item.action === "comentario" && !filled(item.texto)) fail("`texto` é obrigatório");
    if (item.track === undefined) {
      if (item.action === "rotear") fail("`track` é obrigatório");
      const orphan = ROUTE_FIELDS.filter((f) => item[f] !== undefined);
      if (orphan.length > 0) fail(`${orphan.join(", ")} sem \`track\``);
      return;
    }
    if (!(ROUTE_TRACKS as string[]).includes(item.track)) fail(`\`track\` precisa ser um de: ${ROUTE_TRACKS.join(", ")}`);
    const motivoError = motivoValidationError(item.motivo);
    if (motivoError) fail(motivoError);
    const clearLabelError = clearDecisionLabelError(item.track, item.clearDecisionLabel);
    if (clearLabelError) fail(clearLabelError);
    if ((item.track === "agendada" || item.track === "bloqueada") && !filled(item.reason)) fail(`${item.track} exige \`reason\``);
    if ((item.track === "agendada") !== (item.until !== undefined)) fail("`until` é obrigatório com agendada e só com ela");
    if (item.origem !== undefined && !(ROUTE_ORIGENS as readonly string[]).includes(item.origem)) fail("`origem` inválida");
  });
  return errors.length > 0 ? { errors } : { plan: obj as ApplyPlan };
}

export function applyMarker(plano: string, hash?: string): string {
  return `<!-- desbloqueia-apply: plano=${plano}${hash ? ` hash=${hash}` : ""} -->`;
}

/** Vai no fim do comentário de roteamento; prefixo distinto do `applyMarker`. */
const routeMarker = (plano: string): string => `<!-- desbloqueia-apply-rota: plano=${plano} -->`;

/** Casa o marcador do plano, com ou sem hash (grupo 1). */
const markerPattern = (plano: string): RegExp =>
  new RegExp(`<!-- desbloqueia-apply: plano=${plano.replace(/\./g, "\\.")}(?: hash=([0-9a-f]+))? -->`, "g");

const hasMarker = (text: string, plano: string): boolean => markerPattern(plano).test(text);

/** Hash do último marcador do plano em `text`. */
const markerHash = (text: string, plano: string): string | undefined => [...text.matchAll(markerPattern(plano))].at(-1)?.[1];

/** Hash do que vira comentário (e registro privado); roteamento fica de fora. */
function contentHash(item: ApplyItem): string {
  const e = item.estadoEsperado;
  const content = [
    item.action,
    item.pergunta?.trim(),
    item.resposta?.trim(),
    item.texto?.trim(),
    item.privado === true,
    e ? [e.toggle, e.enabled] : null,
    item.acao?.trim(),
    item.adiamentoMotivo?.trim(),
    item.cooldownHoras,
    item.sessao ?? "develop",
  ];
  return createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 16);
}

export type ItemStatus =
  | "ok"
  | "falhou"
  | "pulado"
  | "simulado"
  | "ja-aplicado"
  /** #17341: decisão publicada, roteamento barrado por claim de outra sessão. */
  | "gravada-sem-rota"
  /** #17341: item `decisao` barrado sem nada publicado. */
  | "nao-gravada";

export interface ItemResult {
  ref: string;
  status: ItemStatus;
  detail: string;
  /** #17341: item `decisao` cuja resposta não está (ou não se sabe se está) na issue. */
  decisaoForaDaIssue?: boolean;
}

export interface ApplyState {
  plano: string;
  /** `publicado` = hash do conteúdo do comentário que já está na issue. */
  itens: Record<string, { hash: string; status: ItemStatus; detail: string; publicado?: string }>;
}

export interface ApplyOptions {
  plan: ApplyPlan;
  cwd: string;
  dryRun?: boolean;
  /** Resultado anterior do mesmo plano; atualizado no lugar. */
  state?: ApplyState;
  /** Chamado depois de cada item, para o estado sobreviver a uma queda. */
  onItem?: (result: ItemResult, state: ApplyState) => void;
  ghRun?: GhRunFn;
  now?: () => Date;
  /** Sessão que aplica: a claim dela não conta como "outra". */
  sessionId?: string;
  claimRegistry?: ClaimRegistryPort;
  endedSessions?: () => ReadonlyMap<string, string>;
  /** `.env` carregado para barrar segredo em texto público. */
  envSecrets?: Array<{ name: string; value: string }>;
}

type Deps = Required<Pick<ApplyOptions, "cwd" | "ghRun" | "now" | "endedSessions">> & ApplyOptions;

const commentKey = (c: { createdAt?: unknown; body?: unknown }): string =>
  `${String(c.createdAt ?? "")}|${String(c.body ?? "").replace(/\r\n/g, "\n").trim()}`;

/** Chaves dos comentários que a sessão leu. Lança se o arquivo não serve. */
function readSeenComments(item: ApplyItem, number: number): Set<string> {
  const dump = JSON.parse(readFileSync(item.threadFile, "utf8")) as { ref?: string; comments?: unknown };
  const ref = parseIssueRef(dump.ref ?? "");
  const want = parseIssueRef(item.ref);
  if (!ref || !want || ref.repo !== want.repo || ref.number !== number) {
    throw new Error(`threadFile é de ${dump.ref ?? "issue desconhecida"}, não de ${item.ref}`);
  }
  if (!Array.isArray(dump.comments)) throw new Error("threadFile sem comentários (a leitura do scan falhou)");
  return new Set((dump.comments as Array<{ createdAt?: string; body?: string }>).map(commentKey));
}

/** O roteamento que este item publica neste plano. */
function isOwnRoute(body: string, item: ApplyItem, plano: string): boolean {
  if (!item.track || parseRouteIssueMarkerAtStart(body) !== item.track) return false;
  if (!body.trimEnd().endsWith(routeMarker(plano))) return false;
  const reason = item.reason ? ` — ${item.reason}` : ".";
  return body.includes(`Roteado para **${item.track}**${reason}`);
}

/** Motivos para não tocar na issue, separados: a claim não barra o registro de decisão. */
interface Barriers {
  closed: string | null;
  claim: string | null;
  newComment: string | null;
}

/** O motivo que se cita. Em `decisao` o comentário novo vem antes da claim: é
 * ele que impede a gravação, e reler a thread resolve. */
function citedBarrier(item: ApplyItem, b: Barriers): string | null {
  if (b.closed) return b.closed;
  if (item.action === "decisao" && b.newComment) return [b.newComment, b.claim].filter(Boolean).join("; ");
  return b.claim ?? b.newComment;
}

/** #17341: só a claim barra um item `decisao`. */
const onlyClaimOnDecision = (item: ApplyItem, b: Barriers): string | null =>
  item.action === "decisao" && !b.closed && !b.newComment ? b.claim : null;

function barriers(
  thread: IssueThread,
  item: ApplyItem,
  seen: Set<string>,
  plano: string,
  target: { repo: string; number: number },
  d: Deps,
): Barriers {
  const closed = thread.state.toLowerCase() !== "open" ? "issue fechada" : null;
  const claim = assessGithubClaims(thread.comments, {
    excludeSessionId: d.sessionId ?? "",
    now: d.now().getTime(),
    endedSessions: d.endedSessions(),
  })?.claimedByOther;
  const registry = d.claimRegistry ?? defaultClaimRegistry(d.cwd);
  const holder = registry
    .holders(isDefaultIssueRepo(target.repo) ? target.number : target)
    .find((h) => h.sessionId !== d.sessionId);
  const claimReason = claim
    ? `reivindicada por outra sessão (${claim.kind} em ${claim.host || "?"}, ${claim.at})`
    : holder
      ? `reivindicada por outra sessão no registro (${holder.kind} em ${holder.machineTag})`
      : null;

  const novo = thread.comments.find(
    (c) =>
      isTrustedCommentAuthor(c) &&
      !seen.has(commentKey(c)) &&
      !hasMarker(c.body, plano) &&
      !isClaimLifecycleComment(c.body) &&
      !isOwnRoute(c.body, item, plano),
  );
  return {
    closed,
    claim: claimReason,
    newComment: novo ? `comentário novo depois da leitura (${novo.author || "?"}, ${novo.createdAt})` : null,
  };
}

/** Corpo do comentário do item, ou `null` quando só roteia. */
export function buildComment(item: ApplyItem, plano: string, now: Date, repo: string, number: number): string | null {
  const sessao = item.sessao ?? "develop";
  const parts: string[] = [];
  if (item.action === "decisao") {
    const registro = item.privado ? privateDecisionPath(number, repo) : undefined;
    parts.push(
      formatDecisionMarker({
        decided_at: now.toISOString(),
        pergunta: registro ? PRIVATE_DECISION_PERGUNTA : item.pergunta!.trim(),
        resposta: registro ? PRIVATE_DECISION_RESPOSTA : item.resposta!.trim(),
        sessao,
        ...(item.estadoEsperado ? { estado_esperado: item.estadoEsperado } : {}),
        ...(registro ? { registro_privado: registro } : {}),
      }),
      registro
        ? `Decisão do editor registrada em registro privado (\`${registro}\`).`
        : (item.texto?.trim() ?? `Decisão do editor: ${item.pergunta!.trim()} → ${item.resposta!.trim()}`),
    );
  } else if (item.action === "adiamento") {
    parts.push(
      formatAcaoAdiadaMarker({
        pedido_em: now.toISOString(),
        acao: item.acao!.trim(),
        motivo: item.adiamentoMotivo?.trim() ?? "",
        sessao,
        ...(item.cooldownHoras ? { ate: new Date(now.getTime() + item.cooldownHoras * 3_600_000).toISOString() } : {}),
      }),
      `Ação adiada: ${item.acao!.trim()}`,
    );
  } else if (item.action === "comentario") {
    parts.push(item.texto!.trim());
  } else {
    return null;
  }
  // No privado o hash não vai à issue: teor curto se adivinha por força bruta.
  return [...parts, applyMarker(plano, item.privado ? undefined : contentHash(item))].join("\n\n");
}

const privateRecordFile = (root: string, repo: string, number: number): string =>
  join(root, privateDecisionPath(number, repo));

/** Grava o teor privado antes do ponteiro público; idempotente por plano e conteúdo. */
function writePrivateRecord(item: ApplyItem, plano: string, repo: string, number: number, d: Deps): void {
  const path = privateRecordFile(d.cwd, repo, number);
  const hash = contentHash(item);
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && markerHash(readFileSync(path, "utf8"), plano) === hash) return;
  appendFileSync(
    path,
    `\n${applyMarker(plano, hash)}\n## ${d.now().toISOString()}\n\nPergunta: ${item.pergunta!.trim()}\n\nResposta: ${item.resposta!.trim()}\n`,
    "utf8",
  );
}

/** O que a execução de um item já fez; sobrevive a uma exceção no meio. */
interface Progress {
  steps: string[];
  publicado?: string;
  /** O comentário com o conteúdo DESTE item está na issue. */
  gravada?: boolean;
}

const ghError = (r: GhSpawnResult): string => r.stderr.trim() || `gh saiu com status ${r.status}`;

function applyItem(item: ApplyItem, plano: string, d: Deps, progress: Progress): Omit<ItemResult, "ref"> {
  const target = parseIssueRef(item.ref)!;
  const { repo, number } = target;
  const runner = (args: string[]) => {
    const r = d.ghRun(args, d.cwd);
    return r.status === 0 ? { stdout: r.stdout } : { stdout: "", error: ghError(r) };
  };
  const seen = readSeenComments(item, number);
  const read = (): IssueThread => {
    const res = readIssueThread(number, { repo, run: runner });
    if ("error" in res) throw new Error(`falha ao ler a thread: ${res.error}`);
    return res.thread;
  };

  // O instante é o do INÍCIO da leitura (guard de roteamento mais novo, #11301).
  let readAt = d.now().toISOString();
  let thread = read();
  const trusted = thread.comments.filter(isTrustedCommentAuthor);
  const published = trusted.filter((c) => hasMarker(c.body, plano)).at(-1);
  const posted = published !== undefined;
  const { steps } = progress;
  /** Hash do conteúdo que o comentário publicado carrega (no privado, o do registro). */
  const publishedHash = (body: string): string | undefined => {
    const record = privateRecordFile(d.cwd, repo, number);
    return (
      markerHash(body, plano) ??
      (existsSync(record) ? markerHash(readFileSync(record, "utf8"), plano) : undefined) ??
      progress.publicado
    );
  };
  progress.gravada = published !== undefined && publishedHash(published.body) === contentHash(item);
  const isRouted = (): boolean =>
    thread.comments.some((c) => isTrustedCommentAuthor(c) && isOwnRoute(c.body, item, plano));
  /** Só um dos dois passos publicado é falha parcial (exit 1), nunca `pulado`. */
  const halted = (reason: string, commented: boolean): Omit<ItemResult, "ref"> => {
    const routed = isRouted();
    if (item.action === "decisao" && !commented && !routed) return { status: "nao-gravada", detail: `decisão não gravada: ${reason}` };
    if (item.action === "rotear" || !item.track || commented === routed) return { status: "pulado", detail: reason };
    const feito = steps.join(", ") || (commented ? "comentário já publicado por este plano" : "rota já publicada por este plano");
    const falta = commented ? "não roteada" : "decisão não registrada na issue";
    return { status: "falhou", detail: `${feito}; ${falta}: ${reason}` };
  };
  /** Decisão na issue sem rotear: a claim de outra sessão barra o resto. */
  const recordedOnly = (claim: string): Omit<ItemResult, "ref"> =>
    isRouted()
      ? { status: "ok", detail: `${steps.join(", ")}; rota já publicada por este plano` }
      : { status: "gravada-sem-rota", detail: `${steps.join(", ")}; não roteada: ${claim}` };

  const first = barriers(thread, item, seen, plano, target, d);
  const claimed = onlyClaimOnDecision(item, first);
  const skip = citedBarrier(item, first);
  if (skip && !claimed) return halted(skip, posted);

  const body = buildComment(item, plano, d.now(), repo, number);
  const publicText = [
    body,
    item.reason,
    item.overrideDecision,
    item.acao,
    item.adiamentoMotivo,
    ...(item.privado ? [] : [item.pergunta, item.resposta]),
  ]
    .filter(Boolean)
    .join("\n");
  const leaked = findSecrets(publicText, d.envSecrets ?? []);
  if (leaked.length > 0) throw new Error(`texto público com cara de segredo (${leaked.join(", ")}): nada escrito`);

  // Nunca criar `data/`: sem o sync montado o registro se perderia.
  if (item.privado && !existsSync(join(d.cwd, "data"))) {
    throw new Error("data/ indisponível: decisão privada não foi gravada");
  }
  if (published && body !== null) {
    const before = publishedHash(published.body);
    if (before !== contentHash(item)) {
      const why = before ? "o conteúdo mudou depois do comentário publicado" : "não dá para conferir o conteúdo publicado";
      throw new Error(`${why} por este plano; a issue segue com o anterior. Use outro \`plano\``);
    }
    progress.publicado = before;
  }

  // Renovação em `agendada` (Passo 3c): rotear antes, para a decisão zerar a
  // contagem de reagendamentos. No resto, decisão antes do roteamento.
  const routeFirst = item.action === "decisao" && item.track === "agendada";
  const commentStep = body === null ? null : posted ? "comentário já publicado por este plano" : `comentar (${item.action})`;
  const routeStep = item.track ? `rotear para ${item.track}` : null;
  if (d.dryRun) {
    if (claimed) return { status: "simulado", detail: `${commentStep}, sem rotear: ${claimed}` };
    const order = routeFirst ? [routeStep, commentStep] : [commentStep, routeStep];
    return { status: "simulado", detail: order.filter(Boolean).join(", depois ") };
  }

  const comment = () => {
    if (body === null) return;
    if (item.privado) writePrivateRecord(item, plano, repo, number, d);
    if (posted) {
      steps.push("comentário já publicado por este plano");
      return;
    }
    const r = d.ghRun(["issue", "comment", String(number), "--body", body, "-R", repo], d.cwd);
    // #17055: sem resposta o comentário pode ter saído; a thread decide.
    if (r.status !== 0 && !(r.status === null && confirmPublished(ghError(r)))) {
      throw new Error(`falha ao comentar: ${ghError(r)}`);
    }
    progress.publicado = contentHash(item);
    progress.gravada = true;
    steps.push(r.status === 0 ? "comentado" : "comentado (gh sem resposta; conferido na releitura)");
  };

  /** Relê a thread; lança "resultado não conferido" se nem isso der. */
  const reread = (failure: string): IssueThread => {
    try {
      return read();
    } catch (e) {
      throw new Error(`${failure}; resultado não conferido (${(e as Error).message})`);
    }
  };
  const confirmPublished = (cause: string): boolean =>
    reread(`comentário sem resposta do gh: ${cause}`).comments.some(
      (c) =>
        isTrustedCommentAuthor(c) &&
        hasMarker(c.body, plano) &&
        (item.privado || markerHash(c.body, plano) === contentHash(item)),
    );

  const route = (): void => {
    if (!item.track) return;
    // `createdAt` é do relógio do GitHub: com o local atrasado, o próprio comentário
    // de decisão pareceria "roteamento mais novo". A base cobre o que foi lido.
    const lido = Math.max(Date.parse(readAt), ...thread.comments.map((c) => Date.parse(c.createdAt) || 0));
    let semResposta = false;
    const options = {
      issue: number,
      ...(isDefaultIssueRepo(repo) ? {} : { repo }),
      track: item.track,
      reason: item.reason,
      motivo: item.motivo,
      until: item.until,
      dependsOn: item.dependsOn,
      origem: item.origem ?? "desbloqueia",
      sessao: item.sessao ?? "develop",
      clearDecisionLabel: item.clearDecisionLabel,
      overrideDecision: item.overrideDecision,
      commentTrailer: routeMarker(plano),
      triagedAt: new Date(lido).toISOString(),
      sessionId: d.sessionId,
      claimRegistry: d.claimRegistry,
      endedSessions: d.endedSessions,
      cwd: d.cwd,
      ghRun: (args: string[], cwd: string) => {
        const res = d.ghRun(args, cwd);
        if (args[1] === "comment" && res.status === null) semResposta = true;
        return res;
      },
      now: new Date(Math.max(d.now().getTime(), lido)),
    };
    let r = routeIssue(options);
    if (!r.ok && r.commentAction === "failed" && semResposta) {
      const after = reread(`roteamento falhou: ${r.error}`);
      if (after.comments.some((c) => isTrustedCommentAuthor(c) && isOwnRoute(c.body, item, plano))) {
        // A 2ª passada deduplica o comentário e roda o que faltou: validação e
        // soltura de claim. A base de tempo passa a cobrir o que acabou de sair.
        const visto = Math.max(lido, ...after.comments.map((c) => Date.parse(c.createdAt) || 0));
        r = routeIssue({ ...options, triagedAt: new Date(visto).toISOString(), now: new Date(Math.max(d.now().getTime(), visto)) });
      }
    }
    if (!r.ok) throw new Error(`roteamento falhou: ${r.error}`);
    steps.push(`roteado para ${r.resolvedTrack}${r.warning ? ` (aviso: ${r.warning})` : ""}`);
    for (const c of r.claimRelease ?? []) {
      if (!c.ok) steps.push(`claim não solta (${c.kind || "?"}, ${c.where}: ${c.detail ?? "sem detalhe"})`);
    }
  };

  if (claimed) {
    comment();
    return recordedOnly(claimed);
  }
  if (routeFirst) {
    route();
    comment();
    return { status: "ok", detail: steps.join(", ") };
  }
  comment();
  if (item.track) {
    // Releitura antes de rotear: o comentário que acabou de sair não conta.
    readAt = d.now().toISOString();
    thread = read();
    const late = barriers(thread, item, seen, plano, target, d);
    const lateClaim = onlyClaimOnDecision(item, late);
    if (lateClaim) return recordedOnly(lateClaim);
    const reason = citedBarrier(item, late);
    if (reason) return halted(reason, body !== null);
    route();
  }
  return { status: "ok", detail: steps.join(", ") };
}

/** Leitura tolera mais que os 10 s padrão: thread longa paginada passa disso. */
const GH_READ_TIMEOUT_MS = 60_000;

export const ghTimeoutMs = (args: string[]): number =>
  args[0] === "api" || args[1] === "view" ? GH_READ_TIMEOUT_MS : GH_SPAWN_TIMEOUT_MS;

export function applyPlan(options: ApplyOptions): { results: ItemResult[]; state: ApplyState } {
  const run: GhRunFn = options.ghRun ?? ((args, cwd) => spawnGhSync(args, cwd, ghTimeoutMs(args)));
  const d: Deps = {
    ...options,
    // `errorCode` (ETIMEDOUT, ENOENT) vai no stderr: é o que as mensagens citam.
    ghRun: (args, cwd) => {
      const r = run(args, cwd);
      return r.errorCode && !r.stderr.includes(r.errorCode) ? { ...r, stderr: `${r.errorCode}: ${ghError(r)}` } : r;
    },
    now: options.now ?? (() => new Date()),
    endedSessions: options.endedSessions ?? (() => endedSessionsFromLifecycle(readSessionLifecycleEvents(options.cwd))),
  };
  const state = options.state ?? { plano: options.plan.plano, itens: {} };
  const results: ItemResult[] = [];
  for (const item of options.plan.itens) {
    const hash = createHash("sha256").update(JSON.stringify(item)).digest("hex");
    const before = state.itens[item.ref];
    let result: ItemResult;
    if (before?.status === "ok" && before.hash === hash) {
      result = { ref: item.ref, status: "ja-aplicado", detail: before.detail };
    } else {
      const progress: Progress = { steps: [], publicado: before?.publicado };
      try {
        result = { ref: item.ref, ...applyItem(item, options.plan.plano, d, progress) };
      } catch (e) {
        const detail = [progress.steps.join(", "), (e as Error).message].filter(Boolean).join("; ");
        result = { ref: item.ref, status: "falhou", detail };
      }
      const semDecisao = result.status === "nao-gravada" || (result.status === "falhou" && !progress.gravada);
      if (item.action === "decisao" && semDecisao) result.decisaoForaDaIssue = true;
      if (!options.dryRun) {
        const { publicado } = progress;
        state.itens[item.ref] = { hash, status: result.status, detail: result.detail, ...(publicado ? { publicado } : {}) };
      }
    }
    results.push(result);
    options.onItem?.(result, state);
  }
  return { results, state };
}

export const CLI_SPEC: CliSpec = {
  script: "scripts/desbloqueia-apply.ts",
  booleans: ["dry-run"],
  values: ["plan", "state", "session-id"],
  usage: [
    "uso: npx tsx scripts/desbloqueia-apply.ts --plan plano.json [--dry-run] [--state arquivo] [--session-id ID] [--help | -h]",
    "  Sem --dry-run comenta e rotea issues de verdade no GitHub.",
  ].join("\n"),
};

const MODULE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface MainDeps extends Partial<Pick<ApplyOptions, "ghRun" | "claimRegistry" | "endedSessions">> {
  loadSecrets?: typeof loadSecretsOrThrow;
}

export function main(argv: string[], deps: MainDeps = {}): number {
  const cli = applyCliAction(argv, CLI_SPEC);
  if (cli !== null) return cli;
  const { values, flags } = parseArgs(argv);
  const usageError = (message: string): number => {
    console.error(`[desbloqueia-apply] ${message}`);
    return 2;
  };
  if (!values.plan) return usageError("--plan é obrigatório");
  const statePath = values.state ?? `${values.plan}.estado.json`;
  let raw: unknown;
  let state: ApplyState | undefined;
  try {
    raw = JSON.parse(readFileSync(values.plan, "utf8"));
    if (existsSync(statePath)) state = JSON.parse(readFileSync(statePath, "utf8")) as ApplyState;
  } catch (e) {
    return usageError(`plano ou estado ilegível: ${(e as Error).message}`);
  }
  const parsed = parsePlan(raw);
  if ("errors" in parsed) return usageError(`plano inválido, nada escrito:\n${parsed.errors.join("\n")}`);
  const allowed = loadIssueRepos(MODULE_ROOT);
  const foreign = parsed.plan.itens.map((i) => parseIssueRef(i.ref)!.repo).filter((r) => !isDefaultIssueRepo(r) && !allowed.includes(r));
  if (foreign.length > 0) return usageError(`repo fora de issue_repos: ${[...new Set(foreign)].join(", ")}`);
  if (state && state.plano !== parsed.plan.plano) return usageError(`estado em ${statePath} é do plano "${state.plano}"`);

  let envSecrets: ReturnType<typeof loadSecretsOrThrow>;
  try {
    envSecrets = (deps.loadSecrets ?? loadSecretsOrThrow)();
  } catch (e) {
    return usageError(`nada escrito: ${(e as Error).message}`);
  }

  const { results } = applyPlan({
    plan: parsed.plan,
    state,
    // Uma raiz só para claims, sessões e `data/decisoes-privadas/`.
    cwd: MODULE_ROOT,
    ghRun: deps.ghRun,
    claimRegistry: deps.claimRegistry,
    endedSessions: deps.endedSessions,
    dryRun: flags.has("dry-run"),
    sessionId: values["session-id"] || process.env.CLAUDE_CODE_SESSION_ID,
    envSecrets,
    onItem: (r, s) => {
      console.log(`${r.status}\t${r.ref}\t${r.detail}`);
      if (flags.has("dry-run")) return;
      writeFileSync(`${statePath}.tmp`, JSON.stringify(s, null, 2) + "\n", "utf8");
      renameSync(`${statePath}.tmp`, statePath);
    },
  });
  const count = (status: ItemStatus) => results.filter((r) => r.status === status).length;
  console.log(
    `resumo: ${count("ok")} ok, ${count("ja-aplicado")} já aplicado(s), ${count("pulado")} pulado(s), ` +
      `${count("falhou")} falha(s), ${count("simulado")} simulado(s), ` +
      `${count("gravada-sem-rota")} decisão(ões) gravada(s) sem roteamento, ${count("nao-gravada")} decisão(ões) não gravada(s)`,
  );
  const list = (label: string, items: ItemResult[]) => {
    if (items.length > 0) console.log(`${label}: ${items.map((r) => r.ref).join(", ")}`);
  };
  list("decisões gravadas sem roteamento", results.filter((r) => r.status === "gravada-sem-rota"));
  list("decisões NÃO gravadas na issue (ou não conferidas)", results.filter((r) => r.decisaoForaDaIssue));
  return count("falhou") > 0 ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
