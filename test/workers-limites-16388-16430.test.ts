/**
 * #16430: redirecionamento de `*.workers.dev` mantém o host canônico.
 * #16388: limite por IP no poll, `/health` sem a fila para anônimo, teto e
 * token mínimo no onboarding-form e alarme do teto de links mágicos.
 * (linkedin-cron: workers/linkedin-cron/test/{health-16388,make-webhook-auth}.test.ts.)
 */
import { registerThenReadExtra } from "../scripts/worker-dlq-alarm.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveWorkersDevRedirect } from "../scripts/lib/shared/workers-dev-redirect.ts";
import poll, { isIpRateLimited, scoreMonthSlugs, VOTE_RATE_LIMIT_PER_MIN, type Env as PollEnv } from "../workers/poll/src/index.ts";
import { MAGIC_LINK_GLOBAL_DAILY_LIMIT } from "../workers/poll/src/magic-link.ts";
import { signSetName } from "../workers/poll/src/setname-sig.ts";
import form, { FORM_SUBMIT_MAX_BYTES, type Env as FormEnv } from "../workers/onboarding-form/src/index.ts";
import { isAuthorizedResponsesRequest } from "../scripts/lib/onboarding-form-contract.ts";
import {
  buildMagicLinkLimitFindings,
  MAGIC_LINK_DAILY_LIMIT,
  magicLinkGlobalKey,
  MagicLinkAlarmError,
} from "../scripts/lib/magic-link-limit-alarm.ts";
import { makeTrackedKv } from "./_helpers/make-tracked-kv.ts";

describe("redirecionamento de workers.dev (#16430)", () => {
  const paths = ["//example.com/x", "///example.com", "/\\example.com/x", "\\\\example.com", "/%2F%2Fexample.com", "/%5Cexample.com", "//user@example.com:8080/x?u=//example.org"];
  for (const path of paths) {
    it(`mantém o host canônico: ${path}`, () => {
      const d = resolveWorkersDevRedirect(`https://livros.diaria.workers.dev${path}`, "livros.diar.ia.br");
      assert.equal(d.shouldRedirect, true);
      assert.equal(new URL(d.location!).host, "livros.diar.ia.br");
      assert.equal(new URL(d.location!).protocol, "https:");
    });
  }
});

const HOST = "https://poll.example.com";
const EMAIL = "leitor@example.com";
const ip = (path: string, method = "GET") => new Request(`${HOST}${path}`, { method, headers: { "CF-Connecting-IP": "203.0.113.7" } });
const pollEnv = (kv: ReturnType<typeof makeTrackedKv>) =>
  ({ POLL: kv, POLL_SECRET: "poll-secret", ADMIN_SECRET: "admin-secret", ALLOWED_ORIGINS: "*" }) as unknown as PollEnv;

/** Contador cheio nos minutos ao redor de agora (o teste pode virar o minuto). */
function full(route: "vote" | "setname"): Record<string, string> {
  const minute = Math.floor(Date.now() / 60_000);
  return Object.fromEntries([minute, minute + 1].map((m) => [`rl:${route}:203.0.113.7:${m}`, String(VOTE_RATE_LIMIT_PER_MIN)]));
}

