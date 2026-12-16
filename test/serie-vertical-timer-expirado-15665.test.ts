import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { brtSlotIso, serieEpisodeOrderByAccount, serieTimerScheduledEntries } from "../scripts/lib/diaria/serie-vertical.ts";
import { MAX_FIRE_LATENESS_MS } from "../scripts/lib/linkedin-personal.ts";

const slot = brtSlotIso("261214", "12:00");
const base = {
  authorized: ["instagram", "linkedin_profile", "linkedin_page_repost"],
  timerDestinations: ["instagram", "linkedin_profile"],
  date: "261214",
  hhmm: "12:00",
};

describe("#15665 timer expirado não preenche ordem por conta", () => {
  it("conta antes do slot e até o limite inclusivo, mas não 1 ms depois", () => {
    for (const delta of [-1, 0, MAX_FIRE_LATENESS_MS]) {
      assert.equal(serieTimerScheduledEntries({ ...base, now: new Date(Date.parse(slot) + delta) }).length, 3);
    }
    assert.deepEqual(serieTimerScheduledEntries({ ...base, now: new Date(Date.parse(slot) + MAX_FIRE_LATENESS_MS + 1) }), []);
  });

  it("episódio 2 perdido em 261214 aparece faltando ao planejar o 3 em 261215", () => {
    const timer = serieTimerScheduledEntries({ ...base, now: new Date(brtSlotIso("261215", "09:00")) });
    const result = serieEpisodeOrderByAccount({
      episodio: 3,
      destinos: ["instagram"],
      plannedAt: brtSlotIso("261215", "17:30"),
      anteriores: [
        { episodio: 1, slugs: ["s-1"], entries: [{ destination: "instagram", status: "published", at: slot }] },
        { episodio: 2, slugs: ["s-2"], entries: [], timer },
      ],
    });
    assert.deepEqual(result.contas, [{ destino: "instagram", faltando: [2], depois: [] }]);
  });
});
