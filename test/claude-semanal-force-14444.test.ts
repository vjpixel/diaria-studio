/**
 * test/claude-semanal-force-14444.test.ts (#14444)
 *
 * Regressão: `--send --force` sobre uma semana `sent` cujo broadcast anterior
 * ainda está AGENDADO no Kit criava um segundo broadcast, e a audiência
 * recebia os dois e-mails. Agora o `--force` lê o broadcast anterior antes de
 * qualquer escrita e recusa (guard, sem POST) enquanto ele puder sair. Kit
 * MOCKADO: nenhum teste chama a API de verdade.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSemanalGuardError, type ClaudeSemanalDraft } from "../scripts/lib/claude-semanal.ts";
import { claudeSemanalPaths } from "../scripts/lib/claude-semanal-store.ts";
import {
  buildClaudeSemanalDescription,
  claudeSemanalExitCode,
  forceOverSentProblem,
  runClaudeSemanal,
  type ClaudeSemanalDeps,
} from "../scripts/publish-claude-semanal-kit.ts";
import { KitApiError } from "../scripts/lib/kit-client.ts";
import type { CreateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";

const WEEK = "261129";
const NOW = new Date("2026-11-28T15:00:00.000Z");
const PRIOR_ID = 7777;
const NEW_ID = 9001;

const CONFIG = {
  audience_tag: "claude-semanal",
  audience_niveis: ["patrono"],
  send_weekday: 0,
  send_time_brt: "08:00",
  min_items: 8,
  max_items: 15,
  sources: [{ name: "Blog do Claude", url: "https://claude.com/resources/articles/rss.xml", kind: "rss" }],
};

function draft(): ClaudeSemanalDraft {
  const items = Array.from({ length: 10 }, (_, i) => ({
    title: `Recurso novo ${i + 1}`,
    resumo: "O app ganhou um recurso. Vale para os planos Pro e Max.",
    como_usar: "No app, abra um projeto e ative o recurso em Configurações.",
    url: `https://claude.com/blog/novo-${i + 1}`,
  }));
  return {
    week: WEEK,
    subject: "Claude ganha memória nos projetos",
    intro: "A semana trouxe memória nos projetos.",
    sections: [
      { id: "lancamentos", items: items.slice(0, 3) },
      { id: "dia-a-dia", items: items.slice(3, 6) },
      { id: "claude-code", items: items.slice(6, 8) },
      { id: "aprenda", items: items.slice(8) },
    ],
  };
}

const PRIOR_SENT = {
  status: "sent",
  week: WEEK,
  broadcastId: PRIOR_ID,
  subject: "Texto antigo",
  sendAt: "2026-11-29T11:00:00.000Z",
  late: false,
  audienceTag: "claude-semanal",
  audienceTagId: 42,
  audienceMemberCount: 7,
  audienceVerification: { status: "confirmed" },
  volume: { kind: "ok", count: 10 },
  items: [{ url: "https://claude.com/blog/antigo-1", title: "Antigo", section: "lancamentos" }],
  createdAt: "2026-11-28T10:00:00.000Z",
};

interface Calls {
  created: CreateBroadcastInput[];
  gets: number[];
}

/** `prior` = resposta do GET do broadcast anterior (ou erro a lançar). */
function deps(calls: Calls, prior: Record<string, unknown> | Error): Partial<ClaudeSemanalDeps> {
  return {
    findTagId: async () => 42,
    countTagMembers: async () => 7,
    createBroadcast: async (input) => {
      calls.created.push(input);
      return { id: NEW_ID };
    },
    getBroadcast: async (id) => {
      calls.gets.push(id);
      if (id === PRIOR_ID) {
        if (prior instanceof Error) throw prior;
        return prior;
      }
      const last = calls.created.at(-1);
      return { subscriber_filter: last?.subscriber_filter, status: "scheduled", send_at: last?.send_at, public: false };
    },
    deleteBroadcast: async () => {},
    resolveKitConfig: () => ({ ok: true, config: { apiKey: "test", baseUrl: "https://kit.invalid" } }) as never,
    sleep: async () => {},
  };
}

