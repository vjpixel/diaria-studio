import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDecisions, buildIntake, main } from "../scripts/audit-newsletter-intake.ts";
import { loadSenderRegistry, withLocalRejections, type SenderRegistry } from "../scripts/lib/newsletter-senders.ts";
import { renderNewsletterIntakeGateBlock } from "../scripts/lib/stage4-newsletter-blocks.ts";
import { computeIntakeFingerprint } from "../scripts/lib/newsletter-intake-fingerprint.ts";
// @ts-expect-error módulo .mjs sem declaração de tipos
import { extractStructurallyExemptEmails } from "../scripts/lib/pii-diff-check.mjs";
import { fetchThread } from "../scripts/fetch-newsletter-threads.ts";

const EMPTY: SenderRegistry = { version: 1, senders: {} };
const rejected = { status: "rejeitado" as const, reason: "teste", decided_at: "2026-12-24" };
const thread = (sender: string, extra: Record<string, unknown> = {}) => ({
  thread_id: sender, sender, subject: "Re: assunto", date: "2026-12-23T00:00:00Z", body: "oi", ...extra,
});

test("#16649: captura sem sinal de envio em massa vira contagem, não pedido de decisão", () => {
  const result = buildIntake([
    thread("Fulana <fulana@example.com>", { newsletter_headers: false }),
    thread("lista@example.com", { newsletter_headers: true, return_path: "<lista@example.com>" }),
  ], EMPTY, [], undefined, undefined);
  assert.deepEqual(result.pending_senders, []);
  assert.equal(result.captured_without_bulk_service, 2);
});

test("#16649: com o sinal, ou sem dado em domínio próprio, o remetente continua pendente", () => {
  const result = buildIntake([
    thread("news@example.com", { newsletter_headers: true, return_path: "<diaria@mail.beehiiv.com>" }),
    thread("antiga@example.org", { newsletter_headers: true }),
  ], EMPTY, [], undefined, undefined);
  assert.deepEqual(result.pending_senders, ["antiga@example.org", "news@example.com"]);
  assert.equal(result.captured_without_bulk_service, 0);
});

test("#16649: sem dado de cabeçalho, provedor pessoal nunca é oferecido", () => {
  const result = buildIntake([thread("leitor.ficticio@gmail.com", { newsletter_headers: true })], EMPTY, [], undefined, undefined);
  assert.deepEqual(result.pending_senders, []);
  assert.equal(result.captured_without_bulk_service, 1);
});

// Formato da resposta: users.threads (id, messages[]) e users.messages (id, internalDate
// string int64, payload.mimeType/headers[{name,value}]/body.data/parts[]):
// https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads
// https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages
// https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments (body.data, base64url; MessagePartBody)
test("#16649: a captura grava os cabeçalhos de envio", async () => {
  const request = (async () => ({ id: "t", messages: [{ id: "m", internalDate: "1", payload: {
    mimeType: "text/plain", body: { data: Buffer.from("oi").toString("base64url") },
    headers: [{ name: "From", value: "news@example.com" }, { name: "Return-Path", value: "<diaria@mail.beehiiv.com>" }],
  } }] })) as unknown as Parameters<typeof fetchThread>[2];
  const got = await fetchThread("t", 100, request);
  assert.equal(got?.return_path, "<diaria@mail.beehiiv.com>");
});

