/**
 * lgpd-forget-16384.test.ts (#16384) — comando único de exclusão (LGPD).
 * Só fixtures em pasta temporária e `fetch` simulado. Contratos simulados:
 *   Kit v4   https://developers.kit.com/api-reference/subscribers/update-a-subscriber
 *            https://developers.kit.com/api-reference/subscribers/unsubscribe-subscriber
 *   Beehiiv  https://developers.beehiiv.com/api-reference/subscriptions/get-by-email
 *            https://developers.beehiiv.com/api-reference/subscriptions/delete
 *   Brevo    https://developers.brevo.com/reference/get-contact-info (e update-contact)
 *            (202 assíncrono acima de 10 campos, na doc de update-a-subscriber)
 *   KV REST  https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/keys/methods/list/
 *            https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/values/methods/get/
 *            https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/values/methods/update/
 *            https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/values/methods/delete/
 *   É IA?    `handleAdminPurgeScoreDo` em workers/poll/src/index.ts: corpo {email, brand, sig},
 *            sig = HMAC(ADMIN_SECRET, "purge-score-do:{brand}:{email}")
 */

import { after, before, describe, it } from "node:test";
import { createHmac } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../scripts/lgpd-forget.ts";
import { openClariceDb } from "../scripts/lib/clarice-db.ts";
import { ensureSubscriber, openDiariaSubscribersDb, recordEvent, upsertAttribute } from "../scripts/lib/diaria-subscribers-db.ts";
import {
  appendForgetRequest,
  FORGET_LEDGER_RELATIVE,
  emailsIn,
  loadForgetGuard,
  redactEmails,
  removeForgetRequest,
} from "../scripts/lib/lgpd-forget-ledger.ts";
import { rewriteFile, runRunLog, scrubText, type Subject } from "../scripts/lib/lgpd-local.ts";
import { insertBeehiivAliasIfMissing } from "../scripts/lib/beehiiv-subscribers-ingest.ts";
import { eleitorHash } from "../scripts/lib/shared/voto-tema-core.ts";
import { kvNamespaceId } from "../scripts/lib/lgpd-remote.ts";
import { LGPD_STORES } from "../scripts/lib/lgpd-stores.ts";
import { createOrUpdateSubscriber } from "../scripts/lib/kit-subscribers.ts";
import { computeContactsToIngest, ingestContactToBrevo } from "../scripts/sync-pending-to-brevo.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EMAIL = "leitora@example.com";
const OUTRA = "outra@example.com";

const planned = <T>(pick: (s: (typeof LGPD_STORES)[number]) => T[] | undefined) => new Set(LGPD_STORES.flatMap((s) => pick(s) ?? []));

// ── cobertura do plano ────────────────────────────────────────────────────

