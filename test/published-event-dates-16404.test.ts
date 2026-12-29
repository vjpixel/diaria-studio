import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findExpiredEventDates, todayBrt, visibleTextBlocks } from "../scripts/lib/published-event-dates.ts";
import { listEventPages, nextAccused, saveAccused, scanEventPages, toAlarmFindings } from "../scripts/check-published-event-dates.ts";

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
    const html = page('<li data-bonus>Bônus até 16/01</li><p>Inscrições até 15/01</p>');
    const script = new Map([["/produto/delegueclaude/script.js", 'const BONUS_ATE = Date.parse("2027-01-16T23:59:59-03:00");']]);
    assert.deepEqual(dates(html, "/produto/delegueclaude", "2027-01-20", script), ["2027-01-15"]);
    assert.deepEqual(dates(html, "/produto/delegueclaude", "2027-01-20"), ["2027-01-15", "2027-01-16"]);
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

  it("data sem ano já acusada não vira ano que vem e não fecha a issue", async () => {
    const html = page("<p>Aula 17/10</p>");
    const later = "2027-05-01";
    assert.deepEqual(dates(html, "/evento/x", later), []);
    const fetchPage = async (path: string) => ({ status: 200, body: path === "/evento/x" ? html : page("") });
    const first = await scanEventPages(["/evento/x"], TODAY, fetchPage);
    const stored = nextAccused({}, first);
    assert.deepEqual(stored["/evento/x"], ["2026-10-17"]);
    const second = await scanEventPages(["/evento/x"], later, fetchPage, stored);
    assert.equal(second.expired.size, 1);
    const fixed = await scanEventPages(["/evento/x"], later, async () => ({ status: 200, body: page("") }), stored);
    assert.equal(nextAccused(stored, fixed)["/evento/x"], undefined);
  });

  it("200 vazio ou cortado é página não lida, e script.js vazio também", async () => {
    for (const body of ["", "<html><body><p>Aula"]) {
      const scan = await scanEventPages(["/evento/x"], TODAY, async () => ({ status: 200, body }));
      assert.ok(scan.unmeasured.has("/evento/x"), JSON.stringify(body));
      assert.deepEqual(nextAccused({ "/evento/x": ["2026-10-17"] }, scan), { "/evento/x": ["2026-10-17"] });
    }
    const scan = await scanEventPages(["/produto/delegueclaude"], TODAY, async (path) => ({
      status: 200,
      body: path.endsWith(".js") ? "" : page("<li data-bonus>Bônus até 21/12</li>"),
    }));
    assert.equal(scan.expired.size, 0);
    assert.ok(scan.unmeasured.has("/produto/delegueclaude"));
  });

  it("dia de turma em andamento não é acusado; terminada a turma, é", () => {
    for (const range of ["18 a 21/01", "de 18 a 21 de janeiro", "18/01 a 21/01/27"]) {
      const html = page(`<p>Turma ${range}</p><p>Segunda, 18/01: ensinar</p><p>Aula 10/01</p>`);
      assert.deepEqual(dates(html, "/produto/x", "2027-01-19"), ["2027-01-10"], range);
      assert.ok(dates(html, "/produto/x", "2027-01-22").includes("2027-01-18"), range);
    }
  });

  it("intervalo longo é prazo, não turma: a aula dentro dele é acusada", () => {
    const html = page("<p>Inscrições de 01/12 a 20/01</p><p>Aula gratuita 17/12</p>");
    // O início do prazo longo também não é isento.
    assert.deepEqual(dates(html), ["2026-12-01", "2026-12-17"]);
    const week = (end: string) => page(`<p>Turma de 18 a ${end}/01</p><p>Aula 18/01</p>`);
    assert.deepEqual(dates(week("24"), "/produto/x", "2027-01-19"), []);
    assert.deepEqual(dates(week("25"), "/produto/x", "2027-01-19"), ["2027-01-18"]);
  });

  it("falha ao gravar accused.json não lança e conta como erro da rodada", () => {
    const scan = { expired: new Map(), unmeasured: new Set<string>(), errors: [] as string[] };
    // Um arquivo no lugar da pasta: a gravação falha em qualquer máquina.
    assert.doesNotThrow(() => saveAccused({}, scan, join(fileURLToPath(import.meta.url), "accused.json")));
    assert.equal(scan.errors.length, 1);
  });

  it("o corpo da issue manda escrever o ano ao reutilizar dia e mês", async () => {
    const scan = await scanEventPages(["/evento/x"], TODAY, async () => ({ status: 200, body: page("<p>Aula 17/12</p>") }));
    assert.match(toAlarmFindings(scan)[0].body, /escreva o ano na página/);
  });

  it("mês abreviado e ano com 2 dígitos são data; nota e proporção não", () => {
    assert.deepEqual(dates(page("<p>17 out</p><p>18 de nov.</p><p>19/dez/26</p><p>20/11/26</p>")), [
      "2026-10-17",
      "2026-11-18",
      "2026-11-20",
      "2026-12-19",
    ]);
    assert.deepEqual(dates(page("<p>nota 10/12</p><p>9/10 pessoas</p><p>2 setores e 17 marcas</p>")), []);
  });

  it("varre evento, produto e quiz, nunca /p/", () => {
    const paths = listEventPages();
    for (const p of ["/quiz/nivel-ia", "/produto/delegueclaude", "/evento/delegueclaude/confirme"]) {
      assert.ok(paths.includes(p), p);
    }
    assert.ok(paths.every((p) => /^\/(evento|produto|quiz)\//.test(p)));
  });
});
