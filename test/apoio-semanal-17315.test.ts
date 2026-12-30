/**
 * #17315 — resumo semanal dos apoiadores: opt-in na central (só diária, só
 * semanal, as duas, nada escolhido, quem deixou de apoiar), a tag própria, a
 * saída do `frio` de quem desmarcou a diária, a seleção e o envio. Tudo com a
 * chave desligada não faz nada.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildPrefRecord,
  caixasDesmarcadas,
  parsePrefRecord,
  prefEmailHash,
  prefRecordKvKey,
  resolveApoioPreferenciasConfig,
  visibleApoioEmailKinds,
} from "../scripts/lib/shared/apoio-preferencias.ts";
import { loadSyncOptOut, type PrefStoreDeps } from "../scripts/lib/apoio-preferencias-store.ts";
import { runKitApoioTagSync, type KitApoioTagSyncDeps } from "../scripts/lib/kit-apoio-tag-sync.ts";
import type { KitTagMember } from "../scripts/lib/shared/kit-apoio-tag.ts";
import { KitApiError } from "../scripts/lib/kit-client.ts";
import { syncApoioSemanalTag } from "../scripts/sync-apoio-semanal-tag-kit.ts";
import { KIT_FRIO_TAG_NAME, decideKitFrio } from "../scripts/lib/kit-frio.ts";
import { runKitFrioSync, type KitFrioDeps } from "../scripts/sync-kit-frio.ts";
import { handlePreferenciasPost } from "../workers/artigos/src/preferencias.ts";
import { computePrefToken, prefTokenKvKey } from "../scripts/lib/shared/apoio-preferencias.ts";
import { apoioSemanalWindow, renderApoioSemanalEmail, selectApoioSemanal } from "../scripts/lib/apoio-semanal.ts";
import { avisarPendente, defaultSaturday, main, pularSemana, reabrirSemana, runApoioSemanal, type ApoioSemanalDeps } from "../scripts/publish-apoio-semanal-kit.ts";
import { handleGet, handlePost, type Env } from "../workers/apoiador/src/index.ts";
import { apoiadorTokenKvKey, type ApoiadorToken } from "../scripts/lib/shared/apoiador-token.ts";
import { apoioLevelKvKey } from "../scripts/lib/shared/apoio-level-verify.ts";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks-table.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2027-01-02T10:00:00Z"); // sábado 07:00 BRT
const silent = () => {};

const PILOTO = { enabled: true, piloto_niveis: ["amigo", "apoiador", "mantenedor", "patrono"], diaria: { enabled: true } };
const ON = { ...PILOTO, semanal: { enabled: true } };

function rootWith(apoio: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "apoio-semanal-17315-"));
  writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ apoio_preferencias: apoio }));
  return dir;
}

const escolha = (receber: string[]) => buildPrefRecord(receber, NOW);

async function store(records: Record<string, string[]>): Promise<PrefStoreDeps> {
  const entries: Record<string, string> = {};
  for (const [email, receber] of Object.entries(records)) {
    entries[await prefRecordKvKey(email)] = JSON.stringify(escolha(receber));
  }
  return {
    listKeys: async (prefix) => Object.keys(entries).filter((k) => k.startsWith(prefix)),
    getText: async (key) => entries[key] ?? null,
  };
}

/** Kit falso: `apoiam` = quem tem nível ativo; `naTag` = quem já está na tag. */
function fakeKit(apoiam: string[], naTag: string[] = []) {
  const id = (email: string) => ({ id: email.length * 100 + email.charCodeAt(0), email });
  const calls = { created: 0, added: [] as string[], removed: [] as string[] };
  const deps: KitApoioTagSyncDeps = {
    findTagId: async () => (naTag.length > 0 ? 7 : null),
    createTag: async () => (calls.created++, { id: 7 }),
    fetchTagMembers: async () => naTag.map(id),
    fetchDesiredMembers: async () => apoiam.map(id),
    applyAdd: async (m: KitTagMember) => void calls.added.push(m.email),
    applyRemove: async (m: KitTagMember) => void calls.removed.push(m.email),
  };
  return { deps, calls };
}

// Uma pessoa por combinação.
const SO_DIARIA = "so-diaria@example.com";
const SO_SEMANAL = "so-semanal@example.com";
const AS_DUAS = "as-duas@example.com";
const NAO_ESCOLHEU = "nada@example.com";
const DEIXOU = "deixou@example.com";
const ESCOLHAS = {
  [SO_DIARIA]: ["diaria"],
  [SO_SEMANAL]: ["semanal"],
  [AS_DUAS]: ["diaria", "semanal"],
  [DEIXOU]: ["semanal"],
};
const APOIAM = [SO_DIARIA, SO_SEMANAL, AS_DUAS, NAO_ESCOLHEU];

