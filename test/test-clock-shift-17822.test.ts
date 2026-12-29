/**
 * #17822 — relógio adiantado na suíte: chega aos processos de teste e aos
 * netos, desloca arquivos junto e faz um teste com data vencida falhar.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { suiteChildEnv } from "../scripts/run-tests.ts";
import { CLOCK_OFFSET_ENV, parseClockOffsetMs } from "../scripts/lib/test-suite-preload.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const DAY = 86_400_000;
/** Relógio real, também quando este arquivo roda no adiantado. */
const realNow = () => Date.now() - parseClockOffsetMs(process.env[CLOCK_OFFSET_ENV]);

/** Roda `code` num filho com o ambiente da suíte e o deslocamento dado. */
function run(code: string, days: string) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...suiteChildEnv(), [CLOCK_OFFSET_ENV]: days },
  });
}

const PROBE = `
  import { statSync, utimesSync, writeFileSync, promises } from "node:fs";
  import { execFileSync } from "node:child_process";
  const file = process.env.PROBE_FILE;
  writeFileSync(file, "x");
  const age = Date.now() - statSync(file).mtimeMs;
  const asyncAge = Date.now() - (await promises.stat(file)).mtime.getTime();
  const bigAge = Date.now() - Number(statSync(file, { bigint: true }).mtimeMs);
  const handle = await promises.open(file);
  const handleAge = Date.now() - (await handle.stat()).mtimeMs;
  await handle.close();
  const set = new Date("2020-05-05T00:00:00Z");
  utimesSync(file, set, set);
  const fixed = statSync(file).mtime.toISOString();
  const hourAgo = new Date(Date.now() - 3_600_000 * 3);
  utimesSync(file, hourAgo, hourAgo);
  const child = execFileSync(process.execPath, ["-e", "process.stdout.write(String(Date.now()))"], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  console.log(JSON.stringify({
    now: Date.now(), ctor: new Date().getTime(), text: Date(), explicit: new Date(0).getTime(),
    isDate: statSync(file).mtime instanceof Date, roundTrip: fixed, threeHours: Date.now() - statSync(file).mtimeMs,
    age, asyncAge, bigAge, handleAge, child: Number(child),
  }));
`;

describe("#17822 relógio adiantado", () => {
  it("desloca Date, horários de arquivo e o neto criado com env próprio", () => {
    const dir = mkdtempSync(join(tmpdir(), "clock-17822-"));
    try {
      process.env.PROBE_FILE = join(dir, "f");
      const before = realNow();
      const res = run(PROBE, "30");
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      for (const key of ["now", "ctor", "child"]) {
        assert.ok(Math.abs(out[key] - before - 30 * DAY) < 60_000, `${key} não está 30 dias à frente`);
      }
      assert.ok(Math.abs(new Date(out.text).getTime() - before - 30 * DAY) < 60_000);
      assert.equal(out.explicit, 0);
      assert.equal(out.isDate, true);
      assert.equal(out.roundTrip, "2020-05-05T00:00:00.000Z");
      assert.ok(Math.abs(out.threeHours - 3 * 3_600_000) < 60_000, `threeHours=${out.threeHours}`);
      for (const key of ["age", "asyncAge", "bigAge", "handleAge"]) assert.ok(Math.abs(out[key]) < 60_000, `${key}=${out[key]}`);
    } finally {
      delete process.env.PROBE_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falha plantada: passa no relógio real e falha no adiantado", () => {
    const env = { ...suiteChildEnv(), DIARIA_CLOCK_PLANT_BEFORE: String(realNow() + 7 * DAY) };
    const planted = (days: string) =>
      spawnSync(process.execPath, ["--import", "tsx", "--test", "test/clock-shift-planted-17822.test.ts"], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...env, [CLOCK_OFFSET_ENV]: days },
      });
    const real = planted("0");
    assert.equal(real.status, 0, real.stdout + real.stderr);
    const shifted = planted("30");
    assert.notEqual(shifted.status, 0, shifted.stdout);
    assert.match(shifted.stdout, /falha plantada/);
  });

  it("deslocamento ilegível é erro, não relógio real", () => {
    assert.equal(parseClockOffsetMs(undefined), 0);
    assert.equal(parseClockOffsetMs("30"), 30 * DAY);
    assert.equal(parseClockOffsetMs("0"), 0);
    assert.throws(() => parseClockOffsetMs("trinta"));
  });
});
