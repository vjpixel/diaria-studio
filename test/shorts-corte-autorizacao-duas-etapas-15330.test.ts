/**
 * test/shorts-corte-autorizacao-duas-etapas-15330.test.ts (#15330)
 *
 * Depois do #15322, o "pode publicar" com `--only x` grava mesmo com o vídeo
 * próprio do tiktok ausente, e a impressão digital aprovada fica sem a chave
 * do tiktok. O 2º "pode publicar" (`--only tiktok`, com o mp4 já chegado)
 * comparava o conteúdo sem escopo: a chave nova do tiktok virava "mudou" e o
 * `x` autorizado antes caía como `content`. Sem rede e sem publicar nada.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CORTE_SPEC_FILE,
  corteAuthorizedDestinations,
  corteRevokedDestinations,
  parseCorteSpec,
  withCortePublishAuthorization,
  withoutCortePublishAuthorization,
  type CorteSpec,
} from "../scripts/lib/diaria/short-corte.ts";
import { recordCortePublishAuthorization, withoutMissingDestinationVideos } from "../scripts/publish-shorts/corte.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const T1 = "2026-12-11T20:00:00.000Z";
const T2 = "2026-12-11T20:10:00.000Z";
const T3 = "2026-12-11T20:20:00.000Z";
const BASE: CorteSpec = {
  slug: "ia-em-1-minuto-3",
  date: "261212",
  hhmm: "18:00",
  title: "IA em 1 minuto #3",
  hook: "Gancho.",
  video: "main.mp4",
  videos: { x: "x.mp4", tiktok: "tt.mp4" },
};
const KNOWN = new Set(["x", "tiktok", "instagram"]);
const MAIN = { video_sha256: sha("main"), cover_sha256: null };
const semTiktok = withoutMissingDestinationVideos({ ...MAIN, videos_sha256: { x: sha("x"), tiktok: null } });
const comTiktok = { ...MAIN, videos_sha256: { x: sha("x"), tiktok: sha("tt") } };

describe("#15330 'pode publicar' em duas etapas com --only", () => {
  const step1 = withCortePublishAuthorization(BASE, ["x"], semTiktok, T1).spec;

  it("pré-condição: a 1ª autorização não tem a chave do tiktok", () => {
    assert.deepEqual(corteAuthorizedDestinations(step1), ["x"]);
    assert.deepEqual(step1.publish_confirmed_content?.videos_sha256, { x: sha("x") });
  });

  it("a 2ª (--only tiktok, mp4 chegou) soma o tiktok e mantém o x autorizado", () => {
    const r = withCortePublishAuthorization(step1, ["tiktok"], comTiktok, T2);
    assert.equal(r.changed, true);
    assert.deepEqual(corteAuthorizedDestinations(r.spec), ["x", "tiktok"]);
    assert.deepEqual(corteRevokedDestinations(r.spec), [], "o x não pode cair como content");
    assert.equal(r.spec.publish_revoked_reason_kind, undefined);
    assert.deepEqual(r.spec.publish_confirmed_content?.videos_sha256, { x: sha("x"), tiktok: sha("tt") });
  });

  it("trocar o vídeo do x (já autorizado) ainda derruba o x como content", () => {
    const xNovo = { ...MAIN, videos_sha256: { x: sha("x-v2"), tiktok: sha("tt") } };
    const r = withCortePublishAuthorization(step1, ["tiktok"], xNovo, T2);
    assert.deepEqual(corteAuthorizedDestinations(r.spec), ["tiktok"]);
    assert.deepEqual(corteRevokedDestinations(r.spec), ["x"]);
    assert.equal(r.spec.publish_revoked_reason_kind, "content");
  });

  it("o x que perde o vídeo próprio depois do 'pode publicar' também cai como content", () => {
    const xSemProprio = { ...MAIN, videos_sha256: { tiktok: sha("tt") } };
    const r = withCortePublishAuthorization(step1, ["tiktok"], xSemProprio, T2);
    assert.deepEqual(corteRevokedDestinations(r.spec), ["x"]);
    assert.equal(r.spec.publish_revoked_reason_kind, "content");
  });

  it("vídeo comum trocado não derruba o x, que tem vídeo próprio (#15668)", () => {
    // #15607/#15668: o x publica o vídeo próprio, nunca o comum.
    const r = withCortePublishAuthorization(step1, ["tiktok"], { ...comTiktok, video_sha256: sha("main-v2") }, T2);
    assert.deepEqual(corteRevokedDestinations(r.spec), []);
    assert.deepEqual(corteAuthorizedDestinations(r.spec), ["x", "tiktok"]);
  });

  it("vídeo comum trocado derruba o destino autorizado sem vídeo próprio (#15668)", () => {
    const withIg = withCortePublishAuthorization(BASE, ["x", "instagram"], comTiktok, T1).spec;
    const r = withCortePublishAuthorization(withIg, ["tiktok"], { ...comTiktok, video_sha256: sha("main-v2") }, T2);
    assert.deepEqual(corteRevokedDestinations(r.spec).sort(), ["instagram", "x"], "o escopo misto (x com, instagram sem vídeo próprio) segue conferindo o vídeo comum");
    assert.equal(r.spec.publish_revoked_reason_kind, "content");
  });

  it("recordCortePublishAuthorization de ponta a ponta: --only x sem o mp4 do tiktok, depois --only tiktok", () => {
    const dir = mkdtempSync(join(tmpdir(), "corte-15330-"));
    try {
      writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(BASE, null, 2) + "\n");
      const log: string[] = [];
      recordCortePublishAuthorization(dir, "x", KNOWN, { ...MAIN, videos_sha256: { x: sha("x"), tiktok: null } }, T1, (l) => log.push(l));
      recordCortePublishAuthorization(dir, "tiktok", KNOWN, comTiktok, T2, (l) => log.push(l));
      const spec = parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), "corte.json");
      assert.deepEqual(corteAuthorizedDestinations(spec), ["x", "tiktok"]);
      assert.deepEqual(corteRevokedDestinations(spec), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("withoutCortePublishAuthorization: queda plan sobre queda plan não vira content pela chave nova do tiktok", () => {
    // x derrubado por plano com a impressão digital sem o tiktok; depois o tiktok é autorizado
    // (com o mp4 dele) e o plano muda de novo.
    const fell = withoutCortePublishAuthorization(step1, T2, "plan").spec;
    assert.deepEqual(corteRevokedDestinations(fell), ["x"]);
    const regranted = withCortePublishAuthorization(fell, ["tiktok"], comTiktok, T2).spec;
    assert.deepEqual(corteAuthorizedDestinations(regranted), ["tiktok"]);
    assert.equal(regranted.publish_revoked_reason_kind, "plan");
    const second = withoutCortePublishAuthorization(regranted, T3, "plan").spec;
    assert.deepEqual(corteRevokedDestinations(second), ["x", "tiktok"]);
    assert.equal(second.publish_revoked_reason_kind, "plan", "o vídeo do x é o mesmo nas duas impressões digitais");
  });

  it("withoutCortePublishAuthorization: o vídeo do destino já derrubado que mudou ainda torna o registro content", () => {
    const fell = withoutCortePublishAuthorization(step1, T2, "plan").spec;
    const xNovo = { ...MAIN, videos_sha256: { x: sha("x-v2"), tiktok: sha("tt") } };
    const regranted = withCortePublishAuthorization(fell, ["tiktok"], xNovo, T2).spec;
    const second = withoutCortePublishAuthorization(regranted, T3, "plan").spec;
    assert.equal(second.publish_revoked_reason_kind, "content");
  });
});
