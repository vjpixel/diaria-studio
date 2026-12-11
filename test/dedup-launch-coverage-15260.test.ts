/**
 * test/dedup-launch-coverage-15260.test.ts (#15260)
 *
 * Regressão: na 261211, "Claude Ship: Anthropic lança IA que revisa, corrige e
 * aprova código antes de ele ir ao ar" (exame.com, score 85, 6º finalista)
 * chegou ao gate 4. O mesmo lançamento já tinha saído na 261125 pelo link
 * oficial (`claude.com/resources/articles/introducing-claude-ship`). O Pass-1f
 * (#9249) só olha as últimas 3 edições. O Pass-1g casa a cobertura de
 * imprensa pelo par "empresa + nome do produto" contra todo o
 * past-editions.md, com cuidado para não pegar matéria diferente.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  extractPastOfficialLaunches,
  findLaunchCoverage,
  productNamePairs,
  slugAsTitle,
  LAUNCH_COVERAGE_REMOVE_MAX_DAYS,
  type PastOfficialLaunch,
} from "../scripts/lib/launch-coverage-dedup.ts";
import { dedup } from "../scripts/dedup.ts";

const SHIP_OFFICIAL = "https://claude.com/resources/articles/introducing-claude-ship";
const SHIP_PRESS =
  "https://exame.com/inteligencia-artificial/claude-ship-anthropic-lanca-ia-que-revisa-corrige-e-aprova-codigo-antes-de-ele-ir-ao-ar/";

/** Seção real da 261125 em past-editions.md (recorte). */
const PAST_MD = [
  "# Past editions",
  "",
  '## 2026-11-25 — "Hackers chineses usam agentes que acham zero-day"',
  "URL: https://diariabr.kit.com/posts/hackers-chineses-usam-agentes-que-acham-zero-day",
  "",
  "Links usados:",
  `- ${SHIP_OFFICIAL} — Claude Ship revisa, corrige e aprova pull requests`,
  "- https://aws.amazon.com/blogs/security/chinese-nexus-actors-cairn-ai-agents-found-a-zero-day-on-their-own — Hackers chineses usam agentes que acham zero-day",
  "- https://exame.com/tecnologia/eles-eram-estagiarios-e-hoje-constroem-a-central — Eles eram estagiários",
  "",
  '## 2026-11-17 — "Notebook"',
  "",
  "Links usados:",
  "- https://blog.google/products/gemini/gemini-notebook-interactive-sites/ — Transform notes, research, and sources into interactive sites with Gemini Notebook",
  "",
].join("\n");

/** O artigo como chegou na 261211. */
const SHIP_ARTICLE = {
  url: SHIP_PRESS,
  title: "Claude Ship: Anthropic lança IA que revisa, corrige e aprova código antes de ele ir ao ar",
  summary:
    "Lançado em beta pela Anthropic, o sistema reúne agentes que analisam pull requests, corrigem falhas e liberam mudanças de baixo risco conforme regras definidas pelas empresas",
  source: "Exame",
  date: "2026-12-09",
};

const SHIP_LAUNCH: PastOfficialLaunch = {
  url: SHIP_OFFICIAL,
  title: "Claude Ship revisa, corrige e aprova pull requests",
  aammdd: "261125",
};

/** Argumentos posicionais do `dedup()` até o Pass-1g. */
function runDedup(articles: Record<string, unknown>[], launches: PastOfficialLaunch[], current = "261211") {
  return dedup(
    articles as never, new Set(), 0.85, [], 0.7, [], 0.6, undefined, 0.55, new Set(), [], [],
    new Map(), new Map(), new Map(), [], new Set(), new Map(), launches, current,
  );
}

describe("#15260 — nome do produto", () => {
  it("par empresa + nome capitalizado, do título e do slug", () => {
    assert.deepEqual([...productNamePairs(SHIP_ARTICLE.title)], ["claude ship"]);
    assert.deepEqual([...productNamePairs(SHIP_LAUNCH.title)], ["claude ship"]);
    assert.equal(slugAsTitle(SHIP_OFFICIAL), "Introducing Claude Ship");
    assert.deepEqual([...productNamePairs(slugAsTitle(SHIP_OFFICIAL))], ["claude ship"]);
  });

  it("não forma par com termo genérico nem através de pontuação", () => {
    assert.equal(productNamePairs("Gemini, Notebook ou Flow? O guia da IA do Google").size, 0);
    assert.equal(productNamePairs("Claude Code ganha novo modo").size, 0); // "Code" é linha de produto
    assert.equal(productNamePairs("Gemini Agent Mode chega ao Brasil").size, 0); // "Agent" é genérico
    assert.equal(productNamePairs("claude ship em minúsculas").size, 0);
  });
});

describe("#15260 — lançamentos oficiais de past-editions.md", () => {
  it("pega só link da whitelist de lançamentos, antes da edição corrente", () => {
    const launches = extractPastOfficialLaunches(PAST_MD, "261211");
    const urls = launches.map((l) => l.url);
    assert.ok(urls.includes(SHIP_OFFICIAL));
    assert.ok(!urls.some((u) => u.includes("exame.com")), "imprensa não é lançamento oficial");
    assert.equal(launches.find((l) => l.url === SHIP_OFFICIAL)?.aammdd, "261125");
    assert.equal(extractPastOfficialLaunches(PAST_MD, "261125").some((l) => l.url === SHIP_OFFICIAL), false);
  });
});

