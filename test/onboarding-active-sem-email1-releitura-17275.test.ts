/**
 * #17275: um lote de e-mail 1 falha, uma pessoa cancela, e a rodada seguinte
 * precisa reler quem estava `active` no store e enviar para as outras.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readStore } from "../scripts/lib/onboarding-store.ts";
import { selectCandidatesNeedingRefresh } from "../scripts/lib/onboarding-state.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

it("#17275: quem cancelou depois do lote falho sai do lote, os demais seguem", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-17275-"));
  const now = Math.floor(Date.now() / 1000);
  let cancelled = false;
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    const m = /^\/subscribers\/(\d+)(\/stats)?$/.exec(req.url ?? "");
    if (m && !m[2]) {
      const id = Number(m[1]);
      // https://developers.kit.com/api-reference/subscribers/get-a-subscriber
      const state = cancelled && id === 9002 ? "cancelled" : "active";
      res.end(JSON.stringify({ subscriber: { id, email_address: `p${id}@example.com`, state } }));
    } else if (m) {
      // https://developers.kit.com/api-reference/subscribers/list-stats-for-a-subscriber
      res.end(JSON.stringify({ subscriber: { id: Number(m[1]), stats: { sent: 0, opened: 0, clicked: 0 } } }));
    } else {
      res.writeHead(401); // o lote sempre falha, sem backoff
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
    writeFileSync(join(snippetsDir, "onboarding-1.md"), '<!-- assunto: "Teste" preview_text: "Teste" -->\n<p>Boas-vindas.</p>');
    writeFileSync(config, JSON.stringify({ publishing: { newsletter: { subscriber_backend: "kit" } }, onboarding: { kit_transport: { enabled: true } } }));
    const entry = (id: string) => ({
      subscription_id: id, kit_subscriber_id: Number(id), email: `p${id}@example.com`, status_detectado: "active",
      created_at: now - 86_400, detected_at: new Date((now - 86_400) * 1000).toISOString(),
      email1_sent_at: null, email1_brevo_id: null, email2_sent_at: null, email2_brevo_id: null,
      email3_state: "pending", email3_campaign_id: null, email3_decided_at: null,
    });
    writeFileSync(storePath, JSON.stringify({ version: 1, last_detection_cursor: 1, last_detection_backend: "kit", d10_brevo_list_id: null,
      entries: { "9001": entry("9001"), "9002": entry("9002") }, kit_transport: { lots: {} } }));

    const run = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", resolve(root, "scripts/onboarding-kit-transport-run.ts"),
        "--config", config, "--store", storePath, "--snippets-dir", snippetsDir, ...args], {
        cwd: root, timeout: 30_000, env: { ...process.env, KIT_API_KEY: "fixture_fake_key", KIT_API_URL: `http://127.0.0.1:${addr.port}` },
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", reject);
      child.on("close", (code) => done({ code, stdout, stderr }));
    });

    const first = await run(["--send"]);
    assert.equal(first.code, 1, JSON.stringify(first));
    assert.equal(readStore(storePath).store.entries["9002"].email1_sent_at, null);

    cancelled = true;
    // Envelhece o lote falho: a rodada seguinte é a do dia seguinte, não uma concorrente.
    const aged = readStore(storePath).store;
    for (const lot of Object.values(aged.kit_transport!.lots)) {
      lot.created_at = new Date((now - 86_400) * 1000).toISOString();
      if (lot.last_attempt_at) lot.last_attempt_at = lot.created_at;
    }
    writeFileSync(storePath, JSON.stringify(aged));
    const second = await run(["--send"]);
    const { store } = readStore(storePath);
    assert.equal(store.entries["9002"].status_detectado, "cancelled", JSON.stringify(second));
    const lots = Object.values(store.kit_transport!.lots).filter((l) => l.kind === "email1");
    const latest = lots[lots.length - 1];
    assert.deepEqual(latest.recipient_subscription_ids, ["9001"], JSON.stringify(second));
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  }
});

it("#17275: active sem e-mail 1 é relido; com e-mail 3 já decidido, não", () => {
  const base = { subscription_id: "a", status_detectado: "active", created_at: 1000, email1_sent_at: null, email2_sent_at: null, email3_state: "pending" };
  const pick = (over: object) => selectCandidatesNeedingRefresh([{ ...base, ...over } as never], 2000, 3, 10).length;
  assert.equal(pick({}), 1);
  assert.equal(pick({ email3_state: "skipped_backlog_descartado" }), 0);
});
