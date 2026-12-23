import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import sharp from "sharp";
import { buildPlan, effectiveState, parseReview, sourceText, textProblems, toMeasurement, type ItemState } from "../scripts/carrossel-rodizio.ts";
import { composeStill } from "../scripts/carrossel-narrativo.ts";
import { parseJsonReply } from "../scripts/lib/claude-agent-call.ts";
import { FULL_ROTATION_EDITIONS, readRotationConfig, rotationFor, summarizeRotation, type RotationMeasurement } from "../scripts/lib/carousel-rotation.ts";
import { buildStillPrompt, parseNarrativeSpec, type NarrativeSpec } from "../scripts/lib/narrative-carousel.ts";

const ROOT = resolve(import.meta.dirname, "..");
const cfg = { enabled: true, inicio: "261224" };
const scene = { titulo: "Um título", texto: "Uma frase curta.", elenco: "the WOMAN", cena: "She opens a door." };
const spec: NarrativeSpec = { source_url: "https://ex.com/a", personagens: "WOMAN", cenas: Array.from({ length: 5 }, () => scene) };

describe("#16273 rodízio", () => {
  it("anda uma casa por dia útil e pula o fim de semana", () => {
    assert.deepEqual(rotationFor(cfg, "261224", 3), ["animado", "desenho", "atual"]); // quinta
    assert.deepEqual(rotationFor(cfg, "261225", 3), ["desenho", "atual", "animado"]);
    assert.deepEqual(rotationFor(cfg, "261228", 3), ["atual", "animado", "desenho"]); // segunda
  });
  it("em 15 edições cada formato passa 1 vez por destaque e dia da semana", () => {
    const seen = new Set<string>();
    let n = 0;
    for (let d = new Date("2026-12-24T12:00:00Z"); n < FULL_ROTATION_EDITIONS; d = new Date(d.getTime() + 86_400_000)) {
      if ([0, 6].includes(d.getUTCDay())) continue;
      n++;
      rotationFor(cfg, d.toISOString().slice(2, 10).replaceAll("-", ""), 3)!.forEach((f, slot) => seen.add(`${f}/${slot}/${d.getUTCDay()}`));
    }
    assert.equal(seen.size, 45);
  });
  it("2 destaques, desligado e antes do início", () => {
    assert.equal(rotationFor(cfg, "261224", 2)!.length, 2);
    assert.equal(rotationFor({ ...cfg, enabled: false }, "261224", 3), null);
    assert.equal(rotationFor(cfg, "261223", 3), null);
    assert.equal(readRotationConfig({}).enabled, false);
    assert.equal(readRotationConfig(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"))).inicio, "261224");
  });
  it("o formato acompanha a notícia quando a ordem ou o destaque muda", () => {
    const formats = ["animado", "desenho", "atual"] as const;
    const p = buildPlan("261224", ["a", "b", "c"], formats, null);
    assert.deepEqual(p.itens.map((i) => i.formato), [...formats]);
    assert.deepEqual(buildPlan("261224", ["c", "b", "a"], formats, p).itens.map((i) => i.formato), ["atual", "desenho", "animado"]);
    const swapped = buildPlan("261224", ["c", "x", "a"], formats, p);
    assert.equal(swapped.itens[1].formato, "desenho");
    assert.notEqual(swapped.itens[1].id, p.itens[1].id);
  });
});

describe("#16273 produção automática", () => {
  const st = (o: Partial<ItemState>): ItemState => ({ etapa: "produzindo", detalhe: "x", avisos: [], pid: 1, host: "neo", atualizado: "2026-12-23T12:00:00Z", ...o });
  const now = Date.parse("2026-12-23T12:10:00Z");
  it("produção morta vira falha; viva, de outra máquina ou terminada fica", () => {
    assert.equal(effectiveState(st({}), now, "neo", () => false)!.etapa, "falhou");
    assert.equal(effectiveState(st({}), now, "neo", () => true)!.etapa, "produzindo");
    assert.equal(effectiveState(st({ host: "300" }), now, "neo", () => false)!.etapa, "produzindo");
    assert.equal(effectiveState(st({ host: "300" }), now + 3 * 3600_000, "neo", () => false)!.etapa, "falhou");
    assert.equal(effectiveState(st({ etapa: "aprovado" }), now, "neo", () => false)!.etapa, "aprovado");
  });
  it("lê os fatos do post e dos cards, sem hashtag nem comentário", () => {
    const md = "# Social\n\n## d1\n<!-- x -->\nTexto do post.\n\n#IA #x\n\n## d1-cards\n\nUm.\n\nDois.\n\n## d2\nOutro.\n";
    const t = sourceText(md, "d1");
    assert.match(t, /Texto do post\.[\s\S]*Dois\./);
    assert.doesNotMatch(t, /#IA|Outro|<!--/);
    assert.throws(() => sourceText(md, "d3"));
  });
  it("recusa texto com travessão, seta, link ou que não cabe", async () => {
    assert.deepEqual(await textProblems(spec), []);
    const bad = { ...spec, cenas: [{ ...scene, texto: "Um — dois" }, { ...scene, texto: "Veja https://x.com" }, { ...scene, texto: "palavra ".repeat(80) }] };
    const p = await textProblems(bad);
    for (const n of [1, 2, 3]) assert.ok(p.some((x) => x.startsWith(`cena ${n}:`)), `cena ${n}`);
  });
  it("veredito do revisor: cena sem resposta ou reprovada sem conserto é erro, nunca aprovação", () => {
    assert.deepEqual(parseReview({ cenas: [{ n: 2, ok: true }] }, [2]).map((c) => c.ok), [true]);
    assert.throws(() => parseReview({ cenas: [{ n: 1, ok: true }] }, [1, 2]), /cena 2/);
    assert.throws(() => parseReview({ cenas: [{ n: 1, ok: false, problema: "x" }] }, [1]), /sem reescrever/);
    assert.deepEqual(parseJsonReply("```json\n{\"a\":1}\n```"), { a: 1 });
    assert.throws(() => parseJsonReply("nada"));
  });
  it("desenho: spec, prompt de uma pintura só e slide 1080x1350", async () => {
    assert.throws(() => parseNarrativeSpec({ ...spec, formato: "gif" }), /formato/);
    const s = parseNarrativeSpec({ ...spec, formato: "desenho" });
    assert.equal(s.formato, "desenho");
    const p = buildStillPrompt(s, scene, true);
    assert.match(p, /no grid/);
    assert.match(p, /ONLY the WOMAN/);
    const dir = mkdtempSync(join(tmpdir(), "rod-"));
    const img = (w: number, h: number, c: string) => sharp({ create: { width: w, height: h, channels: 3, background: c } }).jpeg().toBuffer();
    writeFileSync(join(dir, "a.jpg"), await img(1600, 1200, "#a00"));
    writeFileSync(join(dir, "b.jpg"), await img(1080, 1350, "#fff"));
    await composeStill(join(dir, "a.jpg"), join(dir, "b.jpg"), join(dir, "o.jpg"));
    const m = await sharp(join(dir, "o.jpg")).metadata();
    assert.deepEqual([m.width, m.height], [1080, 1350]);
  });
});

describe("#16273 medição", () => {
  const insights = { data: ["reach", "views", "likes", "comments", "saved", "shares", "total_interactions"].map((name, i) => ({ name, values: [{ value: 10 + i }] })) };
  const base = { edicao: "261224", destaque: "d1", media_id: "1", medido_em: "x", pedido: "animado" as const };
  it("animado que saiu parado não conta como animado; métrica ausente é erro, não zero", () => {
    assert.equal(toMeasurement(base, { children: { data: [{ media_type: "VIDEO" }] } }, insights).formato, "animado");
    assert.equal(toMeasurement(base, { children: { data: [{ media_type: "IMAGE" }] } }, insights).formato, "animado_parado");
    assert.throws(() => toMeasurement(base, { children: { data: [{ media_type: "IMAGE" }] } }, { data: [] }), /reach/);
    assert.throws(() => toMeasurement(base, {}, insights), /slides/);
  });
  const rows = (n: number, rate: Record<string, number>, reach: number) =>
    Array.from({ length: n }, (_, e) => ["animado", "desenho", "atual"].map((formato) => ({ edicao: String(e), destaque: "d1", formato, reach, total_interactions: Math.round(reach * rate[formato]) }) as unknown as RotationMeasurement)).flat();
  it("só conclui com a volta completa e faixas separadas", () => {
    assert.match(summarizeRotation([]).conclusao, /cedo/);
    assert.match(summarizeRotation(rows(5, { animado: 0.3, desenho: 0.1, atual: 0.1 }, 1000)).conclusao, /cedo/);
    assert.match(summarizeRotation(rows(15, { animado: 0.15, desenho: 0.1, atual: 0.1 }, 14)).conclusao, /sem diferença clara/);
    assert.match(summarizeRotation(rows(15, { animado: 0.3, desenho: 0.1, atual: 0.1 }, 1000)).conclusao, /^animado/);
  });
});

describe("#16273 fiação", () => {
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
  it("o gate 4 dispara depois do sentinel, a Etapa 5 confere, e o publisher grava o formato", () => {
    const gate = read(".claude/agents/orchestrator-stage-4-gate.md");
    assert.ok(gate.indexOf("carrossel-rodizio.ts iniciar") > gate.indexOf("pipeline-sentinel.ts write"));
    assert.match(read(".claude/skills/diaria-5-publicacao/SKILL.md"), /carrossel-rodizio\.ts status/);
    assert.match(read("scripts/publish-instagram.ts"), /carousel_format:/);
    assert.ok(existsSync(join(ROOT, "scripts/carrossel/previa.html")));
  });
});
