/**
 * #17223: o snippet do diálogo lê o editor do post, não o último contenteditable.
 * #17224: o prompt da task de conferência usa o checkout da máquina que a criou.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FEED_EMPTY_READS_WARN, FEED_MENTION_DOM_SNIPPET } from "../scripts/lib/linkedin-feed-mention-audit.ts";
import { buildPostPublishTaskSpec, POSTPUBLISH_TASK_PLAYBOOK } from "../scripts/lib/linkedin-weekly-postpublish.ts";
import { feedPostPath } from "../scripts/lib/weekly-feed-post-review.ts";
import { runMentionAudit } from "../scripts/weekly-feed-post-mention-audit.ts";

const el = (innerText: string, cls = "") => ({ innerText, cls, querySelectorAll: () => [] as unknown[] });

function runSnippet(editables: ReturnType<typeof el>[]): { text?: string; error?: string } {
  const doc = {
    querySelectorAll: (sel: string) => (sel.includes(".ql-editor") ? editables.filter((e) => e.cls === "ql-editor") : editables),
  };
  return JSON.parse(new Function("document", "location", `return ${FEED_MENTION_DOM_SNIPPET}`)(doc, { href: "https://www.linkedin.com/" }));
}

describe("#17223: editor do post no diálogo", () => {
  it("dois editáveis, o último vazio: lê o que tem o texto", () => {
    assert.equal(runSnippet([el("texto do post"), el("")]).text, "texto do post");
  });

  it("prefere o .ql-editor, mesmo com outro editável com texto depois", () => {
    assert.equal(runSnippet([el("texto do post", "ql-editor"), el("título auxiliar")]).text, "texto do post");
  });

  it("só editáveis vazios: devolve texto vazio, não erro de diálogo fechado", () => {
    const r = runSnippet([el(""), el("  \n")]);
    assert.equal(r.error, undefined);
    assert.equal(r.text?.trim(), "");
  });

  it("campo vazio em leituras seguidas vira AVISO; leitura antiga ou com texto reinicia a contagem", () => {
    const dir = mkdtempSync(join(tmpdir(), "empty-17223-"));
    try {
      mkdirSync(join(dir, "_internal"), { recursive: true });
      const source = "A frase mais longa do post da semana sobre agentes.\nSiga a @diar.ia.br";
      writeFileSync(feedPostPath(dir), source);
      const dom = join(dir, "dom-17223.json");
      const target = { name: "diar.ia.br", urn: null };
      const read = (text: string, iso: string) => {
        writeFileSync(dom, JSON.stringify({ origin: "dialog", text, anchors: [], mentions: [] }));
        return runMentionAudit({ cycleDir: dir, domJsonPath: dom, target, now: new Date(iso) });
      };
      for (let i = 1; i <= FEED_EMPTY_READS_WARN; i++) {
        const r = read("", `2026-12-27T12:00:${String(i * 10).padStart(2, "0")}Z`);
        assert.deepEqual([r.ok, r.status, r.emptyReads], [false, "empty-field", i]);
        assert.equal(r.message.startsWith("AVISO:"), i >= FEED_EMPTY_READS_WARN);
      }
      assert.equal(read("", "2026-12-27T14:00:00Z").emptyReads, 1);
      assert.equal(read(source, "2026-12-27T14:00:10Z").status, "plain-text");
      assert.equal(read("", "2026-12-27T14:00:20Z").emptyReads, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#17224: checkout no prompt da task", () => {
  const base = { cycle: "26w52", publishMonday: "261228", publishTime: "10:00" };

  it("usa o caminho Windows injetado, com o roteiro em barra invertida", () => {
    const { prompt } = buildPostPublishTaskSpec({ ...base, checkoutDir: "D:\\zen\\diaria" });
    assert.ok(prompt.includes("Trabalhe no checkout D:\\zen\\diaria ("));
    assert.ok(prompt.includes(POSTPUBLISH_TASK_PLAYBOOK.replace(/\//g, "\\")));
    assert.ok(!prompt.includes("vjpix"));
  });

  it("caminho POSIX mantém o roteiro com barra normal", () => {
    const { prompt } = buildPostPublishTaskSpec({ ...base, checkoutDir: "/srv/diaria" });
    assert.ok(prompt.includes("Trabalhe no checkout /srv/diaria ("));
    assert.ok(prompt.includes(POSTPUBLISH_TASK_PLAYBOOK));
  });
});
