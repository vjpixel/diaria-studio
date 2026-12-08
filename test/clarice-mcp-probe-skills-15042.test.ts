/**
 * #15042 — sonda de erro conhecido nos demais caminhos MCP da Clarice (mensal,
 * Stack, LinkedIn semanal). Até aqui só a retro/pacote semanal mandava a
 * sonda (#15007): `clarice-filter.ts` (Stack, LinkedIn semanal) e o merge por
 * blocos da mensal (`clarice-mcp-chunks.ts`) aceitavam 0 sugestões em tudo
 * como "texto sem erro". A Clarice nunca é chamada aqui: as respostas do MCP
 * chegam prontas em JSON.
 */
import "./_helpers/clarice-probe-on.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CLARICE_PROBE_TEXT } from "../scripts/lib/diaria/clarice-correct-engine.ts";
import { clariceFilterProbeVerdict } from "../scripts/clarice-filter.ts";
import {
  buildChunkManifest,
  checkChunkProbe,
  ChunkMergeError,
  CHUNK_PROBE_FILE,
  CHUNK_PROBE_SUGGESTIONS_FILE,
  main as chunksMain,
} from "../scripts/clarice-mcp-chunks.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SUGGESTION = [{ from: "excessão", to: "exceção" }];

function runFilter(args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts/clarice-filter.ts"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "clarice-probe-15042-"));
}

