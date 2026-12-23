/**
 * test/facebook-reschedule-16450.test.ts (#16450)
 *
 * `--reschedule` republica no formato do original e, quando o `DELETE` não
 * confirma, só republica se o post comprovadamente não existe. Toda rede é
 * `fetch` mockado.
 *
 * Formatos de resposta:
 * - `DELETE /{post-id}` → `{ success }`:
 *   https://developers.facebook.com/docs/graph-api/reference/page-post/
 * - erro `code 100` + `error_subcode 33` ("does not exist, cannot be loaded due
 *   to missing permissions, or does not support this operation"):
 *   https://developers.facebook.com/documentation/business-messaging/messenger-platform/error-codes
 * - `{page}_{post}` inexistente → `code 10` sem subcódigo, e
 *   `/published_posts` → `{ data }`: GET real em 23/12/2026, Graph v25.0.
 * - `code 200` = erro de permissão, e os campos `id`/`scheduled_publish_time`
 *   dos itens de `/scheduled_posts` (mesma referência de page-post).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRepublishMissing, rescheduleFacebookPosts } from "../scripts/publish-facebook.ts";
import { lookupFacebookPostPresence } from "../scripts/lib/facebook-publish-retry.ts";

const real = { fetch: globalThis.fetch, log: console.log, error: console.error, warn: console.warn };
const dirs: string[] = [];
afterEach(() => {
  globalThis.fetch = real.fetch;
  console.log = real.log;
  console.error = real.error;
  console.warn = real.warn;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const gone = () => json({ error: { message: "Unsupported get request.", type: "GraphMethodException", code: 100, error_subcode: 33 } }, 400);
const lost = () => {
  throw new TypeError("fetch failed");
};
const STORED_AT = "2030-01-01T00:00:00.000Z";
const SLOTS = ["p1", "p2", "p3", "cta"];
const allSlides = Object.fromEntries(
  ["d1_4x5", ...SLOTS.map((s) => `d1_carousel_${s}`)].map((k) => [k, { url: `https://img.example.com/${k}.jpg` }]),
);

interface Opts {
  entry?: Record<string, unknown>;
  images?: Record<string, { url: string }>;
  del?: () => Response;
  getPost?: () => Response;
  scheduled?: () => Response;
  published?: () => Response;
  /** #16512: leitura de `is_published` antes do DELETE. */
  preRead?: () => Response;
  republishMissing?: string[];
  /** Executado na leitura, no DELETE: avança o relógio falso. */
  onRead?: () => void;
  onDelete?: () => void;
}

