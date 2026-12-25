/**
 * test/claude-delegate-openrouter-key-16927.test.ts (#16927)
 *
 * O wrapper lia só a 1ª entrada sk-or-* do credential_pool, que no `300` era
 * uma chave desativada: os elos :free falhavam com 401 e a cadeia caía na
 * assinatura. Roda o script inteiro com `claude` e `curl` falsos e chaves de
 * fixture (nada do ~/.hermes real, sem rede).
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRAPPER = join(ROOT, "hermes/scripts/claude-delegate.sh");
const DEAD = "sk-or-fixture-dead-16927";
const LIVE = "sk-or-fixture-live-16927";
const FREE = ["thinkingmachines/inkling-small:free", "poolside/laguna-s-2.1:free"];

const base = mkdtempSync(join(tmpdir(), "delegate-key-16927-"));
after(() => rmSync(base, { recursive: true, force: true }));

function script(path: string, lines: string[]) {
  writeFileSync(path, ["#!/usr/bin/env bash", ...lines, ""].join("\n"));
  chmodSync(path, 0o755);
}

function run(opts: {
  pool?: string[];
  envFile?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}) {
  const dir = mkdtempSync(join(base, "run-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  script(join(bin, "claude"), [
    'if [ "$1" = "--version" ]; then echo "1.0.0 (fake)"; exit 0; fi',
    'cat >/dev/null',
    'echo "token=${ANTHROPIC_AUTH_TOKEN:-none} args=$*" >> "$TMPDIR/claude-calls.log"',
    'case "$*" in',
    '  *:free*) if [ "${FAKE_FREE_401:-0}" = 1 ]; then echo "Failed to authenticate. API Error: 401 User not found."; exit 1; fi',
    '    if [ "${FAKE_FREE_PROSE:-0}" = 1 ]; then echo "o log dizia: Failed to authenticate. API Error: 401"; exit 1; fi ;;',
    '  *) if [ "${FAKE_SUB_FAIL:-0}" = 1 ]; then echo "erro qualquer" >&2; exit 1; fi ;;',
    "esac",
    'echo "resposta"',
  ]);
  // Fake do GET /api/v1/key: 200 só para a chave viva; grava o argv.
  script(join(bin, "curl"), [
    'echo "$*" >> "$TMPDIR/curl-argv.log"',
    "header=$(cat)",
    'if [ -n "${FAKE_KEY_STATUS:-}" ]; then printf "%s" "$FAKE_KEY_STATUS"; exit 0; fi',
    `case "$header" in *${LIVE}*) printf 200 ;; *) printf 401 ;; esac`,
  ]);
  const auth = join(dir, "auth.json");
  writeFileSync(
    auth,
    JSON.stringify({ credential_pool: { openrouter: (opts.pool ?? []).map((access_token) => ({ access_token })) } }),
  );
  if (opts.envFile !== undefined) writeFileSync(join(dir, ".env"), opts.envFile);
  const r = spawnSync("bash", [WRAPPER, "--cwd", dir, "--timeout", "20", ...(opts.args ?? [])], {
    input: "tarefa",
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: dir,
      TMPDIR: dir,
      CLAUDE_BINARY_PREFLIGHT_CMD: "claude",
      CLAUDE_DELEGATE_HERMES_AUTH_JSON: auth,
      ...opts.env,
    },
  });
  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  return {
    status: r.status,
    stderr: r.stderr,
    calls: read("claude-calls.log"),
    curlArgv: read("curl-argv.log"),
    order: [...r.stderr.matchAll(/tentando model=(\S+)/g)].map((m) => m[1]),
  };
}

describe("claude-delegate.sh — chave OpenRouter (#16927)", { skip: process.platform === "win32" }, () => {
  for (const [nome, first] of [["morta", DEAD], ["vazia", ""]] as const) {
    it(`1ª entrada do pool ${nome} e outra válida: usa a válida`, () => {
      const r = run({ pool: [first, LIVE] });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.calls, new RegExp(`token=${LIVE} `));
      assert.deepEqual(r.order, [FREE[0]]);
    });
  }

  it("OPENROUTER_API_KEY do .env vizinho vale com o pool só com a chave morta", () => {
    const r = run({ pool: [DEAD], envFile: `# c\nexport OPENROUTER_API_KEY="${LIVE}" # nova\n` });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.calls, new RegExp(`token=${LIVE} `));
  });

  it("a chave não vai no argv do curl nem no stderr", () => {
    const r = run({ pool: [DEAD, LIVE] });
    assert.match(r.curlArgv, /api\/v1\/key/);
    assert.doesNotMatch(r.curlArgv + r.stderr, /sk-or-/);
  });

  it("todas 401: avisa, não tenta :free, a assinatura responde (exit 0)", () => {
    const r = run({ pool: [DEAD] });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /CONFIG INVÁLIDA \(#16927\)/);
    assert.deepEqual(r.order, ["sonnet"]);
  });

  it("todas 401 e a assinatura falha: exit 4, não 1", () => {
    const r = run({ pool: [DEAD], env: { FAKE_SUB_FAIL: "1" } });
    assert.equal(r.status, 4, r.stderr);
  });

  it("todas 401 com --model :free: exit 4 sem invocar claude", () => {
    const r = run({ pool: [DEAD], args: ["--model", FREE[0]] });
    assert.equal(r.status, 4, r.stderr);
    assert.equal(r.calls, "");
  });

  it("conferência indeterminada (rede/5xx) não descarta a chave", () => {
    const r = run({ pool: [LIVE], env: { FAKE_KEY_STATUS: "000" } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.order, [FREE[0]]);
  });

  it("401 na tentativa: pula o outro :free e, se a cadeia cai, exit 4", () => {
    const r = run({ pool: [LIVE], env: { FAKE_FREE_401: "1", FAKE_SUB_FAIL: "1" } });
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stderr, /CHAVE OPENROUTER RECUSADA \(401\)/);
    assert.deepEqual(r.order, [FREE[0], "sonnet"]);
  });

  it("texto do modelo citando o 401 no meio da linha não vira config inválida", () => {
    const r = run({ pool: [LIVE], env: { FAKE_FREE_PROSE: "1", FAKE_SUB_FAIL: "1" } });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(r.order, [...FREE, "sonnet"]);
  });
});
