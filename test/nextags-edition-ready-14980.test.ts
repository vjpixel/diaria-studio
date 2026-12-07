/**
 * test/nextags-edition-ready-14980.test.ts (#14980)
 *
 * Regressão de cinco defeitos do fluxo da NexTags (#14918):
 *  1. `nextags-set-edition.ts` gravava `/p/{slug}` no campo de conta antes de
 *     a edição existir (Etapa 5: página ainda não mergeada, Schedule ainda não
 *     feito, editor ainda podia abortar). Agora só grava com o broadcast Kit
 *     agendado e a página mergeada para o mesmo slug.
 *  2. A URL gravada saía sem UTM, fora do emissor `instagram-nextags-edicao-14918`.
 *  3. O contador `counter:edicao:{rede}:{dia}` do Worker usava o dia UTC.
 *  4. O passo rodava na Etapa 5 (5c-2b); agora é o §6e-nextags da Etapa 6.
 *  5. O script não carregava o `.env` e dizia "NEXTAGS_API_KEY ausente".
 * Nenhum teste toca rede.
 */

import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkEditionReady, setEditionField } from "../scripts/nextags-set-edition.ts";
import { latestEditionClickCounterKey, nextagsEditionLink } from "../scripts/lib/shared/latest-edition-redirect.ts";
import { NEXTAGS_EDICAO_UTM } from "../scripts/lib/shared/utm-registry.ts";
import worker from "../workers/site/src/index.ts";
import type { Env } from "../workers/site/src/index.ts";

const SLUG = "nsa-e-big-techs-alertam";
const URL_OK = `https://diar.ia.br/p/${SLUG}`;

function dir(opts: { kit?: object | null; site?: object | null }): string {
  const d = mkdtempSync(join(tmpdir(), "nextags-14980-"));
  mkdirSync(join(d, "_internal"));
  writeFileSync(join(d, "_internal", "05-edition-url.txt"), `${URL_OK}\n`);
  if (opts.kit) writeFileSync(join(d, "_internal", "newsletter-kit-published.json"), JSON.stringify(opts.kit));
  if (opts.site) writeFileSync(join(d, "_internal", "site-page-published.json"), JSON.stringify(opts.site));
  return d;
}

const KIT_DRAFT = { broadcast_id: 1, status: "draft" };
const KIT_SCHEDULED = { broadcast_id: 1, status: "scheduled", scheduled_at: "2026-12-08T09:00:00Z" };
const SITE_MERGED = { published: true, merged: true, slug: SLUG };

function countingFetch(): { fetchImpl: typeof fetch; bodies: string[] } {
  const bodies: string[] = [];
  const fetchImpl = (async (_u: string, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return Response.json({ success: true });
  }) as unknown as typeof fetch;
  return { fetchImpl, bodies };
}

