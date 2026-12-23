import { it } from "node:test";
import assert from "node:assert/strict";
import { getGoogleGeminiHub } from "../scripts/lib/hubs/google-gemini.ts";

it("#13773: a síntese incorpora os arcos posteriores a julho, além da lista de fontes", () => {
  const hub = getGoogleGeminiHub();
  const prose = hub.sections.flatMap((s) => s.paragraphs).join(" ");
  for (const slug of [
    "google-lanca-dois-modelos-gemini-de-uma-vez",
    "google-vai-colocar-data-centers-no-espaco",
    "gemini-vira-colega-com-e-mail-e-agenda-proprios",
    "google-pode-usar-seus-dados-do-photos-para-direcionar",
    "google-paga-ate-12-salarios-para-quem-sair",
    "google-poe-o-gemini-4-hydrogen-na-sua-busca",
    "google-e-condenado-por-medicos-falsos-no-youtube",
  ]) {
    assert.ok(hub.sourceEditions.some((s) => s.url.endsWith(`/p/${slug}`)), slug);
    assert.ok(prose.includes(`/p/${slug}`), `fonte ausente da síntese: ${slug}`);
  }
  const launchFaq = hub.faq.find((f) => /Foram \d+ lançamentos/.test(f.answer));
  assert.match(launchFaq?.answer ?? "", /fora dessa contagem histórica/);
  assert.doesNotMatch(prose, /terceiro e último surto/);
  assert.match(prose, /não equivale a uma rede de data centers já em operação/);
  assert.match(prose, /não de um uso médico do Gemini/);
});
