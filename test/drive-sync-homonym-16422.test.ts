/**
 * test/drive-sync-homonym-16422.test.ts (#16422)
 *
 * Regressão: o push nunca apaga em definitivo um arquivo do Drive; homônimo sem
 * registro no cache vira CONFLICT; cache ilegível interrompe a rodada intacto.
 * Sem Drive ao vivo: `fetch` mockado e credenciais falsas em dir temporário.
 *
 * Formato das respostas (`files[].id/name/modifiedTime`, `trashed`):
 * https://developers.google.com/workspace/drive/api/reference/rest/v3/files
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pushFile, type DriveCache, type SyncResult, type ConflictMode } from "../scripts/drive-sync.ts";
import { loadCache, saveCache, cleanupOldArchives } from "../scripts/lib/drive-sync-core.ts";
import { CREDENTIALS_PATH_TEST_OVERRIDE_ENV } from "../scripts/google-auth.ts";

const YYMM = "261222";
const T = "2026-12-01T10:00:00.000Z";

let dir: string;
let originalFetch: typeof globalThis.fetch;
let prevEnv: string | undefined;
let requests: { method: string; url: string; body: string }[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "drive-16422-"));
  writeFileSync(join(dir, "draft.md"), "# local\n", "utf8");
  writeFileSync(
    join(dir, "creds.json"),
    JSON.stringify({ client_id: "f", client_secret: "f", access_token: "f", refresh_token: "f", expiry_ms: Date.now() + 3_600_000 }),
  );
  prevEnv = process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV];
  process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = join(dir, "creds.json");
  originalFetch = globalThis.fetch;
  requests = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (prevEnv === undefined) delete process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV];
  else process.env[CREDENTIALS_PATH_TEST_OVERRIDE_ENV] = prevEnv;
  rmSync(dir, { recursive: true, force: true });
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** Drive mockado: `homonyms` é o que a busca por nome devolve. */
function installDrive(opts: { homonyms?: string[]; updateStatus?: number; searchStatus?: number } = {}) {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    requests.push({ method, url: u, body: typeof init?.body === "string" ? init.body : "" });
    if (u.includes("/upload/")) {
      if (method === "PATCH" && opts.updateStatus) return json({ error: "x" }, opts.updateStatus);
      return json({ id: "novo", modifiedTime: T, mimeType: "text/markdown" });
    }
    if (u.includes("/export")) return new Response("# local\n");
    if (u.includes("/files?q=")) {
      if (opts.searchStatus) return json({ error: "x" }, opts.searchStatus);
      if (decodeURIComponent(u).includes("name contains")) return json({ files: [] });
      return json({ files: (opts.homonyms ?? []).map((id) => ({ id, name: "draft", modifiedTime: T })) });
    }
    if (u.includes("/copy")) return json({ id: "copia", modifiedTime: T });
    if (method === "PATCH") return json({ id: "x" });
    return json({ id: "antigo", name: "draft", modifiedTime: T });
  }) as typeof fetch;
}

const registered = () => ({ drive_file_id: "antigo", drive_modifiedTime: T, last_pushed_mtime: 0, push_count: 1 });

async function push(files: DriveCache["editions"][string]["files"], onConflict?: ConflictMode) {
  const cache: DriveCache = { editions: { [YYMM]: { day_folder_id: "dia", files } } };
  const result: SyncResult = { mode: "push", stage: 2, edition: YYMM, day_folder_path: "x", uploaded: [], pulled: [], warnings: [] };
  await pushFile(dir, "draft.md", YYMM, "dia", cache, result, { onConflict });
  return { cache, result };
}

const deletes = () => requests.filter((r) => r.method === "DELETE");
const trashed = () => requests.filter((r) => r.method === "PATCH" && r.body === '{"trashed":true}').map((r) => r.url.split("/").pop());
const uploads = () => requests.filter((r) => r.url.includes("/upload/") && r.method === "POST");

