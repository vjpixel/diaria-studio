/**
 * publish-weekly-social.test.ts (#4101, restrito ao Instagram + seleção por
 * clique pelo #4483)
 *
 * Cobre:
 *   - computeWeeklyScheduledAt (pura, baseada em `saturday` — nunca Date.now()).
 *   - resolveDestaqueImageUrl / resolveWeeklyImageUrls (leitura de disco,
 *     paramétrica em `n` — a seleção por clique pode escolher D1, D2 ou D3;
 *     #4513: itens de RADAR/USE MELHOR sem `destaqueNumber` acionam a
 *     geração sob demanda via `sectionCardGenerator` injetado — NUNCA o
 *     gerador real, que chamaria API de imagem paga).
 *   - `--manifest-only`: emite o manifest de posts sem clicks, sem escrever
 *     nada em disco e sem calcular seleção.
 *   - Integração: semana sem candidatos válidos → o script encerra ANTES de
 *     qualquer chamada de rede (nunca lança por falta de credenciais Worker,
 *     porque nunca chega a precisar delas).
 *   - main() de ponta a ponta com rede MOCKADA (undici MockAgent,
 *     disableNetConnect()) cobrindo: seleção por clique cruzando o cache
 *     Beehiiv, carrossel de N imagens (1 por item selecionado, cada uma
 *     resolvida pelo destaque/edição de origem do item), semana
 *     materialmente incompleta (`--force-incomplete-week`), horário
 *     inválido, retry do Worker queue.
 *
 * #6222: `MockAgent.disableNetConnect()` cobre `fetch`/undici (todos os
 * publishers deste script usam `fetch`), mas NÃO cobre `node:https`/
 * `node:http` — o caminho que `uploadTextToWorkerKV`/`uploadImageToWorkerKV`
 * (scripts/lib/cloudflare-kv-upload.ts) usam. `installNetworkRequestGuard`
 * (file-wide, abaixo) fecha essa lacuna pra este arquivo inteiro, inclusive
 * os describes ANTES de "main(): dispatch mockado" que não tinham nenhuma
 * proteção de rede. O teste de integração que spawna o CLI real como
 * SUBPROCESSO (linha ~419) fica FORA do alcance desse guard (processo
 * separado) — isolado à parte, limpando explicitamente as env vars de
 * credencial antes do spawn (ver comentário no teste).
 */

import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { installNetworkRequestGuard } from "./_helpers/network-guard.ts";
import {
  computeWeeklyScheduledAt,
  resolveDestaqueImageUrl,
  resolveWeeklyImageUrls,
  weekRangeLabel,
  buildFlatCardTexts,
  DEFAULT_WEEKLY_TIME,
  WEEKLY_MIN_ITEMS,
  enqueueWeeklyLinkedIn,
  prepareWeeklyLinkedInDocument,
  linkedInDocumentFallbackFingerprint,
  main,
  weeklySendUnknownHint,
  enqueueWeeklyWorkerCarousel,
  weeklyWorkerQueueIdempotencyKey,
} from "../scripts/publish-weekly-social.ts";
import { WorkerQueueError } from "../scripts/lib/worker-queue-client.ts";
import type { InstagramRankedCandidate } from "../scripts/lib/weekly-instagram-select.ts";
import { sectionCardCacheKey, type SectionCardGenerator } from "../scripts/lib/weekly-instagram-ondemand-card.ts";
import type { FlatCardGenerator } from "../scripts/lib/weekly-flat-card.ts";
import type { NewsCardGenerator } from "../scripts/lib/weekly-carousel-news-card.ts";
import { buildDailyCarouselCtaText, DAILY_CAROUSEL_LAYOUT } from "../scripts/lib/daily-carousel-card.ts";

const __ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// #6222: guard de rede file-wide — ver docstring do topo do arquivo.
let __restoreNetworkGuard6222: () => void;
before(() => {
  __restoreNetworkGuard6222 = installNetworkRequestGuard();
});
after(() => {
  __restoreNetworkGuard6222();
});

/**
 * Fake do gerador de card capa/CTA (#5330) — nunca chama sharp/font/upload
 * real, só devolve uma URL determinística por kvKey (mesmo padrão dos fakes
 * de `sectionCardGenerator` já usados neste arquivo). Todo `main()` chamado
 * com `--schedule` precisa disso: sem injetar, cairia no
 * `defaultFlatCardGenerator` real (checa fonte de marca + upload de
 * verdade pro KV Cloudflare — nunca exercitado em teste).
 */
const fakeFlatCardGenerator: FlatCardGenerator = async ({ kvKey }) => ({
  url: `https://cdn.example.com/flat/${kvKey}`,
});

/**
 * Fake do gerador de card de notícia RECOMPOSTO (#5330) — nunca chama
 * `generateCard`/sharp/upload real (o arquivo de arte-base não existe nos
 * fixtures de teste, só a URL antiga é fixturada via `addImageFixture`,
 * irrelevante pro caminho novo). Devolve uma URL determinística a partir do
 * `kvKey` (que já embute editionDate+destaque+carouselKey) — mesma
 * convenção de `fakeFlatCardGenerator`.
 */
const fakeNewsCardGenerator: NewsCardGenerator = async ({ kvKey }) => ({
  url: `https://cdn.example.com/news/${kvKey}`,
});

function candidateFixture(
  overrides: Partial<InstagramRankedCandidate> & Pick<InstagramRankedCandidate, "title" | "url" | "editionDate" | "destaqueNumber">,
): InstagramRankedCandidate {
  return {
    body: "",
    why: "",
    category: "NOTÍCIAS",
    kind: "destaque",
    uniqueVerifiedClicks: 0,
    webUniqueClicks: 0,
    opens: 100,
    ratePct: 0,
    excluded: false,
    hasClickData: true,
    ...overrides,
  };
}

describe("computeWeeklyScheduledAt", () => {
  it("usa a data do sábado passada, nunca Date.now()", () => {
    const iso = computeWeeklyScheduledAt({ saturday: "260801", timezone: "America/Sao_Paulo" });
    assert.match(iso, /^2026-08-01T\d{2}:\d{2}:00[+-]\d{2}:\d{2}$/);
    assert.ok(iso.startsWith(`2026-08-01T${DEFAULT_WEEKLY_TIME}`));
  });

  it("aceita --time override", () => {
    const iso = computeWeeklyScheduledAt({ saturday: "260801", time: "09:15", timezone: "America/Sao_Paulo" });
    assert.ok(iso.startsWith("2026-08-01T09:15"));
  });

  it("rejeita time em formato inválido", () => {
    assert.throws(() => computeWeeklyScheduledAt({ saturday: "260801", time: "9h", timezone: "America/Sao_Paulo" }));
  });

  it("rejeita saturday em formato inválido", () => {
    assert.throws(() => computeWeeklyScheduledAt({ saturday: "2026-08-01", timezone: "America/Sao_Paulo" }));
  });

  it("#5330: dayOffset=0 (default) agenda no PRÓPRIO sábado — modo 'highlights'", () => {
    const iso = computeWeeklyScheduledAt({ saturday: "260815", timezone: "America/Sao_Paulo" });
    assert.ok(iso.startsWith("2026-08-15T"));
  });

  it("#5330: dayOffset=1 agenda no domingo seguinte — modo 'clicked'", () => {
    const iso = computeWeeklyScheduledAt({ saturday: "260815", timezone: "America/Sao_Paulo", dayOffset: 1 });
    assert.ok(iso.startsWith("2026-08-16T"));
  });

  it("#5330: dayOffset cruza mês corretamente (aritmética de Date, não lógica de calendário manual)", () => {
    const iso = computeWeeklyScheduledAt({ saturday: "260831", timezone: "America/Sao_Paulo", dayOffset: 1 });
    assert.ok(iso.startsWith("2026-09-01T"), `esperava cruzar pra setembro, veio ${iso}`);
  });
});

describe("weekRangeLabel (#5330 — rodapé do card capa/CTA)", () => {
  it("formata primeiro e último dia da janela + mês abreviado em pt-BR", () => {
    assert.equal(weekRangeLabel(["260810", "260811", "260812", "260813", "260814"]), "10–14 ago");
  });

  it("janela vazia retorna string vazia (nunca lança)", () => {
    assert.equal(weekRangeLabel([]), "");
  });

  it("janela de 1 dia só (edge case) usa o mesmo dia nos dois lados", () => {
    assert.equal(weekRangeLabel(["260810"]), "10–10 ago");
  });

  it("#5330 fleet review (correctness): semana cruzando mês rotula CADA dia com o mês certo (achado — mês do último dia mislabelava o 1º)", () => {
    assert.equal(weekRangeLabel(["260831", "260901", "260902", "260903", "260904"]), "31 ago–4 set");
  });
});

describe("buildFlatCardTexts (#5330 — textos dos slides sem foto, por modo)", () => {
  it("modo 'highlights': título de capa é 'Os principais destaques de IA da semana'", () => {
    const texts = buildFlatCardTexts("highlights", ["260810", "260811", "260812", "260813", "260814"]);
    assert.equal(texts.cover.title, "Os principais destaques de IA da semana");
    assert.equal(texts.cover.footer, "10–14 ago · diar.ia.br");
  });

  it("modo 'clicked': título de capa é 'As notícias de IA mais lidas da semana' (#7571)", () => {
    const texts = buildFlatCardTexts("clicked", ["260810", "260811", "260812", "260813", "260814"]);
    assert.equal(texts.cover.title, "As notícias de IA mais lidas da semana");
  });

  it("CTA final é IDÊNTICO nos dois modos (convite pra assinar não depende de qual carrossel é)", () => {
    const highlights = buildFlatCardTexts("highlights", ["260810"]);
    const clicked = buildFlatCardTexts("clicked", ["260810"]);
    assert.deepEqual(highlights.cta, clicked.cta);
  });

  it("CTA final da retro é o MESMO card do carrossel diário (pedido do editor 25/10/2026)", () => {
    // Regressão: a retro tinha texto próprio ("A edição completa chega no seu
    // e-mail. Assine em diar.ia.br.", kicker "Grátis, toda manhã") e divergia
    // do último slide dos carrosséis diários.
    const { cta } = buildFlatCardTexts("highlights", ["260810"]);
    assert.deepEqual(cta, buildDailyCarouselCtaText());
    assert.equal(cta.kicker, "Newsletter grátis"); // #14841
  });
});

