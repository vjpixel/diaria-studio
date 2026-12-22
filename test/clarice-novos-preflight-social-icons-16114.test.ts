import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzePreviewHtml, isKnownStaticImageUrl } from "../scripts/lib/clarice-novos-preflight.ts";

const ICONS = ["linkedin", "instagram", "facebook", "x", "threads", "youtube", "tiktok"].map(
  (n) => `<img src="https://diar.ia.br/icons/social/${n}.png" alt="${n}">`,
);
const KV = '<img src="https://diar.ia.br/img/img-2611-d1.jpg" alt="d1">';

test("#16114: ícones sociais de diar.ia.br/icons/social/ não contam como fora do KV", () => {
  const a = analyzePreviewHtml(`<html>${KV}${ICONS.join("")}</html>`);
  assert.equal(a.images.total, 8);
  assert.deepEqual(a.images.nonKv, []);
});

test("#16114: outra imagem fora do KV segue reprovada, ao lado dos ícones", () => {
  const stray = "https://drive.google.com/uc?id=abc";
  const a = analyzePreviewHtml(`${KV}${ICONS.join("")}<img src="${stray}">`);
  assert.deepEqual(a.images.nonKv, [stray]);
});

test("#16114: só o caminho exato de ícones social é conhecido", () => {
  assert.equal(isKnownStaticImageUrl("https://diar.ia.br/icons/social/x.png"), true);
  assert.equal(isKnownStaticImageUrl("https://diar.ia.br/icons/outro/x.png"), false);
  assert.equal(isKnownStaticImageUrl("https://evil.example/icons/social/x.png"), false);
  assert.equal(isKnownStaticImageUrl("https://diar.ia.br/icons/social/../x.png"), false);
  assert.equal(isKnownStaticImageUrl("http://diar.ia.br/icons/social/x.png"), false);
});
