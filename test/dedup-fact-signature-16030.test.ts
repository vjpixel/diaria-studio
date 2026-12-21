/**
 * #16030: o Pass-1f comparava só títulos. Edição 261221: RADAR do Tecnoblog
 * ("Google paga valor bilionário e terá de oferecer busca sem IA a estudantes")
 * repetia o fato que a 261218 publicou do Chalkbeat ("Google reverses course on
 * AI search features in schools under pressure from the feds"). Título PT×EN
 * sem token em comum; o que liga os dois é "FTC" + "US$ 1 bilhão"/"$1 billion"
 * no resumo. Sinal novo: mesmo valor monetário + ≥2 entidades em comum.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { moneyValues, factEntities, sameFactBySignature, findSameFact } from "../scripts/lib/fact-signature.ts";
import { findSameEvent } from "../scripts/lib/event-dedup.ts";
import { canonicalize } from "../scripts/lib/url-utils.ts";
import { readApprovedTitleSummaries, extractPastEditionArticleSummaries } from "../scripts/lib/past-editions-extract.ts";

const T_PT = "Google paga valor bilionário e terá de oferecer busca sem IA a estudantes";
const S_PT = "O Google pagará US$ 1 bilhão em acordo com a FTC e escolas poderão usar a busca sem recursos de IA.";
const T_EN = "Google reverses course on AI search features in schools under pressure from the feds";
const S_EN = "Google will pay $1 billion in a settlement with the FTC, and schools can use search without AI features.";
const URL_EN = "https://chalkbeat.org/2026/12/17/google-reverses-course-ai-search-schools/";
const URL_PT = "https://tecnoblog.net/noticias/google-paga-valor-bilionario-e-tera-de-oferecer-busca-sem-ia-a-estudantes/";

it("#16030: moneyValues normaliza moeda e grandeza PT×EN", () => {
  const usd1b = "USD:1000000000";
  for (const t of ["US$ 1 bilhão", "$1 billion", "1 bilhão de dólares", "$1B", "US$ 1.000 milhões", "1 billion dollars", "$1,0 bn"]) {
    assert.ok(moneyValues(t).has(usd1b), `${t} → ${[...moneyValues(t)]}`);
  }
  assert.ok(moneyValues("R$ 1,5 bilhão").has("BRL:1500000000"));
  assert.ok(moneyValues("$1.5 billion").has("USD:1500000000"));
  assert.ok(moneyValues("US$ 300 milhões").has("USD:300000000"));
  assert.ok(!moneyValues("R$ 1 bilhão").has(usd1b), "moeda diferente não equivale");
});

it("#16030: valor pequeno ou sem moeda não identifica fato", () => {
  assert.equal(moneyValues("US$ 20 por mês").size, 0);
  assert.equal(moneyValues("1 bilhão de usuários").size, 0);
  assert.equal(moneyValues("sobe 1 bilhão").size, 0);
});

it("#16030: factEntities pega empresa por alias e órgão", () => {
  assert.deepEqual([...factEntities(S_PT)].sort(), ["ftc", "google"]);
  assert.deepEqual([...factEntities(S_EN)].sort(), ["ftc", "google"]);
});

it("#16030: o par Tecnoblog 261221 × Chalkbeat 261218 casa por entidade + valor", () => {
  assert.equal(findSameEvent(T_PT, [T_EN]), null, "a comparação só por título continua cega");
  const m = sameFactBySignature(`${T_PT}. ${S_PT}`, `${T_EN}. ${S_EN}`);
  assert.ok(m);
  assert.deepEqual(m.values, ["USD:1000000000"]);
  assert.deepEqual([...m.entities].sort(), ["ftc", "google"]);
  const hit = findSameFact(`${T_PT}. ${S_PT}`, [{ title: "outro", text: "Nvidia vende chips" }, { title: T_EN, text: `${T_EN}. ${S_EN}` }]);
  assert.equal(hit?.title, T_EN);
  assert.equal(findSameFact(`${T_PT}. ${S_PT}`, [{ title: T_EN }]), null, "sem resumo passado não há sinal");
});

it("#16030: NÃO casa — mesmo valor com uma só entidade, valor diferente, sem valor", () => {
  assert.equal(
    sameFactBySignature("Google investe US$ 1 bilhão na Anthropic", "Google pagará US$ 1 bilhão em acordo com a FTC"),
    null,
  );
  assert.equal(sameFactBySignature("Google paga US$ 2 bilhões em acordo com a FTC", S_EN), null);
  assert.equal(sameFactBySignature("Nvidia fecha contrato de US$ 1 bilhão com a Oracle", S_PT), null);
  assert.equal(sameFactBySignature("Google e a FTC discutem busca sem IA em escolas", S_PT), null);
});

it("#16030: readApprovedTitleSummaries respeita o filtro de URL publicada", () => {
  const root = mkdtempSync(join(tmpdir(), "fact-sig-16030-"));
  try {
    const p = join(root, "01-approved.json");
    writeFileSync(p, JSON.stringify({
      radar: [{ url: URL_EN, title: T_EN, summary: S_EN }, { url: "https://x.example/n", title: "Não publicado", summary: "US$ 1 bilhão FTC Google" }],
    }));
    assert.equal(readApprovedTitleSummaries(p).size, 2);
    const only = readApprovedTitleSummaries(p, new Set([canonicalize(URL_EN)]));
    assert.deepEqual([...only], [[T_EN, S_EN]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function runDedup(articles: unknown[], approved: unknown, pastEdition = "261218") {
  const root = mkdtempSync(join(tmpdir(), "dedup-16030-"));
  const ed = join(root, "editions", pastEdition, "_internal");
  mkdirSync(ed, { recursive: true });
  writeFileSync(join(ed, "01-approved.json"), JSON.stringify(approved));
  const past = join(root, "past.md");
  writeFileSync(past, `# Past editions\n\n## 2026-12-18 — "Manchete qualquer"\n\n- ${URL_EN} — ${T_EN}\n`);
  const art = join(root, "articles.json");
  writeFileSync(art, JSON.stringify(articles));
  const out = join(root, "out.json");
  const r = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/dedup.ts"),
    "--articles", art, "--past-editions", past, "--editions-dir", join(root, "editions"),
    "--current-edition", "261221", "--log-root-dir", root, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(readFileSync(out, "utf8"));
  return { root, result };
}

it("#16030: Pass-1f remove o RADAR PT do Tecnoblog contra o item EN da 261218 (end-to-end)", () => {
  const { root, result } = runDedup(
    [
      { url: URL_PT, title: T_PT, summary: S_PT },
      { url: "https://b.example/invest", title: "Google investe na Anthropic", summary: "Google investe US$ 1 bilhão na Anthropic." },
    ],
    { radar: [{ url: URL_EN, title: T_EN, summary: S_EN }] },
  );
  try {
    assert.deepEqual(result.removed.map((r: { url: string }) => r.url), [URL_PT]);
    assert.match(result.removed[0].dedup_note, /same-fact \(#16030, entidade\+valor: .*USD:1000000000\)/);
    assert.deepEqual(result.kept.map((a: { url: string }) => a.url), ["https://b.example/invest"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("#16030: sem summary do candidato o Pass-1f não muda (compat)", () => {
  const { root, result } = runDedup(
    [{ url: URL_PT, title: T_PT }],
    { radar: [{ url: URL_EN, title: T_EN, summary: S_EN }] },
  );
  try {
    assert.equal(result.removed.length, 0);
    assert.equal(result.kept.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const lone = mkdtempSync(join(tmpdir(), "fact-sig-empty-16030-"));
  try { assert.equal(extractPastEditionArticleSummaries(join(lone, "nope"), 3, "261221").size, 0); }
  finally { rmSync(lone, { recursive: true, force: true }); }
});

// #16054: o sinal entidade+valor só REMOVE na janela curta do sinal (C);
// desdobramento semanas depois que repete o valor do acordo só é sinalizado.
it("#16054: desdobramento semanas depois repete o valor: fica no pool, sinalizado", () => {
  const T_DEAL = "Microsoft investe US$ 13 bilhões na OpenAI";
  const S_DEAL = "A Microsoft investe US$ 13 bilhões na OpenAI em novo acordo.";
  const URL_NEW = "https://b.example/openai-lanca-x";
  const { root, result } = runDedup(
    [{ url: URL_NEW, title: "OpenAI lança modelo X para empresas", summary: "A OpenAI, que recebeu US$ 13 bilhões da Microsoft, lança o modelo X." }],
    { radar: [{ url: URL_EN, title: T_DEAL, summary: S_DEAL }] },
    "261130",
  );
  try {
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.kept.map((a: { url: string }) => a.url), [URL_NEW]);
    assert.match(result.kept[0].event_dedup_flagged, /same-fact \(#16030, entidade\+valor: .*só sinaliza #16054\)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
