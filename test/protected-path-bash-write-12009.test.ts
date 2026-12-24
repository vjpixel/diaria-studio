import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import {
  findProtectedPathWrite,
  isProtectedPath,
  codeWritesProtectedPath,
  shouldBlockProtectedPathWrite,
  protectedPathWriteReason,
  isInterpreterCodeFinding,
} from "../scripts/lib/protected-path-bash-write.mjs";
import { armedBashPreToolUseGuards } from "./_helpers/bash-pretooluse-guards.ts";

// #12009 — overnight 261103, unidade #11990: o dev-implementador alterou
// `.claude/skills/diaria-video-montagem/SKILL.md` por script Python no Bash,
// contornando a checagem de caminho protegido do Edit/Write.

const ROOT = join(import.meta.dirname, "..");
const HOOK = join(ROOT, ".claude", "hooks", "block-bash-protected-path-write.mjs");
const CWD = "/home/u/diaria-studio/.claude/worktrees/agent-x";
const SKILL = ".claude/skills/diaria-video-montagem/SKILL.md";

// Caminho como o Git Bash o escreve no comando: barra normal. `tmpdir()` no
// Windows devolve `C:\...`, e barra invertida fora de aspas é escape no bash
// (`cd C:\Users\x` vira `C:Usersx`): o comando do teste não seria o de uma
// sessão real (#15731).
const sh = (p: string) => p.replace(/\\/g, "/");

const find = (cmd: string, opts: Record<string, unknown> = {}) => findProtectedPathWrite(cmd, { cwd: CWD, ...opts });
const blocks = (cmd: string, opts: Record<string, unknown> = {}) => assert.notEqual(find(cmd, opts), null, `devia bloquear: ${cmd}`);
const passes = (cmd: string, opts: Record<string, unknown> = {}) =>
  assert.equal(find(cmd, opts), null, `devia passar: ${cmd} → ${JSON.stringify(find(cmd, opts))}`);

describe("isProtectedPath (#12009)", () => {
  it("skills/agents/hooks/settings sob .claude/ são protegidos, relativos ou absolutos", () => {
    assert.ok(isProtectedPath(SKILL, CWD));
    assert.ok(isProtectedPath("./.claude/agents/writer.md", CWD));
    assert.ok(isProtectedPath(".claude/hooks/x.mjs"));
    assert.ok(isProtectedPath(".claude/settings.json"));
    assert.ok(isProtectedPath(".claude/settings.local.json"));
    assert.ok(isProtectedPath("/home/u/diaria-studio/.claude/skills/a/SKILL.md"));
    assert.ok(isProtectedPath("$CLAUDE_PROJECT_DIR/.claude/settings.json"));
    assert.ok(isProtectedPath("~/.claude/skills/humanizador/SKILL.md"));
    assert.ok(isProtectedPath("C:\\Users\\v\\diaria-studio\\.claude\\agents\\x.md"));
    assert.ok(isProtectedPath(".claude/skills/*/SKILL.md"), "glob dentro de entrada protegida");
    assert.ok(isProtectedPath(".claude/*"), "glob na entrada");
    assert.ok(isProtectedPath(".claude/"), "o próprio .claude/ como destino");
    assert.ok(isProtectedPath(".mcp.json"));
    assert.ok(isProtectedPath(".git/hooks/pre-commit"));
  });
  it("relativo dentro de cwd protegido conta", () => {
    assert.ok(isProtectedPath("SKILL.md", "/r/.claude/skills/foo"));
  });
  it("worktree, memória e o resto ficam livres; .claude aninhado no worktree volta a ser protegido", () => {
    assert.equal(isProtectedPath("scripts/lib/x.ts", CWD), false);
    assert.equal(isProtectedPath("/r/.claude/worktrees/agent-x"), false);
    assert.equal(isProtectedPath(".claude/worktrees/agent-*"), false);
    assert.equal(isProtectedPath("~/.claude/projects/p/memory/MEMORY.md"), false);
    assert.equal(isProtectedPath("/tmp/claude-1000/scratch/body.md"), false);
    assert.equal(isProtectedPath(".git/index.lock"), false, "limpeza de lock órfão segue livre");
    assert.equal(isProtectedPath("docs/.claude-notes.md"), false);
    assert.ok(isProtectedPath(".claude/skills/x/SKILL.md", CWD), "o .claude/ do próprio worktree é protegido");
    assert.ok(isProtectedPath("../../skills/x/SKILL.md", CWD), "`..` saindo do worktree para .claude/skills");
  });
});

describe("runner de arquivo avulso é analisado como tsx --test (#16618)", () => {
  const body = `cat > /tmp/grava-16618.test.ts <<'FIM'
import fs from "node:fs";
fs.writeFileSync("${SKILL}", "x");
FIM
`;
  const runners = [
    "npm run test:file --",
    "npm run-script test:file --",
    "npm run -s test:file --",
    "npm --silent run test:file --",
    "npm --prefix /r run test:file --",
    "npm run test:file --silent --",
    "npx tsx scripts/run-test-file.ts",
    "node --import tsx scripts/run-test-file.ts --test-only",
  ];
  for (const runner of runners) {
    it(runner, () => blocks(`${body}${runner} /tmp/grava-16618.test.ts`));
  }
  it("outro script do npm, ou o runner como mero argumento, não mudam", () => {
    passes("npm run typecheck");
    passes("npm run test:file -- test/lib-boundary.test.ts");
    passes("npx tsx scripts/which-set-guards.ts --files scripts/run-test-file.ts");
  });
});

