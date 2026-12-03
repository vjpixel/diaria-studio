import { describe, it } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { validateDomains, type PaywallEvidence } from "../scripts/validate-domains.ts";
import { parseDestaques } from "../scripts/lib/destaques-parse.ts";
import { renderDestaque } from "../scripts/lib/newsletter-render-html.ts";
import { hashContent } from "../scripts/lib/fact-check-staleness.ts";
import { normalizeFactCheckResult } from "../scripts/run-fact-checker.ts";

const url = "https://fortune.com/2026/12/02/story";
const md = `DESTAQUE 1 | MERCADO
Uma notícia
${url}

Link pago.

Texto completo da notícia.

Por que isso importa:
Explicação.

---
RADAR
https://openai.com/news
`;
function evidence(text = md, source = url): PaywallEvidence {
  return {
    manifest: [{ destaque: 1, url: source, status: "ok", erro: null, bytes: 4000, fetched_at: "2026-12-02T00:00:00Z", completeness: "full", paywall_signals: ["meta:content_tier=metered"] }],
    factCheck: normalizeFactCheckResult({
      content_hash: { newsletter: hashContent(text), social: null },
      claims: [{ destaque: 1, claim_type: "headline", text: "Uma notícia", sources: ["newsletter"], verdict: "SUSTAINED", source_url: source,
        paywall_full_text_read: true, paywall_best_source: true, paywall_source_reason: "Furo original; busca não encontrou oficial nem cobertura gratuita equivalente." }],
    }, "261203"),
  };
}

describe("#12537 — paywall por seção", () => {
  it("mantém a marcação visível no HTML sem alterar título ou URL", () => {
    const d = parseDestaques(md)[0];
    assert.equal(d.title, "Uma notícia");
    assert.equal(d.url, url);
    assert.match(renderDestaque({ ...d, emoji: "📰" }), /Link pago\./);
  });
  it("permite destaque pago somente com todas as condições", () => {
    assert.equal(validateDomains(md, evidence()).ok, true);
    assert.equal(validateDomains(md).ok, false);
  });
  it("rejeita prévia, bloqueio, completude ausente, URL antiga e fact-check defasado", () => {
    for (const patch of [{ completeness: "preview" }, { completeness: undefined }, { status: "blocked" }, { url: `${url}-old` }]) {
      const e = evidence(); Object.assign(e.manifest![0], patch);
      assert.equal(validateDomains(md, e).ok, false);
    }
    assert.equal(validateDomains(md + "\nAlterado", evidence()).ok, false);
  });
  it("exige leitura, melhor fonte justificada, confirmação e marcação", () => {
    for (const patch of [{ paywall_full_text_read: false }, { paywall_full_text_read: "true" }, { paywall_best_source: false }, { paywall_source_reason: "" }, { verdict: "INFERRED" }, { source_url: "https://extra.test" }, { primary_status: "not_found" }]) {
      const e = evidence(); Object.assign(e.factCheck!.claims[0], patch);
      assert.equal(validateDomains(md, e).ok, false);
    }
    const unmarked = md.replace("Link pago.", "");
    assert.equal(validateDomains(unmarked, evidence(unmarked)).ok, false);
    const e = evidence(); e.factCheck!.claims = [];
    assert.equal(validateDomains(md, e).ok, false);
  });
  it("não deixa ocorrência permitida ocultar a mesma URL no Radar ou Use Melhor", () => {
    for (const section of ["RADAR", "**🛠 USE MELHOR**", "LANÇAMENTOS", "OUTRAS NOTÍCIAS", "É IA?", "**🎨 É IA?**", "## Divulgação"]) {
      const text = md.slice(0, md.indexOf("---")) + `\n${section}\n${url}\nLink pago.\n`;
      assert.equal(validateDomains(text, evidence(text)).paywall_violations.length, 1);
    }
  });
  it("aplica a regra também a paywall detectado fora da lista de domínios", () => {
    const source = "https://publisher.test/story";
    const text = md.replace(url, source);
    assert.equal(validateDomains(text, evidence(text, source)).ok, true);
    assert.equal(validateDomains(text).ok, false, "marcação também identifica pago sem manifest");
    const radar = `RADAR\n${source}`;
    assert.equal(validateDomains(radar, evidence(radar, source)).ok, false);
    assert.equal(validateDomains(radar, { verified: [{ url: source, verdict: "paywall" }] }).ok, false);
  });
  it("mantém bloqueio de agregadores mesmo com confirmação", () => {
    const source = "https://crescendo.ai/story";
    const text = md.replace(url, source);
    assert.equal(validateDomains(text, evidence(text, source)).ok, false);
  });
});

describe("#12537 — candidato pago não chega ao pool", () => {
  it("bloqueia Radar/Use Melhor após categorização, perda de flags e demotion", async () => {
    const { applyLinkVerifyAnnotations, enforceHighlightOnlyPool } = await import("../scripts/stage-1-run.ts");
    const source = "https://publisher.test/paid";
    const verified = [{ url: source, finalUrl: `${source}-canonical`, verdict: "paywall" }];
    const [paid] = applyLinkVerifyAnnotations([{ url: source, title: "Furo", flag: "editor_submitted" }], verified);
    assert.equal(paid.highlight_only, true);
    const free = { url: "https://openai.com/news" };
    const data = enforceHighlightOnlyPool({
      highlights: [{ article: paid }], runners_up: [{ article: paid }],
      radar: [paid, { url: source }, free],
      use_melhor: [{ url: verified[0].finalUrl }, paid, free],
      video: [paid], lancamento: [paid, free],
    }, verified);
    assert.deepEqual(data.radar, [free]);
    assert.deepEqual(data.use_melhor, [free]);
    assert.deepEqual(data.video, []);
    assert.equal(data.highlights[0].article, paid);
    assert.equal(data.runners_up[0].article, paid);
    assert.deepEqual(data.lancamento, [paid, free]);
    assert.deepEqual(enforceHighlightOnlyPool({ radar: [paid] }, []).radar, []);
  });
  it("CLI rejeita retomada sem link-verify-all e URL paga fora de paywalls.ts", () => {
    const dir = mkdtempSync(join(tmpdir(), "paywall-missing-verification-"));
    try {
      const path = join(dir, "02-reviewed.md");
      writeFileSync(path, "RADAR\nhttps://unknown-publisher.test/paid\n");
      const result = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/validate-domains.ts"), path], { encoding: "utf8" });
      assert.equal(result.status, 1, result.stderr);
      assert.equal(JSON.parse(result.stdout).ok, false);
      assert.equal(JSON.parse(result.stdout).paywall_violations[0].url, "https://unknown-publisher.test/paid");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("fail-closed sem link-verify-all para URL paga desconhecida e sem marcação", () => {
    const source = "https://unknown-publisher.test/paid";
    for (const section of ["RADAR", "USE MELHOR"]) {
      assert.equal(validateDomains(`${section}\n${source}`, { requireVerification: true }).ok, false);
    }
    assert.equal(validateDomains(`RADAR\n${source}`, {
      requireVerification: true, verified: [{ url: source, verdict: "accessible" }],
    }).ok, true);
  });
});
