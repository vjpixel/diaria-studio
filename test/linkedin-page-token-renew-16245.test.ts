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
import { LINKEDIN_INTROSPECT_URL, renewPageToken, type PendingRenewal, type RenewDeps } from "../scripts/lib/linkedin-page-token-renewal.ts";
import { makePendingStore } from "../scripts/linkedin-page-token-renew.ts";
import { evaluateDopplerExpiries } from "../scripts/doppler-token-expiry-alarm.ts";
import { main as oauthMain } from "../scripts/linkedin-page-oauth.ts";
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
    persist: (s) => {
      persisted.push(s);
      return o.dopplerFail ? { failed: ["Doppler LINKEDIN_ACCESS_TOKEN"], errors: ["login vencido"] } : { failed: [], errors: [] };
    },
    persistWorker: (s) => {
      worker.push(s);
      return o.workerFail ? { failed: ["Worker LINKEDIN_ACCESS_TOKEN"], errors: ["10000"] } : { failed: [], errors: [] };
    },
  };
  const r = await renewPageToken(deps);
  semSegredo(r.message + JSON.stringify(pending));
  return { r, calls, persisted, worker, pending: pending as PendingRenewal | null };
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
      persist: () => { throw new Error("EACCES"); },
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
