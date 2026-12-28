/**
 * #13964: em `--no-gates`, item de pool sem texto lido é descartado (com aviso)
 * em vez de parar a edição; link do inbox fica; destaque não lido para.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropUnreadPoolItems } from "../scripts/drop-unread-pool-items.ts";
import { checkSourceNotRead, readSourceNotReadAcks } from "../scripts/lib/diaria/source-readability.ts";

const LONG = "Um resumo de verdade, com o fato, quem fez, quanto e por que importa para o leitor.";
const D1 = "https://ex.com/d1";
const SHORT = "https://ex.com/curto";
const INBOX = "https://ex.com/inbox";
const OK = "https://ex.com/lido";

function setup(d1Summary = LONG): string {
  const ed = mkdtempSync(join(tmpdir(), "drop-13964-"));
  mkdirSync(join(ed, "_internal"));
  writeFileSync(
    join(ed, "_internal", "01-approved.json"),
    JSON.stringify({
      highlights: [{ rank: 1, url: D1, article: { url: D1, title: "d1", summary: d1Summary } }],
      radar: [
        { url: SHORT, title: "Curto", summary: "Curto." },
        { url: INBOX, title: "Do editor", summary: "Curto.", editor_submitted: true },
        { url: OK, title: "Lido", summary: LONG },
      ],
    }),
  );
  const item = (title: string, url: string) => [`**[${title}](${url})**  `, "Descrição do item.", ""];
  writeFileSync(
    join(ed, "02-reviewed.md"),
    [
      "**DESTAQUE 1 | X**",
      "",
      `[d1](${D1})`,
      "",
      "---",
      "",
      "**📡 RADAR**",
      "",
      ...item("Curto", SHORT),
      ...item("Do editor", INBOX),
      ...item("Lido", OK),
      "---",
      "",
    ].join("\n"),
  );
  return ed;
}

const read = (ed: string) => readFileSync(join(ed, "02-reviewed.md"), "utf8");

describe("drop-unread-pool-items (#13964)", () => {
  it("descarta o item de pool não lido, mantém o do inbox e o gate não bloqueia", () => {
    const ed = setup();
    try {
      const approvedBefore = readFileSync(join(ed, "_internal", "01-approved.json"), "utf8");
      const r = dropUnreadPoolItems(ed);
      assert.equal(r.halt, false);
      assert.deepEqual(r.dropped.map((d) => d.url), [SHORT]);
      assert.deepEqual(r.kept_inbox.map((d) => d.url), [INBOX]);
      assert.deepEqual(r.failed, []);
      assert.ok(!read(ed).includes(SHORT));
      assert.ok(read(ed).includes(INBOX) && read(ed).includes(OK));
      assert.equal(readFileSync(join(ed, "_internal", "01-approved.json"), "utf8"), approvedBefore);
      assert.equal(readSourceNotReadAcks(join(ed, "_internal")).get(INBOX)?.auto, true);

      const v = checkSourceNotRead(ed);
      assert.ok(v.every((x) => x.severity === "warning"));
      const msg = v.map((x) => x.message).join("\n");
      assert.match(msg, /descartado\(s\).*"Curto"/);
      assert.match(msg, /\[mantido sem editor: link enviado pelo editor/);

      // Segunda rodada: nada muda e o aviso do descarte permanece.
      assert.deepEqual(dropUnreadPoolItems(ed).dropped, []);
      assert.match(checkSourceNotRead(ed)[0].message, /"Curto"/);
    } finally {
      rmSync(ed, { recursive: true, force: true });
    }
  });

  it("fonte equivalente vigente libera o destaque; no_candidate continua parando", () => {
    const ed = setup("Curto.");
    try {
      const log = (...actions: string[]) =>
        writeFileSync(
          join(ed, "_internal", "02-unreadable-highlights.json"),
          // URL com barra final: a comparação é por urlKey.
          JSON.stringify({ events: actions.map((action) => ({ action, destaque: 1, url: `${D1}/`, reason: "403" })) }),
        );
      log("equivalent_source", "no_candidate");
      assert.equal(dropUnreadPoolItems(ed).halt, true);
      log("equivalent_source");
      const r = dropUnreadPoolItems(ed);
      assert.equal(r.halt, false);
      assert.deepEqual(r.unread_highlights, []);
    } finally {
      rmSync(ed, { recursive: true, force: true });
    }
  });

  it("destaque não lido para a edição sem alterar nada", () => {
    const ed = setup("Curto.");
    try {
      const before = read(ed);
      const r = dropUnreadPoolItems(ed);
      assert.equal(r.halt, true);
      assert.deepEqual(r.unread_highlights.map((d) => d.url), [D1]);
      assert.equal(read(ed), before);
      assert.equal(readSourceNotReadAcks(join(ed, "_internal")).size, 0);
    } finally {
      rmSync(ed, { recursive: true, force: true });
    }
  });
});
