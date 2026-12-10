/**
 * test/dedup-full-history-url-15183.test.ts (#15183)
 *
 * Regressão: `https://openai.com/index/introducing-gpt-6-sol-and-luna/` (D2 e
 * RADAR da 260923) voltou à seleção em 261110, 261207 e 261210. A página
 * bloqueia robô, o researcher entrega `date` recente (`date_unverified: true`,
 * `verify_verdict: uncertain`) e o item passa na janela de data; o bloqueio de
 * URL repetida olhava só os últimos 30 dias de `past-editions.md` (truncado em
 * 35 edições), e a 260923 já tinha saído dali. Agora a URL exata é conferida
 * contra todo o histórico antes da janela: seções antigas de
 * `past-editions.md` e o `02-reviewed.md` das pastas locais.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  readReviewedItemUrls,
  extractPublishedUrlsBeforeWindow,
  DEDUP_URL_WINDOW_DAYS,
} from "../scripts/lib/past-editions-extract.ts";
import { dedup } from "../scripts/dedup.ts";
import { canonicalize } from "../scripts/lib/url-utils.ts";

const SOL_LUNA = "https://openai.com/index/introducing-gpt-6-sol-and-luna/";
const RECENT = "https://example.com/noticia-da-semana";

/** `02-reviewed.md` no formato real da 260923 (D2 + item de RADAR + rodapé). */
const REVIEWED_260923 = [
  "Olá! Eu sou o [Pixel](https://www.linkedin.com/in/vjpixel/), editor desta newsletter.",
  "",
  "**DESTAQUE 2 | 🚀 LANÇAMENTO**",
  "",
  `**[GPT-6 Sol e Luna: por que a OpenAI acelerou?](${SOL_LUNA})**  `,
  "",
  "Texto do destaque com [link inline](https://example.com/inline-no-paragrafo).",
  "",
  "**📡 RADAR**",
  "",
  `* [Apresentando o GPT-6 Sol e Luna](${SOL_LUNA}) - OpenAI`,
  "* [Outro item de radar](https://example.com/radar-antigo) - Exemplo",
  "",
].join("\n");

/** past-editions.md só com as 35 edições mais recentes (sem a 260923). */
function recentPastMd(): string {
  const sections: string[] = [];
  const start = Date.UTC(2026, 11, 9); // 2026-12-09
  for (let i = 0; i < 35; i++) {
    const iso = new Date(start - i * 86400000).toISOString().slice(0, 10);
    const links = [`https://example.com/link-${iso}`];
    if (iso === "2026-12-05") links.push(RECENT);
    sections.push(`## ${iso} — "Edição ${iso}"\n\nLinks usados:\n${links.map((l) => `- ${l}`).join("\n")}\n`);
  }
  return `# Past editions\n\n${sections.join("\n")}`;
}

function fixture(): { root: string; editionsDir: string; past: string } {
  const root = mkdtempSync(join(tmpdir(), "dedup-15183-"));
  const editionsDir = join(root, "editions");
  // layout nested (AAMM/AAMMDD), o de produção
  mkdirSync(join(editionsDir, "2609", "260923"), { recursive: true });
  writeFileSync(join(editionsDir, "2609", "260923", "02-reviewed.md"), REVIEWED_260923);
  // edição DENTRO da janela de 30 dias: fica com as regras do #9955
  mkdirSync(join(editionsDir, "2612", "261205"), { recursive: true });
  writeFileSync(join(editionsDir, "2612", "261205", "02-reviewed.md"), `**[Recente](${RECENT})**\n`);
  const past = join(root, "past-editions.md");
  writeFileSync(past, recentPastMd());
  return { root, editionsDir, past };
}

/** O artigo como chegou nas três edições: data recente inventada, fonte ilegível. */
const STALE_ARTICLE = {
  url: SOL_LUNA,
  title: "Introducing GPT-6 Sol and Luna",
  date: "2026-12-09",
  date_unverified: true,
  verify_verdict: "uncertain",
};

