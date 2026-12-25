/**
 * test/reinscricao-mesmo-dia-ambiguo-16997-16998.test.ts (#16997, #16998)
 * Store, logs e `gh` são falsos; nada de rede.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conferirInscricaoAposSaida, kitCancellationsFromStore } from "../scripts/lib/reinscricao-apos-saida.ts";
import { MAX_ISSUES_AMBIGUO_POR_RODADA, registrarEAvisarAmbiguo } from "../scripts/lib/reinscricao-ambigua-alarm.ts";
import { ensureSubscriber, openDiariaSubscribersDb, recordEvent } from "../scripts/lib/diaria-subscribers-db.ts";
import { serializeSubscriberStateRecord } from "../scripts/lib/subscriber-state-snapshot.ts";
import type { GhRunFn } from "../scripts/lib/alarm-issues.ts";

async function inData(fn: (data: string) => Promise<void> | void): Promise<void> {
  const data = mkdtempSync(join(tmpdir(), "amb-"));
  try {
    for (const d of ["diaria-subscribers", "brevo-diaria", "kit-frio"]) mkdirSync(join(data, d));
    openDiariaSubscribersDb(join(data, "diaria-subscribers", "s.db")).close();
    writeFileSync(join(data, "kit-frio", "reativacao-1.jsonl"), "");
    await fn(data);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
}

const EXIT = Date.parse("2026-12-20T10:00:00Z");
const conferir = (data: string, saida = EXIT) =>
  conferirInscricaoAposSaida(
    saida,
    { id: 42, state: "active", created_at: "2026-01-01T00:00:00Z", email_address: "a@example.com" },
    async () => [],
    kitCancellationsFromStore(join(data, "diaria-subscribers", "s.db")),
  );
const line = (id: number, event: string) =>
  JSON.stringify({ ts: "2026-12-24T08:30:00Z", event, email: "a@example.com", kit_subscriber_id: id }) + "\n";

describe("descadastro nosso do próprio dia conta como cancelamento (#16997)", () => {
  for (const [log, event] of [
    ["transactional-unsubs-log.jsonl", "kit_unsubscribed"],
    ["kit-sem-abertura-log.jsonl", "kit_unsubscribed"],
    ["envio-brevo-orphans-log.jsonl", "orphan_opted_out"],
  ] as const) {
    it(`ativo de novo depois do nosso descadastro em ${log}: reinscrição confirmada`, () =>
      inData(async (data) => {
        assert.equal(await conferir(data), "nao_confirmada", "arquivo ausente = vazio");
        writeFileSync(join(data, "brevo-diaria", log), line(7, event));
        assert.equal(await conferir(data), "nao_confirmada", "outro id não conta");
        writeFileSync(join(data, "brevo-diaria", log), line(42, event));
        assert.equal(await conferir(data), "confirmada");
      }));
  }

  it("pedido novo no mesmo dia, depois do nosso descadastro, não é confirmado por ele", () =>
    inData(async (data) => {
      writeFileSync(join(data, "brevo-diaria", "transactional-unsubs-log.jsonl"), line(42, "kit_unsubscribed"));
      assert.equal(await conferir(data, Date.parse("2026-12-24T14:00:00Z")), "nao_confirmada");
      assert.equal(await conferir(data, Date.parse("2026-12-24T08:30:00Z")), "confirmada");
    }));

  it("ts inválido lança", () =>
    inData(async (data) => {
      writeFileSync(
        join(data, "brevo-diaria", "transactional-unsubs-log.jsonl"),
        JSON.stringify({ ts: "ontem", event: "kit_unsubscribed", kit_subscriber_id: 42 }) + "\n",
      );
      await assert.rejects(conferir(data), /sem ts válido/);
    }));

  it("log ilegível lança, sem citar a linha", () =>
    inData(async (data) => {
      const path = join(data, "brevo-diaria", "transactional-unsubs-log.jsonl");
      writeFileSync(path, '{"email":"a@example.com"');
      await assert.rejects(conferir(data), (e: Error) => /linha 1 ilegível/.test(e.message) && !e.message.includes("@"));
      rmSync(path);
      mkdirSync(path);
      await assert.rejects(conferir(data), /EISDIR/);
    }));
});

describe("cancelamento do próprio dia da saída compara por instante (#17001)", () => {
  // Saída: 2026-12-20 10:00Z (07:00 BRT).
  const storeUnsub = (data: string, ts: string) => {
    const db = openDiariaSubscribersDb(join(data, "diaria-subscribers", "s.db"));
    const id = ensureSubscriber(db, "kit", "42", "a@example.com");
    recordEvent(db, {
      subscriberId: id, platform: "kit", type: "unsub",
      externalEventId: `a@example.com:unsub:cancelled:${ts.slice(0, 10)}`, ts,
    });
    db.close();
  };
  const webhookUnsub = (data: string, receivedAt: string) => {
    const db = openDiariaSubscribersDb(join(data, "diaria-subscribers", "s.db"));
    db.prepare(
      "INSERT INTO kit_webhook_event (event_key, kit_subscriber_id, type, received_at, ingested_at) VALUES ('e1', '42', 'unsubscribe', ?, ?)",
    ).run(receivedAt, receivedAt);
    db.close();
  };
  const snapshot = (data: string, date: string) => {
    const dir = join(data, "subscriber-state-snapshots", "kit", date);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "subscribers.jsonl"),
      serializeSubscriberStateRecord({ id: 42, state: "cancelled", created_at: "2026-01-01T00:00:00Z" }),
    );
  };

  for (const [fonte, grava] of [["roster", storeUnsub], ["webhook", webhookUnsub]] as const) {
    it(`${fonte}: cancelamento anterior no mesmo dia não confirma`, () =>
      inData(async (data) => {
        grava(data, "2026-12-20T07:25:00.000Z");
        assert.equal(await conferir(data), "nao_confirmada");
      }));
    it(`${fonte}: cancelamento posterior no mesmo dia confirma`, () =>
      inData(async (data) => {
        grava(data, "2026-12-20T10:00:01.000Z");
        assert.equal(await conferir(data), "confirmada");
      }));
  }

  it("snapshot do próprio dia, sem hora, é ambíguo; o de antes não conta e o de depois confirma", () =>
    inData(async (data) => {
      snapshot(data, "2026-12-19");
      assert.equal(await conferir(data), "nao_confirmada");
      snapshot(data, "2026-12-20");
      assert.equal(await conferir(data), "ambigua");
      snapshot(data, "2026-12-21");
      assert.equal(await conferir(data), "confirmada");
    }));

  it("o dia do snapshot é comparado com o dia BRT da saída", () =>
    inData(async (data) => {
      // 01:00Z do dia 21 ainda é dia 20 em BRT.
      snapshot(data, "2026-12-20");
      assert.equal(await conferir(data, Date.parse("2026-12-21T01:00:00Z")), "ambigua");
    }));

  it("snapshot do dia não apaga um sinal com hora posterior à saída", () =>
    inData(async (data) => {
      snapshot(data, "2026-12-20");
      storeUnsub(data, "2026-12-20T11:00:00.000Z");
      assert.equal(await conferir(data), "confirmada");
    }));
});

describe("ambíguo gera aviso idempotente por id do Kit (#16998)", () => {
  const fakeGh = (fail = false) => {
    const created: string[][] = [];
    const run: GhRunFn = (args) => {
      if (fail) return { status: 1, stdout: "", stderr: "sem rede" };
      if (args[0] === "issue" && args[1] === "create") {
        created.push(args);
        return { status: 0, stdout: `https://github.com/x/y/issues/${created.length}\n`, stderr: "" };
      }
      return { status: 0, stdout: args[1] === "list" ? "[]" : "{}", stderr: "" };
    };
    return { created, run };
  };

  it("teto de issues por rodada; o excedente sai na rodada seguinte", () =>
    inData((data) => {
      const gh = fakeGh();
      const base = { logPath: join(data, "amb.jsonl"), statePath: join(data, "state.json"), run: gh.run };
      const rodada = () => {
        const opts = { ...base, budget: { tentativas: 0 } };
        for (let id = 1; id <= MAX_ISSUES_AMBIGUO_POR_RODADA + 2; id++) {
          registrarEAvisarAmbiguo("evaluate", id, "pedido_sem_data", opts);
        }
      };
      rodada();
      assert.equal(gh.created.length, MAX_ISSUES_AMBIGUO_POR_RODADA);
      rodada();
      assert.equal(gh.created.length, MAX_ISSUES_AMBIGUO_POR_RODADA + 2);
    }));

  it("uma issue por id, sem e-mail; repetição e outro caminho não reabrem", () =>
    inData((data) => {
      const gh = fakeGh();
      const opts = { logPath: join(data, "amb.jsonl"), statePath: join(data, "state.json"), run: gh.run, budget: { tentativas: 0 } };
      registrarEAvisarAmbiguo("evaluate", 42, "pedido_sem_data", opts);
      registrarEAvisarAmbiguo("transacional", 42, "automacao_pos_saida", opts);
      assert.equal(gh.created.length, 1);
      assert.ok(!gh.created[0]!.join(" ").includes("@"));
      registrarEAvisarAmbiguo("evaluate", 43, "pedido_sem_data", opts);
      assert.equal(gh.created.length, 2);
      assert.match(readFileSync(opts.logPath, "utf8"), /"kit_subscriber_id":42,/);
    }));

  it("gh fora do ar não lança e a rodada seguinte tenta de novo", () =>
    inData((data) => {
      const opts = { logPath: join(data, "amb.jsonl"), statePath: join(data, "state.json"), budget: { tentativas: 0 } };
      registrarEAvisarAmbiguo("evaluate", 42, "pedido_sem_data", { ...opts, run: fakeGh(true).run });
      const gh = fakeGh();
      registrarEAvisarAmbiguo("evaluate", 42, "pedido_sem_data", { ...opts, run: gh.run });
      assert.equal(gh.created.length, 1);
    }));

  it("os quatro caminhos de produção usam o aviso", () => {
    for (const script of [
      "evaluate-brevo-diaria.ts",
      "sync-brevo-transactional-unsubs-to-kit.ts",
      "sync-kit-sem-abertura-to-brevo.ts",
      "sync-kit-envio-brevo-orphans.ts",
    ]) {
      const src = readFileSync(join(import.meta.dirname, "..", "scripts", script), "utf8");
      assert.match(src, /registrarEAvisarAmbiguo\("[\w-]+", id, motivo\)/, script);
    }
  });
});
