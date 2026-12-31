/**
 * #16481: `gh pr list` traz PR de qualquer conta. Cada ponto que mergeia,
 * fecha, descarta worktree ou despacha modelo confere a origem; o teste
 * estático no fim cobra a conferência de todo script que liste PRs.
 *
 * Formato das fixtures: saída real de `gh pr list --json author,isCrossRepository`
 * (gh 2.46.0): dono `{is_bot:false, login:"vjpixel"}`, dependabot
 * `{is_bot:true, login:"app/dependabot"}`, Actions `{is_bot:true,
 * login:"app/github-actions"}`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { execFileSync } from "node:child_process";
import { findOwnSitePagePr, waitAndMergeSitePagePr } from "../scripts/publish-edition-site-page.ts";
import { checkBranchMergedViaGh } from "../scripts/cleanup-merged-worktrees.ts";
import { listOpenPrsBasic as listStale } from "../scripts/stale-red-pr-alarm.ts";
import { listOpenPrsBasic as listStuck } from "../scripts/stuck-approved-pr-alarm.ts";
import { reconcileReport } from "../scripts/reconcile-overnight-report.ts";
import { assessOpenPrCoverage, type OpenPrInfo } from "../scripts/lib/issue-open-pr-check.ts";
import { computeOpenPrSlots } from "../scripts/lib/open-pr-cap.ts";
import { pickOpenSnapshotPr } from "../scripts/lib/audience-snapshot-pr.ts";
import { hasOvernightComment } from "../scripts/lib/overnight-comment-coverage.ts";
import { checkContinuoPrSessionClaims } from "../scripts/lib/pr-session-claim-gate.ts";
import { discoverOpenPrs } from "../scripts/lib/merge-train-discovery.ts";
import { evaluateBacklog } from "../scripts/backlog-reconcile.ts";
import { runEscalationQueue, type OpenEscalatedPr, type QueueDeps } from "../scripts/list-continuo-escalation-queue.ts";
import { findExistingAlarmIssue, alarmFindingMarker, type GhRunFn } from "../scripts/lib/alarm-issues.ts";
import { publicPrTitle } from "../scripts/lib/trusted-item-author.ts";
import { isSensitivePath } from "../scripts/lib/sensitive-path-guard.ts";
import { prsForBranchViaGh } from "../scripts/triage-preserved-worktrees.ts";
import { fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = { login: "vjpixel", is_bot: false };
const OUTSIDER = { login: "conta-externa-exemplo", is_bot: false };
const ACTIONS = { login: "app/github-actions", is_bot: true };
const DEPENDABOT = { login: "app/dependabot", is_bot: true };

describe("#16481 publicação da página", () => {
  const list = (prs: unknown[]) => () => JSON.stringify(prs);
  const own = { number: 2, url: "u2", isCrossRepository: false, baseRefName: "master", headRefOid: "abc" };

  it("PR de fork com o mesmo nome de branch não é reaproveitada", () => {
    const fork = { ...own, number: 1, url: "u1", isCrossRepository: true };
    assert.deepEqual(findOwnSitePagePr("/r", "b", "abc", list([fork]), () => {}), []);
    assert.equal(findOwnSitePagePr("/r", "b", "abc", list([fork, own]), () => {})[0].number, 2);
  });

  it("campo ausente ou outra base: não reaproveita", () => {
    const { isCrossRepository: _drop, ...semCampo } = own;
    assert.deepEqual(findOwnSitePagePr("/r", "b", "abc", list([semCampo]), () => {}), []);
    assert.deepEqual(findOwnSitePagePr("/r", "b", "abc", list([{ ...own, baseRefName: "outra" }]), () => {}), []);
  });

  it("head diferente do SHA enviado: erro, sem merge", () => {
    let relogio = 0;
    const dormir = (ms: number) => { relogio += ms; };
    assert.throws(
      () => findOwnSitePagePr("/r", "b", "def", list([own]), dormir, () => {}, () => relogio),
      /#16481/,
    );
  });
});

describe("#16481 cobertura de issue, cap e snapshot", () => {
  const pr = (over: Partial<OpenPrInfo>): OpenPrInfo => ({
    number: 1, title: "t", body: "Closes #5", headRefName: "overnight/fix-5-x", author: OWNER, isCrossRepository: false,
    updatedAt: "2026-11-12T08:00:00Z", statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
    isDraft: false, labels: [], ...over,
  });

  it("fork não cobre a issue; autor sem vínculo vai para o editor", () => {
    assert.notEqual(assessOpenPrCoverage(5, [pr({ isCrossRepository: true })]).verdict, "open-pr-covers-scope");
    assert.equal(assessOpenPrCoverage(5, [pr({ author: OUTSIDER })]).orphanAction, "editor");
    assert.equal(assessOpenPrCoverage(5, [pr({})]).orphanAction, "merge-via-gate2");
  });

  it("fork não ocupa vaga do cap", () => {
    const prs = [{ number: 1, headRefName: "a", author: OWNER, isCrossRepository: true }];
    assert.equal(computeOpenPrSlots(prs, 3).slots, computeOpenPrSlots([], 3).slots);
  });

  it("snapshot só empilha em PR própria", () => {
    const base = { number: 1, headRefName: "chore/audience-snapshot-20261101-000000" };
    assert.equal(pickOpenSnapshotPr([{ ...base, author: OWNER, isCrossRepository: true }]), undefined);
    assert.equal(pickOpenSnapshotPr([{ ...base, author: OUTSIDER, isCrossRepository: false }]), undefined);
    assert.equal(pickOpenSnapshotPr([{ ...base, author: ACTIONS, isCrossRepository: false }])?.number, 1);
  });

  it("título público só copia de origem conhecida", () => {
    const titulo = (author: unknown, isCrossRepository: boolean) => publicPrTitle({ title: "x", author, isCrossRepository });
    assert.equal(titulo(OWNER, false), "x");
    assert.equal(titulo(DEPENDABOT, false), "x");
    assert.match(titulo(OUTSIDER, false), /omitido/);
    assert.match(titulo(OWNER, true), /omitido/);
  });
});

describe("#16481 descarte de worktree e trem de merge (gh falso)", { skip: process.platform === "win32" }, () => {
  const comGh = <T>(payload: unknown[], fn: (dir: string) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "origem-16481-"));
    const path = process.env.PATH;
    try {
      writeFileSync(join(dir, "json"), JSON.stringify(payload));
      writeFakeGh(dir, `#!/usr/bin/env bash\nif [ "$2" = view ]; then echo "$3" >> "${dir}/views"; exit 1; fi\ncat "${dir}/json"\n`);
      process.env.PATH = fakeGhEnv(dir).PATH;
      return fn(dir);
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const merged = { number: 1, state: "MERGED", headRefOid: "abc", isCrossRepository: false };

  it("PR de fork não libera o descarte", () => {
    const de = (p: unknown[]) => comGh(p, (dir) => prsForBranchViaGh("b", dir)?.map((x) => x.number));
    assert.deepEqual(de([{ ...merged, isCrossRepository: true }]), []);
    assert.deepEqual(de([{ number: 1, state: "MERGED" }]), []);
    assert.deepEqual(de([merged]), [1]);
  });

  it("PR de fork não prova merge da branch do worktree", () => {
    const de = (isCrossRepository: boolean) => comGh([{ number: 1, isCrossRepository }], (dir) => checkBranchMergedViaGh("b", dir));
    assert.equal(de(true), false);
    assert.equal(de(false), true);
  });

  it("alarmes não copiam título de terceiro para a issue", () => {
    const prs = [
      { number: 1, title: "normal", author: OWNER, isCrossRepository: false },
      { number: 2, title: "de fora", author: OUTSIDER, isCrossRepository: true },
    ];
    for (const list of [listStale, listStuck]) {
      const titles = comGh(prs, (dir) => list(dir)!.map((p) => p.title));
      assert.equal(titles[0], "normal");
      assert.match(titles[1], /omitido/);
    }
  });

  it("cap do contínuo não conta branch de fork", () => {
    const prs = [
      { number: 1, headRefName: "continuo/fix-1-x", author: OWNER, isCrossRepository: false },
      { number: 2, headRefName: "continuo/fix-2-x", author: OUTSIDER, isCrossRepository: true },
    ];
    const out = comGh(prs, () =>
      execFileSync(process.execPath, ["--import", "tsx", "scripts/check-continuo-pr-cap.ts"], { cwd: ROOT, encoding: "utf8", env: process.env }));
    assert.equal(JSON.parse(out).open, 1);
  });

  it("trem de merge: só dono, Actions e dependabot do próprio repo", () => {
    const prs = [
      { number: 1, author: OWNER, isCrossRepository: false },
      { number: 2, author: DEPENDABOT, isCrossRepository: false },
      { number: 3, author: OUTSIDER, isCrossRepository: false },
      { number: 4, author: OWNER, isCrossRepository: true },
      { number: 5, author: OWNER },
    ];
    // Só quem passa o filtro de origem chega à consulta de CI (`gh pr view`).
    const consultadas = comGh(prs, (dir) => {
      discoverOpenPrs(dir, "t");
      return readFileSync(join(dir, "views"), "utf8").trim().split("\n");
    });
    assert.deepEqual([...new Set(consultadas)], ["1", "2"]);
  });
});

describe("#16481 waiter e reconciliação do relatório", () => {
  it("o waiter não mergeia PR de fork nem de outra base", () => {
    for (const origem of [{ isCrossRepository: true, baseRefName: "master" }, { isCrossRepository: false, baseRefName: "outra" }, {}]) {
      const calls: string[][] = [];
      const gh = (args: string[]) => {
        calls.push(args);
        return JSON.stringify({ state: "OPEN", mergeable: "MERGEABLE", statusCheckRollup: [{ name: "t", status: "COMPLETED", conclusion: "SUCCESS" }], ...origem });
      };
      assert.equal(waitAndMergeSitePagePr("/r", 1, gh, () => {}, 1000, 1).merged, false);
      assert.equal(calls.some((a) => a[1] === "merge"), false);
    }
  });

  it("o relatório não descobre PR de fork", () => {
    const dir = mkdtempSync(join(tmpdir(), "relatorio-16481-"));
    try {
      writeFileSync(join(dir, "report.md"), "# r\n");
      writeFileSync(join(dir, "plan.json"), JSON.stringify({ started_at: "2026-10-28T02:00:00Z", issues: [{ number: 5, in_round: true, pr: null }] }));
      const vistas: string[] = [];
      reconcileReport({
        reportPath: join(dir, "report.md"), planPath: join(dir, "plan.json"), extraPrs: [], discover: true, check: true,
        now: () => "2026-10-28T05:00:00Z", warn: () => {},
        gh: (args) => {
          if (args[1] === "list") return { ok: true, data: [{ number: 9, createdAt: "2026-10-28T03:00:00Z", body: "Closes #5", isCrossRepository: true }] };
          vistas.push(args[2]);
          return { ok: false, error: "x" };
        },
      });
      assert.deepEqual(vistas, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#16481 comentários e marcadores", () => {
  it("comentário de terceiro não conta como cobertura", () => {
    const body = "Rodada Overnight: pulada";
    assert.equal(hasOvernightComment([{ authorAssociation: "NONE", body }]), false);
    assert.equal(hasOvernightComment([{ authorAssociation: "OWNER", body }]), true);
  });

  it("marcador de sessão dona só vale em PR confiável", () => {
    const root = mkdtempSync(join(tmpdir(), "dona-16481-"));
    const now = Date.parse("2026-10-27T21:00:00Z");
    try {
      mkdirSync(join(root, "data/sessions"), { recursive: true });
      writeFileSync(join(root, "data/sessions/continuo-Neo-s1.json"), JSON.stringify({
        kind: "continuo", machineTag: "Neo", sessionId: "s1", claimed_issues: [11372],
        startedAt: new Date(now).toISOString(), lastHeartbeat: new Date(now).toISOString(),
      }));
      const body = "Closes #11372\n<!-- continuo-owner-session: s1 -->";
      const check = (trusted?: boolean) => checkContinuoPrSessionClaims(() => root, { title: "t", body, headRefName: "b" }, undefined, now, trusted ?? false, () => []).ok;
      assert.equal(check(true), true);
      assert.equal(check(), false, "sem confiança, a claim de outra sessão segura o merge");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("marcador de espera no corpo só mexe em label se o autor é confiável", () => {
    const issue = {
      number: 9, title: "t", url: "u", state: "OPEN", labels: ["on-hold"],
      body: "<!-- aguardando-ate: 2999-01-01 -->",
    };
    const run = (trusted?: boolean) =>
      evaluateBacklog([{ ...issue, trusted }], new Date("2026-12-23T00:00:00Z"), ROOT, () => ({ status: 1, stdout: "", stderr: "" }))
        .filter((f) => "markerDate" in f);
    assert.equal(run(undefined).length, 0);
    assert.equal(run(false).length, 0);
    assert.equal(run(true).length, 1);
  });
});

describe("#16481 fila do contínuo", () => {
  const NOW = Date.parse("2026-11-15T12:00:00Z");
  const pr = {
    number: 7, url: "u/7", title: "t", body: null, headRefName: "continuo/fix-7-x", isDraft: false,
    mergeStateStatus: "DIRTY", labels: [], createdAt: "2026-11-10T12:00:00Z", author: OWNER,
  } as OpenEscalatedPr;
  const run = (trustedPrs: QueueDeps["trustedPrs"]) => {
    const closed: number[] = [];
    const deps: QueueDeps = {
      listPrs: () => [pr], trustedPrs, events: () => [], lastCommitAt: () => null,
      issueClaimed: () => ({ status: "free" }),
      gate: () => ({ action: "escalate", reason: "r", details: { checksVerdict: "fail", mergeable: "CONFLICTING", retidoParaEditor: { retido: false }, sessionClaims: { ok: true } } }),
      redundant: () => true, issueState: () => ({ state: "OPEN" }), reopenIssue: () => {}, commentIssue: () => {},
      closePr: (n) => closed.push(n), now: () => NOW,
    };
    return { r: runEscalationQueue(deps, true, { allOpen: true }), closed };
  };

  it("PR não confiável, ou consulta que falhou, nunca vai ao fixer nem é fechada", () => {
    for (const trusted of [() => new Set<number>(), () => { throw new Error("gh fora"); }]) {
      const { r, closed } = run(trusted);
      assert.equal(r.queue[0].destination, "briefing");
      assert.equal(r.queue[0].untrusted, true);
      assert.deepEqual(closed, []);
    }
  });

  it("PR confiável segue sem a marca", () => {
    assert.equal(run(() => new Set([7])).r.queue[0]?.untrusted, undefined);
  });
});

describe("#16481 issue de alarme", () => {
  const marker = alarmFindingMarker("c", "f");
  const fake = (author: unknown, restAssociation?: string): GhRunFn => (args) => {
    if (args[0] === "api") {
      return restAssociation
        ? { status: 0, stderr: "", stdout: JSON.stringify({ author_association: restAssociation, user: { login: "x", type: "User" } }) }
        : { status: 1, stderr: "boom", stdout: "" };
    }
    return { status: 0, stderr: "", stdout: JSON.stringify([{ number: 3, url: "u", state: "OPEN", body: marker, author }]) };
  };

  it("adota a do dono, do Actions e de colaborador; ignora terceiro e falha de consulta", () => {
    assert.equal(findExistingAlarmIssue("c", "f", ROOT, fake(OWNER))?.issueNumber, 3);
    assert.equal(findExistingAlarmIssue("c", "f", ROOT, fake(ACTIONS))?.issueNumber, 3);
    assert.equal(findExistingAlarmIssue("c", "f", ROOT, fake(OUTSIDER, "COLLABORATOR"))?.issueNumber, 3);
    assert.equal(findExistingAlarmIssue("c", "f", ROOT, fake(OUTSIDER, "NONE")), null);
    assert.equal(findExistingAlarmIssue("c", "f", ROOT, fake(OUTSIDER)), null);
    assert.equal(findExistingAlarmIssue("c", "f", ROOT, fake(undefined)), null);
  });
});

describe("#16481 paths sensíveis derivados dos imports do portão", () => {
  // Utilitários genéricos alcançados pelos imports: não decidem merge sozinhos.
  const GENERICOS = new Set(
    [
      "issue-repos", "cli-args", "detect-gh-json-flag-incompatibility", "detect-claude-binary-error", "sessions-dir-probe",
      "data-dir-probe", "sync-conflict-copy", "file-lock", "atomic-write", "session-id-required-subcommands",
      "session-lifecycle-io", "d1-locks", "d1-locks-alarm", "test-context-guard", "run-log", "run-log-segments",
      "source-runs", "alarm-issues", "issue-comments", "issue-route", "issue-exec-track", "aarrr-whitelist",
      "shared/email-mask", "shared/ip-mask", "shared/gh-run", "machine-id", "test-suite-preload", "script-usage",
    ].map((n) => `scripts/lib/${n}`),
  );

  it("todo módulo do portão é sensível ou está na lista de genéricos", () => {
    const queue = ["check-continuo-merge-gate", "check-pr-checks-gate", "check-pr-review-authenticity", "check-pr-retido-gate"]
      .map((n) => `scripts/${n}.ts`);
    const seen = new Set<string>();
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const m of readFileSync(join(ROOT, file), "utf8").matchAll(/^(?:import|export)\s+(type\s)?[^;]*?from\s+["'](\.[^"']+)["']/gm)) {
        const target = normalize(join(dirname(file), m[2])).replace(/\\/g, "/");
        if (!m[1] && existsSync(join(ROOT, target))) queue.push(target);
      }
    }
    assert.ok([...seen].some((f) => f.startsWith("scripts/lib/sessions/")), "a derivação alcança sessions/");
    const soltos = [...seen].filter((f) => !isSensitivePath(f) && !GENERICOS.has(f.replace(/\.(ts|mjs)$/, "")));
    assert.deepEqual(soltos, []);
  });

});

describe("#16481 nenhum script lista PRs sem conferir a origem", () => {
  // Chamadas que não pedem `isCrossRepository`, uma a uma: [arquivo, trecho da
  // chamada, motivo]. Pedir o campo não prova o filtro; o comportamento está
  // nos testes acima.
  const PERMITIDAS: Array<[string, string, string]> = [
    ["hermes/scripts/watch-continuo-health.sh", "gh pr list falhou", "menção em texto (log)"],
    ["hermes/scripts/watch-continuo-health.sh", "$QUEUE_COUNT PRs abertas", "menção em texto (corpo de issue)"],
    ["hermes/scripts/watch-continuo-health.sh", "e, por PR", "menção em texto (corpo de issue)"],
    ["scripts/plan-record-merge.ts", "'merged'", "só PRs mergeadas"],
    ["scripts/overnight-watchdog.ts", '"mergedAt"', "só datas de merge"],
    ["scripts/track-quality-report.ts", "mergeCommit", "métrica"],
    ["scripts/track-quality-report.ts", "closedAt", "métrica"],
    ["scripts/track-quality-report.ts", "revertedSha", "métrica"],
    ["scripts/check-revert-calibration-prs.ts", "REVERT_CALIBRATION_BRANCH_PREFIX", "métrica"],
    ["scripts/studio-ui/studio-issues.ts", "DEFAULT_ISSUE_REPO", "exibição na UI local"],
    ["scripts/list-continuo-escalation-queue.ts", "allOpen", "origem por fetchTrustedOpenPrNumbers"],
    ["scripts/continuo-resolve-stuck-prs.ts", "mergeable", "origem por fetchTrustedOpenPrNumbers"],
    ["scripts/check-continuo-ci-fixer-candidate.ts", "headRefName,labels", "origem por fetchTrustedOpenPrNumbers"],
    ["scripts/cleanup-merged-branches.ts", '"number,comments"', "comentários; a origem vem da lista com o campo"],
    ["scripts/cleanup-merged-branches.ts", "headRefName,baseRefName", "fork a mais só preserva branch"],
    ["scripts/cleanup-merged-worktrees.ts", '"open"', "PR aberta a mais só preserva o worktree"],
    ["scripts/lib/merge-train-branch-delete.ts", '"--head", branch, "--state", "open"', "PR aberta a mais só preserva a branch"],
    ["scripts/lib/merge-train-branch-delete.ts", '"--base", branch', "PR aberta a mais só preserva a branch"],
  ];

  /** Texto de cada chamada `pr list`: o array de args inteiro, ou a linha de shell. */
  function chamadas(src: string, shell: boolean): string[] {
    if (shell) {
      const code = src.replace(/^\s*#.*$/gm, "").replace(/\\\n/g, " ");
      // Qualquer posição (`if`, `&&`, `VAR=x`); texto que cita o comando entra
      // na lista acima, uma a uma.
      return [...code.matchAll(/\bgh pr list\b(?:(?!gh pr list)[^\n])*/g)].map((m) => m[0]);
    }
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    return [...code.matchAll(/["'`]pr["'`]\s*,\s*["'`]list["'`]|(?:exec|execSync|spawnSync)\(\s*[`"']gh pr list/g)].map((m) => {
      if (m[0].includes("gh pr list")) return code.slice(m.index, code.indexOf("\n", m.index));
      const open = code.lastIndexOf("[", m.index);
      let depth = 0;
      let end = open;
      for (; end < code.length; end++) {
        if (code[end] === "[") depth++;
        else if (code[end] === "]" && --depth === 0) break;
      }
      // Campos em constante (`PR_LIST_FIELDS`): a declaração entra no texto.
      const call = code.slice(open, end + 1);
      const constantes = [...call.matchAll(/\b[A-Z][A-Z0-9_]+\b/g)]
        .map(([nome]) => code.match(new RegExp(`const ${nome} =[^;]*;`))?.[0] ?? "");
      return [call, ...constantes].join(" ");
    });
  }

  it("cada chamada pede a origem ou está na lista, e a lista não sobra", () => {
    const soltas: string[] = [];
    const usadas = new Set<number>();
    let achadas = 0;
    // Hooks ficam fora da varredura (decisão registrada na PR).
    for (const dir of ["scripts", "hermes"]) {
      for (const entry of readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !/\.(ts|mjs|js|sh)$/.test(entry.name) || /\.test\./.test(entry.name)) continue;
        const abs = join(entry.parentPath, entry.name);
        if (abs.includes("node_modules")) continue;
        const rel = relative(ROOT, abs).replace(/\\/g, "/");
        for (const call of chamadas(readFileSync(abs, "utf8"), entry.name.endsWith(".sh"))) {
          achadas++;
          if (call.includes("isCrossRepository")) continue;
          const i = PERMITIDAS.findIndex(([f, trecho], n) => !usadas.has(n) && f === rel && call.includes(trecho));
          if (i >= 0) usadas.add(i);
          else soltas.push(`${rel}: ${call.replace(/\s+/g, " ").slice(0, 120)}`);
        }
      }
    }
    assert.ok(achadas > 30, `varredura achou só ${achadas}`);
    assert.deepEqual(soltas, []);
    assert.deepEqual(PERMITIDAS.filter((_, n) => !usadas.has(n)), [], "entrada da lista sem chamada");
  });

  it("em shell casa em qualquer posição, uma entrada por chamada", () => {
    for (const linha of [
      "gh pr list --json number",
      "X=$(gh pr list --json number)",
      "if gh pr list --json number; then :; fi",
      "true && gh pr list --json number",
      "GH_REPO=x gh pr list --json number",
    ]) {
      assert.equal(chamadas(linha, true).length, 1, linha);
    }
    assert.equal(chamadas("# gh pr list", true).length, 0);
    const duas = chamadas("gh pr list --json isCrossRepository && gh pr list --json number", true);
    assert.deepEqual(duas.map((c) => c.includes("isCrossRepository")), [true, false]);
  });

  it("uma chamada conferida não libera outra do mesmo arquivo", () => {
    const src = 'gh(["pr", "list", "--json", "number,isCrossRepository"]);\ngh(["pr", "list", "--json", "number"]);';
    assert.deepEqual(chamadas(src, false).map((c) => c.includes("isCrossRepository")), [true, false]);
  });
});
