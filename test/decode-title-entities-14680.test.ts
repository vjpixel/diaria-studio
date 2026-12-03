/**
 * #14680: títulos do pool chegavam com entidade HTML sem decodificar
 * (`24&#215;7` do Tecnoblog, `Google&#x27;s` do Substack) e iam literais para
 * o RADAR de `02-reviewed.md` (edição 261203).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeTextEntities, findHtmlEntityLeaks } from "../scripts/lib/decode-text-entities.ts";
import { flattenRunRecords } from "../scripts/assemble-research-pool.ts";
import { processResult } from "../scripts/fetch-websearch-batch.ts";
import { extractOgFromBody } from "../scripts/lib/extract-og.ts";
import { checkReviewedHtmlEntityLeak } from "../scripts/lib/invariant-checks/stage-4.ts";
import { STAGE_2_RULES } from "../scripts/lib/invariant-checks/stage-2.ts";

describe("decodeTextEntities (#14680)", () => {
  it("decodifica decimal, hex e nomeada", () => {
    assert.equal(decodeTextEntities("OpenAI libera agente 24&#215;7 para mais usuários"), "OpenAI libera agente 24×7 para mais usuários");
    assert.equal(decodeTextEntities("Import AI 483: Google&#x27;s self-healing datacenter"), "Import AI 483: Google's self-healing datacenter");
    assert.equal(decodeTextEntities("24&times;7 &amp; IA"), "24×7 & IA");
  });

  it("decodifica entidade duplamente escapada", () => {
    assert.equal(decodeTextEntities("24&amp;#215;7"), "24×7");
  });

  it("não apaga nomeada desconhecida e não mexe em texto sem entidade", () => {
    assert.equal(decodeTextEntities("P&D;"), "P&D;");
    assert.equal(decodeTextEntities("AT&T lança IA"), "AT&T lança IA");
    assert.equal(decodeTextEntities(""), "");
  });
});

describe("ingestão decodifica o título (#14680)", () => {
  it("assemble-research-pool decodifica title de qualquer run", () => {
    const pool = flattenRunRecords([
      {
        source: "Tecnoblog",
        status: "ok",
        articles: [{ url: "https://tecnoblog.net/x", title: "OpenAI libera agente 24&#215;7", summary: "s &#215;" }],
      },
    ]);
    assert.equal(pool[0].title, "OpenAI libera agente 24×7");
    // demais campos seguem verbatim (#4955)
    assert.equal(pool[0].summary, "s &#215;");
  });

  it("fetch-websearch-batch decodifica título e snippet da Brave", () => {
    const r = processResult(
      {
        url: "https://importai.substack.com/p/import-ai-483",
        title: "Import AI 483: <strong>Google</strong>&#x27;s self-healing datacenter",
        description: "AI news &#x27;agents&#x27;",
      },
      "Import AI",
      "2026-01-01",
    );
    assert.ok(r.kept);
    assert.equal(r.kept.title, "Import AI 483: Google's self-healing datacenter");
    assert.equal(r.kept.summary, "AI news 'agents'");
  });

  it("extract-og decodifica entidade hex no og:title", () => {
    const og = extractOgFromBody(`<meta property="og:title" content="Google&#x27;s datacenter 24&#215;7">`);
    assert.equal(og.title, "Google's datacenter 24×7");
  });
});

describe("invariante reviewed-html-entity-leak (#14680)", () => {
  it("acusa entidade no título do RADAR e ignora a URL do link", () => {
    const md = [
      "RADAR",
      "",
      "[OpenAI libera agente 24&#215;7 para mais usuários](https://tecnoblog.net/a?x=1&amp;y=2)",
      "Resumo limpo.",
      "",
      "[Título limpo](https://exemplo.com/?a=1&amp;b=2)",
    ].join("\n");
    const hits = findHtmlEntityLeaks(md);
    assert.deepEqual(hits, [{ line: 3, entity: "&#215;" }]);
  });

  it("checkReviewedHtmlEntityLeak lê 02-reviewed.md e emite warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "e14680-"));
    writeFileSync(join(dir, "02-reviewed.md"), "[Google&#x27;s datacenter](https://x.com)\n");
    const v = checkReviewedHtmlEntityLeak(dir);
    assert.equal(v.length, 1);
    assert.equal(v[0].rule, "reviewed-html-entity-leak");
    assert.equal(v[0].severity, "warning");
    assert.equal(v[0].line, 1);
  });

  it("sem entidade, sem violação; regra registrada no Stage 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "e14680-"));
    writeFileSync(join(dir, "02-reviewed.md"), "[OpenAI libera agente 24×7](https://x.com)\n");
    assert.deepEqual(checkReviewedHtmlEntityLeak(dir), []);
    assert.ok(STAGE_2_RULES.some((r) => r.id === "reviewed-html-entity-leak"));
  });
});
