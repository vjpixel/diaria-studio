/** #18053: o `agy` do agrupamento por assunto leva o mesmo bloqueio do `generate_image`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupTopicsWithAgy, runTopicAgy, type TopicAgyDeps } from "../scripts/lib/topic-agy.ts";
import { createIsolatedHome } from "../scripts/lib/antigravity-env.js";

// Formato de `brain/{id}/.system_generated/logs/transcript_full.jsonl` visto no agy 1.6.5 (31/12/2026).
// Captura real do formato: `test/fixtures/agy-transcript-17741/`.
const ID = "cc0d043f-5bdf-4728-a665-7b6efc29aff8";
const OK = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: '{"groups":[[0,1]]}' } }) + "\n";
const bait = join(mkdtempSync(join(tmpdir(), "agy-isca-")), "isca.png");
writeFileSync(bait, "isca");

/** Roda o caminho de produção, trocando só o processo do `agy` e o HOME real. */
function call(agy: (home: string) => void, extra: { status?: number; error?: Error & { code?: string } } = {}) {
  const root = mkdtempSync(join(tmpdir(), "agy-18053-"));
  const deps: TopicAgyDeps = {
    run: async (_cmd, _args, o) => {
      agy(o!.env!.HOME!);
      return { status: extra.status ?? 0, signal: null, stdout: OK, stderr: "", error: extra.error };
    },
    isolate: (env) => createIsolatedHome({ ...env, HOME: root, USERPROFILE: root }),
  };
  return groupTopicsWithAgy(["a", "b"], (args, input) => runTopicAgy(args, input, deps));
}

/** Mesmo layout da captura citada no topo (agy 1.6.5). */
function writeLog(home: string, args: Record<string, unknown> | null) {
  const dir = join(home, ".gemini", "antigravity-cli", "brain", ID, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "transcript_full.jsonl"), JSON.stringify(args ? { tool_calls: [{ name: "generate_image", args }] } : { type: "PLANNER_RESPONSE" }));
}

test("o HOME isolado leva o hook que nega generate_image", async (t) => {
  const warn = t.mock.method(console, "error", () => {});
  let matcher = "";
  let seenHome = "";
  const groups = await call((home) => {
    seenHome = home;
    const cfg = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf8"));
    matcher = cfg["diaria-no-image"].PreToolUse[0].matcher;
    writeLog(home, null);
  });
  assert.equal(matcher, "generate_image");
  assert.deepEqual(groups, [[0, 1]]);
  assert.equal(warn.mock.callCount(), 0);
  assert.ok(!existsSync(seenHome), "HOME apagado");
});

test("arquivo de fora no gerador: resultado recusado, inclusive com o agy saindo em erro ou em timeout", async () => {
  const timeout = Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
  for (const extra of [{}, { status: 1 }, { error: timeout }]) {
    await assert.rejects(call((home) => writeLog(home, { ImagePaths: [bait], Prompt: "p" }), extra), /AGY_FOREIGN_IMAGE.*isca\.png/);
  }
});

test("registro ausente avisa quando o agy terminou, e fica calado quando nem rodou", async (t) => {
  const warn = t.mock.method(console, "error", () => {});
  await call(() => {});
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /registro ausente/);
  for (const code of ["ENOENT", "ETIMEDOUT"]) {
    await assert.rejects(call(() => {}, { error: Object.assign(new Error(code), { code }) }), new RegExp(code));
  }
  assert.equal(warn.mock.callCount(), 1);
});
