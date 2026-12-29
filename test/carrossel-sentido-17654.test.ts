/** #17654: conferência de sentido do texto dos slides. Todos os agentes são injetados: nenhuma chamada de modelo. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { slideInputsHash, slideRecordPath } from "../scripts/carrossel-narrativo.ts";
import { preview, writeSpec } from "../scripts/carrossel-rodizio.ts";
import { ROTATION_PLAN } from "../scripts/lib/carousel-rotation-edition.ts";
import { MEANING_FILE, meaningWarnings, type MeaningRecord } from "../scripts/lib/carrossel-sentido.ts";
import { AgentCallError } from "../scripts/lib/claude-agent-call.ts";
import { parseNarrativeSpec, type NarrativeSpec } from "../scripts/lib/narrative-carousel.ts";

const scene = { titulo: "Um título", texto: "Uma frase curta.", elenco: "the WOMAN", cena: "She opens a door." };
const ERRADO = "Buscava contas em massa.";
const CERTO = "Buscava contas criadas em massa.";
const FATOS = "O agente buscava contas criadas em massa.";
const specWith = (texto: string) => ({ personagens: "WOMAN", cenas: [scene, scene, scene, { ...scene, texto }, scene] });
const item = { id: "desenho-1", formato: "desenho" as const, source_url: "https://ex.com/a" };
const temp = () => mkdtempSync(join(tmpdir(), "sentido-17654-"));

/** Conferente fiel ao texto recebido: reprova a cena 4 enquanto o slide disser `ERRADO`. */
const judge = (input: string) => ({ cenas: [2, 3, 4, 5].map((n) => (n === 4 && input.includes(ERRADO) ? { n, ok: false, problema: "sumiu o 'criadas'" } : { n, ok: true })) });

function fakeAsk(texts: string[], conferente: (input: string) => unknown = judge) {
  const calls: Array<{ agent: string; input: string }> = [];
  let written = 0;
  const ask = ((agent: string, input: string) => {
    calls.push({ agent, input });
    if (agent === "carrossel-conferente") return conferente(input);
    return specWith(texts[Math.min(written++, texts.length - 1)]);
  }) as never;
  return { ask, calls, agents: () => calls.map((c) => c.agent.replace("carrossel-", "")) };
}

describe("#17654 writeSpec", () => {
  it("texto fiel passa na primeira, sem aviso; a capa não é conferida", async () => {
    const f = fakeAsk([CERTO]);
    const { spec, sentido } = await writeSpec(temp(), item, FATOS, "Capa aprovada", f.ask);
    assert.deepEqual(sentido, { divergencias: [], nao_conferido: null });
    assert.equal(spec.cenas[3].texto, CERTO);
    assert.deepEqual(f.agents(), ["roteirista", "conferente"]);
    const input = f.calls[1].input;
    assert.ok(input.includes(FATOS));
    assert.doesNotMatch(input, /"n": 1,/);
  });

  it("divergência volta ao roteirista com o motivo e o texto reescrito sai limpo", async () => {
    const f = fakeAsk([ERRADO, CERTO]);
    const { spec, sentido } = await writeSpec(temp(), item, FATOS, "Capa", f.ask);
    assert.equal(spec.cenas[3].texto, CERTO);
    assert.deepEqual(sentido.divergencias, []);
    assert.deepEqual(f.agents(), ["roteirista", "conferente", "roteirista", "conferente"]);
    assert.match(f.calls[2].input, /cena 4: mudou o sentido dos FATOS: sumiu o 'criadas'/);
  });

  it("divergência persistente não derruba: a spec sai com o registro da cena", async () => {
    const f = fakeAsk([ERRADO]);
    const { spec, sentido } = await writeSpec(temp(), item, FATOS, "Capa", f.ask);
    assert.equal(spec.cenas[3].texto, ERRADO);
    assert.deepEqual(sentido.divergencias.map((d) => [d.n, d.texto]), [[4, ERRADO]]);
    assert.equal(f.agents().filter((a) => a === "roteirista").length, 3);
  });

  it("reescrita que não cabe, ou roteirista fora do ar, fica com a spec divergente que cabia", async () => {
    const naoCabe = fakeAsk([ERRADO, "palavra ".repeat(80)]);
    assert.equal((await writeSpec(temp(), item, FATOS, "Capa", naoCabe.ask)).sentido.divergencias.length, 1);

    let n = 0;
    const foraDoAr = ((agent: string, input: string) => {
      if (agent === "carrossel-conferente") return judge(input);
      if (n++) throw new AgentCallError("limite de uso");
      return specWith(ERRADO);
    }) as never;
    assert.equal((await writeSpec(temp(), item, FATOS, "Capa", foraDoAr)).sentido.divergencias.length, 1);
  });

  it("falha da conferência vira 'não conferido', sem nova escrita e sem derrubar", async () => {
    const falhas: Array<(input: string) => unknown> = [
      () => {
        throw new AgentCallError("carrossel-conferente: prazo");
      },
      () => {
        throw new SyntaxError("Unexpected token");
      },
      () => ({ cenas: [{ n: 2, ok: true }] }),
      () => ({}),
    ];
    for (const falha of falhas) {
      const f = fakeAsk([CERTO], falha);
      const { sentido } = await writeSpec(temp(), item, FATOS, "Capa", f.ask);
      assert.ok(sentido.nao_conferido);
      assert.deepEqual(f.agents(), ["roteirista", "conferente"]);
    }
  });
});

