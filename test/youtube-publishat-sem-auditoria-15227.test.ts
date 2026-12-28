/**
 * test/youtube-publishat-sem-auditoria-15227.test.ts (#15227)
 *
 * Regressão: o `publishAt` funciona pela API sem a auditoria do YouTube
 * (vídeo `2CIYCzVtzz4`, 24/12/2026). A premissa antiga derrubava o
 * agendamento do plano. O limite do agendado é o 1º que leva o link: a
 * newsletter sai antes do post do D1.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  YOUTUBE_API_PROJECT_AUDITED,
  resolveEffectiveVisibility,
  resolveYouTubeSchedule,
} from "../scripts/lib/diaria/youtube-video.ts";
import { videoLinkEligibility } from "../scripts/lib/diaria/youtube-video-link-gate.ts";

const SEND = new Date("2026-12-29T09:00:00Z"); // 06:00 BRT
const SLOT = new Date("2026-12-29T21:00:00Z"); // 18:00 BRT

describe("publishAt sem auditoria (#15227)", () => {
  it("o default mantém o agendamento pedido", () => {
    assert.equal(YOUTUBE_API_PROJECT_AUDITED, true);
    const s = resolveYouTubeSchedule("261229", new Date("2026-12-28T23:00:00Z"));
    assert.deepEqual(resolveEffectiveVisibility(s), {
      privacyStatus: "private",
      publishAt: "2026-12-29T09:00:00.000Z",
      auditBlocked: false,
    });
  });

  const at = (publishAt: string, d1SlotAt: Date | null = SLOT, newsletterSendAt: Date | null = SEND) =>
    videoLinkEligibility({ state: "scheduled", publishAt, d1SlotAt, newsletterSendAt });

  it("agendado até o envio da newsletter passa sem aviso", () => {
    const v = at("2026-12-29T09:00:00Z");
    assert.equal(v.ok, true);
    assert.equal(v.ok && v.warning, undefined);
  });

  it("entre o envio da newsletter e o post do D1 recusa", () => {
    const v = at("2026-12-29T15:00:00Z");
    assert.equal(v.ok, false);
    assert.match(v.reason, /DEPOIS do envio da newsletter/);
  });

  it("o post do D1 limita quando vem antes do envio", () => {
    const v = at("2026-12-29T08:30:00Z", new Date("2026-12-29T08:00:00Z"));
    assert.equal(v.ok, false);
    assert.match(v.reason, /DEPOIS do post do D1/);
  });

  it("com um só horário conhecido vale ele; sem nenhum, recusa", () => {
    assert.equal(at("2026-12-29T09:00:00Z", null).ok, true);
    assert.equal(at("2026-12-29T15:00:00Z", SLOT, null).ok, true);
    assert.equal(at("2026-12-29T09:00:00Z", null, null).ok, false);
  });
});
