/**
 * test/serie-vertical-grade-ordem-15649.test.ts (#15649)
 *
 * Decisão do editor de 15/12/2026 para a série vertical:
 *   - grade de 2 horários por dia, 12:00 e 17:30 BRT (`publishing.series.*.horarios`),
 *     um vertical por horário, em vez de 1 por dia;
 *   - um episódio só sai numa conta depois de os anteriores já estarem nela
 *     (aqui: o alerta `ordem_por_conta`, a partir do registro de cada corte).
 * A troca do repost pela collab do LinkedIn não está aqui: a Posts API não
 * tem campo de colaborador (ver o corpo da PR).
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  brtSlotIso,
  defaultEpisodeDate,
  defaultEpisodeSlot,
  gradeSlotOnDate,
  nextQueueSlot,
  parseSeriePreset,
  parseVerticalDefaults,
  serieEpisodeOfSlug,
  serieEpisodeOrderByAccount,
} from "../scripts/lib/diaria/serie-vertical.ts";
import { buildVerticalQueue, type FilaDirListing } from "../scripts/lib/diaria/serie-vertical-fila.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
// 10:00 BRT de 15/12/2026.
const MANHA = new Date("2026-12-15T13:00:00Z");
// 16:30 BRT: 12:00 passou, 17:30 ainda tem 60 min (menos que a folga de 90 do plano).
const TARDE = new Date("2026-12-15T19:30:00Z");

describe("#15649 grade 12:00 e 17:30 no config", () => {
  it("as duas séries têm a grade própria; o avulso segue com o horário único de vertical_por_rede", () => {
    for (const slug of ["ia-em-1-minuto", "quiz-e-dica"]) {
      const p = parseSeriePreset(CONFIG, slug);
      assert.deepEqual(p.horarios, ["12:00", "17:30"]);
      assert.equal(p.horario, "12:00");
      // O resto segue herdado.
      assert.equal(p.instagram_author, "vjpixel");
    }
    assert.deepEqual(parseVerticalDefaults(CONFIG).horarios, ["12:00"]);
  });

  const base = { destinos: ["instagram"], rede_padrao: "tiktok", versoes: {}, instagram_author: null, instagram_collab: [], hashtags: [], cta: null };
  const serie = { nome: "S", pasta: "P", export_prefix: "", projeto_prefix: "s" };
  it("horarios da série substitui o horario herdado (a grade é uma chave só)", () => {
    const p = parseSeriePreset({ publishing: { vertical_por_rede: { ...base, horario: "08:00" }, series: { s: { ...serie, horarios: ["10:00", "20:00"] } } } }, "s");
    assert.deepEqual(p.horarios, ["10:00", "20:00"]);
    assert.equal(p.horario, "10:00");
  });
  it("horario da série não herda os horarios do default", () => {
    const p = parseSeriePreset({ publishing: { vertical_por_rede: { ...base, horarios: ["12:00", "17:30"] }, series: { s: { ...serie, horario: "09:00" } } } }, "s");
    assert.deepEqual(p.horarios, ["09:00"]);
  });
  it("recusa horario e horarios juntos, lista vazia, fora de ordem ou repetida", () => {
    const cfg = (g: Record<string, unknown>) => ({ publishing: { vertical_por_rede: { ...base, horario: "12:00" }, series: { s: { ...serie, ...g } } } });
    assert.throws(() => parseSeriePreset(cfg({ horario: "12:00", horarios: ["12:00"] }), "s"), /horarios OU horario/);
    assert.throws(() => parseSeriePreset(cfg({ horarios: [] }), "s"), /lista não vazia/);
    assert.throws(() => parseSeriePreset(cfg({ horarios: ["17:30", "12:00"] }), "s"), /ordem crescente/);
    assert.throws(() => parseSeriePreset(cfg({ horarios: ["12:00", "12:00"] }), "s"), /ordem crescente/);
    assert.throws(() => parseSeriePreset(cfg({ horarios: ["25:00"] }), "s"), /HH:MM/);
  });
});

describe("#15649 horário padrão do plano na grade", () => {
  const G = ["12:00", "17:30"];
  it("de manhã: 12:00 de hoje; depois do 12:00 autorizado hoje, 17:30 de hoje", () => {
    assert.deepEqual(defaultEpisodeSlot(MANHA, G, null), { date: "261215", at: "12:00" });
    assert.deepEqual(defaultEpisodeSlot(MANHA, G, { date: "261215", at: "12:00" }), { date: "261215", at: "17:30" });
    assert.deepEqual(defaultEpisodeSlot(MANHA, G, { date: "261215", at: "17:30" }), { date: "261216", at: "12:00" });
  });
  it("sem 90 min de folga para as 17:30, vai para o 12:00 de amanhã", () => {
    assert.deepEqual(defaultEpisodeSlot(TARDE, G, null), { date: "261216", at: "12:00" });
  });
  it("corte sem hhmm ocupa o dia inteiro; grade de 1 horário = a data de defaultEpisodeDate", () => {
    assert.deepEqual(defaultEpisodeSlot(MANHA, G, { date: "261215", at: null }), { date: "261216", at: "12:00" });
    for (const prev of [null, "261215", "261220"]) {
      assert.equal(defaultEpisodeSlot(MANHA, ["12:00"], prev ? { date: prev, at: null } : null).date, defaultEpisodeDate(MANHA, "12:00", prev));
    }
  });
  it("com --date sem --at: o 1º horário livre do dia", () => {
    assert.equal(gradeSlotOnDate("261215", G, { date: "261215", at: "12:00" }), "17:30");
    assert.equal(gradeSlotOnDate("261216", G, { date: "261215", at: "17:30" }), "12:00");
  });
});

describe("#15649 fila na grade", () => {
  const QUIZ = parseSeriePreset(CONFIG, "quiz-e-dica");
  const names = ["quiz-e-dica_1 Quiz de nivel.xml", "quiz-e-dica_3 Dica facil.xml", ...["Youtube", "Instagram", "Tiktok"].flatMap((r) => [`Quiz 1_${r}_V1.mp4`, `Dica_${r}_V1.mp4`])];
  const listing: FilaDirListing = { dir: "V:/Quiz", names, mtimes: Object.fromEntries(names.map((n) => [n, 1000])) };
  const fila = (lastAuthorizedDate: string | null, lastAuthorizedAt: string | null) =>
    buildVerticalQueue({
      cfg: parseVerticalDefaults(CONFIG),
      series: [{ preset: QUIZ, serieNames: names, exports: listing }],
      avulsoDirs: [],
      published: { slugs: new Set(), shas: new Set() },
      shaOf: () => null,
      now: MANHA,
      lastAuthorizedDate,
      lastAuthorizedAt,
    });
  it("com o 12:00 de hoje autorizado, o próximo sai às 17:30 de hoje e o seguinte às 12:00 de amanhã", () => {
    assert.deepEqual(fila("261215", "12:00").itens.map((i) => [i.episodio, i.date, i.at]), [[1, "261215", "17:30"], [3, "261216", "12:00"]]);
  });
  it("autorizado sem hora conhecida: o dia inteiro conta (modo antigo)", () => {
    assert.deepEqual(fila("261215", null).itens.map((i) => [i.date, i.at]), [["261216", "12:00"], ["261216", "17:30"]]);
  });
  it("nextQueueSlot começa no from e nunca volta para trás do cursor", () => {
    assert.deepEqual(nextQueueSlot({ grade: ["12:00", "17:30"], after: { date: "261220", at: "17:30" }, from: "261220", now: MANHA }), { date: "261221", at: "12:00", imediato: false });
  });
});

describe("#15649 ordem dos episódios por conta", () => {
  const ent = (destination: string, extra: Record<string, unknown> = {}) => ({ destination, status: "published", at: "2026-12-14T15:00:00Z", ...extra });
  it("lista por conta os anteriores que faltam e os agendados para depois; conta completa não aparece", () => {
    const r = serieEpisodeOrderByAccount({
      episodio: 4,
      destinos: ["instagram", "tiktok", "linkedin_profile"],
      plannedAt: brtSlotIso("261216", "12:00"),
      anteriores: [
        { episodio: 1, slugs: ["s-1"], entries: [ent("instagram"), ent("tiktok"), ent("linkedin_profile")] },
        { episodio: 2, slugs: ["s-2"], entries: [ent("instagram"), ent("linkedin_profile"), ent("tiktok", { status: "scheduled", scheduled_at: "2026-12-17T15:00:00Z" })] },
        // #3 sem linkedin_profile (saiu à mão, fora do timer) e com o tiktok cancelado.
        { episodio: 3, slugs: ["s-3"], entries: [ent("instagram"), ent("tiktok", { cancelled_at: "2026-12-15T10:00:00Z" })] },
      ],
    });
    assert.deepEqual(r.contas, [
      { destino: "tiktok", faltando: [3], depois: [2] },
      { destino: "linkedin_profile", faltando: [3], depois: [] },
    ]);
    assert.equal(r.avisos.length, 2);
    assert.match(r.avisos[0]!, /tiktok sem o episódio #3; #2 agendado para depois do #4/);
    assert.match(r.avisos[1]!, /linkedin_profile sem o episódio #3 — o horário vai para o atrasado mais antigo/);
  });
  it("episódio sem nenhum registro falta em todas as contas; o #1 nunca alerta", () => {
    assert.deepEqual(serieEpisodeOrderByAccount({ episodio: 2, destinos: ["x"], plannedAt: brtSlotIso("261216", "12:00"), anteriores: [] }).contas, [{ destino: "x", faltando: [1], depois: [] }]);
    assert.deepEqual(serieEpisodeOrderByAccount({ episodio: 1, destinos: ["x"], plannedAt: brtSlotIso("261216", "12:00"), anteriores: [] }).contas, []);
  });
  it("serieEpisodeOfSlug: `{serie}-{k}` e `-v{M}` são do episódio; avulso com data não", () => {
    const p = { slug: "ia-em-1-minuto" };
    assert.equal(serieEpisodeOfSlug("ia-em-1-minuto-3", p), 3);
    assert.equal(serieEpisodeOfSlug("ia-em-1-minuto-3-v2", p), 3);
    assert.equal(serieEpisodeOfSlug("ia-em-1-minuto-261215", p), null);
    assert.equal(serieEpisodeOfSlug("quiz-e-dica-1", p), null);
  });
  it("brtSlotIso usa -03:00", () => {
    assert.equal(Date.parse(brtSlotIso("261216", "17:30")), Date.parse("2026-12-16T20:30:00Z"));
  });
});

describe("#15649 CLI: ordem_por_conta e aviso de horário ocupado", () => {
  let root: string;
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/serie-vertical.ts", "--raiz-video", join(root, "video"), "--cortes-dir", join(root, "cortes"), ...args], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
    });
  const put = (rel: string, content: string) => {
    const p = join(root, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  };
  before(() => {
    root = mkdtempSync(join(tmpdir(), "grade-15649-"));
    const q = "video/CONTEÚDOS/Quiz e dica";
    for (const r of ["Youtube", "Instagram", "Tiktok"]) put(`${q}/Dica_${r}_V1.mp4`, `dica-${r}`);
    put(`${q}/quiz-e-dica_3 Dica facil.xml`, "");
    // #1 publicado só no Instagram e autorizado às 12:00 de 261220; #2 sem corte.
    put("cortes/quiz-e-dica-1/corte.json", JSON.stringify({ date: "261220", hhmm: "12:00", publish_confirmed_at: "2026-12-19T12:00:00Z", publish_confirmed_content: { video_sha256: "c".repeat(64) } }));
    put("cortes/quiz-e-dica-1/serie-captions.json", "{}");
    put("cortes/quiz-e-dica-1/_internal/06-shorts-published.json", JSON.stringify({ aammdd: "261220", entries: [{ destination: "instagram", status: "published", id: "1", at: "2026-12-20T15:00:00Z" }] }));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("--date sem --at pega o horário livre da grade e lista a ordem por conta", () => {
    const r = cli("--serie", "quiz-e-dica", "--episodio", "3", "--date", "261220");
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.at, "17:30");
    const insta = out.ordem_por_conta.find((c: { destino: string }) => c.destino === "instagram");
    const tiktok = out.ordem_por_conta.find((c: { destino: string }) => c.destino === "tiktok");
    assert.deepEqual(insta, { destino: "instagram", faltando: [2], depois: [] });
    assert.deepEqual(tiktok, { destino: "tiktok", faltando: [1, 2], depois: [] });
    assert.match(r.stderr, /ordem por conta \(#15649\): tiktok sem os episódios #1, #2/);
    assert.doesNotMatch(r.stderr, /já tem vertical autorizado/);
  });

  it("--at no horário já ocupado avisa; outro horário do mesmo dia não", () => {
    assert.match(cli("--serie", "quiz-e-dica", "--episodio", "3", "--date", "261220", "--at", "12:00").stderr, /261220 12:00 já tem vertical autorizado: quiz-e-dica-1/);
    assert.doesNotMatch(cli("--serie", "quiz-e-dica", "--episodio", "3", "--date", "261220", "--at", "17:30").stderr, /já tem vertical autorizado/);
  });
});
