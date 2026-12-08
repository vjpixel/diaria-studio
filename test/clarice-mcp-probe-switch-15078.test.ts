/**
 * #15078 — o kill switch da sonda de erro conhecido (#14849: env
 * `CLARICE_PROBE=off` / `platform.config.json` → `clarice_probe.enabled:
 * false`) só era lido no caminho REST. As sondas do caminho MCP (#15007,
 * #15042) o ignoravam: com o switch desligado, `clarice-filter.ts --probe`
 * seguia saindo exit 3, o merge da mensal exit 5 e a retro semanal lançava
 * sem a sonda. Agora, switch desligado = sonda pulada, com aviso.
 * A Clarice nunca é chamada aqui: as respostas do MCP chegam prontas em JSON.
 */
import "./_helpers/clarice-probe-on.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  CLARICE_MCP_PROBE_KEY,
  clariceProbeSkippedWarning,
} from "../scripts/lib/diaria/clarice-correct-engine.ts";
import {
  buildChunkManifest,
  checkChunkProbe,
  CHUNK_PROBE_SUGGESTIONS_FILE,
  main as chunksMain,
} from "../scripts/clarice-mcp-chunks.ts";
import { markHumanized, runClariceMcp, snapshotRaw } from "../scripts/weekly-summaries-passes.ts";
import type { WeeklySummariesFile } from "../scripts/lib/weekly-summaries.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SUGGESTION = [{ from: "excessão", to: "exceção" }];
const URL_A = "https://example.com/a";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "clarice-probe-switch-15078-"));
}

/** Roda uma CLI com `CLARICE_PROBE` controlado (ausente = switch do config fixo do helper, ligado). */
function runCli(script: string, args: string[], probeEnv?: string) {
  const env = { ...process.env };
  delete env.CLARICE_PROBE;
  if (probeEnv !== undefined) env.CLARICE_PROBE = probeEnv;
  return spawnSync(process.execPath, ["--import", "tsx", join(ROOT, script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env,
  });
}

/** Troca `process.env.CLARICE_PROBE` durante `fn` (para as CLIs chamadas in-process). */
function withProbeEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.CLARICE_PROBE;
  if (value === undefined) delete process.env.CLARICE_PROBE;
  else process.env.CLARICE_PROBE = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.CLARICE_PROBE;
    else process.env.CLARICE_PROBE = prev;
  }
}

describe("clariceProbeSkippedWarning (#15078)", () => {
  it("diz de onde veio o desligamento", () => {
    assert.match(clariceProbeSkippedWarning("x", { enabled: false, source: "env" }), /^\[x\] .*PULADA.*CLARICE_PROBE/);
    assert.match(clariceProbeSkippedWarning("x", { enabled: false, source: "config" }), /clarice_probe\.enabled: false/);
    assert.match(clariceProbeSkippedWarning("x", { enabled: false, source: "flag" }), /--no-probe/);
  });
});