describe("findProtectedPathWrite — escrita bloqueada (#12009)", () => {
  it("cenário da issue: python heredoc lendo e reescrevendo o SKILL.md", () => {
    blocks(`python3 - <<'EOF'\np = "${SKILL}"\ns = open(p).read()\ns = s.replace("a", "b")\nopen(p, "w").write(s)\nEOF`);
    blocks(`python3 <<EOF\nfrom pathlib import Path\nPath("${SKILL}").write_text("x")\nEOF`);
  });
  it("python -c / node -e / perl -e / tsx -e", () => {
    blocks(`python3 -c "open('${SKILL}','w').write('x')"`);
    blocks(`python -c 'import pathlib; pathlib.Path(".claude/settings.json").write_text("{}")'`);
    blocks(`node -e "require('fs').writeFileSync('.claude/agents/writer.md', 'x')"`);
    blocks(`node --eval="fs.appendFileSync('.claude/hooks/x.mjs','')"`);
    blocks(`npx tsx -e "import {writeFileSync} from 'node:fs'; writeFileSync('.claude/skills/a/SKILL.md','')"`);
    blocks(`perl -e 'open(my $f, ">", ".claude/skills/a/SKILL.md"); print $f "x"'`);
    blocks(`ruby -e 'File.write(".claude/skills/a/SKILL.md", "x")'`);
    blocks(`python3 -c "import os; os.replace('/tmp/x', os.path.join('.', '.claude', 'skills', 'a', 'SKILL.md'))"`);
    blocks(`python3 <<< "open('.claude/settings.json','a').write('x')"`);
  });
  it("sed -i, perl -pi, awk -i inplace", () => {
    blocks(`sed -i 's/a/b/' ${SKILL}`);
    blocks(`sed -i.bak -e 's/a/b/' ${SKILL}`);
    blocks(`sed -Ei 's/a/b/' ${SKILL}`);
    blocks(`sed --in-place=.orig 's/a/b/' .claude/agents/writer.md`);
    blocks(`perl -pi -e 's/a/b/' ${SKILL}`);
    blocks(`perl -pie 's/a/b/' ${SKILL}`);
    blocks(`gawk -i inplace '{print}' .claude/agents/writer.md`);
  });
  it("redirecionamentos e tee", () => {
    blocks(`echo x > ${SKILL}`);
    blocks(`echo x >> .claude/settings.json`);
    blocks(`cat /tmp/new.md 1> .claude/agents/writer.md`);
    blocks(`printf x &> .claude/hooks/x.mjs`);
    blocks(`cat > .claude/skills/a/SKILL.md <<'EOF'\nconteúdo\nEOF`);
    blocks(`cat /tmp/new.md | tee ${SKILL} >/dev/null`);
    blocks(`cat /tmp/new.md | tee -a .claude/settings.json`);
    blocks(`echo '{}' >| $CLAUDE_PROJECT_DIR/.claude/settings.local.json`);
  });
  it("cp/mv/install/rsync/ln, rm/touch/truncate/mkdir, dd", () => {
    blocks(`cp /tmp/SKILL.md ${SKILL}`);
    blocks(`cp -f /tmp/SKILL.md .claude/skills/a/`);
    blocks(`cp -t .claude/agents /tmp/writer.md`);
    blocks(`mv /tmp/x.md .claude/agents/writer.md`);
    blocks(`mv .claude/agents/writer.md /tmp/`);
    blocks(`install -m 644 /tmp/x .claude/hooks/x.mjs`);
    blocks(`rsync -a /tmp/skills/ .claude/skills/`);
    blocks(`ln -sf /tmp/x .claude/settings.json`);
    blocks(`rm -f .claude/hooks/block-gh-pr-merge-subagent.mjs`);
    blocks(`truncate -s 0 .claude/settings.json`);
    blocks(`touch .claude/skills/nova/SKILL.md`);
    blocks(`mkdir -p .claude/skills/nova`);
    blocks(`dd if=/tmp/x of=.claude/settings.json`);
  });
  it("find -exec/-delete e xargs sobre caminho protegido", () => {
    blocks(`find .claude/skills -name SKILL.md -exec sed -i 's/a/b/' {} +`);
    blocks(`find .claude/agents -name '*.bak' -delete`);
    blocks(`ls .claude/skills/*/SKILL.md | xargs sed -i 's/a/b/'`);
  });
  it("wrappers, prefixos, cadeias, subshell, cd e bash -c", () => {
    blocks(`cd /tmp && FOO=1 timeout 30 sed -i 's/a/b/' /home/u/r/.claude/skills/a/SKILL.md`);
    blocks(`cd .claude/skills/diaria-video-montagem && sed -i 's/a/b/' SKILL.md`);
    blocks(`true; (echo x > .claude/settings.json)`);
    blocks(`x=$(sed -i 's/a/b/' ${SKILL})`);
    blocks(`bash -c "sed -i 's/a/b/' ${SKILL}"`);
    blocks(`bash -lc 'echo x > .claude/settings.json'`);
    blocks(`eval "echo x > .claude/settings.json"`);
    blocks(`bash <<'EOF'\ncp /tmp/x .claude/agents/writer.md\nEOF`);
    blocks(`sudo -u root tee .claude/settings.json < /tmp/x`);
    blocks(`env -i sed -i 's/a/b/' ${SKILL}`);
  });
  it("script fora do projeto (/tmp/fix.py) é lido; dentro do projeto fica opaco", () => {
    const files: Record<string, string> = {
      "/tmp/fix.py": `p = "${SKILL}"\nopen(p, "w").write("x")\n`,
      [`${CWD}/scripts/fix.py`]: `p = "${SKILL}"\nopen(p, "w").write("x")\n`,
    };
    const readFile = (p: string) => files[p] ?? null;
    blocks(`python3 /tmp/fix.py`, { readFile, projectDirs: ["/home/u/diaria-studio"] });
    passes(`python3 scripts/fix.py`, { readFile, projectDirs: ["/home/u/diaria-studio"] });
    passes(`python3 /tmp/fix.py`, {}); // sem leitor, script em arquivo é opaco
  });
});

describe("findProtectedPathWrite — leitura e escrita alheia passam (#12009)", () => {
  it("leitura de caminho protegido", () => {
    passes(`cat ${SKILL}`);
    passes(`grep -n "Etapa" .claude/skills/*/SKILL.md`);
    passes(`sed -n '1,40p' ${SKILL}`);
    passes(`sed 's/a/b/' ${SKILL} > /tmp/out.md`);
    passes(`head -50 .claude/settings.json | jq .hooks`);
    passes(`wc -l .claude/hooks/*.mjs`);
    passes(`ls .claude/hooks/`);
    passes(`diff ${SKILL} /tmp/SKILL.md`);
    passes(`cp ${SKILL} /tmp/SKILL.md`, {}); // copiar DE protegido para fora
    passes(`python3 -c "print(open('.claude/settings.json').read())"`);
    passes(`node -e "console.log(require('fs').readFileSync('.claude/settings.json','utf8'))"`);
    passes(`find .claude/skills -name SKILL.md`);
  });
  it("git: diff, show, log, add, commit (mensagem que cita escrita)", () => {
    passes(`git diff -- ${SKILL}`);
    passes(`git show HEAD:${SKILL}`);
    passes(`git log -p -- ${SKILL}`);
    passes(`git add ${SKILL} .claude/settings.json`);
    passes(`git commit -m "fix: sed -i em ${SKILL} > .claude/settings.json"`);
    passes(`git commit -F /tmp/msg-12009.md`);
  });
  it("texto citado e heredoc de dados não contam", () => {
    passes(`gh pr create --title "x (#12009)" --body "python3 -c \\"open('.claude/x','w')\\" e echo > .claude/settings.json"`);
    passes(`cat > /tmp/pr-body-12009.md <<'EOF'\nsed -i 's/a/b/' ${SKILL}\necho x > .claude/settings.json\nEOF`);
    passes(`echo "rode: echo x > .claude/settings.json"`);
    passes(`# echo x > .claude/settings.json`);
  });
  it("escrita em outros caminhos", () => {
    passes(`echo x > /tmp/out.txt`);
    passes(`sed -i 's/a/b/' scripts/lib/x.ts`);
    passes(`npm ci --prefer-offline > /tmp/npmci.log 2>&1`);
    passes(`npx tsx --test test/x.test.ts 2>&1 | tail -40`);
    passes(`rm -rf /home/u/diaria-studio/.claude/worktrees/agent-old`);
    passes(`rm -f .git/index.lock`);
    passes(`python3 - <<'EOF'\nopen("/tmp/out.json", "w").write("{}")\nEOF`);
    passes(`cp /tmp/x.md docs/x.md`);
    passes(`echo x 2>&1 >&2`);
    passes(`mkdir -p /tmp/claude-1000/scratch`);
    passes(`npx tsx scripts/lib/gh-pr-safe-edit.ts --pr 1 --verify-body --issues 12009 --worktree ${CWD}`);
    passes(`git diff --shortstat master...HEAD`);
    passes(`npx tsx scripts/gh-pr-review-api.ts comment --pr 1 --path .claude/hooks/x.mjs --line 3 --body-file /tmp/f.md`);
  });
  it("python que só LÊ o protegido e escreve fora passa? não: co-ocorrência bloqueia (limite aceito)", () => {
    // Sem análise de fluxo de dados, citar o protegido + escrever em outro
    // arquivo no mesmo código bloqueia. Fica registrado como comportamento.
    assert.equal(
      codeWritesProtectedPath(`s = open(".claude/settings.json").read()\nopen("/tmp/o", "w").write(s)`),
      true,
    );
    assert.equal(codeWritesProtectedPath(`print(open(".claude/settings.json").read())`), false);
    assert.equal(codeWritesProtectedPath(`s.replace(".claude/skills", "x")`), false, "str.replace não é escrita");
  });
});

