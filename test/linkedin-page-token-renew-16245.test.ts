/**
 * #16245 — renovação do token da página com o refresh_token. Só dublês.
 *
 * Formato das respostas simuladas, na doc oficial (consultada em 2026-12-23):
 * - refresh: `access_token`, `expires_in`, `refresh_token`, `refresh_token_expires_in`;
 *   a validade do refresh_token não reinicia;
 *   https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens
 * - introspecção: `active` obrigatório; `status`, `scope` (separado por vírgula) e
 *   `expires_at` (epoch em segundos) opcionais;
 *   https://learn.microsoft.com/en-us/linkedin/shared/authentication/token-introspection
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import { LINKEDIN_INTROSPECT_URL, renewPageToken, type PendingRenewal, type RenewDeps } from "../scripts/lib/linkedin-page-token-renewal.ts";
import { makePendingStore } from "../scripts/linkedin-page-token-renew.ts";
import { evaluateDopplerExpiries } from "../scripts/doppler-token-expiry-alarm.ts";
import { main as oauthMain, persistEverywhere } from "../scripts/linkedin-page-oauth.ts";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";

const NOW = new Date("2027-02-01T00:00:00Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY).toISOString();
const SECRETS = ["AT-velho", "AT-novo", "RT-velho", "RT-novo", "CS-secreto"];
const semSegredo = (s: string) => { for (const v of SECRETS) assert.ok(!s.includes(v), "valor de segredo vazou"); };

const vault = (days = 10, extra: Record<string, string | undefined> = {}) => ({
  LINKEDIN_ACCESS_TOKEN: "AT-velho",
  LINKEDIN_TOKEN_EXPIRES_AT: at(days),
  LINKEDIN_AUTHOR_URN: "urn:li:organization:1",
  LINKEDIN_PAGE_CLIENT_SECRET: "CS-secreto",
  LINKEDIN_PAGE_REFRESH_TOKEN: "RT-velho",
  LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT: at(300),
  ...extra,
});

type Opts = {
  vault?: Record<string, string | undefined>;
  local?: Record<string, string | undefined>;
  refresh?: unknown;
  refreshStatus?: number;
  introspect?: (token: string) => unknown;
  dryRun?: boolean;
  dopplerFail?: boolean;
  workerFail?: boolean;
  pending?: PendingRenewal | null;
};

async function renew(o: Opts = {}) {
  const calls: Array<{ url: string; params: Record<string, string> }> = [];
  const persisted: Array<Record<string, string>> = [];
  const worker: Array<Record<string, string>> = [];
  let pending = o.pending ?? null;
  const deps: RenewDeps = {
    vault: o.vault ?? vault(),
    local: o.local ?? {},
    now: NOW,
    dryRun: o.dryRun ?? false,
    fetchFn: async (url, init) => {
      const params = Object.fromEntries(new URLSearchParams(String(init?.body)));
      calls.push({ url: String(url), params });
      if (String(url) === LINKEDIN_INTROSPECT_URL) {
        const body = o.introspect?.(params.token) ?? { active: true, status: "active", scope: "w_organization_social,r_organization_social" };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      const body = o.refresh ?? { access_token: "AT-novo", expires_in: 5184000, refresh_token: "RT-novo", refresh_token_expires_in: 25920000 };
      return new Response(JSON.stringify(body), { status: o.refreshStatus ?? 200 });
    },
    pending: { read: () => pending, write: (p) => { pending = p; }, clear: () => { pending = null; } },
    dopplerSet: () => (o.dopplerFail ? { ok: false, error: "login vencido" } : { ok: true }),
    envFile: memEnv((s) => persisted.push(s)),
    persistWorker: (s) => {
      worker.push(s);
      return o.workerFail ? { failed: ["Worker LINKEDIN_ACCESS_TOKEN"], errors: ["10000"] } : { failed: [], errors: [] };
    },
  };
  const r = await renewPageToken(deps);
  semSegredo(r.message + JSON.stringify(pending));
  return { r, calls, persisted, worker, pending: pending as PendingRenewal | null };
}

/** `.env` em memória; `onWrite` recebe o que ficou gravado. */
function memEnv(onWrite: (env: Record<string, string>) => void) {
  let content = "";
  return { read: () => content, write: (c: string) => { content = c; onWrite(parse(c)); } };
}