function setup(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fb-16450-"));
  dirs.push(dir);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  const publishedPath = join(dir, "_internal", "06-social-published.json");
  writeFileSync(
    publishedPath,
    JSON.stringify({
      posts: [{ platform: "facebook", destaque: "d1", url: "u", status: "scheduled", scheduled_at: STORED_AT, fb_post_id: "1_2", ...o.entry }],
    }),
  );
  writeFileSync(join(dir, "04-d1-4x5.jpg"), "x");
  if (o.images) writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images: o.images }));

  const calls: string[] = [];
  const output: string[] = [];
  console.log = console.error = console.warn = (m: unknown) => void output.push(String(m));
  let photo = 0;
  globalThis.fetch = (async (u: string, init?: RequestInit) => {
    const url = new URL(String(u));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v25.0/", "");
    const form = init?.body as FormData | undefined;
    if (method === "DELETE") {
      calls.push("DELETE");
      o.onDelete?.();
      return (o.del ?? (() => json({ success: true })))();
    }
    if (method === "POST" && path === "1/photos") {
      calls.push(form!.has("url") ? "photo:url" : "photo:source");
      return json({ id: `ph${++photo}`, ...(form!.has("url") ? {} : { post_id: "1_9" }) });
    }
    if (method === "POST" && path === "1/feed") {
      calls.push(`feed:${[...form!.keys()].filter((k) => k.startsWith("attached_media")).length}`);
      return json({ id: "1_9" });
    }
    if (path === "1_2" && url.searchParams.get("fields") === "is_published,scheduled_publish_time") {
      calls.push("READ");
      o.onRead?.();
      return (o.preRead ?? (() => json({ id: "1_2", is_published: false, scheduled_publish_time: Date.parse(STORED_AT) / 1000 })))();
    }
    calls.push(`GET ${path}`);
    if (path === "1_2") return (o.getPost ?? gone)();
    if (path === "1/scheduled_posts") return (o.scheduled ?? (() => json({ data: [] })))();
    if (path === "1/published_posts") return (o.published ?? (() => json({ data: [] })))();
    throw new Error(`rota inesperada: ${method} ${path}`);
  }) as typeof fetch;

  const run = () =>
    rescheduleFacebookPosts({
      editionDir: dir,
      editionDate: "300110",
      publishedPath,
      socialMd: "# Facebook\n\n## d1\nTexto do d1.\n",
      config: { publishing: { social: { timezone: "America/Sao_Paulo", fallback_schedule: { d1_time: "10:00", day_offset: 0 } } } },
      page: { slug: "diaria", pageId: "1", token: "t", missing: [] } as never,
      apiVersion: "v25.0",
      republishMissing: o.republishMissing && new Set(o.republishMissing),
      sleep: async () => {},
    });
  const stored = () => JSON.parse(readFileSync(publishedPath, "utf8")).posts[0];
  return { run, calls, stored, output: () => output.join("\n") };
}

describe("#16450 — reagendar mantém o formato do original", () => {
  for (const [label, entry] of [
    ["registrado como carrossel", { media_format: "carousel" }],
    ["anterior ao campo, com os slides completos", {}],
  ] as const) {
    it(`${label}: republica o carrossel com todos os slides`, async () => {
      const t = setup({ entry, images: allSlides });
      const r = await t.run();
      assert.equal(r.rescheduled, 1);
      assert.deepEqual(t.calls, ["READ", "DELETE", ...Array(5).fill("photo:url"), "feed:5"]);
      assert.equal(t.stored().media_format, "carousel");
      assert.equal(t.stored().fb_post_id, "1_9");
    });
  }

  for (const [label, entry] of [
    ["registrado como carrossel", { media_format: "carousel" }],
    ["anterior ao campo, com slides pela metade", {}],
  ] as const) {
    it(`falta um slide (${label}): não apaga o original`, async () => {
      const { d1_carousel_p2: _drop, ...partial } = allSlides;
      const t = setup({ entry, images: partial });
      const r = await t.run();
      assert.equal(r.failed, 1);
      assert.deepEqual(t.calls, []);
      assert.equal(r.posts[0].status, "scheduled");
      assert.match(t.output(), /carrossel_incompleto: faltam slides de d1 .*original mantido/);
    });
  }

  it("registrado como foto: continua foto mesmo com slides disponíveis", async () => {
    const t = setup({ entry: { media_format: "photo" }, images: allSlides });
    await t.run();
    assert.deepEqual(t.calls, ["READ", "DELETE", "photo:source"]);
    assert.equal(t.stored().media_format, "photo");
  });
});

