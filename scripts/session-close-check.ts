/** Read-only evidence for /memelab:encerra (#11524). Unknown checks block closure. */
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { listActiveSessions, resolveRepoRoot, type SessionRecord } from "./lib/session-registry.ts";
import { beaconPathsOverlap, normalizeBeaconPath } from "./lib/sessions/conflicts.ts";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { checkBackgroundProcesses, type BackgroundCheck } from "./check-session-background-processes.ts";
import { sleepSync } from "./lib/mergeable-reread.ts";
import { assessGithubClaims } from "./lib/github-claim-marker.ts";
import {
  hashPath, isUnchangedSinceSnapshot, normalizeCheckoutPath, readSnapshot, snapshotFilePath, type DirtySnapshot,
} from "../.claude/hooks/lib/session-dirty-snapshot.mjs";

type Run = (command: string, args: string[], cwd: string) => string;
const runCommand: Run = (command, args, cwd) => execFileSync(command, args, {
  cwd, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
});

export interface CloseReport {
  canClose: boolean;
  pending: string[];
  errors: string[];
  checkedWorktrees: string[];
  manualChecks: string[];
  /** Dirty entries that do not block closure (#11733): line-ending-only diffs and routine audience snapshots. */
  ignored: string[];
  /** Dirt that was already in the checkout when the session started (#11785): never affects canClose, stays visible. */
  preExisting: string[];
  /**
   * Dirt that appeared during the session but is attributed to ANOTHER active session (#14743): never affects
   * canClose, stays visible, nothing is cleaned. See `foreignOwner` for the criterion.
   */
  foreign: string[];
  /** How preExisting was attributed per checked worktree (#11785): start-of-session snapshot, or mtime fallback. */
  attribution: string[];
  /** Worth reporting, never affects canClose (#13991): e.g. a branch behind its upstream. */
  warnings: string[];
}

/** Waits before each new attempt of a `git fetch` that lost a ref lock race (#17311). */
const FETCH_LOCK_RETRY_MS = [500, 1500];

/**
 * Another session fetching the same remote at the same instant makes git exit with `cannot lock ref` (#17311).
 * Only that message is retried; any other failure, or this one after the last attempt, is thrown to the caller.
 */
function runRetryingRefLock(run: Run, command: string, args: string[], cwd: string,
  sleep: (ms: number) => void = sleepSync): string {
  for (let attempt = 0; ; attempt++) {
    try { return run(command, args, cwd); }
    catch (error) {
      const isFetch = command === "git" && args[0] === "fetch";
      if (!isFetch || attempt >= FETCH_LOCK_RETRY_MS.length || !String(error).includes("cannot lock ref")) throw error;
      sleep(FETCH_LOCK_RETRY_MS[attempt]);
    }
  }
}

/** Loads the start-of-session dirty snapshot (`.claude/hooks/session-start-dirty-snapshot.mjs`) of a checkout. */
export type SnapshotLoader = (sessionId: string, checkout: string) => DirtySnapshot | null;
const loadSnapshotFromTmp: SnapshotLoader = (sessionId, checkout) => {
  const path = snapshotFilePath(sessionId, checkout);
  return path ? readSnapshot(path) : null;
};

/** Routine Stage 0 audience snapshots, committed by `chore: snapshot de audiência`, never by the session (#11733). */
export function isRoutineAudienceSnapshot(path: string): boolean {
  return path === "context/audience-profile.md" || /^docs\/audience-history\/[^/]+\.md$/.test(path);
}

interface StatusEntry { code: string; path: string; line: string }

/** Parses `git status --porcelain=v1`; renames keep the destination path. Quoted paths stay as-is (never filtered). */
export function parsePorcelainStatus(status: string): StatusEntry[] {
  return status.split("\n").filter(Boolean).map(line => {
    const code = line.slice(0, 2);
    const rest = line.slice(3);
    const arrow = rest.indexOf(" -> ");
    return { code, path: arrow >= 0 ? rest.slice(arrow + 4) : rest, line };
  });
}

/** Only plain modifications (M in index and/or worktree, nothing else) can be line-ending-only. */
const isPlainModification = (code: string): boolean => /^[M ][M ]$/.test(code) && code !== "  ";

