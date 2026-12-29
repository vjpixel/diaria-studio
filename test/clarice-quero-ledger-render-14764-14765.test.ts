import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  filterSubscriberReplies, formatClariceRepliesReport, recordClariceDrafted, loadClariceDraftLedger,
  capturedReplyKey,
} from "../scripts/filter-subscriber-replies.ts";
import {
  renderClariceQueroReply, firstNameFromDisplay, findMarkdownResidue,
} from "../scripts/lib/clarice-quero-reply-render.ts";

const template = readFileSync("context/templates/clarice-quero-reply.md", "utf8");

const capture = {
  thread_id: "t-quero", message_id: "m-quero", from: "Ana Souza <ana@example.com>",
  to: "pixel@diar.ia.br", subject: "Re: Notícias do mês sobre IA: novidades",
  date: "2026-12-04T10:00:00Z", body: "quero",
};

describe("#14764 ledger de rascunhos do quero da Clarice", () => {
  it("reply rascunhada ontem não é selecionada hoje (nem volta ao gate como 'Rascunhar')", () => {
    const yesterday = recordClariceDrafted([], [capture], ["t-quero"], new Date("2026-12-04T12:00:00Z"));
    assert.equal(yesterday.added, 1);
    assert.deepEqual(yesterday.missing, []);
    const today = filterSubscriberReplies([capture], { clariceDraftedKeys: yesterday.ledger.map((e) => e.key) });
    assert.equal(today.clariceDraftReplies.length, 0);
    assert.equal(today.clariceReplies[0].alreadyDrafted, true);
    const report = formatClariceRepliesReport(today.clariceReplies).join("\n");
    assert.doesNotMatch(report, /Rascunhar confirmação/);
    assert.match(report, /já rascunhada em passada anterior/);
    assert.match(report, /priority_optin/);
  });

  it("sem ledger (ou com outra chave) segue selecionando", () => {
    assert.equal(filterSubscriberReplies([capture]).clariceDraftReplies.length, 1);
    assert.equal(filterSubscriberReplies([capture], { clariceDraftedKeys: ["outra|x"] }).clariceDraftReplies.length, 1);
  });

  it("leitor que escreve de novo (data nova) volta a ser candidato", () => {
    const { ledger } = recordClariceDrafted([], [capture], ["t-quero"]);
    const again = { ...capture, date: "2026-12-10T09:00:00Z" };
    assert.equal(filterSubscriberReplies([again], { clariceDraftedKeys: ledger.map((e) => e.key) }).clariceDraftReplies.length, 1);
  });

  it("gravação não duplica chave e só registra as threads pedidas", () => {
    const other = { ...capture, thread_id: "t-outra", message_id: "m-outra" };
    const first = recordClariceDrafted([], [capture, other], ["t-quero", "t-ausente"]);
    assert.equal(first.ledger.length, 1);
    assert.deepEqual(first.missing, ["t-ausente"]);
    assert.equal(first.ledger[0].key, capturedReplyKey(capture));
    assert.equal(first.ledger[0].from, "ana@example.com");
    const second = recordClariceDrafted(first.ledger, [capture], ["t-quero"]);
    assert.equal(second.added, 0);
    assert.equal(second.ledger.length, 1);
  });

  it("CLI: --record-clarice-drafted grava e a passada seguinte exclui", () => {
    const dir = mkdtempSync(join(tmpdir(), "clarice-ledger-14764-"));
    const inPath = join(dir, "captured.json");
    const ledgerPath = join(dir, "sub", "drafted.json");
    const triageDir = join(dir, "triage");
    writeFileSync(inPath, JSON.stringify([capture]));
    // #17631: o filtro consulta Gmail e Kit quando a máquina tem credencial
    // (a do Google pode vir de `data/`); o filho não enxerga nenhuma.
    const env = {
      ...process.env,
      DIARIA_TEST_CREDENTIALS_PATH: join(dir, "sem-credencial.json"),
      KIT_API_KEY: "",
      KIT_CURSOS_API_KEY: "",
    };
    const rec = spawnSync(process.execPath, ["--import", "tsx", "scripts/filter-subscriber-replies.ts", "--in", inPath,
      "--record-clarice-drafted", ledgerPath, "--thread-ids", "t-quero"], { encoding: "utf8", env });
    assert.equal(rec.status, 0, rec.stderr);
    assert.ok(existsSync(ledgerPath));
    assert.equal(loadClariceDraftLedger(ledgerPath).length, 1);
    const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/filter-subscriber-replies.ts", "--in", inPath,
      "--clarice-drafted-ledger", ledgerPath, "--clarice-triage-dir", triageDir,
      "--clarice-db", join(dir, "sem-store.db")], { encoding: "utf8", env });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).clariceDraftReplies.length, 0);
    assert.match(run.stderr, /envios em lote pelo Gmail não coletados[^\n]*credenciais Google ausentes/);
    const noIds = spawnSync(process.execPath, ["--import", "tsx", "scripts/filter-subscriber-replies.ts", "--in", inPath,
      "--record-clarice-drafted", ledgerPath], { encoding: "utf8", env });
    assert.equal(noIds.status, 2);
  });

  it("procedimento manda gravar o ledger depois do rascunho", () => {
    const procedure = readFileSync("context/templates/clarice-quero-reply-procedure.md", "utf8");
    assert.match(procedure, /--record-clarice-drafted data\/clarice-replies\/drafted\.json --thread-ids/);
  });
});

