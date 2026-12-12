/**
 * #15435 — o preflight do `gh pr create` (#15122) barrava a PR de uma issue
 * cuja claim a dona já tinha soltado: a overnight do 300 rodou
 * `unclaim-issue` + `check-pre-dispatch-claim.ts --release` para a #15389, mas
 * a cópia LOCAL de `data/sessions/` no Neo ainda listava a issue (o sync do
 * Drive não tinha chegado) e o `gh pr create` da sessão do Neo foi recusado.
 * O release no GitHub atravessa máquina na hora e passa a valer contra a cópia
 * local; a claim ativa sem release continua barrando.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { registryClaimReleasedReason } from "../scripts/lib/pr-create-claim-check.ts";
import { checkPrClaims, type ClaimCheckDeps } from "../scripts/check-pr-create-preflight.ts";
import { formatClaimComment, formatReleaseComment, latestGithubMarkersForSession } from "../scripts/lib/github-claim-marker.ts";

const OVERNIGHT = "812fd3ca-4eee-4381-97af-e0ae4145b4f4";
const NEO = "11111111-2222-3333-4444-555555555555";
const OUTRA = "99999999-8888-7777-6666-555555555555";
const CLAIM_AT = "2026-12-12T18:00:00.000Z";
const RELEASE_AT = "2026-12-12T18:20:00.000Z";
const NOW = Date.parse("2026-12-12T18:30:00Z");

const claim = (sessionId: string, at = CLAIM_AT) => ({
  body: formatClaimComment({ kind: "overnight", sessionId, host: "300", at }),
  authorAssociation: "OWNER",
});
const release = (sessionId: string, at = RELEASE_AT) => ({
  body: formatReleaseComment({ sessionId, at }),
  authorAssociation: "OWNER",
});

/** Registro local defasado: lista as sessões dadas, na ordem, respeitando `exclude`. */
const staleRegistry =
  (entries: Array<{ sessionId: string; claimedAt?: string }>) =>
  (_root: string, _issue: number, exclude: readonly string[]) => {
    const e = entries.find((x) => !exclude.includes(x.sessionId));
    return e ? { sessionId: e.sessionId, kind: "overnight", machineTag: "300", claimedAt: e.claimedAt } : null;
  };

function deps(over: Partial<ClaimCheckDeps> = {}): ClaimCheckDeps {
  return {
    branch: () => "fix/15389-x",
    repoRoot: () => "/repo",
    toplevel: () => "/repo",
    envSessionId: () => NEO,
    worktreeSessionId: () => null,
    registryUnverifiable: () => null,
    registryHolder: () => null,
    fetchComments: () => [],
    endedSessions: () => new Map(),
    now: () => NOW,
    elapsedMs: () => 0,
    ...over,
  };
}

describe("registryClaimReleasedReason (#15435)", () => {
  it("release igual ou posterior à claim local solta", () => {
    assert.match(registryClaimReleasedReason({ registryClaimAt: CLAIM_AT, githubReleaseAt: RELEASE_AT }) ?? "", /release no GitHub/);
    assert.notEqual(registryClaimReleasedReason({ registryClaimAt: CLAIM_AT, githubReleaseAt: CLAIM_AT }), null);
  });

  it("release ANTERIOR à claim local (a sessão reivindicou de novo) não solta", () => {
    assert.equal(registryClaimReleasedReason({ registryClaimAt: RELEASE_AT, githubReleaseAt: CLAIM_AT }), null);
  });

  it("sem claimed_issues_at local, a referência é a claim no GitHub", () => {
    assert.notEqual(registryClaimReleasedReason({ githubClaimAt: CLAIM_AT, githubReleaseAt: RELEASE_AT }), null);
    assert.equal(registryClaimReleasedReason({ githubClaimAt: RELEASE_AT, githubReleaseAt: CLAIM_AT }), null);
  });

  it("sem referência nenhuma, a claim segue valendo (conservador)", () => {
    assert.equal(registryClaimReleasedReason({ githubReleaseAt: RELEASE_AT }), null);
    assert.equal(registryClaimReleasedReason({ registryClaimAt: "lixo", githubReleaseAt: RELEASE_AT }), null);
  });

  it("fim da sessão no lifecycle posterior à claim solta", () => {
    assert.match(registryClaimReleasedReason({ registryClaimAt: CLAIM_AT, endedAt: RELEASE_AT }) ?? "", /lifecycle/);
    assert.equal(registryClaimReleasedReason({ registryClaimAt: RELEASE_AT, endedAt: CLAIM_AT }), null);
  });
});

