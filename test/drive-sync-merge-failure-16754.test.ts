/**
 * test/drive-sync-merge-failure-16754.test.ts (#16754)
 *
 * Falha do `git merge-file` não é conflito: o arquivo local fica intacto e o
 * push é abortado. Usa o `git merge-file` real (conteúdo binário faz ele sair
 * com 255); Drive mockado via `fetch`, credenciais falsas em dir temporário.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pushFile, attemptThreeWayMerge, type DriveCache, type SyncResult } from "../scripts/drive-sync.ts";
import { CREDENTIALS_PATH_TEST_OVERRIDE_ENV } from "../scripts/google-auth.ts";

const YYMM = "261222";
const T = "2026-12-01T10:00:00.000Z";
const LOCAL = "# texto do editor\n";
const BINARY = "drive\u0000binario\n";

let dir: string;
let originalFetch: typeof globalThis.fetch;
let prevEnv: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "drive-16754-"));
  writeFileSync(join(dir, "02-reviewed.md"), LOCAL, "utf8");
  mkdirSync(join(dir, "_internal", ".drive-snapshots"), { recursive: true });
  writeFileSync(join(dir, "_internal", ".drive-snapshots", "02-reviewed.md"), "# base\n", "utf8");
  writeFileSync(
    join(dir, "creds.json"),
    JSON.stringify({ client_id: "f", client_secret: "f", access_token: "f", refresh_token: "f", expiry_ms: Date.now() + 3_600_000 }),
  );
  prevEnv = process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV];
  process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = join(dir, "creds.json");
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (prevEnv === undefined) delete process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV];
  else process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = prevEnv;
  rmSync(dir, { recursive: true, force: true });
});

describe("falha do git merge-file (#16754)", () => {
  it("attemptThreeWayMerge lança em vez de devolver conflito", () => {
    assert.throws(() => attemptThreeWayMerge(LOCAL, "# base\n", BINARY), /git merge-file falhou \(status 255\)/);
  });

  it("pushFile: arquivo local intacto, push abortado, aviso com o motivo", async () => {
    const writes: string[] = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method !== "GET") writes.push(`${method} ${String(url)}`);
      if (String(url).includes("alt=media")) return new Response(BINARY);
      return new Response(JSON.stringify({ id: "antigo", name: "02-reviewed", modifiedTime: "2026-12-01T12:00:00.000Z" }));
    }) as typeof fetch;
    const cache: DriveCache = {
      editions: {
        [YYMM]: {
          day_folder_id: "dia",
          files: { "02-reviewed.md": { drive_file_id: "antigo", drive_modifiedTime: T, last_pushed_mtime: 0, push_count: 1 } },
        },
      },
    };
    const result: SyncResult = { mode: "push", stage: 2, edition: YYMM, day_folder_path: "x", uploaded: [], pulled: [], warnings: [] };

    await pushFile(dir, "02-reviewed.md", YYMM, "dia", cache, result, { onConflict: "pull-merge" });

    assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), LOCAL);
    assert.deepEqual(writes, []);
    assert.equal(result.uploaded.length, 0);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0].error_message, /^CONFLICT: 02-reviewed\.md .*git merge-file falhou \(status 255\)/);
    assert.doesNotMatch(result.warnings[0].error_message, /Markers/);
  });
});
