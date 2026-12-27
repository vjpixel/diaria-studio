import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate, isGhPublishCommand } from "../.claude/hooks/block-gh-comment-secrets.mjs";
import { scanPush } from "../scripts/hooks/pre-push-scan.mjs";
import { cpuMs } from "./_helpers/cpu-ms.ts";

// amostra SINTÉTICA montada em runtime
const SECRET = "sk_" + "live_" + "a1B2c3D4".repeat(4);

/** Só `/w/s.md` e `/w/dir/s.zip` têm o segredo; `/w/ok.md` é limpo; o resto não existe. */
const read = (p: string) => {
  const path = p.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "");
  if (path === "/w/s.md" || path === "/w/dir/s.zip") return `x ${SECRET}`;
  if (path === "/w/ok.md") return "limpo";
  throw new Error("ENOENT");
};
const listDir = (d: string) => (d.replaceAll("\\", "/").endsWith("/dir/") ? ["s.zip", ".oculto.zip"] : ["ok.md", "s.md"]);
const run = (cmd: string) => evaluate(cmd, "/w", read, { env: {}, listDir });

describe("#16473: formas que publicam são lidas", () => {
  for (const cmd of [
    "bash -c 'gh pr comment 1 --body-file s.md'",
    'bash -lc "gh issue comment 1 -F s.md"',
    "eval 'gh pr comment 1 --body-file s.md'",
    "eval gh pr comment 1 --body-file s.md",
    "bash <<'EOF'\ngh pr comment 1 --body-file s.md\nEOF",
    "cat s.md | gh pr comment 1 --body-file -",
    "cat ok.md s.md | head -50 | gh pr comment 1 -F -",
    "cat s.md | bash -c 'gh pr comment 1 --body-file -'",
    "gh pr comment 1 --body-file - < s.md",
    'echo "$(cat s.md)" | gh pr comment 1 --body-file -',
    'gh pr comment 1 --body "$(cat ok.md s.md)"',
    'gh pr comment 1 --body "`cat s.md`"',
    'gh pr comment 1 --body "`cat \'s.md\'`"',
    'gh pr comment 1 --body "$(head -n 3 s.md)"',
    'gh pr comment 1 --body "$(tail -n3 s.md)"',
    'gh pr comment 1 --body "$(< s.md)"',
    'gh pr comment 1 --body "intro $(cat s.md)"',
    'B=$(cat ok.md s.md); gh pr comment 1 --body "$B"',
    "gh gist edit abc123 s.md",
    "gh gist edit abc123 -a s.md",
    "cat s.md | gh gist edit abc123 -",
    "cat s.md | gh gist create",
    "gh gist new s.md",
    "gh release new v1 s.md",
    "gh release new v1 --notes-file s.md",
    'gh repo edit -d "$(cat s.md)"',
    "gh api repos/o/r/releases -f tag_name=v1 -F body=@s.md",
    "gh release create v1 dir/*.zip",
    "gh gist create *.md",
  ]) {
    it(`acha o segredo: ${cmd}`, () => {
      assert.ok(isGhPublishCommand(cmd));
      assert.match(run(cmd) ?? "", /#8827.*Stripe/);
    });
  }
  it("repo edit -d literal e gist edit -d publicam", () => {
    assert.match(run(`gh repo edit o/r -d "${SECRET}"`) ?? "", /Stripe/);
    assert.match(run(`gh gist edit abc -d "${SECRET}"`) ?? "", /Stripe/);
    assert.ok(!isGhPublishCommand("gh repo edit o/r --delete-branch-on-merge"));
    assert.ok(!isGhPublishCommand("gh api repos/o/r/releases/latest --jq .tag_name"));
  });
});

describe("#16473: stdin que a guarda não vê é negado", () => {
  for (const cmd of [
    "node gen.js | gh pr comment 1 --body-file -",
    "cat s.md | sed s/a/b/ | gh issue comment 1 -F -",
    "npx tsx r.ts | gh api repos/o/r/issues/1/comments --input -",
  ]) {
    it(cmd, () => assert.match(run(cmd) ?? "", /#16473.*--body-file ARQUIVO/));
  }
});

describe("#16473: formas sem falso positivo", () => {
  for (const cmd of [
    'gh pr comment "$(cat .prnum)" --body ok',
    'gh issue comment "$(cat .n)" --body-file ok.md',
    'N=$(cat .prnum); gh pr comment "$N" --body ok',
    'gh api graphql -f query="$(cat q.graphql)"',
    "gh api graphql -F query=@q.graphql",
    'gh api "repos/o/r/issues/$(cat .prnum)/comments" -f body=ok',
    'gh pr comment 1 --body "use \\$(cat x.md)"',
    'gh pr comment 1 --body "use \\`cat x.md\\`"',
    'gh pr comment 1 --body "`a` depois cat x `b`"',
    "gh pr comment 1 --body-file - <<'EOF'\ncorpo limpo\nEOF",
    'gh issue create -t t --body "$(cat <<\'EOF\'\ncorpo\nEOF\n)"',
    "cat <<'EOF' | gh pr comment 1 --body-file -\nok\nEOF",
    "printf '%s\\n' \"$body\" | gh issue comment 1 --body-file -",
    "cat ok.md | gh pr comment 1 --body-file -",
    "gh release create v1 ok.m?",
    "git log | head -1 && gh pr comment 1 --body ok",
  ]) {
    it(cmd, () => {
      const reason = cmd.includes("ok.m?")
        ? evaluate(cmd, "/w", read, { env: {}, listDir: () => ["ok.md"] })
        : run(cmd);
      assert.equal(reason, null);
    });
  }
  it("expande o curinga a partir do cwd real, inclusive depois de cd", () => {
    const dir = mkdtempSync(join(tmpdir(), "glob-16473-"));
    try {
      mkdirSync(join(dir, "dist"));
      writeFileSync(join(dir, "dist", "a.zip"), "limpo");
      assert.equal(evaluate("gh release create v1 dist/*.zip", dir), null);
      writeFileSync(join(dir, "dist", "b.zip"), SECRET);
      assert.match(evaluate("cd dist && gh release create v1 *.zip", dir) ?? "", /Stripe/);
      assert.match(evaluate("gh release create v1 nada/*.zip", dir) ?? "", /#16378/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#16473: pre-push lê a mensagem de tag anotada", () => {
  it("recusa tag (e tag de tag) com segredo, mesmo sem commit novo", () => {
    const dir = mkdtempSync(join(tmpdir(), "tag-16473-"));
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=.nenhum", ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    try {
      git("init", "-q", "-b", "master");
      writeFileSync(join(dir, "x"), "limpo\n");
      git("add", "x");
      git("commit", "-q", "-m", "c");
      git("update-ref", "refs/remotes/origin/master", "HEAD");
      git("tag", "-a", "v1", "-m", `nota ${SECRET}`);
      git("tag", "-a", "v2", "-m", "limpa", "v1");
      git("tag", "leve");
      const scan = (name: string) =>
        scanPush(`refs/tags/${name} ${git("rev-parse", name)} refs/tags/${name} ${"0".repeat(40)}\n`, { cwd: dir });
      assert.deepEqual(scan("v1").map((f) => f.file), ["(mensagem da tag)"]);
      assert.deepEqual(scan("v2").map((f) => f.name), ["Stripe"]);
      assert.deepEqual(scan("leve"), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Disco falso: só os arquivos dados, todos sob `/w`. */
function disk(files: Record<string, string>) {
  const norm = (p: string) => p.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "");
  const seen: string[] = [];
  return {
    seen,
    run: (cmd: string, cwd = "/w") =>
      evaluate(
        cmd,
        cwd,
        (p) => {
          seen.push(norm(p));
          const text = files[norm(p)];
          if (text === undefined) throw new Error("ENOENT");
          return text;
        },
        {
          env: {},
          listDir: (d) =>
            Object.keys(files)
              .filter((f) => f.startsWith(norm(d)) && !f.slice(norm(d).length).includes("/"))
              .map((f) => f.slice(norm(d).length)),
        },
      ),
  };
}

describe("#16473 (review da PR #16500)", () => {
  const dirty = `x ${SECRET}`;
  it("curinga de outro comando não é expandido", () => {
    const d = disk({ "/w/ok.md": "limpo", "/w/tmp/a.json": dirty, "/w/.env.local": dirty });
    assert.equal(d.run("rm -f tmp/*.json && gh pr comment 1 --body-file ok.md"), null);
    assert.equal(d.run("cp -f .env* ../wt/ && gh pr create -t t --body ok"), null);
    assert.ok(!d.seen.some((p) => p.endsWith("a.json") || p.endsWith(".env.local")), d.seen.join());
  });
  it("o nome literal vem antes do curinga, em corpo e anexo", () => {
    const d = disk({ "/w/notes[1].md": dirty, "/w/notes1.md": "limpo" });
    assert.match(d.run('gh pr comment 1 --body-file "notes[1].md"') ?? "", /Stripe/);
    assert.match(d.run('gh release create v1 "notes[1].md"') ?? "", /Stripe/);
  });
  it("colchete que não é regex válido não lança; o cwd não é curinga", () => {
    const d = disk({ "/w/rel [2026-12].md": "limpo", "/w/a[b.md": "limpo", "/w [z-a]/ok.md": "limpo", "/w [z-a]/s.md": dirty });
    assert.equal(d.run('gh pr comment 1 --body-file "rel [2026-12].md"'), null);
    assert.equal(d.run('gh pr comment 1 --body-file "a[b.md"'), null);
    assert.match(d.run('gh pr comment 1 --body-file "nao [z-a].md"') ?? "", /#16378/);
    assert.match(d.run("gh release create v1 *.md", "/w [z-a]") ?? "", /Stripe/);
  });
  it("curinga com muitos asteriscos não retrocede", () => {
    const d = disk({ [`/w/${"a".repeat(200)}`]: "limpo" });
    const start = cpuMs();
    assert.match(d.run(`gh release create v1 ${"a*".repeat(12)}b`) ?? "", /#16378/);
    const spent = cpuMs() - start;
    assert.ok(spent < 500, `${spent} ms de CPU`);
  });
  it("heredoc ou < em estágio anterior não torna o produtor legível", () => {
    const d = disk({ "/w/ok.md": "limpo", "/w/s.md": dirty });
    for (const cmd of [
      "python3 - <<'EOF' | gh pr comment 1 --body-file -\nprint(1)\nEOF",
      "node gen.js < ok.md | gh pr comment 1 --body-file -",
      "node gen.js | cat ok.md - | gh pr comment 1 --body-file -",
    ]) assert.match(d.run(cmd) ?? "", /#16473/, cmd);
    for (const cmd of [
      "cat s.md - <<'EOF' | gh pr comment 1 --body-file -\nfim\nEOF",
      "cat s.md | cat ok.md - | gh pr comment 1 --body-file -",
      "cat s.md - | gh pr comment 1 --body-file -",
    ]) assert.match(d.run(cmd) ?? "", /Stripe/, cmd);
    assert.equal(d.run("cat ok.md - | gh pr comment 1 --body-file -"), null);
  });
  it("echo com $(cat) literal não exige o arquivo", () => {
    const d = disk({ "/w/s.md": dirty });
    for (const cmd of [
      "echo 'use $(cat x.md)' | gh pr comment 1 --body-file -",
      'printf "use \\$(cat x.md)" | gh pr comment 1 --body-file -',
    ]) assert.equal(d.run(cmd), null, cmd);
    assert.match(d.run('printf "%s" "$(cat s.md)" | gh pr comment 1 --body-file -') ?? "", /Stripe/);
  });
  it("dash, --norc e -o pipefail valem como bash -c", () => {
    const d = disk({ "/w/s.md": dirty });
    for (const shell of ["dash -c", "bash --norc -c", "bash -o pipefail -c", "bash -eo pipefail -c"]) {
      for (const cmd of [
        `${shell} 'gh pr comment 1 --body "$(cat s.md)"'`,
        `${shell} "gh pr comment 1 --body \\"\\$(cat s.md)\\""`,
        `${shell} 'gh pr comment 1 --body-file s.md'`,
      ]) assert.match(d.run(cmd) ?? "", /Stripe/, cmd);
      // ilegível é o que distingue: exige que o `$(cat)` seja visto como corpo
      const missing = `${shell} 'gh pr comment 1 --body "$(cat nao.md)"'`;
      assert.match(d.run(missing) ?? "", /#16378/, missing);
    }
  });
  it("repo edit -d depois de continuação e de URL com &; api gists; reopen e revert", () => {
    for (const cmd of [
      `gh repo edit o/r \\\n  -d "${SECRET}"`,
      `gh repo edit --homepage "https://x.test/?a=1&b=2" --description "${SECRET}"`,
      `gh api gists -f description="${SECRET}"`,
      `gh api -X POST "gists" -f description="${SECRET}"`,
      `gh issue reopen 1 --comment "${SECRET}"`,
      `gh pr revert 1 --body "${SECRET}"`,
    ]) assert.match(disk({}).run(cmd) ?? "", /Stripe/, cmd);
    assert.match(disk({ "/w/s.md": dirty }).run("gh pr revert 1 --body-file s.md") ?? "", /Stripe/);
  });
  it("número, id e label por $(cat) não exigem o arquivo", () => {
    for (const cmd of [
      'gh issue edit 1 --add-label "$(cat l.txt)"',
      'gh release upload "$(cat tag)"',
      'gh gist edit "$(cat id)" -d ok',
      'gh issue reopen "$(cat n)"',
    ]) assert.equal(disk({}).run(cmd), null, cmd);
  });
  it("pre-push recusa mais de 10 tags aninhadas", () => {
    const git = (args: string[]) => {
      if (args[1] === "-t") return "tag\n";
      return args[0] === "cat-file" ? `object ${"b".repeat(40)}\nlimpa` : "";
    };
    const stdin = `refs/tags/v ${"a".repeat(40)} refs/tags/v ${"0".repeat(40)}\n`;
    assert.throws(() => scanPush(stdin, { git }), /10 tags/);
  });
});