/** Latest of mtime/ctime (ms; ctime moves on rename/chmod and cannot be set by `touch -d`) of a regular file; undefined for missing files, directories or errors (never ignorable). */
const fileMtimeMs = (abs: string): number | undefined => {
  try { const st = statSync(abs); return st.isFile() ? Math.max(st.mtimeMs, st.ctimeMs) : undefined; } catch { return undefined; }
};

type Query = (command: string, args: string[], cwd?: string) => string | undefined;

/** Session start (ms): the earliest of the registry `startedAt` and the start-of-session snapshot; NaN if neither. */
function sessionStartMs(record: SessionRecord, snapshot: DirtySnapshot | null): number {
  const times = [Date.parse(record.startedAt), Date.parse(snapshot?.capturedAt ?? "")].filter(Number.isFinite);
  return times.length ? Math.min(...times) : NaN;
}

/**
 * Branch of a checkout's HEAD when the session started (#15507), from `git reflog show --date=unix
 * --format=%gd%x09%gs HEAD` (newest first, `HEAD@{<unix seconds>}\t<subject>`). The oldest `checkout: moving from
 * X to Y` at or after `startMs` says X was the branch then (`git switch` writes the same subject); none means HEAD
 * never moved since, so `current` is the start branch. Unknown start or unparsable lines change nothing.
 */
export function branchAtSessionStart(reflog: string, startMs: number, current: string): string {
  if (!Number.isFinite(startMs)) return current;
  let start = current;
  for (const line of reflog.split("\n")) {
    const m = /^\S*@\{(\d+)\}\tcheckout: moving from (\S+) to \S+$/.exec(line.trim());
    if (m && Number(m[1]) * 1000 >= startMs) start = m[2];
  }
  return start;
}

/**
 * Start branch of the shared main checkout (#15507), read only with an active peer (#15585). A reflog failure keeps the branch as the session's own (its
 * PR stays pending: blocking is the conservative side) and says so in `warnings`.
 */
function mainCheckoutStartBranch(path: string, current: string, startMs: number, run: Run, report: CloseReport): string {
  if (!Number.isFinite(startMs)) return current;
  try {
    const reflog = run("git", ["reflog", "show", "--date=unix", "--format=%gd%x09%gs", "HEAD"], path);
    return branchAtSessionStart(reflog, startMs, current);
  } catch (error) {
    report.warnings.push(`reflog do HEAD ilegível (${path}): ${String(error)}; PR da branch atual tratada como da sessão`);
    return current;
  }
}

/**
 * Commits that would vanish with the checkout (#13991). With an upstream: commits ahead of it (pending) and behind it
 * (warning, never blocks). Without one, or with an upstream whose remote branch is gone: commits not in ANY remote
 * (`HEAD --not --remotes`) are pending — a branch committed and never pushed has no PR either, so nothing else catches
 * it. `for-each-ref` (not `rev-parse @{upstream}`) tells "no upstream" (empty output) apart from a git failure (error).
 */
function checkPushState(path: string, branch: string, report: CloseReport, query: Query): void {
  const ref = query("git", ["for-each-ref", "--format=%(upstream:short)%09%(upstream:track)", `refs/heads/${branch}`], path);
  if (ref === undefined) return;
  const [upstream = "", track = ""] = ref.trim().split("\t");
  if (upstream && !track.includes("gone")) {
    // Refresh remote evidence; stale tracking refs must not certify a push.
    const remote = query("git", ["config", "--get", `branch.${branch}.remote`], path)?.trim();
    if (remote && remote !== ".") query("git", ["fetch", "--no-tags", remote], path);
    const ahead = query("git", ["rev-list", "--count", "@{upstream}..HEAD"], path)?.trim();
    if (ahead && ahead !== "0") report.pending.push(`commits não enviados: ${path} (${ahead})`);
    const behind = query("git", ["rev-list", "--count", "HEAD..@{upstream}"], path)?.trim();
    if (behind && behind !== "0") {
      report.warnings.push(`branch atrás do upstream ${upstream}: ${path} (${behind}); conferir antes de seguir trabalhando`);
    }
    return;
  }
  // No usable upstream: refresh every remote, then count what no remote has. A failed fetch is an error (blocks).
  query("git", ["fetch", "--no-tags", "--all"], path);
  const local = query("git", ["rev-list", "--count", "HEAD", "--not", "--remotes"], path)?.trim();
  const why = upstream ? `upstream ${upstream} sumiu do remoto` : "sem upstream";
  if (local && local !== "0") report.pending.push(`commits só locais (${why}, em nenhum remoto): ${path} (${local})`);
}

