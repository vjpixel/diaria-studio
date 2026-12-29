import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import sharp from "sharp";
import { applyCoverTitle, approvedCoverTitle, buildPlan, effectiveState, parseReview, PE_FOLGA, repaintable, sheetNote, sourceText, textProblems, textZonePct, toMeasurement, writeSpec, type ItemState } from "../scripts/carrossel-rodizio.ts";
import { composeStill, rawSheetScenes, SHEET_REFUSED, writeReviewSheet } from "../scripts/carrossel-narrativo.ts";
import { AgentCallError, askProjectAgent, parseJsonReply } from "../scripts/lib/claude-agent-call.ts";
import { ClaudeCliError } from "../scripts/lib/claude-cli-subprocess.ts";
import { formatRotationReport, FULL_ROTATION_EDITIONS, readRotationConfig, rotationFor, summarizeRotation, type RotationMeasurement } from "../scripts/lib/carousel-rotation.ts";
import { buildStillPrompt, parseNarrativeSpec, type NarrativeSpec } from "../scripts/lib/narrative-carousel.ts";

const ROOT = resolve(import.meta.dirname, "..");
const cfg = { enabled: true, inicio: "261224" };
const scene = { titulo: "Um título", texto: "Uma frase curta.", elenco: "the WOMAN", cena: "She opens a door." };
const spec: NarrativeSpec = { source_url: "https://ex.com/a", personagens: "WOMAN", cenas: Array.from({ length: 5 }, () => scene) };

