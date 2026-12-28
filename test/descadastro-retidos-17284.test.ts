import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capExceededMessage, retencaoStore, selectExits, type RetencaoStore } from "../scripts/lib/reinscricao-apos-saida.ts";
import { syncTransactionalUnsubs, type UnsubSyncDeps } from "../scripts/sync-brevo-transactional-unsubs-to-kit.ts";

const dir = mkdtempSync(join(tmpdir(), "retidos-17284-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const novoPath = () => join(dir, `retidos-${n++}.jsonl`);
const IDS = Array.from({ length: 12 }, (_, i) => i + 1);

/** Fila de descadastros transacionais contra um Kit falso, com o store num arquivo temporário. */
function fixture(store: RetencaoStore) {
  const states = new Map<number, string>();
  const logs: string[] = [];
  const cancelled: number[] = [];
  const deps: UnsubSyncDeps = {
    listBlocks: async () => IDS.map((id) => ({ email: `p${id}@example.com`, blockedAt: "2026-10-04T12:30:00Z",
      senderEmail: "oi@diar.ia.br", reason: { code: "unsubscribedViaEmail" } })),
    getSubscriber: async (email) => {
      const id = Number(email.slice(1).split("@")[0]);
      return { id, email_address: email, created_at: "2026-09-01T00:00:00Z", state: states.get(id) ?? "active" };
    },
    getReaders: async () => new Set(),
    unsubscribe: async (id) => { cancelled.push(id); states.set(id, "cancelled"); },
    getState: async (id) => states.get(id) ?? "active",
    getActivations: async () => [],
    getCancellations: async () => [],
    logUnsubscribe: () => {},
    retencao: store,
  };
  const run = (onlyIds?: number[], push = true) => syncTransactionalUnsubs({
    push, senders: ["oi@diar.ia.br"], deps, log: (m) => logs.push(m), nowMs: Date.parse("2026-12-16T02:00:00Z"),
    onlyIds: onlyIds && new Set(onlyIds),
  });
  return { run, cancelled, logs };
}

describe("quem fica de fora de uma liberação por lista fica retido (#17284)", () => {
  it("fila de 12, libera 9: a rodada seguinte sem flag não descadastra os 3", async () => {
    const path = novoPath();
    const f = fixture(retencaoStore(path));
    await f.run();
    assert.deepEqual(f.cancelled, [], "teto de 10");
    await f.run(IDS.slice(0, 9));
    assert.deepEqual(f.cancelled, IDS.slice(0, 9));
    f.logs.length = 0;
    const r = await f.run();
    assert.deepEqual(f.cancelled, IDS.slice(0, 9));
    assert.deepEqual([r.cancelled, r.failed], [0, 0]);
    assert.match(f.logs.join("\n"), /3 descadastro\(s\) pulado\(s\).*10, 11, 12/);
    assert.ok(!readFileSync(path, "utf8").includes("@"), "só o id do Kit");

    await f.run([10]);
    assert.deepEqual(f.cancelled, [...IDS.slice(0, 9), 10], "liberado por id");
    assert.deepEqual([...retencaoStore(path).retidos()].sort(), [11, 12]);
  });

  it("dry-run não grava", async () => {
    const path = novoPath();
    await fixture(retencaoStore(path)).run(IDS.slice(0, 9), false);
    assert.equal(existsSync(path), false);
  });

  it("gravação que falha: ninguém é descadastrado", async () => {
    const f = fixture({ retidos: () => new Set(), registrar: () => { throw new Error("EROFS"); } });
    const r = await f.run(IDS.slice(0, 9));
    assert.deepEqual(f.cancelled, []);
    assert.equal(r.failed, 12);
    assert.match(f.logs.join("\n"), /nenhum descadastro feito/);
  });

  it("arquivo ilegível: a rodada sem flag não descadastra ninguém", async () => {
    const path = novoPath();
    writeFileSync(path, "{lixo\n");
    const sel = selectExits([1], (x) => x, 10, undefined, { store: retencaoStore(path), push: true });
    assert.deepEqual(sel.release, []);
    assert.match(sel.erroRetencao!, /linha 1 ilegível/);
  });

  it("retido não conta no teto nem entra nos ids sugeridos; a mensagem diz o destino de quem fica fora", () => {
    const store = retencaoStore(novoPath());
    store.registrar([11, 12], []);
    const sel = selectExits(IDS, (x) => x, 9, undefined, { store, push: true });
    assert.deepEqual([sel.capExceeded, sel.eligible, sel.retidos], [true, IDS.slice(0, 10), [11, 12]]);
    assert.match(capExceededMessage(sel.eligible, 9, "x.ts"), /fica retido/);
  });

  it("os quatro scripts ligam o store de produção", () => {
    for (const script of ["evaluate-brevo-diaria", "sync-brevo-transactional-unsubs-to-kit", "sync-kit-envio-brevo-orphans", "sync-kit-sem-abertura-to-brevo"]) {
      assert.match(readFileSync(new URL(`../scripts/${script}.ts`, import.meta.url), "utf8"), /retencao(Descadastro)?: retencaoStore\(\)/, script);
    }
  });
});