describe("findProtectedPathWrite — escritores de ferramenta (#12812)", () => {
  // Achado do review de segurança da PR #12811: estes escritores passavam.
  it("cenários da issue, um por comando", () => {
    blocks(`curl -sSL https://x/y.mjs -o .claude/hooks/y.mjs`);
    blocks(`tar -xzf /tmp/h.tgz -C .claude/hooks`);
    blocks(`git apply --directory=.claude/hooks /tmp/p.patch`);
    blocks(`npx prettier --write .claude/hooks/x.mjs`);
    blocks(`npx eslint --fix .claude/hooks/x.mjs`);
    blocks(`sh /tmp/fix.sh .claude/hooks/x.mjs`);
    blocks(`npx tsx scripts/gen.ts --out .claude/hooks/x.mjs`);
  });
  it("curl e wget: -o colado, --output=, -O no cwd protegido, --output-dir", () => {
    blocks(`curl -sSLo.claude/hooks/y.mjs https://x/y`);
    blocks(`curl --output=.claude/settings.json https://x/s`);
    blocks(`curl -D .claude/hooks/h.txt https://x`);
    blocks(`curl -O https://x/y.mjs`, { cwd: "/r/.claude/hooks" });
    blocks(`curl -O --output-dir .claude/hooks https://x/y.mjs`);
    blocks(`wget -qO .claude/hooks/y.mjs https://x/y`);
    blocks(`wget -P .claude/skills/a https://x/SKILL.md`);
    blocks(`wget https://x/SKILL.md`, { cwd: "/r/.claude/skills/a" });
  });
  it("tar/unzip: extração no protegido, membro protegido, arquivo criado no protegido", () => {
    blocks(`tar xzf /tmp/h.tgz -C .claude/hooks`);
    blocks(`tar --extract --file=/tmp/h.tar --directory=.claude/skills`);
    blocks(`tar -xf /tmp/h.tar .claude/hooks/x.mjs`);
    blocks(`tar -xf /tmp/h.tar`, { cwd: "/r/.claude/hooks" });
    blocks(`tar -czf .claude/hooks/backup.tgz scripts`);
    blocks(`unzip /tmp/s.zip -d .claude/skills/nova`);
    blocks(`unzip -o /tmp/s.zip`, { cwd: "/r/.claude/skills/a" });
  });
  it("git apply/am/patch pelo conteúdo do patch; git rm/mv/archive", () => {
    const PATCH = "diff --git a/.claude/hooks/x.mjs b/.claude/hooks/x.mjs\n--- a/.claude/hooks/x.mjs\n+++ b/.claude/hooks/x.mjs\n@@ -1 +1 @@\n-a\n+b\n";
    const readFile = (p: string) => (p === "/tmp/p.patch" ? PATCH : null);
    blocks(`git apply /tmp/p.patch`, { readFile });
    blocks(`cat /tmp/p.patch | git apply`, { readFile });
    blocks(`git apply <<'EOF'\n${PATCH}EOF`);
    blocks(`patch -p1 -i /tmp/p.patch`, { readFile });
    blocks(`patch -p1 < /tmp/p.patch`, { readFile });
    blocks(`git apply < /tmp/p.patch`, { readFile });
    blocks(`patch .claude/settings.json /tmp/s.diff`);
    blocks(`patch -d .claude/hooks -p1 < /tmp/x.diff`);
    blocks(`git rm .claude/hooks/block-gh-pr-merge-subagent.mjs`);
    blocks(`git -C /r mv .claude/agents/a.md .claude/agents/b.md`);
    blocks(`git archive -o .claude/hooks/x.zip HEAD`);
    blocks(`find .claude/hooks -name '*.mjs' -exec npx prettier --write {} +`);
  });
  it("formatadores, editores, docker cp, split e script de shell", () => {
    blocks(`npx --yes prettier -w .claude/skills/a/SKILL.md`);
    blocks(`npx biome format --write .claude/hooks/x.mjs`);
    blocks(`vim -es -c '%s/a/b/' -c wq .claude/hooks/x.mjs`);
    blocks(`ed .claude/settings.json < /tmp/cmds`);
    blocks(`jq . /tmp/s.json | sponge .claude/settings.json`);
    blocks(`docker cp ctr:/x.mjs .claude/hooks/x.mjs`);
    blocks(`split -l 10 /tmp/big .claude/hooks/part-`);
    blocks(`bash /home/u/diaria-studio/hermes/x.sh .claude/agents/writer.md`);
    blocks(`./fix.sh .claude/agents/writer.md`);
    blocks(`npx esbuild src/x.ts --outfile=.claude/hooks/x.mjs`);
    blocks(`sort -o .claude/hooks/list.txt /tmp/list.txt`);
  });
  it("script fora do projeto recebendo o caminho por argumento: bloqueia se escreve ou não dá pra ler", () => {
    const files: Record<string, string> = {
      "/tmp/fix.py": `import sys\np = sys.argv[1]\ns = open(p).read()\nopen(p, "w").write(s.replace("a", "b"))\n`,
      "/tmp/count.mjs": `import fs from "node:fs";\nfor (const f of process.argv.slice(2)) console.log(fs.readFileSync(f, "utf8").length);\n`,
    };
    const readFile = (p: string) => files[p] ?? null;
    blocks(`python3 /tmp/fix.py .claude/skills/a/SKILL.md`, { readFile });
    blocks(`python3 /tmp/sumiu.py .claude/skills/a/SKILL.md`, { readFile });
    blocks(`python3 "$S/fix.py" .claude/skills/a/SKILL.md`, { readFile });
    passes(`node /tmp/count.mjs .claude/skills/a/SKILL.md`, { readFile });
    passes(`npx tsx scripts/check-x.ts .claude/hooks/x.mjs`, { readFile, projectDirs: ["/home/u/diaria-studio"] });
  });
  it("leituras e usos legítimos medidos nos transcripts seguem livres", () => {
    passes(`curl -sSL https://x/y.mjs -o /tmp/y.mjs`);
    passes(`curl -s https://x | diff - .claude/hooks/y.mjs`);
    passes(`tar -czf /tmp/hooks.tgz -C .claude hooks`);
    passes(`tar -tzf /tmp/h.tgz`);
    passes(`tar -xOf /tmp/h.tar .claude/hooks/x.mjs`);
    passes(`unzip -l /tmp/s.zip`, { cwd: "/r/.claude/skills/a" });
    passes(`git apply --check /tmp/p.patch`);
    passes(`git apply /tmp/p.patch`, { readFile: () => "--- a/scripts/x.ts\n+++ b/scripts/x.ts\n" });
    passes(`git rm --cached .claude/settings.local.json`);
    passes(`git checkout origin/master -- .claude/hooks/pr-create-review.mjs`);
    passes(`git checkout --theirs -- .claude/skills/diaria-publica/SKILL.md`);
    passes(`npx prettier --check .claude/hooks/x.mjs`);
    passes(`npx eslint .claude/hooks/x.mjs`);
    passes(`grep -n "npx tsx scripts/[a-z-]*" -o .claude/skills/diaria-mensal/SKILL.md`);
    passes(`find .claude/hooks -name a -o -name b`);
    passes(`bash scripts/x.sh /tmp/out`);
    passes(`npx tsx scripts/gen.ts --out /tmp/x.json`);
    passes(`npx tsx scripts/gh-pr-review-api.ts comment --pr 1 --path .claude/hooks/x.mjs --line 3 --body-file /tmp/f-12812.md`);
  });
});

