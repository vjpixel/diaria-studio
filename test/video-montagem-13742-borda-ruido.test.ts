/**
 * #13742: na 261119 o verify-xml acusou 25 bordas com SOM CORTADO e o relato
 * do Gate 2 não separava as de ruído de fundo (nenhuma palavra transcrita perto)
 * das de fala cortada (palavra colada no corte). O veredito não muda (#13194:
 * borda duvidosa é fala cortada); cada borda acusada passa a sair com a palavra
 * mais perto do lado de fora, e a sem palavra no raio vira "provável ruído".
 *
 * Os tempos abaixo são os da 261119 (`verify-xml.json` e `transcript.json`).
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { energyEnvelope, maxDbIn } from "../scripts/lib/diaria/video-cut-refine.ts";
import {
  cutEdgeWordNotes,
  cutEdgeWordNoteText,
  EDGE_WORD_NEAR_S,
  edgeFindings,
  nearestOutsideWord,
  type EdgeFinding,
} from "../scripts/lib/diaria/video-xml-verify.ts";

const w = (text: string, start: number, end: number) => ({ text, start, end });
const clock = (s: number) => `${s.toFixed(2)} s`;

/** Borda acusada mínima: só o que `cutEdgeWordNotes` lê. */
const edge = (clip: number, inS: number, outS: number, cut: { in?: boolean; out?: boolean }, db = -33.5): EdgeFinding => ({
  clip, inS, outS, beforeDb: db, afterDb: db,
  cutIn: !!cut.in, cutOut: !!cut.out, overIn: !!cut.in, overOut: !!cut.out, openIn: !!cut.in, openOut: !!cut.out,
  softIn: false, softOut: false, aboveInS: 0.585, aboveOutS: 0.585, thrInDb: -35, thrOutDb: -35,
});

describe("#13742 nearestOutsideWord", () => {
  it("entrada: palavra cujo tempo cruza o corte tem distância 0", () => {
    const n = nearestOutsideWord([w("Pode", 1474.26, 1475.06), w("antes", 1470, 1470.5)], "in", 1474.4);
    assert.deepEqual(n, { text: "Pode", start: 1474.26, end: 1475.06, gapS: 0 });
  });

  it("saída: palavra depois do corte mede do começo dela; palavra inteira de dentro não conta", () => {
    const n = nearestOutsideWord([w("dentro", 662.5, 663.2), w("E", 663.49, 663.75)], "out", 663.3);
    assert.equal(n?.text, "E");
    assert.ok(Math.abs(n!.gapS - 0.19) < 1e-9);
  });

  it("palavra vazia não conta; sem palavra do lado de fora, null", () => {
    assert.equal(nearestOutsideWord([w("  ", 209.6, 209.9), w("dentro", 205, 206)], "out", 209.53), null);
  });
});

