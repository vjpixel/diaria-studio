/**
 * test/publish-shorts-corte-repost-window-15569.test.ts (#15569)
 *
 * Achado do self-review da PR #15567: no corte com `corte_via_timer`, a rodada
 * `--publish` feita na janela do timer do corte (de 10 min antes do horário até
 * uma cadência antes do teto de 3 h) entrega o `linkedin_profile` ao timer
 * (`skip_delegated`) e o repost da página saía `skip_invalid` com `retryAt`
 * (#12761). O `owners[]` dava a ele o dono `agent-scheduled-task` ("a skill cria
 * uma task agendada one-shot"), mas o timer do corte já leva o repost junto com
 * o perfil (`companions`, #13733): o plano mandava criar a task que a skill
 * `/diaria-serie-vertical` diz para não criar (episódios 3 e 4). Agora o repost
 * vira `skip_delegated` com dono `timer-300` (`Diaria-Shorts-Cortes`). Sem rede,
 * sem publicar nada.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planShortsPublish } from "../scripts/publish-shorts/plan.ts";
import { delegateCorteRepostToTimer } from "../scripts/publish-shorts/linkedin.ts";
import type { ShortsPlanItem } from "../scripts/publish-shorts/_shared.ts";
import type { ResolvedFacebookPage } from "../scripts/lib/facebook-pages.ts";

const REPOST = "linkedin_page_repost";
const shorts = {
  facebook_pages: ["diaria"],
  instagram: true,
  linkedin_profile: true,
  linkedin_page_repost: true,
  x: false,
  threads_profile: true,
  linkedin_profile_via_timer: true,
  threads_profile_via_timer: true,
  instagram_backend: "timer-300",
  instagram_api_max_seconds_by_account: { diaria: null },
  corte_via_timer: true,
  schedule: { rotation_times: ["06:30", "08:00", "12:00"], rotation_start: "2026-10-26", rotation_end: "2026-11-13", default_time: "12:00" },
};
const page = (slug: string): ResolvedFacebookPage => ({ slug, enabled: true, pageId: `id-${slug}`, token: "tok", missing: [], utmContent: null });
const planBase = {
  aammdd: "261122",
  reviewedMd: "",
  config: { publishing: { shorts } },
  pages: [page("diaria")],
  instagramReady: true,
  published: { aammdd: "261122", entries: [] },
  video: { path: "/videos/corte-guia-261116.mp4", exists: true, sizeBytes: 10 },
  videoDurationSeconds: 50,
  threadsPersonal: { ready: true } as const,
  linkedinPersonal: { ready: true } as const,
  publicVideo: { ready: true } as const,
  youtubeApi: { ready: true } as const,
  corte: { slug: "guia-261116", hhmm: "12:00", title: "Novo Gemini: 3 dicas", hook: "A IA do Google mudou." },
};
const AT = Date.parse("2026-11-22T15:00:00.000Z"); // 12:00 BRT, horário do corte
const at = (min: number) => new Date(AT + min * 60_000);

describe("#15569 planShortsPublish: repost do corte na janela do timer", () => {
  for (const [label, now] of [
    ["5 min antes do horário", at(-5)],
    ["5 min depois", at(5)],
    ["2 h depois", at(120)],
  ] as const) {
    it(`${label}: perfil skip_delegated e o repost é do timer do corte, sem task one-shot`, () => {
      const p = planShortsPublish({ ...planBase, now });
      assert.equal(p.items.find((i) => i.destination === "linkedin_profile")?.action, "skip_delegated");
      const repost = p.items.find((i) => i.destination === REPOST) as { action: string; detail?: string };
      assert.equal(repost.action, "skip_delegated");
      assert.match(repost.detail ?? "", /Diaria-Shorts-Cortes/);
      const owner = p.owners.find((o) => o.destination === REPOST)!;
      assert.equal(owner.by, "timer-300", "antes: agent-scheduled-task (task one-shot) ou agent");
      assert.equal(owner.task, "Diaria-Shorts-Cortes");
      assert.doesNotMatch(owner.note, /one-shot/);
      assert.ok(!p.owners.some((o) => o.by === "agent-scheduled-task" && o.destination === REPOST));
      assert.ok(!p.warnings.some((w) => w.startsWith(`${REPOST}:`)), "o aviso de repost bloqueado sai junto");
    });
  }

  it("sem corte_via_timer a janela não existe e nada muda", () => {
    const off = { publishing: { shorts: { ...shorts, corte_via_timer: false } } };
    const p = planShortsPublish({ ...planBase, config: off, now: at(5) });
    assert.notEqual(p.items.find((i) => i.destination === REPOST)?.action, "skip_delegated");
  });
});

describe("#15569 delegateCorteRepostToTimer: perfil skip_delegated", () => {
  const profile: ShortsPlanItem = { destination: "linkedin_profile", mode: "api", action: "skip_delegated", detail: "timer do corte" };
  const blocked = (retryAt?: string): ShortsPlanItem => ({
    destination: REPOST,
    mode: "guided",
    action: "skip_invalid",
    detail: "repost só depois do perfil",
    ...(retryAt ? { retryAt } : {}),
  });

  it("repost skip_invalid com retryAt vira skip_delegated do timer", () => {
    const out = delegateCorteRepostToTimer([profile, blocked("2026-11-22T15:30:00.000Z")], "guia-261116", "261122");
    assert.equal(out[1].action, "skip_delegated");
    assert.match((out[1] as { detail: string }).detail, /--only linkedin_page_repost --publish --confirm-publish 261122/);
  });

  it("sem retryAt (perfil sem saída automática, cadeia vencida) o bloqueio fica", () => {
    const out = delegateCorteRepostToTimer([profile, blocked()], "guia-261116", "261122");
    assert.equal(out[1].action, "skip_invalid");
  });

  it("perfil em skip_late (o agente publica com --now) não delega o repost", () => {
    const late: ShortsPlanItem = { destination: "linkedin_profile", mode: "api", action: "skip_late", detail: "passou" };
    const out = delegateCorteRepostToTimer([late, blocked("2026-11-22T18:00:00.000Z")], "guia-261116", "261122");
    assert.equal(out[1].action, "skip_invalid");
  });
});
