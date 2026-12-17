/**
 * #15934 — placar do É IA? reatualizado perto do envio.
 * Cenário real da 261218: Stage 1 gravou 16/35 (46%) às 14:45 BRT; às 16:27
 * eram 18/41 (44%). O 02-reviewed.md e o JSON têm que acompanhar.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyPrevResultLine,
  describePollAsOf,
  refreshEiaPollStats,
} from "../scripts/lib/eia-poll-refresh.ts";
import { buildPrevResultLine, PREV_RESULT_LINE_PREFIX } from "../scripts/eia-compose.ts";
import { resolvePrevResultLine } from "../scripts/lib/newsletter-parse.ts";

const mk = (fetch: (e: string) => Promise<ReturnType<typeof stats>>) => ({
  fetch,
  buildLine: buildPrevResultLine,
  linePrefix: PREV_RESULT_LINE_PREFIX,
});

const REVIEWED = `**É IA?**

Foto teste. [Autor](https://example.com/a) / CC.

Resultado da última edição: 46% das pessoas acertaram.

**DESTAQUE 1 | LANÇAMENTO**

Corpo.
`;

function stats(pct: number, total: number, fetchedAt: string) {
  return {
    edition: "261217",
    total_responses: total,
    correct_responses: Math.round((pct / 100) * total),
    pct_correct: pct,
    correct_choice: "A",
    below_threshold: total < 5,
    source: "poll-worker",
    fetched_at: fetchedAt,
  };
}

function setup(reviewed = REVIEWED) {
  const dir = mkdtempSync(join(tmpdir(), "eia-refresh-15934-"));
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(
    join(dir, "_internal/04-eia-poll-stats.json"),
    JSON.stringify(stats(46, 35, "2026-12-17T17:45:00.000Z")),
  );
  writeFileSync(join(dir, "02-reviewed.md"), reviewed);
  return dir;
}

describe("refreshEiaPollStats (#15934)", () => {
  it("46% às 14:45 vira 44% às 16:27: JSON, 02-reviewed.md e HTML (via resolvePrevResultLine) acompanham", async () => {
    const dir = setup();
    const r = await refreshEiaPollStats(dir, mk(async () => stats(44, 41, "2026-12-17T19:27:00.000Z")));
    assert.equal(r.status, "refreshed");
    assert.equal(r.line_changed, true);
    assert.deepEqual(r.md_updated, ["02-reviewed.md"]);
    assert.equal(r.as_of, "votos até 16:27 BRT de 17/12");
    const md = readFileSync(join(dir, "02-reviewed.md"), "utf8");
    assert.match(md, /Resultado da última edição: 44% das pessoas acertaram\./);
    assert.doesNotMatch(md, /46%/);
    const json = JSON.parse(readFileSync(join(dir, "_internal/04-eia-poll-stats.json"), "utf8"));
    assert.equal(json.total_responses, 41);
    // o render do HTML lê o JSON
    assert.equal(
      resolvePrevResultLine("Resultado da última edição: 46% das pessoas acertaram.", dir),
      "Resultado da última edição: 44% das pessoas acertaram.",
    );
  });

  it("fetch falho (total 0) não apaga o placar que já tinha votos", async () => {
    const dir = setup();
    const r = await refreshEiaPollStats(dir, mk(async () => stats(0, 0, "2026-12-17T21:00:00.000Z")));
    assert.equal(r.status, "kept_old_fetch_failed");
    assert.equal(r.line_changed, false);
    assert.match(readFileSync(join(dir, "02-reviewed.md"), "utf8"), /46%/);
    const json = JSON.parse(readFileSync(join(dir, "_internal/04-eia-poll-stats.json"), "utf8"));
    assert.equal(json.total_responses, 35);
  });

  it("mesmo número: JSON regravado, linha igual, line_changed false", async () => {
    const dir = setup();
    const r = await refreshEiaPollStats(dir, mk(async () => stats(46, 35, "2026-12-17T20:00:00.000Z")));
    assert.equal(r.status, "refreshed");
    assert.equal(r.line_changed, false);
    assert.deepEqual(r.md_updated, []);
  });

  it("sem JSON do Stage 1: pula sem tocar em nada", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eia-refresh-15934-"));
    writeFileSync(join(dir, "02-reviewed.md"), REVIEWED);
    const r = await refreshEiaPollStats(dir, mk(async () => {
      throw new Error("não deveria buscar");
    }));
    assert.equal(r.status, "skipped_no_stats");
  });
});

describe("applyPrevResultLine (#15934)", () => {
  const L = "Resultado da última edição: 44% das pessoas acertaram.";
  it("sem a linha (placar abaixo do piso no Stage 1): insere depois do crédito", () => {
    const md = "**É IA?**\n\nFoto. [A](https://x.com) / CC.\n\n**DESTAQUE 1 | X**\n";
    const r = applyPrevResultLine(md, L, PREV_RESULT_LINE_PREFIX);
    assert.equal(r.changed, true);
    assert.equal(r.md, `**É IA?**\n\nFoto. [A](https://x.com) / CC.\n\n${L}\n\n**DESTAQUE 1 | X**\n`);
  });
  it("sem bloco É IA?: não mexe", () => {
    const r = applyPrevResultLine("**DESTAQUE 1**\n", L, PREV_RESULT_LINE_PREFIX);
    assert.equal(r.changed, false);
  });
});

describe("describePollAsOf", () => {
  it("UTC vira BRT e inválido vira undefined", () => {
    assert.equal(describePollAsOf("2026-12-18T01:30:00Z"), "votos até 22:30 BRT de 17/12");
    assert.equal(describePollAsOf("lixo"), undefined);
    assert.equal(describePollAsOf(undefined), undefined);
  });
});