describe("review de fleet da PR #12846 (#12812)", () => {
  const PROTO = ["valueOf", "hasOwnProperty", "__proto__", "constructor", "toString", "isPrototypeOf", "toLocaleString"];
  it("P1: comando com nome de Object.prototype não derruba a análise dos seguintes", () => {
    for (const n of PROTO) {
      blocks(`${n}; echo x > .claude/settings.json`);
      blocks(`${n} a b && sed -i 's/a/b/' ${SKILL}`);
      passes(`${n} /tmp/x`);
      passes(`find /tmp -exec ${n} {} +`);
      passes(`ls | xargs ${n}`);
    }
  });
  it("P1: hook em processo nega `valueOf; echo x > .claude/settings.json` (no master era bloqueado)", () => {
    const r = spawnSync("node", [HOOK], {
      input: JSON.stringify({ tool_name: "Bash", cwd: CWD, tool_input: { command: "valueOf; echo x > .claude/settings.json" } }),
      encoding: "utf8",
    });
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
  });
  it("P2a: tar com -C colado não troca extração por criação", () => {
    blocks(`tar -xzf /tmp/a.tgz -C.claude/hooks`);
    blocks(`tar xzf /tmp/a.tgz -C.claude/hooks`);
    blocks(`tar -x -f /tmp/a.tgz -C.claude/skills`);
    blocks(`tar -xzf/tmp/a.tgz -C .claude/hooks`);
    passes(`tar -czf /tmp/a.tgz -C.claude hooks`);
    passes(`tar -tzf /tmp/a.tgz -C.claude/hooks`);
  });
  it("P2b: patch dentro do projeto é lido; patch ilegível bloqueia só quando o comando cita caminho protegido", () => {
    const PATCH = "--- a/.claude/hooks/x.mjs\n+++ b/.claude/hooks/x.mjs\n@@ -1 +1 @@\n-a\n+b\n";
    const files: Record<string, string> = { [`${CWD}/fix.patch`]: PATCH, "/home/u/diaria-studio/p/ok.patch": "--- a/scripts/x.ts\n+++ b/scripts/x.ts\n" };
    const opts = { readFile: (p: string) => files[p] ?? null, projectDirs: ["/home/u/diaria-studio"] };
    blocks(`git apply fix.patch`, opts);
    blocks(`patch -p1 < fix.patch`, opts);
    blocks(`cat fix.patch | git apply`, opts);
    blocks(`git -C ${CWD} am fix.patch`, opts);
    passes(`git apply /home/u/diaria-studio/p/ok.patch`, opts);
    // ilegível + citação no comando
    blocks(`git diff -- .claude/hooks > /tmp/p-12846.patch; git apply /tmp/p-12846.patch`, opts);
    blocks(`git show HEAD~1 -- .claude/settings.json | git apply -R`, opts);
    // ilegível sem citação: limite documentado (portar mudança entre worktrees)
    passes(`git diff master -- scripts | git apply`, opts);
    passes(`gh pr diff 12846 | git apply`, opts);
    passes(`git apply /tmp/ainda-nao-existe-12846.patch`, opts);
  });
  it("P3: shells com -o pipefail, formatadores em modo de checagem, patch --dry-run e git rm -n não escrevem", () => {
    const cwd = "/r/.claude/skills/a";
    passes(`bash -o pipefail -c 'ls'`, { cwd });
    passes(`sh -o errexit /tmp/x.sh`, { cwd });
    passes(`black --check .claude/hooks/x.py`);
    passes(`black --diff .claude/hooks/x.py`);
    passes(`ruff format --check .claude/hooks/x.py`);
    passes(`rustfmt --check .claude/hooks/x.rs`);
    blocks(`black .claude/hooks/x.py`);
    blocks(`ruff format .claude/hooks/x.py`);
    const readFile = () => "--- a/.claude/hooks/x.mjs\n+++ b/.claude/hooks/x.mjs\n";
    passes(`patch --dry-run -p1 < /tmp/p.patch`, { readFile });
    passes(`git rm -n .claude/hooks/x.mjs`);
    passes(`git rm --dry-run -r .claude/skills`);
    passes(`unzip -ql /tmp/s.zip`, { cwd });
    // re-review da PR #12846: dry-run agrupado.
    passes(`git rm -rn .claude/skills`);
    passes(`git rm -nr .claude/skills`);
    blocks(`git rm -rf .claude/skills`);
  });
  it("re-review #12846: unzip -d agrupado", () => {
    blocks(`unzip -od .claude/hooks /tmp/a.zip`);
    blocks(`unzip -qo -d .claude/hooks /tmp/a.zip`);
    blocks(`unzip -od.claude/hooks /tmp/a.zip`);
    passes(`unzip -od /tmp/out /tmp/a.zip`);
  });
  it("re-review #12846: patch ilegível só olha o pipeline do apply e quem grava o arquivo do patch", () => {
    const opts = { readFile: () => null };
    passes(`gh pr diff 12 | git apply && git commit -am 'fix .claude/hooks guard'`, opts);
    passes(`gh pr diff 12 | git apply; cat .claude/settings.json`, opts);
    passes(`git apply /tmp/p-1.patch; ls .claude/skills`, opts);
    // seguem bloqueando
    blocks(`git diff -- .claude/hooks > /tmp/p-12846.patch; git apply /tmp/p-12846.patch`, opts);
    blocks(`git show HEAD~1 -- .claude/settings.json | git apply -R`, opts);
    blocks(`git diff --output=/tmp/p-2.patch -- .claude/hooks; git apply /tmp/p-2.patch`, opts);
    blocks(`cd /tmp && git -C ${CWD} diff -- .claude/skills > p.patch; git apply /tmp/p.patch`, opts);
  });
  it("re-review #12846: readScript do hook só lê arquivo regular (FIFO / /dev/zero não travam)", async () => {
    const { readScript } = await import("../.claude/hooks/block-bash-protected-path-write.mjs");
    assert.equal(readScript("/dev/zero"), null);
    const dir = mkdtempSync(join(tmpdir(), "pp-12812-"));
    const fifo = join(dir, "f");
    if (spawnSync("mkfifo", [fifo]).status === 0) assert.equal(readScript(fifo), null);
    const reg = join(dir, "r.patch");
    writeFileSync(reg, "--- a/x\n");
    assert.equal(readScript(reg), "--- a/x\n");
    rmSync(dir, { recursive: true, force: true });
  });
  it("P3: isInterpreterCodeFinding lê o campo source, não o texto do kind", () => {
    assert.equal(isInterpreterCodeFinding({ kind: "x (código)", path: "p" }), false);
    const f = find(`python3 -c "open('.claude/hooks/x','w').write('a')"`);
    assert.equal(f?.source, "interpreter-code");
    assert.ok(isInterpreterCodeFinding(f));
  });
});

describe("substituição de comando dentro de aspas duplas (#12894)", () => {
  // Fora das aspas `$(...)` já virava comando próprio; dentro delas era texto
  // literal da palavra, e o bash executa a substituição do mesmo jeito.
  it("os cenários da issue bloqueiam", () => {
    blocks(`x="$(sed -i 's/a/b/' ${SKILL})"`);
    blocks(`echo "$(cp /tmp/x ${SKILL})"`);
    blocks('x="`sed -i s/a/b/ ' + SKILL + '`"');
    blocks('echo "`cp /tmp/x ' + SKILL + '`"');
  });
  it("redirect, tee e interpretador dentro da substituição citada também bloqueiam", () => {
    blocks(`echo "$(echo x > .claude/settings.json)"`);
    blocks(`git commit -m "msg $(printf x | tee .claude/hooks/x.mjs)"`);
    blocks(`echo "$(python3 -c "open('.claude/agents/w.md','w').write('a')")"`);
    blocks(`echo "a $(true) b $(rm .claude/skills/x/SKILL.md) c"`);
  });
  it("substituição aninhada e parênteses internos", () => {
    blocks(`echo "$(echo "$(cp /tmp/x ${SKILL})")"`);
    blocks(`echo "$( (cd /tmp) ; cp /tmp/x ${SKILL})"`);
    blocks(`echo "$(echo $((1+2)); cp /tmp/x ${SKILL})"`);
  });
  it("o que vem depois da substituição citada continua analisado", () => {
    blocks(`echo "$(date)" > .claude/settings.json`);
    blocks(`echo "$(date)" | tee .claude/settings.json`);
    blocks(`x="$(date)"; cp /tmp/x ${SKILL}`);
  });
  it("leitura e texto citado dentro da substituição seguem livres", () => {
    passes(`echo "$(cat ${SKILL})"`);
    passes(`x="$(grep -n foo .claude/hooks/x.mjs)"`);
    passes(`gh pr create --title t --body "$(cat /tmp/corpo-12894.md)"`);
    passes(`git commit -m "$(cat <<'EOF'\nfix: sed -i em .claude/skills (item 1) > .claude/settings.json\nEOF\n)"`);
    passes(`echo "custa \\$(cp /tmp/x ${SKILL}) escapado"`);
    passes(`echo '$(cp /tmp/x ${SKILL})'`);
  });
  it("aninhamento muito profundo não estoura a pilha", () => {
    const deep = `${'"$('.repeat(500)}date${')"'.repeat(500)}`;
    assert.doesNotThrow(() => find(`echo ${deep}`));
  });
});