describe("#14980 nextags-set-edition só grava depois do Schedule e do merge da página", () => {
  const cases: Array<[string, { kit?: object | null; site?: object | null }, RegExp]> = [
    ["estado da Etapa 5 (rascunho Kit, PR da página aberto)", { kit: KIT_DRAFT, site: { published: true, merged: false, slug: SLUG } }, /não agendada/],
    ["sem estado do Kit", { kit: null, site: SITE_MERGED }, /não agendada/],
    ["agendado, página sem merge (bypass da trava)", { kit: KIT_SCHEDULED, site: { published: true, merged: false, slug: SLUG } }, /não mergeada/],
    ["agendado, sem state da página", { kit: KIT_SCHEDULED, site: null }, /não mergeada/],
    ["agendado, página mergeada de outro slug", { kit: KIT_SCHEDULED, site: { published: true, merged: true, slug: "outro" } }, /outro slug/],
  ];
  for (const [name, state, reason] of cases) {
    it(`${name}: skipped, sem chamar a API, inclusive com --apply`, async () => {
      const d = dir(state);
      try {
        const { fetchImpl, bodies } = countingFetch();
        const r = await setEditionField({ editionDir: d, apiKey: "k", fieldId: "7", apply: true, fetchImpl });
        assert.equal(r.status, "skipped");
        assert.match(r.reason ?? "", reason);
        assert.equal(bodies.length, 0);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    });
  }

  it("estado JSON ilegível não lança e vira skipped", () => {
    const d = dir({});
    try {
      writeFileSync(join(d, "_internal", "newsletter-kit-published.json"), "{nope");
      assert.match(checkEditionReady(d, URL_OK) ?? "", /não agendada/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("agendado + página mergeada: grava o permalink COM a UTM do chatbot", async () => {
    const d = dir({ kit: KIT_SCHEDULED, site: SITE_MERGED });
    try {
      assert.equal(checkEditionReady(d, URL_OK), null);
      const { fetchImpl, bodies } = countingFetch();
      const r = await setEditionField({ editionDir: d, apiKey: "k", fieldId: "7", apply: true, fetchImpl });
      assert.equal(r.status, "written");
      assert.equal(bodies.length, 1);
      const written = new URL(new URLSearchParams(bodies[0]).get("value") ?? "");
      assert.equal(written.origin + written.pathname, URL_OK);
      assert.equal(written.searchParams.get("utm_source"), NEXTAGS_EDICAO_UTM.source);
      assert.equal(written.searchParams.get("utm_medium"), NEXTAGS_EDICAO_UTM.medium);
      assert.equal(written.searchParams.get("utm_campaign"), NEXTAGS_EDICAO_UTM.campaign);
      assert.equal(r.url, written.toString());
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("#14980 contador de /edicao por dia BRT", () => {
  it("clique às 23:30 BRT conta no dia BRT, não no dia UTC seguinte", async () => {
    // 2026-12-08T02:30Z = 2026-12-07 23:30 BRT.
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-08T02:30:00Z") });
    try {
      const counters: Record<string, string> = {};
      const env = {
        ASSETS: { fetch: async () => new Response(`<rss><channel><item><link>${URL_OK}</link></item></channel></rss>`) },
        POLL: { get: async () => null },
        CURSOS_SUBSCRIBERS: {
          get: async (k: string) => counters[k] ?? null,
          put: async (k: string, v: string) => {
            counters[k] = v;
          },
        },
      } as unknown as Env;
      const res = await worker.fetch(new Request(nextagsEditionLink()), env);
      assert.equal(res.status, 302);
      assert.equal(counters[latestEditionClickCounterKey("instagram", "2026-12-07")], "1");
      assert.equal(counters[latestEditionClickCounterKey("instagram", "2026-12-08")], undefined);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("#14980 o passo da NexTags roda na Etapa 6, depois do Schedule", () => {
  const ROOT = join(import.meta.dirname, "..");
  const stage5 = readFileSync(join(ROOT, ".claude/agents/orchestrator-stage-5.md"), "utf8");
  const stage6 = readFileSync(join(ROOT, ".claude/agents/orchestrator-stage-6.md"), "utf8");

  it("a Etapa 5 não chama mais nextags-set-edition.ts", () => {
    assert.doesNotMatch(stage5, /npx tsx scripts\/nextags-set-edition\.ts/);
  });

  it("a Etapa 6 chama o script no §6e-nextags, depois do §6d-kit e do §6d-brevo e antes do §6f", () => {
    const kit = stage6.indexOf("### 6d-kit.");
    const brevo = stage6.indexOf("### 6d-brevo.");
    const nextags = stage6.indexOf("### 6e-nextags.");
    const sentinel = stage6.indexOf("### 6f.");
    const call = stage6.indexOf("npx tsx scripts/nextags-set-edition.ts --edition-dir {EDITION_DIR} --apply");
    for (const [nome, pos] of Object.entries({ kit, brevo, nextags, sentinel, call })) assert.ok(pos >= 0, `${nome} ausente`);
    assert.ok(kit < brevo && brevo < nextags && nextags < call && call < sentinel, "ordem 6d-kit < 6d-brevo < 6e-nextags < 6f");
  });
});

describe("#14980 o script carrega o .env antes de ler a chave", () => {
  it("main() chama loadProjectEnv() antes de process.env.NEXTAGS_API_KEY", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "scripts", "nextags-set-edition.ts"), "utf8");
    const main = src.slice(src.indexOf("async function main("));
    const load = main.indexOf("loadProjectEnv()");
    const read = main.indexOf("process.env.NEXTAGS_API_KEY");
    assert.ok(load >= 0, "main() sem loadProjectEnv()");
    assert.ok(read > load, "process.env.NEXTAGS_API_KEY lido antes de carregar o .env");
    assert.match(src, /import \{ loadProjectEnv \} from "\.\/lib\/env-loader\.ts";/);
  });
});
