#!/usr/bin/env npx tsx
/**
 * scripts/check-pr-create-preflight.ts (#14216)
 *
 * Chamado pelo hook PreToolUse `.claude/hooks/block-pr-create-preflight.mjs`
 * antes de cada `gh pr create` do diaria-studio. Confere, no checkout onde ele
 * mora (o worktree da PR):
 *
 * 1. `docs/editorial-invariants.md` DO COMMIT (`git show HEAD:...`) igual ao
 *    markdown gerado do registry (`generateInvariantsMarkdown`, o mesmo do
 *    `list-invariants.ts --check`). Documento certo na árvore e defasado no
 *    HEAD é "regenerado mas não commitado" (aviso: a cadeia do próprio comando
 *    pode commitar antes do `gh pr create`); registry com mudança não
 *    commitada não deixa conferir o commit (aviso).
 * 2. diff `BASE...HEAD` (merge-base, como o gate do CI, #9403) acima de 500
 *    adições sem `removal-declaration:` no corpo (#7115).
 * 3. (#14928) arquivo sujo em `test/__snapshots__/` vira aviso: o
 *    `NODE_TEST_SNAPSHOTS=1` reescreve o snapshot e ele fica fora do commit.
 * 4. (#15122) issue da PR (`Closes #N` do corpo e `fix-N` da branch)
 *    reivindicada por OUTRA sessão, no `session-registry` ou no comentário
 *    `diaria-claim`: recusa quando a sessão desta PR é conhecida
 *    (`DIARIA_PREFLIGHT_SESSION_ID` ou a claim de worktree viva do checkout),
 *    aviso quando não é. Erro de leitura vira aviso (fail-open). Claim do
 *    registro local que a dona já soltou no GitHub (`diaria-claim-release`
 *    posterior) não barra: a cópia local espera o sync do Drive (#15435).
 *
 * 5. (#16838) teto global de PRs abertas: sem vaga, recusa (exceto PR de issue
 *    `P0`). Medição que falha vira aviso.
 *
 * Decisão pura em `scripts/lib/pr-create-preflight.ts`, `open-pr-cap.ts` e
 * `scripts/lib/pr-create-claim-check.ts`.
 *
 * Uso:
 *   npx tsx scripts/check-pr-create-preflight.ts [--base origin/master] [--body-stdin | --body-file F]
 *       [--body-unknown MOTIVO] [--warn-only MOTIVO]
 *
 * `DIARIA_PREFLIGHT_BODY_UNKNOWN` no ambiente vale como `--body-unknown` (é
 * por onde o hook passa o motivo). Sem
 * `--body-stdin`/`--body-file`, o corpo conta como não determinável: a falta
 * da declaração vira aviso. `--warn-only` transforma recusa em aviso (o hook
 * usa quando o `gh pr create` tem `--head` de outra branch).
 *
 * `--receipt` (#16701): conferência à mão quando o hook passou do teto. Sem o
 * prazo do processo nas chamadas ao `gh`; sem nada a negar, grava o comprovante
 * que o hook aceita na nova tentativa e diz "comprovante gravado" no stderr.
 * Comprovante não gravado sai 3, com o motivo: saída 0 nunca vem sem ele.
 *
 * Saída: JSON `{ deny, warn, removal, body_unknown_reason }` na última linha do stdout.
 * Exit: 0 = nada a negar (pode haver aviso); 1 = negar; 2 = erro inesperado;
 * 3 = `--receipt` sem comprovante gravado.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { gitEnv } from "./lib/git-env.ts";
import { writeReceipt, type ReceiptInput } from "./lib/pr-preflight-receipt.mjs";
import { getDiffLineStats, type DiffLineStats } from "./lib/diff-line-stats.ts";
import {
  INVARIANTS_DOC_PATH,
  INVARIANTS_REGISTRY_PATHS,
  SNAPSHOTS_DIR,
  assessInvariantsDoc,
  parsePorcelainPaths,
  decidePrCreatePreflight,
  type InvariantsDocStatus,
  type PrCreatePreflightResult,
} from "./lib/pr-create-preflight.ts";
import {
  decidePrCreateClaims,
  allPrClaimIssues,
  MAX_CLAIM_CHECK_ISSUES,
  prClaimIssues,
  registryClaimReleasedReason,
  type ClaimHolder,
  type IssueClaimLookup,
  type PrCreateClaimResult,
} from "./lib/pr-create-claim-check.ts";
import { extractClosingIssueNumbers } from "./lib/continuo-superseded-check.ts";
import { decideOpenPrCapGate } from "./lib/open-pr-cap.ts";
import { readOpenPrCap } from "./check-open-pr-cap.ts";
import {
  assessGithubClaims,
  endedSessionsFromLifecycle,
  githubClaimedByOther,
  latestGithubMarkersForSession,
} from "./lib/github-claim-marker.ts";
import {
  isIssueClaimedByOther,
  liveWorktreeClaimSessionId,
  readSessionLifecycleEvents,
  sessionsRegistryUnverifiableReason,
} from "./lib/session-registry.ts";
import { resolveRepoRoot } from "./lib/sessions/cli-support.ts";
refuseDryRunEntrypoint(import.meta.url, "check-pr-create-preflight.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function git(args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  // Mensagens do git em inglês: o `show` distingue "arquivo fora do commit" pelo texto.
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...gitEnv(), LC_ALL: "C", LANGUAGE: "C" } });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error?.message ?? "") };
}

async function invariantsStatus(root: string): Promise<InvariantsDocStatus> {
  try {
    // Import dinâmico: um registry que não carrega (erro de módulo) vira aviso, não exceção do guard.
    const { generateInvariantsMarkdown } = await import("./list-invariants.ts");
    const generated = generateInvariantsMarkdown();
    const show = git(["show", `HEAD:${INVARIANTS_DOC_PATH}`], root);
    const headDoc: string | null = show.status === 0 ? show.stdout : null;
    // Só "o arquivo não está no commit" conta como ausente; outra falha do git (não é repo, sem HEAD) é indisponível.
    if (show.status !== 0 && !/does not exist in|exists on disk, but not in/i.test(show.stderr)) {
      return { status: "unavailable", detail: `git show HEAD:${INVARIANTS_DOC_PATH} falhou: ${show.stderr.slice(0, 200)}` };
    }
    const status = git(["status", "--porcelain", "--", ...INVARIANTS_REGISTRY_PATHS], root);
    if (status.status !== 0) return { status: "unavailable", detail: `git status falhou: ${status.stderr.slice(0, 200)}` };
    const diskPath = resolve(root, INVARIANTS_DOC_PATH);
    return assessInvariantsDoc({
      generated,
      headDoc,
      diskDoc: existsSync(diskPath) ? readFileSync(diskPath, "utf8") : null,
      registryDirty: status.stdout.trim() !== "",
    });
  } catch (e) {
    return { status: "unavailable", detail: (e as Error).message.slice(0, 300) };
  }
}

/** Ambiente pelo qual o hook pode repassar o `session_id` do payload (#15122). */
export const PREFLIGHT_SESSION_ID_ENV = "DIARIA_PREFLIGHT_SESSION_ID";

