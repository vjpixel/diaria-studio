/**
 * #16822: os testes Python do carrossel precisam de um job de CI que tenha
 * OpenCV e que reprove quando algum deles for pulado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (path: string): string => readFileSync(resolve(ROOT, path), "utf8");

const wf = parse(read(".github/workflows/carrossel-python-tests.yml"));
const runs: string = wf.jobs["carrossel-python-tests"].steps.map((s: { run?: string }) => s.run ?? "").join("\n");

describe("#16822: job de CI do carrossel com OpenCV", () => {
  it("dispara por mudança no código e nas fixtures, em PR e no master", () => {
    for (const trigger of ["push", "pull_request"]) {
      const paths: string[] = wf.on[trigger].paths;
      assert.ok(paths.includes("scripts/carrossel/**"), trigger);
      assert.ok(paths.includes("scripts/carrossel-narrativo.ts"), trigger);
      assert.ok(paths.some((p) => p.startsWith("test/fixtures/pintura-")), trigger);
      assert.ok(paths.some((p) => p.startsWith("test/fixtures/video-unico-")), trigger);
    }
  });

  it("OpenCV e numpy fixados, com o OpenCV igual ao da montagem", () => {
    const req = read("scripts/carrossel/requirements-ci.txt");
    assert.match(req, /^numpy==[\d.]+$/m);
    const pin = req.match(/^opencv-python-headless==[\d.]+$/m)?.[0];
    assert.ok(pin);
    assert.ok(read("scripts/video/montagem-requirements.txt").includes(pin));
    assert.match(runs, /pip install -r scripts\/carrossel\/requirements-ci\.txt/);
  });

  it("roda os testes que chamam Python e reprova teste pulado", () => {
    for (const file of ["test/narrative-carousel-16273.test.ts", "test/carrossel-pendencias-16584.test.ts"]) {
      assert.ok(runs.includes(file) && existsSync(resolve(ROOT, file)), file);
    }
    assert.match(runs, /set -euo pipefail/);
    assert.match(runs, /# skipped 0\$/);
  });
});
