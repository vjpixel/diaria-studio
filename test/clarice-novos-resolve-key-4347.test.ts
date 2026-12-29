/**
 * test/clarice-novos-resolve-key-4347.test.ts (#4347 Etapa 4)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { main, readExistingNovosKeys } from "../scripts/clarice-novos-resolve-key.ts";
import { clariceSegmentsDir } from "../scripts/lib/clarice-paths.ts";

function captureLog(fn: () => void): string[] {
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => logs.push(a.join(" "));
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return logs;
}

test("main: sem group-campaigns.json prévio -> key sem sufixo", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "novos-key-empty-"));
  const logs = captureLog(() => main(["--cycle", "2606-07", "--date", "260730", "--data-root", dir]));
  assert.equal(JSON.parse(logs.join("\n")).key, "novos-260730");
});

test("main: key do dia já usada -> resolve pro próximo sufixo livre", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "novos-key-existing-"));
  const segDir = clariceSegmentsDir("2606-07", dir);
  mkdirSync(segDir, { recursive: true });
  writeFileSync(
    resolve(segDir, "group-campaigns.json"),
    JSON.stringify([{ key: "novos-260730", campaignId: 1, listId: 10, subject: "x", status: "draft" }]),
    "utf8",
  );
  const logs = captureLog(() => main(["--cycle", "2606-07", "--date", "260730", "--data-root", dir]));
  assert.equal(JSON.parse(logs.join("\n")).key, "novos-260730-2");
});

// #17687: cópias de conflito do bisync também contam como key usada.
function segFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(resolve(tmpdir(), "novos-key-conflict-"));
  const segDir = clariceSegmentsDir("2606-07", dir);
  mkdirSync(segDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(resolve(segDir, name), content, "utf8");
  return dir;
}

const entries = (...keys: string[]) => JSON.stringify(keys.map((key) => ({ key, campaignId: 1 })));

function run(dir: string): { stdout: string; stderr: string; exitCode: unknown } {
  const errs: string[] = [];
  const origErr = console.error;
  const origExit = process.exitCode;
  console.error = (...a: unknown[]) => errs.push(a.join(" "));
  try {
    const logs = captureLog(() => main(["--cycle", "2606-07", "--date", "260730", "--data-root", dir]));
    return { stdout: logs.join("\n"), stderr: errs.join("\n"), exitCode: process.exitCode };
  } finally {
    console.error = origErr;
    process.exitCode = origExit;
  }
}

for (const copy of ["group-campaigns.json.conflict1", "group-campaigns-300-safeBackup-0001.json"]) {
  test(`main: key que só sobrou em ${copy} conta como usada (#17687)`, () => {
    const dir = segFixture({ "group-campaigns.json": entries("novos-260730"), [copy]: entries("novos-260730-2") });
    assert.equal(JSON.parse(run(dir).stdout).key, "novos-260730-3");
  });
}

test("main: original sumido, só as cópias .conflictN -> as keys delas contam (#17687)", () => {
  const dir = segFixture({
    "group-campaigns.json.conflict1": entries("novos-260730"),
    "group-campaigns.json.conflict2.conflict1": entries("novos-260730-2"),
  });
  assert.equal(JSON.parse(run(dir).stdout).key, "novos-260730-3");
});

for (const [rotulo, name, content] of [
  ["cópia com JSON inválido", "group-campaigns.json.conflict1", "[{"],
  ["cópia que não é lista", "group-campaigns.json.conflict1", "{}"],
  ["original com JSON inválido", "group-campaigns.json", "[{"],
] as const) {
  test(`main: ${rotulo} -> exit 1 sem key (#17687)`, () => {
    const dir = segFixture({ "group-campaigns.json": entries("novos-260730"), [name]: content });
    const r = run(dir);
    assert.equal(r.exitCode, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /key não resolvida/);
    assert.ok(r.stderr.includes(name), "a mensagem aponta o arquivo");
  });
}

test("main: -safeBackup- de outra extensão não entra (#17687)", () => {
  const dir = segFixture({
    "group-campaigns.json": entries("novos-260730"),
    "group-campaigns-300-safeBackup-0001.csv": "email",
    "group-campaigns-300-safeBackup-0001.json.tmp": "[{",
  });
  assert.equal(JSON.parse(run(dir).stdout).key, "novos-260730-2");
});

test("main: a mensagem só manda mover quando o arquivo ruim é cópia (#17687)", () => {
  const original = run(segFixture({ "group-campaigns.json": "[{" })).stderr;
  assert.match(original, /não mova nem apague/);
  assert.doesNotMatch(original, /_conflitos-/);
  const copy = run(segFixture({ "group-campaigns.json.conflict1": "[{" })).stderr;
  assert.match(copy, /mova-a para _conflitos-/);
});

test("readExistingNovosKeys: arquivo que some entre listar e ler relista 1 vez (#17687)", () => {
  const gone = () => Object.assign(new Error("sumiu"), { code: "ENOENT" });
  let listings = 0;
  const keys = readExistingNovosKeys("/seg/group-campaigns.json", {
    readdir: () => (listings++ === 0 ? ["group-campaigns.json.conflict1"] : ["group-campaigns.json"]),
    readFile: (p) => {
      if (p.endsWith(".conflict1")) throw gone();
      return entries("novos-260730");
    },
  });
  assert.deepEqual(keys, ["novos-260730"]);
  assert.throws(
    () =>
      readExistingNovosKeys("/seg/group-campaigns.json", {
        readdir: () => ["group-campaigns.json"],
        readFile: () => {
          throw gone();
        },
      }),
    /ilegível/,
  );
});