const beaconPathsOf = (s: SessionRecord): string[] => [...(s.touched_paths ?? []), ...(s.dirty_paths ?? [])];

/**
 * Attribution by authorship, not by time (#14743), the criterion of `session-registry end` (#6168,
 * `evaluateEndGuard`) made stricter because this check certifies "nothing forgotten". `rootRel` is the entry path
 * relative to the repo root (the form the beacon records). Returns the reason when the entry is someone else's dirt,
 * `null` when it stays blocking:
 *  - this session's own beacon (`touched_paths`/`dirty_paths`) covers the path: blocking, always;
 *  - an active peer session declares the path in its beacon: foreign, naming the probable owner;
 *  - nobody declares it (the peer may have written it through a script, which the beacon does not see): foreign only
 *    in the MAIN checkout (`inMainCheckout`, the only one peers share; a `.claude/worktrees/x` of this session is
 *    nobody else's, #14757), if this session HAS a beacon (so its own Edit/Write would be listed), the entry is
 *    unstaged (staging is a session action) and another session is active on this machine. Otherwise blocking.
 * Writes this session made through Bash are invisible to the beacon too; the summary keeps `foreign` visible so the
 * agent can still claim one back.
 */
export function foreignOwner(rootRel: string, code: string, session: SessionRecord, peers: SessionRecord[],
  inMainCheckout = true): string | null {
  const path = normalizeBeaconPath(rootRel);
  if (path === "" || path.startsWith("..")) return null;
  if (beaconPathsOf(session).some(p => beaconPathsOverlap(p, path))) return null;
  const label = (p: SessionRecord): string => `${p.kind} ${p.sessionId}`;
  const owners = peers.filter(p => beaconPathsOf(p).some(q => beaconPathsOverlap(q, path)));
  if (owners.length) return `declarado por outra sessão ativa: ${owners.map(label).join(", ")}`;
  const hasBeacon = session.touched_paths !== undefined || session.dirty_paths !== undefined;
  const unstaged = code[0] === " " || code === "??";
  if (inMainCheckout && hasBeacon && unstaged && peers.length) {
    return `fora do beacon desta sessão; dono não declarado, sessões ativas: ${peers.map(label).join(", ")}`;
  }
  return null;
}

