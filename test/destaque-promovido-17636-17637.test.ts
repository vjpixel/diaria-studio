import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDestaqueRankMatchesPosition } from "../scripts/lib/invariant-checks/stage-4/edicao.ts";
import { getRulesForStage } from "../scripts/lib/invariant-checks/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
type Item = Record<string, any>;

const url = (n: string) => `https://${n}.example.com/materia`;
const item = (n: string, extra: Item = {}): Item => ({ url: url(n), title: `Título ${n}`, ...extra });
const hl = (n: string, rank: number, extra: Item = {}): Item => ({ rank, url: url(n), article: item(n, extra) });

function edition(t: TestContext, highlights: Item[], radar: Item[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "diaria-17636-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "_internal"));
  const json = JSON.stringify({ highlights, radar, lancamento: [], use_melhor: [], video: [] });
  for (const f of ["01-approved.json", "01-approved-capped.json"]) writeFileSync(join(dir, "_internal", f), json);
  return dir;
}

function run(script: string, args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

function ok(script: string, args: string[]): void {
  const r = run(script, args);
  assert.equal(r.status, 0, `${script}: ${r.stderr}`);
}

const approved = (dir: string, f = "01-approved.json"): Item =>
  JSON.parse(readFileSync(join(dir, "_internal", f), "utf8"));
const ranks = (dir: string, f?: string) => approved(dir, f).highlights.map((h: Item) => h.rank);
const base = (dir: string) => ["--edition", "261229", "--edition-dir", dir];
const negativeWarning = (dir: string) =>
  getRulesForStage(4).find((r) => r.id === "has-negative-impact-highlight")!.run(dir);

describe("#17637 rank dos destaques segue a posição", () => {
  it("reorder, swap-destaque, restauração manual e swap-destaques terminam em 1, 2, 3", (t) => {
    const dir = edition(t, [hl("a", 1), hl("b", 2), hl("c", 3)], [item("r")]);
    ok("reorder-destaques.ts", [...base(dir), "--new-order", "3,1,2"]);
    assert.deepEqual(ranks(dir), [1, 2, 3], "reorder renumera");
    ok("swap-destaque.ts", [...base(dir), "--promote", "radar:0", "--demote", "d1"]);
    // restauração manual: D2 e D3 originais (b, c) voltam como objetos, com o rank que o reorder deixou
    for (const f of ["01-approved.json", "01-approved-capped.json"]) {
      const data = approved(dir, f);
      const [x, a, b] = data.highlights;
      data.highlights = [x, b, a];
      data.highlights.forEach((h: Item, i: number) => (h.rank = i + 1));
      writeFileSync(join(dir, "_internal", f), JSON.stringify(data));
    }
    ok("swap-destaques.ts", [...base(dir), "--d3-url", url("fora"), "--d3-title", "De fora"]);
    assert.deepEqual(ranks(dir), [1, 2, 3]);
    assert.deepEqual(ranks(dir, "01-approved-capped.json"), [1, 2, 3]);
    assert.deepEqual(checkDestaqueRankMatchesPosition(dir), []);
  });

  it("invariante da Etapa 4 avisa rank repetido, sem bloquear", (t) => {
    const dir = edition(t, [hl("a", 2), hl("b", 3), hl("c", 3)]);
    const rule = getRulesForStage(4).find((r) => r.id === "destaque-rank-matches-position")!;
    const v = rule.run(dir);
    assert.equal(v.length, 2);
    assert.ok(v.every((x) => x.severity === "warning"));
    assert.match(v[0].message, /2, 3, 3.*1, 2, 3/);
  });
});

describe("#17636 classificação de impacto negativo na promoção", () => {
  const three = () => [hl("a", 1), hl("b", 2), hl("c", 3)];
  const pool = ["--promote", "radar:0", "--demote", "d1"];
  const outside = ["--d1-url", url("fora"), "--d1-title", "De fora"];

  it("item do pool com --negative-impact sim grava a tag nos dois approved", (t) => {
    const dir = edition(t, three(), [item("r")]);
    ok("swap-destaque.ts", [...base(dir), ...pool, "--negative-impact", "sim"]);
    for (const f of ["01-approved.json", "01-approved-capped.json"]) {
      assert.equal(approved(dir, f).highlights[0].article.negative_impact, true);
    }
    assert.deepEqual(negativeWarning(dir), []);
  });

  it("item do pool sem flag promove e o aviso diz que falta classificar", (t) => {
    const dir = edition(t, three(), [item("r")]);
    ok("swap-destaque.ts", [...base(dir), ...pool]);
    const article = approved(dir).highlights[0].article;
    assert.equal(article.negative_impact, undefined);
    assert.equal(article.negative_impact_unclassified, true);
    assert.match(negativeWarning(dir)[0].message, /sem classificação.*D1 "Título r"/);
  });

  it("marca sem classificação + false gravado à mão cai no aviso de nenhum negativo", (t) => {
    for (const marked of [
      hl("a", 1, { negative_impact_unclassified: true, negative_impact: false }),
      { ...hl("a", 1, { negative_impact_unclassified: true }), negative_impact: false },
    ]) {
      const dir = edition(t, [marked, hl("b", 2), hl("c", 3)]);
      assert.match(negativeWarning(dir)[0].message, /Nenhum destaque desta edição/);
    }
  });

  it("tag herdada do pool vale sem flag; --negative-impact nao sobrepõe", (t) => {
    const herdado = edition(t, three(), [item("r", { negative_impact: true })]);
    ok("swap-destaque.ts", [...base(herdado), ...pool]);
    assert.deepEqual(negativeWarning(herdado), []);
    const nao = edition(t, three(), [item("r", { negative_impact: true })]);
    ok("swap-destaque.ts", [...base(nao), ...pool, "--negative-impact", "nao"]);
    assert.equal(approved(nao).highlights[0].article.negative_impact, false);
    assert.match(negativeWarning(nao)[0].message, /Nenhum destaque desta edição/);
  });

  it("URL de fora: com flag grava a tag, sem flag registra sem classificação", (t) => {
    const com = edition(t, three());
    ok("swap-destaques.ts", [...base(com), ...outside, "--d1-negative-impact", "sim"]);
    assert.equal(approved(com, "01-approved-capped.json").highlights[0].article.negative_impact, true);
    assert.deepEqual(negativeWarning(com), []);
    const sem = edition(t, three());
    ok("swap-destaques.ts", [...base(sem), ...outside]);
    assert.match(negativeWarning(sem)[0].message, /sem classificação.*D1 "De fora"/);
  });

  it("promote-to-destaque recebe a mesma flag", (t) => {
    const dir = edition(t, [hl("a", 1), hl("b", 2)], [item("r")]);
    ok("promote-to-destaque.ts", ["--edition-dir", dir, "--url", url("r"), "--position", "1", "--negative-impact", "sim"]);
    assert.equal(approved(dir).highlights[0].article.negative_impact, true);
  });

  it("valor inválido ou flag sem valor recusa sem gravar", (t) => {
    const dir = edition(t, three(), [item("r")]);
    const before = readFileSync(join(dir, "_internal", "01-approved.json"), "utf8");
    assert.equal(run("swap-destaque.ts", [...base(dir), ...pool, "--negative-impact", "talvez"]).status, 2);
    assert.equal(run("swap-destaque.ts", [...base(dir), ...pool, "--negative-impact"]).status, 2);
    assert.equal(run("swap-destaques.ts", [...base(dir), ...outside, "--d1-negative-impact"]).status, 2);
    assert.equal(readFileSync(join(dir, "_internal", "01-approved.json"), "utf8"), before);
  });
});
