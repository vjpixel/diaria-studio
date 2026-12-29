/**
 * kit-subscribers-ingest.test.ts (#6464 fatia 3 — #6586)
 *
 * Cobre o miolo puro da ingestão Kit → store unificado: mapeamento
 * eixo→evento, chave natural determinística, guard anti-fabricação (#6496),
 * e a escrita idempotente por eixo contra um SQLite `:memory:` real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashForgetEmail } from "../scripts/lib/lgpd-forget-ledger.ts";
import {
  mapAudienceToEventType,
  buildKitEventExternalId,
  buildKitUrlClickExternalId,
  verifyKitIngestion,
  ingestBroadcastAudience,
  ingestBroadcastUrlClicks,
  ingestKitRoster,
  extractKitFieldAttributes,
} from "../scripts/lib/kit-subscribers-ingest.ts";
import {
  openDiariaSubscribersDb,
  getSubscriberTimeline,
  findSubscriberIdsByEmail,
  findSubscriberIdByAlias,
  ensureSubscriber,
  getSubscriptionsForSubscriber,
  getAttributesForSubscriber,
  getStoreCounts,
} from "../scripts/lib/diaria-subscribers-db.ts";
import { detectSamePlatformDuplicateIdentities } from "../scripts/lib/diaria-subscribers-identity-resolve.ts";
import type { KitSubscriberSummary } from "../scripts/lib/kit-subscribers.ts";

describe("mapAudienceToEventType", () => {
  it("sent/delivered passam direto; opens/clicks viram singular (vocabulário do store)", () => {
    assert.equal(mapAudienceToEventType("sent"), "sent");
    assert.equal(mapAudienceToEventType("delivered"), "delivered");
    assert.equal(mapAudienceToEventType("opens"), "open");
    assert.equal(mapAudienceToEventType("clicks"), "click");
  });
});

describe("buildKitEventExternalId", () => {
  it("normaliza e-mail (trim + lowercase) e escopa por broadcast + eixo", () => {
    assert.equal(
      buildKitEventExternalId("  Leitor@Example.com ", 123, "sent"),
      "leitor@example.com:123:sent",
    );
  });

  it("eixos diferentes do MESMO broadcast/e-mail nunca colidem", () => {
    const sent = buildKitEventExternalId("a@x.com", 1, "sent");
    const delivered = buildKitEventExternalId("a@x.com", 1, "delivered");
    assert.notEqual(sent, delivered);
  });
});

describe("verifyKitIngestion — guard anti-fabricação (#6496)", () => {
  it("ok quando a contagem de 'sent' bate exatamente com stats.recipients", () => {
    const r = verifyKitIngestion(594, 594);
    assert.equal(r.ok, true);
    assert.equal(r.reason, undefined);
  });

  it("NÃO ok em qualquer divergência — nem sub nem super-contagem", () => {
    assert.equal(verifyKitIngestion(590, 594).ok, false);
    assert.equal(verifyKitIngestion(600, 594).ok, false);
  });

  it("0 ingerido com 0 esperado ainda é ok (broadcast genuinamente sem envio)", () => {
    assert.equal(verifyKitIngestion(0, 0).ok, true);
  });

  it("0 ingerido com recipients>0 reprova — regressão direta do incidente #6496", () => {
    const r = verifyKitIngestion(0, 594);
    assert.equal(r.ok, false);
    assert.match(r.reason!, /0/);
  });
});

describe("ingestBroadcastAudience", () => {
  it("grava 1 subscriber + 1 event por e-mail novo", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const r = ingestBroadcastAudience(
      db,
      555,
      "opens",
      ["a@x.com", "b@x.com"],
      "2026-08-28T10:00:00.000Z",
    );
    assert.equal(r.newEvents, 2);
    assert.equal(r.alreadyKnown, 0);
    assert.equal(r.subscribersTouched, 2);

    const counts = getStoreCounts(db);
    assert.equal(counts.subscribers, 2);
    assert.equal(counts.events, 2);

    const [subId] = findSubscriberIdsByEmail(db, "a@x.com");
    const timeline = getSubscriberTimeline(db, subId);
    assert.equal(timeline.length, 1);
    assert.equal(timeline[0].platform, "kit");
    assert.equal(timeline[0].type, "open");
    assert.equal(timeline[0].ts, "2026-08-28T10:00:00.000Z");
    db.close();
  });

  it("idempotente — re-rodar o MESMO eixo/broadcast não duplica evento nem subscriber", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestBroadcastAudience(db, 555, "clicks", ["a@x.com"], "2026-08-28T10:00:00.000Z");
    const r2 = ingestBroadcastAudience(db, 555, "clicks", ["a@x.com"], "2026-08-28T10:00:00.000Z");
    assert.equal(r2.newEvents, 0);
    assert.equal(r2.alreadyKnown, 1);
    assert.equal(getStoreCounts(db).events, 1);
    assert.equal(getStoreCounts(db).subscribers, 1);
    db.close();
  });

  it("dedup de e-mails repetidos na MESMA chamada (mesmo eixo/broadcast)", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const r = ingestBroadcastAudience(db, 1, "sent", ["a@x.com", "A@X.COM", "a@x.com"], "2026-01-01T00:00:00.000Z");
    assert.equal(r.subscribersTouched, 1);
    assert.equal(r.newEvents, 1);
    db.close();
  });

  it("email vazio/whitespace é ignorado, não vira subscriber fantasma", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const r = ingestBroadcastAudience(db, 1, "sent", ["  ", "", "a@x.com"], "2026-01-01T00:00:00.000Z");
    assert.equal(r.subscribersTouched, 1);
    assert.equal(getStoreCounts(db).subscribers, 1);
    db.close();
  });

  it("mesmo e-mail em 4 eixos do mesmo broadcast grava 4 eventos distintos", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const ts = "2026-08-28T10:00:00.000Z";
    ingestBroadcastAudience(db, 9, "sent", ["a@x.com"], ts);
    ingestBroadcastAudience(db, 9, "delivered", ["a@x.com"], ts);
    ingestBroadcastAudience(db, 9, "opens", ["a@x.com"], ts);
    ingestBroadcastAudience(db, 9, "clicks", ["a@x.com"], ts);
    assert.equal(getStoreCounts(db).subscribers, 1, "mesmo subscriber, resolvido 4x pelo mesmo alias");
    assert.equal(getStoreCounts(db).events, 4);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// ingestBroadcastUrlClicks / buildKitUrlClickExternalId (#7206)
// ---------------------------------------------------------------------------

describe("buildKitUrlClickExternalId", () => {
  it("normaliza e-mail e escopa por broadcast + url", () => {
    assert.equal(
      buildKitUrlClickExternalId("  Leitor@Example.com ", 9, "https://diar.ia.br/x"),
      "leitor@example.com:9:click:https://diar.ia.br/x",
    );
  });

  it("2 links diferentes do MESMO broadcast/e-mail nunca colidem", () => {
    const a = buildKitUrlClickExternalId("a@x.com", 9, "https://diar.ia.br/1");
    const b = buildKitUrlClickExternalId("a@x.com", 9, "https://diar.ia.br/2");
    assert.notEqual(a, b);
  });

  it("é DIFERENTE da chave do eixo genérico 'clicks' — os dois nunca colidem (#7206)", () => {
    const generic = buildKitEventExternalId("a@x.com", 9, "clicks");
    const perLink = buildKitUrlClickExternalId("a@x.com", 9, "https://diar.ia.br/1");
    assert.notEqual(generic, perLink);
  });
});

describe("ingestBroadcastUrlClicks (#7206) — regressão do gap 'event.url nunca populado do lado Kit'", () => {
  it("grava 1 evento 'click' por e-mail COM a url populada", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const r = ingestBroadcastUrlClicks(
      db,
      9,
      "https://diar.ia.br/materia-x",
      ["a@x.com", "b@x.com"],
      "2026-09-01T10:00:00.000Z",
    );
    assert.equal(r.newEvents, 2);
    assert.equal(r.subscribersTouched, 2);

    const [subId] = findSubscriberIdsByEmail(db, "a@x.com");
    const timeline = getSubscriberTimeline(db, subId);
    assert.equal(timeline.length, 1);
    assert.equal(timeline[0].type, "click");
    assert.equal(timeline[0].url, "https://diar.ia.br/materia-x");
    db.close();
  });

  it("convive com o eixo 'clicks' genérico do MESMO broadcast/e-mail sem sobrescrever — 2 eventos click distintos", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const ts = "2026-09-01T10:00:00.000Z";
    ingestBroadcastAudience(db, 9, "clicks", ["a@x.com"], ts); // genérico, sem url
    ingestBroadcastUrlClicks(db, 9, "https://diar.ia.br/materia-x", ["a@x.com"], ts); // refinado, com url

    assert.equal(getStoreCounts(db).subscribers, 1, "mesmo subscriber, resolvido pelo mesmo alias");
    assert.equal(getStoreCounts(db).events, 2, "2 eventos 'click' — chaves naturais diferentes, nenhum sobrescreve o outro");

    const [subId] = findSubscriberIdsByEmail(db, "a@x.com");
    const timeline = getSubscriberTimeline(db, subId);
    const withUrl = timeline.filter((e) => e.url != null);
    const withoutUrl = timeline.filter((e) => e.url == null);
    assert.equal(withUrl.length, 1);
    assert.equal(withoutUrl.length, 1);
    db.close();
  });

  it("idempotente — re-rodar o MESMO link/broadcast não duplica evento", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestBroadcastUrlClicks(db, 9, "https://diar.ia.br/x", ["a@x.com"], "2026-09-01T10:00:00.000Z");
    const r2 = ingestBroadcastUrlClicks(db, 9, "https://diar.ia.br/x", ["a@x.com"], "2026-09-01T10:00:00.000Z");
    assert.equal(r2.newEvents, 0);
    assert.equal(r2.alreadyKnown, 1);
    assert.equal(getStoreCounts(db).events, 1);
    db.close();
  });

  it("2 links diferentes do mesmo broadcast/e-mail gravam 2 eventos com urls distintas", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const ts = "2026-09-01T10:00:00.000Z";
    ingestBroadcastUrlClicks(db, 9, "https://diar.ia.br/1", ["a@x.com"], ts);
    ingestBroadcastUrlClicks(db, 9, "https://diar.ia.br/2", ["a@x.com"], ts);
    assert.equal(getStoreCounts(db).events, 2);
    assert.equal(getStoreCounts(db).subscribers, 1);
    db.close();
  });

  it("dedup de e-mails repetidos na MESMA chamada", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const r = ingestBroadcastUrlClicks(db, 9, "https://diar.ia.br/x", ["a@x.com", "A@X.COM"], "2026-09-01T10:00:00.000Z");
    assert.equal(r.subscribersTouched, 1);
    assert.equal(r.newEvents, 1);
    db.close();
  });

  it("email vazio/whitespace é ignorado, não vira subscriber fantasma", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const r = ingestBroadcastUrlClicks(db, 9, "https://diar.ia.br/x", ["  ", "", "a@x.com"], "2026-09-01T10:00:00.000Z");
    assert.equal(r.subscribersTouched, 1);
    assert.equal(getStoreCounts(db).subscribers, 1);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// ingestKitRoster (#7174, F2 do épico #7172)
// ---------------------------------------------------------------------------

function makeSub(overrides: Partial<KitSubscriberSummary> = {}): KitSubscriberSummary {
  return {
    id: 1,
    email_address: "leitor@example.com",
    state: "active",
    created_at: "2026-08-25T10:00:00.000Z",
    fields: {},
    ...overrides,
  };
}

describe("ingestKitRoster", () => {
  it("grava 1 subscriber + 1 subscription + 1 evento subscribe por assinante novo", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const result = ingestKitRoster(db, [makeSub()], "2026-09-02T04:25:00.000Z");
    assert.equal(result.processed, 1);
    assert.equal(result.subscriptionsWritten, 1);
    assert.equal(result.subscribeEvents.newEvents, 1);
    assert.equal(getStoreCounts(db).subscribers, 1);
    assert.equal(getStoreCounts(db).subscriptions, 1);
    db.close();
  });

  it("lê utm_* de `fields`, NUNCA de `attribution` — attribution nem é aceito no input", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestKitRoster(
      db,
      [
        makeSub({
          fields: {
            utm_source: "sparkloop-upscribe",
            utm_medium: "referral",
            utm_campaign: "onda-3",
            utm_channel: "boost",
            referring_site: "www.alquimiaoperativa.news",
            origem_cadastro: "poll",
          },
        }),
      ],
      "2026-09-02T04:25:00.000Z",
    );
    const subscriberId = findSubscriberIdByAlias(db, "kit", "1", "leitor@example.com");
    assert.notEqual(subscriberId, null);
    const [sub] = getSubscriptionsForSubscriber(db, subscriberId!);
    assert.equal(sub.source, "sparkloop-upscribe");
    assert.equal(sub.utm_medium, "referral");
    assert.equal(sub.utm_campaign, "onda-3");
    assert.equal(sub.utm_channel, "boost");
    assert.equal(sub.referring_site, "www.alquimiaoperativa.news");
    assert.equal(sub.origem_cadastro, "poll");
    db.close();
  });

  it("popula utm_source/utm_term/utm_content (coluna dedicada, #7207) além do legado `source`", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestKitRoster(
      db,
      [
        makeSub({
          fields: {
            utm_source: "google",
            utm_term: "ia-newsletter",
            utm_content: "anuncio-b",
          },
        }),
      ],
      "2026-09-02T04:25:00.000Z",
    );
    const subscriberId = findSubscriberIdByAlias(db, "kit", "1", "leitor@example.com");
    assert.notEqual(subscriberId, null);
    const [sub] = getSubscriptionsForSubscriber(db, subscriberId!);
    assert.equal(sub.source, "google", "legado continua populado do mesmo valor");
    assert.equal(sub.utm_source, "google", "coluna dedicada nova");
    assert.equal(sub.utm_term, "ia-newsletter");
    assert.equal(sub.utm_content, "anuncio-b");
    db.close();
  });

  it("entered_at vem de created_at; status vem de state; external_id vem de id", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestKitRoster(db, [makeSub({ id: 42, state: "inactive", created_at: "2025-09-02T00:00:00.000Z" })], "2026-09-02T04:25:00.000Z");
    const subscriberId = findSubscriberIdByAlias(db, "kit", "42", "leitor@example.com");
    assert.notEqual(subscriberId, null);
    const [sub] = getSubscriptionsForSubscriber(db, subscriberId!);
    assert.equal(sub.status, "inactive");
    assert.equal(sub.entered_at, "2025-09-02T00:00:00.000Z");
    assert.equal(sub.exited_at, null, "inactive ainda é membro da base — só o double opt-in não confirmou");
    db.close();
  });

  it("cancelled/bounced/complained grava exitedAt e emite evento unsub", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const result = ingestKitRoster(db, [makeSub({ state: "cancelled" })], "2026-09-02T04:25:00.000Z");
    assert.equal(result.unsubEvents.newEvents, 1);
    const subscriberId = findSubscriberIdByAlias(db, "kit", "1", "leitor@example.com");
    const [sub] = getSubscriptionsForSubscriber(db, subscriberId!);
    assert.notEqual(sub.exited_at, null);
    db.close();
  });

  it("re-execução no MESMO dia não duplica subscription nem event (idempotente)", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestKitRoster(db, [makeSub()], "2026-09-02T04:25:00.000Z");
    ingestKitRoster(db, [makeSub()], "2026-09-02T09:00:00.000Z");
    assert.equal(getStoreCounts(db).subscribers, 1);
    assert.equal(getStoreCounts(db).subscriptions, 1);
    assert.equal(getStoreCounts(db).events, 1, "1 evento subscribe, nunca duplicado por re-execução no mesmo dia");
    db.close();
  });

  it("re-execução no MESMO dia com state cancelled também não duplica o evento unsub", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestKitRoster(db, [makeSub({ state: "cancelled" })], "2026-09-02T04:25:00.000Z");
    ingestKitRoster(db, [makeSub({ state: "cancelled" })], "2026-09-02T09:00:00.000Z");
    assert.equal(getStoreCounts(db).events, 2, "1 subscribe + 1 unsub, nenhum duplicado");
    db.close();
  });

  it("3+ execuções consecutivas com o MESMO state exited só gravam 1 evento unsub (#7222 finding 1 — regressão)", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const day1 = ingestKitRoster(db, [makeSub({ state: "cancelled" })], "2026-09-02T04:25:00.000Z");
    const day2 = ingestKitRoster(db, [makeSub({ state: "cancelled" })], "2026-09-03T04:25:00.000Z");
    const day3 = ingestKitRoster(db, [makeSub({ state: "cancelled" })], "2026-09-04T04:25:00.000Z");
    assert.equal(day1.unsubEvents.newEvents, 1, "1ª rodada: transição active→cancelled, evento novo");
    assert.equal(day2.unsubEvents.newEvents, 0, "2ª rodada: já estava exited, sem transição, sem evento novo");
    assert.equal(day3.unsubEvents.newEvents, 0, "3ª rodada: mesma coisa — nunca reinsere por dia de captura");
    const subscriberId = findSubscriberIdByAlias(db, "kit", "1", "leitor@example.com");
    const timeline = getSubscriberTimeline(db, subscriberId!);
    assert.equal(
      timeline.filter((e) => e.type === "unsub").length,
      1,
      "30 dias cancelado não pode virar 30 eventos unsub — só 1, na transição",
    );
    db.close();
  });

  it("assinante que some da API numa próxima rodada permanece na série (linha antiga não é apagada)", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestKitRoster(db, [makeSub({ id: 1 }), makeSub({ id: 2, email_address: "outro@example.com" })], "2026-09-02T04:25:00.000Z");
    // 2ª execução: só o id=1 volta (id=2 "sumiu" da API — deletado do Kit).
    ingestKitRoster(db, [makeSub({ id: 1 })], "2026-09-03T04:25:00.000Z");
    assert.equal(getStoreCounts(db).subscribers, 2, "subscriber do id=2 continua no store — nunca apagado por ausência numa rodada");
    db.close();
  });

  it("mudança de state gera evento novo sem apagar o anterior", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestKitRoster(db, [makeSub({ state: "active" })], "2026-09-02T04:25:00.000Z");
    ingestKitRoster(db, [makeSub({ state: "cancelled" })], "2026-09-03T04:25:00.000Z");
    const subscriberId = findSubscriberIdByAlias(db, "kit", "1", "leitor@example.com");
    const timeline = getSubscriberTimeline(db, subscriberId!);
    // 1 subscribe (idempotente entre as 2 rodadas, mesmo created_at) + 1 unsub novo.
    assert.equal(timeline.filter((e) => e.type === "subscribe").length, 1);
    assert.equal(timeline.filter((e) => e.type === "unsub").length, 1);
    db.close();
  });

  it("email vazio é ignorado, não vira subscriber fantasma", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const result = ingestKitRoster(db, [makeSub({ email_address: "  " })], "2026-09-02T04:25:00.000Z");
    assert.equal(result.subscriptionsWritten, 0);
    assert.equal(getStoreCounts(db).subscribers, 0);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// #8236 — roster (com external_id) e ingestão de broadcast (sem external_id,
// `/subscribers/filter` do Kit não devolve id) pro MESMO e-mail precisam
// cair no MESMO subscriber_id — achado ao vivo: 274 cadastros desde 05/09
// partidos em 2 subscriber_id, subscription e eventos nunca casando por
// subscriber_id (só por e-mail).
// ---------------------------------------------------------------------------

describe("ingestKitRoster + ingestBroadcastAudience — mesmo e-mail cai no mesmo subscriber_id (#8236)", () => {
  it("roster primeiro, broadcast depois: subscription e eventos sent/open/click no mesmo subscriber_id", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const roster = ingestKitRoster(
      db,
      [makeSub({ id: 42, email_address: "leitor@example.com" })],
      "2026-09-05T04:25:00.000Z",
    );
    assert.equal(roster.subscriptionsWritten, 1);

    const [subscriberId] = findSubscriberIdsByEmail(db, "leitor@example.com");
    assert.equal(getStoreCounts(db).subscribers, 1, "1 subscriber só, não 2");

    ingestBroadcastAudience(db, 900, "sent", ["leitor@example.com"], "2026-09-06T09:00:00.000Z");
    ingestBroadcastAudience(db, 900, "delivered", ["leitor@example.com"], "2026-09-06T09:00:00.000Z");
    ingestBroadcastAudience(db, 900, "opens", ["leitor@example.com"], "2026-09-06T09:05:00.000Z");
    ingestBroadcastAudience(db, 900, "clicks", ["leitor@example.com"], "2026-09-06T09:10:00.000Z");

    // Continua 1 único subscriber — os eventos casaram na escrita, não
    // criaram um 2º subscriber "sem id".
    assert.equal(getStoreCounts(db).subscribers, 1);

    const subscriptions = getSubscriptionsForSubscriber(db, subscriberId);
    assert.equal(subscriptions.length, 1, "subscription do roster está no MESMO subscriber_id dos eventos");
    assert.equal(subscriptions[0].platform, "kit");

    const timeline = getSubscriberTimeline(db, subscriberId);
    const types = timeline.map((e) => e.type).sort();
    assert.deepEqual(types, ["click", "delivered", "open", "sent", "subscribe"]);
    db.close();
  });

  it("broadcast primeiro, roster depois (ordem indeterminada entre fatias 3/4): mesmo resultado", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestBroadcastAudience(db, 900, "sent", ["leitor@example.com"], "2026-09-06T09:00:00.000Z");
    ingestBroadcastAudience(db, 900, "opens", ["leitor@example.com"], "2026-09-06T09:05:00.000Z");

    const roster = ingestKitRoster(
      db,
      [makeSub({ id: 42, email_address: "leitor@example.com" })],
      "2026-09-07T04:25:00.000Z",
    );
    assert.equal(roster.subscriptionsWritten, 1);

    assert.equal(getStoreCounts(db).subscribers, 1);
    const [subscriberId] = findSubscriberIdsByEmail(db, "leitor@example.com");
    const subscriptions = getSubscriptionsForSubscriber(db, subscriberId);
    assert.equal(subscriptions.length, 1);

    const timeline = getSubscriberTimeline(db, subscriberId);
    assert.equal(timeline.filter((e) => e.type === "sent").length, 1);
    assert.equal(timeline.filter((e) => e.type === "open").length, 1);
    assert.equal(timeline.filter((e) => e.type === "subscribe").length, 1);
    db.close();
  });

  it("2 execuções seguidas da task diária (roster+broadcast 2x) não fazem a duplicata voltar", () => {
    const db = openDiariaSubscribersDb(":memory:");
    for (const day of ["2026-09-05T04:25:00.000Z", "2026-09-06T04:25:00.000Z"]) {
      ingestKitRoster(db, [makeSub({ id: 42, email_address: "leitor@example.com" })], day);
      ingestBroadcastAudience(db, 900, "sent", ["leitor@example.com"], day);
    }
    assert.equal(getStoreCounts(db).subscribers, 1);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// extractKitFieldAttributes / atributos no roster (#7202)
// ---------------------------------------------------------------------------

describe("extractKitFieldAttributes", () => {
  it("extrai TODO field, incluindo apoio_nivel (não só o subconjunto de UTM)", () => {
    const out = extractKitFieldAttributes({ fields: { apoio_nivel: "mantenedor", utm_source: "linkedin" } });
    assert.deepEqual(out.sort((a, b) => a.key.localeCompare(b.key)), [
      { key: "apoio_nivel", value: "mantenedor" },
      { key: "utm_source", value: "linkedin" },
    ]);
  });

  it("valor vazio/só espaço é ausência, não gravado", () => {
    assert.deepEqual(extractKitFieldAttributes({ fields: { apoio_nivel: "", setor: "   " } }), []);
  });

  it("fields ausente devolve []", () => {
    assert.deepEqual(extractKitFieldAttributes({}), []);
  });
});

describe("ingestKitRoster — atributos (#7202)", () => {
  it("grava subscriber_attribute a partir de fields e reporta attributesWritten", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const result = ingestKitRoster(
      db,
      [makeSub({ fields: { apoio_nivel: "amigo" } })],
      "2026-09-02T04:25:00.000Z",
    );
    assert.equal(result.attributesWritten, 1);
    const subscriberId = findSubscriberIdByAlias(db, "kit", "1", "leitor@example.com");
    const attrs = getAttributesForSubscriber(db, subscriberId!);
    assert.deepEqual(attrs.map((a) => ({ key: a.key, value: a.value })), [
      { key: "apoio_nivel", value: "amigo" },
    ]);
    db.close();
  });

  it("sem fields não grava atributo nenhum", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const result = ingestKitRoster(db, [makeSub()], "2026-09-02T04:25:00.000Z");
    assert.equal(result.attributesWritten, 0);
    db.close();
  });
});

describe("detectKitConfirmations / ingestKitConfirmations (#11846)", () => {
  const emails = new Map([[1, "A@x.com"], [2, "b@x.com"], [3, "c@x.com"], [4, "d@x.com"]]);
  const transitions = [
    { id: 1, from: "inactive", to: "active", created_at: "2026-01-01T00:00:00Z" },
    { id: 2, from: "cancelled", to: "active", created_at: "2026-01-01T00:00:00Z" },
    { id: 3, from: null, to: "active", created_at: "2026-01-01T00:00:00Z" },
    { id: 4, from: "active", to: "cancelled", created_at: "2026-01-01T00:00:00Z" },
    { id: 9, from: "inactive", to: "active", created_at: "2026-01-01T00:00:00Z" }, // sem e-mail
  ];

  it("só inactive->active com e-mail conta; ts é o dia do snapshot", async () => {
    const { detectKitConfirmations } = await import("../scripts/lib/kit-subscribers-ingest.ts");
    const r = detectKitConfirmations(transitions, emails, "2026-11-02");
    assert.equal(r.length, 1);
    assert.equal(r[0].externalEventId, "a@x.com:confirm:2026-11-02");
    assert.equal(r[0].ts, "2026-11-02T12:00:00.000Z");
  });

  it("grava evento confirm e é idempotente", async () => {
    const { ingestKitConfirmations } = await import("../scripts/lib/kit-subscribers-ingest.ts");
    const db = openDiariaSubscribersDb(":memory:");
    assert.deepEqual(ingestKitConfirmations(db, transitions, emails, "2026-11-02"), { newEvents: 1, alreadyKnown: 0 });
    assert.deepEqual(ingestKitConfirmations(db, transitions, emails, "2026-11-02"), { newEvents: 0, alreadyKnown: 1 });
    const id = findSubscriberIdsByEmail(db, "a@x.com")[0];
    const tl = getSubscriberTimeline(db, id);
    assert.equal(tl.filter((e) => e.type === "confirm").length, 1);
  });
});

describe("ingestKitConfirmationsFromSnapshots (#11846 — ligação aos snapshots diários)", () => {
  async function setup(days: Record<string, Array<{ id: number; state: string }>>) {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "kit-confirm-snap-"));
    for (const [date, recs] of Object.entries(days)) {
      mkdirSync(join(root, date), { recursive: true });
      writeFileSync(
        join(root, date, "subscribers.jsonl"),
        recs.map((r) => JSON.stringify({ ...r, created_at: "2026-10-01T00:00:00Z" }) + "\n").join(""),
      );
    }
    return root;
  }
  const emails = new Map([[1, "um@x.com"], [2, "dois@x.com"]]);

  it("grava confirm no dia do snapshot em que inactive->active apareceu; idempotente", async () => {
    const { ingestKitConfirmationsFromSnapshots } = await import("../scripts/lib/kit-subscribers-ingest.ts");
    const root = await setup({
      "2026-11-01": [{ id: 1, state: "inactive" }, { id: 2, state: "inactive" }, { id: 3, state: "inactive" }],
      "2026-11-02": [{ id: 1, state: "active" }, { id: 2, state: "inactive" }, { id: 3, state: "inactive" }],
      "2026-11-03": [{ id: 1, state: "active" }, { id: 2, state: "active" }, { id: 3, state: "active" }],
    });
    const db = openDiariaSubscribersDb(":memory:");
    const r = ingestKitConfirmationsFromSnapshots(db, root, emails, { now: "2026-11-03T07:40:00.000Z" });
    assert.deepEqual(r, { datesProcessed: ["2026-11-02", "2026-11-03"], newEvents: 2, alreadyKnown: 0, skippedNoEmail: 1 });
    const um = getSubscriberTimeline(db, findSubscriberIdsByEmail(db, "um@x.com")[0]).filter((e) => e.type === "confirm");
    assert.equal(um.length, 1);
    assert.equal(um[0].ts, "2026-11-02T12:00:00.000Z");
    const again = ingestKitConfirmationsFromSnapshots(db, root, emails);
    assert.equal(again.newEvents, 0);
    assert.equal(again.alreadyKnown, 2);
    db.close();
  });

  it("janela de maxPairs: par mais antigo fora da janela não é relido", async () => {
    const { ingestKitConfirmationsFromSnapshots } = await import("../scripts/lib/kit-subscribers-ingest.ts");
    const root = await setup({
      "2026-11-01": [{ id: 1, state: "inactive" }],
      "2026-11-02": [{ id: 1, state: "active" }],
      "2026-11-03": [{ id: 1, state: "active" }],
    });
    const db = openDiariaSubscribersDb(":memory:");
    const r = ingestKitConfirmationsFromSnapshots(db, root, emails, { maxPairs: 1 });
    assert.deepEqual(r.datesProcessed, ["2026-11-03"]);
    assert.equal(r.newEvents, 0);
    db.close();
  });

  it("snapshot vazio no meio é pulado: compara contra o último válido, sem fabricar cadastro novo", async () => {
    const { ingestKitConfirmationsFromSnapshots } = await import("../scripts/lib/kit-subscribers-ingest.ts");
    const root = await setup({
      "2026-11-01": [{ id: 1, state: "inactive" }],
      "2026-11-02": [],
      "2026-11-03": [{ id: 1, state: "active" }],
    });
    const db = openDiariaSubscribersDb(":memory:");
    const r = ingestKitConfirmationsFromSnapshots(db, root, emails);
    assert.deepEqual(r.datesProcessed, ["2026-11-03"]);
    assert.equal(r.newEvents, 1);
    db.close();
  });

  it("root ausente ou 1 snapshot só: zeros, sem erro", async () => {
    const { ingestKitConfirmationsFromSnapshots } = await import("../scripts/lib/kit-subscribers-ingest.ts");
    const db = openDiariaSubscribersDb(":memory:");
    assert.deepEqual(ingestKitConfirmationsFromSnapshots(db, "/nao/existe/kit-snap", emails), {
      datesProcessed: [],
      newEvents: 0,
      alreadyKnown: 0,
      skippedNoEmail: 0,
    });
    const root = await setup({ "2026-11-01": [{ id: 1, state: "inactive" }] });
    assert.equal(ingestKitConfirmationsFromSnapshots(db, root, emails).datesProcessed.length, 0);
    db.close();
  });
});

// #17829: endereços fictícios em gmail.com porque só o Gmail tem variantes
// equivalentes na forma canônica.
describe("ingestKitRoster — variantes de Gmail do mesmo endereço (#17829)", () => {
  const base = makeSub({ id: 1, email_address: "leitor.ficticio@gmail.com", created_at: "2026-09-01T00:00:00.000Z" });
  const plus = makeSub({ id: 2, email_address: "leitor.ficticio+x@gmail.com", created_at: "2026-09-02T00:00:00.000Z" });

  it("variante nova entra no subscriber existente, sem duplicata na mesma plataforma", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestKitRoster(db, [base], "2026-09-02T04:25:00.000Z");
    ingestKitRoster(db, [base, plus], "2026-09-03T04:25:00.000Z");
    // Broadcast (sem id) de uma 3ª variante, antes de o roster vê-la.
    ingestBroadcastAudience(db, 7, "sent", ["leitor.ficticio@googlemail.com"], "2026-09-03T09:00:00.000Z");
    assert.equal(getStoreCounts(db).subscribers, 1);
    assert.equal(detectSamePlatformDuplicateIdentities(db).total_duplicate_email_groups, 0);
    db.close();
  });

  it("a linha de subscription sai do id ativo, em qualquer ordem, sem regravar unsub", () => {
    // O id cancelado grava o próprio unsub uma vez; a linha segue ativa.
    const cancelled = { ...plus, state: "cancelled" };
    for (const roster of [[base, cancelled], [cancelled, base]]) {
      const db = openDiariaSubscribersDb(":memory:");
      ingestKitRoster(db, roster, "2026-09-03T04:25:00.000Z");
      const second = ingestKitRoster(db, roster, "2026-09-04T04:25:00.000Z");
      const [id] = findSubscriberIdsByEmail(db, base.email_address);
      const [sub] = getSubscriptionsForSubscriber(db, id);
      assert.equal(sub.status, "active");
      assert.equal(sub.exited_at, null);
      assert.equal(sub.entered_at, base.created_at);
      assert.equal(getStoreCounts(db).subscribers, 1);
      assert.equal(second.unsubEvents.newEvents, 0);
      assert.equal(getSubscriberTimeline(db, id).filter((e) => e.type === "unsub").length, 1);
      db.close();
    }
  });

  const unsubs = (db: ReturnType<typeof openDiariaSubscribersDb>) =>
    db
      .prepare("SELECT external_event_id AS id FROM event WHERE type = 'unsub' ORDER BY id")
      .all()
      .map((r) => (r as { id: string }).id);
  const run = (db: ReturnType<typeof openDiariaSubscribersDb>, day: string, roster: KitSubscriberSummary[]) =>
    ingestKitRoster(db, roster, `2026-09-${day}T04:00:00.000Z`);

  it("cada grafia que sai grava o próprio unsub, uma vez, com o seu e-mail e a sua data", () => {
    const db = openDiariaSubscribersDb(":memory:");
    run(db, "10", [base, plus]);
    run(db, "11", [base, { ...plus, state: "cancelled" }]);
    run(db, "12", [{ ...base, state: "cancelled" }, { ...plus, state: "cancelled" }]);
    run(db, "13", [{ ...base, state: "cancelled" }, { ...plus, state: "cancelled" }]);
    assert.deepEqual(unsubs(db), [
      `${plus.email_address}:unsub:cancelled:2026-09-11`,
      `${base.email_address}:unsub:cancelled:2026-09-12`,
    ]);
    db.close();
  });

  it("sair, voltar e sair de novo grava 2 eventos", () => {
    const db = openDiariaSubscribersDb(":memory:");
    run(db, "10", [{ ...base, state: "cancelled" }]);
    run(db, "11", [base]);
    run(db, "12", [{ ...base, state: "cancelled" }]);
    run(db, "13", [{ ...base, state: "cancelled" }]);
    assert.equal(unsubs(db).length, 2);
    db.close();
  });

  it("o mesmo id sai, volta como inactive e sai de novo: 2 eventos", () => {
    const db = openDiariaSubscribersDb(":memory:");
    run(db, "10", [{ ...base, state: "cancelled" }]);
    run(db, "11", [{ ...base, state: "inactive" }]);
    run(db, "12", [{ ...base, state: "cancelled" }]);
    assert.equal(unsubs(db).length, 2);
    db.close();
  });

  it("titular excluído (LGPD) com uma grafia ativa e outra cancelada: 1 unsub em 4 rodadas", () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-lgpd-17829-"));
    const ledger = join(dir, "forget-requests.jsonl");
    const key = "chave-sintetica";
    const saved = { key: process.env.LGPD_FORGET_KEY, path: process.env.LGPD_FORGET_LEDGER_PATH };
    process.env.LGPD_FORGET_KEY = key;
    process.env.LGPD_FORGET_LEDGER_PATH = ledger;
    try {
      writeFileSync(
        ledger,
        JSON.stringify({
          v: 1,
          hash: hashForgetEmail("leitorficticio@gmail.com", key),
          key_id: createHmac("sha256", key).update("lgpd-forget:key-id").digest("hex").slice(0, 8),
          requested_at: "2026-09-01",
          source: "teste",
        }) + "\n",
      );
      const db = openDiariaSubscribersDb(":memory:");
      // Estado fundido e depois minimizado: 2 ids, sem e-mail, num subscriber.
      db.exec("INSERT INTO subscriber (id, created_at, updated_at) VALUES (1, 'a', 'a')");
      for (const id of ["1", "2"]) {
        db.prepare(
          "INSERT INTO identity_alias (subscriber_id, platform, external_id, email, created_at) VALUES (1, 'kit', ?, NULL, 'a')",
        ).run(id);
      }
      for (const day of ["10", "11", "12", "13"]) run(db, day, [{ ...base, state: "cancelled" }, plus]);
      assert.equal(unsubs(db).length, 1);
      assert.ok(unsubs(db)[0].startsWith("lgpd:"), "evento sem o endereço");
      db.close();
    } finally {
      if (saved.key === undefined) delete process.env.LGPD_FORGET_KEY;
      else process.env.LGPD_FORGET_KEY = saved.key;
      if (saved.path === undefined) delete process.env.LGPD_FORGET_LEDGER_PATH;
      else process.env.LGPD_FORGET_LEDGER_PATH = saved.path;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saída registrada sem evento não ganha unsub com a data de hoje", () => {
    const db = openDiariaSubscribersDb(":memory:");
    run(db, "10", [{ ...base, state: "cancelled" }]);
    db.prepare("DELETE FROM event WHERE type = 'unsub'").run();
    run(db, "11", [{ ...base, state: "cancelled" }]);
    assert.deepEqual(unsubs(db), []);
    db.close();
  });

  it("grafia nova inactive não desfaz o cancelamento; uma ativa desfaz", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const cancelled = { ...base, state: "cancelled" };
    run(db, "10", [cancelled]);
    run(db, "11", [cancelled, { ...plus, state: "inactive" }]);
    const [id] = findSubscriberIdsByEmail(db, base.email_address);
    assert.equal(getSubscriptionsForSubscriber(db, id)[0].status, "cancelled");
    run(db, "12", [cancelled, plus]);
    const [after] = getSubscriptionsForSubscriber(db, id);
    assert.equal(after.status, "active");
    assert.equal(after.exited_at, null);
    assert.equal(after.entered_at, base.created_at);
    db.close();
  });

  it("o agrupamento não depende da ordem do roster", () => {
    // Mesmo endereço com 2 ids (separados) e uma grafia a mais: processada
    // fora de ordem, ela entraria no 1º id antes de o 2º existir.
    const again = { ...base, id: 3, created_at: "2026-09-01T12:00:00.000Z" };
    const counts = [
      [base, again, plus],
      [base, plus, again],
      [plus, again, base],
    ].map((roster) => {
      const db = openDiariaSubscribersDb(":memory:");
      run(db, "10", roster);
      const n = getStoreCounts(db).subscribers;
      db.close();
      return n;
    });
    assert.deepEqual(counts, [3, 3, 3]);
  });

  it("com 2 candidatos canônicos, a grafia nova não escolhe entre eles", () => {
    const db = openDiariaSubscribersDb(":memory:");
    const a = ensureSubscriber(db, "kit", "1", base.email_address);
    const b = ensureSubscriber(db, "kit", "2", base.email_address);
    const c = ensureSubscriber(db, "kit", "3", plus.email_address);
    assert.equal(new Set([a, b, c]).size, 3);
    db.close();
  });

  it("fora do Gmail, +tag continua sendo outro endereço", () => {
    const db = openDiariaSubscribersDb(":memory:");
    ingestKitRoster(db, [
      makeSub({ id: 1, email_address: "leitor@example.com" }),
      makeSub({ id: 2, email_address: "leitor+b@example.com" }),
    ]);
    assert.equal(getStoreCounts(db).subscribers, 2);
    db.close();
  });
});
