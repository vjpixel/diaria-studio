/**
 * #17031: a checagem 4b do watch mostra o custo da rota Google sem abrir issue;
 * custo real > 0 vai para o stdout (entregue ao editor).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SKIP_WIN32 = process.platform === "win32" && "#11243: executa o watch do 300 (bash + python3, Linux)";
const SCRIPT = readFileSync(
  resolve(import.meta.dirname, "..", "hermes", "scripts", "watch-continuo-health.sh"),
  "utf8",
);

function slice(from: string, to: string): string {
  const start = SCRIPT.indexOf(from);
  const end = SCRIPT.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `bloco não encontrado no watch: ${from}`);
  return SCRIPT.slice(start, end);
}

function run(rows: unknown[] | null) {
  const block = slice("# ── 4b.", "# ── item 5 REMOVIDO");
  const gate = slice('if [ -n "$GOOGLE_NOTE" ]', "# #10074: pausa/retomada do contínuo é");
  const dir = mkdtempSync(join(tmpdir(), "watch-google-17031-"));
  try {
    const fake = join(dir, "report.py");
    writeFileSync(fake, rows === null ? "raise SystemExit(1)\n" : `print(${JSON.stringify(JSON.stringify(rows))})\n`);
    const log = join(dir, "log");
    writeFileSync(log, "");
    const body = block.replaceAll("/home/vjpixel/.hermes/scripts/hermes-model-cost-report.py", fake);
    const res = spawnSync(
      "bash",
      ["-c", `set -uo pipefail\nFAILS=0\nnote() { echo "$*" >> "${log}"; }\n${body}\n${gate}\necho "FAILS=$FAILS" >&2`],
      { encoding: "utf8" },
    );
    return { stdout: res.stdout, stderr: res.stderr, log: readFileSync(log, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#17031 — custo da rota Google no watch", { skip: SKIP_WIN32 }, () => {
  it("custo real > 0 sai no stdout com o valor, só da rota Google", () => {
    const r = run([
      { rota_google: true, custo_real: 0.25, custo_estimado: 0.5 },
      { rota_google: false, custo_real: 9, custo_estimado: 9 },
    ]);
    assert.match(r.stdout, /ATENÇÃO: custo REAL na rota Google em 24h: real=\$0\.250000 est=\$0\.500000/);
    assert.match(r.stderr, /FAILS=0/);
  });

  it("só estimado: fica no log, stdout vazio", () => {
    const r = run([{ rota_google: true, custo_real: 0, custo_estimado: 0.00037 }]);
    assert.equal(r.stdout, "");
    assert.match(r.log, /rota Google \(24h\): real=\$0\.000000 est=\$0\.000370/);
  });

  it("cost-report quebrado é indeterminado, não $0", () => {
    const r = run(null);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /INDETERMINADO/);
    assert.match(r.stderr, /FAILS=1/);
  });
});
