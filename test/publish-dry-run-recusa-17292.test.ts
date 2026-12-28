/**
 * #17292: `publish-instagram.ts --dry-run` publicava de verdade, porque a flag
 * não existia e era ignorada. Todo `scripts/publish-*.ts` precisa estar numa
 * das listas abaixo: ensaio próprio, recusa da flag ou CLI estrita.
 *
 * Os spawns passam só `--dry-run` (mais a flag de escrita, quando houver), sem
 * edição/data alvo e sem credencial no ambiente: se a recusa regredir, o script
 * para no erro de uso, antes de qualquer API.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { refuseDryRun, refuseDryRunValue, resolveCliAction, type CliSpec } from "../scripts/lib/cli-args.ts";
import { CLI_SPEC } from "../scripts/publish-circle-stack.ts";
import { STACK_EMAIL_CLI_SPEC } from "../scripts/publish-circle-stack-email-kit.ts";
import { SCHEDULED_CLI_SPEC } from "../scripts/publish-circle-stack-scheduled.ts";

const ROOT = resolve(import.meta.dirname, "..");
const source = (name: string) => readFileSync(join(ROOT, "scripts", name), "utf8");

/**
 * Têm ensaio de verdade para `--dry-run`, com o exit da recusa da forma com
 * valor (#17300). `spaceValueOk`: parser próprio em que `--dry-run x` já é ensaio.
 */
const WITH_DRY_RUN: Record<string, { code: number; spaceValueOk?: boolean }> = {
  "publish-annual-kit.ts": { code: 1 },
  "publish-daily-brevo.ts": { code: 1 },
  "publish-linkedin-personal-avulso.ts": { code: 1 },
  "publish-monthly-apoiadores-kit.ts": { code: 1 },
  "publish-monthly.ts": { code: 1, spaceValueOk: true },
  "publish-newsletter-kit.ts": { code: 1 },
  "publish-retrospectiva-social.ts": { code: 2 },
  "publish-threads.ts": { code: 1 },
  "publish-youtube.ts": { code: 2 },
};

/** Sem ensaio: qualquer `--dry-run` sai com o código indicado. */
const REFUSES: Record<string, number> = {
  "publish-edition-site-page.ts": 1,
  "publish-facebook.ts": 1,
  "publish-instagram-avulso.ts": 1,
  "publish-instagram.ts": 1,
  "publish-linkedin.ts": 1,
  "publish-schedule-table.ts": 2,
  "publish-social-concurrent.ts": 2,
  "publish-weekly-social.ts": 1,
};

/** Ensaio é o default: recusa `--dry-run` junto da flag de escrita. */
const REFUSES_WITH_EFFECT: Record<string, { effects: string[]; code: number }> = {
  "publish-claude-semanal-kit.ts": { effects: ["send", "mark-sent"], code: 2 },
  "publish-kit-semanal-frio.ts": { effects: ["push"], code: 2 },
  "publish-linkedin-personal.ts": { effects: ["arm"], code: 4 },
  "publish-manual-de-bolso-kit.ts": { effects: ["push"], code: 2 },
  "publish-manual-de-bolso.ts": { effects: ["push"], code: 2 },
  "publish-shorts.ts": { effects: ["publish", "mark", "mark-replaced", "confirm-instagram", "confirm"], code: 2 },
  "publish-voto-tema-kit.ts": { effects: ["push"], code: 2 },
};

/** CLI estrita: `--dry-run` cai como flag desconhecida. */
const STRICT_CLI: Record<string, CliSpec> = {
  "publish-circle-stack.ts": CLI_SPEC,
  "publish-circle-stack-email-kit.ts": STACK_EMAIL_CLI_SPEC,
  "publish-circle-stack-scheduled.ts": SCHEDULED_CLI_SPEC,
};

