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

/** Têm ensaio de verdade para `--dry-run`. */
const WITH_DRY_RUN = [
  "publish-annual-kit.ts",
  "publish-daily-brevo.ts",
  "publish-destaque-short.ts",
  "publish-linkedin-personal-avulso.ts",
  "publish-monthly-apoiadores-kit.ts",
  "publish-monthly.ts",
  "publish-newsletter-kit.ts",
  "publish-retrospectiva-social.ts",
  "publish-threads.ts",
  "publish-youtube.ts",
];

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
  "publish-apoio-semanal-kit.ts": { effects: ["send", "avisar-pendente", "pular", "reabrir"], code: 2 },
  "publish-claude-semanal-kit.ts": { effects: ["send", "mark-sent"], code: 2 },
  "publish-kit-semanal-frio.ts": { effects: ["push"], code: 2 },
  "publish-linkedin-personal.ts": { effects: ["arm"], code: 4 },
  "publish-manual-de-bolso-kit.ts": { effects: ["push"], code: 2 },
  "publish-manual-de-bolso.ts": { effects: ["push"], code: 2 },
  "publish-shorts.ts": { effects: ["publish", "mark", "mark-replaced", "mark-not-sent", "confirm-instagram", "confirm"], code: 2 },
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
    const listed = [...WITH_DRY_RUN, ...Object.keys(REFUSES), ...Object.keys(REFUSES_WITH_EFFECT), ...Object.keys(STRICT_CLI)];
    const files = readdirSync(join(ROOT, "scripts")).filter((f) => /^publish-.*\.ts$/.test(f));
    assert.deepEqual(
      [...listed].sort(),
      files.sort(),
      "publicador novo: trate --dry-run ou recuse com refuseDryRun() e registre-o neste teste",
    );
  });

  it("quem declara ensaio lê a flag no código", () => {
    for (const script of WITH_DRY_RUN) {
      assert.match(source(script), /(hasFlag\(argv, |flags\.has\(|=== )"(--)?dry-run"/, script);
    }
  });

  // #17300: com valor, `hasFlag("dry-run")` é false e o script publicaria.
  for (const script of WITH_DRY_RUN) {
    it(`${script} recusa --dry-run com valor`, () => {
      for (const args of [["--dry-run=1"], ["--dry-run", "1"]]) {
        const r = run(script, args);
        assert.equal(r.status, 1, r.stderr);
        assert.match(r.stderr, /--dry-run recusado com valor.*#17300/);
      }
    });
  }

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

// #17315: ensaio é o default e não há valor válido para a flag.
describe("#17315 publish-apoio-semanal-kit --dry-run=valor", () => {
  for (const args of [["--dry-run=1"], ["--send", "--dry-run=false"], ["--send", "--dry-run", "1"]]) {
    it(`${args.join(" ")} sai 2 sem rodar`, () => {
      const r = run("publish-apoio-semanal-kit.ts", args);
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /dry-run/);
      assert.equal(r.stdout, "");
    });
  }
});

describe("#17292 refuseDryRun", () => {
  const quiet = () => {};

  it("sem ensaio, pega --dry-run e --dry-run=valor", () => {
    assert.equal(refuseDryRun(["--dry-run"], "x", undefined, quiet), true);
    assert.equal(refuseDryRun(["--dry-run=1"], "x", undefined, quiet), true);
    assert.equal(refuseDryRun(["--schedule"], "x", undefined, quiet), false);
  });

  it("com ensaio, --dry-run puro passa e com valor é recusado (#17300)", () => {
    assert.equal(refuseDryRunValue(["261228", "--dry-run"], "x", quiet), false);
    assert.equal(refuseDryRunValue(["--dry-run", "--force"], "x", quiet), false);
    for (const argv of [["--dry-run="], ["--dry-run=false"], ["--dry-run", "261228"]]) {
      assert.equal(refuseDryRunValue(argv, "x", quiet), true, argv.join(" "));
    }
  });

  it("com ensaio default, só recusa a combinação com flag de escrita", () => {
    assert.equal(refuseDryRun(["--dry-run"], "x", ["push"], quiet), false);
    assert.equal(refuseDryRun(["--push"], "x", ["push"], quiet), false);
    assert.equal(refuseDryRun(["--push", "--dry-run"], "x", ["push"], quiet), true);
  });
});
