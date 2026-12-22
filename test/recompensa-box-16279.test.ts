/**
 * #16279 — toda recompensa de apoio gera um box. Aqui: os boxes do Manual de
 * Bolso e da Hora Prática, o aviso de recompensa sem box e o box vencido fora
 * da edição. Tudo em diretório temporário (`data/snippets/` é gitignored).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildRecompensaBox,
  checkRecompensaBoxes,
  planRecompensaPins,
  runUpdateRecompensaBox,
  type RunRecompensaBoxOptions,
} from "../scripts/update-recompensa-box.ts";
import { replaceScheduledPins } from "../scripts/lib/box-scheduled-pins-write.ts";
import { parseBoxHeaderField } from "../scripts/lib/shared/snippet-header.ts";
import { parseSnippetContent } from "../scripts/box-click-report.ts";
import { isSnippetEligibleForDiaria, parseScheduledPins, resolveBoxesForEdition } from "../scripts/select-boxes-by-clicks.ts";
import { insertProdutoBox, parseProdutoBoxSnippet, produtoBoxLinkProblems } from "../scripts/lib/mensal/monthly-produto-box.ts";
import { checkProdutoBox } from "../scripts/lint-monthly-draft.ts";
import { scanSnippet } from "../scripts/lib/no-arrow-glyph-scan.ts";

const MANUAL = "manual-de-bolso-apoiadores.md";
const HORA = "hora-pratica-apoiadores.md";
const CONFIG = `{
  "outra_chave": ["a", "b"],
  "boxes_divulgacao_auto": {
    "enabled": true,
    "pinned_slots": [2],
    "scheduled_pins": [
      { "slot": 1, "file": "quiz.md", "from": "2027-01-20", "until": "2027-01-20" }
    ]
  }
}
`;

function withDirs(fn: (dirs: { snippetsDir: string; configPath: string; root: string }) => void): void {
  const root = mkdtempSync(join(tmpdir(), "recompensa-box-"));
  try {
    const snippetsDir = join(root, "snippets");
    mkdirSync(snippetsDir);
    const configPath = join(root, "platform.config.json");
    writeFileSync(configPath, CONFIG);
    fn({ snippetsDir, configPath, root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function opts(dirs: { snippetsDir: string; configPath: string }, extra: Partial<RunRecompensaBoxOptions> = {}): RunRecompensaBoxOptions {
  return {
    aamm: "2701",
    tema: "prompts para reuniões",
    manual: { leva: "Um guia com prompts prontos para copiar", destino: "ambos" },
    hora: { data: "2027-01-28", hora: "19h", leva: "Você sai com um fluxo montado", destino: "diaria" },
    pin: true,
    force: false,
    dryRun: false,
    now: new Date("2027-01-04T15:00:00Z"),
    ...dirs,
    ...extra,
  };
}

describe("boxes das recompensas (#16279)", () => {
  it("grava os boxes com expires, destino, ciclo, UTM por canal e sem seta", () => {
    withDirs((d) => {
      const r = runUpdateRecompensaBox(opts(d));
      assert.deepEqual(r.files.map((f) => f.file), [MANUAL, "manual-de-bolso-clarice.md", HORA]);
      assert.deepEqual(r.warnings.filter((w) => w.includes("sem box")), []);
      for (const { file } of r.files) {
        const content = readFileSync(join(d.snippetsDir, file), "utf8");
        const clarice = file.endsWith("-clarice.md");
        assert.equal(parseBoxHeaderField(content, "audiencia"), clarice ? "clarice" : "diaria");
        assert.equal(parseBoxHeaderField(content, "expires"), file === HORA ? "2027-01-28" : "2027-01-31");
        assert.equal(parseBoxHeaderField(content, "ciclo"), "2701");
        assert.match(content, new RegExp(`\\(https://apoia\\.se/diaria\\?utm_source=${clarice ? "clarice" : "newsletter"}&`));
        assert.doesNotMatch(content, /retrospectiva\.diar\.ia\.br|manual-de-bolso\/2701/);
        assert.deepEqual(scanSnippet(file, content), []);
        assert.equal(isSnippetEligibleForDiaria(parseSnippetContent(file, content)), !clarice);
      }
    });
  });

  it("box da Clarice News passa no parser do box de produto e no lint mensal", () => {
    const raw = buildRecompensaBox({
      recompensa: "manual", canal: "clarice", aamm: "2701", tema: "prompts", leva: "Um guia",
    });
    const parsed = parseProdutoBoxSnippet(raw);
    assert.deepEqual(produtoBoxLinkProblems(parsed.body), []);
    assert.equal(parsed.expires, "2027-01-31");
    const draft = "**DESTAQUE 1**\n\nx\n\n---\n\n**DESTAQUE 2**\n\ny\n\n---\n\n**DESTAQUE 3**\n\nz\n";
    const res = insertProdutoBox(draft, parsed.body);
    assert.ok(res.changed);
    assert.deepEqual(checkProdutoBox(res.draft), { ok: true, problems: [] });
  });

  it("recusa link, seta e evento sem data", () => {
    const base = { recompensa: "manual", canal: "diaria", aamm: "2701", tema: "t", leva: "l" } as const;
    assert.throws(() => buildRecompensaBox({ ...base, leva: "veja https://x.y/guia" }), /sem link/);
    assert.throws(() => buildRecompensaBox({ ...base, tema: "de A → B" }), /seta/);
    assert.throws(() => buildRecompensaBox({ ...base, recompensa: "hora", hora: "19h" }), /--hora-data/);
  });

  it("dry-run não grava nada", () => {
    withDirs((d) => {
      const r = runUpdateRecompensaBox(opts(d, { dryRun: true }));
      assert.ok(r.pins.length > 0);
      assert.equal(existsSync(join(d.snippetsDir, MANUAL)), false);
      assert.equal(readFileSync(d.configPath, "utf8"), CONFIG);
    });
  });

  it("texto do mês editado à mão só é sobrescrito com --force", () => {
    withDirs((d) => {
      runUpdateRecompensaBox(opts(d));
      const path = join(d.snippetsDir, MANUAL);
      writeFileSync(path, readFileSync(path, "utf8").replace("um guia", "Um guia").replace("copiar.", "colar."));
      assert.throws(() => runUpdateRecompensaBox(opts(d)), /--force/);
      runUpdateRecompensaBox(opts(d, { force: true }));
      assert.match(readFileSync(path, "utf8"), /copiar\./);
    });
  });
});

describe("pins do slot 1 (#16279)", () => {
  it("só depois do dia 15, nunca em dias úteis seguidos, sem pisar em outro pin", () => {
    withDirs((d) => {
      const r = runUpdateRecompensaBox(opts(d));
      assert.deepEqual(
        r.pins.map((p) => [p.from, p.file]),
        [
          ["2027-01-18", HORA],
          ["2027-01-21", MANUAL], // 20/01 é do quiz
          ["2027-01-25", HORA],
          ["2027-01-27", MANUAL],
          ["2027-01-29", MANUAL], // depois do evento, só o Manual
        ],
      );
    });
  });

  it("re-rodar é idempotente e preserva o resto do config", () => {
    withDirs((d) => {
      runUpdateRecompensaBox(opts(d));
      const first = readFileSync(d.configPath, "utf8");
      runUpdateRecompensaBox(opts(d));
      assert.equal(readFileSync(d.configPath, "utf8"), first);
      assert.match(first, /"outra_chave": \["a", "b"\]/);
      assert.match(first, /\{ "slot": 1, "file": "quiz\.md", "from": "2027-01-20", "until": "2027-01-20" \}/);
      const pins = parseScheduledPins(JSON.parse(first).boxes_divulgacao_auto.scheduled_pins);
      assert.equal(pins.filter((p) => p.file === "quiz.md").length, 1);
    });
  });

  it("depois do evento segue só o Manual até o fim do mês", () => {
    const pins = planRecompensaPins({
      aamm: "2701", from: "2027-01-25", manual: true, horaData: "2027-01-25", occupied: new Set(),
    });
    assert.deepEqual(pins.map((p) => p.file), [HORA, MANUAL, MANUAL]);
  });

  it("Hora Prática antes do dia 16 fica sem pin e avisa", () => {
    withDirs((d) => {
      const r = runUpdateRecompensaBox(
        opts(d, { hora: { data: "2027-01-08", hora: "19h", leva: "x", destino: "diaria" } }),
      );
      assert.ok(!r.pins.some((p) => p.file === HORA));
      assert.ok(r.warnings.some((w) => /Hora Prática ficou sem dia/.test(w)));
    });
  });

  it("config sem scheduled_pins lança em vez de reserializar", () => {
    assert.throws(() => replaceScheduledPins('{"a":1}', new Set(), []), /scheduled_pins/);
  });
});

describe("recompensa sem box e box vencido (#16279)", () => {
  it("skill que termina sem box emite o aviso (função e CLI)", () => {
    withDirs((d) => {
      assert.equal(checkRecompensaBoxes(d.snippetsDir, "2701").length, 2);
      const r = runUpdateRecompensaBox(opts(d, { hora: undefined }));
      assert.ok(r.warnings.some((w) => /Hora Prática de 2701 terminou sem box/.test(w)));
      const cli = spawnSync(
        process.execPath,
        ["--import", "tsx", resolve("scripts/update-recompensa-box.ts"), "--check", "--aamm", "2701", "--snippets-dir", d.snippetsDir],
        { encoding: "utf8" },
      );
      assert.equal(cli.status, 1);
      assert.match(cli.stderr, /AVISO: a recompensa Hora Prática de 2701/);
      // Box do mês anterior não conta.
      assert.equal(checkRecompensaBoxes(d.snippetsDir, "2702").length, 2);
    });
  });

  it("box vencido não entra na edição, nem pinado por janela", () => {
    withDirs((d) => {
      runUpdateRecompensaBox(opts(d));
      const run = (aammdd: string) =>
        resolveBoxesForEdition({
          aammdd,
          boxesCfg: { slot1: HORA, slot2: null },
          autoCfg: {
            enabled: true,
            pinnedSlots: new Set([1]),
            recentWindow: 3,
            priorWindow: 3,
            lastN: 5,
            scheduledPins: [{ slot: 1, file: HORA, from: "2027-01-18", until: "2027-02-28", excludeFiles: [] }],
          },
          snippetsDir: d.snippetsDir,
          editionsDir: join(d.root, "editions"),
          postsDir: join(d.root, "posts"),
          kitBroadcastsDir: join(d.root, "kit"),
          destaqueCount: 2,
        }).effective.slot1;
      assert.equal(run("270128"), HORA);
      assert.equal(run("270129"), null);
    });
  });
});
