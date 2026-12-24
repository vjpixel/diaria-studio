/**
 * #14533 — a votação de tema continua depois do fim do Artigo Especial: a copy
 * ao leitor fala do tema do mês (Manual de Bolso e Hora Prática), nunca do
 * "próximo Artigo Especial".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildVotoBox, validateVotoCopy } from "../scripts/update-voto-tema-box.ts";
import { renderVotoTemaEmailHtml } from "../scripts/publish-voto-tema-kit.ts";
import { renderConviteApoioPage } from "../workers/artigos/src/voto-tema-page.ts";
import { apurar, type BallotTema } from "../workers/artigos/src/voto-tema-core.ts";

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