describe("#16273 rodízio", () => {
  it("anda uma casa por dia útil e pula o fim de semana", () => {
    assert.deepEqual(rotationFor(cfg, "261224", 3), ["desenho", "video", "atual"]); // quinta
    assert.deepEqual(rotationFor(cfg, "261225", 3), ["video", "atual", "desenho"]);
    assert.deepEqual(rotationFor(cfg, "261228", 3), ["atual", "desenho", "video"]); // segunda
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
  it("#16669: três formatos por edição, nunca o carrossel de vídeos", () => {
    for (let d = 24; d <= 31; d++) assert.deepEqual([...rotationFor(cfg, `2612${d}`, 3)!].sort(), ["atual", "desenho", "video"]);
  });
  it("#16669: plano gravado com animado continua valendo para a mesma notícia", () => {
    const antigo = buildPlan("261224", ["a", "b", "c"], ["animado", "video", "atual"], null);
    const p = buildPlan("261224", ["b", "a", "c"], ["desenho", "video", "atual"], antigo);
    assert.deepEqual(p.itens.map((i) => i.formato), ["video", "animado", "atual"]);
    // Notícia nova no lugar da que tinha animado não herda o formato aposentado.
    assert.equal(buildPlan("261224", ["x", "b", "c"], ["desenho", "video", "atual"], antigo).itens[0].formato, "desenho");
  });
  it("o formato acompanha a notícia quando a ordem ou o destaque muda", () => {
    const formats = ["desenho", "video", "atual"] as const;
    const p = buildPlan("261224", ["a", "b", "c"], formats, null);
    assert.deepEqual(p.itens.map((i) => i.formato), [...formats]);
    assert.deepEqual(buildPlan("261224", ["c", "b", "a"], formats, p).itens.map((i) => i.formato), ["atual", "video", "desenho"]);
    const swapped = buildPlan("261224", ["c", "x", "a"], formats, p);
    assert.equal(swapped.itens[1].formato, "video");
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
    assert.equal(effectiveState(st({}), now + 3 * 3600_000, "neo", () => true)!.etapa, "falhou"); // PID reaproveitado
    assert.equal(effectiveState(st({ etapa: "aprovado" }), now, "neo", () => false)!.etapa, "aprovado");
  });
  it("falha do Claude mostra a causa e não é confundida com texto recusado", () => {
    const call = () => {
      throw new ClaudeCliError("claude CLI falhou", { status: 1, stdout: "", stderr: "usage limit reached", command: "claude" });
    };
    assert.throws(() => askProjectAgent("carrossel-roteirista", "x", { rootDir: ROOT, cwd: ROOT, tools: [], timeoutMs: 1, call }), (e: Error) => e instanceof AgentCallError && /usage limit/.test(e.message));
    let n = 0;
    const lento = () => {
      if (++n === 1) throw new ClaudeCliError("prazo", { status: null, stdout: "", stderr: "", command: "claude", timedOut: true });
      return '{"a":1}';
    };
    assert.deepEqual(askProjectAgent("carrossel-roteirista", "x", { rootDir: ROOT, cwd: ROOT, tools: [], timeoutMs: 1, call: lento }), { a: 1 });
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
    const bad = { ...spec, cenas: [scene, { ...scene, texto: "Um — dois" }, { ...scene, texto: "Veja https://x.com" }, { ...scene, texto: "palavra ".repeat(80) }] };
    const p = await textProblems(bad);
    for (const n of [2, 3, 4]) assert.ok(p.some((x) => x.startsWith(`cena ${n}:`)), `cena ${n}`);
  });
  it("#16669: o título da capa é o aprovado do destaque, achado pela notícia e não pela posição", () => {
    const ed = mkdtempSync(join(tmpdir(), "capa-"));
    const bloco = (n: number, t: string, url: string) => `**DESTAQUE ${n} | IA**\n\n**[${t}](${url})**  \n\nCorpo.\n\nPor que isso importa:\n\nMotivo.`;
    writeFileSync(join(ed, "02-reviewed.md"), [bloco(1, "Título do primeiro", "https://ex.com/a"), bloco(2, "Título do segundo", "https://ex.com/b?utm_source=x")].join("\r\n\r\n---\r\n\r\n"));
    assert.equal(approvedCoverTitle(ed, "https://ex.com/b"), "Título do segundo");
    assert.equal(approvedCoverTitle(ed, "https://ex.com/a"), "Título do primeiro");
    assert.throws(() => approvedCoverTitle(ed, "https://ex.com/c"), /sem o título/);
  });
  it("#16669: aviso de roteiro não gasta imagem repintando", () => {
    assert.ok(repaintable("[aviso] pintura 3 não bate com a pose do roteiro: conferir a prova"));
    assert.ok(!repaintable("[aviso] 1 quadro(s) do roteiro não deu para alinhar ao último; pode haver tremor"));
  });
  it("#16669: a spec nova leva o título aprovado, não o do roteirista", async () => {
    const ask = (() => ({ ...spec, cenas: spec.cenas.map((c, k) => (k ? c : { ...c, titulo: "Outro título" })) })) as never;
    const item = { id: "video-1", formato: "video" as const, source_url: "https://ex.com/a" };
    const { spec: s } = await writeSpec(mkdtempSync(join(tmpdir(), "spec-")), item, "fatos", "Título aprovado", ask);
    assert.equal(s.cenas[0].titulo, "Título aprovado");
    assert.equal(s.cenas[1].titulo, spec.cenas[1].titulo);
  });
  it("#16669: na retomada, título novo entra na spec e a cena 1 volta para a revisão", () => {
    const dir = mkdtempSync(join(tmpdir(), "retomada-"));
    const read = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8"));
    writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
    writeFileSync(join(dir, "revisao.json"), "[3]");
    applyCoverTitle(dir, spec.cenas[0].titulo);
    assert.deepEqual(read("revisao.json"), [3]);
    applyCoverTitle(dir, "Título novo");
    assert.equal(read("spec.json").cenas[0].titulo, "Título novo");
    assert.deepEqual(read("revisao.json"), [1, 3]);
  });
  it("#16669: o espaço livre do revisor acompanha o texto real do slide", async () => {
    const curto = await textZonePct({ titulo: "Curto", texto: "Uma frase." }, 2, "desenho");
    const longo = await textZonePct({ titulo: "Um título que ocupa duas linhas do slide", texto: "palavra ".repeat(10) }, 2, "desenho");
    assert.ok(curto < longo, `${curto} < ${longo}`);
    assert.ok(curto > 10 && longo < 50, `${curto} ${longo}`);
  });
  it("#17653: PE_FOLGA é igual no TypeScript e no pintura.py", () => {
    const py = readFileSync(new URL("../scripts/carrossel/pintura.py", import.meta.url), "utf8");
    assert.equal(Number(/^PE_FOLGA = ([\d.]+)/m.exec(py)?.[1]), PE_FOLGA);
  });
  it("#17653: no video, a área do texto é medida na folha já recortada", async () => {
    const cena = { titulo: "Um título que ocupa duas linhas do slide", texto: "palavra ".repeat(10) };
    const desenho = await textZonePct(cena, 2, "desenho");
    const video = await textZonePct(cena, 2, "video");
    // Desfaz a conta do desenho (3% + 94%) para achar o pé do texto, com o erro do arredondamento.
    const t = (desenho / 100 - 0.03) / 0.94;
    const esperado = (100 * (t + 0.07)) / 1.07 / (1 - PE_FOLGA);
    assert.ok(Math.abs(video - esperado) <= 1.5, `${video} != ${esperado}`);
  });
  it("#17653: folha do revisor é recortada no video e cópia no desenho ou na folha recusada", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const warned = () => warn.mock.calls.map((c) => String(c.arguments[0])).join("\n");
    const dir = mkdtempSync(join(tmpdir(), "folha-"));
    const sheet = join(dir, "roteiro-1.jpg");
    writeFileSync(sheet, await sharp({ create: { width: 800, height: 1000, channels: 3, background: "#a00" } }).jpeg().toBuffer());
    const calls: string[][] = [];
    const recorte = async (args: string[]) => {
      calls.push(args);
      writeFileSync(args[2], "recortada");
    };
    const video = join(dir, "video.jpg");
    await writeReviewSheet(sheet, video, 1, false, recorte);
    assert.deepEqual(calls, [["revisao", sheet, video]]);
    assert.equal(readFileSync(video, "utf8"), "recortada");
    const desenho = join(dir, "desenho.jpg");
    await writeReviewSheet(sheet, desenho, 1, true, recorte);
    assert.equal(calls.length, 1);
    assert.equal((await sharp(desenho).metadata()).width, 1600);
    assert.deepEqual([...rawSheetScenes(warned())], []);
    const falha = join(dir, "falha.jpg");
    await writeReviewSheet(sheet, falha, 3, false, async () => {
      throw Object.assign(new Error("folha recusada"), { pyExit: SHEET_REFUSED });
    });
    assert.equal((await sharp(falha).metadata()).width, 1600);
    assert.deepEqual([...rawSheetScenes(warned())], [3]);
  });
  it("#17653: falha de ambiente no recorte sobe e não grava folha", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folha-"));
    for (const erro of [new Error("python: ENOENT"), Object.assign(new Error("No module named cv2"), { pyExit: 1 })]) {
      const out = join(dir, "revisao.jpg");
      await assert.rejects(writeReviewSheet(join(dir, "roteiro-1.jpg"), out, 1, false, async () => Promise.reject(erro)), (e) => e === erro);
      assert.ok(!existsSync(out));
    }
  });
  it("#17653: os avisos do recorte que dá certo aparecem", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    await writeReviewSheet("a.jpg", "b.jpg", 4, false, async () => "[aviso] linha 2 do roteiro: pode haver salto");
    assert.match(String(warn.mock.calls[0]?.arguments[0]), /^cena 4: \[aviso\] linha 2/);
  });
  it("#17653: na folha crua, a porcentagem do texto e o aviso ao revisor acompanham a imagem", async () => {
    const cena = { titulo: "Um título que ocupa duas linhas do slide", texto: "palavra ".repeat(10) };
    const crua = await textZonePct(cena, 2, "video", false);
    const recortada = await textZonePct(cena, 2, "video");
    assert.ok(crua < recortada, `${crua} >= ${recortada}`);
    assert.ok(Math.abs(crua - recortada * (1 - PE_FOLGA)) <= 1.5);
    assert.match(sheetNote("video", true), /já recortada no pé.*borda de baixo/);
    assert.match(sheetNote("video", false), /crua/);
    assert.equal(sheetNote("desenho", true), "");
  });
  it("veredito do revisor: cena sem resposta ou reprovada sem conserto é erro, nunca aprovação", () => {
    assert.deepEqual(parseReview({ cenas: [{ n: 2, ok: true }] }, [2]).map((c) => c.ok), [true]);
    assert.throws(() => parseReview({ cenas: [{ n: 1, ok: true }] }, [1, 2]), /cena 2/);
    assert.throws(() => parseReview({ erro: "revisao-1.jpg ausente" } as never, [1]), /revisao-1\.jpg/);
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
  // Formato das respostas: developers.facebook.com/docs/instagram-platform/reference/instagram-media/insights
  // e resposta real de /{id}?fields=children{media_type} e /{id}/insights (post D2 da 261222, consultado em 23/12/2026).
  const insights = { data: ["reach", "views", "likes", "comments", "saved", "shares", "total_interactions"].map((name, i) => ({ name, values: [{ value: 10 + i }] })) };
  const base = { edicao: "261224", destaque: "d1", media_id: "1", medido_em: "x", pedido: "animado" as const, planejado: "animado" as const };
  it("animado que saiu parado não conta como animado; métrica ausente é erro, não zero", () => {
    assert.equal(toMeasurement(base, { children: { data: [{ media_type: "VIDEO" }] } }, insights).formato, "animado");
    assert.equal(toMeasurement(base, { children: { data: [{ media_type: "IMAGE" }] } }, insights).formato, "animado_parado");
    const atual = { ...base, pedido: "atual" as const };
    assert.equal(toMeasurement(atual, { children: { data: [{ media_type: "IMAGE" }] } }, insights).formato, "atual_reserva");
    assert.equal(toMeasurement({ ...atual, planejado: "atual" }, { children: { data: [{ media_type: "IMAGE" }] } }, insights).formato, "atual");
    assert.throws(() => toMeasurement(base, { children: { data: [{ media_type: "IMAGE" }] } }, { data: [] }), /reach/);
    assert.throws(() => toMeasurement(base, {}, insights), /slide/);
    assert.throws(() => toMeasurement(base, { children: { data: [{}] } }, insights), /slide/);
    const semSaved = { data: insights.data.filter((m) => m.name !== "saved") };
    assert.equal(toMeasurement(base, { children: { data: [{ media_type: "VIDEO" }] } }, semSaved).saved, null);
    const semInteracao = { data: insights.data.filter((m) => m.name !== "total_interactions") };
    // #16584: soma das que vieram (curtidas 12 + comentários 13 + salvos 14 + compartilhamentos 15).
    assert.equal(toMeasurement(base, { children: { data: [{ media_type: "VIDEO" }] } }, semInteracao).total_interactions, 54);
  });
  // Resposta real de GET /18094907435216226?fields=media_type,children{media_type} (Reels de 23/11/2026, consultado em
  // 23/12/2026): media_type VIDEO, media_product_type REELS e sem `children`.
  it("vídeo único: o tipo é o do post, que não tem slides", () => {
    const video = { ...base, pedido: "video" as const, planejado: "video" as const };
    assert.equal(toMeasurement(video, { media_type: "VIDEO" }, insights).formato, "video");
    assert.throws(() => toMeasurement(video, { media_type: "CAROUSEL_ALBUM" }, insights), /esperado vídeo/);
    assert.throws(() => toMeasurement(video, {}, insights), /sem o tipo/);
  });
  const rows = (n: number, rate: Record<string, number>, reach: number) =>
    Array.from({ length: n }, (_, e) => ["desenho", "video", "atual"].map((formato) => ({ edicao: String(e), destaque: "d1", formato, reach, total_interactions: Math.round(reach * rate[formato]) }) as unknown as RotationMeasurement)).flat();
  it("só conclui com a volta completa e faixas separadas", () => {
    assert.match(summarizeRotation([]).conclusao, /cedo/);
    assert.match(summarizeRotation(rows(5, { desenho: 0.3, video: 0.1, atual: 0.1 }, 1000)).conclusao, /cedo/);
    assert.match(summarizeRotation(rows(15, { desenho: 0.15, video: 0.1, atual: 0.1 }, 14)).conclusao, /sem diferença clara/);
    assert.match(summarizeRotation(rows(15, { desenho: 0.3, video: 0.1, atual: 0.1 }, 1000)).conclusao, /^desenho/);
    // Uma notícia que explode não elege o formato: a variação entre posts alarga a faixa.
    const viral = rows(15, { desenho: 0.1, video: 0.1, atual: 0.1 }, 1000).map((r, i) => (i === 0 ? { ...r, reach: 9000, total_interactions: 3000 } : r));
    assert.match(summarizeRotation(viral).conclusao, /sem diferença clara/);
    const semDesenho = rows(15, { desenho: 0.3, video: 0.1, atual: 0.1 }, 1000).filter((r) => r.formato !== "desenho");
    assert.match(summarizeRotation(semDesenho).conclusao, /faltam posts de desenho/);
  });
  it("#16669: medição gravada com animado aparece no relatório sem disputar", () => {
    const legado = { edicao: "0", destaque: "d2", formato: "animado", reach: 10, total_interactions: 9 } as unknown as RotationMeasurement;
    const rep = summarizeRotation([...rows(15, { desenho: 0.3, video: 0.1, atual: 0.1 }, 1000), legado]);
    assert.equal(rep.excluidos, 0);
    assert.match(rep.conclusao, /^desenho/);
    assert.match(formatRotationReport(rep), /animado \(fora do rodízio\): 1 posts/);
    assert.doesNotMatch(formatRotationReport(summarizeRotation([])), /animado/);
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