describe("#16450 — DELETE sem resposta", () => {
  it("post comprovadamente apagado: republica e o registro aponta para o post novo", async () => {
    const t = setup({ del: lost });
    const r = await t.run();
    assert.equal(r.rescheduled, 1);
    assert.deepEqual(t.calls, ["READ", "DELETE", "GET 1_2", "GET 1/scheduled_posts", "GET 1/published_posts", "photo:source"]);
    assert.equal(t.stored().fb_post_id, "1_9");
    assert.match(t.output(), /o post 1_2 não existe mais na página — republicando/);
  });

  for (const [label, opts, detail] of [
    ["erro 100 sem o subcódigo 33", { getPost: () => json({ error: { code: 100, message: "Invalid parameter" } }, 400) }, /GET do post HTTP 400/],
    ["erro de permissão (200)", { getPost: () => json({ error: { code: 200, message: "Permissions error" } }, 403) }, /GET do post HTTP 403/],
    ["consulta sem resposta", { getPost: lost }, /consulta inconclusiva \(fetch failed\)/],
    ["listagem dos agendados recusada", { scheduled: () => json({ error: { code: 200 } }, 403) }, /scheduled_posts HTTP 403/],
    [
      "listagem com mais de uma página",
      { scheduled: () => json({ data: [], paging: { next: "https://graph.facebook.com/next" } }) },
      /mais de uma página/,
    ],
    ["item agendado sem horário", { scheduled: () => json({ data: [{ id: "1_8" }] }) }, /sem horário legível no item 1_8/],
    [
      "outro post no mesmo horário",
      { scheduled: () => json({ data: [{ id: "1_7", scheduled_publish_time: Date.parse(STORED_AT) / 1000 }] }) },
      /mesmo horário \(1_7\)/,
    ],
  ] as const) {
    it(`${label}: para e avisa, sem republicar`, async () => {
      const t = setup({ del: lost, ...opts });
      const r = await t.run();
      assert.equal(r.failed, 1);
      assert.ok(!t.calls.some((c) => c.startsWith("photo") || c.startsWith("feed")));
      assert.match(t.stored().reason, /^delete_unconfirmed: fetch failed/);
      assert.match(t.stored().reason, detail);
      assert.equal(t.stored().status, "scheduled");
      assert.match(t.output(), /não deu para saber se o post 1_2 foi apagado/);
    });
  }

  it("o post continua lá: falha do DELETE, sem republicar", async () => {
    const t = setup({ del: lost, getPost: () => json({ id: "1_2" }) });
    const r = await t.run();
    assert.equal(r.posts[0].reason, "delete_failed: fetch failed");
    assert.deepEqual(t.calls, ["READ", "DELETE", "GET 1_2"]);
  });
});

// `DELETE /{post-id}` → `{ success: bool }`:
// https://developers.facebook.com/docs/graph-api/reference/page-post/
describe("#16470 — 2xx sem success: true não vale direto", () => {
  for (const [label, del] of [
    ["success: false", () => json({ success: false })],
    ["corpo vazio", () => new Response("")],
  ] as const) {
    it(`${label}, post ainda lá: não republica`, async () => {
      const t = setup({ del, getPost: () => json({ id: "1_2" }) });
      const r = await t.run();
      assert.equal(r.failed, 1);
      assert.deepEqual(t.calls, ["READ", "DELETE", "GET 1_2"]);
      assert.equal(t.stored().fb_post_id, "1_2");
    });

    it(`${label}, ausência confirmada: republica`, async () => {
      const t = setup({ del });
      const r = await t.run();
      assert.equal(r.rescheduled, 1);
      assert.equal(t.stored().fb_post_id, "1_9");
    });
  }
});

