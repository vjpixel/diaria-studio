/**
 * test/stage1-funnel-verify-reason-14619.test.ts (#14619)
 *
 * Em 261202, 8 URLs do businessinsider.com saíram do Stage 1 na etapa
 * `verify` com o motivo genérico "verificação de acessibilidade", e o resumo
 * do gate 4 dizia "Saiu: inacessível". O verificador não tinha falhado: o
 * `link-verify-all.json` registrava `verdict: "paywall"`, `note: "known-paywall
 * domain"` (regra editorial de paywall por domínio, `PAYWALL_DOMAINS`; a
 * mudança da regra é o #12537). O funil passa a carregar o veredito no motivo
 * e o status do consenso diz "paywall".
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FUNNEL_STAGES,
  VERIFY_RESULTS_FILE,
  buildStage1Funnel,
  buildStage1FunnelFromDisk,
  verifyReasonsFromResults,
  type FunnelStageInput,
} from "../scripts/lib/stage1-funnel.ts";
import { exitWord } from "../scripts/lib/newsletter-consensus.ts";
import { canonicalize } from "../scripts/lib/url-utils.ts";

const BI = "https://www.businessinsider.com/google-search-ai-personal-knowledge-agent-vision-2026-11";
const DOWN = "https://down.example.com/post";
const OK = "https://ok.example.com/post";

const art = (url: string) => ({ url, title: url });
const pool = (radar: string[]) => ({ lancamento: [], radar: radar.map(art), use_melhor: [], video: [] });

/** BI e DOWN entram na coleta e não passam da verificação; OK chega ao gate 1. */
function inputs(): FunnelStageInput[] {
  const byId: Record<string, unknown> = {
    collected: [BI, DOWN, OK].map(art),
    verify: [OK].map(art),
    aggregator_expand: { articles: [OK].map(art) },
    dedup: { kept: [OK].map(art), removed: [] },
    categorize: pool([OK]),
    cluster: { ...pool([OK]), clusters: [] },
    date_window: { kept: pool([OK]), removed: [] },
    date_review: { categorized: pool([OK]), stats: { removals: [] } },
    scoring_pool: { categorized: pool([OK]) },
    scored: { all_scored: [{ url: OK, score: 70 }] },
    finalize: pool([OK]),
    post_select: { highlights: [], runners_up: [], ...pool([OK]) },
    gate1: { highlights: [], runners_up: [], ...pool([OK]) },
  };
  return FUNNEL_STAGES.map((s, i) => ({ json: byId[s.id] ?? null, mtimeMs: 1_000_000 + i * 10_000 }));
}

// Formato real do link-verify-all.json de 261202.
const verifyResults = [
  { url: BI, verdict: "paywall", finalUrl: BI, note: "known-paywall domain" },
  { url: DOWN, verdict: "blocked", finalUrl: DOWN, note: "GET 404" },
  { url: OK, verdict: "accessible", finalUrl: OK },
];

describe("motivo da saída na verificação (#14619)", () => {
  it("o veredito do verificador entra no motivo, em vez do rótulo genérico", () => {
    const m = buildStage1Funnel("261202", inputs(), { verifyResults });
    const by = new Map(m.items.map((i) => [i.url, i]));
    assert.equal(by.get(BI)!.exit_stage, "verify");
    assert.equal(by.get(BI)!.reason, "verificação de acessibilidade: paywall (known-paywall domain)");
    assert.equal(by.get(DOWN)!.reason, "verificação de acessibilidade: blocked (GET 404)");
    assert.equal(by.get(OK)!.outcome, "approved");
  });

  it("sem link-verify-all.json, o motivo segue o rótulo da etapa (comportamento anterior)", () => {
    const m = buildStage1Funnel("261202", inputs());
    assert.equal(m.items.find((i) => i.url === BI)!.reason, "verificação de acessibilidade");
  });

  it("casa também pela finalUrl (redirect) e ignora entradas sem veredito", () => {
    const reasons = verifyReasonsFromResults(
      [{ url: "https://short.example/x", finalUrl: BI, verdict: "paywall" }, { url: DOWN }, null, "lixo"],
      canonicalize,
    );
    assert.equal(reasons.get(canonicalize(BI)), "verificação de acessibilidade: paywall");
    assert.equal(reasons.has(canonicalize(DOWN)), false);
  });

  it("buildStage1FunnelFromDisk lê o link-verify-all.json da edição", () => {
    const dir = mkdtempSync(join(tmpdir(), "funnel-14619-"));
    try {
      mkdirSync(join(dir, "_internal"), { recursive: true });
      const ins = inputs();
      FUNNEL_STAGES.forEach((s, i) => writeFileSync(join(dir, s.file), JSON.stringify(ins[i].json)));
      writeFileSync(join(dir, VERIFY_RESULTS_FILE), JSON.stringify(verifyResults));
      const m = buildStage1FunnelFromDisk(dir, "261202");
      assert.match(m.items.find((i) => i.url === BI)!.reason!, /: paywall \(known-paywall domain\)$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("status do consenso para saída na verificação (#14619)", () => {
  it("paywall não aparece como inacessível", () => {
    const item = { url: BI, outcome: "dropped", exit_stage: "verify", reason: "verificação de acessibilidade: paywall (known-paywall domain)" };
    assert.equal(exitWord(item), "paywall");
  });
  it("agregador e bloqueado têm a própria palavra", () => {
    assert.equal(exitWord({ url: "u", outcome: "dropped", exit_stage: "verify", reason: "verificação de acessibilidade: aggregator" }), "agregador");
    assert.equal(exitWord({ url: "u", outcome: "dropped", exit_stage: "verify", reason: "verificação de acessibilidade: blocked (fetch error: abort)" }), "inacessível");
  });
  it("funil antigo, sem veredito no motivo, segue inacessível", () => {
    assert.equal(exitWord({ url: "u", outcome: "dropped", exit_stage: "verify", reason: "verificação de acessibilidade" }), "inacessível");
  });
});
