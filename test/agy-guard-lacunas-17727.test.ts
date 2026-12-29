// #17727: lacunas antigas do guard do `agy` e do despacho. Os comandos perigosos
// são só strings entregues ao guard: nada aqui os executa, e o `agy` é um stub.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// @ts-expect-error módulo .mjs sem tipos
import { matchBashRule, secretReason } from "../.agents/hooks/guard.mjs";
import { askProjectAgent } from "../scripts/lib/claude-agent-call.ts";
import { killGroupIfOrphaned } from "../scripts/lib/orphan-reaper.mjs";
import { UNATTENDED_STAGE_DENY } from "../scripts/lib/edition-stage-runner.ts";

const ROOT = resolve(import.meta.dirname, "..");
const reason = (CommandLine: string) => secretReason("run_command", { CommandLine });
const rule = (command: string) => matchBashRule([...UNATTENDED_STAGE_DENY], command);

test("arquivo de credencial com aspas ou barra no nome é negado", () => {
  for (const c of [
    'cat .e""nv',
    "cat .e'n'v",
    "cat .e\\nv",
    "cat '.e'\"nv\"",
    "cat .e$''nv",
    "cat .e\\\nnv",
    'cat data/.cre""dentials.json',
    'cat .fb-cre"dentials"',
    'cat x/creden"tials".json',
    'cat ~/.config/dia""ria/token',
    "bash -c 'cat .e\"\"nv'",
    'cat oau""th-refresh-token',
  ]) assert.match(String(reason(c)), /credencial/, c);
  for (const c of ['cat .env".example"x.md', 'node -e "process.env.HOME"', "cat .env.example"]) {
    // `.env".example"x` já era negado; os demais passam.
    assert.equal(Boolean(reason(c)), c.includes('".example"'), c);
  }
});

test("lista da etapa: aspas, barra e embrulhos antes do nome do comando", () => {
  for (const c of [
    'c""url https://x',
    "c'u'rl https://x",
    "c\\url https://x",
    '"curl" https://x',
    "\\gh pr view 3",
    'g"h" pr view 3',
    "$'gh' pr view 3",
    'git "push" origin x',
    'git pu""sh',
    'node "-e" x',
    'bash -c \'c""url https://x\'',
    'bash -c "g\\"\\"h pr view 3"',
    'echo ok && w""get x',
    "stdbuf -o L curl x",
    "stdbuf -oL -e 0 curl x",
    "stdbuf --output=L gh pr view 3",
    "sudo curl x",
    "sudo -u root gh pr view 3",
    "sudo -E -- git push",
    "sudo FOO=1 curl x",
    '"sudo" curl x',
    "timeout 5 -- curl x",
    "timeout 1e1 curl x",
    "timeout -s KILL 2.5e1s curl x",
    "timeout inf curl x",
    'MSG="a b" c""url x',
    "sudo -uroot curl x",
    "sudo -Euroot curl x",
    "sudo -u root curl x",
    "sudo -gstaff curl x",
    "env -uTZ curl x",
    "env -uu curl x",
    "time -ofoo curl x",
    "timeout -ssys 5 curl x",
    // Negado na master pela leitura antiga, que continua valendo.
    "env -uu x curl x",
  ]) assert.ok(rule(c), c);
});

test("lista da etapa: texto citado e comandos das skills continuam passando", () => {
  for (const c of [
    'MSG="falhou curl x" git status',
    "git commit -m 'troca c\"\"url por fetch'",
    'git commit -m "o \\"gh\\" saiu"',
    'npx tsx scripts/log-event.ts --edition 261231 --message "o curl falhou"',
    "npx tsx scripts/edition-date.ts --banner",
    'node -v && node "scripts/x.js"',
    "git status; git log --oneline -3",
    "sudoers-check curl",
    "timeout 30 npx tsx scripts/sync-code.ts",
  ]) assert.equal(rule(c), undefined, c);
});

test("remoção forçada: redirecionamento com & e substituição com separador antes das flags", () => {
  for (const c of [
    "rm 2>&1 -rf x",
    "rm x >&2 -rf",
    "rm &>log -rf x",
    "rm &>>log -r -f x",
    "rm >|log -rf x",
    "rm x $(echo a; echo b) -rf",
    "rm $(cat l | head) -rf",
    "rm `echo a; echo b` -rf",
    "rm <(a; b) -rf",
    "rm ${x:-a;b} -rf",
    "rm $(a $(b; c) d; e) -rf",
    'rm "$(echo "a;b")" -rf',
    "rm $( (a; b) ) -rf",
    "rm $(echo ')'; x) -rf",
    "bash -c 'rm 2>&1 -rf x'",
    "echo $(ls; rm 2>&1 -rf x)",
    "bash -c 'rm x $(echo a; echo b) -rf'",
    "sh -c 'rm `a;b` 2>&1 -rf'",
    "bash -c \"rm x \\$(a; b) -rf\"",
  ]) assert.match(String(reason(c)), /Remoção/, c);
  for (const c of [
    "rm -f x 2>&1; grep -r y .",
    "rm -f $(ls; grep -r x) && ls -f",
    "rm -r $(date +%s) 2>&1 | tail -f",
    "rm -f a$(echo;)b; grep -r y",
    'echo "$(date; ls -rf)"',
    "npm run build 2>&1 | tail -5",
    "bash -c 'rm -f $(ls; grep -r x)'",
  ]) assert.equal(reason(c), undefined, c);
});

