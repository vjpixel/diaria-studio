/**
 * #16701 — o preflight do `gh pr create` passou do teto no Zen sob carga
 * (ETIMEDOUT) e a PR saía sem a conferência. Agora o estouro nega, com o
 * comando para conferir à mão; o comprovante dessa conferência libera a nova
 * tentativa (o comprovante em si: `pr-preflight-receipt-16701.test.ts`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  PREFLIGHT_TIMEOUT_MS,
  handlePayload,
  runPreflight,
  type HandlePayloadDeps,
} from "../.claude/hooks/block-pr-create-preflight.mjs";
import { GUARDS } from "../.claude/hooks/pretooluse-bash-dispatch.mjs";
import { GH_PROCESS_DEADLINE_MS } from "../scripts/check-pr-create-preflight.ts";

const timedOut = { infra: true as const, timedOut: true, output: "spawnSync node ETIMEDOUT" };
const payload = (command: string) => ({ tool_name: "Bash", cwd: "/wt", session_id: "s-16701", tool_input: { command } });
const deps = (over: Partial<HandlePayloadDeps> = {}): HandlePayloadDeps => ({
  env: {},
  hookDir: "/wt/hooks",
  resolveRepoRoot: () => "/wt",
  isForeignRepo: () => false,
  isStudio: () => true,
  resolveLogRoot: () => "/wt",
  readFile: () => "corpo",
  runPreflightFn: () => timedOut,
  logFn: () => {},
  exists: () => true,
  branchOf: () => "minha-branch",
  headOf: () => "abc",
  readReceiptFn: () => null,
  ...over,
});
type Out = { systemMessage?: string; hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string } };

describe("#16701: estouro do teto do preflight", () => {
  it("ETIMEDOUT e status null viram timedOut; outra falha de spawn não", () => {
    const run = (r: object) => runPreflight("/wt", { body: "b", bodyReason: null }, () => r, () => true);
    const err = (code: string) => Object.assign(new Error(code), { code });
    assert.equal((run({ error: err("ETIMEDOUT"), status: null }) as { timedOut?: boolean }).timedOut, true);
    assert.equal((run({ status: null }) as { timedOut?: boolean }).timedOut, true);
    assert.equal((run({ error: err("ENOENT"), status: null }) as { timedOut?: boolean }).timedOut, false);
  });

  it("nega, com o comando de conferir à mão (corpo, base, sessão, --receipt)", () => {
    const out = handlePayload(payload("gh pr create -B develop --body-file b.md"), deps()) as Out;
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    const reason = out.hookSpecificOutput.permissionDecisionReason!;
    assert.match(reason, /DIARIA_PREFLIGHT_SESSION_ID=s-16701 npx tsx scripts\/check-pr-create-preflight\.ts --base origin\/develop --body-file "[^"]*b\.md" --receipt/);
  });

  it("com comprovante do mesmo commit, base e corpo, deixa passar mostrando os avisos", () => {
    let seen: unknown;
    const out = handlePayload(
      payload("gh pr create --body-file b.md"),
      deps({
        readReceiptFn: (i) => {
          seen = i;
          return { at: 0, warn: ["aviso guardado"] };
        },
      }),
    ) as Out;
    assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
    assert.match(out.systemMessage!, /aviso guardado/);
    assert.deepEqual(seen, { root: "/wt", head: "abc", base: "origin/master", body: "corpo" });
  });

  it("--head de outra branch só avisa", () => {
    const out = handlePayload(payload("gh pr create -H outra --body x"), deps()) as Out;
    assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
    assert.match(out.systemMessage!, /NÃO rodou/);
  });

  it("tetos encadeados: gh < CLI < despachante, e o guard roda se o filtro estourar", () => {
    const guard = GUARDS.find((g: { file: string }) => g.file === "block-pr-create-preflight.mjs")!;
    assert.ok(PREFLIGHT_TIMEOUT_MS >= 75_000);
    assert.ok(GH_PROCESS_DEADLINE_MS < PREFLIGHT_TIMEOUT_MS);
    assert.ok(PREFLIGHT_TIMEOUT_MS + 10_000 <= guard.timeoutMs);
    assert.equal(guard.onFilterError, "run");
  });
});
