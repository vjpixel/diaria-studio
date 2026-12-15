/**
 * test/serie-vertical-x-repost-15562.test.ts (#15562, #15563)
 *
 * #15562: os verticais da `/diaria-serie-vertical` saem sempre também no X
 * (@diariabr, pela Buffer) e no repost da página diar.ia.br no LinkedIn. Nos
 * episódios 3 e 4 da "IA em 1 minuto" (14 e 15/12/2026) os dois entraram à
 * mão, e a legenda do X, acrescentada depois do `--publish`, derrubou o "pode
 * publicar" do corte inteiro. Trava: o X nos `destinos` padrão (e nas
 * séries, que herdam), o `captions_missing` cobrando a legenda `x` antes do
 * gate e nunca o repost (que não tem texto), o comando do plano com o X no
 * `--only` e o repost fora do `--video-for`.
 *
 * #15649 (decisão do editor de 15/12/2026): o repost da página saiu dos
 * destinos da série (a página entra como colaboradora do post do perfil, Passo
 * 4b da skill). As asserções do repost aqui passam a exigir a AUSÊNCIA dele nos
 * destinos, no `--only` e no Passo 4.
 *
 * #15563: o Passo 5 (Instagram guiado no instagram.com) põe os colaboradores
 * antes da legenda, termina a legenda com espaço e confere o texto final.
 * Sem rede e sem disco.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CAPTIONLESS_DESTINATIONS,
  captionsMissing,
  parseSeriePreset,
  parseVerticalDefaults,
  planVerticalAvulso,
} from "../scripts/lib/diaria/serie-vertical.ts";
import { knownDestinationIds, loadShortsConfig } from "../scripts/lib/diaria/short-video.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

describe("#15562 destinos padrão do vertical", () => {
  it("vertical_por_rede.destinos traz x (o repost da página saiu, #15649)", () => {
    const cfg = parseVerticalDefaults(CONFIG);
    assert.ok(cfg.destinos.includes("x"), "x fora dos destinos");
    assert.ok(!cfg.destinos.includes("linkedin_page_repost"), "#15649: a collab substitui o repost da página");
  });

  it("toda série do config herda o x, sem o repost (#15649)", () => {
    const slugs = Object.keys(CONFIG.publishing.series).filter((k) => !k.endsWith("_note"));
    assert.ok(slugs.length > 0);
    for (const slug of slugs) {
      const p = parseSeriePreset(CONFIG, slug);
      assert.ok(p.destinos.includes("x"), `série ${slug} sem x`);
      assert.ok(!p.destinos.includes("linkedin_page_repost"), `série ${slug} com o repost (#15649: collab no lugar)`);
    }
  });

  it("todo destino padrão é conhecido do publish-shorts (senão o --only recusa)", () => {
    const known = knownDestinationIds(loadShortsConfig(CONFIG));
    const unknown = parseVerticalDefaults(CONFIG).destinos.filter((d) => !known.has(d));
    assert.deepEqual(unknown, []);
  });
});

describe("#15562 captions_missing", () => {
  const cfg = { destinos: ["instagram", "x", "linkedin_page_repost"] };

  it("cobra a legenda x antes do gate", () => {
    assert.deepEqual(captionsMissing(cfg, { instagram: "a" }), ["x"]);
    assert.deepEqual(captionsMissing(cfg, { instagram: "a", x: "   " }), ["x"]);
  });

  it("nunca cobra o repost da página (não tem texto)", () => {
    assert.deepEqual(captionsMissing(cfg, { instagram: "a", x: "b" }), []);
    assert.deepEqual(captionsMissing(cfg, null), ["instagram", "x"]);
    assert.ok(CAPTIONLESS_DESTINATIONS.includes("linkedin_page_repost"));
  });

  it("com o config real, legendas de todos os destinos de texto zeram a lista", () => {
    const real = parseVerticalDefaults(CONFIG);
    const captions = Object.fromEntries(real.destinos.filter((d) => !CAPTIONLESS_DESTINATIONS.includes(d)).map((d) => [d, "texto"]));
    assert.deepEqual(captionsMissing(real, captions), []);
    assert.ok("x" in captions);
  });
});

describe("#15562 comando do plano", () => {
  it("--only leva x e não o repost (#15649); --video-for leva x=default e nunca o repost", () => {
    const cfg = parseVerticalDefaults(CONFIG);
    const names = ["Dica_Instagram_V1.mp4", "Dica_Tiktok_V1.mp4", "Dica_Youtube_V1.mp4"];
    const plan = planVerticalAvulso({ cfg, nome: "Dica", slug: "dica-261215", dir: "I:/x", names, date: "261215", at: "12:00", corteDir: "C:/repo/data/cortes/dica-261215" });
    const arg = (flag: string) => plan.command[plan.command.indexOf(flag) + 1];
    const only = arg("--only").split(",");
    assert.ok(only.includes("x"));
    assert.ok(!only.includes("linkedin_page_repost"), "#15649: a série não reposta pela página");
    const videoFor = arg("--video-for").split(",");
    assert.ok(videoFor.includes("x=default"));
    assert.ok(!videoFor.some((v) => v.startsWith("linkedin_page_repost=")), "o repost não sobe vídeo (short-corte recusa)");
  });
});

describe("#15562/#15563 skill", () => {
  const skill = read("../.claude/skills/diaria-serie-vertical/SKILL.md");
  const section = (from: string, to: string) => skill.slice(skill.indexOf(from), skill.indexOf(to));

  it("Passo 1 escreve a legenda x; Passo 4 posta o X pela Buffer e não leva o repost (#15649)", () => {
    assert.match(section("## Passo 1", "## Passo 2"), /- `x` \(#15562\)/);
    const p4 = section("## Passo 4", "## Passo 5");
    assert.match(p4, /--mark x=buffer:\{id do post\}/);
    assert.match(p4, /get_post/);
    assert.match(p4, /sem repost \(`linkedin_page_repost` fora/);
    assert.doesNotMatch(p4, /repost-failed/);
  });

  it("Fora do escopo não lista mais X nem o repost", () => {
    const fora = skill.slice(skill.indexOf("## Fora do escopo"));
    assert.doesNotMatch(fora, /X, TikTok e o repost/);
  });

  it("Passo 5: colaboradores antes da legenda, espaço no fim, conferência do texto, Escape avisado", () => {
    const p5 = section("## Passo 5", "## Passo 6");
    assert.ok(p5.indexOf("Colaboradores antes da legenda") > -1);
    assert.match(p5, /terminada com um espaço/);
    assert.match(p5, /aria-label="Adicione uma legenda\.\.\."\]'\)\.innerText/);
    assert.match(p5, /`Escape`/);
  });

  it("reference do /diaria-publica: collab antes da legenda no Instagram guiado", () => {
    const ref = read("../.claude/skills/diaria-publica/reference/vertical-depois-do-stage6.md");
    const collab = ref.indexOf("**Add collaborators:**");
    const legenda = ref.indexOf("Colar a legenda do `caption` do item");
    assert.ok(collab > -1 && legenda > collab, "collab tem de vir antes da legenda");
    assert.match(ref, /terminada com um espaço/);
  });
});
