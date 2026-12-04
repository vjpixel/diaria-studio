/**
 * #14790 — avisos que faltavam na regra de paywall por seção (#12537).
 *
 * Regressões cobertas (as três falham no master anterior a esta PR):
 *  1. `findBetterSources`: fonte oficial com veredito `anti_bot`/`uncertain`
 *     não entrava em `better` nem em `unverifiedOfficial` e sumia sem aviso.
 *  2. `render-categorized-md`: candidato a destaque pago que fica no bucket do
 *     pool no pré-gate aparecia no RADAR/USE MELHOR do `01-categorized.md` sem
 *     marcador (o 🔒 só existia para submissão do editor, #778).
 *  3. `swap-destaque --demote-to radar` de destaque pago punha o link pago no
 *     RADAR do approved; agora recusa antes de mutar.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findBetterSources } from "../scripts/lib/diaria/paywall-section-policy.ts";
import { PAID_LINK_GATE_MARKER, paidLinkMarker, renderLine } from "../scripts/render-categorized-md.ts";
import { paidDemoteToPoolRefusal } from "../scripts/swap-destaque.ts";
import { isPaywall } from "../scripts/lib/paywalls.ts";
import type { Article } from "../scripts/lib/types/article.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OFFICIAL = "https://openai.com/index/news";
const BBG = "https://www.bloomberg.com/news/articles/2026-12-01/ai";
const FREE = "https://example.com/free";

describe("#14790 item 1: findBetterSources avisa oficial com veredito inconclusivo", () => {
  const depsFor = (verdict: string | undefined) => ({
    isPaywallUrl: isPaywall,
    isOfficialUrl: (u: string) => u.startsWith("https://openai.com/"),
    verdictOf: (u: string) => (u === OFFICIAL ? verdict : undefined),
  });

  for (const verdict of ["anti_bot", "uncertain", undefined]) {
    it(`oficial com veredito ${verdict ?? "ausente"} vira unverifiedOfficial`, () => {
      assert.deepEqual(findBetterSources([OFFICIAL], depsFor(verdict)), { better: [], unverifiedOfficial: [OFFICIAL] });
    });
  }

  for (const verdict of ["blocked", "error"]) {
    it(`oficial com veredito ${verdict} não gera aviso`, () => {
      assert.deepEqual(findBetterSources([OFFICIAL], depsFor(verdict)), { better: [], unverifiedOfficial: [] });
    });
  }

  it("gratuita não oficial com anti_bot continua sem aviso nem vitória", () => {
    assert.deepEqual(findBetterSources([FREE], { ...depsFor(undefined), verdictOf: () => "anti_bot" }), {
      better: [],
      unverifiedOfficial: [],
    });
  });

  it("accessible segue vencendo a paga", () => {
    assert.deepEqual(findBetterSources([OFFICIAL], depsFor("accessible")), {
      better: [{ url: OFFICIAL, kind: "oficial" }],
      unverifiedOfficial: [],
    });
  });
});

describe("#14790 item 2: marcador de link pago no 01-categorized.md", () => {
  const base = { title: "Notícia", url: FREE, date: "2026-12-03", score: 70 } as unknown as Article;

  it("candidato pago (highlight_only) no pool leva o 🔒 de link pago", () => {
    const line = renderLine({ ...base, highlight_only: true } as Article, false, true, 4);
    assert.ok(line.includes(PAID_LINK_GATE_MARKER), line);
    // O parser do gate acha a URL pelo 1º " — https://": o marcador não pode ter travessão.
    assert.ok(!/—|–|--/.test(PAID_LINK_GATE_MARKER));
    assert.match(line, / — https:\/\/example\.com\/free — 2026-12-03$/);
  });

  it("domínio de paywall e verify_verdict paywall também marcam", () => {
    assert.equal(paidLinkMarker({ ...base, url: BBG } as Article), PAID_LINK_GATE_MARKER);
    assert.equal(paidLinkMarker({ ...base, verify_verdict: "paywall" } as Article), PAID_LINK_GATE_MARKER);
  });

  it("link aberto não leva marcador", () => {
    assert.equal(paidLinkMarker(base), null);
    assert.ok(!renderLine(base, false, false, 1).includes("🔒"));
  });

  it("submissão do editor paga mantém só o marcador do #778", () => {
    const line = renderLine(
      { ...base, editor_submitted: true, verify_verdict: "paywall" } as unknown as Article,
      false,
      false,
      1,
    );
    assert.ok(line.includes("🔒 (não checado: paywall)"), line);
    assert.ok(!line.includes(PAID_LINK_GATE_MARKER), line);
  });
});

describe("#14790 item 3: swap-destaque recusa rebaixar destaque pago para o pool", () => {
  const paidHighlight = { rank: 1, bucket: "radar", article: { url: BBG, title: "Pago" } };
  const openHighlight = { rank: 1, bucket: "radar", url: FREE, title: "Aberto" };
  const deps = { isPaywallUrl: isPaywall };

  it("pura: recusa radar/use_melhor/lancamento/video; aceita --drop e runners_up", () => {
    for (const b of ["radar", "use_melhor", "lancamento", "video"] as const) {
      assert.match(paidDemoteToPoolRefusal(paidHighlight, b, false, deps) ?? "", /link pago/);
    }
    assert.equal(paidDemoteToPoolRefusal(paidHighlight, "radar", true, deps), null);
    assert.equal(paidDemoteToPoolRefusal(paidHighlight, "runners_up", false, deps), null);
    assert.equal(paidDemoteToPoolRefusal(openHighlight, "radar", false, deps), null);
  });

  it("pura: veredito paywall do link-verify-all também conta", () => {
    const h = { rank: 1, url: FREE, title: "X" };
    assert.notEqual(paidDemoteToPoolRefusal(h, "radar", false, { ...deps, verdictOf: () => "paywall" }), null);
  });

  it("CLI: --demote d1 de destaque pago sai 1 e não muta o approved", () => {
    const dir = mkdtempSync(join(tmpdir(), "swap-14790-"));
    try {
      mkdirSync(join(dir, "_internal"), { recursive: true });
      const approved = {
        highlights: [
          paidHighlight,
          { rank: 2, bucket: "radar", url: "https://example.com/d2", title: "D2" },
          { rank: 3, bucket: "radar", url: "https://example.com/d3", title: "D3" },
        ],
        runners_up: [],
        lancamento: [],
        radar: [{ url: "https://example.com/r0", title: "R0" }],
        use_melhor: [],
        video: [],
      };
      const path = join(dir, "_internal", "01-approved.json");
      const before = JSON.stringify(approved, null, 2);
      writeFileSync(path, before);
      const r = spawnSync(
        process.execPath,
        [
          "--import", "tsx", resolve(ROOT, "scripts", "swap-destaque.ts"),
          "--edition", "261205", "--edition-dir", dir,
          "--promote", "radar:0", "--demote", "d1",
          "--past-editions", join(dir, "past-editions.md"),
        ],
        { encoding: "utf8", cwd: ROOT },
      );
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /link pago/);
      assert.equal(readFileSync(path, "utf8"), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
