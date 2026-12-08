/**
 * test/clarice-queued-html-drift-15077.test.ts (#15077)
 *
 * Regressão: o box da Clarice News 2611-12 foi trocado no draft depois que as
 * campanhas diárias já estavam agendadas na Brevo, e nada ligava "o HTML do
 * ciclo mudou" a "as campanhas queued ainda têm o HTML antigo" — a #454 saiu
 * com a caixa antiga. Agora:
 *   - `clarice-reapply-scheduled-html.ts --check-drift` (só leitura) compara o
 *     `htmlContent` de cada campanha do ciclo na fila com o HTML que o reapply
 *     gravaria;
 *   - `clarice-envio-run.ts` roda essa checagem todo dia e põe 🚨 + o comando
 *     de reaplicar no relatório, sem nunca reaplicar sozinho.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkQueuedHtmlDrift,
  describeHtmlDivergence,
  verifyReappliedHtml,
  type BrevoCampaignDetail,
  type BrevoCampaignListItem,
} from "../scripts/clarice-reapply-scheduled-html.ts";
import {
  queuedHtmlDriftReportLines,
  runEnvio,
  QUEUED_HTML_DRIFT_SCRIPT,
  type EnvioRunDeps,
  type StepResult,
} from "../scripts/clarice-envio-run.ts";
import type { ResolveLatestMonthlyCycleResult } from "../scripts/lib/mensal/monthly-paths.ts";
import { applyHourCellUtm } from "../scripts/lib/shared/utm-registry.ts";

const CYCLE = "2611-12";
const OLD_BOX = `<div class="box"><a href="https://conteudoautentico.com?utm_source=x&amp;utm_medium=email">NEWS65</a></div>`;
const NEW_BOX = `<div class="box"><a href="https://quiz.example.com?utm_source=x&amp;utm_medium=email">Quiz</a></div>`;
const page = (box: string): string => `<html><body><p>D1</p><p>D2</p>${box}<p>D3</p></body></html>`;

function fakeBrevo(campaigns: BrevoCampaignDetail[], statusAtGet: Record<number, string> = {}) {
  const gets: number[] = [];
  return {
    gets,
    listAll: async (): Promise<BrevoCampaignListItem[]> =>
      campaigns.map(({ htmlContent: _h, ...rest }) => rest),
    getById: async (id: number): Promise<BrevoCampaignDetail> => {
      gets.push(id);
      const c = campaigns.find((x) => x.id === id);
      if (!c) throw new Error(`sem campanha ${id}`);
      return { ...c, status: statusAtGet[id] ?? c.status };
    },
  };
}

function tmpSegments(): string {
  return mkdtempSync(join(tmpdir(), "drift-15077-"));
}

describe("checkQueuedHtmlDrift (#15077)", () => {
  it("campanha queued com o box antigo + HTML novo do ciclo => acusa a divergência (cenário 2611-12)", async () => {
    const seg = tmpSegments();
    try {
      const brevo = fakeBrevo([
        { id: 454, name: "Clarice 2611 grupo:d4-seg07", status: "sent", scheduledAt: "2026-12-07T09:00:00.000Z", htmlContent: page(OLD_BOX) },
        { id: 455, name: "Clarice 2611 grupo:d5-ter08", status: "queued", scheduledAt: "2026-12-08T09:00:00.000Z", htmlContent: page(OLD_BOX) },
        { id: 456, name: "Clarice 2611 grupo:d6-ter08", status: "queued", scheduledAt: "2026-12-08T09:00:00.000Z", htmlContent: page(OLD_BOX) },
        // Outro ciclo na fila: nunca comparado.
        { id: 300, name: "Clarice 2610 grupo:d9-ter08", status: "queued", scheduledAt: "2026-12-08T09:00:00.000Z", htmlContent: page(OLD_BOX) },
      ]);
      const r = await checkQueuedHtmlDrift({ cycle: CYCLE, html: page(NEW_BOX), history: [], segmentsDir: seg, ...brevo });
      assert.deepEqual(r.checkedIds, [455, 456]);
      assert.deepEqual(r.drifted.map((d) => d.id), [455, 456]);
      assert.match(r.drifted[0].reason, /1ª divergência/);
      assert.equal(r.drifted[0].scheduledAt, "2026-12-08T09:00:00.000Z");
      assert.deepEqual(brevo.gets, [455, 456], "GET só nas campanhas do ciclo na fila (nunca na enviada nem em outro ciclo)");
    } finally {
      rmSync(seg, { recursive: true, force: true });
    }
  });

  it("campanha queued já com o HTML atual (só &amp; normalizado pela Brevo) => sem divergência", async () => {
    const seg = tmpSegments();
    try {
      const brevoNormalized = page(NEW_BOX).replace(/&amp;/g, "&");
      const brevo = fakeBrevo([
        { id: 455, name: "Clarice 2611 grupo:d5-ter08", status: "queued", scheduledAt: "2026-12-08T09:00:00.000Z", htmlContent: brevoNormalized },
      ]);
      const r = await checkQueuedHtmlDrift({ cycle: CYCLE, html: page(NEW_BOX), history: [], segmentsDir: seg, ...brevo });
      assert.deepEqual(r.checkedIds, [455]);
      assert.deepEqual(r.drifted, []);
    } finally {
      rmSync(seg, { recursive: true, force: true });
    }
  });

  it("célula do teste de horário: o esperado leva o mesmo sufixo de UTM do --create (sem alarme falso)", async () => {
    const seg = tmpSegments();
    try {
      const link = (campaign: string): string => `<a href="https://x.example?utm_campaign=${campaign}&amp;utm_medium=email">x</a>`;
      // O que `clarice-schedule-group.ts --create --key d6-qui06-H06` grava.
      const stored = page(applyHourCellUtm(link("clarice-2611-d1"), "d6-qui06-H06")).replace(/&amp;/g, "&");
      assert.match(stored, /utm_campaign=clarice-2611-d1-H06/);
      const brevo = fakeBrevo([
        { id: 457, name: "Clarice 2611 grupo:d6-qui06-H06", status: "queued", scheduledAt: "2026-12-10T09:00:00.000Z", htmlContent: stored },
      ]);
      const r = await checkQueuedHtmlDrift({ cycle: CYCLE, html: page(link("clarice-2611-d1")), history: [], segmentsDir: seg, ...brevo });
      assert.deepEqual(r.checkedIds, [457]);
      assert.deepEqual(r.drifted, []);
    } finally {
      rmSync(seg, { recursive: true, force: true });
    }
  });

  it("campanha com conteúdo de outro ciclo (--content-cycle) => skipped, não acusada", async () => {
    const seg = tmpSegments();
    try {
      const brevo = fakeBrevo([
        { id: 458, name: "Clarice 2611 grupo:novos-1", status: "queued", scheduledAt: "2026-12-10T09:00:00.000Z", htmlContent: page(OLD_BOX) },
      ]);
      const history = [{ key: "novos-1", status: "scheduled" as const, contentCycle: "2610-11" }];
      const r = await checkQueuedHtmlDrift({ cycle: CYCLE, html: page(NEW_BOX), history, segmentsDir: seg, ...brevo });
      assert.deepEqual(r.drifted, []);
      assert.deepEqual(r.skipped.map((s) => s.id), [458]);
      assert.deepEqual(brevo.gets, []);
    } finally {
      rmSync(seg, { recursive: true, force: true });
    }
  });

  it("troca de box persistida por campanha (#12249) entra no esperado — não acusa a troca intencional", async () => {
    const seg = tmpSegments();
    try {
      // Box no formato do render mensal (kicker + painel com <h3>), que é o
      // que `listCampaignBoxes` reconhece. A 455 tem override persistido; a
      // 456 não. Na Brevo as duas estão com o HTML do override.
      const panel =
        `<table style="text-transform:uppercase"><tr><td>DIVULGAÇÃO</td></tr></table>` +
        `<table style="border-radius:12px;background:#f5f5f5"><tr><td><h3>Quiz</h3><p>faça o quiz</p></td></tr></table>`;
      const override = `<div class="override">box só desta campanha</div>`;
      const cycleHtml = page(panel);
      const withOverride = page(override);
      mkdirSync(resolve(seg, "campaign-box-swaps"), { recursive: true });
      writeFileSync(
        resolve(seg, "campaign-box-swaps", "455.json"),
        JSON.stringify({ position: 1, title: "Quiz", snippet: "x.md", html: override }),
        "utf8",
      );
      const brevo = fakeBrevo([
        { id: 455, name: "Clarice 2611 grupo:d5-ter08", status: "queued", scheduledAt: "2026-12-08T09:00:00.000Z", htmlContent: withOverride },
        { id: 456, name: "Clarice 2611 grupo:d6-ter08", status: "queued", scheduledAt: "2026-12-08T09:00:00.000Z", htmlContent: withOverride },
      ]);
      const r = await checkQueuedHtmlDrift({ cycle: CYCLE, html: cycleHtml, history: [], segmentsDir: seg, ...brevo });
      assert.deepEqual(r.checkedIds, [455, 456]);
      assert.deepEqual(r.drifted.map((d) => d.id), [456], "a 455 tem a troca intencional gravada; só a 456 diverge");
    } finally {
      rmSync(seg, { recursive: true, force: true });
    }
  });

  it("campanha que saiu da fila entre a listagem e o GET (corrida) => skipped, nunca comparada", async () => {
    const seg = tmpSegments();
    try {
      const brevo = fakeBrevo(
        [{ id: 455, name: "Clarice 2611 grupo:d5-ter08", status: "queued", scheduledAt: "2026-12-08T09:00:00.000Z", htmlContent: page(OLD_BOX) }],
        { 455: "sent" },
      );
      const r = await checkQueuedHtmlDrift({ cycle: CYCLE, html: page(NEW_BOX), history: [], segmentsDir: seg, ...brevo });
      assert.deepEqual(r.checkedIds, []);
      assert.deepEqual(r.drifted, []);
      assert.deepEqual(r.skipped, [{ id: 455, name: "Clarice 2611 grupo:d5-ter08", status: "sent" }]);
    } finally {
      rmSync(seg, { recursive: true, force: true });
    }
  });

  it("GET sem htmlContent => divergência explícita (nunca 'confere' por omissão)", async () => {
    const seg = tmpSegments();
    try {
      const brevo = fakeBrevo([{ id: 455, name: "Clarice 2611 grupo:d5-ter08", status: "queued", scheduledAt: "2026-12-08T09:00:00.000Z" }]);
      const r = await checkQueuedHtmlDrift({ cycle: CYCLE, html: page(NEW_BOX), history: [], segmentsDir: seg, ...brevo });
      assert.equal(r.drifted.length, 1);
      assert.match(r.drifted[0].reason, /não devolveu htmlContent/);
    } finally {
      rmSync(seg, { recursive: true, force: true });
    }
  });

  it("refactor do GET-verify (#12053) preserva o texto do motivo", () => {
    const r = verifyReappliedHtml(page(NEW_BOX), page(OLD_BOX));
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.reason.startsWith("GET-verify pós-PUT htmlContent: corpo não bate com o esperado (mesmo normalizando &amp; ↔ &). 1ª divergência no offset"));
    assert.equal(describeHtmlDivergence(page(NEW_BOX), page(NEW_BOX).replace(/&amp;/g, "&")), null);
  });
});

describe("queuedHtmlDriftReportLines (#15077)", () => {
  const ok = (obj: unknown, code: number, stderr = ""): StepResult => ({ code, stdout: JSON.stringify(obj), stderr });

  it("exit 2 com divergência => 🚨 nomeando as campanhas + comando de reaplicar (dry-run primeiro)", () => {
    const lines = queuedHtmlDriftReportLines(
      CYCLE,
      ok({ cycle: CYCLE, checkedIds: [455, 456], skipped: [], drifted: [
        { id: 455, name: "Clarice 2611 grupo:d5-ter08", scheduledAt: "2026-12-08T09:00:00.000Z", reason: "1ª divergência no offset 10" },
        { id: 456, name: "Clarice 2611 grupo:d6-ter08", scheduledAt: "2026-12-08T09:00:00.000Z", reason: "1ª divergência no offset 10" },
      ] }, 2),
    );
    const text = lines.join("\n");
    assert.match(lines[0], /^🚨 2 campanha\(s\) do ciclo 2611-12/);
    assert.match(text, /#455 Clarice 2611 grupo:d5-ter08/);
    assert.match(text, /#456 Clarice 2611 grupo:d6-ter08/);
    assert.match(text, /npx tsx scripts\/clarice-reapply-scheduled-html\.ts --cycle 2611-12` \(dry-run\)/);
    assert.match(text, /--apply/);
  });

  it("exit 0 sem divergência => linha neutra com a contagem", () => {
    const lines = queuedHtmlDriftReportLines(CYCLE, ok({ cycle: CYCLE, checkedIds: [455], skipped: [], drifted: [] }, 0));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /confere com o render atual \(1 campanha\(s\) checada\(s\)/);
  });

  it("exit 1 (erro) ou JSON ausente/incoerente => aviso de checagem NÃO executada, nunca 'confere'", () => {
    for (const r of [
      { code: 1, stdout: "", stderr: "Error: Brevo GET /emailCampaigns falhou: HTTP 429" },
      { code: 0, stdout: "lixo", stderr: "" },
      // exit 0 com divergência no JSON (ou exit 2 sem) é incoerente — não confiar.
      ok({ cycle: CYCLE, checkedIds: [455], skipped: [], drifted: [{ id: 455, name: "x", scheduledAt: null, reason: "r" }] }, 0),
      ok({ cycle: CYCLE, checkedIds: [455], skipped: [], drifted: [] }, 2),
    ]) {
      const lines = queuedHtmlDriftReportLines(CYCLE, r);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /NÃO executada/);
      assert.match(lines[0], /--check-drift/);
    }
  });
});

describe("runEnvio chama a checagem da fila (#15077)", () => {
  function deps(root: string, over: Partial<EnvioRunDeps>): EnvioRunDeps {
    return {
      rootDir: root,
      now: () => new Date("2026-12-07T22:10:00.000Z"),
      exec: () => ({ code: 1, stdout: "", stderr: "Error: parada do teste depois da checagem" }),
      isEnabled: () => true,
      execMode: () => "local",
      resolveLatestCycle: () => ({ cycle: CYCLE, subject: "Assunto", fallback: false, checked: [] }) as ResolveLatestMonthlyCycleResult,
      sleep: () => Promise.resolve(),
      ...over,
    };
  }
  function root(): string {
    const r = mkdtempSync(join(tmpdir(), "envio-drift-15077-"));
    mkdirSync(resolve(r, "data", "monthly", CYCLE, "_internal"), { recursive: true });
    writeFileSync(resolve(r, "data", "monthly", CYCLE, "_internal", ".step-4-done.json"), "{}", "utf8");
    return r;
  }

  it("divergência entra no relatório como 🚨 antes do planejamento, e a rodada nunca reaplica", async () => {
    const saved = process.env.BREVO_CLARICE_API_KEY;
    process.env.BREVO_CLARICE_API_KEY = "test-key";
    const r = root();
    try {
      const checked: string[] = [];
      const execCalls: Array<{ script: string; args: string[] }> = [];
      const result = await runEnvio(
        deps(r, {
          exec: (script, args) => {
            execCalls.push({ script, args });
            // stale-check passa; o planejamento falha e encerra a rodada (o
            // que importa aqui é o que veio antes dele).
            if (script === "scripts/clarice-check-derived-stale.ts") return { code: 0, stdout: "fresh", stderr: "" };
            return { code: 1, stdout: "", stderr: "Error: parada do teste depois da checagem" };
          },
          checkQueuedHtmlDrift: (cycle) => {
            checked.push(cycle);
            return {
              code: 2,
              stdout: JSON.stringify({ cycle, checkedIds: [455], skipped: [], drifted: [
                { id: 455, name: "Clarice 2611 grupo:d5-ter08", scheduledAt: "2026-12-08T09:00:00.000Z", reason: "1ª divergência no offset 10" },
              ] }),
              stderr: "",
            };
          },
        }),
      );
      assert.deepEqual(checked, [CYCLE]);
      const md = result.reportMarkdown;
      assert.match(md, /🚨 1 campanha\(s\) do ciclo 2611-12 já na fila/);
      assert.match(md, /#455 Clarice 2611 grupo:d5-ter08/);
      assert.ok(md.indexOf("🚨") < md.indexOf("clarice-plan-wave"), "checagem roda antes do planejamento");
      assert.ok(
        !execCalls.some((c) => c.script === QUEUED_HTML_DRIFT_SCRIPT),
        "a rodada nunca chama o reapply pelo exec (nem --apply)",
      );
    } finally {
      if (saved === undefined) delete process.env.BREVO_CLARICE_API_KEY;
      else process.env.BREVO_CLARICE_API_KEY = saved;
      rmSync(r, { recursive: true, force: true });
    }
  });

  it("checagem que lança vira aviso e a rodada segue", async () => {
    const saved = process.env.BREVO_CLARICE_API_KEY;
    process.env.BREVO_CLARICE_API_KEY = "test-key";
    const r = root();
    try {
      const result = await runEnvio(
        deps(r, {
          exec: (script) =>
            script === "scripts/clarice-check-derived-stale.ts"
              ? { code: 0, stdout: "fresh", stderr: "" }
              : { code: 1, stdout: "", stderr: "Error: parada do teste" },
          checkQueuedHtmlDrift: () => {
            throw new Error("spawn falhou");
          },
        }),
      );
      assert.match(result.reportMarkdown, /checagem do HTML das campanhas na fila \(#15077\) falhou: spawn falhou — seguindo sem ela/);
      assert.match(result.reportMarkdown, /clarice-plan-wave/, "a rodada seguiu para o planejamento");
    } finally {
      if (saved === undefined) delete process.env.BREVO_CLARICE_API_KEY;
      else process.env.BREVO_CLARICE_API_KEY = saved;
      rmSync(r, { recursive: true, force: true });
    }
  });

  it("produção arma a checagem: productionDeps passa --check-drift (só leitura) ao reapply", () => {
    const src = readFileSync(resolve(import.meta.dirname, "..", "scripts", "clarice-envio-run.ts"), "utf8");
    assert.match(src, /checkQueuedHtmlDrift: \(cycle: string\) =>\s*realExec\(rootDir\)\(QUEUED_HTML_DRIFT_SCRIPT, \["--cycle", cycle, "--check-drift"\]\)/);
    assert.match(src, /deps\.checkQueuedHtmlDrift\(cycle\)/);
    assert.doesNotMatch(src, /QUEUED_HTML_DRIFT_SCRIPT[^\n]*--apply/);
  });
});
