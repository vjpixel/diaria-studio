/**
 * #17784: a edição agendada recusa o backend `agy` (nunca etapas no Claude com
 * scripts filhos no `agy`), e a entrada de CLI do runner carrega o `.env` sem
 * repassar chaves aos processos de modelo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_BACKEND_NOT_SUPPORTED, main as scheduledMain } from "../scripts/edicao-agendada/run-scheduled-edicao.ts";
import { cliEntry, main as runnerMain, type MainDeps } from "../scripts/run-edition-stages.ts";

const AAMMDD = "261231";
const BACKEND = "DIARIA_EDITION_BACKEND";
const FAKE_KEY = "FAKE_PUBLISH_17784_API_KEY";

type Exec = typeof import("node:child_process").execFileSync;
interface Call { args: string[]; env: NodeJS.ProcessEnv }

/** `execFn` que anota o ambiente de cada filho e conclui o stage pedido. */
function world() {
  const done = new Set<number>();
  const calls: Call[] = [];
  const exec = ((_bin: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    calls.push({ args, env: opts.env });
    if (args[0] === "auth") return JSON.stringify({ loggedIn: true, authMethod: "claude.ai" });
    const m = args[args.length - 1].match(/diaria-(\d)-/);
    if (m) done.add(Number(m[1]));
    return "";
  }) as unknown as Exec;
  const assertFn = (_dir: string, step: number) =>
    done.has(step) ? { ok: true as const } : { ok: false as const, reason: "sentinel_missing" as const };
  return { calls, exec, assertFn };
}

function withRoot(files: Record<string, string>, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "edicao-backend-17784-"));
  const before = { ...process.env };
  try {
    delete process.env[BACKEND];
    mkdirSync(join(root, "data"), { recursive: true });
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
    run(root);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
    rmSync(root, { recursive: true, force: true });
  }
}

function scheduled(root: string, w: ReturnType<typeof world>): number {
  return scheduledMain(
    root,
    w.exec,
    AAMMDD,
    () => "/fake/bin/claude",
    w.assertFn,
    () => ({ status: "trusted", configPath: "fake", message: "" }),
    () => ({ status: "subscription", fields: {}, message: "" }),
    () => null,
  );
}

const scheduleLog = (root: string) => readFileSync(join(root, "data", "overnight-schedule.log"), "utf8");
const AGY_CONFIG = { "platform.config.json": JSON.stringify({ edition_backend: "agy" }) };

describe("edição agendada e o seletor de backend (#17784)", () => {
  for (const [origin, files, envValue] of [
    ["config", AGY_CONFIG, undefined],
    ["ambiente", {}, "agy"],
  ] as const) {
    it(`agy pedido por ${origin}: recusa com FAIL e não dispara stage`, () => {
      withRoot(files, (root) => {
        if (envValue) process.env[BACKEND] = envValue;
        const w = world();
        assert.equal(scheduled(root, w), EXIT_BACKEND_NOT_SUPPORTED);
        assert.equal(w.calls.length, 0);
        assert.match(scheduleLog(root), /FAIL\s+edition=261231 reason=backend-agy/);
      });
    });
  }

  it("ambiente claude vence a config agy: etapas e filhos no mesmo backend", () => {
    withRoot(AGY_CONFIG, (root) => {
      process.env[BACKEND] = "claude";
      const w = world();
      assert.equal(scheduled(root, w), 0);
      assert.ok(w.calls.length > 0);
      for (const call of w.calls) assert.equal(call.env[BACKEND], "claude");
    });
  });

  it("valor inválido não pede agy: avisa e segue no claude, sem repassar o valor", () => {
    withRoot({}, (root) => {
      process.env[BACKEND] = "gemini";
      const w = world();
      assert.equal(scheduled(root, w), 0);
      for (const call of w.calls) assert.equal(call.env[BACKEND], "claude");
      assert.match(scheduleLog(root), /WARN\s+edition=261231 reason=backend-invalido/);
    });
  });
});

describe("config ilegível na agendada (#17784)", () => {
  it("não pede agy: avisa e segue no claude", () => {
    withRoot({ "platform.config.json": "{" }, (root) => {
      const w = world();
      assert.equal(scheduled(root, w), 0);
      assert.match(scheduleLog(root), /WARN\s+edition=261231 reason=backend-invalido/);
    });
  });
});

describe(".env na entrada de CLI do runner (#17784)", () => {
  const deps = (root: string, w: ReturnType<typeof world>): Partial<MainDeps> => ({
    execFn: w.exec,
    resolveClaudeBinFn: () => "/fake/bin/claude",
    assertSentinelFn: w.assertFn,
    imageCheckFn: () => ({ status: "ok" }),
    carouselNoticeFn: () => null,
    stdout: () => {},
    stderr: () => {},
    repoRootAbs: root,
  });
  const argv = ["--edition", AAMMDD, "--through", "1"];

  it("cliEntry carrega a chave, e ela não chega ao auth status nem à etapa", () => {
    withRoot({ ".env": `${FAKE_KEY}=valor-ficticio\n` }, (root) => {
      const w = world();
      assert.equal(cliEntry(argv, deps(root, w)), 0);
      assert.equal(process.env[FAKE_KEY], "valor-ficticio");
      assert.equal(w.calls.length, 2, "auth status + Stage 1");
      for (const call of w.calls) assert.equal(call.env[FAKE_KEY], undefined);
    });
  });

  it("main sozinho não carrega o .env", () => {
    withRoot({ ".env": `${FAKE_KEY}=valor-ficticio\n` }, (root) => {
      assert.equal(runnerMain(argv, deps(root, world())), 0);
      assert.equal(process.env[FAKE_KEY], undefined);
    });
  });
});
