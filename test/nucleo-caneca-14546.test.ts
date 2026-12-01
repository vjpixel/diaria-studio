import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContact, saveContacts, loadContacts, nucleoMugDueOn, applyContactUpdate, parseContactsJsonl, serializeContactsJsonl } from "../scripts/lib/apoio-contacts-store.ts";
import { buildApoiosData, parseUpdateContactBody } from "../scripts/lib/apoios-data.ts";

it("#14546: data validada, sem retroatividade e seis meses de calendário", () => {
  assert.equal(nucleoMugDueOn("2020-01-01"), "2027-06-01");
  assert.equal(nucleoMugDueOn("2026-12-15"), "2027-06-15");
  assert.equal(nucleoMugDueOn("2027-08-31"), "2028-02-29");
  assert.equal(parseUpdateContactBody('{"nucleoStartedOn":"2027-02-30"}').ok, false);
  const contact = applyContactUpdate(createContact({name: "Teste", emails: ["test@example.org"]}), {nucleoStartedOn: "2026-12-20"});
  assert.equal(parseContactsJsonl(serializeContactsJsonl([contact]))[0].nucleoStartedOn, "2026-12-20");
});

it("#14546: persiste marco dos antigos, não inventa entrada nova e avisa só após seis meses em BRT", async () => {
  const root = mkdtempSync(join(tmpdir(), "caneca-14546-"));
  try {
    const old = createContact({name: "Antigo", emails: ["old@example.org"]}, {id: "old", now: new Date("2026-11-01T12:00:00Z")});
    const recent = createContact({name: "Novo", emails: ["new@example.org"]}, {id: "new", now: new Date("2026-12-15T12:00:00Z")});
    saveContacts(root, [old, recent]);
    const opts = { env: {apiKey: "test", apiSecret: "test", campaign: "test"}, cacheDir: join(root, "cache"), fetchImpl: (async () => new Response(JSON.stringify({isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 50}))) as typeof fetch };
    const december = await buildApoiosData(root, {...opts, now: new Date("2026-12-01T12:00:00Z")});
    assert.equal(december.contacts[0].nucleoMug?.dueOn, "2027-06-01");
    assert.equal(december.contacts[0].nucleoMug?.due, false);
    assert.equal(december.contacts[1].nucleoStartedOn, undefined);
    assert.equal(loadContacts(root)[0].nucleoStartedOn, "2026-12-01");
    saveContacts(root, loadContacts(root).map(c => c.id === "new" ? applyContactUpdate(c, {nucleoStartedOn: "2026-12-15"}) : c));
    const before = await buildApoiosData(root, {...opts, now: new Date("2027-06-01T02:59:00Z")});
    assert.equal(before.contacts[0].nucleoMug?.due, false);
    const after = await buildApoiosData(root, {...opts, now: new Date("2027-06-01T03:00:00Z")});
    assert.equal(after.contacts[0].nucleoMug?.due, true);
    assert.equal(after.contacts[1].nucleoMug?.due, false);
    assert.equal(after.contacts[1].nucleoMug?.dueOn, "2027-06-15");
  } finally { rmSync(root, {recursive: true, force: true}); }
});
