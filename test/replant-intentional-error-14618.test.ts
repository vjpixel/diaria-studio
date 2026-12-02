/**
 * #14618: na 261202 o editor cortou o item com o erro intencional e TODAS as
 * marcas do catálogo #5742 citadas no texto estavam vetadas pelo histórico de
 * 30 dias. `replant-intentional-error.ts` devolvia `no_candidate` e o
 * replantio ("Telegran") foi feito à mão nos 3 lugares.
 *   1. Telegram (e outras plataformas) entram no 2º nível do catálogo, então
 *      o fluxo automático acha o candidato sozinho;
 *   2. `--entity X --manual [--wrong Y]` planta marca fora do catálogo pelo
 *      mesmo lote verificado (MD + dica "Nessa edição…" + JSON + JSONL),
 *      sem furar o filtro de repetição de 30 dias.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { main, buildManualCandidates } from "../scripts/replant-intentional-error.ts";
import { catalogEntryFor } from "../scripts/lib/propose-intentional-error-candidate.ts";

// RADAR cita só marcas vetadas pelo histórico (OpenAI, Claude) + Telegram e Signal.
const MD = `**DESTAQUE 1 | 🤖 MODELOS**

**[OpenAI lança modelo](https://openai.com/index/novo-modelo)**

A OpenAI lançou um modelo novo.

---

**📡 RADAR**

**[Bots no Telegram usam IA](https://exame.com/tecnologia/bots-telegram-ia)**
OpenAI e Claude aparecem em bots do Telegram e do Signal.

---

**ERRO INTENCIONAL**

Nessa edição, uma marca saiu grafada errada na seção LANÇAMENTOS.
`;

const OLD_RECORD = {
  description: "velho",
  location: 'LANÇAMENTOS (menção a "Perplexity")',
  category: "ortografico",
  correct_value: "Perplexity",
  wrong_value: "Perplexit",
  reveal: "Na última edição, escrevi Perplexit onde o correto é Perplexity.",
};

const line = (edition: string, correct: string, wrong: string) =>
  JSON.stringify({ edition, error_type: "ortografico", is_feature: true, source: "manual", correct_value: correct, wrong_value: wrong });

// Histórico recente veta OpenAI e Claude (entidade nos últimos 30 dias).
const HISTORY = [line("261125", "OpenAI", "OppenAI"), line("261128", "Claude", "Craude")].join("\n") + "\n";

function setup(jsonl = HISTORY, md = MD) {
  const root = mkdtempSync(join(tmpdir(), "replant-14618-"));
  const dir = join(root, "editions", "261202");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), md, "utf8");
  writeFileSync(join(dir, "_internal", "intentional-error.json"), JSON.stringify(OLD_RECORD), "utf8");
  const jsonlPath = join(root, "intentional-errors.jsonl");
  writeFileSync(jsonlPath, jsonl, "utf8");
  return { root, dir, jsonlPath };
}

function captured<T>(fn: () => T): { result: T; stdout: string; stderr: string } {
  const [l, e] = [console.log, console.error];
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  try {
    return { result: fn(), stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    console.log = l;
    console.error = e;
  }
}

describe("#14618 replant sem candidato no catálogo de IA", () => {
  it("Telegram está no catálogo (2º nível, marca de tecnologia)", () => {
    const e = catalogEntryFor("telegram");
    assert.ok(e);
    assert.equal(e!.correct, "Telegram");
    assert.equal(e!.kind, "tecnologia");
  });

  it("cenário 261202: marcas de IA vetadas → replanta automático em Telegram", () => {
    const { root, dir, jsonlPath } = setup();
    try {
      const { result, stdout } = captured(() => main(["--edition-dir", dir, "--jsonl", jsonlPath]));
      assert.equal(result, 0, stdout);
      const json = JSON.parse(readFileSync(join(dir, "_internal", "intentional-error.json"), "utf8"));
      assert.equal(json.correct_value, "Telegram");
      assert.equal(json.wrong_value, "Telegran");
      const md = readFileSync(join(dir, "02-reviewed.md"), "utf8");
      assert.match(md, /bots do Telegran/);
      assert.match(md, /Nessa edição, o nome de uma marca de tecnologia bem conhecida saiu grafado errado na seção RADAR\./);
      assert.ok(md.includes("https://exame.com/tecnologia/bots-telegram-ia"), "URL intacta");
      const entries = readFileSync(jsonlPath, "utf8").trim().split("\n").map((x) => JSON.parse(x));
      assert.equal(entries.length, 3);
      assert.equal(entries[2].edition, "261202");
      assert.equal(entries[2].wrong_value, "Telegran");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--manual planta marca FORA do catálogo nos 3 lugares (Signal)", () => {
    const { root, dir, jsonlPath } = setup();
    try {
      const { result, stdout } = captured(() =>
        main(["--edition-dir", dir, "--jsonl", jsonlPath, "--entity", "Signal", "--wrong", "Signall", "--manual"]),
      );
      assert.equal(result, 0, stdout);
      assert.equal(JSON.parse(stdout).manual, true);
      const md = readFileSync(join(dir, "02-reviewed.md"), "utf8");
      assert.match(md, /e do Signall\./);
      assert.match(md, /Nessa edição, o nome de uma marca de tecnologia bem conhecida saiu grafado errado na seção RADAR\./);
      const json = JSON.parse(readFileSync(join(dir, "_internal", "intentional-error.json"), "utf8"));
      assert.equal(json.correct_value, "Signal");
      assert.equal(json.wrong_value, "Signall");
      assert.equal(json.location, 'RADAR (menção a "Signal")');
      const entries = readFileSync(jsonlPath, "utf8").trim().split("\n").map((x) => JSON.parse(x));
      assert.equal(entries.filter((x) => x.edition === "261202").length, 1);
      assert.equal(entries.find((x) => x.edition === "261202").wrong_value, "Signall");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--manual --kind ia muda a narrativa", () => {
    const { root, dir, jsonlPath } = setup();
    try {
      const { result, stdout } = captured(() =>
        main(["--edition-dir", dir, "--jsonl", jsonlPath, "--entity", "Signal", "--wrong", "Signall", "--kind", "ia", "--manual", "--dry-run"]),
      );
      assert.equal(result, 0, stdout);
      const out = JSON.parse(stdout);
      assert.equal(out.dry_run, true);
      assert.match(out.candidate.description, /marca de IA/);
      assert.doesNotMatch(out.candidate.description, /marca de tecnologia/);
      assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), MD, "dry-run não grava");
      // Sem dry-run, a dica "Nessa edição…" plantada no MD usa a narrativa de IA.
      const real = captured(() =>
        main(["--edition-dir", dir, "--jsonl", jsonlPath, "--entity", "Signal", "--wrong", "Signall", "--kind", "ia", "--manual"]),
      );
      assert.equal(real.result, 0, real.stdout);
      assert.match(
        readFileSync(join(dir, "02-reviewed.md"), "utf8"),
        /Nessa edição, o nome de uma marca de IA bem conhecida saiu grafado errado na seção RADAR\./,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--manual não fura o histórico: marca vetada nos 30 dias → invalid, nada gravado", () => {
    const { root, dir, jsonlPath } = setup();
    try {
      const { result, stdout } = captured(() =>
        main(["--edition-dir", dir, "--jsonl", jsonlPath, "--entity", "OpenAI", "--wrong", "OpeenAI", "--manual"]),
      );
      assert.equal(result, 1);
      assert.equal(JSON.parse(stdout).action, "invalid");
      assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), MD);
      assert.equal(readFileSync(jsonlPath, "utf8"), HISTORY);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--manual com marca fora do catálogo sem --wrong → exit 2 (manual_invalid)", () => {
    const { root, dir, jsonlPath } = setup();
    try {
      const { result, stdout } = captured(() => main(["--edition-dir", dir, "--jsonl", jsonlPath, "--entity", "Signal", "--manual"]));
      assert.equal(result, 2);
      assert.equal(JSON.parse(stdout).action, "manual_invalid");
      assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), MD);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--manual com marca sem menção fora de URL → no_candidate", () => {
    const { root, dir, jsonlPath } = setup();
    try {
      const { result, stdout } = captured(() =>
        main(["--edition-dir", dir, "--jsonl", jsonlPath, "--entity", "WhatsApp", "--manual"]),
      );
      assert.equal(result, 1);
      const out = JSON.parse(stdout);
      assert.equal(out.action, "no_candidate");
      assert.equal(out.reason, "sem_mencao_plantavel");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--wrong sem --manual → uso inválido (exit 2)", () => {
    const { root, dir, jsonlPath } = setup();
    try {
      assert.equal(captured(() => main(["--edition-dir", dir, "--jsonl", jsonlPath, "--entity", "Signal", "--wrong", "Signall"])).result, 2);
      assert.equal(captured(() => main(["--edition-dir", dir, "--manual"])).result, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("no_candidate sem filtro aponta o caminho --manual", () => {
    // Sem Telegram/Signal no texto: só marcas vetadas → no_candidate com a dica.
    const md = MD.replace("[Bots no Telegram usam IA](https://exame.com/tecnologia/bots-telegram-ia)", "[Bots usam IA](https://exame.com/tecnologia/bots-ia)")
      .replace("bots do Telegram e do Signal", "bots");
    assert.ok(!md.includes("Telegram"));
    const { root, dir, jsonlPath } = setup(HISTORY, md);
    try {
      const { result, stdout, stderr } = captured(() => main(["--edition-dir", dir, "--jsonl", jsonlPath]));
      assert.equal(result, 1);
      const out = JSON.parse(stdout);
      assert.equal(out.action, "no_candidate");
      assert.match(out.manual_hint, /--manual/);
      assert.match(stderr, /--manual/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("buildManualCandidates: marca do catálogo sem --wrong pega a 1ª grafia não usada", () => {
    const built = buildManualCandidates({ entity: "telegram", section: "radar" }, [], "261202");
    assert.ok(!("error" in built));
    if ("error" in built) return;
    assert.equal(built.candidates.length, 1);
    assert.equal(built.candidates[0].correct_value, "Telegram");
    assert.equal(built.candidates[0].wrong_value, "Telegran");
    assert.equal(built.candidates[0].location, 'RADAR (menção a "Telegram")');
    const bad = buildManualCandidates({ entity: "Signal", wrong: "Signal" });
    assert.ok("error" in bad);
    const badSection = buildManualCandidates({ entity: "Signal", wrong: "Signall", section: "DESTAQUE 1" });
    assert.ok("error" in badSection);
  });
});