describe("latestGithubMarkersForSession (#15435)", () => {
  it("só autor confiável, só a sessão pedida, o mais recente", () => {
    const r = latestGithubMarkersForSession(
      [claim(OVERNIGHT), release(OVERNIGHT), release(OUTRA, "2026-12-12T19:00:00.000Z"), { ...release(OVERNIGHT, "2026-12-12T19:30:00.000Z"), authorAssociation: "NONE" }],
      OVERNIGHT,
    );
    assert.deepEqual(r, { claimAt: CLAIM_AT, releaseAt: RELEASE_AT });
    assert.equal(latestGithubMarkersForSession(null, OVERNIGHT), null);
  });
});

describe("checkPrClaims com a cópia local defasada (#15435)", () => {
  it("cenário do incidente: claim local ainda listada + release no GitHub mais novo: NÃO barra", () => {
    const r = checkPrClaims(
      "Closes #15389",
      deps({
        registryHolder: staleRegistry([{ sessionId: OVERNIGHT, claimedAt: CLAIM_AT }]),
        fetchComments: () => [claim(OVERNIGHT), release(OVERNIGHT)],
      }),
    );
    assert.deepEqual(r.deny, []);
    assert.equal(r.warn.length, 1, JSON.stringify(r.warn));
    assert.match(r.warn[0], /#15435.*#15389.*já foi solta \(release no GitHub/);
  });

  it("claim local sem claimed_issues_at, release posterior à claim do GitHub: NÃO barra", () => {
    const r = checkPrClaims(
      "Closes #15389",
      deps({ registryHolder: staleRegistry([{ sessionId: OVERNIGHT }]), fetchComments: () => [claim(OVERNIGHT), release(OVERNIGHT)] }),
    );
    assert.deepEqual(r.deny, []);
  });

  it("claim ativa sem release: barra", () => {
    const r = checkPrClaims(
      "Closes #15389",
      deps({ registryHolder: staleRegistry([{ sessionId: OVERNIGHT, claimedAt: CLAIM_AT }]), fetchComments: () => [claim(OVERNIGHT)] }),
    );
    assert.equal(r.deny.length, 1);
    assert.match(r.deny[0], new RegExp(OVERNIGHT));
  });

  it("claim só no registro local (sem marcador no GitHub) e sem release: barra", () => {
    const r = checkPrClaims("Closes #15389", deps({ registryHolder: staleRegistry([{ sessionId: OVERNIGHT, claimedAt: CLAIM_AT }]) }));
    assert.equal(r.deny.length, 1);
    assert.match(r.deny[0], /session-registry/);
  });

  it("release antigo e claim local mais nova (re-reivindicou): barra", () => {
    const r = checkPrClaims(
      "Closes #15389",
      deps({
        registryHolder: staleRegistry([{ sessionId: OVERNIGHT, claimedAt: "2026-12-12T18:25:00.000Z" }]),
        fetchComments: () => [claim(OVERNIGHT), release(OVERNIGHT)],
      }),
    );
    assert.equal(r.deny.length, 1);
  });

  it("release no GitHub não vale quando os comentários não foram lidos (gh falhou): barra", () => {
    const r = checkPrClaims(
      "Closes #15389",
      deps({
        registryHolder: staleRegistry([{ sessionId: OVERNIGHT, claimedAt: CLAIM_AT }]),
        fetchComments: () => {
          throw new Error("no route to host");
        },
      }),
    );
    assert.equal(r.deny.length, 1);
  });

  it("uma sessão solta não esconde outra do registro que ainda segura a issue", () => {
    const r = checkPrClaims(
      "Closes #15389",
      deps({
        registryHolder: staleRegistry([
          { sessionId: OVERNIGHT, claimedAt: CLAIM_AT },
          { sessionId: OUTRA, claimedAt: CLAIM_AT },
        ]),
        fetchComments: () => [claim(OVERNIGHT), release(OVERNIGHT)],
      }),
    );
    assert.equal(r.deny.length, 1);
    assert.match(r.deny[0], new RegExp(OUTRA));
    assert.doesNotMatch(r.deny[0], new RegExp(OVERNIGHT));
  });

  it("release de autor sem vínculo não solta a claim local", () => {
    const r = checkPrClaims(
      "Closes #15389",
      deps({
        registryHolder: staleRegistry([{ sessionId: OVERNIGHT, claimedAt: CLAIM_AT }]),
        fetchComments: () => [claim(OVERNIGHT), { ...release(OVERNIGHT), authorAssociation: "NONE" }],
      }),
    );
    assert.equal(r.deny.length, 1);
  });
});
