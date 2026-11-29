/**
 * #14445: duas falhas silenciosas do e-mail semanal do Claude.
 *
 * 1. Cancelamento conferido (exit 3) cuja restauração do registro falha: o
 *    `pending` sobra no disco e a próxima execução sem --force cai no incidente
 *    ambíguo. O erro agora vai ao log e a mensagem do exit 3 diz o que apagar.
 * 2. `01-candidates.json` ausente ou corrompido devolvia `[]` sem aviso,
 *    enfraquecendo o dedup da semana seguinte. Agora avisa no log.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSemanalIncidentError, type ClaudeSemanalDraft } from "../scripts/lib/claude-semanal.ts";
import { claudeSemanalPaths, readClaudeSemanalCandidates } from "../scripts/lib/claude-semanal-store.ts";
import { claudeSemanalExitCode, runClaudeSemanal, type ClaudeSemanalDeps } from "../scripts/publish-claude-semanal-kit.ts";
import { KitApiError } from "../scripts/lib/kit-client.ts";
import type { CreateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";

const WEEK = "261129";
const NOW = new Date("2026-11-28T15:00:00.000Z");

const BASE_CONFIG = {
  audience_tag: "claude-semanal",
  audience_niveis: ["patrono"],
  send_weekday: 0,
  send_time_brt: "08:00",
  min_items: 8,
  max_items: 15,
  sources: [{ name: "Blog do Claude", url: "https://claude.com/resources/articles/rss.xml", kind: "rss" }],
};

function draft(n = 10): ClaudeSemanalDraft {
  const items = Array.from({ length: n }, (_, i) => ({
    title: `Recurso novo ${i + 1}`,
    resumo: "O app ganhou um recurso. Vale para os planos Pro e Max.",
    como_usar: "No app, abra um projeto e ative o recurso em Configurações.",
    url: `https://claude.com/blog/item-${i + 1}`,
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

describe("#14445 restauração do registro depois do cancelamento conferido", () => {
  let dir: string;
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-semanal-14445-"));
    logs.length = 0;
    writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ kit_claude_semanal: BASE_CONFIG }));
    const p = claudeSemanalPaths(dir, WEEK);
    mkdirSync(p.internalDir, { recursive: true });
    writeFileSync(p.draftPath, JSON.stringify(draft()));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Releitura com public: true (audiência não confere) → DELETE ok → 404: exclusão conferida. */
  function deps(): Partial<ClaudeSemanalDeps> {
    const created: CreateBroadcastInput[] = [];
    let deleted = false;
    let firstGet = true;
    return {
      findTagId: async () => 42,
      countTagMembers: async () => 7,
      createBroadcast: async (input) => {
        created.push(input);
        return { id: 9001 };
      },
      getBroadcast: async () => {
        if (deleted) throw new KitApiError("not found", 404, "");
        if (firstGet) firstGet = false;
        return { subscriber_filter: created[0]?.subscriber_filter, status: "scheduled", send_at: created[0]?.send_at, public: true };
      },
      deleteBroadcast: async () => {
        deleted = true;
      },
      removeFile: () => {
        throw new Error("EBUSY: arquivo travado");
      },
      resolveKitConfig: () => ({ ok: true, config: { apiKey: "test", baseUrl: "https://kit.invalid" } }) as never,
      sleep: async () => {},
    };
  }

  it("falha do removeFile vai ao log e a mensagem do exit 3 diz que sobrou um pending a apagar", async () => {
    const p = claudeSemanalPaths(dir, WEEK);
    await assert.rejects(
      runClaudeSemanal({ rootDir: dir, dataRoot: dir, week: WEEK, mode: { kind: "send", force: false }, log, now: () => NOW, deps: deps() }),
      (e: Error) => {
        assert.ok(e instanceof ClaudeSemanalIncidentError);
        assert.equal(claudeSemanalExitCode(e), 3, "exclusão conferida continua exit 3");
        assert.match(e.message, /CANCELADO/);
        assert.match(e.message, /pending/);
        assert.match(e.message, /apague esse arquivo/);
        assert.ok(e.message.includes(p.publishedPath), e.message);
        assert.match(e.message, /EBUSY/);
        return true;
      },
    );
    assert.ok(logs.some((l) => /ERRO ao restaurar o registro.*EBUSY/.test(l)), logs.join("\n"));
    // O pending ficou mesmo no disco — é exatamente o que a mensagem manda apagar.
    assert.equal(JSON.parse(readFileSync(p.publishedPath, "utf8")).status, "pending");
  });
});

describe("#14445 candidatos ilegíveis avisam no log", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-semanal-14445-cand-"));
    mkdirSync(claudeSemanalPaths(dir, WEEK).internalDir, { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("JSON corrompido: devolve [] e avisa", () => {
    writeFileSync(claudeSemanalPaths(dir, WEEK).candidatesPath, "{ não é json");
    const logs: string[] = [];
    assert.deepEqual(readClaudeSemanalCandidates(dir, WEEK, (m) => logs.push(m)), []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /AVISO: candidatos da semana 261129 ilegíveis/);
    assert.match(logs[0], /dedup/);
  });

  it("sem a lista candidates: devolve [] e avisa", () => {
    writeFileSync(claudeSemanalPaths(dir, WEEK).candidatesPath, JSON.stringify({ week: WEEK }));
    const logs: string[] = [];
    assert.deepEqual(readClaudeSemanalCandidates(dir, WEEK, (m) => logs.push(m)), []);
    assert.match(logs.join("\n"), /sem a lista `candidates`/);
  });

  it("arquivo ausente: devolve [] e avisa", () => {
    const logs: string[] = [];
    assert.deepEqual(readClaudeSemanalCandidates(dir, WEEK, (m) => logs.push(m)), []);
    assert.match(logs.join("\n"), /ausentes/);
  });

  it("arquivo válido: não avisa", () => {
    writeFileSync(
      claudeSemanalPaths(dir, WEEK).candidatesPath,
      JSON.stringify({ candidates: [{ url: "https://claude.com/blog/x", title: "X" }, { title: "sem url" }] }),
    );
    const logs: string[] = [];
    const list = readClaudeSemanalCandidates(dir, WEEK, (m) => logs.push(m));
    assert.equal(list.length, 1);
    assert.deepEqual(logs, []);
  });

  it("o publicador repassa o aviso ao log (dry-run com candidatos corrompidos)", async () => {
    writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ kit_claude_semanal: BASE_CONFIG }));
    const p = claudeSemanalPaths(dir, WEEK);
    writeFileSync(p.draftPath, JSON.stringify(draft()));
    writeFileSync(p.candidatesPath, "{ corrompido");
    const logs: string[] = [];
    await runClaudeSemanal({
      rootDir: dir,
      dataRoot: dir,
      week: WEEK,
      mode: { kind: "dry-run", checkAudience: false },
      log: (m) => logs.push(m),
      now: () => NOW,
    });
    assert.ok(logs.some((l) => /AVISO: candidatos da semana 261129 ilegíveis/.test(l)), logs.join("\n"));
  });
});
