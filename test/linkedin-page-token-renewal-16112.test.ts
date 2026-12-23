/** #16112 — renovação do token da página: persistência dupla (Doppler + Worker) e comando no alarme. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  makeWorkerSecretList,
  makeWorkerSecretPut,
  persistWorkerSecrets,
  type WranglerRun,
} from "../scripts/lib/linkedin-page-worker-secrets.ts";
import { exchangeCodeForToken, type FetchFn } from "../scripts/lib/linkedin-personal.ts";
import { describeRefreshToken } from "../scripts/lib/linkedin-page-worker-secrets.ts";
import { persistEverywhere } from "../scripts/linkedin-page-oauth.ts";
import { evaluateDopplerExpiries } from "../scripts/doppler-token-expiry-alarm.ts";

const SECRETS = {
  LINKEDIN_ACCESS_TOKEN: "tok-secreto",
  LINKEDIN_AUTHOR_URN: "urn:li:organization:1",
  LINKEDIN_TOKEN_EXPIRES_AT: "2027-02-20T00:00:00.000Z",
};

function harness(opts: { dopplerFail?: boolean; putFail?: string; listNames?: string[]; listFail?: boolean }) {
  const logs: string[] = [];
  const errs: string[] = [];
  const puts: Array<[string, string]> = [];
  let env = "";
  const code = persistEverywhere({
    secrets: SECRETS,
    dopplerSet: () => (opts.dopplerFail ? { ok: false, error: "doppler login vencido" } : { ok: true }),
    envPath: "/x/.env",
    readEnv: () => env || null,
    writeEnv: (_p, c) => { env = c; },
    workerPut: (n, v) => {
      puts.push([n, v]);
      return opts.putFail === n ? { ok: false, error: "wrangler 10000" } : { ok: true };
    },
    workerList: () => opts.listFail
      ? { ok: false, error: "sem rede" }
      : { ok: true, names: opts.listNames ?? ["LINKEDIN_ACCESS_TOKEN", "LINKEDIN_AUTHOR_URN"] },
    log: (m) => logs.push(m),
    err: (m) => errs.push(m),
  });
  return { code, logs, errs, puts, env };
}

describe("persistência dupla do token da página (#16112)", () => {
  it("tudo ok: exit 0, token e URN no Worker, .env escrito", () => {
    const h = harness({});
    assert.equal(h.code, 0);
    assert.deepEqual(h.puts.map((p) => p[0]), ["LINKEDIN_ACCESS_TOKEN", "LINKEDIN_AUTHOR_URN"]);
    assert.match(h.env, /LINKEDIN_ACCESS_TOKEN=/);
    assert.equal(h.errs.length, 0);
  });

  it("Doppler falha, Worker ok: exit 2 e o Worker foi atualizado mesmo assim", () => {
    const h = harness({ dopplerFail: true });
    assert.equal(h.code, 2);
    assert.equal(h.puts.length, 2);
    assert.match(h.errs.join("\n"), /Doppler NÃO recebeu/);
  });

  it("Worker falha, Doppler ok: exit 3, o outro secret ainda sobe e a mensagem aponta o que falhou", () => {
    const h = harness({ putFail: "LINKEDIN_ACCESS_TOKEN", listNames: ["LINKEDIN_AUTHOR_URN"] });
    assert.equal(h.code, 3);
    assert.equal(h.puts.length, 2);
    assert.match(h.errs.join("\n"), /falhou o put de LINKEDIN_ACCESS_TOKEN/);
    assert.match(h.logs.join("\n"), /Doppler: /);
  });

  it("as duas falham: exit 4", () => {
    assert.equal(harness({ dopplerFail: true, putFail: "LINKEDIN_AUTHOR_URN" }).code, 4);
  });

  it("put ok mas secret ausente na conferência: exit 3", () => {
    const h = harness({ listNames: ["LINKEDIN_ACCESS_TOKEN"] });
    assert.equal(h.code, 3);
    assert.match(h.errs.join("\n"), /ausentes na lista do Worker: LINKEDIN_AUTHOR_URN/);
  });

  it("conferência indisponível não vira sucesso", () => {
    const h = harness({ listFail: true });
    assert.equal(h.code, 3);
    assert.match(h.errs.join("\n"), /conferência falhou: sem rede/);
  });

  it("nenhuma mensagem imprime o valor do token", () => {
    const h = harness({ dopplerFail: true, putFail: "LINKEDIN_ACCESS_TOKEN" });
    assert.ok(![...h.logs, ...h.errs].join("\n").includes("tok-secreto"));
  });

  it("--skip-worker não chama o Worker e avisa", () => {
    const logs: string[] = [];
    let called = false;
    let env = "";
    const code = persistEverywhere({
      secrets: SECRETS, dopplerSet: () => ({ ok: true }), envPath: "e", readEnv: () => env || null, writeEnv: (_p, c) => { env = c; },
      workerPut: () => { called = true; return { ok: true }; },
      workerList: () => { called = true; return { ok: true, names: [] }; },
      skipWorker: true, log: (m) => logs.push(m), err: () => {},
    });
    assert.equal(code, 0);
    assert.equal(called, false);
    assert.match(logs.join("\n"), /skip-worker/);
  });

  it("secret sem valor conta como falha sem chamar o wrangler", () => {
    let n = 0;
    const r = persistWorkerSecrets({ secrets: { LINKEDIN_ACCESS_TOKEN: "t" }, put: () => { n++; return { ok: true }; }, list: () => ({ ok: true, names: [] }) });
    assert.equal(r.ok, false);
    assert.equal(n, 1);
    assert.deepEqual(r.failed, ["LINKEDIN_AUTHOR_URN"]);
  });
});

describe("adaptadores do wrangler (#16112)", () => {
  it("put manda o valor só pelo stdin e nunca nos argumentos", () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const run: WranglerRun = (args, o) => { calls.push({ args, input: o.input }); return { status: 0, stdout: "", stderr: "" }; };
    assert.deepEqual(makeWorkerSecretPut(run)("LINKEDIN_ACCESS_TOKEN", "abc"), { ok: true });
    assert.deepEqual(calls[0].args, ["secret", "put", "LINKEDIN_ACCESS_TOKEN", "--name", "diaria-linkedin-cron"]);
    assert.equal(calls[0].input, "abc\n");
  });

  it("put com exit != 0 devolve o stderr", () => {
    const run: WranglerRun = () => ({ status: 1, stdout: "", stderr: "not logged in" });
    assert.deepEqual(makeWorkerSecretPut(run)("X", "v"), { ok: false, error: "not logged in" });
  });

  it("list tolera banner antes do JSON e rejeita lixo", () => {
    const ok: WranglerRun = () => ({ status: 0, stdout: 'banner\n[{"name":"A","type":"secret_text"}]', stderr: "" });
    assert.deepEqual(makeWorkerSecretList(ok)(), { ok: true, names: ["A"] });
    const bad: WranglerRun = () => ({ status: 0, stdout: "nada", stderr: "" });
    assert.equal(makeWorkerSecretList(bad)().ok, false);
  });
});

describe("alarme de vencimento traz o comando exato (#16112)", () => {
  it("LINKEDIN_TOKEN_EXPIRES_AT: corpo cita o comando de um passo só", () => {
    const f = evaluateDopplerExpiries({ LINKEDIN_TOKEN_EXPIRES_AT: "2026-12-30T00:00:00Z" }, new Date("2026-12-22T00:00:00Z"));
    assert.equal(f.length, 1);
    assert.match(f[0].body, /npx tsx scripts\/linkedin-page-oauth\.ts/);
    assert.match(f[0].body, /linkedin-cron/);
  });

  it("outro campo segue com o texto genérico", () => {
    const f = evaluateDopplerExpiries({ FOO_EXPIRES_AT: "2026-12-30T00:00:00Z" }, new Date("2026-12-22T00:00:00Z"));
    assert.doesNotMatch(f[0].body, /linkedin-page-oauth/);
  });
});

describe("refresh_token na troca do código: só presença e validade, nunca o valor (#16112)", () => {
  const exchange = (body: unknown) => {
    const f: FetchFn = async () => new Response(JSON.stringify(body), { status: 200 });
    return exchangeCodeForToken(f, { code: "c", clientId: "i", clientSecret: "s", requiredScope: "w_organization_social" });
  };
  const base = { access_token: "AT-secreto", expires_in: 5184000, scope: "w_organization_social" };

  it("veio: registra presença e validade, e a mensagem aponta a #16245 sem o valor", async () => {
    const t = await exchange({ ...base, refresh_token: "RT-secreto", refresh_token_expires_in: 31536000 });
    assert.equal(t.hasRefreshToken, true);
    assert.equal(t.refreshTokenExpiresInSec, 31536000);
    assert.ok(!JSON.stringify(t).includes("RT-secreto"));
    const msg = describeRefreshToken(t);
    assert.match(msg, /TROUXE refresh_token/);
    assert.match(msg, /365 dia/);
    assert.match(msg, /#16245/);
    assert.ok(!msg.includes("RT-secreto"));
  });

  it("não veio: mensagem diz que segue manual", async () => {
    const t = await exchange(base);
    assert.equal(t.hasRefreshToken, false);
    assert.match(describeRefreshToken(t), /NÃO trouxe refresh_token/);
  });

  it("veio sem validade: diz que não foi informada", () => {
    assert.match(describeRefreshToken({ hasRefreshToken: true }), /não informada/);
  });
});
