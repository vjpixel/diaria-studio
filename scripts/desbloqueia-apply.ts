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
 * já publicado é reconhecido pelo marcador do plano.
 *
 * Exit: 0 = nenhum item falhou (pulados contam à parte); 1 = algum falhou;
 * 2 = uso ou plano inválido (nada escrito).
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findSecrets } from "../.claude/hooks/lib/secret-patterns.mjs";
import { loadEnvSecrets } from "../.claude/hooks/lib/env-secrets.mjs";
import { applyCliAction, type CliSpec, isMainModule, parseArgs } from "./lib/cli-args.ts";
import { spawnGhSync } from "./lib/shared/gh-run.ts";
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
import { defaultClaimRegistry, routeIssue, type ClaimRegistryPort, type GhRunFn } from "./route-issue.ts";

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
    if ((item.track === "agendada" || item.track === "bloqueada") && !filled(item.reason)) fail(`${item.track} exige \`reason\``);
    if ((item.track === "agendada") !== (item.until !== undefined)) fail("`until` é obrigatório com agendada e só com ela");
    if (item.origem !== undefined && !(ROUTE_ORIGENS as readonly string[]).includes(item.origem)) fail("`origem` inválida");
  });
  return errors.length > 0 ? { errors } : { plan: obj as ApplyPlan };
}

export function applyMarker(plano: string): string {
  return `<!-- desbloqueia-apply: plano=${plano} -->`;
}

export type ItemStatus = "ok" | "falhou" | "pulado" | "simulado" | "ja-aplicado";

export interface ItemResult {
  ref: string;
  status: ItemStatus;
  detail: string;
}

export interface ApplyState {
  plano: string;
  itens: Record<string, { hash: string; status: ItemStatus; detail: string }>;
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
  /** Raiz onde `data/decisoes-privadas/` é gravado. Default: `cwd`. */
  dataRoot?: string;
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

/** O roteamento que este item publica (para não contar como comentário novo ao retomar). */
function isOwnRoute(body: string, item: ApplyItem): boolean {
  if (!item.track || parseRouteIssueMarkerAtStart(body) !== item.track) return false;
  const reason = item.reason ? ` — ${item.reason}` : ".";
  return body.includes(`Roteado para **${item.track}**${reason}`);
}

/** Motivo para não tocar na issue, ou `null`. */
function skipReason(
  thread: IssueThread,
  item: ApplyItem,
  seen: Set<string>,
  plano: string,
  target: { repo: string; number: number },
  d: Deps,
): string | null {
  if (thread.state.toLowerCase() !== "open") return "issue fechada";

  const claim = assessGithubClaims(thread.comments, {
    excludeSessionId: d.sessionId ?? "",
    now: d.now().getTime(),
    endedSessions: d.endedSessions(),
  })?.claimedByOther;
  if (claim) return `reivindicada por outra sessão (${claim.kind} em ${claim.host || "?"}, ${claim.at})`;
  const registry = d.claimRegistry ?? defaultClaimRegistry(d.cwd);
  const holder = registry
    .holders(isDefaultIssueRepo(target.repo) ? target.number : target)
    .find((h) => h.sessionId !== d.sessionId);
  if (holder) return `reivindicada por outra sessão no registro (${holder.kind} em ${holder.machineTag})`;

  const novo = thread.comments.find(
    (c) =>
      isTrustedCommentAuthor(c) &&
      !seen.has(commentKey(c)) &&
      !c.body.includes(applyMarker(plano)) &&
      !isClaimLifecycleComment(c.body) &&
      !isOwnRoute(c.body, item),
  );
  return novo ? `comentário novo depois da leitura (${novo.author || "?"}, ${novo.createdAt})` : null;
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
  return [...parts, applyMarker(plano)].join("\n\n");
}

/** Grava o teor privado antes do ponteiro público; idempotente por plano. */
function writePrivateRecord(item: ApplyItem, plano: string, repo: string, number: number, d: Deps): void {
  const root = d.dataRoot ?? d.cwd;
  // Nunca criar `data/`: sem o sync montado o registro se perderia.
  if (!existsSync(join(root, "data"))) throw new Error("data/ indisponível: decisão privada não foi gravada");
  const path = join(root, privateDecisionPath(number, repo));
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && readFileSync(path, "utf8").includes(applyMarker(plano))) return;
  appendFileSync(
    path,
    `\n${applyMarker(plano)}\n## ${d.now().toISOString()}\n\nPergunta: ${item.pergunta!.trim()}\n\nResposta: ${item.resposta!.trim()}\n`,
    "utf8",
  );
}

