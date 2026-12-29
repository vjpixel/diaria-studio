/** vjpixel/fluxo-criativo#67: compra sem o e-mail de boas-vindas não pode passar sem aviso. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../workers/site/src/index.ts";
import { avisarBoasVindasPendentes } from "../scripts/lib/boas-vindas-pendentes.ts";
import type { NotifyEditorFinding } from "../scripts/lib/editor-notify.ts";
import { BOAS_VINDAS_PENDENTES_PATH, marcaKey, pendenteKey } from "../scripts/lib/shared/hotmart-boas-vindas.ts";
import { makeTrackedKvNamespace } from "./_helpers/make-tracked-kv.ts";

const TOKEN = "token-de-teste";
const registro = { motivo: "sem_creditos", registrado_em: "2026-12-28T12:00:00.000Z" };

async function kvCom(transacoes: string[]) {
  const kv = makeTrackedKvNamespace({}, { listPageSize: 1 });
  for (const t of transacoes) await kv.put(pendenteKey(t), JSON.stringify(registro), { metadata: registro });
  return kv;
}
/** `fetch` que cai direto no Worker, sem rede. */
const viaWorker = (kv: KVNamespace, env: Partial<Env> = {}) =>
  (async (url: URL, init?: RequestInit) =>
    worker.fetch(new Request(url, init), {
      ASSETS: { fetch: async () => new Response("asset", { status: 404 }) },
      POLL: { get: async () => null },
      CURSOS_SUBSCRIBERS: kv,
      HOTMART_VENDAS_TOKEN: TOKEN,
      ...env,
    } as unknown as Env)) as unknown as typeof fetch;

async function rodar(fetchImpl: typeof fetch, opts: { token?: string; isDryRun?: boolean; falha?: boolean } = {}) {
  const avisos: NotifyEditorFinding[] = [];
  const logs: string[] = [];
  const n = await avisarBoasVindasPendentes({
    token: "token" in opts ? opts.token : TOKEN,
    isDryRun: opts.isDryRun ?? false,
    log: (m) => void logs.push(m),
    notify: async (a) => {
      if (opts.falha) throw new Error("gh fora do ar");
      avisos.push(a);
    },
    fetchImpl,
  });
  return { n, avisos, logs: logs.join("\n") };
}

describe("boas-vindas pendentes", () => {
  it("avisa uma vez por compra, sem expor a transação na issue", async () => {
    const r = await rodar(viaWorker(await kvCom(["HP1", "HP2"])));
    assert.equal(r.n, 2);
    assert.equal(new Set(r.avisos.map((a) => a.fingerprint)).size, 2);
    assert.ok(r.avisos.every((a) => a.severity === "urgente" && a.body.includes("sem_creditos")));
    assert.ok(!/HP[12]/.test(JSON.stringify(r.avisos)));
    assert.match(r.logs, /HP1/);
  });
  it("pendência com marca de envio não conta", async () => {
    const kv = await kvCom(["HP1"]);
    await kv.put(marcaKey("HP1"), "{}");
    const r = await rodar(viaWorker(kv));
    assert.deepEqual([r.n, r.avisos.length], [0, 0]);
  });
  it("registro ilegível aparece, em vez de sumir", async () => {
    const kv = await kvCom([]);
    await kv.put(pendenteKey("HP3"), "lixo");
    const r = await rodar(viaWorker(kv));
    assert.equal(r.n, 1);
    assert.match(r.avisos[0].body, /registro_invalido/);
  });
  it("token ausente ou recusado avisa que a conferência não roda", async () => {
    const f = viaWorker(await kvCom(["HP1"]));
    for (const token of [undefined, "errado"]) {
      const r = await rodar(f, { token });
      assert.equal(r.n, null);
      assert.equal(r.avisos[0].check, "boas-vindas-pendentes-desarmado");
    }
  });
  it("falha de leitura, dry-run e falha do aviso não lançam", async () => {
    const kv = await kvCom(["HP1"]);
    assert.equal((await rodar(viaWorker(kv, { CURSOS_SUBSCRIBERS: undefined }))).n, null);
    assert.equal((await rodar(viaWorker(kv), { isDryRun: true })).avisos.length, 0);
    assert.match((await rodar(viaWorker(kv), { falha: true })).logs, /ERRO: falha ao avisar/);
  });
  it("a rota recusa sem token", async () => {
    const res = await viaWorker(await kvCom(["HP1"]))(new URL(BOAS_VINDAS_PENDENTES_PATH, "https://diar.ia.br"));
    assert.equal(res.status, 401);
  });
});