/**
 * Teto por chamada do `gh` e do conjunto. O hook mata o CLI aos 75 s
 * (`PREFLIGHT_TIMEOUT_MS`) e aí perde TODAS as checagens, então o conjunto também encolhe com o tempo que o processo
 * já gastou: nenhuma chamada passa de `GH_PROCESS_DEADLINE_MS` de uptime.
 */
const GH_CALL_TIMEOUT_MS = 6_000;
const GH_TOTAL_BUDGET_MS = 10_000;
export const GH_PROCESS_DEADLINE_MS = 55_000;
/** Tetos do `gh` na conferência à mão (`--receipt`, #16701): ninguém mata o processo. */
const MANUAL_GH_CALL_TIMEOUT_MS = 60_000;
const MANUAL_GH_TOTAL_BUDGET_MS = 120_000;
/** Menos que isso não dá para o `gh` responder: vira aviso sem chamar. */
const GH_MIN_CALL_MS = 1_000;
/** Sessões do registro consultadas por issue, pulando as de claim já solta (#15435). */
const MAX_REGISTRY_HOLDER_PROBES = 5;

/** I/O da conferência de claims (#15122), injetável no teste. */
export interface ClaimCheckDeps {
  branch: () => string | null;
  /** Raiz que guarda `data/sessions/` (o checkout principal, não o worktree). */
  repoRoot: () => string;
  /** `git rev-parse --show-toplevel` do checkout da PR. */
  toplevel: () => string | null;
  envSessionId: () => string | undefined;
  worktreeSessionId: (repoRoot: string, toplevel: string) => string | null;
  /** Motivo de o registro não ser legível, ou `null`. */
  registryUnverifiable: (repoRoot: string) => string | null;
  /** Sessão que segura a issue, fora as `excludeSessionIds` (as próprias, #15122). */
  registryHolder: (
    repoRoot: string,
    issue: number,
    excludeSessionIds: readonly string[],
  ) => { sessionId: string; kind: string; machineTag?: string; claimedAt?: string } | null;
  /** Comentários da issue (`gh issue view N --json comments`); lança em falha. */
  fetchComments: (issue: number, timeoutMs: number) => unknown;
  endedSessions: (repoRoot: string) => ReadonlyMap<string, string>;
  now: () => number;
  /** Tempo já gasto pelo processo do preflight, em ms. */
  elapsedMs: () => number;
  /** Conferência à mão (#16701): tetos largos e sem o prazo do processo. */
  manual?: boolean;
}