function applyItem(item: ApplyItem, plano: string, d: Deps): Omit<ItemResult, "ref"> {
  const target = parseIssueRef(item.ref)!;
  const { repo, number } = target;
  const runner = (args: string[]) => {
    const r = d.ghRun(args, d.cwd);
    return r.status === 0 ? { stdout: r.stdout } : { stdout: "", error: r.stderr.trim() || `gh saiu com status ${r.status}` };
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
  const skip = skipReason(thread, item, seen, plano, target, d);
  if (skip) return { status: "pulado", detail: skip };

  const posted = thread.comments.some((c) => isTrustedCommentAuthor(c) && c.body.includes(applyMarker(plano)));
  const body = buildComment(item, plano, d.now(), repo, number);
  const publicText = [body, item.reason, item.overrideDecision].filter(Boolean).join("\n");
  const leaked = findSecrets(publicText, d.envSecrets ?? []);
  if (leaked.length > 0) throw new Error(`texto público com cara de segredo (${leaked.join(", ")}): nada escrito`);

  // Renovação em `agendada` (Passo 3c): rotear antes, para a decisão zerar a
  // contagem de reagendamentos. No resto, decisão antes do roteamento.
  const routeFirst = item.action === "decisao" && item.track === "agendada";
  const steps: string[] = [];
  const commentStep = body === null ? null : posted ? "comentário já publicado por este plano" : `comentar (${item.action})`;
  const routeStep = item.track ? `rotear para ${item.track}` : null;
  if (d.dryRun) {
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
    if (r.status !== 0) throw new Error(`falha ao comentar: ${r.stderr.trim() || `gh saiu com status ${r.status}`}`);
    steps.push("comentado");
  };

  const route = (): void => {
    if (!item.track) return;
    // `createdAt` é do relógio do GitHub: com o local atrasado, o próprio comentário
    // de decisão pareceria "roteamento mais novo". A base cobre o que foi lido.
    const lido = Math.max(Date.parse(readAt), ...thread.comments.map((c) => Date.parse(c.createdAt) || 0));
    const r = routeIssue({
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
      triagedAt: new Date(lido).toISOString(),
      sessionId: d.sessionId,
      claimRegistry: d.claimRegistry,
      endedSessions: d.endedSessions,
      cwd: d.cwd,
      ghRun: d.ghRun,
      now: new Date(Math.max(d.now().getTime(), lido)),
    });
    if (!r.ok) throw new Error(`${steps.length ? `${steps.join(", ")}; ` : ""}roteamento falhou: ${r.error}`);
    steps.push(`roteado para ${r.resolvedTrack}${r.warning ? ` (aviso: ${r.warning})` : ""}`);
  };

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
    const late = skipReason(thread, item, seen, plano, target, d);
    if (late) return { status: "pulado", detail: `${steps.join(", ") || "sem escrita"}; não roteada: ${late}` };
    route();
  }
  return { status: "ok", detail: steps.join(", ") };
}

export function applyPlan(options: ApplyOptions): { results: ItemResult[]; state: ApplyState } {
  const d: Deps = {
    ...options,
    ghRun: options.ghRun ?? spawnGhSync,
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
      try {
        result = { ref: item.ref, ...applyItem(item, options.plan.plano, d) };
      } catch (e) {
        result = { ref: item.ref, status: "falhou", detail: (e as Error).message };
      }
      if (!options.dryRun) state.itens[item.ref] = { hash, status: result.status, detail: result.detail };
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

function main(argv: string[]): number {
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

  const { results } = applyPlan({
    plan: parsed.plan,
    state,
    cwd: process.cwd(),
    dataRoot: MODULE_ROOT,
    dryRun: flags.has("dry-run"),
    sessionId: values["session-id"] || process.env.CLAUDE_CODE_SESSION_ID,
    envSecrets: loadEnvSecrets(),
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
      `${count("falhou")} falha(s), ${count("simulado")} simulado(s)`,
  );
  return count("falhou") > 0 ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