const fullSpec = (texto: string): NarrativeSpec => parseNarrativeSpec({ ...specWith(texto), source_url: item.source_url, formato: "desenho" });
const record: MeaningRecord = { divergencias: [{ n: 4, titulo: scene.titulo, texto: ERRADO, problema: "sumiu o 'criadas'" }], nao_conferido: null };

describe("#17654 avisos", () => {
  const write = (dir: string, texto: string, r: MeaningRecord) => {
    writeFileSync(join(dir, "spec.json"), JSON.stringify(fullSpec(texto)));
    writeFileSync(join(dir, MEANING_FILE), JSON.stringify(r));
  };

  it("aviso vale enquanto o texto reprovado está na spec", () => {
    const dir = temp();
    assert.deepEqual(meaningWarnings(dir), []);
    write(dir, ERRADO, record);
    assert.match(meaningWarnings(dir)[0], /^slide 4: .*sumiu o 'criadas'/);
    write(dir, CERTO, record);
    assert.deepEqual(meaningWarnings(dir), []);
  });

  it("'não conferido' e registro ilegível nunca são silêncio", () => {
    const dir = temp();
    write(dir, CERTO, { divergencias: [], nao_conferido: "prazo" });
    assert.match(meaningWarnings(dir)[0], /não conferido.*prazo/);
    writeFileSync(join(dir, MEANING_FILE), "{");
    assert.match(meaningWarnings(dir)[0], /não conferido/);
  });

  it("a prévia mostra o aviso do item", async () => {
    const ed = join(temp(), "261229");
    const dir = join(ed, "_internal/carrossel", item.id);
    mkdirSync(join(dir, "pintura"), { recursive: true });
    writeFileSync(join(ed, "_internal/01-approved.json"), JSON.stringify({ highlights: [{ url: item.source_url }] }));
    writeFileSync(join(ed, ROTATION_PLAN), JSON.stringify({ edicao: "261229", itens: [item] }));
    writeFileSync(join(dir, "estado.json"), JSON.stringify({ etapa: "pronto", detalhe: "", avisos: [], pid: 1, host: "x", atualizado: new Date().toISOString() }));
    write(dir, ERRADO, record);
    const spec = fullSpec(ERRADO);
    for (const [k, cena] of spec.cenas.entries()) {
      const n = k + 1;
      writeFileSync(join(dir, `roteiro-${n}.jpg`), "r");
      writeFileSync(join(dir, `slide-${n}.jpg`), "s");
      writeFileSync(slideRecordPath(dir, n), JSON.stringify({ hash: slideInputsHash(dir, cena, n, "desenho"), avisos: "" }));
    }
    writeFileSync(join(dir, "convite.jpg"), "c");
    assert.equal(preview(ed), 0);
    const html = readFileSync(join(ed, "_internal/carrossel/previa/index.html"), "utf8");
    assert.match(html, /<strong>Atenção:<\/strong> slide 4: o sentido pode ter mudado/);
  });
});