describe("#13742 cutEdgeWordNotes: as bordas da 261119", () => {
  const words = [w("Pode", 1474.26, 1475.06), w("Oi,", 214.54, 214.78), w("Segundo,", 877.94, 878.5), w("fim", 208.9, 209.5)];

  it("saída sem palavra a 0,6 s (a mais perto a 5 s) é provável ruído; entrada com palavra cruzando o corte não", () => {
    const notes = cutEdgeWordNotes([edge(3, 204.2, 209.5333, { out: true }, -33.6), edge(7, 1474.4, 1480.77, { in: true })], words);
    assert.ok(notes);
    assert.equal(notes.length, 2);
    const [ruido, fala] = notes;
    assert.equal(ruido.clip, 3);
    assert.equal(ruido.edge, "out");
    assert.equal(ruido.noise, true);
    assert.equal(ruido.word?.text, "Oi,");
    assert.ok(ruido.word!.gapS > 5);
    assert.equal(fala.clip, 7);
    assert.equal(fala.noise, false);
    assert.equal(fala.word?.gapS, 0);
  });

  it("só as bordas com SOM CORTADO entram (over/soft sem cut, não)", () => {
    const soft: EdgeFinding = { ...edge(9, 436.07, 441.47, {}), overOut: true, softOut: true, softReasonOut: "sem-abertura" };
    assert.deepEqual(cutEdgeWordNotes([soft], words), []);
  });

  it("palavra no limite do raio ainda é fala; logo depois do raio é ruído", () => {
    const at = 100;
    const dentro = cutEdgeWordNotes([edge(1, 90, at, { out: true })], [w("x", at + EDGE_WORD_NEAR_S, at + 1)]);
    const fora = cutEdgeWordNotes([edge(1, 90, at, { out: true })], [w("x", at + EDGE_WORD_NEAR_S + 0.01, at + 1)]);
    assert.equal(dentro?.[0].noise, false);
    assert.equal(fora?.[0].noise, true);
  });

  it("sem transcrição (lista vazia ou só palavras vazias), null: nenhuma borda vira ruído por falta de dado", () => {
    const e = [edge(3, 204.2, 209.53, { out: true })];
    assert.equal(cutEdgeWordNotes(e, []), null);
    assert.equal(cutEdgeWordNotes(e, undefined), null);
    assert.equal(cutEdgeWordNotes(e, [w(" ", 1, 2)]), null);
  });

  it("sem o transcript completo (só palavras de janela de borda), borda fora das janelas não é ruído: null", () => {
    const e = [edge(3, 204.2, 209.53, { out: true })];
    const soDeJanela = [w("longe", 500, 500.4)];
    assert.equal(cutEdgeWordNotes(e, soDeJanela, false), null);
    assert.equal(cutEdgeWordNotes(e, soDeJanela, true)?.[0].noise, true);
  });

  it("entrada sem palavra antes do corte (só depois) é ruído, word null", () => {
    const [n] = cutEdgeWordNotes([edge(2, 100, 110, { in: true })], [w("depois", 100.5, 101)])!;
    assert.equal(n.edge, "in");
    assert.equal(n.word, null);
    assert.equal(n.noise, true);
  });

  it("o texto diz que o veredito não muda, e nomeia a palavra mais perto", () => {
    const [ruido, fala] = cutEdgeWordNotes([edge(3, 204.2, 209.53, { out: true }, -33.6), edge(7, 1474.4, 1480.77, { in: true })], words)!;
    const t1 = cutEdgeWordNoteText(ruido, clock);
    assert.match(t1, /clipe 3: saída em 209\.53 s com -34 dB fora/);
    assert.match(t1, /provável ruído de fundo/);
    assert.match(t1, /segue SOM CORTADO/);
    assert.match(t1, /"Oi," a 5\.01 s/);
    const t2 = cutEdgeWordNoteText(fala, clock);
    assert.match(t2, /"Pode" cruza o corte/);
    assert.match(t2, /provável fala cortada/);
  });
});

describe("#13742 ruído de sala acima do limiar fixo: o veredito segue SOM CORTADO, o relato diz ruído", () => {
  it("energia sustentada sem palavra transcrita: cutOut continua true e a nota marca noise", () => {
    const SR = 16000;
    const FPS = 30;
    const dur = 12;
    const samples = new Int16Array(dur * SR);
    for (let i = 0; i < samples.length; i++) {
      const t = i / SR;
      // fala de 2 a 5 s; ruído de sala (abaixo da fala, acima do limiar) de 5,2 a 8 s
      const amp = t >= 2 && t < 5 ? 3000 : t >= 5.2 && t < 8 ? 900 : 3;
      samples[i] = Math.round(amp * Math.sin(2 * Math.PI * 220 * t));
    }
    const env = energyEnvelope(samples, SR);
    const level = (a: number, b: number) => maxDbIn(env, a, b);
    const clips = [{ start: 0, end: 0, in: Math.round(1.9 * FPS), out: Math.round(5.5 * FPS), fileId: "file-1", gIn: Math.round(1.9 * FPS), gOut: Math.round(5.5 * FPS) }];
    const words = [w("fala", 2, 4.9)];
    const edges = edgeFindings(clips, FPS, level, -40, { words, durationS: dur });
    assert.equal(edges[0].cutOut, true, "pré-condição: o ruído acima do fixo segue SOM CORTADO (#13194)");
    const notes = cutEdgeWordNotes(edges, words);
    assert.equal(notes?.length, 1);
    assert.equal(notes![0].noise, true);
    assert.equal(notes![0].word, null);
  });
});
