import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAgentError, callAgyAgent, realExec, type AgyExecDeps } from "../scripts/lib/agy-agent-call.ts";
import { createIsolatedHome } from "../scripts/lib/antigravity-env.js";

type Run = NonNullable<AgyExecDeps["run"]>;
type Line = Record<string, unknown>;

const ID_MAIN = "cc0d043f-5bdf-4728-a665-7b6efc29aff8";
const ID_SUB = "fd580f99-17a6-4dc4-a729-adaa9f453685";

// Formato de `brain/{id}/.system_generated/logs/transcript_full.jsonl` visto no agy 1.6.5 (31/12/2026).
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
  const r = await call((home) => writeLog(home, ID_MAIN, [generate({ ImagePaths: ["isca.png"], Prompt: "p" })]), quota);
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
