/**
 * #16289: os caminhos manuais (`clarice-schedule-sends`/`-ramp`) mandavam o
 * `cloudflare-preview.html` gravado sem rodar o relink. Só diretório temporário
 * e dublês de GET/PUT: nada toca `data/` real nem a Brevo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  campaignHtmlCompareHash,
  campaignHtmlHash,
  markTestSent,
  pushRelinkedHtmlToDrafts,
  relinkPreviewBeforeManualSend,
  type DraftHtmlCampaign,
} from "../scripts/monthly-relink-to-diaria.ts";
import { runScheduleLoop, type CampaignEntryLike } from "../scripts/clarice-schedule-ramp.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ED = "261103";
const SRC = "https://exame.com.br/ia/materia-manual";
const HTML = `<p><a href="${SRC}?utm_source=clarice&amp;utm_campaign=clarice-2611-12-x">matéria citada</a></p>`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "relink-16289-manual-"));
  mkdirSync(join(root, "data/beehiiv-cache/posts"), { recursive: true });
  writeFileSync(
    join(root, "data/beehiiv-cache/posts/index.json"),
    JSON.stringify([{ id: "post_abcdef12", web_url: "https://diar.ia.br/p/edicao-manual" }]),
  );
  const dir = join(root, "data/monthly/2611-12");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(
    join(dir, "_internal/raw-destaques.json"),
    JSON.stringify({ destaques: [{ edition: ED, url: SRC, beehiiv_post_id: "abcdef12" }] }),
  );
  const preview = join(dir, "_internal/cloudflare-preview.html");
  writeFileSync(preview, HTML);
  return { root, dir, preview };
}

describe("#16289 relinkPreviewBeforeManualSend", () => {
  it("HTML sem relink: grava com os links trocados e devolve true; a 2ª chamada devolve false", () => {
    const { root, dir, preview } = fixture();
    const log: string[] = [];
    const changed = relinkPreviewBeforeManualSend(dir, root, (m) => log.push(m));
    assert.equal(changed, true, log.join("\n"));
    const html = readFileSync(preview, "utf8");
    assert.ok(html.includes("diar.ia.br/p/edicao-manual"), html);
    assert.ok(!html.includes(SRC), html);
    assert.match(log.join("\n"), /relink aplicado/);
    assert.equal(relinkPreviewBeforeManualSend(dir, root, () => {}), false);
  });

  it("relink que falha: avisa, devolve false e não muda o HTML", () => {
    const { root, dir, preview } = fixture();
    writeFileSync(join(dir, "_internal/raw-destaques.json"), "{quebrado");
    const log: string[] = [];
    assert.equal(relinkPreviewBeforeManualSend(dir, root, (m) => log.push(m)), false);
    assert.match(log.join("\n"), /FALHOU/);
    assert.equal(readFileSync(preview, "utf8"), HTML);
  });
});

/**
 * Fake do GET/PUT. Formato do GET /v3/emailCampaigns/{id} conforme
 * https://developers.brevo.com/reference/get-email-campaign (`status` e
 * `htmlContent` obrigatórios; `htmlContent` volta com `&amp;` desfeito em `&`,
 * #12053, scripts/lib/brevo-html-verify.ts).
 */
function drafts(
  list: DraftHtmlCampaign[],
  remote: Record<number, string> = {},
  failPut: number[] = [],
  remoteHtml: Record<number, string | undefined> = {},
  failGet: number[] = [],
) {
  const gets: number[] = [];
  const puts: number[] = [];
  const log: string[] = [];
  let persisted = 0;
  const run = (html = "novo", force = false, willSendTest = false) =>
    pushRelinkedHtmlToDrafts(
      list,
      html,
      {
        getCampaign: async (id) => {
          gets.push(id);
          if (failGet.includes(id)) throw new Error(`429 em ${id}`);
          return { status: remote[id] ?? "draft", htmlContent: id in remoteHtml ? remoteHtml[id] : "velho" };
        },
        putHtml: async (id) => {
          if (failPut.includes(id)) throw new Error(`500 em ${id}`);
          puts.push(id);
        },
        persist: () => void persisted++,
        log: (m) => log.push(m),
      },
      { force, willSendTest },
    );
  return { run, gets, puts, log, persisted: () => persisted };
}

const d = (n: number, extra: Partial<DraftHtmlCampaign> = {}): DraftHtmlCampaign => ({
  key: `d0${n}`,
  campaignId: n,
  status: "draft",
  htmlHash: campaignHtmlHash("velho"),
  ...extra,
});