describe("poll: limite por IP (#16388)", () => {
  for (const [route, path, method] of [
    ["vote", `/vote?email=${EMAIL}&edition=261223&choice=A`, "GET"],
    ["vote", `/vote/261223/A?email=${EMAIL}`, "GET"],
    ["setname", `/set-name?email=${EMAIL}&name=Ana&sig=x`, "POST"],
  ] as const) {
    it(`429 acima do limite sem gravar: ${method} ${path}`, async () => {
      const seed = full(route);
      const kv = makeTrackedKv(seed);
      let puts = 0;
      const put = kv.put.bind(kv);
      kv.put = (async (...args: Parameters<typeof put>) => { puts++; return put(...args); }) as typeof kv.put;
      const res = await poll.fetch(ip(path, method), pollEnv(kv));
      assert.equal(res.status, 429);
      assert.equal(res.headers.get("Retry-After"), "60");
      assert.equal(puts, 0);
    });
  }

  it("60 passam, o 61º não, e o minuto seguinte zera", async () => {
    const kv = makeTrackedKv() as unknown as KVNamespace;
    const now = 1_800_000_000_000;
    for (let i = 0; i < 60; i++) assert.equal(await isIpRateLimited(ip("/vote"), kv, "vote", now), false);
    assert.equal(await isIpRateLimited(ip("/vote"), kv, "vote", now), true);
    assert.equal(await isIpRateLimited(ip("/vote"), kv, "vote", now + 60_000), false);
  });

  it("rajada com o KV recusando a escrita (1 por segundo por chave) ainda para no 61º", async () => {
    const kv = { get: async () => null, put: async () => { throw new Error("KV PUT failed: 429"); } } as unknown as KVNamespace;
    const now = 1_900_000_000_000;
    for (let i = 0; i < 60; i++) assert.equal(await isIpRateLimited(ip("/vote"), kv, "vote", now), false);
    assert.equal(await isIpRateLimited(ip("/vote"), kv, "vote", now), true);
  });

  it("KV falhando ou sem IP: passa", async () => {
    const broken = { get: async () => { throw new Error("kv"); } } as unknown as KVNamespace;
    assert.equal(await isIpRateLimited(ip("/vote"), broken, "vote"), false);
    assert.equal(await isIpRateLimited(new Request(`${HOST}/vote`), broken, "vote"), false);
  });

  it("/set-name atualiza os meses lendo por nome, sem listar score-by-month", async () => {
    const entry = JSON.stringify({ total: 1, correct: 0, last_edition: "260101", nickname: null });
    const kv = makeTrackedKv({
      [`score:${EMAIL}`]: JSON.stringify({ total: 1, correct: 0, streak: 0, last_edition: "261220", nickname: null }),
      [`score-by-month:2025-11:${EMAIL}`]: entry,
      [`score-by-month:2026-12:${EMAIL}`]: entry,
    });
    const listed: string[] = [];
    const list = kv.list.bind(kv);
    kv.list = (async (opts?: { prefix?: string }) => { listed.push(opts?.prefix ?? ""); return list(opts as never); }) as typeof kv.list;
    const sig = await signSetName("poll-secret", "diaria", EMAIL, "proven");
    const res = await poll.fetch(ip(`/set-name?email=${EMAIL}&name=Ana&sig=${encodeURIComponent(sig)}`, "POST"), pollEnv(kv));
    assert.equal(res.status, 302);
    for (const slug of ["2025-11", "2026-12"]) {
      assert.equal(JSON.parse((await kv.get(`score-by-month:${slug}:${EMAIL}`))!).nickname, "Ana", slug);
    }
    assert.deepEqual(listed.filter((p) => p.startsWith("score-by-month:")), []);
  });

  it("scoreMonthSlugs vai de 2024-01 até 2 meses à frente, sem buraco", () => {
    const slugs = scoreMonthSlugs(new Date("2026-12-15T00:00:00Z"));
    assert.equal(slugs[0], "2024-01");
    assert.equal(slugs.at(-1), "2027-02");
    assert.equal(new Set(slugs).size, 38);
  });
});

describe("onboarding-form (#16388)", () => {
  const env = {
    ONBOARDING_FORM: { get: async () => assert.fail("não lê KV"), put: async () => assert.fail("não grava KV") },
    ONBOARDING_FORM_LINK_SECRET: "segredo-de-teste-com-mais-de-32-caracteres",
    RESPONSES_TOKEN: "curto",
  } as unknown as FormEnv;
  const post = (body: BodyInit, extra: Record<string, string> = {}) =>
    new Request("https://f.example.com/enviar", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...extra }, body });

  it("corpo de 1 MB sem assinatura dá 413", async () => {
    const res = await form.fetch(post(`email=a%40example.com&x=${"a".repeat(1024 * 1024)}`), env);
    assert.equal(res.status, 413);
  });

  it("content-length declarado acima do teto dá 413 sem ler o corpo", async () => {
    const res = await form.fetch(post("a=1", { "content-length": String(FORM_SUBMIT_MAX_BYTES + 1) }), env);
    assert.equal(res.status, 413);
  });

  it("corpo pequeno sem assinatura segue dando 403", async () => {
    const res = await form.fetch(post("email=a%40example.com"), env);
    assert.equal(res.status, 403);
  });

  it("token com menos de 24 caracteres é recusado, com motivo na resposta", async () => {
    assert.equal(isAuthorizedResponsesRequest("Bearer x", "x"), false);
    assert.equal(isAuthorizedResponsesRequest(`Bearer ${"t".repeat(23)}`, "t".repeat(23)), false);
    assert.equal(isAuthorizedResponsesRequest(`Bearer ${"t".repeat(24)}`, "t".repeat(24)), true);
    const res = await form.fetch(new Request("https://f.example.com/api/respostas", { headers: { authorization: "Bearer curto" } }), env);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "responses_token_too_short", min_length: 24 });
  });
});

