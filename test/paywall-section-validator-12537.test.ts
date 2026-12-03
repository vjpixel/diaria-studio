/**
 * #12537 (Etapa 2, fatia do validador): paywall por seção em
 * `scripts/validate-domains.ts`.
 *
 * Regressão: antes, qualquer URL de `PAYWALL_HOSTS` era violação em qualquer
 * lugar, e a mesma URL contava 1 vez no documento inteiro. Pela decisão do
 * editor de 02/12, DESTAQUE aceita paywall com a linha "Link pago." e o texto
 * completo da mesma URL no prefetch; USE MELHOR, RADAR e demais seguem
 * proibindo, inclusive quando a mesma URL foi liberada num destaque.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { validateDomains } from "../scripts/validate-domains.ts";
import {
  PAID_LINK_MARKER,
  extractUrlsWithSections,
  hasFullTextEvidence,
  paidLinkMarkedDestaques,
  type PrefetchManifestEntry,
} from "../scripts/lib/diaria/paywall-section-policy.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "validate-domains.ts");
const BBG = "https://www.bloomberg.com/news/articles/2026-12-01/ai-chip-deal";

function destaque(n: number, url: string, opts: { marker?: boolean } = {}): string[] {
  return [
    `**DESTAQUE ${n} | MERCADO**`,
    "",
    `**[Título A](${url})**`,
    "",
    `**[Título B](${url})**`,
    "",
    `**[Título C](${url})**`,
    "",
    ...(opts.marker ? [PAID_LINK_MARKER, ""] : []),
    "Parágrafo do destaque.",
    "",
    "Por que isso importa:",
    "",
    "Porque sim.",
  ];
}

function edition(parts: string[][]): string {
  return ["Linha de cobertura.", "", "---", "", ...parts.flatMap((p) => [...p, "", "---", ""])].join("\n");
}

const fullManifest = (n: number, url = BBG, completeness: string | null = "full"): PrefetchManifestEntry[] => [
  { destaque: n, url, status: "ok", ...(completeness ? { completeness } : {}) },
];

describe("validateDomains: paywall por seção (#12537)", () => {
  it("RADAR com paywall segue violação, com a seção no relatório", () => {
    const md = edition([["**📡 RADAR**", "", `**[Item](${BBG})**`, "Descrição."]]);
    const r = validateDomains(md, { manifest: fullManifest(1) });
    assert.equal(r.ok, false);
    assert.equal(r.paywall_violations.length, 1);
    assert.equal(r.paywall_violations[0].section, "radar");
  });

  it("USE MELHOR com paywall segue violação", () => {
    const md = edition([["**🛠️ USE MELHOR**", "", `**[Tutorial](${BBG})**`, "Descrição."]]);
    const r = validateDomains(md);
    assert.equal(r.ok, false);
    assert.equal(r.paywall_violations[0].section, "use_melhor");
  });

  it("destaque sem marcação e sem manifest: violação (comportamento anterior preservado)", () => {
    const r = validateDomains(edition([destaque(1, BBG)]));
    assert.equal(r.ok, false);
    assert.equal(r.paywall_violations.length, 1, "as 3 opções de título contam como 1");
    assert.equal(r.paywall_violations[0].section, "destaque");
    assert.match(r.paywall_violations[0].detail ?? "", /Link pago\./);
    assert.match(r.paywall_violations[0].detail ?? "", /texto completo/);
  });

  it("destaque marcado + texto completo da mesma URL no prefetch: aceito", () => {
    const r = validateDomains(edition([destaque(1, BBG, { marker: true })]), { manifest: fullManifest(1) });
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  it("aceita diferença de www/barra final entre o MD e o manifest", () => {
    const r = validateDomains(edition([destaque(2, BBG, { marker: true })]), {
      manifest: fullManifest(2, BBG.replace("www.", "") + "/"),
    });
    assert.equal(r.ok, true);
  });

  it("destaque marcado mas prefetch só com a prévia do paywall: violação", () => {
    const r = validateDomains(edition([destaque(1, BBG, { marker: true })]), {
      manifest: fullManifest(1, BBG, "preview"),
    });
    assert.equal(r.ok, false);
    assert.match(r.paywall_violations[0].detail ?? "", /texto completo/);
    assert.doesNotMatch(r.paywall_violations[0].detail ?? "", /Link pago/);
  });

  it("manifest anterior ao detector (sem completeness) não libera", () => {
    const r = validateDomains(edition([destaque(1, BBG, { marker: true })]), {
      manifest: fullManifest(1, BBG, null),
    });
    assert.equal(r.ok, false);
  });

  it("texto completo registrado para OUTRO destaque não libera", () => {
    const r = validateDomains(edition([destaque(1, BBG, { marker: true })]), { manifest: fullManifest(2) });
    assert.equal(r.ok, false);
  });

  it("texto completo sem a linha de marcação: violação", () => {
    const r = validateDomains(edition([destaque(1, BBG)]), { manifest: fullManifest(1) });
    assert.equal(r.ok, false);
    assert.match(r.paywall_violations[0].detail ?? "", /Link pago\./);
  });

  it("mesma URL liberada no destaque e repetida no RADAR: só o RADAR viola", () => {
    const md = edition([
      destaque(1, BBG, { marker: true }),
      ["**📡 RADAR**", "", `**[Item](${BBG})**`, "Descrição."],
    ]);
    const r = validateDomains(md, { manifest: fullManifest(1) });
    assert.equal(r.ok, false);
    assert.equal(r.paywall_violations.length, 1);
    assert.equal(r.paywall_violations[0].section, "radar");
  });

  it("marcação no RADAR não vale para o destaque", () => {
    const md = edition([
      destaque(1, BBG),
      ["**📡 RADAR**", "", "**[Outro](https://techcrunch.com/x)**", PAID_LINK_MARKER],
    ]);
    assert.deepEqual([...paidLinkMarkedDestaques(md)], []);
    assert.equal(validateDomains(md, { manifest: fullManifest(1) }).ok, false);
  });

  it("agregador segue proibido em qualquer seção, 1 vez por URL", () => {
    const agg = "https://crescendo.ai/news/ai-roundup";
    const md = edition([destaque(1, agg), ["**📡 RADAR**", "", `**[Item](${agg})**`, "Descrição."]]);
    const r = validateDomains(md);
    assert.equal(r.aggregator_violations.length, 1);
  });
});

describe("extractUrlsWithSections / hasFullTextEvidence (#12537)", () => {
  it("rotula cada URL com a seção e o número do destaque", () => {
    const md = edition([
      destaque(3, "https://a.com/x"),
      ["**🚀 LANÇAMENTOS**", "", "**[L](https://openai.com/y)**", "D."],
      ["**📺 VÍDEOS**", "", "**[V](https://youtube.com/watch?v=1)**", "Canal — D."],
    ]);
    const got = extractUrlsWithSections(md).map((u) => [u.url, u.section, u.destaque]);
    assert.deepEqual(got, [
      ["https://a.com/x", "destaque", 3],
      ["https://openai.com/y", "lancamento", null],
      ["https://youtube.com/watch?v=1", "video", null],
    ]);
  });

  it("status diferente de ok não conta como evidência", () => {
    assert.equal(
      hasFullTextEvidence([{ destaque: 1, url: BBG, status: "blocked", completeness: "full" }], 1, BBG),
      false,
    );
    assert.equal(hasFullTextEvidence(null, 1, BBG), false);
  });
});

describe("validate-domains CLI: manifest do prefetch (#12537)", () => {
  function run(dir: string, args: string[]) {
    return spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });
  }

  it("lê _internal/fact-check-sources/manifest.json ao lado do MD por padrão", () => {
    const dir = mkdtempSync(join(tmpdir(), "vd-12537-"));
    try {
      const md = join(dir, "02-reviewed.md");
      writeFileSync(md, edition([destaque(1, BBG, { marker: true })]), "utf8");
      const r1 = run(dir, [md]);
      assert.equal(r1.status, 1, "sem manifest: violação");
      mkdirSync(join(dir, "_internal", "fact-check-sources"), { recursive: true });
      writeFileSync(
        join(dir, "_internal", "fact-check-sources", "manifest.json"),
        JSON.stringify(fullManifest(1)),
        "utf8",
      );
      const r2 = run(dir, [md]);
      assert.equal(r2.status, 0, r2.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--manifest apontando para arquivo inexistente: exit 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "vd-12537-"));
    try {
      const md = join(dir, "02-reviewed.md");
      writeFileSync(md, edition([destaque(1, "https://techcrunch.com/x")]), "utf8");
      const r = run(dir, [md, "--manifest", join(dir, "nao-existe.json")]);
      assert.equal(r.status, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