/** Without a registry record there is no session start: window for claim comments and for attributing stashes (#15199). */
const UNREGISTERED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Every `--worktree` (parseArgs keeps only the last one, #15199). */
export function worktreeArgs(argv: string[]): string[] {
  return argv.flatMap((a, i) => {
    if (a.startsWith("--worktree=")) return [a.slice("--worktree=".length)];
    const next = argv[i + 1];
    return a === "--worktree" && next !== undefined && !next.startsWith("--") ? [next] : [];
  }).filter(Boolean);
}

/** GitHub `diaria-claim` markers still held by an unregistered session, in the repo of `path` (#15199). */
function checkGithubClaims(path: string, sessionId: string, report: CloseReport, query: Query): void {
  const since = new Date(Date.now() - UNREGISTERED_WINDOW_MS).toISOString();
  const raw = query("gh", ["api", "--paginate",
    `repos/{owner}/{repo}/issues/comments?since=${since}&per_page=100`,
    "--jq", '.[] | select(.body | contains("diaria-claim")) | {body, author_association, user: {login: .user.login}, issue_url}'], path);
  if (raw === undefined) return;
  const byIssue = new Map<string, unknown[]>();
  try {
    for (const line of raw.split("\n").filter(Boolean)) {
      const comment: { issue_url: string } = JSON.parse(line);
      byIssue.set(comment.issue_url, [...(byIssue.get(comment.issue_url) ?? []), comment]);
    }
  } catch (error) { report.errors.push(`Resposta de comentários inválida: ${String(error)}`); return; }
  for (const [url, comments] of byIssue) {
    if (!assessGithubClaims(comments, { excludeSessionId: sessionId })?.ownClaim) continue;
    const entry = `claim no GitHub: ${url.replace(/^.*\/repos\//, "").replace("/issues/", "#")}`;
    if (!report.pending.includes(entry)) report.pending.push(entry);
  }
}

/** Does not infer process liveness from registry.pid (an ephemeral beacon PID). */
export function checkSessionClose(root: string, session: SessionRecord | undefined,
  extraWorktrees: string[] = [], run: Run = runCommand,
  mtimeMs: (abs: string) => number | undefined = fileMtimeMs,
  loadSnapshot: SnapshotLoader = loadSnapshotFromTmp,
  hash: (abs: string) => string | null = hashPath,
  /** Other active sessions on this machine (#14743), for `foreignOwner`. */
  peers: SessionRecord[] = [],
  /** ID of a session absent from the registry (#15199): enables the mechanical checks on `extraWorktrees`. */
  unregisteredId?: string): CloseReport {
  const report: CloseReport = { canClose: false, pending: [], errors: [], checkedWorktrees: [], ignored: [],
    preExisting: [], foreign: [], attribution: [], warnings: [], manualChecks: ["tasks/agents em segundo plano", "promessas e follow-ups no transcript"] };
  const sessionId = session?.sessionId ?? unregisteredId;
  if (sessionId === undefined || (!session && !extraWorktrees.length)) {
    report.errors.push("Sessão não encontrada no registry; confirme a identidade e passe --worktree '<caminho>' "
      + "para cada checkout usado.");
    return report;
  }
  if (!session) {
    report.warnings.push("sessão não registrada: só as checagens mecânicas dos worktrees informados valem");
  }
  const record: SessionRecord = session
    ?? { sessionId, kind: "interactive", machineTag: "", startedAt: "", lastHeartbeat: "" };
  const query = (command: string, args: string[], cwd = root): string | undefined => {
    try { return runRetryingRefLock(run, command, args, cwd); }
    catch (error) { report.errors.push(`${command} ${args.join(" ")} (${cwd}): ${String(error)}`); return undefined; }
  };
  for (const issue of record.claimed_issues ?? []) report.pending.push(`claim: #${issue}`);
  for (const issue of record.claimed_foreign_issues ?? []) report.pending.push(`claim: ${issue}`);
  const branches = new Set<string>(record.branch ? [record.branch] : []);
  // Keyed by normalizeCheckoutPath (#13537): git prints `C:/x`, resolve() gives `C:\x` and the harness may hand
  // `c:\x`, all the same checkout. The value keeps the first readable form for the messages.
  const paths = new Map<string, string>();
  const addPath = (abs: string): void => {
    const key = normalizeCheckoutPath(abs);
    if (!paths.has(key)) paths.set(key, abs);
  };
  for (const p of [...extraWorktrees, ...(record.worktrees ?? []).map(w => w.path)]) addPath(resolve(root, p));
  const worktrees = session ? query("git", ["worktree", "list", "--porcelain"]) : undefined;
  // Discover the current location of the session branch, never all peer worktrees.
  for (const block of worktrees?.split("\n\n") ?? []) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    // Same key as the session paths above; without it the session's own worktree was checked twice,
    // doubling every pending entry (#13537).
    if (path && branch && branches.has(branch)) addPath(resolve(path));
  }
  if (!paths.size) report.errors.push("Nenhum worktree atribuído; informe --worktree pelo histórico da sessão.");
  const mainKey = normalizeCheckoutPath(resolve(root));
  // PRs are queried from the checkout that holds the branch: `--worktree` may belong to another repo (#15199).
  const branchDirs = new Map<string, Set<string>>();
  const foreignBranches = new Set<string>();
  // Unregistered session: earliest start-of-session snapshot, if the hook ran, dates the stashes.
  let snapshotStart = Infinity;
  for (const path of paths.values()) {
    report.checkedWorktrees.push(path);
    // #14757: only the main checkout is shared with peers; the 3rd criterion of foreignOwner does not apply elsewhere.
    const inMainCheckout = normalizeCheckoutPath(path) === mainKey;
    const snapshot = loadSnapshot(sessionId, path);
    if (snapshot) snapshotStart = Math.min(snapshotStart, Date.parse(snapshot.capturedAt) || Infinity);
    if (!session) checkGithubClaims(path, sessionId, report, query);
    // With a snapshot, untracked files are listed one by one (as in the snapshot), so each is matched by hash.
    const status = query("git", ["status", "--porcelain=v1", `--untracked-files=${snapshot ? "all" : "normal"}`], path);
    if (status?.trim()) {
      const entries = parsePorcelainStatus(status);
      // Content diff ignoring CR at EOL: a CRLF-only working copy (core.autocrlf, Windows editor) has
      // no entry here. Any failure keeps every modification blocking (conservative, #11733).
      let contentChanged: Set<string> | undefined;
      if (entries.some(e => isPlainModification(e.code))) {
        const names = query("git", ["diff", "--ignore-space-at-eol", "--name-only", "HEAD"], path);
        if (names !== undefined) contentChanged = new Set(names.split("\n").filter(Boolean));
      }
      // Initial-state signal. Preferred (#11785): the start-of-session snapshot. Dirt that was there with the same
      // status code and content hash is pre-existing; a new file, a changed hash (even on a file that was already
      // dirty) or a changed code blocks. Fallback without a snapshot (#11733): a file last written BEFORE the session
      // started is very unlikely to have been touched by it (best-effort: mtime/ctime). Unknown mtime, directories,
      // quoted paths and deletions stay blocking; nothing is restored or removed.
      const startedMs = Date.parse(record.startedAt);
      const preExisting = (e: StatusEntry): boolean => {
        if (e.path.startsWith("\"")) return false;
        if (snapshot) return isUnchangedSinceSnapshot(snapshot, path, e, hash);
        if (!Number.isFinite(startedMs) || e.path.endsWith("/")) return false;
        if (!(e.code === "??" || e.code === " M")) return false; // staged entries are a session action
        const m = mtimeMs(resolve(path, e.path));
        return m !== undefined && m < startedMs;
      };
      const blocking: string[] = [];
      for (const entry of entries) {
        if (isRoutineAudienceSnapshot(entry.path)) {
          report.ignored.push(`snapshot de audiência rotineiro (não bloqueia): ${path}: ${entry.line}`);
        } else if (contentChanged && isPlainModification(entry.code) && !entry.path.startsWith("\"")
          && !contentChanged.has(entry.path)) {
          report.ignored.push(`só fim de linha (CRLF/LF, não bloqueia): ${path}: ${entry.line}`);
        } else if (preExisting(entry)) {
          report.preExisting.push(`${path}: ${entry.line}`);
        } else {
          const owner = entry.path.startsWith("\"") || entry.path.endsWith("/") ? null
            : foreignOwner(relative(root, resolve(path, entry.path)), entry.code, record, peers, inMainCheckout);
          if (owner) report.foreign.push(`${path}: ${entry.line} (${owner})`);
          else blocking.push(entry.line);
        }
      }
      if (blocking.length) report.pending.push(`mudanças não commitadas: ${path}\n${blocking.join("\n")}`);
      report.attribution.push(snapshot
        ? `${path}: foto do início da sessão (${snapshot.capturedAt}), por código de status e hash`
        : `${path}: sem foto do início da sessão, atribuição por hash impossível; usado o mtime (best-effort)`);
    }
    const branch = query("git", ["branch", "--show-current"], path)?.trim();
    if (branch) {
      branches.add(branch);
      // #15437: HEAD of the shared main checkout on a branch other than the one it was on when this session
      // started was switched by a peer; its PR is foreign (same authorship criterion as the dirt). Other
      // checkouts stay own. #15507: the start branch comes from the HEAD reflog, never from `record.branch`,
      // which `session-beacon.mjs` rewrites with the current HEAD on every tool call (this check included).
      // #15585: the reflog does not say WHO moved HEAD. Without another active session on this machine (the
      // `peers` condition of `foreignOwner`) the switch can only be this session's own (`git checkout -b`, merge
      // with `--delete-branch`), so its PR stays pending; the reflog is not even read.
      const startBranch = inMainCheckout && session && peers.length
        ? mainCheckoutStartBranch(path, branch, sessionStartMs(record, snapshot), run, report) : branch;
      if (startBranch !== branch) foreignBranches.add(branch);
      else foreignBranches.delete(branch);
      branchDirs.set(branch, (branchDirs.get(branch) ?? new Set()).add(path));
    } else if (branch === "") report.errors.push(`HEAD detached: ${path}; conferir commits da sessão.`);
    if (branch) checkPushState(path, branch, report, query);
  }
  for (const branch of branches) for (const dir of branchDirs.get(branch) ?? [root]) {
    // #12307: REST, não `gh pr list` (GraphQL). Sessão cloud do Claude Code bloqueia GraphQL
    // (HTTP 403), e o check nunca conseguia atestar o encerramento lá. `{owner}`/`{repo}` vêm do
    // remote do checkout; o `--jq` devolve o mesmo formato que `gh pr list --json` dava.
    const raw = query("gh", [
      "api",
      `repos/{owner}/{repo}/pulls?state=open&per_page=100&head={owner}:${encodeURIComponent(branch)}`,
      "--jq",
      "[.[] | {number, url: .html_url, headRefName: .head.ref}]",
    ], dir);
    if (raw !== undefined) {
      try {
        const prs: { number: number; url: string; headRefName: string }[] = JSON.parse(raw);
        for (const pr of prs) {
          const entry = `PR aberta: #${pr.number} ${pr.url}`;
          if (pr.headRefName !== branch) continue;
          if (foreignBranches.has(branch)) {
            const note = `${entry} (branch ${branch} do checkout compartilhado, trocada por outra sessão)`;
            if (!report.foreign.includes(note)) report.foreign.push(note);
          } else if (!report.pending.includes(entry)) report.pending.push(entry);
        }
      } catch (error) { report.errors.push(`Resposta de PR inválida: ${String(error)}`); }
    }
  }
  const stashStart = session ? Date.parse(session.startedAt)
    : Number.isFinite(snapshotStart) ? snapshotStart : Date.now() - UNREGISTERED_WINDOW_MS;
  const seenStashes = new Set<string>();
  for (const dir of session ? [root] : paths.values()) {
    const stashes = query("git", ["stash", "list", "--format=%H%x09%gd%x09%ct%x09%gs"], dir);
    for (const line of stashes?.trim().split("\n").filter(Boolean) ?? []) {
      const [sha, ref, seconds, ...subject] = line.split("\t");
      if (seenStashes.has(sha)) continue; // worktrees of one repo share the stash list
      seenStashes.add(sha);
      const label = `${ref} ${subject.join("\t")}${session ? "" : ` (${dir})`}`;
      if (Number(seconds) * 1000 >= stashStart) {
        report.pending.push(`stash desde início da sessão (confirmar autoria): ${label}`);
      } else if (!session) report.warnings.push(`stash antigo (conferir autoria): ${label}`);
    }
  }
  // canClose covers mechanical checks only; the skill must also clear manualChecks.
  report.canClose = report.pending.length === 0 && report.errors.length === 0;
  return report;
}

