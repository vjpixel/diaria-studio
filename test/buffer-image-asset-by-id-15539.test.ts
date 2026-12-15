/**
 * #15539 — o `create_post` do conector Buffer (X e TikTok) só aceita imagem por
 * id de asset (`upload_asset` antes), como o vídeo (#15520). Os playbooks e os
 * `prep-*-posts` mandavam `{ image: { url } }`, recusado pelo servidor desde
 * 15/12/2026 (edição 261216). Guard de texto: o formato por URL não pode voltar
 * e o `upload_asset` precisa aparecer em cada lugar que monta `assets` de imagem.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");

const PLAYBOOKS = [
  [".claude", "agents", "orchestrator-stage-5.md"],
  [".claude", "skills", "diaria-mensal-apoiadores", "SKILL.md"],
  [".claude", "skills", "diaria-retro-semanal", "SKILL.md"],
];
const PREP_SCRIPTS = [
  ["scripts", "prep-twitter-posts.ts"],
  ["scripts", "prep-tiktok-posts.ts"],
  ["scripts", "prep-weekly-twitter.ts"],
];

// `image: { url` / `image: { url, metadata ...` mandado como asset do create_post.
const URL_ASSET = /image:\s*\{\s*url\b/;

for (const p of [...PLAYBOOKS, ...PREP_SCRIPTS]) {
  const rel = p.join("/");
  test(`#15539: ${rel} não manda imagem por url no create_post`, () => {
    const text = read(...p);
    assert.doesNotMatch(text, URL_ASSET);
    assert.match(text, /upload_asset/);
    assert.match(text, /image:\s*\{\s*id\b/);
  });
}

test("#15539: Stage 5 §5c-3b e §5c-3e pedem upload_asset antes do create_post", () => {
  const s = read(".claude", "agents", "orchestrator-stage-5.md");
  const x = s.slice(s.indexOf("**Passo 5c-3b:"), s.indexOf("**Passo 5c-3e:"));
  const tt = s.slice(s.indexOf("**Passo 5c-3e:"));
  assert.match(x, /upload_asset/);
  assert.match(x, /list_assets/);
  assert.match(x, /prefixo do conector varia/);
  assert.match(tt.slice(0, 2500), /upload_asset/);
  assert.match(tt.slice(0, 2500), /image:\s*\{\s*id\b/);
});