describe("mensagem de bloqueio: contorno para texto citado no código (#12780)", () => {
  // Decisão do editor (11/11/2026): o guard não afrouxa; só a mensagem muda.
  const PLAN = "/r/data/overnight/261110/plan.json";
  const inline = `node -e "const fs=require('fs');const p='${PLAN}';const j=JSON.parse(fs.readFileSync(p));j.nota='corrigir .claude/hooks/x.mjs';fs.writeFileSync(p, JSON.stringify(j))"`;
  it("o cenário da issue continua bloqueado (guard intacto)", () => {
    blocks(inline);
  });
  it("bloqueio de node -e/python -c aponta o contorno do scratchpad e o texto dentro do dado", () => {
    const f = find(inline);
    assert.ok(f);
    assert.ok(isInterpreterCodeFinding(f));
    const msg = protectedPathWriteReason(f);
    assert.match(msg, /#12780/);
    assert.match(msg, /scratchpad/);
    assert.match(msg, /node <scratchpad>\/x\.cjs/);
    assert.match(msg, /texto dentro do dado/);
    const py = find(`python3 -c "open('${PLAN}','w').write('ver .claude/hooks/x')"`);
    assert.ok(py);
    assert.match(protectedPathWriteReason(py), /#12780/);
  });
  it("bloqueio de escritor de shell não leva o contorno (o alvo é de fato protegido)", () => {
    const f = find(`sed -i 's/a/b/' ${SKILL}`);
    assert.ok(f);
    assert.equal(isInterpreterCodeFinding(f), false);
    assert.doesNotMatch(protectedPathWriteReason(f), /#12780/);
  });
  it("o contorno funciona: script no scratchpad que lê o texto de um arquivo de dados passa", () => {
    const SCRATCH = "/tmp/claude-1000/proj/sess/scratchpad";
    const files: Record<string, string> = {
      [`${SCRATCH}/nota-12780.cjs`]: `const fs = require("fs");\nconst [p, d] = process.argv.slice(2);\nconst j = JSON.parse(fs.readFileSync(p));\nj.nota = fs.readFileSync(d, "utf8");\nfs.writeFileSync(p, JSON.stringify(j));\n`,
      [`${SCRATCH}/ruim-12780.cjs`]: `const fs = require("fs");\nconst p = "${PLAN}";\nfs.writeFileSync(p, JSON.stringify({ nota: "corrigir .claude/hooks/x.mjs" }));\n`,
    };
    const readFile = (p: string) => files[p] ?? null;
    const opts = { readFile, projectDirs: ["/home/u/diaria-studio"] };
    passes(`node ${SCRATCH}/nota-12780.cjs ${PLAN} ${SCRATCH}/nota-12780.txt`, opts);
    blocks(`node ${SCRATCH}/ruim-12780.cjs`, opts);
  });
});

describe("script com caminho montado por concatenação (#15541)", () => {
  // develop 261213 (Neo): `rep.cjs` no scratchpad, rodado com `cd
  // .claude/worktrees`, editou `.claude/skills/diaria-develop/SKILL.md` de dois
  // worktrees sem o guard negar.
  const PROJ = "/home/u/diaria-studio";
  const SCRATCH = "/tmp/claude-1000/proj/sess/scratchpad";
  const INCIDENT = [
    "const fs = require('fs');",
    "function rep(file, a, b) { const t = fs.readFileSync(file, 'utf8').replace(a, b); fs.writeFileSync(file, t); }",
    "const W = 'develop-fix-';",
    "rep(W + '15503/.claude/skills/diaria-develop/SKILL.md', 'x', 'y');",
    "rep(W + '15502/.claude/skills/diaria-develop/SKILL.md', 'x', 'y');",
  ].join("\n");
  const SPLIT = "const fs = require('fs');\nconst f = W + '15503/.claude/' + 'skills/diaria-develop/SKILL.md';\nfs.writeFileSync(f, t);\n";
  const SPLIT2 = "const fs = require('fs');\nconst f = base + \".claude\" + \"/hooks/x.mjs\";\nfs.writeFileSync(f, t);\n";
  const PATHLIB = "from pathlib import Path\np = Path(w) / \".claude\" / \"skills\" / \"a\" / \"SKILL.md\"\np.write_text(t)\n";
  const READER = "const fs = require('fs');\nconst W = 'develop-fix-';\nconsole.log(fs.readFileSync(W + '15503/.claude/skills/diaria-develop/SKILL.md', 'utf8').length);\n";
  const SPLIT_READER = "const fs = require('fs');\nconsole.log(fs.readFileSync(w + '/.claude/' + 'skills/a/SKILL.md', 'utf8'));\n";
  const files: Record<string, string> = {
    [`${SCRATCH}/rep.cjs`]: INCIDENT,
    [`${SCRATCH}/split.cjs`]: SPLIT,
    [`${SCRATCH}/split2.cjs`]: SPLIT2,
    [`${SCRATCH}/pathlib.py`]: PATHLIB,
    [`${SCRATCH}/reader.cjs`]: READER,
    [`${SCRATCH}/split-reader.cjs`]: SPLIT_READER,
    ["C:/Users/u/AppData/Local/Temp/claude/sess/scratchpad/rep.cjs"]: INCIDENT,
  };
  const opts = { cwd: PROJ, projectDirs: [PROJ], readFile: (p: string) => files[p] ?? null };

  it("o comando do incidente bloqueia (cd .claude/worktrees + script do scratchpad)", () => {
    blocks(`cd .claude/worktrees && node ${SCRATCH}/rep.cjs`, opts);
    blocks(`cd ${PROJ}/.claude/worktrees && node ${SCRATCH}/rep.cjs`, opts);
  });
  it("cd para o scratchpad e script relativo: o cwd temporário não é raiz de projeto", () => {
    blocks(`cd ${SCRATCH} && node rep.cjs`, opts);
    blocks(`cd ${SCRATCH} && node ./rep.cjs`, opts);
  });
  it("literal partido entre strings e pathlib contam como citação", () => {
    blocks(`node ${SCRATCH}/split.cjs`, opts);
    blocks(`node ${SCRATCH}/split2.cjs`, opts);
    blocks(`python3 ${SCRATCH}/pathlib.py`, opts);
    assert.ok(codeWritesProtectedPath(SPLIT));
    assert.ok(codeWritesProtectedPath(PATHLIB));
  });
  it("caminho do Git Bash (/c/Users/...) é lido na forma do Windows", () => {
    blocks(`cd .claude/worktrees && node /c/Users/u/AppData/Local/Temp/claude/sess/scratchpad/rep.cjs`, opts);
  });
  it("script ilegível rodado de .claude/worktrees (pai dos worktrees) bloqueia", () => {
    blocks(`cd .claude/worktrees && node ${SCRATCH}/sumiu.cjs`, opts);
    blocks(`cd ${PROJ}/.claude && node ${SCRATCH}/sumiu.cjs`, opts);
    blocks(`cd .claude/worktrees && node "$S/rep.cjs"`, opts);
  });
  it("sem falso positivo: leitura, ilegível fora de .claude/, e script do repo", () => {
    passes(`cd .claude/worktrees && node ${SCRATCH}/reader.cjs`, opts);
    passes(`node ${SCRATCH}/split-reader.cjs`, opts);
    passes(`cd ${SCRATCH} && node reader.cjs`, opts);
    // Ilegível no cwd normal de subagente (dentro de UM worktree) segue opaco.
    passes(`node ${SCRATCH}/sumiu.cjs`, { ...opts, cwd: `${PROJ}/.claude/worktrees/agent-x` });
    passes(`cd .claude/worktrees/develop-fix-15503 && node ${SCRATCH}/sumiu.cjs`, opts);
    passes(`node ${SCRATCH}/sumiu.cjs`, opts);
    // Script versionado do repo continua opaco, também de .claude/worktrees.
    passes(`cd .claude/worktrees && npx tsx ../../scripts/x.ts`, opts);
    passes(`npx tsx scripts/x.ts`, { ...opts, cwd: `${PROJ}/.claude/worktrees/agent-x` });
  });
});

describe("script legível com escrita ofuscada, rodado de .claude/ (#15791)", () => {
  // Furo residual da #15541: o script é lido, mas a escrita vem por acesso
  // computado (`fs['writeFile'+'Sync']`) e o alvo por literal partido, sem que
  // `codeWritesProtectedPath` reconheça nada.
  const PROJ = "/home/u/diaria-studio";
  const SCRATCH = "/tmp/claude-1000/proj/sess/scratchpad";
  const OBF = "const fs = require('fs');\nfs['writeFile'+'Sync']('15503/.cl'+'aude/skills/diaria-develop/SKILL.md', 'x');\n";
  const PLAIN_WRITE = "const fs = require('fs');\nfs.writeFileSync('out.txt', 'x');\n";
  const EVAL = "eval(Buffer.from('ZnM=', 'base64').toString());\n";
  const PYGETATTR = "import os\ngetattr(os, 'wri' + 'te')(1, b'x')\n";
  const READER = "const fs = require('fs');\nconsole.log(fs.readFileSync('a.txt', 'utf8').length);\n";
  const files: Record<string, string> = {
    [`${SCRATCH}/cc.cjs`]: OBF,
    [`${SCRATCH}/plain.cjs`]: PLAIN_WRITE,
    [`${SCRATCH}/ev.cjs`]: EVAL,
    [`${SCRATCH}/ga.py`]: PYGETATTR,
    [`${SCRATCH}/reader.cjs`]: READER,
    ["C:/Users/u/AppData/Local/Temp/cc.cjs"]: OBF,
  };
  const home = "/home/u";
  const env = { TEMP: SCRATCH, TMPDIR: SCRATCH, HOME: home };
  files[`${home}/cc.cjs`] = OBF;
  const opts = { cwd: PROJ, projectDirs: [PROJ], readFile: (p: string) => files[p] ?? null, env };

  it("a concatenação do review bloqueia de .claude/worktrees, por caminho literal", () => {
    blocks(`cd .claude/worktrees && node ${SCRATCH}/cc.cjs`, opts);
    blocks(`cd ${PROJ}/.claude && node ${SCRATCH}/cc.cjs`, opts);
    blocks(`cd .claude/worktrees && node /c/Users/u/AppData/Local/Temp/cc.cjs`, opts);
  });
  it("e pelo $TEMP, /tmp e ~", () => {
    blocks(`cd .claude/worktrees && node "$TEMP/cc.cjs"`, opts);
    blocks(`cd .claude/worktrees && node ~/cc.cjs`, opts);
    blocks(`cd .claude/worktrees && node ${SCRATCH}/cc.cjs`, { ...opts, platform: "win32" });
  });
  it("qualquer API de escrita ou ofuscação bloqueia, mesmo sem caminho protegido", () => {
    blocks(`cd .claude/worktrees && node ${SCRATCH}/plain.cjs`, opts);
    blocks(`cd .claude/worktrees && node ${SCRATCH}/ev.cjs`, opts);
    blocks(`cd .claude/worktrees && python3 ${SCRATCH}/ga.py`, opts);
  });
  it("sem falso positivo: script só de leitura, outro cwd e script do repo", () => {
    passes(`cd .claude/worktrees && node ${SCRATCH}/reader.cjs`, opts);
    // Fora de .claude/ o script solto legível sem caminho protegido segue livre (#15546).
    passes(`node ${SCRATCH}/cc.cjs`, opts);
    passes(`node ${SCRATCH}/plain.cjs`, opts);
    passes(`node ${SCRATCH}/cc.cjs`, { ...opts, cwd: `${PROJ}/.claude/worktrees/agent-x` });
    // Script versionado do repo, de .claude/worktrees (regressão da #15546).
    passes(`cd .claude/worktrees && npx tsx ../../scripts/x.ts`, opts);
  });
});

/** `git init` + `git add` (índice v2) em `dir`, sem commit (#15548). */
function gitInitAdd(dir: string, files: string[]) {
  const git = (...a: string[]) => {
    const r = spawnSync("git", ["-c", "init.defaultBranch=master", "-c", "index.version=2", ...a], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q");
  if (files.length) git("add", "--", ...files);
}

describe("clone git no scratchpad continua raiz do projeto (#15546)", () => {
  // Regressão da #15542: com o cwd num clone do scratchpad (fallback de
  // worktree disputado), `npx tsx scripts/stage-0-run.ts` passou a ser lido e
  // bloqueado como script solto. O clone (com `.git`) volta a contar como raiz;
  // script solto no scratchpad segue lido e bloqueado.
  const WRITER = "const fs = require('fs');\nfs.writeFileSync('.claude/skills/a/SKILL.md', 'x');\n";
  const PROJ = "/home/u/diaria-studio";
  const base = mkdtempSync(join(tmpdir(), "guard-15546-"));
  const scratch = join(base, "sess", "scratchpad");
  const clone = join(scratch, "clone");
  const solto = join(scratch, "solto");
  mkdirSync(join(clone, "scripts"), { recursive: true });
  mkdirSync(solto, { recursive: true });
  writeFileSync(join(clone, "scripts", "stage-0-run.ts"), WRITER);
  // #15548: o clone é repositório de verdade, com o script no índice.
  gitInitAdd(clone, ["scripts/stage-0-run.ts"]);
  writeFileSync(join(solto, "stage-0-run.ts"), WRITER);
  writeFileSync(join(scratch, "rep.cjs"), WRITER);
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
  const opts = (cwd: string) => ({ cwd, projectDirs: [PROJ], readFile: read, exists: existsSync });
  after(() => rmSync(base, { recursive: true, force: true }));

  it("script versionado do clone não é lido nem bloqueado", () => {
    passes(`npx tsx scripts/stage-0-run.ts`, opts(clone));
    passes(`cd ${sh(clone)} && npx tsx scripts/stage-0-run.ts`, opts(PROJ));
    // De um subdiretório do clone, a raiz é a do `.git` (ancestral).
    passes(`npx tsx stage-0-run.ts`, opts(join(clone, "scripts")));
  });
  it("script solto no scratchpad segue lido e bloqueado (#15541)", () => {
    blocks(`cd ${sh(scratch)} && node rep.cjs`, opts(PROJ));
    blocks(`node rep.cjs`, opts(scratch));
    blocks(`npx tsx stage-0-run.ts`, opts(solto));
    // Do clone, script fora dele (no scratchpad) continua solto.
    blocks(`node ../rep.cjs`, opts(clone));
  });
  it("sem `exists` (filtro do despachante) o clone não vira raiz", () => {
    blocks(`npx tsx scripts/stage-0-run.ts`, { cwd: clone, projectDirs: [PROJ], readFile: read });
  });
  it("`.git` no próprio scratchpad não transforma script solto em versionado", () => {
    const b2 = mkdtempSync(join(tmpdir(), "guard-15546-"));
    try {
      const s2 = join(b2, "scratchpad");
      mkdirSync(join(s2, ".git"), { recursive: true });
      writeFileSync(join(s2, "rep.cjs"), WRITER);
      blocks(`node rep.cjs`, opts(s2));
    } finally {
      rmSync(b2, { recursive: true, force: true });
    }
  });
  it("processo do hook: clone passa, script solto nega", () => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: PROJ };
    const hook = (cwd: string, command: string) =>
      spawnSync("node", [HOOK], { input: JSON.stringify({ tool_name: "Bash", cwd, tool_input: { command } }), encoding: "utf8", env });
    assert.equal(hook(clone, "npx tsx scripts/stage-0-run.ts").stdout, "");
    const deny = hook(scratch, "node rep.cjs");
    assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, "deny");
  });
});

describe("clone no temporário exige repositório de verdade e script versionado (#15548)", () => {
  // Achados do review 1.5b da rodada 261213c sobre a #15546: (1) `.git` falso
  // num subdiretório do scratchpad tornava o script solto opaco; (2) o teto da
  // busca era o segmento temporário mais INTERNO, e um subdiretório do clone
  // chamado `temp`/`scratchpad` escondia o `.git`; (3) faltava teste com
  // caminho no formato Windows/Git Bash.
  const WRITER = "const fs = require('fs');\nfs.writeFileSync('.claude/skills/a/SKILL.md', 'x');\n";
  const PROJ = "/home/u/diaria-studio";
  const base = mkdtempSync(join(tmpdir(), "guard-15548-"));
  const scratch = join(base, "sess", "scratchpad");
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
  const opts = (cwd: string) => ({ cwd, projectDirs: [PROJ], readFile: read, exists: existsSync });
  const mk = (dir: string, file = "rep.cjs") => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), WRITER);
    return dir;
  };
  after(() => rmSync(base, { recursive: true, force: true }));

  it("`.git` vazio (`mkdir -p x/.git`) não transforma script solto em versionado", () => {
    const x = mk(join(scratch, "x"));
    mkdirSync(join(x, ".git"), { recursive: true });
    blocks(`node rep.cjs`, opts(x));
    blocks(`cd ${sh(x)} && node rep.cjs`, opts(PROJ));
    // `.git` com HEAD mas sem objects/ também não é repositório.
    writeFileSync(join(x, ".git", "HEAD"), "ref: refs/heads/master\n");
    blocks(`node rep.cjs`, opts(x));
  });

  it("`git init` sem `git add`: script fora do índice segue lido e bloqueado", () => {
    const y = mk(join(scratch, "y"));
    gitInitAdd(y, []);
    blocks(`node rep.cjs`, opts(y));
    blocks(`cd ${sh(y)} && node rep.cjs`, opts(PROJ));
    // Índice existe, mas sem este script: segue bloqueado.
    writeFileSync(join(y, "outro.txt"), "x");
    gitInitAdd(y, ["outro.txt"]);
    blocks(`node rep.cjs`, opts(y));
  });

  it("script no índice de um `git init` deliberado passa (limite aceito, documentado)", () => {
    // Exige `git add` do próprio script: etapa deliberada, mesma opacidade de
    // um script não versionado na raiz do repo (prioridade P3 da issue).
    const z = mk(join(scratch, "z"));
    gitInitAdd(z, ["rep.cjs"]);
    passes(`node rep.cjs`, opts(z));
  });

  it("caminho `dir/rep.cjs` no índice não versiona `rep.cjs` da raiz", () => {
    const w = mk(join(scratch, "w"));
    mk(join(w, "dir"));
    gitInitAdd(w, ["dir/rep.cjs"]);
    blocks(`node rep.cjs`, opts(w));
    passes(`node dir/rep.cjs`, opts(w));
  });

  it("arquivo `.git` (gitdir:) só conta apontando para repositório de verdade", () => {
    const g = mk(join(scratch, "g"));
    writeFileSync(join(g, ".git"), "gitdir: /nao/existe\n");
    blocks(`node rep.cjs`, opts(g));
    writeFileSync(join(g, ".git"), "lixo\n");
    blocks(`node rep.cjs`, opts(g));
  });

  it("subdiretório do clone chamado `temp`/`scratchpad` não esconde o `.git` do clone", () => {
    const clone = join(scratch, "clone");
    mk(join(clone, "scripts"), "stage-0-run.ts");
    gitInitAdd(clone, ["scripts/stage-0-run.ts"]);
    for (const sub of ["temp", "Temp", "scratchpad", "tmp"]) {
      const d = join(clone, "test", sub);
      mkdirSync(d, { recursive: true });
      passes(`npx tsx ../../scripts/stage-0-run.ts`, opts(d));
      // Script solto dentro desse subdiretório (fora do índice) segue lido.
      mk(d);
      blocks(`node rep.cjs`, opts(d));
    }
  });

  it("`.git` acima do scratchpad nunca vira raiz (o teto é o scratchpad)", () => {
    const sess = join(base, "sess2");
    const s = mk(join(sess, "scratchpad", "a"));
    gitInitAdd(sess, ["scratchpad/a/rep.cjs"]);
    blocks(`node rep.cjs`, opts(s));
  });

  describe("caminhos no formato Windows/Git Bash (fs simulado)", () => {
    // Árvore simulada só na forma `C:/...` (a que o `node` nativo do hook
    // abre); o cwd chega como `C:/...`, `C:\...` ou `/c/...` (Git Bash).
    const TEMP = "C:/Users/u/AppData/Local/Temp/claude";
    const WIN = `${TEMP}/proj/sess/scratchpad`;
    const HEAD = "ref: refs/heads/master\n";
    const INDEX_V2 = "DIRC\u0000\u0000\u0000\u0002\u0000\u0000\u0000\u0001" + "x".repeat(40) + "\u0000\u0016scripts/stage-0-run.ts\u0000\u0000";
    const files = new Map<string, string>([
      [`${WIN}/clone/.git/HEAD`, HEAD],
      [`${WIN}/clone/.git/index`, INDEX_V2],
      [`${WIN}/clone/scripts/stage-0-run.ts`, WRITER],
      [`${WIN}/clone/rep.cjs`, WRITER],
      [`${WIN}/fake/rep.cjs`, WRITER],
      [`${WIN}/rep.cjs`, WRITER],
      [`${WIN}/v4/.git/HEAD`, HEAD],
      [`${WIN}/v4/.git/index`, INDEX_V2.replace("\u0002", "\u0004")],
      [`${WIN}/v4/scripts/stage-0-run.ts`, WRITER],
      [`${WIN}/big/.git/HEAD`, HEAD],
      [`${WIN}/big/scripts/stage-0-run.ts`, WRITER],
      // `.git` válido ACIMA do scratchpad, dentro do Temp: não conta.
      [`${TEMP}/.git/HEAD`, HEAD],
      [`${TEMP}/.git/index`, "DIRC\u0000\u0000\u0000\u0002proj/sess/scratchpad/rep.cjs\u0000"],
    ]);
    const dirs = new Set([
      `${WIN}/clone/.git`, `${WIN}/clone/.git/objects`, `${WIN}/fake/.git`,
      `${WIN}/v4/.git`, `${WIN}/v4/.git/objects`,
      `${WIN}/big/.git`, `${WIN}/big/.git/objects`,
      `${TEMP}/.git`, `${TEMP}/.git/objects`,
    ]);
    // `big/.git/index` existe mas a leitura recusa (acima do teto de 512 KB do hook).
    const exists = (p: string) => files.has(p) || dirs.has(p) || p === `${WIN}/big/.git/index`;
    const readFile = (p: string) => files.get(p) ?? null;
    const wopts = (cwd: string) => ({ cwd, projectDirs: [PROJ], readFile, exists });
    const bash = (p: string) => p.replace(/^C:/, "/c");
    const backslash = (p: string) => p.replace(/\//g, "\\");

    it("clone com script no índice passa, nas três formas do caminho", () => {
      for (const form of [(p: string) => p, bash, backslash]) {
        passes(`npx tsx scripts/stage-0-run.ts`, wopts(form(`${WIN}/clone`)));
        passes(`npx tsx ../scripts/stage-0-run.ts`, wopts(form(`${WIN}/clone/scripts`)));
        // Subdiretório do clone com nome de temporário (achado 2).
        passes(`npx tsx ../../scripts/stage-0-run.ts`, wopts(form(`${WIN}/clone/test/Temp`)));
        // Script fora do índice do clone segue lido.
        blocks(`node rep.cjs`, wopts(form(`${WIN}/clone`)));
      }
    });
    it("`.git` falso, índice v4 e `.git` acima do scratchpad seguem bloqueando", () => {
      for (const form of [(p: string) => p, bash, backslash]) {
        blocks(`node rep.cjs`, wopts(form(`${WIN}/fake`)));
        blocks(`npx tsx scripts/stage-0-run.ts`, wopts(form(`${WIN}/v4`)));
        blocks(`node rep.cjs`, wopts(form(WIN)));
      }
    });
    it("índice ilegível (acima do teto de leitura do hook) aceita o clone (#15546)", () => {
      passes(`npx tsx scripts/stage-0-run.ts`, wopts(`${WIN}/big`));
      passes(`npx tsx scripts/stage-0-run.ts`, wopts(bash(`${WIN}/big`)));
    });
  });
});

