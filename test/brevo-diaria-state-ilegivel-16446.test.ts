/**
 * #16446: `brevo-diaria-published.json` ilegível era lido como "nenhuma campanha
 * criada" e liberava uma 2ª campanha da mesma edição.
 *
 * GUARD DE PUBLICAÇÃO: nenhuma chamada de rede — deps fake e `fetch` que lança.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BrevoDiariaStateUnreadableError,
  readBrevoDiariaPublished,
  writeBrevoDiariaPublished,
} from "../scripts/publish-daily-brevo.ts";
import { runStage5BrevoDispatch, type Stage5BrevoDeps } from "../scripts/brevo-diaria-stage5-dispatch.ts";
import { scheduleDailyBrevo, type ScheduleDailyBrevoDeps } from "../scripts/schedule-daily-brevo.ts";
import { collectTercaCampaignIds } from "../scripts/evaluate-brevo-diaria.ts";
import { detectScheduledSends, unscheduleSends, type UnscheduleDeps } from "../scripts/lib/renumber-edition.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function edition(content: string | null, root?: string, name = "261223"): string {
  if (!root) {
    root = mkdtempSync(join(tmpdir(), "brevo-state-16446-"));
    roots.push(root);
  }
  const dir = join(root, name);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  if (content !== null) writeFileSync(join(dir, "_internal", "brevo-diaria-published.json"), content);
  return dir;
}

const TRUNCATED = '{"campaign_id": 41, "sta';

describe("#16446 readBrevoDiariaPublished", () => {
  it("arquivo ausente é null", () => {
    assert.equal(readBrevoDiariaPublished(edition(null)), null);
  });

  for (const [nome, content, msg] of [
    ["JSON cortado", TRUNCATED, /não pôde ser lido\/parseado/],
    ["sem campaign_id", '{"status":"draft"}', /campaign_id ausente/],
    ["status desconhecido", '{"campaign_id":1,"status":"x"}', /status inválido/],
  ] as const) {
    it(`${nome} lança, não vira null`, () => {
      assert.throws(() => readBrevoDiariaPublished(edition(content)), (e: unknown) => {
        assert.ok(e instanceof BrevoDiariaStateUnreadableError);
        assert.match(e.message, msg);
        return true;
      });
    });
  }
});

describe("#16446 consumidores", () => {
  it("dispatch da Etapa 5: falha só o canal (JSON failed), sem rodar nenhum passo", () => {
    const execs: string[] = [];
    const deps = {
      rootDir: ".",
      exec: (s: string) => (execs.push(s), { code: 0, stdout: "", stderr: "" }),
      readPublished: readBrevoDiariaPublished,
    } as unknown as Stage5BrevoDeps;
    const r = runStage5BrevoDispatch(edition(TRUNCATED), deps);
    assert.equal(r.status, "failed");
    assert.equal(r.status === "failed" && r.step, "brevo-diaria-published");
    assert.match(r.status === "failed" ? r.reason : "", /não pôde ser lido/);
    assert.deepEqual(execs, []);
  });

  it("agendamento da Etapa 6: exit 7 (não o 2 de canal pulado), sem PUT", async () => {
    const puts: number[] = [];
    const deps = {
      readPublished: readBrevoDiariaPublished,
      putSchedule: async (id: number) => void puts.push(id),
    } as unknown as ScheduleDailyBrevoDeps;
    const r = await scheduleDailyBrevo(edition(TRUNCATED), "2026-12-23T09:00:00.000Z", deps);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.code, 7);
    assert.match(!r.ok ? r.reason : "", /não pôde ser lido/);
    assert.deepEqual(puts, []);
  });

  it("score semanal só informa: avisa e segue com as edições legíveis", () => {
    const bad = edition(TRUNCATED);
    const root = roots[roots.length - 1];
    const good = edition(null, root, "261222");
    writeBrevoDiariaPublished(good, {
      campaign_id: 1,
      subject: "s",
      preview_text: "p",
      status: "draft",
      list_id: 2,
      created_at: "2026-12-22T00:00:00Z",
      terca_campaign_id: 42,
    });
    const logs: string[] = [];
    const ids = collectTercaCampaignIds(root, (m) => logs.push(m));
    assert.deepEqual([...ids], [42]);
    assert.ok(logs.some((l) => /AVISO \(#16446\)/.test(l) && l.includes(bad)));
  });

  it("troca de data da edição: state ilegível não vira 'nada agendado'", () => {
    const sends = detectScheduledSends(edition(TRUNCATED), "data/editions/261224");
    const brevo = sends.find((s) => s.what === "brevo-diaria");
    assert.match(brevo?.reschedule ?? "", /ilegível/);
  });

  for (const content of ["{}", "null", "[]", '{"campaign_id":1,"status":"x"}']) {
    it(`troca de data: JSON válido fora do formato (${content}) também é relatado`, async () => {
      const dir = edition(content);
      const brevo = detectScheduledSends(dir, "data/editions/261224").find((s) => s.what === "brevo-diaria");
      assert.match(brevo?.reschedule ?? "", /ilegível/);
      const out = await unscheduleSends(dir, {} as UnscheduleDeps);
      assert.match(out.find((o) => o.what === "brevo-diaria")?.detail ?? "", /ilegível/);
    });
  }
});
