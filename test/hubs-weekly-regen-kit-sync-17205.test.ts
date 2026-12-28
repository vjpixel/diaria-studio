/**
 * #17205: o regen semanal lia o cache Kit como o último Stage 0 o deixou, e a
 * edição de 24/12 (enviada depois dele) ficou fora dos hubs.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { refreshKitCache } from "../scripts/hubs-weekly-regen.ts";

const summary = (failed: number) => JSON.stringify({ mode: "incremental", broadcasts_failed: failed });

describe("refreshKitCache (#17205)", () => {
  it("roda o sync e não gera achado quando nada falha", () => {
    let calls = 0;
    const findings = refreshKitCache(false, () => {
      calls++;
      return `ruído antes do resumo\n${summary(0)}\n`;
    });
    assert.equal(calls, 1);
    assert.deepEqual(findings, []);
  });

  it("--dry-run não roda o sync (ele escreve em data/)", () => {
    let calls = 0;
    refreshKitCache(true, () => {
      calls++;
      return summary(0);
    });
    assert.equal(calls, 0);
  });

  for (const [name, sync, detail] of [
    ["sync que lança", () => { throw new Error("KIT_API_KEY ausente"); }, /KIT_API_KEY ausente/],
    ["falha por broadcast com exit 0", () => summary(2), /2 broadcast\(s\)/],
    ["saída sem resumo", () => "", /sem o resumo JSON/],
  ] as const) {
    it(`${name} vira achado de alarme, sem lançar`, () => {
      const findings = refreshKitCache(false, sync);
      assert.equal(findings.length, 1);
      assert.equal(findings[0].fingerprint, "falha:kit-sync");
      assert.match(findings[0].body, detail);
    });
  }

  it("main() sincroniza antes de planejar", () => {
    const src = readFileSync(new URL("../scripts/hubs-weekly-regen.ts", import.meta.url), "utf8");
    const main = src.slice(src.indexOf("async function main("));
    const sync = main.indexOf("refreshKitCache(dryRun)");
    const plan = main.indexOf("planAllHubsOrAlarm(");
    assert.ok(sync >= 0 && sync < plan, "kit-sync precisa rodar antes da leitura do cache");
  });
});
