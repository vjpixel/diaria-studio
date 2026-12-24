/**
 * #16654: a verify de e-mail acusa envio já agendado com o box antigo (caso
 * Clarice de 08/12). Formato da listagem da Brevo (`campaigns[]` com `id`,
 * `name`, `subject`, `status`, `scheduledAt`, `htmlContent`) e do broadcast do
 * Kit (`status`, `send_at`, `content`) conferidos em respostas reais de
 * 24/12/2026 (GET).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { containsText, formatReport, parseArgs, run, type Deps } from "../scripts/verify-scheduled-email.ts";

const box = (title: string, url: string) =>
  `<table><tr><td><h3 style="margin:0">${title}</h3><a href="${url}?utm_source=brevo&amp;utm_medium=email">Ver</a></td></tr></table>`;

const campaign = (id: number, html: string, scheduledAt = "2026-12-08T06:00:00.000-03:00") => ({
  id,
  name: `Clarice 2611 grupo:envio${id}`,
  subject: "Assunto de teste",
  status: "queued",
  scheduledAt,
  htmlContent: html,
});

function deps(queued: unknown[], suspended: unknown[] = [], kit: unknown[] = []): Deps {
  return {
    env: { BREVO_CLARICE_API_KEY: "k", KIT_API_KEY: "k" },
    brevoList: (async (_key: string, status: string) => (status === "queued" ? queued : suspended)) as Deps["brevoList"],
    kitList: (async () => ({ broadcasts: kit, pages: 1, truncated: false })) as unknown as Deps["kitList"],
    kitGet: (async () => ({ content: null })) as unknown as Deps["kitGet"],
  };
}

const ARGS = ["--brevo", "clarice", "--expect", "Box novo", "--forbid", "Box antigo"];

describe("verify-scheduled-email (#16654)", () => {
  it("caso 08/12: acusa o agendado que ficou com o box antigo", async () => {
    const report = await run(
      parseArgs(ARGS),
      deps([campaign(1, box("Box novo", "https://x.test/novo")), campaign(2, box("Box antigo", "https://x.test/antigo"))]),
    );
    assert.equal(report.verdict, "divergente");
    assert.deepEqual(
      report.checks.map((c) => [c.id, c.status]),
      [[1, "ok"], [2, "divergente"]],
    );
    assert.deepEqual(report.checks[1].forbidden, ["Box antigo"]);
    assert.deepEqual(report.checks[1].missing, ["Box novo"]);
    assert.match(formatReport(report), /ainda tem "Box antigo"/);
  });

  it("todos com o box novo: ok", async () => {
    const report = await run(parseArgs(ARGS), deps([campaign(1, box("Box novo", "https://x.test/novo"))]));
    assert.equal(report.verdict, "ok");
  });

  it("nenhum agendado nunca vira ok", async () => {
    const report = await run(parseArgs(ARGS), deps([]));
    assert.equal(report.verdict, "nao_verificado");
  });

  it("sem expect/forbid, sem conteúdo ou sem chave: não verificado", async () => {
    const one = [campaign(1, box("Box novo", "https://x.test/novo"))];
    assert.equal((await run(parseArgs(["--brevo", "clarice"]), deps(one))).verdict, "nao_verificado");
    assert.equal((await run(parseArgs(ARGS), deps([campaign(1, "")]))).verdict, "nao_verificado");
    const noKey = await run(parseArgs([...ARGS, "--brevo", "diaria"]), deps(one));
    assert.equal(noKey.verdict, "nao_verificado");
    assert.match(noKey.notVerified.join(), /BREVO_DIARIA_API_KEY ausente/);
  });

  it("suspensa vira aviso e não entra na comparação", async () => {
    const report = await run(
      parseArgs(ARGS),
      deps([campaign(1, box("Box novo", "https://x.test/novo"))], [campaign(9, box("Box antigo", "https://x.test/a"))]),
    );
    assert.equal(report.verdict, "ok");
    assert.match(report.warnings.join(), /suspensa/);
  });

  it("Kit: só agendados, com o conteúdo comparado", async () => {
    const kit = [
      { id: 5, subject: "Edição", status: "scheduled", send_at: "2026-12-24T09:00:00Z", content: box("Box antigo", "https://x.test/a") },
      { id: 4, subject: "Velha", status: "completed", send_at: "2026-12-01T09:00:00Z", content: box("Box antigo", "https://x.test/a") },
    ];
    const report = await run(parseArgs(["--kit", "diaria", "--forbid", "Box antigo"]), deps([], [], kit));
    assert.deepEqual(report.checks.map((c) => c.id), [5]);
    assert.equal(report.verdict, "divergente");
  });

  it("acha URL com &amp; no href e texto partido por tags", () => {
    const html = box("Box <em>novo</em>", "https://x.test/novo");
    assert.ok(containsText(html, "https://x.test/novo?utm_source=brevo&utm_medium=email"));
    assert.ok(containsText(html, "box novo"));
  });

  it("recusa flag vazia ou sem fonte", () => {
    assert.throws(() => parseArgs(["--brevo", "clarice", "--forbid", ""]), /exige um valor/);
    assert.throws(() => parseArgs(["--expect", "x"]), /ao menos um/);
  });
});
