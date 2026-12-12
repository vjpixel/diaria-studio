/**
 * test/weekly-shared-order-15385.test.ts (#15385)
 *
 * Ordem manual das manchetes do LinkedIn semanal: `weekly-shared-selection.ts
 * --order u1,u2,u3` grava `overrides.order.linkedin`, reaplicado em toda
 * re-rodada e no replay dos consumidores. O bug: `--pick linkedin` gravava
 * QUAIS itens entram, mas a re-seleção `select-linkedin-weekly.ts
 * --shared-selection --require-approved` do Passo 7 voltava à ordem por taxa
 * e o editor reordenava `ln-selection.json` à mão, duas vezes.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SharedSelectionError,
  applyProductOrder,
  buildSharedSelection,
  orderMismatch,
  validateOverrides,
  type ProductSelection,
} from "../scripts/lib/weekly-shared-ranking.ts";
import type { WeeklyRankedCandidate } from "../scripts/lib/weekly-linkedin-select.ts";
import { main as sharedMain, sharedSelectionPath } from "../scripts/weekly-shared-selection.ts";
import { main as selectLinkedinMain } from "../scripts/select-linkedin-weekly.ts";

const U = (s: string) => `https://exemplo.com/${s}`;

function cand(o: Partial<WeeklyRankedCandidate> & { url: string; clicks: number }): WeeklyRankedCandidate {
  const { clicks, ...rest } = o;
  return {
    editionDate: "260727",
    title: o.url.split("/").pop() ?? o.url,
    body: "Corpo.",
    why: "",
    kind: "destaque",
    category: "NOTÍCIAS",
    section: "destaque",
    uniqueVerifiedClicks: clicks,
    webUniqueClicks: 0,
    opens: 400,
    ratePct: (clicks / 400) * 100,
    excluded: false,
    hasClickData: true,
    ...rest,
  };
}

function week(): WeeklyRankedCandidate[] {
  return [
    cand({ url: U("a"), clicks: 20, destaqueN: 1 }),
    cand({ url: U("a2"), clicks: 8, destaqueN: 2 }),
    cand({ url: U("r"), clicks: 12, kind: "section", section: "radar", category: "RADAR" }),
    cand({ url: U("b"), clicks: 16, editionDate: "260728", destaqueN: 1 }),
    cand({ url: U("b2"), clicks: 4, editionDate: "260728", destaqueN: 2 }),
    cand({ url: U("c"), clicks: 14, editionDate: "260729", destaqueN: 1 }),
  ];
}

function sel(urls: string[]): ProductSelection {
  return { product: "linkedin", slots: urls.length, urls: [...urls], pending: null, manual: false, warnings: [] };
}

describe("#15385 — ordem manual (núcleo puro)", () => {
  it("applyProductOrder reordena e marca manual; mesma ordem não marca", () => {
    const s = sel([U("a"), U("b"), U("c")]);
    applyProductOrder(s, [U("c"), U("a"), U("b")]);
    assert.deepEqual(s.urls, [U("c"), U("a"), U("b")]);
    assert.equal(s.manual, true);
    const same = sel([U("a"), U("b"), U("c")]);
    applyProductOrder(same, [U("a"), U("b"), U("c")]);
    assert.equal(same.manual, false);
  });

  it("valida que as URLs pertencem à seleção: fora, faltando ou repetida é erro", () => {
    const urls = [U("a"), U("b"), U("c")];
    assert.equal(orderMismatch(urls, [U("b"), U("c"), U("a")]), null);
    assert.match(orderMismatch(urls, [U("b"), U("c"), U("x")])!, /fora da seleção.*\/x/);
    assert.match(orderMismatch(urls, [U("b"), U("c")])!, /faltam.*\/a/);
    assert.match(orderMismatch(urls, [U("b"), U("b"), U("c"), U("a")])!, /repetida/);
    assert.throws(() => applyProductOrder(sel(urls), [U("x"), U("a"), U("b")]), SharedSelectionError);
  });

  it("buildSharedSelection aplica a ordem depois das trocas, só no produto pedido", () => {
    const plain = buildSharedSelection({ candidates: week(), editionsFound: 3 });
    assert.deepEqual(plain.linkedin.urls, [U("a"), U("b"), U("c")]);
    const ordered = buildSharedSelection({
      candidates: week(),
      editionsFound: 3,
      overrides: { picks: {}, swaps: [{ out: U("c"), in: U("b2") }], order: { linkedin: [U("b2"), U("a"), U("b")] } },
    });
    assert.deepEqual(ordered.linkedin.urls, [U("b2"), U("a"), U("b")]);
    assert.equal(ordered.linkedin.manual, true);
    // clicked segue na ordem por taxa (só com a troca).
    assert.deepEqual(ordered.clicked.urls, [U("a"), U("b"), U("b2"), U("r"), U("a2")]);
  });

  it("validateOverrides: order ausente ok (arquivo antigo); shape inválido recusado", () => {
    assert.equal(validateOverrides({ picks: {}, swaps: [] }), null);
    assert.equal(validateOverrides({ picks: {}, swaps: [], order: { linkedin: [U("a")] } }), null);
    assert.match(validateOverrides({ picks: {}, swaps: [], order: [] })!, /order não é objeto/);
    assert.match(validateOverrides({ picks: {}, swaps: [], order: { feed: [] } })!, /order\.feed não é produto/);
    assert.match(validateOverrides({ picks: {}, swaps: [], order: { linkedin: [1] } })!, /order\.linkedin não é lista/);
  });
});

// ─── Integração: CLI → arquivo → re-seleção pós-gate ───────────────────────

function epochFor(aammdd: string): number {
  return Math.floor(new Date(2000 + Number(aammdd.slice(0, 2)), Number(aammdd.slice(2, 4)) - 1, Number(aammdd.slice(4, 6)), 8).getTime() / 1000);
}

function editionMd(d: Array<{ n: number; title: string; url: string }>, radar: Array<{ title: string; url: string }>): string {
  const blocks = d.map((x) =>
    [`**DESTAQUE ${x.n} | 💼 MERCADO**`, "", `**[${x.title}](${x.url})**`, "", `Corpo de ${x.title}.`, "", "Por que isso importa:", "", "Explicação.", ""].join("\n"),
  );
  const radarBlock = radar.length
    ? ["**📡 RADAR**", "", ...radar.flatMap((r) => [`**[${r.title}](${r.url})**`, "Descrição curta.", ""])].join("\n")
    : "";
  return [...blocks, radarBlock].join("\n---\n\n");
}

function run(fn: () => void): { code: number | null; out: string } {
  const orig = process.exit;
  const ol = console.log;
  const oe = console.error;
  const ow = console.warn;
  let out = "";
  const cap = (...a: unknown[]) => {
    out += a.join(" ") + "\n";
  };
  console.log = cap;
  console.error = cap;
  console.warn = cap;
  let code: number | null = null;
  process.exit = ((c?: number) => {
    code = c ?? 0;
    throw new Error("__exit__");
  }) as typeof process.exit;
  try {
    fn();
  } catch (e) {
    if ((e as Error).message !== "__exit__") throw e;
  } finally {
    process.exit = orig;
    console.log = ol;
    console.error = oe;
    console.warn = ow;
  }
  return { code, out };
}

describe("#15385 — --order sobrevive à re-seleção pós-gate", () => {
  let root: string;
  const now = new Date("2026-08-01T12:00:00-03:00");
  const shared = (...extra: string[]) => run(() => sharedMain(root, ["--saturday", "260801", ...extra], now));
  const sharedFile = () => sharedSelectionPath(root, "26w31");
  const readShared = () => JSON.parse(readFileSync(sharedFile(), "utf8"));
  const selectLinkedin = (...extra: string[]) => {
    const orig = process.argv;
    process.argv = ["node", "select-linkedin-weekly.ts", "--publish-monday", "260803", "--shared-selection", sharedFile(), ...extra];
    try {
      return run(() => selectLinkedinMain(root));
    } finally {
      process.argv = orig;
    }
  };
  const lnHeadlines = () =>
    JSON.parse(readFileSync(join(root, "data/weekly/26w31/_internal/ln-selection.json"), "utf8")).headlines.map((h: { url: string }) => h.url);

  before(() => {
    root = mkdtempSync(join(tmpdir(), "shared-order-15385-"));
    const ed = (date: string, md: string) => {
      mkdirSync(join(root, "data/editions", date), { recursive: true });
      writeFileSync(join(root, "data/editions", date, "02-reviewed.md"), md, "utf8");
    };
    ed("260727", editionMd([{ n: 1, title: "Matéria A", url: U("a") }, { n: 2, title: "Matéria A2", url: U("a2") }], [{ title: "Radar R", url: U("r") }]));
    ed("260728", editionMd([{ n: 1, title: "Matéria B", url: U("b") }, { n: 2, title: "Matéria B2", url: U("b2") }], []));
    ed("260729", editionMd([{ n: 1, title: "Matéria C", url: U("c") }], []));
    const post = (date: string, clicks: Record<string, number>) => {
      const dir = join(root, "data/beehiiv-cache/posts");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, `post_${date}.json`),
        JSON.stringify({
          id: `post_${date}`,
          slug: `post_${date}`,
          status: "confirmed",
          publish_date: epochFor(date),
          stats: {
            email: { clicks: 1, unique_opens: 400 },
            clicks: Object.entries(clicks).map(([u, n]) => ({ url: U(u), base_url: U(u), email: { unique_verified_clicks: n } })),
          },
        }),
        "utf8",
      );
    };
    post("260727", { a: 20, a2: 8, r: 12 });
    post("260728", { b: 16, b2: 4 });
    post("260729", { c: 14 });
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  it("cenário da issue: --order → --confirm-suggestions → --require-approved mantém a ordem do editor", () => {
    assert.equal(shared().code, null);
    assert.deepEqual(readShared().linkedin.urls, [U("a"), U("b"), U("c")]);

    assert.equal(shared("--order", [U("c"), U("a"), U("b")].join(",")).code, null);
    let s = readShared();
    assert.deepEqual(s.linkedin.urls, [U("c"), U("a"), U("b")]);
    assert.deepEqual(s.overrides.order, { linkedin: [U("c"), U("a"), U("b")] });
    assert.equal(s.approved, null);
    // clicked não muda.
    assert.deepEqual(s.clicked.urls, [U("a"), U("b"), U("c"), U("r"), U("a2")]);

    // Re-rodada sem flags reaplica a ordem gravada.
    assert.equal(shared().code, null);
    assert.deepEqual(readShared().linkedin.urls, [U("c"), U("a"), U("b")]);

    // Aprovação do gate e re-seleção do Passo 7: a ordem do editor sobrevive.
    assert.equal(shared("--confirm-suggestions").code, null);
    s = readShared();
    assert.ok(s.approved?.hash);
    assert.deepEqual(s.linkedin.urls, [U("c"), U("a"), U("b")]);
    const r = selectLinkedin("--require-approved");
    assert.equal(r.code, null, r.out);
    assert.deepEqual(lnHeadlines(), [U("c"), U("a"), U("b")]);
    // E de novo (a 2ª reordenação manual que o contorno exigia).
    assert.equal(selectLinkedin("--require-approved").code, null);
    assert.deepEqual(lnHeadlines(), [U("c"), U("a"), U("b")]);
  });

  it("--order depois da aprovação zera a aprovação: --require-approved recusa até reconfirmar", () => {
    assert.equal(shared("--order", [U("a"), U("c"), U("b")].join(",")).code, null);
    assert.equal(readShared().approved, null);
    assert.equal(selectLinkedin("--require-approved").code, 2);
    assert.equal(shared("--confirm-suggestions").code, null);
    assert.equal(selectLinkedin("--require-approved").code, null);
    assert.deepEqual(lnHeadlines(), [U("a"), U("c"), U("b")]);
  });

  it("--order com URL fora da seleção, faltando, ou junto com --confirm-suggestions → exit 2, arquivo intacto", () => {
    const before = readFileSync(sharedFile(), "utf8");
    let r = shared("--order", [U("a"), U("b"), U("b2")].join(","));
    assert.equal(r.code, 2);
    assert.match(r.out, /fora da seleção.*\/b2/);
    r = shared("--order", [U("a"), U("b")].join(","));
    assert.equal(r.code, 2);
    assert.match(r.out, /faltam/);
    assert.equal(shared("--confirm-suggestions", "--order", [U("a"), U("b"), U("c")].join(",")).code, 2);
    assert.equal(shared("--order").code, 2);
    assert.equal(readFileSync(sharedFile(), "utf8"), before);
  });

  it("troca que mexe no LinkedIn descarta a ordem gravada com aviso; troca só no clicked a preserva", () => {
    // RADAR no lugar de a2: só o clicked muda; a ordem do LinkedIn fica.
    let r = shared("--swap", U("a2"), "--with", U("b2"));
    assert.equal(r.code, null, r.out);
    let s = readShared();
    assert.deepEqual(s.linkedin.urls, [U("a"), U("c"), U("b")]);
    assert.deepEqual(s.overrides.order, { linkedin: [U("a"), U("c"), U("b")] });

    // Troca de destaque do LinkedIn: o conjunto muda, a ordem é descartada.
    r = shared("--reset-overrides");
    assert.equal(r.code, null, r.out);
    assert.equal(shared("--order", [U("b"), U("a"), U("c")].join(",")).code, null);
    r = shared("--swap", U("c"), "--with", U("a2"));
    assert.equal(r.code, null, r.out);
    s = readShared();
    assert.equal(s.overrides.order, undefined);
    assert.deepEqual(s.linkedin.urls, [U("a"), U("b"), U("a2")]);
    assert.ok(s.warnings.some((w: string) => /Ordem manual do linkedin descartada/.test(w)));
  });
});
