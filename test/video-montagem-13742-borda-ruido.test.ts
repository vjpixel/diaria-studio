/**
 * #13742: na 261119 o verify-xml acusou 25 bordas com SOM CORTADO e o relato
 * do Gate 2 não separava as de ruído de fundo (nenhuma palavra transcrita perto)
 * das de fala cortada (palavra colada no corte). Cada borda acusada sai com a
 * palavra mais perto do lado de fora; a sem palavra no raio vira "provável
 * ruído" e, por decisão do editor de 31/12, só [aviso] (fora do exit 1). Com
 * palavra no raio ou sem transcrição, segue erro (#13194). Desde o #18085 o
 * rebaixamento também exige a retranscrição da borda; sem pausa entre a
 * palavra do clipe e o corte o aviso sai marcado (`listen`). `QUIET` abaixo dá
 * a retranscrição e a pausa.
 *
 * Os tempos abaixo são os da 261119 (`verify-xml.json` e `transcript.json`).
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { edgeRetranscriptionAt, stampTranscript, transcriptIsFromAudio } from "../scripts/video-montagem.ts";
import { energyEnvelope, maxDbIn } from "../scripts/lib/diaria/video-cut-refine.ts";
import {
  cutEdgeWordNotes,
  cutEdgeWordNoteText,
  demoteNoiseEdges,
  EDGE_WORD_NEAR_S,
  edgeFindings,
  edgeLine,
  nearestOutsideWord,
  type EdgeFinding,
  type NoiseEvidence,
} from "../scripts/lib/diaria/video-xml-verify.ts";

const w = (text: string, start: number, end: number) => ({ text, start, end });
const clock = (s: number) => `${s.toFixed(2)} s`;

/** Áudio de ruído limpo (#18085): borda retranscrita sem nada a mais e silêncio entre a palavra do clipe e o corte. */
const QUIET: NoiseEvidence = { retranscribed: () => [], levelDb: () => -90 };
const notesFor = (edges: EdgeFinding[], words: Parameters<typeof cutEdgeWordNotes>[1], full = true) => cutEdgeWordNotes(edges, words, full, QUIET);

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
  const words = [w("Pode", 1474.26, 1475.06), w("Oi,", 214.54, 214.78), w("Segundo,", 877.94, 878.5), w("fim", 208.9, 209.4)];

  it("saída sem palavra a 0,6 s (a mais perto a 5 s) é provável ruído; entrada com palavra cruzando o corte não", () => {
    const notes = notesFor([edge(3, 204.2, 209.5333, { out: true }, -33.6), edge(7, 1474.4, 1480.77, { in: true })], words);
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
    assert.deepEqual(notesFor([soft], words), []);
  });

  it("palavra no limite do raio ainda é fala; logo depois do raio é ruído", () => {
    const at = 100;
    const dentro = notesFor([edge(1, 90, at, { out: true })], [w("dentro", 99, 99.5), w("x", at + EDGE_WORD_NEAR_S, at + 1)]);
    const fora = notesFor([edge(1, 90, at, { out: true })], [w("dentro", 99, 99.5), w("x", at + EDGE_WORD_NEAR_S + 0.01, at + 1)]);
    assert.equal(dentro?.[0].noise, false);
    assert.equal(fora?.[0].noise, true);
  });

  it("sem transcrição (lista vazia ou só palavras vazias), null: nenhuma borda vira ruído por falta de dado", () => {
    const e = [edge(3, 204.2, 209.53, { out: true })];
    assert.equal(notesFor(e, []), null);
    assert.equal(notesFor(e, undefined), null);
    assert.equal(notesFor(e, [w(" ", 1, 2)]), null);
  });

  it("sem o transcript completo (só palavras de janela de borda), borda fora das janelas não é ruído: null", () => {
    const e = [edge(3, 204.2, 209.53, { out: true })];
    const soDeJanela = [w("fim", 208.9, 209.4), w("longe", 500, 500.4)];
    assert.equal(notesFor(e, soDeJanela, false), null);
    assert.equal(notesFor(e, soDeJanela, true)?.[0].noise, true);
  });

  it("entrada sem palavra antes do corte (só depois) é ruído, word null", () => {
    const [n] = notesFor([edge(2, 100, 110, { in: true })], [w("depois", 100.5, 101)])!;
    assert.equal(n.edge, "in");
    assert.equal(n.word, null);
    assert.equal(n.noise, true);
  });

  it("o texto diz que o ruído não conta como erro, e nomeia a palavra mais perto", () => {
    const [ruido, fala] = notesFor([edge(3, 204.2, 209.53, { out: true }, -33.6), edge(7, 1474.4, 1480.77, { in: true })], words)!;
    const t1 = cutEdgeWordNoteText(ruido, clock);
    assert.match(t1, /clipe 3: saída em 209\.53 s com -34 dB fora/);
    assert.match(t1, /provável ruído de fundo/);
    assert.match(t1, /\[aviso\], não conta como erro/);
    assert.doesNotMatch(t1, /SOM CORTADO/);
    assert.match(t1, /"Oi," a 5\.01 s/);
    const t2 = cutEdgeWordNoteText(fala, clock);
    assert.match(t2, /"Pode" cruza o corte/);
    assert.match(t2, /provável fala cortada/);
  });
});

