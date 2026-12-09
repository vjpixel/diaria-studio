/**
 * test/render-halt-banner-warning-15138.test.ts (#15138)
 *
 * Regressão: o aviso NÃO bloqueante do Stage 5 §5a (`clarice-pending-at-publish`)
 * imprimia o halt banner "PIPELINE PAROU" com a ação "seguindo o dispatch",
 * que se contradizem. `render-halt-banner.ts --warning` imprime a variante de
 * aviso: sem "PIPELINE PAROU", sem bell e sem o e-mail de halt.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { parseHaltBannerArgs, planBannerOutput } from "../scripts/render-halt-banner.ts";
import { renderWarningBanner, renderHaltBanner, visualWidth } from "../scripts/lib/gate-banner.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = resolve(ROOT, "scripts", "render-halt-banner.ts");

// Mesmos argumentos que o Stage 5 §5a passa no caso clarice-pending-at-publish.
const CLARICE_ARGS = [
  "--stage",
  "5 — Publicação",
  "--reason",
  "newsletter sai sem a revisão da Clarice (marcador _internal/02-clarice-pending.json)",
  "--action",
  "seguindo o dispatch (#12257); o editor vê o aviso no resumo e no gate do Stage 6",
];

describe("renderWarningBanner (#15138)", () => {
  const opts = { stage: "5 — Publicação", reason: "r", action: "seguindo o dispatch" };

  it("não diz PIPELINE PAROU nem usa o 🛑 do halt", () => {
    const banner = renderWarningBanner(opts);
    assert.ok(!banner.includes("PAROU"), "aviso não pode dizer PAROU");
    assert.ok(!banner.includes("🛑"));
    assert.ok(banner.includes("AVISO"));
    assert.ok(banner.includes("PIPELINE SEGUE"));
  });

  it("mantém os 3 campos do halt", () => {
    const banner = renderWarningBanner(opts);
    assert.ok(banner.includes("STAGE:  5 — Publicação"));
    assert.ok(banner.includes("MOTIVO: r"));
    assert.ok(banner.includes("AÇÃO:   seguindo o dispatch"));
  });

  it("todas as linhas com a mesma largura visual (default 60)", () => {
    const widths = renderWarningBanner(opts).split("\n").map((l) => visualWidth(l));
    assert.ok(widths.every((w) => w === 60), `larguras: ${widths.join(",")}`);
  });

  it("halt segue dizendo PIPELINE PAROU (variante não altera o halt)", () => {
    assert.ok(renderHaltBanner(opts).includes("PIPELINE PAROU"));
  });
});

describe("parseHaltBannerArgs + planBannerOutput — --warning (#15138)", () => {
  it("sem a flag: halt vermelho, bell e push como antes", () => {
    const parsed = parseHaltBannerArgs(CLARICE_ARGS)!;
    assert.equal(parsed.warning, false);
    const plan = planBannerOutput(parsed);
    assert.ok(plan.text.includes("PIPELINE PAROU"));
    assert.equal(plan.bell, true);
    assert.equal(plan.push, true);
  });

  it("com --warning: aviso, sem bell e sem o e-mail de halt (mesmo sem --no-push)", () => {
    const parsed = parseHaltBannerArgs([...CLARICE_ARGS, "--warning"])!;
    assert.equal(parsed.warning, true);
    assert.equal(parsed.push, true, "--warning não mexe no parse de --no-push");
    const plan = planBannerOutput(parsed);
    assert.ok(!plan.text.includes("PIPELINE PAROU"));
    assert.ok(plan.text.includes("AVISO"));
    assert.equal(plan.bell, false);
    assert.equal(plan.push, false);
    assert.equal(
      parsed.action,
      "seguindo o dispatch (#12257); o editor vê o aviso no resumo e no gate do Stage 6",
    );
  });

  it("--no-push sem --warning segue suprimindo só o e-mail (#7215)", () => {
    const plan = planBannerOutput(parseHaltBannerArgs([...CLARICE_ARGS, "--no-push"])!);
    assert.ok(plan.text.includes("PIPELINE PAROU"));
    assert.equal(plan.push, false);
  });
});

describe("CLI render-halt-banner.ts --warning (#15138)", () => {
  it("imprime o aviso no stdout sem PIPELINE PAROU e sai 0", () => {
    const out = execFileSync(
      process.execPath,
      ["--import", "tsx", SCRIPT, ...CLARICE_ARGS, "--warning"],
      { cwd: ROOT, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } },
    );
    assert.ok(out.includes("AVISO"), out);
    assert.ok(!out.includes("PIPELINE PAROU"), out);
    assert.ok(out.includes("seguindo o dispatch"), out);
    assert.ok(!out.includes("\x1b["), "NO_COLOR não pode emitir ANSI");
  });
});
