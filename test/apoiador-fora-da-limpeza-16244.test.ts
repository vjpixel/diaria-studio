/**
 * test/apoiador-fora-da-limpeza-16244.test.ts (#16244)
 *
 * Regressão: a limpeza de inativos (sunset + supressão por score na Brevo)
 * removeu um apoiador pago porque nenhum dos caminhos olhava o apoio.
 * Dados fictícios (example.com).
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadApoiadoresAtivos, motivoProtecaoApoio, type ApoiadoresAtivos } from "../scripts/lib/apoiador-ativo.ts";
import { selectDeadSubscribers, formatDryRunReport, SUNSET_THRESHOLDS } from "../scripts/sunset-dead-subscribers.ts";
import { runEvaluation } from "../scripts/evaluate-brevo-diaria.ts";
import { runKitFrioSync, type KitFrioDeps } from "../scripts/sync-kit-frio.ts";
import type { BrevoDiariaContact } from "../scripts/lib/brevo-diaria-store.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-12-01T12:00:00Z"); // virada do mês
const tmps: string[] = [];
after(() => tmps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const paid = (value: number, fetchedAt = NOW.toISOString()) => ({ isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: value, fetchedAt });
const unpaid = (fetchedAt = NOW.toISOString()) => ({ isBacker: true, isPaidThisMonth: false, fetchedAt });

function fixture(opts: { current?: unknown; previous?: unknown; contacts?: string[] } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "apoiador-16244-"));
  tmps.push(root);
  const dir = join(root, "data", "apoia-se", "camp");
  mkdirSync(dir, { recursive: true });
  const contacts = opts.contacts ?? ["virada@example.com", "parou@example.com"];
  writeFileSync(
    join(root, "data", "apoia-se", "contacts.jsonl"),
    contacts.map((email, i) => JSON.stringify({ id: `c${i}`, name: `C${i}`, emails: [email], notes: "" })).join("\n") + "\n",
  );
  // virada do mês: quem pagou em novembro ainda não pagou dezembro.
  const current = "current" in opts ? opts.current : { "virada@example.com": unpaid(), "parou@example.com": unpaid() };
  const previous = "previous" in opts ? opts.previous : { "virada@example.com": paid(25), "parou@example.com": unpaid() };
  const write = (name: string, v: unknown) => {
    if (v !== undefined) writeFileSync(join(dir, name), typeof v === "string" ? v : JSON.stringify(v));
  };
  write("2026-12.json", current);
  write("2026-11.json", previous);
  return root;
}

const load = (root: string, now = NOW) => loadApoiadoresAtivos(root, { campaign: "camp", now });
const OK: ApoiadoresAtivos = { ok: true, emails: new Set(["apoiador@example.com"]) };
const SEM_DADOS: ApoiadoresAtivos = { ok: false, reason: "cache velho" };

describe("loadApoiadoresAtivos (#16244)", () => {
  it("quem pagou no mês anterior segue protegido na virada; quem não pagou, não", () => {
    const a = load(fixture());
    assert.equal(a.ok, true);
    assert.equal(motivoProtecaoApoio(a, "Virada@Example.com"), "apoiador_ativo");
    assert.equal(motivoProtecaoApoio(a, "parou@example.com"), null);
  });

  it("contato sem resposta no mês corrente (nível desconhecido) é protegido", () => {
    const a = load(fixture({ contacts: ["virada@example.com", "novo@example.com"] }));
    assert.equal(motivoProtecaoApoio(a, "novo@example.com"), "apoiador_ativo");
  });

  for (const [caso, root, now] of [
    ["cache corrente ausente", () => fixture({ current: undefined }), NOW],
    ["cache anterior ausente", () => fixture({ previous: undefined }), NOW],
    ["cache ilegível", () => fixture({ current: "{lixo" }), NOW],
    ["cache velho", () => fixture(), new Date("2026-12-09T12:00:00Z")],
    ["sem data/", () => join(tmpdir(), "nao-existe-16244"), NOW],
  ] as const) {
    it(`fail-closed: ${caso} ⇒ ninguém é removível`, () => {
      const a = load(root(), now);
      assert.equal(a.ok, false);
      assert.equal(motivoProtecaoApoio(a, "qualquer@example.com"), "apoios_indisponiveis");
    });
  }
});

describe("sunset — apoiador inativo na seleção (#16244)", () => {
  const dead = (email: string) => ({
    id: email,
    email,
    status: "active",
    created: Date.parse("2026-01-01T00:00:00Z") / 1000,
    stats: { total_received: 95, total_unique_opened: 6, total_unique_clicked: 0 },
  });
  const subs = [dead("apoiador@example.com"), dead("outro@example.com")] as never;

  it("fica fora da seleção, com o motivo no relatório", () => {
    const r = selectDeadSubscribers(subs, SUNSET_THRESHOLDS, "2026-12-01", OK);
    assert.deepEqual(r.selected.map((s) => s.email), ["outro@example.com"]);
    assert.deepEqual(r.protected, [{ email: "apoiador@example.com", reason: "apoiador_ativo" }]);
    assert.match(formatDryRunReport(r), /1 fora da seleção: apoiador ativo/);
  });

  it("apoios indisponíveis ⇒ ninguém é selecionado", () => {
    const r = selectDeadSubscribers(subs, SUNSET_THRESHOLDS, "2026-12-01", SEM_DADOS);
    assert.equal(r.selected.length, 0);
    assert.match(formatDryRunReport(r), /apoios indisponíveis/);
  });

  it("o CLI passa a proteção adiante (campanha sem cache ⇒ aviso e 0 candidatos)", () => {
    const root = mkdtempSync(join(tmpdir(), "sunset-16244-"));
    tmps.push(root);
    const dir = join(root, "2026-12-01");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "subscribers.jsonl"), [dead("outro@example.com")].map((s) => JSON.stringify(s)).join("\n") + "\n");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ subscribers: { status: "complete", count: 1 } }));
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", resolve(ROOT, "scripts/sunset-dead-subscribers.ts"), "--root", root, "--snapshot", "2026-12-01"],
      { cwd: ROOT, encoding: "utf8", env: { ...process.env, APOIA_SE_CAMPAIGN: "campanha-inexistente-16244" } },
    );
    assert.match(r.stderr, /apoios indisponíveis/);
    assert.match(r.stdout, /0 candidato\(s\) a sunset/);
  });
});

describe("evaluate-brevo-diaria — supressão por score (#16244)", () => {
  const contact = (email: string): BrevoDiariaContact => ({
    email,
    beehiiv_subscription_id: `sub_${email}`,
    status: "in_brevo",
    opens_count: 0,
    sends_count: 5,
    last_open_rate: null,
    added_at: "2026-07-01T00:00:00.000Z",
    last_evaluated_at: null,
  });
  // Sem brevoApiKey + dry-run: decide pelos contadores do store, sem rede.
  const run = (apoiadores: ApoiadoresAtivos) => {
    const contacts = [contact("apoiador@example.com"), contact("outro@example.com")];
    return runEvaluation({
      contacts,
      store: { contacts },
      push: false,
      publicationId: "pub_1",
      beehiivApiKey: "k",
      brevoApiKey: undefined,
      listId: 7,
      log: () => {},
      apoiadores,
    });
  };
  const origFetch = globalThis.fetch;
  const offline = async <T>(fn: () => Promise<T>): Promise<T> => {
    globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    try {
      return await fn();
    } finally {
      globalThis.fetch = origFetch;
    }
  };

  it("apoiador é mantido; o outro é suprimido", async () => {
    const r = await offline(() => run(OK));
    assert.equal(r.suppressed, 1);
    assert.equal(r.keptApoiador, 1);
    assert.equal(r.kept, 1);
  });

  it("apoios indisponíveis ⇒ nenhuma supressão", async () => {
    const r = await offline(() => run(SEM_DADOS));
    assert.equal(r.suppressed, 0);
    assert.equal(r.keptApoiosIndisponiveis, 2);
  });
});

describe("sync-kit-frio — frio é desativação por inatividade (#16244)", () => {
  const now = NOW.getTime();
  const DAY = 86_400_000;
  const registry = Array.from({ length: 100 }, (_, i) => ({
    broadcastId: i + 1,
    sentAt: new Date(now - (100 - i) * DAY).toISOString(),
    edition: `e${i}`,
  }));
  // example.edu: reservado, mas fora de `matchFixtureEmail` (que o frio pula).
  const emails = ["apoiador@example.edu", "outro@example.edu"];
  const run = async (apoiadores: ApoiadoresAtivos) => {
    const tagged: number[] = [];
    const deps: KitFrioDeps = {
      nowMs: now,
      log: () => {},
      apoiadores: () => apoiadores,
      readDiariaRegistry: () => registry,
      readSemanalRegistry: () => [],
      listKitActive: async () =>
        emails.map((email, i) => ({ id: i + 1, email, created_at: new Date(now - 60 * DAY).toISOString(), tagNames: [], fields: {} })),
      fetchEngagement: async (id) => ({ broadcastId: id, delivered: emails, opens: [], clicks: [] }),
      findTagId: async () => 900,
      tag: async (_t, id) => void tagged.push(id),
      untag: async () => {},
      listComplainedEmails: async () => [],
      readPause: () => ({ paused: false }),
      writePause: () => {},
      raiseAlarm: () => {},
      appendLog: () => {},
    };
    const cfg = {
      kit: {
        frio: { enabled: true, semanal_enabled: true, segmento_exclui_frio_confirmado: true },
        diaria_exclusion_segment: { enabled: true, segment_id: 1 },
      },
    };
    const r = await runKitFrioSync(cfg, { push: true }, deps);
    return { r, tagged };
  };

  it("apoiador não recebe frio; apoios indisponíveis ⇒ ninguém recebe", async () => {
    const ok = await run({ ok: true, emails: new Set([emails[0]!]) });
    assert.deepEqual(ok.tagged, [2]);
    assert.equal(ok.r.skipped.apoiador_ativo, 1);
    assert.deepEqual((await run(SEM_DADOS)).tagged, []);
  });
});

it("os CLIs passam a proteção de apoio (#16244)", () => {
  for (const [file, re] of [
    ["scripts/evaluate-brevo-diaria.ts", /\n\s+apoiadores, \/\/ #16244\n/],
    ["scripts/sync-kit-frio.ts", /const a = loadApoiadoresAtivos\(ROOT\); \/\/ #16244/],
    ["scripts/sync-kit-sem-abertura-to-brevo.ts", /apoiadores: \(\) => loadApoiadoresAtivos\(ROOT\)/],
  ] as const) {
    assert.match(readFileSync(resolve(ROOT, file), "utf8"), re, file);
  }
});
