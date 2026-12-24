/**
 * #14502 — `add-pool-item.ts`, `swap-destaque.ts --promote` e
 * `swap-destaques.ts --d{N}-url` não checavam a URL contra
 * `data/past-editions.md`. Caso 261130: o GPT-6 publicado em 26/11 entrou no
 * RADAR por `add-pool-item.ts` e só o invariante (warning, pós-render)
 * acusou. Regressão: os três comandos recusam a URL repetida sem `--force`,
 * nada gravado; com `--force` seguem e avisam.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  editionFromEditionDir,
  findPastEditionRepeats,
} from "../scripts/lib/gate-url-past-edition-check.ts";
import { addPoolItem } from "../scripts/add-pool-item.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GPT6 = "https://openai.com/index/gpt-6-models-demonstrate-intrinsic-protein-design-capabilities";
const FRESH = "https://exemplo.com/novidade";

const PAST_MD = `# Últimas edições

## 2026-11-26 — "Edição"

- ${GPT6}
- https://exemplo.com/outro

## 2026-09-01 — "Antiga"

- https://exemplo.com/antiga
`;

const MD = `Olá!

Nesta edição, a IA analisou 100 conteúdos (2 enviados por mim e 98 encontrados automaticamente) e selecionei os 4 mais relevantes.

---

**DESTAQUE 1 | 📦 PRODUTO**

**[D1](https://example.com/d1)**

Corpo.

---

**📡 RADAR**

**[Radar um](https://exemplo.com/radar-1)**
Descrição do radar um.

---
`;

function makeEdition(radarExtra: Record<string, unknown>[] = []): { root: string; dir: string; past: string } {
  const root = mkdtempSync(join(tmpdir(), "gate-14502-"));
  const dir = join(root, "261130");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  const highlights = [1, 2, 3].map((n) => ({
    rank: n,
    url: `https://example.com/d${n}`,
    article: { url: `https://example.com/d${n}`, title: `D${n}` },
    title_options: [`Título D${n}`],
  }));
  const approved = {
    highlights,
    runners_up: [],
    lancamento: [],
    radar: [{ url: "https://exemplo.com/radar-1", title: "Radar um" }, ...radarExtra],
    use_melhor: [],
    video: [],
  };
  writeFileSync(join(dir, "_internal", "01-approved.json"), JSON.stringify(approved, null, 2));
  writeFileSync(join(dir, "02-reviewed.md"), MD);
  const past = join(root, "past-editions.md");
  writeFileSync(past, PAST_MD);
  return { root, dir, past };
}

function run(script: string, args: string[]): { stdout: string; stderr: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, ["--import", "tsx", resolve(ROOT, "scripts", script), ...args], {
      encoding: "utf8",
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, stderr: "", status: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number };
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? String(e), status: err.status ?? 1 };
  }
}

describe("findPastEditionRepeats (#14502)", () => {
  it("acusa URL da janela pela chave do dedup (www., http, barra final)", () => {
    const variant = GPT6.replace("https://", "http://www.") + "/";
    const r = findPastEditionRepeats([variant, FRESH], PAST_MD, "261130");
    assert.deepEqual(r, [{ url: variant, originDate: "2026-11-26" }]);
  });

  it("ignora edição fora da janela de 30 dias e a própria edição", () => {
    assert.deepEqual(findPastEditionRepeats(["https://exemplo.com/antiga"], PAST_MD, "261130"), []);
    assert.deepEqual(findPastEditionRepeats([GPT6], PAST_MD, "261126"), []);
  });

  it("sem histórico não recusa nada", () => {
    assert.deepEqual(findPastEditionRepeats([GPT6], "", "261130"), []);
  });

  it("edição sai do basename da pasta", () => {
    assert.equal(editionFromEditionDir("/x/data/editions/2611/261130/"), "261130");
    assert.equal(editionFromEditionDir("/tmp/abc"), undefined);
  });
});

describe("add-pool-item: URL repetida (#14502)", () => {
  it("recusa sem --force e não grava nada", () => {
    const { root, dir, past } = makeEdition();
    try {
      const before = readFileSync(join(dir, "02-reviewed.md"), "utf8");
      assert.throws(
        () => addPoolItem(dir, { url: GPT6, title: "GPT-6", summary: "Proteínas." }, "radar", { pastEditionsPath: past }),
        /já publicada na edição de 2026-11-26.*--force/,
      );
      assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("com --force inclui e avisa; URL nova passa sem aviso", () => {
    const { root, dir, past } = makeEdition();
    try {
      const r = addPoolItem(dir, { url: GPT6, title: "GPT-6", summary: "Proteínas." }, "radar", {
        pastEditionsPath: past,
        force: true,
      });
      assert.ok(r.warnings.some((w) => /2026-11-26.*--force/.test(w)));
      assert.match(readFileSync(join(dir, "02-reviewed.md"), "utf8"), /gpt-6-models/);
      const ok = addPoolItem(dir, { url: FRESH, title: "Nova", summary: "Descrição." }, "radar", { pastEditionsPath: past });
      assert.ok(!ok.warnings.some((w) => /já publicada/.test(w)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CLI: exit 2 sem --force", () => {
    const { root, dir, past } = makeEdition();
    try {
      const out = run("add-pool-item.ts", [
        "--edition-dir", dir, "--url", GPT6, "--to", "radar", "--title", "GPT-6", "--summary", "Proteínas.",
        "--past-editions", past, "--dry-run",
      ]);
      assert.equal(out.status, 2);
      assert.match(out.stderr, /já publicada na edição de 2026-11-26/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("swap-destaque --promote: URL repetida (#14502)", () => {
  const promoteArgs = (dir: string, past: string) => [
    "--edition", "261130", "--edition-dir", dir, "--promote", "radar:1", "--demote", "d3",
    "--past-editions", past, "--dry-run",
  ];

  it("recusa sem --force; com --force segue com aviso", () => {
    const { root, dir, past } = makeEdition([{ url: GPT6, title: "GPT-6" }]);
    try {
      const refused = run("swap-destaque.ts", promoteArgs(dir, past));
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /já publicada na edição de 2026-11-26/);
      const forced = run("swap-destaque.ts", [...promoteArgs(dir, past), "--force"]);
      assert.equal(forced.status, 0, forced.stderr);
      assert.ok(JSON.parse(forced.stdout).warnings.some((w: string) => /--force/.test(w)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("item com o marcador do upgrade do #12193 passa sem --force", () => {
    const { root, dir, past } = makeEdition([{ url: GPT6, title: "GPT-6", dedup_destaque_only: "saiu no RADAR de 26/11" }]);
    try {
      const out = run("swap-destaque.ts", promoteArgs(dir, past));
      assert.equal(out.status, 0, out.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("swap-destaque --promote runners_up: já publicado (#16602)", () => {
  it("avisa sem bloquear quando o marcador só está no 01-categorized.json", () => {
    const { root, dir, past } = makeEdition();
    try {
      const approvedPath = join(dir, "_internal", "01-approved.json");
      const approved = JSON.parse(readFileSync(approvedPath, "utf8"));
      approved.runners_up = [{ url: FRESH, article: { url: FRESH, title: "Nova" } }];
      writeFileSync(approvedPath, JSON.stringify(approved));
      writeFileSync(
        join(dir, "_internal", "01-categorized.json"),
        JSON.stringify({ radar: [{ url: FRESH, dedup_destaque_only: "saiu no RADAR de 01/09" }] }),
      );
      const out = run("swap-destaque.ts", [
        "--edition", "261130", "--edition-dir", dir, "--promote", "runners_up:0", "--demote", "d3",
        "--past-editions", past, "--dry-run",
      ]);
      assert.equal(out.status, 0, out.stderr);
      assert.ok(JSON.parse(out.stdout).warnings.some((w: string) => /já foi publicado/.test(w)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("swap-destaques --d{N}-url: URL repetida (#14502)", () => {
  it("recusa sem --force; com --force segue com aviso", () => {
    const { root, dir, past } = makeEdition();
    try {
      const base = ["--edition", "261130", "--edition-dir", dir, "--d2-url", GPT6, "--d2-title", "GPT-6", "--past-editions", past, "--dry-run"];
      const refused = run("swap-destaques.ts", base);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /já publicada na edição de 2026-11-26/);
      const forced = run("swap-destaques.ts", [...base, "--force"]);
      assert.equal(forced.status, 0, forced.stderr);
      assert.ok(JSON.parse(forced.stdout).warnings.some((w: string) => /--force/.test(w)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