describe("clarice-filter.ts --probe (#15042: Stack, LinkedIn semanal)", () => {
  it("veredito: sugestão → ok; vazia → empty; fora do formato → invalid", () => {
    assert.equal(clariceFilterProbeVerdict(SUGGESTION), "ok");
    assert.equal(clariceFilterProbeVerdict([]), "empty");
    assert.equal(clariceFilterProbeVerdict({ from: "a", to: "b" }), "invalid");
  });

  it("regressão: MCP zerando tudo, sonda incluída → exit 3 e nada gravado", () => {
    const dir = tmp();
    try {
      const s = join(dir, "s.json");
      const p = join(dir, "probe.json");
      const out = join(dir, "out.json");
      writeFileSync(s, "[]");
      writeFileSync(p, "[]");
      const r = runFilter(["--suggestions", s, "--out", out, "--probe", p]);
      assert.equal(r.status, 3, r.stderr);
      assert.match(r.stderr, /sonda/);
      assert.equal(existsSync(out), false, "sonda vazia não pode gravar o filtrado");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sonda detecta → filtra e grava normalmente, mesmo com 0 sugestões no texto", () => {
    const dir = tmp();
    try {
      const s = join(dir, "s.json");
      const p = join(dir, "probe.json");
      const out = join(dir, "out.json");
      writeFileSync(s, "[]");
      writeFileSync(p, JSON.stringify(SUGGESTION));
      const r = runFilter(["--suggestions", s, "--out", out, "--probe", p]);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), []);
      assert.doesNotMatch(r.stderr, /sem a sonda/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sonda fora do formato → exit 2; --probe sem caminho → exit 1", () => {
    const dir = tmp();
    try {
      const s = join(dir, "s.json");
      const p = join(dir, "probe.json");
      writeFileSync(s, "[]");
      writeFileSync(p, JSON.stringify({ from: "a" }));
      assert.equal(runFilter(["--suggestions", s, "--out", join(dir, "o.json"), "--probe", p]).status, 2);
      assert.equal(runFilter(["--suggestions", s, "--out", join(dir, "o.json"), "--probe"]).status, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sem --probe e 0 sugestões: segue (compatível com os outros chamadores) mas avisa no stderr", () => {
    const dir = tmp();
    try {
      const s = join(dir, "s.json");
      writeFileSync(s, "[]");
      const r = runFilter(["--suggestions", s, "--out", join(dir, "o.json")]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /sem a sonda/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--probe-text imprime o texto da sonda", () => {
    const r = runFilter(["--probe-text"]);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), CLARICE_PROBE_TEXT.trim());
  });
});

describe("clarice-mcp-chunks.ts — sonda no merge da mensal (#15042)", () => {
  const DRAFT = "**APRESENTAÇÃO**\n\nOs resultado variam muito neste mês de inteligência artificial.\n";

  it("checkChunkProbe: ausente → 4; vazia → 5; detecta → passa; manifest antigo → 4", () => {
    const { manifest } = buildChunkManifest(DRAFT);
    const code = (raw: unknown, m = manifest) => {
      try {
        checkChunkProbe(m, raw);
        return 0;
      } catch (e) {
        assert.ok(e instanceof ChunkMergeError);
        return e.exitCode;
      }
    };
    assert.equal(code(undefined), 4);
    assert.equal(code([]), 5);
    assert.equal(code(SUGGESTION), 0);
    const { probe: _p, ...legacy } = manifest;
    assert.equal(code(SUGGESTION, legacy), 4);
  });

  it("regressão: CLI com MCP zerando tudo (sonda incluída) → exit 5 e o draft fica intocado", () => {
    const dir = tmp();
    const origLog = console.log;
    const origErr = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      const draft = join(dir, "draft.md");
      const chunksDir = join(dir, "chunks");
      writeFileSync(draft, DRAFT, "utf8");
      assert.equal(chunksMain(["split", "--in", draft, "--out-dir", chunksDir]), 0);
      assert.equal(readFileSync(join(chunksDir, CHUNK_PROBE_FILE), "utf8"), CLARICE_PROBE_TEXT);
      const manifest = JSON.parse(readFileSync(join(chunksDir, "manifest.json"), "utf8"));
      for (const entry of manifest.chunks) writeFileSync(join(chunksDir, entry.suggestionsFile), "[]");
      const out = join(dir, "out.md");
      // Sem a resposta da sonda: exit 4, nada gravado.
      assert.equal(chunksMain(["merge", "--in", draft, "--out-dir", chunksDir, "--out", out]), 4);
      assert.equal(existsSync(out), false);
      // Sonda com 0 sugestões: exit 5, nada gravado.
      writeFileSync(join(chunksDir, CHUNK_PROBE_SUGGESTIONS_FILE), "[]");
      assert.equal(chunksMain(["merge", "--in", draft, "--out-dir", chunksDir, "--out", out]), 5);
      assert.equal(existsSync(out), false);
      // Sonda que detecta: merge grava.
      writeFileSync(join(chunksDir, CHUNK_PROBE_SUGGESTIONS_FILE), JSON.stringify(SUGGESTION));
      assert.equal(chunksMain(["merge", "--in", draft, "--out-dir", chunksDir, "--out", out]), 0);
      assert.equal(readFileSync(out, "utf8"), DRAFT);
      // Split novo apaga a resposta velha da sonda.
      assert.equal(chunksMain(["split", "--in", draft, "--out-dir", chunksDir]), 0);
      assert.equal(existsSync(join(chunksDir, CHUNK_PROBE_SUGGESTIONS_FILE)), false);
    } finally {
      console.log = origLog;
      console.error = origErr;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("skills mandam a sonda pelo MCP (#15042)", () => {
  const src = (f: string) => readFileSync(resolve(ROOT, f), "utf8");
  it("Stack e LinkedIn semanal passam --probe ao clarice-filter.ts", () => {
    for (const f of [".claude/skills/diaria-stack/SKILL.md", ".claude/skills/diaria-linkedin-semanal/SKILL.md"]) {
      const body = src(f);
      assert.match(body, /clarice-filter\.ts --probe-text/, `${f} devia instruir o texto da sonda`);
      assert.match(body, /clarice-filter\.ts --suggestions [^\n]*--probe /, `${f} devia passar --probe ao filtro`);
    }
  });
  it("mensal manda probe.md e trata exit 4/5 do merge", () => {
    const body = src(".claude/skills/diaria-mensal/SKILL.md");
    assert.match(body, /probe\.md/);
    assert.match(body, /probe\.suggestions\.json/);
    assert.match(body, /[Ee]xit 5/);
  });
});
