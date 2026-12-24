/**
 * test/clarice-dashboard-consumidores-bearer-16360.test.ts (#16360)
 *
 * Consumidores das rotas `/api/campaigns` e `/api/postmaster-spam`, atualização
 * forçada, chave de cache, `limit` e allowlist de campos.
 *
 * Forma das respostas da Brevo usada nas fixtures:
 * https://developers.brevo.com/reference/get-email-campaigns (`campaigns[]` com
 * `sender`, `htmlContent`, `testSent`, `shareLink`, `recipients.lists`,
 * `statistics.globalStats`/`campaignStats`). Valores sintéticos.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import worker, { resolveCampaignsLimitParam, LASTGOOD_CAMPAIGNS_KEY } from "../workers/brevo-dashboard/src/index.ts";
import {
  DASHBOARD_TOKEN_ENV,
  DASHBOARD_TRUSTED_ORIGIN,
  dashboardRequestInit,
  resetDashboardAuthWarnings,
} from "../scripts/lib/clarice-dashboard-auth.ts";
import { main as dashboardGet } from "../scripts/clarice-dashboard-get.ts";
import {
  checkSemaphore,
} from "../scripts/clarice-check-semaphore.ts";
import { fetchRiskSnapshot } from "../scripts/clarice-envio-risk.ts";
import {
  DEFAULT_DASHBOARD_URL,
  fetchPostmasterSpamEntryDetailed,
  resolveAutoRampVolumes,
} from "../scripts/clarice-schedule-ramp.ts";
import { DEFAULT_DASHBOARD_URL as PREFLIGHT_URL } from "../scripts/clarice-novos-preflight.ts";
import { DASHBOARD_URL as PRECOMPUTE_URL } from "../scripts/clarice-dashboard-precompute.ts";

const TOKEN = "token-sintetico-16360";

describe("credencial dos consumidores (#16360)", () => {
  beforeEach(() => resetDashboardAuthWarnings());

  it("a origem confiável é a dos consumidores", () => {
    for (const url of [DEFAULT_DASHBOARD_URL, PREFLIGHT_URL, PRECOMPUTE_URL]) {
      assert.equal(new URL(url).origin, DASHBOARD_TRUSTED_ORIGIN);
    }
  });

  it("com a variável: manda Bearer e preserva o resto do init", () => {
    const signal = AbortSignal.timeout(1000);
    const init = dashboardRequestInit(DEFAULT_DASHBOARD_URL, { signal }, { [DASHBOARD_TOKEN_ENV]: ` ${TOKEN}\n` });
    assert.equal(init.signal, signal);
    assert.deepEqual(init.headers, { Authorization: `Bearer ${TOKEN}` });
  });

  it("sem a variável: init intacto e um aviso com o NOME dela", () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    assert.deepEqual(dashboardRequestInit(DEFAULT_DASHBOARD_URL, {}, {}, warn), {});
    dashboardRequestInit(DEFAULT_DASHBOARD_URL, {}, {}, warn);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(DASHBOARD_TOKEN_ENV));
  });

  it("outra origem ou valor inválido: não manda, avisa sem imprimir o valor", () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    assert.deepEqual(dashboardRequestInit("https://outro.example", {}, { [DASHBOARD_TOKEN_ENV]: TOKEN }, warn), {});
    assert.deepEqual(dashboardRequestInit(DEFAULT_DASHBOARD_URL, {}, { [DASHBOARD_TOKEN_ENV]: `${TOKEN}\nx` }, warn), {});
    assert.equal(warnings.length, 2);
    assert.ok(warnings.every((w) => !w.includes(TOKEN)));
  });

  it("todo fetch dessas rotas em scripts/ passa por dashboardRequestInit", () => {
    const root = fileURLToPath(new URL("../scripts", import.meta.url));
    const call = /fetch\w*\(\s*`\$\{[^`]*\/api\/(?:campaigns|postmaster-spam)[^`]*`(\s*,\s*dashboardRequestInit\()?/g;
    let found = 0;
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts")) continue;
      for (const match of readFileSync(join(root, file), "utf8").matchAll(call)) {
        found++;
        assert.ok(match[1], `${file}: fetch sem dashboardRequestInit`);
      }
    }
    assert.equal(found, 6);
  });

  it("semáforo, freio, rampa e Postmaster mandam Bearer em toda chamada", async () => {
    const previous = process.env[DASHBOARD_TOKEN_ENV];
    process.env[DASHBOARD_TOKEN_ENV] = TOKEN;
    const calls: Array<{ path: string; auth: string | undefined }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      calls.push({ path, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
      return new Response(path === "/api/postmaster-spam" ? '{"entry":null}' : "[]", { status: 200 });
    }) as typeof fetch;
    try {
      await checkSemaphore(DEFAULT_DASHBOARD_URL, 50, fetchImpl);
      await fetchRiskSnapshot({ dashboardUrl: DEFAULT_DASHBOARD_URL, now: new Date(), fetchFn: fetchImpl, rootDir: "/nonexistent-16360" });
      await resolveAutoRampVolumes(DEFAULT_DASHBOARD_URL, 50, fetchImpl);
      await fetchPostmasterSpamEntryDetailed(DEFAULT_DASHBOARD_URL, fetchImpl);
    } finally {
      if (previous === undefined) delete process.env[DASHBOARD_TOKEN_ENV];
      else process.env[DASHBOARD_TOKEN_ENV] = previous;
    }
    assert.equal(calls.length, 7);
    assert.ok(calls.every((c) => c.auth === `Bearer ${TOKEN}`), JSON.stringify(calls));
  });
});

// ─── Worker ──────────────────────────────────────────────────────────────────

const WORKER_TOKEN = "worker-token-16360";
const sentDate = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
const globalStats = {
  sent: 10, delivered: 9, hardBounces: 0, softBounces: 0, uniqueViews: 4, viewed: 4, trackableViews: 3,
  uniqueClicks: 1, clickers: 1, unsubscriptions: 0, complaints: 0, appleMppOpens: 0,
};
const extras = {
  sender: { name: "Remetente", email: "remetente@example.com", id: 1 },
  replyTo: "resposta@example.com",
  htmlContent: "<p>corpo</p>",
  testSent: true,
  shareLink: "https://example.com/share",
};
const campaign = {
  id: 16360,
  name: "Clarice 2612 grupo:teste",
  subject: "Assunto sintético",
  status: "sent",
  sentDate,
  scheduledAt: null,
  createdAt: sentDate,
  recipients: { lists: [] as number[], exclusionLists: [7] },
  statistics: { campaignStats: [{ listId: 1, sent: 10, extraStat: 1 }] },
  ...extras,
};
const ALLOWED = new Set([
  "id", "name", "subject", "status", "sentDate", "scheduledAt", "createdAt", "listName", "listSize", "recipients", "statistics",
]);

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

async function withWorker(
  run: (ctx: { brevoCalls: string[]; cache: Map<string, Response>; env: Record<string, unknown> }) => Promise<void>,
  opts: { kv?: Record<string, unknown>; brevo?: () => Promise<Response> } = {},
) {
  const brevoCalls: string[] = [];
  const cache = new Map<string, Response>();
  const store = new Map(Object.entries(opts.kv ?? {}).map(([k, v]) => [k, JSON.stringify(v)]));
  const env = {
    BREVO_API_KEY: "k",
    AUTH_TOKEN: WORKER_TOKEN,
    STATS_CACHE: {
      get: async (key: string, type?: string) => {
        const v = store.get(key);
        return v == null ? null : type === "json" ? JSON.parse(v) : v;
      },
      put: async () => {},
      delete: async () => {},
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  const previous = { caches: g.caches, fetch: g.fetch };
  g.caches = {
    default: {
      match: async (req: Request) => cache.get(req.url)?.clone() ?? null,
      put: async (req: Request, res: Response) => { cache.set(req.url, res); },
    },
  };
  g.fetch = async (url: unknown) => {
    const u = String(url);
    brevoCalls.push(u);
    if (opts.brevo) return opts.brevo();
    if (u.includes("status=sent")) return json({ campaigns: [campaign] });
    if (u.includes("status=queued")) return json({ campaigns: [{ ...campaign, id: 2, status: "queued" }] });
    return json({ ...campaign, statistics: { globalStats: { ...globalStats, extraStat: 1 } } });
  };
  try {
    await run({ brevoCalls, cache, env });
  } finally {
    g.caches = previous.caches;
    g.fetch = previous.fetch;
  }
}

const BEARER: Record<string, string> = { Authorization: `Bearer ${WORKER_TOKEN}` };
const call = (env: unknown, query: string, headers: Record<string, string> = BEARER) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  worker.fetch(new Request(`http://localhost${query}`, { headers }), env as any);

describe("GET /api/campaigns (#16360)", () => {
  it("limit é inteiro de 1 a 50", () => {
    assert.equal(resolveCampaignsLimitParam("200"), 50);
    assert.equal(resolveCampaignsLimitParam("-5"), 1);
    assert.equal(resolveCampaignsLimitParam("5.5"), 20);
    assert.equal(resolveCampaignsLimitParam("1e9"), 20);
  });

  it("sem credencial: 401 e nenhuma chamada à Brevo, mesmo com resposta no cache", async () => {
    const anonymous: Record<string, string>[] = [
      {},
      { Authorization: "Bearer errado" },
      { Cookie: "cf-dash-auth=errado" },
    ];
    await withWorker(async ({ brevoCalls, env }) => {
      assert.equal((await call(env, "/api/campaigns?limit=5")).status, 200);
      const afterFirst = brevoCalls.length;
      for (const headers of anonymous) {
        for (const q of ["/api/campaigns?limit=5", "/api/campaigns?limit=5&fresh=1", "/api/postmaster-spam"]) {
          const res = await call(env, q, headers);
          assert.equal(res.status, 401, `${q} ${JSON.stringify(headers)}`);
          assert.equal(res.headers.get("Cache-Control"), "no-store");
          assert.ok(!(await res.text()).includes(campaign.name));
        }
      }
      assert.equal(brevoCalls.length, afterFirst);
    });
  });

  it("Worker sem AUTH_TOKEN configurado: 401 (fail-closed)", async () => {
    await withWorker(async ({ brevoCalls, env }) => {
      delete env.AUTH_TOKEN;
      assert.equal((await call(env, "/api/campaigns")).status, 401);
      assert.equal(brevoCalls.length, 0);
    });
  });

  it("parâmetros desconhecidos caem na mesma entrada de cache", async () => {
    await withWorker(async ({ brevoCalls, cache, env }) => {
      await call(env, "/api/campaigns?limit=5");
      const afterFirst = brevoCalls.length;
      for (const q of ["?x=1&limit=5", "?limit=05&y=2"]) {
        assert.equal((await call(env, `/api/campaigns${q}`)).status, 200);
      }
      assert.equal(brevoCalls.length, afterFirst);
      assert.equal(cache.size, 1);
    });
  });

  it("com credencial (Bearer ou cookie), fresh=1 é honrado", async () => {
    await withWorker(async ({ brevoCalls, env }) => {
      await call(env, "/api/campaigns?limit=5");
      const credentials: Record<string, string>[] = [{ Authorization: `Bearer ${WORKER_TOKEN}` }, { Cookie: `cf-dash-auth=${WORKER_TOKEN}` }];
      for (const headers of credentials) {
        const before = brevoCalls.length;
        const res = await call(env, "/api/campaigns?limit=5&fresh=1", headers);
        assert.equal(res.headers.get("Cache-Control"), "no-store");
        assert.ok(brevoCalls.length > before);
      }
    });
  });

  it("só devolve as chaves da allowlist, mesmo com campos extras da Brevo", async () => {
    await withWorker(async ({ env }) => {
      const body = (await (await call(env, "/api/campaigns?includeScheduled=1")).json()) as Array<Record<string, any>>;
      assert.equal(body.length, 2);
      for (const c of body) {
        for (const key of Object.keys(c)) assert.ok(ALLOWED.has(key), `chave fora da allowlist: ${key}`);
        assert.deepEqual(Object.keys(c.recipients), ["lists"]);
      }
      assert.deepEqual(body[0].statistics.globalStats, globalStats);
      assert.deepEqual(body[0].statistics.campaignStats, [{ listId: 1, sent: 10 }]);
    });
  });

  it("o fallback stale aplica a mesma allowlist", async () => {
    await withWorker(
      async ({ env }) => {
        const res = await call(env, "/api/campaigns?limit=5");
        assert.equal(res.headers.get("X-Dashboard-Stale"), "upstream-error");
        const body = (await res.json()) as Array<Record<string, unknown>>;
        for (const key of Object.keys(body[0])) assert.ok(ALLOWED.has(key), `chave fora da allowlist: ${key}`);
      },
      {
        kv: { [LASTGOOD_CAMPAIGNS_KEY]: { campaigns: [campaign] } },
        brevo: async () => new Response("{}", { status: 500 }),
      },
    );
  });

  it("502 tem texto fixo", async () => {
    await withWorker(
      async ({ env }) => {
        const res = await call(env, "/api/campaigns?limit=5");
        assert.equal(res.status, 502);
        assert.equal(await res.text(), "Brevo fetch error");
      },
      { brevo: async () => { throw new Error("detalhe interno sintético"); } },
    );
  });

  it("/api/postmaster-spam devolve só os campos que os consumidores leem", async () => {
    const entry = { date: "2026-12-20", spamRatePct: 0.05, recordedAt: "2026-12-21T09:00:00.000Z", producedBy: "auto" };
    await withWorker(
      async ({ env }) => {
        const body = await (await call(env, "/api/postmaster-spam")).json();
        assert.deepEqual(body, { entry });
      },
      { kv: { "postmaster:spam": { ...entry, dailyReadings: [{ date: "2026-12-20", spamRatePct: 0.05 }], extra: 1 } } },
    );
  });
});

describe("clarice-dashboard-get (#1172, #16360)", () => {
  it("manda Bearer, imprime o corpo e sai 1 em 401", async () => {
    const previous = process.env[DASHBOARD_TOKEN_ENV];
    process.env[DASHBOARD_TOKEN_ENV] = TOKEN;
    const calls: Array<{ url: string; auth: string | undefined }> = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const { log, error } = console;
    console.log = (m: string) => { logs.push(m); };
    console.error = (m: string) => { errors.push(m); };
    const fake = (status: number) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
        return new Response("[]", { status });
      }) as typeof fetch;
    try {
      assert.equal(await dashboardGet([], fake(200)), 0);
      assert.equal(await dashboardGet(["--postmaster"], fake(401)), 1);
    } finally {
      console.log = log;
      console.error = error;
      if (previous === undefined) delete process.env[DASHBOARD_TOKEN_ENV];
      else process.env[DASHBOARD_TOKEN_ENV] = previous;
    }
    assert.deepEqual(calls, [
      { url: `${DASHBOARD_TRUSTED_ORIGIN}/api/campaigns?limit=5`, auth: `Bearer ${TOKEN}` },
      { url: `${DASHBOARD_TRUSTED_ORIGIN}/api/postmaster-spam`, auth: `Bearer ${TOKEN}` },
    ]);
    assert.deepEqual(logs, ["[]"]);
    assert.ok(errors.some((e) => e.includes("401") && e.includes(DASHBOARD_TOKEN_ENV)));
  });
});

describe("fallback de último recurso (#16360)", () => {
  it("sem credencial, exceção não devolve o painel com dado do KV", async () => {
    await withWorker(
      async ({ env }) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).caches.default.match = async () => { throw new Error("falha sintética"); };
        const res = await call(env, "/api/campaigns");
        assert.equal(res.status, 500);
        assert.ok(!(await res.text()).includes(campaign.name));
      },
      { kv: { [LASTGOOD_CAMPAIGNS_KEY]: { campaigns: [campaign], scheduled: [] } } },
    );
  });
});
