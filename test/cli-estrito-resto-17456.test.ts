/**
 * test/cli-estrito-resto-17456.test.ts (#17456) — `--help` e flag desconhecida
 * não enviam, gravam nem apagam nos scripts restantes da issue.
 *
 * Só argv que para antes de qualquer efeito: `--help`, flag inventada, ou
 * diretório temporário quando o caso exercita a remoção.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./_helpers/temp-dir.ts";
import { resolveCliAction } from "../scripts/lib/cli-args.ts";
import { main as gcDataMain } from "../scripts/gc-data-dir.ts";
import { main as pruneReportsMain } from "../scripts/prune-reports-registry.ts";
import { registryHostTag } from "../scripts/lib/reports-registry.ts";
import { parseArgs as parseMonthly } from "../scripts/publish-monthly.ts";

const ROOT = resolve(import.meta.dirname, "..");

function run(script: string, args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", `${script}.ts`), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
}

/** script → [flags que os chamadores atuais passam (ou documentadas), código do argv inválido]. */
const SCRIPTS: Record<string, [string[], number]> = {
  "sweep-continuo-orphan-sessions": [["--job", "j1", "--exclude", "s1", "--cron-output-dir", "/x", "--dry-run"], 1],
  "prune-reports-registry": [[], 1],
  "ads-daily-digest": [["--dry-run"], 1],
  "ads-test-watch": [["--dry-run", "--to", "a@b.co"], 1],
  "ads-kill-switch-alarm": [["--dry-run", "--execute-pause", "--as-of-date", "2026-09-10", "--to", "a@b.co"], 1],
  "check-brevo-diaria-guardrail": [["--dry-run", "--unpause"], 1],
  "check-kv-image-binding": [["--dry-run", "--to", "a@b.co"], 1],
  "sync-artigos-apoio-kv": [["--dry-run", "--namespace-id", "X", "--force-blast-radius"], 1],
  "sync-cursos-subscribers-kv": [["--dry-run", "--namespace-id", "X", "--force-empty-guard"], 1],
  "sync-hotmart-vendas": [
    ["--dry-run", "--dias", "90", "--de", "2026-01-01", "--ate", "2026-10-22", "--out", "/x", "--vendas-desde", "2026-01-01"],
    2,
  ],
  "subscriber-state-snapshot": [["--recent", "--date", "2026-01-01", "--root", "/x", "--out-root", "/x", "--dry-run"], 1],
  "backup-beehiiv": [["--date", "2026-06-03", "--out", "/x", "--no-subscribers", "--no-content", "--posts-limit", "5", "--dry-run"], 2],
  "publish-linkedin-personal": [["--fire-due", "--check", "--edition-dir", "/x"], 4],
  "publish-monthly": [["--cycle", "2605-06", "--send-test", "--list-id", "9"], 1],
  "gc-data-dir": [["--apply", "--json", "--data-root", "/x"], 2],
};

describe("#17456 --help e flag desconhecida param antes do trabalho", () => {
  for (const [script, [known, code]] of Object.entries(SCRIPTS)) {
    it(script, () => {
      const help = run(script, [...known, "--help"]);
      assert.equal(help.status, 0, `${script}: flag de chamador recusada: ${help.stderr}`);
      assert.match(help.stdout, /^uso: /);

      const bogus = run(script, [...known, "--nao-existe"]);
      assert.equal(bogus.status, code, `${script}: ${bogus.stdout}${bogus.stderr}`);
      assert.match(bogus.stderr, /desconhecida\(s\): --nao-existe/);
      assert.equal(bogus.stdout, "");
    });
  }
});

describe("#17456 remoção em diretório temporário", () => {
  function withExitCode(fn: () => void): number | string | undefined | null {
    const previous = process.exitCode;
    try {
      fn();
      return process.exitCode;
    } finally {
      process.exitCode = previous;
    }
  }

  it("gc-data-dir --apply com --help, --dry-run ou flag inventada não apaga", () => {
    const data = tempDir("gc-data-17456-");
    const removed: string[] = [];
    const rm = (p: string) => void removed.push(p);
    for (const [extra, code] of [["--help", 0], ["--dry-run", 2], ["--nao-existe", 2]] as const) {
      assert.equal(withExitCode(() => gcDataMain(["--apply", "--data-root", data, extra], rm)), code, extra);
    }
    assert.deepEqual(removed, []);
  });

  it("prune-reports-registry não reescreve o índice", () => {
    const root = tempDir("prune-reports-17456-");
    const dir = join(root, "data", "reports");
    mkdirSync(dir, { recursive: true });
    const index = join(dir, `index.${registryHostTag()}.jsonl`);
    writeFileSync(index, "linha corrompida\n");
    assert.equal(withExitCode(() => pruneReportsMain(["--help"], root)), 0);
    assert.equal(withExitCode(() => pruneReportsMain(["--dry-run"], root)), 1);
    assert.ok(existsSync(index));
    assert.equal(readFileSync(index, "utf8"), "linha corrompida\n");
    // Controle: sem flag, o mesmo índice é reescrito.
    withExitCode(() => pruneReportsMain([], root));
    assert.equal(readFileSync(index, "utf8"), "");
  });
});

describe("#17456 formas aceitas em silêncio antes", () => {
  it("publish-monthly lê --chave=valor em vez de cair na lista default", () => {
    const parsed = parseMonthly(["--cycle=2605-06", "--list-id=9", "--send-test-to=a@b.co"]);
    assert.equal(parsed.listIdOverride, 9);
    assert.equal(parsed.sendTestTo, "a@b.co");
    assert.equal(parsed.cycle, "2605-06");
  });

  it("publish-monthly recusa posicional junto de --cycle ou --yymm", () => {
    for (const flag of [["--cycle", "2605-06"], ["--cycle=2605-06"], ["--yymm", "2605"]]) {
      assert.throws(() => parseMonthly(["2604", ...flag, "--send-now"]), { code: 1 }, flag.join(" "));
    }
    assert.equal(parseMonthly(["2604", "--list-id", "9"]).cycle, "2604-05");
  });

  it("posicional só passa quando o spec declara, e um só", () => {
    const spec = { script: "x", positional: (v: string) => /^\d{4}$/.test(v) };
    assert.equal(resolveCliAction(["2604"], spec).kind, "run");
    assert.equal(resolveCliAction(["2604", "2605"], spec).kind, "error");
    assert.equal(resolveCliAction(["abc"], spec).kind, "error");
    assert.equal(resolveCliAction(["2604"], { script: "x" }).kind, "error");
  });
});