describe("o plano cobre todo store com e-mail", () => {
  const sources = (dir: string) =>
    readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && !f.includes("node_modules"))
      .map((f) => readFileSync(join(ROOT, dir, f), "utf8"));

  it("toda tabela SQLite com coluna de e-mail", () => {
    const tables = planned((s) => s.tables);
    const found: string[] = [];
    for (const src of [...sources("scripts"), ...sources("workers")]) {
      for (const m of src.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\s*\);/g)) {
        if (/^\s*\w*email\w*\s+(TEXT|VARCHAR)/im.test(m[2])) found.push(m[1]);
      }
    }
    assert.ok(found.length >= 3, `varredura vazia: ${found}`);
    assert.deepEqual(found.filter((t) => !tables.has(t)), []);
  });

  it("todo binding KV dos Workers, com o id lido do wrangler.toml", () => {
    const bindings = planned((s) => s.kv);
    const missing: string[] = [];
    for (const worker of readdirSync(join(ROOT, "workers"))) {
      const toml = join(ROOT, "workers", worker, "wrangler.toml");
      if (!existsSync(toml)) continue;
      for (const block of readFileSync(toml, "utf8").split(/^\s*\[\[?/m)) {
        const name = block.startsWith("kv_namespaces") ? /^\s*binding\s*=\s*"(\w+)"/m.exec(block)?.[1] : undefined;
        if (!name) continue;
        if (!bindings.has(name)) missing.push(`${worker}:${name}`);
        assert.match(kvNamespaceId(worker, name), /^[0-9a-f]{32}$/);
      }
    }
    assert.deepEqual(missing, []);
  });

  it("toda função que monta chave a partir de um e-mail é coberta pelo comando", () => {
    const remote = readFileSync(join(ROOT, "scripts/lib/lgpd-remote.ts"), "utf8");
    const names = new Set<string>();
    const dirs = ["scripts/lib", ...readdirSync(join(ROOT, "workers")).map((w) => `workers/${w}/src`)];
    for (const dir of dirs.filter((d) => existsSync(join(ROOT, d)))) {
      for (const src of sources(dir)) {
        for (const m of src.matchAll(/function (\w*(?:Key|Prefix|KeyFor\w*))\(([^)]*)\)/g)) {
          if (/email/i.test(m[2]) && m[1] !== "tokenKvKeys") names.add(m[1]);
        }
      }
    }
    assert.ok(names.size >= 12, `varredura vazia: ${[...names]}`);
    // Sem chamada direta: o que no comando cobre cada uma ("" = não grava o e-mail, expira).
    const covered: Record<string, string> = {
      formHistoryKey: "FORM_HISTORY_PREFIX",
      identifyMigratedKey: "identify-migrated-month:",
      identifyLinkedKey: "identifyLinkedKeys",
      pendingForKey: "pending-for:",
      archiveKeyForReset: "score-archive:",
      voteKey: "tema:vote:",
      k10EmailKey: "",
      emailVerifyCooldownKey: "",
      magicLinkRecipientKey: "",
    };
    assert.deepEqual([...names].filter((n) => !remote.includes(n in covered ? covered[n] : `${n}(`)), []);
  });

  it("toda conta de e-mail configurada no platform.config.json", () => {
    const env = planned((s) => s.env);
    const config = readFileSync(join(ROOT, "platform.config.json"), "utf8");
    const keys = [...config.matchAll(/"api_key_env":\s*"((?:KIT|BREVO)\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(keys.filter((k) => !env.has(k)), []);
  });
});

// ── execução ──────────────────────────────────────────────────────────────

interface Sim {
  calls: { method: string; url: string }[];
  kit: Map<string, { id: number; first_name: string | null; fields: Record<string, string>; state: string }>;
  kv: Map<string, string>;
  fail: Set<string>;
  brevoRejectsAttributes: boolean;
  /** Brevo responde 2xx e não grava. */
  brevoIgnoresWrites: boolean;
  brevo: Map<string, { listIds: number[]; attributes: Record<string, string>; emailBlacklisted: boolean }>;
  /** O cancelamento no Kit dispara o webhook, que grava o evento no KV. */
  webhook: boolean;
  beehiiv: boolean;
}

function install(sim: Sim): () => void {
  const real = globalThis.fetch;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    sim.calls.push({ method, url: url.toString() });
    const headers = new Headers(init.headers);
    if (url.host === "api.kit.com") {
      const account = headers.get("x-kit-api-key")!;
      const sub = sim.kit.get(account);
      if (url.pathname === "/v4/subscribers") {
        const hit = sub && url.searchParams.get("email_address") === EMAIL;
        return json({ subscribers: hit ? [{ ...sub, email_address: EMAIL }] : [] });
      }
      if (url.pathname.endsWith("/unsubscribe")) {
        sub!.state = "cancelled";
        if (sim.webhook) {
          const at = new Date().toISOString();
          sim.kv.set(`${kvNamespaceId("kit-events", "KIT_EVENTS")}|ev:${at}:${sub!.id}:unsubscribe:zz`, `{"email":"${EMAIL}"}`);
        }
        return new Response(null, { status: 204 });
      }
      if (method === "PUT") {
        const body = JSON.parse(String(init.body)) as { first_name: null; fields: Record<string, string> };
        sub!.first_name = body.first_name;
        Object.assign(sub!.fields, body.fields);
      }
      return json({ subscriber: { ...sub, email_address: EMAIL } });
    }
    if (url.host === "api.brevo.com") {
      const account = headers.get("api-key")!;
      if (sim.fail.has(account)) return json({ code: "bad", message: `contato ${EMAIL}` }, 400);
      const known = url.pathname.endsWith(encodeURIComponent(EMAIL));
      if (!known) return json({ message: "not found" }, 404);
      if (!sim.brevo.has(account)) sim.brevo.set(account, { listIds: [3], attributes: { NOME: "Fulana" }, emailBlacklisted: false });
      const contact = sim.brevo.get(account)!;
      if (method === "GET") return json(contact);
      const body = JSON.parse(String(init.body)) as { attributes?: Record<string, string>; emailBlacklisted?: boolean };
      if (sim.brevoRejectsAttributes && body.attributes) return json({ message: "recusado" }, 400);
      if (!sim.brevoIgnoresWrites) {
        Object.assign(contact.attributes, body.attributes ?? {});
        if (body.emailBlacklisted) contact.emailBlacklisted = true;
      }
      return new Response(null, { status: 204 });
    }
    if (url.host === "api.beehiiv.com") {
      if (method === "DELETE") {
        sim.beehiiv = false;
        return new Response(null, { status: 204 });
      }
      return sim.beehiiv && url.pathname.endsWith(encodeURIComponent(EMAIL))
        ? json({ data: { id: "sub_1" } })
        : json({ errors: [] }, 404);
    }
    if (url.host === "api.cloudflare.com") {
      const [, namespace, rest] = /namespaces\/([^/]+)\/(.*)$/.exec(url.pathname)!;
      if (rest === "keys") {
        const prefix = `${namespace}|${url.searchParams.get("prefix") ?? ""}`;
        const result = [...sim.kv.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ name: k.slice(namespace.length + 1) }));
        return json({ success: true, result, result_info: {} });
      }
      const key = `${namespace}|${decodeURIComponent(rest.slice("values/".length))}`;
      if (method === "DELETE") sim.kv.delete(key);
      if (method === "PUT") sim.kv.set(key, String(init.body));
      const value = sim.kv.get(key);
      return value === undefined && method === "GET" ? json({}, 404) : new Response(value ?? "");
    }
    throw new Error(`fetch não simulado: ${url.host}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

const ENV = {
  POLL_SECRET: "segredo-de-teste",
  ADMIN_SECRET: "admin-de-teste",
  KIT_API_KEY: "kit-diaria",
  KIT_CURSOS_API_KEY: "kit-cursos",
  BREVO_CLARICE_API_KEY: "brevo-clarice",
  BREVO_DIARIA_API_KEY: "brevo-diaria",
  BEEHIIV_API_KEY: "beehiiv",
  CLOUDFLARE_ACCOUNT_ID: "conta",
  CLOUDFLARE_API_TOKEN: "token",
};

const newSim = (): Sim => ({
  calls: [],
  kit: new Map([["kit-diaria", { id: 77, first_name: "Fulana", fields: { apoio_nivel: "amigo" }, state: "active" }]]),
  kv: new Map([
    [`${kvNamespaceId("poll", "POLL")}|vote:261101:${EMAIL}`, '{"choice":"A"}'],
    [`${kvNamespaceId("onboarding-form", "ONBOARDING_FORM")}|resp:${EMAIL}`, "{}"],
    [`${kvNamespaceId("kit-events", "KIT_EVENTS")}|ev:2026-11-01T00:00:00.000Z:77:click:ab`, "{}"],
    [`${kvNamespaceId("kit-events", "KIT_EVENTS")}|ev:2026-11-01T00:00:00.000Z:88:click:cd`, "{}"],
  ]),
  fail: new Set(),
  brevoRejectsAttributes: false,
  brevoIgnoresWrites: false,
  brevo: new Map(),
  webhook: true,
  beehiiv: true,
});

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "lgpd-16384-"));
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content, "utf8");
  };
  put("pending-reativacao/mv-verified.csv", `email\n${EMAIL}\n${OUTRA}\n`);
  put("brevo-diaria/contacts.json", JSON.stringify({ contacts: [{ email: EMAIL, status: "in_brevo" }, { email: OUTRA }] }, null, 2));
  put("brevo-diaria/sunset-log.jsonl.conflict1", `{"email":"${EMAIL}"}\n{"email":"${OUTRA}"}\n`);
  put("apoia-se/contacts.jsonl", `{"email":"${EMAIL}"}\n`);
  mkdirSync(join(dir, "clarice-subscribers"), { recursive: true });
  const clarice = openClariceDb(join(dir, "clarice-subscribers/clarice-users.db"));
  const insert = clarice.prepare("INSERT INTO clarice_users (email, name) VALUES (?, ?)");
  insert.run(EMAIL, "Fulana");
  insert.run(OUTRA, "Beltrana");
  clarice.close();
  mkdirSync(join(dir, "diaria-subscribers"), { recursive: true });
  const db = openDiariaSubscribersDb(join(dir, "diaria-subscribers/diaria-subscribers.db"));
  const id = ensureSubscriber(db, "kit", "77", EMAIL);
  upsertAttribute(db, id, "kit", "first_name", "Fulana");
  recordEvent(db, { subscriberId: id, platform: "kit", type: "sent", externalEventId: `${EMAIL}:1`, ts: "2026-11-01" });
  ensureSubscriber(db, "kit", "88", OUTRA);
  db.close();
  return dir;
}

function snapshot(dir: string): string {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => !/-(wal|shm)$/.test(f))
    .sort()
    .map((f) => {
      try {
        return `${f}:${readFileSync(join(dir, f)).toString("base64")}`;
      } catch {
        return f;
      }
    })
    .join("\n");
}

describe("comando de exclusão", () => {
  const dirs: string[] = [];
  let restore: () => void = () => {};
  const saved = { ledger: process.env.LGPD_FORGET_LEDGER_PATH, secret: process.env.POLL_SECRET, own: process.env.LGPD_FORGET_KEY };

  before(() => {
    process.env.POLL_SECRET = ENV.POLL_SECRET;
    delete process.env.LGPD_FORGET_KEY;
  });
  after(() => {
    restore();
    for (const [k, v] of [["LGPD_FORGET_LEDGER_PATH", saved.ledger], ["POLL_SECRET", saved.secret], ["LGPD_FORGET_KEY", saved.own]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  const receipts = mkdtempSync(join(tmpdir(), "lgpd-recibos-"));
  dirs.push(receipts);

  async function call(dir: string, sim: Sim, args: string[], input: string) {
    restore();
    restore = install(sim);
    process.env.LGPD_FORGET_LEDGER_PATH = join(dir, FORGET_LEDGER_RELATIVE);
    const lines: string[] = [];
    const code = await main(["--data-dir", dir, ...args], {
      input,
      env: ENV,
      receiptDir: receipts,
      log: (l) => lines.push(l),
      pollFetch: async (url, init) => {
        const body = JSON.parse(String(init?.body)) as { email: string; brand: string; sig: string };
        const sig = createHmac("sha256", ENV.ADMIN_SECRET).update(`purge-score-do:${body.brand}:${body.email}`).digest("hex");
        assert.ok(String(url).endsWith("/admin/purge-score-do") && body.sig === sig, "contrato do Worker");
        return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
      },
    });
    return { code, out: lines.join("\n") };
  }
  /** `--execute` faz antes o dry-run exigido. */
  async function run(dir: string, sim: Sim, args: string[] = []) {
    const input = `  ${EMAIL.toUpperCase()} \n${EMAIL}\n`;
    if (args.includes("--execute")) await call(dir, sim, [], input);
    return call(dir, sim, args, input);
  }
  const make = () => {
    delete process.env.LGPD_FORGET_LEDGER_PATH; // o da pasta anterior pode estar quebrado
    const d = fixture();
    dirs.push(d);
    return d;
  };

  it("dry-run só lê: nenhum arquivo muda e só há GET", async () => {
    const dir = make();
    const sim = newSim();
    const before = snapshot(dir);
    const kv = [...sim.kv];
    const { code, out } = await run(dir, sim);
    assert.equal(code, 0, out);
    assert.deepEqual(sim.calls.filter((c) => c.method !== "GET"), []);
    assert.equal(snapshot(dir), before);
    assert.deepEqual([...sim.kv], kv);
    assert.ok(!out.includes(EMAIL) && !out.toLowerCase().includes("leitora"), out);
  });

  it("execução trata os stores, não vaza o e-mail e repetir é seguro", async () => {
    const dir = make();
    const sim = newSim();
    const { code, out } = await run(dir, sim, ["--execute"]);
    assert.equal(code, 0, out);
    assert.ok(!out.includes("leitora"), out);
    assert.deepEqual(sim.kit.get("kit-diaria"), { id: 77, first_name: null, fields: { apoio_nivel: "" }, state: "cancelled" });
    assert.equal(sim.beehiiv, false);
    // O evento que o webhook gravou durante o próprio cancelamento também sai.
    assert.deepEqual([...sim.kv.keys()].map((k) => k.split("|")[1]), ["ev:2026-11-01T00:00:00.000Z:88:click:cd"]);
    for (const file of ["pending-reativacao/mv-verified.csv", "brevo-diaria/contacts.json", "brevo-diaria/sunset-log.jsonl.conflict1"]) {
      const text = readFileSync(join(dir, file), "utf8");
      assert.ok(!text.includes(EMAIL) && text.includes(OUTRA), `${file}: ${text}`);
    }
    assert.ok(readFileSync(join(dir, "apoia-se/contacts.jsonl"), "utf8").includes(EMAIL), "retido");
    assert.ok(!readFileSync(join(dir, "diaria-subscribers/diaria-subscribers.db")).includes(EMAIL));
    const ledger = readFileSync(join(dir, FORGET_LEDGER_RELATIVE), "utf8");
    assert.ok(!ledger.includes("@"), ledger);
    const again = await run(dir, sim, ["--execute"]);
    assert.equal(again.code, 0, again.out);
    assert.equal(readFileSync(join(dir, FORGET_LEDGER_RELATIVE), "utf8"), ledger);
  });

  it("reimportação depois da exclusão não recria o contato", async () => {
    const dir = make();
    const sim = newSim();
    await run(dir, sim, ["--execute"]);
    const before = sim.calls.length;
    await assert.rejects(createOrUpdateSubscriber({ email_address: EMAIL }, { apiKey: "kit-diaria" }), /pediu exclusão/);
    await assert.rejects(ingestContactToBrevo("brevo-diaria", 1, EMAIL), /pediu exclusão/);
    assert.equal(sim.calls.length, before, "nenhuma chamada de rede");
    const pending = [{ id: "a", email: EMAIL }, { id: "b", email: OUTRA }] as Parameters<typeof computeContactsToIngest>[0];
    assert.deepEqual(computeContactsToIngest(pending, { contacts: [] }).map((c) => c.email), [OUTRA]);
    const db = openDiariaSubscribersDb(join(dir, "diaria-subscribers/diaria-subscribers.db"));
    try {
      const id = ensureSubscriber(db, "kit", null, EMAIL);
      upsertAttribute(db, id, "kit", "first_name", "Fulana");
      recordEvent(db, { subscriberId: id, platform: "kit", type: "sent", externalEventId: `${EMAIL}:2`, ts: "2026-11-02" });
      // O alias do ingest da Beehiiv não passa por ensureSubscriber.
      insertBeehiivAliasIfMissing(db, id, "sub_9", EMAIL, "2026-11-02");
      const dump = JSON.stringify(
        ["identity_alias", "event", "subscriber_attribute"].map((t) => db.prepare(`SELECT * FROM ${t}`).all()),
      );
      assert.ok(!dump.includes(EMAIL) && !dump.includes("Fulana"), dump);
    } finally {
      db.close();
    }
  });

  it("falha remota sai 1, não impede os outros remotos e preserva os stores locais", async () => {
    const dir = make();
    const sim = newSim();
    sim.fail.add("brevo-diaria");
    const before = readFileSync(join(dir, "brevo-diaria/contacts.json"), "utf8");
    const { code, out } = await run(dir, sim, ["--execute"]);
    assert.equal(code, 1);
    assert.match(out, /\[falhou\] brevo-diaria/);
    assert.match(out, /\[ok\] beehiiv/);
    assert.match(out, /\[nao_verificado\] arquivos-data.*há falha remota/);
    assert.match(out, /variantes de endereço achadas nos stores locais: \d/);
    assert.equal(readFileSync(join(dir, "brevo-diaria/contacts.json"), "utf8"), before);
    assert.ok(!out.includes("leitora"), out);
    sim.fail.clear();
    assert.equal((await run(dir, sim, ["--execute"])).code, 0);
  });

  it("votação do tema, arquivo de placar e log de voto saem do KV", async () => {
    const sim = newSim();
    const poll = kvNamespaceId("poll", "POLL");
    const logId = createHmac("sha256", ENV.POLL_SECRET).update(`votelog:${EMAIL}`).digest("hex");
    const mine = [`tema:vote:2611:${EMAIL}`, `score-archive:2026-10:${EMAIL}`, `clarice:vote-log:2026-11:261101:${logId}`];
    for (const k of mine) sim.kv.set(`${poll}|${k}`, "{}");
    sim.kv.set(`${poll}|tema:vote:2611:${OUTRA}`, "{}");
    sim.kv.set(`${poll}|tema:ballot:2611`, JSON.stringify({ eleitores: [await eleitorHash(EMAIL), await eleitorHash(OUTRA)] }));
    const { code, out } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 0, out);
    for (const k of mine) assert.ok(!sim.kv.has(`${poll}|${k}`), k);
    assert.ok(sim.kv.has(`${poll}|tema:vote:2611:${OUTRA}`));
    assert.deepEqual(JSON.parse(sim.kv.get(`${poll}|tema:ballot:2611`)!).eleitores, [await eleitorHash(OUTRA)]);
  });

  it("cancelou agora e o evento do webhook não apareceu: pede nova rodada", async () => {
    const dir = make();
    const sim = newSim();
    sim.webhook = false;
    const first = await run(dir, sim, ["--execute"]);
    assert.equal(first.code, 1);
    assert.match(first.out, /\[nao_verificado\] kv-kit-events.*rode de novo/);
    assert.equal((await run(dir, sim, ["--execute"])).code, 0);
  });

  it(".gz é limpo e recomprimido; zip, xlsx e pdf saem como conferir (4)", async () => {
    const dir = make();
    const gz = join(dir, "clarice-subscribers/onda.csv.gz");
    writeFileSync(gz, gzipSync(`email\n${EMAIL}\n${OUTRA}\n`));
    assert.equal((await run(dir, newSim(), ["--execute"])).code, 0);
    assert.equal(gunzipSync(readFileSync(gz)).toString(), `email\n${OUTRA}\n`);
    writeFileSync(join(dir, "clarice-subscribers/lista.xlsx"), "x");
    const { code, out } = await run(dir, newSim(), ["--execute"]);
    assert.equal(code, 4, out);
    assert.match(out, /\[conferir\] arquivos-data.*lista\.xlsx/);
  });

  it("limpa a exportação do Stripe na raiz de data/ e não altera o run-log", async () => {
    const dir = make();
    const stripe = join(dir, "stripe-coupon-usage-2026-11-01.csv");
    writeFileSync(stripe, `customer_email\n${EMAIL}\n${OUTRA}\n`);
    const runLog = `{"msg":"envio para ${EMAIL}"}\n`;
    writeFileSync(join(dir, "run-log.jsonl"), runLog);
    const { code, out } = await run(dir, newSim(), ["--execute"]);
    assert.equal(code, 0, out);
    assert.equal(readFileSync(stripe, "utf8"), `customer_email\n${OUTRA}\n`);
    assert.equal(readFileSync(join(dir, "run-log.jsonl"), "utf8"), runLog);
    assert.match(out, /\[retido\] run-log.*aparece em 1 arquivo/);
    const subject: Subject = { emails: new Set([EMAIL]), kitIds: new Set(), keys: new Set([EMAIL]), kitCancelledNow: new Set(), token: () => "lgpd:x" };
    runRunLog(dir, subject, true, true);
    assert.ok(!readFileSync(join(dir, "run-log.jsonl"), "utf8").includes(EMAIL), "máscara ligada");
  });

  it("--execute exige o endereço duas vezes, iguais, e um dry-run recente", async () => {
    const dir = make();
    const sim = newSim();
    const twice = `${EMAIL}\n${EMAIL}`;
    assert.equal((await call(dir, sim, ["--execute"], twice)).code, 2, "sem dry-run");
    await call(dir, sim, [], EMAIL);
    assert.equal((await call(dir, sim, ["--execute"], EMAIL)).code, 2, "uma vez só");
    assert.equal((await call(dir, sim, ["--execute"], `${EMAIL}\nleitor@example.com`)).code, 2, "digitação diferente");
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    for (const f of readdirSync(receipts)) utimesSync(join(receipts, f), old, old);
    assert.equal((await call(dir, sim, ["--execute"], twice)).code, 2, "dry-run velho");
    assert.ok(!existsSync(join(dir, FORGET_LEDGER_RELATIVE)));
    assert.deepEqual(sim.calls.filter((c) => c.method !== "GET"), []);
  });

  it("evento atrasado do webhook: os stores locais esperam, e o id que só eles têm não se perde", async () => {
    const dir = make();
    const sim = newSim();
    sim.webhook = false;
    const db = join(dir, "diaria-subscribers/diaria-subscribers.db");
    const contacts = readFileSync(join(dir, "brevo-diaria/contacts.json"), "utf8");
    const first = await run(dir, sim, ["--execute"]);
    assert.equal(first.code, 1, first.out);
    assert.match(first.out, /\[nao_verificado\] store-diaria/);
    assert.ok(readFileSync(db).includes(EMAIL), "store da diária intacto");
    assert.equal(readFileSync(join(dir, "brevo-diaria/contacts.json"), "utf8"), contacts);
    // Entre as rodadas o registro some do Kit: o id passa a existir só no store local.
    sim.kit.clear();
    const late = `${kvNamespaceId("kit-events", "KIT_EVENTS")}|ev:${new Date().toISOString()}:77:unsubscribe:yy`;
    sim.kv.set(late, "{}");
    const second = await run(dir, sim, ["--execute"]);
    assert.equal(second.code, 0, second.out);
    assert.ok(!sim.kv.has(late), "evento atrasado apagado");
    assert.ok(!readFileSync(db).includes(EMAIL));
  });

  it("descoberta que falha aborta antes de apagar", async () => {
    const dir = make();
    writeFileSync(join(dir, "clarice-subscribers/clarice-users.db"), "não é um banco".repeat(100));
    const sim = newSim();
    const { code, out } = await run(dir, sim, ["--execute"]);
    assert.equal(code, 1);
    assert.match(out, /a descoberta falhou, nada foi apagado/);
    assert.deepEqual(sim.calls.filter((c) => c.method !== "GET"), []);
    assert.ok(readFileSync(join(dir, "brevo-diaria/contacts.json"), "utf8").includes(EMAIL));
  });

  it("pessoa que só existe em store retido não sai como não encontrada", async () => {
    const dir = make();
    const sim = newSim();
    sim.beehiiv = false;
    sim.kit.clear();
    sim.kv.clear();
    writeFileSync(join(dir, "apoia-se/contacts.jsonl"), `{"email":"soapoio@example.com"}\n`);
    const { code, out } = await call(dir, sim, [], "soapoio@example.com");
    assert.equal(code, 0, out);
    assert.match(out, /\[retido\] apoio.*aparece em 1 arquivo/);
  });

  it("limpa data/aula-delegue", async () => {
    const dir = make();
    mkdirSync(join(dir, "aula-delegue"));
    const path = join(dir, "aula-delegue/inscritos.json");
    writeFileSync(path, JSON.stringify([{ email: EMAIL }, { email: OUTRA }]));
    assert.equal((await run(dir, newSim(), ["--execute"])).code, 0);
    assert.equal(readFileSync(path, "utf8"), JSON.stringify([{ email: OUTRA }]));
  });

  it("endereço que nenhum store tem sai 3; --desfazer tira do registro", async () => {
    const dir = make();
    const sim = newSim();
    sim.beehiiv = false;
    sim.kit.clear();
    sim.kv.clear();
    const nobody = "ninguem@example.com";
    assert.equal((await call(dir, sim, [], nobody)).code, 3);
    assert.equal((await call(dir, sim, ["--execute"], `${nobody}\n${nobody}`)).code, 3);
    assert.ok(loadForgetGuard(join(dir, FORGET_LEDGER_RELATIVE)).isForgotten(nobody));
    assert.equal((await call(dir, sim, ["--desfazer"], `${nobody}\n${nobody}`)).code, 0);
    assert.equal(loadForgetGuard(join(dir, FORGET_LEDGER_RELATIVE)).size, 0);
  });

  it("registro que não grava aborta antes de apagar", async () => {
    const dir = make();
    mkdirSync(join(dir, "lgpd"), { recursive: true });
    writeFileSync(join(dir, FORGET_LEDGER_RELATIVE), "{quebrado\n");
    const sim = newSim();
    const { code, out } = await run(dir, sim, ["--execute"]);
    assert.equal(code, 1);
    assert.match(out, /sem o registro do pedido, nada foi apagado/);
    assert.deepEqual(sim.calls.filter((c) => c.method !== "GET"), []);
    assert.ok(readFileSync(join(dir, "brevo-diaria/contacts.json"), "utf8").includes(EMAIL));
  });

  it("campos do Kit vão em lotes de até 10, sem cair no 202 assíncrono", async () => {
    const sim = newSim();
    const fields = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`campo_${i}`, "x"]));
    sim.kit.get("kit-diaria")!.fields = fields;
    const { code, out } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 0, out);
    assert.equal(sim.calls.filter((c) => c.method === "PUT" && c.url.includes("api.kit.com")).length, 3);
    assert.ok(Object.values(sim.kit.get("kit-diaria")!.fields).every((v) => v === ""));
  });

  it("Brevo que responde 2xx sem gravar é pego na releitura", async () => {
    const sim = newSim();
    sim.brevoIgnoresWrites = true;
    const { code, out } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 1);
    assert.match(out, /\[falhou\] brevo-clarice.*sobrou atributo: NOME; continua fora da blacklist/);
  });

  it("atributo que a Brevo recusa zerar conta como falha", async () => {
    const sim = newSim();
    sim.brevoRejectsAttributes = true;
    const { code, out } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 1);
    assert.match(out, /\[falhou\] brevo-clarice.*sobrou atributo: NOME/);
  });

  it("arquivo fora da lista que ainda cita a pessoa aparece na varredura", async () => {
    const dir = make();
    writeFileSync(join(dir, "store-novo.json"), JSON.stringify([EMAIL]));
    const { code, out } = await run(dir, newSim(), ["--execute"]);
    assert.equal(code, 1);
    assert.match(out, /\[falhou\] varredura: sobrou em 1 arquivo/);
  });

  it("endereço que só contém o da pessoa não conta como sobra", async () => {
    const dir = make();
    writeFileSync(join(dir, "outro.json"), JSON.stringify([`super${EMAIL}`, `${EMAIL}.br`]));
    const { code, out } = await run(dir, newSim(), ["--execute"]);
    assert.equal(code, 0, out);
  });

  it("recusa o e-mail por argumento sem repeti-lo", async () => {
    const lines: string[] = [];
    assert.equal(await main([`--email=${EMAIL}`], { input: "", env: ENV, log: (l) => lines.push(l) }), 2);
    assert.ok(!lines.join("").includes(EMAIL));
  });
});

// ── normalização, registro e formatos ─────────────────────────────────────

describe("registro de exclusões", () => {
  const dir = mkdtempSync(join(tmpdir(), "lgpd-ledger-"));
  const saved = process.env.LGPD_FORGET_KEY;
  after(() => {
    if (saved === undefined) delete process.env.LGPD_FORGET_KEY;
    else process.env.LGPD_FORGET_KEY = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it("maiúscula, espaço e alias do Gmail são a mesma pessoa; +alias de outro domínio não", () => {
    process.env.LGPD_FORGET_KEY = "chave";
    const path = join(dir, "a.jsonl");
    appendForgetRequest(path, " Ana.Silva+news@GoogleMail.com ", "chave", "2026-12-23", "t");
    appendForgetRequest(path, "ana@example.com", "chave", "2026-12-23", "t");
    const guard = loadForgetGuard(path);
    assert.ok(guard.isForgotten("anasilva@gmail.com"));
    assert.ok(guard.isForgotten("  ANA@Example.com "));
    assert.ok(!guard.isForgotten("ana+news@example.com"));
  });

  it("chave trocada lança em vez de esquecer o pedido", () => {
    const path = join(dir, "b.jsonl");
    appendForgetRequest(path, EMAIL, "antiga", "2026-12-23", "t");
    process.env.LGPD_FORGET_KEY = "nova";
    assert.throws(() => loadForgetGuard(path), /outra chave/);
  });

  it("linha inválida lança", () => {
    const path = join(dir, "c.jsonl");
    writeFileSync(path, "{quebrado\n");
    assert.throws(() => loadForgetGuard(path), /inválida/);
  });

  it("CSV com quebra de linha entre aspas e JSON indexado por e-mail", () => {
    const subject: Subject = { emails: new Set([EMAIL]), kitIds: new Set(), keys: new Set([EMAIL]), kitCancelledNow: new Set(), token: () => "lgpd:x" };
    assert.equal(scrubText(subject, "csv", `email,nota\n${EMAIL},"a\nb"\n${OUTRA},c\n`), `email,nota\n${OUTRA},c\n`);
    assert.equal(scrubText(subject, "json", JSON.stringify({ [EMAIL]: 1, [OUTRA]: 2 })), JSON.stringify({ [OUTRA]: 2 }));
    assert.equal(redactEmails(`/contacts/${encodeURIComponent(EMAIL)}`), "/contacts/l***@e***");
  });

  const subject: Subject = { emails: new Set([EMAIL]), kitIds: new Set(), keys: new Set([EMAIL]), kitCancelledNow: new Set(), token: () => "lgpd:x" };

  it("CSV: endereço fora da coluna de e-mail não tira a linha de outra pessoa", () => {
    const csv = `customer_email,Affiliate (metadata),valor\r\n${OUTRA},${EMAIL},10\r\nterceira@example.com,"${EMAIL}",20\r\n${EMAIL},,30\r\n`;
    assert.equal(scrubText(subject, "csv", csv), `customer_email,Affiliate (metadata),valor\r\n${OUTRA},lgpd:x,10\r\nterceira@example.com,"lgpd:x",20\r\n`);
    // Sem coluna de e-mail reconhecível, só um campo inteiro tira a linha.
    assert.equal(scrubText(subject, "csv", `contato,nota\n${EMAIL},a\n${OUTRA},vide ${EMAIL}\n`), `contato,nota\n${OUTRA},vide lgpd:x\n`);
    assert.throws(() => scrubText(subject, "csv", `email\n${`${EMAIL}\n`.repeat(21)}`), /mais de 20 registros/);
  });

  it("texto: linha que cita mais alguém fica, com token", () => {
    assert.equal(scrubText(subject, "log", `envio ${EMAIL}\nlote ${EMAIL}, ${OUTRA}\n`), `lote lgpd:x, ${OUTRA}\n`);
  });

  it("extrator: escape colado antes do endereço não entra nele", () => {
    for (const glue of ["\\u003c", "\\u0022", "%3C", "%22", "%20", "%3D", "%2C", "%0A", "\\n"]) {
      assert.deepEqual(emailsIn(`x${glue}${EMAIL}`), [EMAIL], glue);
    }
    assert.equal(redactEmails(`q%3D${EMAIL}`), "q%3Dl***@e***");
  });

  it("--desfazer acusa chave trocada", () => {
    const path = join(mkdtempSync(join(tmpdir(), "lgpd-undo-")), "l.jsonl");
    appendForgetRequest(path, EMAIL, "antiga", "2026-12-23", "t");
    assert.throws(() => removeForgetRequest(path, EMAIL, "nova"), /outra chave/);
    assert.equal(removeForgetRequest(path, EMAIL, "antiga"), 1);
    rmSync(dirname(path), { recursive: true, force: true });
  });

  it("JSON e JSONL: sai o registro da pessoa; dado alheio fica, com o endereço trocado", () => {
    const other = { email: OUTRA, nota: `indicada por ${EMAIL}` };
    const cleaned = JSON.parse(scrubText(subject, "json", JSON.stringify({ lote: 1, autor: EMAIL, itens: [{ email: EMAIL }, other] })));
    assert.deepEqual(cleaned, { lote: 1, autor: "lgpd:x", itens: [{ email: OUTRA, nota: "indicada por lgpd:x" }] });
    const lines = `{"email":"${EMAIL}"}\n${JSON.stringify(other)}\n`;
    assert.equal(scrubText(subject, "jsonl", lines), `${JSON.stringify({ email: OUTRA, nota: "indicada por lgpd:x" })}\n`);
  });

  it("CSV: aspas soltas no meio do campo não engolem o resto; sem fechamento ou grande demais, lança", () => {
    const csv = `email,nota\n${OUTRA},tela 5" nova\n${EMAIL},a\n${OUTRA},fim\n`;
    assert.equal(scrubText(subject, "csv", csv), `email,nota\n${OUTRA},tela 5" nova\n${OUTRA},fim\n`);
    assert.throws(() => scrubText(subject, "csv", `email,nota\n${EMAIL},"abre\n${OUTRA},c\n`), /aspas/);
    assert.throws(() => scrubText(subject, "csv", `email,nota\n${EMAIL},"${"x\n".repeat(30)}"\n`), /grande demais/);
  });

  it("extrator: apóstrofo, escape JSON e percent-encoding", () => {
    assert.deepEqual(emailsIn("d'ana@example.com 'ana@example.com'"), ["d'ana@example.com", "ana@example.com"]);
    for (const form of ["leitora\\u0040example\\u002ecom", "leitora%40example%2Ecom", "leitor%61@example.com"]) {
      assert.deepEqual(emailsIn(form), [EMAIL], form);
    }
    assert.equal(scrubText(subject, "txt", "a\nx leitora\\u0040example.com\n"), "a\n");
  });

  it("arquivo que muda durante a limpeza é relido; o modo é preservado", () => {
    const path = join(dir, "vivo.csv");
    writeFileSync(path, `${EMAIL}\n`);
    chmodSync(path, 0o600);
    let first = true;
    rewriteFile(path, (content) => {
      if (first) appendFileSync(path, "novo@example.com\n");
      first = false;
      return Buffer.from(scrubText(subject, "txt", content.toString()));
    });
    assert.equal(readFileSync(path, "utf8"), "novo@example.com\n");
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  it("texto do plano: sem número de issue, abandono de carrinho separado e pendente", () => {
    assert.ok(!LGPD_STORES.some((s) => /#\d|contratual|histórico do repositório/.test(s.reason + s.where)));
    assert.match(LGPD_STORES.find((s) => s.id === "hotmart-abandono")!.reason, /retenção em revisão/);
  });
});
