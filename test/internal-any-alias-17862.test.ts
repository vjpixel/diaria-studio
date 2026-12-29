/**
 * #17862: pessoa com alias externo PRIMEIRO e interno/teste DEPOIS sai do
 * CAC, do K10, do funil e da medida de cliques. Só dados sintéticos.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { filterInternalAndTestSubscribers, isInternalOrTestEmail } from "../scripts/lib/cac.ts";
import { ensureSubscriber, openDiariaSubscribersDb, upsertSubscription } from "../scripts/lib/diaria-subscribers-db.ts";
import {
  buildCacCompatibleSubscribersFromStore,
  k10EmailKey,
  loadK10ByEmailFromStore,
} from "../scripts/lib/leitor-store.ts";
import { loadFunnelInputFromStore } from "../scripts/lib/metrics/channel-cohort-funnel-store.ts";
import { coletar } from "../scripts/medir-cliques-automaticos.ts";

const T = "2026-09-01T12:00:00.000Z";
const TESTE = "vjpixel+test17862@example.com";

function seed() {
  const db = openDiariaSubscribersDb(":memory:");
  const misto = ensureSubscriber(db, "kit", "1", "externo@example.com", T);
  db.prepare(
    "INSERT INTO identity_alias (subscriber_id, platform, external_id, email, created_at) VALUES (?, 'beehiiv', 'b1', ?, ?)",
  ).run(misto, TESTE, T);
  const fora = ensureSubscriber(db, "kit", "2", "outra@example.com", T);
  for (const id of [misto, fora]) {
    upsertSubscription(db, id, "kit", { status: "active", enteredAt: T, exitedAt: null, source: null }, T);
  }
  return db;
}

test("CAC: interno em alias posterior exclui a pessoa", () => {
  const db = seed();
  const { kept, removedCount } = filterInternalAndTestSubscribers(buildCacCompatibleSubscribersFromStore(db));
  assert.deepEqual(kept.map((s) => s.email), ["outra@example.com"]);
  assert.equal(removedCount, 1);
  db.close();
});

test("K10: a chave segue o mesmo e-mail da coorte do CAC", () => {
  const db = seed();
  const cac = buildCacCompatibleSubscribersFromStore(db).map((s) => k10EmailKey(s.email));
  assert.deepEqual([...loadK10ByEmailFromStore(db).keys()].sort(), cac.sort());
  db.close();
});

test("funil: interno em alias posterior exclui a pessoa", () => {
  const db = seed();
  const { people } = loadFunnelInputFromStore(db);
  assert.deepEqual(people.filter((p) => !isInternalOrTestEmail(p.email)).map((p) => p.email), ["outra@example.com"]);
  db.close();
});

test("cliques automáticos: interno em alias posterior exclui a pessoa", () => {
  const db = seed();
  const c = coletar(db);
  assert.equal(c.internos, 1);
  assert.equal(c.pessoas.length, 1);
  db.close();
});
