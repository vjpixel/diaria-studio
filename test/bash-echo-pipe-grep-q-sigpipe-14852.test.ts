/**
 * test/bash-echo-pipe-grep-q-sigpipe-14852.test.ts
 *
 * Regressão do flaky #14852: `test/hermes-cron-entrega-so-com-problema.test.sh`
 * falhava às vezes em "watch: issue aberta entrega contagem + título".
 *
 * Causa: a asserção era `echo "$OUT" | grep -q '2 issue(s)'` sob
 * `set -o pipefail`. O `echo` builtin do bash escreve LINHA A LINHA num pipe
 * (stdout line-buffered: um `write()` por linha, conferido com strace), e o
 * `grep -q` sai no primeiro casamento. Quando o casamento está na 1ª linha e
 * o grep sai antes de o echo escrever a 2ª, o echo leva SIGPIPE (status 141)
 * e o `pipefail` faz o pipeline inteiro falhar — a asserção vira FAIL mesmo
 * com o texto presente. Janela de microssegundos: rara local, aparece no CI
 * sob carga.
 *
 * Correção: here-string (`grep -q PADRÃO <<<"$OUT"`), sem processo escritor
 * do outro lado do pipe. Este teste (1) reproduz o mecanismo de forma
 * determinística com uma saída maior que o buffer do pipe e (2) impede que o
 * padrão volte em qualquer `test/*.sh` que use `pipefail`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = join(ROOT, "test");

// `echo "$VAR" | grep -q ...` (ou `grep --quiet`, ou `grep -Eq`, etc.).
const ECHO_PIPE_GREP_Q =
  /echo\s+"\$\{?[A-Za-z_][A-Za-z0-9_]*\}?"\s*\|\s*grep\s+(?:-[A-Za-z]*q[A-Za-z]*\b|--quiet\b)/;

function runBash(script: string): number {
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
  if (r.error) throw r.error;
  return r.status ?? -1;
}

// Saída com o casamento na 1ª linha e ~2,6 MB depois dela — muito acima do
// buffer de pipe (64 KB no Linux), então o echo ainda está escrevendo quando
// o grep -q sai: o SIGPIPE deixa de ser corrida e vira certeza.
const BIG_OUT_SETUP = `
set -euo pipefail
OUT="$(printf '[watch] 2 issue(s) aberta(s):\\n'; seq 1 300000 | sed 's/^/- linha /')"
`;

describe("echo | grep -q sob pipefail (#14852)", () => {
  it("reproduz: echo \"$OUT\" | grep -q com casamento na 1ª linha falha sob pipefail", () => {
    const rc = runBash(
      `${BIG_OUT_SETUP}
if echo "$OUT" | grep -q '2 issue(s)'; then exit 0; else exit 7; fi`,
    );
    assert.equal(rc, 7, "o pipeline deveria falhar por SIGPIPE no echo (status 141 + pipefail)");
  });

  it("correção: here-string casa sempre, sem escritor do outro lado do pipe", () => {
    const rc = runBash(
      `${BIG_OUT_SETUP}
if grep -q '2 issue(s)' <<<"$OUT"; then exit 0; else exit 7; fi`,
    );
    assert.equal(rc, 0);
  });

  it("nenhum test/*.sh com pipefail usa echo \"$VAR\" | grep -q", () => {
    const offenders: string[] = [];
    for (const name of readdirSync(TEST_DIR)) {
      if (!name.endsWith(".sh")) continue;
      const src = readFileSync(join(TEST_DIR, name), "utf8");
      if (!/pipefail/.test(src)) continue;
      src.split("\n").forEach((line, i) => {
        if (ECHO_PIPE_GREP_Q.test(line)) offenders.push(`test/${name}:${i + 1}: ${line.trim()}`);
      });
    }
    assert.deepEqual(
      offenders,
      [],
      `use \`grep -q PADRÃO <<<"$VAR"\` (here-string) em vez de \`echo "$VAR" | grep -q\` — sob pipefail o echo leva SIGPIPE quando o grep sai cedo (#14852):\n${offenders.join("\n")}`,
    );
  });

  it("o detector reconhece as formas do padrão (sanidade do regex)", () => {
    assert.ok(ECHO_PIPE_GREP_Q.test(`"$(echo "$OUT" | grep -q '2 issue(s)' && echo 1)"`));
    assert.ok(ECHO_PIPE_GREP_Q.test(`echo "\${OUT}" | grep -Eq 'x'`));
    assert.ok(ECHO_PIPE_GREP_Q.test(`echo "$OUT" | grep --quiet x`));
    assert.ok(!ECHO_PIPE_GREP_Q.test(`grep -q '2 issue(s)' <<<"$OUT"`));
    assert.ok(!ECHO_PIPE_GREP_Q.test(`echo "$OUT" | grep -c x`));
  });
});
