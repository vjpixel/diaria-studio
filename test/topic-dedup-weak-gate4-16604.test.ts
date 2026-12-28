/** #16604: o aviso de dedup fraco chega ao gate 4 (`/diaria-edicao` pula o gate 1). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkTopicDedupWeak, STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";
import { TOPIC_METHOD_FILENAME } from "../scripts/topic-cluster.ts";

function withEdition<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "topic-dedup-weak-"));
  try {
    mkdirSync(join(dir, "_internal"));
    writeFileSync(join(dir, "02-reviewed.md"), "texto\n", "utf8");
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("invariante topic-dedup-weak (#16604)", () => {
  for (const [label, content, warns] of [
    ["jaccard", '{"topic_method":"jaccard"}', true],
    ["agy", '{"topic_method":"agy"}', false],
    ["arquivo ausente", null, true],
    ["arquivo ilegível", "{", true],
  ] as const) {
    it(`${label}: ${warns ? "avisa" : "não avisa"}`, () => {
      withEdition((dir) => {
        if (content) writeFileSync(join(dir, "_internal", TOPIC_METHOD_FILENAME), content, "utf8");
        const out = checkTopicDedupWeak(dir);
        assert.equal(out.length, warns ? 1 : 0);
        if (warns) {
          assert.equal(out[0].severity, "warning");
          assert.match(out[0].message, /modo mais fraco/);
        }
      });
    });
  }

  it("está registrada no STAGE_4_RULES", () => {
    assert.ok(STAGE_4_RULES.some((r) => r.id === "topic-dedup-weak" && r.stage === 4));
  });

  // Na suíte o agy real é recusado: o CLI cai no Jaccard, sai 0 e diz isso no arquivo.
  it("o CLI do topic-cluster grava o método ao lado do --out", () => {
    withEdition((dir) => {
      const root = resolve(import.meta.dirname, "..");
      const inPath = join(dir, "_internal", "tmp-categorized.json");
      writeFileSync(inPath, JSON.stringify({ lancamento: [], radar: [{ url: "https://a.com/1", title: "Um assunto" }, { url: "https://b.com/2", title: "Tema diferente" }], use_melhor: [], video: [] }), "utf8");
      const r = spawnSync(
        process.execPath,
        [join(root, "node_modules/tsx/dist/cli.mjs"), join(root, "scripts/topic-cluster.ts"), "--in", inPath, "--out", join(dir, "_internal", "tmp-clustered.json")],
        { cwd: root, encoding: "utf8", timeout: 120000 },
      );
      assert.equal(r.status, 0, r.stderr?.slice(0, 400));
      const saved = JSON.parse(readFileSync(join(dir, "_internal", TOPIC_METHOD_FILENAME), "utf8"));
      assert.equal(saved.topic_method, "jaccard");
    });
  });
});
