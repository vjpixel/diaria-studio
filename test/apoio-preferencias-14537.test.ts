/**
 * test/apoio-preferencias-14537.test.ts (#14537, fatia 1)
 *
 * Trava o núcleo da central de preferências dos e-mails do apoio:
 *
 *   1. O opt-out sobrevive ao próximo `--push` do sync: quem pediu para sair
 *      sai do conjunto desejado e, se já tinha a tag, é removido. Este é o
 *      cenário real da issue (sem ele, a projeção recolocaria a pessoa).
 *   2. Piloto desligado não lê o store; ligado, falha de leitura derruba o
 *      sync em vez de seguir sem os opt-outs.
 *   3. O token de preferências nunca coincide com o `polltoken` do mesmo
 *      e-mail (link de voto encaminhado não abre preferências).
 *   4. O piloto é só `patrono`, num lugar só (`platform.config.json`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  APOIO_EMAIL_KIND_INFO,
  APOIO_EMAIL_KINDS,
  buildPrefRecord,
  computePrefToken,
  countOptOutsByKind,
  excludeOptedOut,
  hashFromPrefRecordKey,
  isApoioEmailKind,
  isNivelNoPiloto,
  isValidPrefTokenFormat,
  parsePrefRecord,
  prefEmailHash,
  prefRecordKvKey,
  prefTokenKvKey,
  resolveApoioPreferenciasConfig,
} from "../scripts/lib/shared/apoio-preferencias.ts";
import {
  ApoioPreferenciasError,
  loadSyncOptOut,
  optOutHashesFor,
  readPrefStore,
  type PrefStoreDeps,
} from "../scripts/lib/apoio-preferencias-store.ts";
import { runKitApoioTagSync, type KitApoioTagSyncDeps } from "../scripts/lib/kit-apoio-tag-sync.ts";
import { computePollToken } from "../scripts/lib/shared/poll-token.ts";
import { selectPilotMembers, writePrefTokens } from "../scripts/apoio-preferencias-tokens.ts";
import type { KitTagMember } from "../scripts/lib/shared/kit-apoio-tag.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const silent = () => {};
const NOW = new Date("2026-12-01T12:00:00Z");

function fakeStore(entries: Record<string, string>): PrefStoreDeps {
  return {
    listKeys: async (prefix) => Object.keys(entries).filter((k) => k.startsWith(prefix)),
    getText: async (key) => entries[key] ?? null,
  };
}

async function storeWith(optouts: Record<string, string[]>): Promise<PrefStoreDeps> {
  const entries: Record<string, string> = {};
  for (const [email, kinds] of Object.entries(optouts)) {
    entries[await prefRecordKvKey(email)] = JSON.stringify({ optouts: kinds, updated_at: NOW.toISOString() });
  }
  return fakeStore(entries);
}

function rootWithConfig(apoioPreferencias: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "apoio-pref-14537-"));
  writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ apoio_preferencias: apoioPreferencias }));
  return dir;
}

describe("#14537 — registro de escolha", () => {
  it("buildPrefRecord grava como opt-out tudo que ficou desmarcado e ignora valor desconhecido", () => {
    const r = buildPrefRecord(["stack", "retrospectiva", "edicao-diaria", 42], NOW);
    assert.deepEqual(r.optouts, ["claude-semanal", "guia", "hora-pratica", "diaria"]);
    assert.equal(r.updated_at, NOW.toISOString());
  });

  it("Hora Prática é um kind da central (aula ao vivo, pedido do editor 02/12) com rótulo e sync próprios", () => {
    assert.ok(isApoioEmailKind("hora-pratica"));
    const info = APOIO_EMAIL_KIND_INFO["hora-pratica"];
    assert.equal(info.label, "Hora Prática");
    assert.match(info.descricao, /aula ao vivo/);
    assert.doesNotMatch(info.descricao, /→|←/);
    assert.equal(info.syncScript, "scripts/sync-apoio-manual-de-bolso-tag-kit.ts");
  });

  it("registro gravado antes do kind hora-pratica continua válido e não tira ninguém do convite", async () => {
    // Formato do que a página gravou até 02/12 (4 kinds): sem "hora-pratica".
    const antigo = parsePrefRecord(JSON.stringify({ optouts: ["stack", "guia"], updated_at: "2026-12-01T10:00:00.000Z" }));
    assert.deepEqual(antigo, { optouts: ["stack", "guia"], updated_at: "2026-12-01T10:00:00.000Z" });
    const tudoDesmarcadoAntes = parsePrefRecord(
      JSON.stringify({ optouts: ["retrospectiva", "claude-semanal", "stack", "guia"], updated_at: "t" }),
    );
    assert.ok(!tudoDesmarcadoAntes!.optouts.includes("hora-pratica"), "default = recebe");
    const store = fakeStore({
      [await prefRecordKvKey("antigo@x.com")]: JSON.stringify({ optouts: ["retrospectiva", "claude-semanal", "stack", "guia"], updated_at: "t" }),
    });
    const snapshot = await readPrefStore(store);
    assert.equal(optOutHashesFor(snapshot, "hora-pratica").size, 0);
    assert.ok(optOutHashesFor(snapshot, "guia").has(await prefEmailHash("antigo@x.com")));
  });

  it("opt-out = mostrados menos marcados; kind não mostrado mantém a escolha anterior (#14679 item 6)", () => {
    // A página mostrou 4 caixas (sem hora-pratica), a pessoa desmarcou o guia,
    // e antes já tinha saído do stack (mostrado e agora marcado: volta) e da aula.
    const r = buildPrefRecord(["retrospectiva", "claude-semanal", "stack"], NOW, {
      mostrados: ["retrospectiva", "claude-semanal", "stack", "guia", "inventado"],
      anteriores: ["stack", "hora-pratica"],
    });
    assert.deepEqual(r.optouts, ["guia", "hora-pratica"]);
    // Kind novo não mostrado e sem escolha anterior: segue recebendo.
    assert.deepEqual(buildPrefRecord([], NOW, { mostrados: ["stack"], anteriores: [] }).optouts, ["stack"]);
  });

  it("nada marcado = opt-out de todos; tudo marcado = nenhum", () => {
    // #17315: opt-in (resumo semanal) nunca vira opt-out.
    assert.deepEqual(buildPrefRecord([], NOW).optouts, APOIO_EMAIL_KINDS.filter((k) => k !== "semanal"));
    assert.deepEqual(buildPrefRecord([...APOIO_EMAIL_KINDS], NOW).optouts, []);
  });

  it("parsePrefRecord: JSON inválido ou sem os campos vira null; kind futuro é descartado sem invalidar", () => {
    assert.equal(parsePrefRecord(null), null);
    assert.equal(parsePrefRecord("{"), null);
    assert.equal(parsePrefRecord(JSON.stringify({ optouts: "stack", updated_at: "x" })), null);
    assert.equal(parsePrefRecord(JSON.stringify({ optouts: [] })), null);
    assert.deepEqual(parsePrefRecord(JSON.stringify({ optouts: ["stack", "podcast"], updated_at: "t" })), {
      optouts: ["stack"],
      updated_at: "t",
    });
  });

  it("chave do registro é o hash do e-mail normalizado, nunca o e-mail cru", async () => {
    const key = await prefRecordKvKey("  Ana@X.com ");
    assert.equal(key, await prefRecordKvKey("ana@x.com"));
    assert.ok(!key.includes("ana"));
    assert.equal(hashFromPrefRecordKey(key), await prefEmailHash("ana@x.com"));
    assert.equal(hashFromPrefRecordKey("apoiopref:nao-e-hash"), null);
    assert.equal(hashFromPrefRecordKey("tema:ballot:2612"), null);
  });

  it("countOptOutsByKind conta por e-mail", () => {
    const c = countOptOutsByKind([
      { optouts: ["stack"], updated_at: "" },
      { optouts: ["stack", "guia"], updated_at: "" },
    ]);
    assert.deepEqual(c, { retrospectiva: 0, "claude-semanal": 0, stack: 2, guia: 1, "hora-pratica": 0, semanal: 0, diaria: 0 });
  });
});

describe("#14537 — token de preferências", () => {
  it("é determinístico, normaliza o e-mail e tem 24 hex", async () => {
    const a = await computePrefToken("s3cret", "Ana@X.com ");
    assert.equal(a, await computePrefToken("s3cret", "ana@x.com"));
    assert.ok(isValidPrefTokenFormat(a));
    assert.equal(prefTokenKvKey(a), `preftoken:${a}`);
  });

  it("nunca coincide com o polltoken do mesmo e-mail e segredo", async () => {
    const pref = await computePrefToken("s3cret", "ana@x.com");
    const poll = await computePollToken("s3cret", "ana@x.com");
    assert.notEqual(pref, poll);
  });

  it("recusa segredo vazio", async () => {
    await assert.rejects(() => computePrefToken("", "ana@x.com"));
  });
});

describe("#14537 — config do piloto", () => {
  it("bloco ausente = desligado", () => {
    const r = resolveApoioPreferenciasConfig(undefined);
    assert.deepEqual(r, {
      ok: true,
      config: {
        enabled: false,
        pilotoNiveis: [],
        diaria: { enabled: false, optoutTag: "optout-diaria" },
        semanal: { enabled: false, tag: "apoio-semanal" },
      },
    });
  });

  it("nível desconhecido é erro, nunca descartado em silêncio", () => {
    const r = resolveApoioPreferenciasConfig({ enabled: false, piloto_niveis: ["patrono", "nucleo"] });
    assert.equal(r.ok, false);
  });

  it("ligado com lista vazia é erro", () => {
    assert.equal(resolveApoioPreferenciasConfig({ enabled: true, piloto_niveis: [] }).ok, false);
    assert.equal(resolveApoioPreferenciasConfig({ enabled: "sim", piloto_niveis: ["patrono"] }).ok, false);
  });

  it("isNivelNoPiloto normaliza o valor cru do custom field", () => {
    const r = resolveApoioPreferenciasConfig({ enabled: true, piloto_niveis: ["patrono"] });
    assert.ok(r.ok);
    assert.equal(isNivelNoPiloto(r.config, " Patrono "), true);
    assert.equal(isNivelNoPiloto(r.config, "mantenedor"), false);
    assert.equal(isNivelNoPiloto(r.config, undefined), false);
  });

  it("platform.config.json real: central em todos os níveis (#15950, antes só o Núcleo), ligada desde 02/12/2026", () => {
    const raw = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")).apoio_preferencias;
    const r = resolveApoioPreferenciasConfig(raw);
    assert.ok(r.ok, r.ok ? "" : r.reason);
    assert.deepEqual([...r.config.pilotoNiveis].sort(), ["amigo", "apoiador", "mantenedor", "patrono"]);
    // Rollout autorizado pelo editor depois do teste da merge tag (02/12).
    assert.equal(r.config.enabled, true);
  });
});

describe("#14537 — store lido pelos syncs", () => {
  it("readPrefStore separa registros válidos de chaves ilegíveis", async () => {
    const good = await prefRecordKvKey("ana@x.com");
    const bad = await prefRecordKvKey("bia@x.com");
    const snap = await readPrefStore(
      fakeStore({
        [good]: JSON.stringify({ optouts: ["stack"], updated_at: "t" }),
        [bad]: "lixo",
        "apoiopref:sem-hash": "{}",
      }),
    );
    assert.equal(snap.records.size, 1);
    assert.deepEqual(snap.invalid.sort(), ["apoiopref:sem-hash", bad].sort());
    // #16428: o registro ilegível conta como opt-out de todos os e-mails.
    const bia = await prefEmailHash("bia@x.com");
    assert.deepEqual([...optOutHashesFor(snap, "stack")].sort(), [await prefEmailHash("ana@x.com"), bia].sort());
    assert.deepEqual([...optOutHashesFor(snap, "retrospectiva")], [bia]);
  });

  it("piloto desligado: não lê o store (nem chama o KV)", async () => {
    const root = rootWithConfig({ enabled: false, piloto_niveis: ["patrono"] });
    let called = false;
    const deps: PrefStoreDeps = {
      listKeys: async () => {
        called = true;
        return [];
      },
      getText: async () => null,
    };
    assert.equal(await loadSyncOptOut(root, "stack", silent, deps), undefined);
    assert.equal(called, false);
  });

  it("piloto ligado + KV fora do ar: lança em vez de seguir sem os opt-outs", async () => {
    const root = rootWithConfig({ enabled: true, piloto_niveis: ["patrono"] });
    const deps: PrefStoreDeps = {
      listKeys: async () => {
        throw new Error("401");
      },
      getText: async () => null,
    };
    await assert.rejects(() => loadSyncOptOut(root, "stack", silent, deps), ApoioPreferenciasError);
  });

  it("config inválida lança", async () => {
    const root = rootWithConfig({ enabled: true, piloto_niveis: ["nucleo"] });
    await assert.rejects(() => loadSyncOptOut(root, "stack", silent, fakeStore({})), ApoioPreferenciasError);
  });

  it("excludeOptedOut casa por e-mail normalizado", async () => {
    const hashes = new Set([await prefEmailHash("ana@x.com")]);
    const r = await excludeOptedOut([{ email: "ANA@x.com" }, { email: "bia@x.com" }], hashes);
    assert.deepEqual(r.excluded.map((m) => m.email), ["ANA@x.com"]);
    assert.deepEqual(r.kept.map((m) => m.email), ["bia@x.com"]);
  });
});

describe("#14537 — projeção no sync: o opt-out sobrevive ao próximo --push", () => {
  function deps(desired: KitTagMember[], current: KitTagMember[], reg: { added: string[]; removed: string[] }) {
    const d: KitApoioTagSyncDeps = {
      findTagId: async () => 7,
      createTag: async () => ({ id: 7 }),
      fetchTagMembers: async () => current,
      fetchDesiredMembers: async () => desired,
      applyAdd: async (m) => {
        reg.added.push(m.email);
      },
      applyRemove: async (m) => {
        reg.removed.push(m.email);
      },
    };
    return d;
  }

  it("quem pediu para sair e ainda tem a tag é removido; quem não tem não é recolocado", async () => {
    const root = rootWithConfig({ enabled: true, piloto_niveis: ["patrono"] });
    const optOut = await loadSyncOptOut(
      root,
      "claude-semanal",
      silent,
      await storeWith({ "ana@x.com": ["claude-semanal"], "bia@x.com": ["claude-semanal"], "caio@x.com": ["stack"] }),
    );
    assert.ok(optOut);
    const reg = { added: [] as string[], removed: [] as string[] };
    const r = await runKitApoioTagSync({
      tagName: "claude-semanal",
      niveis: ["apoiador", "mantenedor", "patrono"],
      push: true,
      forceBlastRadius: true,
      log: silent,
      optOut,
      deps: deps(
        [
          { id: 1, email: "ana@x.com" },
          { id: 2, email: "bia@x.com" },
          { id: 3, email: "caio@x.com" },
          { id: 4, email: "duda@x.com" },
        ],
        [
          { id: 1, email: "ana@x.com" },
          { id: 3, email: "caio@x.com" },
        ],
        reg,
      ),
    });
    // ana tinha a tag e saiu; bia nunca é adicionada; caio (opt-out de OUTRO
    // e-mail) e duda seguem recebendo.
    assert.deepEqual(reg.removed, ["ana@x.com"]);
    assert.deepEqual(reg.added, ["duda@x.com"]);
    assert.deepEqual(r.diff.unchanged, ["caio@x.com"]);
  });

  it("sem optOut (piloto desligado) o runner se comporta como antes", async () => {
    const reg = { added: [] as string[], removed: [] as string[] };
    await runKitApoioTagSync({
      tagName: "t",
      niveis: ["patrono"],
      push: true,
      forceBlastRadius: false,
      log: silent,
      deps: deps([{ id: 1, email: "ana@x.com" }], [], reg),
    });
    assert.deepEqual(reg.added, ["ana@x.com"]);
  });
});

describe("#14537 — tokens só para o piloto", () => {
  it("selectPilotMembers pega só ativos no nível do piloto", () => {
    const r = resolveApoioPreferenciasConfig({ enabled: true, piloto_niveis: ["patrono"] });
    assert.ok(r.ok);
    const sel = selectPilotMembers(
      [
        { id: 1, email_address: "Ana@x.com", state: "active", fields: { apoio_nivel: "patrono" } },
        { id: 2, email_address: "bia@x.com", state: "active", fields: { apoio_nivel: "mantenedor" } },
        { id: 3, email_address: "caio@x.com", state: "cancelled", fields: { apoio_nivel: "patrono" } },
        { id: 4, email_address: "duda@x.com", state: "active", fields: { apoio_nivel: "patrono", pref_token: "abc" } },
      ],
      r.config,
    );
    assert.deepEqual(
      sel.map((m) => [m.id, m.email, m.currentToken]),
      [
        [1, "ana@x.com", ""],
        [4, "duda@x.com", "abc"],
      ],
    );
  });

  it("writePrefTokens grava KV antes do Kit e pula o PATCH de quem já está em dia", async () => {
    const calls: string[] = [];
    const tokAna = await computePrefToken("s", "ana@x.com");
    const r = await writePrefTokens(
      [
        { id: 1, email: "ana@x.com", currentToken: tokAna },
        { id: 2, email: "bia@x.com", currentToken: "" },
      ],
      "s",
      {
        putReverse: async (t, e) => {
          calls.push(`kv:${e}:${t}`);
        },
        patchKit: async (id) => {
          calls.push(`kit:${id}`);
        },
      },
      silent,
    );
    const tokBia = await computePrefToken("s", "bia@x.com");
    assert.deepEqual(calls, [`kv:ana@x.com:${tokAna}`, `kv:bia@x.com:${tokBia}`, "kit:2"]);
    assert.deepEqual(r, { written: 1, skipped: 1, failed: 0 });
  });

  it("falha no KV não chega ao Kit (nenhum link sem entrada reversa)", async () => {
    const calls: string[] = [];
    const r = await writePrefTokens(
      [{ id: 2, email: "bia@x.com", currentToken: "" }],
      "s",
      {
        putReverse: async () => {
          throw new Error("KV 500");
        },
        patchKit: async (id) => {
          calls.push(`kit:${id}`);
        },
      },
      silent,
    );
    assert.deepEqual(calls, []);
    assert.equal(r.failed, 1);
  });
});

describe("APOIO_EMAIL_KIND_INFO (tabela dos e-mails da página)", () => {
  it("cobre todo kind, com rótulo e descrição", () => {
    assert.deepEqual(Object.keys(APOIO_EMAIL_KIND_INFO).sort(), [...APOIO_EMAIL_KINDS].sort());
    for (const k of APOIO_EMAIL_KINDS) {
      assert.ok(APOIO_EMAIL_KIND_INFO[k].label.trim(), `label vazio em ${k}`);
      assert.ok(APOIO_EMAIL_KIND_INFO[k].descricao.trim(), `descricao vazia em ${k}`);
    }
  });

  it("todo syncScript existe e lê o opt-out do próprio kind", () => {
    for (const k of APOIO_EMAIL_KINDS) {
      const script = APOIO_EMAIL_KIND_INFO[k].syncScript;
      const src = readFileSync(join(ROOT, script), "utf8");
      // #17315: kind opt-in lê quem marcou.
      const leitura = k === "semanal" ? `loadSyncOptIn("${k}"` : `loadSyncOptOut(rootDir, "${k}"`;
      assert.ok(src.includes(leitura), `${script} deveria chamar ${leitura}`);
    }
  });
});
