/**
 * #14740 — `hub-staleness-check.ts | head -n 5` morria com `Unhandled 'error'
 * event ... EPIPE` no console.log. O guard engole o EPIPE e o script termina o
 * trabalho (o que vem depois da saída cortada ainda roda) com exit 0.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ignoreStdoutEpipe, isBenignPipeError } from "../scripts/lib/stdout-epipe.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const MOD = join(REPO_ROOT, "scripts", "lib", "stdout-epipe.ts");

/** Roda um filho que imprime muitas linhas num pipe que o pai fecha depois do 1º pedaço (o `| head`). */
function runChildWithClosedPipe(guard: boolean): Promise<{ code: number | null; stderr: string; marker: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), "epipe-14740-"));
  const marker = join(dir, "depois-da-saida.txt");
  const child = join(dir, "child.ts");
  writeFileSync(
    child,
    [
      `import { writeFileSync } from "node:fs";`,
      `import { ignoreStdoutEpipe } from ${JSON.stringify(MOD)};`,
      guard ? `ignoreStdoutEpipe();` : ``,
      `(async () => {`,
      `  for (let i = 0; i < 2000; i++) {`,
      `    console.log("hub-" + i + " " + "x".repeat(200));`,
      `    if (i % 100 === 0) await new Promise((r) => setTimeout(r, 5));`,
      `  }`,
      `  writeFileSync(${JSON.stringify(marker)}, "ok");`,
      `})();`,
    ].join("\n"),
  );
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, ["--import", "tsx", child], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => (stderr += d));
    p.stdout.once("data", () => p.stdout.destroy());
    p.on("error", rej);
    p.on("close", (code) => {
      const wrote = existsSync(marker) && readFileSync(marker, "utf8") === "ok";
      rmSync(dir, { recursive: true, force: true });
      res({ code, stderr, marker: wrote });
    });
  });
}

describe("ignoreStdoutEpipe (#14740)", () => {
  it("leitor que fecha o pipe: exit 0, sem 'Unhandled', e o trabalho depois da saída roda", async () => {
    const r = await runChildWithClosedPipe(true);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /Unhandled|EPIPE/);
    assert.equal(r.marker, true, "o script seguiu depois da saída cortada");
  });

  it("controle: sem o guard o mesmo filho morre com EPIPE (o teste discrimina)", async () => {
    const r = await runChildWithClosedPipe(false);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /EPIPE/);
    assert.equal(r.marker, false);
  });

  it("só EPIPE/stream destruído são benignos; outro erro de escrita é relançado", () => {
    assert.equal(isBenignPipeError(Object.assign(new Error("x"), { code: "EPIPE" })), true);
    assert.equal(isBenignPipeError(Object.assign(new Error("x"), { code: "ERR_STREAM_DESTROYED" })), true);
    assert.equal(isBenignPipeError(Object.assign(new Error("x"), { code: "ENOSPC" })), false);
    assert.equal(isBenignPipeError(null), false);
    const stream = new EventEmitter();
    ignoreStdoutEpipe(stream);
    ignoreStdoutEpipe(stream);
    assert.equal(stream.listenerCount("error"), 1, "idempotente por stream");
    stream.emit("error", Object.assign(new Error("pipe"), { code: "EPIPE" }));
    assert.throws(() => stream.emit("error", Object.assign(new Error("disco"), { code: "ENOSPC" })), /disco/);
  });

  it("hub-staleness-check.ts instala o guard no main", () => {
    const src = readFileSync(join(REPO_ROOT, "scripts", "hub-staleness-check.ts"), "utf8");
    assert.match(src, /async function main\(\): Promise<void> \{[\s\S]{0,400}?ignoreStdoutEpipe\(\);/);
  });
});
