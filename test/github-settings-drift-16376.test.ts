/**
 * #16376: o alarme lê as configurações do repo e só abre issue quando uma
 * volta atrás; leitura que falha não vira "desligado" nem fecha issue.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXPECTED_SETTINGS,
  evaluateGithubSettings,
  readGithubSettings,
  type GhRead,
} from "../scripts/lib/github-settings-drift.ts";
import { main } from "../scripts/github-settings-drift-alarm.ts";
import { loadAlarmIssuesState, saveAlarmIssuesState } from "../scripts/lib/alarm-issues.ts";

const R = "repos/vjpixel/diaria-studio";

// Estados atuais (enabled, 204, pull_request): respostas reais da API em 25/12/2026 (GET);
// `required_status_checks` e Actions sem aprovar PR: em 28/12/2026, na forma de
// https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch
// Não capturados, montados pela forma documentada:
// - 404 de `vulnerability-alerts`: https://docs.github.com/en/rest/repos/repos#check-if-vulnerability-alerts-are-enabled-for-a-repository
// - status `disabled`: https://docs.github.com/en/rest/repos/repos#get-a-repository
function fakeGh(over: { pushProtection?: string; admin?: boolean; alerts?: "on" | "off" | "erro"; checks?: string[]; approvePr?: boolean } = {}): GhRead {
  const ok = (body: unknown) => ({ status: 0, stdout: JSON.stringify(body), stderr: "" });
  return (args) => {
    const path = args[1];
    if (path === R) {
      return ok({
        permissions: { admin: over.admin ?? true },
        ...(over.admin === false
          ? {}
          : {
              security_and_analysis: {
                secret_scanning: { status: "enabled" },
                secret_scanning_push_protection: { status: over.pushProtection ?? "enabled" },
              },
            }),
      });
    }
    if (path === `${R}/vulnerability-alerts`) {
      const alerts = over.alerts ?? "on";
      if (alerts === "on") return { status: 0, stdout: "", stderr: "" };
      return { status: 1, stdout: "", stderr: alerts === "off" ? "gh: Not Found (HTTP 404)" : "gh: (HTTP 502)" };
    }
    if (path === `${R}/private-vulnerability-reporting`) return ok({ enabled: true });
    if (path === `${R}/rules/branches/master`) {
      const rules: unknown[] = [{ type: "pull_request", parameters: {} }];
      const checks = over.checks ?? ["test"];
      if (checks.length > 0) {
        rules.push({
          type: "required_status_checks",
          parameters: { required_status_checks: checks.map((context) => ({ context, integration_id: 15368 })) },
        });
      }
      return ok(rules);
    }
    if (path === `${R}/actions/permissions/workflow`) {
      return ok({ default_workflow_permissions: "read", can_approve_pull_request_reviews: over.approvePr ?? false });
    }
    throw new Error(`GET inesperado: ${path}`);
  };
}

const noSleep = () => {};
const read = (gh: GhRead) => readGithubSettings(gh, undefined, noSleep);
const evaluate = (gh: GhRead) => evaluateGithubSettings(read(gh).reading);

describe("alarme de configurações do GitHub (#16376)", () => {
  it("estado atual do repo não alarma; nada fica pendente", () => {
    const e = evaluate(fakeGh());
    assert.deepEqual(e.findings, []);
    assert.deepEqual(e.unmeasured, []);
    assert.deepEqual(e.pending, []);
  });

  it("push protection desligada e Dependabot desligado viram achados", () => {
    const e = evaluate(fakeGh({ pushProtection: "disabled", alerts: "off" }));
    assert.deepEqual(
      e.findings.map((f) => f.fingerprint),
      ["github-settings:push-protection", "github-settings:dependabot-alerts"],
    );
  });

  it("sem admin ou com erro da API é 'não medido', nunca 'desligado'", () => {
    const semAdmin = evaluate(fakeGh({ admin: false, alerts: "off" }));
    assert.deepEqual(semAdmin.findings, []);
    assert.ok(semAdmin.unmeasured.includes("github-settings:secret-scanning"));
    assert.ok(semAdmin.unmeasured.includes("github-settings:dependabot-alerts"));
    const erro = read(fakeGh({ alerts: "erro" }));
    assert.equal(erro.reading["dependabot-alerts"], null);
    assert.equal(erro.errors.length, 1);
  });

  it("check `test` fora do ruleset e Actions aprovando PR viram achados", () => {
    const e = evaluate(fakeGh({ checks: [], approvePr: true }));
    assert.deepEqual(
      e.findings.map((f) => f.fingerprint),
      ["github-settings:required-check-test", "github-settings:actions-approve-pr-off"],
    );
    const outro = evaluate(fakeGh({ checks: ["markdown-guards"] }));
    assert.deepEqual(outro.findings.map((f) => f.fingerprint), ["github-settings:required-check-test"]);
  });

  it("item decidido e já aplicado, mas ainda não cobrado, pede para ligar a cobrança", () => {
    const expected = structuredClone(EXPECTED_SETTINGS);
    expected["required-check-test"].enforced = false;
    const e = evaluateGithubSettings(read(fakeGh()).reading, expected);
    assert.deepEqual(e.findings.map((f) => f.fingerprint), ["github-settings:exigir-required-check-test"]);
    const pendente = evaluateGithubSettings(read(fakeGh({ checks: [] })).reading, expected);
    assert.deepEqual(pendente.pending, ["required-check-test"]);
  });

  it("falha passageira é repetida; persistente e 404 continuam como antes", () => {
    const flaky = (stderr: string, failures: number) => {
      const base = fakeGh();
      let calls = 0;
      const gh: GhRead = (args) =>
        args[1].endsWith("/vulnerability-alerts") && ++calls <= failures
          ? { status: 1, stdout: "", stderr }
          : base(args);
      return { result: read(gh), calls: () => calls };
    };
    const passageira = flaky("gh: (HTTP 502)", 2);
    assert.deepEqual(passageira.result.errors, []);
    assert.equal(passageira.result.reading["dependabot-alerts"], true);
    const persistente = flaky("gh: (HTTP 502)", Infinity);
    assert.equal(persistente.calls(), 3);
    assert.equal(persistente.result.errors.length, 1);
    assert.equal(flaky("gh: Not Found (HTTP 404)", Infinity).calls(), 1);
  });

  it("leitura que falha não avança o fechamento de issue aberta", () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-settings-16376-"));
    try {
      const statePath = join(dir, "alarm-issues.json");
      const key = "github-settings:github-settings:dependabot-alerts";
      const entry = { issueNumber: 1, url: "u", missingStreak: 1, closedAt: null, family: "estado" as const };
      saveAlarmIssuesState({ [key]: entry }, statePath);
      assert.deepEqual(Object.keys(loadAlarmIssuesState(statePath)), [key]);
      const calls: string[][] = [];
      const code = main([], {
        ghRead: fakeGh({ alerts: "erro" }),
        statePath,
        sleep: noSleep,
        alarmRun: (args) => {
          calls.push(args);
          return { status: 0, stdout: "", stderr: "" };
        },
      });
      assert.equal(code, 1);
      assert.deepEqual(calls, []);
      assert.deepEqual(loadAlarmIssuesState(statePath)[key], entry);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
