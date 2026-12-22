/**
 * #16110: captura do §0-replies auditável. Na 261222 o subagente pré-filtrou 17
 * de 20 threads e gravou corpo incompleto; o JSON não dizia o que foi
 * excluído nem por quê. Fixtures sintéticas, nenhuma chamada ao Gmail.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  annotateCapturedThreads,
  filterSubscriberReplies,
  summarizeExclusions,
  type CapturedReply,
} from "../scripts/filter-subscriber-replies.ts";
import { formatCapturedLintReport, lintCapturedReplies } from "../scripts/lib/captured-replies-lint.ts";

const DEDICATED = "oi@news.diar.ia.br";

/** 18 threads: 5 passam no filtro, 13 saem por motivos diferentes. */
function fixture(): CapturedReply[] {
  const out: CapturedReply[] = [];
  for (let i = 0; i < 5; i++) {
    out.push({
      thread_id: `ok-${i}`, message_id: `m-ok-${i}`, from: `Leitora ${i} <leitora${i}@example.com>`, to: DEDICATED,
      subject: "Re: diar.ia.br — 21/12", date: `2026-12-22T0${i}:00:00Z`, body: `Gostei do destaque ${i}, e queria saber mais sobre o D2.`,
      view: "FULL_CONTENT",
    });
  }
  for (let i = 0; i < 4; i++) {
    out.push({ thread_id: `pessoal-${i}`, from: `Fulano ${i} <fulano${i}@example.com>`, to: "vjpixel@gmail.com", subject: "Re: chamado 123", date: "2026-12-22T00:00:00Z", body: "ok", view: "FULL_CONTENT" });
  }
  for (let i = 0; i < 3; i++) {
    out.push({ thread_id: `auto-${i}`, from: "no-reply@service.example.com", to: DEDICATED, subject: "Re: aviso", date: "2026-12-22T00:00:00Z", body: "automático", view: "FULL_CONTENT" });
  }
  for (let i = 0; i < 3; i++) {
    out.push({ thread_id: `semre-${i}`, from: `Alguem <alguem${i}@example.com>`, to: DEDICATED, subject: "Novidades", date: "2026-12-22T00:00:00Z", body: "oi", view: "FULL_CONTENT" });
  }
  out.push({ thread_id: "editor-1", from: "Pixel <vjpixel@gmail.com>", to: DEDICATED, subject: "Re: diar.ia.br", date: "2026-12-22T00:00:00Z", body: "x", view: "FULL_CONTENT" });
  out.push({ thread_id: "welcome-1", from: "Nova <nova@example.com>", to: DEDICATED, subject: "Re: Bem-vindo(a) à Diar.ia!", date: "2026-12-22T00:00:00Z", body: "oi", view: "FULL_CONTENT" });
  out.push({ thread_id: "clarice-1", from: "Cliente <cli@example.com>", subject: "Re: Notícias do mês sobre IA", date: "2026-12-22T00:00:00Z", body: "Quero", view: "FULL_CONTENT" });
  return out;
}

describe("dispositions: todas as threads da busca, com motivo (#16110)", () => {
  const threads = fixture();
  const result = filterSubscriberReplies(threads);

  it("uma disposição por thread da entrada, na ordem", () => {
    assert.equal(threads.length, 18);
    assert.equal(result.dispositions.length, result.total);
    result.dispositions.forEach((d, i) => assert.equal(d.thread_id, threads[i]!.thread_id));
  });

  it("as threads 'reply' são exatamente as de replies[] (o número de rascunhos bate com o filtro)", () => {
    const ids = result.dispositions.filter((d) => d.status === "reply").map((d) => d.thread_id);
    assert.equal(ids.length, 5);
    assert.deepEqual(ids, result.replies.map((r) => r.thread_id));
  });

  it("toda exclusão carrega código e motivo legível, e o resumo fecha a conta", () => {
    const excluded = result.dispositions.filter((d) => d.status === "excluded");
    assert.equal(excluded.length, 13);
    for (const d of excluded) {
      assert.ok(d.code, `thread ${d.thread_id} sem code`);
      assert.ok(d.reason && d.reason.length > 10, `thread ${d.thread_id} sem motivo`);
    }
    const sum = summarizeExclusions(result.dispositions);
    assert.deepEqual(sum, {
      to_outside_dedicated: 4,
      sender_automated: 3,
      subject_not_reply: 3,
      sender_editor: 1,
      automated_subject: 1,
      clarice_news: 1,
    });
  });

  it("thread já processada em captura anterior sai com already_processed", () => {
    const r = filterSubscriberReplies(threads, { previouslyCaptured: [threads[0]!] });
    assert.equal(r.dispositions[0]!.code, "already_processed");
  });
});

