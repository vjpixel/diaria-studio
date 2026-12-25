/**
 * #16379: o Chrome do Puppeteer sobe com sandbox; `--no-sandbox` só por variável.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromeLaunchOptions, SYSTEM_CHROME_PATH } from "../scripts/lib/chrome-launch.ts";

const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const present = (p: string) => p === SYSTEM_CHROME_PATH;
const absent = () => false;

describe("chromeLaunchOptions (#16379)", () => {
  it("com o Chrome do sistema, usa o binário e não desliga o sandbox", () => {
    assert.deepEqual(chromeLaunchOptions({}, present), { executablePath: SYSTEM_CHROME_PATH, args: [] });
  });
  it("sem o Chrome do sistema, fica o binário do Puppeteer, também com sandbox", () => {
    assert.deepEqual(chromeLaunchOptions({}, absent), { args: [] });
  });
  it("PUPPETEER_EXECUTABLE_PATH não é anulada", () => {
    assert.deepEqual(chromeLaunchOptions({ PUPPETEER_EXECUTABLE_PATH: "/x/chrome" }, present), { args: [] });
  });
  it("só DIARIA_CHROME_NO_SANDBOX=1 desliga o sandbox", () => {
    assert.ok(chromeLaunchOptions({ DIARIA_CHROME_NO_SANDBOX: "1" }, absent).args.includes("--no-sandbox"));
    for (const value of ["", "0", "false"]) {
      assert.deepEqual(chromeLaunchOptions({ DIARIA_CHROME_NO_SANDBOX: value }, absent).args, [], value);
    }
  });
});

describe("nenhum launch desliga o sandbox por conta própria (#16379)", () => {
  const files = (readdirSync(SCRIPTS, { recursive: true }) as string[]).filter((f) => /\.(ts|mjs|js)$/.test(f));
  const read = (f: string) => readFileSync(join(SCRIPTS, f), "utf8");
  const posix = (f: string) => f.replaceAll("\\", "/");

  it("a opção só aparece entre aspas em lib/chrome-launch.ts", () => {
    const offenders = files.filter((f) => /["'`]--(no-sandbox|disable-setuid-sandbox)/.test(read(f))).map(posix);
    assert.deepEqual(offenders, ["lib/chrome-launch.ts"]);
  });
  it("todo puppeteer.launch passa por chromeLaunchOptions", () => {
    const launchers = files.filter((f) => /puppeteer\.launch\(/.test(read(f)));
    assert.ok(launchers.length >= 2);
    for (const f of launchers) assert.match(read(f), /\.\.\.chromeLaunchOptions\(\)/, posix(f));
  });
});
