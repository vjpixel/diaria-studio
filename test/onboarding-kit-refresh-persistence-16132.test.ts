import { it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readStore } from "../scripts/lib/onboarding-store.ts";
import { buildRunPlan, isWeeklyRefreshSlot, parseOnboardingSnippet, selectCandidatesNeedingRefresh } from "../scripts/lib/onboarding-state.ts";
import { persistKitRefreshes } from "../scripts/onboarding-kit-transport-run.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const snippet = '<!-- assunto: "Teste" preview_text: "Teste" -->\n<p>Boas-vindas.</p>';

for (const mode of ["send", "dry-run", "lookup-failure"] as const) {
  it(`#16132: refresh semanal com lote falho (${mode})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-refresh-16132-"));
    const now = Math.floor(Date.now() / 1000);
    const tomorrow = now + 86_400;
    // Escolhe uma entrada cujo dia de refresh semanal é hoje.
    let id = 9000;
    while (!isWeeklyRefreshSlot(String(id), now)) id++;
    const sid = String(id);
    let subscriberReads = 0;
    let lotAttempts = 0;
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === `/subscribers/${id}` && mode !== "lookup-failure") {
        subscriberReads++;
        res.end(JSON.stringify({ subscriber: { id, email_address: "late@example.com", state: "active" } }));
      } else if (req.url === `/subscribers/${id}/stats` && mode !== "lookup-failure") {
        res.end(JSON.stringify({ subscriber: { total_unique_opened: 0, total_clicked: 0 } }));
      } else {
        // Refresh funciona, mas qualquer tentativa de criar o lote falha
        // sem backoff: nenhuma chamada alcança o Kit real.
        if (req.url?.startsWith("/tags")) lotAttempts++;
        res.writeHead(401);
        res.end(JSON.stringify({ errors: ["fixture failure"] }));
      }
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const storePath = join(dir, "store.json");
      const config = join(dir, "config.json");
      const snippetsDir = join(dir, "snippets");
      mkdirSync(snippetsDir);
      writeFileSync(join(snippetsDir, "onboarding-1.md"), snippet);
      writeFileSync(config, JSON.stringify({ publishing: { newsletter: { subscriber_backend: "kit" } }, onboarding: { kit_transport: { enabled: true } } }));
      writeFileSync(storePath, JSON.stringify({ version: 1, last_detection_cursor: 1, last_detection_backend: "kit", d10_brevo_list_id: null, entries: {
        [sid]: { subscription_id: sid, email: "late@example.com", status_detectado: "inactive", created_at: now - 45 * 86_400,
          detected_at: new Date((now - 45 * 86_400) * 1000).toISOString(), email1_sent_at: null, email1_brevo_id: null,
          email2_sent_at: null, email2_brevo_id: null, email3_state: "pending", email3_campaign_id: null, email3_decided_at: null },
      }, kit_transport: { lots: {} } }));
      const original = readFileSync(storePath, "utf8");
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", resolve(root, "scripts/onboarding-kit-transport-run.ts"),
          "--config", config, "--store", storePath, "--snippets-dir", snippetsDir, ...(mode === "dry-run" ? [] : ["--send"])], {
          cwd: root, timeout: 30_000, env: { ...process.env, KIT_API_KEY: "fixture_fake_key", KIT_API_URL: `http://127.0.0.1:${addr.port}` },
        });
        let stdout = "", stderr = "";
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        child.on("error", reject);
        child.on("close", (code) => done({ code, stdout, stderr }));
      });
      const { store } = readStore(storePath);
      assert.equal(store.entries[sid].email1_sent_at, null);
      if (mode === "send") {
        assert.equal(result.code, 1, JSON.stringify(result));
        assert.ok(subscriberReads > 0);
        assert.ok(lotAttempts > 0, "o lote deve ter sido tentado");
        assert.ok(Object.values(store.kit_transport!.lots).some((lot) => lot.last_error), "falha do lote persistida");
        assert.equal(store.entries[sid].status_detectado, "active");
        assert.equal(store.entries[sid].kit_subscriber_id, id);
        assert.equal(isWeeklyRefreshSlot(sid, tomorrow), false);
        // Dia seguinte: relê exclusivamente o disco, fora do slot semanal.
        const plan = buildRunPlan({ entries: Object.values(store.entries), statsById: {}, nowSec: tomorrow,
          email2Days: 3, email3Days: 10, email3GraceDays: 10, snippets: { 1: parseOnboardingSnippet(snippet, 1), 2: null, 3: null } });
        assert.ok(plan.actions.some((a) => a.kind === "email1" && a.entry.subscription_id === sid));
        assert.equal(selectCandidatesNeedingRefresh([{ ...store.entries[sid], status_detectado: "inactive" }], tomorrow, 3, 10).length, 0,
          "sem a persistência, a entrada ficaria fora da consulta no dia seguinte");
      } else {
        assert.equal(store.entries[sid].status_detectado, "inactive");
        assert.equal(store.entries[sid].kit_subscriber_id, undefined);
        if (mode === "dry-run") {
          assert.equal(result.code, 0, JSON.stringify(result));
          assert.ok(subscriberReads > 0);
          assert.equal(readFileSync(storePath, "utf8"), original);
        } else {
          assert.match(result.stderr, /refresh falhou/);
          assert.equal(lotAttempts, 0);
        }
      }
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

it("#16132: persistência preserva campos concorrentes e recusa store corrompido", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-refresh-lock-"));
  const path = join(dir, "store.json");
  try {
    writeFileSync(path, JSON.stringify({ version: 1, entries: { a: { subscription_id: "a", status_detectado: "inactive", email1_sent_at: "concurrent-send" } }, kit_transport: { lots: { concurrent: { lot_id: "concurrent" } } } }));
    persistKitRefreshes(path, new Map([["a", { status: "active", resolvedKitId: 123 }], ["removed", { status: "active" }]]));
    const { store } = readStore(path);
    assert.equal(store.entries.a.email1_sent_at, "concurrent-send");
    assert.equal(store.entries.a.status_detectado, "active");
    assert.ok(store.kit_transport!.lots.concurrent);
    assert.equal(store.entries.removed, undefined);
    writeFileSync(path, "{corrupted");
    assert.throws(() => persistKitRefreshes(path, new Map([["a", { status: "active" }]])), /CORROMPIDO/);
    assert.equal(readFileSync(path, "utf8"), "{corrupted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
