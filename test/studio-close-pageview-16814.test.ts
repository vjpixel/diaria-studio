/**
 * test/studio-close-pageview-16814.test.ts (#16814) — `close()` espera a
 * escrita de pageview em andamento; sem isso ela recria `rootDir/data` durante
 * o `rmSync` do chamador (ENOTEMPTY).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir } from "node:fs/promises";
import { startStudioServer } from "../scripts/studio-ui/server.ts";
import { tempDir } from "./_helpers/temp-dir.ts";

describe("#16814 — close() do Studio", () => {
  it("só resolve depois de gravado o pageview", async () => {
    let written = false;
    const server = await startStudioServer({
      port: 0,
      rootDir: tempDir("studio-close-16814-"),
      pageviewIo: {
        mkdir: (dir) => mkdir(dir, { recursive: true }),
        append: async (file, data) => {
          await new Promise((r) => setTimeout(r, 200));
          await appendFile(file, data, "utf8");
          written = true;
        },
      },
    });
    const res = await fetch(new URL("/apoios", server.url));
    await res.text();
    await server.close();
    assert.equal(written, true);
  });
});
