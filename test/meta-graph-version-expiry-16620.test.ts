/**
 * test/meta-graph-version-expiry-16620.test.ts (#16620)
 *
 * A Graph API v21.0 ficou registrada no código até perto da expiração sem
 * nada avisar. O verificador avisa a 60 dias ou menos da data registrada,
 * uma vez por versão. `gh` e e-mail são injetados.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  metaGraphVersionFindings,
  META_GRAPH_VERSION_RECORDS,
  type MetaGraphVersionRecord,
} from "../scripts/lib/meta-graph-version-expiry.ts";
import { checkMetaGraphVersionExpiry, main } from "../scripts/meta-capi-staleness-alarm.ts";
import type { GhRunFn } from "../scripts/lib/alarm-issues.ts";

const record = (over: Partial<MetaGraphVersionRecord> = {}): MetaGraphVersionRecord => ({
  constant: "META_X",
  version: "v99.0",
  expiresOn: "2027-01-21",
  checkedOn: "2026-10-01",
  ...over,
});
const at = (day: string) => new Date(`${day}T23:05:00Z`);
const daysLeft = (n: number) => at(new Date(Date.parse("2027-01-21T00:00:00Z") - n * 86_400_000).toISOString().slice(0, 10));

describe("#16620 — aviso de expiração da versão da Graph", () => {
  it("menos de 60 dias (e exatamente 60) avisa; 61 dias fica em silêncio", () => {
    assert.equal(metaGraphVersionFindings(daysLeft(61), [record()]).length, 0);
    assert.equal(metaGraphVersionFindings(daysLeft(60), [record()]).length, 1);
    assert.equal(metaGraphVersionFindings(daysLeft(59), [record()]).length, 1);
    assert.equal(metaGraphVersionFindings(daysLeft(-5), [record()]).length, 1);
  });

  it("um achado por versão: a chave não muda de um dia para o outro", () => {
    const a = metaGraphVersionFindings(daysLeft(50), [record()]);
    const b = metaGraphVersionFindings(daysLeft(10), [record()]);
    assert.equal(a[0]!.fingerprint, b[0]!.fingerprint);
    assert.notEqual(a[0]!.fingerprint, metaGraphVersionFindings(daysLeft(10), [record({ version: "v100.0" })])[0]!.fingerprint);
  });

  it("sem data anunciada: silêncio até 30 dias da conferência, depois pede reconferir", () => {
    const r = [record({ expiresOn: null, checkedOn: "2026-10-01" })];
    assert.equal(metaGraphVersionFindings(at("2026-10-30"), r).length, 0);
    assert.equal(metaGraphVersionFindings(at("2026-10-31"), r).length, 1);
  });

  it("data ilegível lança em vez de calar", () => {
    assert.throws(() => metaGraphVersionFindings(at("2026-12-23"), [record({ expiresOn: "21/01/2027" })]));
  });

  it("as constantes reais não disparam no dia da conferência, e a v25.0 social avisa só em 2028", () => {
    assert.deepEqual(metaGraphVersionFindings(at("2026-12-23")), []);
    const social = META_GRAPH_VERSION_RECORDS.filter((r) => r.constant === "META_GRAPH_VERSION");
    assert.equal(metaGraphVersionFindings(at("2028-05-29"), social).length, 0);
    assert.equal(metaGraphVersionFindings(at("2028-05-30"), social).length, 1);
  });

  it("dry-run não chama o gh nem grava estado", async () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-version-16620-"));
    const calls: string[][] = [];
    const statePath = join(dir, "state.json");
    try {
      const out = await checkMetaGraphVersionExpiry({
        now: daysLeft(50),
        dryRun: true,
        statePath,
        records: [record()],
        run: ((args: string[]) => {
          calls.push(args);
          return { status: 1, stdout: "", stderr: "" };
        }) as GhRunFn,
      });
      assert.deepEqual(out, []);
      assert.equal(calls.length, 0);
      assert.equal(existsSync(statePath), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gh falhando: outcome failed, saída 1, sem entrada no estado e sem e-mail de sucesso", async () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-version-16620-"));
    const statePath = join(dir, "state.json");
    const before = process.exitCode;
    try {
      const out = await checkMetaGraphVersionExpiry({
        now: daysLeft(50),
        dryRun: false,
        statePath,
        records: [record()],
        run: (() => ({ status: 1, stdout: "", stderr: "boom" })) as unknown as GhRunFn,
        notify: (async () => ({ qualifying: [], emailSent: false, emailPolicy: "urgent_only" })) as never,
      });
      assert.equal(out[0]!.action, "failed");
      assert.equal(process.exitCode, 1);
      assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), {});
    } finally {
      process.exitCode = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("main() chama o verificador mesmo sem META_CAPI_ACCESS_TOKEN", async () => {
    const seen: boolean[] = [];
    await main({
      argv: [],
      // #16625: sem isto o main() contaria a falha no data/ real do checkout.
      env: { CI: "true" },
      checkVersion: async (o) => {
        seen.push(o.dryRun);
        return [];
      },
    });
    assert.deepEqual(seen, [false]);
  });

  it("duas execuções criam uma issue só", async () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-version-16620-"));
    const calls: string[][] = [];
    const run: GhRunFn = (args) => {
      calls.push(args);
      const stdout =
        args[1] === "create"
          ? "https://github.com/x/y/issues/777\n"
          : args[1] === "view"
            ? JSON.stringify({ state: "OPEN", labels: [] })
            : "[]";
      return { status: 0, stdout, stderr: "" } as ReturnType<GhRunFn>;
    };
    const opts = {
      dryRun: false,
      statePath: join(dir, "state.json"),
      records: [record()],
      run,
      notify: (async () => ({ qualifying: [], emailSent: false, emailPolicy: "urgent_only" })) as never,
    };
    try {
      const first = await checkMetaGraphVersionExpiry({ ...opts, now: daysLeft(50) });
      const second = await checkMetaGraphVersionExpiry({ ...opts, now: daysLeft(49) });
      assert.deepEqual([first[0]!.action, second[0]!.action], ["created", "reused"]);
      assert.equal(calls.filter((a) => a[0] === "issue" && a[1] === "create").length, 1);
      assert.equal(calls.filter((a) => a[1] === "comment").length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