describe("#15260 — findLaunchCoverage", () => {
  it("caso do incidente: cobertura do anúncio, 16 dias depois, é removível", () => {
    const m = findLaunchCoverage(SHIP_ARTICLE, [SHIP_LAUNCH], "261211");
    assert.ok(m);
    assert.deepEqual(m.shared, ["claude ship"]);
    assert.equal(m.removable, true);
  });

  it("fato novo sobre o mesmo produto (sem verbo de anúncio) só marca", () => {
    const m = findLaunchCoverage(
      { url: "https://canaltech.com.br/ia/claude-ship-ganha-suporte-a-gitlab/", title: "Claude Ship ganha suporte a GitLab", summary: "" },
      [SHIP_LAUNCH],
      "261211",
    );
    assert.ok(m);
    assert.equal(m.removable, false);
  });

  it(`lançamento a mais de ${LAUNCH_COVERAGE_REMOVE_MAX_DAYS} dias só marca`, () => {
    const m = findLaunchCoverage(SHIP_ARTICLE, [{ ...SHIP_LAUNCH, aammdd: "261020" }], "261211");
    assert.ok(m);
    assert.equal(m.removable, false);
  });

  it("post do próprio fabricante não é cobertura de imprensa", () => {
    assert.equal(
      findLaunchCoverage({ ...SHIP_ARTICLE, url: "https://claude.com/blog/claude-ship-gitlab" }, [SHIP_LAUNCH], "261211"),
      null,
    );
    assert.equal(
      findLaunchCoverage({ ...SHIP_ARTICLE, url: "https://support.claude.com/en/articles/123-get-started-with-claude-ship" }, [SHIP_LAUNCH], "261211"),
      null,
    );
  });

  it("outro produto da mesma empresa não casa", () => {
    assert.equal(
      findLaunchCoverage(
        { url: "https://exame.com/ia/claude-duet", title: "Claude Duet: Anthropic lança assistente de voz", summary: "" },
        [SHIP_LAUNCH],
        "261211",
      ),
      null,
    );
  });

  it("guia que só cita produtos em lista não casa (falso positivo real da 261211)", () => {
    const launches = extractPastOfficialLaunches(PAST_MD, "261211");
    assert.equal(
      findLaunchCoverage(
        { url: "https://exame.com/ia/gemini-notebook-ou-flow", title: "Gemini, Notebook ou Flow? O guia da IA do Google para quem precisa decidir qual usar" },
        launches,
        "261211",
      ),
      null,
    );
  });
});

describe("#15260 — dedup Pass-1g", () => {
  it("documenta o bug: sem os lançamentos passados, a cobertura passa", () => {
    const r = runDedup([SHIP_ARTICLE], []);
    assert.equal(r.kept.length, 1);
  });

  it("remove a cobertura do Claude Ship com a edição e o link oficial na nota", () => {
    const r = runDedup([SHIP_ARTICLE, { url: "https://example.com/outra", title: "Outra notícia do dia" }], [SHIP_LAUNCH]);
    assert.deepEqual(r.kept.map((a) => a.url), ["https://example.com/outra"]);
    assert.equal(r.removed.length, 1);
    assert.match(r.removed[0].dedup_note, /#15260/);
    assert.match(r.removed[0].dedup_note, /261125/);
    assert.match(r.removed[0].dedup_note, /introducing-claude-ship/);
  });

  it("submissão do editor fica, só marcada", () => {
    const r = runDedup([{ ...SHIP_ARTICLE, flag: "editor_submitted" }], [SHIP_LAUNCH]);
    assert.equal(r.kept.length, 1);
    assert.match(String(r.kept[0].event_dedup_flagged), /#15260/);
    assert.equal(r.editorSubmittedLost.length, 0);
  });

  it("match fraco fica no pool marcado", () => {
    const r = runDedup([{ url: "https://canaltech.com.br/x", title: "Claude Ship ganha suporte a GitLab" }], [SHIP_LAUNCH]);
    assert.equal(r.kept.length, 1);
    assert.match(String(r.kept[0].event_dedup_flagged), /launch-coverage/);
  });

  it("CLI ponta a ponta: a cobertura do Claude Ship sai do pool da 261211", () => {
    const root = mkdtempSync(join(tmpdir(), "dedup-15260-"));
    try {
      const past = join(root, "past-editions.md");
      writeFileSync(past, PAST_MD);
      const articles = join(root, "articles.json");
      writeFileSync(articles, JSON.stringify([SHIP_ARTICLE, { url: "https://example.com/novidade", title: "Novidade de hoje" }]));
      const out = join(root, "out.json");
      const r = spawnSync(
        process.execPath,
        [
          "--import", "tsx", resolve("scripts/dedup.ts"),
          "--articles", articles, "--past-editions", past, "--editions-dir", join(root, "editions"),
          "--current-edition", "261211", "--log-root-dir", root, "--out", out,
        ],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const res = JSON.parse(readFileSync(out, "utf8"));
      const keptUrls = res.kept.map((a: { url: string }) => a.url);
      assert.ok(!keptUrls.includes(SHIP_PRESS), `não deveria sobreviver; stderr: ${r.stderr}`);
      assert.ok(keptUrls.includes("https://example.com/novidade"));
      assert.ok(res.removed.some((x: { url: string; dedup_note: string }) => x.url === SHIP_PRESS && /#15260/.test(x.dedup_note)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
