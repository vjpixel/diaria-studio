/**
 * #12537 (Etapa 2, resíduo da PR #14736): regra de paywall por seção de ponta
 * a ponta, pela decisão do editor de 02/12/2026.
 *
 * Regressões cobertas (todas falham no master anterior a esta PR):
 *  - Stage 1 descartava todo artigo `paywall` antes do scorer
 *    (`applyLinkVerifyAnnotations`), então nenhum destaque pago chegava à
 *    edição; agora ele fica como candidato SÓ a destaque e
 *    `enforceHighlightOnlyPool` o tira de RADAR/USE MELHOR/VÍDEOS/LANÇAMENTOS.
 *  - a linha `Link pago.` não existia no pipeline: o stitch a garante
 *    (`ensurePaidLinkMarker`), o parser a tira do corpo (`paidLink`) e o render
 *    do e-mail a mostra sob a manchete.
 *  - condições 1 (fact-check confirmou contra o texto completo, carimbo atual)
 *    e 2 (oficial/gratuita da mesma história vence) não eram checadas: o
 *    invariante `paywall-destaque-conditions` do Stage 4 as cobra.
 *  - o Stage 2 (`checkUrlsAccessible`) reprovaria todo destaque pago por
 *    `verdict=paywall`; agora o destaque marcado sai da lista de suspeitos.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyLinkVerifyAnnotations, enforceHighlightOnlyPool } from "../scripts/stage-1-run.ts";
import {
  destaqueTitleUrl,
  ensurePaidLinkMarker,
  evaluateFactCheckConfirmation,
  findBetterSources,
  isPaidHighlightArticle,
  isPaidUrl,
  PAID_LINK_MARKER,
} from "../scripts/lib/diaria/paywall-section-policy.ts";
import { loadVerdictLookup } from "../scripts/lib/diaria/paywall-verdicts.ts";
import { promoteUseMelhorToMinimum } from "../scripts/lib/apply-stage2-caps.ts";
import { PAID_LINK_LINE, parseDestaques } from "../scripts/lib/destaques-parse.ts";
import { renderPaidLinkNoteInner } from "../scripts/lib/newsletter-render-html.ts";
import { parseHighlights } from "../scripts/lib/measure-highlights.ts";
import { stitchNewsletter } from "../scripts/stitch-newsletter.ts";
import { checkPaywallDestaqueConditions } from "../scripts/lib/invariant-checks/stage-4/paywall.ts";
import { STAGE_4_RULES } from "../scripts/lib/invariant-checks/stage-4.ts";
import { computeUnitHashes, readUnitSourceInputs } from "../scripts/lib/fact-check-units.ts";
import { checkUrlsAccessible, paidMarkedDestaqueOnlyUrls } from "../scripts/check-stage2-invariants.ts";
import { validateDomains } from "../scripts/validate-domains.ts";
import { isPaywall } from "../scripts/lib/paywalls.ts";

const BBG = "https://www.bloomberg.com/news/articles/2026-12-01/ai-chip-deal";
const WIRED = "https://www.wired.com/story/ai-scoop"; // paywall por marcador, fora de paywalls.ts
const FREE = "https://techcrunch.com/2026/12/01/ai-chip-deal";
const OFFICIAL = "https://openai.com/index/chip-deal";

function destaqueBlock(n: number, url: string, opts: { marker?: boolean; options?: number } = {}): string {
  const titles = Array.from({ length: opts.options ?? 1 }, (_, i) => `**[Título ${n}.${i + 1}](${url})**`).join("\n\n");
  return [
    `**DESTAQUE ${n} | MERCADO**`,
    "",
    titles,
    "",
    ...(opts.marker ? [PAID_LINK_MARKER, ""] : []),
    `Parágrafo um do destaque ${n} com o fato.`,
    "",
    "Por que isso importa:",
    "",
    "Porque muda o seu trabalho.",
  ].join("\n");
}

describe("#12537 Stage 1: paywall vira candidato só a destaque", () => {
  it("applyLinkVerifyAnnotations mantém o artigo pago com highlight_only (antes: removido)", () => {
    const out = applyLinkVerifyAnnotations([{ url: BBG }], [{ url: BBG, verdict: "paywall" }]);
    assert.equal(out.length, 1);
    assert.equal(out[0].highlight_only, true);
    assert.equal(out[0].verify_verdict, "paywall");
  });

  it("blocked e agregador seguem removidos", () => {
    const out = applyLinkVerifyAnnotations(
      [{ url: "https://a.test/x" }, { url: "https://b.test/y" }],
      [{ url: "https://a.test/x", verdict: "blocked" }, { url: "https://b.test/y", verdict: "aggregator" }],
    );
    assert.equal(out.length, 0);
  });

  it("enforceHighlightOnlyPool tira pago de RADAR/USE MELHOR/VÍDEOS/LANÇAMENTOS e preserva destaques/runners_up", () => {
    const paid = { url: BBG, highlight_only: true, verify_verdict: "paywall" };
    const lostFlags = { url: `${WIRED}/` }; // categorizer perdeu as flags; barra final diferente
    const free = { url: FREE };
    const inbox = { url: "https://ft.com/content/x", verify_verdict: "paywall", flag: "editor_submitted" };
    const data = {
      highlights: [{ article: paid }],
      runners_up: [{ article: paid }],
      radar: [paid, lostFlags, free, inbox],
      use_melhor: [paid, free],
      video: [paid],
      lancamento: [paid, free],
    };
    const { data: out, removed } = enforceHighlightOnlyPool(data, [{ url: WIRED, verdict: "paywall" }]);
    assert.deepEqual(out.radar, [free, inbox], "submissão do editor (#778) nunca é removida");
    assert.deepEqual(out.use_melhor, [free]);
    assert.deepEqual(out.video, []);
    assert.deepEqual(out.lancamento, [free]);
    assert.deepEqual(out.highlights, [{ article: paid }]);
    assert.deepEqual(out.runners_up, [{ article: paid }]);
    assert.equal(removed.length, 5);
    assert.deepEqual(data.radar.length, 4, "não muta a entrada");
  });
});

describe("#12537 marcação `Link pago.`", () => {
  it("ensurePaidLinkMarker insere após as 3 opções de título, antes do corpo, e é idempotente", () => {
    const draft = destaqueBlock(1, BBG, { options: 3 });
    const out = ensurePaidLinkMarker(draft);
    const lines = out.split("\n");
    const markerIdx = lines.indexOf(PAID_LINK_MARKER);
    assert.ok(markerIdx > 0);
    assert.match(lines[markerIdx - 2], /Título 1\.3/);
    assert.equal(lines[markerIdx - 1], "");
    assert.equal(lines[markerIdx + 1], "");
    assert.match(lines[markerIdx + 2], /^Parágrafo um/);
    assert.equal(ensurePaidLinkMarker(out), out);
    assert.equal(ensurePaidLinkMarker("texto sem header"), "texto sem header");
  });

  it("isPaidHighlightArticle: flag, verdict, domínio ou veredito do link-verify", () => {
    const deps = { isPaywallUrl: isPaywall, verdictOf: (u: string) => (u === WIRED ? "paywall" : undefined) };
    assert.equal(isPaidHighlightArticle({ article: { url: FREE, highlight_only: true } }, deps), true);
    assert.equal(isPaidHighlightArticle({ article: { url: BBG } }, deps), true);
    assert.equal(isPaidHighlightArticle({ article: { url: WIRED } }, deps), true);
    assert.equal(isPaidHighlightArticle({ article: { url: FREE } }, deps), false);
  });

  it("parseDestaques tira a linha do corpo e marca paidLink; measure-highlights não a conta", () => {
    const md = `${destaqueBlock(1, BBG, { marker: true })}\n\n---\n\n${destaqueBlock(2, FREE)}\n`;
    const [d1, d2] = parseDestaques(md);
    assert.equal(d1.paidLink, true);
    assert.doesNotMatch(d1.body, /Link pago/);
    assert.match(d1.body, /^Parágrafo um/);
    assert.equal(d2.paidLink, undefined);
    const withMarker = parseHighlights(md).highlights[0].chars;
    const without = parseHighlights(md.replace(`${PAID_LINK_MARKER}\n\n`, "")).highlights[0].chars;
    assert.equal(withMarker, without);
  });

  it("render do e-mail mostra o aviso em texto puro, sem seta", () => {
    const html = renderPaidLinkNoteInner(true);
    assert.match(html, />Link pago\.<\/p>$/);
    assert.doesNotMatch(html, /→|←|<a /);
    assert.equal(renderPaidLinkNoteInner(false), "");
    assert.equal(renderPaidLinkNoteInner(undefined), "");
  });

  it("stitchNewsletter garante a linha só no destaque pago", () => {
    const dir = mkdtempSync(join(tmpdir(), "paywall-stitch-12537-"));
    try {
      const internal = join(dir, "_internal");
      mkdirSync(internal, { recursive: true });
      writeFileSync(join(internal, "02-d1-draft.md"), destaqueBlock(1, WIRED, { options: 3 }));
      writeFileSync(join(internal, "02-d2-draft.md"), destaqueBlock(2, FREE, { options: 3 }));
      writeFileSync(join(internal, "01-approved-capped.json"), JSON.stringify({
        coverage: { line: "Cobertura." },
        highlights: [{ article: { url: WIRED } }, { article: { url: FREE } }],
        radar: [{ title: "R1", url: "https://r.test/1", summary: "rdesc" }],
      }));
      writeFileSync(join(internal, "link-verify-all.json"), JSON.stringify([{ url: WIRED, verdict: "paywall" }]));
      const out = stitchNewsletter({
        d1Path: join(internal, "02-d1-draft.md"),
        d2Path: join(internal, "02-d2-draft.md"),
        d3Path: null,
        approvedCappedPath: join(internal, "01-approved-capped.json"),
        editionDir: dir,
        sponsor: false,
      });
      const ds = parseDestaques(out);
      assert.equal(ds.find((d) => d.n === 1)?.paidLink, true);
      assert.equal(ds.find((d) => d.n === 2)?.paidLink, undefined);
      assert.equal(out.split("\n").filter((l) => l === PAID_LINK_MARKER).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#12537 condições 1 e 2 (puras)", () => {
  it("evaluateFactCheckConfirmation exige todos SUSTAINED contra a própria URL", () => {
    const ok = [{ destaque: 1, verdict: "SUSTAINED", sources: ["newsletter"], source_url: `${BBG}/` }];
    assert.equal(evaluateFactCheckConfirmation(ok, 1, BBG).allowed, true);
    assert.equal(evaluateFactCheckConfirmation(null, 1, BBG).allowed, false);
    assert.equal(evaluateFactCheckConfirmation([], 1, BBG).allowed, false);
    const inferred = [...ok, { destaque: 1, verdict: "INFERRED", sources: ["newsletter"], source_url: BBG }];
    assert.equal(evaluateFactCheckConfirmation(inferred, 1, BBG).allowed, false);
    const viaExtra = [{ destaque: 1, verdict: "SUSTAINED", sources: ["newsletter"], source_url: FREE }];
    assert.equal(evaluateFactCheckConfirmation(viaExtra, 1, BBG).allowed, false);
    const caveat = [{ ...ok[0], primary_status: "not_found" }];
    assert.equal(evaluateFactCheckConfirmation(caveat, 1, BBG).allowed, false);
    const socialOnly = [...ok, { destaque: 1, verdict: "INFERRED", sources: ["social"], source_url: BBG }];
    assert.equal(evaluateFactCheckConfirmation(socialOnly, 1, BBG).allowed, true, "claim só do social não conta");
  });

  it("findBetterSources: oficial ou gratuita acessível vencem; paga e sem veredito não", () => {
    const verdicts: Record<string, string> = { [FREE]: "accessible", [WIRED]: "paywall" };
    const deps = {
      isPaywallUrl: isPaywall,
      isOfficialUrl: (u: string) => u.startsWith("https://openai.com/"),
      verdictOf: (u: string) => verdicts[u],
    };
    // Fleet review (#12537): oficial SEM veredito não vence a paga (vira
    // `unverifiedOfficial`, warning no gate); só `accessible` conta.
    verdicts[OFFICIAL] = "accessible";
    assert.deepEqual(findBetterSources([FREE, OFFICIAL, WIRED, BBG, "https://x.test/unknown"], deps), {
      better: [
        { url: FREE, kind: "gratuita" },
        { url: OFFICIAL, kind: "oficial" },
      ],
      unverifiedOfficial: [],
    });
    delete verdicts[OFFICIAL];
    assert.deepEqual(findBetterSources([OFFICIAL], deps), { better: [], unverifiedOfficial: [OFFICIAL] });
    verdicts[OFFICIAL] = "blocked";
    assert.deepEqual(findBetterSources([OFFICIAL], deps), { better: [], unverifiedOfficial: [] });
    assert.deepEqual(findBetterSources([WIRED, BBG], deps), { better: [], unverifiedOfficial: [] });
  });
});

/** Edição fixture com D1 pago (Bloomberg) e D2 aberto, todas as condições atendidas. */
function setupStage4(overrides: {
  marker?: boolean;
  completeness?: string;
  verdict?: string;
  cluster?: string[];
  radarPaid?: boolean;
  staleStamp?: boolean;
  markerOnFree?: boolean;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paywall-s4-12537-"));
  const internal = join(dir, "_internal");
  mkdirSync(join(internal, "fact-check-sources"), { recursive: true });
  const md = [
    "Cobertura.",
    "",
    "---",
    "",
    destaqueBlock(1, BBG, { marker: overrides.marker ?? true }),
    "",
    "---",
    "",
    destaqueBlock(2, FREE, { marker: overrides.markerOnFree ?? false }),
    "",
    "---",
    "",
    "**📡 RADAR**",
    "",
    overrides.radarPaid ? `**[Item pago](${WIRED})**` : "**[Item](https://r.test/1)**",
    "Descrição do item.",
    "",
  ].join("\n");
  writeFileSync(join(dir, "02-reviewed.md"), md);
  writeFileSync(join(internal, "01-approved.json"), JSON.stringify({
    highlights: [
      { article: { url: BBG, verify_verdict: "paywall", highlight_only: true, cluster_sources: (overrides.cluster ?? []).map((url) => ({ url })) } },
      { article: { url: FREE } },
    ],
  }));
  writeFileSync(join(internal, "link-verify-all.json"), JSON.stringify([
    { url: BBG, verdict: "paywall" },
    { url: FREE, verdict: "accessible" },
    { url: WIRED, verdict: "paywall" },
    { url: OFFICIAL, verdict: "accessible" },
  ]));
  writeFileSync(join(internal, "fact-check-sources", "d1.txt"), "texto completo da Bloomberg");
  writeFileSync(join(internal, "fact-check-sources", "manifest.json"), JSON.stringify([
    { destaque: 1, url: BBG, status: "ok", completeness: overrides.completeness ?? "full" },
    { destaque: 2, url: FREE, status: "ok", completeness: "full" },
  ]));
  const stamp = computeUnitHashes(md, null, readUnitSourceInputs(internal));
  if (overrides.staleStamp) stamp.units.d1 = "0000000000000000";
  writeFileSync(join(internal, "fact-check.json"), JSON.stringify({
    edition: "261205",
    claims: [
      { destaque: 1, claim_type: "numeric", text: "x", context: "x", sources: ["newsletter"], verdict: overrides.verdict ?? "SUSTAINED", source_url: BBG },
      { destaque: 2, claim_type: "numeric", text: "y", context: "y", sources: ["newsletter"], verdict: "INFERRED", source_url: FREE },
    ],
    unit_hashes: stamp,
  }));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("#12537 invariante paywall-destaque-conditions (Stage 4)", () => {
  it("está registrado no Stage 4 como regra", () => {
    const rule = STAGE_4_RULES.find((r) => r.id === "paywall-destaque-conditions");
    assert.ok(rule);
    assert.equal(rule!.run, checkPaywallDestaqueConditions);
  });

  it("destaque pago com as 3 condições passa limpo", () => {
    const { dir, cleanup } = setupStage4();
    try {
      assert.deepEqual(checkPaywallDestaqueConditions(dir), []);
    } finally {
      cleanup();
    }
  });

  const failing: Array<[string, Parameters<typeof setupStage4>[0], RegExp]> = [
    ["sem a linha Link pago.", { marker: false }, /condição 3/],
    ["prefetch só com prévia", { completeness: "preview" }, /condição 1: o prefetch/],
    ["claim não confirmado contra a fonte", { verdict: "INFERRED" }, /condição 1: 1 de 1 claim/],
    ["fact-check defasado", { staleStamp: true }, /defasado para d1/],
    ["fonte gratuita da mesma história", { cluster: [FREE] }, /condição 2: .*gratuita/],
    ["fonte oficial da mesma história", { cluster: [OFFICIAL] }, /condição 2: .*oficial/],
  ];
  for (const [label, ov, re] of failing) {
    it(`error: ${label}`, () => {
      const { dir, cleanup } = setupStage4(ov);
      try {
        const v = checkPaywallDestaqueConditions(dir);
        assert.equal(v.length, 1, JSON.stringify(v));
        assert.equal(v[0].severity, "error");
        assert.match(v[0].message, /^D1 com link pago/);
        assert.match(v[0].message, re);
      } finally {
        cleanup();
      }
    });
  }

  it("error: link pago (veredito, fora de paywalls.ts) no RADAR", () => {
    const { dir, cleanup } = setupStage4({ radarPaid: true });
    try {
      const v = checkPaywallDestaqueConditions(dir);
      assert.equal(v.length, 1);
      assert.equal(v[0].severity, "error");
      assert.match(v[0].message, /seção radar/);
    } finally {
      cleanup();
    }
  });

  it("warning: Link pago. num destaque com link aberto", () => {
    const { dir, cleanup } = setupStage4({ markerOnFree: true });
    try {
      const v = checkPaywallDestaqueConditions(dir);
      assert.equal(v.length, 1);
      assert.equal(v[0].severity, "warning");
      assert.match(v[0].message, /^D2 traz a linha/);
    } finally {
      cleanup();
    }
  });
});

describe("#12537 Stage 2: destaque pago marcado não é 'URL suspeita'", () => {
  it("paidMarkedDestaqueOnlyUrls ignora a URL repetida no RADAR", () => {
    const md = `${destaqueBlock(1, BBG, { marker: true })}\n\n---\n\n**📡 RADAR**\n\n**[X](${BBG})**\nDesc.\n`;
    assert.equal(paidMarkedDestaqueOnlyUrls(md).size, 0);
    const only = `${destaqueBlock(1, BBG, { marker: true, options: 3 })}\n`;
    assert.equal(paidMarkedDestaqueOnlyUrls(only).size, 1);
  });

  it("checkUrlsAccessible: verdict=paywall em destaque marcado passa; sem marcação reprova", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paywall-s2-12537-"));
    try {
      mkdirSync(join(dir, "_internal"), { recursive: true });
      const cache = join(dir, "cache.json");
      writeFileSync(cache, JSON.stringify({ entries: { [BBG]: { verdict: "paywall" }, [FREE]: { verdict: "accessible" } } }));
      writeFileSync(join(dir, "02-reviewed.md"), `${destaqueBlock(1, BBG, { marker: true })}\n\n---\n\n${destaqueBlock(2, FREE)}\n`);
      assert.equal((await checkUrlsAccessible(dir, cache)).ok, true);
      writeFileSync(join(dir, "02-reviewed.md"), `${destaqueBlock(1, BBG)}\n\n---\n\n${destaqueBlock(2, FREE)}\n`);
      const r = await checkUrlsAccessible(dir, cache);
      assert.equal(r.ok, false);
      assert.match(r.label ?? "", /verdict=paywall/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validate-domains --pre-fact-check aceita destaque marcado sem manifest; verdictOf pega paywall fora da lista", () => {
    const md = `${destaqueBlock(1, BBG, { marker: true })}\n\n---\n\n**📡 RADAR**\n\n**[X](${WIRED})**\nDesc.\n`;
    const verdictOf = (u: string) => (u === WIRED ? "paywall" : undefined);
    const pre = validateDomains(md, { preFactCheck: true, verdictOf });
    assert.deepEqual(pre.paywall_violations.map((v) => [v.url, v.section]), [[WIRED, "radar"]]);
    const full = validateDomains(md, { verdictOf });
    assert.equal(full.paywall_violations.length, 2, "sem --pre-fact-check o destaque exige o manifest");
  });
});

// ---------------------------------------------------------------------------
// Fleet review da PR #14782 (#12537): regressões dos achados P1/P2/P3.
// ---------------------------------------------------------------------------

describe("#12537 fleet P1: destaque pago sobrevive ao gate do Stage 1", () => {
  function runApplyGateEdits(args: string[]) {
    const projectRoot = join(import.meta.dirname, "..");
    return spawnSync(process.execPath, ["--import", "tsx", join(projectRoot, "scripts", "apply-gate-edits.ts"), ...args], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 30000,
    });
  }

  it("pré-gate mantém o candidato pago no bucket e o apply-gate-edits --auto o monta como destaque", () => {
    const dir = mkdtempSync(join(tmpdir(), "paywall-gate-12537-"));
    try {
      const paid = { url: WIRED, title: "Furo pago", score: 95, highlight_only: true, verify_verdict: "paywall" };
      const free2 = { url: FREE, title: "Gratuito", score: 90 };
      const free3 = { url: "https://r.test/3", title: "Terceiro", score: 85 };
      const runnerPaid = { url: BBG, title: "Runner pago", score: 70 };
      const categorized = {
        highlights: [
          { rank: 1, score: 95, bucket: "radar", url: WIRED, article: paid },
          { rank: 2, score: 90, bucket: "radar", url: FREE, article: free2 },
          { rank: 3, score: 85, bucket: "radar", url: free3.url, article: free3 },
        ],
        runners_up: [{ score: 70, bucket: "radar", url: BBG, article: runnerPaid }],
        lancamento: [],
        radar: [paid, free2, free3, runnerPaid],
        use_melhor: [],
        video: [],
      };
      const verified = [{ url: WIRED, verdict: "paywall" }];
      // Sem a opção (comportamento da PR antes do fleet), o pago some do bucket
      // e o apply-gate-edits nunca o acha: o destaque cai.
      const { data: pre, removed } = enforceHighlightOnlyPool(categorized, verified, { keepSelectedCandidates: true });
      assert.deepEqual(removed, [], "candidatos (highlights/runners_up) ficam no bucket antes do gate");
      const jsonPath = join(dir, "01-categorized.json");
      const outPath = join(dir, "01-approved.json");
      writeFileSync(jsonPath, JSON.stringify(pre));
      const r = runApplyGateEdits(["--auto", "--json", jsonPath, "--out", outPath]);
      assert.equal(r.status, 0, r.stderr);
      const approved = JSON.parse(readFileSync(outPath, "utf8"));
      assert.deepEqual(approved.highlights.map((h: { url: string }) => h.url), [WIRED, FREE, free3.url]);
      assert.equal(approved.highlights[0].article.highlight_only, true);
      // Passe pós-gate (sem a opção): o pago sai do pool, o destaque fica.
      const { data: post } = enforceHighlightOnlyPool(approved, verified);
      assert.ok(!(post.radar as Array<{ url: string }>).some((a) => a.url === WIRED || a.url === BBG));
      assert.equal((post.highlights as Array<{ url: string }>)[0].url, WIRED);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#12537 fleet P2: runner-up pago nunca vira USE MELHOR", () => {
  it("promoteUseMelhorToMinimum pula runner-up pago (flag, verdict ou domínio)", () => {
    const runners = [
      { bucket: "use_melhor", score: 99, url: "https://a.test/1", article: { url: "https://a.test/1", highlight_only: true } },
      { bucket: "use_melhor", score: 98, url: BBG, article: { url: BBG } },
      { bucket: "use_melhor", score: 97, url: "https://c.test/3", article: { url: "https://c.test/3", verify_verdict: "paywall" } },
      { bucket: "use_melhor", score: 50, url: "https://free.test/ok", article: { url: "https://free.test/ok" } },
    ];
    const r = promoteUseMelhorToMinimum([], runners, new Set(), 2);
    assert.deepEqual(r.kept.map((a) => a.url), ["https://free.test/ok"]);
    assert.equal(r.promoted, 1);
  });
});

describe("#12537 fleet P2: invariante do Stage 4", () => {
  it("2º link pago no MESMO destaque é avaliado (chave destaque+URL)", () => {
    const { dir, cleanup } = setupStage4();
    try {
      const path = join(dir, "02-reviewed.md");
      const md = readFileSync(path, "utf8").replace(
        "Parágrafo um do destaque 1 com o fato.",
        `Parágrafo um do destaque 1 com o fato, como contou a [Wired](${WIRED}).`,
      );
      writeFileSync(path, md);
      // (o carimbo do BBG fica defasado porque o texto mudou: erro à parte)
      const v = checkPaywallDestaqueConditions(dir).filter((x) => x.severity === "error" && x.message.includes(WIRED));
      assert.equal(v.length, 1, JSON.stringify(v));
      assert.match(v[0].message, /^D1 com link pago \(https:\/\/www\.wired\.com/);
      assert.match(v[0].message, /condição 1: o prefetch/);
    } finally {
      cleanup();
    }
  });

  it("oficial sem veredito na mesma história: warning, não error", () => {
    const { dir, cleanup } = setupStage4({ cluster: ["https://openai.com/index/sem-veredito"] });
    try {
      const v = checkPaywallDestaqueConditions(dir);
      assert.deepEqual(v.map((x) => x.severity), ["warning"], JSON.stringify(v));
      // #14790: a mensagem passou a citar o veredito de cada fonte.
      assert.match(v[0].message, /oficial sem acessibilidade confirmada .*sem-veredito: sem veredito/);
    } finally {
      cleanup();
    }
  });

  it("01-approved.json ilegível com destaque pago reprova a condição 2 e avisa", () => {
    const { dir, cleanup } = setupStage4();
    try {
      writeFileSync(join(dir, "_internal", "01-approved.json"), "{ quebrado");
      const v = checkPaywallDestaqueConditions(dir);
      const err = v.find((x) => x.severity === "error");
      assert.ok(err, JSON.stringify(v));
      assert.match(err!.message, /condição 2: sem 01-approved\.json legível/);
      assert.ok(v.some((x) => x.severity === "warning" && /01-approved\.json ilegível/.test(x.message)), JSON.stringify(v));
    } finally {
      cleanup();
    }
  });

  it("01-approved.json ausente com destaque pago reprova a condição 2", () => {
    const { dir, cleanup } = setupStage4();
    try {
      rmSync(join(dir, "_internal", "01-approved.json"));
      const v = checkPaywallDestaqueConditions(dir);
      assert.ok(v.some((x) => x.severity === "error" && /condição 2: sem 01-approved\.json legível/.test(x.message)), JSON.stringify(v));
    } finally {
      cleanup();
    }
  });

  it("link-verify-all.json ilegível vira warning explícito", () => {
    const { dir, cleanup } = setupStage4();
    try {
      writeFileSync(join(dir, "_internal", "link-verify-all.json"), "nao-json");
      const v = checkPaywallDestaqueConditions(dir);
      assert.ok(v.some((x) => x.severity === "warning" && /link-verify-all\.json ilegível/.test(x.message)), JSON.stringify(v));
    } finally {
      cleanup();
    }
  });

  it("marcação sobre título aberto avisa mesmo com o artigo do approved pago (#14823, critério do stitch)", () => {
    const { dir, cleanup } = setupStage4({ markerOnFree: true });
    try {
      const approvedPath = join(dir, "_internal", "01-approved.json");
      const approved = JSON.parse(readFileSync(approvedPath, "utf8"));
      approved.highlights[1] = { article: { url: "https://paid-elsewhere.test/x", highlight_only: true } };
      writeFileSync(approvedPath, JSON.stringify(approved));
      const v = checkPaywallDestaqueConditions(dir);
      assert.equal(v.length, 1, JSON.stringify(v));
      assert.equal(v[0].severity, "warning");
      assert.match(v[0].message, /^D2 traz a linha/);
    } finally {
      cleanup();
    }
  });
});

describe("#12537 fleet P2: loadVerdictLookup não engole arquivo ilegível", () => {
  it("ausente = sem erro; ilegível ou não-array = error", () => {
    const dir = mkdtempSync(join(tmpdir(), "paywall-verdicts-12537-"));
    try {
      const p = join(dir, "link-verify-all.json");
      assert.equal(loadVerdictLookup(p).error, null);
      writeFileSync(p, "{");
      assert.match(loadVerdictLookup(p).error ?? "", /ilegível/);
      writeFileSync(p, "{}");
      assert.match(loadVerdictLookup(p).error ?? "", /não é um array/);
      writeFileSync(p, JSON.stringify([{ url: `${WIRED}/`, verdict: "paywall" }]));
      const ok = loadVerdictLookup(p);
      assert.equal(ok.error, null);
      assert.equal(ok.lookup(WIRED), "paywall");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#12537 fleet P3: stitch e constante única", () => {
  it("stitch decide pela URL do título do draft, não pelo artigo do approved", () => {
    const dir = mkdtempSync(join(tmpdir(), "paywall-stitch-title-12537-"));
    try {
      const internal = join(dir, "_internal");
      mkdirSync(internal, { recursive: true });
      // D1: título pago (Bloomberg), approved aponta para artigo gratuito.
      writeFileSync(join(internal, "02-d1-draft.md"), destaqueBlock(1, BBG));
      // D2: título gratuito, approved aponta para OUTRO artigo, marcado pago.
      writeFileSync(join(internal, "02-d2-draft.md"), destaqueBlock(2, FREE));
      writeFileSync(join(internal, "01-approved-capped.json"), JSON.stringify({
        coverage: { line: "Cobertura." },
        highlights: [{ article: { url: "https://free.test/a" } }, { article: { url: "https://other.test/b", highlight_only: true } }],
        radar: [{ title: "R1", url: "https://r.test/1", summary: "rdesc" }],
      }));
      const out = stitchNewsletter({
        d1Path: join(internal, "02-d1-draft.md"),
        d2Path: join(internal, "02-d2-draft.md"),
        d3Path: null,
        approvedCappedPath: join(internal, "01-approved-capped.json"),
        editionDir: dir,
        sponsor: false,
      });
      const ds = parseDestaques(out);
      assert.equal(ds.find((d) => d.n === 1)?.paidLink, true);
      assert.equal(ds.find((d) => d.n === 2)?.paidLink, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("PAID_LINK_LINE do parser é a mesma constante da política", () => {
    assert.equal(PAID_LINK_LINE, PAID_LINK_MARKER);
    assert.equal(destaqueTitleUrl(destaqueBlock(1, BBG, { options: 3 })), BBG);
    assert.equal(destaqueTitleUrl("sem header"), null);
  });

  it("isPaidUrl é o predicado por URL (domínio ou veredito)", () => {
    const deps = { isPaywallUrl: isPaywall, verdictOf: (u: string) => (u === WIRED ? "paywall" : undefined) };
    assert.equal(isPaidUrl(BBG, deps), true);
    assert.equal(isPaidUrl(WIRED, deps), true);
    assert.equal(isPaidUrl(FREE, deps), false);
    assert.equal(isPaidUrl("", deps), false);
  });
});
