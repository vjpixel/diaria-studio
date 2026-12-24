/**
 * #15122 — o preflight do `gh pr create` recusa a PR de uma issue reivindicada
 * por OUTRA sessão. Incidente: a #15090 estava reivindicada pela rodada
 * overnight 261208b (registro + comentário `diaria-claim`) e uma sessão
 * interativa abriu a PR #15116 para ela 16 min depois, duplicando a #15117.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  decidePrCreateClaims,
  issueFromBranch,
  prClaimIssues,
  MAX_CLAIM_CHECK_ISSUES,
} from "../scripts/lib/pr-create-claim-check.ts";
import { checkPrClaims, GH_PROCESS_DEADLINE_MS, runPreflight as runCli, type ClaimCheckDeps } from "../scripts/check-pr-create-preflight.ts";
import { decidePrCreatePreflight } from "../scripts/lib/pr-create-preflight.ts";
import { formatClaimComment } from "../scripts/lib/github-claim-marker.ts";
import { claimWorktree, liveWorktreeClaimSessionId } from "../scripts/lib/session-registry.ts";

const OVERNIGHT = "8481ebc3-b807-41db-a16d-b9ce95f3ffbf";
const INTERATIVA = "11111111-2222-3333-4444-555555555555";
const NOW = Date.parse("2026-12-08T18:48:00Z");
const CLAIM_AT = "2026-12-08T18:32:00.000Z";

const claimComment = (sessionId: string, kind = "overnight", at = CLAIM_AT) => ({
  body: formatClaimComment({ kind, sessionId, host: "300", at }),
  authorAssociation: "OWNER",
});

function deps(over: Partial<ClaimCheckDeps> = {}): ClaimCheckDeps {
  return {
    branch: () => "fix/15090-gemini-padrao",
    repoRoot: () => "/repo",
    toplevel: () => "/repo/.claude/worktrees/x",
    envSessionId: () => undefined,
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

describe("issues da PR (#15122)", () => {
  it("branch de rodada e de sessão comum dão a issue; lote e master não", () => {
    assert.equal(issueFromBranch("overnight/fix-15122-claim-preflight"), 15122);
    assert.equal(issueFromBranch("develop/fix-9000"), 9000);
    assert.equal(issueFromBranch("develop/blast-77"), 77);
    assert.equal(issueFromBranch("fix/15090-gemini-padrao"), 15090, "a branch do incidente");
    assert.equal(issueFromBranch("prefix-12-a"), null);
    assert.equal(issueFromBranch("overnight/batch-geo"), null);
    assert.equal(issueFromBranch("master"), null);
    assert.equal(issueFromBranch(null), null);
  });

  it("junta Closes do corpo e a branch, sem repetir, com teto", () => {
    assert.deepEqual(prClaimIssues([15090, 3], "overnight/fix-15090-x"), [15090, 3]);
    assert.deepEqual(prClaimIssues([], "continuo/fix-12-a"), [12]);
    const many = Array.from({ length: 20 }, (_, i) => i + 1);
    assert.equal(prClaimIssues(many, null).length, MAX_CLAIM_CHECK_ISSUES);
  });
});

describe("decidePrCreateClaims (#15122)", () => {
  const holder = { sessionId: OVERNIGHT, kind: "overnight", source: "registry" as const, host: "300" };

  it("holder igual a qualquer id de ownSessionIds não é outra sessão", () => {
    const r = decidePrCreateClaims({
      lookups: [{ issue: 15090, holders: [holder], errors: [] }],
      ownSessionId: INTERATIVA,
      ownSessionIds: [INTERATIVA, OVERNIGHT],
    });
    assert.deepEqual(r, { deny: [], warn: [] });
  });

  it("sessão conhecida e claim de outra: recusa citando a dona", () => {
    const r = decidePrCreateClaims({ lookups: [{ issue: 15090, holders: [holder], errors: [] }], ownSessionId: INTERATIVA, ownSessionSource: "env" });
    assert.equal(r.deny.length, 1);
    assert.match(r.deny[0], /#15090 está reivindicada por outra sessão/);
    assert.match(r.deny[0], new RegExp(OVERNIGHT));
    assert.deepEqual(r.warn, []);
  });

  it("claim da própria sessão: nada", () => {
    const r = decidePrCreateClaims({ lookups: [{ issue: 15090, holders: [holder], errors: [] }], ownSessionId: OVERNIGHT });
    assert.deepEqual(r, { deny: [], warn: [] });
  });

  it("sessão desconhecida: aviso, nunca recusa", () => {
    const r = decidePrCreateClaims({ lookups: [{ issue: 15090, holders: [holder], errors: [] }], ownSessionId: null });
    assert.deepEqual(r.deny, []);
    assert.match(r.warn.join(), /Não deu para identificar a sessão/);
  });

  it("erro de leitura: aviso (fail-open)", () => {
    const r = decidePrCreateClaims({ lookups: [{ issue: 7, holders: [], errors: ["gh caiu"] }], ownSessionId: INTERATIVA });
    assert.deepEqual(r.deny, []);
    assert.match(r.warn.join(), /#7 não conferida \(gh caiu\)/);
  });
});

describe("checkPrClaims: cenário do incidente (#15122)", () => {
  it("registro + comentário diaria-claim do overnight, PR de outra sessão: recusa", () => {
    const r = checkPrClaims(
      "Gemini como padrão.\n\nCloses #15090",
      deps({
        envSessionId: () => INTERATIVA,
        registryHolder: (_root, issue, exclude) =>
          issue === 15090 && !exclude.includes(OVERNIGHT) ? { sessionId: OVERNIGHT, kind: "overnight", machineTag: "300" } : null,
        fetchComments: () => [claimComment(OVERNIGHT)],
      }),
    );
    assert.equal(r.deny.length, 1, r.warn.join());
    assert.match(r.deny[0], /session-registry \+ comentário diaria-claim/);
  });

  it("só o comentário (registro de outra máquina ainda não replicou): recusa", () => {
    const r = checkPrClaims("Closes #15090", deps({ envSessionId: () => INTERATIVA, fetchComments: () => [claimComment(OVERNIGHT)] }));
    assert.equal(r.deny.length, 1);
    assert.match(r.deny[0], /comentário diaria-claim/);
  });

  it("o implementador da própria rodada (claim de worktree da sessão dona): passa", () => {
    const r = checkPrClaims(
      "Closes #15090",
      deps({
        branch: () => "overnight/fix-15090-gemini",
        worktreeSessionId: () => OVERNIGHT,
        registryHolder: (_r, _i, exclude) => (exclude.includes(OVERNIGHT) ? null : { sessionId: OVERNIGHT, kind: "overnight" }),
        fetchComments: () => [claimComment(OVERNIGHT)],
      }),
    );
    assert.deepEqual(r, { deny: [], warn: [] });
  });

  it("env e claim de worktree contam AMBOS como próprios: sessão que trocou de id passa (review da PR #15176)", () => {
    // Fork/`/clear`/resume: o payload traz o id novo; a claim da issue e a do worktree, o antigo.
    const r = checkPrClaims(
      "Closes #15090",
      deps({
        envSessionId: () => INTERATIVA,
        worktreeSessionId: () => OVERNIGHT,
        registryHolder: (_r, _i, exclude) => (exclude.includes(OVERNIGHT) ? null : { sessionId: OVERNIGHT, kind: "overnight" }),
        fetchComments: () => [claimComment(OVERNIGHT)],
      }),
    );
    assert.deepEqual(r.deny, []);
    // #15204: passa, mas com a divergência dos ids à vista.
    assert.equal(r.warn.length, 1, JSON.stringify(r.warn));
    assert.match(r.warn[0], /#15204/);
  });

  it("dois ids próprios não escondem uma terceira sessão que segura a issue", () => {
    const TERCEIRA = "99999999-8888-7777-6666-555555555555";
    const r = checkPrClaims(
      "Closes #15090",
      deps({
        envSessionId: () => INTERATIVA,
        worktreeSessionId: () => OVERNIGHT,
        fetchComments: () => [claimComment(INTERATIVA, "develop", "2026-12-08T18:40:00.000Z"), claimComment(TERCEIRA, "continuo", "2026-12-08T18:10:00.000Z")],
      }),
    );
    assert.equal(r.deny.length, 1);
    assert.match(r.deny[0], new RegExp(TERCEIRA));
  });

  it("claim alheia mais NOVA que a própria não nega (a própria vence pela ordem)", () => {
    const r = checkPrClaims(
      "Closes #15090",
      deps({
        envSessionId: () => INTERATIVA,
        worktreeSessionId: () => OVERNIGHT,
        fetchComments: () => [claimComment(OVERNIGHT, "overnight", "2026-12-08T18:00:00.000Z"), claimComment(INTERATIVA.replace("1111", "2222"), "develop")],
      }),
    );
    assert.deepEqual(r.deny, []);
  });

  it("sem identidade: a claim vira aviso", () => {
    const r = checkPrClaims("Closes #15090", deps({ fetchComments: () => [claimComment(OVERNIGHT)] }));
    assert.deepEqual(r.deny, []);
    assert.match(r.warn.join(), /#15090 está reivindicada/);
  });

  it("claim solta (release) ou vencida não conta", () => {
    const release = { body: `<!-- diaria-claim-release: v=1 session=${OVERNIGHT} at=2026-12-08T18:40:00.000Z -->`, authorAssociation: "OWNER" };
    assert.deepEqual(
      checkPrClaims("Closes #15090", deps({ envSessionId: () => INTERATIVA, fetchComments: () => [claimComment(OVERNIGHT), release] })),
      { deny: [], warn: [] },
    );
    const old = claimComment(OVERNIGHT, "overnight", "2026-12-06T10:00:00.000Z");
    assert.deepEqual(checkPrClaims("Closes #15090", deps({ envSessionId: () => INTERATIVA, fetchComments: () => [old] })), { deny: [], warn: [] });
  });

  it("marcador de autor sem vínculo não trava a PR", () => {
    const foreign = { ...claimComment(OVERNIGHT), authorAssociation: "NONE" };
    assert.deepEqual(checkPrClaims("Closes #15090", deps({ envSessionId: () => INTERATIVA, fetchComments: () => [foreign] })), { deny: [], warn: [] });
  });

  it("gh e registro falhando: só aviso, nunca recusa (fail-open)", () => {
    const r = checkPrClaims(
      "Closes #15090",
      deps({
        envSessionId: () => INTERATIVA,
        registryUnverifiable: () => "data/sessions fora do ar",
        fetchComments: () => {
          throw new Error("no route to host");
        },
      }),
    );
    assert.deepEqual(r.deny, []);
    assert.match(r.warn.join(), /session-registry ilegível/);
    assert.match(r.warn.join(), /no route to host/);
  });

  it("exceção inesperada: aviso", () => {
    const r = checkPrClaims("Closes #1", deps({
      repoRoot: () => {
        throw new Error("sem git");
      },
    }));
    assert.deepEqual(r.deny, []);
    assert.match(r.warn.join(), /não conferidas \(sem git\)/);
  });

  it("PR sem issue (nem Closes nem fix-N): não consulta nada", () => {
    let called = false;
    const r = checkPrClaims("docs", deps({
      branch: () => "overnight/batch-docs",
      fetchComments: () => {
        called = true;
        return [];
      },
    }));
    assert.deepEqual(r, { deny: [], warn: [] });
    assert.equal(called, false);
  });

  it("orçamento do gh esgotado: as issues restantes viram aviso", () => {
    let t = NOW;
    const r = checkPrClaims("Closes #1, #2", deps({
      envSessionId: () => INTERATIVA,
      now: () => t,
      fetchComments: () => {
        t += 25_000;
        return [];
      },
    }));
    assert.deepEqual(r.deny, []);
    assert.match(r.warn.join(), /#2 não conferida \(comentário diaria-claim não lido: tempo do preflight esgotado\)/);
  });

  it("teto do gh encolhe com o tempo já gasto pelo preflight", () => {
    const timeouts: number[] = [];
    const fetchComments = (_issue: number, timeoutMs: number) => {
      timeouts.push(timeoutMs);
      return [];
    };
    const branch = () => "overnight/batch-x";
    checkPrClaims("Closes #1", deps({ branch, fetchComments }));
    checkPrClaims("Closes #1", deps({ branch, fetchComments, elapsedMs: () => GH_PROCESS_DEADLINE_MS - 3_000 }));
    assert.deepEqual(timeouts, [6_000, 3_000]);
  });

  it("uptime fracionário não vira timeout fracionário (#15220: spawnSync lança ERR_OUT_OF_RANGE)", () => {
    const timeouts: number[] = [];
    const fetchComments = (_issue: number, timeoutMs: number) => {
      timeouts.push(timeoutMs);
      return [];
    };
    checkPrClaims("Closes #1", deps({ branch: () => "overnight/batch-x", fetchComments, elapsedMs: () => GH_PROCESS_DEADLINE_MS - 5_999.4931 }));
    assert.deepEqual(timeouts, [5_999]);
  });

  it("preflight já lento: não chama o gh (o hook mataria o CLI), mas mantém o registro", () => {
    let called = false;
    const r = checkPrClaims("Closes #15090", deps({
      envSessionId: () => INTERATIVA,
      elapsedMs: () => GH_PROCESS_DEADLINE_MS + 10_000,
      registryHolder: () => ({ sessionId: OVERNIGHT, kind: "overnight" }),
      fetchComments: () => {
        called = true;
        return [];
      },
    }));
    assert.equal(called, false);
    assert.equal(r.deny.length, 1);
    assert.match(r.warn.join(), /tempo do preflight esgotado/);
  });
});

describe("integração com o preflight (#15122)", () => {
  it("a recusa de claim entra no deny; --head de outra branch rebaixa a aviso", () => {
    const base = { invariants: { status: "ok" as const }, stats: { files: 1, added: 1, removed: 0 }, body: "", claims: { deny: ["[#15122] x"], warn: [] } };
    assert.deepEqual(decidePrCreatePreflight(base).deny, ["[#15122] x"]);
    const w = decidePrCreatePreflight({ ...base, warnOnlyReason: "--head y" });
    assert.deepEqual(w.deny, []);
    assert.match(w.warn.join(), /\[#15122\] x/);
  });

  it("CLI: io.claims com recusa sai code 1 e recebe o corpo lido", async () => {
    let seen: string | null = "não chamado";
    const { code, result } = await runCli(["--base", "HEAD", "--body-stdin"], join(import.meta.dirname, ".."), {
      readStdin: () => "Closes #15090",
      bodyUnknownFromEnv: () => undefined,
      claims: (body) => {
        seen = body;
        return { deny: ["[#15122] reivindicada"], warn: [] };
      },
    });
    assert.equal(seen, "Closes #15090");
    assert.equal(code, 1);
    assert.ok(result.deny.includes("[#15122] reivindicada"));
  });
});

describe("liveWorktreeClaimSessionId (#15122)", () => {
  const roots: string[] = [];
  after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

  it("devolve a sessão da claim viva; sem claim, null", () => {
    const root = mkdtempSync(join(tmpdir(), "claim-15122-"));
    roots.push(root);
    const wt = join(root, "wt");
    assert.equal(liveWorktreeClaimSessionId(root, wt), null);
    assert.equal(claimWorktree(wt, OVERNIGHT, root, "overnight/fix-1-a"), true);
    assert.equal(liveWorktreeClaimSessionId(root, wt), OVERNIGHT);
    assert.equal(liveWorktreeClaimSessionId(root, wt, Date.now() + 4 * 60 * 60 * 1000), null, "vencida não conta");
  });
});