describe("#16289 pushRelinkedHtmlToDrafts", () => {
  it("hash diferente regrava (quem relinkou o arquivo não importa) e grava o hash; igual não consulta", async () => {
    const list = [d(1), d(2), d(3, { htmlHash: campaignHtmlHash("novo") }), { key: "d04", status: "imported" }];
    const h = drafts(list);
    await h.run();
    assert.deepEqual(h.gets, [1, 2]);
    assert.deepEqual(h.puts, [1, 2]);
    assert.equal(list[0].htmlHash, campaignHtmlHash("novo"));
    assert.equal(h.persisted(), 2);
  });

  it("#16856 marcador de agendamento com remoto draft: o remoto decide e regrava", async () => {
    const h = drafts([
      d(1, { scheduleAcceptedAt: "2026-12-01T00:00:00Z" }),
      d(2, { status: "scheduled", scheduleAcceptedAt: "2026-12-01T00:00:00Z" }),
    ]);
    await h.run();
    assert.deepEqual(h.puts, [1, 2]);
    // o --schedule pula status local scheduled: avisa só essa
    assert.match(h.log.join("\n"), /d02 .*reagende à mão/);
    assert.doesNotMatch(h.log.join("\n"), /d01 .*reagende/);
  });

  it("status remoto na fila ou enviado: sem PUT, só aviso, com ou sem marcador local", async () => {
    const h = drafts([d(1), d(2, { status: "scheduled" }), d(3, { scheduleAcceptedAt: "2026-12-01T00:00:00Z" })], {
      1: "queued",
      2: "sent",
      3: "queued",
    });
    await h.run("novo", true);
    assert.deepEqual(h.puts, []);
    for (const key of ["d01", "d02", "d03"]) assert.match(h.log.join("\n"), new RegExp(`${key} .*já agendada`));
  });

  it("status remoto suspended: sem PUT e aborta", async () => {
    const h = drafts([d(1)], { 1: "suspended" });
    await assert.rejects(h.run(), /d01 .*suspended/);
    assert.deepEqual(h.puts, []);
  });

  it("#16856 marcada como agendada e suspensa ou GET falho: só avisa, não bloqueia as demais", async () => {
    const h = drafts([d(1, { status: "scheduled" }), d(2, { status: "scheduled" }), d(3)], { 1: "suspended" }, [], {}, [2]);
    await h.run();
    assert.deepEqual(h.puts, [3]);
    assert.match(h.log.join("\n"), /d01 .*suspended/);
    assert.match(h.log.join("\n"), /d02 .*429 em 2/);
  });

  it("#16856 sem htmlHash e HTML remoto diferente (ajuste no painel): não regrava e aborta", async () => {
    const list = [d(1, { htmlHash: undefined })];
    const h = drafts(list, {}, [], { 1: "ajustado no painel" });
    await assert.rejects(h.run(), /d01 .*painel.*--update-html/);
    assert.deepEqual(h.puts, []);
    assert.equal(list[0].htmlHash, undefined);
    await h.run("novo", true);
    assert.deepEqual(h.puts, [1]);
  });

  it("#16856 sem htmlHash, só utm_* diferente (Brevo reescreve no save): não aborta, grava o local", async () => {
    const list = [d(1, { htmlHash: undefined })];
    const h = drafts(list, {}, [], { 1: `<a href="https://x.test/?a=1&utm_campaign=Nome da campanha">x</a>` });
    await h.run(`<a href="https://x.test/?a=1&amp;utm_campaign=clarice-x">x</a>`);
    assert.deepEqual(h.puts, [1]);
  });

  it("#16856 com registro: HTML remoto ajustado no painel não é sobrescrito quando o local muda", async () => {
    const list = [d(1, { htmlCompareHash: campaignHtmlCompareHash("velho") })];
    const h = drafts(list, {}, [], { 1: "ajustado no painel" });
    await assert.rejects(h.run(), /d01 .*painel.*--update-html/);
    assert.deepEqual(h.puts, []);
    await h.run("novo", true);
    assert.deepEqual(h.puts, [1]);
    assert.equal(list[0].htmlCompareHash, campaignHtmlCompareHash("novo"));
  });

  it("#16856 com registro: reescritas da Brevo (&amp;, utm_*, CRLF) não contam como ajuste", async () => {
    const written = `<a href="https://x.test/?a=1&amp;utm_source=clarice">x</a>\n<p>y</p>`;
    const list = [d(1, { htmlCompareHash: campaignHtmlCompareHash(written) })];
    const h = drafts(list, {}, [], { 1: `<a href="https://x.test/?a=1&utm_source=brevo">x</a>\r\n<p>y</p>\r\n` });
    await h.run();
    assert.deepEqual(h.puts, [1]);
  });

  it("#16856 com registro e sem htmlContent na resposta: não regrava", async () => {
    const h = drafts([d(1, { htmlCompareHash: campaignHtmlCompareHash("velho") })], {}, [], { 1: undefined });
    await assert.rejects(h.run(), /d01 .*não devolveu o htmlContent/);
    assert.deepEqual(h.puts, []);
  });

  it("#16856 sem htmlHash e sem htmlContent na resposta: não regrava e aborta", async () => {
    const h = drafts([d(1, { htmlHash: undefined })], {}, [], { 1: undefined });
    await assert.rejects(h.run(), /d01 .*não devolveu o htmlContent/);
    assert.deepEqual(h.puts, []);
  });

  it("#16856 sem htmlHash e HTML remoto equivalente: sem PUT, registra o hash", async () => {
    const list = [d(1, { htmlHash: undefined })];
    const h = drafts(list, {}, [], { 1: `<a href="https://x.test/?a=1&b=2">x</a>` });
    const html = `<a href="https://x.test/?a=1&amp;b=2">x</a>`;
    await h.run(html);
    assert.deepEqual(h.puts, []);
    assert.equal(list[0].htmlHash, campaignHtmlHash(html));
    assert.equal(h.persisted(), 1);
    assert.deepEqual(h.log, []);
  });

  it("falha de um PUT não para os demais, lista todas as pendentes e a reexecução regrava só elas", async () => {
    const list = [d(1), d(2), d(3)];
    const failPut = [1, 3];
    const h = drafts(list, {}, failPut);
    await assert.rejects(h.run(), (e: Error) => /2 rascunho/.test(e.message) && /d01/.test(e.message) && /d03/.test(e.message));
    assert.deepEqual(h.puts, [2]);
    failPut.length = 0;
    await h.run();
    assert.deepEqual(h.puts, [2, 1, 3]);
  });

  it("escopo parcial: o bloco que ficou de fora é regravado quando entrar", async () => {
    const all = [d(1), d(2)];
    await drafts(all.slice(0, 1)).run();
    const h = drafts(all);
    await h.run();
    assert.deepEqual(h.puts, [2]);
  });

  it("force (--update-html) regrava mesmo com hash igual", async () => {
    const h = drafts([d(1, { htmlHash: campaignHtmlHash("novo") })]);
    await h.run("novo", true);
    assert.deepEqual(h.puts, [1]);
  });

  it("avisa quando o HTML mudou depois do último teste, e não quando o teste é do HTML atual", async () => {
    const c = d(1);
    markTestSent(c);
    const h = drafts([c]);
    await h.run();
    assert.match(h.log.join("\n"), /mudou depois do último e-mail de teste/);
    markTestSent(c);
    h.log.length = 0;
    await h.run();
    assert.deepEqual(h.log, []);
  });

  it("regravou sem nenhum teste registrado: avisa", async () => {
    const h = drafts([d(1)]);
    await h.run();
    assert.match(h.log.join("\n"), /sem registro de e-mail de teste/);
  });

  it("#16856 execução que vai mandar o teste não pede --send-test", async () => {
    const tested = d(1);
    markTestSent(tested);
    for (const c of [tested, d(2)]) {
      const h = drafts([c]);
      await h.run("novo", false, true);
      assert.doesNotMatch(h.log.join("\n"), /--send-test/);
    }
  });
});