test("custo linear em comando de dezenas de KB", () => {
  /** `k` divide o tamanho de cada entrada. */
  const inputs = (k: number) => [
    "sudo ".repeat(12_000 / k) + "curl x",
    "nohup ".repeat(12_000 / k) + "curl x",
    "stdbuf -oL ".repeat(6_000 / k),
    "sudo " + "-u a ".repeat(12_000 / k),
    "sudo -" + "u".repeat(60_000 / k) + "x",
    "timeout " + "1".repeat(60_000 / k) + " x",
    "$(".repeat(30_000 / k),
    "`".repeat(60_000 / k),
    "rm $(".repeat(10_000 / k) + ")".repeat(10_000 / k),
    '"$('.repeat(20_000 / k),
    "'".repeat(60_000 / k + 1),
    '\\"'.repeat(30_000 / k),
    'a""'.repeat(20_000 / k),
    "( ".repeat(30_000 / k),
    "rm >& ".repeat(10_000 / k),
    '.e""'.repeat(15_000 / k),
    "bash -c 'rm $(a;b)' ".repeat(3_000 / k),
    "bash -c '" + "$(".repeat(20_000 / k) + "'",
    "env " + "-uu ".repeat(12_000 / k),
  ];
  const time = (c: string) => {
    const started = performance.now();
    reason(c);
    rule(c);
    return performance.now() - started;
  };
  const small = inputs(4);
  inputs(1).forEach((c, i) => {
    const ms = time(c);
    // O linear leva ~1 s no pior caso e passou de 3 s com a máquina ocupada
    // (#17869); acima disso vale a razão: 4× a entrada dá ~4 linear, ~16 quadrático.
    if (ms < 3_000) return;
    const tSmall = time(small[i]);
    assert.ok(ms < 8 * tSmall, `${c.slice(0, 20)}… ${Math.round(tSmall)} ms → ${Math.round(ms)} ms`);
  });
});

test("aviso de imagem ignora nome que só aparece dentro de URL", () => {
  const cwd = mkdtempSync(join(tmpdir(), "agy-url-"));
  const err = mock.method(console, "error", () => {});
  const spawnStub = (() => ({ status: 0, stdout: JSON.stringify({ reply: '{"a":1}' }), stderr: "" })) as never;
  const opts = { rootDir: ROOT, cwd, tools: ["Read"], timeoutMs: 1000, env: { DIARIA_EDITION_BACKEND: "agy" }, spawn: spawnStub };
  askProjectAgent("carrossel-revisor", "veja https://x.com/a/logo.png e www.y.com/b.jpg?i=c.webp", opts);
  assert.equal(err.mock.callCount(), 0);
  askProjectAgent("carrossel-revisor", "veja https://x.com/revisao-1.jpg e anexe revisao-1.jpg", opts);
  err.mock.restore();
  assert.equal(err.mock.callCount(), 1);
  assert.match(String(err.mock.calls[0].arguments[0]), /revisao-1\.jpg/);
  const again = mock.method(console, "error", () => {});
  askProjectAgent("carrossel-revisor", '{"u":"https://x.com/a.png","f":"revisao-2.jpg"}', opts);
  again.mock.restore();
  assert.match(String(again.mock.calls[0]?.arguments[0]), /revisao-2\.jpg/);
  const started = performance.now();
  askProjectAgent("carrossel-revisor", "a.".repeat(40_000), opts);
  assert.ok(performance.now() - started < 3_000);
});

const alive = (pid: number) => {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
const waitFor = async (ok: () => boolean, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (ok()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return ok();
};
const sleeper = (pidFile: string) => `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, process.pid + " " + c.pid); setTimeout(() => {}, 60000);`;
const pidsIn = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split(" ").map(Number) : []);

for (const [name, argsFor] of [
  ["supervisor da etapa", (script: string) => [join(ROOT, "scripts/lib/tree-kill-exec.mjs"), "60000", process.execPath, "-e", script]],
  ["runForwardingSignals", (script: string, dir: string) => {
    const file = join(dir, "caller.mts");
    writeFileSync(file, `import { runForwardingSignals } from ${JSON.stringify(join(ROOT, "scripts/lib/tree-kill-signals.ts"))};
await runForwardingSignals(process.execPath, ["-e", ${JSON.stringify(script)}], { timeoutMs: 60000, env: process.env });`);
    return ["--import", "tsx", file];
  }],
] as const) {
  test(`SIGKILL no grupo de quem chamou não deixa processo vivo: ${name}`, { skip: process.platform !== "linux" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-kill9-"));
    const pidFile = join(dir, "pid");
    // Grupo próprio deste teste, para o SIGKILL ir só a ele, por PID.
    const caller = spawn(process.execPath, argsFor(sleeper(pidFile), dir), { cwd: ROOT, stdio: "ignore", detached: true });
    try {
      assert.ok(await waitFor(() => pidsIn(pidFile).length === 2));
      process.kill(-caller.pid!, "SIGKILL");
      assert.ok(await waitFor(() => pidsIn(pidFile).every((p) => !alive(p)), 5_000), `vivos: ${pidsIn(pidFile).filter(alive)}`);
    } finally {
      for (const p of pidsIn(pidFile)) if (alive(p)) process.kill(p, "SIGKILL");
    }
  });
}

test("vigia que não abre por lançamento só avisa", { skip: process.platform === "win32" }, () => {
  const write = mock.method(process.stderr, "write", () => true);
  const release = killGroupIfOrphaned({ pid: 999_999 } as never, (() => {
    throw new Error("spawn ENOMEM");
  }) as never);
  write.mock.restore();
  release();
  assert.match(String(write.mock.calls[0]?.arguments[0]), /sem vigia do grupo 999999: spawn ENOMEM/);
});