describe("resolveDestaqueImageUrl (#4483 — paramétrico em n, D1/D2/D3)", () => {
  it("retorna null quando 06-public-images.json não existe", () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-img-"));
    try {
      assert.equal(resolveDestaqueImageUrl(root, 1), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lê a URL pública 4x5 do destaque N, com fallback pra 1x1 do mesmo N", () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-img-"));
    try {
      writeFileSync(
        resolve(root, "06-public-images.json"),
        JSON.stringify({ images: { d2: { url: "https://cdn.example.com/d2-1x1.jpg" } } }),
        "utf8",
      );
      assert.equal(resolveDestaqueImageUrl(root, 2), "https://cdn.example.com/d2-1x1.jpg");
      assert.equal(resolveDestaqueImageUrl(root, 1), null, "não deveria cair pro d1 quando pedido d1 sem imagem");

      writeFileSync(
        resolve(root, "06-public-images.json"),
        JSON.stringify({
          images: {
            d2: { url: "https://cdn.example.com/d2-1x1.jpg" },
            d2_4x5: { url: "https://cdn.example.com/d2-4x5.jpg" },
          },
        }),
        "utf8",
      );
      assert.equal(resolveDestaqueImageUrl(root, 2), "https://cdn.example.com/d2-4x5.jpg");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("resolveWeeklyImageUrls (#4146/#4483 — 1 imagem por item, pelo destaque/edição de origem)", () => {
  function makeEditionsWithImages(root: string, items: { date: string; n: 1 | 2 | 3 }[], missingIndex?: number): void {
    items.forEach(({ date, n }, i) => {
      const dir = resolve(root, date);
      mkdirSync(dir, { recursive: true });
      if (i === missingIndex) return;
      const publicImagesPath = resolve(dir, "06-public-images.json");
      // Merge em vez de overwrite — 2 itens da MESMA edição (destaques
      // diferentes) escrevem no MESMO arquivo em invocações separadas.
      const existing = existsSync(publicImagesPath) ? JSON.parse(readFileSync(publicImagesPath, "utf8")) : { images: {} };
      existing.images[`d${n}`] = { url: `https://cdn.example.com/${date}-d${n}.jpg` };
      writeFileSync(publicImagesPath, JSON.stringify(existing), "utf8");
    });
  }

  it("retorna 1 URL por item, na ordem de `items`, cada uma resolvida pelo destaque/edição PRÓPRIOS do item", async () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-carousel-"));
    try {
      const spec: { date: string; n: 1 | 2 | 3 }[] = [
        { date: "260727", n: 1 },
        { date: "260727", n: 2 }, // 2 itens da MESMA edição, destaques diferentes
        { date: "260729", n: 3 },
      ];
      makeEditionsWithImages(root, spec);
      const items = spec.map((s) => candidateFixture({ title: `T ${s.date}-d${s.n}`, url: `https://x/${s.date}-${s.n}`, editionDate: s.date, destaqueNumber: s.n }));
      const result = await resolveWeeklyImageUrls(items, root);
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.deepEqual(result.urls, spec.map((s) => `https://cdn.example.com/${s.date}-d${s.n}.jpg`));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retorna ok:false apontando edição+destaque que falhou, quando um item não resolve imagem", async () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-carousel-"));
    try {
      const spec: { date: string; n: 1 | 2 | 3 }[] = [
        { date: "260727", n: 1 },
        { date: "260728", n: 2 },
      ];
      makeEditionsWithImages(root, spec, 1); // 260728/d2 sem imagem
      const items = spec.map((s) => candidateFixture({ title: `T`, url: `https://x/${s.date}`, editionDate: s.date, destaqueNumber: s.n }));
      const result = await resolveWeeklyImageUrls(items, root);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.missingEditionDate, "260728");
        assert.equal(result.missingDestaqueNumber, 2);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolve a imagem mesmo com a edição em layout NESTED (data/editions/{AAMM}/{AAMMDD}, #5xxx)", async () => {
    // Regressão: `resolveWeeklyImageUrls` montava `resolve(editionsRoot, date)`
    // direto, ignorando o layout nested pós-migração (#3024) — mesma classe
    // de bug do #3030/#3031 corrigida em `resolveWeeklyEditionDirs`.
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-carousel-nested-"));
    try {
      const nestedDir = resolve(root, "2607", "260727");
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(
        resolve(nestedDir, "06-public-images.json"),
        JSON.stringify({ images: { d1: { url: "https://cdn.example.com/260727-d1.jpg" } } }),
        "utf8",
      );
      const items = [candidateFixture({ title: "T", url: "https://x/260727", editionDate: "260727", destaqueNumber: 1 })];
      const result = await resolveWeeklyImageUrls(items, root);
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.deepEqual(result.urls, ["https://cdn.example.com/260727-d1.jpg"]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("resolveWeeklyImageUrls — item de RADAR/USE MELHOR sem destaqueNumber (#4513, card sob demanda)", () => {
  function sectionCandidateFixture(
    overrides: Partial<InstagramRankedCandidate> & Pick<InstagramRankedCandidate, "title" | "url" | "editionDate">,
  ): InstagramRankedCandidate {
    return {
      body: "",
      why: "",
      category: "RADAR",
      kind: "section",
      section: "radar",
      uniqueVerifiedClicks: 0,
      webUniqueClicks: 0,
      opens: 100,
      ratePct: 0,
      excluded: false,
      hasClickData: true,
      ...overrides,
    };
  }

  it("aciona o gerador injetado (nunca o real) e usa a URL retornada no carrossel", async () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-carousel-ondemand-"));
    try {
      mkdirSync(resolve(root, "260727"), { recursive: true });
      let calls = 0;
      const fakeGenerator: SectionCardGenerator = async ({ item, destaqueId }) => {
        calls++;
        assert.equal(item.section, "radar");
        assert.match(destaqueId, /^d9\d+$/);
        return { url: "https://cdn.example.com/radar-card-sob-demanda.jpg" };
      };
      const items = [sectionCandidateFixture({ title: "Item de Radar vencedor", url: "https://exemplo.com/radar-item", editionDate: "260727" })];
      const result = await resolveWeeklyImageUrls(items, root, { sectionCardGenerator: fakeGenerator });
      assert.equal(result.ok, true);
      if (result.ok) assert.deepEqual(result.urls, ["https://cdn.example.com/radar-card-sob-demanda.jpg"]);
      assert.equal(calls, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("item de destaque (D1/D2/D3) NUNCA aciona o gerador sob demanda — só resolve o card pré-gerado", async () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-carousel-mixed-"));
    try {
      const dir = resolve(root, "260727");
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, "06-public-images.json"), JSON.stringify({ images: { d1: { url: "https://cdn.example.com/260727-d1.jpg" } } }), "utf8");

      let calls = 0;
      const fakeGenerator: SectionCardGenerator = async () => {
        calls++;
        return { url: "https://should-not-be-used.example.com" };
      };
      const items = [
        candidateFixture({ title: "D1 pré-gerado", url: "https://exemplo.com/d1", editionDate: "260727", destaqueNumber: 1 }),
      ];
      const result = await resolveWeeklyImageUrls(items, root, { sectionCardGenerator: fakeGenerator });
      assert.equal(result.ok, true);
      if (result.ok) assert.deepEqual(result.urls, ["https://cdn.example.com/260727-d1.jpg"]);
      assert.equal(calls, 0, "destaque D1/D2/D3 nunca deveria acionar a geração sob demanda");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("mistura destaque + item de seção no mesmo carrossel — cada um resolve pelo caminho certo", async () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-carousel-mixed2-"));
    try {
      const dir = resolve(root, "260727");
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, "06-public-images.json"), JSON.stringify({ images: { d1: { url: "https://cdn.example.com/260727-d1.jpg" } } }), "utf8");

      let calls = 0;
      const fakeGenerator: SectionCardGenerator = async () => {
        calls++;
        return { url: "https://cdn.example.com/use-melhor-card-gerado.jpg" };
      };
      const items = [
        candidateFixture({ title: "D1 pré-gerado", url: "https://exemplo.com/d1", editionDate: "260727", destaqueNumber: 1 }),
        sectionCandidateFixture({ title: "Tutorial vencedor", url: "https://exemplo.com/use-melhor-item", editionDate: "260727", section: "use_melhor", category: "USE MELHOR" }),
      ];
      const result = await resolveWeeklyImageUrls(items, root, { sectionCardGenerator: fakeGenerator });
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.deepEqual(result.urls, ["https://cdn.example.com/260727-d1.jpg", "https://cdn.example.com/use-melhor-card-gerado.jpg"]);
      }
      assert.equal(calls, 1, "só o item de seção deveria acionar o gerador — 1 chamada, não 2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("gerador falha → ok:false com onDemandError, cancela o carrossel inteiro (não publica parcial)", async () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-carousel-fail-"));
    try {
      mkdirSync(resolve(root, "260727"), { recursive: true });
      const fakeGenerator: SectionCardGenerator = async () => {
        throw new Error("falha simulada de geração sob demanda");
      };
      const items = [sectionCandidateFixture({ title: "Item que falha", url: "https://exemplo.com/radar-falha", editionDate: "260727" })];
      const result = await resolveWeeklyImageUrls(items, root, { sectionCardGenerator: fakeGenerator });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.missingEditionDate, "260727");
        assert.match(result.onDemandError ?? "", /falha simulada de geração sob demanda/);
        assert.equal(result.missingDestaqueNumber, undefined);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cache hit (06-public-images.json já tem o card de seção) — reusa sem chamar o gerador", async () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-weekly-carousel-cachehit-"));
    try {
      const dir = resolve(root, "260727");
      mkdirSync(dir, { recursive: true });
      const item = sectionCandidateFixture({ title: "Item já gerado antes", url: "https://exemplo.com/radar-cache", editionDate: "260727" });
      const cacheKey = sectionCardCacheKey("radar", item.url);
      writeFileSync(resolve(dir, "06-public-images.json"), JSON.stringify({ images: { [cacheKey]: { url: "https://cdn.example.com/radar-cacheado.jpg" } } }), "utf8");

      let calls = 0;
      const fakeGenerator: SectionCardGenerator = async () => {
        calls++;
        return { url: "https://should-not-be-called.example.com" };
      };
      const result = await resolveWeeklyImageUrls([item], root, { sectionCardGenerator: fakeGenerator });
      assert.equal(result.ok, true);
      if (result.ok) assert.deepEqual(result.urls, ["https://cdn.example.com/radar-cacheado.jpg"]);
      assert.equal(calls, 0, "card já cacheado nunca deveria re-gerar");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("integração: semana sem candidatos válidos — nenhum publisher é chamado", () => {
  it("script encerra sem lançar e sem exigir credenciais do Worker", () => {
    const editionsRoot = mkdtempSync(join(tmpdir(), "diaria-weekly-empty-"));
    const dataRootDir = mkdtempSync(join(tmpdir(), "diaria-weekly-empty-data-"));
    try {
      const result = spawnSync(
        "npx",
        [
          "tsx",
          resolve(__ROOT, "scripts/publish-weekly-social.ts"),
          "--saturday",
          "260801",
          "--editions-root",
          editionsRoot,
          "--schedule", "--allow-why-fallback", // mesmo com --schedule, não deve tentar publicar nada
        ],
        {
          cwd: __ROOT,
          encoding: "utf8",
          // #6222: subprocesso separado — o `MockAgent`/network-guard do
          // processo PAI não alcança aqui. Numa máquina com `.env` real
          // (editor, `300`), `loadProjectEnv()` (chamado dentro do
          // script) populava credenciais REAIS de Worker/Facebook/Cloudflare
          // em `process.env` — herdadas por este spawn via `...process.env`
          // — que, se algum código sob teste chegasse a tentar publicar
          // (mesmo que a asserção espere "nada publicado"), abriria conexão
          // de rede real com credencial real. Zera TODAS explicitamente,
          // não só a que o teste original cobria (`DIARIA_LINKEDIN_CRON_TOKEN`).
          env: {
            ...process.env,
            DIARIA_LINKEDIN_CRON_URL: "",
            DIARIA_LINKEDIN_CRON_TOKEN: "",
            FACEBOOK_PAGE_ID: "",
            FACEBOOK_PAGE_ACCESS_TOKEN: "",
            CLOUDFLARE_ACCOUNT_ID: "",
            CLOUDFLARE_WORKERS_TOKEN: "",
          },
          shell: process.platform === "win32",
        },
      );
      assert.equal(result.status, 0, `stderr: ${result.stderr}`);
      assert.ok(
        (result.stdout ?? "").includes("NÃO será publicado"),
        `stdout deveria explicar que nada foi publicado: ${result.stdout}`,
      );
    } finally {
      rmSync(editionsRoot, { recursive: true, force: true });
      rmSync(dataRootDir, { recursive: true, force: true });
    }
  });
});

// ─── main() de ponta a ponta — rede mockada, sem `data/` real ─────────────

function makeReviewedMd(destaques: { n: 1 | 2 | 3; title: string; url: string }[]): string {
  return destaques
    .map((d) => `DESTAQUE ${d.n} | Notícias\n${d.title}\n${d.url}\n\nCorpo do D${d.n}.\n\nPor que isso importa:\nExplicação D${d.n}.`)
    .join("\n\n---\n\n");
}

function setupEdition(root: string, date: string, destaques: { n: 1 | 2 | 3; title: string; url: string }[]): string {
  const dir = resolve(root, date);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "02-reviewed.md"), makeReviewedMd(destaques), "utf8");
  return dir;
}

function addImageFixture(dir: string, n: 1 | 2 | 3, imageUrl: string): void {
  const publicImagesPath = resolve(dir, "06-public-images.json");
  const existing = existsSync(publicImagesPath) ? JSON.parse(readFileSync(publicImagesPath, "utf8")) : { images: {} };
  existing.images[`d${n}`] = { url: imageUrl };
  writeFileSync(publicImagesPath, JSON.stringify(existing), "utf8");
}

/**
 * `slug: id` é default, não incondicional (#8233 fixer) — `isPublicEdition`
 * (`edition-cache-reader.ts`) trata `slug` ausente/vazio como NÃO-público, e
 * `loadUnifiedPostsForRanking` (que `publish-weekly-social.ts` passou a usar
 * pra selecionar candidatos públicos, #8233) filtra em cima disso. Nenhum
 * ID de fixture usado neste arquivo (`post_a`, `post_1220`, ...) começa com
 * `teste-`/termina em `-patronos`, então o default é seguro. Caller que
 * passar `slug` explícito no literal de `post` continua vencendo.
 */
function writeCachePost(dataRoot: string, id: string, post: unknown): void {
  const dir = resolve(dataRoot, "beehiiv-cache/posts");
  mkdirSync(dir, { recursive: true });
  const withSlug = { slug: id, ...(post as Record<string, unknown>) };
  writeFileSync(resolve(dir, `${id}.json`), JSON.stringify(withSlug), "utf8");
}

/** #6185: escreve um broadcast Kit em `data/kit-cache/broadcasts/{id}.json`
 *  — mesmo shape que `normalizeKitBroadcast` (`edition-cache-reader.ts`)
 *  espera (`RawKitBroadcastFile` = `KitBroadcastSummary` + `clicks`
 *  opcional). Usado pra provar que a seleção por clique do carrossel
 *  semanal do Instagram lê edições de origem Kit, não só Beehiiv — mesmo
 *  padrão de `test/select-linkedin-weekly-integration.test.ts`.
 *
 * Default de `public_url` (#8233 fixer) — `normalizeKitBroadcast` nunca lê
 * um campo `slug` do JSON bruto: o slug de um post Kit é sempre DERIVADO de
 * `public_url` via `slugFromUrl`. Sem ele, `isPublicEdition` trata o post
 * como sem slug (não-público) e `loadUnifiedPostsForRanking` o filtra
 * inteiro — era exatamente isso que fazia o CLI abortar com "dado de
 * clique INCOMPLETO" (o fixture Kit desaparecia do pool). ID usado aqui
 * (`900_1221`) nunca colide com `teste-*`/`-patronos`. */
function writeKitCachePost(dataRoot: string, id: string | number, broadcast: unknown): void {
  const dir = resolve(dataRoot, "kit-cache/broadcasts");
  mkdirSync(dir, { recursive: true });
  const withPublicUrl = { public_url: `https://diar.ia.br/p/kit-${id}`, ...(broadcast as Record<string, unknown>) };
  writeFileSync(resolve(dir, `${id}.json`), JSON.stringify(withPublicUrl), "utf8");
}

function epochFor(aammdd: string): number {
  const yy = Number(aammdd.slice(0, 2));
  const mm = Number(aammdd.slice(2, 4));
  const dd = Number(aammdd.slice(4, 6));
  return Math.floor(new Date(2000 + yy, mm - 1, dd, 8, 0, 0).getTime() / 1000);
}

function aammddOf(d: Date): string {
  const yy = String(d.getFullYear() % 100).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yy}${mm}${dd}`;
}

describe("main(): dispatch mockado", () => {
  let mockAgent: MockAgent;
  let originalDispatcher: ReturnType<typeof getGlobalDispatcher>;
  const originalEnv = { ...process.env };
  const originalExit = process.exit;
  let exitCode: number | null = null;
  let editionsRoot: string;
  let dataRoot: string;

  function mockExit(): void {
    exitCode = null;
    // @ts-expect-error mocking process.exit pra não matar o processo de teste
    process.exit = (code?: number) => {
      exitCode = code ?? 0;
      throw new Error("__mocked_exit__");
    };
  }
  function restoreExit(): void {
    process.exit = originalExit;
  }
  async function expectMockedExit(fn: () => Promise<void>, expectedCode: number): Promise<void> {
    mockExit();
    try {
      await fn();
      assert.fail("esperava throw via process.exit mockado");
    } catch (e) {
      if (!(e instanceof Error) || e.message !== "__mocked_exit__") throw e;
      assert.equal(exitCode, expectedCode);
    } finally {
      restoreExit();
    }
  }

  before(() => {
    originalDispatcher = getGlobalDispatcher();
  });

  after(() => {
    setGlobalDispatcher(originalDispatcher);
  });

  beforeEach(() => {
    // O `--schedule` recusa horário no passado, e os sábados daqui são 25/12/2027 (#17780).
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-29T12:00:00-03:00") });
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    editionsRoot = mkdtempSync(join(tmpdir(), "diaria-weekly-dispatch-"));
    dataRoot = mkdtempSync(join(tmpdir(), "diaria-weekly-data-"));
    process.env.DIARIA_LINKEDIN_CRON_URL = "https://worker.test";
    process.env.DIARIA_LINKEDIN_CRON_TOKEN = "tok123";
  });

  afterEach(async () => {
    mock.timers.reset();
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    rmSync(editionsRoot, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
    await mockAgent.close();
  });

  describe("--manifest-only", () => {
    it("emite posts_needing_clicks sem calcular seleção nem escrever nada em disco", async () => {
      const saturday = new Date(2027, 11, 25); // futuro, evita colisão com testes de horário passado
      const saturdayStr = aammddOf(saturday);
      setupEdition(editionsRoot, "271220", [{ n: 1, title: "Título A", url: "https://exemplo.com/a" }]);
      writeCachePost(dataRoot, "post_a", {
        id: "post_a",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: { email: { clicks: 3, unique_opens: 100 }, clicks: [] },
      });

      let captured = "";
      const originalLog = console.log;
      console.log = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      try {
        await main(["--saturday", saturdayStr, "--editions-root", editionsRoot, "--manifest-only"], { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator });
      } finally {
        console.log = originalLog;
      }
      const parsed = JSON.parse(captured);
      assert.equal(parsed.posts_needing_clicks.length, 1);
      assert.equal(parsed.posts_needing_clicks[0].id, "post_a");
      assert.equal(existsSync(resolve(dataRoot, "weekly")), false, "--manifest-only não deveria escrever nada em data/weekly");
    });

    it("#5330: modo 'highlights' sempre retorna posts_needing_clicks vazio — não ranqueia por clique, nada pra enriquecer", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      setupEdition(editionsRoot, "271220", [{ n: 1, title: "Título A", url: "https://exemplo.com/a" }]);
      // MESMO post não-enriquecido do teste acima (email.clicks>0, stats.clicks
      // vazio) — em modo clicked isso apareceria em posts_needing_clicks;
      // em highlights não deveria, porque o modo nem olha pra esse dado.
      writeCachePost(dataRoot, "post_a", {
        id: "post_a",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: { email: { clicks: 3, unique_opens: 100 }, clicks: [] },
      });

      let captured = "";
      const originalLog = console.log;
      console.log = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      try {
        await main(
          ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--manifest-only"],
          { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
        );
      } finally {
        console.log = originalLog;
      }
      const parsed = JSON.parse(captured);
      assert.equal(parsed.mode, "highlights");
      assert.deepEqual(parsed.posts_needing_clicks, []);
    });
  });

  describe("#10389: --check-slot (slot vencido detectado antes da etapa de imagens)", () => {
    function captureStd(): { out: string[]; err: string[]; restore: () => void } {
      const out: string[] = [];
      const err: string[] = [];
      const ol = console.log;
      const oe = console.error;
      console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
      console.error = (...a: unknown[]) => void err.push(a.map(String).join(" "));
      return { out, err, restore: () => ((console.log = ol), (console.error = oe)) };
    }

    // #10305: o slot fixo de sábado passou de 11:00 para 19:00 (25/11/2026),
    // então o "61 min atrasado" da issue vira 20:01.
    it("cenário da issue: --mode both no sábado 20:01 BRT — highlights vencido (exit 2), clicked de domingo ok, sem ler edição", async () => {
      const cap = captureStd();
      try {
        await expectMockedExit(
          () =>
            main(["--saturday", "261017", "--mode", "both", "--editions-root", editionsRoot, "--check-slot"], {
              dataRoot,
              now: new Date("2026-10-17T20:01:00-03:00"),
            }),
          2,
        );
      } finally {
        cap.restore();
      }
      const parsed = JSON.parse(cap.out[cap.out.length - 1]);
      const byMode = Object.fromEntries(parsed.slots.map((s: any) => [s.mode, s]));
      assert.equal(byMode.highlights.status, "expired");
      assert.equal(byMode.highlights.minutesFromNow, -61);
      assert.equal(byMode.clicked.status, "ok");
      assert.match(cap.err.join("\n"), /--mode highlights --time 20:45/);
      assert.equal(existsSync(resolve(dataRoot, "weekly")), false);
    });

    it("slots com folga → sai sem exit (código 0) e sem aviso", async () => {
      const cap = captureStd();
      try {
        await main(["--saturday", "261017", "--mode", "highlights", "--check-slot"], {
          dataRoot,
          now: new Date("2026-10-17T08:00:00-03:00"),
        });
      } finally {
        cap.restore();
      }
      assert.equal(JSON.parse(cap.out[cap.out.length - 1]).slots[0].status, "ok");
      assert.deepEqual(cap.err, []);
    });

    it("--time desloca o slot checado (workaround da rodada 261017: --time 13:00)", async () => {
      const cap = captureStd();
      try {
        await main(["--saturday", "261017", "--mode", "highlights", "--time", "13:00", "--check-slot"], {
          dataRoot,
          now: new Date("2026-10-17T12:01:00-03:00"),
        });
      } finally {
        cap.restore();
      }
      assert.equal(JSON.parse(cap.out[cap.out.length - 1]).slots[0].status, "ok");
    });

    it("preview (Passo 2) também avisa o slot vencido com as opções, sem abortar", async () => {
      setupEdition(editionsRoot, "261012", [{ n: 1, title: "D1 da segunda", url: "https://exemplo.com/d1-seg" }]);
      const cap = captureStd();
      try {
        await main(
          ["--saturday", "261017", "--mode", "highlights", "--editions-root", editionsRoot, "--force-incomplete-week"],
          { dataRoot, now: new Date("2026-10-17T20:01:00-03:00") },
        );
      } finally {
        cap.restore();
      }
      assert.ok(cap.out.some((l) => /PREVIEW/.test(l)));
      assert.match(cap.err.join("\n"), /AVISO: o slot do modo highlights .* já passou \(61min atrás\)/);
      assert.match(cap.err.join("\n"), /--day-offset 1/);
    });
  });

  describe("#10388: preview do clicked mostra quem perdeu cada empate", () => {
    it("imprime o grupo empatado (vencedor + perdedor com taxa e edição); --show-ranking imprime o ranking completo", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      setupEdition(editionsRoot, "271220", [
        { n: 2, title: "Guardian cobre IA no mundo", url: "https://exemplo.com/guardian" },
        { n: 3, title: "Itaú lança ferramenta de IA no Brasil", url: "https://exemplo.com/itau" },
      ]);
      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: {
          email: { clicks: 6, unique_opens: 100 },
          clicks: [
            { url: "https://exemplo.com/guardian", base_url: "https://exemplo.com/guardian", email: { unique_verified_clicks: 3 } },
            { url: "https://exemplo.com/itau", base_url: "https://exemplo.com/itau", email: { unique_verified_clicks: 3 } },
          ],
        },
      });
      const out: string[] = [];
      const ol = console.log;
      const oe = console.error;
      console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
      console.error = () => {};
      try {
        await main(["--saturday", saturdayStr, "--editions-root", editionsRoot, "--force-incomplete-week", "--show-ranking"], {
          dataRoot,
          flatCardGenerator: fakeFlatCardGenerator,
          newsCardGenerator: fakeNewsCardGenerator,
        });
      } finally {
        console.log = ol;
        console.error = oe;
      }
      const text = out.join("\n");
      assert.match(text, /Empates desfeitos pelo desempate editorial/);
      assert.match(text, /venceu: \[3\.00%\] Itaú lança ferramenta de IA no Brasil \(271220 D3\)/);
      assert.match(text, /perdeu: \[3\.00%\] Guardian cobre IA no mundo \(271220 D2\)/);
      assert.match(text, /Ranking completo \(2 elegíveis/);
    });
  });

  describe("#8385: --images-only (resolve as imagens do carrossel sem despachar pra nenhum canal)", () => {
    it("resolve capa + itens + CTA em JSON, sem escrever 06-weekly-published.json nem chamar o Worker queue", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);

      const dirA = setupEdition(editionsRoot, "271220", [
        { n: 1, title: "D1 pouco clicado", url: "https://exemplo.com/d1-baixo" },
        { n: 2, title: "D2 muito clicado", url: "https://exemplo.com/d2-alto" },
      ]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      addImageFixture(dirA, 2, "https://cdn.example.com/271220-d2.jpg");

      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: {
          email: { clicks: 10, unique_opens: 100 },
          clicks: [
            { url: "https://exemplo.com/d1-baixo", base_url: "https://exemplo.com/d1-baixo", email: { unique_verified_clicks: 2 } },
            { url: "https://exemplo.com/d2-alto", base_url: "https://exemplo.com/d2-alto", email: { unique_verified_clicks: 8 } },
          ],
        },
      });

      // Nenhum intercept registrado pra "/queue" — se o script chegasse a
      // despachar pra algum canal, o MockAgent (disableNetConnect) lançaria.
      // O teste passar sem registrar nenhum intercept É a prova de que
      // --images-only nunca chama o Worker.
      //
      // #11738: stdout é JSON PURO — o caller faz JSON.parse(stdout) sem
      // fatiar. A narrativa da seleção (modo=..., warnings) vai pro stderr.
      // Captura o stdout INTEIRO concatenado (não a última chamada): uma
      // linha de log antes do JSON quebraria o parse, que é o bug da issue.
      let out = "";
      let err = "";
      const originalLog = console.log;
      const originalError = console.error;
      console.log = (...args: unknown[]) => {
        out += args.map(String).join(" ") + "\n";
      };
      console.error = (...args: unknown[]) => {
        err += args.map(String).join(" ") + "\n";
      };
      try {
        await main(
          ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--images-only", "--force-incomplete-week"],
          { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
        );
      } finally {
        console.log = originalLog;
        console.error = originalError;
      }

      assert.match(out.trimStart(), /^\{/, `stdout deveria começar no JSON, veio: ${out.slice(0, 200)}`);
      const parsed = JSON.parse(out);
      assert.match(err, /\[publish-weekly-social\] modo=clicked/, "narrativa da seleção deveria ir pro stderr");
      assert.equal(parsed.mode, "clicked");
      assert.equal(parsed.saturday, saturdayStr);
      // D2 (8%) vence D1 (2%) — mesma ordem que o dispatch real usaria.
      assert.equal(parsed.items.length, 2);
      assert.equal(parsed.items[0].title, "D2 muito clicado");
      assert.equal(parsed.items[1].title, "D1 pouco clicado");
      assert.equal(parsed.carouselImageUrls.length, 4);
      assert.match(parsed.cover, /\/flat\/img-unknown-weekly-.*-clicked-cover-4x5\.jpg$/);
      assert.match(parsed.cta, /\/flat\/img-unknown-weekly-.*-clicked-cta-4x5\.jpg$/);
      assert.match(parsed.items[0].imageUrl, /\/news\/img-unknown-weekly-271225-clicked-271220-d2-[0-9a-f]{8}-\d+-4x5\.jpg$/);

      assert.equal(existsSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json")), false);
    });

    it("rejeita --schedule junto (a resolução de imagem já é parte desse fluxo)", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      await expectMockedExit(
        () =>
          main(["--saturday", saturdayStr, "--editions-root", editionsRoot, "--images-only", "--schedule", "--allow-why-fallback"], {
            dataRoot,
            flatCardGenerator: fakeFlatCardGenerator,
            newsCardGenerator: fakeNewsCardGenerator,
          }),
        1,
      );
    });

    it("rejeita --mode both junto (emitiria 2 JSONs em sequência)", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      await expectMockedExit(
        () =>
          main(["--saturday", saturdayStr, "--editions-root", editionsRoot, "--images-only", "--mode", "both"], {
            dataRoot,
            flatCardGenerator: fakeFlatCardGenerator,
            newsCardGenerator: fakeNewsCardGenerator,
          }),
        1,
      );
    });

    it("#8385 fleet review P1: falha de resolução de imagem sai com código 1 e NUNCA escreve 06-weekly-published.json", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);

      // Mesmo fixture do teste "resolve capa + itens + CTA" acima, mas com
      // um newsCardGenerator que FALHA pro D2 — força !resolvedImages.ok
      // (a recomposição #5345 chama sempre o generator injetado, nunca lê
      // 06-public-images.json direto — addImageFixture não afeta esse
      // caminho). Antes do fix, os 3 blocos de erro que antecedem o `return
      // true` do --images-only (scheduled_at inválido, !resolvedImages.ok,
      // falha de card capa/CTA) chamavam tagAndAppend incondicionalmente
      // pros 4 canais, gravando status:"failed" em 06-weekly-published.json
      // mesmo numa invocação que nunca despachou pra canal nenhum —
      // exatamente o que o comentário do código e o SKILL.md prometem que
      // --images-only nunca faz.
      const failingNewsCardGenerator: NewsCardGenerator = async ({ destaque }) => {
        throw new Error(`falha simulada de geração pra ${destaque}`);
      };

      const dirA = setupEdition(editionsRoot, "271220", [
        { n: 1, title: "D1 pouco clicado", url: "https://exemplo.com/d1-baixo" },
        { n: 2, title: "D2 muito clicado", url: "https://exemplo.com/d2-alto" },
      ]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      addImageFixture(dirA, 2, "https://cdn.example.com/271220-d2.jpg");

      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: {
          email: { clicks: 10, unique_opens: 100 },
          clicks: [
            { url: "https://exemplo.com/d1-baixo", base_url: "https://exemplo.com/d1-baixo", email: { unique_verified_clicks: 2 } },
            { url: "https://exemplo.com/d2-alto", base_url: "https://exemplo.com/d2-alto", email: { unique_verified_clicks: 8 } },
          ],
        },
      });

      await expectMockedExit(
        () =>
          main(
            ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--images-only", "--force-incomplete-week"],
            { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: failingNewsCardGenerator },
          ),
        1,
      );
      assert.equal(existsSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json")), false);
    });
  });

  describe("seleção por clique cruzando o cache Beehiiv", () => {
    it("D2 de uma edição vence D1 de outra por taxa — carrossel usa a imagem PRÓPRIA de cada item selecionado", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);

      const dirA = setupEdition(editionsRoot, "271220", [
        { n: 1, title: "D1 pouco clicado", url: "https://exemplo.com/d1-baixo" },
        { n: 2, title: "D2 muito clicado", url: "https://exemplo.com/d2-alto" },
      ]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      addImageFixture(dirA, 2, "https://cdn.example.com/271220-d2.jpg");

      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: {
          email: { clicks: 10, unique_opens: 100 },
          clicks: [
            { url: "https://exemplo.com/d1-baixo", base_url: "https://exemplo.com/d1-baixo", email: { unique_verified_clicks: 2 } },
            { url: "https://exemplo.com/d2-alto", base_url: "https://exemplo.com/d2-alto", email: { unique_verified_clicks: 8 } },
          ],
        },
      });

      let capturedBody: any = null;
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          capturedBody = JSON.parse(opts.body as string);
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly" }),
          };
        });

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      // D2 (8%) vem antes de D1 (2%) na caption e no carrossel de imagens.
      assert.match(capturedBody.text, /1\. D2 muito clicado[\s\S]*2\. D1 pouco clicado/);
      // #5330: capa (sem foto) abre o carrossel, CTA (sem foto) fecha — os 2
      // itens de notícia ficam no meio, na mesma ordem de antes.
      assert.equal(capturedBody.image_urls.length, 4);
      assert.match(capturedBody.image_urls[0], /\/flat\/img-unknown-weekly-.*-clicked-cover-4x5\.jpg$/);
      // #5330: itens de notícia agora são RECOMPOSTOS com o tamanho de fonte
      // único do carrossel — a URL vem do fakeNewsCardGenerator, não mais da
      // URL fixturada em addImageFixture (que só alimentava o caminho antigo
      // de "reusa a URL já publicada tal como está").
      // fontSize faz parte da chave/nome do arquivo (#5330 fleet review —
      // cache nunca serve tamanho desatualizado) — casa por padrão, não
      // valor exato, já que o tamanho depende da fórmula de wrap real.
      assert.match(capturedBody.image_urls[1], /\/news\/img-unknown-weekly-271225-clicked-271220-d2-[0-9a-f]{8}-\d+-4x5\.jpg$/);
      assert.match(capturedBody.image_urls[2], /\/news\/img-unknown-weekly-271225-clicked-271220-d1-[0-9a-f]{8}-\d+-4x5\.jpg$/);
      assert.match(capturedBody.image_urls[3], /\/flat\/img-unknown-weekly-.*-clicked-cta-4x5\.jpg$/);
      assert.equal(capturedBody.image_url, null);

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      assert.equal(out.posts.find((p: any) => p.platform === "instagram").status, "scheduled");
    });
  });

  describe("#6185: seleção por clique lê edição de origem Kit (broadcast completed em data/kit-cache/broadcasts/)", () => {
    it("candidato Kit (24% de taxa) vence candidato Beehiiv (0%) — prova que o ranking lê o cache unificado, não só Beehiiv", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);

      const dirA = setupEdition(editionsRoot, "271220", [
        { n: 1, title: "D1 Beehiiv sem clique", url: "https://exemplo.com/beehiiv-sem-clique" },
      ]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: { email: { clicks: 0, unique_opens: 50 }, clicks: [] },
      });

      const dirB = setupEdition(editionsRoot, "271221", [
        { n: 1, title: "D1 Kit com clique", url: "https://exemplo.com/kit-com-clique" },
      ]);
      addImageFixture(dirB, 1, "https://cdn.example.com/271221-d1.jpg");
      const publishedAtLocalNoon = new Date(2027, 11, 21, 12, 0, 0).toISOString();
      writeKitCachePost(dataRoot, 900_1221, {
        id: 900_1221,
        subject: "Assunto Kit 271221",
        send_at: null,
        status: "completed",
        public: true,
        published_at: publishedAtLocalNoon,
        created_at: publishedAtLocalNoon,
        description: null,
        thumbnail_url: null,
        publication_id: 1,
        clicks: [{ url: "https://exemplo.com/kit-com-clique", unique_clicks: 12, click_to_delivery_rate: 0.2, click_to_open_rate: 0.24 }],
        stats: { recipients: 500, emails_opened: 50, unsubscribes: 0, total_clicks: 12, show_total_clicks: true, status: "completed" },
      });

      let captured = "";
      const originalLog = console.log;
      console.log = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      let capturedBody: any = null;
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          capturedBody = JSON.parse(opts.body as string);
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly" }),
          };
        });

      try {
        await main(
          ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
          { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
        );
      } finally {
        console.log = originalLog;
      }

      // O candidato Kit (24%: 12 cliques / 50 aberturas) vem ANTES do
      // Beehiiv (0%) — prova que o broadcast Kit entrou no ranking real via
      // `windowPostsUnified`, não `ratePct: 0` por omissão de origem.
      assert.match(capturedBody.text, /1\. D1 Kit com clique[\s\S]*2\. D1 Beehiiv sem clique/);

      // Nenhum warning de "sem dados de clique" pra 271221 — o broadcast
      // Kit foi encontrado e casado com a janela (#6185: sem isso, a edição
      // Kit ficaria de fora de `windowPostsUnified` e o warning apareceria
      // mesmo com o broadcast presente).
      assert.ok(
        !captured.includes("Sem dados de clique pra edição 271221"),
        `271221 não deveria aparecer em warning de dado ausente: ${captured}`,
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      assert.equal(out.posts.find((p: any) => p.platform === "instagram").status, "scheduled");
    });
  });

  describe("#5903: --force-urls (override manual da seleção algorítmica)", () => {
    it("ordem forçada vence a ordem por taxa de clique — item MENOS clicado pode vir primeiro se listado primeiro", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);

      const dirA = setupEdition(editionsRoot, "271220", [
        { n: 1, title: "D1 muito clicado", url: "https://exemplo.com/d1-alto" },
        { n: 2, title: "D2 pouco clicado", url: "https://exemplo.com/d2-baixo" },
      ]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      addImageFixture(dirA, 2, "https://cdn.example.com/271220-d2.jpg");

      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: {
          email: { clicks: 10, unique_opens: 100 },
          clicks: [
            { url: "https://exemplo.com/d1-alto", base_url: "https://exemplo.com/d1-alto", email: { unique_verified_clicks: 8 } },
            { url: "https://exemplo.com/d2-baixo", base_url: "https://exemplo.com/d2-baixo", email: { unique_verified_clicks: 2 } },
          ],
        },
      });

      let capturedBody: any = null;
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          capturedBody = JSON.parse(opts.body as string);
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly" }),
          };
        });

      await main(
        [
          "--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week",
          "--force-urls", "https://exemplo.com/d2-baixo,https://exemplo.com/d1-alto",
        ],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      // Sem --force-urls, D1 (8%) viria antes de D2 (2%) — a ordem forçada
      // inverte isso: D2 (menos clicado) primeiro, por ter sido listado primeiro.
      assert.match(capturedBody.text, /1\. D2 pouco clicado[\s\S]*2\. D1 muito clicado/);
      // #5905 fleet review: em modo clicked, "As notícias de IA mais lidas
      // da semana" (#7571) viraria uma afirmação factualmente incorreta sob
      // seleção manual — a intro troca pra uma frase neutra.
      assert.match(capturedBody.text, /^Os destaques da semana na diar\.ia\.br:/);
      assert.doesNotMatch(capturedBody.text, /mais lidas/i);
    });

    it("--force-urls sem valor (fim do argv ou seguido de outra flag) — aborta com erro explícito, nunca cai de volta pra seleção algorítmica em silêncio", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único destaque", url: "https://exemplo.com/unico" }]);

      let captured = "";
      const origError = console.error;
      console.error = (...args: any[]) => {
        captured += args.join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          // --force-urls é o ÚLTIMO token — parseArgs não tem valor seguinte
          // pra atribuir, então cai em `flags`, não em `values`.
          () => main(
            ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-urls"],
            { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
          ),
          1,
        );
      } finally {
        console.error = origError;
      }

      assert.match(captured, /--force-urls foi passado sem valor/);
    });

    it("URL comercial/afiliada (ex: amazon.com.br) forçada — aborta, não bypassa a exclusão da seleção automática", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      setupEdition(editionsRoot, "271220", [
        { n: 1, title: "Destaque normal", url: "https://exemplo.com/normal" },
        { n: 2, title: "Produto na Amazon", url: "https://www.amazon.com.br/produto-x" },
      ]);

      let captured = "";
      const origError = console.error;
      console.error = (...args: any[]) => {
        captured += args.join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          () => main(
            [
              "--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week",
              "--force-urls", "https://exemplo.com/normal,https://www.amazon.com.br/produto-x",
            ],
            { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
          ),
          1,
        );
      } finally {
        console.error = origError;
      }

      assert.match(captured, /--force-urls contém URL\(s\) comercial\/afiliada\/própria/);
      assert.match(captured, /amazon\.com\.br/);
    });

    it("--force-urls + --mode both — aborta cedo (pools de candidatos diferentes entre os 2 modos)", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único destaque", url: "https://exemplo.com/unico" }]);

      let captured = "";
      const origError = console.error;
      console.error = (...args: any[]) => {
        captured += args.join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          () => main(
            [
              "--saturday", saturdayStr, "--mode", "both", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback",
              "--force-urls", "https://exemplo.com/unico",
            ],
            { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
          ),
          1,
        );
      } finally {
        console.error = origError;
      }

      assert.match(captured, /--force-urls não é compatível com --mode both/);
    });

    it("URL fora do pool de candidatos elegíveis da semana — aborta sem chamar nenhum publisher", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único destaque", url: "https://exemplo.com/unico" }]);

      // Nenhum interceptor registrado — `mockAgent.disableNetConnect()`
      // (beforeEach) faz qualquer chamada de rede não-mockada lançar, então
      // se o script chegasse a chamar um publisher (não deveria: aborta
      // antes) o teste falharia por essa exceção, não silenciosamente.
      let captured = "";
      const origError = console.error;
      console.error = (...args: any[]) => {
        captured += args.join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          () => main(
            [
              "--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week",
              "--force-urls", "https://exemplo.com/url-que-nao-existe",
            ],
            { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
          ),
          1,
        );
      } finally {
        console.error = origError;
      }

      assert.match(captured, /--force-urls contém URL\(s\) fora do pool/);
    });
  });

  describe("#7571: --force-font-size (override manual do tamanho de fonte do carrossel)", () => {
    it("sem valor (fim do argv ou seguido de outra flag) — aborta com erro explícito, nunca cai de volta pro cálculo automático em silêncio", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dirA = setupEdition(editionsRoot, "271220", [{ n: 1, title: "D1 da segunda", url: "https://exemplo.com/seg" }]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");

      let captured = "";
      const origError = console.error;
      console.error = (...args: any[]) => {
        captured += args.join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          // --force-font-size é o ÚLTIMO token — parseArgs não tem valor
          // seguinte pra atribuir, então cai em `flags`, não em `values`
          // (mesmo achado do #5905 pra --force-urls, replicado aqui pelo
          // review do PR #7573 — 3 agentes independentes flagaram).
          () => main(
            ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-font-size"],
            { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
          ),
          1,
        );
      } finally {
        console.error = origError;
      }

      assert.match(captured, /--force-font-size foi passado sem valor/);
    });

    it("valor inválido (não-inteiro, zero, negativo) — aborta com erro nomeando o valor recebido", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      setupEdition(editionsRoot, "271220", [{ n: 1, title: "D1 da segunda", url: "https://exemplo.com/seg" }]);

      for (const bad of ["0", "-5", "3.5", "abc"]) {
        let captured = "";
        const origError = console.error;
        console.error = (...args: any[]) => {
          captured += args.join(" ") + "\n";
        };
        try {
          await expectMockedExit(
            () => main(
              ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-font-size", bad],
              { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
            ),
            1,
          );
        } finally {
          console.error = origError;
        }
        assert.match(captured, /--force-font-size inválido/, `valor '${bad}' deveria ser rejeitado`);
      }
    });

    it("valor válido substitui computeCarouselTitleFontSize — URLs dos cards de notícia embutem o tamanho forçado, não o calculado", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dirA = setupEdition(editionsRoot, "271220", [{ n: 1, title: "D1 da segunda", url: "https://exemplo.com/seg" }]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");

      let capturedBody: any = null;
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          capturedBody = JSON.parse(opts.body as string);
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: "queue:instagram:forced-font:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly-highlights" }),
          };
        });

      await main(
        ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-font-size", "99"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      // 99 é um valor que computeCarouselTitleFontSize nunca produziria pro
      // título curto deste fixture (ficaria em TITLE_SIZE_MAX de verdade) —
      // se o override não tivesse efeito, a asserção abaixo falharia contra
      // o tamanho calculado de verdade, não contra 99.
      assert.match(capturedBody.image_urls[1], /\/news\/img-unknown-weekly-271225-highlights-271220-d1-[0-9a-f]{8}-99-4x5\.jpg$/);
    });
  });

  describe("#5330: --mode highlights (os 5 D1 da semana, sem ranking, agenda no PRÓPRIO sábado)", () => {
    it("D1 de cada edição, ordem cronológica, agendado no sábado (não domingo) — ignora dado de clique inteiramente", async () => {
      const saturday = new Date(2027, 11, 25); // sábado
      const saturdayStr = aammddOf(saturday);

      const dirA = setupEdition(editionsRoot, "271220", [{ n: 1, title: "D1 da segunda", url: "https://exemplo.com/seg" }]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      const dirB = setupEdition(editionsRoot, "271221", [{ n: 1, title: "D1 da terça", url: "https://exemplo.com/ter" }]);
      addImageFixture(dirB, 1, "https://cdn.example.com/271221-d1.jpg");
      // Sem cache Beehiiv nenhum — modo highlights não deveria precisar disso.

      let capturedBody: any = null;
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          capturedBody = JSON.parse(opts.body as string);
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: "queue:instagram:highlights:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly-highlights" }),
          };
        });

      await main(
        ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.match(capturedBody.text, /^Confira aqui o resumo dos destaques:/);
      assert.match(capturedBody.text, /1\. D1 da segunda[\s\S]*2\. D1 da terça/);
      assert.equal(capturedBody.destaque, "weekly-highlights");
      assert.equal(capturedBody.image_urls.length, 4);
      assert.match(capturedBody.image_urls[0], /\/flat\/img-unknown-weekly-.*-highlights-cover-4x5\.jpg$/);
      assert.match(capturedBody.image_urls[1], /\/news\/img-unknown-weekly-271225-highlights-271220-d1-[0-9a-f]{8}-\d+-4x5\.jpg$/);
      assert.match(capturedBody.image_urls[2], /\/news\/img-unknown-weekly-271225-highlights-271221-d1-[0-9a-f]{8}-\d+-4x5\.jpg$/);
      assert.match(capturedBody.image_urls[3], /\/flat\/img-unknown-weekly-.*-highlights-cta-4x5\.jpg$/);

      // Agendado no PRÓPRIO sábado (dayOffset=0), não no domingo (dayOffset
      // default do modo "clicked") — diferença-chave do #5330.
      assert.equal(capturedBody.scheduled_at, "2027-12-25T19:00:00-03:00");

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const post = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(post.destaque, "weekly-highlights");
      assert.equal(post.status, "scheduled");
    });

    it("highlights e clicked do MESMO sábado, rodados em sequência, nunca colidem em skip-existing", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dirA = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único D1", url: "https://exemplo.com/unico" }]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      writeCachePost(dataRoot, "post_a", {
        id: "post_a",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: { email: { clicks: 1, unique_opens: 100 }, clicks: [{ url: "https://exemplo.com/unico", base_url: "https://exemplo.com/unico", email: { unique_verified_clicks: 1 } }] },
      });

      let requestCount = 0;
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply(() => {
          requestCount++;
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: `queue:instagram:${requestCount}`, scheduled_at: "x", destaque: "weekly" }) };
        })
        // #5348 (unidade Threads) + #8052 (LinkedIn wired): Threads e
        // LinkedIn passaram a compartilhar o MESMO Worker queue do Instagram
        // — cada modo agora bate /queue 3x (instagram + threads + linkedin),
        // não mais 1x nem 2x. 2 modos × 3 canais = 6.
        .times(6);

      await main(
        ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );
      await main(
        ["--saturday", saturdayStr, "--mode", "clicked", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.equal(requestCount, 6, "os 2 modos × 3 canais (instagram+threads+linkedin) deveriam disparar 6 chamadas de rede distintas — nenhum skip-existing indevido entre eles");
      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const destaques = out.posts.filter((p: any) => p.platform === "instagram").map((p: any) => p.destaque);
      assert.deepEqual(destaques.sort(), ["weekly-clicked", "weekly-highlights"]);
      const threadsDestaques = out.posts.filter((p: any) => p.platform === "threads").map((p: any) => p.destaque);
      assert.deepEqual(threadsDestaques.sort(), ["weekly-clicked", "weekly-highlights"]);
      const linkedInDestaques = out.posts.filter((p: any) => p.platform === "linkedin").map((p: any) => p.destaque);
      assert.deepEqual(linkedInDestaques.sort(), ["weekly-clicked", "weekly-highlights"]);
    });

    it("#5348 self-review (pr-test-analyzer): skip-existing é POR CANAL — Threads já 'scheduled' de uma tentativa anterior NÃO é re-tentado, mas Instagram (ainda sem entry) dispara normalmente na mesma rodada", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");

      // Simula uma re-run parcial: uma tentativa anterior já agendou o
      // Threads com sucesso (persistido em 06-weekly-published.json), mas o
      // processo morreu antes de tentar Instagram/Facebook.
      const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(publishedDir, { recursive: true });
      writeFileSync(
        resolve(publishedDir, "06-weekly-published.json"),
        JSON.stringify({
          posts: [
            {
              platform: "threads",
              destaque: "weekly-highlights",
              url: null,
              status: "scheduled",
              scheduled_at: "2027-12-25T11:00:00-03:00",
              worker_queue_key: "queue:threads:pre-existing",
            },
          ],
        }),
      );

      const queueCalls: string[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          queueCalls.push(body.channel);
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: `queue:${body.channel}:new`, scheduled_at: body.scheduled_at, destaque: body.destaque }) };
        })
        // #8052: Instagram + LinkedIn batem /queue (Threads é pulado por
        // skip-existing — entry pré-existente).
        .times(2);
      // Facebook não configurado neste teste (env limpo pelo afterEach da
      // suite) — cai em status:"failed" sem travar o resto, irrelevante
      // pro que este teste verifica (skip-existing do Threads).

      await main(
        ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      // #8052: LinkedIn agora também bate /queue (nenhuma entry pré-existente
      // pra ele) — só Threads é pulado por skip-existing (já 'scheduled').
      assert.deepEqual(queueCalls, ["instagram", "linkedin"], "Instagram e LinkedIn deveriam ter batido /queue — Threads foi pulado por skip-existing (já 'scheduled')");

      const out = JSON.parse(readFileSync(resolve(publishedDir, "06-weekly-published.json"), "utf8"));
      const threadsEntries = out.posts.filter((p: any) => p.platform === "threads" && p.destaque === "weekly-highlights");
      assert.equal(threadsEntries.length, 1, "a entry Threads pré-existente não deveria ser duplicada nem re-tentada");
      assert.equal(threadsEntries[0].worker_queue_key, "queue:threads:pre-existing", "a entry original não deveria ser sobrescrita");
      const igEntry = out.posts.find((p: any) => p.platform === "instagram" && p.destaque === "weekly-highlights");
      assert.ok(igEntry, "Instagram deveria ter uma entry nova, mesmo com Threads já publicado");
      assert.equal(igEntry.status, "scheduled");
    });
  });

  describe("#4513: item de RADAR vence o ranking semanal — card 4:5 gerado SOB DEMANDA antes da publicação", () => {
    it("RADAR sem card pré-existente vence D1 por taxa — gerador é acionado 1x (nunca redundante pro D1, que já tem card)", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);

      const dir = resolve(editionsRoot, "271220");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        resolve(dir, "02-reviewed.md"),
        [
          "DESTAQUE 1 | Notícias",
          "D1 pouco clicado",
          "https://exemplo.com/d1-baixo",
          "",
          "Corpo do D1.",
          "",
          "Por que isso importa:",
          "Explicação D1.",
          "",
          "---",
          "",
          "**RADAR**",
          "",
          "**[Item de Radar vencedor](https://exemplo.com/radar-vencedor)**",
          "Descrição do item de radar.",
          "",
        ].join("\n"),
        "utf8",
      );
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg"); // RADAR nunca tem card pré-existente

      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: {
          email: { clicks: 10, unique_opens: 100 },
          clicks: [
            { url: "https://exemplo.com/d1-baixo", base_url: "https://exemplo.com/d1-baixo", email: { unique_verified_clicks: 2 } },
            { url: "https://exemplo.com/radar-vencedor", base_url: "https://exemplo.com/radar-vencedor", email: { unique_verified_clicks: 8 } },
          ],
        },
      });

      let generatorCalls = 0;
      const fakeGenerator: SectionCardGenerator = async ({ item }) => {
        generatorCalls++;
        assert.equal(item.title, "Item de Radar vencedor");
        assert.equal(item.section, "radar");
        return { url: "https://cdn.example.com/radar-card-gerado-sob-demanda.jpg" };
      };

      let capturedBody: any = null;
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          capturedBody = JSON.parse(opts.body as string);
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly" }),
          };
        });

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, sectionCardGenerator: fakeGenerator, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      // RADAR (8%) vence D1 (2%) — vem primeiro na caption E no carrossel.
      assert.match(capturedBody.text, /1\. Item de Radar vencedor[\s\S]*2\. D1 pouco clicado/);
      assert.equal(capturedBody.image_urls.length, 4);
      assert.equal(capturedBody.image_urls[1], "https://cdn.example.com/radar-card-gerado-sob-demanda.jpg");
      assert.match(capturedBody.image_urls[2], /\/news\/img-unknown-weekly-271225-clicked-271220-d1-[0-9a-f]{8}-\d+-4x5\.jpg$/);
      assert.equal(generatorCalls, 1, "gerador sob demanda deveria ser chamado exatamente 1x — nunca redundante pro D1, que já tinha card");

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      assert.equal(out.posts.find((p: any) => p.platform === "instagram").status, "scheduled");
    });
  });

  describe("semana materialmente incompleta (< WEEKLY_MIN_ITEMS selecionados)", () => {
    it("sem --force-incomplete-week: aborta, nenhuma chamada de rede", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      assert.equal(WEEKLY_MIN_ITEMS, 4, "assunção do teste: limiar é 4");

      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único destaque da semana curta", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");

      let captured = "";
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          // #4511 fleet review ALTO: nenhuma edição desta janela tem post no
          // cache Beehiiv, então o gate de dado de clique incompleto
          // dispararia ANTES do gate de MIN_ITEMS que este teste quer
          // exercitar isoladamente — `--force-incomplete-click-data` passa
          // por aquele gate (banner ainda impresso, sem exit) pra chegar no
          // gate de contagem sem `--force-incomplete-week`.
          () => main(["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-click-data"], { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator }),
          1,
        );
      } finally {
        console.error = originalError;
      }
      assert.match(captured, /MATERIALMENTE INCOMPLETA/);
      assert.match(captured, /Selecionados 1 de 5/);
      assert.match(captured, /--force-incomplete-week/);
      assert.equal(existsSync(resolve(dataRoot, "weekly")), false);
    });

    it("com --force-incomplete-week: prossegue e despacha o Instagram", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único destaque", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");

      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply(200, { queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly" }, { headers: { "content-type": "application/json" } });

      await main(
        // #4511: sem cache Beehiiv pra 271220 → também precisa de
        // --force-incomplete-click-data (teste foca no gate de MIN_ITEMS,
        // não no de dado de clique).
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      assert.equal(out.posts.find((p: any) => p.platform === "instagram").status, "scheduled");
    });
  });

  describe("carrossel: item sem imagem resolvível — post inteiro falha", () => {
    it("2º item com recomposição falhando (arte-base ausente) → falha nomeando edição+destaque, Worker NUNCA é chamado", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      setupEdition(editionsRoot, "271220", [{ n: 1, title: "Com imagem", url: "https://exemplo.com/com-imagem" }]);
      setupEdition(editionsRoot, "271221", [{ n: 1, title: "Sem imagem", url: "https://exemplo.com/sem-imagem" }]);

      // #5330: itens de notícia são RECOMPOSTOS via newsCardGenerator — simula
      // arte-base ausente pro item da 271221 (mesmo cenário de antes, agora
      // expresso como falha do generator em vez de URL ausente no JSON).
      const failingForSecondEdition: NewsCardGenerator = async ({ editionDate, destaque }) => {
        if (editionDate === "271221") throw new Error(`arte-base de ${destaque} ausente em 271221 (simulado)`);
        return { url: "https://cdn.example.com/recompose/271220-d1.jpg" };
      };

      // disableNetConnect() garante que qualquer fetch não-mockado lança —
      // nenhum interceptor registrado de propósito.
      await main(
        // #4511: sem cache Beehiiv pra nenhuma das 2 edições → precisa de
        // --force-incomplete-click-data pra chegar na checagem de imagem.
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: failingForSecondEdition },
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const instagram = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(instagram.status, "failed");
      assert.match(instagram.reason, /on_demand_card_generation_failed:271221/);
      assert.match(instagram.reason, /arte-base de d1 ausente em 271221/);
    });
  });

  describe("Worker queue: falha HTTP → retenta e por fim marca failed", () => {
    it("2 falhas → esgota tentativas (maxAttempts=2, padrão compartilhado de worker-queue-client)", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");

      let attempts = 0;
      const workerMock = mockAgent.get("https://worker.test");
      workerMock.intercept({ path: "/queue", method: "POST" }).reply(() => {
        attempts++;
        return { statusCode: 500, data: "worker down" };
      });
      workerMock.intercept({ path: "/queue", method: "POST" }).reply(() => {
        attempts++;
        return { statusCode: 500, data: "worker down" };
      });

      await main(
        // #4511: sem cache Beehiiv pra 271220 → precisa de --force-incomplete-click-data.
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.equal(attempts, 2);
      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      assert.equal(out.posts.find((p: any) => p.platform === "instagram").status, "failed");
    });
  });

  // #14242 — Instagram/Threads do carrossel semanal iam pra fila sem
  // `idempotency_key`: o Worker sorteia um uuid novo a cada POST, então o
  // retry depois de um 503 com a entry já gravada virava 2 entries (2 posts
  // públicos). O Worker falso guarda a entry pela chave (como o real, #10906)
  // ou por um id novo a cada POST sem chave, e conta as entries por canal.
  describe("#14242: idempotency_key do Instagram/Threads semanal", () => {
    function keyedWorker(o: { failFirstPerKey: boolean; listStatus?: number }) {
      const entries = new Map<string, any>();
      const bodies: any[] = [];
      let n = 0;
      const pool = mockAgent.get("https://worker.test");
      pool
        .intercept({ path: "/queue", method: "POST" })
        .reply((req) => {
          const body = JSON.parse(req.body as string);
          bodies.push(body);
          n++;
          const id = body.idempotency_key ?? `random-${n}`;
          const key = `queue:${body.channel}:${id}`;
          const duplicate = entries.has(key);
          entries.set(key, body);
          // Grava e devolve 503 nas tentativas deste run (resposta perdida).
          if (o.failFirstPerKey && body.channel !== "linkedin") return { statusCode: 503, data: "upstream" };
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key, scheduled_at: body.scheduled_at, destaque: body.destaque, ...(duplicate && { duplicate: true }) }),
          };
        })
        .persist();
      pool
        .intercept({ path: "/list", method: "GET" })
        .reply(() =>
          o.listStatus
            ? { statusCode: o.listStatus, data: "kv down" }
            : { statusCode: 200, data: JSON.stringify({ items: [...entries].map(([key, e]) => ({ key, ...e })) }) },
        )
        .persist();
      const count = (channel: string) => [...entries.values()].filter((e) => e.channel === channel).length;
      return { entries, bodies, count, setFail: (v: boolean) => (o.failFirstPerKey = v) };
    }

    it("503 nas 2 tentativas com a entry gravada: mesma chave, 1 entry por canal, store 'scheduled' pelo lookup da fila", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      const w = keyedWorker({ failFirstPerKey: true });

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      const ig = w.bodies.filter((b) => b.channel === "instagram");
      const th = w.bodies.filter((b) => b.channel === "threads");
      assert.equal(ig.length, 2, "1ª tentativa + retry do cliente");
      assert.ok(ig.every((b) => b.idempotency_key === `instagram-weekly:${saturdayStr}-clicked:main`), JSON.stringify(ig.map((b) => b.idempotency_key)));
      assert.ok(th.every((b) => b.idempotency_key === `threads-weekly:${saturdayStr}-clicked:main`));
      assert.equal(w.count("instagram"), 1, "sem a chave o retry criaria a 2ª entry (2 posts públicos)");
      assert.equal(w.count("threads"), 1);

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const igEntry = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(igEntry.status, "scheduled", "a fila já tem a chave: agendado, não failed");
      assert.equal(igEntry.worker_queue_key, `queue:instagram:instagram-weekly:${saturdayStr}-clicked:main`);
      assert.equal(out.posts.find((p: any) => p.platform === "threads").status, "scheduled");
    });

    it("fila ilegível depois do 503 (failed) e re-run da mesma semana: cai na mesma entry, nunca 2", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      const w = keyedWorker({ failFirstPerKey: true, listStatus: 500 });
      const argv = ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"];

      await main(argv, { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator });
      const first = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const igFailed = first.posts.find((p: any) => p.platform === "instagram");
      assert.equal(igFailed.status, "failed");
      assert.match(igFailed.reason, /pode estar na fila/);

      w.setFail(false);
      await main(argv, { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator });
      assert.equal(w.count("instagram"), 1, "o re-run do failed reaproveita a chave: uma entry, um post");
      assert.equal(w.count("threads"), 1);
      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const igLast = out.posts.filter((p: any) => p.platform === "instagram").at(-1);
      assert.equal(igLast.status, "scheduled");
    });

    it("chave diferente por modo e canal, no formato aceito pelo Worker", () => {
      const keys = [
        weeklyWorkerQueueIdempotencyKey("instagram", "271225-clicked"),
        weeklyWorkerQueueIdempotencyKey("instagram", "271225-highlights"),
        weeklyWorkerQueueIdempotencyKey("threads", "271225-clicked"),
        weeklyWorkerQueueIdempotencyKey("threads", "271225-highlights"),
        weeklyWorkerQueueIdempotencyKey("instagram", "280101-clicked"),
      ];
      assert.equal(new Set(keys).size, keys.length);
      for (const k of keys) assert.match(k, /^[A-Za-z0-9._:-]{1,128}$/);
      assert.equal(keys[0], "instagram-weekly:271225-clicked:main");
      assert.throws(() => weeklyWorkerQueueIdempotencyKey("threads", "271225 clicked"), /idempotency_key inválida/);
    });

    it("409 already_fired da chave: sucesso com a key da entry, sem post novo nem lookup", async () => {
      const res = await enqueueWeeklyWorkerCarousel(
        "https://worker.test",
        "tok",
        { channel: "threads", carouselKey: "271225-clicked", text: "t", carouselImageUrls: ["a", "b"], scheduledAt: "2027-12-26T11:00:00-03:00", destaque: "weekly-clicked" },
        {
          log: () => {},
          post: async (_u, _t, p) => {
            assert.equal(p.idempotency_key, "threads-weekly:271225-clicked:main");
            throw new WorkerQueueError(409, JSON.stringify({ error: "already_fired", key: "queue:fired" }));
          },
          lookup: async () => assert.fail("409 não consulta a fila"),
        },
      );
      assert.deepEqual(res, { key: "queue:fired", recovered: "already_fired" });
    });
  });

  describe("horário inválido (scheduled_at no passado)", () => {
    it("saturday no passado → aborta ANTES de qualquer chamada de rede, marca failed", async () => {
      const saturday = new Date(2020, 0, 4); // passado
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "191230", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/191230-d1.jpg");

      // disableNetConnect() garante que QUALQUER fetch não-mockado lança —
      // nenhum interceptor registrado de propósito.
      await expectMockedExit(
        () =>
          main(
            // #4511: sem cache Beehiiv pra 191230 → precisa de --force-incomplete-click-data
            // pra chegar na validação de scheduled_at, que é o que este teste cobre.
            ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
            { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
          ),
        1,
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const entry = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(entry.status, "failed");
      assert.match(entry.reason, /scheduled_time_invalid/);
    });
  });

  describe("Worker não configurado", () => {
    it("sem DIARIA_LINKEDIN_CRON_TOKEN → marca failed, nunca lança", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      process.env.DIARIA_LINKEDIN_CRON_TOKEN = "";

      await main(
        // #4511: sem cache Beehiiv pra 271220 → precisa de --force-incomplete-click-data.
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      assert.equal(out.posts.find((p: any) => p.platform === "instagram").status, "failed");
      assert.equal(out.posts.find((p: any) => p.platform === "instagram").reason, "worker_not_configured");
    });
  });

  describe("gate de dado de clique incompleto (#4511 fleet review ALTO)", () => {
    it("edição sem post no cache Beehiiv → aborta com banner específico, nenhuma chamada de rede", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dirA = setupEdition(editionsRoot, "271220", [
        { n: 1, title: "D1", url: "https://exemplo.com/d1" },
        { n: 2, title: "D2", url: "https://exemplo.com/d2" },
        { n: 3, title: "D3", url: "https://exemplo.com/d3" },
      ]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      addImageFixture(dirA, 2, "https://cdn.example.com/271220-d2.jpg");
      addImageFixture(dirA, 3, "https://cdn.example.com/271220-d3.jpg");
      // Nenhum writeCachePost — a edição fica ausente do cache Beehiiv.

      let captured = "";
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          () =>
            main(
              ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
              { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
            ),
          1,
        );
      } finally {
        console.error = originalError;
      }
      assert.match(captured, /dado de clique INCOMPLETO/);
      assert.match(captured, /edição\(ões\) sem post confirmado no cache Beehiiv\/Kit: 271220/);
      assert.match(captured, /--force-incomplete-click-data/);
      assert.equal(existsSync(resolve(dataRoot, "weekly")), false);
    });

    it("post da janela sem clicks enriquecidos (manifest não-vazio) → também bloqueia", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dirA = setupEdition(editionsRoot, "271220", [
        { n: 1, title: "D1", url: "https://exemplo.com/d1" },
        { n: 2, title: "D2", url: "https://exemplo.com/d2" },
        { n: 3, title: "D3", url: "https://exemplo.com/d3" },
      ]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      addImageFixture(dirA, 2, "https://cdn.example.com/271220-d2.jpg");
      addImageFixture(dirA, 3, "https://cdn.example.com/271220-d3.jpg");
      // Post presente no cache, mas email.clicks>0 com stats.clicks vazio —
      // sintoma exato de "não-enriquecido" (identifyInstagramPostsNeedingClicks).
      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: { email: { clicks: 5, unique_opens: 100 }, clicks: [] },
      });

      await expectMockedExit(
        () =>
          main(
            ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
            { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
          ),
        1,
      );
      assert.equal(existsSync(resolve(dataRoot, "weekly")), false);
    });

    it("--force-incomplete-click-data: prossegue mesmo com dado incompleto", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dirA = setupEdition(editionsRoot, "271220", [
        { n: 1, title: "D1", url: "https://exemplo.com/d1" },
        { n: 2, title: "D2", url: "https://exemplo.com/d2" },
        { n: 3, title: "D3", url: "https://exemplo.com/d3" },
      ]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      addImageFixture(dirA, 2, "https://cdn.example.com/271220-d2.jpg");
      addImageFixture(dirA, 3, "https://cdn.example.com/271220-d3.jpg");
      // Nenhum writeCachePost — a edição fica ausente do cache Beehiiv.

      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply(200, { queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly" }, { headers: { "content-type": "application/json" } });

      await main(
        [
          "--saturday",
          saturdayStr,
          "--editions-root",
          editionsRoot,
          "--schedule", "--allow-why-fallback",
          "--force-incomplete-week",
          "--force-incomplete-click-data",
        ],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      assert.equal(out.posts.find((p: any) => p.platform === "instagram").status, "scheduled");
    });
  });

  describe("bookkeeping de sucesso separado do publish (#4511 fleet review CRÍTICO)", () => {
    it("postToWorkerQueue COM SUCESSO + persistência local falhando → erro FATAL propaga, NUNCA rotulado status:failed", async () => {
      // Regressão: antes do #4511, `tagAndAppend({status:"scheduled"})` vivia
      // no MESMO try do `postToWorkerQueue` — se a persistência local
      // lançasse DEPOIS do post já ter sido agendado com sucesso no Worker,
      // o erro caía no catch de FALHA DE PUBLISH, que rotulava
      // `status:"failed"` (mentiroso — o post real foi agendado) e tentava
      // gravar de novo (mesmo erro, agora sem catch → "Fatal error"). Sem a
      // entrada `status:"scheduled"` em disco, um re-run bem-intencionado
      // agendaria um SEGUNDO carrossel duplicado na conta real.
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: {
          email: { clicks: 1, unique_opens: 100 },
          clicks: [{ url: "https://exemplo.com/unico", base_url: "https://exemplo.com/unico", email: { unique_verified_clicks: 1 } }],
        },
      });

      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply(200, { queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly" }, { headers: { "content-type": "application/json" } });

      // Simula falha de persistência local PÓS-sucesso: `06-weekly-published.json`
      // é um DIRETÓRIO em vez de arquivo — `appendSocialPosts` lança EISDIR
      // ao tentar ler/escrever nele, DEPOIS do Worker já ter confirmado o
      // agendamento (mockado acima). `--no-skip-existing` evita que o guard
      // de skip-existing tropece nesse mesmo path ANTES da chamada de rede
      // (o que testaria o cenário errado).
      const weeklyDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(resolve(weeklyDir, "06-weekly-published.json"), { recursive: true });

      let captured = "";
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      try {
        await assert.rejects(
          () =>
            main(
              ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--no-skip-existing", "--force-incomplete-week"],
              { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
            ),
          /EISDIR/,
          "falha de persistência PÓS-sucesso deveria propagar como erro FATAL (não ser engolida/mascarada)",
        );
      } finally {
        console.error = originalError;
      }
      assert.match(captured, /SCHEDULED mas falhou ao persistir localmente/);
      assert.match(captured, /NÃO re-rode, isso duplicaria o post/);
      assert.doesNotMatch(captured, /FAILED instagram\/weekly/, "NUNCA deveria cair no branch de falha de publish — o publish teve sucesso");
    });
  });

  describe("#5330 fleet review (test-coverage): flatCardGenerator lançando é tratado como falha, não propaga sem bookkeeping", () => {
    it("generator lança (font ausente, KV mal-configurado, etc.) → status:failed gravado, nenhuma chamada de rede pro Worker de post", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dirA = setupEdition(editionsRoot, "271220", [{ n: 1, title: "D1", url: "https://exemplo.com/d1" }]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");

      const throwingGenerator: FlatCardGenerator = async () => {
        throw new Error("platform.config.json → poll.kv_namespace_id não configurado (simulado)");
      };

      // Nenhum mockAgent.intercept — se o script tentasse postar mesmo assim,
      // o teste falharia por disableNetConnect() (undici lança em request
      // não-interceptada), confirmando que a falha do flat card ABORTA antes
      // de qualquer chamada de rede pro /queue.
      await main(
        ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, flatCardGenerator: throwingGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const post = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(post.status, "failed");
      assert.equal(post.destaque, "weekly-highlights");
      assert.match(post.reason, /flat_card_generation_failed/);
    });
  });

  describe("#12375: --reschedule — cancela o agendamento do modo, limpa registro + rotação e reagenda", () => {
    const OLD_AT = "2027-12-26T08:00:00-03:00";
    function seedScheduled(saturdayStr: string, extra: unknown[] = []): string {
      const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(publishedDir, { recursive: true });
      const path = resolve(publishedDir, "06-weekly-published.json");
      writeFileSync(
        path,
        JSON.stringify({
          posts: [
            { platform: "instagram", destaque: "weekly-clicked", url: null, status: "scheduled", scheduled_at: OLD_AT, worker_queue_key: "queue:instagram:old" },
            { platform: "threads", destaque: "weekly-clicked", url: null, status: "scheduled", scheduled_at: OLD_AT, worker_queue_key: "queue:threads:old" },
            // outro modo: nunca tocado pelo --reschedule do clicked
            { platform: "instagram", destaque: "weekly-highlights", url: null, status: "scheduled", scheduled_at: "2027-12-25T11:00:00-03:00", worker_queue_key: "queue:instagram:hl" },
            ...extra,
          ],
        }),
      );
      return path;
    }
    function setupWeek(): string {
      const saturdayStr = aammddOf(new Date(2027, 11, 25));
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      return saturdayStr;
    }
    const args = (saturdayStr: string) => [
      "--saturday", saturdayStr, "--mode", "clicked", "--editions-root", editionsRoot,
      "--schedule", "--reschedule", "--time", "19:00", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data",
    ];

    it("cenário da issue: DELETE da fila de cada canal ANTES de qualquer POST, registro do modo trocado pelas chaves novas, rotação do dia removida", async () => {
      const saturdayStr = setupWeek();
      const publishedPath = seedScheduled(saturdayStr);
      const rotationPath = resolve(dataRoot, "social-schedule-rotation.jsonl");
      writeFileSync(
        rotationPath,
        [
          JSON.stringify({ date: "2027-12-25", kind: "weekend", day: "sabado", time: "11:00", source: "rotation" }),
          JSON.stringify({ date: "2027-12-26", kind: "weekend", day: "domingo", time: "08:00", source: "rotation" }),
        ].join("\n") + "\n",
      );

      const calls: string[] = [];
      const pool = mockAgent.get("https://worker.test");
      for (const key of ["queue:instagram:old", "queue:threads:old"]) {
        pool.intercept({ path: `/queue/${key}`, method: "DELETE" }).reply(() => {
          calls.push(`DELETE ${key}`);
          return { statusCode: 200, data: JSON.stringify({ deleted: true }) };
        });
      }
      pool
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          calls.push(`POST ${body.channel}`);
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: `queue:${body.channel}:new`, scheduled_at: body.scheduled_at, destaque: body.destaque }) };
        })
        .persist();

      await main(args(saturdayStr), {
        dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {},
        weeklyPdfBuilder: async () => new Uint8Array([37, 80, 68, 70]),
        weeklyPdfUploader: async (_p, kvKey) => `https://eia.test/img/${kvKey}`,
      });

      const firstPost = calls.findIndex((c) => c.startsWith("POST"));
      assert.deepEqual(calls.slice(0, 2), ["DELETE queue:instagram:old", "DELETE queue:threads:old"], "os 2 DELETEs vêm primeiro, na ordem do registro");
      assert.ok(firstPost >= 2, `nenhum POST antes dos DELETEs: ${calls.join(" | ")}`);

      const out = JSON.parse(readFileSync(publishedPath, "utf8"));
      const ig = out.posts.find((p: any) => p.platform === "instagram" && p.destaque === "weekly-clicked");
      assert.equal(ig.status, "scheduled");
      assert.equal(ig.worker_queue_key, "queue:instagram:new");
      assert.equal(ig.scheduled_at, "2027-12-26T19:00:00-03:00");
      assert.equal(out.posts.filter((p: any) => p.destaque === "weekly-clicked" && p.platform === "instagram").length, 1);
      const hl = out.posts.find((p: any) => p.destaque === "weekly-highlights");
      assert.equal(hl.worker_queue_key, "queue:instagram:hl", "o outro modo fica intacto");

      const rotation = readFileSync(rotationPath, "utf8");
      assert.doesNotMatch(rotation, /2027-12-26/, "linha de domingo (data de publicação do clicked) removida");
      assert.match(rotation, /2027-12-25/, "linha de sábado preservada");
    });

    it("DELETE devolve 404 (post já disparou) → aborta sem POST e sem apagar nada do registro", async () => {
      const saturdayStr = setupWeek();
      const publishedPath = seedScheduled(saturdayStr);
      const before = readFileSync(publishedPath, "utf8");
      const pool = mockAgent.get("https://worker.test");
      pool.intercept({ path: "/queue/queue:instagram:old", method: "DELETE" }).reply(404, { error: "not_found" });
      // Nenhum intercept de POST nem do DELETE do threads: disableNetConnect()
      // faria qualquer chamada além desta lançar.

      await expectMockedExit(
        () => main(args(saturdayStr), { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {} }),
        1,
      );
      // #12417: a intenção "cancelling" é gravada antes do DELETE e revertida
      // no abort — o arquivo é regravado (formatação muda), o conteúdo não.
      assert.deepEqual(JSON.parse(readFileSync(publishedPath, "utf8")), JSON.parse(before), "registro intocado");
    });

    it("404 no 2º DELETE → o já cancelado vira 'deleted', o que deu 404 fica 'scheduled', nada é reagendado", async () => {
      const saturdayStr = setupWeek();
      const publishedPath = seedScheduled(saturdayStr);
      const pool = mockAgent.get("https://worker.test");
      pool.intercept({ path: "/queue/queue:instagram:old", method: "DELETE" }).reply(200, { deleted: true });
      pool.intercept({ path: "/queue/queue:threads:old", method: "DELETE" }).reply(404, { error: "not_found" });

      await expectMockedExit(
        () => main(args(saturdayStr), { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {} }),
        1,
      );
      const out = JSON.parse(readFileSync(publishedPath, "utf8"));
      assert.equal(out.posts.length, 3, "nenhuma entrada removida");
      assert.equal(out.posts.find((p: any) => p.platform === "instagram" && p.destaque === "weekly-clicked").status, "deleted");
      assert.equal(out.posts.find((p: any) => p.platform === "threads").status, "scheduled");
    });

    it("horário antigo já passou → aborta antes de qualquer DELETE", async () => {
      const saturdayStr = setupWeek();
      const publishedPath = seedScheduled(saturdayStr);
      const before = readFileSync(publishedPath, "utf8");
      await expectMockedExit(
        () =>
          main(args(saturdayStr), {
            dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {},
            now: new Date("2027-12-26T12:00:00Z"), // 09:00 BRT, depois das 08:00 do post antigo
          }),
        1,
      );
      assert.equal(readFileSync(publishedPath, "utf8"), before);
    });

    it("#12397: entrada do modo já published (reconciliada) → aborta sem DELETE nem POST, registro intocado", async () => {
      const saturdayStr = setupWeek();
      const publishedPath = seedScheduled(saturdayStr, [
        { platform: "linkedin", destaque: "weekly-clicked", url: "https://lnkd.in/x", status: "published", scheduled_at: OLD_AT, worker_queue_key: "queue:linkedin:old", published_at: "2027-12-26T11:00:03Z" },
      ]);
      const before = readFileSync(publishedPath, "utf8");
      // Nenhum intercept: qualquer DELETE/POST lançaria (disableNetConnect).
      await expectMockedExit(
        () => main(args(saturdayStr), { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {} }),
        1,
      );
      assert.equal(readFileSync(publishedPath, "utf8"), before);
    });

    it("#12397: entradas do X (scheduled e failed) sobrevivem ao reagendamento; failed do LinkedIn é substituída pela nova", async () => {
      const saturdayStr = setupWeek();
      const xScheduled = { platform: "twitter", destaque: "weekly-clicked", url: null, status: "scheduled", scheduled_at: OLD_AT, buffer_post_id: "bf_1" };
      const publishedPath = seedScheduled(saturdayStr, [
        xScheduled,
        { platform: "linkedin", destaque: "weekly-clicked", url: null, status: "failed", scheduled_at: null, reason: "HTTP 500" },
      ]);
      const pool = mockAgent.get("https://worker.test");
      for (const key of ["queue:instagram:old", "queue:threads:old"]) {
        pool.intercept({ path: `/queue/${key}`, method: "DELETE" }).reply(200, { deleted: true });
      }
      pool
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: `queue:${body.channel}:new`, scheduled_at: body.scheduled_at, destaque: body.destaque }) };
        })
        .persist();

      await main(args(saturdayStr), {
        dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {},
        weeklyPdfBuilder: async () => new Uint8Array([37, 80, 68, 70]),
        weeklyPdfUploader: async (_p, kvKey) => `https://eia.test/img/${kvKey}`,
      });

      const out = JSON.parse(readFileSync(publishedPath, "utf8"));
      const x = out.posts.filter((p: any) => p.platform === "twitter");
      assert.deepEqual(x, [xScheduled], "a entrada do X fica exatamente como estava");
      const li = out.posts.filter((p: any) => p.platform === "linkedin" && p.destaque === "weekly-clicked");
      assert.equal(li.length, 1);
      assert.equal(li[0].status, "scheduled");
      assert.equal(li[0].worker_queue_key, "queue:linkedin:new");
    });

    it("#12397: margem vencida entre o plano e o DELETE (relógio do cancelamento) → nenhum DELETE, registro intocado", async () => {
      const saturdayStr = setupWeek();
      const publishedPath = seedScheduled(saturdayStr);
      const before = readFileSync(publishedPath, "utf8");
      const deletes: string[] = [];
      const pool = mockAgent.get("https://worker.test");
      for (const key of ["queue:instagram:old", "queue:threads:old"]) {
        pool.intercept({ path: `/queue/${key}`, method: "DELETE" }).reply(() => {
          deletes.push(key);
          return { statusCode: 200, data: JSON.stringify({ deleted: true }) };
        });
      }
      await expectMockedExit(
        () =>
          main(args(saturdayStr), {
            dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {},
            now: new Date("2027-12-26T09:00:00Z"), // 06:00 BRT: plano ok (post às 08:00)
            clock: () => new Date("2027-12-26T10:57:00Z"), // 07:57 BRT na hora do DELETE
          }),
        1,
      );
      assert.deepEqual(deletes, [], "nenhum DELETE com menos de 5 min até o disparo");
      // #12417: conteúdo igual (intenção "cancelling" revertida); a formatação muda.
      assert.deepEqual(JSON.parse(readFileSync(publishedPath, "utf8")), JSON.parse(before));
    });

    it("#12417: registro não regrava depois dos DELETEs → exit 1, nenhum POST, alvos em 'cancelling' e alarme acao com as chaves", async () => {
      const saturdayStr = setupWeek();
      const publishedPath = seedScheduled(saturdayStr);
      const calls: string[] = [];
      const pool = mockAgent.get("https://worker.test");
      pool.intercept({ path: "/queue/queue:instagram:old", method: "DELETE" }).reply(() => {
        calls.push("DELETE ig");
        return { statusCode: 200, data: JSON.stringify({ deleted: true }) };
      });
      pool.intercept({ path: "/queue/queue:threads:old", method: "DELETE" }).reply(() => {
        calls.push("DELETE th");
        // Simula a falha da regravação (lock/disco) logo depois do último
        // DELETE: o `.tmp` do rename vira diretório e o writeFileSync lança.
        mkdirSync(publishedPath + ".tmp", { recursive: true });
        return { statusCode: 200, data: JSON.stringify({ deleted: true }) };
      });
      // Nenhum intercept de POST: disableNetConnect() faria um POST lançar.
      const alerts: any[] = [];
      await expectMockedExit(
        () =>
          main(args(saturdayStr), {
            dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {},
            notify: (async (finding: any) => {
              alerts.push(finding);
              return { severity: finding.severity } as any;
            }) as any,
          }),
        1,
      );
      rmSync(publishedPath + ".tmp", { recursive: true, force: true });
      assert.deepEqual(calls, ["DELETE ig", "DELETE th"]);
      const out = JSON.parse(readFileSync(publishedPath, "utf8"));
      const clicked = out.posts.filter((p: any) => p.destaque === "weekly-clicked");
      assert.deepEqual(clicked.map((p: any) => p.status), ["cancelling", "cancelling"], "nunca 'scheduled' com chave já cancelada");
      assert.equal(out.posts.find((p: any) => p.destaque === "weekly-highlights").status, "scheduled");
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].severity, "acao");
      assert.match(alerts[0].body, /worker_queue_key=queue:instagram:old/);
      assert.match(alerts[0].body, /worker_queue_key=queue:threads:old/);
    });

    it("#12419: registro 'cancelling' + título que estoura o card → exit 1, chaves mantidas, nenhum 'failed' por cima (a 3ª rodada ainda retoma)", async () => {
      const saturdayStr = aammddOf(new Date(2027, 11, 25));
      const dir = setupEdition(editionsRoot, "271220", [
        {
          n: 1,
          title: "Superconstitucionalissimamente inconstitucionalizavelmente: palavra que nenhuma quebra de linha consegue dividir, como pode surgir num item de RADAR ou USE MELHOR",
          url: "https://exemplo.com/d1",
        },
      ]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(publishedDir, { recursive: true });
      const publishedPath = resolve(publishedDir, "06-weekly-published.json");
      // Estado de um --reschedule morto antes/durante os DELETEs.
      const cancelling = [
        { platform: "instagram", destaque: "weekly-clicked", url: null, status: "cancelling", scheduled_at: OLD_AT, worker_queue_key: "queue:instagram:old" },
        { platform: "threads", destaque: "weekly-clicked", url: null, status: "cancelling", scheduled_at: OLD_AT, worker_queue_key: "queue:threads:old" },
        { platform: "linkedin", destaque: "weekly-clicked", url: null, status: "cancelling", scheduled_at: OLD_AT, worker_queue_key: "queue:linkedin:old" },
        { platform: "facebook", page: "diaria", destaque: "weekly-clicked", url: null, status: "cancelling", scheduled_at: OLD_AT, fb_post_id: "fb_old" },
      ];
      writeFileSync(publishedPath, JSON.stringify({ posts: cancelling }));
      // Nenhum intercept: o overflow aborta antes de qualquer DELETE/POST
      // (disableNetConnect() faria qualquer chamada lançar).
      await expectMockedExit(
        () =>
          main(
            [
              "--saturday", saturdayStr, "--mode", "clicked", "--editions-root", editionsRoot,
              "--schedule", "--time", "19:00", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data",
            ],
            { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {} },
          ),
        1,
      );
      const out = JSON.parse(readFileSync(publishedPath, "utf8"));
      assert.deepEqual(out.posts, cancelling, "entradas 'cancelling' intactas, com as chaves");
      assert.ok(!out.posts.some((p: any) => p.status === "failed"), "nenhum 'failed' gravado por cima");
    });

    it("#12419: --reschedule com DELETE que lança → o já cancelado vira 'deleted', o que lançou fica 'cancelling' com a chave, nada é reagendado", async () => {
      const saturdayStr = setupWeek();
      const publishedPath = seedScheduled(saturdayStr);
      const pool = mockAgent.get("https://worker.test");
      pool.intercept({ path: "/queue/queue:instagram:old", method: "DELETE" }).reply(200, { deleted: true });
      pool.intercept({ path: "/queue/queue:threads:old", method: "DELETE" }).replyWithError(new Error("socket hang up"));
      // Nenhum intercept de POST: disableNetConnect() faria um POST lançar.
      await expectMockedExit(
        () => main(args(saturdayStr), { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {} }),
        1,
      );
      const out = JSON.parse(readFileSync(publishedPath, "utf8"));
      assert.equal(out.posts.length, 3, "nenhuma entrada removida");
      assert.equal(out.posts.find((p: any) => p.platform === "instagram" && p.destaque === "weekly-clicked").status, "deleted");
      const th = out.posts.find((p: any) => p.platform === "threads");
      assert.equal(th.status, "cancelling", "estado desconhecido: nunca 'scheduled' com chave talvez já apagada");
      assert.equal(th.worker_queue_key, "queue:threads:old");
      assert.equal(out.posts.find((p: any) => p.destaque === "weekly-highlights").status, "scheduled");
    });

    it("#12417/#12419: rodada normal (sem --reschedule) com 'cancelling' retoma: 404 do já apagado conta, o outro é cancelado, e reagenda", async () => {
      const saturdayStr = setupWeek();
      const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(publishedDir, { recursive: true });
      const publishedPath = resolve(publishedDir, "06-weekly-published.json");
      // Estado de uma rodada que caiu entre o DELETE do instagram e a limpeza.
      writeFileSync(
        publishedPath,
        JSON.stringify({
          posts: [
            { platform: "instagram", destaque: "weekly-clicked", url: null, status: "cancelling", scheduled_at: OLD_AT, worker_queue_key: "queue:instagram:old" },
            { platform: "threads", destaque: "weekly-clicked", url: null, status: "cancelling", scheduled_at: OLD_AT, worker_queue_key: "queue:threads:old" },
          ],
        }),
      );
      const calls: string[] = [];
      const pool = mockAgent.get("https://worker.test");
      pool.intercept({ path: "/queue/queue:instagram:old", method: "DELETE" }).reply(() => {
        calls.push("DELETE ig");
        return { statusCode: 404, data: JSON.stringify({ error: "not_found" }) };
      });
      pool.intercept({ path: "/queue/queue:threads:old", method: "DELETE" }).reply(() => {
        calls.push("DELETE th");
        return { statusCode: 200, data: JSON.stringify({ deleted: true }) };
      });
      pool
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          calls.push(`POST ${body.channel}`);
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: `queue:${body.channel}:new`, scheduled_at: body.scheduled_at, destaque: body.destaque }) };
        })
        .persist();

      await main(
        [
          "--saturday", saturdayStr, "--mode", "clicked", "--editions-root", editionsRoot,
          "--schedule", "--time", "19:00", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data",
        ],
        {
          dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {},
          weeklyPdfBuilder: async () => new Uint8Array([37, 80, 68, 70]),
          weeklyPdfUploader: async (_p, kvKey) => `https://eia.test/img/${kvKey}`,
        },
      );

      assert.deepEqual(calls.slice(0, 2), ["DELETE ig", "DELETE th"], "retoma o cancelamento antes de qualquer POST");
      assert.ok(calls.includes("POST instagram") && calls.includes("POST threads"), `reagenda (nunca pula): ${calls.join(" | ")}`);
      const out = JSON.parse(readFileSync(publishedPath, "utf8"));
      const ig = out.posts.filter((p: any) => p.platform === "instagram" && p.destaque === "weekly-clicked");
      assert.equal(ig.length, 1);
      assert.equal(ig[0].status, "scheduled");
      assert.equal(ig[0].worker_queue_key, "queue:instagram:new");
      assert.ok(!out.posts.some((p: any) => p.status === "cancelling"));
    });

    it("#12397 item 4: overflow de título durante o --reschedule sai com exit 1 (antes 0, sem ter reagendado nada)", async () => {
      const saturdayStr = aammddOf(new Date(2027, 11, 25));
      const dir = setupEdition(editionsRoot, "271220", [
        {
          n: 1,
          title: "Superconstitucionalissimamente inconstitucionalizavelmente: palavra que nenhuma quebra de linha consegue dividir, como pode surgir num item de RADAR ou USE MELHOR",
          url: "https://exemplo.com/d1",
        },
      ]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      const publishedPath = seedScheduled(saturdayStr);
      await expectMockedExit(
        () => main(args(saturdayStr), { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig: {} }),
        1,
      );
      const out = JSON.parse(readFileSync(publishedPath, "utf8"));
      assert.equal(out.posts.find((p: any) => p.platform === "instagram" && p.destaque === "weekly-clicked").status, "scheduled", "agendamento antigo de pé");
    });

    it("--reschedule sem --schedule, ou com --mode both → recusa antes de ler qualquer coisa", async () => {
      const saturdayStr = aammddOf(new Date(2027, 11, 25));
      await expectMockedExit(() => main(["--saturday", saturdayStr, "--mode", "clicked", "--reschedule"], { dataRoot }), 1);
      await expectMockedExit(() => main(["--saturday", saturdayStr, "--mode", "both", "--schedule", "--reschedule"], { dataRoot }), 1);
    });
  });

  describe("#8480 (260919): capa sempre 84px (CTA = layout do diário), cards internos sempre 62px — overflow ABORTA em vez de encolher", () => {
    it("capa: card sem foto sempre renderiza fixo em 84px (CTA no layout do diário), mesmo com título curto que ANTES encolheria/cresceria via fill", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dirA = setupEdition(editionsRoot, "271220", [{ n: 1, title: "D1 curto", url: "https://exemplo.com/d1" }]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");

      let receivedLayouts: unknown[] = [];
      const layoutCapturingFlatCardGenerator: FlatCardGenerator = async ({ kvKey, layout }) => {
        receivedLayouts.push(layout);
        return { url: `https://cdn.example.com/flat/${kvKey}` };
      };

      mockAgent.get("https://worker.test").intercept({ path: "/queue", method: "POST" }).reply(200, {
        queued: true,
        key: "queue:instagram:1",
        scheduled_at: "2027-12-25T11:00:00-03:00",
        destaque: "weekly-highlights",
      });

      await main(
        ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, flatCardGenerator: layoutCapturingFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      // 2 chamadas: cover em layout fixo 84px (nunca `{ mode: "fill" }`, o
      // default pré-#8480) e cta no MESMO layout do carrossel diário (62px,
      // pedido do editor 25/10/2026 — o card final é idêntico ao do diário).
      // #14859: 3ª chamada = CTA da variante do TikTok ("Assine em
      // diar.ia.br"), no mesmo layout do CTA diário.
      assert.equal(receivedLayouts.length, 3);
      assert.deepEqual(receivedLayouts[0], { mode: "fixed", size: 84, charWidthRatio: 0.62 });
      assert.deepEqual(receivedLayouts[1], DAILY_CAROUSEL_LAYOUT);
      assert.deepEqual(receivedLayouts[2], DAILY_CAROUSEL_LAYOUT);
    });

    it("cards internos (com foto): SEMPRE fontSize=62 embutido na URL do card de notícia, mesmo com títulos curtos que ANTES subiriam pra até 88px", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      // Título de 2 chars ("IA") — com o cálculo antigo (computeCarouselTitleFontSize)
      // um único título curto fecharia perto do teto (88px). Com o piso
      // fixo (#8480), sai sempre 62.
      const dirA = setupEdition(editionsRoot, "271220", [{ n: 1, title: "IA", url: "https://exemplo.com/d1" }]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");

      let capturedBody: any = null;
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          capturedBody = JSON.parse(opts.body as string);
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly-highlights" }),
          };
        });

      await main(
        ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.match(capturedBody.image_urls[1], /\/news\/img-unknown-weekly-271225-highlights-271220-d1-[0-9a-f]{8}-62-4x5\.jpg$/);
    });

    it("cards internos: título que NÃO cabe no piso fixo (62px) ABORTA o carrossel inteiro (status:failed pros 4 canais), reescrever é o fix indicado", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      // Título com palavra maior que a linha (22 chars a 62px, #9464): quebra não resolve — o teto de 52 chars é regra de D1/D2/D3,
      // não vale pra RADAR/USE MELHOR (o caso real que motivou a issue).
      const overflowingTitle =
        "Superconstitucionalissimamente inconstitucionalizavelmente: palavra que nenhuma quebra de linha consegue dividir, como pode surgir num item de RADAR ou USE MELHOR";
      const dirA = setupEdition(editionsRoot, "271220", [{ n: 1, title: overflowingTitle, url: "https://exemplo.com/d1" }]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");

      // Nenhum mockAgent.intercept — se o script tentasse postar mesmo
      // assim, o teste falharia por disableNetConnect() (undici lança em
      // request não-interceptada), confirmando que o overflow ABORTA antes
      // de qualquer chamada de rede pro /queue.
      await main(
        ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const post = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(post.status, "failed");
      assert.match(post.reason, /overlay_title_overflow_62px/);
    });
  });

  describe("#5348: Facebook — mesmo carrossel do Instagram, publicado junto (sem flag/canal separado)", () => {
    it("sucesso nos 2 canais — Facebook recebe o MESMO carrossel (cover+news+cta), agenda no MESMO horário do Instagram", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      process.env.FACEBOOK_PAGE_ID = "999";
      process.env.FACEBOOK_PAGE_ACCESS_TOKEN = "fbtoken";

      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply(200, { queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-26T11:00:00-03:00", destaque: "weekly-clicked" });

      const fbMock = mockAgent.get("https://graph.facebook.com");
      let photoCalls = 0;
      const photoUrlsSeen: string[] = [];
      fbMock
        .intercept({ path: "/v25.0/999/photos", method: "POST" })
        .reply((opts) => {
          photoCalls++;
          // #5348 self-review: `opts.body` pra um POST via fetch()+FormData é
          // o objeto FormData em si (não serializado) neste runtime — bem
          // mais simples de inspecionar que parsear multipart cru.
          const body = opts.body as FormData;
          photoUrlsSeen.push(String(body.get("url")));
          assert.equal(body.get("published"), "false", "sempre unpublished — scheduling é o /feed do passo 2, nunca publish imediato de foto solta");
          return { statusCode: 200, data: JSON.stringify({ id: `photo_${photoCalls}` }) };
        })
        .times(3); // cover + 1 news card + cta = 3 imagens no carrossel de 1 item

      let feedBody: FormData | null = null;
      fbMock
        .intercept({ path: "/v25.0/999/feed", method: "POST" })
        .reply((opts) => {
          feedBody = opts.body as FormData;
          return { statusCode: 200, data: JSON.stringify({ id: "999_post123" }) };
        });

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.equal(photoCalls, 3, "1 POST /photos por imagem do carrossel (cover+news+cta)");
      assert.equal(photoUrlsSeen.length, 3);
      // MESMAS URLs que o Instagram recebeu (mesmo carrossel, #5348) — cover
      // termina em cover-4x5.jpg, cta em cta-4x5.jpg, a do meio é a notícia.
      assert.ok(photoUrlsSeen.some((u) => u.endsWith("cover-4x5.jpg")));
      assert.ok(photoUrlsSeen.some((u) => u.endsWith("cta-4x5.jpg")));
      assert.ok(feedBody, "/feed deveria ter sido chamado após os 3 /photos");
      const feedForm = feedBody as unknown as FormData;
      // attached_media[0..2] — 1 campo de form POR ÍNDICE (Graph API não aceita array JSON único).
      assert.deepEqual(JSON.parse(String(feedForm.get("attached_media[0]"))), { media_fbid: "photo_1" });
      assert.deepEqual(JSON.parse(String(feedForm.get("attached_media[1]"))), { media_fbid: "photo_2" });
      assert.deepEqual(JSON.parse(String(feedForm.get("attached_media[2]"))), { media_fbid: "photo_3" });
      assert.ok(feedForm.get("scheduled_publish_time"), "agenda nativamente via scheduled_publish_time — Facebook não passa pelo Worker queue");
      assert.equal(feedForm.get("published"), "false");
      // Caption do Facebook tem link CLICÁVEL no corpo (diferente do Instagram, "link na bio").
      assert.match(String(feedForm.get("message")), /diar\.ia\.br/);
      assert.match(String(feedForm.get("message")), /1\. Único/);

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const fbEntry = out.posts.find((p: any) => p.platform === "facebook");
      const igEntry = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(fbEntry.status, "scheduled");
      assert.equal(fbEntry.url, "https://www.facebook.com/999/posts/999_post123");
      assert.equal(fbEntry.scheduled_at, igEntry.scheduled_at, "MESMO agendamento pros 2 canais (#5348)");
      assert.equal(igEntry.status, "scheduled");
    });

    it("FACEBOOK_PAGE_ID/TOKEN ausentes — Instagram publica normalmente, Facebook marca failed sem travar o resto", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      // #6206: apagar explicitamente, não confiar no afterEach da suite — ele só
      // reverte chaves ausentes do originalEnv (diff-based), então numa máquina
      // com .env real (credenciais reais carregadas antes dos testes) essas 2
      // variáveis nunca são zeradas e o teste vaza pra uma tentativa de fetch de
      // verdade (barrada por disableNetConnect(), reason genérico "fetch failed"
      // em vez de "facebook_not_configured").
      delete process.env.FACEBOOK_PAGE_ID;
      delete process.env.FACEBOOK_PAGE_ACCESS_TOKEN;

      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply(200, { queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-26T11:00:00-03:00", destaque: "weekly-clicked" });
      // Nenhum interceptor pro graph.facebook.com — se o script tentasse
      // chamar mesmo assim, disableNetConnect() derrubaria o teste.

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const fb = out.posts.find((p: any) => p.platform === "facebook");
      const ig = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(fb.status, "failed");
      assert.equal(fb.reason, "facebook_not_configured");
      assert.equal(ig.status, "scheduled");
    });

    it("Facebook falha na API (foto rejeitada) — Instagram já agendado NÃO é desfeito, Facebook marca failed com o motivo", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      process.env.FACEBOOK_PAGE_ID = "999";
      process.env.FACEBOOK_PAGE_ACCESS_TOKEN = "fbtoken";

      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply(200, { queued: true, key: "queue:instagram:1", scheduled_at: "2027-12-26T11:00:00-03:00", destaque: "weekly-clicked" });

      mockAgent
        .get("https://graph.facebook.com")
        .intercept({ path: "/v25.0/999/photos", method: "POST" })
        .reply(400, { error: { message: "Invalid image URL (simulado)" } });
      // /feed nunca deveria ser chamado — falha parcial aborta o carrossel
      // inteiro (mesma decisão de escopo do Instagram, #4153). Nenhum
      // interceptor registrado pra /feed — disableNetConnect() denunciaria
      // uma tentativa indevida.

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const fb = out.posts.find((p: any) => p.platform === "facebook");
      const ig = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(fb.status, "failed");
      assert.match(fb.reason, /Facebook POST \/photos/);
      assert.equal(ig.status, "scheduled", "Facebook falhando não desfaz o Instagram já agendado");
    });

    it("#10458: 2 páginas habilitadas — skip-existing é POR PÁGINA (diaria já agendada é pulada, memelab publica com o token/página dela e utm_content=page-memelab)", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      process.env.FACEBOOK_PAGE_ID = "999";
      process.env.FACEBOOK_PAGE_ACCESS_TOKEN = "fbtoken";
      process.env.FACEBOOK_MEMELAB_PAGE_ID = "777";
      process.env.FACEBOOK_MEMELAB_PAGE_ACCESS_TOKEN = "memetoken";
      const facebookPagesConfig = {
        publishing: {
          social: {
            facebook: {
              pages: [
                { slug: "diaria", enabled: true, page_id_env: "FACEBOOK_PAGE_ID", token_env: "FACEBOOK_PAGE_ACCESS_TOKEN", utm_content: null },
                { slug: "memelab", enabled: true, page_id_env: "FACEBOOK_MEMELAB_PAGE_ID", token_env: "FACEBOOK_MEMELAB_PAGE_ACCESS_TOKEN" },
              ],
            },
          },
        },
      };

      // Re-run parcial: a diaria (entry SEM `page`, formato pré-#10458) já
      // está agendada; Instagram/Threads/LinkedIn também — só a memelab falta.
      const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(publishedDir, { recursive: true });
      const pre = (platform: string, extra: Record<string, unknown> = {}) => ({
        platform,
        destaque: "weekly-clicked",
        url: null,
        status: "scheduled",
        scheduled_at: "2027-12-26T11:00:00-03:00",
        ...extra,
      });
      writeFileSync(
        resolve(publishedDir, "06-weekly-published.json"),
        JSON.stringify({
          posts: [
            pre("facebook", { fb_post_id: "999_old" }),
            pre("instagram", { worker_queue_key: "k1" }),
            pre("threads", { worker_queue_key: "k2" }),
            pre("linkedin", { worker_queue_key: "k3" }),
          ],
        }),
      );

      const fbMock = mockAgent.get("https://graph.facebook.com");
      let photoCalls = 0;
      const authSeen: string[] = [];
      fbMock
        .intercept({ path: "/v25.0/777/photos", method: "POST" })
        .reply((opts) => {
          photoCalls++;
          const body = opts.body as FormData;
          authSeen.push(String(body.get("access_token")));
          return { statusCode: 200, data: JSON.stringify({ id: `photo_${photoCalls}` }) };
        })
        .times(3);
      let feedBody: FormData | null = null;
      fbMock
        .intercept({ path: "/v25.0/777/feed", method: "POST" })
        .reply((opts) => {
          feedBody = opts.body as FormData;
          return { statusCode: 200, data: JSON.stringify({ id: "777_post1" }) };
        });
      // Nenhum interceptor pra /999/* — se a diaria fosse re-publicada,
      // disableNetConnect() derrubaria o teste.

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator, facebookPagesConfig },
      );

      assert.equal(photoCalls, 3, "só a memelab publica (cover+news+cta)");
      assert.deepEqual(authSeen, ["memetoken", "memetoken", "memetoken"], "token DA memelab, nunca o da diaria");
      assert.ok(feedBody, "/777/feed chamado");
      assert.match(String((feedBody as unknown as FormData).get("message")), /utm_content=page-memelab/);

      const out = JSON.parse(readFileSync(resolve(publishedDir, "06-weekly-published.json"), "utf8"));
      const fbs = out.posts.filter((p: any) => p.platform === "facebook");
      assert.equal(fbs.length, 2, "uma entry por página — a da memelab não sobrescreve a da diaria");
      const meme = fbs.find((p: any) => p.page === "memelab");
      assert.equal(meme.status, "scheduled");
      assert.equal(meme.url, "https://www.facebook.com/777/posts/777_post1");
      const diaria = fbs.find((p: any) => p.page === undefined);
      assert.equal(diaria.fb_post_id, "999_old", "entry da diaria intocada");
    });
  });

  describe("#8052: LinkedIn — wiring real do dispatch (mecanismo já existia desde #8083)", () => {
    it("sucesso — LinkedIn recebe o MESMO carrossel do Instagram/Facebook/Threads, reusando fbCaption com só a URL do arquivo trocada (toLinkedInWeeklyCaption)", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");

      const capturedByChannel: Record<string, any> = {};
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          capturedByChannel[body.channel] = body;
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: `queue:${body.channel}:1`, scheduled_at: "2027-12-26T11:00:00-03:00", destaque: body.destaque }),
          };
        })
        .times(3); // instagram + threads + linkedin

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.ok(capturedByChannel.linkedin, "LinkedIn deveria ter batido /queue");
      // #8052: reusa LITERALMENTE o mesmo texto do Facebook (fbCaption) —
      // mesma decisão do editor (briefing 260913b), sem formatter dedicado.
      // Facebook não passa pelo Worker queue (Graph API direta), então
      // comparamos contra o texto ESPERADO de `formatFacebookWeekly`, não
      // contra uma entry "facebook" no /queue (que nunca existe).
      assert.match(capturedByChannel.linkedin.text, /^As notícias de IA mais lidas da semana:/);
      assert.match(capturedByChannel.linkedin.text, /1\. Único/);
      // fbCaption inclui link CLICÁVEL no corpo (diferente da convenção do
      // publisher diário do LinkedIn, que nunca coloca URL no corpo) —
      // divergência aceita explicitamente pelo editor.
      // #14846: o texto é o do Facebook, mas o link de arquivo leva o UTM
      // do LinkedIn — clique do LinkedIn nunca pode cair na conta do Facebook.
      assert.match(capturedByChannel.linkedin.text, /diar\.ia\.br\/\?utm_source=linkedin&utm_medium=organic_social&utm_campaign=weekly-archive/);
      assert.doesNotMatch(capturedByChannel.linkedin.text, /utm_source=facebook/);
      // MESMO carrossel de imagens que Instagram/Threads recebem.
      assert.deepEqual(capturedByChannel.linkedin.image_urls, capturedByChannel.instagram.image_urls);
      assert.equal(capturedByChannel.linkedin.image_url, null);
      assert.equal(capturedByChannel.linkedin.destaque, "weekly-clicked");

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const liEntry = out.posts.find((p: any) => p.platform === "linkedin");
      assert.equal(liEntry.status, "scheduled");
      assert.equal("degraded" in liEntry, false, "#10103: carrossel normal NÃO leva a marcação de downgrade");
      const igEntry = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(liEntry.scheduled_at, igEntry.scheduled_at, "MESMO agendamento do Instagram (#8052)");
    });

    it("Worker não configurado (sem DIARIA_LINKEDIN_CRON_URL/TOKEN) — LinkedIn marca failed sem travar Instagram", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      delete process.env.DIARIA_LINKEDIN_CRON_URL;
      delete process.env.DIARIA_LINKEDIN_CRON_TOKEN;
      // Sem interceptor pro /queue — se o script tentasse chamar mesmo assim
      // (Instagram/Threads/LinkedIn), disableNetConnect() derrubaria o teste.

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const liEntry = out.posts.find((p: any) => p.platform === "linkedin");
      assert.equal(liEntry.status, "failed");
      assert.equal(liEntry.reason, "worker_not_configured");
      const igEntry = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(igEntry.status, "failed", "sem Worker configurado, TODOS os canais que passam por /queue falham — mas cada um com sua própria entry, nenhum trava o outro");
    });

    it("#8303 + fallback 261011: Worker rejeita carrossel (creds LinkedIn ausentes) — LinkedIn reenfileira só a CAPA como imagem única e fica 'scheduled'; Instagram/Threads seguem normalmente", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");

      const queueCalls: string[] = [];
      let linkedinSingle: any = null;
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          queueCalls.push(body.channel);
          if (body.channel === "linkedin" && !body.image_urls) linkedinSingle = body;
          // #8303 — mesma resposta que o Worker real dá (handleEnqueue) quando
          // channel=linkedin carrega carrossel e LINKEDIN_ACCESS_TOKEN/
          // LINKEDIN_AUTHOR_URN não estão configurados nele. Instagram e
          // Threads continuam 200 normalmente — o Worker rejeita só o canal
          // sem credencial, não o request inteiro.
          if (body.channel === "linkedin" && body.image_urls) {
            return {
              statusCode: 400,
              data: JSON.stringify({
                error:
                  "channel='linkedin' com carrossel (image_urls) requer LINKEDIN_ACCESS_TOKEN e LINKEDIN_AUTHOR_URN configurados no Worker (API direta, #8052) — não configurados",
                code: "linkedin_creds_missing",
              }),
            };
          }
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: `queue:${body.channel}:1`, scheduled_at: "2027-12-26T11:00:00-03:00", destaque: body.destaque }),
          };
        })
        .times(4); // instagram + threads + linkedin carrossel (400, sem retry) + linkedin capa única (fallback)

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.ok(queueCalls.includes("linkedin"), "o script AINDA tenta o enqueue — quem recusa é o Worker, não uma checagem local de process.env");
      assert.equal(queueCalls.filter((c) => c === "linkedin").length, 2, "1 tentativa de carrossel (400, sem retry) + 1 fallback com a capa única");
      assert.ok(linkedinSingle, "fallback enviou imagem única");
      assert.ok(typeof linkedinSingle.image_url === "string" && linkedinSingle.image_url.length > 0, "fallback leva a capa em image_url");
      assert.equal(linkedinSingle.image_urls, undefined, "fallback não envia image_urls (senão o Worker voltaria a exigir creds)");
      assert.match(linkedinSingle.image_url, /cover/i, "a imagem única é a CAPA, não um slide de notícia nem o CTA");

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const liEntry = out.posts.find((p: any) => p.platform === "linkedin");
      assert.equal(liEntry.status, "scheduled", "a capa única foi aceita pelo Worker (caminho Make) — é uma publicação real");
      assert.ok(liEntry.worker_queue_key, "fila registrada");
      // #10103 — o downgrade fica marcado no store (auditoria + reenvio do
      // carrossel quando a API direta for aprovada, #8055).
      assert.equal(liEntry.degraded, "cover_only", "capa única via fallback marcada como degraded");

      // Instagram e Threads não são afetados pelo LinkedIn ter sido pulado.
      const igEntry = out.posts.find((p: any) => p.platform === "instagram");
      assert.equal(igEntry.status, "scheduled");
      const threadsEntry = out.posts.find((p: any) => p.platform === "threads");
      assert.equal(threadsEntry.status, "scheduled");
    });

    it("#10103: fallback de capa única TAMBÉM falha — LinkedIn registra 'failed' (sem degraded); Instagram, Facebook e Threads seguem 'scheduled'", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      process.env.FACEBOOK_PAGE_ID = "999";
      process.env.FACEBOOK_PAGE_ACCESS_TOKEN = "fbtoken";

      const queueCalls: string[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          queueCalls.push(body.channel);
          if (body.channel === "linkedin" && body.image_urls) {
            return { statusCode: 400, data: JSON.stringify({ error: "creds ausentes", code: "linkedin_creds_missing" }) };
          }
          if (body.channel === "linkedin") {
            // 2º enqueue (capa única via Make) também recusado — 4xx sem
            // `code`, não-retriable, falha genérica.
            return { statusCode: 422, data: JSON.stringify({ error: "make webhook indisponível" }) };
          }
          return {
            statusCode: 200,
            data: JSON.stringify({ queued: true, key: `queue:${body.channel}:1`, scheduled_at: "2027-12-26T11:00:00-03:00", destaque: body.destaque }),
          };
        })
        .times(4); // instagram + threads + linkedin carrossel (400) + linkedin capa única (422)

      const fbMock = mockAgent.get("https://graph.facebook.com");
      let photoCalls = 0;
      fbMock
        .intercept({ path: "/v25.0/999/photos", method: "POST" })
        .reply(() => {
          photoCalls++;
          return { statusCode: 200, data: JSON.stringify({ id: `photo_${photoCalls}` }) };
        })
        .times(3);
      fbMock
        .intercept({ path: "/v25.0/999/feed", method: "POST" })
        .reply(200, { id: "999_post123" });

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.equal(queueCalls.filter((c) => c === "linkedin").length, 2, "carrossel + 1 tentativa de capa única, sem retry de 4xx");

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const liEntry = out.posts.find((p: any) => p.platform === "linkedin");
      assert.equal(liEntry.status, "failed", "fallback recusado é falha real, não 'skipped' nem 'scheduled'");
      assert.match(liEntry.reason, /make webhook indisponível/);
      assert.equal("degraded" in liEntry, false, "nada foi enfileirado — sem marcação de downgrade");

      for (const platform of ["instagram", "facebook", "threads"]) {
        const entry = out.posts.find((p: any) => p.platform === platform);
        assert.equal(entry?.status, "scheduled", `${platform} não é afetado pela falha do fallback do LinkedIn`);
      }
    });

    it("#10103: enqueueWeeklyLinkedIn — erro que não é linkedin_creds_missing propaga sem tentar o fallback", async () => {
      const calls: any[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          calls.push(JSON.parse(opts.body as string));
          return { statusCode: 400, data: JSON.stringify({ error: "payload inválido", code: "invalid_payload" }) };
        });

      await assert.rejects(
        enqueueWeeklyLinkedIn("https://worker.test", "tok", {
          text: "legenda",
          carouselImageUrls: ["https://cdn.test/cover-4x5.jpg", "https://cdn.test/cta-4x5.jpg"],
          scheduledAt: "2027-12-26T11:00:00-03:00",
          destaque: "weekly-clicked",
        }),
        (e: any) => e instanceof WorkerQueueError && e.code === "invalid_payload",
      );
      assert.equal(calls.length, 1, "só o carrossel — o fallback é exclusivo de linkedin_creds_missing");
    });

    // ── #8055: documento PDF substitui o carrossel no LinkedIn ──

    const DOC = { url: "https://eia.test/img/img-unknown-weekly-271225-clicked-carousel-abcd1234.pdf", title: "Título (20–24 dez)" };
    const CAROUSEL = ["https://cdn.test/cover-4x5.jpg", "https://cdn.test/n1.jpg", "https://cdn.test/cta-4x5.jpg"];
    function queueOk(body: any) {
      return {
        statusCode: 200,
        data: JSON.stringify({ queued: true, key: `queue:${body.channel}:${body.document_url ? "doc" : "car"}`, scheduled_at: body.scheduled_at, destaque: body.destaque }),
      };
    }

    it("#8055: enqueueWeeklyLinkedIn com PDF pronto — 1 POST com document_url/document_title e o carrossel como fallback do Worker", async () => {
      const calls: any[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          calls.push(body);
          return queueOk(body);
        });

      const res = await enqueueWeeklyLinkedIn("https://worker.test", "tok", {
        text: "legenda",
        carouselImageUrls: CAROUSEL,
        scheduledAt: "2027-12-26T11:00:00-03:00",
        destaque: "weekly-clicked",
        prepareDocument: async () => DOC,
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].channel, "linkedin");
      assert.equal(calls[0].document_url, DOC.url);
      assert.equal(calls[0].document_title, DOC.title);
      assert.deepEqual(calls[0].image_urls, CAROUSEL, "carrossel vai junto como fallback do disparo");
      assert.deepEqual(res, { key: "queue:linkedin:doc", format: "document", document_url: DOC.url });
    });

    it("#8055: geração/upload do PDF falha — cai no carrossel de imagens com o motivo registrado (nunca perde o post)", async () => {
      const calls: any[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          calls.push(body);
          return queueOk(body);
        });

      const res = await enqueueWeeklyLinkedIn("https://worker.test", "tok", {
        text: "legenda",
        carouselImageUrls: CAROUSEL,
        scheduledAt: "2027-12-26T11:00:00-03:00",
        destaque: "weekly-clicked",
        prepareDocument: async () => {
          throw new Error("KV upload 500");
        },
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].document_url, undefined);
      assert.deepEqual(calls[0].image_urls, CAROUSEL);
      assert.equal(res.format, "carousel");
      assert.match(res.document_fallback_reason ?? "", /^pdf_failed:KV upload 500/);
    });

    it("#8055: Worker recusa o documento (4xx) — 2º POST com o carrossel", async () => {
      const calls: any[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          calls.push(body);
          if (body.document_url) return { statusCode: 400, data: JSON.stringify({ error: "document_title exceeds 400 chars" }) };
          return queueOk(body);
        })
        .times(2);

      const res = await enqueueWeeklyLinkedIn("https://worker.test", "tok", {
        text: "legenda",
        carouselImageUrls: CAROUSEL,
        scheduledAt: "2027-12-26T11:00:00-03:00",
        destaque: "weekly-clicked",
        prepareDocument: async () => DOC,
      });
      assert.equal(calls.length, 2);
      assert.ok(calls[0].document_url);
      assert.equal(calls[1].document_url, undefined);
      assert.equal(res.format, "carousel");
      assert.equal(res.document_fallback_reason, "document_rejected:400");
    });

    it("#8055: documento e carrossel recusados por falta de credencial — termina na capa única (cover_only)", async () => {
      const calls: any[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          calls.push(body);
          if (body.document_url || body.image_urls) {
            return { statusCode: 400, data: JSON.stringify({ error: "sem credencial", code: "linkedin_creds_missing" }) };
          }
          return queueOk(body);
        })
        .times(3);

      const res = await enqueueWeeklyLinkedIn("https://worker.test", "tok", {
        text: "legenda",
        carouselImageUrls: CAROUSEL,
        scheduledAt: "2027-12-26T11:00:00-03:00",
        destaque: "weekly-clicked",
        prepareDocument: async () => DOC,
      });
      assert.equal(calls.length, 3, "documento + carrossel + capa única");
      assert.equal(calls[2].image_url, CAROUSEL[0]);
      assert.equal(res.degraded, "cover_only");
      assert.equal(res.document_fallback_reason, "document_rejected:linkedin_creds_missing");
    });

    it("#8055: enqueue do documento AMBÍGUO (5xx depois dos retries) propaga — nunca enfileira o carrossel por cima", async () => {
      const calls: any[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          calls.push(JSON.parse(opts.body as string));
          return { statusCode: 503, data: "upstream" };
        })
        .times(2);

      await assert.rejects(
        enqueueWeeklyLinkedIn("https://worker.test", "tok", {
          text: "legenda",
          carouselImageUrls: CAROUSEL,
          scheduledAt: "2027-12-26T11:00:00-03:00",
          destaque: "weekly-clicked",
          prepareDocument: async () => DOC,
        }),
        (e: any) => e instanceof WorkerQueueError && e.status === 503,
      );
      assert.ok(calls.length >= 1);
      assert.ok(calls.every((c) => c.document_url), "nenhum POST de carrossel depois da falha ambígua");
    });

    it("#8055: prepareWeeklyLinkedInDocument — grava o PDF em _internal, chave na allowlist /img/ com md5, devolve URL https", async () => {
      const pdf = new TextEncoder().encode("%PDF-1.4 fake");
      const uploads: Array<{ filePath: string; kvKey: string }> = [];
      const doc = await prepareWeeklyLinkedInDocument({
        dataRoot,
        carouselKey: "271225-clicked",
        carouselImageUrls: CAROUSEL,
        title: "Título",
        buildPdf: async (urls) => {
          assert.deepEqual(urls, CAROUSEL, "PDF encaderna exatamente as URLs do carrossel, na ordem");
          return pdf;
        },
        upload: async (filePath, kvKey) => {
          uploads.push({ filePath, kvKey });
          return `https://eia.test/img/${kvKey}`;
        },
      });
      const pdfPath = resolve(dataRoot, "weekly", "271225-clicked", "_internal", "06-carousel.pdf");
      assert.deepEqual(new Uint8Array(readFileSync(pdfPath)), pdf);
      assert.equal(uploads.length, 1);
      const [uploaded] = uploads;
      assert.equal(uploaded.filePath, pdfPath);
      assert.match(uploaded.kvKey, /^img-[^:]+$/, "chave precisa casar com a allowlist do /img/ (#4112)");
      assert.match(uploaded.kvKey, /-[0-9a-f]{8}\.pdf$/, "content-addressed (md5 curto)");
      assert.deepEqual(doc, { url: `https://eia.test/img/${uploaded.kvKey}`, title: "Título" });
    });

    it("#8055: main() — LinkedIn semanal enfileira o DOCUMENTO (Instagram/Threads seguem com o carrossel) e o store registra format=document", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");

      const capturedByChannel: Record<string, any> = {};
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          capturedByChannel[body.channel] = body;
          return queueOk(body);
        })
        .times(3);

      let builtFrom: readonly string[] = [];
      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        {
          dataRoot,
          flatCardGenerator: fakeFlatCardGenerator,
          newsCardGenerator: fakeNewsCardGenerator,
          weeklyPdfBuilder: async (urls) => {
            builtFrom = urls;
            return new TextEncoder().encode("%PDF-1.4 fake");
          },
          weeklyPdfUploader: async (_p, kvKey) => `https://eia.test/img/${kvKey}`,
        },
      );

      const li = capturedByChannel.linkedin;
      assert.ok(li, "LinkedIn bateu /queue");
      assert.match(li.document_url, /^https:\/\/eia\.test\/img\/img-[^:]+\.pdf$/);
      assert.match(li.document_title, /^As notícias de IA mais lidas da semana/);
      assert.deepEqual(builtFrom, capturedByChannel.instagram.image_urls, "PDF = mesmos slides, mesma ordem do carrossel");
      assert.deepEqual(li.image_urls, capturedByChannel.instagram.image_urls, "carrossel segue junto como fallback");
      assert.equal(capturedByChannel.instagram.document_url, undefined, "Instagram intocado");
      assert.equal(capturedByChannel.threads.document_url, undefined, "Threads intocado");
      // #12372 item 3 — o enqueue do documento leva a chave idempotente do ciclo.
      assert.equal(li.idempotency_key, `linkedin-weekly:${saturdayStr}-clicked:main`);

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const liEntry = out.posts.find((p: any) => p.platform === "linkedin");
      assert.equal(liEntry.status, "scheduled");
      assert.equal(liEntry.format, "document");
      assert.equal(liEntry.document_url, li.document_url);
    });

    it("#12394: fallback do documento no enqueue (pdf_failed) → alarme `acao` com fingerprint pelo código do motivo; post segue agendado", async () => {
      const saturdayStr = aammddOf(new Date(2027, 11, 25));
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => queueOk(JSON.parse(opts.body as string)))
        .times(3);

      const findings: any[] = [];
      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        {
          dataRoot,
          flatCardGenerator: fakeFlatCardGenerator,
          newsCardGenerator: fakeNewsCardGenerator,
          weeklyPdfBuilder: async () => {
            throw new Error("gen-weekly-carousel-pdf: PDF com 22.0MB excede o teto de 20MB do Worker do LinkedIn.");
          },
          notify: async (finding) => {
            findings.push(finding);
            return { severity: finding.severity, emailPolicy: "urgent_only", emailSent: false };
          },
        },
      );

      assert.equal(findings.length, 1, "um alarme por fallback");
      assert.equal(findings[0].severity, "acao");
      assert.equal(findings[0].check, "linkedin-document-fallback");
      assert.equal(findings[0].fingerprint, "linkedin-document-fallback:pdf_failed", "fingerprint sem a mensagem livre");
      assert.match(findings[0].body, /teto de 20MB/);
      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const liEntry = out.posts.find((p: any) => p.platform === "linkedin");
      assert.equal(liEntry.status, "scheduled");
      assert.equal(liEntry.format, "carousel");
    });

    it("#12394: alarme que lança não derruba o post já agendado", async () => {
      const saturdayStr = aammddOf(new Date(2027, 11, 25));
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => queueOk(JSON.parse(opts.body as string)))
        .times(3);
      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        {
          dataRoot,
          flatCardGenerator: fakeFlatCardGenerator,
          newsCardGenerator: fakeNewsCardGenerator,
          weeklyPdfBuilder: async () => {
            throw new Error("boom");
          },
          notify: async () => {
            throw new Error("gh fora do ar");
          },
        },
      );
      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      assert.equal(out.posts.find((p: any) => p.platform === "linkedin").status, "scheduled");
    });

    it("#16351: documento aceito fecha o alarme aberto; fallback não fecha", async () => {
      const saturdayStr = aammddOf(new Date(2027, 11, 25));
      for (const fails of [false, true]) {
        rmSync(resolve(dataRoot, "weekly"), { recursive: true, force: true });
        const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
        addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
        mockAgent
          .get("https://worker.test")
          .intercept({ path: "/queue", method: "POST" })
          .reply((opts) => queueOk(JSON.parse(opts.body as string)))
          .times(3);
        const closed: string[] = [];
        await main(
          ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
          {
            dataRoot,
            flatCardGenerator: fakeFlatCardGenerator,
            newsCardGenerator: fakeNewsCardGenerator,
            weeklyPdfBuilder: async () => {
              if (fails) throw new Error("boom");
              return new Uint8Array([37, 80, 68, 70]);
            },
            weeklyPdfUploader: async (_path, key) => `https://worker.test/img/${key}`,
            notify: async (finding) => ({ severity: finding.severity, emailPolicy: "urgent_only", emailSent: false }),
            alarmGhRun: (args) => {
              if (args[1] === "close") closed.push(args[2]);
              const body = "<!-- alarm-finding: linkedin-document-fallback:linkedin-document-fallback:pdf_failed -->";
              return { status: 0, stdout: args[1] === "list" ? JSON.stringify([{ number: 8, body }]) : "", stderr: "" };
            },
          },
        );
        assert.deepEqual(closed, fails ? [] : ["8"], `fails=${fails}`);
      }
    });

    it("#12394: linkedInDocumentFallbackFingerprint usa o código, nunca a mensagem", () => {
      assert.equal(linkedInDocumentFallbackFingerprint("pdf_failed:KV upload 500 em 12:03"), "linkedin-document-fallback:pdf_failed");
      assert.equal(linkedInDocumentFallbackFingerprint("document_rejected:400"), "linkedin-document-fallback:document_rejected:400");
      assert.equal(
        linkedInDocumentFallbackFingerprint("document_rejected:linkedin_creds_missing"),
        "linkedin-document-fallback:document_rejected:linkedin_creds_missing",
      );
      assert.equal(linkedInDocumentFallbackFingerprint(""), "linkedin-document-fallback:unknown");
    });

    it("skip-existing: LinkedIn já 'scheduled' de uma tentativa anterior NÃO é re-tentado", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");

      const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(publishedDir, { recursive: true });
      writeFileSync(
        resolve(publishedDir, "06-weekly-published.json"),
        JSON.stringify({
          posts: [
            {
              platform: "linkedin",
              destaque: "weekly-clicked",
              url: null,
              status: "scheduled",
              scheduled_at: "2027-12-26T11:00:00-03:00",
              worker_queue_key: "queue:linkedin:pre-existing",
            },
          ],
        }),
      );

      const queueCalls: string[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          queueCalls.push(body.channel);
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: `queue:${body.channel}:new`, scheduled_at: body.scheduled_at, destaque: body.destaque }) };
        })
        // Instagram + Threads batem /queue (LinkedIn é pulado por skip-existing).
        .times(2);

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.ok(!queueCalls.includes("linkedin"), "LinkedIn não deveria ter batido /queue de novo — já 'scheduled'");
      assert.ok(queueCalls.includes("instagram"), "Instagram (sem entry pré-existente) deveria disparar normalmente");

      const out = JSON.parse(readFileSync(resolve(publishedDir, "06-weekly-published.json"), "utf8"));
      const liEntries = out.posts.filter((p: any) => p.platform === "linkedin" && p.destaque === "weekly-clicked");
      assert.equal(liEntries.length, 1, "a entry LinkedIn pré-existente não deveria ser duplicada nem re-tentada");
      assert.equal(liEntries[0].worker_queue_key, "queue:linkedin:pre-existing");
    });

    it("#13074: entradas send_unknown (ausente do feed) e published sem url NÃO são redespachadas no retry", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");

      const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(publishedDir, { recursive: true });
      const at = "2027-12-26T11:00:00-03:00";
      writeFileSync(
        resolve(publishedDir, "06-weekly-published.json"),
        JSON.stringify({
          posts: [
            // O que a reconciliação de feed (#13009) grava quando o post não casa.
            { platform: "instagram", destaque: "weekly-clicked", url: null, status: "send_unknown", previous_status: "published", failure_reason: "absent_from_feed: x", scheduled_at: at, worker_queue_key: "queue:ig:old" },
            // O que o verify-social-worker-dispatch grava (sem url — o Worker não devolve permalink).
            { platform: "threads", destaque: "weekly-clicked", url: null, status: "published", scheduled_at: at, worker_queue_key: "queue:th:old" },
            { platform: "linkedin", destaque: "weekly-clicked", url: null, status: "send_unknown", failure_reason: "absent_from_feed: x", scheduled_at: at, worker_queue_key: "queue:li:old" },
          ],
        }),
      );

      const queueCalls: string[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          queueCalls.push(JSON.parse(opts.body as string).channel);
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: "queue:dup", scheduled_at: at }) };
        })
        .times(3);

      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );

      assert.deepEqual(queueCalls, [], "nenhum canal deveria ter batido /queue — o post pode estar no ar");
      const out = JSON.parse(readFileSync(resolve(publishedDir, "06-weekly-published.json"), "utf8"));
      const byPlatform = (pl: string) => out.posts.filter((p: any) => p.platform === pl && p.destaque === "weekly-clicked");
      assert.equal(byPlatform("instagram")[0].status, "send_unknown");
      assert.equal(byPlatform("threads")[0].status, "published");
      assert.equal(byPlatform("linkedin")[0].status, "send_unknown");
      assert.equal(byPlatform("instagram")[0].worker_queue_key, "queue:ig:old");
    });

    // #13076: o editor conferiu que o carrossel do Instagram não saiu. Antes a
    // única saída era --no-skip-existing, que redespachava Threads e LinkedIn
    // também (duplicando o Threads já publicado).
    async function runRetry13076(retry: string): Promise<{ queueCalls: string[]; posts: any[] }> {
      const saturdayStr = aammddOf(new Date(2027, 11, 25));
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(publishedDir, { recursive: true });
      const at = "2027-12-26T11:00:00-03:00";
      writeFileSync(
        resolve(publishedDir, "06-weekly-published.json"),
        JSON.stringify({
          posts: [
            { platform: "instagram", destaque: "weekly-clicked", url: null, status: "send_unknown", failure_reason: "absent_from_feed: x", scheduled_at: at, worker_queue_key: "queue:ig:old" },
            { platform: "threads", destaque: "weekly-clicked", url: null, status: "published", scheduled_at: at, worker_queue_key: "queue:th:old" },
            { platform: "linkedin", destaque: "weekly-clicked", url: null, status: "send_unknown", failure_reason: "absent_from_feed: x", scheduled_at: at, worker_queue_key: "queue:li:old" },
          ],
        }),
      );
      const queueCalls: string[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          queueCalls.push(body.channel);
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: `queue:${body.channel}:new`, scheduled_at: body.scheduled_at, destaque: body.destaque }) };
        })
        .times(3);
      await main(
        ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--retry", retry, "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
        { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
      );
      const posts = JSON.parse(readFileSync(resolve(publishedDir, "06-weekly-published.json"), "utf8")).posts.filter((p: any) => p.destaque === "weekly-clicked");
      return { queueCalls, posts };
    }

    it("#13076: --retry instagram refaz só o Instagram send_unknown; Threads publicado e LinkedIn send_unknown ficam intactos", async () => {
      const { queueCalls, posts } = await runRetry13076("instagram");
      assert.deepEqual(queueCalls, ["instagram"]);
      const by = (pl: string) => posts.filter((p: any) => p.platform === pl);
      assert.equal(by("instagram").length, 1);
      assert.equal(by("instagram")[0].status, "scheduled");
      assert.equal(by("instagram")[0].worker_queue_key, "queue:instagram:new");
      assert.equal(by("threads")[0].status, "published");
      assert.equal(by("threads")[0].worker_queue_key, "queue:th:old");
      assert.equal(by("linkedin")[0].status, "send_unknown");
      assert.equal(by("linkedin")[0].worker_queue_key, "queue:li:old");
    });

    it("#13076: --retry threads é recusado (já publicado) e nada é despachado", async () => {
      const { queueCalls, posts } = await runRetry13076("threads");
      assert.deepEqual(queueCalls, []);
      assert.equal(posts.find((p: any) => p.platform === "threads").worker_queue_key, "queue:th:old");
      assert.equal(posts.find((p: any) => p.platform === "instagram").status, "send_unknown");
    });

    // #13088: a chave do LinkedIn é fixa por carrossel. Antes o retry reenviava
    // a mesma chave, o Worker devolvia 409 already_fired, o 409 contava como
    // sucesso e o store passava de send_unknown a scheduled sem post novo.
    for (const retry of ["linkedin", "instagram,linkedin"]) {
      it(`#13088: --retry ${retry} é recusado antes de enviar; com o Worker respondendo 409 already_fired o LinkedIn segue send_unknown`, async () => {
        const saturdayStr = aammddOf(new Date(2027, 11, 25));
        const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
        addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
        const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
        mkdirSync(publishedDir, { recursive: true });
        const at = "2027-12-26T11:00:00-03:00";
        writeFileSync(
          resolve(publishedDir, "06-weekly-published.json"),
          JSON.stringify({
            posts: [
              { platform: "instagram", destaque: "weekly-clicked", url: null, status: "send_unknown", failure_reason: "absent_from_feed: x", scheduled_at: at, worker_queue_key: "queue:ig:old" },
              { platform: "linkedin", destaque: "weekly-clicked", url: null, status: "send_unknown", failure_reason: "absent_from_feed: x", scheduled_at: at, worker_queue_key: "linkedin-weekly:x:main" },
            ],
          }),
        );
        const queueCalls: string[] = [];
        mockAgent
          .get("https://worker.test")
          .intercept({ path: "/queue", method: "POST" })
          .reply((opts) => {
            queueCalls.push(JSON.parse(opts.body as string).channel);
            return { statusCode: 409, data: JSON.stringify({ error: "already_fired", key: "linkedin-weekly:x:main" }) };
          })
          .persist();
        const errors: string[] = [];
        const originalError = console.error;
        console.error = (...a: unknown[]) => {
          errors.push(a.map(String).join(" "));
        };
        try {
          await expectMockedExit(
            () =>
              main(
                ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--retry", retry, "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
                { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
              ),
            1,
          );
        } finally {
          console.error = originalError;
        }
        assert.deepEqual(queueCalls, [], "nada pode bater na fila do Worker");
        assert.match(errors.join("\n"), /--retry linkedin não é aceito \(#13088\)/);
        const posts = JSON.parse(readFileSync(resolve(publishedDir, "06-weekly-published.json"), "utf8")).posts;
        const li = posts.find((p: any) => p.platform === "linkedin");
        assert.equal(li.status, "send_unknown");
        assert.equal(li.worker_queue_key, "linkedin-weekly:x:main");
        assert.equal(posts.find((p: any) => p.platform === "instagram").status, "send_unknown");
      });
    }

    it("#13088: o aviso de send_unknown do LinkedIn não manda rodar --retry linkedin", () => {
      assert.doesNotMatch(weeklySendUnknownHint("linkedin", "linkedin/weekly-clicked"), /rodar com --schedule --retry/);
      assert.match(weeklySendUnknownHint("linkedin", "linkedin/weekly-clicked"), /postar à mão/);
      assert.match(weeklySendUnknownHint("instagram", "instagram/weekly-clicked"), /--schedule --retry instagram/);
    });

    // #13089: sem página do Facebook habilitada, --retry facebook saía 0 sem enviar nada.
    it("#13089: --retry facebook sem página habilitada sai 1 e não despacha nada", async () => {
      const saturdayStr = aammddOf(new Date(2027, 11, 25));
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      const publishedDir = resolve(dataRoot, "weekly", saturdayStr);
      mkdirSync(publishedDir, { recursive: true });
      writeFileSync(resolve(publishedDir, "06-weekly-published.json"), JSON.stringify({ posts: [] }));
      const queueCalls: string[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          queueCalls.push(JSON.parse(opts.body as string).channel);
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: "queue:x", scheduled_at: "2027-12-26T11:00:00-03:00" }) };
        })
        .persist();
      const errors: string[] = [];
      const originalError = console.error;
      console.error = (...a: unknown[]) => {
        errors.push(a.map(String).join(" "));
      };
      try {
        await expectMockedExit(
          () =>
            main(
              ["--saturday", saturdayStr, "--editions-root", editionsRoot, "--schedule", "--retry", "instagram,facebook", "--allow-why-fallback", "--force-incomplete-week", "--force-incomplete-click-data"],
              {
                dataRoot,
                flatCardGenerator: fakeFlatCardGenerator,
                newsCardGenerator: fakeNewsCardGenerator,
                // Única página desligada: nenhuma página do Facebook entra no envio.
                facebookPagesConfig: {
                  publishing: { social: { facebook: { pages: [{ slug: "diaria", enabled: false, page_id_env: "FACEBOOK_PAGE_ID", token_env: "FACEBOOK_PAGE_ACCESS_TOKEN" }] } } },
                },
              },
            ),
          1,
        );
      } finally {
        console.error = originalError;
      }
      assert.deepEqual(queueCalls, []);
      assert.match(errors.join("\n"), /--retry pediu facebook, que esta execução não despacha/);
      assert.deepEqual(JSON.parse(readFileSync(resolve(publishedDir, "06-weekly-published.json"), "utf8")).posts, []);
    });
  });

  describe("#11062: resumo por item escrito pelo weekly-summary-writer", () => {
    const saturday = new Date(2027, 11, 25);
    const saturdayStr = aammddOf(saturday);
    const TITLE = "Óculos gravaram sem comando";
    const URL = "https://exemplo.com/oculos";
    const TITLE2 = "Banco põe assistente na conta";
    const URL2 = "https://exemplo.com/banco";
    const GOOD = "Revisores contratados viram usuários em situações íntimas.";

    function writeSummaries(items: { url: string; summary: string }[], extra: Record<string, unknown> = {}): void {
      const dir = resolve(dataRoot, "weekly", `${saturdayStr}-highlights`, "_internal");
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, "06-summaries.json"), JSON.stringify({ ...extra, items }), "utf8");
    }
    function setup(two = false): void {
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: TITLE, url: URL }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      if (two) {
        const dir2 = setupEdition(editionsRoot, "271221", [{ n: 1, title: TITLE2, url: URL2 }]);
        addImageFixture(dir2, 1, "https://cdn.example.com/271221-d1.jpg");
      }
    }
    const baseArgs = () => ["--saturday", saturdayStr, "--mode", "highlights", "--editions-root", editionsRoot, "--force-incomplete-week"];
    const opts = () => ({ dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator });
    async function capture(fn: () => Promise<void>): Promise<{ out: string; err: string }> {
      let out = "";
      let err = "";
      const ol = console.log;
      const oe = console.error;
      console.log = (...a: unknown[]) => {
        out += a.map(String).join(" ") + "\n";
      };
      console.error = (...a: unknown[]) => {
        err += a.map(String).join(" ") + "\n";
      };
      try {
        await fn();
      } finally {
        console.log = ol;
        console.error = oe;
      }
      return { out, err };
    }
    function captureQueue(): Record<string, any> {
      const bodies: Record<string, any> = {};
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((o) => {
          const b = JSON.parse(o.body as string);
          bodies[b.channel] = b;
          return { statusCode: 200, data: { queued: true, key: `queue:${b.channel}:1`, scheduled_at: b.scheduled_at, destaque: b.destaque } };
        })
        .persist();
      return bodies;
    }

    it("--summary-manifest: stdout é JSON puro (log narrativo vai pro stderr) com título, corpo e why", async () => {
      setup();
      const { out } = await capture(() => main([...baseArgs(), "--summary-manifest"], opts()));
      const json = JSON.parse(out);
      assert.equal(json.mode, "highlights");
      assert.equal(json.carouselKey, "271225-highlights");
      // Separador do SO (#11243): `[\\/]` só no win32; no Linux segue `/` estrito (#11489).
      const sepRe = process.platform === "win32" ? String.raw`[\\/]` : "/";
      assert.match(
        json.summariesPath,
        new RegExp(`weekly${sepRe}271225-highlights${sepRe}_internal${sepRe}06-summaries\\.json$`),
      );
      assert.equal(json.items.length, 1);
      assert.deepEqual([json.items[0].title, json.items[0].url], [TITLE, URL]);
      assert.match(json.items[0].body, /Corpo do D1/);
      assert.match(json.items[0].why, /Explicação D1/);
    });

    it("--summary-manifest sem candidato na semana: JSON com items vazio", async () => {
      const { out } = await capture(() => main([...baseArgs(), "--summary-manifest"], opts()));
      assert.deepEqual(JSON.parse(out).items, []);
    });

    it("--summary-manifest com --mode both sai com código 1", async () => {
      await expectMockedExit(() => main(["--saturday", saturdayStr, "--mode", "both", "--editions-root", editionsRoot, "--summary-manifest"], opts()), 1);
    });

    it("--summary-manifest com --schedule é recusado (código 1)", async () => {
      setup();
      await expectMockedExit(() => main([...baseArgs(), "--summary-manifest", "--schedule"], opts()), 1);
    });

    it("--schedule SEM resumo aborta pelo motivo certo, sem chamar a fila (regressão: legenda saía com o 'Por que isso importa' cru)", async () => {
      setup();
      let err = "";
      const oe = console.error;
      console.error = (...a: unknown[]) => {
        err += a.map(String).join(" ") + "\n";
      };
      try {
        await expectMockedExit(() => main([...baseArgs(), "--schedule"], opts()), 1);
      } finally {
        console.error = oe;
      }
      assert.match(err, /sem resumo: "Óculos gravaram sem comando"/);
      assert.match(err, /agendamento abortado/);
      assert.equal(existsSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json")), false);
    });

    it("--schedule com resumo que repete o título aborta pelo motivo certo", async () => {
      setup();
      writeSummaries([{ url: URL, summary: "Os óculos gravaram tudo sem nenhum comando do usuário." }]);
      let err = "";
      const oe = console.error;
      console.error = (...a: unknown[]) => {
        err += a.map(String).join(" ") + "\n";
      };
      try {
        await expectMockedExit(() => main([...baseArgs(), "--schedule"], opts()), 1);
      } finally {
        console.error = oe;
      }
      assert.match(err, /resumo inválido em "Óculos gravaram sem comando": repete o título/);
    });

    it("06-summaries.json corrompido: falha o modo com a causa", async () => {
      setup();
      const dir = resolve(dataRoot, "weekly", `${saturdayStr}-highlights`, "_internal");
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, "06-summaries.json"), "{ quebrado", "utf8");
      let err = "";
      const oe = console.error;
      console.error = (...a: unknown[]) => {
        err += a.map(String).join(" ") + "\n";
      };
      try {
        await expectMockedExit(() => main([...baseArgs(), "--schedule", "--allow-why-fallback"], opts()), 1);
      } finally {
        console.error = oe;
      }
      assert.match(err, /06-summaries\.json corrompido/);
    });

    it("preview sem resumo NÃO aborta e marca o item no bloco de resumos", async () => {
      setup();
      const { out } = await capture(() => main(baseArgs(), opts()));
      assert.match(out, /── resumos \(highlights\) ──\n1\. Óculos gravaram sem comando — SEM RESUMO VÁLIDO/);
    });

    it("#11065: preview avisa quando os resumos não passaram por Humanizador/Clarice, e cala quando passaram", async () => {
      setup();
      writeSummaries([{ url: URL, summary: GOOD }]);
      const before = await capture(() => main(baseArgs(), opts()));
      assert.match(before.out, /aviso: resumos NÃO passaram pelo Humanizador/);
      assert.match(before.out, /aviso: resumos NÃO passaram pela Clarice/);
      writeSummaries([{ url: URL, summary: GOOD }], { passes: { humanizador: "ok", clarice: "falhou", clarice_error: "MCP e REST fora" } });
      const failed = await capture(() => main(baseArgs(), opts()));
      assert.match(failed.out, /aviso: Clarice falhou \(MCP e REST fora\)/);
      assert.doesNotMatch(failed.out, /NÃO passaram pelo Humanizador/);
      writeSummaries([{ url: URL, summary: GOOD }], { passes: { humanizador: "ok", clarice: "ok", clarice_via: "mcp", clarice_skipped: 0 } });
      const done = await capture(() => main(baseArgs(), opts()));
      assert.doesNotMatch(done.out, /aviso: (resumos NÃO|Clarice falhou)/);
    });

    it("--schedule com resumo válido: Instagram e LinkedIn usam o resumo no lugar do why", async () => {
      setup();
      writeSummaries([{ url: URL, summary: GOOD }]);
      const bodies = captureQueue();
      await main([...baseArgs(), "--schedule"], opts());
      for (const ch of ["instagram", "linkedin"]) {
        assert.ok(bodies[ch], `${ch} deveria ter sido enfileirado`);
        assert.match(bodies[ch].text, /1\. Óculos gravaram sem comando\nRevisores contratados viram usuários em situações íntimas\./, ch);
        assert.doesNotMatch(bodies[ch].text, /Explicação D1/, ch);
      }
    });

    it("--allow-why-fallback com seleção mista: item com resumo usa o resumo, o outro cai no why", async () => {
      setup(true);
      writeSummaries([{ url: URL, summary: GOOD }]);
      const bodies = captureQueue();
      await main([...baseArgs(), "--schedule", "--allow-why-fallback"], opts());
      const text = bodies.instagram.text as string;
      assert.match(text, /Óculos gravaram sem comando\nRevisores contratados/);
      assert.match(text, /Banco põe assistente na conta\nExplicação D1\./);
    });
  });

  describe("#5349: --mode both — roda os 2 modos numa única invocação", () => {
    it("--day-offset é incompatível com --mode both — aborta antes de rodar qualquer modo", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      let captured = "";
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          () =>
            main(
              ["--saturday", saturdayStr, "--mode", "both", "--day-offset", "2", "--editions-root", editionsRoot],
              { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
            ),
          1,
        );
      } finally {
        console.error = originalError;
      }
      assert.match(captured, /--day-offset não é compatível com --mode both/);
      assert.equal(existsSync(resolve(dataRoot, "weekly")), false, "nenhum modo deveria ter chegado a rodar");
    });

    it("--manifest-only é incompatível com --mode both — aborta antes de rodar qualquer modo", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      let captured = "";
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          () =>
            main(
              ["--saturday", saturdayStr, "--mode", "both", "--manifest-only", "--editions-root", editionsRoot],
              { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
            ),
          1,
        );
      } finally {
        console.error = originalError;
      }
      assert.match(captured, /--manifest-only não é compatível com --mode both/);
    });

    it("agenda os 2 carrosséis (highlights no sábado, clicked no domingo) numa única invocação", async () => {
      const saturday = new Date(2027, 11, 25); // sábado
      const saturdayStr = aammddOf(saturday);

      const dirA = setupEdition(editionsRoot, "271220", [{ n: 1, title: "D1 da segunda", url: "https://exemplo.com/seg" }]);
      addImageFixture(dirA, 1, "https://cdn.example.com/271220-d1.jpg");
      writeCachePost(dataRoot, "post_1220", {
        id: "post_1220",
        title: "Edição 271220",
        status: "confirmed",
        publish_date: epochFor("271220"),
        stats: { email: { clicks: 3, unique_opens: 100 }, clicks: [{ url: "https://exemplo.com/seg", base_url: "https://exemplo.com/seg", email: { unique_verified_clicks: 3 } }] },
      });

      const scheduledAts: string[] = [];
      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply((opts) => {
          const body = JSON.parse(opts.body as string);
          // #5348 (unidade Threads) + #8052 (LinkedIn wired): Threads e
          // LinkedIn passaram a compartilhar o MESMO Worker queue do
          // Instagram — cada modo agora bate /queue 3x (instagram + threads
          // + linkedin), não mais 1x nem 2x.
          scheduledAts.push(`${body.channel}:${body.destaque}@${body.scheduled_at}`);
          return { statusCode: 200, data: JSON.stringify({ queued: true, key: `queue:${body.channel}:${body.destaque}`, scheduled_at: body.scheduled_at, destaque: body.destaque }) };
        })
        .times(6);

      let captured = "";
      const originalLog = console.log;
      console.log = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      try {
        await main(
          ["--saturday", saturdayStr, "--mode", "both", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
          { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
        );
      } finally {
        console.log = originalLog;
      }
      assert.match(captured, /--mode both — rodando "highlights" e "clicked" em sequência/);
      assert.equal(
        scheduledAts.length,
        6,
        "os 2 modos deveriam ter chamado o Worker queue 3x cada (instagram + threads + linkedin, #5348/#8052)",
      );
      assert.ok(scheduledAts.some((s) => s.startsWith("instagram:weekly-highlights@2027-12-25")));
      assert.ok(scheduledAts.some((s) => s.startsWith("instagram:weekly-clicked@2027-12-26")));
      assert.ok(scheduledAts.some((s) => s.startsWith("threads:weekly-highlights@2027-12-25")));
      assert.ok(scheduledAts.some((s) => s.startsWith("threads:weekly-clicked@2027-12-26")));
      assert.ok(scheduledAts.some((s) => s.startsWith("linkedin:weekly-highlights@2027-12-25")));
      assert.ok(scheduledAts.some((s) => s.startsWith("linkedin:weekly-clicked@2027-12-26")));

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const highlights = out.posts.find((p: any) => p.destaque === "weekly-highlights");
      const clicked = out.posts.find((p: any) => p.destaque === "weekly-clicked");
      assert.equal(highlights.status, "scheduled");
      assert.equal(clicked.status, "scheduled");
      // highlights agenda no PRÓPRIO sábado (offset 0), clicked no domingo seguinte (offset 1, #5330).
      assert.match(highlights.scheduled_at as string, /^2027-12-25T19:00:00/);
      assert.match(clicked.scheduled_at as string, /^2027-12-26T19:00:00/);
    });

    it("falha em um modo não impede o outro — clicked sem dado de clique falha, highlights agenda normalmente, processo sai com código 1", async () => {
      const saturday = new Date(2027, 11, 25);
      const saturdayStr = aammddOf(saturday);
      const dir = setupEdition(editionsRoot, "271220", [{ n: 1, title: "Único destaque", url: "https://exemplo.com/unico" }]);
      addImageFixture(dir, 1, "https://cdn.example.com/271220-d1.jpg");
      // Sem writeCachePost — cache Beehiiv vazio: "clicked" bate no gate de dado
      // de clique incompleto (sem --force-incomplete-click-data) e falha;
      // "highlights" nem olha pra esse dado e agenda normalmente (com
      // --force-incomplete-week, já que só 1 de 5 itens é elegível).

      mockAgent
        .get("https://worker.test")
        .intercept({ path: "/queue", method: "POST" })
        .reply(200, { queued: true, key: "queue:instagram:highlights:1", scheduled_at: "2027-12-25T11:00:00-03:00", destaque: "weekly-highlights" });

      let captured = "";
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        captured += args.map(String).join(" ") + "\n";
      };
      try {
        await expectMockedExit(
          () =>
            main(
              ["--saturday", saturdayStr, "--mode", "both", "--editions-root", editionsRoot, "--schedule", "--allow-why-fallback", "--force-incomplete-week"],
              { dataRoot, flatCardGenerator: fakeFlatCardGenerator, newsCardGenerator: fakeNewsCardGenerator },
            ),
          1,
        );
      } finally {
        console.error = originalError;
      }
      assert.match(captured, /dado de clique INCOMPLETO/);

      const out = JSON.parse(readFileSync(resolve(dataRoot, "weekly", saturdayStr, "06-weekly-published.json"), "utf8"));
      const highlights = out.posts.find((p: any) => p.destaque === "weekly-highlights");
      const clicked = out.posts.find((p: any) => p.destaque === "weekly-clicked");
      assert.equal(highlights.status, "scheduled", "highlights deveria ter sido agendado mesmo com 'clicked' falhando");
      assert.equal(clicked, undefined, "clicked nunca chegou a gravar nada — falhou antes do mkdirSync/tagAndAppend");
    });
  });
});