describe("alarme do teto de links mágicos (#16388)", () => {
  const now = new Date("2026-12-23T03:00:00Z");

  it("o limite espelhado é o do Worker", () => {
    assert.equal(MAGIC_LINK_DAILY_LIMIT, MAGIC_LINK_GLOBAL_DAILY_LIMIT);
  });

  it("acusa o dia (ontem ou hoje) que atingiu o teto", () => {
    const found = buildMagicLinkLimitFindings((k) => (k === magicLinkGlobalKey("2026-12-22") ? "50" : null), now);
    assert.deepEqual(found.map((f) => f.fingerprint), ["magiclink-global-limit:2026-12-22"]);
  });

  it("abaixo do teto ou sem contador: nada; falha de leitura propaga", () => {
    assert.deepEqual(buildMagicLinkLimitFindings(() => "49", now), []);
    assert.deepEqual(buildMagicLinkLimitFindings(() => null, now), []);
    assert.throws(() => buildMagicLinkLimitFindings(() => { throw new Error("leitura"); }, now));
  });

  it("contador não numérico lança em vez de ler como abaixo do teto (#16503)", () => {
    for (const bad of ["abc", "", "  ", "50x", "NaN"]) {
      assert.throws(() => buildMagicLinkLimitFindings(() => bad, now), /não numérico/, JSON.stringify(bad));
    }
  });

  it("um dia ruim não impede o achado do outro, e o erro ainda sobe (#16503)", () => {
    const [yesterday, today] = ["2026-12-22", "2026-12-23"];
    const fail = (): never => {
      throw new Error("leitura");
    };
    for (const [bad, good] of [[yesterday, today], [today, yesterday]]) {
      for (const [ruim, message] of [[() => "abc", /não numérico/], [fail, /leitura/]] as const) {
        const get = (k: string) => (k === magicLinkGlobalKey(bad) ? ruim() : "50");
        assert.throws(() => buildMagicLinkLimitFindings(get, now), (e: unknown) => {
          assert.ok(e instanceof MagicLinkAlarmError);
          assert.match(e.message, message);
          assert.deepEqual(e.findings.map((f) => f.fingerprint), [`magiclink-global-limit:${good}`]);
          return true;
        });
      }
    }
  });
});

describe("worker-dlq-alarm: DLQ registrada antes de ler o KV (#16388)", () => {
  const dlq = [{ fingerprint: "dlq" }] as never[];
  it("falha de leitura do KV não cala a DLQ", () => {
    const log: string[] = [];
    const ok = registerThenReadExtra(
      dlq,
      () => {
        log.push("kv");
        throw new Error("timeout");
      },
      (f) => (log.push(`registro:${f.length}`), true),
    );
    assert.equal(ok, false);
    assert.deepEqual(log, ["registro:1", "kv"]);
  });
  it("leitura parcial: registra os achados válidos e devolve false (#16503)", () => {
    const seen: unknown[] = [];
    const extra = [{ fingerprint: "magic" }] as never[];
    const ok = registerThenReadExtra(
      dlq,
      () => {
        throw new MagicLinkAlarmError("contador inválido", extra);
      },
      (f) => (seen.push(f), true),
    );
    assert.equal(ok, false);
    assert.deepEqual(seen, [dlq, extra]);
  });
  it("achado do KV é registrado depois", () => {
    const seen: unknown[] = [];
    const extra = [{ fingerprint: "magic" }] as never[];
    assert.equal(registerThenReadExtra(dlq, () => extra, (f) => (seen.push(f), true)), true);
    assert.deepEqual(seen, [dlq, extra]);
  });
});
