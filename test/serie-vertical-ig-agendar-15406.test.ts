/**
 * #15406: Instagram guiado do corte (série vertical, vídeo acima de 40 s).
 *
 * O `detail` do item guiado no plano do `publish-shorts.ts --corte` falava em
 * "@diar.ia.br autora" e `--confirm-instagram` (a rota da edição). Na série a
 * autora é a `instagram_author` do preset (gravada no `corte.json` como
 * `instagram_author_page`): o texto sai dela. A rota é o instagram.com
 * (Programar conteúdo), não o Business Suite, e o registro é do timer do corte.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planShortsPublish } from "../scripts/publish-shorts/plan.ts";
import { corteGuidedInstagramDetail } from "../scripts/lib/diaria/corte-guided-instagram.ts";
import { withCorteShortsOverrides, CORTE_TIMER_TASK } from "../scripts/lib/diaria/short-corte.ts";
import type { ResolvedFacebookPage } from "../scripts/lib/facebook-pages.ts";

const page = (slug: string): ResolvedFacebookPage => ({ slug, enabled: true, pageId: `id-${slug}`, token: "tok", missing: [], utmContent: null });
const shorts = {
  facebook_pages: ["diaria"],
  instagram: true,
  linkedin_profile: false,
  linkedin_page_repost: false,
  x: false,
  threads_profile: false,
  instagram_backend: "timer-300",
  instagram_api_max_seconds_by_account: { diaria: 40, vjpixel: 40 },
};
const BASE_CONFIG = { publishing: { shorts } };
const AT = "2026-12-12T21:00:00.000Z"; // 18:00 BRT de 261212

function plan(spec: { instagram_author_page?: string | null; instagram_collaborators?: string[] }) {
  const config = withCorteShortsOverrides(BASE_CONFIG, spec);
  return planShortsPublish({
    aammdd: "261212",
    reviewedMd: "",
    config,
    pages: [page("diaria"), page("vjpixel")],
    instagramReady: true,
    published: { aammdd: "261212", entries: [] },
    video: { path: "/videos/quiz.mp4", exists: true, sizeBytes: 10 },
    videoDurationSeconds: 55,
    youtubeApi: { ready: true } as const,
    publicVideo: { ready: true } as const,
    now: new Date(Date.parse(AT) - 3 * 3600_000),
    corte: { slug: "quiz-1", hhmm: "18:00", title: "Quiz de IA", hook: "Você acerta esta?" },
  });
}

const guidedDetail = (p: ReturnType<typeof planShortsPublish>): string => {
  const item = p.items.find((i) => i.destination === "instagram");
  assert.ok(item, "item instagram no plano");
  assert.equal(item.action, "guided");
  return (item as { detail: string }).detail;
};

describe("#15406: detail do Instagram guiado do corte sai do preset", () => {
  it("cenário da issue: autora @vjpixel com @diar.ia.br em collab — sem @diar.ia.br autora nem --confirm-instagram", () => {
    const d = guidedDetail(plan({ instagram_author_page: "vjpixel", instagram_collaborators: ["diar.ia.br"] }));
    assert.match(d, /@vjpixel \(autora\)/);
    assert.match(d, /@diar\.ia\.br em collab/);
    assert.doesNotMatch(d, /@diar\.ia\.br \(autora\)/);
    assert.doesNotMatch(d, /--confirm-instagram/);
    assert.doesNotMatch(d, /Business Suite/);
    assert.match(d, /Programar conteúdo para as 18:00 BRT/);
    assert.match(d, /proporção Original/);
    assert.match(d, /scheduled_content/);
    assert.match(d, new RegExp(CORTE_TIMER_TASK));
  });

  it("sem override no corte: autora da config (null = @diar.ia.br) e collab @vjpixel", () => {
    const d = guidedDetail(plan({ instagram_author_page: null, instagram_collaborators: ["vjpixel"] }));
    assert.match(d, /@diar\.ia\.br \(autora\)/);
    assert.match(d, /@vjpixel em collab/);
  });

  it("autora de página sem username conhecido cita a página; collab igual à autora não se repete", () => {
    const d = corteGuidedInstagramDetail({ reason: "r", hhmm: "12:00", authorPage: "outra", collaborators: [] });
    assert.match(d, /a conta do Instagram da página outra \(autora\)/);
    assert.doesNotMatch(d, /em collab/);
    const self = corteGuidedInstagramDetail({ reason: "r", hhmm: "12:00", authorPage: "vjpixel", collaborators: ["vjpixel"] });
    assert.doesNotMatch(self, /em collab/);
  });

  it("o detail do corte aponta para o Passo 5 da série e só entra com corte (a edição segue no B3b)", () => {
    const d = corteGuidedInstagramDetail({ reason: "r", hhmm: "12:00", authorPage: null, collaborators: ["vjpixel"] });
    assert.match(d, /Passo 5 da \/diaria-serie-vertical/);
    const src = readFileSync(new URL("../scripts/publish-shorts/plan.ts", import.meta.url), "utf8");
    assert.match(src, /const detail = corte\s*\?\s*corteGuidedInstagramDetail/);
  });

  it("SKILL.md: Passo 5 pelo instagram.com (Programar conteúdo), não pelo Business Suite; Passo 6 diz que o --mark só vem depois do horário", () => {
    const skill = readFileSync(new URL("../.claude/skills/diaria-serie-vertical/SKILL.md", import.meta.url), "utf8");
    const p5 = skill.slice(skill.indexOf("## Passo 5"), skill.indexOf("## Passo 6"));
    const p6 = skill.slice(skill.indexOf("## Passo 6"), skill.indexOf("## Fora do escopo"));
    assert.match(p5, /Programar conteúdo/);
    assert.match(p5, /Trocar de conta/);
    assert.match(p5, /Proporção \*\*Original\*\*/);
    assert.match(p5, /instagram\.com\/scheduled_content\//);
    assert.doesNotMatch(p5, /agendar\s+no Meta Business Suite/);
    assert.match(p6, /--mark instagram=URL` só vem depois do horário/);
  });
});
