/**
 * #15204 — `githubClaimedByOther` é a fonte única da regra "quem reivindicou
 * primeiro vence": mora em `github-claim-marker.ts`, `assessGithubClaims` a usa
 * com uma identidade, e o preflight do `gh pr create` com duas. E o preflight
 * avisa quando o id do payload e o dono da claim de worktree divergem.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { assessGithubClaims, formatClaimComment, githubClaimedByOther } from "../scripts/lib/github-claim-marker.ts";
import { checkPrClaims, idDivergenceWarning, type ClaimCheckDeps } from "../scripts/check-pr-create-preflight.ts";

const s = (sessionId: string) => ({ sessionId });

describe("githubClaimedByOther (#15204)", () => {
  it("lista vazia: null", () => {
    assert.equal(githubClaimedByOther([], ["a"]), null);
  });

  it("sem claim própria, a primeira alheia vence", () => {
    assert.equal(githubClaimedByOther([s("x"), s("y")], ["a"])?.sessionId, "x");
  });

  it("a própria é a mais antiga: ninguém vence", () => {
    assert.equal(githubClaimedByOther([s("a"), s("x")], ["a"]), null);
  });

  it("alheia anterior à própria vence", () => {
    assert.equal(githubClaimedByOther([s("x"), s("a"), s("y")], ["a"])?.sessionId, "x");
  });

  it("com duas identidades, conta a mais antiga das próprias", () => {
    assert.equal(githubClaimedByOther([s("b"), s("x"), s("a")], ["a", "b"]), null);
    assert.equal(githubClaimedByOther([s("x"), s("b"), s("a")], ["a", "b"])?.sessionId, "x");
  });

  it("só claims próprias: null", () => {
    assert.equal(githubClaimedByOther([s("a"), s("b")], ["a", "b"]), null);
  });
});

describe("assessGithubClaims delega a githubClaimedByOther (#15204)", () => {
  const NOW = Date.parse("2026-12-11T04:00:00.000Z");
  const claim = (session: string, at: string) => ({
    body: formatClaimComment({ kind: "overnight", sessionId: session, host: "300", at }),
    authorAssociation: "OWNER",
  });
  const comments = [claim("old", "2026-12-11T01:00:00.000Z"), claim("mid", "2026-12-11T02:00:00.000Z"), claim("new", "2026-12-11T03:00:00.000Z")];

  it("claimedByOther bate com githubClaimedByOther(activeClaims, [exclude]) para cada sessão", () => {
    for (const exclude of ["old", "mid", "new", "fora", ""]) {
      const a = assessGithubClaims(comments, { excludeSessionId: exclude, now: NOW })!;
      assert.equal(a.claimedByOther, githubClaimedByOther(a.activeClaims, [exclude]), exclude);
    }
  });

  it("a mais antiga não vê ninguém; as outras veem a mais antiga", () => {
    assert.equal(assessGithubClaims(comments, { excludeSessionId: "old", now: NOW })?.claimedByOther, null);
    assert.equal(assessGithubClaims(comments, { excludeSessionId: "new", now: NOW })?.claimedByOther?.sessionId, "old");
    assert.equal(assessGithubClaims(comments, { excludeSessionId: "fora", now: NOW })?.claimedByOther?.sessionId, "old");
  });
});

describe("aviso de identidades divergentes no preflight (#15204)", () => {
  const PAYLOAD = "11111111-2222-3333-4444-555555555555";
  const WORKTREE = "8481ebc3-b807-41db-a16d-b9ce95f3ffbf";

  it("idDivergenceWarning: só com as duas identidades e diferentes", () => {
    assert.equal(idDivergenceWarning(null, WORKTREE), null);
    assert.equal(idDivergenceWarning(PAYLOAD, null), null);
    assert.equal(idDivergenceWarning(PAYLOAD, PAYLOAD), null);
    const w = idDivergenceWarning(PAYLOAD, WORKTREE);
    assert.ok(w);
    assert.match(w, /#15204/);
    assert.match(w, new RegExp(PAYLOAD));
    assert.match(w, new RegExp(WORKTREE));
  });

  function deps(env: string | null, worktree: string | null): ClaimCheckDeps {
    return {
      branch: () => "overnight/fix-15090-x",
      repoRoot: () => "/repo",
      toplevel: () => "/repo/.claude/worktrees/w",
      envSessionId: () => env ?? undefined,
      worktreeSessionId: () => worktree,
      registryUnverifiable: () => null,
      // O overnight (dono do worktree) segura a issue no registry.
      registryHolder: (_root, _issue, exclude) => (exclude.includes(WORKTREE) ? null : { sessionId: WORKTREE, kind: "overnight", machineTag: "300" }),
      fetchComments: () => [],
      endedSessions: () => new Map(),
      now: () => Date.parse("2026-12-11T04:00:00Z"),
      elapsedMs: () => 0,
    };
  }

  it("sessão manual no worktree do overnight: não nega (comportamento da #15176), mas avisa", () => {
    const r = checkPrClaims("Closes #15090", deps(PAYLOAD, WORKTREE));
    assert.deepEqual(r.deny, []);
    assert.equal(r.warn.filter((w) => w.includes("#15204")).length, 1, JSON.stringify(r));
  });

  it("ids iguais ou só um deles: sem o aviso", () => {
    for (const [env, wt] of [
      [WORKTREE, WORKTREE],
      [WORKTREE, null],
      [null, WORKTREE],
    ] as const) {
      const r = checkPrClaims("Closes #15090", deps(env, wt));
      assert.equal(r.warn.some((w) => w.includes("#15204")), false, `${env} ${wt}`);
    }
  });
});
