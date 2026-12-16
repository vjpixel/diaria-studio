/**
 * test/serie-vertical-ordem-failed-15813.test.ts (#15813)
 *
 * Entrada `failed` no registro do episódio anterior (corte vencido que não
 * ficou público, #15738, ou falha gravada pelo publicador) não conta como
 * presente na conta na ordem por conta (#15649).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { brtSlotIso, serieEpisodeOrderByAccount } from "../scripts/lib/diaria/serie-vertical.ts";

const planned = brtSlotIso("261216", "12:00");
const ok = { destination: "youtube_shorts", status: "published", at: "2026-12-14T15:00:00Z" };

describe("#15813 ordem por conta ignora entrada failed", () => {
  it("episódio anterior failed no destino vira faltando", () => {
    const r = serieEpisodeOrderByAccount({
      episodio: 3,
      destinos: ["youtube_shorts"],
      plannedAt: planned,
      anteriores: [
        { episodio: 1, slugs: ["s-1"], entries: [ok] },
        { episodio: 2, slugs: ["s-2"], entries: [{ destination: "youtube_shorts", status: "failed", at: "2026-12-15T15:00:00Z" }] },
      ],
    });
    assert.deepEqual(r.contas, [{ destino: "youtube_shorts", faltando: [2], depois: [] }]);
    assert.match(r.avisos[0], /#2/);
  });
  it("failed + published no mesmo destino: o published conta", () => {
    const r = serieEpisodeOrderByAccount({
      episodio: 2,
      destinos: ["youtube_shorts"],
      plannedAt: planned,
      anteriores: [{ episodio: 1, slugs: ["s-1"], entries: [{ destination: "youtube_shorts", status: "failed", at: "2026-12-14T10:00:00Z" }, ok] }],
    });
    assert.deepEqual(r.contas, []);
  });
  it("failed não é resgatado pelo timer autorizado (o timer já rodou)", () => {
    const r = serieEpisodeOrderByAccount({
      episodio: 2,
      destinos: ["youtube_shorts"],
      plannedAt: planned,
      anteriores: [
        {
          episodio: 1,
          slugs: ["s-1"],
          entries: [{ destination: "youtube_shorts", status: "failed", at: "2026-12-14T10:00:00Z" }],
          timer: [{ destination: "youtube_shorts", status: "timer_authorized", scheduled_at: brtSlotIso("261214", "12:00") }],
        },
      ],
    });
    assert.deepEqual(r.contas, [{ destino: "youtube_shorts", faltando: [1], depois: [] }]);
  });
  it("failed em outro destino não afeta este", () => {
    const r = serieEpisodeOrderByAccount({
      episodio: 2,
      destinos: ["youtube_shorts"],
      plannedAt: planned,
      anteriores: [{ episodio: 1, slugs: ["s-1"], entries: [ok, { destination: "instagram", status: "failed" }] }],
    });
    assert.deepEqual(r.contas, []);
  });
});
