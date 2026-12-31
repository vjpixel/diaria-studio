/**
 * lgpd-forget-16384.test.ts (#16384) — comando único de exclusão (LGPD).
 * Só fixtures em pasta temporária e `fetch` simulado. Contratos simulados:
 *   Kit v4   https://developers.kit.com/api-reference/subscribers/update-a-subscriber
 *            https://developers.kit.com/api-reference/subscribers/unsubscribe-subscriber
 *            (202 assíncrono acima de 10 campos, na doc de update-a-subscriber)
 *   Beehiiv  https://developers.beehiiv.com/api-reference/subscriptions/get-by-email
 *            https://developers.beehiiv.com/api-reference/subscriptions/delete
 *   Brevo    https://developers.brevo.com/reference/get-contact-info (e update-contact)
 *   KV REST  https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/keys/methods/list/
 *            https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/values/methods/get/
 *            https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/values/methods/update/
 *            https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/values/methods/delete/
 *   Meta     GET /act_{id}/customaudiences e DELETE /{id}/users (test/meta-publicos-16533.test.ts)
 *   É IA?    `handleAdminPurgeScoreDo` em workers/poll/src/index.ts: corpo {email, brand, sig},
 *            sig = HMAC(ADMIN_SECRET, "purge-score-do:{brand}:{email}")
 */