// `is_published` (bool) e `scheduled_publish_time` (timestamp Unix) de page-post:
// https://developers.facebook.com/docs/graph-api/reference/page-post/
describe("#16512 — post que já saiu ou sumiu não é republicado", () => {
  const PAST = "2020-01-01T00:00:00.000Z";
  const wrote = (calls: string[]) => calls.some((c) => c === "DELETE" || c.startsWith("photo") || c.startsWith("feed"));
  const info = (o: Record<string, unknown>) => () => json({ id: "1_2", ...o });

  for (const [label, preRead, detail] of [
    ["publicado, horário no passado", info({ is_published: true, scheduled_publish_time: Date.parse(PAST) / 1000 }), /já publicado/],
    ["prestes a sair", info({ is_published: false, scheduled_publish_time: Math.floor(Date.now() / 1000) + 60 }), /menos de 120s/],
    ["sem is_published", info({ scheduled_publish_time: Date.parse(STORED_AT) / 1000 }), /sem is_published/],
    ["sem scheduled_publish_time", info({ is_published: false }), /sem scheduled_publish_time/],
    ["leitura sem resposta", lost, /leitura do post falhou/],
    ["leitura com 500", () => json({ error: { code: 1 } }, 500), /leitura do post HTTP 500/],
  ] as const) {
    it(`${label}: nenhum DELETE e nenhum POST`, async () => {
      const t = setup({ entry: { scheduled_at: PAST }, preRead });
      const r = await t.run();
      assert.equal(r.failed, 1);
      assert.ok(!wrote(t.calls), t.calls.join(","));
      assert.match(String(r.posts[0].reason), /^reschedule_refused: /);
      assert.match(String(r.posts[0].reason), detail);
      assert.equal(t.stored().fb_post_id, "1_2");
    });
  }

  for (const [label, opts] of [
    ["a leitura diz que não existe", { preRead: gone }],
    ["o DELETE responde que não existe", { del: gone }],
  ] as const) {
    it(`${label}: sem a opção, nenhum POST e o registro fica marcado`, async () => {
      const t = setup(opts);
      const r = await t.run();
      assert.equal(r.failed, 1);
      assert.ok(!t.calls.some((c) => c.startsWith("photo") || c.startsWith("feed")));
      assert.equal(t.stored().status, "scheduled");
      assert.equal(t.stored().fb_post_id, "1_2");
      assert.match(String(t.stored().reason), /^post_ausente_conferir: /);
      assert.match(t.output(), /--republish-missing d1/);
    });

    it(`${label}: com --republish-missing e ausência provada, um POST`, async () => {
      const t = setup({ ...opts, republishMissing: ["d1"] });
      const r = await t.run();
      assert.equal(r.rescheduled, 1);
      assert.equal(t.calls.filter((c) => c.startsWith("photo")).length, 1);
    });
  }

  it("com --republish-missing e horário no passado: ausência não se prova, nenhum POST", async () => {
    const t = setup({ entry: { scheduled_at: PAST }, preRead: gone, republishMissing: ["d1"] });
    const r = await t.run();
    assert.equal(r.failed, 1);
    assert.ok(!wrote(t.calls));
    assert.match(String(t.stored().reason), /ausência não provada .*já passou/);
  });

  it("DELETE com 503 e post ausente: um POST", async () => {
    const t = setup({ del: () => json({ error: { code: 2 } }, 503) });
    const r = await t.run();
    assert.equal(r.rescheduled, 1);
    assert.equal(t.calls.filter((c) => c.startsWith("photo")).length, 1);
  });
});

describe("#16512 — lookupFacebookPostPresence", () => {
  it("horário agendado no passado: inconclusive, nunca absent", async () => {
    const res = await lookupFacebookPostPresence({
      pageId: "1",
      pageToken: "t",
      apiVersion: "v25.0",
      postId: "1_2",
      scheduledUnix: 1000,
      nowMs: 2_000_000,
      fetchImpl: (async (u: string) => (String(u).includes("/1_2?") ? gone() : json({ data: [] }))) as typeof fetch,
    });
    assert.equal(res.status, "inconclusive");
  });
});

