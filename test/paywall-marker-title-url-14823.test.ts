/**
 * #14823 — invariante `paywall-destaque-conditions` (Stage 4):
 *
 * 1. A linha "Link pago." sobre um título com link ABERTO tem que avisar,
 *    mesmo quando o artigo do `01-approved.json` daquele destaque é pago
 *    (editor trocou no Studio o link pago por uma fonte gratuita). Mesmo
 *    critério do stitch (`withPaidMarker`): manda a URL do título; o artigo
 *    do approved só conta quando é a mesma URL ou quando o título não tem link.
 * 2. Falha ao recalcular o carimbo atual (`computeUnitHashes`/
 *    `readUnitSourceInputs`) não vira "fact-check defasado": a mensagem real
 *    do erro entra na violação.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPaywallDestaqueConditions } from "../scripts/lib/invariant-checks/stage-4/paywall.ts";
import { destaqueTitleUrls, PAID_LINK_MARKER } from "../scripts/lib/diaria/paywall-section-policy.ts";
import { computeUnitHashes, readUnitSourceInputs } from "../scripts/lib/fact-check-units.ts";

const PAID = "https://www.bloomberg.com/news/articles/2026-12-01/ai-chip-deal";
const FREE = "https://techcrunch.com/2026/12/01/ai-chip-deal";

function block(n: number, title: string, marker: boolean): string {
  return [
    `**DESTAQUE ${n} | MERCADO**`,
    "",
    title,
    "",
    ...(marker ? [PAID_LINK_MARKER, ""] : []),
    `Parágrafo do destaque ${n}.`,
    "",
    "Por que isso importa:",
    "",
    "Porque muda.",
  ].join("\n");
}

function setup(opts: { d1Title: string; d1Marker: boolean; d1Article: Record<string, unknown> }) {
  const dir = mkdtempSync(join(tmpdir(), "paywall-14823-"));
  const internal = join(dir, "_internal");
  mkdirSync(join(internal, "fact-check-sources"), { recursive: true });
  const md = ["Cobertura.", "", "---", "", block(1, opts.d1Title, opts.d1Marker), "", "---", ""].join("\n");
  writeFileSync(join(dir, "02-reviewed.md"), md);
  writeFileSync(join(internal, "01-approved.json"), JSON.stringify({ highlights: [{ article: opts.d1Article }] }));
  writeFileSync(join(internal, "link-verify-all.json"), JSON.stringify([
    { url: PAID, verdict: "paywall" },
    { url: FREE, verdict: "accessible" },
  ]));
  writeFileSync(join(internal, "fact-check-sources", "d1.txt"), "texto completo");
  writeFileSync(join(internal, "fact-check-sources", "manifest.json"), JSON.stringify([
    { destaque: 1, url: PAID, status: "ok", completeness: "full" },
  ]));
  const stamp = computeUnitHashes(md, null, readUnitSourceInputs(internal));
  writeFileSync(join(internal, "fact-check.json"), JSON.stringify({
    edition: "261206",
    claims: [{ destaque: 1, claim_type: "numeric", text: "x", context: "x", sources: ["newsletter"], verdict: "SUSTAINED", source_url: PAID }],
    unit_hashes: stamp,
  }));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("#14823 item 1: Link pago. sobre título aberto", () => {
  it("avisa quando o editor trocou o link pago do título por um aberto (artigo do approved segue pago)", () => {
    const { dir, cleanup } = setup({
      d1Title: `**[Título aberto](${FREE})**`,
      d1Marker: true,
      d1Article: { url: PAID, verify_verdict: "paywall", highlight_only: true },
    });
    try {
      const v = checkPaywallDestaqueConditions(dir);
      assert.equal(v.length, 1, JSON.stringify(v));
      assert.equal(v[0].severity, "warning");
      assert.match(v[0].message, /^D1 traz a linha "Link pago\." mas o link do destaque não é pago/);
    } finally {
      cleanup();
    }
  });

  it("título sem link: o artigo pago do approved decide e a marcação está certa", () => {
    const { dir, cleanup } = setup({
      d1Title: "**Título sem link**",
      d1Marker: true,
      d1Article: { url: PAID, verify_verdict: "paywall", highlight_only: true },
    });
    try {
      const v = checkPaywallDestaqueConditions(dir).filter((x) => /traz a linha/.test(x.message));
      assert.deepEqual(v, []);
    } finally {
      cleanup();
    }
  });

  it("destaqueTitleUrls lê a URL do 1º título de cada destaque, null sem link", () => {
    const md = [block(1, `**[A](${FREE})**`, true), "", "---", "", block(2, "**Sem link**", false)].join("\n");
    const got = destaqueTitleUrls(md);
    assert.equal(got.get(1), FREE);
    assert.equal(got.get(2), null);
    assert.equal(got.has(3), false);
  });
});

describe("#14823 item 2: falha ao recalcular o carimbo não vira 'fact-check defasado'", () => {
  it("a mensagem real do erro entra na violação", () => {
    const { dir, cleanup } = setup({
      d1Title: `**[Título pago](${PAID})**`,
      d1Marker: true,
      d1Article: { url: PAID, verify_verdict: "paywall", highlight_only: true },
    });
    try {
      const v = checkPaywallDestaqueConditions(dir, {
        computeCurrentUnits: () => {
          throw new Error("EACCES: permission denied, open 'extras.json'");
        },
      });
      assert.equal(v.length, 1, JSON.stringify(v));
      assert.equal(v[0].severity, "error");
      assert.match(v[0].message, /EACCES: permission denied/);
      assert.doesNotMatch(v[0].message, /defasado/);
    } finally {
      cleanup();
    }
  });

  it("sem erro, o caminho normal segue limpo (controle)", () => {
    const { dir, cleanup } = setup({
      d1Title: `**[Título pago](${PAID})**`,
      d1Marker: true,
      d1Article: { url: PAID, verify_verdict: "paywall", highlight_only: true },
    });
    try {
      assert.deepEqual(checkPaywallDestaqueConditions(dir), []);
    } finally {
      cleanup();
    }
  });
});
