/**
 * #15016 — dedup deixou passar, até o gate 4 da edição 261208, (1) um item do
 * RADAR com o mesmo fato do D1 de 261204 e (2) duas matérias do RADAR sobre a
 * mesma história da NSA. Títulos e URLs abaixo são os reais da edição.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  anchorOverlap,
  anchorAcronyms,
  storyAnchorTokens,
  urlSlugText,
} from "../scripts/lib/story-anchor-overlap.ts";
import { findPoolStoryTwice, findStoryTwice } from "../scripts/lib/story-twice-in-edition.ts";
import { checkPoolStoryTwice } from "../scripts/lib/invariant-checks/stage-1.ts";
import { checkStoryTwiceInEdition } from "../scripts/lib/invariant-checks/stage-4.ts";

// D1 de 261204 como publicado (título reescrito em português).
const D1_261204 = {
  label: "D1",
  title: "NSA e big techs alertam: a criptografia atual está em risco",
  url: "https://www.anthropic.com/news/joint-statement-post-quantum-cryptography",
};
// RADAR de 261208 que repetia o D1 de 261204.
const OPENAI_JOINT = {
  label: "RADAR",
  title: "Joint statement from OpenAI and Anthropic on recent advances in cryptography",
  url: "https://openai.com/index/joint-statement-recent-advances-cryptography",
};
// RADAR de 261208, mesma história da NSA em dois veículos.
const REUTERS_NSA = {
  label: "RADAR",
  title: "EXCLUSIVE: US NSA weighing restrictions on AI-powered cryptography work",
  url: "https://www.reuters.com/world/us-nsa-weighing-restrictions-ai-powered-cryptography-work-2026-12-06",
};
const AXIOS_NSA = {
  label: "RADAR",
  title: "Exclusive: The NSA's secret scramble to slow down AI",
  url: "https://www.axios.com/2026/12/06/ai-encryption-nsa-slow-down-models",
};
// Outros itens reais do RADAR de 261208, que NÃO são a mesma história.
const EXAME_GALLUP = {
  label: "RADAR",
  title: "O medo é perder a vaga para a IA. Mas 34% das empresas dizem que ela fez contratar mais",
  url: "https://exame.com/carreira/o-medo-e-perder-a-vaga-para-a-ia-mas-34-das-empresas-dizem-que-ela-fez-contratar-mais/",
};
const MIT_COMPRAS = {
  label: "RADAR",
  title: "A máquina aprendeu a comprar. E a escolher por nós",
  url: "https://mittechreview.com.br/a-maquina-aprendeu-a-comprar-e-a-escolher-por-nos/",
};
const EXAME_LINKEDIN = {
  label: "RADAR",
  title: "LinkedIn aperta o cerco contra posts de IA, mas textos automáticos continuam em alta na rede",
  url: "https://exame.com/inteligencia-artificial/linkedin-aperta-o-cerco-contra-posts-de-ia-mas-textos-automaticos-continuam-em-alta-na-rede/",
};

test("#15016: slug usa só o último segmento hifenizado do caminho, nunca o host", () => {
  assert.equal(urlSlugText(D1_261204.url), "joint-statement-post-quantum-cryptography");
  assert.equal(urlSlugText("https://g1.globo.com/economia/noticia/2026/12/05/mercado-derrete.ghtml"), "mercado-derrete");
  assert.equal(
    urlSlugText("https://blog.google/products-and-platforms/devices/googlebook/googlebook-built-in-intelligence/"),
    "googlebook-built-in-intelligence",
  );
  assert.equal(urlSlugText("https://example.com/123456"), "");
  assert.equal(urlSlugText("não é url"), "");
  assert.equal(urlSlugText(undefined), "");
});

test("#15016: tokens-âncora tiram empresa, IA e palavra de manchete; sinônimos PT/EN colapsam", () => {
  const t = storyAnchorTokens(OPENAI_JOINT);
  assert.ok(t.has("joint") && t.has("statement") && t.has("cryptography"));
  assert.ok(!t.has("openai") && !t.has("anthropic"));
  assert.ok(storyAnchorTokens(D1_261204).has("cryptography"), "criptografia → cryptography");
  assert.ok(storyAnchorTokens(AXIOS_NSA).has("cryptography"), "encryption (no slug) → cryptography");
  assert.ok(!storyAnchorTokens(AXIOS_NSA).has("exclusive"));
  assert.deepEqual([...anchorAcronyms(REUTERS_NSA.title)], ["nsa"]);
  assert.deepEqual([...anchorAcronyms(AXIOS_NSA.title)], ["nsa"], "possessivo NSA's");
  assert.deepEqual([...anchorAcronyms("EXCLUSIVE: CEO da OpenAI fala de AGI nos EUA")], []);
});

test("#15016 caso 1: RADAR OpenAI casa o D1 de 261204 (título em PT) pelo slug", () => {
  const m = anchorOverlap(OPENAI_JOINT, D1_261204);
  assert.ok(m);
  assert.deepEqual(m.shared, ["cryptography", "joint", "statement"]);

  const w = findStoryTwice([], [OPENAI_JOINT], [{ ...D1_261204, aammdd: "261204", highlight: true }]);
  assert.equal(w.length, 1);
  assert.equal(w[0].scope, "past");
  assert.equal(w[0].item_url, OPENAI_JOINT.url);
  assert.equal(w[0].matched_edition, "261204");
  assert.equal(w[0].matched_url, D1_261204.url);
  assert.match(w[0].signal, /termos em comum: cryptography, joint, statement/);
});

test("#15016 caso 1: item de seção passado não conta, só destaque passado", () => {
  const w = findStoryTwice([], [OPENAI_JOINT], [{ ...D1_261204, label: "RADAR", aammdd: "261204", highlight: false }]);
  assert.deepEqual(w, []);
});

test("#15016 caso 2: Reuters × Axios sobre a NSA no mesmo RADAR (sigla de 3 letras)", () => {
  const m = anchorOverlap(AXIOS_NSA, REUTERS_NSA);
  assert.ok(m);
  assert.deepEqual(m.acronyms, ["nsa"]);
  const w = findPoolStoryTwice([REUTERS_NSA, AXIOS_NSA]);
  assert.equal(w.length, 1);
  assert.equal(w[0].item_url, AXIOS_NSA.url);
  assert.equal(w[0].matched_url, REUTERS_NSA.url);
  assert.match(w[0].signal, /nsa/);
});

test("#15016: o resto do RADAR real de 261208 não gera aviso (baixo falso positivo)", () => {
  const radar = [EXAME_GALLUP, OPENAI_JOINT, MIT_COMPRAS, EXAME_LINKEDIN, REUTERS_NSA];
  // Sem Axios: a única dupla interna seria NSA; OpenAI × Reuters dividem só “cryptography”.
  assert.deepEqual(findPoolStoryTwice(radar), []);
  // Contra o D1 passado casam o OpenAI (3 termos) e o Reuters (NSA + criptografia,
  // desdobramento da mesma história 4 dias depois); o editor cortou os dois no
  // gate 4 de 261208. Exame, MIT e LinkedIn ficam limpos.
  const w = findStoryTwice([], radar, [{ ...D1_261204, aammdd: "261204", highlight: true }]);
  assert.deepEqual(w.map((x) => x.item_url), [OPENAI_JOINT.url, REUTERS_NSA.url]);
});

test("#15016: sem sinal suficiente não casa (2 termos sem sigla; empresa sozinha; cargo)", () => {
  // 2 termos comuns, nenhuma sigla-âncora.
  assert.equal(
    anchorOverlap(
      { title: "Googlebook: The laptop your Android phone has been waiting for", url: "https://blog.google/x/googlebook-laptop/" },
      { title: "Seu próximo laptop vai antecipar o que você precisa?", url: "https://blog.google/y/googlebook-built-in-intelligence/" },
    ),
    null,
  );
  // Medição no acervo: “CEO” não ancora (Jensen Huang deixa a NVIDIA × CEO admite caso).
  assert.equal(
    anchorOverlap(
      { title: "Jensen Huang deixa a NVIDIA após 33 anos", url: "https://nvidianews.nvidia.com/news/nvidia-announces-ceo-transition" },
      { title: "Nvidia: CEO admite caso com suposta espiã", url: "https://www.cnbc.com/2026/11/08/jensen-huang-nvidia-china-spy-congress.html" },
    ),
    null,
  );
  // Mesma empresa, histórias diferentes.
  assert.equal(
    anchorOverlap(
      { title: "OpenAI launches new AI model for coding", url: "https://openai.com/index/new-coding-model" },
      { title: "OpenAI announces new AI chip partnership", url: "https://openai.com/index/new-chip-partnership" },
    ),
    null,
  );
});

test("#15016: armado no fluxo real — invariantes do Stage 1 (01-approved.json) e do Stage 4 (02-reviewed.md)", () => {
  const root = mkdtempSync(join(tmpdir(), "anchor-15016-"));
  try {
    const past = join(root, "2612", "261204");
    const cur = join(root, "2612", "261208");
    mkdirSync(past, { recursive: true });
    mkdirSync(join(cur, "_internal"), { recursive: true });
    writeFileSync(
      join(past, "02-reviewed.md"),
      `**DESTAQUE 1 | 🔐 SEGURANÇA**\n\n**[${D1_261204.title}](${D1_261204.url})**\n\nOito empresas assinaram uma declaração conjunta.\n\nPor que isso importa:\n\nA troca chega aos seus dados.\n\n---\n`,
    );
    const radar = [EXAME_GALLUP, OPENAI_JOINT, MIT_COMPRAS, REUTERS_NSA, AXIOS_NSA];
    writeFileSync(join(cur, "_internal", "01-approved.json"), JSON.stringify({ highlights: [], radar }));
    writeFileSync(
      join(cur, "02-reviewed.md"),
      `**📡 RADAR**\n\n${radar.map((r) => `**[${r.title}](${r.url})**  \nDescrição.`).join("\n\n")}\n\n---\n`,
    );

    const s1 = checkPoolStoryTwice(cur);
    assert.equal(s1.length, 1, s1.map((v) => v.message).join("\n"));
    assert.match(s1[0].message, /axios\.com/);
    assert.match(s1[0].message, /reuters\.com/);

    const s4 = checkStoryTwiceInEdition(cur, root);
    assert.equal(s4.length, 3, s4.map((v) => v.message).join("\n"));
    assert.ok(s4.every((v) => v.severity === "warning" && v.rule === "story-twice-in-edition"));
    assert.ok(s4.some((v) => v.message.includes(OPENAI_JOINT.url) && v.message.includes("261204")));
    // Aviso intra cita o item (URL) e o par pelo título.
    assert.ok(s4.some((v) => v.message.includes(AXIOS_NSA.url) && v.message.includes(REUTERS_NSA.title)));
    assert.ok(s4.some((v) => v.message.startsWith("🚨 Mesma história de edição recente: [RADAR] “EXCLUSIVE")));
    assert.ok(!s4.some((v) => /exame\.com|mittechreview/.test(v.message)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
