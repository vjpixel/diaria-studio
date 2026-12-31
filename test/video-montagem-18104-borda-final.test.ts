/**
 * #18104: o build retranscreve a janela da borda antes de o refino e a abertura
 * do SOM CORTADO (#13460) moverem o corte. Borda movida para fora dela ficava
 * sem janela, o verify-xml a mantinha como erro (`sem-retranscricao`) e o build
 * seguinte repetia as mesmas janelas.
 */
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { edgeRetranscriptionAt, retranscribeFinalEdges, verifyEdgeWords } from "../scripts/video-montagem.ts";
import { edgeWindowsFor, uncoveredEdgeWindows } from "../scripts/lib/diaria/video-cut-refine.ts";
import { EDGE_WORD_NEAR_S } from "../scripts/lib/diaria/video-xml-verify.ts";
import { audioIdentity } from "../scripts/lib/diaria/video-audio-identity.ts";

const DUR = 900;
const original = { srcIn: 100, srcOut: 110 };
const keys = edgeWindowsFor(original, DUR).map((w) => w.key);
const empty = (ks: string[]) => ({ audio: { size: 1, mtimeMs: 1, sha256: "a" }, windows: Object.fromEntries(ks.map((k) => [k, []])) });
const covers = (ks: string[], edge: "in" | "out", atS: number) =>
  edgeRetranscriptionAt({ cache: empty(ks), audio: { size: 1, mtimeMs: 1, sha256: "a" } }, edge, atS, DUR) !== null;

describe("#18104 uncoveredEdgeWindows", () => {
  for (const [edge, moved] of [["in", { srcIn: 99.4, srcOut: 110 }], ["out", { srcIn: 100, srcOut: 110.6 }]] as const) {
    it(`${edge}: corte movido 0,6 s para fora da janela original ganha uma janela que o cobre`, () => {
      const atS = edge === "in" ? moved.srcIn : moved.srcOut;
      assert.equal(covers(keys, edge, atS), false, "o defeito: sem janela, a borda segue erro");
      const extra = uncoveredEdgeWindows([moved], keys, DUR, EDGE_WORD_NEAR_S);
      assert.equal(extra.length, 1);
      assert.equal(covers([...keys, extra[0].key], edge, atS), true);
      // Ouve o raio inteiro em que o verify procura fala.
      assert.ok(edge === "in" ? extra[0].start <= atS - EDGE_WORD_NEAR_S + 0.005 : extra[0].end >= atS + EDGE_WORD_NEAR_S - 0.005);
    });
  }

  it("borda ainda coberta (não andou, ou andou para dentro) não gera janela", () => {
    assert.deepEqual(uncoveredEdgeWindows([original, { srcIn: 100.3, srcOut: 109.8 }], keys, DUR, EDGE_WORD_NEAR_S), []);
  });

  it("respeita o começo e o fim do bruto", () => {
    const got = uncoveredEdgeWindows([{ srcIn: 0.2, srcOut: DUR - 0.2 }], [], DUR, EDGE_WORD_NEAR_S);
    assert.deepEqual(got.map((w) => [w.start, w.end]), [[0, 1.8], [DUR - 1.8, DUR]]);
  });
});

describe("#18104 janela final nas pontas do bruto", () => {
  const audio = { size: 1, mtimeMs: 1, sha256: "a" };
  const word = { text: "fora", start: 0.05, end: 0.2 };
  for (const [name, edge, refined, final] of [
    ["começo", "in", { srcIn: 0.7, srcOut: 20 }, { srcIn: 0.25, srcOut: 20 }],
    ["fim", "out", { srcIn: DUR - 20, srcOut: DUR - 0.7 }, { srcIn: DUR - 20, srcOut: DUR - 0.25 }],
  ] as const) {
    it(`${name}: cobre a borda, mas a palavra dela não vira limite de abertura`, () => {
      const atS = edge === "in" ? final.srcIn : final.srcOut;
      const [extra] = uncoveredEdgeWindows([final], edgeWindowsFor(refined, DUR).map((w) => w.key), DUR, EDGE_WORD_NEAR_S);
      // O caso do review: o mesmo intervalo de uma janela de `edgeWindowsFor` do clipe final.
      assert.ok(edgeWindowsFor(final, DUR).some((w) => w.start === extra.start && w.end === extra.end));
      const cache = { audio, windows: { [extra.key]: [word] } };
      assert.deepEqual(verifyEdgeWords({ transcript: [], cache, audio, planClips: [final], durationS: DUR }).words, []);
      assert.deepEqual(edgeRetranscriptionAt({ cache, audio }, edge, atS, DUR), [word]);
    });
  }
});

describe("#18104 retranscribeFinalEdges", { skip: process.platform === "win32" }, () => {
  const setup = (script: string) => {
    const dir = mkdtempSync(join(tmpdir(), "vm-18104-"));
    writeFileSync(join(dir, "audio.wav"), "audio");
    // "Python" falso: argumentos -P helper audio saida --windows arquivo ...
    const python = join(dir, "py.sh");
    writeFileSync(python, `#!/bin/sh\n${script}\n`);
    chmodSync(python, 0o755);
    const ctx = { stateDir: dir, workDir: dir, python, force: true } as unknown as Parameters<typeof retranscribeFinalEdges>[0];
    return { dir, ctx };
  };
  const source = { fps: 30, durationS: DUR } as unknown as Parameters<typeof retranscribeFinalEdges>[2];
  const plans = [{ clips: [{ frameIn: 2982, frameOut: 3300 }] }] as unknown as Parameters<typeof retranscribeFinalEdges>[1];
  const ok = `printf '{"windows":[{"key":"final:98.80-101.00","start":98.8,"end":101,"segments":[]}]}' > "$4"`;

  it("grava a janela nova sem apagar as do refino, mesmo com --force", () => {
    const { dir, ctx } = setup(ok);
    try {
      const cachePath = join(dir, "edge-retranscribe.json");
      writeFileSync(cachePath, JSON.stringify({ audio: audioIdentity(join(dir, "audio.wav")), windows: Object.fromEntries(keys.map((k) => [k, []])) }));
      assert.deepEqual(retranscribeFinalEdges(ctx, plans, source, keys), []);
      const got = Object.keys(JSON.parse(readFileSync(cachePath, "utf8")).windows).sort();
      assert.deepEqual(got, [...keys, "final:98.80-101.00"].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falha da retranscrição vira aviso, sem derrubar o build", () => {
    const { dir, ctx } = setup("exit 1");
    try {
      const [w] = retranscribeFinalEdges(ctx, plans, source, keys);
      assert.match(w, /borda\(s\) final\(is\) falhou.*segue erro/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("o build chama depois da fusão dos clipes curtos", () => {
    const src = readFileSync(new URL("../scripts/video-montagem.ts", import.meta.url), "utf8");
    const call = src.indexOf("retranscribeFinalEdges(ctx, ps, source, refined.heardKeys)");
    const absorb = src.indexOf("absorbShortClipsOfPlans(refined.plans");
    assert.ok(absorb >= 0 && call > absorb, `fusão em ${absorb}, chamada em ${call}`);
  });
});