describe("#17315 — escolha e chave", () => {
  it("opt-in: quem não escolheu nada não tem a semanal marcada", () => {
    assert.deepEqual(caixasDesmarcadas(null), ["semanal"]);
    const antigo = parsePrefRecord(JSON.stringify({ optouts: [], updated_at: NOW.toISOString() }));
    assert.deepEqual(caixasDesmarcadas(antigo), ["semanal"]);
  });

  it("as três combinações ficam gravadas", () => {
    assert.deepEqual(escolha(["diaria"]).optins, undefined);
    assert.deepEqual(escolha(["semanal"]).optins, ["semanal"]);
    assert.ok(escolha(["semanal"]).optouts.includes("diaria"));
    assert.ok(!escolha(["diaria", "semanal"]).optouts.includes("diaria"));
    assert.deepEqual(parsePrefRecord(JSON.stringify(escolha(["diaria", "semanal"])))?.optins, ["semanal"]);
  });

  it("caixa que a página não mostrou preserva a escolha anterior", () => {
    const r = buildPrefRecord(["diaria"], NOW, { mostrados: ["diaria"], optinsAnteriores: ["semanal"] });
    assert.deepEqual(r.optins, ["semanal"]);
  });

  it("semanal ligada sem a diária na central é erro", () => {
    assert.equal(resolveApoioPreferenciasConfig({ ...PILOTO, diaria: { enabled: false }, semanal: { enabled: true } }).ok, false);
  });

  it("o repo sai com a chave e a task ligadas juntas (editor, 29/12/2026)", () => {
    const cfg = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
    assert.equal(cfg.apoio_preferencias.semanal.enabled, true);
    const task = SCHEDULED_TASKS.find((t) => t.name === "Diaria-Apoio-Semanal");
    assert.ok(task, "Diaria-Apoio-Semanal sumiu da tabela");
    assert.notEqual(task.enabled, false);
    assert.ok(!visibleApoioEmailKinds({ diariaAtiva: true }).includes("semanal"));
  });
});

describe("#17315 — página do apoiador", () => {
  const TOKEN = "a".repeat(32);
  async function env(semanal: boolean | undefined, record?: string[]): Promise<{ env: Env; kv: Map<string, string> }> {
    const kv = new Map<string, string>([[apoiadorTokenKvKey(TOKEN as ApoiadorToken), SO_SEMANAL]]);
    if (record) kv.set(await prefRecordKvKey(SO_SEMANAL), JSON.stringify(escolha(record)));
    const ns = (m: Map<string, string>) =>
      ({
        get: async (k: string) => m.get(k) ?? null,
        put: async (k: string, v: string) => void m.set(k, v),
        list: async () => ({ keys: [], list_complete: true }),
      }) as unknown as KVNamespace;
    const niveis = new Map([[await apoioLevelKvKey(SO_SEMANAL), "amigo"]]);
    return {
      kv,
      env: {
        POLL: ns(kv),
        ARTIGOS_APOIO_NIVEL: ns(niveis),
        PREF_DIARIA_ATIVA: "1",
        ...(semanal === undefined ? {} : { SEMANAL_ATIVA_TESTE: semanal }),
      },
    };
  }
  const get = (e: Env) => handleGet(new Request(`https://apoiador.example/?t=${TOKEN}`), e).then((r) => r.text());

  it("desligada, não mostra a opção", async () => {
    assert.ok(!(await get((await env(false)).env)).includes('value="semanal"'));
  });

  it("sem override, segue a chave do platform.config.json (ligada)", async () => {
    assert.ok((await get((await env(undefined)).env)).includes('value="semanal"'));
  });

  it("ligada, mostra desmarcada para quem nunca escolheu", async () => {
    const html = await get((await env(true)).env);
    assert.match(html, /value="semanal"(?![^>]*checked)/);
    assert.match(html, /value="diaria"[^>]*checked/);
  });

  it("grava só a semanal", async () => {
    const { env: e, kv } = await env(true);
    const body = new URLSearchParams([
      ["enviado", "1"],
      ["mostrado", "diaria"],
      ["mostrado", "semanal"],
      ["receber", "semanal"],
    ]);
    const res = await handlePost(new Request(`https://apoiador.example/?t=${TOKEN}`, { method: "POST", body }), e);
    assert.match(await res.text(), /value="semanal"[^>]*checked/);
    const saved = parsePrefRecord(kv.get(await prefRecordKvKey(SO_SEMANAL)) ?? null);
    assert.deepEqual(saved?.optins, ["semanal"]);
    assert.ok(saved?.optouts.includes("diaria"));
  });
});

