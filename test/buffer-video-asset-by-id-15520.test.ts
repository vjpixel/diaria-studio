/**
 * #15520 — o `create_post` do conector Buffer só aceita vídeo por id de asset
 * (`upload_asset` antes). O Passo B5b do playbook e o `detail` do plano de
 * publish-shorts mandavam `{ video: { url } }`, que o schema atual recusa.
 * Guard de texto: o formato por URL não pode voltar, e o `upload_asset`
 * precisa aparecer nos dois lugares.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const playbook = readFileSync(
  join(root, ".claude", "skills", "diaria-publica", "reference", "vertical-depois-do-stage6.md"),
  "utf8",
);
const planTs = readFileSync(join(root, "scripts", "publish-shorts", "plan.ts"), "utf8");

const URL_ASSET = /video:\s*\{\s*url\b/;

test("#15520: playbook B5b não manda mais o vídeo por url no create_post", () => {
  assert.doesNotMatch(playbook, URL_ASSET);
  assert.match(playbook, /upload_asset/);
  assert.match(playbook, /video:\s*\{\s*id\b/);
});

test("#15520: detail do plano (X e TikTok) pede upload_asset e asset por id", () => {
  assert.doesNotMatch(planTs, URL_ASSET);
  const uploads = planTs.match(/Buffer upload_asset com results\[\]\.buffer\.videoUrl/g) ?? [];
  assert.equal(uploads.length, 2, "X e TikTok precisam do upload_asset no detail");
});
