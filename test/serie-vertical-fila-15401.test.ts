/**
 * test/serie-vertical-fila-15401.test.ts (#15401)
 *
 * `/diaria-serie-vertical` sem argumentos descobre sozinha a fila de verticais
 * prontos e não publicados: séries (episódio pelo rótulo do export) e avulsos
 * (a raiz `vertical_por_rede.avulsos_dir`), sem o que já tem corte autorizado
 * em `data/cortes/` (slug ou sha256 do vídeo aprovado), um por dia às 12:00.
 * Critério de pronto da issue: Quiz 1 e Dica exportados e nenhum publicado →
 * Quiz 1 hoje e Dica amanhã; um vídeo solto em `CONTEÚDOS/` entra como avulso.
 * Parte pura com nomes reais da pasta; parte do CLI com pasta fixture em disco.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAvulsosDir, parseSeriePreset, parseVerticalDefaults } from "../scripts/lib/diaria/serie-vertical.ts";
import { buildVerticalQueue, trioLabels, type FilaDirListing } from "../scripts/lib/diaria/serie-vertical-fila.ts";
import { nextQueueSlot } from "../scripts/lib/diaria/serie-vertical.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
const CFG = parseVerticalDefaults(CONFIG);
const QUIZ = parseSeriePreset(CONFIG, "quiz-e-dica");
const IA = parseSeriePreset(CONFIG, "ia-em-1-minuto");

const QUIZ_DIR = "V:/CONTEÚDOS/Quiz e dica";
const QUIZ_NAMES = [
  "BR5A8339.MP4",
  "Dica_Instagram_V1.mp4",
  "Dica_Tiktok_V1.mp4",
  "Dica_Youtube_V1.mp4",
  "Quiz 1_Instagram_1.mp4",
  "Quiz 1_Tiktok_V1.mp4",
  "Quiz 1_Youtube_V1.mp4",
  "quiz-e-dica_1 Quiz de nivel - legendas.srt",
  "quiz-e-dica_1 Quiz de nivel.xml",
  "quiz-e-dica_2 Quiz autoavaliacao.xml",
  "quiz-e-dica_3 Dica facil.xml",
];
const listing = (dir: string, names: string[], mtime: (n: string) => number = () => 1000): FilaDirListing => ({
  dir,
  names,
  mtimes: Object.fromEntries(names.map((n) => [n, mtime(n)])),
});
const quizSource = (names = QUIZ_NAMES, mtime?: (n: string) => number) => ({ preset: QUIZ, serieNames: names, exports: listing(QUIZ_DIR, names, mtime) });
// 10:00 BRT de 12/12/2026 (13:00 UTC).
const MANHA = new Date("2026-12-12T13:00:00Z");
const TARDE = new Date("2026-12-12T16:30:00Z");
// 18:00 BRT: as 12:00 e as 17:30 da grade (#15649) já passaram.
const NOITE = new Date("2026-12-12T21:00:00Z");
const NONE = { slugs: new Set<string>(), shas: new Set<string>() };
const noSha = () => null;

describe("fila (#15401): revisão do PR 15410", () => {
  const trio = (label: string) => [`${label}_Youtube_V1.mp4`, `${label}_Instagram_V1.mp4`, `${label}_Tiktok_V1.mp4`];
  it("avulso com rótulo longo demais vai para fora já na fila (slug inválido)", () => {
    const label = "Rotulo muito comprido que estoura o limite do slug do corte avulso com certeza";
    const f = buildVerticalQueue({ cfg: CFG, series: [], avulsoDirs: [listing("V:/CONTEÚDOS", trio(label))], published: NONE, shaOf: noSha, now: MANHA, lastAuthorizedDate: null });
    assert.equal(f.itens.length, 0);
    assert.equal(f.fora.length, 1);
    assert.match(f.fora[0]!.motivo, /slug/);
  });
  it("avulso cujo rótulo já tem corte autorizado {nome}-{AAMMDD} entra com aviso, sem sair da fila", () => {
    const published = { slugs: new Set(["natal-261201"]), shas: new Set<string>() };
    const f = buildVerticalQueue({ cfg: CFG, series: [], avulsoDirs: [listing("V:/CONTEÚDOS", trio("Natal"))], published, shaOf: noSha, now: MANHA, lastAuthorizedDate: null });
    assert.equal(f.itens.length, 1);
    assert.ok(f.itens[0]!.avisos.some((a) => a.includes("natal-261201")));
  });
});

describe("fila (#15401): critério de pronto", () => {
  it("Quiz 1 hoje às 12:00 e Dica hoje às 17:30 (grade da série, #15649), solto em CONTEÚDOS/ como avulso no 12:00 seguinte", () => {
    const solto = listing("V:/CONTEÚDOS", ["Natal_Youtube_V1.mp4", "Natal_Instagram_V1.mp4", "Natal_Tiktok_V1.mp4", "roteiro.docx"], () => 5000);
    const f = buildVerticalQueue({ cfg: CFG, series: [quizSource()], avulsoDirs: [solto], published: NONE, shaOf: noSha, now: MANHA, lastAuthorizedDate: null });
    assert.deepEqual(
      f.itens.map((i) => [i.tipo, i.serie, i.episodio, i.nome, i.date, i.at]),
      [
        ["serie", "quiz-e-dica", 1, "Quiz 1", "261212", "12:00"],
        ["serie", "quiz-e-dica", 3, "Dica", "261212", "17:30"],
        ["avulso", null, null, "Natal", "261213", "12:00"],
      ],
    );
    assert.deepEqual(f.itens[0]!.args, ["--serie", "quiz-e-dica", "--episodio", "1", "--date", "261212", "--at", "12:00"]);
    assert.deepEqual(f.itens[2]!.args, ["--avulso", "--nome", "Natal", "--pasta", "V:/CONTEÚDOS", "--slug", "natal-261213", "--date", "261213", "--at", "12:00"]);
    assert.equal(f.itens[0]!.imediato, false);
    assert.ok(f.itens[0]!.avisos.some((a) => /sem "V".*Quiz 1_Instagram_1/.test(a)));
  });

  it("hoje com as 12:00 já passadas e 17:30 livre: sai às 17:30 de hoje, sem 'na hora' (#15649)", () => {
    const f = buildVerticalQueue({ cfg: CFG, series: [quizSource()], avulsoDirs: [], published: NONE, shaOf: noSha, now: TARDE, lastAuthorizedDate: null });
    assert.deepEqual(f.itens.map((i) => [i.date, i.at, i.imediato]), [["261212", "17:30", false], ["261213", "12:00", false]]);
  });

  it("hoje com todos os horários da grade já passados: sai hoje, na hora, com aviso (não pula para amanhã)", () => {
    const f = buildVerticalQueue({ cfg: CFG, series: [quizSource()], avulsoDirs: [], published: NONE, shaOf: noSha, now: NOITE, lastAuthorizedDate: null });
    assert.equal(f.itens[0]!.date, "261212");
    assert.equal(f.itens[0]!.at, "17:30");
    assert.equal(f.itens[0]!.imediato, true);
    assert.ok(f.itens[0]!.avisos.some((a) => /já passou: sai na hora/.test(a)));
    assert.equal(f.itens[1]!.imediato, false);
  });
});

describe("fila (#15401): o que sai da fila", () => {
  it("episódio com slug autorizado sai; a fila começa no dia seguinte ao último autorizado", () => {
    const f = buildVerticalQueue({ cfg: CFG, series: [quizSource()], avulsoDirs: [], published: { slugs: new Set(["quiz-e-dica-1"]), shas: new Set() }, shaOf: noSha, now: MANHA, lastAuthorizedDate: "261212" });
    assert.deepEqual(f.itens.map((i) => [i.episodio, i.date]), [[3, "261213"]]);
    assert.deepEqual(f.publicados.map((p) => [p.episodio, p.por]), [[1, "slug"]]);
  });

  it("avulso com o mesmo sha256 de um vídeo aprovado sai (o slug do avulso muda com a data)", () => {
    const solto = listing("V:/CONTEÚDOS", ["Natal_Youtube_V1.mp4", "Natal_Instagram_V1.mp4", "Natal_Tiktok_V1.mp4"]);
    const shas: Record<string, string> = { "V:/CONTEÚDOS/Natal_Tiktok_V1.mp4": "a".repeat(64) };
    const f = buildVerticalQueue({ cfg: CFG, series: [], avulsoDirs: [solto], published: { slugs: new Set(), shas: new Set(["a".repeat(64)]) }, shaOf: (p) => shas[p] ?? "b".repeat(64), now: MANHA, lastAuthorizedDate: null });
    assert.deepEqual(f.itens, []);
    assert.deepEqual(f.publicados.map((p) => [p.nome, p.por]), [["Natal", "sha256"]]);
  });

  it("sem vídeo aprovado nenhum, não hasheia", () => {
    let calls = 0;
    buildVerticalQueue({ cfg: CFG, series: [quizSource()], avulsoDirs: [], published: NONE, shaOf: () => (calls++, null), now: MANHA, lastAuthorizedDate: null });
    assert.equal(calls, 0);
  });

  it("trio incompleto fica fora com aviso; ambíguo também", () => {
    const names = QUIZ_NAMES.filter((n) => n !== "Dica_Instagram_V1.mp4");
    const solto = listing("V:/CONTEÚDOS", ["X_Youtube_V2.mp4", "X_youtube_V2.mp4.mp4", "X_Instagram_V1.mp4", "X_Tiktok_V1.mp4"]);
    const f = buildVerticalQueue({ cfg: CFG, series: [quizSource(names)], avulsoDirs: [solto], published: NONE, shaOf: noSha, now: MANHA, lastAuthorizedDate: null });
    assert.deepEqual(f.itens.map((i) => i.nome), ["Quiz 1"]);
    const dica = f.fora.find((x) => x.nome === "Dica")!;
    assert.equal(dica.episodio, 3);
    assert.match(dica.motivo, /trio incompleto: falta instagram/);
    assert.match(f.fora.find((x) => x.nome === "X")!.motivo, /ambíguo: youtube/);
  });

  it("rótulo da pasta da série que não casa com episódio vira avulso com aviso, não some", () => {
    const names = [...QUIZ_NAMES, "Extra_Youtube_V1.mp4", "Extra_Instagram_V1.mp4", "Extra_Tiktok_V1.mp4"];
    const f = buildVerticalQueue({ cfg: CFG, series: [quizSource(names, (n) => (n.startsWith("Extra") ? 9000 : 1000))], avulsoDirs: [], published: NONE, shaOf: noSha, now: MANHA, lastAuthorizedDate: null });
    const extra = f.itens.find((i) => i.nome === "Extra")!;
    assert.equal(extra.tipo, "avulso");
    assert.equal(extra.pasta, QUIZ_DIR);
    assert.ok(extra.avisos.some((a) => /não casa com nenhum episódio/.test(a)));
  });

  it("episódio com export em episodios mas sem .xml/.srt no índice fica fora com o motivo", () => {
    const names = QUIZ_NAMES.filter((n) => n !== "quiz-e-dica_3 Dica facil.xml");
    const f = buildVerticalQueue({ cfg: CFG, series: [quizSource(names)], avulsoDirs: [], published: NONE, shaOf: noSha, now: MANHA, lastAuthorizedDate: null });
    assert.match(f.fora.find((x) => x.nome === "Dica")!.motivo, /episódio 3 sem \.xml\/\.srt/);
  });
});

describe("fila (#15401): ordem", () => {
  it("série pelo número mesmo com export mais novo; avulsos pela data; intercala pela cabeça mais antiga", () => {
    const names = [...QUIZ_NAMES];
    // Quiz 1 exportado depois da Dica: a série ainda sai 1 antes de 3.
    const quiz = quizSource(names, (n) => (n.startsWith("Quiz 1") ? 3000 : 2000));
    const solto = listing("V:/CONTEÚDOS", ["B_Youtube_V1.mp4", "B_Instagram_V1.mp4", "B_Tiktok_V1.mp4", "A_Youtube_V1.mp4", "A_Instagram_V1.mp4", "A_Tiktok_V1.mp4"], (n) => (n.startsWith("A") ? 4000 : 1000));
    const f = buildVerticalQueue({ cfg: CFG, series: [quiz], avulsoDirs: [solto], published: NONE, shaOf: noSha, now: MANHA, lastAuthorizedDate: null });
    assert.deepEqual(f.itens.map((i) => i.nome), ["B", "Quiz 1", "Dica", "A"]);
    // #15649: série na grade 12:00/17:30; avulso no 12:00 de vertical_por_rede.
    assert.deepEqual(f.itens.map((i) => [i.date, i.at]), [["261212", "12:00"], ["261212", "17:30"], ["261213", "12:00"], ["261214", "12:00"]]);
  });

  it("série com export_prefix casa o episódio pelo tema do índice", () => {
    const iaNames = ["ia-em-1-minuto_3 Contexto.xml", "IA em 1 minuto_Contexto_Youtube_V1.mp4", "IA em 1 minuto_Contexto_Instagram_V2.mp4", "IA em 1 minuto_Contexto_Tiktok_V1.mp4"];
    const f = buildVerticalQueue({
      cfg: CFG,
      series: [{ preset: IA, serieNames: iaNames, exports: listing("V:/IA/Editados", iaNames) }],
      avulsoDirs: [],
      published: NONE,
      shaOf: noSha,
      now: MANHA,
      lastAuthorizedDate: null,
    });
    assert.deepEqual(f.itens.map((i) => [i.serie, i.episodio, i.tema, i.slug]), [["ia-em-1-minuto", 3, "Contexto", "ia-em-1-minuto-3"]]);
  });

  it("--at e --date sobrescrevem horário e 1º dia", () => {
    const f = buildVerticalQueue({ cfg: CFG, series: [quizSource()], avulsoDirs: [], published: NONE, shaOf: noSha, now: MANHA, lastAuthorizedDate: null, at: "18:30", startDate: "261220" });
    assert.deepEqual(f.itens.map((i) => [i.date, i.at]), [["261220", "18:30"], ["261221", "18:30"]]);
  });

  it("#15656: --at explícito mantém 1 vertical por dia mesmo com o último autorizado mais cedo no mesmo dia", () => {
    // 10:00 BRT de 15/12, último autorizado 261215 12:00, --at 17:30: o dia 15 já tem vertical.
    const now = new Date("2026-12-15T13:00:00Z");
    const f = buildVerticalQueue({ cfg: CFG, series: [quizSource()], avulsoDirs: [], published: NONE, shaOf: noSha, now, lastAuthorizedDate: "261215", lastAuthorizedAt: "12:00", at: "17:30" });
    assert.deepEqual(f.itens.map((i) => [i.date, i.at]), [["261216", "17:30"], ["261217", "17:30"]]);
    // Sem --at a grade 12:00/17:30 segue valendo: o 17:30 do mesmo dia está livre.
    const g = buildVerticalQueue({ cfg: CFG, series: [quizSource()], avulsoDirs: [], published: NONE, shaOf: noSha, now, lastAuthorizedDate: "261215", lastAuthorizedAt: "12:00" });
    assert.deepEqual(g.itens[0] && [g.itens[0].date, g.itens[0].at], ["261215", "17:30"]);
  });

  it("1º dia da fila (grade de 1 horário, #15649 trocou filaStartDate por nextQueueSlot): hoje, ou o dia seguinte ao último autorizado quando é hoje ou depois", () => {
    const first = (last: string | null) => nextQueueSlot({ grade: ["12:00"], after: last ? { date: last, at: null } : null, from: last && last > "261212" ? last : "261212", now: MANHA }).date;
    assert.equal(first(null), "261212");
    assert.equal(first("261210"), "261212");
    assert.equal(first("261212"), "261213");
    assert.equal(first("261231"), "270101");
  });

  it("trioLabels agrupa sem caixa nem acento e ignora o resto", () => {
    assert.deepEqual(trioLabels(["Dica_Youtube_V1.mp4", "dica_TIKTOK_V2.mp4.mp4", "BR5A8339.MP4", "Quiz 1_Instagram_1.mp4"]), ["Dica", "Quiz 1"]);
  });
});

describe("fila (#15401): config", () => {
  it("avulsos_dir vive em vertical_por_rede, não passa para a série e é validado", () => {
    assert.equal(parseAvulsosDir(CONFIG), "CONTEÚDOS");
    assert.equal(parseAvulsosDir({ publishing: {} }), null);
    const d = CONFIG.publishing.vertical_por_rede;
    assert.throws(() => parseAvulsosDir({ publishing: { vertical_por_rede: { ...d, avulsos_dir: "" } } }), /avulsos_dir/);
    // A série não aceita a chave (só o default).
    const base = CONFIG.publishing.series["quiz-e-dica"];
    assert.throws(() => parseSeriePreset({ publishing: { ...CONFIG.publishing, series: { q: { ...base, avulsos_dir: "X" } } } }, "q"), /chave desconhecida avulsos_dir/);
  });
});

describe("fila (#15401): skill", () => {
  it("documenta a fila automática sem argumentos e o override", () => {
    const skill = readFileSync(new URL("../.claude/skills/diaria-serie-vertical/SKILL.md", import.meta.url), "utf8");
    assert.match(skill, /Passo 0a — Fila automática/);
    assert.match(skill, /avulsos_dir/);
    assert.match(skill, /seguem como override/);
  });
});

describe("fila (#15401): CLI com pasta fixture", () => {
  let root: string;
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/serie-vertical.ts", "--raiz-video", join(root, "video"), "--cortes-dir", join(root, "cortes"), ...args], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
    });
  const put = (rel: string, content: string, mtimeSec: number) => {
    const p = join(root, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
    utimesSync(p, mtimeSec, mtimeSec);
  };

  before(() => {
    root = mkdtempSync(join(tmpdir(), "fila-15401-"));
    const q = "video/CONTEÚDOS/Quiz e dica";
    for (const r of ["Youtube", "Instagram", "Tiktok"]) {
      put(`${q}/Quiz 1_${r}_V1.mp4`, `quiz1-${r}`, 1_000_000);
      put(`${q}/Dica_${r}_V1.mp4`, `dica-${r}`, 1_000_100);
      put(`video/CONTEÚDOS/Natal_${r}_V1.mp4`, `natal-${r}`, 1_000_200);
    }
    put(`${q}/quiz-e-dica_1 Quiz de nivel.xml`, "", 1);
    put(`${q}/quiz-e-dica_3 Dica facil.xml`, "", 1);
    // Trio incompleto numa subpasta qualquer de CONTEÚDOS/.
    put("video/CONTEÚDOS/Outros/Meio_Tiktok_V1.mp4", "meio", 1_000_300);
    mkdirSync(join(root, "cortes"), { recursive: true });
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("sem argumentos imprime a fila: Quiz 1, Dica, Natal; incompleto fora", () => {
    const r = cli("--date", "261214");
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.modo, "fila");
    assert.deepEqual(out.itens.map((i: { nome: string; date: string }) => [i.nome, i.date]), [["Quiz 1", "261214"], ["Dica", "261214"], ["Natal", "261215"]]);
    assert.ok(out.fora.some((f: { nome: string; motivo: string }) => f.nome === "Meio" && /trio incompleto/.test(f.motivo)));
    assert.ok(out.avisos.some((a: string) => /série ia-em-1-minuto: pasta não existe/.test(a)));
  });

  it("corte autorizado com o sha256 do Natal e o episódio 1 autorizado tiram os dois da fila", () => {
    const sha = createHash("sha256").update("natal-Tiktok").digest("hex");
    const corte = (slug: string, content: Record<string, unknown>) => {
      mkdirSync(join(root, "cortes", slug), { recursive: true });
      writeFileSync(join(root, "cortes", slug, "corte.json"), JSON.stringify({ date: "261213", ...content }));
      writeFileSync(join(root, "cortes", slug, "serie-captions.json"), "{}");
    };
    corte("natal-261210", { publish_confirmed_at: "2026-12-10T12:00:00Z", publish_confirmed_destinations: ["instagram"], publish_confirmed_content: { video_sha256: sha, cover_sha256: null } });
    corte("quiz-e-dica-1", { publish_confirmed_at: "2026-12-12T12:00:00Z", publish_confirmed_destinations: ["instagram"], publish_confirmed_content: { video_sha256: "c".repeat(64), cover_sha256: null } });
    // Abortado no gate (sem publish_confirmed_at): não tira da fila.
    corte("quiz-e-dica-3", {});
    const r = cli("--date", "261214");
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.itens.map((i: { nome: string }) => i.nome), ["Dica"]);
    assert.deepEqual(out.publicados.map((p: { nome: string; por: string }) => [p.nome, p.por]).sort(), [["Natal", "sha256"], ["Quiz 1", "slug"]]);
  });

  it("--serie segue como override do modo explícito", () => {
    const r = cli("--serie", "quiz-e-dica", "--episodio", "3", "--date", "261220");
    assert.equal(JSON.parse(r.stdout).modo, "serie", r.stderr);
  });
});