describe("annotateCapturedThreads (#16110)", () => {
  it("acrescenta veredito sem mexer no corpo e é idempotente", () => {
    const threads = fixture();
    const result = filterSubscriberReplies(threads);
    const once = annotateCapturedThreads(threads, result.dispositions);
    assert.equal(once.length, 18);
    assert.equal(once[0]!.filter_status, "reply");
    assert.equal(once[0]!.exclusion_reason, undefined);
    assert.equal(once[5]!.filter_status, "excluded");
    assert.equal(once[5]!.exclusion_code, "to_outside_dedicated");
    once.forEach((t, i) => assert.equal(t.body, threads[i]!.body));
    const twice = annotateCapturedThreads(once, result.dispositions);
    assert.deepEqual(twice, once);
    assert.equal(threads[0]!.filter_status, undefined, "não muta a entrada");
  });
});

describe("lintCapturedReplies (#16110)", () => {
  it("captura íntegra não gera achado", () => {
    assert.deepEqual(lintCapturedReplies(fixture()), []);
  });

  it("acusa corpo vazio, view MINIMAL, marcador de corte, body_truncated e corpo menor que o snippet", () => {
    const issues = lintCapturedReplies([
      { thread_id: "a", body: "   ", view: "FULL_CONTENT" },
      { thread_id: "b", body: undefined, view: "FULL_CONTENT" },
      { thread_id: "c", body: "texto", view: "MINIMAL" },
      { thread_id: "d", body: "Gostei muito do texto de hoje [truncated]", view: "FULL_CONTENT" },
      { thread_id: "e", body: "curto", body_truncated: true, view: "FULL_CONTENT" },
      { thread_id: "f", view: "FULL_CONTENT", body: "Oi, gostei", snippet: "Oi, gostei muito da edição de hoje, principalmente do D2…" },
      { thread_id: "g", body: "Oi, gostei muito da edição de hoje, principalmente do D2 e do radar.", snippet: "Oi, gostei muito da edição de hoje…", view: "FULL_CONTENT" },
      { body: "sem id", view: "FULL_CONTENT" },
    ]);
    const codes = issues.map((i) => `${i.thread_id}:${i.code}`);
    assert.deepEqual(codes, [
      "a:body_empty",
      "b:body_empty",
      "c:view_not_full",
      "d:body_truncated",
      "e:body_truncated",
      "f:body_truncated",
      "null:missing_thread_id",
    ]);
  });

  it("reticências do próprio leitor não acusam", () => {
    assert.deepEqual(lintCapturedReplies([{ thread_id: "x", body: "Quero...", view: "FULL_CONTENT" }]), []);
  });

  it("view ausente acusa view_missing", () => {
    const issues = lintCapturedReplies([{ thread_id: "x", body: "Quero" }]);
    assert.deepEqual(issues.map((i) => i.code), ["view_missing"]);
  });

  describe("snippet com citação (falso positivo da revisão)", () => {
    const ATTR = "Em seg., 21 de dez. de 2026 às 06:01, diar.ia.br <oi@news.diar.ia.br> escreveu:";
    const QUOTED = "Bom dia! A edição de hoje traz o D1 sobre agentes, o D2 sobre regulação e o radar com os lançamentos da semana, tudo citado.";
    const base = { thread_id: "q", view: "FULL_CONTENT" };

    it("Quero + atribuição, snippet com a edição citada: não acusa", () => {
      const body = `Quero\n\n${ATTR}`;
      const snippet = `Quero ${ATTR} ${QUOTED}`;
      assert.ok(body.length < snippet.length, "reproduz o cenário: corpo menor que o snippet");
      assert.deepEqual(lintCapturedReplies([{ ...base, body, snippet }]), []);
    });

    it("snippet cortado no meio da atribuição: não acusa", () => {
      const snippet = "Quero Em seg., 21 de dez. de 2026 às 06:01, diar.ia";
      assert.deepEqual(lintCapturedReplies([{ ...base, body: `Quero\n\n${ATTR}`, snippet }]), []);
    });

    it("entidade HTML no snippet: não acusa", () => {
      const snippet = "Gostei &amp; quero saber mais, &quot;ok&quot; &#39;né&#39; Em seg., 21 de dez. de 2026 às 06:01, x &lt;a@b.c&gt; escreveu:";
      const body = `Gostei & quero saber mais, "ok" 'né'\n\n${ATTR}`;
      assert.deepEqual(lintCapturedReplies([{ ...base, body, snippet }]), []);
    });

    it("corpo realmente cortado segue acusando", () => {
      const snippet = `Quero muito participar do sorteio e saber mais sobre o D2 ${ATTR} ${QUOTED}`;
      const issues = lintCapturedReplies([{ ...base, body: "Quero muito", snippet }]);
      assert.deepEqual(issues.map((i) => i.code), ["body_truncated"]);
    });
  });

  it("relatório nomeia a thread suspeita", () => {
    const threads = [{ thread_id: "a", from: "L <l@e.com>", subject: "Re: x", body: "" }];
    const lines = formatCapturedLintReport(threads, lintCapturedReplies(threads));
    assert.match(lines.join("\n"), /1 de 1 thread\(s\) com captura suspeita/);
    assert.match(lines.join("\n"), /body_empty/);
  });
});

