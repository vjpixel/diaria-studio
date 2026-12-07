import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyReply, unwrapSoftLineBreaks, type ReplyMessage } from "../scripts/lib/clarice-replies-classify.ts";
import { openClariceDb } from "../scripts/lib/clarice-db.ts";
import { recordQueroOptins, selectQueroOptins, main } from "../scripts/clarice-quero-optin.ts";
import { filterSubscriberReplies } from "../scripts/filter-subscriber-replies.ts";

const msg = (body: string): ReplyMessage => ({
  message_id: "m1",
  thread_id: "t1",
  from: "leitor@example.com",
  subject: "Re: Notícias do mês sobre IA: Anthropic vai à bolsa",
  date: "2026-12-04T10:00:00Z",
  body,
});

describe("#15024 quebra de linha dura do text/plain não esconde o pedido", () => {
  it("exclusão de dados com a quebra real do e-mail (caso de 04/11) segue data_deletion", () => {
    const c = classifyReply(msg("Favor deletar meu contato de todos os\nseus bancos de dados.\n"));
    assert.equal(c.kind, "saida");
    assert.equal(c.data_deletion, true);
    assert.equal(c.reason, "pedido de exclusão de dados (LGPD)");
  });

  it("saída com quebra no meio de 'não quero mais receber' (caso de 04/12) não fica ambíguo", () => {
    const body =
      "Gostaria de saber onde fica o link onde eu possa dizer que eu não quero mais\nreceber seus email. Obrigado";
    const c = classifyReply(msg(body));
    assert.equal(c.kind, "saida");
    assert.equal(c.data_deletion, false);
  });

  it("CRLF também é juntado", () => {
    const c = classifyReply(msg("Favor deletar meu contato de todos os\r\nseus bancos de dados."));
    assert.equal(c.data_deletion, true);
  });

  it("parágrafo (linha em branco) continua separando as frases", () => {
    assert.equal(unwrapSoftLineBreaks("a b\nc\n\nd\ne"), "a b c\n\nd e");
    assert.equal(unwrapSoftLineBreaks("a\n  \n\nb"), "a\n\nb");
  });

  it("'quero' curto em duas linhas segue quero", () => {
    assert.equal(classifyReply(msg("Eu\nquero")).kind, "quero");
    assert.equal(classifyReply(msg("Sim\nObrigado")).kind, "quero");
  });
});

const capture = (thread: string, from: string, body: string) => ({
  thread_id: thread,
  message_id: `m-${thread}`,
  from,
  to: "pixel@diar.ia.br",
  subject: "Re: Notícias do mês sobre IA: Anthropic vai à bolsa",
  date: "2026-12-07T15:53:00Z",
  body,
});

describe("#15022 o quero rascunhado sai com priority_optin gravado", () => {
  const quero = capture("t-quero", "Gilberto <gilberto@example.com>", "Quero");
  const saida = capture("t-saida", "Outro <outro@example.com>", "Quero sair da lista");

  it("item quero de clariceDraftReplies resulta em opt-in gravado no store", () => {
    const pass = [quero, saida];
    const draftIds = filterSubscriberReplies(pass).clariceDraftReplies.map((r) => r.thread_id!);
    assert.deepEqual(draftIds, ["t-quero"]);
    const db = openClariceDb(":memory:");
    const r = recordQueroOptins(db, pass, draftIds, "2026-12-07T20:00:00Z");
    assert.deepEqual(r.recorded, [{ thread_id: "t-quero", email: "gilberto@example.com", stored_as: "gilberto@example.com" }]);
    assert.deepEqual(r.missing, []);
    const rows = db.prepare("SELECT email FROM priority_optin").all() as Array<{ email: string }>;
    assert.deepEqual(rows.map((x) => x.email), ["gilberto@example.com"]);
    db.close();
  });

  it("thread pedida que não é quero nunca ganha opt-in; ausente vai para missing", () => {
    const db = openClariceDb(":memory:");
    const r = recordQueroOptins(db, [quero, saida], ["t-saida", "t-nada"], "2026-12-07T20:00:00Z");
    assert.deepEqual(r.recorded, []);
    assert.deepEqual(r.refused.map((x) => [x.thread_id, x.kind]), [["t-saida", "saida"]]);
    assert.deepEqual(r.missing, ["t-nada"]);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM priority_optin").get() as { n: number }).n, 0);
    db.close();
  });

  it("idempotente: gravar duas vezes não duplica e segue em recorded", () => {
    const db = openClariceDb(":memory:");
    recordQueroOptins(db, [quero], ["t-quero"], "2026-12-07T20:00:00Z");
    const again = recordQueroOptins(db, [quero], ["t-quero"], "2026-12-08T20:00:00Z");
    assert.equal(again.recorded.length, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM priority_optin").get() as { n: number }).n, 1);
    db.close();
  });

  it("selectQueroOptins deduplica ids pedidos", () => {
    const replies = filterSubscriberReplies([quero]).clariceReplies;
    assert.equal(selectQueroOptins(replies, ["t-quero", "t-quero"]).quero.length, 1);
  });

  it("CLI: grava no --db temporário e sai 1 quando alguma thread é recusada", () => {
    const dir = mkdtempSync(join(tmpdir(), "clarice-quero-optin-"));
    const inPath = join(dir, "pass.json");
    const dbPath = join(dir, "clarice.db");
    writeFileSync(inPath, JSON.stringify([quero, saida]));
    const log = console.log;
    const err = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      assert.equal(main(["--in", inPath, "--thread-ids", "t-quero", "--db", dbPath]), 0);
      assert.equal(main(["--in", inPath, "--thread-ids", "t-quero,t-saida", "--db", dbPath]), 1);
      assert.equal(main(["--in", inPath]), 2);
    } finally {
      console.log = log;
      console.error = err;
    }
    const db = openClariceDb(dbPath);
    const rows = db.prepare("SELECT email FROM priority_optin").all() as Array<{ email: string }>;
    assert.deepEqual(rows.map((x) => x.email), ["gilberto@example.com"]);
    db.close();
  });
});