describe("#17315 — tag do resumo semanal", () => {
  const sync = async (root: string, kit: ReturnType<typeof fakeKit>) =>
    syncApoioSemanalTag({ rootDir: root, push: true, log: silent, deps: kit.deps, prefDeps: await store(ESCOLHAS) });

  it("chave desligada: nem tag, nem leitura", async () => {
    const kit = fakeKit(APOIAM);
    assert.equal(await sync(rootWith(PILOTO), kit), null);
    assert.equal(kit.calls.created, 0);
    assert.deepEqual(kit.calls.added, []);
  });

  it("entra só quem marcou e apoia; quem deixou de apoiar sai", async () => {
    const kit = fakeKit(APOIAM, [DEIXOU]);
    await sync(rootWith(ON), kit);
    assert.deepEqual(kit.calls.added.sort(), [AS_DUAS, SO_SEMANAL].sort());
    assert.deepEqual(kit.calls.removed, [DEIXOU]);
  });

  it("opt-out da diária: só quem ficou só com a semanal; quem deixou de apoiar volta", async () => {
    const root = rootWith(ON);
    const kit = fakeKit(APOIAM, [DEIXOU]);
    await runKitApoioTagSync({
      tagName: "optout-diaria",
      niveis: ["amigo"],
      push: true,
      forceBlastRadius: false,
      log: silent,
      deps: kit.deps,
      optOut: await loadSyncOptOut(root, "diaria", silent, await store(ESCOLHAS)),
      optOutMode: "only",
    });
    assert.deepEqual(kit.calls.added, [SO_SEMANAL]);
    assert.deepEqual(kit.calls.removed, [DEIXOU]);
  });
});

describe("#17315 — semanal de frio", () => {
  const decide = (tagNames: string[], optoutDiariaTag?: string) =>
    decideKitFrio(
      { id: 1, email: SO_SEMANAL, created_at: "2025-01-01T00:00:00Z", tagNames },
      {
        nowMs: NOW.getTime(),
        lastSignal: new Map(),
        silentStreaks: new Map(),
        diariaRecords: [],
        diariaDeliveries: new Map(),
        seedEmails: new Set(),
        optoutDiariaTag,
      },
    );

  it("frio que desmarcou a diária perde a tag; sem a chave, nada muda", () => {
    assert.equal(decide([KIT_FRIO_TAG_NAME, "optout-diaria"], "optout-diaria").action, "remove_frio");
    assert.equal(decide([KIT_FRIO_TAG_NAME, "optout-diaria"]).action, "keep_frio");
    assert.deepEqual(decide(["optout-diaria"], "optout-diaria"), { action: "skip", reason: "optout_diaria" });
  });
});

describe("#17315 — sync-kit-frio pelo caminho real", () => {
  const run = async (semanal: boolean) => {
    const untagged: number[] = [];
    const deps: KitFrioDeps = {
      nowMs: NOW.getTime(),
      log: silent,
      apoiadores: () => ({ ok: true, emails: new Set<string>() }),
      readDiariaRegistry: () => [],
      readSemanalRegistry: () => [],
      listKitActive: async () => [
        { id: 1, email: SO_SEMANAL, created_at: "2025-01-01T00:00:00Z", tagNames: [KIT_FRIO_TAG_NAME, "optout-diaria"], fields: {} },
      ],
      fetchEngagement: async (id) => ({ broadcastId: id, delivered: [], opens: [], clicks: [] }),
      findTagId: async () => 900,
      tag: async () => {},
      untag: async (_t, id) => void untagged.push(id),
      listComplainedEmails: async () => [],
      readPause: () => ({ paused: false }),
      writePause: () => {},
      raiseAlarm: () => {},
      appendLog: () => {},
    };
    const cfg = {
      apoio_preferencias: semanal ? ON : PILOTO,
      kit: {
        frio: { enabled: true, semanal_enabled: true, segmento_exclui_frio_confirmado: true },
        diaria_exclusion_segment: { enabled: true, segment_id: 1 },
      },
    };
    await runKitFrioSync(cfg, { push: true }, deps);
    return untagged;
  };

  it("ligada tira o frio de quem desmarcou a diária; desligada não", async () => {
    assert.deepEqual(await run(true), [1]);
    assert.deepEqual(await run(false), []);
  });
});

