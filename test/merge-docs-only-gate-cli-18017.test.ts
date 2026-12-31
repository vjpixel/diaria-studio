/**
 * #18017: CLI da dispensa de repetir a CI. Cada condição tem o caso de recusa.
 * O `gh` é fake; o `git` roda num repositório temporário de verdade.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main, runGate, type Runner } from "../scripts/check-merge-without-ci-rerun.ts";
import { gitEnv } from "../scripts/lib/git-env.ts";

describe("runGate (git real, gh fake)", () => {
  const root = mkdtempSync(join(tmpdir(), "gate-18017-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin");
  mkdirSync(origin);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
      cwd: origin,
      encoding: "utf8",
      env: gitEnv(),
    }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(origin, path)), { recursive: true });
    writeFileSync(join(origin, path), text);
  };
  const commit = (msg: string) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", msg);
    return git("rev-parse", "HEAD");
  };

  git("init", "-q", "-b", "master");
  write("docs/a.md", "a\n");
  write("docs/velho.md", "texto que será renomeado na base\n".repeat(5));
  write("scripts/a.ts", "// um\nexport const a = 1;\n");
  write("scripts/b.ts", "export const b = 1;\n");
  const validated = commit("base");

  /** Cria uma branch da PR a partir de `from` e volta a `master`. */
  const branch = (name: string, change: () => void, from = validated) => {
    git("checkout", "-q", "-b", name, from);
    change();
    const sha = commit(name);
    git("checkout", "-q", "master");
    return sha;
  };

  const okHead = branch("ok", () => {
    write("docs/a.md", "a mais\n");
    write("scripts/a.ts", "// dois\nexport const a = 1;\n");
  });
  const codeHead = branch("code", () => write("scripts/a.ts", "// um\nexport const a = 2;\n"));
  const renamedSideHead = branch("lado-velho", () => write("docs/velho.md", "editado\n"));
  const modeHead = branch("modo", () => {
    // No Windows o chmod não muda o bit de execução; o índice muda (#18064).
    chmodSync(join(origin, "scripts/a.ts"), 0o755);
    git("update-index", "--chmod=+x", "scripts/a.ts");
  });
  const orphanHead = branch("sem-base", () => write("docs/a.md", "z\n"));

  // A base anda: código alheio e uma renomeação.
  write("scripts/b.ts", "export const b = 2;\n");
  renameSync(join(origin, "docs/velho.md"), join(origin, "docs/novo.md"));
  const current = commit("base anda");

  const view = (head: string, over: Record<string, unknown> = {}) => ({
    state: "OPEN",
    headRefOid: head,
    baseRefName: "master",
    mergeable: "MERGEABLE",
    statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2020-01-01T00:00:00Z" }],
    commits: [{ committedDate: "2020-01-01T00:00:00Z" }],
    ...over,
  });

  const work = join(root, "work");
  execFileSync("git", ["clone", "-q", origin, work], { env: gitEnv() });
  // Os commits das branches precisam ser alcançáveis pelo fetch por SHA.
  git("config", "uploadpack.allowAnySHA1InWant", "true");

  const runner = (payload: unknown, fail?: string): Runner => (cmd, args) => {
    if (fail && args[0] === fail) return { status: 128, stdout: "", stderr: "boom" };
    if (cmd === "gh") return { status: 0, stdout: JSON.stringify(payload), stderr: "" };
    const r = spawnSync("git", args, { cwd: work, encoding: "utf8", env: gitEnv() });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const gate = (head: string, over: Record<string, unknown> = {}, base = validated, fail?: string) =>
    runGate(7, head, base, runner(view(head, over), fail));

  it("dispensa PR de doc + comentário quando a base andou em outros arquivos", () => {
    const r = gate(okHead);
    assert.deepEqual(r.reasons, []);
    assert.equal(r.verdict, "dispensa");
    assert.equal(r.currentBase, current);
  });

  const expectRefusal = (r: ReturnType<typeof gate>, re: RegExp) => {
    assert.equal(r.verdict, "nao-dispensa", r.reasons.join("; "));
    assert.match(r.reasons.join("; "), re);
  };

  it("recusa código, modo trocado e arquivo renomeado na base (lado antigo)", () => {
    expectRefusal(gate(codeHead), /além dos comentários/);
    expectRefusal(gate(modeHead), /modo do arquivo mudou/);
    expectRefusal(gate(renamedSideHead), /velho\.md: também mudou na base/);
  });

  it("recusa CI não verde, HEAD diferente, PR fechada, outra base, conflito e lista cheia", () => {
    const check = (conclusion: string | null, status = "COMPLETED") => ({ name: "ci", status, conclusion });
    expectRefusal(gate(okHead, { statusCheckRollup: [check("FAILURE")] }), /não está verde/);
    expectRefusal(gate(okHead, { statusCheckRollup: [check(null, "IN_PROGRESS")] }), /não está verde/);
    expectRefusal(gate(okHead, { statusCheckRollup: [] }), /não está verde/);
    expectRefusal(gate(okHead, { headRefOid: codeHead }), /não o informado/);
    expectRefusal(gate(okHead, { state: "MERGED" }), /não está aberta/);
    expectRefusal(gate(okHead, { baseRefName: "main" }), /não master/);
    expectRefusal(gate(okHead, { mergeable: "CONFLICTING" }), /conflito/);
    expectRefusal(gate(okHead, { statusCheckRollup: Array(100).fill(check("SUCCESS")) }), /truncada/);
  });

  it("recusa SHA validado que não é ancestral da base ou do HEAD", () => {
    expectRefusal(gate(okHead, {}, orphanHead), /não é ancestral da master/);
    expectRefusal(gate(okHead, {}, current), /não é ancestral do HEAD/);
  });

  it("erro de API, de git ou SHA ausente sai como erro, nunca dispensa", () => {
    assert.equal(gate(okHead, {}, validated, "pr").verdict, "erro");
    for (const cmd of ["ls-remote", "fetch", "diff", "cat-file", "merge-base"]) {
      assert.equal(gate(okHead, {}, validated, cmd).verdict, "erro", cmd);
    }
    assert.equal(gate(okHead, {}, "f".repeat(40)).verdict, "erro");
    assert.equal(gate(okHead, { statusCheckRollup: null }).verdict, "erro");
  });

  it("processo do parser que falha sai como erro, não nao-dispensa", () => {
    const r = runGate(7, okHead, validated, runner(view(okHead)), () => {
      throw new Error("spawn do parser falhou");
    });
    assert.equal(r.verdict, "erro");
    assert.match(r.reasons.join("; "), /spawn do parser falhou/);
  });

  it("main: exit 0/1/2 e uso estrito", () => {
    const log = console.log;
    console.log = () => {};
    try {
      const argv = (head: string) => ["--pr", "7", "--head", head, "--validated-base", validated];
      assert.equal(main(argv(okHead), runner(view(okHead))), 0);
      assert.equal(main(argv(codeHead), runner(view(codeHead))), 1);
      assert.equal(main(argv("abc"), runner(view(okHead))), 2);
      assert.equal(main([...argv(okHead), "--repo", "vjpixel/diaria-design"], runner(view(okHead))), 2);
      assert.equal(main(["--pr", "7"], runner(view(okHead))), 2);
    } finally {
      console.log = log;
    }
  });
});