const defaultClaimDeps = (root: string): ClaimCheckDeps => ({
  branch: () => {
    const r = git(["branch", "--show-current"], root);
    return r.status === 0 ? r.stdout.trim() || null : null;
  },
  repoRoot: () => resolveRepoRoot(root),
  toplevel: () => {
    const r = git(["rev-parse", "--show-toplevel"], root);
    return r.status === 0 ? r.stdout.trim() || null : null;
  },
  envSessionId: () => process.env[PREFLIGHT_SESSION_ID_ENV],
  worktreeSessionId: (repoRoot, toplevel) => liveWorktreeClaimSessionId(repoRoot, toplevel),
  registryUnverifiable: (repoRoot) => sessionsRegistryUnverifiableReason(repoRoot),
  registryHolder: (repoRoot, issue, excludeIds) => {
    const rec = isIssueClaimedByOther(repoRoot, issue, excludeIds);
    if (!rec) return null;
    // #15435: a hora da claim local, para comparar com o release no GitHub.
    return { sessionId: rec.sessionId, kind: rec.kind, machineTag: rec.machineTag, claimedAt: rec.claimed_issues_at?.[String(issue)] };
  },
  fetchComments: (issue, timeoutMs) => {
    const r = spawnSync("gh", ["issue", "view", String(issue), "--json", "comments"], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      timeout: timeoutMs,
      // SIGTERM ignorado deixaria o spawnSync preso além do teto.
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (r.error) throw new Error(`gh não rodou: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`gh issue view saiu ${r.status}: ${String(r.stderr ?? "").trim().slice(0, 200)}`);
    const parsed = JSON.parse(r.stdout) as { comments?: unknown };
    if (!Array.isArray(parsed?.comments)) throw new Error("gh issue view sem array comments");
    return parsed.comments;
  },
  endedSessions: (repoRoot) => endedSessionsFromLifecycle(readSessionLifecycleEvents(repoRoot)),
  now: Date.now,
  elapsedMs: () => process.uptime() * 1000,
});

/**
 * Aviso de identidades divergentes (#15204): a claim de worktree viva conta
 * como própria mesmo quando o `session_id` do payload é outro. Isso é o que
 * deixa passar a sessão que trocou de id (fork, `/clear`, resume), mas também
 * uma sessão alheia que rode `gh pr create` dentro do worktree de outra. Não
 * nega (o caso legítimo existe e o `block-worktree-alien-commit.mjs` já barra
 * o commit alheio ali); só deixa a divergência à vista. `null` quando as duas
 * identidades não existem ou são iguais.
 */
export function idDivergenceWarning(fromEnv: string | null, fromClaim: string | null): string | null {
  if (!fromEnv || !fromClaim || fromEnv === fromClaim) return null;
  return (
    `[#15204] a sessão desta PR (${fromEnv}, do payload) não é a dona da claim de worktree viva do checkout (${fromClaim}), ` +
    "e as duas contam como próprias na conferência de claims. Se esta sessão não é continuação daquela (fork, /clear, resume), " +
    "o worktree é de outra sessão: não abra a PR daqui."
  );
}

/**
 * Confere se alguma issue da PR está reivindicada por OUTRA sessão (#15122).
 * Nunca lança: falha de leitura vira aviso.
 */
export function checkPrClaims(body: string | null, deps: ClaimCheckDeps): PrCreateClaimResult {
  try {
    const all = allPrClaimIssues(extractClosingIssueNumbers(body ?? ""), deps.branch());
    const issues = all.slice(0, MAX_CLAIM_CHECK_ISSUES);
    if (issues.length === 0) return { deny: [], warn: [] };
    // #17994: o excedente do teto é avisado, nunca cortado em silêncio.
    const overflow = all.slice(MAX_CLAIM_CHECK_ISSUES);
    const overflowWarn = overflow.length
      ? [`[#15122] teto de ${MAX_CLAIM_CHECK_ISSUES} issues por PR: claim não conferida em ${overflow.map((n) => `#${n}`).join(", ")} (confira com session-registry.ts is-claimed)`]
      : [];
    const repoRoot = deps.repoRoot();

    // As DUAS identidades contam como próprias: a do env (o `session_id` do
    // payload, que o hook repassa) e a da claim de worktree viva do checkout.
    // Uma sessão que trocou de id depois de reivindicar (fork, `/clear`,
    // resume) chega com o id novo no payload, e a claim da issue e a do
    // worktree seguem no id antigo: só o env a negaria na própria PR.
    const fromEnv = deps.envSessionId()?.trim() || null;
    const top = deps.toplevel();
    const fromClaim = (top ? deps.worktreeSessionId(repoRoot, top) : null)?.trim() || null;
    const ownIds = [...new Set([fromEnv, fromClaim].filter((s): s is string => !!s))];
    const ownSessionId: string | null = ownIds[0] ?? null;
    const sources: string[] = [];
    if (fromEnv) sources.push(PREFLIGHT_SESSION_ID_ENV);
    if (fromClaim) sources.push(fromEnv && fromClaim !== fromEnv ? `claim de worktree do checkout, sessão ${fromClaim}` : "claim de worktree do checkout");
    const ownSessionSource: string | null = sources.join(" + ") || null;

    let unverifiable: string | null;
    try {
      unverifiable = deps.registryUnverifiable(repoRoot);
    } catch (e) {
      unverifiable = (e as Error).message;
    }
    let ended: ReadonlyMap<string, string> = new Map();
    try {
      ended = deps.endedSessions(repoRoot);
    } catch {
      // Sem o log de lifecycle a claim segue valendo (erra para o lado de segurar).
    }

    const start = deps.now();
    // Inteiro (#15220): `process.uptime()` é fracionário e o `spawnSync` recusa `timeout` não inteiro.
    const budget = deps.manual ? MANUAL_GH_TOTAL_BUDGET_MS : Math.floor(Math.min(GH_TOTAL_BUDGET_MS, GH_PROCESS_DEADLINE_MS - deps.elapsedMs()));
    const callTimeout = deps.manual ? MANUAL_GH_CALL_TIMEOUT_MS : GH_CALL_TIMEOUT_MS;
    const lookups: IssueClaimLookup[] = [];
    const releasedWarnings: string[] = [];
    for (const issue of issues) {
      // Registro primeiro na lista (ordem da mensagem de recusa), github depois.
      const holders: ClaimHolder[] = [];
      const githubHolders: ClaimHolder[] = [];
      const errors: string[] = [];
      // Comentários antes do registro (#15435): o release no GitHub decide se a
      // claim que a cópia local de `data/sessions/` ainda mostra já foi solta.
      let comments: unknown = null;
      const left = budget - (deps.now() - start);
      if (left < GH_MIN_CALL_MS) {
        errors.push("comentário diaria-claim não lido: tempo do preflight esgotado");
      } else {
        try {
          comments = deps.fetchComments(issue, Math.min(callTimeout, left));
          const assessed = assessGithubClaims(comments, {
            excludeSessionId: ownSessionId ?? "",
            now: deps.now(),
            endedSessions: ended,
          });
          if (!assessed) errors.push("comentários da issue em formato desconhecido");
          else {
            // Sem identidade, toda claim ativa conta (pode ser a própria: vira aviso).
            const byOther = githubClaimedByOther(assessed.activeClaims, ownIds);
            const others = ownSessionId ? (byOther ? [byOther] : []) : assessed.activeClaims;
            for (const c of others) githubHolders.push({ sessionId: c.sessionId, kind: c.kind, source: "github", host: c.host || undefined, at: c.at });
          }
        } catch (e) {
          comments = null;
          errors.push(`comentário diaria-claim: ${(e as Error).message.slice(0, 200)}`);
        }
      }
      if (unverifiable !== null) {
        errors.push(`session-registry ilegível: ${unverifiable.slice(0, 200)}`);
      } else {
        try {
          // A sessão do registro cuja claim já foi solta sai da busca e a
          // seguinte é consultada: uma solta não esconde outra que segura.
          const exclude = [...ownIds];
          for (let i = 0; i < MAX_REGISTRY_HOLDER_PROBES; i++) {
            const rec = deps.registryHolder(repoRoot, issue, exclude);
            if (!rec || exclude.includes(rec.sessionId)) break;
            const gh = latestGithubMarkersForSession(comments, rec.sessionId);
            const released = registryClaimReleasedReason({
              registryClaimAt: rec.claimedAt,
              githubClaimAt: gh?.claimAt,
              githubReleaseAt: gh?.releaseAt,
              endedAt: ended.get(rec.sessionId),
            });
            if (released === null) {
              holders.push({ sessionId: rec.sessionId, kind: rec.kind, source: "registry", host: rec.machineTag });
              break;
            }
            releasedWarnings.push(
              `[#15435] a cópia local de data/sessions/ ainda lista a #${issue} na claim da sessão ${rec.sessionId} (${rec.kind}), ` +
                `mas ela já foi solta (${released}): o sync do Drive ainda não chegou. Não barra a PR.`,
            );
            exclude.push(rec.sessionId);
          }
        } catch (e) {
          errors.push(`session-registry: ${(e as Error).message.slice(0, 200)}`);
        }
      }
      lookups.push({ issue, holders: [...holders, ...githubHolders], errors });
    }
    const decided = decidePrCreateClaims({ lookups, ownSessionId, ownSessionSource, ownSessionIds: ownIds });
    const divergence = idDivergenceWarning(fromEnv, fromClaim);
    const warn = [...decided.warn, ...overflowWarn, ...releasedWarnings, ...(divergence ? [divergence] : [])];
    return { deny: decided.deny, warn };
  } catch (e) {
    return { deny: [], warn: [`[#15122] claims das issues da PR não conferidas (${(e as Error).message.slice(0, 200)})`] };
  }
}

/** I/O do teto de PRs abertas (#16838), injetável no teste. */
export interface OpenPrCapDeps {
  measure: (timeoutMs: number) => ReturnType<typeof readOpenPrCap>;
  branch: () => string | null;
  /** Nomes das labels da issue; lança em falha. */
  issueLabels: (issue: number, timeoutMs: number) => string[];
  now?: () => number;
  /** Tempo já gasto pelo processo do preflight, em ms. */
  elapsedMs?: () => number;
}

const defaultOpenPrCapDeps = (root: string): OpenPrCapDeps => ({
  measure: (timeoutMs) => readOpenPrCap(spawnSync, undefined, timeoutMs),
  branch: defaultClaimDeps(root).branch,
  issueLabels: (issue, timeoutMs) => {
    const r = spawnSync("gh", ["issue", "view", String(issue), "--json", "labels"], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: timeoutMs, killSignal: "SIGKILL",
    });
    if (r.error) throw new Error(`gh não rodou: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`gh issue view saiu ${r.status}`);
    return (JSON.parse(r.stdout) as { labels: { name: string }[] }).labels.map((l) => l.name);
  },
});

/**
 * Sem vaga, consulta as labels das issues da PR: só `P0` passa. Nunca lança.
 * Mesmo orçamento de `checkPrClaims`: estourar o teto do hook derrubaria todas
 * as checagens do preflight.
 */
export function checkOpenPrCapGate(body: string | null, deps: OpenPrCapDeps, manual = false): { deny: string[]; warn: string[] } {
  try {
    const now = deps.now ?? Date.now;
    const elapsedMs = deps.elapsedMs ?? (() => process.uptime() * 1000);
    const start = now();
    const budget = manual ? MANUAL_GH_TOTAL_BUDGET_MS : Math.floor(Math.min(GH_TOTAL_BUDGET_MS, GH_PROCESS_DEADLINE_MS - elapsedMs()));
    const callTimeout = manual ? MANUAL_GH_CALL_TIMEOUT_MS : GH_CALL_TIMEOUT_MS;
    const left = () => Math.floor(budget - (now() - start));
    if (left() < GH_MIN_CALL_MS) {
      return { deny: [], warn: ["[#16838] teto de PRs abertas não conferido: tempo do preflight esgotado (confira com npx tsx scripts/check-open-pr-cap.ts)"] };
    }
    const measured = deps.measure(Math.min(callTimeout, left()));
    const p0: number[] = [];
    const unchecked: string[] = [];
    if (measured.verified && measured.slots === 0) {
      if (body === null) unchecked.push("corpo da PR não determinável: as issues que ela fecha são desconhecidas");
      for (const issue of prClaimIssues(extractClosingIssueNumbers(body ?? ""), deps.branch())) {
        if (left() < GH_MIN_CALL_MS) {
          unchecked.push(`labels da #${issue} não lidas: tempo do preflight esgotado`);
          continue;
        }
        try {
          if (deps.issueLabels(issue, Math.min(callTimeout, left())).includes("P0")) {
            p0.push(issue);
            break;
          }
        } catch (e) {
          unchecked.push(`labels da #${issue} não lidas: ${(e as Error).message.slice(0, 200)}`);
        }
      }
    }
    const why = p0.length === 0 && unchecked.length ? unchecked.join("; ") : null;
    const decided = decideOpenPrCapGate(measured, p0, why);
    return { deny: decided.deny, warn: [...decided.warn, ...(why ? [`[#16838] a exceção de P0 não foi conferida (${why})`] : [])] };
  } catch (e) {
    return { deny: [], warn: [`[#16838] teto de PRs abertas não conferido (${(e as Error).message.slice(0, 200)})`] };
  }
}

export interface PreflightIo {
  /** Lê o corpo do stdin; lança quando o stdin não pode ser lido. */
  readStdin: () => string;
  /** Motivo do corpo não determinável vindo do hook (`DIARIA_PREFLIGHT_BODY_UNKNOWN`). */
  bodyUnknownFromEnv: () => string | undefined;
  /** Conferência de claims (#15122); ausente = não confere (testes das outras regras). */
  claims?: (body: string | null, root: string, manual?: boolean) => PrCreateClaimResult;
  /** Teto de PRs abertas (#16838); ausente = não confere. */
  openPrCap?: (body: string | null, root: string, manual?: boolean) => { deny: string[]; warn: string[] };
  /** Grava o comprovante do `--receipt` (#16701). */
  receipt?: (input: ReceiptInput, warn: string[]) => void;
}

const defaultIo: PreflightIo = {
  readStdin: () => readFileSync(0, "utf8"),
  bodyUnknownFromEnv: () => process.env.DIARIA_PREFLIGHT_BODY_UNKNOWN,
  claims: (body, root, manual) => checkPrClaims(body, { ...defaultClaimDeps(root), manual }),
  openPrCap: (body, root, manual) => checkOpenPrCapGate(body, defaultOpenPrCapDeps(root), manual),
  receipt: (input, warn) => writeReceipt(input, { warn }),
};

export async function runPreflight(
  argv: string[],
  root = ROOT,
  io: PreflightIo = defaultIo,
): Promise<{ code: number; result: PrCreatePreflightResult & { body_unknown_reason: string | null } }> {
  const { values, flags } = parseArgs(argv);
  const base = values["base"] ?? "origin/master";

  let body: string | null = null;
  let bodyUnknownReason: string | null = values["body-unknown"] ?? io.bodyUnknownFromEnv() ??"corpo não informado ao guard";
  if (flags.has("body-stdin")) {
    try {
      body = io.readStdin();
      bodyUnknownReason = null;
    } catch (e) {
      bodyUnknownReason = `stdin ilegível: ${(e as Error).message}`;
    }
  } else if (values["body-file"]) {
    try {
      body = readFileSync(resolve(values["body-file"]), "utf8");
      bodyUnknownReason = null;
    } catch (e) {
      bodyUnknownReason = `--body-file ilegível: ${(e as Error).message}`;
    }
  }

  let stats: DiffLineStats | null = null;
  let statsError: string | null = null;
  try {
    stats = getDiffLineStats(base, "HEAD", { cwd: root, mergeBase: true, excludeLockfiles: true });
  } catch (e) {
    statsError = (e as Error).message.slice(0, 300);
  }

  const snap = git(["status", "--porcelain", "--untracked-files=all", "--", SNAPSHOTS_DIR], root);
  const dirtySnapshots = snap.status === 0 ? parsePorcelainPaths(snap.stdout) : null;

  const result = decidePrCreatePreflight({
    invariants: await invariantsStatus(root),
    dirtySnapshots,
    stats,
    statsError,
    body,
    bodyUnknownReason,
    warnOnlyReason: values["warn-only"] ?? null,
    claims: io.claims ? io.claims(body, root, flags.has("receipt")) : null,
    openPrCap: io.openPrCap ? io.openPrCap(body, root, flags.has("receipt")) : null,
  });
  let code = result.deny.length ? 1 : 0;
  if (flags.has("receipt") && code === 0) {
    // Só comprova o que foi de fato conferido: corpo lido e diff medido.
    const head = git(["rev-parse", "HEAD"], root);
    let failure: string | null = null;
    if (body === null) failure = `corpo não lido (${bodyUnknownReason})`;
    else if (!stats) failure = `diff contra ${base} não medido (${statsError}); rode git fetch origin`;
    else if (head.status !== 0) failure = `HEAD ilegível (${head.stderr.slice(0, 200)})`;
    else if (!io.receipt) failure = "sem gravador de comprovante";
    else {
      try {
        io.receipt({ root, head: head.stdout.trim(), base, body }, result.warn);
      } catch (e) {
        failure = (e as Error).message.slice(0, 200);
      }
    }
    if (failure) {
      result.warn.push(`[#16701] comprovante não gravado: ${failure}`);
      code = 3;
    }
  }
  return { code, result: { ...result, body_unknown_reason: body === null ? bodyUnknownReason : null } };
}

if (isMainModule(import.meta.url)) {
  runPreflight(process.argv.slice(2)).then(
    ({ code, result }) => {
      process.stdout.write(JSON.stringify(result) + "\n");
      if (process.argv.includes("--receipt")) {
        if (code === 0) console.error("check-pr-create-preflight: comprovante gravado (#16701)");
        if (code === 3) console.error(result.warn.filter((w) => w.includes("comprovante não gravado")).join("\n"));
      }
      process.exit(code);
    },
    (e) => {
      console.error("check-pr-create-preflight:", e instanceof Error ? e.message : e);
      process.exit(2);
    },
  );
}