import { after, before, describe, it } from "node:test";
import { createHash, createHmac } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, copyFileSync, existsSync, renameSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../scripts/lgpd-forget.ts";
import { openClariceDb } from "../scripts/lib/clarice-db.ts";
import { ensureSubscriber, openDiariaSubscribersDb, recordEvent, recordKitWebhookEvent, upsertAttribute } from "../scripts/lib/diaria-subscribers-db.ts";
import {
  appendForgetRequest,
  FORGET_LEDGER_RELATIVE,
  emailsIn,
  loadForgetGuard,
  redactEmails,
  removeForgetRequest,
} from "../scripts/lib/lgpd-forget-ledger.ts";
import { discoverSubject, isSuppressedClariceStore, rewriteFile, runDataFiles, runDiariaStore, runRunLog, scrubText, type Subject } from "../scripts/lib/lgpd-local.ts";
import { insertBeehiivAliasIfMissing } from "../scripts/lib/beehiiv-subscribers-ingest.ts";
import { eleitorHash } from "../scripts/lib/shared/voto-tema-core.ts";
import { citaEndereco, kvNamespaceId, TOKEN_NAMESPACES, tokenKvKeys } from "../scripts/lib/lgpd-remote.ts";
import { formHistoryKey } from "../scripts/lib/onboarding-form-contract.ts";
import { main as buildClariceDb } from "../scripts/clarice-build-db.ts";
import { main as clariceForget } from "../scripts/clarice-forget.ts";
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
      for (const m of src.matchAll(/CREATE TABLE(?: IF NOT EXISTS)? (\w+)\s*\(([\s\S]*?)\)\s*(?:;|`|"|')/g)) {
        if (/(?:^|,)\s*\w*email\w*\s+(TEXT|VARCHAR)/im.test(m[2])) found.push(m[1]);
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
        const builders = /(?:function (\w*(?:Key|Prefix|KeyFor\w*))\s*|const (\w*(?:Key|Prefix|KeyFor\w*))\s*=\s*(?:async\s*)?)\(([^)]*)\)/g;
        for (const m of src.matchAll(builders)) {
          const name = m[1] ?? m[2];
          if (/email/i.test(m[3]) && name !== "tokenKvKeys") names.add(name);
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
      clariceClassKey: "", // cache de cupons do painel: store retido `painel-cupons`
      kitUnsubPrefix: "", // só consulta `event` local; o `external_event_id` gravado é limpo por lgpd-local.ts
    };
    assert.deepEqual([...names].filter((n) => !remote.includes(n in covered ? covered[n] : `${n}(`)), []);
  });

  it("chave KV montada direto nos Workers, e os namespaces de token", () => {
    const remote = ["lgpd-remote.ts", "purge-leaderboard-plan.ts"].map((f) => readFileSync(join(ROOT, "scripts/lib", f), "utf8")).join("");
    const prefixes = new Set<string>();
    for (const worker of readdirSync(join(ROOT, "workers"))) {
      if (!existsSync(join(ROOT, "workers", worker, "src"))) continue;
      for (const src of sources(`workers/${worker}/src`)) {
        for (const m of src.matchAll(/\b(?:put|get)\(\s*`((?:\$\{\w+\})?[\w-]+:)[^`]*\$\{[^}`]*email[^}`]*\}/gi)) prefixes.add(m[1].replace(/\$\{\w+\}/, ""));
      }
    }
    assert.deepEqual([...prefixes].filter((p) => !remote.includes(p)), []);
    assert.deepEqual(TOKEN_NAMESPACES.map(([, binding]) => binding), LGPD_STORES.find((s) => s.id === "kv-tokens")!.kv);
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
  /** Chaves que a listagem ainda mostra e já não têm valor. Fonte (#15868): a KV é
   * de consistência eventual (developers.cloudflare.com/kv/concepts/how-kv-works/);
   * chave sem valor = `null` (developers.cloudflare.com/kv/api/read-key-value-pairs/). */
  kvGhosts?: string[];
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
  /** Kit responde 204 ao cancelamento e a assinatura segue ativa. */
  kitIgnoresUnsubscribe?: boolean;
  /** DELETE da Beehiiv: status de erro, ou 204 sem apagar. */
  beehiivDelete?: 500 | 204;
  /** DELETE do KV falha para a chave que contém este trecho. */
  kvFailDelete?: string;
  pollFails?: boolean;
  /** Atributo não texto no contato Brevo. */
  brevoNumber?: boolean;
  /** Um único endereço conhecido pelo Kit (default: EMAIL). */
  known?: string;
  /** KV: DELETE responde ok e não apaga, ou GET falha, para a chave que contém o trecho. */
  kvIgnoreDelete?: string;
  kvFailGet?: string;
  /** Leitura em lote: erro HTTP ou resposta sem as chaves pedidas. */
  bulkFails?: 500 | "incompleto" | "parcial";
  /** Tamanho da página da listagem do KV (default: tudo numa só). */
  kvPage?: number;
  /** Status de erro nas chamadas à Meta. */
  metaFails?: number;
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
      if (sim.fail.has(account)) return json({ errors: ["chave recusada"] }, 401);
      if (url.pathname === "/v4/subscribers") {
        const hit = sub && url.searchParams.get("email_address") === (sim.known ?? EMAIL);
        return json({ subscribers: hit ? [{ ...sub, email_address: EMAIL }] : [] });
      }
      if (url.pathname.endsWith("/unsubscribe")) {
        if (sim.kitIgnoresUnsubscribe) return new Response(null, { status: 204 });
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
    if (url.host === "graph.facebook.com") {
      if (sim.metaFails) return json({ error: { code: 2, message: "fora do ar" } }, sim.metaFails);
      if (method === "GET") return json({ data: [{ id: "111", subtype: "CUSTOM" }], paging: {} });
      // Retorno documentado: https://developers.facebook.com/docs/marketing-api/reference/custom-audience/users/
      const { data } = JSON.parse(new URLSearchParams(String(init.body)).get("payload")!) as { data: string[] };
      return json({ audience_id: "111", session_id: "1", num_received: data.length, num_invalid_entries: 0, invalid_entry_samples: {} });
    }
    if (url.host === "api.brevo.com") {
      const account = headers.get("api-key")!;
      if (sim.fail.has(account)) return json({ code: "bad", message: `contato ${EMAIL}` }, 400);
      const known = url.pathname.endsWith(encodeURIComponent(EMAIL));
      if (!known) return json({ message: "not found" }, 404);
      if (!sim.brevo.has(account)) sim.brevo.set(account, { listIds: [3], attributes: { NOME: "Fulana", ...(sim.brevoNumber ? { IDADE: 30 as unknown as string } : {}) }, emailBlacklisted: false });
      const contact = sim.brevo.get(account)!;
      if (method === "GET") return json(contact);
      const body = JSON.parse(String(init.body)) as { attributes?: Record<string, string>; emailBlacklisted?: boolean; unlinkListIds?: number[] };
      if (sim.brevoRejectsAttributes && body.attributes) return json({ message: "recusado" }, 400);
      if (!sim.brevoIgnoresWrites) {
        Object.assign(contact.attributes, body.attributes ?? {});
        if (body.emailBlacklisted) contact.emailBlacklisted = true;
        contact.listIds = contact.listIds.filter((l) => !body.unlinkListIds?.includes(l));
      }
      return new Response(null, { status: 204 });
    }
    if (url.host === "api.beehiiv.com") {
      if (method === "DELETE") {
        if (sim.beehiivDelete === 500) return json({ errors: [] }, 500);
        if (!sim.beehiivDelete) sim.beehiiv = false;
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
        const result = [...sim.kv.keys(), ...(sim.kvGhosts ?? [])].filter((k) => k.startsWith(prefix)).map((k) => ({ name: k.slice(namespace.length + 1) }));
        const from = Number(url.searchParams.get("cursor") ?? 0);
        const to = from + (sim.kvPage ?? result.length);
        return json({ success: true, result: result.slice(from, to), result_info: to < result.length ? { cursor: String(to) } : {} });
      }
      // https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/methods/bulk_get/
      if (rest === "bulk/get") {
        if (sim.bulkFails === 500) return json({ success: false, errors: [] }, 500);
        const { keys } = JSON.parse(String(init.body)) as { keys: string[] };
        const answered = sim.bulkFails === "incompleto" ? [] : sim.bulkFails === "parcial" ? keys.slice(0, -1) : keys;
        const values = Object.fromEntries(answered.map((k) => [k, sim.kv.get(`${namespace}|${k}`) ?? null]));
        return json({ success: true, result: { values } });
      }
      const key = `${namespace}|${decodeURIComponent(rest.slice("values/".length))}`;
      if (method === "GET" && sim.kvFailGet && key.includes(sim.kvFailGet)) return json({ success: false, errors: [] }, 500);
      if (method === "DELETE" && sim.kvIgnoreDelete && key.includes(sim.kvIgnoreDelete)) return new Response("");
      if (method === "DELETE" && sim.kvFailDelete && key.includes(sim.kvFailDelete)) return json({ success: false, errors: [] }, 500);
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
  FB_ACCESS_TOKEN_PERMANENTE: "token-meta",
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

  async function call(dir: string, sim: Sim, args: string[], input: string, env: NodeJS.ProcessEnv = ENV) {
    restore();
    restore = install(sim);
    process.env.LGPD_FORGET_LEDGER_PATH = join(dir, FORGET_LEDGER_RELATIVE);
    const lines: string[] = [];
    const code = await main(["--data-dir", dir, ...args], {
      input,
      env,
      receiptDir: receipts,
      log: (l) => lines.push(l),
      pollFetch: async (url, init) => {
        if (String(url).endsWith("/admin/stats-resync")) return new Response('{"ok":true}', { status: 200 });
        const body = JSON.parse(String(init?.body)) as { email: string; brand: string; sig: string };
        const sig = createHmac("sha256", ENV.ADMIN_SECRET).update(`purge-score-do:${body.brand}:${body.email}`).digest("hex");
        assert.ok(String(url).endsWith("/admin/purge-score-do") && body.sig === sig, "contrato do Worker");
        sim.calls.push({ method: "POST", url: `contador:${body.brand}` });
        return new Response('{"ok":true}', { status: sim.pollFails ? 500 : 200, headers: { "content-type": "application/json" } });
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
    // #16499: o resumo lembra o passo que só existe no painel da Stripe.
    assert.match(out, /Passo manual na Stripe.*lgpd_esquecido/);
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

  const quizKey = (sessao: string, dia = "2027-01-02", rodada = 1) =>
    `${kvNamespaceId("cursos", "CURSOS_SUBSCRIBERS")}|quiz:nivel-ia:${dia}:${sessao}-${rodada}`;
  const SESSAO = "0123456789abcdef";
  /** Cadastro na conta dos cursos (campos: https://developers.kit.com/api-reference/subscribers/get-a-subscriber). */
  function quizSim(sessao: string | undefined): Sim {
    const sim = newSim();
    sim.kit.set("kit-cursos", { id: 91, first_name: "Fulana", fields: { aula: "2027-01-14", ...(sessao === undefined ? {} : { quiz_sessao: sessao }) }, state: "active" });
    return sim;
  }
  const campo = (sim: Sim) => sim.kit.get("kit-cursos")!.fields.quiz_sessao;
  const listouQuiz = (sim: Sim) => sim.calls.some((c) => c.url.includes("/keys?") && decodeURIComponent(c.url).includes("quiz:nivel-ia:"));

  const comentKey = (sessao: string) => `${kvNamespaceId("cursos", "CURSOS_SUBSCRIBERS")}|quiz:nivel-ia-comentario:${sessao}`;
  const coment = (comentario: string, vid?: string) => JSON.stringify({ comentario, ...(vid ? { vid } : {}) });

  it("quiz: comentário sai pela sessão do cadastro, sem tocar o de outra sessão (#17995)", async () => {
    const dir = make();
    const sim = quizSim(SESSAO);
    sim.kv.set(comentKey(SESSAO), coment("gostei"));
    sim.kv.set(comentKey("aaaaaaaaaaaaaaaa"), coment("de outra pessoa"));
    const dry = await run(dir, sim);
    assert.match(dry.out, /\[ok\] quiz-nivel .*1 comentário\(s\) do quiz a apagar/);
    assert.ok(sim.kv.has(comentKey(SESSAO)));
    const exec = await run(dir, sim, ["--execute"]);
    assert.match(exec.out, /\[ok\] quiz-nivel .*1 comentário\(s\) do quiz apagado/);
    assert.ok(!sim.kv.has(comentKey(SESSAO)) && sim.kv.has(comentKey("aaaaaaaaaaaaaaaa")));
    assert.ok(!exec.out.includes("gostei"), exec.out);
  });

  it("quiz: sem elo no Kit, acha o comentário que cita o endereço inteiro (#17995)", async () => {
    const dir = make();
    const sim = quizSim(undefined);
    sim.kv.set(comentKey(SESSAO), coment(`meu e-mail é ${EMAIL.toUpperCase()}.`));
    sim.kv.set(comentKey("aaaaaaaaaaaaaaaa"), coment(`x${EMAIL}`));
    const exec = await run(dir, sim, ["--execute"]);
    assert.match(exec.out, /\[ok\] quiz-nivel .*1 comentário\(s\) do quiz apagado/);
    assert.ok(!sim.kv.has(comentKey(SESSAO)) && sim.kv.has(comentKey("aaaaaaaaaaaaaaaa")));
  });

  const JOAO = "joao@example.com";
  const emails = new Set([JOAO]);

  it("citaEndereco: endereço colado em pontuação casa (#17999)", () => {
    for (const t of ["...joao@example.com", "joao@example.com_", `${JOAO}...obrigado`, `oi, ${JOAO}, obrigado`, `${JOAO} - obrigado`, "mailto:joao@example.com", "“joao@example.com”", "meu: joao@example.com.", "'JOAO@example.com'", "(joao@example.com)"]) {
      assert.equal(citaEndereco(t, emails), true, t);
    }
  });

  it("citaEndereco: endereço contido em outro maior nunca casa (#17999)", () => {
    for (const t of ["maria.joao@example.com", "maria_joao@example.com", "xjoao@example.com", "joséjoao@example.com", "josé.joao@example.com", "jose\u0301.joao@example.com", "joao@example.comx.test", "maria.joao@example.com.br", "maria-joao@example.com", "maria+joao@example.com", "joao@other.example"]) {
      assert.equal(citaEndereco(t, emails), false, t);
    }
  });

  it("citaEndereco: achado incerto vai para conferir (#17999)", () => {
    for (const t of ["joao@example.com.test", "joao@example.com.br", "...joao@example.com.test", "o'joao@example.com", "maria/joao@example.com", "maria@joao@example.com", "escrevam...joao@example.com", `escrevam...${JOAO}.Obrigado`, "oi..joao@example.com.br", "_joao@example.com", "-joao@example.com", "+joao@example.com", "o’joao@example.com", "maria‑joao@example.com", "maria​joao@example.com", "maria!!joao@example.com", "maria.'joao@example.com", `${JOAO}-loja.test`, `${JOAO}--x.test`, `${JOAO}\u2011br`, `${JOAO}\u200b.br`, `${JOAO}。br`, `maria{${JOAO}`, `maria,${JOAO}`, `maria\ufeff${JOAO}`]) {
      assert.equal(citaEndereco(t, emails), "conferir", t);
    }
    assert.equal(citaEndereco("maria/joao@example.com ou joao@example.com", emails), true);
  });

  it("citaEndereco: endereço da pessoa com apóstrofo casa inteiro (#17999)", () => {
    assert.equal(citaEndereco("sou o'ana@example.com.", new Set(["o'ana@example.com"])), true);
  });

  it("quiz: endereço colado em pontuação é apagado; o incerto sai para conferir e fica (#17999)", async () => {
    const sim = quizSim(undefined);
    const [colado, incerto, alheio] = ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb", "cccccccccccccccc"].map(comentKey);
    sim.kv.set(colado, coment(`escrevam ...${EMAIL}`));
    sim.kv.set(incerto, coment(`${EMAIL}.Obrigado`));
    sim.kv.set(alheio, coment(`maria.${EMAIL}`));
    const { out, code } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 4, out);
    assert.match(out, /\[conferir\] quiz-nivel .*1 comentário\(s\) do quiz apagado.*1 comentário\(s\) citam um endereço parecido/);
    const linha = out.split("\n").find((l) => l.includes("] quiz-nivel "))!;
    assert.ok(linha.includes(incerto.split("|")[1]) && !linha.includes(alheio.split("|")[1]) && !linha.includes("Obrigado"), linha);
    assert.ok(!sim.kv.has(colado) && sim.kv.has(incerto) && sim.kv.has(alheio));
  });

  it("quiz: chave listada e já apagada, confirmada na leitura individual, não falha (#17999)", async () => {
    const sim = quizSim(undefined);
    sim.kvGhosts = [comentKey("aaaaaaaaaaaaaaaa")];
    sim.kv.set(comentKey(SESSAO), coment(`sou ${EMAIL}`));
    const { out, code } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 0, out);
    assert.match(out, /\[ok\] quiz-nivel .*1 comentário\(s\) do quiz apagado/);
    assert.ok(!sim.kv.has(comentKey(SESSAO)));
  });

  it("quiz: sem valor no lote e leitura individual com erro é falhou, sem apagar (#17999)", async () => {
    const sim = quizSim(undefined);
    sim.kvGhosts = [comentKey("aaaaaaaaaaaaaaaa")];
    sim.kvFailGet = "aaaaaaaaaaaaaaaa";
    sim.kv.set(comentKey(SESSAO), coment(`sou ${EMAIL}`));
    const { out, code } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 1, out);
    assert.match(out, /\[falhou\] quiz-nivel .*leitura individual do KV falhou/);
    assert.ok(sim.kv.has(comentKey(SESSAO)));
  });

  it("quiz: apaga todas as rodadas e dias da sessão do cadastro, paginando, sem tocar sessão parecida (#17250)", async () => {
    const sim = quizSim(SESSAO);
    sim.kvPage = 2;
    const dele = [quizKey(SESSAO), quizKey(SESSAO, "2027-01-02", 2), quizKey(SESSAO, "2027-01-03", 3)];
    const alheios = [quizKey("0123456789abcdef0"), quizKey("f0123456789abcdef"), quizKey("01234567")];
    for (const k of [...alheios, ...dele]) sim.kv.set(k, "{}");
    const dir = make();
    const dry = await run(dir, sim);
    assert.match(dry.out, /\[ok\] quiz-nivel \(apagar\): 3 resultado\(s\) do quiz a apagar/);
    assert.ok(dele.every((k) => sim.kv.has(k)), "simulação não apaga");
    assert.equal(campo(sim), SESSAO);
    const exec = await run(dir, sim, ["--execute"]);
    assert.equal(exec.code, 0, exec.out);
    assert.match(exec.out, /\[ok\] quiz-nivel \(apagar\): 3 resultado\(s\) do quiz apagado/);
    assert.deepEqual(dele.filter((k) => sim.kv.has(k)), []);
    assert.deepEqual(alheios.filter((k) => !sim.kv.has(k)), []);
    assert.equal(campo(sim), "");
    assert.ok(!sim.calls.some((c) => c.url.endsWith("/bulk/get")), "sem vid, nenhum valor é lido");
    assert.ok(!sim.calls.some((c) => c.method === "GET" && alheios.some((k) => decodeURIComponent(c.url).endsWith(`/values/${k.split("|")[1]}`))), "não lê valores alheios");
  });

  it("quiz: valor malformado no campo não vira consulta nem apaga (#17250)", async () => {
    for (const valor of ["0123456", "0123456789abcdef-1", "quiz:nivel-ia:", "%"]) {
      const sim = quizSim(valor);
      sim.kv.set(quizKey(SESSAO), "{}");
      const { code, out } = await run(make(), sim, ["--execute"]);
      assert.equal(code, 0, out);
      assert.match(out, /\[retido\] quiz-nivel .*não localizável.*fora do formato/);
      assert.ok(!listouQuiz(sim) && sim.kv.has(quizKey(SESSAO)), valor);
    }
  });

  it("quiz: falha do KV preserva a sessão no Kit, e a repetição apaga (#17250)", async () => {
    const sim = quizSim(SESSAO);
    sim.kv.set(quizKey(SESSAO), "{}");
    sim.kvFailDelete = "quiz:nivel-ia:";
    const dir = make();
    const falha = await run(dir, sim, ["--execute"]);
    assert.equal(falha.code, 1, falha.out);
    assert.match(falha.out, /\[falhou\] quiz-nivel/);
    assert.match(falha.out, /\[ok\] kit-cursos .*mantido até .*quiz_sessao/);
    assert.equal(campo(sim), SESSAO);
    assert.equal(sim.kit.get("kit-cursos")!.fields.aula, "", "os outros campos saem");
    sim.kvFailDelete = undefined;
    const de_novo = await run(dir, sim, ["--execute"]);
    assert.equal(de_novo.code, 0, de_novo.out);
    assert.ok(!sim.kv.has(quizKey(SESSAO)));
    assert.equal(campo(sim), "");
  });

  it("quiz: sem o campo sai retido; Kit ilegível ou sem KV nunca sai como sem registro (#17250)", async () => {
    const sem = quizSim(undefined);
    const semCampo = await run(make(), sem, ["--execute"]);
    assert.equal(semCampo.code, 0, semCampo.out);
    assert.match(semCampo.out, /\[retido\] quiz-nivel .*não localizável.*expira 400 dias/);
    assert.ok(!listouQuiz(sem));

    const ruim = quizSim(SESSAO);
    ruim.fail.add("kit-cursos");
    const falha = await run(make(), ruim);
    assert.match(falha.out, /\[falhou\] quiz-nivel .*não verificado/);
    assert.doesNotMatch(falha.out, /quiz-nivel .*(não localizável|não tem resultado)/);

    const sim = quizSim(SESSAO);
    const semKv = await call(make(), sim, [], EMAIL, { ...ENV, CLOUDFLARE_API_TOKEN: undefined });
    assert.match(semKv.out, /\[nao_verificado\] quiz-nivel/);

    const ninguem = await call(make(), newSim(), [], "ninguem@example.com");
    assert.equal(ninguem.code, 3, ninguem.out);
    assert.match(ninguem.out, /Não consultados, a pessoa pode estar só lá.*quiz de nível de IA/);
  });

  const VID = "11111111-2222-3333-4444-555555555555";
  /** Cadastro na diária com o `_dia_vid` gravado. */
  function vidSim(vid = VID): Sim {
    const sim = newSim();
    sim.kit.get("kit-diaria")!.fields.origem_external_id = vid;
    return sim;
  }
  const vidNoKit = (sim: Sim) => sim.kit.get("kit-diaria")!.fields.origem_external_id;
  const leuEmLote = (sim: Sim) => sim.calls.some((c) => c.url.endsWith("/bulk/get"));
  const registro = (vid?: string) => JSON.stringify({ nivel: 2, ...(vid ? { vid } : {}) });

  it("quiz: apaga o registro do vid exato, sem tocar parecido nem registro sem vid (#17250)", async () => {
    const sim = vidSim();
    const dele = quizKey("aaaaaaaaaaaaaaaa");
    const alheios = [
      [quizKey("bbbbbbbbbbbbbbbb"), registro(`${VID}a`)],
      [quizKey("cccccccccccccccc"), registro(VID.slice(0, -1))],
      [quizKey("dddddddddddddddd"), registro()],
    ];
    for (const [k, v] of alheios) sim.kv.set(k, v);
    sim.kv.set(dele, registro(VID));
    const dir = make();
    const dry = await run(dir, sim);
    assert.match(dry.out, /\[ok\] quiz-nivel .*1 resultado\(s\) do quiz a apagar/);
    assert.ok(sim.kv.has(dele) && vidNoKit(sim) === VID);
    const exec = await run(dir, sim, ["--execute"]);
    assert.equal(exec.code, 0, exec.out);
    assert.match(exec.out, /\[ok\] quiz-nivel .*1 resultado\(s\) do quiz apagado/);
    assert.ok(!sim.kv.has(dele));
    assert.deepEqual(alheios.filter(([k]) => !sim.kv.has(k)), []);
    assert.equal(vidNoKit(sim), "");
    assert.ok(!exec.out.includes(VID), "o valor lido não é impresso");
  });

  it("quiz: registro achado pela sessão e pelo vid conta uma vez, e os dois elos somam (#17250)", async () => {
    const sim = quizSim(SESSAO);
    sim.kit.get("kit-diaria")!.fields.origem_external_id = VID;
    const keys = [quizKey(SESSAO), quizKey("aaaaaaaaaaaaaaaa")];
    for (const k of keys) sim.kv.set(k, registro(VID));
    const { out, code } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 0, out);
    assert.match(out, /2 resultado\(s\) do quiz apagado/);
    assert.deepEqual(keys.filter((k) => sim.kv.has(k)), []);
  });

  it("quiz: comentário sai pelo próprio vid e pela sessão de um resultado achado pelo vid (#17999)", async () => {
    const sim = vidSim();
    const resultado = quizKey("aaaaaaaaaaaaaaaa");
    const [doResultado, comVid, alheio] = ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb", "cccccccccccccccc"].map(comentKey);
    sim.kv.set(resultado, registro(VID));
    sim.kv.set(doResultado, coment("sem vid nem endereço"));
    sim.kv.set(comVid, coment("sem endereço", VID));
    sim.kv.set(alheio, coment("de outra pessoa"));
    const { out, code } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 0, out);
    assert.match(out, /1 resultado\(s\) do quiz apagado\(s\) e 2 comentário\(s\) do quiz apagado/);
    assert.ok([resultado, doResultado, comVid].every((k) => !sim.kv.has(k)) && sim.kv.has(alheio));
  });

  it("quiz: falha ao apagar comentário com elo presente mantém o campo no Kit (#17999)", async () => {
    const sim = vidSim();
    sim.kv.set(comentKey(SESSAO), coment("sem endereço", VID));
    sim.kvFailDelete = "quiz:nivel-ia-comentario:";
    const { out, code } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 1, out);
    assert.match(out, /\[falhou\] quiz-nivel/);
    assert.match(out, /kit-diaria .*mantido até .*origem_external_id/);
    assert.equal(vidNoKit(sim), VID);
  });

  it("quiz: vid malformado não dispara leitura de valores (#17250)", async () => {
    const sim = vidSim("não é um vid");
    sim.kv.set(quizKey(SESSAO), registro("não é um vid"));
    const { out } = await run(make(), sim, ["--execute"]);
    assert.match(out, /\[retido\] quiz-nivel .*não localizável.*fora do formato/);
    assert.ok(!leuEmLote(sim) && sim.kv.has(quizKey(SESSAO)));
  });

  it("quiz: lote com erro ou incompleto é falhou e preserva origem_external_id (#17250)", async () => {
    for (const modo of [500, "incompleto", "parcial"] as const) {
      const sim = vidSim();
      sim.bulkFails = modo;
      sim.kv.set(quizKey(SESSAO), registro(VID));
      sim.kv.set(quizKey("eeeeeeeeeeeeeeee"), registro()); // no modo parcial, só esta volta sem valor
      const { out, code } = await run(make(), sim, ["--execute"]);
      assert.equal(code, 1, out);
      assert.match(out, /\[falhou\] quiz-nivel/);
      assert.doesNotMatch(out, /quiz-nivel .*(nenhum resultado|não localizável)/);
      assert.match(out, /kit-diaria .*mantido até .*origem_external_id/);
      assert.equal(vidNoKit(sim), VID);
      assert.ok(sim.kv.has(quizKey(SESSAO)));
    }
  });

  it("quiz: registro ilegível não é apagado e sai para conferir com o nome da chave, nunca o valor (#17250)", async () => {
    const sim = vidSim();
    const keys = Array.from({ length: 12 }, (_, i) => quizKey(`ilegivel${String(i).padStart(8, "0")}`));
    for (const k of keys) sim.kv.set(k, "{quebrado");
    const { out } = await run(make(), sim);
    assert.match(out, /\[conferir\] quiz-nivel .*12 registro\(s\) não puderam ser lidos/);
    const linha = out.split("\n").find((l) => l.includes("] quiz-nivel "))!;
    assert.equal(keys.filter((k) => linha.includes(k.split("|")[1])).length, 10);
    assert.match(linha, /e mais 2;/);
    assert.ok(!linha.includes("quebrado"), linha);
    assert.ok(keys.every((k) => sim.kv.has(k)));
  });

  it("quiz: com mais de 200 chaves, acha e apaga só o registro do último lote (#17250)", async () => {
    const sim = vidSim();
    const alheios = Array.from({ length: 205 }, (_, i) => quizKey(`alheio${String(i).padStart(10, "0")}`));
    for (const k of alheios) sim.kv.set(k, registro());
    const dele = quizKey("aaaaaaaaaaaaaaaa");
    sim.kv.set(dele, registro(VID));
    const { out, code } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 0, out);
    assert.match(out, /1 resultado\(s\) do quiz apagado/);
    assert.ok(!sim.kv.has(dele));
    assert.equal(alheios.filter((k) => sim.kv.has(k)).length, 205);
    assert.equal(sim.calls.filter((c) => c.url.endsWith("/bulk/get")).length, 6, "3 lotes na simulação e 3 na execução");
  });

  it("quiz: releitura que acha a chave, ou GET com erro, sai falhou com o que já foi apagado (#17250)", async () => {
    const [a, b] = [quizKey(SESSAO), quizKey(SESSAO, "2027-01-03", 2)];
    for (const [modo, texto] of [["kvIgnoreDelete", /1 resultado\(s\) do quiz já apagado\(s\) e 1 ainda aparecem/], ["kvFailGet", /2 de 2 resultado\(s\) do quiz já apagado/]] as const) {
      const sim = quizSim(SESSAO);
      sim.kv.set(a, "{}");
      sim.kv.set(b, "{}");
      sim[modo] = b.split("|")[1];
      const { out, code } = await run(make(), sim, ["--execute"]);
      assert.equal(code, 1, out);
      assert.match(out, /\[falhou\] quiz-nivel/);
      assert.match(out, texto);
      assert.equal(campo(sim), SESSAO);
    }
  });

  it("quiz: não verificado numa execução preserva os dois campos de elo (#17250)", async () => {
    const sim = quizSim(SESSAO);
    sim.kit.get("kit-diaria")!.fields.origem_external_id = VID;
    const dir = make();
    await call(dir, sim, [], EMAIL);
    const { out, code } = await call(dir, sim, ["--execute"], `${EMAIL}\n${EMAIL}`, { ...ENV, CLOUDFLARE_API_TOKEN: undefined });
    assert.equal(code, 1, out);
    assert.match(out, /\[nao_verificado\] quiz-nivel/);
    assert.equal(campo(sim), SESSAO);
    assert.equal(vidNoKit(sim), VID);
  });

  it("Meta: sem token o relatório não termina completo (4); com erro da API sai 1 (#16533)", async () => {
    const dir = make();
    const simulacao = await call(dir, newSim(), [], EMAIL, { ...ENV, FB_ACCESS_TOKEN_PERMANENTE: undefined });
    assert.match(simulacao.out, /\[conferir\] meta-publicos.*ANTES do --execute/);
    const semToken = await call(dir, newSim(), ["--execute"], `${EMAIL}\n${EMAIL}`, { ...ENV, FB_ACCESS_TOKEN_PERMANENTE: undefined });
    assert.equal(semToken.code, 4, semToken.out);
    assert.match(semToken.out, /\[conferir\] meta-publicos.*PASSO MANUAL.*endereço\(s\).*anotados na simulação/);
    // Sem token a limpeza local acontece mesmo assim (pedido concluível).
    assert.match(semToken.out, /\[ok\] store-diaria/);
    // Só com o token de leitura, a simulação já avisa.
    const leitura = await call(make(), newSim(), [], EMAIL, { ...ENV, FB_ACCESS_TOKEN_PERMANENTE: undefined, META_ADS_ACCESS_TOKEN: "so-leitura" });
    assert.match(leitura.out, /\[conferir\] meta-publicos.*sem token de escrita/);
    const outro = make();
    const sim = newSim();
    sim.metaFails = 500;
    const erro = await run(outro, sim, ["--execute"]);
    assert.equal(erro.code, 1, erro.out);
    assert.match(erro.out, /\[falhou\] meta-publicos/);
    assert.match(erro.out, /\[nao_verificado\] store-clarice/);
  });

  it("tira os hashes da pessoa do registro local das remoções da Meta, também na cópia de conflito (#16533)", async () => {
    const dir = make();
    const [mine, other] = [EMAIL, OUTRA].map((e) => createHash("sha256").update(e).digest("hex"));
    mkdirSync(join(dir, "meta-publicos"), { recursive: true });
    for (const f of ["removidos.json", "removidos.json.conflict1"]) writeFileSync(join(dir, "meta-publicos", f), JSON.stringify({ "111": [mine, other] }));
    const { code, out } = await run(dir, newSim(), ["--execute"]);
    assert.equal(code, 0, out);
    for (const f of ["removidos.json", "removidos.json.conflict1"]) {
      assert.deepEqual(JSON.parse(readFileSync(join(dir, "meta-publicos", f), "utf8")), { "111": [other] }, f);
    }
    assert.deepEqual(LGPD_STORES.find((s) => s.id === "meta-publicos")!.paths, ["meta-publicos"]);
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
    // Repetir na hora não basta: a espera fica num comprovante sem dado pessoal.
    assert.equal((await run(dir, sim, ["--execute"])).code, 1);
    // Fica em data/, não na pasta temporária: sobrevive a um reinício.
    const receipt = join(dir, "lgpd", readdirSync(join(dir, "lgpd")).find((f) => f.startsWith("diaria-lgpd-kitcancel-"))!);
    const saved = readFileSync(receipt, "utf8");
    // Só horário e contagem. Procurar "77" no texto cru falhava quando os milissegundos o continham.
    const fields = JSON.parse(saved) as Record<string, unknown>;
    assert.deepEqual(Object.keys(fields).sort(), ["count", "since"], saved);
    for (const v of Object.values(fields)) assert.ok(![77, "77", EMAIL].includes(v as string | number), saved);
    writeFileSync(receipt, JSON.stringify({ since: new Date(Date.now() - 3600_000).toISOString(), count: 1 }));
    assert.equal((await run(dir, sim, ["--execute"])).code, 0);
    assert.ok(!existsSync(receipt));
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
    const sim = newSim();
    const twice = `${EMAIL}\n${EMAIL}`;
    await call(dir, sim, [], EMAIL);
    writeFileSync(join(dir, "clarice-subscribers/clarice-users.db"), "não é um banco".repeat(100));
    const { code, out } = await call(dir, sim, ["--execute"], twice);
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
    const dry = await call(dir, sim, [], nobody);
    assert.equal(dry.code, 3);
    assert.match(dry.out, /Não consultados, a pessoa pode estar só lá.*Stripe.*apoia\.se.*Gmail/); // #16499
    assert.match(dry.out, /VoteDedup/);
    assert.match(dry.out, /uso de cupons/);
    assert.equal((await call(dir, sim, ["--execute"], `${nobody}\n${nobody}`)).code, 3);
    assert.ok(loadForgetGuard(join(dir, FORGET_LEDGER_RELATIVE)).isForgotten(nobody));
    assert.equal((await call(dir, sim, ["--desfazer", "--execute"], `${nobody}\n${nobody}`)).code, 0);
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

  const kvKey = (worker: string, binding: string, key: string) => `${kvNamespaceId(worker, binding)}|${key}`;
  const diariaDb = (dir: string) => join(dir, "diaria-subscribers/diaria-subscribers.db");
  const gone = async (dir: string, sim = newSim()) => {
    sim.beehiiv = false;
    sim.kit.clear();
    sim.kv.clear();
    return sim;
  };

  it("linha e atributos de outra pessoa ficam; a da pessoa é minimizada, também nas cópias", async () => {
    const dir = make();
    const db = openDiariaSubscribersDb(diariaDb(dir));
    const other = (db.prepare("SELECT subscriber_id AS id FROM identity_alias WHERE external_id = '88'").get() as { id: number }).id;
    upsertAttribute(db, other, "kit", "first_name", "Beltrana");
    db.close();
    copyFileSync(diariaDb(dir), `${diariaDb(dir)}.conflict1`);
    const clariceCopy = join(dir, "clarice-subscribers/clarice-users.db.backup-1");
    copyFileSync(join(dir, "clarice-subscribers/clarice-users.db"), clariceCopy);
    const { code, out } = await run(dir, newSim(), ["--execute"]);
    assert.equal(code, 0, out);
    for (const file of [join(dir, "clarice-subscribers/clarice-users.db"), clariceCopy]) {
      const c = openClariceDb(file);
      const name = (email: string) => (c.prepare("SELECT name FROM clarice_users WHERE email = ?").get(email) as { name: string | null }).name;
      assert.ok(!name(EMAIL), file);
      assert.equal(name(OUTRA), "Beltrana");
      c.close();
    }
    for (const file of [diariaDb(dir), `${diariaDb(dir)}.conflict1`]) {
      const d = openDiariaSubscribersDb(file);
      const dump = JSON.stringify(["identity_alias", "subscriber_attribute"].map((t) => d.prepare(`SELECT * FROM ${t}`).all()));
      d.close();
      assert.ok(!dump.includes(EMAIL) && !dump.includes("Fulana"), dump);
      assert.ok(dump.includes(OUTRA) && dump.includes("Beltrana"), dump);
    }
  });

  it("webhook do Kit que chega depois não grava o e-mail; registro numa cópia de conflito vale", async () => {
    const dir = make();
    await run(dir, newSim(), ["--execute"]);
    const ledger = join(dir, FORGET_LEDGER_RELATIVE);
    renameSync(ledger, `${ledger}.conflict1`);
    process.env.LGPD_FORGET_LEDGER_PATH = ledger;
    assert.ok(loadForgetGuard(ledger).isForgotten(EMAIL), "cópia de conflito");
    const db = openDiariaSubscribersDb(diariaDb(dir));
    recordKitWebhookEvent(db, { kit_subscriber_id: "99", email: EMAIL, type: "click", state: "active", url: `https://x.test/?e=${EMAIL}`, received_at: "2026-11-03", key: "k9" });
    const dump = JSON.stringify(["identity_alias", "kit_webhook_event"].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
    db.close();
    assert.ok(!dump.includes(EMAIL), dump);
  });

  it("ingestão do Stripe respeita quem só está no registro por hash", async () => {
    const dir = make();
    const solo = "leitor@empresa.com"; // example.com cai na auditoria de qualidade do store
    const kept = "outro@empresa.com";
    appendForgetRequest(join(dir, FORGET_LEDGER_RELATIVE), solo, ENV.POLL_SECRET, "2026-12-23", "t");
    process.env.LGPD_FORGET_LEDGER_PATH = join(dir, FORGET_LEDGER_RELATIVE);
    const src = mkdtempSync(join(tmpdir(), "lgpd-stripe-"));
    dirs.push(src);
    writeFileSync(
      join(src, "stripe-customers-a.csv"),
      `id,Email,Name,Created (UTC),Status\ncus_1,${solo},Terceira,2026-06-10 10:00,active\ncus_2,${kept},Beltrana,2026-06-10 10:00,active\n`,
    );
    const path = join(src, "clarice-users.db");
    buildClariceDb(["--db", path, "--data-dir", src, "--forget-ledger", join(src, "forget-requests.jsonl")]);
    const db = openClariceDb(path);
    const emails = db.prepare("SELECT email FROM clarice_users").all().map((r) => (r as { email: string }).email);
    db.close();
    assert.ok(emails.includes(kept) && !emails.includes(solo), emails.join());
  });

  it("--desfazer de uma pessoa mantém o pedido da outra", async () => {
    const dir = make();
    const ledger = join(dir, FORGET_LEDGER_RELATIVE);
    for (const e of [EMAIL, OUTRA]) appendForgetRequest(ledger, e, ENV.POLL_SECRET, "2026-12-23", "t");
    assert.equal((await call(dir, newSim(), ["--desfazer", "--execute"], `${EMAIL}\n${EMAIL}`)).code, 0);
    const guard = loadForgetGuard(ledger);
    assert.ok(!guard.isForgotten(EMAIL) && guard.isForgotten(OUTRA));
  });

  it("KV: tokens e histórico do formulário saem; apelido e voto de outra pessoa ficam; dry-run não apaga nada", async () => {
    const dir = make();
    const sim = newSim();
    const mine: string[] = [];
    for (const [worker, binding] of TOKEN_NAMESPACES) {
      for (const key of await tokenKvKeys(ENV.POLL_SECRET, EMAIL)) mine.push(kvKey(worker, binding, key));
    }
    const logId = createHmac("sha256", ENV.POLL_SECRET).update(`votelog:${EMAIL}`).digest("hex");
    for (const key of [
      `vote:261102:${EMAIL}`,
      `score:${EMAIL}`,
      `score-by-month:2026-11:${EMAIL}`,
      `counted:261101:${EMAIL}:stats`,
      `seq:2026-11:${EMAIL}`,
      `pending-for:${EMAIL}:1`,
      `identify-migrated:${EMAIL}:1`,
      `identify-migrated-month:2026-11:${EMAIL}:1`,
      `tema:vote:2611:${EMAIL}`,
      `score-archive:2026-10:${EMAIL}`,
      `vote-log:2026-11:261101:${logId}`,
    ]) mine.push(kvKey("poll", "POLL", key));
    mine.push(kvKey("onboarding-form", "ONBOARDING_FORM", formHistoryKey(EMAIL, "2026-11-01T00:00:00.000Z")));
    for (const key of mine) sim.kv.set(key, "{}");
    sim.kv.set(kvKey("poll", "POLL", "nickname:fulana"), EMAIL);
    const others = [kvKey("poll", "POLL", "nickname:beltrana"), kvKey("poll", "POLL", `vote:261101:${OUTRA}`), kvKey("poll", "POLL", `counted:261101:${OUTRA}:stats`)];
    for (const key of others) sim.kv.set(key, OUTRA);
    const before = [...sim.kv];
    assert.equal((await run(dir, sim)).code, 0);
    assert.deepEqual([...sim.kv], before);
    assert.ok(!sim.calls.some((c) => c.method !== "GET"));
    const { code, out } = await run(dir, sim, ["--execute"]);
    assert.equal(code, 0, out);
    assert.deepEqual(mine.filter((k) => sim.kv.has(k)), []);
    assert.ok(!sim.kv.has(kvKey("poll", "POLL", "nickname:fulana")));
    assert.deepEqual(others.filter((k) => !sim.kv.has(k)), []);
    assert.ok(sim.calls.some((c) => c.url === "contador:diaria"), "contador do É IA? chamado");
  });

  it("contador do É IA? que falha preserva o vínculo com a identidade anônima", async () => {
    const sim = newSim();
    const link = kvKey("poll", "POLL", `identify-linked:${EMAIL}:abc@web.eia.diaria.local`);
    sim.kv.set(link, "1");
    sim.pollFails = true;
    const { code, out } = await run(make(), sim, ["--execute"]);
    assert.equal(code, 1, out);
    assert.match(out, /\[falhou\] kv-poll.*contador/);
    assert.ok(sim.kv.has(link));
  });

  it("DELETE do KV que falha no meio: repetir ainda acha counted e snapshot", async () => {
    const dir = make();
    const sim = newSim();
    const counted = kvKey("poll", "POLL", `counted:261101:${EMAIL}:stats`);
    const snap = kvKey("poll", "POLL", "leaderboard-snapshot:2026-11");
    const month = kvKey("poll", "POLL", `score-by-month:2026-11:${EMAIL}`);
    for (const k of [counted, snap, month]) sim.kv.set(k, "{}");
    sim.kvFailDelete = "score-by-month";
    assert.equal((await run(dir, sim, ["--execute"])).code, 1);
    assert.ok(!sim.kv.has(counted) && !sim.kv.has(snap), "apagados antes");
    sim.kvFailDelete = undefined;
    sim.kv.set(counted, "{}");
    assert.equal((await run(dir, sim, ["--execute"])).code, 0);
    assert.ok(!sim.kv.has(counted) && !sim.kv.has(month), "sem o voto, counted é achado por listagem");
  });

  it("releituras: Beehiiv que erra ou não apaga, Kit que responde 204 e segue ativo", async () => {
    for (const [patch, expected] of [
      [{ beehiivDelete: 500 }, /\[falhou\] beehiiv.*HTTP 500/],
      [{ beehiivDelete: 204 }, /\[falhou\] beehiiv.*ainda aparecem/],
      [{ kitIgnoresUnsubscribe: true }, /\[falhou\] kit-diaria.*continua ativo/],
    ] as const) {
      const { code, out } = await run(make(), Object.assign(newSim(), patch), ["--execute"]);
      assert.equal(code, 1, out);
      assert.match(out, expected);
    }
  });

  it("atributo não texto da Brevo vira conferir, não falha", async () => {
    const { code, out } = await run(make(), Object.assign(newSim(), { brevoNumber: true }), ["--execute"]);
    assert.equal(code, 4, out);
    assert.match(out, /\[conferir\] brevo-clarice.*IDADE/);
    assert.match(out, /\[ok\] arquivos-data/);
  });

  it("cada credencial ausente deixa o seu store não verificado", async () => {
    const stores: Record<string, string> = {
      KIT_API_KEY: "kit-diaria",
      KIT_CURSOS_API_KEY: "kit-cursos",
      BREVO_CLARICE_API_KEY: "brevo-clarice",
      BREVO_DIARIA_API_KEY: "brevo-diaria",
      BEEHIIV_API_KEY: "beehiiv",
      CLOUDFLARE_ACCOUNT_ID: "kv-tokens",
      CLOUDFLARE_API_TOKEN: "kv-formulario",
      POLL_SECRET: "kv-tokens",
      ADMIN_SECRET: "kv-poll",
    };
    const dir = make();
    for (const [name, id] of Object.entries(stores)) {
      const env: NodeJS.ProcessEnv = { ...ENV, LGPD_FORGET_KEY: "chave-do-registro", [name]: undefined };
      const { code, out } = await call(dir, newSim(), [], EMAIL, env);
      // ADMIN_SECRET só é usado ao apagar: no dry-run o KV é lido normalmente.
      if (name !== "ADMIN_SECRET") {
        assert.equal(code, 1, name);
        assert.match(out, new RegExp(`\\[nao_verificado\\] ${id}`), name);
      } else {
        const sim = newSim();
        const twice = `${EMAIL}\n${EMAIL}`;
        await call(dir, sim, [], EMAIL);
        const done = await call(dir, sim, ["--execute"], twice, env);
        assert.match(done.out, /\[nao_verificado\] kv-poll.*ADMIN_SECRET/);
      }
    }
  });

  it("o dry-run de uma pessoa não libera a execução de outra", async () => {
    const dir = make();
    await call(dir, newSim(), [], EMAIL);
    assert.equal((await call(dir, newSim(), ["--execute"], `${OUTRA}\n${OUTRA}`)).code, 2);
  });

  it("variante do Gmail que só está em arquivo é procurada no remoto", async () => {
    const dir = make();
    const typed = "leitorficticio@gmail.com";
    const variant = "leitor.ficticio+x@gmail.com";
    writeFileSync(join(dir, "brevo-diaria/variante.csv"), `email\n${variant}\n`);
    const sim = Object.assign(newSim(), { known: variant });
    const { code, out } = await call(dir, sim, [], typed);
    assert.equal(code, 0, out);
    assert.match(out, /variantes de endereço achadas nos stores locais: 1/);
    assert.ok(sim.calls.some((c) => c.url.includes("api.kit.com") && c.url.includes(encodeURIComponent(variant))), "consulta remota");
    const subject: Subject = { emails: new Set([typed]), kitIds: new Set(), keys: new Set([typed]), kitCancelledNow: new Set(), token: () => "lgpd:x" };
    const result = runDataFiles(dir, subject, true);
    assert.equal(result.status, "falhou");
    assert.match(result.detail, /variante de endereço não vista/);
    assert.ok(readFileSync(join(dir, "brevo-diaria/variante.csv"), "utf8").includes(variant), "nada gravado");
  });

  it("endereço errado sai 3 mesmo com arquivo que o comando não abre, e o dry-run não diz TRATADO", async () => {
    const dir = make();
    writeFileSync(join(dir, "clarice-subscribers/lista.xlsx"), "x");
    const wrong = await call(dir, await gone(dir), [], "ninguem@example.com");
    assert.equal(wrong.code, 3, wrong.out);
    assert.match(wrong.out, /\[conferir\].*lista\.xlsx/);
    const right = await run(dir, newSim());
    assert.equal(right.code, 4, right.out);
    assert.ok(!right.out.includes("TRATADO") && right.out.includes("SIMULAÇÃO"), right.out);
  });

  it("falha somada a conferir sai 1", async () => {
    const sim = Object.assign(newSim(), { brevoNumber: true });
    sim.fail.add("brevo-diaria");
    const { code, out } = await run(make(), sim, ["--execute"]);
    assert.match(out, /\[conferir\] brevo-clarice/);
    assert.equal(code, 1, out);
  });

  it("formato desconhecido, compactado ou UTF-16 vira conferir, nos arquivos tratados e na varredura", async () => {
    const dir = make();
    for (const [path, content] of [
      ["clarice-subscribers/onda.tar.gz", gzipSync(EMAIL)],
      ["clarice-subscribers/copia.db.gz", gzipSync(EMAIL)],
      ["clarice-subscribers/u16.csv", Buffer.from(`\ufeffemail\n${EMAIL}\n`, "utf16le")],
      ["pasta-nova/x.bin", Buffer.from([0x78, 0x00])],
      ["pasta-nova/clarice-users.db.tar.gz", gzipSync("x")],
    ] as const) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    const { code, out } = await run(dir, newSim(), ["--execute"]);
    assert.equal(code, 4, out);
    for (const name of ["onda.tar.gz", "copia.db.gz", "u16.csv"]) assert.match(out, new RegExp(`\\[conferir\\] arquivos-data.*${name}`));
    assert.match(out, /\[conferir\] varredura.*x\.bin/);
    assert.match(out, /varredura.*clarice-users\.db\.tar\.gz/);
  });

  it("o dry-run já acusa o arquivo que não dá para limpar, sem gravar", async () => {
    const dir = make();
    const latin = join(dir, "clarice-subscribers/latin.csv");
    const content = Buffer.from(`email,nome\n${EMAIL},a\n${OUTRA},Jos\u00e9\n`, "latin1");
    writeFileSync(latin, content);
    writeFileSync(join(dir, "clarice-subscribers/ids.json"), `[{"email":"${EMAIL}"},{"id":12345678901234567890}]`);
    const { code, out } = await run(dir, newSim());
    assert.equal(code, 1, out);
    assert.match(out, /latin\.csv: arquivo que não é UTF-8/);
    assert.match(out, /ids\.json: inteiro grande demais/);
    assert.deepEqual(readFileSync(latin), content);
  });

  it("toda linha do plano aparece na saída", async () => {
    const { out } = await run(make(), newSim(), ["--execute"]);
    for (const store of LGPD_STORES) assert.match(out, new RegExp(`\\] ${store.id} \\(`), store.id);
  });

  // ── #16499 ──────────────────────────────────────────────────────────────

  const subjectFor = (email: string): Subject => ({
    emails: new Set([email]),
    kitIds: new Set(),
    keys: new Set([email]),
    kitCancelledNow: new Set(),
    token: () => "lgpd:x",
  });
  const put = (dir: string, path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };

  it("apelido, placar arquivado e log de voto da identidade anônima vinculada saem; o vínculo sai por último", async () => {
    const dir = make();
    const sim = newSim();
    const poll = kvNamespaceId("poll", "POLL");
    const anon = "0f0f0f0f-aaaa@web.eia.diaria.local";
    const logId = createHmac("sha256", ENV.POLL_SECRET).update(`votelog:${anon}`).digest("hex");
    const link = `${poll}|web:identify-linked:${EMAIL}:${anon}`;
    const mine = [`web:nickname:apelido`, `web:score-archive:2026-10:${anon}`, `web:vote-log:2026-11:261101:${logId}`];
    sim.kv.set(link, "1");
    sim.kv.set(`${poll}|web:nickname:apelido`, anon);
    sim.kv.set(`${poll}|web:score-archive:2026-10:${anon}`, "{}");
    sim.kv.set(`${poll}|web:vote-log:2026-11:261101:${logId}`, "{}");
    // Falha no meio: o vínculo fica, e é por ele que a repetição acha a identidade.
    sim.kvFailDelete = "score-archive:";
    const failed = await run(dir, sim, ["--execute"]);
    assert.equal(failed.code, 1, failed.out);
    assert.ok(sim.kv.has(link), "vínculo apagado antes do que depende dele");
    sim.kvFailDelete = undefined;
    const again = await run(dir, sim, ["--execute"]);
    assert.equal(again.code, 0, again.out);
    for (const k of mine) assert.ok(!sim.kv.has(`${poll}|${k}`), k);
    assert.ok(!sim.kv.has(link));
  });

  it("texto de extensão desconhecida sem o endereço não impede a saída 0", async () => {
    const dir = make();
    put(dir, "clarice-subscribers/ajuste.patch", `+++ b/x\n+envio para ${OUTRA}\n`);
    put(dir, "analysis/grafico.svg", "<svg><text>diar.ia.br</text></svg>");
    put(dir, "pasta-nova/config.yaml", "a: 1\n");
    const { code, out } = await run(dir, newSim(), ["--execute"]);
    assert.equal(code, 0, out);
    assert.ok(!out.includes("[conferir]"), out);
  });

  it("com o endereço em texto que o comando não reescreve sai 4, separado do que não se lê, sem corte na lista", async () => {
    const dir = make();
    put(dir, "analysis/nota.yaml", `contato: ${EMAIL}\n`);
    put(dir, "pasta-nova/copia.patch", `+${EMAIL}\n`);
    for (let i = 0; i < 60; i++) put(dir, `clarice-subscribers/plan-${String(i).padStart(2, "0")}.pdf`, "x");
    const { code, out } = await run(dir, newSim(), ["--execute"]);
    assert.equal(code, 4, out);
    assert.match(out, /arquivos-data.*precisa de mão \(1\): analysis\/nota\.yaml; formato que não consigo ler \(60 arquivos, sempre os mesmos\)/);
    assert.match(out, /varredura.*precisa de mão \(2\):/);
    assert.match(out, /pasta-nova\/copia\.patch/);
    assert.match(out, /plan-59\.pdf/);
    assert.ok(!out.includes("e mais"), out);
  });

  it("endereço que só está em texto de extensão desconhecida não sai como não encontrado", async () => {
    const dir = make();
    put(dir, "analysis/nota.yaml", "contato: so-aqui@example.com\n");
    const { code, out } = await call(dir, await gone(dir), [], "so-aqui@example.com");
    assert.equal(code, 4, out);
  });

  it("endereço colado a outro texto, em extensão desconhecida, ainda pede conferência", async () => {
    for (const content of [`to=mailto%3A${EMAIL}\n`, `${EMAIL}.antigo\n`, `+${EMAIL}\n`]) {
      const dir = make();
      put(dir, "analysis/colado.patch", content);
      const { code, out } = await run(dir, newSim(), ["--execute"]);
      assert.equal(code, 4, out);
      assert.match(out, /precisa de mão \(1\): analysis\/colado\.patch/);
    }
  });

  it("no Windows a linha suprimida do store da Clarice também é reconhecida como retida", () => {
    assert.ok(isSuppressedClariceStore("clarice-subscribers\\clarice-users.db"));
    assert.ok(isSuppressedClariceStore("clarice-subscribers/clarice-users.db.conflict1"));
    assert.ok(!isSuppressedClariceStore("clarice-subscribers\\clarice-users.db.gz"));
    assert.ok(!isSuppressedClariceStore("pasta-nova\\clarice-users.db"));
  });

  it("comprovante da espera ilegível reinicia a espera, sem dado pessoal", async () => {
    const dir = make();
    const sim = newSim();
    sim.webhook = false;
    await run(dir, sim, ["--execute"]);
    const name = readdirSync(join(dir, "lgpd")).find((f) => f.startsWith("diaria-lgpd-kitcancel-"))!;
    const receipt = join(dir, "lgpd", name);
    writeFileSync(receipt, "{quebrado");
    const before = Date.now();
    const again = await run(dir, sim, ["--execute"]);
    assert.equal(again.code, 1, again.out);
    assert.match(again.out, /\[nao_verificado\] kv-kit-events/);
    const saved = readFileSync(receipt, "utf8");
    assert.ok(Date.parse(JSON.parse(saved).since) >= before - 1000, saved);
    assert.ok(!saved.includes("@"), saved);
  });

  it("arquivo sem o endereço não é relido entre a descoberta e a limpeza", () => {
    const dir = make();
    const subject = subjectFor(EMAIL);
    const path = join(dir, "clarice-subscribers/sem.csv");
    put(dir, "clarice-subscribers/sem.csv", `email\n${OUTRA}\n`);
    assert.deepEqual(discoverSubject(dir, subject), []);
    chmodSync(path, 0o000); // tamanho e mtime iguais: uma 2ª leitura daria erro
    try {
      const result = runDataFiles(dir, subject, false);
      assert.notEqual(result.status, "falhou", result.detail);
    } finally {
      chmodSync(path, 0o600);
    }
  });

  it("variante e id do Kit que só existem em cópia do SQLite entram na descoberta", () => {
    const dir = make();
    const email = "leitorficticio@gmail.com";
    const variant = "leitor.ficticio@gmail.com";
    const clarice = openClariceDb(join(dir, "clarice-subscribers/clarice-users.db.conflict1"));
    clarice.prepare("INSERT INTO clarice_users (email, name) VALUES (?, ?)").run(variant, "Fulana");
    clarice.close();
    const db = openDiariaSubscribersDb(join(dir, "diaria-subscribers/diaria-subscribers.db.conflict1"));
    ensureSubscriber(db, "kit", "99", "leitor.ficticio+x@gmail.com");
    db.close();
    const subject = subjectFor(email);
    assert.deepEqual(discoverSubject(dir, subject), []);
    assert.ok(subject.emails.has(variant), [...subject.emails].join());
    assert.ok(subject.emails.has("leitor.ficticio+x@gmail.com"));
    assert.ok(subject.kitIds.has("99"));
  });

  it("evento de webhook sem subscriber_id conta como registro, não como nada", () => {
    const dir = make();
    const email = "so-webhook@example.com";
    const db = openDiariaSubscribersDb(join(dir, "diaria-subscribers/diaria-subscribers.db"));
    db.prepare(
      "INSERT INTO kit_webhook_event (subscriber_id, kit_subscriber_id, email, type, received_at, event_key, ingested_at) VALUES (NULL, '555', ?, 'bounce', '2026-11-01', 'ev:x', '2026-11-01')",
    ).run(email);
    const orphans = db.prepare("SELECT COUNT(*) AS n FROM kit_webhook_event WHERE subscriber_id IS NULL").get() as { n: number };
    db.close();
    assert.equal(orphans.n, 1, "fixture: evento sem subscriber_id");
    const result = runDiariaStore(dir, subjectFor(email), false);
    assert.equal(result.status, "ok", result.detail);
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
    const path = join(dir, "lgpd", "a.jsonl");
    appendForgetRequest(path, " Diaria.Editor+News@GoogleMail.com ", "chave", "2026-12-23", "t");
    appendForgetRequest(path, "ana@example.com", "chave", "2026-12-23", "t");
    const guard = loadForgetGuard(path);
    assert.ok(guard.isForgotten("diariaeditor@gmail.com"));
    assert.ok(guard.isForgotten("  ANA@Example.com "));
    assert.ok(!guard.isForgotten("ana+news@example.com"));
  });

  it("chave trocada lança em vez de esquecer o pedido", () => {
    const path = join(dir, "lgpd", "b.jsonl");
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
    assert.throws(() => scrubText(subject, "csv", `email\n${`${EMAIL}\n`.repeat(101)}`), /mais de 100 registros/);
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
    // O Windows não guarda o modo do arquivo (#16588).
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  });

  it("HTML: o bloco JSON é limpo como JSON; endereço fora dele pede conferência", () => {
    const flags = { review: false };
    const block = (list: unknown[]) => `<p>x</p><script type="application/json" id="d">${JSON.stringify(list)}</script>`;
    const person = { email: EMAIL, nome: "Fulana", fone: "000" };
    assert.equal(scrubText(subject, "html", block([person, { email: OUTRA }]), flags), block([{ email: OUTRA }]));
    assert.equal(flags.review, false);
    assert.ok(!scrubText(subject, "html", `<td>${EMAIL}</td>`, flags).includes(EMAIL));
    assert.equal(flags.review, true);
  });

  it("JSON e JSONL: teto de remoções; o topo com listas não sai inteiro; from e address são de dono", () => {
    const many = Array.from({ length: 101 }, () => ({ email: EMAIL }));
    assert.throws(() => scrubText(subject, "json", JSON.stringify(many)), /mais de 100/);
    assert.throws(() => scrubText(subject, "jsonl", many.map((m) => JSON.stringify(m)).join("\n")), /mais de 100/);
    const flags = { review: false };
    const top = JSON.parse(scrubText(subject, "json", JSON.stringify({ email: EMAIL, itens: [{ email: OUTRA }] }), flags));
    assert.deepEqual(top, { email: "lgpd:x", itens: [{ email: OUTRA }] });
    assert.equal(flags.review, true);
    for (const key of ["from", "address", "remetente"]) {
      assert.equal(scrubText(subject, "json", JSON.stringify([{ [key]: `Fulana <${EMAIL}>`, t: 1 }])), "[]", key);
    }
    const other = { review: false };
    scrubText(subject, "csv", `email,contato\n${OUTRA},${EMAIL}\n`, other);
    assert.equal(other.review, true);
    const affiliate = { review: false };
    scrubText(subject, "csv", `email,affiliate\n${OUTRA},${EMAIL}\n`, affiliate);
    assert.equal(affiliate.review, false);
  });

  it("texto longo sem @ não trava o extrator", () => {
    const long = `${"a".repeat(3_000_000)} ${EMAIL} ${"b.".repeat(500_000)}`;
    const start = Date.now();
    assert.deepEqual(emailsIn(long), [EMAIL]);
    assert.deepEqual(emailsIn("a".repeat(3_000_000)), []);
    assert.ok(Date.now() - start < 10_000);
  });

  it("registro ilegível lança; só arquivo ausente conta como vazio", () => {
    const path = join(dir, "pasta.jsonl");
    mkdirSync(path);
    assert.throws(() => loadForgetGuard(path), /EISDIR/);
    assert.equal(loadForgetGuard(join(dir, "nao-existe.jsonl")).size, 0);
  });

  it("CLI da Clarice sai 1 quando a Brevo não zera um atributo", async () => {
    const db = join(dir, "clarice.db");
    openClariceDb(db).close();
    const code = await clariceForget(["add", "--email", EMAIL, "--db", db, "--ledger", join(dir, "forget-requests.jsonl")], {
      brevoMinimize: async () => ({ status: "ok", lists_unlinked: [], attributes_cleared: [], attributes_kept: [], attributes_failed: ["NOME"] }),
    });
    assert.equal(code, 1);
  });

  it("texto do plano: sem número de issue, abandono de carrinho separado e pendente", () => {
    assert.ok(!LGPD_STORES.some((s) => /#\d|contratual|histórico do repositório/.test(s.reason + s.where)));
    assert.match(LGPD_STORES.find((s) => s.id === "hotmart-abandono")!.reason, /retenção em revisão/);
  });
});
