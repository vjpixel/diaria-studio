import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

/** [major, minor, patch] de uma versão `x.y.z`. */
const parts = (v: string): number[] => v.split(/[.-]/).slice(0, 3).map(Number);
const atLeast = (version: string, floor: string): boolean => {
  const [a, b] = [parts(version), parts(floor)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};
const read = (rel: string): string => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

describe("#16385/#16466 versões com correção de segurança", () => {
  const lock = JSON.parse(read("package-lock.json")) as {
    packages: Record<string, { version?: string }>;
  };
  const copies = (name: string): string[] =>
    Object.entries(lock.packages)
      .filter(([path]) => path.endsWith(`node_modules/${name}`))
      .map(([path, p]) => `${path}@${p.version}`);

  it("toda cópia de zod no lockfile está em 4.6.6 ou mais (inclui a do MCP do Doppler)", () => {
    const zod = copies("zod");
    assert.ok(zod.length > 0);
    for (const c of zod) assert.ok(atLeast(c.slice(c.lastIndexOf("@") + 1), "4.6.6"), c);
  });

  it("basic-ftp, se voltar a entrar, é 6.2.4 ou mais", () => {
    for (const c of copies("basic-ftp")) assert.ok(atLeast(c.slice(c.lastIndexOf("@") + 1), "6.2.4"), c);
  });

  it("os grupos do Dependabot não levam versão maior e segurança tem grupo próprio", () => {
    const config = parse(read(".github/dependabot.yml")) as {
      updates: Array<{ groups: Record<string, { "applies-to": string; "update-types": string[] }> }>;
    };
    for (const update of config.updates) {
      const groups = Object.values(update.groups);
      for (const g of groups) assert.deepEqual(g["update-types"], ["minor", "patch"]);
      assert.deepEqual(groups.map((g) => g["applies-to"]).sort(), ["security-updates", "version-updates"]);
    }
  });
});
