/**
 * #15245: editar `captions` (ou título/gancho) à mão no `corte.json` derruba a
 * validade do "pode publicar" na conferência do timer e do filho dele.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withCortePublishAuthorization, type CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import { corteRunAuthorizationError } from "../scripts/publish-shorts/corte.ts";
import { corteAlarmVariant } from "../scripts/shorts-corte-timer.ts";

const BASE: CorteSpec = { slug: "corte-extra", date: "261103", hhmm: "08:00", title: "Título", hook: "Gancho.", video: "corte-corte-extra.mp4", captions: { instagram: "aprovada" } };
const CONTENT = { video_sha256: "a".repeat(64), cover_sha256: null };
const approved = withCortePublishAuthorization(BASE, ["instagram"], CONTENT, "2026-11-02T20:00:00.000Z").spec;

describe("corte: texto editado à mão depois do 'pode publicar' (#15245)", () => {
  it("o aprovado passa", () => {
    assert.equal(corteRunAuthorizationError(approved, ["instagram"], CONTENT), null);
  });

  it("captions, título, gancho e collabs editados à mão são recusados", () => {
    const edits: Partial<CorteSpec>[] = [{ captions: { instagram: "outra" } }, { captions: undefined }, { title: "Outro" }, { hook: "Outro." }, { instagram_collaborators: ["x"] }];
    for (const edit of edits) {
      assert.equal(corteRunAuthorizationError({ ...approved, ...edit }, ["instagram"], CONTENT)?.refused, "content-changed", JSON.stringify(edit));
    }
  });

  it("texto novo gera alarme novo; novo 'pode publicar' libera", () => {
    const edited = { ...approved, captions: { instagram: "outra" } };
    assert.notEqual(corteAlarmVariant("content-changed", edited, CONTENT), corteAlarmVariant("content-changed", approved, CONTENT));
    const again = withCortePublishAuthorization(edited, ["instagram"], CONTENT, "2026-11-02T21:00:00.000Z");
    assert.equal(again.changed, true);
    assert.equal(corteRunAuthorizationError(again.spec, ["instagram"], CONTENT), null);
  });

  it("autorização anterior ao #15245 (sem text_sha256) segue valendo", () => {
    const legacy = { ...approved, publish_confirmed_content: CONTENT };
    assert.equal(corteRunAuthorizationError(legacy, ["instagram"], CONTENT), null);
    // reconfirmar grava o hash que faltava
    const again = withCortePublishAuthorization(legacy, ["instagram"], CONTENT, "2026-11-02T21:00:00.000Z");
    assert.equal(again.changed, true);
    assert.ok(again.spec.publish_confirmed_content?.text_sha256);
  });
});