describe("push com homônimo no Drive (#16422)", () => {
  for (const mode of [undefined, "warn", "pull-merge"] as const) {
    it(`cache vazio + homônimo (on-conflict=${mode ?? "default"}) → CONFLICT, nada apagado nem enviado`, async () => {
      installDrive({ homonyms: ["do-editor"] });
      const { cache, result } = await push({}, mode);
      assert.match(result.warnings[0].error_message, /^CONFLICT: draft\.md/);
      assert.match(result.warnings[0].error_message, new RegExp(`Drive modificado em ${T}; local modificado em \\d{4}-`));
      assert.match(result.warnings[0].error_message, /--on-conflict force/);
      assert.deepEqual([deletes(), trashed(), uploads()], [[], [], []]);
      assert.equal(result.uploaded.length, 0);
      assert.equal(cache.editions[YYMM].files["draft.md"], undefined);
    });
  }

  it("--on-conflict force → homônimo vai pra lixeira (nunca DELETE) e o local sobe", async () => {
    installDrive({ homonyms: ["do-editor"] });
    const { result } = await push({}, "force");
    assert.deepEqual(trashed(), ["do-editor"]);
    assert.deepEqual(deletes(), []);
    assert.equal(uploads().length, 1);
    assert.match(result.warnings[0].error_message, /^FORCE_OVERWRITE/);
  });

  it("primeiro push sem homônimo segue igual, sem warning", async () => {
    installDrive();
    const { result } = await push({});
    assert.equal(uploads().length, 1);
    assert.equal(result.warnings.length, 0);
  });

  it("update in-place falha e o único homônimo é o registrado → lixeira e sobe de novo", async () => {
    installDrive({ homonyms: ["antigo"], updateStatus: 404 });
    const { result } = await push({ "draft.md": registered() });
    assert.deepEqual(trashed(), ["antigo"]);
    assert.deepEqual(deletes(), []);
    assert.equal(result.uploaded.length, 1);
  });

  it("update in-place falha e há homônimo não registrado → CONFLICT", async () => {
    installDrive({ homonyms: ["antigo", "outro"], updateStatus: 404 });
    const { result } = await push({ "draft.md": registered() });
    assert.ok(result.warnings.some((w) => w.error_message.startsWith("CONFLICT:")));
    assert.deepEqual([deletes(), trashed(), uploads()], [[], [], []]);
  });

  it("busca por nome falha → erro, sem subir duplicata", async () => {
    installDrive({ searchStatus: 403 });
    await assert.rejects(push({}), /Drive list error \(403\)/);
    assert.deepEqual(uploads(), []);
  });

  it("limpeza de .vN antigos também usa a lixeira", async () => {
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      requests.push({ method: init?.method ?? "GET", url: String(url), body: typeof init?.body === "string" ? init.body : "" });
      if (String(url).includes("/files?q=")) return json({ files: [1, 2, 3, 4].map((n) => ({ id: `v${n}`, name: `draft.v${n}` })) });
      return json({});
    }) as typeof fetch;
    const result: SyncResult = { mode: "push", stage: 2, edition: YYMM, day_folder_path: "x", uploaded: [], pulled: [], warnings: [] };
    await cleanupOldArchives("draft", ".md", true, "dia", result, "draft.md");
    assert.deepEqual(trashed(), ["v1"]);
    assert.deepEqual(deletes(), []);
  });
});

describe("cache do drive-sync (#16422)", () => {
  it("ausente → vazio", () => {
    assert.deepEqual(loadCache(join(dir, "nao-existe.json")), { editions: {} });
  });

  for (const [nome, content] of [["truncado", '{"editions": {'], ["vazio", ""], ["sem editions", "{}"]]) {
    it(`${nome} → erro e arquivo intacto`, () => {
      const path = join(dir, "drive-cache.json");
      writeFileSync(path, content, "utf8");
      assert.throws(() => loadCache(path), /drive_cache_unreadable/);
      assert.equal(readFileSync(path, "utf8"), content);
    });
  }

  it("saveCache grava por rename, sem deixar temporário", () => {
    const path = join(dir, "drive-cache.json");
    saveCache({ editions: {} }, path);
    assert.deepEqual(loadCache(path), { editions: {} });
    assert.equal(existsSync(path), true);
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes("tmp")), []);
  });
});
