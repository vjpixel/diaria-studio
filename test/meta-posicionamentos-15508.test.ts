/**
 * test/meta-posicionamentos-15508.test.ts (#15508)
 *
 * Regressão: o painel de anúncios filtrava o breakdown de insights da Meta com
 * os nomes do targeting spec (`instagram:stream`, `instagram:story`,
 * `instagram:reels`, `facebook:story`), que nunca aparecem em
 * `platform_position`. Numa campanha só de Instagram `impressoesPrincipais`
 * ficava 0 e o anúncio caía em "Em teste". E a listagem `act_{id}/ads` sem
 * `effective_status` omitia ARCHIVED/DELETED.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { agregarAnunciosMeta, coletarAnunciosMeta } from "../scripts/lib/anuncios-coleta.ts";
import {
  EFFECTIVE_STATUS_TODOS,
  POSICIONAMENTOS_PRINCIPAIS_META,
  ehPosicionamentoPrincipal,
} from "../scripts/lib/meta-posicionamentos.ts";

const ROOT = join(import.meta.dirname, "..");

describe("posicionamentos principais usam o vocabulário do breakdown (#15508)", () => {
  it("aceita os valores reais de platform_position de Instagram e Facebook", () => {
    for (const [pl, pos] of [
      ["instagram", "feed"],
      ["instagram", "instagram_stories"],
      ["instagram", "instagram_reels"],
      ["facebook", "feed"],
      ["facebook", "facebook_stories"],
      ["facebook", "facebook_reels"],
      ["Instagram", "Instagram_Reels"],
    ]) {
      assert.ok(ehPosicionamentoPrincipal(pl, pos), `${pl}:${pos}`);
    }
  });

  it("recusa os nomes do targeting spec e posicionamentos secundários", () => {
    for (const [pl, pos] of [
      ["instagram", "stream"],
      ["instagram", "story"],
      ["instagram", "reels"],
      ["facebook", "story"],
      ["instagram", "instagram_explore"],
      ["audience_network", "classic"],
      [undefined, undefined],
    ]) {
      assert.equal(ehPosicionamentoPrincipal(pl, pos), false, `${pl}:${pos}`);
    }
    assert.equal(POSICIONAMENTOS_PRINCIPAIS_META.size, 6);
  });

  it("campanha só de Instagram conta impressões e cliques nos principais", () => {
    const [linha] = agregarAnunciosMeta(
      [{ ad_id: "7", ad_name: "IG", campaign_id: "1", campaign_name: "C", spend: "30", impressions: "2000", inline_link_clicks: "40" }],
      [
        { ad_id: "7", publisher_platform: "instagram", platform_position: "feed", impressions: "800", inline_link_clicks: "16" },
        { ad_id: "7", publisher_platform: "instagram", platform_position: "instagram_stories", impressions: "700", inline_link_clicks: "14" },
        { ad_id: "7", publisher_platform: "instagram", platform_position: "instagram_reels", impressions: "400", inline_link_clicks: "8" },
        { ad_id: "7", publisher_platform: "instagram", platform_position: "instagram_explore", impressions: "100", inline_link_clicks: "2" },
      ],
      [{ id: "7", effective_status: "ACTIVE" }],
    );
    assert.equal(linha.impressoesPrincipais, 1900);
    assert.equal(linha.cliquesPrincipais, 38);
  });

  it("a listagem de anúncios pede todos os effective_status, ARCHIVED incluído e DELETED fora (#16917)", async () => {
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      if (url.includes("/ads?")) return new Response(JSON.stringify({ data: [{ id: "9", effective_status: "ARCHIVED" }] }));
      if (url.includes("breakdowns=")) return new Response(JSON.stringify({ data: [] }));
      return new Response(JSON.stringify({ data: [{ ad_id: "9", ad_name: "AD09", campaign_id: "1", campaign_name: "C", spend: "5", impressions: "100" }] }));
    };
    const r = await coletarAnunciosMeta({ fetchImpl, accessToken: "T", contaId: "1", apiBase: "https://g.example" }, { de: "2026-12-01", ate: "2026-12-12" });
    assert.ok(r.ok);
    assert.equal(r.dados.linhas[0].status, "ARCHIVED");
    const ads = urls.find((u) => u.includes("/ads?"));
    assert.ok(ads);
    const pedido = JSON.parse(new URL(ads).searchParams.get("effective_status") ?? "[]");
    assert.deepEqual(pedido, [...EFFECTIVE_STATUS_TODOS]);
    assert.ok(pedido.includes("ARCHIVED"));
    assert.ok(!pedido.includes("DELETED"), "a Meta responde HTTP 400 à listagem com DELETED");
  });

  it("os dois coletores usam a constante compartilhada, sem lista própria", () => {
    for (const rel of ["scripts/lib/anuncios-coleta.ts", "scripts/aula-delegue/ads-coleta.ts"]) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      assert.match(src, /from "\.\.?\/(lib\/)?meta-posicionamentos\.ts"/, rel);
      assert.doesNotMatch(src, /"instagram[:/](stream|story|reels|feed|instagram_stories)"/, rel);
    }
  });
});

describe("anúncio excluído (#16917)", () => {
  it("com gasto nos insights e fora da listagem entra como DELETED, não como ativo", () => {
    const [linha] = agregarAnunciosMeta([{ ad_id: "5", campaign_id: "1", spend: "3" }], [], []);
    assert.equal(linha.status, "DELETED");
  });
});
