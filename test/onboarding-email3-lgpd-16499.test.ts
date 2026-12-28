/**
 * test/onboarding-email3-lgpd-16499.test.ts (#16499)
 *
 * Quem pediu exclusão (LGPD) não vira contato de novo pelo e-mail 3 do
 * onboarding. `fetch` simulado, registro em pasta temporária. Contratos:
 *   https://developers.brevo.com/reference/create-contact
 *   https://developers.brevo.com/reference/create-list
 *   https://developers.brevo.com/reference/get-lists-1
 *   https://developers.brevo.com/reference/create-email-campaign
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeBrevoSends } from "../scripts/onboarding-welcome-run.ts";
import { appendForgetRequest, loadForgetGuard, type ForgetGuard } from "../scripts/lib/lgpd-forget-ledger.ts";
import type { OnboardingEntry } from "../scripts/lib/onboarding-store.ts";

const origFetch = globalThis.fetch;
const origSecret = process.env.POLL_SECRET;
const origOwn = process.env.LGPD_FORGET_KEY;
const dirs: string[] = [];
afterEach(() => {
  globalThis.fetch = origFetch;
  if (origSecret === undefined) delete process.env.POLL_SECRET;
  else process.env.POLL_SECRET = origSecret;
  if (origOwn !== undefined) process.env.LGPD_FORGET_KEY = origOwn;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const entry = (id: string): OnboardingEntry => ({
  subscription_id: id,
  email: `${id}@example.com`,
  status_detectado: "active",
  created_at: 0,
  detected_at: "2026-10-11T00:00:00.000Z",
  email1_sent_at: "2026-10-11T00:00:00.000Z",
  email1_brevo_id: null,
  email2_sent_at: "2026-10-14T00:00:00.000Z",
  email2_brevo_id: null,
  email3_state: "pending",
  email3_campaign_id: null,
  email3_decided_at: null,
});

function guardFor(...emails: string[]): () => ForgetGuard {
  delete process.env.LGPD_FORGET_KEY;
  process.env.POLL_SECRET = "segredo-de-teste";
  const dir = mkdtempSync(join(tmpdir(), "lgpd-onboarding-"));
  dirs.push(dir);
  const path = join(dir, "lgpd", "forget-ledger.jsonl");
  for (const e of emails) appendForgetRequest(path, e, "segredo-de-teste", "2026-10-01T00:00:00.000Z", "teste");
  return () => loadForgetGuard(path);
}

function fakeBrevo() {
  const calls: { method: string; url: string; email?: string }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as { email?: string }) : {};
    calls.push({ method, url, email: body.email });
    const reply = method === "GET" ? { lists: [] } : { id: 7 };
    return new Response(JSON.stringify(reply), { status: method === "GET" ? 200 : 201, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

function send(entries: OnboardingEntry[], forgetGuard: () => ForgetGuard) {
  const notes: string[] = [];
  const snippet = { assunto: "e-mail 3", body: "<p>x</p>" };
  return executeBrevoSends({
    actions: [{ kind: "email3_campaign", entries }],
    snippets: { 1: null, 2: null, 3: snippet },
    apiKey: "k",
    cfg: { d10_list_name: "D10", d10_folder_id: 9 },
    sender: { email: "oi@example.com", name: "diar.ia.br" },
    nowSec: 1_792_000_000,
    isoNow: "2026-10-21T12:00:00.000Z",
    notes,
    persist: () => {},
    forgetGuard,
  }).then((result) => ({ result, notes }));
}

describe("e-mail 3 do onboarding e o registro de exclusão (#16499)", () => {
  it("quem pediu exclusão não vai no POST /contacts; os demais seguem", async () => {
    const calls = fakeBrevo();
    const entries = [entry("saiu"), entry("fica")];
    const { result, notes } = await send(entries, guardFor("saiu@example.com"));
    assert.deepEqual(calls.filter((c) => c.url.endsWith("/contacts")).map((c) => c.email), ["fica@example.com"]);
    assert.equal(result.email3Ok, true);
    assert.equal(entries[0].email3_state, "skipped_inactive");
    assert.equal(entries[1].email3_state, "campaign_created");
    assert.ok(notes.some((n) => n.includes("1 pulado(s) por LGPD")), notes.join());
  });

  it("lote só de excluídos: nenhuma chamada, sem campanha e sem falha", async () => {
    const calls = fakeBrevo();
    const entries = [entry("saiu")];
    const { result } = await send(entries, guardFor("saiu@example.com"));
    assert.deepEqual(calls, []);
    assert.deepEqual(result, { email3Ok: false, email3Failed: null, unconfirmed: 0 });
    assert.equal(entries[0].email3_state, "skipped_inactive");
  });

  it("registro ilegível para o envio com erro, sem nenhuma chamada", async () => {
    const calls = fakeBrevo();
    const dir = mkdtempSync(join(tmpdir(), "lgpd-onboarding-"));
    dirs.push(dir);
    const path = join(dir, "forget-ledger.jsonl");
    writeFileSync(path, "{quebrado\n");
    const entries = [entry("fica")];
    await assert.rejects(send(entries, () => loadForgetGuard(path)), /registro de exclusões/);
    assert.deepEqual(calls, []);
    assert.equal(entries[0].email3_state, "pending");
  });
});