describe("clarice-filter.ts --probe honra o kill switch (#15078)", () => {
  it("regressão: sonda vazia com CLARICE_PROBE=off → pulada com aviso, exit 0 e grava o filtrado", () => {
    const dir = tmp();
    try {
      const s = join(dir, "s.json");
      const p = join(dir, "probe.json");
      const out = join(dir, "out.json");
      writeFileSync(s, "[]");
      writeFileSync(p, "[]");
      const off = runCli("scripts/clarice-filter.ts", ["--suggestions", s, "--out", out, "--probe", p], "off");
      assert.equal(off.status, 0, off.stderr);
      assert.match(off.stderr, /PULADA pelo kill switch/);
      assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("switch ligado (env ausente) segue barrando a sonda vazia com exit 3", () => {
    const dir = tmp();
    try {
      const s = join(dir, "s.json");
      const p = join(dir, "probe.json");
      const out = join(dir, "out.json");
      writeFileSync(s, "[]");
      writeFileSync(p, "[]");
      const on = runCli("scripts/clarice-filter.ts", ["--suggestions", s, "--out", out, "--probe", p]);
      assert.equal(on.status, 3, on.stderr);
      assert.equal(existsSync(out), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("switch desligado nem lê o arquivo da sonda (ilegível não vira exit 2)", () => {
    const dir = tmp();
    try {
      const s = join(dir, "s.json");
      writeFileSync(s, "[]");
      const r = runCli(
        "scripts/clarice-filter.ts",
        ["--suggestions", s, "--out", join(dir, "o.json"), "--probe", join(dir, "nao-existe.json")],
        "off",
      );
      assert.equal(r.status, 0, r.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("clarice-mcp-chunks.ts merge honra o kill switch (#15078)", () => {
  const DRAFT = "**APRESENTAÇÃO**\n\nOs resultado variam muito neste mês de inteligência artificial.\n";

  it("checkChunkProbe com switch desligado não lança, nem com sonda vazia ou ausente", () => {
    const { manifest } = buildChunkManifest(DRAFT);
    const off = { enabled: false, source: "env" } as const;
    assert.doesNotThrow(() => checkChunkProbe(manifest, [], off));
    assert.doesNotThrow(() => checkChunkProbe(manifest, undefined, off));
    // Default segue ligado: a sonda vazia continua barrando.
    assert.throws(() => checkChunkProbe(manifest, []));
  });

  it("regressão: CLI com CLARICE_PROBE=off e sonda vazia → exit 0 e grava (sem o switch: exit 5)", () => {
    const dir = tmp();
    const origLog = console.log;
    const origErr = console.error;
    const errs: string[] = [];
    console.log = () => {};
    console.error = (m: unknown) => {
      errs.push(String(m));
    };
    try {
      const draft = join(dir, "draft.md");
      const chunksDir = join(dir, "chunks");
      const out = join(dir, "out.md");
      writeFileSync(draft, DRAFT, "utf8");
      assert.equal(chunksMain(["split", "--in", draft, "--out-dir", chunksDir]), 0);
      const manifest = JSON.parse(readFileSync(join(chunksDir, "manifest.json"), "utf8"));
      for (const entry of manifest.chunks) writeFileSync(join(chunksDir, entry.suggestionsFile), "[]");
      writeFileSync(join(chunksDir, CHUNK_PROBE_SUGGESTIONS_FILE), "[]");
      const merge = () => chunksMain(["merge", "--in", draft, "--out-dir", chunksDir, "--out", out]);
      assert.equal(withProbeEnv(undefined, merge), 5);
      assert.equal(existsSync(out), false);
      assert.equal(withProbeEnv("off", merge), 0);
      assert.equal(readFileSync(out, "utf8"), DRAFT);
      assert.ok(errs.some((m) => /PULADA pelo kill switch/.test(m)), errs.join("\n"));
    } finally {
      console.log = origLog;
      console.error = origErr;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("weekly-summaries-passes runClariceMcp honra o kill switch (#15078)", () => {
  function summaries(): WeeklySummariesFile {
    const d: WeeklySummariesFile = {
      carouselKey: "261207-clicked",
      items: [{ url: URL_A, title: "Título A sobre um lançamento", summary: "Resumo curto do primeiro item da semana." }],
    };
    snapshotRaw(d);
    markHumanized(d);
    return d;
  }

  it("probe:false → sonda vazia ou ausente não falha nem lança", () => {
    const d1 = summaries();
    const r1 = runClariceMcp(d1, { [CLARICE_MCP_PROBE_KEY]: [], [URL_A]: [] }, { probe: false });
    assert.equal(r1.ok, true);
    const d2 = summaries();
    assert.equal(runClariceMcp(d2, { [URL_A]: [] }, { probe: false }).ok, true);
  });

  it("regressão: CLARICE_PROBE=off → pulada com aviso; sem o switch segue lançando", () => {
    const warns: string[] = [];
    const r = withProbeEnv("off", () => runClariceMcp(summaries(), { [URL_A]: [] }, { warn: (m) => warns.push(m) }));
    assert.equal(r.ok, true);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /PULADA pelo kill switch/);
    assert.throws(() => withProbeEnv(undefined, () => runClariceMcp(summaries(), { [URL_A]: [] })), /__probe__/);
  });

  it("CLI clarice --suggestions sem a sonda com CLARICE_PROBE=off → exit 0", () => {
    const dir = tmp();
    try {
      const path = join(dir, "06-summaries.json");
      const sugg = join(dir, "s.json");
      writeFileSync(path, JSON.stringify(summaries()), "utf8");
      writeFileSync(sugg, JSON.stringify({ [URL_A]: [] }), "utf8");
      const r = runCli("scripts/weekly-summaries-passes.ts", ["clarice", "--path", path, "--suggestions", sugg], "off");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /PULADA pelo kill switch/);
      assert.equal((JSON.parse(readFileSync(path, "utf8")) as WeeklySummariesFile).passes?.clarice, "ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
