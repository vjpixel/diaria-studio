import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fakeGhEnv, writeFakeGh, FAKE_GH_SKIP_WIN32 } from "./_helpers/fake-gh.ts";
import { logHighlights, tailLines } from "../scripts/gh-failed-job-logs.ts";

// Fixture: o teste falha no meio; mais de 100 linhas saudáveis o separam do tail.
const fixture = [
  "2026-12-15T22:00:00Z run-tests: despachando grupo 1/4 batch 1/2",
  "2026-12-15T22:00:01Z not ok 42 - apoio-gate-token-14576",
  "2026-12-15T22:00:02Z \u001b[31m✖ mock ARTICLES arrayBuffer\u001b[0m",
  "2026-12-15T22:00:03Z # fail 1",
  ...Array.from({ length: 150 }, (_, i) => `ok ${i + 43} - teste saudável`),
  "run-tests: RESUMO AGREGADO (todos os 2 batch(es)) — pass 150, fail 1 — grupo 1/4 batch 1/2 FALHARAM",
  "2026-12-15T22:10:00Z Post job cleanup.",
  "git cleanup preservado no arquivo",
  "",
].join("\n");

it("destaca falhas fora do tail e preserva identificação do batch (#15746)", () => {
  assert.doesNotMatch(tailLines(fixture, 100), /apoio-gate/);
  const highlights = logHighlights(fixture);
  assert.match(highlights, /not ok 42 - apoio-gate-token-14576/);
  assert.match(highlights, /✖ mock ARTICLES arrayBuffer/);
  assert.match(highlights, /# fail 1/);
  assert.match(highlights, /grupo 1\/4 batch 1\/2/);
  assert.match(highlights, /RESUMO AGREGADO/);
  assert.doesNotMatch(highlights, /teste saudável|git cleanup/);
});

it("CLI salva log completo com --out e por padrão, destacando a falha no stdout (#15746)", { skip: FAKE_GH_SKIP_WIN32 }, () => {
  const temp = mkdtempSync(join(tmpdir(), "job-logs-test-"));
  const generated: string[] = [];
  try {
    const bin = join(temp, "bin");
    mkdirSync(bin);
    const input = join(temp, "fixture.log");
    writeFileSync(input, fixture);
    writeFakeGh(bin, '#!/bin/sh\ncat "$JOB_LOG_FIXTURE"\n');
    for (const args of [["--out", join(temp, "output")], []]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/gh-failed-job-logs.ts"), "--job", "42", ...args], {
        encoding: "utf8",
        env: fakeGhEnv(bin, { JOB_LOG_FIXTURE: input }),
      });
      assert.equal(result.status, 0, result.stderr);
      const path = result.stdout.match(/Log completo: (.+)/)?.[1];
      assert.ok(path, result.stdout);
      if (args.length === 0) generated.push(resolve(path, ".."));
      assert.equal(readFileSync(path, "utf8"), fixture);
      assert.match(result.stdout, /not ok 42 - apoio-gate-token-14576/);
      assert.match(result.stdout, /✖ mock ARTICLES arrayBuffer/);
      assert.match(result.stdout, /RESUMO AGREGADO/);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
    for (const directory of generated) rmSync(directory, { recursive: true, force: true });
  }
});