/** #16795: comando da ferramenta Bash vivo há mais de 10 min sob o `claude` da sessão bloqueia o encerramento. */
export function applyBackgroundCheck(report: CloseReport, check: BackgroundCheck): CloseReport {
  for (const line of check.stale) report.pending.push(`processo em segundo plano: ${line}`);
  if (check.error) report.errors.push(check.error);
  if (check.unverified) report.warnings.push(check.unverified);
  report.canClose = report.pending.length === 0 && report.errors.length === 0;
  return report;
}

if (isMainModule(import.meta.url)) {
  try {
    const { values } = parseArgs(process.argv.slice(2));
    const sessionId = values["session-id"] ?? process.env.DIARIA_INJECTED_SESSION_ID ?? process.env.CLAUDE_SESSION_ID;
    if (!sessionId) throw new Error("Informe o ID real da sessão com --session-id; não invente uma identidade.");
    const root = resolveRepoRoot();
    const active = listActiveSessions(root);
    const session = active.find(s => s.sessionId === sessionId);
    // #14743: peers on the same machine can share this checkout; other machines cannot.
    const peers = active.filter(s => s.sessionId !== sessionId && s.machineTag === session?.machineTag);
    const report = checkSessionClose(root, session, worktreeArgs(process.argv.slice(2)),
      undefined, undefined, undefined, undefined, peers, sessionId);
    applyBackgroundCheck(report, checkBackgroundProcesses());
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.canClose ? 0 : 1;
  } catch (error) { console.error(String(error)); process.exitCode = 1; }
}
