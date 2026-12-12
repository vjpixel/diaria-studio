/**
 * test/dedup-beehiiv-archive-15352.test.ts (#15352)
 *
 * Regressão: `readBeehiivPostUrls` (#15183) coletava TODO `href` do HTML do
 * post arquivado, e o dedup do Stage 1 REMOVE o candidato cuja URL casa. Um
 * link de referência no corpo de um destaque de 2025 (`github.com/openai/codex`
 * citado de passagem) tirava do pool, em silêncio, o lançamento novo do Codex
 * que aponta para a mesma URL oficial. Agora só o link do ITEM publicado entra
 * (manchete, item de lista, card, "Saiba mais:", "título - <a>fonte</a>").
 *
 * Os formatos de HTML abaixo são recortes dos posts reais do arquivo
 * (`data/beehiiv-cache/posts`, eras de 2025, março e julho de 2026).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { readBeehiivPostUrls } from "../scripts/lib/beehiiv-archive-urls.ts";
import { canonicalize } from "../scripts/lib/url-utils.ts";

const CODEX = "https://github.com/openai/codex";
const ITEM = "https://www.cnbc.com/2025/05/16/openai-launches-codex-agent.html";
const UTM = "?utm_source=diar.ia.br&amp;utm_medium=newsletter";

/** Destaque de 2025: manchete em <h1>, referência ao repositório no corpo. */
const DESTAQUE_HTML = [
  `<h1 ><a class="link" href="${ITEM}${UTM}">OpenAI lança o Codex, agente de programação</a></h1>`,
  `<p style="font-size:16px;"> O agente roda na nuvem e o código do CLI está no <a class="link" href="${CODEX}${UTM}">repositório oficial</a>, aberto desde abril.</p>`,
].join("\n");

function post(web: string) {
  return { slug: "openai-lanca-codex", status: "confirmed", publish_date: 1747400000, content: { free: { web, email: "" } } };
}

describe("#15352 — readBeehiivPostUrls só pega o link do item", () => {
  it("manchete entra; link citado no meio da frase do corpo fica de fora", () => {
    const urls = readBeehiivPostUrls(post(DESTAQUE_HTML));
    assert.ok(urls.includes(canonicalize(ITEM)), urls.join("\n"));
    assert.ok(!urls.includes(canonicalize(CODEX)), urls.join("\n"));
  });

  it("formatos de item do arquivo: headline, lista, card, 'Saiba mais:', 'título - fonte'", () => {
    const html = [
      `<table><tbody><tr><td>&nbsp;SEGURANÇA</td></tr></tbody></table><a class="headline" href="https://a.example/headline">t</a>`,
      `<ul><li ><p ><a class="link" href="https://a.example/lista">t</a></p></li></ul>`,
      `<table><tbody><tr><td ><div >&nbsp;</div><a href="https://a.example/card">t</a></td></tr></tbody></table>`,
      `<p ><span ><b>Saiba mais:</b></span> <a class="link" href="https://a.example/saiba-mais">t</a></p>`,
      `<p >Pesquisa: <a class="link" href="https://a.example/pesquisa">t</a></p>`,
      `<li><p>OpenAI adquire Statsig por US$ 1,1 bilhão - <a class="link" href="https://a.example/fonte">OpenAI</a></p></li>`,
    ].join("\n");
    const urls = readBeehiivPostUrls(post(html));
    for (const slug of ["headline", "lista", "card", "saiba-mais", "pesquisa", "fonte"]) {
      assert.ok(urls.includes(canonicalize(`https://a.example/${slug}`)), `${slug} deveria entrar: ${urls.join(", ")}`);
    }
  });

  it("referências de passagem ficam de fora: crédito de foto, parêntese, lista de redes, rótulo longo", () => {
    const html = [
      `<p>Interior do Grande Teatro de Shandong, na China — <a href="https://b.example/credito">Ermell</a> / <a href="https://b.example/licenca">CC BY-SA 4.0</a></p>`,
      `<p>Wispr Flow para ganhar velocidade com comandos de voz (<a href="https://b.example/parentese">ganhe um mês</a>).</p>`,
      `<p>siga a diar.ia.br no <a href="https://b.example/linkedin">LinkedIn</a>, no <a href="https://b.example/facebook">Facebook</a></p>`,
      `<p>No fim do mês, a empresa esteve em três frentes: <a href="https://b.example/frentes">levou um agente</a></p>`,
    ].join("\n");
    assert.deepEqual(readBeehiivPostUrls(post(html)), []);
  });
});

describe("#15352 — dedup ponta a ponta", () => {
  it("lançamento novo apontando para a URL citada de passagem numa edição de 2025 fica no pool", () => {
    const root = mkdtempSync(join(tmpdir(), "dedup-15352-"));
    try {
      const postsDir = join(root, "beehiiv-cache", "posts");
      mkdirSync(postsDir, { recursive: true });
      writeFileSync(join(postsDir, "post_a.json"), JSON.stringify(post(DESTAQUE_HTML)));
      const past = join(root, "past-editions.md");
      writeFileSync(past, '## 2026-12-09 — "y"\n\nLinks usados:\n- https://example.com/da-semana\n');
      const launch = { url: CODEX, title: "Codex CLI 2.0 chega com modo multiagente", date: "2026-12-11" };
      const stale = { url: ITEM, title: "OpenAI launches Codex agent", date: "2026-12-11", date_unverified: true };
      const articles = join(root, "articles.json");
      writeFileSync(articles, JSON.stringify([launch, stale]));
      const out = join(root, "out.json");
      const r = spawnSync(
        process.execPath,
        [
          "--import", "tsx", resolve("scripts/dedup.ts"),
          "--articles", articles, "--past-editions", past, "--editions-dir", join(root, "editions"),
          "--current-edition", "261212", "--log-root-dir", root, "--out", out,
        ],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const res = JSON.parse(readFileSync(out, "utf8"));
      const keptUrls = res.kept.map((a: { url: string }) => a.url);
      assert.ok(keptUrls.includes(CODEX), `link citado de passagem não pode remover o candidato; stderr: ${r.stderr}`);
      assert.ok(!keptUrls.includes(ITEM), "o item publicado em 2025 continua saindo");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
