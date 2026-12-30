/**
 * test/codex-login-alarm-17286.test.ts (#17286)
 *
 * Em 27/12/2026 o login do Codex CLI no 300 caiu e ninguém foi avisado: o
 * alarme existente lia só as contas do Hermes, e o monitor GEO só gravou um
 * AVISO no log. Trava:
 *   1. só recusa de login conta; rede, timeout, cota e CLI ausente são
 *      `unverified` e nunca desarmam;
 *   2. um aviso por queda (inclusive na 2ª, com a issue reaberta) e desarme
 *      quando uma chamada volta a responder;
 *   3. rodada do GEO 100% `auth` num provedor avisa.
 *
 * Nunca chama `codex`, `gh` nem e-mail reais.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyAuthSignal,
  classifyLoginProbe,
  codexLoginTarget,
  probeCodexLogin,
  readAuthDropState,
} from "../scripts/lib/codex-login-alarm.ts";
import type { NotifyEditorFinding, NotifyEditorResult } from "../scripts/lib/editor-notify.ts";
import { runLoginCheck } from "../scripts/codex-credential-alarm.ts";
import { raiseProviderAuthAlarms, setAuthAlarmForTest } from "../scripts/geo-citation-monitor.ts";
import type { GeoCitationRecord } from "../scripts/lib/geo-citation-monitor.ts";

/** Texto do `codex exec` no 300 em 27/12/2026 (#17286). */
const REFRESH_USED = "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.";

const run = (status: number | null, stderr = "", stdout = "", error?: { code?: string; message: string }) => ({
  status,
  stderr,
  stdout,
  error,
});
/** Forma dos eventos de `codex exec --json`: https://learn.chatgpt.com/docs/non-interactive-mode */
const OK_STDOUT = '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}\n{"type":"turn.completed"}\n';

describe("#17286 — veredito da sonda", () => {
  it("recusa de login", () => {
    for (const msg of [REFRESH_USED, "workspace routing discovery unauthorized (401)", "Not logged in. Run codex login"]) {
      assert.equal(classifyLoginProbe(run(1, msg)).status, "refused", msg);
    }
    const viaEvent = run(1, "", JSON.stringify({ type: "turn.failed", error: { message: REFRESH_USED } }));
    assert.equal(classifyLoginProbe(viaEvent).status, "refused");
  });

  it("rede, timeout, cota, CLI ausente e saída vazia não são recusa", () => {
    for (const r of [
      run(1, "stream disconnected before completion: error sending request for url"),
      run(1, "Failed to refresh token: error sending request: dns error"),
      run(1, "You've hit your usage limit. Try again later."),
      run(1, "model not supported"),
      run(null, "", "", { code: "ETIMEDOUT", message: "timeout" }),
      run(null, "", "", { code: "ENOENT", message: "codex" }),
      run(0, "", ""),
    ]) {
      assert.equal(classifyLoginProbe(r).status, "unverified", JSON.stringify(r));
    }
  });

  it("resposta do agente é ok, mesmo com ruído no stderr", () => {
    assert.equal(classifyLoginProbe(run(0, "warn: 401 em plugin", OK_STDOUT)).status, "ok");
  });

  it("o detalhe (vai para issue pública) não leva token nem e-mail", () => {
    const p = classifyLoginProbe(run(1, "401 unauthorized eyJhbGciOiJSUzI1NiIsImtpZCI6IjE5MzQ0ZTY1 fulano@example.com"));
    assert.doesNotMatch(p.detail, /eyJ|example\.com/);
  });

  it("runner que lança vira unverified", async () => {
    const p = await probeCodexLogin(async () => {
      throw new Error("boom");
    });
    assert.equal(p.status, "unverified");
  });
});

/** Corpo do erro gravado na #17973 (`subreason` já saiu redigido). */
const MODEL_NOT_FOUND = JSON.stringify({
  type: "error",
  status: 400,
  error: {
    type: "invalid_request_error",
    message: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
    code: "model_not_found",
    subreason: "<redigido>",
  },
});
const MODEL_STDOUT = [
  JSON.stringify({ type: "error", message: MODEL_NOT_FOUND }),
  JSON.stringify({ type: "turn.failed", error: { message: MODEL_NOT_FOUND } }),
].join("\n");

describe("#17986 — model_not_found não é login recusado", () => {
  it("sem ruído no stderr é unverified e mantém o motivo no detalhe", () => {
    const p = classifyLoginProbe(run(1, "", MODEL_STDOUT));
    assert.equal(p.status, "unverified");
    assert.match(p.detail, /model_not_found/);
  });

  it("ruído de autenticação no stderr não vira recusa", () => {
    for (const noise of [REFRESH_USED, "ERROR rmcp: 401 Unauthorized", "plugin: not logged in, run codex login"]) {
      assert.equal(classifyLoginProbe(run(1, noise, MODEL_STDOUT)).status, "unverified", noise);
    }
  });

  it("recusa real num evento, junto do model_not_found, continua refused", () => {
    for (const msg of [REFRESH_USED, "unexpected status 401 Unauthorized"]) {
      const stdout = `${MODEL_STDOUT}\n${JSON.stringify({ type: "turn.failed", error: { message: msg } })}`;
      assert.equal(classifyLoginProbe(run(1, "", stdout)).status, "refused", msg);
    }
  });
});

