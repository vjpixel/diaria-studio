import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { buildScheduleTable, renderScheduleTableMarkdown } from "../scripts/lib/diaria/publish-schedule-table.ts";
import { markNoVideo } from "../scripts/lib/diaria/d1-no-video.ts";

const ROOT = join(import.meta.dirname, "..");
const REAL_CONFIG = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
const PLATFORMS = ["linkedin", "facebook", "instagram", "threads", "twitter"];
const social = {
  posts: PLATFORMS.flatMap((p) =>
    Object.entries({ um: "07:00", d1: "11:00", d2: "15:00", d3: "19:00" }).map(([d, hhmm]) => ({
      platform: p, destaque: d, status: "scheduled", scheduled_at: `2026-11-11T${hhmm}:00-03:00`,
    })),
  ),
};

describe("#15056 tabela de horários em edição sem vídeo", () => {
  it("sem noVideo: vertical previsto e aviso D1 11:00 × vertical 12:00 (comportamento de antes)", () => {
    const t = buildScheduleTable({ aammdd: "261111", config: REAL_CONFIG, social, shorts: null });
    assert.match(renderScheduleTableMarkdown(t), /\(previsto\)/);
    assert.ok(t.warnings.some((w) => /Vertical/.test(w)));
  });

  it("noVideo: nenhuma célula previsto/Parte B e nenhum aviso de espaçamento com o vertical", () => {
    const t = buildScheduleTable({ aammdd: "261111", config: REAL_CONFIG, social, shorts: null, noVideo: true });
    const md = renderScheduleTableMarkdown(t);
    assert.doesNotMatch(md, /previsto|Parte B/);
    assert.ok(t.rows.every((r) => r.cells.vertical.text === "—"));
    assert.equal(t.warnings.filter((w) => /Vertical/.test(w)).length, 0);
  });

  it("noVideo não apaga destino do vertical já registrado", () => {
    const t = buildScheduleTable({
      aammdd: "261111", config: REAL_CONFIG, social: null, noVideo: true,
      shorts: { aammdd: "261111", entries: [{ destination: "x", status: "published", id: "b1", at: "2026-11-11T15:00:00Z" }] },
    });
    assert.equal(t.rows.find((r) => r.label === "X")?.cells.vertical.text, "12:00");
  });

  it("CLI lê o marcador _internal/no-video.json da edição", () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-15056-"));
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "_internal", "06-social-published.json"), JSON.stringify(social));
    const run = () =>
      spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "publish-schedule-table.ts"), "261111", "--edition-dir", dir, "--json"], {
        cwd: ROOT, encoding: "utf8",
      });
    const before = run();
    assert.equal(before.status, 1, before.stderr);
    markNoVideo(dir, "teste #15056");
    const after = run();
    assert.equal(after.status, 0, after.stderr);
    const table = JSON.parse(after.stdout);
    assert.ok(table.rows.every((r: { cells: { vertical: { text: string } } }) => r.cells.vertical.text === "—"));
  });
});
