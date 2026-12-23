import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findExpiredEventDates, todayBrt, visibleTextBlocks } from "../scripts/lib/published-event-dates.ts";
import { listEventPages, scanEventPages, toAlarmFindings } from "../scripts/check-published-event-dates.ts";

const TODAY = "2026-12-23";
const page = (body: string, head = "") => `<html><head>${head}</head><body>${body}</body></html>`;
const dates = (html: string, path = "/evento/x", today = TODAY, sources?: Map<string, string>) =>
  findExpiredEventDates({ path, html, today, sources }).map((d) => d.date);

describe("#16404 — data de evento vencida", () => {
  it("página com data vencida avisa; com data futura não", () => {
    assert.deepEqual(dates(page("<p>Aula gratuita quinta, 17/12, às 19h</p>")), ["2026-12-17"]);
    assert.deepEqual(dates(page("<p>Sábado, 17 de outubro de 2026</p>")), ["2026-10-17"]);
    assert.deepEqual(dates(page("<p>Aula em 14/01 e turma de 18 a 21 de janeiro</p>")), []);
  });

  it("o dia do evento ainda não venceu, em horário de Brasília", () => {
    assert.equal(todayBrt(new Date("2026-12-18T02:30:00Z")), "2026-12-17");
    assert.deepEqual(dates(page("<p>Aula 17/12</p>"), "/evento/x", "2026-12-17"), []);
    assert.deepEqual(dates(page("<p>Aula 17/12</p>"), "/evento/x", "2026-12-18"), ["2026-12-17"]);
  });

  it("data sem ano segue o ano que a própria página dá a ela", () => {
    const html = page("<p>Aula 17/10</p><footer>17/10/2027</footer>");
    assert.deepEqual(dates(html), []);
  });

  it("lê título, descrição e texto montado em script; ignora comentário, CSS, JSON-LD e atributo", () => {
    assert.deepEqual(dates(page("", '<title>Aula 17/12</title><meta name="description" content="Dia 16/12">')), [
      "2026-12-16",
      "2026-12-17",
    ]);
    assert.deepEqual(dates(page("<script>el.innerHTML = `<h2>Aula em 15 de dezembro</h2>`;</script>")), ["2026-12-15"]);
    const hidden = page(
      '<!-- 01/12 --><a data-d="02/12" href="#">ok</a><script>\n  // trocado em 03/12\n</script>',
      '<style>/* 04/12 */</style><script type="application/ld+json">{"name":"05/12"}</script>',
    );
    assert.deepEqual(dates(hidden), []);
    assert.ok(visibleTextBlocks(hidden).includes("ok"));
  });

  it("contador e placar não são data", () => {
    assert.deepEqual(dates(page("<span>1/5</span><p>4/8 acertos, atendimento 24/7</p>")), []);
    assert.deepEqual(dates(page("<p>entre 1/12 e 13/1</p>")), ["2026-12-01"]);
  });

  it("exceção histórica vale só para o trecho e a página declarados", () => {
    const html = page("<figcaption>Post da <b>diar<span>.</span>ia<span>.br</span></b> em 13 de outubro.</figcaption>");
    assert.deepEqual(dates(html, "/produto/conteudo-autentico/b"), []);
    assert.deepEqual(dates(html, "/produto/outro"), ["2026-10-13"]);
  });

  it("bloco escondido por script só é ignorado enquanto o script publicado confirma a data", () => {
    const html = page('<li data-bonus>Bônus até 21/12</li><p>Inscrições até 20/12</p>');
    const script = new Map([["/produto/delegueclaude/script.js", 'const BONUS_ATE = Date.parse("2026-12-21T23:59:59-03:00");']]);
    assert.deepEqual(dates(html, "/produto/delegueclaude", TODAY, script), ["2026-12-20"]);
    assert.deepEqual(dates(html, "/produto/delegueclaude", TODAY), ["2026-12-20", "2026-12-21"]);
  });

  it("convite do quiz trocado por AULA_FIM não acusa; sem a troca, acusa", () => {
    const invite = "<script>el.innerHTML = `Aula: 14 de janeiro de 2027`;</script>";
    const gated = page(`<script>const AULA_FIM = Date.parse("2027-01-14T21:00:00-03:00");</script>${invite}`);
    assert.deepEqual(dates(gated, "/quiz/nivel-ia", "2027-01-15"), []);
    assert.deepEqual(dates(page(invite), "/quiz/nivel-ia", "2027-01-15"), ["2027-01-14"]);
  });

  it("varredura: uma issue por oferta, redirect ignorado, falha de leitura não resolve a issue", async () => {
    const scan = await scanEventPages(["/evento/x", "/evento/x/a", "/evento/y", "/produto/z"], TODAY, async (path) => {
      if (path === "/evento/y") return { status: 302, body: "" };
      if (path === "/produto/z") throw new Error("fetch failed");
      return { status: path.startsWith("/evento/x") ? 200 : 404, body: page("<p>Aula 17/12</p>") };
    });
    const findings = toAlarmFindings(scan);
    assert.deepEqual(
      findings.map((f) => [f.fingerprint, f.family]),
      [["/evento/x", "estado"]],
    );
    assert.ok(scan.unmeasured.has("/produto/z"));
    assert.ok(!scan.unmeasured.has("/evento/y"));
  });

  it("arquivo da exceção ilegível: a oferta não é checada, nada de falso positivo", async () => {
    const scan = await scanEventPages(["/produto/delegueclaude"], TODAY, async (path) => {
      if (path.endsWith("script.js")) return { status: 500, body: "" };
      return { status: 200, body: page("<li data-bonus>Bônus até 21/12</li>") };
    });
    assert.equal(scan.expired.size, 0);
    assert.ok(scan.unmeasured.has("/produto/delegueclaude"));
  });

  it("varre evento, produto e quiz, nunca /p/", () => {
    const paths = listEventPages();
    for (const p of ["/quiz/nivel-ia", "/produto/delegueclaude", "/evento/delegueclaude/confirme"]) {
      assert.ok(paths.includes(p), p);
    }
    assert.ok(paths.every((p) => /^\/(evento|produto|quiz)\//.test(p)));
  });
});
