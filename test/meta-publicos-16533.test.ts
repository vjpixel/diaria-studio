/**
 * meta-publicos-16533.test.ts (#16533) — públicos de lista da Meta. Só `fetch`
 * simulado, com o contrato de:
 *   remover  DELETE /{audience}/users, payload {schema: EMAIL_SHA256, data}
 *            https://developers.facebook.com/docs/marketing-api/audiences/guides/custom-audiences
 *            resposta audience_id/num_received/num_invalid_entries
 *            https://developers.facebook.com/docs/marketing-api/reference/custom-audience/users/
 *   listar   GET /act_{id}/customaudiences → {data, paging}
 *            https://developers.facebook.com/docs/marketing-api/reference/ad-account/customaudiences/
 *   subtype  https://developers.facebook.com/docs/marketing-api/reference/custom-audience/
 *   erros    200/1870090 termos não aceitos, 80003 limite (páginas acima)
 */

import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeCancelados, main, type StoreRow } from "../scripts/meta-publicos-remove-cancelados.ts";
import { BREVO_OUT_OF_LIST_STATUS } from "../scripts/lib/brevo-subscribers-ingest.ts";
import { ensureSubscriber, openDiariaSubscribersDb, upsertSubscription } from "../scripts/lib/diaria-subscribers-db.ts";
import { runMetaPublicos, type RemoteCtx } from "../scripts/lib/lgpd-remote.ts";
import { metaEmailHash, readMetaPublicosConfig, resolveListAudiences } from "../scripts/lib/meta-publicos.ts";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";
import { META_ADS_GRAPH_VERSION } from "../scripts/lib/shared/meta-graph.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const SAIU = "saiu@example.com";
const FICA = "fica@example.com";

interface Sim {
  audiences: { id: string; subtype?: string }[];
  deletes: { id: string; schema: string; data: string[] }[];
  methods: string[];
  deleteError?: { status: number; code: number; subcode?: number; message: string };
  listError?: boolean;
  invalid?: number;
  /** `num_received` devolvido: número fixo, ou `null` para resposta sem o campo. */
  received?: number | null;
  /** Segunda página da listagem. */
  page2?: { id: string; subtype: string }[];
  nextUrl?: string;
  urls?: string[];
}

const newSim = (over: Partial<Sim> = {}): Sim => ({
  audiences: [{ id: "111", subtype: "CUSTOM" }, { id: "222", subtype: "WEBSITE" }, { id: "333", subtype: "LOOKALIKE" }],
  deletes: [],
  methods: [],
  ...over,
});

function fakeFetch(sim: Sim): typeof fetch {
  return (async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    sim.methods.push(method);
    (sim.urls ??= []).push(url.toString());
    assert.ok(url.pathname.startsWith(`/${META_ADS_GRAPH_VERSION}/`), "versão compartilhada da Marketing API");
    assert.equal(url.host, "graph.facebook.com");
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (method === "GET") {
      assert.match(url.pathname, /\/act_\d+\/customaudiences$/);
      if (sim.listError) return json({ error: { code: 1, message: "fora do ar" } }, 500);
      if (url.searchParams.get("after")) return json({ data: sim.page2, paging: {} });
      const next = sim.nextUrl ?? (sim.page2 ? `https://graph.facebook.com/${META_ADS_GRAPH_VERSION}/act_1/customaudiences?after=c1&access_token=tok-fake` : undefined);
      return json({ data: sim.audiences, paging: next ? { next } : {} });
    }
    assert.equal(method, "DELETE");
    const id = /\/(\d+)\/users$/.exec(url.pathname)![1];
    const form = new URLSearchParams(String(init.body));
    const payload = JSON.parse(form.get("payload")!) as { schema: string; data: string[] };
    assert.equal(form.get("access_token"), "tok-fake");
    if (sim.deleteError) {
      const { status, code, subcode, message } = sim.deleteError;
      return json({ error: { code, error_subcode: subcode, message } }, status);
    }
    sim.deletes.push({ id, ...payload });
    const received = sim.received === undefined ? payload.data.length : sim.received;
    return json({ audience_id: id, ...(received === null ? {} : { num_received: received }), num_invalid_entries: sim.invalid ?? 0 });
  }) as typeof fetch;
}