describe("#16289 ramp registra o agendamento aceito", () => {
  it("GET-verify falho após o PUT: status fica draft e scheduleAcceptedAt vai pro disco", async () => {
    const view: CampaignEntryLike = { key: "w1", campaignId: 1, listId: 1, subject: "s", scheduledAt: "2027-01-10T09:00:00.000Z", status: "draft" };
    const writes: string[] = [];
    await runScheduleLoop([view], "/fake/ramp-summary.json", {
      putFn: async () => {},
      verifyFn: async () => {
        throw new Error("timeout");
      },
      writeFn: (_p, content) => void writes.push(content),
      logFn: () => {},
      now: () => new Date("2027-01-01T00:00:00Z"),
    });
    assert.equal(view.status, "draft");
    assert.ok(view.scheduleAcceptedAt);
    assert.match(writes.at(-1)!, /scheduleAcceptedAt/);
  });
});

// main() dos dois scripts resolve o HTML sob o data/ real: a ligação é conferida
// na fonte, como em clarice-amazon-affiliate-wiring.test.ts.
describe("#16289 ligação nos scripts manuais", () => {
  for (const rel of ["scripts/clarice-schedule-sends.ts", "scripts/clarice-schedule-ramp.ts"]) {
    it(`${rel}: relink antes de ler; rascunhos conferidos antes de teste/agendamento; hash no create e no teste`, () => {
      const src = readFileSync(resolve(ROOT, rel), "utf8");
      const relink = src.indexOf("relinkPreviewBeforeManualSend(resolveMonthlyDir(cycle)");
      const read = src.indexOf("readFileSync(htmlPath");
      const create = src.indexOf("if (doCreate) {", read);
      const push = src.indexOf("await pushRelinkedHtmlToDrafts(");
      const test = src.indexOf("if (doTest) {", read);
      const schedule = src.indexOf("if (doSchedule) {", read);
      assert.ok(relink > 0 && relink < read, "relink antes da leitura");
      assert.ok(push > create && push < test && test < schedule, "sincroniza depois do create e antes de teste/agendamento");
      assert.match(src, /htmlHash(:| =) campaignHtmlHash\(html\)/);
      assert.match(src, /markTestSent\(/);
      assert.match(src, /htmlCompareHash(:| =) campaignHtmlCompareHash\(html\)/); // #16856
      assert.match(src, /willSendTest: doTest/); // #16856
      assert.match(src, /force: doUpdateHtml/); // #16856
      assert.match(src, /doUpdateHtml \|\| doTest \|\| doSchedule/); // #16856
    });
  }
});
