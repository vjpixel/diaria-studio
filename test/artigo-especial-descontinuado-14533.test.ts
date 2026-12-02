/**
 * test/artigo-especial-descontinuado-14533.test.ts (#14533)
 *
 * O Artigo Especial saiu dos níveis de apoio em 01/12/2026. Trava:
 *  1. os scripts que produzem/divulgam artigo NOVO recusam com exit 2 sem
 *     `--forcar-descontinuado` (e o `--unpin` do box segue livre);
 *  2. a votação de tema continua, mas a copy ao leitor fala do tema do mês
 *     (Manual de Bolso e Hora Prática), nunca do "próximo Artigo Especial".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import {
  ARTIGO_ESPECIAL_DESCONTINUADO_FLAG,
  artigoEspecialDescontinuadoBlock,
} from "../scripts/lib/artigo-especial-descontinuado.ts";
import { buildVotoBox, validateVotoCopy } from "../scripts/update-voto-tema-box.ts";
import { renderVotoTemaEmailHtml } from "../scripts/publish-voto-tema-kit.ts";
import { renderConviteApoioPage } from "../workers/artigos/src/voto-tema-page.ts";
import { apurar, type BallotTema } from "../workers/artigos/src/voto-tema-core.ts";

const ROOT = resolve(import.meta.dirname, "..");

function runScript(script: string, args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", resolve(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    // Sem credenciais: se o guard falhar, o script cai num erro de config
    // (exit 1), nunca numa chamada de rede real.
    env: { ...process.env, KIT_API_KEY: "", KIT_API_SECRET: "", LINKEDIN_ACCESS_TOKEN: "" },
    timeout: 60_000,
  });
}

test("guard recusa sem a flag e libera com --forcar-descontinuado", () => {
  const block = artigoEspecialDescontinuadoBlock("x", ["--push"]);
  assert.ok(block);
  assert.match(block, /descontinuado em 2026-12-01/);
  assert.match(block, /#14533/);
  assert.equal(artigoEspecialDescontinuadoBlock("x", ["--push", `--${ARTIGO_ESPECIAL_DESCONTINUADO_FLAG}`]), null);
});

for (const [script, args] of [
  ["sync-apoio-especial-tag-kit.ts", ["--push"]],
  ["publish-artigo-especial-kit.ts", ["--ano", "2026", "--slug", "x", "--dry-run"]],
  ["publish-artigo-especial-linkedin.ts", ["--dir", "data/artigo-especial/2026-x", "--dry-run"]],
  ["update-artigo-especial-box.ts", ["--titulo", "T", "--gancho", "G", "--mes", "Dezembro", "--dry-run"]],
] as const) {
  test(`${script} sai com exit 2 e cita o #14533`, () => {
    const r = runScript(script, [...args]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /descontinuado/);
    assert.match(r.stderr, /#14533/);
  });
}

test("update-artigo-especial-box --unpin não passa pelo guard", () => {
  const r = runScript("update-artigo-especial-box.ts", [
    "--titulo", "T", "--gancho", "G", "--mes", "Dezembro", "--unpin", "--dry-run",
    "--config", "test/fixtures/__inexistente-14533.json",
  ]);
  assert.doesNotMatch(r.stderr, /descontinuado/);
});

const input = {
  titulo: "Escolha",
  prazo: "2099-11-27T23:59:00-03:00",
  opcoes: [
    { n: 1, titulo: "Trabalho e IA", descricao: "A" },
    { n: 2, titulo: "Educação", descricao: "B" },
  ],
};

test("caixa da votação fala do tema do mês, não do Artigo Especial", () => {
  const box = buildVotoBox("9912", input);
  validateVotoCopy(box, input);
  assert.match(box, /tema do mês/);
  assert.match(box, /Manual de Bolso e a Hora Prática/);
  assert.doesNotMatch(box, /Artigo Especial/);
});

test("e-mail e página da votação falam do tema do mês, não do Artigo Especial", () => {
  const ballot = { ciclo: "9912", ...input, eleitores: [] } as unknown as BallotTema;
  const html = renderVotoTemaEmailHtml("9912", ballot);
  assert.match(html, /tema do mês, que vira o Manual de Bolso e a Hora Prática/);
  assert.doesNotMatch(html, /Artigo Especial/);
  const page = renderConviteApoioPage(ballot, apurar(ballot, []));
  assert.doesNotMatch(page, /Artigos? Especia(l|is)/);
});