let dir: string;
let sent: NotifyEditorFinding[];
let ghCalls: string[][];
let emailOk: boolean;

const notify = async (f: NotifyEditorFinding): Promise<NotifyEditorResult> => {
  sent.push(f);
  return {
    severity: f.severity,
    emailPolicy: "urgent_only",
    issue: { issueNumber: 99, url: "https://example.test/99", action: sent.length === 1 ? "created" : "reopened" },
    emailSent: f.forceEmail === true && emailOk,
    ...(f.forceEmail && !emailOk ? { emailError: "sem credencial" } : {}),
  };
};
const ghRun = (args: string[]) => {
  ghCalls.push(args);
  return { status: 0, stdout: "", stderr: "" } as never;
};
const deps = () => ({ cwd: dir, notify, ghRun });
const emails = () => sent.filter((f) => f.forceEmail).length;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codex-login-17286-"));
  sent = [];
  ghCalls = [];
  emailOk = true;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setAuthAlarmForTest(undefined);
});

describe("#17286 — um aviso por queda", () => {
  const target = () => codexLoginTarget(dir, "300", "x");

  it("avisa 1 vez, não desarma sem verificação, fecha quando volta e avisa de novo na queda seguinte", async () => {
    assert.equal((await applyAuthSignal("refused", target(), deps())).action, "notified");
    assert.equal(sent[0].severity, "urgente");
    assert.match(sent[0].body, /codex login --device-auth/);

    assert.equal((await applyAuthSignal("refused", target(), deps())).action, "already-notified");
    await applyAuthSignal("unverified", target(), deps());
    assert.equal(readAuthDropState(target().statePath).down, true);
    assert.equal((await applyAuthSignal("refused", target(), deps())).action, "already-notified");
    assert.equal(emails(), 1);
    assert.equal(ghCalls.length, 0);

    assert.equal((await applyAuthSignal("ok", target(), deps())).action, "recovered");
    assert.deepEqual(ghCalls[0].slice(0, 3), ["issue", "close", "99"]);
    assert.equal((await applyAuthSignal("ok", target(), deps())).action, "ok");

    assert.equal((await applyAuthSignal("refused", target(), deps())).action, "notified");
    assert.equal(emails(), 2);
  });

  it("e-mail que falhou é tentado de novo", async () => {
    emailOk = false;
    assert.equal((await applyAuthSignal("refused", target(), deps())).action, "notify-failed");
    emailOk = true;
    assert.equal((await applyAuthSignal("refused", target(), deps())).action, "notified");
  });
});

describe("#17286 — task diária", () => {
  const check = (status: "ok" | "refused" | "unverified", dryRun = false) =>
    runLoginCheck(dryRun, { ...deps(), repoRoot: dir, host: "300", out: () => {}, probe: async () => ({ status, detail: "" }) });

  it("recusa avisa e sai 0; --dry-run não avisa", async () => {
    assert.equal(await check("refused", true), 0);
    assert.equal(sent.length, 0);
    assert.equal(await check("refused"), 0);
    assert.equal(emails(), 1);
  });

  it("3 sondas seguidas sem veredito saem 1", async () => {
    assert.equal(await check("unverified"), 0);
    assert.equal(await check("unverified"), 0);
    assert.equal(await check("unverified"), 1);
    assert.equal(await check("ok"), 0);
    assert.equal(await check("unverified"), 0);
  });
});

describe("#17286 — rodada do monitor GEO", () => {
  const rec = (provider: GeoCitationRecord["provider"], extra: Partial<GeoCitationRecord> = {}): GeoCitationRecord =>
    ({ date: "2026-12-27", provider, question: "q", cited: false, ...extra }) as GeoCitationRecord;
  const auth = { error: "codex: exit 1: unauthorized (401)", errorKind: "auth" as const };

  beforeEach(() => setAuthAlarmForTest({ ...deps(), repoRoot: dir, host: "300" }));

  it("100% auth avisa já na 1ª rodada, uma vez entre painéis; codex usa o mesmo alarme do CLI", async () => {
    await raiseProviderAuthAlarms([rec("codex", auth), rec("codex", auth), rec("openai")]);
    await raiseProviderAuthAlarms([rec("codex", auth)]);
    assert.equal(emails(), 1);
    assert.equal(sent[0].check, "codex-login");
  });

  it("HTTP 401 de provedor com chave também conta", async () => {
    await raiseProviderAuthAlarms([rec("openai", { error: "HTTP 401", errorKind: "http", httpStatus: 401 })]);
    assert.equal(sent[0].fingerprint, "geo-provider-auth:openai");
  });

  it("erro parcial, rede e cota não avisam nem desarmam", async () => {
    await raiseProviderAuthAlarms([rec("codex", auth)]);
    const net = { error: "timeout", errorKind: "network" as const };
    await raiseProviderAuthAlarms([rec("codex", net), rec("codex", auth)]);
    await raiseProviderAuthAlarms([rec("openai", { error: "HTTP 429", errorKind: "quota", httpStatus: 429 })]);
    assert.equal(sent.length, 1);
    assert.equal(ghCalls.length, 0);
    await raiseProviderAuthAlarms([rec("codex"), rec("codex", net)]);
    assert.equal(ghCalls[0][1], "close");
  });
});
