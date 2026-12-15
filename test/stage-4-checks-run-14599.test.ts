/**
 * test/stage-4-checks-run-14599.test.ts (#14599)
 *
 * Cobre o runner único das checagens da Etapa 4 (`scripts/stage-4-checks-run.ts`)
 * e o helper que roda o `main` de um CLI no mesmo processo
 * (`scripts/lib/cli-in-process.ts`):
 *
 *   - o helper captura o que o `main` escreve, devolve o exit do primeiro
 *     `process.exit` (inclusive engolido por try/catch) e restaura tudo;
 *   - o runner roda os 9 passos do §4c.2/§4c.2b na ordem e com os argumentos
 *     do playbook, e mapeia exit → status/código como os comandos avulsos;
 *   - EQUIVALÊNCIA: numa edição de fixture, cada passo in-process sai com o
 *     mesmo exit, stdout e stderr do processo filho (`--spawn`);
 *   - o playbook cita o runner e mantém os comandos avulsos como fallback.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CliExitSignal, runCliInProcess } from "../scripts/lib/cli-in-process.ts";
import {
  STEP_IDS,
  buildSteps,
  inProcessExec,
  runStage4Checks,
  spawnExec,
  type ExecFn,
  type StepResult,
} from "../scripts/stage-4-checks-run.ts";

const ROOT = resolve(import.meta.dirname, "..");

describe("runCliInProcess (#14599)", () => {
  it("captura console e process.stdout.write, exit 0 quando main só retorna", () => {
    const r = runCliInProcess(() => {
      console.log("a %s", "b");
      process.stdout.write("c\n");
      console.error("erro");
    });
    assert.deepEqual(r, { code: 0, stdout: "a b\nc\n", stderr: "erro\n" });
  });

  it("process.exit(N) vira o exit, e o que vem depois não roda", () => {
    let after = false;
    const r = runCliInProcess(() => {
      console.log("{}");
      process.exit(3);
      after = true;
    });
    assert.equal(r.code, 3);
    assert.equal(r.stdout, "{}\n");
    assert.equal(after, false);
  });

  it("o primeiro exit vale mesmo engolido por try/catch, e a saída posterior não é capturada", () => {
    const r = runCliInProcess(() => {
      try {
        console.log("ok");
        process.exit(0);
      } catch (e) {
        assert.ok(e instanceof CliExitSignal);
        console.error("RECUSADO depois do exit");
        process.exit(1);
      }
    });
    assert.deepEqual(r, { code: 0, stdout: "ok\n", stderr: "" });
  });

  it("exceção não tratada vira exit 1 com o erro no stderr", () => {
    const r = runCliInProcess(() => {
      throw new Error("boom");
    });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /boom/);
  });

  it("process.exitCode deixado pelo main vira o exit e é restaurado depois", () => {
    const before = process.exitCode;
    const r = runCliInProcess(() => {
      process.exitCode = 4;
    });
    assert.equal(r.code, 4);
    assert.equal(process.exitCode, before);
  });

  it("main assíncrono é recusado (exit 1), sem esperar o event loop", () => {
    const r = runCliInProcess(() => Promise.resolve());
    assert.equal(r.code, 1);
    assert.match(r.stderr, /assíncrono/);
  });

  it("restaura process.exit e os writes mesmo depois de erro", () => {
    const exit = process.exit;
    const out = process.stdout.write;
    const err = process.stderr.write;
    runCliInProcess(() => {
      throw new Error("x");
    });
    runCliInProcess(() => process.exit(2));
    assert.equal(process.exit, exit);
    assert.equal(process.stdout.write, out);
    assert.equal(process.stderr.write, err);
  });
});

function fakeExec(map: Record<string, Partial<StepResult>>, calls: Array<{ script: string; args: string[] }>): ExecFn {
  return (script, args) => {
    calls.push({ script, args });
    const key = args.includes("--check") && script.endsWith("lint-newsletter-md.ts")
      ? args[args.indexOf("--check") + 1]
      : args.includes("--provenance")
        ? "humanizer-provenance"
        : args.includes("--check") && script.endsWith("check-humanizer-social.ts")
          ? "humanizer-check"
          : script;
    const r = map[key] ?? {};
    return { code: r.code ?? 0, stdout: r.stdout ?? "{}", stderr: r.stderr ?? "" };
  };
}

describe("runStage4Checks — passos e mapeamento de exit (#14599)", () => {
  const dir = resolve(tmpdir(), "edicao-fake");

  it("roda os 9 passos na ordem do playbook, com os mesmos argumentos", () => {
    const calls: Array<{ script: string; args: string[] }> = [];
    const r = runStage4Checks(dir, { exec: fakeExec({}, calls) });
    assert.equal(r.code, 0);
    assert.deepEqual(r.steps.map((s) => s.id), [...STEP_IDS]);
    const md = resolve(dir, "02-reviewed.md");
    assert.deepEqual(calls, [
      { script: "scripts/validate-lancamentos.ts", args: [md] },
      { script: "scripts/validate-domain-diversity.ts", args: [md] },
      { script: "scripts/validate-amazon-affiliate-tags.ts", args: [md, "--audience", "diaria"] },
      { script: "scripts/lint-newsletter-md.ts", args: ["--stage", "4", "--json", "--edition-dir", dir] },
      { script: "scripts/lint-newsletter-md.ts", args: ["--check", "erro-intencional-placeholder", "--md", md] },
      { script: "scripts/lint-newsletter-md.ts", args: ["--check", "intentional-error-flagged", "--md", md] },
      { script: "scripts/lint-social-md.ts", args: ["--stage", "4", "--json", "--edition-dir", dir] },
      { script: "scripts/check-humanizer-social.ts", args: ["--check", "--edition-dir", `${dir}/`] },
      { script: "scripts/check-humanizer-social.ts", args: ["--provenance", "--edition-dir", `${dir}/`] },
    ]);
  });

  it("--headless passa `--headless true` só ao intentional-error-flagged", () => {
    const steps = buildSteps(dir, { headless: true });
    const flagged = steps.find((s) => s.id === "intentional-error-flagged")!;
    assert.deepEqual(flagged.args.slice(-2), ["--headless", "true"]);
    assert.equal(steps.filter((s) => s.args.includes("--headless")).length, 1);
  });

  it("exit 1 de validador gate-blocking → código 3 com fixes[] pelo id, e os demais passos seguem rodando", () => {
    const calls: Array<{ script: string; args: string[] }> = [];
    const r = runStage4Checks(dir, {
      exec: fakeExec({ "scripts/validate-domain-diversity.ts": { code: 1, stderr: "❌ 1 domínio(s)" } }, calls),
    });
    assert.equal(r.code, 3);
    assert.deepEqual(r.fixes.map((f) => f.id), ["domain-diversity"]);
    assert.equal(r.steps.find((s) => s.id === "domain-diversity")!.status, "blocking");
    assert.equal(calls.length, 9);
  });

  it("humanizer --check: exit 1 e exit 2 bloqueiam; exit 2 traz o JSON de changed_sections", () => {
    for (const code of [1, 2]) {
      const r = runStage4Checks(dir, {
        exec: fakeExec({ "humanizer-check": { code, stdout: JSON.stringify({ ok: false, changed_sections: ["d1"] }) } }, []),
      });
      assert.equal(r.code, 3);
      const step = r.steps.find((s) => s.id === "humanizer-check")!;
      assert.equal(step.status, "blocking");
      assert.deepEqual((step.json as { changed_sections: string[] }).changed_sections, ["d1"]);
    }
  });

  it("exit fora do contrato (2 = uso/arquivo ausente) → código 1, mesmo com outro passo bloqueando", () => {
    const r = runStage4Checks(dir, {
      exec: fakeExec({
        "scripts/validate-lancamentos.ts": { code: 2, stderr: "Arquivo não existe" },
        "scripts/validate-domain-diversity.ts": { code: 1 },
      }, []),
    });
    assert.equal(r.code, 1);
    assert.equal(r.steps[0].status, "error");
  });

  it("agregador com warn-only falhando e passed=true → status warn e nota no gate, código 0", () => {
    const json = { stage: 4, passed: true, checks: [{ id: "title-trailing-period", severity: "warn-only", ok: false }, { id: "banned-lexicon", severity: "gate-blocking", ok: true }] };
    const r = runStage4Checks(dir, { exec: fakeExec({ "scripts/lint-newsletter-md.ts": { stdout: JSON.stringify(json) } }, []) });
    assert.equal(r.code, 0);
    assert.equal(r.steps.find((s) => s.id === "newsletter-lint")!.status, "warn");
    assert.ok(r.gateNotes.includes("⚠️ newsletter-lint: title-trailing-period (warn-only)"));
  });

  it("proveniência vai inteira para gateNotes; falha dela é só nota, nunca bloqueia", () => {
    const ok = runStage4Checks(dir, { exec: fakeExec({ "humanizer-provenance": { stderr: "  d1: humanizador sim · Clarice NÃO\n" } }, []) });
    assert.deepEqual(ok.gateNotes, ["  d1: humanizador sim · Clarice NÃO"]);
    const fail = runStage4Checks(dir, { exec: fakeExec({ "humanizer-provenance": { code: 1, stderr: "03-social.md não existe" } }, []) });
    assert.equal(fail.code, 0);
    assert.equal(fail.steps.find((s) => s.id === "humanizer-provenance")!.status, "info");
    assert.match(fail.gateNotes[0], /Proveniência do social indisponível/);
  });

  it("--only roda só os passos pedidos", () => {
    const calls: Array<{ script: string; args: string[] }> = [];
    const r = runStage4Checks(dir, { only: ["social-lint", "humanizer-check"], exec: fakeExec({}, calls) });
    assert.deepEqual(r.steps.map((s) => s.id), ["social-lint", "humanizer-check"]);
    assert.equal(calls.length, 2);
  });
});

function buildMd(): string {
  return [
    "Para esta edição, eu (o editor) enviei 5 submissões e a Diar.ia encontrou outros 7 artigos. Selecionamos os 2 mais relevantes para as pessoas que assinam a newsletter.",
    "",
    "---",
    "",
    "**DESTAQUE 1 | PRODUTO**",
    "",
    "**[Título de teste](https://example.com/d1)**",
    "",
    "Corpo curto de teste com um link https://www.amazon.com.br/dp/B000000000 sem tag.",
    "",
    "Por que isso importa:",
    "",
    "Impacto direto pequeno, deliberadamente curto.",
    "",
    "---",
    "",
    "**LANÇAMENTOS**",
    "",
    "**[Ferramenta não-oficial](https://blog.example.com/cobertura-de-imprensa)**",
    "Cobertura de imprensa de terceiro.",
    "",
    "**[Outro](https://example.com/a)**",
    "Item.",
    "",
    "**[Mais um](https://example.com/b)**",
    "Item.",
    "",
    "---",
    "",
  ].join("\n");
}

describe("equivalência in-process × processo filho numa edição de fixture (#14599)", () => {
  it("cada passo sai com o mesmo exit, stdout e stderr nos dois caminhos", { timeout: 240_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "stage4-checks-run-"));
    try {
      mkdirSync(join(dir, "_internal"), { recursive: true });
      writeFileSync(join(dir, "02-reviewed.md"), buildMd(), "utf8");
      writeFileSync(join(dir, "_internal", "01-approved.json"), JSON.stringify({ highlights: [], lancamento: [], radar: [], use_melhor: [], video: [] }), "utf8");
      writeFileSync(join(dir, "03-social.md"), "# LinkedIn\n\n## d1\n\nPost de teste.\n", "utf8");

      const inProc = inProcessExec(ROOT);
      const child = spawnExec(ROOT);
      const codes: Record<string, number> = {};
      for (const step of buildSteps(dir)) {
        const a = inProc(step.script, step.args);
        const b = child(step.script, step.args);
        codes[step.id] = a.code;
        assert.equal(a.code, b.code, `${step.id}: exit`);
        assert.equal(a.stdout, b.stdout, `${step.id}: stdout`);
        assert.equal(a.stderr, b.stderr, `${step.id}: stderr`);
      }
      // O fixture exercita os dois lados: passos que passam e que bloqueiam.
      assert.equal(codes["amazon-affiliate-tags"], 1);
      assert.equal(codes["humanizer-check"], 1);
      assert.ok(Object.values(codes).includes(0));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("playbook do Stage 4 cita o runner (#14599)", () => {
  const playbook = readFileSync(resolve(ROOT, ".claude/agents/orchestrator-stage-4.md"), "utf8");

  it("§4c.2 chama stage-4-checks-run.ts com os codes documentados", () => {
    assert.match(playbook, /npx tsx scripts\/stage-4-checks-run\.ts --edition-dir \{EDITION_DIR\}/);
    assert.match(playbook, /stage-4-checks-run[\s\S]{0,2000}`3`/);
  });

  it("os comandos avulsos seguem descritos como fallback", () => {
    for (const cmd of [
      "npx tsx scripts/validate-lancamentos.ts {EDITION_DIR}/02-reviewed.md",
      "npx tsx scripts/validate-domain-diversity.ts {EDITION_DIR}/02-reviewed.md",
      "npx tsx scripts/lint-newsletter-md.ts --stage 4 --json --edition-dir {EDITION_DIR}",
      "npx tsx scripts/lint-social-md.ts --stage 4 --json --edition-dir {EDITION_DIR}",
      "npx tsx scripts/check-humanizer-social.ts --check --edition-dir {EDITION_DIR}/",
    ]) {
      assert.ok(playbook.includes(cmd), `fallback sem: ${cmd}`);
    }
  });
});
