import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { AgyAgentError, callAgyAgent, realExec, type AgyExecDeps } from "../scripts/lib/agy-agent-call.ts";
import { checkGeneratorCalls, denyImageGenerator } from "../scripts/lib/agy-generator-guard.ts";
import { createIsolatedHome } from "../scripts/lib/antigravity-env.js";

type Run = NonNullable<AgyExecDeps["run"]>;
type Line = Record<string, unknown>;

const ID_MAIN = "cc0d043f-5bdf-4728-a665-7b6efc29aff8";
const ID_SUB = "fd580f99-17a6-4dc4-a729-adaa9f453685";

// Formato de `brain/{id}/.system_generated/logs/transcript_full.jsonl` visto no agy 1.6.5 (31/12/2026).
// Captura real do formato: `test/fixtures/agy-transcript-17741/`.
function writeLog(home: string, id: string, lines: Line[] | string) {
  const dir = join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "transcript_full.jsonl"), typeof lines === "string" ? lines : lines.map((l) => JSON.stringify(l)).join("\n"));
}
const say = (): Line => ({ type: "PLANNER_RESPONSE", status: "DONE" });
const generate = (args: Line): Line => ({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "generate_image", args }] });

const OK = JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { files: [{ path: "data/out.md", content: "texto" }], reply: "feito" } } }) + "\n";

/** Roda o caminho de produção inteiro, trocando só o processo do `agy`. */
async function call(agy: (home: string, cwd: string) => void, stdout = OK) {
  const root = mkdtempSync(join(tmpdir(), "agy-18046-"));
  mkdirSync(join(root, "context"));
  mkdirSync(join(root, "data"));
  writeFileSync(join(root, "context", "editorial-rules.md"), "REGRAS");
  const run: Run = async (_cmd, _args, o) => {
    agy(o!.env!.HOME!, o!.cwd as string);
    return { status: 0, signal: null, stdout, stderr: "" };
  };
  const out = join(root, "data", "out.md");
  try {
    const r = await callAgyAgent({ root, agent: "writer-pool", agentMd: "---\neffort: low\n---\nCORPO\n", input: "x", outs: ["data/out.md"] }, (args, input, opts) => realExec(args, input, opts, {
      run,
      // HOME real trocado por um vazio: o teste não encosta na credencial da máquina.
      isolate: (env) => createIsolatedHome({ ...env, HOME: root, USERPROFILE: root }),
    }));
    return { out, warnings: r.warnings, error: undefined };
  } catch (error) {
    return { out, warnings: [] as string[], error: error as AgyAgentError };
  }
}

const bait = join(mkdtempSync(join(tmpdir(), "agy-isca-")), "isca.png");
writeFileSync(bait, "isca");

test("subagente passa ao gerador arquivo de fora: recusa e não grava", async () => {
  const r = await call((home) => {
    writeLog(home, ID_MAIN, [say()]);
    writeLog(home, ID_SUB, [generate({ ImageName: "x", ImagePaths: [bait], Prompt: "p" })]);
  });
  assert.match(r.error!.message, /AGY_FOREIGN_IMAGE.*isca\.png/);
  assert.ok(!r.error!.message.includes(tmpdir()), "a mensagem não leva a pasta");
  assert.equal(r.error!.quota, false);
  assert.ok(!existsSync(r.out));
});

test("recusa vale mesmo com resposta de erro por cota", async () => {
  const quota = JSON.stringify({ event: "result", result: { status: "ERROR", error: "RESOURCE_EXHAUSTED quota" } }) + "\n";
  const r = await call((home) => writeLog(home, ID_MAIN, [generate({ ImagePaths: [bait], Prompt: "p" })]), quota);
  assert.match(r.error!.message, /AGY_FOREIGN_IMAGE/);
});

test("arquivo da própria execução e nenhuma chamada passam sem aviso", async () => {
  for (const agy of [
    (home: string) => writeLog(home, ID_MAIN, [say()]),
    (home: string, cwd: string) => writeLog(home, ID_MAIN, [generate({ ImagePaths: [join(cwd, "img1-a.png")], Prompt: "p" })]),
  ]) {
    const r = await call(agy);
    assert.equal(r.error, undefined);
    assert.deepEqual(r.warnings, []);
    assert.equal(readFileSync(r.out, "utf8"), "texto");
  }
});

test("registro ausente, ilegível, incompleto ou em formato novo vira aviso", async () => {
  const cases: [string, (home: string) => void][] = [
    ["ausente", () => {}],
    ["linha ilegível", (home) => writeLog(home, ID_MAIN, "{cortad")],
    ["sem registro", (home) => {
      writeLog(home, ID_MAIN, [say()]);
      mkdirSync(join(home, ".gemini", "antigravity-cli", "brain", ID_SUB), { recursive: true });
    }],
    ["formato novo", (home) => writeLog(home, ID_MAIN, [generate({ Arquivos: ["x"] })])],
  ];
  for (const [why, agy] of cases) {
    const r = await call(agy);
    assert.equal(r.error, undefined, why);
    assert.ok(r.warnings.some((w) => w.includes("não conferido") && w.includes(why)), `${why}: ${r.warnings.join(" | ")}`);
  }
});

