/**
 * test/count-subscriptions-kit-cursos-15012.test.ts (#15012)
 *
 * As inscrições na aula (`/evento/delegueclaude`) vão para a conta Kit dos
 * cursos, e o `count-subscriptions-by-utm.ts` só lia a conta da diária: a
 * NexTags (`utm_medium=nextags`, `utm_campaign=aula-delegueclaude`) não
 * aparecia na medição. Trava:
 *  - a extração da UTM do inscrito (`referrer_utm_parameters`, reserva na
 *    query string do `referrer`);
 *  - a agregação por form, separada e rotulada pela conta;
 *  - o fail-soft (key ausente = `skipped`; erro de API ou config = `error`);
 *  - a config `kit_cursos` real (form da aula na lista).
 * Nenhum teste toca rede.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  extractFormSubscriberUtm,
  loadKitCursosConfig,
  parseKitCursosConfig,
  resolveKitCursosApiKey,
  type KitFormSubscriberReferrer,
} from "../scripts/lib/kit-cursos-utm.ts";
import {
  aggregateFormSubscribers,
  fetchKitCursosForms,
  formatKitCursosSection,
} from "../scripts/count-subscriptions-by-utm.ts";

const ROOT = join(import.meta.dirname, "..");
const AULA = "https://diar.ia.br/evento/delegueclaude";
const vazio = { source: "", medium: "", campaign: "", term: "", content: "" };

describe("#15012 extractFormSubscriberUtm", () => {
  it("usa referrer_utm_parameters quando o Kit derivou a UTM", () => {
    const u = extractFormSubscriberUtm({
      referrer: `${AULA}?utm_source=meta&utm_medium=paid&utm_campaign=delegue-aula-1712&fbclid=x`,
      referrer_utm_parameters: { source: "meta", medium: "paid", campaign: "delegue-aula-1712", term: "", content: "AD41" },
    });
    assert.deepEqual(u, { utm_source: "meta", utm_medium: "paid", utm_campaign: "delegue-aula-1712", utm_content: "AD41" });
  });

  it("cai para a query string do referrer quando os parâmetros vêm vazios (link da NexTags)", () => {
    const u = extractFormSubscriberUtm({
      referrer: `${AULA}?utm_source=instagram&utm_medium=nextags&utm_campaign=aula-delegueclaude`,
      referrer_utm_parameters: vazio,
    });
    assert.deepEqual(u, { utm_source: "instagram", utm_medium: "nextags", utm_campaign: "aula-delegueclaude", utm_content: null });
  });

  it("completa campo a campo: o que falta nos parâmetros vem do referrer", () => {
    const u = extractFormSubscriberUtm({
      referrer: `${AULA}?utm_source=tiktok&utm_medium=nextags&utm_campaign=aula-delegueclaude`,
      referrer_utm_parameters: { ...vazio, source: "tiktok" },
    });
    assert.equal(u.utm_medium, "nextags");
    assert.equal(u.utm_campaign, "aula-delegueclaude");
  });

  it("sem UTM em lugar nenhum, tudo null (referrer sem query, ausente ou inválido)", () => {
    const nada = { utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null };
    assert.deepEqual(extractFormSubscriberUtm({ referrer: `${AULA}?interno=1`, referrer_utm_parameters: vazio }), nada);
    assert.deepEqual(extractFormSubscriberUtm({}), nada);
    assert.deepEqual(extractFormSubscriberUtm({ referrer: "não é url", referrer_utm_parameters: null }), nada);
  });
});

describe("#15012 aggregateFormSubscribers", () => {
  const subs: KitFormSubscriberReferrer[] = [
    { referrer: `${AULA}?utm_source=instagram&utm_medium=nextags&utm_campaign=aula-delegueclaude`, referrer_utm_parameters: vazio },
    { referrer: `${AULA}?utm_source=instagram&utm_medium=nextags&utm_campaign=aula-delegueclaude`, referrer_utm_parameters: { source: "instagram", medium: "nextags", campaign: "aula-delegueclaude" } },
    { referrer: `${AULA}?utm_source=Meta&utm_medium=paid&utm_campaign=delegue-aula-1712`, referrer_utm_parameters: { source: "Meta", medium: "paid", campaign: "delegue-aula-1712" } },
    { referrer: AULA, referrer_utm_parameters: vazio },
  ];

  it("conta por source, campaign, source→medium e pelo triplo, com __none__ para sem UTM", () => {
    const r = aggregateFormSubscribers(subs, "2026-12-09T00:00:00Z");
    assert.equal(r.total, 4);
    assert.deepEqual(r.counts, { instagram: 2, meta: 1, __none__: 1 });
    assert.deepEqual(r.campaignCounts, { "aula-delegueclaude": 2, "delegue-aula-1712": 1, __none__: 1 });
    assert.deepEqual(r.mediumCounts, { instagram: { nextags: 2 }, meta: { paid: 1 }, __none__: { __none__: 1 } });
    assert.deepEqual(r.tripleCounts, {
      "instagram/nextags/aula-delegueclaude": 2,
      "meta/paid/delegue-aula-1712": 1,
      "__none__/__none__/__none__": 1,
    });
    assert.equal(r.fetched_at, "2026-12-09T00:00:00Z");
  });
});

describe("#15012 fetchKitCursosForms (fail-soft, sem rede)", () => {
  const cfg = { apiKeyEnv: "KIT_CURSOS_API_KEY", forms: [{ id: 10285964, label: "Aula" }, { id: 2, label: "Outro" }] };

  it("key ausente: skipped com o nome da var, sem chamar a API", async () => {
    let chamadas = 0;
    const r = await fetchKitCursosForms({
      loadConfig: () => cfg,
      env: {},
      listForm: async () => {
        chamadas++;
        return [];
      },
    });
    assert.equal(r.status, "skipped");
    assert.match(r.status === "skipped" ? r.reason : "", /KIT_CURSOS_API_KEY/);
    assert.equal(chamadas, 0);
  });

  it("key presente: um resultado por form, rotulado pela conta e pelo form, com a key repassada", async () => {
    const vistos: Array<[number, string]> = [];
    const r = await fetchKitCursosForms({
      loadConfig: () => cfg,
      env: { KIT_CURSOS_API_KEY: "k" },
      listForm: async (id, key) => {
        vistos.push([id, key]);
        return id === 10285964 ? [{ referrer: `${AULA}?utm_source=instagram&utm_medium=nextags&utm_campaign=aula-delegueclaude` }] : [];
      },
    });
    assert.equal(r.status, "ok");
    assert.deepEqual(vistos, [[10285964, "k"], [2, "k"]]);
    assert.deepEqual(r.forms.map((f) => [f.account, f.form_id, f.label, f.total]), [
      ["kit-cursos", 10285964, "Aula", 1],
      ["kit-cursos", 2, "Outro", 0],
    ]);
    assert.equal(r.forms[0].tripleCounts["instagram/nextags/aula-delegueclaude"], 1);
  });

  it("erro de API: error com o form no motivo e os forms já lidos preservados", async () => {
    const r = await fetchKitCursosForms({
      loadConfig: () => cfg,
      env: { KIT_CURSOS_API_KEY: "k" },
      listForm: async (id) => {
        if (id === 2) throw new Error("Kit 401");
        return [];
      },
    });
    assert.equal(r.status, "error");
    assert.match(r.status === "error" ? r.reason : "", /form 2 .*Kit 401/);
    assert.equal(r.forms.length, 1);
  });

  it("config inválida: error, não exceção", async () => {
    const r = await fetchKitCursosForms({
      loadConfig: () => {
        throw new Error("kit_cursos ausente");
      },
      env: { KIT_CURSOS_API_KEY: "k" },
    });
    assert.equal(r.status, "error");
  });

  it("a seção de texto mostra o aviso e cada form com o triplo", () => {
    const skipped = formatKitCursosSection({ status: "skipped", reason: "KIT_CURSOS_API_KEY não definida", forms: [] });
    assert.match(skipped, /conta Kit dos cursos/);
    assert.match(skipped, /\[skipped\] KIT_CURSOS_API_KEY/);
    const ok = formatKitCursosSection({
      status: "ok",
      forms: [{ account: "kit-cursos", form_id: 10285964, label: "Aula", turma: null, porTurma: {}, ...aggregateFormSubscribers([{ referrer: `${AULA}?utm_source=instagram&utm_medium=nextags&utm_campaign=aula-delegueclaude` }]) }],
    });
    assert.match(ok, /form 10285964 — Aula \(1 inscritos\)/);
    assert.match(ok, /source\/medium\/campaign/);
    assert.match(ok, /instagram\/nextags\/aula-delegueclaude\s+1/);
  });
});

describe("#15012 config kit_cursos", () => {
  it("parse recusa api_key_env inválido e lista de forms vazia ou malformada", () => {
    assert.throws(() => parseKitCursosConfig(undefined), /kit_cursos ausente/);
    assert.throws(() => parseKitCursosConfig({ api_key_env: "kit-key", utm_forms: [{ id: 1, label: "a" }] }), /api_key_env/);
    assert.throws(() => parseKitCursosConfig({ api_key_env: "K", utm_forms: [] }), /utm_forms/);
    assert.throws(() => parseKitCursosConfig({ api_key_env: "K", utm_forms: [{ id: "1", label: "a" }] }), /utm_forms\[0\]\.id/);
    assert.throws(() => parseKitCursosConfig({ api_key_env: "K", utm_forms: [{ id: 1, label: " " }] }), /utm_forms\[0\]\.label/);
  });

  it("resolveKitCursosApiKey trata só-espaço como ausente", () => {
    const cfg = { apiKeyEnv: "KIT_CURSOS_API_KEY", forms: [{ id: 1, label: "a" }] };
    assert.equal(resolveKitCursosApiKey(cfg, { KIT_CURSOS_API_KEY: "  " }).ok, false);
    assert.deepEqual(resolveKitCursosApiKey(cfg, { KIT_CURSOS_API_KEY: "k" }), { ok: true, apiKey: "k" });
  });

  it("platform.config.json real lista o form da aula, que é o form do HTML da página", () => {
    const cfg = loadKitCursosConfig();
    assert.equal(cfg.apiKeyEnv, "KIT_CURSOS_API_KEY");
    const html = readFileSync(join(ROOT, "workers/site/public/evento/delegueclaude/index.html"), "utf8");
    const m = html.match(/app\.kit\.com\/forms\/(\d+)\/subscriptions/);
    assert.ok(m, "form do Kit ausente na página da aula");
    assert.ok(cfg.forms.some((f) => f.id === Number(m[1])), `form ${m[1]} da página fora de kit_cursos.utm_forms`);
  });
});