// Fixture da #3816 (resposta real): o nó `photo` (id cru) recusa os campos de
// post com `#100 nonexisting field`; o id composto `{page}_{foto}` devolve.
describe("#16512 — foto única agendada (id cru da foto no registro)", () => {
  for (const [label, del, result] of [
    ["DELETE confirmado", () => json({ success: true }), ["GET", "DELETE"]],
    ["DELETE sem resposta", lost, ["GET", "DELETE", "GET", "GET", "GET"]],
  ] as const) {
    it(`${label}: leitura, DELETE e consulta usam o id composto`, async () => {
      const t = setup({ entry: { fb_post_id: "999", media_format: "photo" } });
      const seen: string[] = [];
      globalThis.fetch = (async (u: string, init?: RequestInit) => {
        const url = new URL(String(u));
        const method = init?.method ?? "GET";
        const path = url.pathname.replace("/v25.0/", "");
        if (method === "POST") return json({ id: "ph1", post_id: "1_9" });
        seen.push(`${method} ${path}`);
        if (path === "999") return json({ error: { message: "(#100) Tried accessing nonexisting field (is_published)", code: 100 } }, 400);
        if (method === "DELETE") return del();
        if (url.searchParams.get("fields") === "is_published,scheduled_publish_time") {
          return json({ is_published: false, scheduled_publish_time: Date.parse(STORED_AT) / 1000 });
        }
        if (path === "1_999") return json({ error: { code: 10 } }, 400);
        return json({ data: [] });
      }) as typeof fetch;
      const r = await t.run();
      assert.equal(r.rescheduled, 1);
      assert.deepEqual(seen.map((c) => c.split(" ")[0]), result);
      assert.deepEqual(seen.slice(0, 2), ["GET 1_999", "DELETE 1_999"]);
      assert.ok(seen.every((c) => !c.endsWith(" 999")), seen.join(","));
    });
  }
});

describe("#16512 — relógio lido a cada consulta", () => {
  const realNow = Date.now;
  afterEach(() => void (Date.now = realNow));
  const slot = Date.parse(STORED_AT);

  it("a folga é medida na hora da resposta, não na do início", async () => {
    let now = slot - 3_600_000;
    Date.now = () => now;
    const t = setup({ onRead: () => void (now = slot - 60_000) });
    const r = await t.run();
    assert.match(String(r.posts[0].reason), /^reschedule_refused: .*menos de 120s/);
    assert.deepEqual(t.calls, ["READ"]);
  });

  it("horário vencido durante o DELETE: a consulta não prova ausência", async () => {
    let now = slot - 3_600_000;
    Date.now = () => now;
    const t = setup({ del: lost, onDelete: () => void (now = slot + 1_000) });
    await t.run();
    assert.match(String(t.stored().reason), /delete_unconfirmed: .*já passou/);
    assert.ok(!t.calls.some((c) => c.startsWith("photo")));
  });
});

describe("#16512 — --republish-missing por destaque", () => {
  it("destaque fora da lista não é republicado", async () => {
    const t = setup({ preRead: gone, republishMissing: ["d2"] });
    const r = await t.run();
    assert.equal(r.failed, 1);
    assert.ok(!t.calls.some((c) => c.startsWith("photo")));
  });

  it("parser: lista os destaques", () => {
    assert.deepEqual(parseRepublishMissing(["--reschedule"]), { destaques: new Set() });
    assert.deepEqual(parseRepublishMissing(["--reschedule", "--republish-missing", "d1,d3"]), { destaques: new Set(["d1", "d3"]) });
    assert.deepEqual(parseRepublishMissing(["--reschedule", "--republish-missing=d2"]), { destaques: new Set(["d2"]) });
  });

  for (const argv of [
    ["--reschedule", "--republish-missing"],
    ["--republish-missing", "--reschedule"],
    ["--reschedule", "--republish-missing", "um"],
    ["--republish-missing", "d1"],
  ]) {
    it(`parser recusa: ${argv.join(" ")}`, () => {
      const res = parseRepublishMissing(argv);
      assert.ok("error" in res);
      assert.match(res.error, /--republish-missing/);
    });
  }

  it("main() recusa antes de tudo e repassa os destaques", () => {
    const src = readFileSync(new URL("../scripts/publish-facebook.ts", import.meta.url), "utf8");
    assert.match(src, /parseRepublishMissing\(process\.argv\.slice\(2\)\)/);
    assert.match(src, /republishMissing: republishMissing\.destaques/);
  });
});