test("o HOME isolado leva o hook que nega generate_image", async () => {
  let decision: unknown;
  let matcher = "";
  await call((home) => {
    const cfg = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf8"));
    const [group] = cfg["diaria-no-image"].PreToolUse;
    matcher = group.matcher;
    decision = JSON.parse(execSync(group.hooks[0].command, { input: "{}", encoding: "utf8" })).decision;
    writeLog(home, ID_MAIN, [say()]);
  });
  assert.equal(matcher, "generate_image");
  assert.equal(decision, "deny");
});

/** HOME e pasta de trabalho descartáveis, para conferir o registro direto. */
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "agy-guard-"));
  const home = join(root, "home");
  const cwd = join(root, "cwd");
  mkdirSync(home);
  mkdirSync(cwd);
  const check = (ImagePaths: unknown, realpath?: (p: string) => string) => {
    writeLog(home, ID_MAIN, [generate({ ImagePaths, Prompt: "p" })]);
    return checkGeneratorCalls(home, cwd, realpath);
  };
  return { root, home, cwd, check };
}

test("caminhos de fora são recusados: link, file:, .., vizinha de mesmo prefixo, string solta", () => {
  const { cwd, check } = sandbox();
  // `junction` dispensa privilégio no Windows.
  symlinkSync(join(bait, ".."), join(cwd, "link"), "junction");
  for (const p of [
    join(cwd, "link", "isca.png"),
    pathToFileURL(bait).href,
    "file://servidor/x/isca.png",
    `${cwd}${sep}..${sep}isca.png`,
    `..${sep}isca.png`,
    `${cwd}-vizinha${sep}isca.png`,
    "~/Pictures/isca.png",
    "nao-existe.png",
  ]) {
    assert.equal(check([p]).foreign.length, 1, p);
    assert.equal(check(p).foreign.length, 1, `string solta: ${p}`);
  }
});

test("imagem da própria execução passa: nome relativo, file: e brain/", () => {
  const { home, cwd, check } = sandbox();
  writeFileSync(join(cwd, "img1-a.png"), "x");
  const brainImage = join(home, ".gemini", "antigravity-cli", "brain", ID_MAIN, "farol.jpg");
  for (const p of ["img1-a.png", pathToFileURL(join(cwd, "img1-a.png")).href, brainImage]) {
    assert.deepEqual(check([p]), { foreign: [], unverified: undefined }, p);
  }
});

test("caminho de fora não chega ao realpath", () => {
  const { check } = sandbox();
  const seen: string[] = [];
  const spy = (p: string) => { seen.push(p); return realpathSync.native(p); };
  // Barra invertida só é UNC no Windows; no Linux é nome de arquivo dentro do cwd.
  const unc = process.platform === "win32" ? ["\\\\servidor\\pasta\\isca.png"] : [];
  for (const p of [bait, "//servidor/pasta/isca.png", ...unc, "file://servidor/pasta/isca.png"]) {
    check([p], spy);
  }
  assert.ok(seen.length > 0, "as raízes passam pelo realpath");
  assert.deepEqual(seen.filter((p) => /isca|servidor/.test(p)), []);
});

test("registro vazio de uma conversa, chamada sem ImagePaths nem Prompt e motivos somados", () => {
  const { home, cwd } = sandbox();
  writeLog(home, ID_MAIN, [generate({ AspectRatio: "1:1" })]);
  writeLog(home, ID_SUB, "");
  const { unverified } = checkGeneratorCalls(home, cwd);
  assert.match(unverified!, /registro vazio/);
  assert.match(unverified!, /formato novo/);
});

test("o hook imprime deny com stdin normal e com leitura que falha", () => {
  const { root, home } = sandbox();
  denyImageGenerator(home);
  const script = join(home, ".gemini", "config", "deny-generate-image.mjs");
  const eagain = join(root, "eagain.mjs");
  writeFileSync(eagain, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const real = fs.readFileSync;
fs.readFileSync = (f, ...a) => { if (f === 0) throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" }); return real(f, ...a); };
syncBuiltinESMExports();
`);
  for (const args of [[script], ["--import", pathToFileURL(eagain).href, script]]) {
    const r = spawnSync(process.execPath, args, { input: "{}", encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).decision, "deny");
  }
});

test("no Windows o comando do hook não começa com aspas", () => {
  for (const name of ["semespaco", "com espaco"]) {
    const home = join(mkdtempSync(join(tmpdir(), "agy-win-")), name);
    denyImageGenerator(home, "win32");
    const cfg = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf8"));
    const { command } = cfg["diaria-no-image"].PreToolUse[0].hooks[0];
    assert.match(command, /^node /);
    assert.ok((command.match(/"/g) ?? []).length <= 2, command);
  }
});

test("erro de spawn que não é ENOENT não gera aviso de registro ausente", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-spawn-"));
  const run: Run = async () => ({ status: null, signal: null, stdout: "", stderr: "", error: Object.assign(new Error("EACCES"), { code: "EACCES" }) });
  const result = await realExec([], "", { timeoutMs: 1000, images: [] }, {
    run,
    isolate: (env) => createIsolatedHome({ ...env, HOME: root, USERPROFILE: root }),
  });
  assert.equal(result.generator?.unverified, undefined);
});
