/**
 * test/bot-pr-jobs-16865.test.ts (#16865)
 *
 * Os dois workflows do App `diaria-ci-pr`: o job com o token não roda npm, o
 * patch vindo do job sem segredo só entra nos caminhos esperados, e PR antiga
 * da home é fechada.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync, chmodSync, symlinkSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { FAKE_GH_SKIP_WIN32, fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Step { uses?: string; run?: string; with?: { ref?: string } }
interface Job { if?: string; environment?: string; needs?: string; outputs?: object; steps: Step[] }

describe("#16865: token do App fora do job que roda npm", () => {
  for (const file of ["regen-home.yml", "weekly-bug-heatmap.yml"]) {
    it(file, () => {
      const jobs = Object.values(
        (parse(readFileSync(join(ROOT, ".github", "workflows", file), "utf8")) as { jobs: Record<string, Job> }).jobs,
      );
      assert.equal(jobs.length, 2);
      const [build, publish] = jobs;
      assert.equal(build.environment, undefined);
      assert.doesNotMatch(JSON.stringify(build), /secrets\.|create-github-app-token/);
      assert.equal(publish.environment, "bot-pr");
      assert.equal(publish.needs, "build");
      const runs = publish.steps.map((s) => s.run ?? "").join("\n");
      assert.doesNotMatch(runs, /\b(npm|npx|node|tsx)\b +\S/);
      assert.doesNotMatch(JSON.stringify(publish), /setup-node/);
      assert.match(runs, /bash \.github\/scripts\/apply-bot-patch\.sh/);
      assert.doesNotMatch(runs, /git apply/);
      // O build não escolhe o código que roda com o token.
      assert.equal(build.if, "github.ref == 'refs/heads/master'");
      assert.deepEqual(Object.keys(build.outputs ?? {}), ["changed"]);
      const checkout = publish.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
      assert.equal(checkout?.with?.ref, "${{ github.sha }}");
    });
  }

});

describe("#16865: apply-bot-patch.sh", { skip: process.platform === "win32" }, () => {
  /** Gera o patch de `mudar` sobre uma base com `alvo.sh` e o aplica. */
  function apply(mudar: (dir: string) => void, allowed: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "apply-16865-"));
    try {
      const git = (...a: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8" });
      git("init", "-q");
      writeFileSync(join(dir, "alvo.sh"), "linha 1\nlinha 2\nlinha 3\n");
      git("add", "alvo.sh");
      git("commit", "-qm", "base");
      mkdirSync(join(dir, "pub/archive/2"), { recursive: true });
      mudar(dir);
      git("add", "-A");
      writeFileSync(join(dir, ".git/p.patch"), git("diff", "--cached", "--binary", "-M"));
      git("reset", "-q", "--hard");
      const r = spawnSync("bash", [join(ROOT, ".github/scripts/apply-bot-patch.sh"), ".git/p.patch", ...allowed], {
        cwd: dir,
        encoding: "utf8",
      });
      return { status: r.status, staged: git("diff", "--cached", "--name-only", "--no-renames").trim().split("\n") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("aplica o que está no escopo e deixa de fora o resto", () => {
    const r = apply((dir) => {
      writeFileSync(join(dir, "pub/archive/2/index.html"), "novo\n");
      writeFileSync(join(dir, "evil.sh"), "echo\n");
    }, ["pub/archive", "pub/index.html"]);
    assert.equal(r.status, 0);
    assert.deepEqual(r.staged, ["pub/archive/2/index.html"]);
  });

  it("rename de fora para dentro do escopo (apagaria o original) falha", () => {
    const r = apply((dir) => renameSync(join(dir, "alvo.sh"), join(dir, "pub/archive/alvo.sh")), ["pub/archive"]);
    assert.notEqual(r.status, 0);
  });
});

describe("#16865: close-stale-regen-prs.sh", { skip: FAKE_GH_SKIP_WIN32 }, () => {
  /** Roda o script com um `gh` falso; `list` ecoa o que o --jq devolveria. */
  function run(keep: string, listRc = 0): { closed: string[]; args: string } {
    const dir = mkdtempSync(join(tmpdir(), "stale-16865-"));
    try {
      writeFakeGh(
        dir,
        `#!/usr/bin/env bash\nif [ "$2" = list ]; then echo "$*" > "${dir}/args"; printf '10\\n11\\n'; exit ${listRc}; fi\necho "$3" >> "${dir}/closed"\n`,
      );
      writeFileSync(join(dir, "closed"), "");
      execFileSync("bash", [join(ROOT, ".github/scripts/close-stale-regen-prs.sh")], {
        env: fakeGhEnv(dir, { KEEP: keep }),
      });
      return {
        closed: readFileSync(join(dir, "closed"), "utf8").split("\n").filter(Boolean),
        args: readFileSync(join(dir, "args"), "utf8"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("fecha as outras e mantém a PR desta run", () => {
    const r = run("11");
    assert.deepEqual(r.closed, ["10"]);
    assert.match(r.args, /isCrossRepository \| not/);
    assert.match(r.args, /\^regen-home\//);
  });

  it("sem KEEP (master já tem o conteúdo) fecha todas", () => {
    assert.deepEqual(run("").closed, ["10", "11"]);
  });

  it("falha ao listar não derruba a run nem fecha nada", () => {
    assert.deepEqual(run("", 1).closed, []);
  });
});

describe("#17760: check-regen-pages.sh", { skip: process.platform === "win32" }, () => {
  const P = "workers/site/public/p";
  const pagina = (i: number, nav: string, corpo = "corpo") =>
    `<body><nav class="dnav">menu</nav><nav class="archive-nav" x="1">${nav}\n</nav>` +
    `${`<p>${corpo} ${i}</p>\n`.repeat(20)}<nav>rodapé</nav></body>\n`;
  /** Base com 12 páginas; `mudar` age sobre ela e o script lê o índice staged. */
  function check(mudar: (p: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "pages-17760-"));
    try {
      const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir });
      git("init", "-q");
      for (let i = 0; i < 12; i++) {
        mkdirSync(join(dir, P, `e${i}`), { recursive: true });
        writeFileSync(join(dir, P, `e${i}`, "index.html"), pagina(i, "velha"));
      }
      git("add", "-A");
      git("commit", "-qm", "base");
      mudar(join(dir, P));
      git("add", "-A");
      const r = spawnSync("bash", [join(ROOT, ".github/scripts/check-regen-pages.sh")], { cwd: dir, encoding: "utf8" });
      return { status: r.status, out: r.stdout + r.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const touch = (n: number) => (p: string) => {
    for (let i = 0; i < n; i++) writeFileSync(join(p, `e${i}`, "index.html"), pagina(i, "nova"));
  };

  it("aceita nada, 1, 2 e 10 páginas modificadas; o resto do patch não conta", () => {
    for (const n of [0, 1, 2, 10]) assert.equal(check(touch(n)).status, 0, `${n} páginas`);
    assert.equal(check((p) => writeFileSync(join(p, "..", "index.html"), "home\n")).status, 0);
  });

  const recusados: [string, (p: string) => void, RegExp][] = [
    ["corpo alterado", (p) => writeFileSync(join(p, "e0/index.html"), pagina(0, "nova", "outro")), /fora do bloco/],
    ["texto depois da nav", (p) => writeFileSync(join(p, "e0/index.html"), pagina(0, "velha") + "<script>x</script>\n"), /fora do bloco/],
    ["2ª nav de edições", (p) => writeFileSync(join(p, "e0/index.html"), pagina(0, "velha") + '<nav class="archive-nav">y</nav>\n'), /fora do bloco/],
    ["quebra final a mais", (p) => writeFileSync(join(p, "e0/index.html"), pagina(0, "velha") + "\n"), /fora do bloco/],
    ["11 páginas", touch(11), /11 páginas/],
    ["página nova", (p) => { mkdirSync(join(p, "nova")); writeFileSync(join(p, "nova/index.html"), "x\n"); }, /nova/],
    ["página apagada", (p) => rmSync(join(p, "e0/index.html")), /e0/],
    ["rename", (p) => { mkdirSync(join(p, "outro")); renameSync(join(p, "e0/index.html"), join(p, "outro/index.html")); }, /e0|outro/],
    ["symlink", (p) => { rmSync(join(p, "e0/index.html")); symlinkSync("../e1/index.html", join(p, "e0/index.html")); }, /e0/],
    ["mudança de modo", (p) => chmodSync(join(p, "e0/index.html"), 0o755), /e0/],
    ["outro arquivo", (p) => writeFileSync(join(p, "e0/x.js"), "x\n"), /x\.js/],
    ["subpasta", (p) => { mkdirSync(join(p, "e0/sub")); writeFileSync(join(p, "e0/sub/index.html"), "x\n"); }, /sub/],
  ];
  for (const [nome, mudar, msg] of recusados) {
    it(`recusa ${nome}`, () => {
      const r = check(mudar);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /::error::/);
      assert.match(r.out, msg);
    });
  }

  it("o publish roda o check entre o apply e o commit", () => {
    const wf = readFileSync(join(ROOT, ".github/workflows/regen-home.yml"), "utf8");
    assert.match(wf, /apply-bot-patch\.sh[\s\S]*\n\s+bash \.github\/scripts\/check-regen-pages\.sh\n\s+git commit/);
  });
});
