/**
 * test/edition-date-15128.test.ts (#15128)
 *
 * A data default de edição vem de script determinístico em BRT. O cenário do
 * bug: entre 21h e 00h BRT o dia UTC já virou, e o D+1 calculado sobre a data
 * UTC sai D+2 (08/12/2026 ~21h BRT ofereceu 261210 em vez de 261209).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  bannerFor,
  parseEditionDateArgs,
  renderEditionDate,
} from "../scripts/edition-date.ts";
import { todayEditionDate, nextEditionDate } from "../scripts/lib/next-edition-date.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** D+1 ingênuo calculado sobre o dia UTC — o erro que a issue relata. */
function naiveUtcTomorrow(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return d.toISOString().slice(2, 10).replace(/-/g, "");
}

describe("janela 21h-00h BRT (#15128)", () => {
  // 08/12/2026 em BRT, de 21:00 a 23:59 = 09/12 00:00Z a 02:59Z
  const window = [
    "2026-12-09T00:00:00Z", // 21:00 BRT
    "2026-12-09T00:01:00Z", // 21:01 BRT (incidente)
    "2026-12-09T01:30:00Z", // 22:30 BRT
    "2026-12-09T02:59:59Z", // 23:59:59 BRT
  ];
  for (const iso of window) {
    it(`${iso}: D+1 é 261209 e hoje é 261208`, () => {
      const now = new Date(iso);
      assert.equal(nextEditionDate(now), "261209");
      assert.equal(todayEditionDate(now), "261208");
      // o cálculo em UTC erraria aqui — prova que o teste discrimina
      assert.equal(naiveUtcTomorrow(now), "261210");
    });
  }

  it("20:59 BRT (antes da janela): UTC e BRT concordam", () => {
    const now = new Date("2026-12-08T23:59:00Z");
    assert.equal(nextEditionDate(now), "261209");
    assert.equal(naiveUtcTomorrow(now), "261209");
  });

  it("00:00 BRT (fim da janela): o dia BRT vira", () => {
    const now = new Date("2026-12-09T03:00:00Z");
    assert.equal(todayEditionDate(now), "261209");
    assert.equal(nextEditionDate(now), "261210");
  });

  it("virada de ano dentro da janela: 31/12 22h BRT → D+1 270101", () => {
    const now = new Date("2027-01-01T01:00:00Z");
    assert.equal(todayEditionDate(now), "261231");
    assert.equal(nextEditionDate(now), "270101");
  });
});

describe("edition-date CLI (#15128)", () => {
  const incident = new Date("2026-12-09T00:01:00Z");

  it("default imprime D+1 BRT", () => {
    const a = parseEditionDateArgs([], incident);
    assert.ok(!("error" in a));
    assert.equal(renderEditionDate(a), "261209");
  });

  it("--today, --banner e --json", () => {
    const t = parseEditionDateArgs(["--today"], incident);
    assert.ok(!("error" in t));
    assert.equal(renderEditionDate(t), "261208");

    const b = parseEditionDateArgs(["--banner"], incident);
    assert.ok(!("error" in b));
    assert.equal(renderEditionDate(b), bannerFor("261209"));
    assert.match(renderEditionDate(b), /^Data não informada — assumindo 261209 \(D\+1\)\./);

    const j = parseEditionDateArgs(["--json"], incident);
    assert.ok(!("error" in j));
    assert.deepEqual(JSON.parse(renderEditionDate(j)), {
      tomorrow: "261209",
      today: "261208",
      now_brt: "2026-12-08 21:01",
    });
  });

  it("--now injeta o instante; argumentos inválidos dão erro", () => {
    const a = parseEditionDateArgs(["--now", "2026-12-09T02:00:00Z"]);
    assert.ok(!("error" in a));
    assert.equal(renderEditionDate(a), "261209");
    assert.ok("error" in parseEditionDateArgs(["--now", "ontem"]));
    assert.ok("error" in parseEditionDateArgs(["--now"]));
    assert.ok("error" in parseEditionDateArgs(["--xyz"]));
    assert.ok("error" in parseEditionDateArgs(["--today", "--json"]));
  });

  it("processo real: --now na janela devolve 261209 independente do TZ da máquina", () => {
    for (const tz of ["UTC", "America/Sao_Paulo", "Asia/Tokyo"]) {
      const out = execFileSync(
        process.execPath,
        ["--import", "tsx", join(ROOT, "scripts/edition-date.ts"), "--now", "2026-12-09T00:01:00Z"],
        { encoding: "utf8", env: { ...process.env, TZ: tz } },
      );
      assert.equal(out.trim(), "261209", `TZ=${tz}`);
    }
  });
});
