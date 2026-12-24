import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupRoundTmp, reportSection, resolveRoundDir, upsertReportSection,
} from "../scripts/cleanup-round-tmp.ts";
// @ts-expect-error TS7016: hook em .mjs sem .d.ts.
import { isIndirectRecursiveRemovalCommand } from "../.claude/hooks/block-unsafe-shared-checkout-ops.mjs";

function sandbox(): { base: string; root: string; principal: string } {
  const base = mkdtempSync(join(tmpdir(), "round-tmp-"));
  const root = join(base, "diaria-rodadas");
  const principal = join(base, "principal", "node_modules");
  mkdirSync(root, { recursive: true });
  mkdirSync(principal, { recursive: true });
  writeFileSync(join(principal, "pkg.js"), "x".repeat(10));
  return { base, root, principal };
}

describe("#16788 cleanup-round-tmp", () => {
  it("solta o link node_modules sem tocar o alvo e informa o liberado", () => {
    const { base, root, principal } = sandbox();
    try {
      const clone = join(root, "261224", "clone");
      mkdirSync(clone, { recursive: true });
      writeFileSync(join(clone, "arquivo"), "y".repeat(100_000));
      symlinkSync(principal, join(clone, "node_modules"), "junction");
      const dry = cleanupRoundTmp("261224", root, true);
      assert.ok(existsSync(clone));
      const result = cleanupRoundTmp("261224", root);
      assert.equal(result.unlinked, 1);
      assert.equal(result.freedBytes, dry.freedBytes);
      assert.ok(result.freedBytes >= 100_000);
      assert.ok(!existsSync(join(root, "261224")));
      assert.ok(existsSync(join(principal, "pkg.js")));
      assert.equal(cleanupRoundTmp("261224", root).existed, false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("recusa caminho fora da área", () => {
    const { base, root, principal } = sandbox();
    try {
      for (const bad of ["..", ".", "", "a/b", "../principal", principal, root, "/"]) {
        assert.throws(() => resolveRoundDir(bad, root), /recusado/, bad);
      }
      assert.equal(resolveRoundDir(join(root, "261224b"), root), join(root, "261224b"));
      // A própria pasta da rodada como link para fora.
      symlinkSync(principal, join(root, "261225"), "junction");
      assert.throws(() => cleanupRoundTmp("261225", root), /recusado/);
      assert.ok(existsSync(join(principal, "pkg.js")));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("grava uma seção só no relatório", () => {
    const result = { dir: "/x", existed: true, unlinked: 2, freedBytes: 3 * 1024 ** 3 };
    const once = upsertReportSection("# Relatório\n", reportSection(result));
    assert.match(once, /Liberados 3\.0 GB/);
    assert.equal(upsertReportSection(once, reportSection(result)), once);
  });
});

describe("#16788 remoção recursiva indireta", () => {
  it("bloqueia as formas que contornam a permissão", () => {
    for (const cmd of [
      "find /tmp/x -delete", "find . -name node_modules -exec rm -rf {} +", "find . -type f -exec /bin/rm {} \\;",
      "ls | xargs rm -rf", "rm -fr /tmp/x", "rm -r -f x", "rm --recursive --force x", "/bin/rm -rf x",
      "sudo rm -rf x", "timeout 30 rm -Rf x", "cd /tmp && rm -fr x",
    ]) {
      assert.equal(isIndirectRecursiveRemovalCommand(cmd), true, cmd);
    }
  });
  it("no xargs só conta o comando executado (#16808)", () => {
    for (const cmd of [
      "git ls-files | xargs grep -l rm", "ls | xargs grep rmdir", "ls | xargs -d '\\n' grep rm",
      "ls | xargs -I '{}' echo rm {}", "ls | xargs -n 1 -P 4 grep rm",
    ]) {
      assert.equal(isIndirectRecursiveRemovalCommand(cmd), false, cmd);
    }
    for (const cmd of [
      "ls | xargs -I {} rm {}", "ls | xargs -I '{}' rm '{}'", "ls | xargs -0 -n 1 rm", "ls | xargs -d '\\n' rm",
      "ls | xargs -0 sudo -u x rm", "ls | xargs -I{} find {} -delete",
    ]) {
      assert.equal(isIndirectRecursiveRemovalCommand(cmd), true, cmd);
    }
  });
  it("consome o valor da flag do wrapper (#16808)", () => {
    for (const cmd of [
      "timeout -s KILL 30 rm -rf x", "sudo -u x rm -fr y", "timeout -k 5 30 rm -fr x",
      "sudo -u 'x y' rm -fr z", "nice -n 10 rm -fr x", "env -u HOME rm -fr x",
    ]) {
      assert.equal(isIndirectRecursiveRemovalCommand(cmd), true, cmd);
    }
  });
  it("não bloqueia remoção de arquivo, menção citada nem busca", () => {
    for (const cmd of [
      "rm -f a.txt", "rm -r pasta", "find . -name '*.ts'", "find . -exec grep -l x {} +",
      "git commit -m 'evita find -delete'", "echo \"rm -fr\"", "rm -rf x", "npm run rm-fr",
    ]) {
      assert.equal(isIndirectRecursiveRemovalCommand(cmd), false, cmd);
    }
  });
});
