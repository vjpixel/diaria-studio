/**
 * test/route-issue-chained-claim-release-14608.test.ts (#14608)
 *
 * Recorrência da #13605: o overnight `e88d1eda` (300, 01/12/2026) roteou a
 * #14432 para develop num comando ENCADEADO (`read-issue-thread … && T=$(date
 * …) && npx tsx scripts/route-issue.ts … | head -6; gh issue create …`). O
 * hook `inject-session-id` só injetava `--session-id` em chamada standalone,
 * o `route-issue.ts` rodou sem a flag e, sem ela, não solta claim nenhuma
 * (#13671). A claim `overnight` ficou no GitHub até o fim da rodada (2h10) e o
 * `check-pre-dispatch-claim --announce` da sessão develop deu `ocupada`.
 *
 * Fix: o hook injeta a flag colada no caminho do `route-issue.ts` também no
 * comando encadeado. O teste encadeia hook → CLI → `routeIssue` → veredito do
 * `check-pre-dispatch-claim` com o comando real do incidente.
 *
 * Sempre com `GhRunFn` e registro em memória: nunca `gh` real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error TS7016: hook em .mjs sem .d.ts (mesmo caso de test/inject-session-id-hook.test.ts).
import { buildUpdatedCommand, injectSessionIdIntoChainedRouteIssue, topLevelCodeMask } from "../.claude/hooks/inject-session-id.mjs";
import { parseArgs, routeIssue, type ClaimRegistryPort, type GhRunFn } from "../scripts/route-issue.ts";
import { assessGithubClaims, formatClaimComment } from "../scripts/lib/github-claim-marker.ts";
import { combineVerdict } from "../scripts/check-pre-dispatch-claim.ts";
import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";

const NOW = new Date("2026-12-01T17:45:57Z");
const OVERNIGHT = "e88d1eda-9790-49af-928d-bf98f9e150b1";
const DEVELOP = "dddddddd-0000-0000-0000-000000000000";

/** Comando que a overnight rodou de fato às 17:45:49Z (transcript da sessão). */
const INCIDENT =
  "S=/tmp/scratchpad; mv $S/wd.md $S/issue-nova-1764607001.md; " +
  "npx tsx scripts/read-issue-thread.ts --issue 14432 >/dev/null && T=$(date -u +%Y-%m-%dT%H:%M:%SZ) && " +
  'npx tsx scripts/route-issue.ts --triaged-at "$T" --issue 14432 --track develop ' +
  '--reason "item 3 (conferência do Editar post do LinkedIn, 26w48) exige o Chrome logado; itens 1, 2, 4, 5 já em 0c9a204a" | head -6; ' +
  'gh issue create --title "Watchdog do LinkedIn" --label bug --label P3 --body-file $S/issue-nova-1764607001.md | tail -1';

interface Comment {
  body: string;
  authorAssociation: string;
  createdAt: string;
}

function fakeGh(comments: Comment[]): { run: GhRunFn; comments: Comment[] } {
  const state = { labels: [] as string[], body: "corpo", comments: [...comments] };
  const run: GhRunFn = (args): GhSpawnResult => {
    if (args[0] === "issue" && args[1] === "view") {
      if (args.includes("-q") && args.includes(".body")) return { status: 0, stdout: `${state.body}\n`, stderr: "" };
      return {
        status: 0,
        stdout: JSON.stringify({ labels: state.labels.map((name) => ({ name })), body: state.body, state: "OPEN", comments: state.comments }),
        stderr: "",
      };
    }
    if (args[0] === "issue" && args[1] === "edit") {
      const addIdx = args.indexOf("--add-label");
      if (addIdx !== -1) for (const l of args[addIdx + 1].split(",")) if (!state.labels.includes(l)) state.labels.push(l);
      const removeIdx = args.indexOf("--remove-label");
      if (removeIdx !== -1) {
        const rm = new Set(args[removeIdx + 1].split(","));
        state.labels = state.labels.filter((l) => !rm.has(l));
      }
      const bodyIdx = args.indexOf("--body");
      if (bodyIdx !== -1) state.body = args[bodyIdx + 1];
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "comment") {
      state.comments.push({ body: args[args.indexOf("--body") + 1], authorAssociation: "OWNER", createdAt: NOW.toISOString() });
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "api") return { status: 0, stdout: JSON.stringify({ number: 14432, author_association: "OWNER" }), stderr: "" };
    throw new Error(`unexpected gh args: ${args.join(" ")}`);
  };
  return { run, comments: state.comments };
}

function fakeRegistry(holders: Array<{ kind: string; sessionId: string; machineTag: string }>) {
  const live = [...holders];
  const port: ClaimRegistryPort = {
    localTag: "300",
    holders: () => [...live],
    unclaim: (_kind, sessionId) => {
      const i = live.findIndex((h) => h.sessionId === sessionId);
      if (i !== -1) live.splice(i, 1);
      return { ok: true, reason: "unclaimed" };
    },
  };
  return { port, live };
}

/** Argumentos do `route-issue.ts` no comando, como o shell os entregaria
 * (aspas simples/duplas, `$T` já trocado por um ISO). Suficiente pro
 * comando do teste, não um parser de shell. */