describe("#14765 corpos sem Markdown da confirmação", () => {
  it("o template real sai sem sintaxe Markdown nos dois corpos", () => {
    assert.ok(findMarkdownResidue(template).length > 0, "o template de origem usa links Markdown");
    const r = renderClariceQueroReply(template, { displayFrom: capture.from });
    assert.deepEqual(findMarkdownResidue(r.body), []);
    assert.deepEqual(findMarkdownResidue(r.htmlBody), []);
    assert.doesNotMatch(r.body, /\[diar\.ia\.br\]\(/);
    assert.match(r.body, /^Olá, Ana!/);
    assert.match(r.body, /diar\.ia\.br \(https:\/\/diar\.ia\.br\)/);
    assert.match(r.body, /https:\/\/diar\.ia\.br\/\?utm_source=clarice&utm_campaign=prioridade/);
    assert.match(r.htmlBody, /<a href="https:\/\/www\.linkedin\.com\/in\/vjpixel\/">LinkedIn<\/a>/);
    assert.match(r.htmlBody, /<a href="https:\/\/diar\.ia\.br\/\?utm_source=clarice&amp;utm_campaign=prioridade">Quero receber/);
    assert.match(r.htmlBody, /<p>Um abraço,<br>\nPixel<\/p>/);
    assert.doesNotMatch(r.body + r.htmlBody, /\{nome\}/);
  });

  it("sem nome confiável a saudação fica 'Olá!'", () => {
    for (const from of ["ana@example.com", "<ana@example.com>", "\"ana@example.com\" <ana@example.com>", "J. <j@x.com>", "user123 <u@x.com>", undefined]) {
      assert.equal(firstNameFromDisplay(from), "", String(from));
    }
    assert.match(renderClariceQueroReply(template, { displayFrom: "ana@example.com" }).body, /^Olá!/);
    assert.equal(firstNameFromDisplay("\"MARIA José\" <m@x.com>"), "Maria");
    assert.equal(firstNameFromDisplay("João da Silva <j@x.com>"), "João");
  });

  it("nome entra escapado no HTML", () => {
    const r = renderClariceQueroReply(template, { name: "<b>X" });
    assert.match(r.htmlBody, /Olá, &lt;b&gt;X!/);
  });

  it("procedimento manda usar o script e os dois campos do create_draft", () => {
    const procedure = readFileSync("context/templates/clarice-quero-reply-procedure.md", "utf8");
    assert.match(procedure, /scripts\/render-clarice-quero-reply\.ts/);
    assert.match(procedure, /`body`.*`htmlBody`/);
    assert.doesNotMatch(procedure, /se necessário ao formato do conector/);
  });
});