function run(script: string, args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "dry-run-17292-"));
  try {
    return spawnSync(process.execPath, ["--import", "tsx", join("scripts", script), ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home },
      timeout: 60_000,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe("#17292 nenhum publish-*.ts ignora --dry-run", () => {
  it("todo publicador está em exatamente uma lista", () => {
    const listed = [...Object.keys(WITH_DRY_RUN), ...Object.keys(REFUSES), ...Object.keys(REFUSES_WITH_EFFECT), ...Object.keys(STRICT_CLI)];
    const files = readdirSync(join(ROOT, "scripts")).filter((f) => /^publish-.*\.ts$/.test(f));
    assert.deepEqual(
      [...listed].sort(),
      files.sort(),
      "publicador novo: trate --dry-run ou recuse com refuseDryRun() e registre-o neste teste",
    );
  });

  it("quem declara ensaio lê a flag no código", () => {
    for (const script of Object.keys(WITH_DRY_RUN)) {
      assert.match(source(script), /(hasFlag\(argv, |flags\.has\(|=== )"(--)?dry-run"/, script);
    }
  });

  it("CLI estrita recusa --dry-run", () => {
    for (const [script, spec] of Object.entries(STRICT_CLI)) {
      assert.equal(resolveCliAction(["--dry-run"], spec).kind, "error", script);
      assert.match(source(script), /applyCliAction\(/, script);
    }
  });

  for (const [script, code] of Object.entries(REFUSES)) {
    it(`${script} --dry-run sai ${code} sem rodar`, () => {
      const r = run(script, ["--dry-run"]);
      assert.equal(r.status, code, r.stderr);
      assert.match(r.stderr, /--dry-run recusado.*#17292/);
    });
  }

  for (const [script, { effects, code }] of Object.entries(REFUSES_WITH_EFFECT)) {
    it(`${script} --dry-run --${effects[0]} sai ${code} sem rodar`, () => {
      for (const effect of effects) assert.ok(source(script).includes(`"${effect}"`), `${script}: ${effect}`);
      const r = run(script, [`--${effects[0]}`, "--dry-run"]);
      assert.equal(r.status, code, r.stderr);
      assert.match(r.stderr, /--dry-run recusado.*#17292/);
    });
  }
});

describe("#17300 publicador com ensaio não ignora --dry-run com valor", () => {
  for (const [script, { code, spaceValueOk }] of Object.entries(WITH_DRY_RUN)) {
    const forms = [["--dry-run=1"], ...(spaceValueOk ? [] : [["--dry-run", "1"]])];
    for (const form of forms) {
      it(`${script} ${form.join(" ")} sai ${code} sem rodar`, () => {
        const r = run(script, form);
        assert.equal(r.status, code, r.stderr);
        assert.match(r.stderr, /--dry-run recusado com valor.*#17300/);
      });
    }
  }

  it("--dry-run sozinha ou antes de outra flag segue ensaio", () => {
    const quiet = () => {};
    assert.equal(refuseDryRunValue(["--dry-run"], "x", {}, quiet), false);
    assert.equal(refuseDryRunValue(["--dry-run", "--send-test"], "x", {}, quiet), false);
    assert.equal(refuseDryRunValue(["dir", "--dry-run"], "x", {}, quiet), false);
    assert.equal(refuseDryRunValue(["--dry-run", "2605-06"], "x", { spaceValueOk: true }, quiet), false);
    assert.equal(refuseDryRunValue(["--dry-run=false"], "x", { spaceValueOk: true }, quiet), true);
  });
});

describe("#17292 refuseDryRun", () => {
  const quiet = () => {};

  it("sem ensaio, pega --dry-run e --dry-run=valor", () => {
    assert.equal(refuseDryRun(["--dry-run"], "x", undefined, quiet), true);
    assert.equal(refuseDryRun(["--dry-run=1"], "x", undefined, quiet), true);
    assert.equal(refuseDryRun(["--schedule"], "x", undefined, quiet), false);
  });

  it("com ensaio default, só recusa a combinação com flag de escrita", () => {
    assert.equal(refuseDryRun(["--dry-run"], "x", ["push"], quiet), false);
    assert.equal(refuseDryRun(["--push"], "x", ["push"], quiet), false);
    assert.equal(refuseDryRun(["--push", "--dry-run"], "x", ["push"], quiet), true);
  });
});
