/**
 * #16654: a verify de e-mail acusa envio já agendado com o box antigo (caso
 * Clarice de 08/12). Formato da listagem da Brevo (`campaigns[]` com `id`,
 * `name`, `subject`, `status`, `scheduledAt`, `htmlContent`) e do broadcast do
 * Kit (`status`, `send_at`, `content`) conferidos em respostas reais de
 * 24/12/2026 (GET).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { containsText, diffScheduled, exitCodeFor, formatReport, parseArgs, run, type Deps, type DiffDeps } from "../scripts/verify-scheduled-email.ts";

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

function deps(queued: unknown[], suspended: unknown[] = [], kit: unknown[] = [], over: Partial<Deps> = {}): Deps {
  return {
    env: { BREVO_CLARICE_API_KEY: "k", KIT_API_KEY: "k" },
    brevoQuota: async () => {},
    // Vazia real (24/12): {"campaigns":[],"count":0}.
    brevoGet: async (_key, path) => {
      const all = path.includes("status=queued") ? queued : suspended;
      return { status: 200, body: { campaigns: all, count: all.length } };
    },
    kitList: (async () => ({ broadcasts: kit, pages: 1, truncated: false })) as unknown as Deps["kitList"],
    kitGet: (async () => ({ content: null })) as unknown as Deps["kitGet"],
    ...over,
  };
}

const kitBroadcast = (id: number, html: string, extra: Record<string, unknown> = {}) => ({
  id,
  subject: "Edição",
  preview_text: "",
  status: "scheduled",
  send_at: "2026-12-24T09:00:00Z",
  content: html,
  ...extra,
});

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

  const NEW = box("Box novo", "https://x.test/novo");
  const OLD = box("Box antigo", "https://x.test/antigo");

  it("--until só aceita AAAA-MM-DD, vale o dia em BRT e data ilegível entra", async () => {
    for (const bad of ["12/08/2026", "2026-12-32", "2026-12-08T10:00"]) {
      assert.throws(() => parseArgs([...ARGS, "--until", bad]), /inválido/);
    }
    const report = await run(
      parseArgs([...ARGS, "--until", "2026-12-08"]),
      deps([campaign(1, OLD, "2026-12-08T22:00:00.000-03:00"), campaign(2, OLD, "lixo"), campaign(3, NEW, "2026-12-09T06:00:00.000-03:00")]),
    );
    assert.deepEqual(report.checks.map((c) => c.id), [1, 2]);
    assert.equal(report.verdict, "divergente");
    assert.match(formatReport(report), /brevo:clarice 3 .*fora da janela/);
  });

  it("assunto e prévia entram na comparação (Brevo e Kit)", async () => {
    const brevo = await run(parseArgs(ARGS), deps([{ ...campaign(1, NEW), subject: "Box antigo no assunto" }]));
    assert.equal(brevo.verdict, "divergente");
    const kit = await run(
      parseArgs(["--kit", "diaria", "--forbid", "Box antigo"]),
      deps([], [], [kitBroadcast(5, NEW, { preview_text: "Box antigo" })]),
    );
    assert.equal(kit.verdict, "divergente");
  });

  it("fonte zerada aparece no veredito e filtro não esconde o Kit", async () => {
    const report = await run(
      parseArgs([...ARGS, "--kit", "diaria", "--name-contains", "Clarice 2611"]),
      deps([campaign(1, NEW)], [], [kitBroadcast(5, OLD)]),
    );
    assert.equal(report.verdict, "nao_verificado");
    assert.match(formatReport(report), /não conferido: kit:diaria 5 "Edição" \(fora do filtro\)/);
    assert.match(formatReport(report), /veredito: .*brevo:clarice=1, kit:diaria=0 \(\+1 de fora\)/);
    const empty = await run(parseArgs([...ARGS, "--kit", "diaria"]), deps([campaign(1, NEW)]));
    assert.match(formatReport(empty), /veredito: ok .*kit:diaria=0/);
  });

  it("comentário HTML não conta e tag ou entidade no meio do texto não esconde", () => {
    assert.ok(!containsText("<p>x</p><!-- Box novo -->", "Box novo"));
    assert.ok(containsText("<p>Box <em>antigo</em>.</p>", "Box antigo."));
    assert.ok(containsText("<p><b>B</b>ox antigo</p>", "Box antigo"));
    assert.ok(containsText("<p>Edi&ccedil;&atilde;o d&#8217;ontem</p>", "Edição d’ontem"));
  });

  it("URL compara com o href, sem casar por prefixo", () => {
    const html = '<a href="https://x.test/novo-antigo?utm_campaign=box-antigo&amp;utm_source=a">Ver</a>';
    assert.ok(!containsText(html, "https://x.test/novo"));
    assert.ok(!containsText(html, "https://x.test/novo-antigo?utm_campaign=box"));
    assert.ok(!containsText(html, "utm_campaign=box"));
    assert.ok(containsText(html, "https://x.test/novo-antigo?utm_campaign=box-antigo"));
    assert.ok(containsText(html, "https://x.test/novo-antigo"));
    assert.ok(containsText(html, "x.test/novo-antigo"));
  });

  it("listagem sem campaigns/count ou incompleta não sai ok", async () => {
    const bodies = [{ status: 404, body: {} }, { status: 200, body: {} }, { status: 200, body: { campaigns: [], count: 2 } }];
    for (const res of bodies) {
      const report = await run(parseArgs([...ARGS, "--kit", "diaria"]), deps([], [], [kitBroadcast(5, NEW)], { brevoGet: async () => res }));
      assert.equal(report.verdict, "nao_verificado");
      assert.equal(exitCodeFor(report.verdict), 3);
    }
  });

  it("cota baixa não varre a Brevo", async () => {
    let calls = 0;
    const report = await run(
      parseArgs(ARGS),
      deps([], [], [], {
        brevoQuota: async () => {
          throw new Error("cota baixa");
        },
        brevoGet: async () => {
          calls++;
          return { status: 200, body: { campaigns: [], count: 0 } };
        },
      }),
    );
    assert.equal(calls, 0);
    assert.equal(report.verdict, "nao_verificado");
    assert.match(report.notVerified.join(), /cota baixa/);
  });

  it("suspensa divergente aparece no aviso", async () => {
    const report = await run(parseArgs(ARGS), deps([campaign(1, NEW)], [campaign(9, OLD)]));
    assert.match(report.warnings.join(), /suspensa.*ainda tem "Box antigo"/);
  });

  it("veredito vira exit code; exceção de API é não verificado", async () => {
    assert.deepEqual(["ok", "divergente", "nao_verificado"].map((v) => exitCodeFor(v as "ok")), [0, 2, 3]);
    const report = await run(
      parseArgs(ARGS),
      deps([], [], [], {
        brevoGet: async () => {
          throw new Error("HTTP 500");
        },
      }),
    );
    assert.equal(report.verdict, "nao_verificado");
    assert.match(report.notVerified.join(), /HTTP 500/);
  });
});

// Campos de GET /v4/broadcasts/{id} (subject, preview_text, content, status, send_at):
// https://developers.kit.com/api-reference/broadcasts/get-a-broadcast
describe("verify-scheduled-email --diff (#17950)", () => {
  const scheduled =
    '<p style="margin:0">A  OpenAI lan&ccedil;ou o <a class="dl" href="https://example.com/a">modelo</a> ontem.</p><!-- x --><p>Segundo parágrafo.</p>';
  const deps = (html: string, extra: Partial<DiffDeps> = {}, live: Record<string, unknown> = {}): DiffDeps => ({
    state: { broadcast_id: 7, status: "scheduled" },
    getBroadcast: async () => ({
      subject: "Assunto",
      preview_text: "Prévia",
      content: scheduled,
      status: "scheduled",
      send_at: "2026-12-30T09:00:00Z",
      ...live,
    }),
    render: () => ({ subject: "Assunto", previewText: "Prévia", html }),
    ...extra,
  });

  it("ignora estilo, comentário, entidade e espaçamento", async () => {
    const same =
      '<style>p{color:red}</style>\n<p class="x">A OpenAI lançou o\n<a href="https://example.com/a">modelo</a> ontem.</p>\n<p>Segundo parágrafo.</p>';
    const r = await diffScheduled(deps(same));
    assert.equal(r.exitCode, 0, r.output);
  });

  it("mostra só a frase corrigida", async () => {
    const r = await diffScheduled(deps(scheduled.replace("ontem", "hoje")));
    assert.equal(r.exitCode, 2);
    assert.deepEqual(r.output.split("\n").filter((l) => /^[+-] /.test(l)), [
      "- A OpenAI lançou o modelo ontem.",
      "+ A OpenAI lançou o modelo hoje.",
    ]);
  });

  it("acusa link trocado e blocos fora de ordem", async () => {
    const link = await diffScheduled(deps(scheduled.replace("example.com/a", "example.com/b")));
    assert.match(link.output, /- link: https:\/\/example\.com\/a\n\+ link: https:\/\/example\.com\/b/);
    const [first, second] = scheduled.split("<!-- x -->");
    assert.equal((await diffScheduled(deps(second + first))).exitCode, 2);
  });

  it("não compara sem estado, com envio já saído ou sem content", async () => {
    for (const d of [
      deps(scheduled, { state: null }),
      deps(scheduled, {}, { status: "completed" }),
      deps(scheduled, {}, { content: null }),
    ]) {
      assert.equal((await diffScheduled(d)).exitCode, 3);
    }
  });
});