describe("normalização e públicos de lista", () => {
  it("hash = SHA-256 do e-mail sem espaços e em minúsculas", () => {
    assert.equal(metaEmailHash("  Saiu@Example.COM "), sha(SAIU));
  });

  it("só lista enviada entra; origem desconhecida vira pendência; id de config entra", async () => {
    const sim = newSim({ audiences: [{ id: "111", subtype: "CUSTOM" }, { id: "222", subtype: "WEBSITE" }, { id: "444" }] });
    const got = await resolveListAudiences({ accountId: "1", token: "tok-fake", configIds: ["999"], fetchImpl: fakeFetch(sim) });
    assert.deepEqual(got.ids.sort(), ["111", "999"]);
    assert.equal(got.pending.length, 1);
    assert.match(got.pending[0].detail, /444/);
  });

  it("falha ao listar é pendência, não lista vazia", async () => {
    const got = await resolveListAudiences({ accountId: "1", token: "tok-fake", configIds: [], fetchImpl: fakeFetch(newSim({ listError: true })) });
    assert.equal(got.pending.length, 1);
    assert.equal(got.pending[0].manual, false);
  });

  it("id mal escrito na configuração lança; o padrão vem desligado", () => {
    const dir = mkdtempSync(join(tmpdir(), "meta-cfg-16533-"));
    const path = join(dir, "c.json");
    writeFileSync(path, JSON.stringify({ meta_ads: { publicos_lista: [123] } }));
    assert.throws(() => readMetaPublicosConfig(path), /publicos_lista/);
    writeFileSync(path, JSON.stringify({ meta_ads: {} }));
    assert.equal(readMetaPublicosConfig(path).removeCancelled, false);
    rmSync(dir, { recursive: true, force: true });
    // Decisão do editor de 23/12/2026 (#16533): quem cancela sai das listas.
    assert.equal(readMetaPublicosConfig("platform.config.json").removeCancelled, true);
  });

  it("a task diária tem o passo, com --write", () => {
    const step = SCHEDULED_TASKS.find((t) => t.name === "Diaria-Kit-Roster-Ingest")!.steps.at(-1)!;
    assert.equal(step.script, "scripts/meta-publicos-remove-cancelados.ts");
    assert.deepEqual(step.args, ["--write"]);
  });
});

