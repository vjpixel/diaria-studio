/** #17654: conferência de sentido do texto dos slides. Todos os agentes são injetados: nenhuma chamada de modelo. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { slideInputsHash, slideRecordPath } from "../scripts/carrossel-narrativo.ts";
import { preview, printStatus, saveStory, writeSpec } from "../scripts/carrossel-rodizio.ts";
import { loadItemState, ROTATION_PLAN } from "../scripts/lib/carousel-rotation-edition.ts";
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

  it("divergência que só aparece na última tentativa ganha 1 reescrita, e o teto é fixo", async (t) => {
    t.mock.method(console, "log", () => {});
    const naoCabe = "palavra ".repeat(80);
    const tarde = fakeAsk([naoCabe, naoCabe, ERRADO, CERTO]);
    assert.equal((await writeSpec(temp(), item, FATOS, "Capa", tarde.ask)).spec.cenas[3].texto, CERTO);

    // Cada conferência aponta uma cena diferente: o total não passa de 4 escritas.
    let n = 0;
    const sempreOutra = fakeAsk([CERTO], () => {
      const bad = 2 + n++;
      return { cenas: [2, 3, 4, 5].map((c) => ({ n: c, ok: c !== bad })) };
    });
    await writeSpec(temp(), item, FATOS, "Capa", sempreOutra.ask);
    assert.equal(sempreOutra.agents().filter((a) => a === "roteirista").length, 4);
  });

  it("#17725: o estado é renovado a cada tentativa e o processo vivo não é dado como morto", async (t) => {
    t.mock.method(console, "log", () => {});
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T00:00:00Z") });
    const dir = temp();
    const seen: Array<{ etapa?: string; detalhe?: string }> = [];
    const f = fakeAsk([ERRADO]);
    // Cada chamada leva 50 min: três tentativas passam de 2 h no total.
    const ask = ((agent: string, input: string) => {
      t.mock.timers.tick(50 * 60_000);
      const s = loadItemState(dir);
      seen.push({ etapa: s?.etapa, detalhe: s?.detalhe });
      return (f.ask as (a: string, i: string) => unknown)(agent, input);
    }) as never;
    await writeSpec(dir, item, FATOS, "Capa", ask);
    assert.deepEqual(seen.map((s) => s.etapa), Array(6).fill("produzindo"));
    assert.equal(seen.at(-1)!.detalhe, "escrevendo a história, tentativa 3");
  });

  it("#17725: JSON inválido no meio não tira o motivo da reprovação do pedido seguinte, e o teto não muda", async (t) => {
    t.mock.method(console, "log", () => {});
    const inputs: string[] = [];
    const ask = ((agent: string, input: string) => {
      if (agent === "carrossel-conferente") return judge(input);
      inputs.push(input);
      if (inputs.length === 2) throw new SyntaxError("Unexpected token no JSON");
      return specWith(ERRADO);
    }) as never;
    const { sentido } = await writeSpec(temp(), item, FATOS, "Capa", ask);
    assert.equal(inputs.length, 3);
    assert.match(inputs[2], /Unexpected token no JSON/);
    assert.match(inputs[2], /cena 4: mudou o sentido dos FATOS: sumiu o 'criadas'/);
    assert.ok(inputs[2].includes(ERRADO), "a versão anterior vai junto");
    assert.equal(sentido.divergencias.length, 1);
  });

  it("reescrita sem conferência não apaga a divergência conhecida", async (t) => {
    t.mock.method(console, "warn", () => {});
    let n = 0;
    const f = fakeAsk([ERRADO, CERTO], (input) => {
      if (n++) throw new AgentCallError("prazo");
      return judge(input);
    });
    const { spec, sentido } = await writeSpec(temp(), item, FATOS, "Capa", f.ask);
    assert.equal(spec.cenas[3].texto, ERRADO);
    assert.deepEqual(sentido.divergencias.map((d) => d.n), [4]);
    assert.equal(sentido.nao_conferido, null);
  });

  it("reescrita que não cabe, ou roteirista fora do ar, fica com a spec divergente que cabia", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const naoCabe = fakeAsk([ERRADO, "palavra ".repeat(80)]);
    assert.equal((await writeSpec(temp(), item, FATOS, "Capa", naoCabe.ask)).sentido.divergencias.length, 1);

    let n = 0;
    const foraDoAr = ((agent: string, input: string) => {
      if (agent === "carrossel-conferente") return judge(input);
      if (n++) throw new AgentCallError("limite de uso");
      return specWith(ERRADO);
    }) as never;
    assert.equal((await writeSpec(temp(), item, FATOS, "Capa", foraDoAr)).sentido.divergencias.length, 1);
    assert.match(String(warn.mock.calls.at(-1)!.arguments[0]), /limite de uso/);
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

  it("cena reprovada que muda de posição leva o aviso junto", () => {
    const dir = temp();
    write(dir, ERRADO, record);
    const spec = fullSpec(ERRADO);
    [spec.cenas[1], spec.cenas[3]] = [spec.cenas[3], spec.cenas[1]];
    writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
    assert.match(meaningWarnings(dir)[0], /^slide 2: /);
  });

  it("saveStory grava a conferência antes da spec", () => {
    const dir = temp();
    saveStory(dir, { spec: fullSpec(ERRADO), sentido: record });
    assert.equal(meaningWarnings(dir).length, 1);
    const interrompido = temp();
    mkdirSync(join(interrompido, "spec.json"));
    assert.throws(() => saveStory(interrompido, { spec: fullSpec(ERRADO), sentido: record }));
    assert.ok(existsSync(join(interrompido, MEANING_FILE)));
  });

  it("'não conferido' e registro ilegível nunca são silêncio", () => {
    const dir = temp();
    write(dir, CERTO, { divergencias: [], nao_conferido: "prazo" });
    assert.match(meaningWarnings(dir)[0], /não conferido.*prazo/);
    writeFileSync(join(dir, MEANING_FILE), "{");
    assert.match(meaningWarnings(dir)[0], /não conferido/);
  });

  it("status do item pronto traz o aviso em `avisos`, e a prévia o mostra", (t) => {
    const ed = join(temp(), "261229");
    const dir = join(ed, "_internal/carrossel", item.id);
    mkdirSync(join(dir, "pintura"), { recursive: true });
    writeFileSync(join(ed, "_internal/01-approved.json"), JSON.stringify({ highlights: [{ url: item.source_url }] }));
    writeFileSync(join(ed, ROTATION_PLAN), JSON.stringify({ edicao: "261229", itens: [item] }));
    writeFileSync(join(dir, "estado.json"), JSON.stringify({ etapa: "pronto", detalhe: "", avisos: [], pid: 1, host: "x", atualizado: new Date().toISOString() }));
    const spec = fullSpec(ERRADO);
    saveStory(dir, { spec, sentido: record });
    const log = t.mock.method(console, "log", () => {});
    printStatus(ed);
    const status = JSON.parse(String(log.mock.calls[0].arguments[0])) as { itens: Array<{ avisos: string[] }> };
    assert.ok(status.itens[0].avisos.some((a) => a.startsWith("slide 4: o sentido pode ter mudado")));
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
    // #18036: o próprio `previa` grava a versão autocontida e devolve o caminho.
    const { embedded } = JSON.parse(String(log.mock.calls.at(-1)!.arguments[0])) as { embedded: { arquivo: string; url: string; ausentes: string[] } };
    assert.match(embedded.url, /^file:.*previa-embedded\.html$/);
    assert.deepEqual(embedded.ausentes, []);
    assert.match(readFileSync(embedded.arquivo, "utf8"), /src="data:image\/jpeg;base64,/);
  });
});
