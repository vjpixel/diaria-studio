/**
 * #17496: cliques perdidos quando a chave do link (HTML) e a do clique diferem
 * nos UTMs, sem desfazer a separação de blocos do #7182.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DECODIFICAR_HREF, extractLinks, matchLinks } from "../scripts/build-link-ctr.ts";
import { spawnNpx } from "./_helpers/spawn-npx.ts";

const clique = (url: string, n: number) => ({ url, email: { verified_clicks: n, unique_verified_clicks: n, unique_clicks: n } });
const n = (stats: Array<{ unique_verified_clicks: number }>) => stats.map((s) => s.unique_verified_clicks);
const A = "https://diar.ia.br/x";

describe("matchLinks: segunda tentativa sem UTM (#17496)", () => {
  it("único link no endereço recebe o clique que chegou sem UTM", () => {
    const links = [{ baseUrl: `${A}?utm_medium=referral&utm_campaign=c` }];
    assert.deepEqual(n(matchLinks(links, [clique(A, 3)])), [3]);
  });

  it("dois blocos no mesmo endereço (#7182) continuam separados", () => {
    const links = [{ baseUrl: `${A}?utm_medium=share` }, { baseUrl: `${A}?utm_medium=referral` }];
    const clicks = [clique(A, 5), clique(`${A}?utm_medium=referral`, 2)];
    assert.deepEqual(n(matchLinks(links, clicks)), [0, 2]);
  });

  it("endereço com um link sem UTM e outro com: nenhum clique conta duas vezes", () => {
    const links = [{ baseUrl: A }, { baseUrl: `${A}?utm_medium=share` }];
    assert.deepEqual(n(matchLinks(links, [clique(A, 4)])), [4, 0]);
  });

  it("link com linha própria não soma a linha sem UTM", () => {
    const links = [{ baseUrl: `${A}?utm_medium=share` }];
    assert.deepEqual(n(matchLinks(links, [clique(`${A}?utm_medium=share`, 1), clique(A, 7)])), [1]);
  });
});

describe("href escapado do Kit (#17496)", () => {
  const href = (c: string) => `<a href="${A}?utm_source=newsletter&amp;utm_medium=email&amp;utm_campaign=${c}">${c}</a>`;
  const url = (c: string) => `${A}?utm_source=newsletter&utm_medium=email&utm_campaign=${c}`;
  const clicks = [clique(url("a"), 2), clique(url("b"), 3)];

  it("ligado por padrão: a chave guarda os UTMs do href escapado", () => {
    assert.equal(DECODIFICAR_HREF, true);
    assert.deepEqual(extractLinks(href("a")).map((l) => l.baseUrl), [`${A}?utm_medium=email&utm_campaign=a`]);
  });

  it("o clique casa e os dois blocos ficam separados", () => {
    const links = extractLinks(href("a") + href("b"), { decodificarHref: true });
    assert.deepEqual(links.map((l) => l.baseUrl), [
      `${A}?utm_medium=email&utm_campaign=a`,
      `${A}?utm_medium=email&utm_campaign=b`,
    ]);
    assert.deepEqual(n(matchLinks(links, clicks)), [2, 3]);
  });
});

describe("build-link-ctr grava o resultado da segunda tentativa (#17496)", () => {
  it("o CSV recebe o clique e o total da edição não passa do total do cache", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctr-17496-"));
    try {
      const posts = path.join(dir, "data", "beehiiv-cache", "posts");
      fs.mkdirSync(posts, { recursive: true });
      const clicks = [clique("https://exemplo.com/materia", 6), clique(A, 4)];
      fs.writeFileSync(
        path.join(posts, "p.json"),
        JSON.stringify({
          id: "p",
          title: "Edicao",
          status: "confirmed",
          publish_date: Math.floor(Date.parse("2026-03-02T09:00:00Z") / 1000),
          content: {
            free: {
              email:
                `<a href="https://exemplo.com/materia?utm_medium=referral&utm_campaign=c">M</a>` +
                `<a href="${A}?utm_medium=share">um</a><a href="${A}?utm_medium=referral">dois</a>`,
            },
          },
          stats: { email: { unique_opens: 100 }, clicks },
        }),
      );
      const script = path.resolve(import.meta.dirname, "..", "scripts", "build-link-ctr.ts");
      const r = spawnNpx(["tsx", script], { cwd: dir, encoding: "utf8" });
      assert.equal(r.status, 0, String(r.stderr));
      const [header, ...rows] = fs.readFileSync(path.join(dir, "data", "link-ctr-table.csv"), "utf8").split("\n");
      const col = header.split(",").indexOf("unique_verified_clicks");
      assert.deepEqual(rows.map((l) => Number(l.split(",")[col])), [6, 0, 0]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resumo do console sem o nosso vídeo (#17496)", () => {
  it("conta só o terceiro por categoria, inclusive quando a campanha está numa linha antiga do CSV", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctr-17496-"));
    try {
      const posts = path.join(dir, "data", "beehiiv-cache", "posts");
      fs.mkdirSync(posts, { recursive: true });
      const nosso = "https://youtu.be/AAAAAAAAAAA";
      const terceiro = "https://youtu.be/BBBBBBBBBBB";
      const post = (id: string, dia: string, hrefs: string[]) =>
        fs.writeFileSync(
          path.join(posts, `${id}.json`),
          JSON.stringify({
            id,
            title: id,
            status: "confirmed",
            publish_date: Math.floor(Date.parse(`${dia}T09:00:00Z`) / 1000),
            content: { free: { email: hrefs.map((h) => `<a href="${h}">video</a>`).join("") } },
            stats: { email: { unique_opens: 100 }, clicks: [clique(terceiro, 2)] },
          }),
        );
      const script = path.resolve(import.meta.dirname, "..", "scripts", "build-link-ctr.ts");
      const links = () => {
        const r = spawnNpx(["tsx", script], { cwd: dir, encoding: "utf8" });
        assert.equal(r.status, 0, String(r.stderr));
        const resumo = String(r.stdout).split("Novas links por categoria:")[1] ?? "";
        return [...resumo.matchAll(/(\d+) links/g)].reduce((s, m) => s + Number(m[1]), 0);
      };
      post("a", "2026-03-02", [`${nosso}?utm_medium=email&amp;utm_campaign=video-d1-260302`, terceiro]);
      assert.equal(links(), 1);
      post("b", "2026-03-03", [nosso, terceiro]); // incremental: nosso vídeo sem campanha
      assert.equal(links(), 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