function routeIssueArgv(command: string): string[] {
  const start = command.indexOf("scripts/route-issue.ts") + "scripts/route-issue.ts".length;
  const end = command.indexOf(" | head", start);
  const seg = command.slice(start, end).replace(/"\$T"/, "2026-12-01T17:45:44Z");
  const out: string[] = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(seg)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

describe("#14608 — route-issue encadeado recebe --session-id e solta a própria claim", () => {
  it("cenário do incidente: rotear para develop num comando encadeado deixa a issue livre para check-pre-dispatch-claim", () => {
    const updated = buildUpdatedCommand(INCIDENT, OVERNIGHT, 4242);
    assert.ok(updated, "o hook precisa reescrever o comando encadeado");
    assert.ok(
      updated.includes(`npx tsx scripts/route-issue.ts --session-id '${OVERNIGHT}' --triaged-at`),
      updated,
    );
    // O resto do bloco fica byte a byte igual.
    assert.equal(updated.replace(` --session-id '${OVERNIGHT}'`, ""), INCIDENT);

    const parsed = parseArgs(routeIssueArgv(updated));
    assert.ok(!("error" in parsed), JSON.stringify(parsed));
    assert.equal(parsed.sessionId, OVERNIGHT);

    const gh = fakeGh([
      {
        body: formatClaimComment({ kind: "overnight", sessionId: OVERNIGHT, host: "300", at: "2026-12-01T17:43:20.125Z" }),
        authorAssociation: "OWNER",
        createdAt: "2026-12-01T17:43:21Z",
      },
    ]);
    const reg = fakeRegistry([{ kind: "overnight", sessionId: OVERNIGHT, machineTag: "300" }]);
    const before = assessGithubClaims(gh.comments, { excludeSessionId: DEVELOP, now: NOW.getTime() });
    assert.equal(before?.claimedByOther?.sessionId, OVERNIGHT, "pré-condição: a develop vê a claim da overnight");

    const r = routeIssue({ ...parsed, cwd: "/tmp", ghRun: gh.run, now: NOW, claimRegistry: reg.port, endedSessions: () => new Map() });
    assert.equal(r.ok, true, r.error);
    assert.equal(reg.live.length, 0, "claim solta no registro");

    const after = assessGithubClaims(gh.comments, { excludeSessionId: DEVELOP, now: NOW.getTime() });
    assert.equal(after?.claimedByOther, null, "claim solta no GitHub");
    const verdict = combineVerdict({
      author: true,
      plan: null,
      registry: null,
      github: after?.claimedByOther,
      openPr: { verdict: "no-open-pr", issueNumber: 14432, matches: [], recommendation: "" },
    });
    assert.equal(verdict.verdict, "livre");
  });

  it("antes do fix (sem a flag) a mesma chamada deixava a claim: o lado que o teste discrimina", () => {
    const parsed = parseArgs(routeIssueArgv(INCIDENT));
    assert.ok(!("error" in parsed));
    assert.equal(parsed.sessionId, undefined);
  });

  it("injeta em cada route-issue.ts do bloco e respeita o que já traz --session-id", () => {
    const cmd =
      "cd x && npx tsx scripts/route-issue.ts --issue 1 --track develop --session-id abc && " +
      "npx tsx scripts/route-issue.ts --issue 2 --track develop --reason r; FOO=1 npx tsx scripts/route-issue.ts --issue 3 --track bloqueada";
    assert.equal(
      injectSessionIdIntoChainedRouteIssue(cmd, "sid"),
      "cd x && npx tsx scripts/route-issue.ts --issue 1 --track develop --session-id abc && " +
        "npx tsx scripts/route-issue.ts --session-id 'sid' --issue 2 --track develop --reason r; " +
        "FOO=1 npx tsx scripts/route-issue.ts --session-id 'sid' --issue 3 --track bloqueada",
    );
  });

  it("menção em aspas, heredoc ou crase nunca recebe a flag", () => {
    const untouched = [
      `gh issue comment 5 --body "x && npx tsx scripts/route-issue.ts --issue 5"; echo ok`,
      "echo `npx tsx scripts/route-issue.ts --issue 1`; ls",
      "cat > /tmp/a.md <<'EOF'\nnpx tsx scripts/route-issue.ts --issue 1\nEOF\necho ok",
      "git log | grep scripts/route-issue.ts",
      "echo 'aspa aberta && npx tsx scripts/route-issue.ts --issue 1",
    ];
    for (const cmd of untouched) assert.equal(injectSessionIdIntoChainedRouteIssue(cmd, "sid"), null, cmd);
  });

  it("chamada real DEPOIS de um heredoc recebe a flag; a do corpo, não", () => {
    const cmd = "cat > /tmp/a.md <<'EOF'\nnpx tsx scripts/route-issue.ts --issue 1\nEOF\nnpx tsx scripts/route-issue.ts --issue 2 --track develop";
    assert.equal(
      injectSessionIdIntoChainedRouteIssue(cmd, "sid"),
      "cat > /tmp/a.md <<'EOF'\nnpx tsx scripts/route-issue.ts --issue 1\nEOF\nnpx tsx scripts/route-issue.ts --session-id 'sid' --issue 2 --track develop",
    );
  });

  it("topLevelCodeMask: heredoc sem terminador e here-string", () => {
    assert.equal(topLevelCodeMask("cat <<EOF\nsem fim"), null);
    const mask = topLevelCodeMask("cat <<< 'x' && ls");
    assert.ok(mask, "here-string não abre heredoc");
  });
});
