/**
 * #17150 — sobras P3 dos guards de PowerShell e Monitor (review da #17115).
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cpuMs } from "./_helpers/cpu-ms.ts";
import { withIsolatedGhConfig } from "./_helpers/isolated-gh-config.ts";
// @ts-expect-error hook .mjs sem .d.mts
import { OTHER_SHELL_GRANT_REASON, machineTag } from "../.claude/hooks/block-gh-pr-merge-subagent.mjs";
import { powershellToBash, runHook, toBashPayload } from "../.claude/hooks/pretooluse-other-shell-dispatch.mjs";
import { runGuards } from "../.claude/hooks/pretooluse-bash-dispatch.mjs";

const root = mkdtempSync(join(tmpdir(), "sobras-17150-"));
after(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
}

describe("#17150 item 1: concessão viva não esconde a causa real do bloqueio", () => {
  const HOOK_PATH = fileURLToPath(new URL("../.claude/hooks/block-gh-pr-merge-subagent.mjs", import.meta.url));
  const repo = join(root, "grant");

  before(() => {
    mkdirSync(repo);
    git(repo, "init", "-q");
    const sessions = join(repo, "data", "sessions");
    mkdirSync(sessions, { recursive: true });
    const tag = machineTag();
    const now = new Date().toISOString();
    writeFileSync(
      join(sessions, `develop-${tag}-coord.json`),
      JSON.stringify({
        kind: "develop",
        sessionId: "coord",
        machineTag: tag,
        lastHeartbeat: now,
        merge_grant: { grantedTo: "sess", grantedBy: "coord", grantedAt: now },
      }),
    );
    // o lock é de OUTRA sessão: o Bash também bloquearia
    writeFileSync(join(sessions, ".merge-lock.json"), JSON.stringify({ heldBy: "outra", acquiredAt: now }));
  });

  function reason(tool_name: string): string {
    const payload = {
      tool_name,
      session_id: "sess",
      tool_input: { command: "gh pr merge 5 -R vjpixel/diaria-studio" },
    };
    const input = tool_name === "Bash" ? payload : toBashPayload(payload, { platform: "win32" });
    const r = spawnSync(process.execPath, [HOOK_PATH], {
      cwd: repo,
      input: JSON.stringify(input),
      encoding: "utf8",
      timeout: 30_000,
      env: withIsolatedGhConfig(),
    });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, "deny");
    return out.permissionDecisionReason;
  }

  it("a primeira recusa já traz o motivo do Bash e o da ferramenta", () => {
    const bash = reason("Bash");
    assert.ok(!bash.includes(OTHER_SHELL_GRANT_REASON));
    assert.equal(reason("PowerShell"), `${bash}\n${OTHER_SHELL_GRANT_REASON}`);
  });
});

describe("#17150 item 2: atribuições raras do PowerShell são normalizadas", () => {
  for (const command of [
    "[ValidateNotNull()][string]$x = gh pr merge 5",
    "[ValidateNotNullOrEmpty()] [string] $x = gh pr merge 5",
    "[ValidateSet('a)', \"b]\")][string]$x = gh pr merge 5",
    "[ValidateScript({ $_.Trim() })]$x = gh pr merge 5",
    "[Parameter(Mandatory=$true)]$x = gh pr merge 5",
    "$a, $b = gh pr merge 5",
    "[int]$a, [string]$b = gh pr merge 5",
    "[string]$a,$b.c[0], $d += gh pr merge 5",
    "$a = [string]$b = gh pr merge 5",
    "git status; [int]$a, [string]$b = gh pr merge 5",
  ]) {
    it(JSON.stringify(command), () => assert.match(powershellToBash(command), /(^|; )gh pr merge 5$/));
  }

  it("chave entre aspas com `[`, `]` ou `;` não impede a leitura", () => {
    for (const command of ["$h['a;b'] = gh pr merge 5", "$h['a[0]'] = gh pr merge 5", '$h["a`"]"] = gh pr merge 5']) {
      assert.equal(powershellToBash(command), "gh pr merge 5", command);
    }
  });

  for (const command of [`$h["$(f "it's")"] = gh pr merge 5`, `$h["$($a -replace "'","")"] = gh pr merge 5`]) {
    it(`aspas aninhadas na chave: ${command}`, () => assert.equal(powershellToBash(command), "gh pr merge 5"));
  }

  it("índice repetido não custa tempo quadrático nem backtracking", () => {
    const units = ["; $a[", "( $a[", "{ $a[", "| $a[", '; $a["', "; $a['"];
    const commands = [...units.map((u) => `gh ${u.repeat(16_000)}`), `gh ; $a${'["x"]'.repeat(5_000)} gh`];
    const start = cpuMs();
    for (const command of commands) powershellToBash(command);
    // folga para CI carregada: a forma quadrática passa de 10 s nesta soma
    const spent = cpuMs() - start;
    assert.ok(spent < 5_000, `${spent} ms de CPU`);
  });

  it("atribuição sem `gh` e texto entre aspas ficam como estão", () => {
    for (const command of ["$a, $b = 1, 2", "[int]$a, [string]$b = Get-Item x", "Write-Host 'gh: $a, $b = 1'"]) {
      assert.equal(powershellToBash(command), command);
    }
  });
});

// o que roda dentro do atributo ou do índice não pode sumir junto com o alvo
const INSIDE_PREFIX = (gh: string): string[] => [
  `[ValidateScript({ ${gh} })]$x = gh pr view 5`,
  `[ValidateScript({ ${gh}; $true })]$x = gh pr view 5`,
  `[ValidateScript({ ${gh} })][string]$x = gh pr view 5`,
  `$h[(${gh})] = gh pr view 5`,
  `[ValidateScript((${gh}))]$x = gh pr view 5`,
];

describe("#17150: merge dentro do alvo da atribuição segue negado", () => {
  const HOOK_PATH = fileURLToPath(new URL("../.claude/hooks/block-gh-pr-merge-subagent.mjs", import.meta.url));
  const repo = join(root, "prefixo");

  // o guard só nega com coordenadora registrada: sem este registro o teste
  // dependeria das sessões reais da máquina (o CI não tem nenhuma)
  before(() => {
    mkdirSync(repo);
    git(repo, "init", "-q");
    const sessions = join(repo, "data", "sessions");
    mkdirSync(sessions, { recursive: true });
    const tag = machineTag();
    writeFileSync(
      join(sessions, `develop-${tag}-coord.json`),
      JSON.stringify({ kind: "develop", sessionId: "coord", machineTag: tag, lastHeartbeat: new Date().toISOString() }),
    );
  });

  function guard(command: string): string {
    const payload = { tool_name: "PowerShell", tool_input: { command }, cwd: repo, session_id: "sess" };
    const r = spawnSync(process.execPath, [HOOK_PATH], {
      cwd: repo,
      input: JSON.stringify(toBashPayload(payload, { platform: "win32" })),
      encoding: "utf8",
      timeout: 30_000,
      env: withIsolatedGhConfig(),
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  }

  it("controle: sem merge, o mesmo cenário não é negado", () => {
    assert.equal(guard("$x = gh pr view 5"), "");
  });

  for (const command of INSIDE_PREFIX("gh pr merge 5")) {
    it(JSON.stringify(command), () => {
      assert.equal(JSON.parse(guard(command)).hookSpecificOutput.permissionDecision, "deny");
    });
  }
});

describe("#17150 item 3: deny de PII de ponta a ponta por PowerShell", () => {
  const repo = join(root, "pii");

  before(() => {
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "master");
    git(repo, "commit", "-q", "--allow-empty", "-m", "base");
    git(repo, "checkout", "-q", "-b", "feature");
    mkdirSync(join(repo, "_tmp_dump"));
    writeFileSync(join(repo, "_tmp_dump", "p1.json"), "{}\n");
    git(repo, "add", "_tmp_dump/p1.json");
    git(repo, "commit", "-q", "-m", "dump");
  });

  for (const command of ["[string]$url = gh pr create --fill", ...INSIDE_PREFIX("gh pr create --fill")]) {
    it(`branch com artefato de runtime é negada: ${JSON.stringify(command)}`, async () => {
      const out = await runHook(
        JSON.stringify({ tool_name: "PowerShell", tool_input: { command }, cwd: repo, session_id: "s-17150" }),
        { platform: "win32" },
      );
      const decision = JSON.parse(out).hookSpecificOutput;
      assert.equal(decision.permissionDecision, "deny");
      assert.match(decision.permissionDecisionReason, /#6753/);
      assert.match(decision.permissionDecisionReason, /_tmp_dump\/p1\.json/);
    });
  }
});

describe("#17150 item 4: Worker que respondeu (ou foi encerrada) não gera aviso no stderr", () => {
  const workerDir = join(root, "worker");

  before(() => {
    mkdirSync(workerDir);
    writeFileSync(join(workerDir, "nega.mjs"), `export async function runHook(raw, write) {
      write(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny" } }));
    }`);
    writeFileSync(join(workerDir, "responde.mjs"), "export async function runHook() {}");
    writeFileSync(
      join(workerDir, "lenta.mjs"),
      "export async function runHook() { await new Promise((r) => setTimeout(r, 60_000)); }",
    );
  });

  async function stderrOf(files: string[]): Promise<string> {
    const original = process.stderr.write;
    let seen = "";
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      seen += String(chunk);
      return (original as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
      const guards = files.map((file) => ({ file, mode: "worker" as const, timeoutMs: 4_000 }));
      const run = await runGuards("{}", { guards, hooksDir: workerDir });
      assert.deepEqual(run.notices, []);
      // passa do teto: pega o `exit` e também um temporizador que ficasse armado
      await sleep(4_500);
    } finally {
      process.stderr.write = original;
    }
    return seen;
  }

  it("resposta normal", async () => {
    assert.doesNotMatch(await stderrOf(["responde.mjs"]), /pretooluse-bash-dispatch/);
  });

  it("pendente encerrada pelo deny antecipado", async () => {
    assert.doesNotMatch(await stderrOf(["nega.mjs", "lenta.mjs"]), /pretooluse-bash-dispatch/);
  });
});