describe("#15183 — URL exata contra todo o histórico publicado", () => {
  it("readReviewedItemUrls pega destaque e item de lista, não link inline", () => {
    const urls = readReviewedItemUrls(REVIEWED_260923);
    assert.ok(urls.includes(canonicalize(SOL_LUNA)));
    assert.ok(urls.includes(canonicalize("https://example.com/radar-antigo")));
    assert.ok(!urls.includes(canonicalize("https://example.com/inline-no-paragrafo")));
    assert.ok(!urls.includes(canonicalize("https://www.linkedin.com/in/vjpixel/")));
  });

  it("extractPublishedUrlsBeforeWindow acha a 260923 pela pasta local (fora do past-editions.md)", () => {
    const { root, editionsDir, past } = fixture();
    try {
      const md = readFileSync(past, "utf8");
      assert.ok(!md.includes(SOL_LUNA), "pré-condição: past-editions.md não tem a URL");
      const map = extractPublishedUrlsBeforeWindow(md, editionsDir, DEDUP_URL_WINDOW_DAYS, "261210");
      assert.equal(map.get(canonicalize(SOL_LUNA)), "260923");
      // dentro da janela: fora deste mapa (regras do #9955/#12193 seguem valendo)
      assert.equal(map.has(canonicalize(RECENT)), false);
      // edição corrente desconhecida: nada
      assert.equal(extractPublishedUrlsBeforeWindow(md, editionsDir, 30, undefined).size, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("seção antiga de past-editions.md também conta (sem pasta local)", () => {
    const md = `## 2026-09-23 — "x"\n\nLinks usados:\n- ${SOL_LUNA}\n\n## 2026-12-09 — "y"\n\nLinks usados:\n- ${RECENT}\n`;
    const map = extractPublishedUrlsBeforeWindow(md, "/caminho/inexistente", 30, "261210");
    assert.equal(map.get(canonicalize(SOL_LUNA)), "260923");
    assert.equal(map.has(canonicalize(RECENT)), false);
  });

  it("documenta o bug: sem o histórico antigo, o item com data inventada passa no dedup", () => {
    const r = dedup([STALE_ARTICLE], new Set(), 0.85);
    assert.equal(r.kept.length, 1);
  });

  it("dedup remove o item publicado antes da janela, com a edição de origem na nota", () => {
    const old = new Map([[canonicalize(SOL_LUNA), "260923"]]);
    const r = dedup(
      [STALE_ARTICLE], new Set(), 0.85, [], 0.7, [], 0.6, undefined, 0.55, new Set(), [], [],
      new Map(), new Map(), new Map(), [], new Set(), old,
    );
    assert.equal(r.kept.length, 0);
    assert.equal(r.removed.length, 1);
    assert.match(r.removed[0].dedup_note, /260923/);
    assert.match(r.removed[0].dedup_note, /#15183/);
  });

  it("casa mesmo com variação de idioma/www na URL (dedupUrlKey)", () => {
    const old = new Map([[canonicalize(SOL_LUNA), "260923"]]);
    const r = dedup(
      [{ ...STALE_ARTICLE, url: "https://openai.com/pt-BR/index/introducing-gpt-6-sol-and-luna/" }],
      new Set(), 0.85, [], 0.7, [], 0.6, undefined, 0.55, new Set(), [], [],
      new Map(), new Map(), new Map(), [], new Set(), old,
    );
    assert.equal(r.kept.length, 0);
  });

  it("submissão do editor fica, só marcada", () => {
    const old = new Map([[canonicalize(SOL_LUNA), "260923"]]);
    const r = dedup(
      [{ ...STALE_ARTICLE, flag: "editor_submitted" }],
      new Set(), 0.85, [], 0.7, [], 0.6, undefined, 0.55, new Set(), [], [],
      new Map(), new Map(), new Map(), [], new Set(), old,
    );
    assert.equal(r.kept.length, 1);
    assert.match(String(r.kept[0].old_publication_flagged), /260923/);
    assert.equal(r.editorSubmittedLost.length, 0);
  });

  it("CLI ponta a ponta: o link da 260923 sai do pool da 261210", () => {
    const { root, editionsDir, past } = fixture();
    try {
      const articles = join(root, "articles.json");
      writeFileSync(articles, JSON.stringify([STALE_ARTICLE, { url: "https://example.com/novidade", title: "Novidade de hoje" }]));
      const out = join(root, "out.json");
      const r = spawnSync(
        process.execPath,
        [
          "--import", "tsx", resolve("scripts/dedup.ts"),
          "--articles", articles, "--past-editions", past, "--editions-dir", editionsDir,
          "--current-edition", "261210", "--log-root-dir", root, "--out", out,
        ],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const res = JSON.parse(readFileSync(out, "utf8"));
      const keptUrls = res.kept.map((a: { url: string }) => a.url);
      assert.ok(!keptUrls.includes(SOL_LUNA), `não deveria sobreviver; stderr: ${r.stderr}`);
      assert.ok(keptUrls.includes("https://example.com/novidade"));
      assert.ok(res.removed.some((x: { url: string; dedup_note: string }) => x.url === SOL_LUNA && /#15183/.test(x.dedup_note)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
