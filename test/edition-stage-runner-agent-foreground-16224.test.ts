// #16224: o spawn de stage força subagente em primeiro plano e o prompt não
// deixa a sessão sem ação quando o Agent volta assíncrono mesmo assim.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HEADLESS_SYNC_ENV,
  NO_BACKGROUND_DIRECTIVE,
  runEditionStages,
} from "../scripts/lib/edition-stage-runner.ts";

describe("#16224 spawn de stage: subagente em primeiro plano", () => {
  function spawn(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; prompt: string } {
    let seen: { env: NodeJS.ProcessEnv; prompt: string } | null = null;
    runEditionStages({
      aammdd: "261223",
      editionDir: "/repo/data/editions/2612/261223",
      repoRootAbs: "/repo",
      resolveClaudeBin: () => "/bin/claude",
      env,
      nowMs: () => 0,
      realpathFn: (p) => p,
      syncedPlugins: [],
      plan: [{ stage: 2, skill: "diaria-2-escrita" }],
      execFn: ((_c: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
        seen = { env: opts.env, prompt: args.at(-1) as string };
        return "{}";
      }) as never,
      assertSentinelFn: () =>
        (seen ? { ok: true } : { ok: false, reason: "sentinel_missing", missingOutputs: [] }) as never,
    });
    assert.ok(seen, "o stage não spawnou");
    return seen;
  }

  it("env do filho desliga o background e sobe os timeouts, vencendo valor herdado", () => {
    const parent = { PATH: "/usr/bin", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0" };
    const { env } = spawn(parent);
    assert.equal(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
    assert.equal(env.BASH_DEFAULT_TIMEOUT_MS, HEADLESS_SYNC_ENV.BASH_DEFAULT_TIMEOUT_MS);
    assert.equal(env.BASH_MAX_TIMEOUT_MS, HEADLESS_SYNC_ENV.BASH_MAX_TIMEOUT_MS);
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(parent.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "0", "não muta o env do chamador");
  });

  it("não acrescenta var de auth (#5608)", () => {
    const { env } = spawn({});
    // NODE_OPTIONS é o preload do `.env` para os scripts (#16362) e
    // DIARIA_AGENT_COST_CAPTURE o arquivo do hook de custo (#17246) e
    // DIARIA_DOTENV_FAILURE_FILE o registro de falha do `.env` (#17769); nenhum é auth.
    assert.deepEqual(
      Object.keys(env).sort(),
      [...Object.keys(HEADLESS_SYNC_ENV), "DIARIA_AGENT_COST_CAPTURE", "DIARIA_DOTENV_FAILURE_FILE", "NODE_OPTIONS"].sort(),
    );
  });

  it("prompt montado descreve o caminho assíncrono e não garante sincronia", () => {
    const { prompt } = spawn({});
    assert.ok(prompt.includes(NO_BACKGROUND_DIRECTIVE));
    assert.match(prompt, /Async agent launched successfully/);
    assert.match(prompt, /não o re-despache/);
    assert.match(prompt, /encerre o turno/);
    assert.doesNotMatch(prompt, /Chamadas Agent são SÍNCRONAS/);
  });
});