describe("--force sobre semana sent confere o broadcast anterior (#14444)", () => {
  let dir: string;
  const logs: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-semanal-14444-"));
    logs.length = 0;
    writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ kit_claude_semanal: CONFIG }));
    const p = claudeSemanalPaths(dir, WEEK);
    mkdirSync(p.internalDir, { recursive: true });
    writeFileSync(p.draftPath, JSON.stringify(draft()));
    writeFileSync(p.publishedPath, JSON.stringify(PRIOR_SENT));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const force = (d: Partial<ClaudeSemanalDeps>) =>
    runClaudeSemanal({
      rootDir: dir,
      dataRoot: dir,
      week: WEEK,
      mode: { kind: "send", force: true },
      log: (m) => logs.push(m),
      now: () => NOW,
      deps: d,
    });
  const record = () => JSON.parse(readFileSync(claudeSemanalPaths(dir, WEEK).publishedPath, "utf8"));

  for (const status of ["scheduled", "sending"]) {
    it(`broadcast anterior "${status}": recusa com guard (exit 2), sem POST e com o registro sent intacto`, async () => {
      const calls: Calls = { created: [], gets: [] };
      await assert.rejects(force(deps(calls, { status, send_at: "2026-11-29T11:00:00.000Z" })), (e: Error) => {
        assert.ok(e instanceof ClaudeSemanalGuardError, String(e));
        assert.equal(claudeSemanalExitCode(e), 2);
        assert.match(e.message, new RegExp(`${PRIOR_ID}`));
        assert.match(e.message, /cancele ou apague/);
        return true;
      });
      assert.equal(calls.created.length, 0, "nenhum broadcast novo pode ser criado");
      assert.deepEqual(calls.gets, [PRIOR_ID]);
      assert.deepEqual(record(), PRIOR_SENT, "o registro sent não pode virar pending");
    });
  }

  it("falha na leitura do anterior (não-404) recusa sem POST: fail-closed", async () => {
    const calls: Calls = { created: [], gets: [] };
    await assert.rejects(force(deps(calls, new KitApiError("/v4/broadcasts/7777", 500, "erro"))), ClaudeSemanalGuardError);
    assert.equal(calls.created.length, 0);
    assert.deepEqual(record(), PRIOR_SENT);
  });

  it("status desconhecido recusa sem POST", async () => {
    const calls: Calls = { created: [], gets: [] };
    await assert.rejects(force(deps(calls, {})), ClaudeSemanalGuardError);
    assert.equal(calls.created.length, 0);
  });

  for (const [label, prior] of [
    ["completed (o anterior já saiu)", { status: "completed" }],
    ["draft (desagendado no painel)", { status: "draft" }],
    ["404 (apagado no painel)", new KitApiError("/v4/broadcasts/7777", 404, "not found")],
  ] as const) {
    it(`broadcast anterior ${label}: segue, cria o novo e guarda os itens anteriores`, async () => {
      const calls: Calls = { created: [], gets: [] };
      const res = await force(deps(calls, prior));
      assert.equal(res.kind, "enviado");
      assert.equal(calls.created.length, 1);
      assert.equal(calls.gets[0], PRIOR_ID, "o anterior é lido antes do POST");
      const rec = record();
      assert.equal(rec.broadcastId, NEW_ID);
      assert.equal(rec.previousItems[0].url, "https://claude.com/blog/antigo-1");
    });
  }

  it("sem --force, sent continua 'ja-enviado' sem nenhuma chamada ao Kit", async () => {
    const calls: Calls = { created: [], gets: [] };
    const res = await runClaudeSemanal({
      rootDir: dir,
      dataRoot: dir,
      week: WEEK,
      mode: { kind: "send", force: false },
      log: () => {},
      now: () => NOW,
      deps: deps(calls, { status: "scheduled" }),
    });
    assert.equal(res.kind, "ja-enviado");
    assert.equal(calls.gets.length + calls.created.length, 0);
  });
});

describe("forceOverSentProblem (#14444)", () => {
  it("só libera quando o anterior não sai mais", () => {
    assert.equal(forceOverSentProblem("not-found", 1), null);
    for (const s of ["completed", "sent", "aborted", "draft"]) assert.equal(forceOverSentProblem({ status: s }, 1), null, s);
    for (const s of ["scheduled", "sending", "outro", undefined]) {
      assert.ok(forceOverSentProblem({ status: s }, 1), String(s));
    }
  });
});

describe("#16427 — --force sobre registro sem confirmação consulta o Kit", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-semanal-16427-"));
    writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ kit_claude_semanal: CONFIG }));
    const p = claudeSemanalPaths(dir, WEEK);
    mkdirSync(p.internalDir, { recursive: true });
    writeFileSync(p.draftPath, JSON.stringify(draft()));
    writeFileSync(p.publishedPath, JSON.stringify({ status: "pending", week: WEEK, attemptedAt: NOW.toISOString(), items: [] }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const force = (d: Partial<ClaudeSemanalDeps>) =>
    runClaudeSemanal({ rootDir: dir, dataRoot: dir, week: WEEK, mode: { kind: "send", force: true }, log: () => {}, now: () => NOW, deps: d });
  // `status`/`description` do item: https://developers.kit.com/api-reference/broadcasts/list-broadcasts
  const found = (status: string) => async () => ({
    broadcasts: [{ id: PRIOR_ID, status, description: buildClaudeSemanalDescription(WEEK) }],
    truncated: false,
  });

  it("broadcast da tentativa perdida ainda agendado: recusa, sem 2º POST", async () => {
    const calls: Calls = { created: [], gets: [] };
    await assert.rejects(force({ ...deps(calls, {}), listBroadcasts: found("scheduled") }), ClaudeSemanalGuardError);
    assert.equal(calls.created.length, 0);
  });

  it("listagem falha: recusa, sem POST", async () => {
    const calls: Calls = { created: [], gets: [] };
    const listBroadcasts = async () => {
      throw new Error("ECONNRESET");
    };
    await assert.rejects(force({ ...deps(calls, {}), listBroadcasts }), ClaudeSemanalGuardError);
    assert.equal(calls.created.length, 0);
  });

  it("nada com a descrição da semana: cria", async () => {
    const calls: Calls = { created: [], gets: [] };
    const res = await force({ ...deps(calls, {}), listBroadcasts: async () => ({ broadcasts: [], truncated: false }) });
    assert.equal(res.kind, "enviado");
    assert.equal(calls.created.length, 1);
  });
});
