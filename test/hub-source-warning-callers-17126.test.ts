/**
 * #17126: os CLIs dos portões de merge emitem o aviso de veredito sem fonte
 * lida no JSON e no stderr, sem mudar o exit code. `gh` falso.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hubProseSha256 } from "../scripts/lib/hub-prose-gate.ts";
import { FAKE_GH_SKIP_WIN32, fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

const SHA = "a".repeat(40);
const FAKE = `#!/usr/bin/env node
const args = process.argv.slice(2);
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
const url = args[1] || "";
if (args[0] === "pr") out({
  title: "t", headRefName: "b",
  isDraft: false, isCrossRepository: false, author: { login: "vjpixel", is_bot: false },
  headRefOid: "${SHA}", mergeable: "MERGEABLE", labels: [], body: "", additions: 1, deletions: 1,
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", conclusion: "SUCCESS", status: "COMPLETED" }],
  comments: [{ authorAssociation: "OWNER", author: { login: "vjpixel" }, createdAt: "2026-12-26T00:00:00Z",
    body: "<!-- continuo-review: run=t at=2026-12-26T00:00:00Z verdict=approve head=${SHA} -->" }],
});
else if (url === "graphql") out(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) + "\\n");
else if (url.endsWith("/files")) out("scripts/lib/hubs/zz-teste.ts\\n");
else if (url.includes("/contents/")) out(url.endsWith("ref=abc") ? "novo" : "velho");
else if (url.includes("/compare/")) out("fork\\n");
else if (args.includes("--jq")) out({ head: "abc", base: "master" });
else out({ author_association: "OWNER", user: { login: "vjpixel", type: "User" }, base: { repo: { full_name: "vjpixel/diaria-studio" } } });
`;

function runGate(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "hub-aviso-cli-"));
  try {
    const data = join(dir, "data", "hub-fact-check");
    mkdirSync(data, { recursive: true });
    writeFileSync(
      join(data, "zz-teste-report.json"),
      JSON.stringify({ claims: [{ claim_id: "c0", verdict: "SUSTAINED" }], contradictions: [], prose_sha256: hubProseSha256("novo") }),
    );
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFakeGh(dir, FAKE);
    return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("scripts", script), "--pr", "7"], {
      cwd: dir,
      env: fakeGhEnv(dir),
      encoding: "utf8",
      timeout: 60_000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("aviso de fonte não lida nos CLIs de merge (#17126)", { skip: FAKE_GH_SKIP_WIN32 }, () => {
  for (const script of ["check-pr-retido-gate.ts", "check-continuo-merge-gate.ts"]) {
    it(`${script}: exit 0, avisos no JSON e no stderr`, () => {
      const r = runGate(script);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.deepEqual(JSON.parse(r.stdout).avisos, ["zz-teste: 1 veredito(s) sem fonte lida (unrecorded: c0)"]);
      assert.match(r.stderr, /AVISO.*#17126.*zz-teste/);
    });
  }
});