describe("#13742 demoteNoiseEdges: borda sem palavra no raio vira [aviso]", () => {
  const words = [w("fim", 208.9, 209.4), w("Pode", 1474.26, 1475.06), w("Oi,", 214.54, 214.78)];
  const isError = (e: EdgeFinding) => e.cutIn || e.cutOut;
  const run = (edges: EdgeFinding[], notes = notesFor(edges, words)) => demoteNoiseEdges(edges, notes);

  it("sem palavra a 0,6 s deixa de ser erro; com palavra no raio segue erro", () => {
    const edges = [edge(3, 204.2, 209.53, { out: true }), edge(7, 1474.4, 1480.77, { in: true })];
    const judged = run(edges);
    assert.deepEqual(judged.filter(isError).map((e) => e.clip), [7]);
    assert.equal(judged[0].noiseOut, true);
    assert.match(edgeLine(judged[0], clock), /\[aviso\] sem palavra transcrita a 0\.6 s/);
    assert.doesNotMatch(edgeLine(judged[0], clock), /SOM CORTADO/);
    assert.match(edgeLine(judged[1], clock), /SOM CORTADO/);
    assert.equal(edges[0].cutOut, true, "a entrada não é alterada");
  });

  it("clipe com uma borda de ruído e outra com palavra segue erro pela segunda", () => {
    const [e] = run([edge(7, 1474.4, 1600, { in: true, out: true })]);
    assert.equal(e.cutIn, true);
    assert.equal(e.cutOut, false);
    assert.equal(e.noiseOut, true);
  });

  it("sem transcrição (notas null), segue erro", () => {
    const edges = [edge(3, 204.2, 209.53, { out: true })];
    assert.equal(run(edges, notesFor(edges, [])).filter(isError).length, 1);
    assert.equal(run(edges, notesFor(edges, words, false)).filter(isError).length, 1);
  });

  it("o cmdVerifyXml conta só as bordas que sobraram como erro", () => {
    const src = readFileSync(new URL("../scripts/video-montagem.ts", import.meta.url), "utf8");
    const body = src.slice(src.indexOf("function cmdVerifyXml("), src.indexOf("// ── Rosto automático"));
    assert.ok(body.includes("demoteNoiseEdges(edges, cutWords)"));
    assert.ok(body.includes("bad += issues.length + cutErrors.length + findings.length;"));
    assert.ok(body.includes("cutTotal += cutErrors.length;"));
  });
});

