import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContact, saveContacts, loadContacts } from "../scripts/lib/apoio-contacts-store.ts";
import { buildApoiosData, nucleoLaunchStatusMaps, type MonthSnapshot } from "../scripts/lib/apoios-data.ts";

// #14654: o marco `nucleoStartedOn` só era gravado se algo rodasse exatamente
// em 2026-12-01 com dezembro já pago. Quem pagava dezembro no dia 5 nunca
// ganhava o marco, e a caneca dos 6 meses nunca vencia.

const env = { apiKey: "test", apiSecret: "test", campaign: "test" };

/** fetch da apoia.se: valor Núcleo (50) pros e-mails de `paying`, não pago pro resto. */
function fakeFetch(paying: string[]): typeof fetch {
  return (async (url: string | URL) => {
    const email = decodeURIComponent(String(url).split("/").pop() ?? "");
    const paid = paying.includes(email);
    return new Response(JSON.stringify({ isBacker: paid, isPaidThisMonth: paid, ...(paid ? { thisMonthPaidValue: 50 } : {}) }));
  }) as typeof fetch;
}

function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "caneca-14654-"));
  return fn(root).finally(() => rmSync(root, { recursive: true, force: true }));
}

const created = new Date("2026-11-01T12:00:00Z");

it("#14654: Núcleo que paga dezembro no dia 5 (nada rodou no dia 1) ganha o marco 2026-12-01", () =>
  withRoot(async (root) => {
    saveContacts(root, [createContact({ name: "Antigo", emails: ["old@example.org"] }, { id: "old", now: created })]);
    const data = await buildApoiosData(root, {
      env, cacheDir: join(root, "cache"), fetchImpl: fakeFetch(["old@example.org"]),
      now: new Date("2026-12-05T15:00:00Z"),
    });
    assert.equal(data.contacts[0].nucleoStartedOn, "2026-12-01");
    assert.equal(data.contacts[0].nucleoMug?.dueOn, "2027-06-01");
    assert.equal(loadContacts(root)[0].nucleoStartedOn, "2026-12-01");
  }));

it("#14654: backfill em janeiro pelo snapshot de novembro (último mês fechado) ou de dezembro", () =>
  withRoot(async (root) => {
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, "2026-11.json"), JSON.stringify({
      "nov@example.org": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 50 },
      "clube@example.org": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 10 },
    }));
    writeFileSync(join(cacheDir, "2026-12.json"), JSON.stringify({
      "dez@example.org": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 50 },
    }));
    saveContacts(root, [
      createContact({ name: "Nov", emails: ["nov@example.org"] }, { id: "nov", now: created }),
      createContact({ name: "Dez", emails: ["dez@example.org"] }, { id: "dez", now: created }),
      createContact({ name: "Clube", emails: ["clube@example.org"] }, { id: "clube", now: created }),
      createContact({ name: "Jan", emails: ["jan@example.org"] }, { id: "jan", now: created }),
    ]);
    const data = await buildApoiosData(root, {
      env, cacheDir, fetchImpl: fakeFetch(["jan@example.org"]), now: new Date("2027-01-10T15:00:00Z"),
    });
    const byId = Object.fromEntries(data.contacts.map((c) => [c.id, c.nucleoStartedOn]));
    assert.equal(byId.nov, "2026-12-01");
    assert.equal(byId.dez, "2026-12-01");
    // Nível abaixo do Núcleo em novembro: sem marco.
    assert.equal(byId.clube, undefined);
    // Núcleo só a partir de janeiro: entrada nova, cadastrada no painel.
    assert.equal(byId.jan, undefined);
  }));

it("#14654: contato criado depois do lançamento não ganha o marco fixo, mesmo pagando dezembro", () =>
  withRoot(async (root) => {
    saveContacts(root, [createContact({ name: "Novo", emails: ["new@example.org"] }, { id: "new", now: new Date("2026-12-04T12:00:00Z") })]);
    const data = await buildApoiosData(root, {
      env, cacheDir: join(root, "cache"), fetchImpl: fakeFetch(["new@example.org"]),
      now: new Date("2026-12-05T15:00:00Z"),
    });
    assert.equal(data.contacts[0].nucleoStartedOn, undefined);
  }));

it("#14654: persistNucleoMugs=false calcula o marco sem reescrever contacts.jsonl", () =>
  withRoot(async (root) => {
    saveContacts(root, [createContact({ name: "Antigo", emails: ["old@example.org"] }, { id: "old", now: created })]);
    const path = join(root, "data", "apoia-se", "contacts.jsonl");
    const before = readFileSync(path, "utf-8");
    const data = await buildApoiosData(root, {
      env, cacheDir: join(root, "cache"), fetchImpl: fakeFetch(["old@example.org"]),
      now: new Date("2026-12-05T15:00:00Z"), persistNucleoMugs: false,
    });
    assert.equal(data.contacts[0].nucleoStartedOn, "2026-12-01");
    assert.equal(readFileSync(path, "utf-8"), before);
  }));

it("#14654: nucleoLaunchStatusMaps só aceita novembro e dezembro de 2026", () => {
  const cur = { "a@x.org": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 50 } };
  const snaps: MonthSnapshot[] = [
    { month: "2026-12", statuses: { d: { isBacker: true, isPaidThisMonth: true } } },
    { month: "2026-11", statuses: { n: { isBacker: true, isPaidThisMonth: true } } },
    { month: "2026-10", statuses: { o: { isBacker: true, isPaidThisMonth: true } } },
  ];
  assert.equal(nucleoLaunchStatusMaps("2026-12", cur, snaps.slice(1)).length, 2);
  assert.equal(nucleoLaunchStatusMaps("2027-01", cur, snaps).length, 2);
  assert.ok(!nucleoLaunchStatusMaps("2027-01", cur, snaps).includes(cur));
  assert.equal(nucleoLaunchStatusMaps("2027-02", cur, []).length, 0);
});