test("#16649: rejeição de pessoa física vai para o registro local, nunca para o seed", () => {
  const dir = mkdtempSync(join(tmpdir(), "intake-16649-"));
  try {
    const seed = join(dir, "seed.json");
    const local = join(dir, "data", "local.json");
    const original = JSON.stringify(EMPTY);
    writeFileSync(seed, original);
    // arquivo local ausente: seed puro
    assert.deepEqual(withLocalRejections(loadSenderRegistry(seed), local), EMPTY);
    const sender = "fulana@example.com";
    const before = computeIntakeFingerprint(dir, seed, [], local);
    const batch = { [sender]: { ...rejected, pessoa_fisica: true }, "leitor.ficticio@gmail.com": { ...rejected, pessoa_fisica: true } };
    assert.throws(() => applyDecisions(seed, batch, new Set(Object.keys(batch))), /registro local/);
    const out = applyDecisions(seed, batch, new Set(Object.keys(batch)), local);
    assert.equal(out.local_rejections, 2);
    assert.equal(readFileSync(seed, "utf8"), original);
    const merged = withLocalRejections(loadSenderRegistry(seed), local);
    assert.equal(merged.senders[sender].status, "rejeitado");
    assert.notEqual(computeIntakeFingerprint(dir, seed, [], local), before);
    assert.deepEqual(buildIntake([thread(sender)], merged, [], undefined, undefined).pending_senders, []);
    // aprovar depois tira do local e grava no seed
    applyDecisions(seed, { [sender]: { ...rejected, status: "aprovado" } }, undefined, local);
    assert.equal(loadSenderRegistry(seed).senders[sender].status, "aprovado");
    assert.equal(loadSenderRegistry(local).senders[sender], undefined);
    assert.equal(existsSync(local + ".tmp"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#16649: chave em provedor pessoal não ganha isenção no guard de PII", () => {
  const content = JSON.stringify({ senders: { "leitor.ficticio@gmail.com": {}, "news@example.com": {} } });
  assert.deepEqual([...extractStructurallyExemptEmails(content, ["senders"], "object-keys")!], ["news@example.com"]);
});

test("#16649: rejeição sem sinal de envio em massa exige pessoa_fisica explícito", () => {
  const dir = mkdtempSync(join(tmpdir(), "intake-16649-"));
  try {
    const seed = join(dir, "seed.json");
    const local = join(dir, "local.json");
    writeFileSync(seed, JSON.stringify(EMPTY));
    const sender = "fulana@example.com";
    const offered = new Set([sender]);
    assert.throws(() => applyDecisions(seed, { [sender]: rejected }, offered, local),
      (e: Error) => /pessoa_fisica/.test(e.message) && !e.message.includes(sender));
    assert.equal(existsSync(local), false);
    assert.deepEqual(loadSenderRegistry(seed), EMPTY);
    assert.equal(applyDecisions(seed, { [sender]: rejected }, offered, local, new Set([sender])).applied, 1);
    assert.equal(applyDecisions(seed, { [sender]: { ...rejected, pessoa_fisica: false } }, offered, local).applied, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#16649: registro local ilegível avisa sem endereço", () => {
  const dir = mkdtempSync(join(tmpdir(), "intake-16649-"));
  try {
    const local = join(dir, "local.json");
    writeFileSync(local, '{"version":1,"senders":{"fulana@example.com":{}}}');
    const warnings: string[] = [];
    assert.deepEqual(withLocalRejections(EMPTY, local, (m) => warnings.push(m)), EMPTY);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /@/);
    const edition = join(dir, "261224");
    main(["--edition-dir", edition, "--data-dir", join(dir, "data"), "--local-registry", local]);
    const report = JSON.parse(readFileSync(join(edition, "_internal", "newsletter-link-scores.json"), "utf8")) as { warnings: string[] };
    assert.ok(report.warnings.includes(warnings[0]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#16649: a contagem chega ao bloco do gate e a linha contada sai sem remetente e assunto", () => {
  const result = buildIntake([thread("fulana@example.com", { newsletter_headers: false })], EMPTY, [], undefined, undefined);
  assert.equal(result.rows[0].remetente, "");
  assert.equal(result.rows[0].assunto, "");
  assert.equal(result.rows[0].thread_id, "fulana@example.com");
  const base = { threads: 1, links: 0, multiCitedLines: [], pendingSenders: [], fullTablePath: "/p/t.md" };
  const block = renderNewsletterIntakeGateBlock({ ...base, capturedWithoutBulk: result.captured_without_bulk_service }).join("\n");
  assert.match(block, /sem sinal de envio em massa \(não perguntados\): 1 remetente/);
  assert.doesNotMatch(renderNewsletterIntakeGateBlock({ ...base, capturedWithoutBulk: 0 }).join("\n"), /sem sinal/);
});