describe("#13742 transcript velho não rebaixa borda", () => {
  const withState = (fn: (ctx: { stateDir: string }, audio: string, transcript: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "borda-13742-"));
    try {
      const audio = join(dir, "audio.wav");
      const transcript = join(dir, "transcript.json");
      writeFileSync(audio, "audio do bruto A");
      writeFileSync(transcript, '{"segments":[]}');
      fn({ stateDir: dir }, audio, transcript);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("só há prova para o par audio.wav + transcript.json carimbado", () => {
    withState((ctx, audio, transcript) => {
      assert.equal(transcriptIsFromAudio(ctx, audio), false, "sem transcript.meta.json");
      stampTranscript(ctx, audio);
      assert.equal(transcriptIsFromAudio(ctx, audio), true);
      writeFileSync(transcript, '{"segments":[],"editado":true}');
      assert.equal(transcriptIsFromAudio(ctx, audio), false, "transcript trocado");
      stampTranscript(ctx, audio);
      writeFileSync(audio, "audio de OUTRO bruto");
      assert.equal(transcriptIsFromAudio(ctx, audio), false, "bruto trocado sem retranscrever");
    });
  });

  it("meta ilegível não é prova", () => {
    withState((ctx, audio) => {
      writeFileSync(join(ctx.stateDir, "transcript.meta.json"), "{");
      assert.equal(transcriptIsFromAudio(ctx, audio), false);
    });
  });

  it("sem prova, a borda sem palavra no raio segue erro", () => {
    const edges = [edge(3, 204.2, 209.53, { out: true })];
    withState((ctx, audio) => {
      const notes = notesFor(edges, [w("fim", 208.9, 209.4), w("Oi,", 214.54, 214.78)], transcriptIsFromAudio(ctx, audio));
      assert.equal(demoteNoiseEdges(edges, notes)[0].cutOut, true);
    });
  });

  it("o verify-xml exige a prova, e o transcribe só a grava quando transcreve", () => {
    const src = readFileSync(new URL("../scripts/video-montagem.ts", import.meta.url), "utf8");
    const verify = src.slice(src.indexOf("function cmdVerifyXml("), src.indexOf("// ── Rosto automático"));
    assert.ok(verify.includes("hasTranscript && transcriptIsFromAudio(ctx, audio)"));
    assert.ok(verify.includes("cutEdgeWordNotes(cut, edgeCtx.ctx.words, provenTranscript, {"));
    const transcribe = src.slice(src.indexOf("function cmdTranscribe("), src.indexOf("function loadDecupagemPlan("));
    assert.match(transcribe, /alignFromAudio\([^\n]+\n\s+stampTranscript\(ctx, audio\);/);
    assert.match(transcribe, /transcribeWithPython\([^\n]+\n\s+stampTranscript\(ctx, audio\);/);
    assert.equal(transcribe.split("stampTranscript(").length - 1, 2);
  });
});

describe("#13742 ruído de sala acima do limiar fixo: sem palavra transcrita, vira [aviso]", () => {
  it("energia sustentada sem palavra transcrita: o build segue vendo cutOut, o verify rebaixa", () => {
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
    assert.equal(edges[0].cutOut, true, "pré-condição: o ruído acima do fixo sai acusado do edgeFindings (#13194)");
    const notes = cutEdgeWordNotes(edges, words, true, { retranscribed: () => [], levelDb: level });
    assert.equal(notes?.length, 1);
    assert.equal(notes![0].noise, true);
    assert.equal(notes![0].word, null);
    assert.equal(demoteNoiseEdges(edges, notes)[0].cutOut, false);
  });
});

describe("#18085 item 1: cauda que o Whisper encerrou antes da voz é marcada, não reprova", () => {
  const SR = 16000;
  const FPS = 30;
  // fala de 2 s até `voiceEnd`; o Whisper encerra a palavra em 4,9; corte em 5,5.
  const judge = (amp: (t: number) => number) => {
    const samples = new Int16Array(12 * SR);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.round(amp(i / SR) * Math.sin((2 * Math.PI * 220 * i) / SR));
    const env = energyEnvelope(samples, SR);
    const level = (a: number, b: number) => maxDbIn(env, a, b);
    const gIn = Math.round(1.9 * FPS);
    const gOut = Math.round(5.5 * FPS);
    const words = [w("fala", 2, 4.9)];
    const edges = edgeFindings([{ start: 0, end: 0, in: gIn, out: gOut, fileId: "file-1", gIn, gOut }], FPS, level, -40, { words, durationS: 12 });
    assert.equal(edges[0].cutOut, true, "pré-condição");
    const [note] = cutEdgeWordNotes(edges, words, true, { retranscribed: () => [], levelDb: level })!;
    return { note, judged: demoteNoiseEdges(edges, [note])[0] };
  };

  it("voz contínua da palavra até além do corte: [aviso] marcado para ouvir primeiro", () => {
    const { note, judged } = judge((t) => (t >= 2 && t < 5.8 ? 3000 : 3));
    assert.equal(note.noise, true);
    assert.equal(note.listen, "energia-continua");
    assert.equal(note.held, undefined);
    assert.equal(judged.cutOut, false);
    assert.match(cutEdgeWordNoteText(note, clock), /não conta como erro.*OUVIR PRIMEIRO.*contínuo/);
    assert.match(edgeLine(judged, clock), /\[aviso\]/);
  });

  it("vale curto como a oclusão de um \"t\" (50 ms) não é pausa: mantém a marca", () => {
    const { note, judged } = judge((t) => (t >= 2 && t < 5.8 && !(t >= 5.1 && t < 5.15) ? 3000 : 3));
    assert.equal(judged.cutOut, false);
    assert.equal(note.listen, "energia-continua");
  });

  it("som separado da palavra por uma pausa: [aviso] sem marca", () => {
    const { note, judged } = judge((t) => (t >= 2 && t < 5 ? 3000 : t >= 5.2 && t < 8 ? 900 : 3));
    assert.equal(judged.cutOut, false);
    assert.equal(note.listen, undefined);
  });

  it("corte de 868,60 s da 261119 (palavra termina 0,14 s antes, som contínuo): [aviso]", () => {
    const e = [edge(38, 860, 868.6, { out: true })];
    const notes = cutEdgeWordNotes(e, [w("fim", 868, 868.46)], true, { retranscribed: () => [], levelDb: () => -33 })!;
    assert.equal(notes[0].noise, true);
    assert.equal(notes[0].listen, "energia-continua");
    assert.equal(demoteNoiseEdges(e, notes)[0].cutOut, false);
  });

  it("entrada: som contínuo do corte até a 1ª palavra do clipe leva a marca", () => {
    const e = [edge(1, 100, 110, { in: true })];
    const words = [w("Oi", 100.3, 101)];
    const notes = cutEdgeWordNotes(e, words, true, { retranscribed: () => [], levelDb: () => -20 })!;
    assert.equal(notes[0].noise, true);
    assert.equal(notes[0].listen, "energia-continua");
    assert.equal(notesFor(e, words)![0].listen, undefined);
  });

  it("sem palavra do clipe para medir: [aviso] com a marca", () => {
    const [n] = notesFor([edge(1, 100, 110, { out: true })], [w("longe", 500, 501)])!;
    assert.equal(n.noise, true);
    assert.equal(n.listen, "sem-palavra-interna");
    assert.match(cutEdgeWordNoteText(n, clock), /OUVIR PRIMEIRO.*palavra do clipe/);
  });
});

describe("#18085 item 2: sem edge-retranscribe.json válido para a borda, não rebaixa", () => {
  const audio = { size: 10, mtimeMs: 1, sha256: "a" };
  const at = (cache: Parameters<typeof edgeRetranscriptionAt>[0]["cache"], edgeSide: "in" | "out" = "out", atS = 209.53, dur = 900) =>
    edgeRetranscriptionAt({ cache, audio }, edgeSide, atS, dur);
  const cached = (windows: Record<string, Array<ReturnType<typeof w>>>, sha256 = "a") => ({ audio: { ...audio, sha256 }, windows });

  it("ausente/ilegível, de outro áudio ou sem janela cobrindo a borda: null", () => {
    assert.equal(at(null), null);
    assert.equal(at({ audio }), null);
    assert.equal(at(cached({ "207.93-209.83": [] }, "outro")), null);
    assert.equal(at(cached({ "100.00-101.90": [] })), null);
    assert.equal(at(cached({ "207.93-209.53": [] })), null, "janela que para no corte não ouviu o lado de fora");
    assert.equal(at(cached({ "209.53-211.00": [] }), "in"), null);
  });

  it("janela do mesmo áudio cobrindo o corte vale, mesmo sem palavra ouvida", () => {
    assert.deepEqual(at(cached({ "207.93-209.83": [] })), []);
    assert.deepEqual(at(cached({ "209.23-211.13": [] }), "in"), []);
    assert.deepEqual(at(cached({ "207.93-209.60": [] }), "out", 209.53, 209.6), [], "fim do bruto");
  });

  it("palavra ouvida só pela janela curta demais para provar silêncio segue fala cortada (261119, 1474,40 s)", () => {
    const pode = w("Pode", 1474.26, 1475.06);
    const heard = at(cached({ "1474.26-1476.16": [pode], "1474.09-1475.99": [] }), "in", 1474.4, 1600)!;
    const edges = [edge(7, 1474.4, 1480, { in: true })];
    const [n] = cutEdgeWordNotes(edges, [w("aqui", 1476, 1476.4)], true, { retranscribed: () => heard, levelDb: () => -90 })!;
    assert.equal(n.word?.text, "Pode");
    assert.equal(demoteNoiseEdges(edges, [n])[0].cutIn, true);
    assert.equal(at(cached({ "1474.26-1476.16": [pode] }), "in", 1474.4, 1600), null, "sozinha, não prova silêncio");
  });

  it("borda sem retranscrição segue erro, com o motivo", () => {
    const edges = [edge(3, 204.2, 209.53, { out: true })];
    const notes = cutEdgeWordNotes(edges, [w("fim", 208.9, 209.4)], true, { retranscribed: () => at(null), levelDb: () => -90 })!;
    assert.equal(notes[0].held, "sem-retranscricao");
    assert.equal(demoteNoiseEdges(edges, notes)[0].cutOut, true);
    assert.match(cutEdgeWordNoteText(notes[0], clock), /edge-retranscribe\.json.*segue erro/);
  });

  it("fala que o VAD descartou e só a retranscrição ouviu segue fala cortada", () => {
    const edges = [edge(3, 204.2, 209.53, { out: true })];
    const heard = at(cached({ "207.93-209.83": [w("mesmo", 209.6, 209.8)] }))!;
    const [n] = cutEdgeWordNotes(edges, [w("fim", 208.9, 209.4)], true, { retranscribed: () => heard, levelDb: () => -90 })!;
    assert.equal(n.noise, false);
    assert.equal(n.word?.text, "mesmo");
  });

  it("o verify-xml usa a retranscrição e o envelope em que a borda foi medida", () => {
    const src = readFileSync(new URL("../scripts/video-montagem.ts", import.meta.url), "utf8");
    const verify = src.slice(src.indexOf("function cmdVerifyXml("), src.indexOf("// ── Rosto automático"));
    assert.match(verify, /retranscribed: \(edge, atS\) => edgeRetranscriptionAt\(edgeWordsInput, edge, atS, pf\.source\.durationS\)/);
    assert.match(verify, /levelDb: \(a, b\) => maxDbIn\(edgeEnv, a, b\)/);
  });
});
