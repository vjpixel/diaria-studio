/**
 * #17795: o fechamento do review do e-mail de teste é um comando
 * (`record-kit-review.ts --agent-return`), não prosa do §5f.
 *
 * `test/fixtures/lint-test-email-261228.json`: laudo gerado pelo runner sobre o
 * e-mail de teste da 261228 (lint de links: o resultado gravado na edição);
 * sha256 e tamanho zerados, o teste põe os do corpo sintético.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decideKitReview, isDowngradeConfirmed } from "../scripts/lib/close-kit-review.ts";
import { runTestEmailLints } from "../scripts/run-test-email-lints.ts";

const ROOT = resolve(import.meta.dirname, "..");
const REPORT = JSON.parse(readFileSync(join(ROOT, "test/fixtures/lint-test-email-261228.json"), "utf8"));
const BODY = "<p>corpo</p>";
const DEAD = "email:link_dead: https://93.184.216.34/a → 404";
const GABARITO = { edition: "261228", error_type: "version_inconsistency", destaque: 2, is_feature: true };

function edition(opts: { report?: object; agent?: object | string; errors?: object[]; wrong?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "close-17795-"));
  const dir = join(root, "261228");
  const internal = join(dir, "_internal");
  mkdirSync(internal, { recursive: true });
  const emailFile = join(internal, ".email-body.tmp");
  writeFileSync(emailFile, BODY);
  writeFileSync(join(internal, "newsletter-final.html"), BODY);
  writeFileSync(
    join(internal, "lint-test-email-261228.json"),
    JSON.stringify({ ...REPORT, email_sha256: createHash("sha256").update(BODY).digest("hex"), ...opts.report }),
  );
  writeFileSync(
    join(internal, "intentional-error.json"),
    JSON.stringify(opts.wrong ? { wrong_value: opts.wrong } : { no_error: true }),
  );
  const agentReturnFile = join(internal, "review-test-email-return.json");
  const agent = opts.agent ?? { status: "checked", issues: REPORT.issues };
  writeFileSync(agentReturnFile, typeof agent === "string" ? agent : JSON.stringify(agent));
  const intentionalErrorsPath = join(root, "intentional-errors.jsonl");
  writeFileSync(intentionalErrorsPath, (opts.errors ?? []).map((e) => JSON.stringify(e)).join("\n"));
  return {
    dir,
    internal,
    opts: { editionDir: dir, emailFile, agentReturnFile, intentionalErrorsPath },
    cli: (...extra: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/record-kit-review.ts", "--edition-dir", dir, ...extra],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, DIARIA_RUN_LOG_PATH: join(root, "run-log.jsonl") } },
      ),
    close() {
      return this.cli("--agent-return", agentReturnFile, "--email-file", emailFile, "--intentional-errors", intentionalErrorsPath);
    },
    record: () => JSON.parse(readFileSync(join(internal, "05-review-kit.json"), "utf8")),
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function withEdition(
  opts: Parameters<typeof edition>[0],
  fn: (e: ReturnType<typeof edition>) => void | Promise<void>,
) {
  const e = edition(opts);
  try {
    await fn(e);
  } finally {
    e.done();
  }
}

const checked = (...issues: string[]) => ({ status: "checked", issues });

describe("record-kit-review --agent-return (#17795)", () => {
  it("laudo real da 261228 sem achado do agente termina em ok", () =>
    withEdition({}, (e) => {
      const r = e.close();
      assert.equal(r.status, 0, r.stderr);
      const rec = e.record();
      assert.equal(rec.review_status, "ok");
      assert.deepEqual(rec.review_final_issues, []);
      assert.deepEqual(rec.review_info, REPORT.issues);
    }));

  it("achado sem prefixo conhecido conta como problema", () =>
    withEdition({ agent: checked("o D2 sumiu") }, async (e) => {
      const d = await decideKitReview(e.opts);
      assert.equal(d.status, "issues_unfixable");
      assert.deepEqual(d.issues, ["o D2 sumiu"]);
    }));

  it("lint_failed é inconclusive, mesmo vindo só do agente", () =>
    withEdition({ agent: checked("lint_failed: size: x") }, async (e) => {
      const d = await decideKitReview(e.opts);
      assert.deepEqual([d.status, d.reason], ["inconclusive", "lint_failed"]);
    }));

  it("retorno ilegível ou laudo de outro corpo é inconclusive, com a causa nos achados", async () => {
    for (const opts of [{ agent: "isto não é JSON" }, { report: { email_sha256: "outro" } }]) {
      await withEdition(opts, async (e) => {
        const d = await decideKitReview(e.opts);
        assert.deepEqual([d.status, d.reason], ["inconclusive", "lint_failed"]);
        assert.ok(d.issues.some((i) => i.startsWith("lint_failed:")));
      });
    }
  });

  it("aspas simples do texto do e-mail passam pelo arquivo; --issues-json é recusado", () =>
    withEdition({ agent: checked("email:italic_literal: '*o'brien*' $(x)") }, (e) => {
      assert.equal(e.close().status, 0);
      assert.deepEqual(e.record().review_final_issues, ["email:italic_literal: '*o'brien*' $(x)"]);
      const r = e.cli("--status", "inconclusive", "--issues-json", "[]");
      assert.equal(r.status, 1);
      assert.match(r.stderr, /--issues-file/);
    }));

  it("erro intencional ausente com lista vazia: o comando decide issues_unfixable", () =>
    withEdition({ wrong: "Unibanko" }, (e) => {
      const r = e.close();
      assert.equal(r.status, 0, r.stderr);
      assert.ok(existsSync(join(e.internal, "05-review-kit.json")));
      const rec = e.record();
      assert.equal(rec.review_status, "issues_unfixable");
      assert.match(rec.review_final_issues[0], /^email:intentional_error_missing:/);
    }));

  it("o 2º GET do 4.5 continua: link_dead vivo é descartado, com motivo", () =>
    withEdition({ report: { issues: [DEAD] }, agent: checked() }, async (e) => {
      let calls = 0;
      const d = await decideKitReview({ ...e.opts, fetchFn: async () => (calls++, new Response(null, { status: 200 })) });
      assert.ok(calls > 0);
      assert.equal(d.status, "ok");
      assert.equal(d.dropped.length, 1);
      assert.ok(d.dropped[0].reason);
    }));
});

describe("fechamento: retorno do agente (#17795)", () => {
  it("retorno sem issues[] nunca fecha ok", async () => {
    for (const agent of [{ status: "checked" }, { status: "checked", issues: null }]) {
      await withEdition({ agent }, async (e) => {
        const d = await decideKitReview(e.opts);
        assert.deepEqual([d.status, d.reason], ["inconclusive", "lint_failed"]);
        assert.ok(d.issues.some((i) => i.includes("retorno ausente, ilegível ou sem issues[]")));
      });
    }
  });

  it("status inválido do agente aparece na lista", () =>
    withEdition({ agent: { status: "ok", issues: [] } }, async (e) => {
      const d = await decideKitReview(e.opts);
      assert.equal(d.status, "inconclusive");
      assert.ok(d.issues.some((i) => i.includes("status ou reason inválido")));
    }));

  it("aceita uma cerca de código em volta do JSON", () =>
    withEdition({ agent: '```json\n{"status":"checked","issues":[]}\n```\n' }, async (e) => {
      assert.equal((await decideKitReview(e.opts)).status, "ok");
    }));

  it("link_dead escrito só pelo agente fica como achado, sem requisição", () =>
    withEdition({ agent: checked(DEAD) }, async (e) => {
      let calls = 0;
      const d = await decideKitReview({ ...e.opts, fetchFn: async () => (calls++, new Response(null, { status: 200 })) });
      assert.equal(calls, 0);
      assert.deepEqual([d.status, d.issues], ["issues_unfixable", [DEAD]]);
    }));

  it("nova rodada de lints e nova busca apagam o retorno anterior", () =>
    withEdition({}, async (e) => {
      await runTestEmailLints(
        { editionDir: e.dir, emailFile: e.opts.emailFile },
        { run: () => ({ code: 2, stderr: "x" }), resolves: async () => false },
      );
      assert.ok(!existsSync(e.opts.agentReturnFile));
      const fetchSrc = readFileSync(join(ROOT, "scripts/fetch-test-email.ts"), "utf8");
      assert.match(fetchSrc, /rmSync\(resolve\(internalDir, "review-test-email-return\.json"\)/);
    }));
});

describe("downgraded só com confirmação do gabarito (#17795)", () => {
  const line = "email:version_inconsistency: DESTAQUE 2 Versões inconsistentes: V4 / V5";
  const agent = (issue: string) => ({ status: "checked", issues: [], downgraded: [{ issue, reason: "erro intencional" }] });

  it("confirmado: sai dos achados e fica registrado com motivo", () =>
    withEdition({ report: { issues: [line] }, agent: agent(line), errors: [GABARITO] }, async (e) => {
      const d = await decideKitReview(e.opts);
      assert.equal(d.status, "ok");
      assert.deepEqual(d.downgraded, [{ issue: line, reason: "erro intencional" }]);
    }));

  it("sem gabarito, a linha fica, com aviso", () =>
    withEdition({ report: { issues: [line] }, agent: agent(line) }, (e) => {
      const r = e.close();
      assert.match(r.stderr, /rebaixamento recusado/);
      const rec = e.record();
      assert.equal(rec.review_status, "issues_unfixable");
      assert.deepEqual(rec.review_final_issues, [line]);
      assert.equal(rec.review_downgrade_refused.length, 1);
    }));

  it("outra categoria, destaque ou edição não são confirmados", () => {
    assert.equal(isDowngradeConfirmed(line, "261228", [GABARITO]), true);
    assert.equal(isDowngradeConfirmed("email:link_dead: DESTAQUE 2 u", "261228", [GABARITO]), false);
    assert.equal(isDowngradeConfirmed(line, "261229", [GABARITO]), false);
    assert.equal(isDowngradeConfirmed(line, "261228", [{ ...GABARITO, destaque: 1 }]), false);
    assert.equal(isDowngradeConfirmed("email:semantic_drift: DESTAQUE 2 x", "261228", [GABARITO]), false);
    assert.equal(
      isDowngradeConfirmed("email:semantic_drift: DESTAQUE 2 x", "261228", [{ ...GABARITO, error_type: "numeric" }]),
      true,
    );
  });
});
