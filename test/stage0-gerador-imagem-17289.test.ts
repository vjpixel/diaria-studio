/**
 * #17289 — a Etapa 1 isolada (`stage-0-run.ts`) repete o aviso de falta de
 * gerador de imagem que `run-edition-stages.ts` dá (#17260). Nenhum `codex`/
 * `agy`/script real: os executores são injetados.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runStage0, type AsyncExecFn, type ExecFn, type Stage0RunDeps, type StepResult } from "../scripts/stage-0-run.ts";
import { main as runEditionStagesMain } from "../scripts/run-edition-stages.ts";
import { checkImageGenerators } from "../scripts/lib/image-generator-availability.ts";
import type { CodexStatusResult } from "../scripts/lib/preflight-external-locks.ts";

const NO_AGY: CodexStatusResult = { status: null, error: { code: "ENOENT", message: "spawn agy ENOENT" } };
const NO_CODEX: CodexStatusResult = { status: null, error: { code: "ENOENT", message: "spawn codex ENOENT" } };

const ok = (stdout = "{}"): StepResult => ({ code: 0, stdout, stderr: "" });

/** `run-edition-stages.ts` de verdade, só com a sonda dos geradores injetada. */
function imageCheck(args: string[]): StepResult {
  const out: string[] = [];
  const code = runEditionStagesMain(args, {
    stdout: (l) => out.push(l),
    imagesStageDoneFn: () => false,
    imageCheckFn: () =>
      checkImageGenerators({
        runAgyUsage: () => NO_AGY,
        runCodexStatus: () => NO_CODEX,
        readCodexAuth: () => ({ kind: "fresh", detail: "válido" }),
        runCodexProbe: () => {
          throw new Error("sonda não esperada");
        },
      }),
  });
  return { code, stdout: out.join("\n"), stderr: "" };
}

function deps(): { deps: Stage0RunDeps; scripts: string[] } {
  const scripts: string[] = [];
  const answer = (script: string, args: string[]): StepResult => {
    const base = script.split("/").pop() ?? script;
    scripts.push(base);
    switch (base) {
      case "run-edition-stages.ts":
        return imageCheck(args);
      case "find-current-edition.ts":
        return ok("data/editions/2604/260423\n");
      case "refresh-dedup.ts":
        return ok(JSON.stringify({ new_posts: 0, most_recent_date: "2026-04-22" }));
      case "check-invariants.ts":
        return ok(JSON.stringify({ passed: true, violations: [] }));
      case "find-pending-issue-drafts.ts":
        return ok("[]");
      default:
        return ok();
    }
  };
  const exec: ExecFn = (script, args) => answer(script, args);
  const execAsync: AsyncExecFn = async (script, args) => answer(script, args);
  return {
    scripts,
    deps: {
      rootDir: "/fake-root",
      now: () => new Date("2026-04-23T08:00:00Z"),
      exec,
      execAsync,
      existsSync: () => false,
      mkdirSync: () => {},
      writeFile: () => {},
      readFile: (p) => {
        if (p.endsWith("platform.config.json")) {
          return JSON.stringify({ newsletter_auto_capture: { enabled: false, senders: [], since_hours: 48 } });
        }
        throw new Error(`readFile não mockado: ${p}`);
      },
    },
  };
}

describe("#17289: Etapa 1 isolada avisa da falta de gerador de imagem", () => {
  it("agy e Codex ausentes → aviso nas notes e o Stage 0 segue", async () => {
    const d = deps();
    const r = await runStage0(
      ["--edition", "260423", "--phase", "continue", "--mcp-chrome", "true", "--mcp-gmail", "true"],
      d.deps,
    );
    assert.equal(r.code, 0, r.notes.join("\n"));
    const notice = r.notes.find((n) => n.startsWith("AVISO (#17260)"));
    assert.ok(notice, r.notes.join("\n"));
    assert.match(notice, /sem gerador de imagem utilizável/);
    assert.match(notice, /Antigravity CLI/);
    assert.match(notice, /Codex CLI/);
    assert.match(notice, /\/diaria-3-imagens 260423/);
  });

  it("fase preflight não checa (o aviso sai uma vez, na continue)", async () => {
    const d = deps();
    await runStage0(["--edition", "260423"], d.deps);
    assert.ok(!d.scripts.includes("run-edition-stages.ts"));
  });
});
