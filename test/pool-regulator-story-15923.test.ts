import { test } from "node:test";
import assert from "node:assert/strict";
import { findPoolStoryTwice, findStoryTwice } from "../scripts/lib/story-twice-in-edition.ts";

// Par real da edição 261218 (#15923). Títulos e URLs são os reportados na issue.
// ATENÇÃO: os resumos são PLAUSÍVEIS (construídos), porque o 02-reviewed.md real
// não está disponível neste worktree; seguem o formato das descrições do RADAR
// (português, curtas) e citam o acordo com a FTC como a história real.
const oficial = {
  label: "RADAR",
  title: "Providing schools and parents controls for AI products",
  url: "https://blog.google/products-and-platforms/products/education/ai-products-controls/",
  summary: "O Google lançou controles para escolas e pais desligarem recursos de IA na busca, depois do acordo com a FTC.",
};
const imprensa = {
  label: "RADAR",
  title: "Google reverses course on AI search features in schools under pressure from the feds",
  url: "https://www.chalkbeat.org/2026/12/16/google-settles-ftc-probe-lets-schools-opt-out-of-ai-search",
  summary: "Pressionado pela FTC, o Google recuou e deixa as escolas desativarem os recursos de busca com IA, em acordo com o regulador.",
};

test("#15923: par oficial x imprensa da 261218 avisa nos dois sentidos", () => {
  for (const pool of [[oficial, imprensa], [imprensa, oficial]]) {
    const w = findPoolStoryTwice(pool);
    assert.equal(w.length, 1);
    assert.match(w[0].signal, /empresa \+ órgão regulador/);
    assert.match(w[0].signal, /google, ftc/);
  }
  assert.equal(findStoryTwice([], [oficial, imprensa]).length, 1);
});

test("#15923: sem o resumo o par não casa (resumo é a evidência)", () => {
  const w = findPoolStoryTwice([{ ...oficial, summary: undefined }, { ...imprensa, summary: undefined }]);
  assert.equal(w.length, 0);
});

test("#15923: falsos positivos — outra empresa, outro assunto, outro regulador, formatos excluídos", () => {
  // Mesma empresa e regulador, assunto diferente (antitruste de anúncios).
  const antitruste = {
    label: "RADAR",
    title: "FTC sues over ad tech dominance",
    url: "https://www.reuters.com/technology/ftc-sues-google-ad-tech-2026-12-16/",
    summary: "A FTC abriu processo contra o Google por domínio no mercado de anúncios digitais.",
  };
  assert.equal(findPoolStoryTwice([oficial, antitruste]).length, 0);
  // Outra empresa no mesmo assunto.
  const msft = { ...imprensa, title: "Microsoft lets schools opt out of Copilot", url: "https://www.chalkbeat.org/2026/12/16/microsoft-copilot-schools" };
  assert.equal(findPoolStoryTwice([oficial, msft]).length, 0);
  // Outro regulador (DOJ) no lugar da FTC.
  const doj = { ...imprensa, summary: imprensa.summary.replace(/FTC/g, "DOJ"), url: "https://www.chalkbeat.org/2026/12/16/google-doj-schools" };
  assert.equal(findPoolStoryTwice([oficial, doj]).length, 0);
  for (const label of ["USE MELHOR", "VÍDEO", "PESQUISA"]) {
    assert.equal(findPoolStoryTwice([oficial, { ...imprensa, label }]).length, 0);
  }
  assert.equal(findPoolStoryTwice([oficial, { ...imprensa, url: oficial.url }]).length, 0);
});