describe("shouldBlockProtectedPathWrite / hook (#12009)", () => {
  it("só olha Bash e usa o cwd do payload", () => {
    assert.equal(shouldBlockProtectedPathWrite({ tool_name: "Edit", tool_input: { command: `echo x > ${SKILL}` } }), null);
    const f = shouldBlockProtectedPathWrite({
      tool_name: "Bash",
      cwd: "/r/.claude/skills/a",
      tool_input: { command: "sed -i 's/x/y/' SKILL.md" },
    });
    assert.ok(f);
    assert.match(protectedPathWriteReason(f), /#12009/);
  });

  const run = (payload: unknown) => spawnSync("node", [HOOK], { input: JSON.stringify(payload), encoding: "utf8" });
  it("processo do hook: nega a escrita, cala na leitura, fail-open em JSON inválido", () => {
    const deny = run({ tool_name: "Bash", cwd: CWD, tool_input: { command: `sed -i 's/a/b/' ${SKILL}` } });
    assert.equal(deny.status, 0);
    const out = JSON.parse(deny.stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /caminho protegido/);
    const read = run({ tool_name: "Bash", cwd: CWD, tool_input: { command: `cat ${SKILL}` } });
    assert.equal(read.status, 0);
    assert.equal(read.stdout, "");
    const bad = spawnSync("node", [HOOK], { input: "not json", encoding: "utf8" });
    assert.equal(bad.status, 0);
    assert.equal(bad.stdout, "");
  });
  for (const command of [
    `git rm -- ${SKILL}`,
    "git -C .claude/skills/diaria-video-montagem rm -- SKILL.md",
    "git rm -r -- '.claude/skills/skill removida'",
    `rm -- ${SKILL}`,
    "rm -rf -- '.claude/skills/skill removida'",
    "rm -- \".claude/skills/d'agua/SKILL.md\"",
  ]) {
    it(`exclusão continua negada e orienta execução pelo editor (#16799): ${command}`, () => {
      const finding = find(command);
      assert.ok(finding);
      const deny = run({ tool_name: "Bash", cwd: CWD, tool_input: { command } });
      assert.equal(deny.status, 0);
      const out = JSON.parse(deny.stdout).hookSpecificOutput;
      assert.equal(out.permissionDecision, "deny");
      assert.match(out.permissionDecisionReason, /Edit\/Write não apagam arquivos nem pastas/);
      assert.match(out.permissionDecisionReason, /A exclusão é do editor/);
      assert.match(out.permissionDecisionReason, /próprio terminal, no mesmo diretório de trabalho/);
      assert.match(out.permissionDecisionReason, /Mesmo com autorização no chat/);
      assert.match(out.permissionDecisionReason, /REFS #N, NÃO CLOSES/);
      assert.doesNotMatch(out.permissionDecisionReason, /Use o Edit\/Write/);
      const suggested = out.permissionDecisionReason.split("comando bloqueado: ")[1].split("\n")[0];
      assert.equal(suggested, command);
    });
  }

  it("escrita sem exclusão mantém a orientação Edit/Write (#16799)", () => {
    const finding = find(`echo x > ${SKILL}`);
    assert.ok(finding);
    assert.match(protectedPathWriteReason(finding), /Use o Edit\/Write/);
    assert.doesNotMatch(protectedPathWriteReason(finding), /A exclusão é do editor/);
  });

  it("armado no .claude/settings.json (PreToolUse/Bash, exec form, via despachante #14045)", () => {
    const settings = JSON.parse(readFileSync(join(ROOT, ".claude", "settings.json"), "utf8"));
    const bash = settings.hooks.PreToolUse.filter((g: { matcher: string }) => g.matcher === "Bash");
    const dispatcherArmed = bash.some((g: { hooks: Array<{ command: string; args?: string[] }> }) =>
      g.hooks.some((h) => h.command === "node" && (h.args ?? []).some((a) => a.endsWith("/.claude/hooks/pretooluse-bash-dispatch.mjs"))),
    );
    assert.ok(dispatcherArmed, "despachante não registrado no settings.json");
    assert.ok(armedBashPreToolUseGuards().includes("block-bash-protected-path-write.mjs"), "hook fora do despachante");
  });
});

describe("script solto em $TEMP, /tmp e ~ é lido também no Windows (#15731)", () => {
  // Incidente de 15/12/2026 (Neo, #15721): 4 arquivos de `.claude/agents/`
  // saíram por `node $TEMP/ed.mjs`, com o caminho protegido literal no script e
  // `writeFileSync`, sem o guard negar. Causa: o hook roda sem shell, então
  // `$TEMP`, `~` e o `/tmp` do Git Bash chegavam ao `readFile` sem resolver
  // (`$`: nunca lido; `/tmp/x` no `node` do Windows é `C:\tmp\x`, que não
  // existe) e o script saía como ilegível, ou seja, liberado.
  const SCRIPT =
    "import { readFileSync, writeFileSync } from 'node:fs';\n" +
    "function ed(f, a, b) { writeFileSync(f, readFileSync(f, 'utf8').replace(a, b)); }\n" +
    "ed('.claude/agents/orchestrator-stage-4-gate.md', 'a', 'b');\n";
  const dir = mkdtempSync(join(tmpdir(), "guard-15731-"));
  const name = "ed15731.mjs";
  writeFileSync(join(dir, name), SCRIPT);
  after(() => rmSync(dir, { recursive: true, force: true }));
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
  const WT = "/home/u/diaria-studio/.claude/worktrees/agent-x";
  const opts = (env: Record<string, string>) => ({ cwd: WT, projectDirs: ["/home/u/diaria-studio"], readFile: read, exists: existsSync, env });
  const envTemp = { TEMP: dir, TMP: dir, HOME: dirname(dir) };

  it("`$TEMP`, `${TEMP}`, aspas e `$TMP` resolvem para o script", () => {
    blocks(`node $TEMP/${name}`, opts(envTemp));
    blocks(`node "$TEMP/${name}"`, opts(envTemp));
    blocks(`node \${TEMP}/${name}`, opts(envTemp));
    blocks(`node $TMP/${name}`, opts(envTemp));
  });
  it("`cd $TEMP && node ed.mjs` lê o script do cwd temporário", () => {
    blocks(`cd $TEMP && node ${name}`, opts(envTemp));
    blocks(`cd "$TEMP" && node ./${name}`, opts(envTemp));
  });
  it("`~/...` resolve pelo HOME", () => {
    blocks(`node ~/${basename(dir)}/${name}`, opts(envTemp));
  });
  it("TEMP no formato do Windows (barra invertida) também resolve", () => {
    blocks(`node $TEMP/${name}`, opts({ TEMP: dir.replace(/\//g, "\\") }));
  });
  it("variável não definida ou fora da lista segue opaca (sem regressão)", () => {
    passes(`node $TEMP/${name}`, opts({}));
    passes(`node $OUTRA/${name}`, opts({ OUTRA: dir }));
  });
  it("script lido que só lê (sem escrita) continua passando", () => {
    writeFileSync(join(dir, "leitor15731.mjs"), "import { readFileSync } from 'node:fs';\nconsole.log(readFileSync('.claude/agents/x.md', 'utf8'));\n");
    passes(`node $TEMP/leitor15731.mjs`, opts(envTemp));
  });
  it("`/tmp/ed.mjs` do Git Bash cai no diretório temporário do ambiente", () => {
    const old = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
    process.env.TEMP = dir;
    process.env.TMP = dir;
    delete process.env.TMPDIR;
    try {
      // Linux: `/tmp/<nome>` não existe lá; o candidato sob `TEMP` o acha.
      blocks(`node /tmp/${name}`, { ...opts({}), platform: "win32" });
      blocks(`cd /tmp && node ${name}`, { ...opts({}), platform: "win32" });
    } finally {
      for (const [k, v] of Object.entries(old)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
  it("a expansão só acrescenta bloqueio: script de `$`/`~`/`/tmp` com argumento protegido nunca libera", () => {
    writeFileSync(join(dir, "ro15731.py"), "import subprocess, sys\nsubprocess.run(['cp', 'x', sys.argv[1]])\n");
    const o = (extra: object = {}) => ({ ...opts({ ...envTemp, HOME: dirname(dir) }), ...extra });
    blocks(`python $TEMP/ro15731.py .claude/agents/x.md`, o());
    blocks(`python $HOME/${basename(dir)}/ro15731.py .claude/agents/x.md`, o());
    blocks(`python ~/${basename(dir)}/ro15731.py .claude/agents/x.md`, o());
    const old = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
    process.env.TEMP = dir;
    process.env.TMP = dir;
    delete process.env.TMPDIR;
    try {
      blocks(`python /tmp/ro15731.py .claude/agents/x.md`, o({ platform: "win32" }));
    } finally {
      for (const [k, v] of Object.entries(old)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
  it("a expansão do CWD (`$`/`~`) só acrescenta bloqueio: script relativo com argumento protegido (#15731)", () => {
    const ro = "import subprocess, sys\nsubprocess.run(['cp', 'x', sys.argv[1]])\n";
    mkdirSync(join(dir, "sub", "scratchpad"), { recursive: true });
    writeFileSync(join(dir, "sub", "scratchpad", "ro.py"), ro);
    const home = mkdtempSync(join(tmpdir(), "home15731-"));
    try {
      mkdirSync(join(home, "AppData", "Local", "Temp"), { recursive: true });
      mkdirSync(join(home, "sub", "scratchpad"), { recursive: true });
      writeFileSync(join(home, "AppData", "Local", "Temp", "ro.py"), ro);
      writeFileSync(join(home, "sub", "scratchpad", "ro.py"), ro);
      const o = { ...opts({ ...envTemp, HOME: home }), platform: "win32" as const };
      blocks(`cd $TEMP/sub/scratchpad && python ro.py .claude/agents/x.md`, o);
      blocks(`cd "$TEMP/sub/scratchpad" && python ./ro.py .claude/agents/x.md`, o);
      blocks(`cd ~/AppData/Local/Temp && python ro.py .claude/agents/x.md`, o);
      blocks(`cd $HOME/AppData/Local/Temp && python ro.py .claude/agents/x.md`, o);
      blocks(`cd ~/sub/scratchpad && python ro.py .claude/agents/x.md`, o);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("fora do Windows o `/tmp` não é remapeado para o temporário do ambiente", () => {
    const old = { TEMP: process.env.TEMP, TMP: process.env.TMP };
    process.env.TEMP = dir;
    process.env.TMP = dir;
    try {
      passes(`node /tmp/${name}`, { ...opts({}), platform: "linux" });
    } finally {
      for (const [k, v] of Object.entries(old)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
  it("processo do hook: `node $TEMP/ed.mjs` nega", () => {
    const env = { ...process.env, TEMP: dir, TMP: dir, CLAUDE_PROJECT_DIR: "/home/u/diaria-studio" };
    const r = spawnSync("node", [HOOK], { input: JSON.stringify({ tool_name: "Bash", cwd: WT, tool_input: { command: `node $TEMP/${name}` } }), encoding: "utf8", env });
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
  });
});
