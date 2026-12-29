/**
 * #16803 — guard de PreToolUse/Bash que nega rembg/birefnet fora do
 * `scripts/run-heavy.ts`. Nega pela posição de comando; citar o nome passa.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findHeavyModelRun, runHook, shouldBlockHeavyModel } from "../.claude/hooks/block-heavy-model-outside-run-heavy.mjs";
import { GUARDS } from "../.claude/hooks/pretooluse-bash-dispatch.mjs";

const DENY = [
  "rembg i entrada.png saida.png",
  "rembg p -m birefnet-portrait in/ out/",
  "/tmp/venv-teste/bin/rembg i a.png b.png",
  "cd /tmp && timeout 600 .venv-rembg/bin/rembg i a b",
  "FOO=1 nohup nice -n 5 rembg i a b &",
  "python3 -m rembg i a b",
  `python3 -c "from rembg import remove, new_session; new_session('birefnet-portrait')"`,
  `python -c 'import os, rembg'`,
  `python3 -c "import onnxruntime as ort"`,
  `"$PY" -c "import rembg"`,
  ".venv-rembg/bin/python /tmp/teste_recorte.py",
  "python3 /tmp/recorte.py --model birefnet-portrait",
  "python3 - <<'EOF'\nfrom rembg import remove\nremove(b'')\nEOF",
  "cat <<'EOF' | python3\nimport rembg\nEOF",
  "bash -c 'rembg i a b'",
  "bash <<'EOF'\nrembg i a b\nEOF",
  "echo ok; rembg i a b",
  "uvx --from 'rembg[cli]' rembg i a b",
  "uv run --with rembg python x.py",
  "DIARIA_HEAVY_JOB=1 .venv-rembg/bin/python scripts/setup-rembg.py --input a.png --output b.png",
  "python3 -uc 'import rembg'",
  `python3 -Ic "import onnxruntime"`,
  `python3 -c "if True: import rembg"`,
  `python3 -c "try: from rembg import remove\nexcept Exception: pass"`,
  `python3 -c "__import__('rembg')"`,
  "python3 -um rembg i a b",
  "$PY -m rembg i a b",
  "uv run --with=rembg python x.py",
  "uv run --with onnxruntime python x.py",
  "uv run -m rembg i a b",
  "uvx rembg i a b",
  "uv run --no-project rembg i a b",
  "setsid rembg i a b",
  "ionice -c 3 rembg i a b",
];

const ALLOW = [
  "grep -rn 'rembg\\|birefnet' scripts/",
  "rg birefnet-portrait .claude",
  "cat scripts/setup-rembg.py",
  "ls .venv-rembg/bin/rembg",
  "which rembg",
  "command -v rembg",
  "rembg --version",
  'echo "rembg i a b"',
  `git commit -m "fix: rembg/birefnet sob teto"`,
  `git commit -m "$(cat <<'EOF'\nrembg i agora passa pelo run-heavy\npython -m rembg\nEOF\n)"`,
  "git commit -F - <<'EOF'\nrembg i a b\nEOF",
  "cat <<'EOF' > /tmp/body-16803.md\npython3 -c 'import rembg'\nrembg i a b\nEOF",
  "gh issue comment 1 --body 'rodar python3 -m rembg'",
  "pip install rembg==2.0.67",
  ".venv-rembg/bin/python -m pip install rembg",
  ".venv-rembg/bin/python scripts/setup-rembg.py --check",
  ".venv-rembg/bin/python scripts/setup-rembg.py --input a.png --output b.png",
  '"$(uv python find 3.11.9)" scripts/setup-rembg.py',
  "npx tsx scripts/run-heavy.ts -- rembg i a b",
  "npx tsx scripts/run-heavy.ts --max 8G -- .venv-rembg/bin/python /tmp/teste.py",
  `npx tsx scripts/run-heavy.ts -- python3 -c "import rembg"`,
  `python3 -c "print('rembg')"`,
  "python3 gen.py <<'EOF'\nimport rembg\nEOF",
  "npm run test:file -- test/rembg-setup.test.ts",
  "pytest -k birefnet",
  "uv run pytest -k rembg",
  "uv run --with pytest pytest -k birefnet",
  "python3 -m pytest -k birefnet",
  "python3 -m json.tool birefnet.json",
  "python3 scripts/check.py birefnet.md",
  "python3 scripts/check.py --note birefnet",
  ".venv-rembg/bin/python x.py --help",
  `python3 -c "print('a: import rembg')"`,
  `python3 - <<'EOF'\ndoc = """\nimport rembg\n"""\nprint(doc)\nEOF`,
  "python3 - <<'EOF'\n# from rembg import remove\nprint('x; import rembg')\nEOF",
];

describe("guard de modelo pesado fora do run-heavy (#16803)", () => {
  for (const command of DENY) {
    it(`nega: ${command.replaceAll("\n", "\\n")}`, () => assert.equal(findHeavyModelRun(command), true));
  }
  for (const command of ALLOW) {
    it(`permite: ${command.replaceAll("\n", "\\n")}`, () => assert.equal(findHeavyModelRun(command), false));
  }

  const payload = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

  it("só no Linux, onde há teto; só na ferramenta Bash", () => {
    assert.equal(shouldBlockHeavyModel(payload("rembg i a b"), "linux"), true);
    assert.equal(shouldBlockHeavyModel(payload("rembg i a b"), "win32"), false);
    assert.equal(shouldBlockHeavyModel({ tool_name: "Read", tool_input: { command: "rembg i" } }, "linux"), false);
  });

  it("saída de deny cita o run-heavy", () => {
    let out = "";
    runHook(JSON.stringify(payload("rembg i a b")), (s) => (out += s), "linux");
    const parsed = JSON.parse(out).hookSpecificOutput;
    assert.equal(parsed.permissionDecision, "deny");
    assert.match(parsed.permissionDecisionReason, /run-heavy\.ts/);
  });

  it("exceção do hook não bloqueia, mas avisa", () => {
    let out = "";
    runHook("não é json", (s) => (out += s), "linux");
    const parsed = JSON.parse(out);
    assert.equal(parsed.hookSpecificOutput, undefined);
    assert.match(parsed.systemMessage, /block-heavy-model-outside-run-heavy.*fail-open/);
  });

  it("`rembg i a b` pelo despachante de Bash sai negado", () => {
    const guard = GUARDS.find((g) => g.file === "block-heavy-model-outside-run-heavy.mjs");
    assert.ok(guard && guard.mode === "worker");
    // O guard só nega no Linux: o preload vale também para a Worker do despachante.
    const preload = "data:text/javascript,Object.defineProperty(process,'platform',{value:'linux'})";
    const url = new URL("../.claude/hooks/pretooluse-bash-dispatch.mjs", import.meta.url).href;
    const code = `const { dispatch } = await import(${JSON.stringify(url)});
      process.stdout.write(await dispatch(${JSON.stringify(JSON.stringify(payload("rembg i a b")))}, { guards: [${JSON.stringify(guard)}] }));`;
    // Arquivo, não `-e`: a Worker herda os flags do pai e recusaria `--input-type`.
    const dir = mkdtempSync(join(tmpdir(), "heavy-guard-16803-"));
    let r;
    try {
      writeFileSync(join(dir, "run.mjs"), code);
      r = spawnSync(process.execPath, ["--import", preload, join(dir, "run.mjs")], { encoding: "utf8" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision, "deny", r.stdout);
  });
});
