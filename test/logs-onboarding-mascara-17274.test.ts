/**
 * #17274 — saídas de log do onboarding não gravam endereço inteiro. Só
 * endereços fictícios; o Kit é um servidor local (`KIT_API_URL`).
 * A colisão do `clarice-envio-run.ts` é coberta em `clarice-envio-run.test.ts`.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderSeedPlan, type SeedPlan } from "../scripts/lib/onboarding-seed.ts";
import { renderWatchDecision, type WatchDecision } from "../scripts/lib/onboarding-returning-watch.ts";
import { formatCancelPendingOutput } from "../scripts/onboarding-welcome-run.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ERRO = "falha.ficticia@example.com";
const ESPERA = "espera.ficticia@example.com";
const NOVO = "novo.ficticio@example.com";

let server: Server;
let baseUrl = "";
let dir = "";

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "mascara-17274-"));
  server = createServer((req, res) => {
    const email = new URL(req.url ?? "/", "http://x").searchParams.get("email_address");
    res.setHeader("content-type", "application/json");
    if (email === ERRO) {
      res.statusCode = 400;
      res.end(JSON.stringify({ errors: [`consulta inválida para ${email}`] }));
      return;
    }
    res.end(JSON.stringify({ subscribers: [], pagination: { has_next_page: false, end_cursor: null } }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Assíncrono: o servidor local roda neste mesmo processo. */
function run(script: string, args: string[]): Promise<{ status: number | null; out: string }> {
  return new Promise((ok, fail) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, script), ...args], {
      cwd: ROOT,
      env: { ...process.env, KIT_API_URL: baseUrl, KIT_API_KEY: "chave-ficticia" },
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("error", fail);
    child.on("close", (status) => ok({ status, out }));
  });
}

function watch(extra: string[]) {
  const watchlist = join(dir, "watchlist.json");
  writeFileSync(
    watchlist,
    JSON.stringify({
      entries: [ERRO, ESPERA].map((email) => ({ email, added_at: "2026-04-01T00:00:00Z", reason: "teste", resolved_at: null })),
    }),
  );
  return run("scripts/onboarding-watch-returning.ts", [
    "--watchlist", watchlist, "--store", join(dir, "store.json"), "--env-root", dir, ...extra,
  ]);
}

describe("#17274: onboarding-watch-returning.ts", () => {
  it("linha por pessoa e erro de consulta saem mascarados", async () => {
    const r = await watch([]);
    assert.match(r.out, /aguardando · e\*\*\*@example\.com/, r.out);
    assert.match(r.out, /ERRO consultando f\*\*\*@example\.com/, r.out);
    assert.ok(!r.out.includes(ERRO), r.out);
    assert.ok(!r.out.includes(ESPERA), r.out);
  });

  it("--show-emails mostra os endereços", async () => {
    const r = await watch(["--show-emails"]);
    assert.ok(r.out.includes(ERRO) && r.out.includes(ESPERA), r.out);
  });

  it("--add mascara o endereço", async () => {
    const r = await run("scripts/onboarding-watch-returning.ts", [
      "--add", NOVO, "--reason", "teste", "--watchlist", join(dir, "vazia.json"), "--env-root", dir,
    ]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /n\*\*\*@example\.com SERIA adicionado/);
    assert.ok(!r.out.includes(NOVO), r.out);
  });

  it("todas as decisões saem mascaradas por padrão", () => {
    const decisions: WatchDecision[] = [
      { kind: "aguardando", email: NOVO },
      { kind: "nao-active", email: NOVO, state: "inactive" },
      { kind: "ja-no-store", email: NOVO, detalhe: `já existe como ${NOVO}` },
      { kind: "data-invalida", email: NOVO, created_at: "x" },
      { kind: "semear", email: NOVO, kitId: 1, seedEmail1SentAt: "2026-04-01T00:00:00Z", reason: "teste" },
    ];
    for (const d of decisions) assert.ok(!renderWatchDecision(d, []).includes(NOVO), d.kind);
  });
});

describe("#17274: onboarding-welcome-run.ts", () => {
  const results = [
    { subscription_id: "1", email: NOVO, field: "email1_brevo_id" as const, id: "<a>", ok: false, error: `DELETE de ${NOVO} falhou` },
  ];

  it("JSON do --cancel-pending mascara e --show-emails mostra", () => {
    const out = formatCancelPendingOutput(results, []);
    assert.ok(!out.includes(NOVO), out);
    assert.equal(JSON.parse(out).results[0].email, "n***@example.com");
    assert.ok(formatCancelPendingOutput(results, ["--show-emails"]).includes(NOVO));
  });

  it("plano de semeadura (e recusas) mascara por padrão", () => {
    const planOk = {
      ok: true,
      refusals: [],
      entries: [{ key: "1", subscription_id: "1", email: NOVO, email1_sent_at: null }],
    } as unknown as SeedPlan;
    const planNo = { ok: false, entries: [], refusals: [{ email: NOVO, reason: "nao_encontrado_no_kit" }] } as unknown as SeedPlan;
    for (const plan of [planOk, planNo]) {
      const out = renderSeedPlan(plan, { send: false, seededBy: "teste", argv: [] });
      assert.ok(!out.includes(NOVO), out);
      assert.match(out, /n\*\*\*@example\.com/);
    }
  });
});

describe("#17274: onboarding-kit-transport-run.ts", () => {
  it("aceita --show-emails (antes: flag desconhecida, exit 2)", async () => {
    const config = join(dir, "platform.config.json");
    writeFileSync(config, JSON.stringify({ onboarding: { kit_transport: { enabled: false } } }));
    const r = await run("scripts/onboarding-kit-transport-run.ts", [
      "--show-emails", "--skip-if-disabled", "--config", config, "--env-root", dir,
    ]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /"mode":"skip"/);
  });
});