describe("#17315 — POST preserva a escolha escondida", () => {
  const body = () =>
    new URLSearchParams([
      ["enviado", "1"],
      ["mostrado", "diaria"],
      ["mostrado", "stack"],
      ["receber", "diaria"],
    ]);

  it("/preferencias (Worker artigos)", async () => {
    const token = await computePrefToken("segredo-de-teste", SO_SEMANAL);
    const key = await prefRecordKvKey(SO_SEMANAL);
    const kv = new Map([
      [prefTokenKvKey(token), SO_SEMANAL],
      [key, JSON.stringify(escolha(["semanal"]))],
    ]);
    const POLL = {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
    } as unknown as KVNamespace;
    const res = await handlePreferenciasPost(
      new Request(`https://especial.example/preferencias?t=${token}`, { method: "POST", body: body() }),
      { POLL, PREF_DIARIA_ATIVA: "1" },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(parsePrefRecord(kv.get(key) ?? null)?.optins, ["semanal"]);
  });

  it("página do apoiador com a chave desligada", async () => {
    const TOKEN = "b".repeat(32);
    const key = await prefRecordKvKey(SO_SEMANAL);
    const kv = new Map([
      [apoiadorTokenKvKey(TOKEN as ApoiadorToken), SO_SEMANAL],
      [key, JSON.stringify(escolha(["semanal"]))],
    ]);
    const ns = (m: Map<string, string>) =>
      ({
        get: async (k: string) => m.get(k) ?? null,
        put: async (k: string, v: string) => void m.set(k, v),
        list: async () => ({ keys: [], list_complete: true }),
      }) as unknown as KVNamespace;
    const env: Env = {
      POLL: ns(kv),
      ARTIGOS_APOIO_NIVEL: ns(new Map([[await apoioLevelKvKey(SO_SEMANAL), "apoiador"]])),
      PREF_DIARIA_ATIVA: "1",
      SEMANAL_ATIVA_TESTE: false,
    };
    // Formulário aberto com a chave ligada e enviado depois de desligar.
    const form = body();
    form.append("mostrado", "semanal");
    const res = await handlePost(new Request(`https://apoiador.example/?t=${TOKEN}`, { method: "POST", body: form }), env);
    assert.equal(res.status, 200);
    assert.deepEqual(parsePrefRecord(kv.get(key) ?? null)?.optins, ["semanal"]);
  });
});

describe("#17315 — chave desligada depois de ligada", () => {
  const optout = async (apoio: unknown) => {
    const deps = await store({ [SO_SEMANAL]: ["semanal"], [NAO_ESCOLHEU]: [] });
    const r = await loadSyncOptOut(rootWith(apoio), "diaria", silent, deps);
    return {
      soSemanal: r!.hashes.has(await prefEmailHash(SO_SEMANAL)),
      semNada: r!.hashes.has(await prefEmailHash(NAO_ESCOLHEU)),
    };
  };

  it("quem marcou o resumo volta à diária; quem saiu sem marcar continua fora", async () => {
    assert.deepEqual(await optout(PILOTO), { soSemanal: false, semNada: true });
    assert.deepEqual(await optout(ON), { soSemanal: true, semNada: true });
  });
});

const md = (n: number) => `**DESTAQUE 1 | MERCADO**

**[Destaque ${n}](https://exemplo.com/d${n})**

Corpo {{ ${n} }} do destaque.

Por que isso importa:

Motivo ${n}.

---

**RADAR**

**[Radar ${n}](https://exemplo.com/r${n})**
Descrição do radar ${n}.

---

**USE MELHOR**

**[Tutorial ${n}](https://exemplo.com/u${n})**
Descrição do tutorial ${n}.
`;

const WINDOW = ["261228", "261229", "261230", "261231", "270101"];

describe("#17315 — conteúdo", () => {
  const editions = WINDOW.map((date, i) => ({ date, md: md(i + 1) }));

  it("a semana é segunda a sexta antes do sábado", () => {
    assert.deepEqual(apoioSemanalWindow("270102"), WINDOW);
    assert.equal(defaultSaturday(new Date("2027-01-03T02:00:00Z")), "270102");
    assert.equal(defaultSaturday(new Date("2027-01-02T02:00:00Z")), "261226");
  });

  it("sem dado de clique usa os D1 mais recentes e não fala em cliques", () => {
    const sel = selectApoioSemanal(editions, new Map());
    assert.equal(sel.porClique, false);
    assert.deepEqual(sel.destaques.map((d) => d.editionDate), ["270101", "261231", "261230"]);
    const email = renderApoioSemanalEmail(sel, "270102");
    assert.ok(email.html.includes("Destaques da semana"));
    assert.ok(!email.html.includes("mais clicados"));
    assert.ok(email.html.includes("Use Melhor") && email.html.includes("Radar"));
    assert.ok(!email.html.includes("{{"), "chaves do texto não podem virar Liquid");
  });

  it("o cabeçalho usa a primeira e a última edição encontradas", () => {
    const parcial = renderApoioSemanalEmail(selectApoioSemanal(editions.slice(1, 4), new Map()), "270102");
    assert.ok(parcial.html.includes("de 29/12 a 31/12."));
    const uma = renderApoioSemanalEmail(selectApoioSemanal(editions.slice(4), new Map()), "270102");
    assert.ok(uma.html.includes("em 01/01."));
  });

  it("com clique, ordena pelos mais clicados", () => {
    const posts = new Map(
      WINDOW.map((date, i) => [
        date,
        { stats: { email: { unique_opens: 100 }, clicks: [{ url: `https://exemplo.com/d${i + 1}`, email: { unique_verified_clicks: (i === 1 ? 40 : 5 + i * 5) } }] } },
      ]),
    ) as unknown as Parameters<typeof selectApoioSemanal>[1];
    const sel = selectApoioSemanal(editions, posts);
    assert.equal(sel.porClique, true);
    assert.equal(sel.destaques[0].url, "https://exemplo.com/d2");
    assert.ok(renderApoioSemanalEmail(sel, "270102").html.includes("Destaques mais clicados da semana"));
  });
});

describe("#17315 — envio", () => {
  function setup(apoio: unknown, apoiam = APOIAM, override: Partial<ApoioSemanalDeps> = {}, naTag: string[] = []) {
    const root = rootWith(apoio);
    for (const [i, date] of WINDOW.entries()) {
      const dir = join(root, "data/editions", date.slice(0, 4), date);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "02-reviewed.md"), md(i + 1));
    }
    const kit = fakeKit(apoiam, naTag);
    const created: Record<string, unknown>[] = [];
    const deps = async (): Promise<Partial<ApoioSemanalDeps>> => ({
      loadPosts: () => [],
      syncDeps: kit.deps,
      prefDeps: await store(ESCOLHAS),
      resolveKitConfig: () => ({ ok: true, config: { apiKey: "teste" } }) as never,
      listBroadcasts: async () => ({ broadcasts: [], truncated: false }),
      createBroadcast: async (input) => (created.push(input as unknown as Record<string, unknown>), { id: 99 }),
      // Forma: https://developers.kit.com/api-reference/broadcasts/get-a-broadcast
      // (`send_at`, `public`, `subscriber_filter` obrigatórios; `status` opcional, sem enum — #17592).
      getBroadcast: async () => ({
        subscriber_filter: created[0]?.subscriber_filter,
        status: "scheduled",
        send_at: created[0]?.send_at as string,
        public: false,
      }),
      deleteBroadcast: async () => {},
      ...override,
    });
    const semRascunho = async (send: boolean, now = NOW, rebuild = false, sha?: string) =>
      runApoioSemanal({ rootDir: root, saturday: "270102", send, rebuild, sha, log: silent, now: () => now, deps: await deps() });
    // O envio exige rascunho: a revisão do editor vem antes.
    const run = async (send: boolean, now = NOW) => {
      const previa = await semRascunho(false, now);
      return send && previa.kind === "dry-run" ? semRascunho(true, now, false, previa.sha) : previa;
    };
    const record = () => join(root, "data/apoio-semanal/270102/published.json");
    return { root, kit, created, run, semRascunho, record };
  }

  it("chave desligada: --send não toca o Kit", async () => {
    const { run, created, kit } = setup(PILOTO);
    assert.deepEqual(await run(true), { kind: "desligado" });
    assert.equal(created.length + kit.calls.created, 0);
  });

  it("dry-run grava só a prévia", async () => {
    const { run, created, kit } = setup(ON);
    const r = await run(false);
    assert.equal(r.kind, "dry-run");
    if (r.kind === "dry-run") assert.ok(existsSync(r.previewPath));
    assert.equal(created.length + kit.calls.created, 0);
  });

  it("agenda domingo 09:00 BRT, privado, só na tag, e não repete a semana", async () => {
    const { run, created } = setup(ON);
    const r = await run(true);
    assert.deepEqual(r, { kind: "agendado", broadcastId: 99, sendAt: "2027-01-03T12:00:00.000Z", members: 2 });
    assert.equal(created[0].public, false);
    assert.deepEqual(created[0].subscriber_filter, [{ all: [{ type: "tag", ids: [7] }] }]);
    assert.equal((await run(true)).kind, "ja-enviado");
    assert.equal(created.length, 1);
  });

  it("sem rascunho revisado, --send recusa e nada é criado", async () => {
    const { semRascunho, created, kit } = setup(ON);
    await assert.rejects(() => semRascunho(true), /sem rascunho revisado/);
    assert.equal(created.length + kit.calls.created, 0);
  });

  it("o envio usa o rascunho ajustado, e --rebuild não o descarta", async () => {
    const { root, semRascunho, created } = setup(ON);
    await semRascunho(false);
    const dir = join(root, "data/apoio-semanal/270102");
    const meta = JSON.parse(readFileSync(join(dir, "draft.json"), "utf8"));
    writeFileSync(join(dir, "draft.json"), JSON.stringify({ ...meta, subject: "Assunto do editor" }));
    writeFileSync(join(dir, "draft.html"), readFileSync(join(dir, "draft.html"), "utf8").replace("O que saiu", "Texto do editor"));

    const previa = await semRascunho(false);
    assert.equal(previa.kind === "dry-run" && previa.subject, "Assunto do editor");
    assert.ok(readFileSync(join(dir, "preview.html"), "utf8").includes("Texto do editor"));
    await semRascunho(true, NOW, false, previa.kind === "dry-run" ? previa.sha : "");
    assert.equal(created[0].subject, "Assunto do editor");
    assert.ok(String(created[0].content).includes("Texto do editor"));

    await assert.rejects(() => semRascunho(false, NOW, true), /já tem registro de envio/);
    rmSync(join(dir, "published.json"));
    await assert.rejects(() => semRascunho(false, NOW, true), /foi ajustado/);
  });

  it("--send recusa sem o sha da prévia aprovada, ou com rascunho mudado depois dela", async () => {
    const { root, semRascunho, created, kit } = setup(ON);
    const previa = await semRascunho(false);
    const sha = previa.kind === "dry-run" ? previa.sha : "";
    await assert.rejects(() => semRascunho(true), /não é o que o editor aprovou/);
    const html = join(root, "data/apoio-semanal/270102/draft.html");
    writeFileSync(html, readFileSync(html, "utf8") + " ");
    await assert.rejects(() => semRascunho(true, NOW, false, sha), /não é o que o editor aprovou/);
    assert.equal(created.length + kit.calls.created, 0);
  });

  it("erro intencional recolocado no ajuste recusa a prévia, sem dar sha", async () => {
    const { root, semRascunho } = setup(ON);
    await semRascunho(false);
    const interno = join(root, "data/editions/2612/261228/_internal");
    mkdirSync(interno, { recursive: true });
    writeFileSync(join(interno, "intentional-error.json"), JSON.stringify({ category: "ortografico", wrong_value: "D'Amodeix", correct_value: "D'Amodei" }));
    const html = join(root, "data/apoio-semanal/270102/draft.html");
    writeFileSync(html, readFileSync(html, "utf8") + "<p>Dario D&#39;Amodeix falou.</p>");
    await assert.rejects(() => semRascunho(false), /erro intencional/);
  });

  it("--pular recusa semana já registrada", async () => {
    const { root, run } = setup(ON);
    await run(true);
    assert.throws(() => pularSemana(root, "270102"), /cancele o broadcast/);
  });

  it("#17872 semana pulada: --send recusa sem tocar o Kit, a prévia avisa e --reabrir libera", async () => {
    const { root, semRascunho, created, kit, record } = setup(ON);
    const previa = await semRascunho(false);
    assert.ok(previa.kind === "dry-run");
    pularSemana(root, "270102");
    const logs: string[] = [];
    const send = () => semRascunho(true, NOW, false, previa.sha);
    await assert.rejects(send, /deixou a semana 270102 de fora.*--send recusado/);
    assert.equal(created.length, 0);
    assert.deepEqual(kit.calls.added, []);
    assert.equal(existsSync(record()), false);
    await runApoioSemanal({ rootDir: root, saturday: "270102", send: false, log: (m) => logs.push(m), now: () => NOW });
    assert.match(logs.join("\n"), /--send vai recusar/);
    reabrirSemana(root, "270102");
    assert.equal((await send()).kind, "agendado");
  });

  it("a prévia informa o horário real, também no domingo atrasado", async () => {
    const { semRascunho } = setup(ON);
    const quando = async (iso: string) => {
      const r = await semRascunho(false, new Date(iso));
      return r.kind === "dry-run" && r.sendAt;
    };
    assert.equal(await quando("2027-01-02T15:00:00Z"), "2027-01-03T12:00:00.000Z");
    assert.equal(await quando("2027-01-03T15:00:00Z"), "2027-01-03T15:05:00.000Z");
  });

  it("horário dos dois passos em volta do envio", () => {
    const task = (n: string) => SCHEDULED_TASKS.find((t) => t.name === n)!;
    const aviso = task("Diaria-Apoio-Semanal-Pendente");
    assert.deepEqual(aviso.schedule, { kind: "weekly", dayOfWeek: "Saturday", hour: 18, minute: 0 });
    assert.deepEqual(aviso.steps[0].args, ["--avisar-pendente"]);
    const tag = task("Diaria-Apoio-Semanal-Tag");
    assert.deepEqual(tag.schedule, { kind: "weekly", dayOfWeek: "Sunday", hour: 8, minute: 20 });
    assert.deepEqual(tag.steps[0].args, ["--push"]);
  });

  it("uma flag de modo por vez", async () => {
    assert.equal(await main(rootWith(PILOTO), ["--send", "--rebuild"]), 2);
  });

  it("sync da tag recusa perder mais da metade, salvo --force-blast-radius", async () => {
    const root = rootWith(ON);
    const naTag = [SO_SEMANAL, AS_DUAS, "c@example.com", "dd@example.com", "eee@example.com", "ffff@example.com"];
    const kit = fakeKit([SO_SEMANAL], naTag);
    const sync = async (forceBlastRadius: boolean) =>
      syncApoioSemanalTag({ rootDir: root, push: true, forceBlastRadius, log: silent, deps: kit.deps, prefDeps: await store(ESCOLHAS) });
    await assert.rejects(() => sync(false), /tiraria 5 de 6/);
    assert.deepEqual(kit.calls.removed, []);
    await sync(true);
    assert.equal(kit.calls.removed.length, 5);
  });

  it("rascunho pela metade recusa", async () => {
    const { root, semRascunho, created } = setup(ON);
    await semRascunho(false);
    writeFileSync(join(root, "data/apoio-semanal/270102/draft.html"), "");
    await assert.rejects(() => semRascunho(true), /rascunho incompleto/);
    assert.equal(created.length, 0);
  });

  it("nenhuma task envia: só o gate do editor chama --send", () => {
    for (const task of SCHEDULED_TASKS) {
      for (const step of task.steps.filter((s) => s.script === "scripts/publish-apoio-semanal-kit.ts")) {
        assert.ok(!(step.args ?? []).includes("--send"), task.name);
      }
    }
  });

  it("avisa o editor só enquanto a semana não está resolvida", async () => {
    const avisar = async (root: string, ok = true) => {
      const enviados: string[] = [];
      const sendPush = async (m: { body: string }) => (enviados.push(m.body), ok ? { ok } : { ok, error: "sem rede" });
      const avisou = await avisarPendente({ rootDir: root, saturday: "270102", log: silent, sendPush });
      assert.equal(enviados.length, avisou ? 1 : 0);
      return avisou ? enviados[0] : null;
    };
    const { root, run, record } = setup(ON);
    await run(false);
    assert.match((await avisar(root)) ?? "", /ainda não foi aprovado/);
    await assert.rejects(() => avisar(root, false), /não enviado: sem rede/);
    await run(true);
    assert.equal(await avisar(root), null);
    writeFileSync(record(), JSON.stringify({ status: "pending" }));
    assert.match((await avisar(root)) ?? "", /status pending/);

    const vazia = setup(ON, [NAO_ESCOLHEU]);
    await vazia.run(true);
    assert.equal(await avisar(vazia.root), null);
    assert.equal(await avisar(setup(PILOTO).root), null);
    const pulada = setup(ON).root;
    pularSemana(pulada, "270102");
    assert.equal(await avisar(pulada), null);
    await assert.rejects(() => avisarPendente({ rootDir: pulada, saturday: "270103", log: silent }), /não é um sábado/);
  });

  it("audiência não confirmada: apaga o broadcast e não grava sent", async () => {
    let gone = false;
    const { run, record } = setup(ON, APOIAM, {
      getBroadcast: async () => {
        if (gone) throw new KitApiError("não existe", 404, "");
        return { subscriber_filter: [], status: "scheduled", send_at: "2027-01-03T12:00:00Z", public: false };
      },
      deleteBroadcast: async () => void (gone = true),
    });
    await assert.rejects(() => run(true), /audiência não confirmada.*Cancelado/);
    assert.equal(gone, true);
    assert.equal(existsSync(record()), false);
  });

  // #17592 — releitura sem `status` (opcional na doc do Kit) não apaga o agendado.
  const reread = (created: Record<string, unknown>[], extra: Record<string, unknown>) => ({
    subscriber_filter: created[0]?.subscriber_filter,
    send_at: "2027-01-03T12:00:00Z",
    public: false,
    ...extra,
  });

  for (const [nome, extra] of [
    ["status ausente", {}],
    ["status desconhecido", { status: "queued" }],
  ] as const) {
    it(`#17592: ${nome} mantém o broadcast e grava sent`, async () => {
      let deleted = 0;
      const env: ReturnType<typeof setup> = setup(ON, APOIAM, {
        getBroadcast: async () => reread(env.created, extra),
        deleteBroadcast: async () => void deleted++,
      });
      assert.equal((await env.run(true)).kind, "agendado");
      assert.equal(deleted, 0);
      assert.equal(existsSync(env.record()), true);
    });
  }

  for (const [nome, extra, motivo] of [
    ["status draft", { status: "draft" }, /não ficou agendado/],
    ["send_at nulo", { send_at: null }, /não ficou agendado/],
    ["send_at divergente", { send_at: "2027-01-04T11:00:00Z" }, /send_at divergente/],
    ["filtro divergente sem status", { subscriber_filter: [] }, /audiência não confirmada/],
  ] as const) {
    it(`#17592: ${nome} cancela o broadcast`, async () => {
      let gone = false;
      const env: ReturnType<typeof setup> = setup(ON, APOIAM, {
        getBroadcast: async () => {
          if (gone) throw new KitApiError("não existe", 404, "");
          return reread(env.created, extra);
        },
        deleteBroadcast: async () => void (gone = true),
      });
      await assert.rejects(() => env.run(true), motivo);
      assert.equal(gone, true);
      assert.equal(existsSync(env.record()), false);
    });
  }

  it("sync com falha ou abortado: nada é criado", async () => {
    for (const erro of [new Error("uma pessoa falhou"), new KitApiError("rate limit", 429, "")]) {
      const kit = fakeKit(APOIAM);
      kit.deps.applyAdd = async () => {
        throw erro;
      };
      const { run, created } = setup(ON, APOIAM, { syncDeps: kit.deps });
      await assert.rejects(() => run(true), /sync da tag/);
      assert.equal(created.length, 0);
    }
  });

  it("fora de sexta a domingo recusa", async () => {
    for (const [dia, ok] of [["2026-12-31", false], ["2027-01-01", true], ["2027-01-03", true], ["2027-01-04", false]] as const) {
      const { run, created } = setup(ON);
      const rodar = () => run(true, new Date(`${dia}T15:00:00Z`));
      if (ok) assert.equal((await rodar()).kind, "agendado", dia);
      else await assert.rejects(rodar, /fora da janela/, dia);
      assert.equal(created.length, ok ? 1 : 0, dia);
    }
  });

  it("broadcast da semana já no Kit, ou listagem truncada: nada é criado", async () => {
    const jaExiste = { broadcasts: [{ id: 5, description: "diar.ia.br resumo semanal — 270102" }], truncated: false };
    for (const [lista, erro] of [
      [jaExiste, /já tem broadcast/],
      [{ broadcasts: [], truncated: true }, /truncada/],
    ] as const) {
      const { run, created } = setup(ON, APOIAM, { listBroadcasts: async () => ({ ...lista, broadcasts: [...lista.broadcasts] }) });
      await assert.rejects(() => run(true), erro);
      assert.equal(created.length, 0);
    }
  });

  it("KV sem registro nenhum com a tag povoada: recusa o envio e não limpa a tag", async () => {
    const { run, created, kit } = setup(ON, APOIAM, { prefDeps: await store({}) }, [SO_SEMANAL]);
    await assert.rejects(() => run(true), /não trouxe nenhum registro/);
    assert.equal(created.length, 0);
    assert.deepEqual(kit.calls.removed, []);
  });

  it("ninguém marcou: nada é criado", async () => {
    const { run, created } = setup(ON, [NAO_ESCOLHEU]);
    assert.equal((await run(true)).kind, "sem-destinatarios");
    assert.equal(created.length, 0);
  });
});