describe("paginação, versão descontinuada e ids ignorados", () => {
  const list = (sim: Sim, ignoredIds: string[] = []) =>
    resolveListAudiences({ accountId: "1", token: "tok-fake", configIds: [], ignoredIds, fetchImpl: fakeFetch(sim) });

  it("lê a página seguinte, sem levar o token na URL", async () => {
    const sim = newSim({ page2: [{ id: "555", subtype: "CUSTOM" }] });
    assert.deepEqual((await list(sim)).ids, ["111", "555"]);
    assert.ok(!sim.urls![1].includes("tok-fake"));
  });

  it("paging.next de outro host vira pendência, sem chamada", async () => {
    const sim = newSim({ nextUrl: "https://example.com/x" });
    assert.equal((await list(sim)).pending.length, 1);
    assert.equal(sim.methods.length, 1);
  });

  it("id ignorado não é pendência nem recebe remoção; repetido nas duas listas lança", async () => {
    const got = await list(newSim({ audiences: [{ id: "111", subtype: "CUSTOM" }, { id: "444", subtype: "MULTI_DATA" }] }), ["111", "444"]);
    assert.deepEqual(got, { ids: [], pending: [] });
    const dir = mkdtempSync(join(tmpdir(), "meta-cfg2-16533-"));
    const path = join(dir, "c.json");
    writeFileSync(path, JSON.stringify({ meta_ads: { publicos_ignorados: ["9"] } }));
    assert.deepEqual(readMetaPublicosConfig(path).ignoredIds, ["9"]);
    writeFileSync(path, JSON.stringify({ meta_ads: { publicos_lista: ["9"], publicos_ignorados: ["9"] } }));
    assert.throws(() => readMetaPublicosConfig(path), /publicos_ignorados/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("passo do pedido de exclusão", () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });
  const ctx = (execute: boolean, env: NodeJS.ProcessEnv = { FB_ACCESS_TOKEN_PERMANENTE: "tok-fake" }): RemoteCtx => ({
    subject: { emails: new Set([SAIU]), kitIds: new Set(), keys: new Set([SAIU]), kitCancelledNow: new Set(), token: () => "x" },
    execute,
    env,
  });
  const run = (sim: Sim, execute = true) => {
    globalThis.fetch = fakeFetch(sim);
    return runMetaPublicos(ctx(execute));
  };

  it("remove o hash certo só dos públicos de lista e diz que os de pixel expiram", async () => {
    const sim = newSim();
    const result = await run(sim);
    assert.equal(result.status, "ok");
    assert.deepEqual(sim.deletes, [{ id: "111", schema: "EMAIL_SHA256", data: [sha(SAIU)] }]);
    assert.match(result.detail, /expiram/);
    assert.ok(!result.detail.includes(SAIU));
  });

  it("dry-run não remove", async () => {
    const sim = newSim();
    await run(sim, false);
    assert.deepEqual(sim.methods, ["GET"]);
  });

  it("sem token: passo manual, nunca completo", async () => {
    const result = await runMetaPublicos(ctx(true, {}));
    assert.equal(result.status, "conferir");
    assert.match(result.detail, /PASSO MANUAL/);
    assert.ok(!result.detail.includes("ANTES do --execute"));
    assert.match((await runMetaPublicos(ctx(false, {}))).detail, /ANTES do --execute/);
  });

  it("recusa só na execução: com token de escrita é falha; sem ele, passo manual", async () => {
    const refused = { deleteError: { status: 400, code: 200, subcode: 1870090, message: "terms" } };
    const terms = await run(newSim(refused));
    assert.equal(terms.status, "falhou");
    assert.match(terms.detail, /200\/1870090.*PASSO MANUAL/);
    assert.ok(!terms.detail.includes("ANTES do --execute"));
    globalThis.fetch = fakeFetch(newSim(refused));
    const readOnly = await runMetaPublicos(ctx(true, { META_ADS_ACCESS_TOKEN: "tok-fake" }));
    assert.equal(readOnly.status, "conferir");
    assert.ok(!readOnly.detail.includes("ANTES do --execute"));
    const limit = await run(newSim({ deleteError: { status: 400, code: 80003, message: "too many" } }));
    assert.equal(limit.status, "falhou");
  });

  it("recebimento parcial falha; resposta sem num_received não é sucesso", async () => {
    assert.equal((await run(newSim({ received: 0 }))).status, "falhou");
    const semCampo = await run(newSim({ received: null }));
    assert.equal(semCampo.status, "conferir");
    assert.match(semCampo.detail, /sem confirmação/);
  });

  it("versão descontinuada (2635) é passo manual", async () => {
    const result = await run(newSim({ deleteError: { status: 400, code: 2635, message: "deprecated" } }));
    assert.equal(result.status, "conferir");
  });

  it("2xx com entrada inválida e falha ao listar não passam por sucesso", async () => {
    assert.equal((await run(newSim({ invalid: 1 }))).status, "falhou");
    assert.equal((await run(newSim({ listError: true }))).status, "falhou");
  });
});

describe("quem cancelou", () => {
  const row = (subscriberId: number, email: string, platform: string, status: string): StoreRow => ({ subscriberId, email, platform, status });

  it("`fora_da_lista` da Brevo diária (#16557) não é cancelamento: ninguém sai dos públicos por isso", () => {
    const got = computeCancelados([row(1, "fora@example.com", "brevo_diaria", BREVO_OUT_OF_LIST_STATUS)], []);
    assert.equal(got.cancelled.size, 0);
    assert.equal(got.forgotten.size, 0);
  });

  it("cancelado sai; ativo, confirmação pendente e bounce não", () => {
    const got = computeCancelados(
      [row(1, "beehiiv-saiu@example.com", "beehiiv", "inactive"), row(2, "bounce@example.com", "kit", "bounced")],
      [
        { email_address: SAIU, state: "cancelled" },
        { email_address: FICA, state: "active" },
        { email_address: "pendente@example.com", state: "inactive" },
      ],
    );
    assert.deepEqual([...got.cancelled].sort(), [sha(SAIU), sha("beehiiv-saiu@example.com")].sort());
  });

  it("ativo em outro lugar, ou voltou no Kit depois do store, nunca é removido", () => {
    const got = computeCancelados(
      [
        row(1, FICA, "beehiiv", "inactive"),
        row(2, "brevo@example.com", "kit", "cancelled"),
        row(2, "brevo@example.com", "brevo_diaria", "active"),
        row(3, "a.b@gmail.com", "kit", "cancelled"),
      ],
      [{ email_address: FICA, state: "active" }, { email_address: "ab@gmail.com", state: "active" }],
    );
    assert.equal(got.cancelled.size, 0);
    assert.equal(got.vetoed, 3);
  });

  it("cancelou no Kit: o `active` que sobrou na Brevo depois da promoção não segura", () => {
    const got = computeCancelados([row(1, SAIU, "brevo_diaria", "active")], [{ email_address: SAIU, state: "cancelled" }]);
    assert.deepEqual([...got.cancelled], [sha(SAIU)]);
  });

  it("`bounced` no Kit não é cancelamento: a Brevo diária ativa segura", () => {
    const got = computeCancelados(
      [row(1, SAIU, "beehiiv", "inactive"), row(1, SAIU, "brevo_diaria", "active")],
      [{ email_address: SAIU, state: "bounced" }],
    );
    assert.equal(got.cancelled.size, 0);
  });

  it("`active` do Beehiiv (arquivo) não segura quem cancelou no Kit", () => {
    const got = computeCancelados([row(1, SAIU, "beehiiv", "active")], [{ email_address: SAIU, state: "cancelled" }]);
    assert.deepEqual([...got.cancelled], [sha(SAIU)]);
  });
});

describe("job de cancelados", () => {
  const dir = mkdtempSync(join(tmpdir(), "meta-pub-16533-"));
  const dbPath = join(dir, "s.db");
  const statePath = join(dir, "removidos.json");
  const db = openDiariaSubscribersDb(dbPath);
  upsertSubscription(db, ensureSubscriber(db, "kit", "1", SAIU), "kit", {
    status: "cancelled", enteredAt: null, exitedAt: null, source: null,
  });
  db.close();
  after(() => rmSync(dir, { recursive: true, force: true }));

  const run = async (sim: Sim, args: string[], state = "cancelled", over: Record<string, unknown> = {}) => {
    const lines: string[] = [];
    const code = await main(args, {
      env: { KIT_API_KEY: "k", FB_ACCESS_TOKEN_PERMANENTE: "tok-fake" },
      log: (l) => lines.push(l),
      dbPath,
      statePath,
      config: { listIds: [], removeCancelled: true },
      forgetGuard: { size: 0, isForgotten: () => false, tokenFor: () => "x" },
      listKit: async () => [{ email_address: SAIU, state }, { email_address: FICA, state: "active" }] as never,
      fetchImpl: fakeFetch(sim),
      ...over,
    });
    return { code, out: lines.join("\n") };
  };

  it("desligado: --write não chama nada", async () => {
    const sim = newSim();
    const { code, out } = await run(sim, ["--write"], "cancelled", { config: { listIds: [], removeCancelled: false } });
    assert.equal(code, 0);
    assert.match(out, /desligado/);
    assert.deepEqual(sim.methods, []);
  });

  it("simulação não remove nem grava", async () => {
    const sim = newSim();
    assert.equal((await run(sim, [])).code, 0);
    assert.deepEqual(sim.methods, ["GET"]);
    assert.equal(existsSync(statePath), false);
  });

  it("falha na remoção sai 1 e não marca como removido", async () => {
    const sim = newSim({ deleteError: { status: 500, code: 2650, message: "falhou" } });
    const { code, out } = await run(sim, ["--write"]);
    assert.equal(code, 1);
    assert.match(out, /FALHA/);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { "111": [] });
  });

  const lastPath = join(dir, "ultima-remocao.json");
  const at = (iso: string) => ({ now: () => new Date(iso) });
  beforeEach(() => rmSync(lastPath, { force: true }));
  const T0 = "2026-12-01T07:25:30.000Z";
  const seed = (last: unknown) => {
    writeFileSync(statePath, "{}");
    writeFileSync(lastPath, typeof last === "string" ? last : JSON.stringify(last));
  };

  it("intervalo: 6 dias pula e diz a próxima data; 7 age, mesmo segundos antes da hora", async () => {
    seed({ "111": T0 });
    const sim = newSim();
    const early = await run(sim, ["--write"], "cancelled", at("2026-12-07T07:25:00.000Z"));
    assert.equal(early.code, 0);
    assert.deepEqual(sim.deletes, []);
    assert.match(early.out, /111: 1 hash\(es\) aguardando.*2026-12-08/);
    assert.deepEqual(JSON.parse(readFileSync(lastPath, "utf8")), { "111": T0 });
    await run(sim, ["--write"], "cancelled", at("2026-12-08T07:25:00.000Z"));
    assert.equal(sim.deletes.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(lastPath, "utf8")), { "111": "2026-12-08T07:25:00.000Z" });
  });

  it("falha e resposta sem confirmação não contam para o intervalo", async () => {
    for (const over of [{ deleteError: { status: 500, code: 2650, message: "x" } }, { received: null }]) {
      writeFileSync(statePath, "{}");
      rmSync(lastPath, { force: true });
      assert.equal((await run(newSim(over), ["--write"], "cancelled", at(T0))).code, 1);
      const sim = newSim();
      await run(sim, ["--write"], "cancelled", at("2026-12-02T07:25:00.000Z"));
      assert.equal(sim.deletes.length, 1);
    }
  });

  it("--reenviar ignora o intervalo; se falhar, a rodada seguinte repete", async () => {
    writeFileSync(statePath, JSON.stringify({ "111": [sha(SAIU)] }));
    writeFileSync(lastPath, JSON.stringify({ "111": T0 }));
    const failing = newSim({ deleteError: { status: 500, code: 2650, message: "x" } });
    assert.equal((await run(failing, ["--write", "--reenviar"], "cancelled", at("2026-12-02T07:25:00.000Z"))).code, 1);
    assert.ok(failing.methods.includes("DELETE"));
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { "111": [] });
    const sim = newSim();
    await run(sim, ["--write"], "cancelled", at("2026-12-03T07:25:00.000Z"));
    assert.equal(sim.deletes.length, 1);
  });

  it("data ilegível ou no futuro: avisa e age", async () => {
    for (const last of ["{quebrado", { "111": "ontem" }, { "111": 5 }, { "111": "2027-01-01T00:00:00.000Z" }]) {
      seed(last);
      const sim = newSim();
      const { code, out } = await run(sim, ["--write"], "cancelled", at(T0));
      assert.equal(code, 0);
      assert.match(out, /AVISO/);
      assert.equal(sim.deletes.length, 1);
    }
  });

  it("remove uma vez, não repete, --reenviar repete; registro sem e-mail", async () => {
    writeFileSync(statePath, "{}");
    const sim = newSim();
    assert.equal((await run(sim, ["--write"])).code, 0);
    assert.equal((await run(sim, ["--write"])).code, 0);
    assert.deepEqual(sim.deletes, [{ id: "111", schema: "EMAIL_SHA256", data: [sha(SAIU)] }]);
    assert.ok(!readFileSync(statePath, "utf8").includes("@"));
    await run(sim, ["--write", "--reenviar"]);
    assert.equal(sim.deletes.length, 2);
  });

  it("voltou a assinar: avisa, sai do registro e um novo cancelamento remove de novo", async () => {
    const sim = newSim();
    const back = await run(sim, ["--write"], "active");
    assert.match(back.out, /voltaram a assinar/);
    assert.deepEqual(sim.deletes, []);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { "111": [] });
    await run(sim, ["--write"]);
    assert.equal(sim.deletes.length, 1);
  });

  it("resposta sem num_received não é registrada como removida", async () => {
    writeFileSync(statePath, "{}");
    const { code, out } = await run(newSim({ received: null }), ["--write"]);
    assert.equal(code, 1);
    assert.match(out, /sem confirmação/);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { "111": [] });
  });

  it("quem pediu exclusão é removido da Meta e o hash não é gravado", async () => {
    writeFileSync(statePath, JSON.stringify({ "111": [sha(SAIU)] }));
    const sim = newSim();
    const forgetGuard = { size: 1, isForgotten: (e: string) => e === SAIU, tokenFor: () => "x" };
    assert.equal((await run(sim, ["--write"], "cancelled", { forgetGuard })).code, 0);
    assert.deepEqual(sim.deletes.map((d) => d.data), [[sha(SAIU)]]);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { "111": [] });
  });

  it("Kit sem ninguém na base ou store ausente: não remove", async () => {
    const sim = newSim();
    assert.equal((await run(sim, ["--write"], "cancelled", { listKit: async () => [] })).code, 1);
    assert.equal((await run(sim, ["--write"], "cancelled", { dbPath: join(dir, "nao-existe.db") })).code, 1);
    assert.deepEqual(sim.methods, []);
  });

  it("origem de público desconhecida deixa a rodada incompleta", async () => {
    const sim = newSim({ audiences: [{ id: "444" }] });
    const { code, out } = await run(sim, ["--write"]);
    assert.equal(code, 1);
    assert.match(out, /PENDÊNCIA.*444/);
  });
});
