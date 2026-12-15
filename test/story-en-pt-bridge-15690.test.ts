/**
 * #15690 — o dedup deixou passar, na edição 261216, (1) um item do RADAR (TechCrunch, EN)
 * que repetia o D3 de 261215 (CNN Brasil, PT) e (2) o mesmo recurso do Claude (widgets)
 * em LANÇAMENTOS (claude.com, EN) e no RADAR (Canaltech, PT). Títulos, URLs e resumos
 * abaixo são os reais das duas edições.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeOverlap, storyOverlapSignal, titleLanguage } from "../scripts/lib/story-anchor-overlap.ts";
import { findPoolStoryTwice, findStoryTwice } from "../scripts/lib/story-twice-in-edition.ts";
import { findFactRecurrences } from "../scripts/lib/fact-recurrence.ts";
import { checkStoryTwiceInEdition } from "../scripts/lib/invariant-checks/stage-4.ts";

// D3 de 261215, como publicado.
const D3_261215 = {
  label: "D3",
  title: "Falha da Microsoft abriu 80 sites dos EUA a hackers",
  url: "https://www.cnnbrasil.com.br/internacional/hackers-usaram-ia-para-atacar-80-sites-do-governo-dos-eua-diz-apuracao/",
  summary:
    "Uma falha revelada pela Microsoft virou porta de entrada para hackers \"de língua chinesa\" comprometerem mais de 80 sites do governo americano em horas, segundo a Infrawatch, empresa britânica de cibersegurança. Os afetados incluem sete órgãos federais, tribunais federais, dez órgãos estaduais e 45 entidades municipais.",
};
// RADAR de 261216.
const TECHCRUNCH = {
  label: "RADAR",
  title: "A fresh wave of AI-led hacks hit dozens of US government websites",
  url: "https://techcrunch.com/2026/12/14/a-fresh-wave-of-ai-led-hacks-hit-dozens-of-u-s-government-websites",
  summary:
    "Uma falha de segurança recém-descoberta em servidores web da Microsoft deixa hackers invadirem com facilidade domínios e sites vulneráveis do governo dos EUA.",
};
const WIDGETS_LANC = {
  label: "LANÇAMENTOS",
  title: "Make your own phone widgets with Claude",
  url: "https://claude.com/resources/articles/make-widgets",
  summary:
    "A Anthropic liberou em beta, nos planos Pro, Max e Ultra, a criação de widgets para a tela inicial de iPhone, iPad e Android a partir de um pedido ao Claude. Eles atualizam a cada 15 a 60 minutos e consomem o limite de uso do plano.",
};
const WIDGETS_RADAR = {
  label: "RADAR",
  title: "Claude agora consegue criar widgets para a tela inicial do seu celular",
  url: "https://canaltech.com.br/apps/claude-agora-consegue-criar-widgets-para-a-tela-inicial-do-seu-celular/",
  summary:
    "O Canaltech testou o recurso em beta para assinantes pagos e mostra o passo a passo no Android e no iOS. O widget funciona com o app fechado, mas cada atualização consome o limite da conta.",
};
// Itens reais sem relação com os dois casos.
const SKYDIVE_USE = {
  label: "USE MELHOR",
  title: "ChatGPT para analisar currículos: pode? Limites e cuidados",
  url: "https://www.reachr.com.br/blog/chatgpt-para-analisar-curriculos",
  summary: "Guia sobre os limites do uso de IA na triagem de candidatos.",
};
const PHONON = {
  label: "LANÇAMENTOS",
  title: "Phonon gets smaller: open-sourcing three Text-to-Speech models from 12 MB to 22 MB",
  url: "https://huggingface.co/blog/phonon-small",
  summary: "Três modelos de voz de código aberto, de 12 a 22 MB, rodam no celular sem nuvem.",
};

test("#15690: idioma do título (heurística por palavras funcionais)", () => {
  assert.equal(titleLanguage(TECHCRUNCH.title), "en");
  assert.equal(titleLanguage(D3_261215.title), "pt");
  assert.equal(titleLanguage(WIDGETS_LANC.title), "en");
  assert.equal(titleLanguage(WIDGETS_RADAR.title), "pt");
  assert.equal(titleLanguage("Gemini"), null);
});

test("#15690 caso 1: RADAR TechCrunch (EN) casa o D3 passado da CNN Brasil (PT)", () => {
  // Sem a ponte, o aviso não saía: vocabulário EN×PT disjunto.
  const m = bridgeOverlap(TECHCRUNCH, D3_261215);
  assert.ok(m);
  for (const t of ["hacker", "site", "governo"]) assert.ok(m.shared.includes(t), t);

  const w = findStoryTwice([], [TECHCRUNCH], [{ ...D3_261215, aammdd: "261215", highlight: true }]);
  assert.equal(w.length, 1);
  assert.equal(w[0].scope, "past");
  assert.equal(w[0].item_url, TECHCRUNCH.url);
  assert.equal(w[0].matched_edition, "261215");
  assert.equal(w[0].matched_url, D3_261215.url);
  assert.match(w[0].signal, /EN×PT/);
});

test("#15690 caso 2: widgets em LANÇAMENTOS × RADAR (pool × pool, EN × PT)", () => {
  assert.ok(bridgeOverlap(WIDGETS_LANC, WIDGETS_RADAR));
  const w = findPoolStoryTwice([WIDGETS_LANC, PHONON, WIDGETS_RADAR]);
  assert.equal(w.length, 1);
  assert.equal(w[0].item_url, WIDGETS_RADAR.url);
  assert.equal(w[0].matched_url, WIDGETS_LANC.url);
  assert.match(w[0].signal, /widget/);
  // Mesmo resultado pelo caminho completo (findStoryTwice).
  const full = findStoryTwice([], [WIDGETS_LANC, PHONON, WIDGETS_RADAR]);
  assert.equal(full.length, 1);
});

test("#15690: pool × destaque da MESMA edição também usa a ponte", () => {
  const w = findStoryTwice([{ ...D3_261215, label: "D3" }], [TECHCRUNCH]);
  assert.equal(w.length, 1);
  assert.equal(w[0].scope, "edition");
  assert.equal(w[0].matched_label, "D3");
});

test("#15690: falso positivo baixo (pares sem relação, mesmo idioma, item passado de seção)", () => {
  assert.equal(bridgeOverlap(TECHCRUNCH, WIDGETS_RADAR), null);
  assert.equal(bridgeOverlap(WIDGETS_LANC, D3_261215), null);
  assert.equal(bridgeOverlap(PHONON, WIDGETS_RADAR), null, "celular em comum não basta");
  assert.equal(storyOverlapSignal(SKYDIVE_USE, TECHCRUNCH), null);
  assert.deepEqual(findPoolStoryTwice([TECHCRUNCH, WIDGETS_LANC, PHONON]), []);
  // PT × PT fica com os sinais literais: a ponte nunca dispara.
  assert.equal(
    bridgeOverlap(
      { title: "Hackers invadem sites do governo do Brasil", summary: "Falha em servidores expôs sites do governo." },
      D3_261215,
    ),
    null,
  );
  // Resumo sozinho não casa: manchetes sem 2 termos em comum.
  assert.equal(
    bridgeOverlap(
      { title: "Hackers explore server flaw", summary: D3_261215.summary },
      { title: "Weather report for Lisbon", summary: D3_261215.summary },
    ),
    null,
  );
  // Só destaque passado conta: item de seção passado não gera aviso.
  assert.deepEqual(
    findStoryTwice([], [TECHCRUNCH], [{ ...D3_261215, label: "RADAR", aammdd: "261215", highlight: false }]),
    [],
  );
});

test("#15690: armado no fluxo real do Stage 4 (02-reviewed.md de 261215 × 261216)", () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-15690-"));
  try {
    const past = join(root, "2612", "261215");
    const cur = join(root, "2612", "261216");
    mkdirSync(past, { recursive: true });
    mkdirSync(cur, { recursive: true });
    writeFileSync(
      join(past, "02-reviewed.md"),
      `**DESTAQUE 3 | 🛡️ SEGURANÇA**\n\n**[${D3_261215.title}](${D3_261215.url})**\n\n${D3_261215.summary}\n\nPor que isso importa:\n\nUm único invasor passou a fazer em horas o trabalho de uma equipe.\n\n---\n`,
    );
    writeFileSync(
      join(cur, "02-reviewed.md"),
      `**🚀 LANÇAMENTOS**\n\n**[${WIDGETS_LANC.title}](${WIDGETS_LANC.url})**  \n${WIDGETS_LANC.summary}\n\n**[${PHONON.title}](${PHONON.url})**  \n${PHONON.summary}\n\n---\n\n**📡 RADAR**\n\n**[${WIDGETS_RADAR.title}](${WIDGETS_RADAR.url})**  \n${WIDGETS_RADAR.summary}\n\n**[${TECHCRUNCH.title}](${TECHCRUNCH.url})**  \n${TECHCRUNCH.summary}\n\n---\n`,
    );
    const v = checkStoryTwiceInEdition(cur, root);
    assert.equal(v.length, 2, v.map((x) => x.message).join("\n"));
    assert.ok(v.every((x) => x.severity === "warning" && x.rule === "story-twice-in-edition"));
    assert.ok(v.some((x) => x.message.includes(TECHCRUNCH.url) && x.message.includes("261215")));
    assert.ok(v.some((x) => x.message.includes(WIDGETS_RADAR.url) && x.message.includes(WIDGETS_LANC.title)));
    assert.ok(!v.some((x) => x.message.includes(PHONON.url)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#15690 item 1: fact-recurrence também compara com os itens PUBLICADOS da edição passada", () => {
  // past-editions.md só tem o assunto e um tema; o item publicado (título do 02-reviewed) não está lá.
  const pastMd = `## 2026-10-23 — "Skydive chega ao Mac"\nTemas cobertos:\n- Skydive\n`;
  const item = {
    kind: "radar",
    url: "https://example.com/php-hack",
    title: "PHP2Shell: falha no PHP deixa sites abertos a hackers",
    summary: "A falha no PHP2Shell foi explorada contra tribunais.",
  };
  assert.deepEqual(findFactRecurrences([item], pastMd, "261026"), []);
  const published = [{ aammdd: "261023", title: "PHP2Shell: falha no PHP abre servidores a ataques" }];
  const w = findFactRecurrences([item], pastMd, "261026", published);
  assert.equal(w.length, 1);
  assert.equal(w[0].matched_edition, "261023");
  assert.ok(w[0].shared_entities.includes("php2shell"));
  // Edição de outra data não entra como evidência.
  assert.deepEqual(findFactRecurrences([item], pastMd, "261026", [{ ...published[0], aammdd: "261001" }]), []);
});

test("#15695: Stage 1 (01-approved.json) passa summary e pega os widgets EN×PT cedo", async () => {
  const { checkPoolStoryTwice } = await import("../scripts/lib/invariant-checks/stage-1.ts");
  const dir = mkdtempSync(join(tmpdir(), "bridge-15695-"));
  try {
    mkdirSync(join(dir, "_internal"), { recursive: true });
    const pick = ({ url, title, summary }: { url: string; title: string; summary: string }) => ({ url, title, summary });
    writeFileSync(
      join(dir, "_internal", "01-approved.json"),
      JSON.stringify({
        highlights: [],
        lancamento: [pick(WIDGETS_LANC), pick(PHONON)],
        radar: [pick(WIDGETS_RADAR), pick(SKYDIVE_USE)],
      }),
    );
    const v = checkPoolStoryTwice(dir);
    assert.equal(v.length, 1, v.map((x) => x.message).join("\n"));
    assert.equal(v[0].severity, "warning");
    assert.ok(v[0].message.includes(WIDGETS_RADAR.url) && v[0].message.includes(WIDGETS_LANC.url));
    // Sem summary a ponte não dispara (era o comportamento antes do #15695).
    writeFileSync(
      join(dir, "_internal", "01-approved.json"),
      JSON.stringify({
        highlights: [],
        lancamento: [{ url: WIDGETS_LANC.url, title: WIDGETS_LANC.title }],
        radar: [{ url: WIDGETS_RADAR.url, title: WIDGETS_RADAR.title }],
      }),
    );
    assert.equal(checkPoolStoryTwice(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