describe("CLI --annotate e --lint-only (#16110)", () => {
  const script = join(import.meta.dirname, "..", "scripts", "filter-subscriber-replies.ts");
  it("--lint-only sai 1 com corpo vazio e 0 com captura íntegra", () => {
    const dir = mkdtempSync(join(tmpdir(), "lint-16110-"));
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify([{ thread_id: "a", from: "L <l@e.com>", subject: "Re: x", body: "" }]));
    const r1 = spawnSync(process.execPath, ["--import", "tsx", script, "--in", bad, "--lint-only"], { encoding: "utf8" });
    assert.equal(r1.status, 1, r1.stderr);
    assert.match(r1.stdout, /body_empty/);
    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify(fixture()));
    const r2 = spawnSync(process.execPath, ["--import", "tsx", script, "--in", good, "--lint-only"], { encoding: "utf8" });
    assert.equal(r2.status, 0, r2.stderr);
  });

  it("--annotate regrava o arquivo com o veredito de todas as threads", () => {
    const dir = mkdtempSync(join(tmpdir(), "annot-16110-"));
    const f = join(dir, "captured-replies.json");
    writeFileSync(f, JSON.stringify(fixture()));
    const r = spawnSync(process.execPath, ["--import", "tsx", script, "--in", f, "--annotate"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const after = JSON.parse(readFileSync(f, "utf8")) as CapturedReply[];
    assert.equal(after.length, 18);
    assert.equal(after.filter((t) => t.filter_status === "reply").length, 5);
    assert.ok(after.filter((t) => t.filter_status === "excluded").every((t) => t.exclusion_reason));
    assert.match(r.stderr, /18 thread\(s\) na captura: 5 resposta\(s\) de assinante, 13 excluída\(s\)/);
  });
});