const nothingWritten = (h: Awaited<ReturnType<typeof renew>>) => {
  assert.equal(h.persisted.length, 0);
  assert.equal(h.worker.length, 0);
};

describe("renovação do token da página (#16245)", () => {
  it("perto de vencer: troca, confere e grava nos três destinos com o refresh_token novo", async () => {
    const h = await renew();
    assert.equal(h.r.outcome, "renewed");
    assert.deepEqual(h.calls.map((c) => c.url), ["https://www.linkedin.com/oauth/v2/accessToken", LINKEDIN_INTROSPECT_URL]);
    assert.deepEqual(h.calls[0].params, { grant_type: "refresh_token", refresh_token: "RT-velho", client_id: "77tlvy0623oq84", client_secret: "CS-secreto" });
    assert.equal(h.calls[1].params.token, "AT-novo");
    assert.deepEqual(h.persisted[0], {
      LINKEDIN_ACCESS_TOKEN: "AT-novo",
      LINKEDIN_TOKEN_EXPIRES_AT: at(60),
      LINKEDIN_PAGE_REFRESH_TOKEN: "RT-novo",
      LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT: at(300),
    });
    assert.deepEqual(h.worker[0], { LINKEDIN_ACCESS_TOKEN: "AT-novo", LINKEDIN_AUTHOR_URN: "urn:li:organization:1" });
    assert.equal(h.pending, null);
  });

  it("resposta sem refresh_token nem validade dele: mantém os atuais", async () => {
    const h = await renew({ refresh: { access_token: "AT-novo", expires_in: 5184000 } });
    assert.equal(h.persisted[0].LINKEDIN_PAGE_REFRESH_TOKEN, "RT-velho");
    assert.equal(h.persisted[0].LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT, at(300));
  });

  it("com folga: não chama o LinkedIn nem grava", async () => {
    const h = await renew({ vault: vault(40) });
    assert.equal(h.r.outcome, "fresh");
    assert.equal(h.calls.length, 0);
    nothingWritten(h);
  });

  it("sem refresh_token: sai 0 dizendo o que falta", async () => {
    const h = await renew({ vault: vault(1, { LINKEDIN_PAGE_REFRESH_TOKEN: undefined }) });
    assert.equal(h.r.exitCode, 0);
    assert.equal(h.r.outcome, "unconfigured");
    assert.match(h.r.message, /LINKEDIN_PAGE_REFRESH_TOKEN.*linkedin-page-oauth/);
    assert.equal(h.calls.length, 0);
    nothingWritten(h);
  });

  it("--dry-run: nenhuma chamada nem gravação", async () => {
    const h = await renew({ dryRun: true });
    assert.equal(h.r.outcome, "dry_run");
    assert.equal(h.calls.length, 0);
    nothingWritten(h);
    assert.equal(h.pending, null);
  });

  for (const [nome, o] of [
    ["LinkedIn recusa o refresh", { refreshStatus: 400, refresh: { error: "invalid_request", error_description: "RT-velho CS-secreto" } }],
    ["resposta sem access_token", { refresh: { expires_in: 10 } }],
    ["token novo inativo", { introspect: () => ({ active: false }) }],
    ["token novo revogado", { introspect: () => ({ active: true, status: "revoked" }) }],
    ["token novo sem escopo", { introspect: () => ({ active: true, scope: "r_organization_social" }) }],
    ["sem validade do token novo", { refresh: { access_token: "AT-novo" } }],
    ["token novo não vence depois do atual", { refresh: { access_token: "AT-novo", expires_in: 5 * 86400 } }],
    ["refresh_token vencido", { vault: vault(10, { LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT: at(-1) }) }],
  ] as Array<[string, Opts]>) {
    it(`${nome}: exit 1 e o token antigo fica`, async () => {
      const h = await renew(o);
      assert.equal(h.r.exitCode, 1);
      assert.equal(h.r.outcome, "failed");
      nothingWritten(h);
    });
  }

  it("falha parcial é marcada e a execução seguinte regrava sem pedir token novo", async () => {
    const first = await renew({ workerFail: true });
    assert.equal(first.r.outcome, "partial");
    assert.equal(first.r.exitCode, 1);
    assert.deepEqual(first.pending?.failed, ["Worker LINKEDIN_ACCESS_TOKEN"]);
    const saved = vault(10, first.persisted[0]);
    const second = await renew({ vault: saved, pending: first.pending });
    assert.equal(second.r.outcome, "repaired");
    assert.deepEqual(second.calls.map((c) => c.url), [LINKEDIN_INTROSPECT_URL]);
    assert.equal(second.worker[0].LINKEDIN_ACCESS_TOKEN, "AT-novo");
    assert.equal(second.pending, null);
  });

  it("Doppler falhou: o .env (mais novo) é a fonte do conserto", async () => {
    const first = await renew({ dopplerFail: true });
    assert.equal(first.r.outcome, "partial");
    const second = await renew({ local: first.persisted[0], pending: first.pending });
    assert.equal(second.r.outcome, "repaired");
    assert.equal(second.persisted[0].LINKEDIN_ACCESS_TOKEN, "AT-novo");
    assert.equal(second.persisted[0].LINKEDIN_PAGE_REFRESH_TOKEN, "RT-novo");
  });

  it("token novo perdido em todos os destinos: o marcador leva a renovar de novo", async () => {
    const h = await renew({ vault: vault(40), pending: { since: at(-1), tokenExpiresAt: at(60), failed: ["em andamento"] } });
    assert.equal(h.r.outcome, "renewed");
    assert.equal(h.persisted[0].LINKEDIN_ACCESS_TOKEN, "AT-novo");
  });

  it("conserto com o token atual já inativo: troca mesmo sem ganhar validade", async () => {
    const h = await renew({
      vault: vault(60),
      pending: { since: at(-1), tokenExpiresAt: at(60), failed: ["Worker"] },
      introspect: (t) => (t === "AT-velho" ? { active: false } : { active: true }),
    });
    assert.equal(h.r.outcome, "renewed");
    assert.equal(h.worker[0].LINKEDIN_ACCESS_TOKEN, "AT-novo");
  });

  it("exceção na gravação não perde o marcador", async () => {
    let pending: PendingRenewal | null = null;
    const r = await renewPageToken({
      vault: vault(), local: {}, now: NOW, dryRun: false,
      fetchFn: async (url) => new Response(JSON.stringify(String(url) === LINKEDIN_INTROSPECT_URL ? { active: true } : { access_token: "AT-novo", expires_in: 5184000 })),
      pending: { read: () => pending, write: (p) => { pending = p; }, clear: () => { pending = null; } },
      dopplerSet: () => ({ ok: true }),
      envFile: { read: () => "", write: () => { throw new Error("EACCES"); } },
      persistWorker: () => ({ failed: [], errors: [] }),
    });
    assert.equal(r.outcome, "partial");
    assert.ok(pending);
  });

  it("marcador em disco: não cria data/; ilegível conta como pendente", () => {
    const dir = mkdtempSync(join(tmpdir(), "li-pend-"));
    try {
      const semData = join(dir, "data", "linkedin-page", "p.json");
      assert.throws(() => makePendingStore(semData).write({ since: at(0), tokenExpiresAt: at(1), failed: [] }));
      assert.ok(!existsSync(join(dir, "data")));
      const p = join(dir, "p.json");
      writeFileSync(p, "lixo");
      assert.deepEqual(makePendingStore(p).read()?.failed, ["marcador ilegível"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("task registrada", () => {
    const t = SCHEDULED_TASKS.filter((x) => x.steps.some((s) => s.script === "scripts/linkedin-page-token-renew.ts"));
    assert.equal(t.length, 1);
    assert.equal(t[0].name, "Diaria-LinkedIn-Page-Token");
  });
});

describe("OAuth grava o refresh_token; alarme vigia a validade (#16245)", () => {
  const oauth = async (refresh: Record<string, unknown>) => {
    const dir = mkdtempSync(join(tmpdir(), "li-oauth-"));
    let saved: Record<string, string> = {};
    const out: string[] = [];
    try {
      await oauthMain({
        argv: ["--org", "urn:li:organization:1"],
        env: { LINKEDIN_PAGE_CLIENT_SECRET: "CS-secreto" },
        waitForCode: async () => "code",
        fetchFn: async (url) => new Response(JSON.stringify(
          String(url).includes("organizationAcls")
            ? { elements: [{ organization: "urn:li:organization:1" }] }
            : { access_token: "AT-novo", expires_in: 5184000, scope: "w_organization_social", ...refresh },
        )),
        recordPath: join(dir, "r.jsonl"),
        persist: (s) => { saved = s; return 0; },
        log: (m) => out.push(m),
        err: (m) => out.push(m),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    semSegredo(out.join("\n"));
    return saved;
  };

  it("com refresh_token: grava valor e validade", async () => {
    const s = await oauth({ refresh_token: "RT-novo", refresh_token_expires_in: 31536000 });
    assert.equal(s.LINKEDIN_PAGE_REFRESH_TOKEN, "RT-novo");
    assert.match(s.LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT, /^\d{4}-/);
  });

  it("sem refresh_token: não toca o que está gravado", async () => {
    const s = await oauth({});
    assert.ok(!("LINKEDIN_PAGE_REFRESH_TOKEN" in s));
    assert.ok(!("LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT" in s));
  });

  it("sem refresh_token no vault não alarma; com ele, alarma a validade perto, ausente ou ilegível", () => {
    const key = "LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT";
    assert.deepEqual(evaluateDopplerExpiries({}, NOW), []);
    assert.deepEqual(evaluateDopplerExpiries({ [key]: "", LINKEDIN_PAGE_REFRESH_TOKEN: "" }, NOW), []);
    assert.deepEqual(evaluateDopplerExpiries({ [key]: at(100), LINKEDIN_PAGE_REFRESH_TOKEN: "RT-novo" }, NOW), []);
    for (const value of [at(10), "desconhecido", undefined]) {
      const f = evaluateDopplerExpiries({ [key]: value, LINKEDIN_PAGE_REFRESH_TOKEN: "RT-novo" }, NOW);
      assert.equal(f.length, 1);
      assert.equal(f[0].fingerprint, key);
      assert.match(f[0].body, /linkedin-page-oauth/);
      semSegredo(JSON.stringify(f));
    }
  });
});

/**
 * Mundo com estado: Doppler, `.env`, Worker e marcador sobrevivem entre execuções,
 * e cada destino pode falhar sozinho. O LinkedIn simulado emite um token por refresh.
 */
function world(opts: { semExpiresAt?: boolean; vault?: Record<string, string>; local?: Record<string, string> } = {}) {
  const w = {
    vault: { ...vault(10), ...opts.vault } as Record<string, string | undefined>,
    local: { ...vault(10), ...opts.local } as Record<string, string | undefined>,
    worker: "AT-velho",
    pending: null as PendingRenewal | null,
    expiry: new Map<string, number>([["AT-velho", Date.parse(at(10))]]),
    issued: 0,
    /** Linha repetida no fim do `.env` (o dotenv lê a última). */
    envDup: "",
  };
  const run = async (day = 0, fail: string[] = [], extra: { introspectDown?: boolean; refreshStatus?: number; refreshError?: string; pendingThrows?: "clear" | "write"; dead?: string[]; newDays?: number } = {}) => {
    const now = new Date(NOW.getTime() + day * DAY);
    let writes = 0;
    const refreshes: string[] = [];
    const r = await renewPageToken({
      vault: { ...w.vault },
      local: { ...w.local },
      now,
      dryRun: false,
      fetchFn: async (url, init) => {
        const params = Object.fromEntries(new URLSearchParams(String(init?.body)));
        if (String(url) === LINKEDIN_INTROSPECT_URL) {
          if (extra.introspectDown) throw new Error("ECONNRESET");
          const exp = w.expiry.get(params.token) ?? 0;
          const active = exp > now.getTime() && !extra.dead?.includes(params.token);
          return new Response(JSON.stringify(active ? { active: true, ...(opts.semExpiresAt ? {} : { expires_at: exp / 1000 }) } : { active: false }));
        }
        refreshes.push(params.refresh_token);
        if (extra.refreshStatus) return new Response(JSON.stringify({ error: extra.refreshError }), { status: extra.refreshStatus });
        const n = ++w.issued;
        w.expiry.set(`AT-novo${n}`, now.getTime() + (extra.newDays ?? 60) * DAY);
        return new Response(JSON.stringify({ access_token: `AT-novo${n}`, expires_in: (extra.newDays ?? 60) * 86400, refresh_token: `RT-novo${n}` }));
      },
      pending: {
        read: () => w.pending,
        write: (p) => {
          if (extra.pendingThrows === "write" && ++writes > 1) throw new Error("ENOSPC");
          w.pending = p;
        },
        clear: () => {
          if (extra.pendingThrows === "clear") throw new Error("EPERM");
          w.pending = null;
        },
      },
      dopplerSet: (name, value) => {
        if (fail.includes(name)) return { ok: false, error: "recusado" };
        w.vault[name] = value;
        return { ok: true };
      },
      envFile: {
        read: () => Object.entries(w.local).map(([k, v]) => `${k}=${v}`).join("\n") + (w.envDup ? `\n${w.envDup}` : ""),
        write: (content) => {
          if (fail.includes(".env")) throw new Error("EACCES");
          Object.assign(w.local, parse(w.envDup ? content.replace(w.envDup, "") : content));
        },
      },
      persistWorker: (secrets) => {
        if (fail.includes("Worker")) return { failed: ["Worker LINKEDIN_ACCESS_TOKEN"], errors: ["10000"] };
        w.worker = secrets.LINKEDIN_ACCESS_TOKEN;
        return { failed: [], errors: [] };
      },
    });
    assert.doesNotMatch(r.message, /AT-(velho|novo)|RT-(velho|novo)|CS-secreto/);
    return { ...r, refreshes };
  };
  /** Os três destinos com o mesmo token novo, a data dele e o refresh_token que veio com ele. */
  const assertConverged = (ctx: string, rtPerdido = false) => {
    const token = w.vault.LINKEDIN_ACCESS_TOKEN!;
    assert.match(token, /^AT-novo/, `${ctx}: Doppler ficou com o token antigo`);
    for (const [nome, env] of [["Doppler", w.vault], [".env", w.local]] as const) {
      assert.equal(env.LINKEDIN_ACCESS_TOKEN, token, `${ctx}: ${nome}`);
      assert.equal(Date.parse(env.LINKEDIN_TOKEN_EXPIRES_AT!), w.expiry.get(token), `${ctx}: data no ${nome}`);
      assert.equal(env.LINKEDIN_PAGE_REFRESH_TOKEN, rtPerdido ? "RT-velho" : token.replace("AT", "RT"), `${ctx}: refresh_token no ${nome}`);
    }
    assert.equal(w.worker, token, `${ctx}: Worker`);
    assert.equal(w.pending, null, `${ctx}: marcador`);
  };
  return { w, run, assertConverged };
}

const DESTINOS = [
  "LINKEDIN_ACCESS_TOKEN",
  "LINKEDIN_TOKEN_EXPIRES_AT",
  "LINKEDIN_PAGE_REFRESH_TOKEN",
  "LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT",
  ".env",
  "Worker",
];

describe("falha de gravação por chave e destino (#16245)", () => {
  for (const chave of DESTINOS.slice(0, 4)) {
    it(`só ${chave} falha no Doppler: o dia seguinte conserta e o token antigo não volta`, async () => {
      const t = world();
      assert.equal((await t.run(0, [chave])).outcome, "partial");
      const next = await t.run(1);
      assert.equal(next.outcome, "repaired");
      assert.equal(next.refreshes.length, 0);
      t.assertConverged(chave);
      assert.equal((await t.run(10)).exitCode, 0);
      t.assertConverged(`${chave}, no dia em que o antigo venceria`);
    });
  }

  it("data nunca chega ao Doppler sem o token", async () => {
    const t = world();
    await t.run(0, ["LINKEDIN_ACCESS_TOKEN"]);
    assert.equal(t.w.vault.LINKEDIN_TOKEN_EXPIRES_AT, at(10));
  });

  for (const semExpiresAt of [false, true]) {
    it(`todas as combinações: depois da execução seguinte, converge ou sai ≠ 0${semExpiresAt ? " (introspecção sem expires_at)" : ""}`, async () => {
      for (let mask = 1; mask < 1 << DESTINOS.length; mask++) {
        const fail = DESTINOS.filter((_, i) => mask & (1 << i));
        // Falha só na 1ª execução, e falha que persiste na 2ª.
        for (const persiste of [false, true]) {
          const ctx = `${fail.join("+")}${persiste ? " persistente" : ""}`;
          const t = world({ semExpiresAt });
          assert.equal((await t.run(0, fail)).exitCode, 1, ctx);
          // O refresh_token novo não chegou a destino nenhum (.env falhou e o Doppler o recusou ou
          // nem o tentou): só resta o anterior, a menos que a 2ª execução peça outro token.
          const semRt = fail.includes(".env") && (fail.includes("LINKEDIN_ACCESS_TOKEN") || fail.includes("LINKEDIN_PAGE_REFRESH_TOKEN"));
          const next = await t.run(1, persiste ? fail : []);
          const rtPerdido = () => semRt && next.refreshes.length === 0;
          if (next.exitCode === 0) t.assertConverged(ctx, rtPerdido());
          if (!persiste) assert.equal(next.exitCode, 0, `${ctx}: ${next.message}`);
          const later = await t.run(10);
          assert.equal(later.exitCode, 0, `${ctx}: ${later.message}`);
          t.assertConverged(`${ctx}, no dia em que o antigo venceria`, rtPerdido() && later.refreshes.length === 0);
        }
      }
    });
  }

  it("Doppler com o token antigo e data nova: a introspecção manda e o .env é a fonte", async () => {
    const t = world({
      vault: { LINKEDIN_TOKEN_EXPIRES_AT: at(60) },
      local: { LINKEDIN_ACCESS_TOKEN: "AT-novo0", LINKEDIN_TOKEN_EXPIRES_AT: at(60), LINKEDIN_PAGE_REFRESH_TOKEN: "RT-novo0" },
    });
    t.w.expiry.set("AT-novo0", Date.parse(at(60)));
    const r = await t.run(0);
    assert.equal(r.outcome, "repaired");
    t.assertConverged("par incoerente");
  });

  it("marcador ou divergência com introspecção fora do ar: sai 1 sem renovar nem gravar", async () => {
    const t = world();
    await t.run(0, ["Worker"]);
    const r = await t.run(1, [], { introspectDown: true });
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /não consegui conferir.*nada foi gravado/);
    assert.equal(r.refreshes.length, 0);
    assert.equal(t.w.worker, "AT-velho");
  });

  for (const pendingThrows of ["clear", "write"] as const) {
    it(`marcador que não dá para ${pendingThrows === "clear" ? "apagar" : "atualizar"}: diz que gravou e que ele ficou`, async () => {
      const t = world();
      const r = await t.run(0, pendingThrows === "write" ? ["Worker"] : [], { pendingThrows });
      assert.equal(r.exitCode, 1);
      assert.equal(r.outcome, "partial");
      assert.match(r.message, /a gravação aconteceu, mas o marcador .* ficou/);
    });
  }

  it("sem refresh_token mas com gravação incompleta: sai 1", async () => {
    const t = world();
    delete t.w.vault.LINKEDIN_PAGE_REFRESH_TOKEN;
    delete t.w.local.LINKEDIN_PAGE_REFRESH_TOKEN;
    t.w.pending = { since: at(-1), tokenExpiresAt: at(60), failed: ["Worker"] };
    const r = await t.run(0);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /gravação incompleta/);
  });

  it("invalid_grant: diz que só um novo login resolve", async () => {
    const r = await world().run(0, [], { refreshStatus: 400, refreshError: "invalid_grant" });
    assert.match(r.message, /só um novo login resolve.*nada foi gravado/);
  });

  it("antes de descartar o token novo, confere o atual: inativo troca, ativo ou sem resposta não", async () => {
    // O token novo (5 dias) não passa do atual (10 dias): só o estado do atual decide.
    const ativo = await world().run(0, [], { newDays: 5 });
    assert.equal(ativo.exitCode, 1);
    assert.match(ativo.message, /não vence depois do atual.*vence em.*nada foi gravado/);
    const mudo = await world().run(0, [], { newDays: 5, introspectDown: true });
    assert.equal(mudo.exitCode, 1);
    const t = world();
    const morto = await t.run(0, [], { dead: ["AT-velho"], newDays: 5 });
    assert.equal(morto.outcome, "renewed");
    t.assertConverged("atual revogado");
  });

  it("sem data/: o marcador não é lido como ausente", () => {
    const dir = mkdtempSync(join(tmpdir(), "li-semdata-"));
    try {
      assert.throws(() => makePendingStore(join(dir, "data", "linkedin-page", "p.json")).read(), /link data\/ ausente/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OAuth manual, marcador preso e .env duplicado (#16245)", () => {
  /** O OAuth no Neo: `.env` do Neo novo, Doppler recusando `recusada`. O `.env` do 300 fica antigo. */
  const oauthNoNeo = (t: ReturnType<typeof world>, recusada: string) => {
    let neo = "";
    const secrets = {
      LINKEDIN_ACCESS_TOKEN: "AT-novo0",
      LINKEDIN_AUTHOR_URN: "urn:li:organization:1",
      LINKEDIN_TOKEN_EXPIRES_AT: at(60),
      LINKEDIN_PAGE_REFRESH_TOKEN: "RT-novo0",
      LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT: at(365),
    };
    t.w.expiry.set("AT-novo0", Date.parse(at(60)));
    persistEverywhere({
      secrets,
      dopplerSet: (name, value) => {
        if (name === recusada) return { ok: false, error: "recusado" };
        t.w.vault[name] = value;
        return { ok: true };
      },
      envPath: ".env",
      readEnv: () => neo,
      writeEnv: (_, c) => { neo = c; },
      workerPut: () => ({ ok: true }),
      workerList: () => ({ ok: true, names: ["LINKEDIN_ACCESS_TOKEN", "LINKEDIN_AUTHOR_URN"] }),
      log: () => {},
      err: () => {},
    });
  };

  for (const recusada of [...DESTINOS.slice(0, 4), "LINKEDIN_AUTHOR_URN"]) {
    it(`Doppler recusa só ${recusada}: o cron com .env antigo não sobrescreve o refresh novo`, async () => {
      const t = world();
      oauthNoNeo(t, recusada);
      const antes = t.w.vault.LINKEDIN_PAGE_REFRESH_TOKEN;
      await t.run(1);
      if (antes === "RT-novo0") assert.equal(t.w.vault.LINKEDIN_PAGE_REFRESH_TOKEN, "RT-novo0");
      // Refresh novo só chega ao Doppler se o access token dele chegou.
      if (antes === "RT-novo0") assert.equal(t.w.vault.LINKEDIN_ACCESS_TOKEN, "AT-novo0");
    });
  }

  for (const [nome, velho] of [["mais próxima", at(100)], ["ausente", ""]]) {
    it(`mesmo access token, refresh diferente: validade ${nome} no .env perde`, async () => {
      const t = world({
        vault: { LINKEDIN_PAGE_REFRESH_TOKEN: "RT-novo0", LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT: at(365), LINKEDIN_TOKEN_EXPIRES_AT: at(40) },
        local: { LINKEDIN_PAGE_REFRESH_TOKEN_EXPIRES_AT: velho, LINKEDIN_TOKEN_EXPIRES_AT: at(40) },
      });
      t.w.expiry.set("AT-velho", Date.parse(at(40)));
      assert.equal((await t.run(0)).outcome, "repaired");
      assert.equal(t.w.vault.LINKEDIN_PAGE_REFRESH_TOKEN, "RT-novo0");
      assert.equal(t.w.local.LINKEDIN_PAGE_REFRESH_TOKEN, "RT-novo0");
    });
  }

  it("marcador preso: repara com mais de 21 dias, renova na janela", async () => {
    const t = world();
    await t.run(0, ["Worker"]);
    assert.equal((await t.run(38, ["Worker"])).refreshes.length, 0);
    const janela = await t.run(40, ["Worker"]);
    assert.equal(janela.refreshes.length, 1);
    assert.equal(janela.exitCode, 1);
    assert.equal(t.w.vault.LINKEDIN_ACCESS_TOKEN, "AT-novo2");
  });

  it("na janela, sem conseguir renovar: regrava o token bom e sai 1", async () => {
    const t = world();
    await t.run(0, ["Worker"]);
    const r = await t.run(40, [], { refreshStatus: 400, refreshError: "invalid_grant" });
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /só um novo login resolve.*regravados/);
    assert.equal(t.w.worker, "AT-novo1");
  });

  it("chave duplicada no .env: sai 1 dizendo qual", async () => {
    const t = world();
    t.w.envDup = "LINKEDIN_ACCESS_TOKEN=AT-velho";
    for (const day of [0, 1, 2]) {
      const r = await t.run(day);
      assert.equal(r.exitCode, 1);
      assert.match(r.message, /\.env relido não bate em LINKEDIN_ACCESS_TOKEN/);
    }
  });
});
