/**
 * #16033 — seção mantida idêntica pelo humanizador + Clarice indisponível não
 * deixava pendência da Clarice no rastro: `record-clarice-pending` recusava
 * (`nothing_to_record`, sem prova do humanizador) e o contorno `--unproven-ok`
 * selava sem registrar a Clarice. Agora o `seal` (e o `--write --unproven-ok
 * --clarice-unavailable`) grava o pendente, e o gate mostra.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { runSeal, VERIFY_STATE, type ResealDeps } from "../scripts/stage4-social-reseal.ts";
import type { StepResult } from "../scripts/stage-0-run.ts";
import { STAGE_2_RULES } from "../scripts/lib/invariant-checks/stage-2.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "check-humanizer-social.ts");
const ED = "/ed/261221";

function cli(args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], { encoding: "utf8", cwd: ROOT });
}

describe("#16033 runSeal: seção mantida idêntica + Clarice indisponível", () => {
  /** `untouched`: seções que o último verify marcou como mantidas idênticas (#16056). */
  function deps(nothing: boolean, untouched: string[] = ["main_um"]) {
    const calls: Array<{ script: string; args: string[] }> = [];
    const d: ResealDeps = {
      exec: (script, args): StepResult => {
        calls.push({ script, args });
        if (args[0] === "--record-clarice-pending" && nothing) {
          return { code: 1, stdout: JSON.stringify({ ok: false, reason: "nothing_to_record" }), stderr: "RECUSADO" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      exists: () => false,
      copyFile: () => {},
      readText: (f: string) =>
        f.endsWith(VERIFY_STATE) && untouched.length
          ? JSON.stringify({ verdict: "untouched", sections: untouched, untouched_targets: untouched })
          : undefined,
      writeText: () => {},
      remove: () => {},
    };
    return { d, calls };
  }

  it("REGRESSÃO: nothing_to_record + --unproven-ok + --sections → segue e o --write grava a pendência", () => {
    const { d, calls } = deps(true);
    const r = runSeal(
      ED,
      { reason: "troca do item", sections: ["main_um"], claricePending: "MCP clarice off", unprovenOk: "humanizador manteve" },
      d,
    );
    assert.equal(r.exit, 0);
    const w = calls.find((c) => c.args[0] === "--write")!;
    assert.ok(w, "o --write rodou");
    const i = w.args.indexOf("--unproven-ok-section");
    assert.equal(w.args[i + 1], "main_um");
    assert.equal(w.args[w.args.indexOf("--clarice-unavailable") + 1], "MCP clarice off");
  });

  it("sem --unproven-ok o nothing_to_record continua recusando (exit 2)", () => {
    const { d, calls } = deps(true, []);
    const r = runSeal(ED, { reason: "r", sections: ["main_um"], claricePending: "x" }, d);
    assert.equal(r.exit, 2);
    assert.ok(!calls.some((c) => c.args[0] === "--write"));
  });
});

describe("#16056 runSeal: --unproven-ok-section só leva as seções mantidas idênticas", () => {
  function mk(untouched: string[]) {
    const calls: Array<{ args: string[] }> = [];
    const d: ResealDeps = {
      exec: (_s, args): StepResult => {
        calls.push({ args });
        if (args[0] === "--record-clarice-pending") {
          return { code: 1, stdout: JSON.stringify({ ok: false, reason: "nothing_to_record" }), stderr: "RECUSADO" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      exists: () => false,
      copyFile: () => {},
      readText: (f: string) =>
        f.endsWith(VERIFY_STATE)
          ? JSON.stringify({ verdict: "untouched", sections: untouched, untouched_targets: untouched })
          : undefined,
      writeText: () => {},
      remove: () => {},
    };
    return { d, calls };
  }

  it("REGRESSÃO: duas seções em --sections, só a idêntica é aceita; a outra segue barrada", () => {
    const { d, calls } = mk(["main_um"]);
    const r = runSeal(
      ED,
      { reason: "r", sections: ["main_um", "main_d1"], claricePending: "off", unprovenOk: "idêntica" },
      d,
    );
    assert.equal(r.exit, 0);
    const w = calls.find((c) => c.args[0] === "--write")!;
    assert.equal(w.args[w.args.indexOf("--unproven-ok-section") + 1], "main_um");
  });

  it("nenhuma seção marcada como idêntica: nothing_to_record continua recusando (exit 2)", () => {
    const { d, calls } = mk([]);
    const r = runSeal(
      ED,
      { reason: "r", sections: ["main_um", "main_d1"], claricePending: "off", unprovenOk: "x" },
      d,
    );
    assert.equal(r.exit, 2);
    assert.ok(!calls.some((c) => c.args[0] === "--write"));
  });
});

describe("#16033 check-humanizer-social --write --unproven-ok --clarice-unavailable (CLI real)", () => {
  const SOCIAL = "# Social\n\n## d1\nTexto um.\n\n## um\nItem novo do USE MELHOR.\n";

  it("seção mantida idêntica: grava a Clarice PENDENTE e o --provenance + invariante a mostram", () => {
    const dir = mkdtempSync(join(tmpdir(), "reseal-16033-"));
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "03-social.md"), SOCIAL);

    const w = cli([
      "--write", "--bypass-reason", "troca do item", "--unproven-ok", "humanizador devolveu idêntica",
      "--unproven-ok-section", "main_um", "--clarice-unavailable", "MCP clarice desconectado",
      "--edition-dir", dir,
    ]);
    assert.equal(w.status, 0, w.stderr);
    const out = JSON.parse(w.stdout.trim().split("\n").pop()!);
    assert.deepEqual(out.clarice_pending_sections, ["main_um"]);

    const p = cli(["--provenance", "--edition-dir", dir]);
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stderr, /main_um: .*Clarice PENDENTE \(clarice_unavailable: MCP clarice desconectado\)/);
    assert.deepEqual(JSON.parse(p.stdout.trim()).clarice_pending_sections, ["main_um"]);

    const c = cli(["--check", "--edition-dir", dir]);
    assert.equal(c.status, 0, "o gate de selo libera");

    const rule = STAGE_2_RULES.find((r) => r.id === "social-humanizer-provenance-recorded")!;
    const v = rule.run(dir as never) as Array<{ message: string; severity: string }>;
    const um = v.find((x) => x.message.startsWith("main_um"));
    assert.ok(um, "o gate mostra a pendência da seção mantida");
    assert.equal(um!.severity, "warning");
    assert.match(um!.message, /Clarice PENDENTE/);
  });

  it("sem --clarice-unavailable nada de pendência é gravado (comportamento anterior)", () => {
    const dir = mkdtempSync(join(tmpdir(), "reseal-16033b-"));
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "03-social.md"), SOCIAL);
    const w = cli([
      "--write", "--bypass-reason", "r", "--unproven-ok", "m", "--unproven-ok-section", "main_um", "--edition-dir", dir,
    ]);
    assert.equal(w.status, 0, w.stderr);
    assert.equal(JSON.parse(w.stdout.trim().split("\n").pop()!).clarice_pending_sections, undefined);
  });
});
