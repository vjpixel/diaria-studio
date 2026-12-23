/**
 * test/apoio-overrides.test.ts (#8820)
 *
 * Testa `scripts/lib/apoio-overrides.ts` — override manual de nível de apoio
 * (`data/apoio-overrides.json`, #8863 — movido de `context/apoio-overrides.json`
 * porque a lista contém e-mail, dado pessoal) consumido por
 * `lib/apoio-nivel-sync.ts` e `sync-apoio-nivel-kit.ts`. Casos obrigatórios
 * da issue:
 *
 *   (a) override adiciona nível pra quem NÃO está no apoia.se.
 *   (b) override sobrevive a um sync em que a pessoa some da base do
 *       apoia.se (relido do arquivo em toda execução, nunca depende de
 *       estado anterior).
 *
 * Mais: `loadApoioOverrides` fail-soft na ausência do arquivo, fail-loud em
 * conteúdo malformado; `applyApoioOverrides` nunca produz `level: null`
 * (garantia que sustenta "override não conta como remoção" nos guards de
 * `lib/apoio-nivel-sync.ts`).
 */
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadApoioOverrides,
  loadApoioOverridesDetailed,
  applyApoioOverrides,
  DEFAULT_APOIO_OVERRIDES_PATH,
  todayBrtIso,
  type ApoioOverrideEntry,
  type DesiredLevelLike,
} from "../scripts/lib/apoio-overrides.ts";

function desiredEntry(overrides: Partial<DesiredLevelLike> = {}): DesiredLevelLike {
  return {
    contactId: "c1",
    contactName: "Fulano",
    emails: ["fulano@example.com"],
    level: "apoiador",
    unresolved: false,
    ...overrides,
  };
}

describe("loadApoioOverrides", () => {
  it("o default resolve para data/apoio-overrides.json, não context/ (#8863)", () => {
    assert.equal(DEFAULT_APOIO_OVERRIDES_PATH, "data/apoio-overrides.json");
  });

  it("devolve [] quando o arquivo não existe (fail-soft)", () => {
    const dir = mkdtempSync(join(tmpdir(), "apoio-overrides-"));
    try {
      assert.deepEqual(loadApoioOverrides(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lê e normaliza (lowercase/trim) o email das entradas válidas", () => {
    const dir = mkdtempSync(join(tmpdir(), "apoio-overrides-"));
    try {
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(
        join(dir, "data/apoio-overrides.json"),
        JSON.stringify([
          { email: "  Fulana@Example.com ", nivel: "patrono", motivo: "fixado manualmente", desde: "2026-09-25" },
        ]),
      );
      const result = loadApoioOverrides(dir);
      assert.equal(result.length, 1);
      assert.equal(result[0].email, "fulana@example.com");
      assert.equal(result[0].nivel, "patrono");
      assert.equal(result[0].motivo, "fixado manualmente");
      assert.equal(result[0].desde, "2026-09-25");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lança (fail-loud) em JSON malformado", () => {
    const dir = mkdtempSync(join(tmpdir(), "apoio-overrides-"));
    try {
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(join(dir, "data/apoio-overrides.json"), "{ not valid json");
      assert.throws(() => loadApoioOverrides(dir), /malformado/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lança se o conteúdo não é um array", () => {
    const dir = mkdtempSync(join(tmpdir(), "apoio-overrides-"));
    try {
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(join(dir, "data/apoio-overrides.json"), JSON.stringify({ email: "x@y.com" }));
      assert.throws(() => loadApoioOverrides(dir), /deve ser um array/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lança se uma entrada tem nivel inválido ou email vazio", () => {
    const dir = mkdtempSync(join(tmpdir(), "apoio-overrides-"));
    try {
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(
        join(dir, "data/apoio-overrides.json"),
        JSON.stringify([{ email: "x@y.com", nivel: "vip", motivo: "", desde: "" }]),
      );
      assert.throws(() => loadApoioOverrides(dir), /nivel válido/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function withOverrides(entries: unknown[], now: Date): { result: ApoioOverrideEntry[]; warns: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "apoio-overrides-"));
  const warn = mock.method(console, "warn", () => {});
  try {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data/apoio-overrides.json"), JSON.stringify(entries));
    const result = loadApoioOverrides(dir, undefined, now);
    return { result, warns: warn.mock.calls.map((c) => String(c.arguments[0])) };
  } finally {
    warn.mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("loadApoioOverrides: expiração `ate` (#16018)", () => {
  const entry = { email: "Cortesia@Example.com", nivel: "mantenedor", motivo: "30 dias de cortesia", desde: "2026-12-20", ate: "2027-01-19" };

  it("ate inclusivo: vale no próprio dia `ate` (BRT)", () => {
    const { result, warns } = withOverrides([entry], new Date("2027-01-19T15:00:00Z")); // 12h BRT
    assert.equal(result.length, 1);
    assert.equal(result[0].ate, "2027-01-19");
    assert.equal(warns.length, 0);
  });

  it("vencido no dia seguinte: descarta a entrada e avisa", () => {
    const { result, warns } = withOverrides([entry], new Date("2027-01-20T15:00:00Z"));
    assert.deepEqual(result, []);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /cortesia@example\.com.*venceu em 2027-01-19/);
  });

  it("usa a data de BRT, não a UTC: 22h BRT do dia `ate` (já dia seguinte em UTC) ainda vale", () => {
    const now = new Date("2027-01-20T01:00:00Z"); // 19/01 22h BRT
    assert.equal(todayBrtIso(now), "2027-01-19");
    assert.equal(withOverrides([entry], now).result.length, 1);
  });

  it("só a entrada vencida cai; sem `ate` segue valendo para sempre", () => {
    const sem = { email: "fixo@example.com", nivel: "patrono", motivo: "", desde: "" };
    const { result } = withOverrides([entry, sem], new Date("2030-01-01T12:00:00Z"));
    assert.deepEqual(result.map((r) => r.email), ["fixo@example.com"]);
    assert.equal(result[0].ate, undefined);
  });

  it("vencido não vira override aplicado: o nível calculado do apoia.se volta (regressão do bug)", () => {
    const desired = [desiredEntry({ level: "amigo", emails: ["cortesia@example.com"] })];
    const { result } = withOverrides([entry], new Date("2027-02-01T12:00:00Z"));
    assert.equal(applyApoioOverrides(desired, result)[0].level, "amigo");
  });

  it("ate malformado falha alto (nunca ignora o override em silêncio)", () => {
    for (const ate of ["19/01/2027", "2027-1-19", "2027-02-30", "amanhã", "", 20270119]) {
      assert.throws(
        () => withOverrides([{ ...entry, ate }], new Date("2026-12-20T12:00:00Z")),
        /ate deve ser uma data AAAA-MM-DD real/,
        `ate=${JSON.stringify(ate)}`,
      );
    }
  });

  it("ate null equivale a ausente (sem prazo)", () => {
    const { result } = withOverrides([{ ...entry, ate: null }], new Date("2030-01-01T12:00:00Z"));
    assert.equal(result.length, 1);
  });
});

describe("loadApoioOverridesDetailed: devolve os vencidos para o sync remover (#16044)", () => {
  const venc = { email: "Cortesia@Example.com", nivel: "mantenedor", motivo: "30 dias de cortesia", desde: "2026-12-20", ate: "2027-01-19" };
  const fixo = { email: "fixo@example.com", nivel: "patrono", motivo: "", desde: "" };

  it("separa vigentes e vencidos; loadApoioOverrides segue devolvendo só os vigentes", () => {
    const dir = mkdtempSync(join(tmpdir(), "apoio-ov-16044-"));
    const warn = mock.method(console, "warn", () => {});
    try {
      mkdirSync(join(dir, "data"), { recursive: true });
      writeFileSync(join(dir, "data/apoio-overrides.json"), JSON.stringify([venc, fixo]));
      const now = new Date("2027-01-20T15:00:00Z");
      const detailed = loadApoioOverridesDetailed(dir, undefined, now);
      assert.deepEqual(detailed.active.map((o) => o.email), ["fixo@example.com"]);
      assert.deepEqual(detailed.expired.map((o) => [o.email, o.nivel, o.ate]), [["cortesia@example.com", "mantenedor", "2027-01-19"]]);
      assert.deepEqual(loadApoioOverrides(dir, undefined, now).map((o) => o.email), ["fixo@example.com"]);
    } finally {
      warn.mock.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sem arquivo: nada vigente nem vencido", () => {
    const dir = mkdtempSync(join(tmpdir(), "apoio-ov-16044-"));
    try {
      assert.deepEqual(loadApoioOverridesDetailed(dir), { active: [], expired: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("applyApoioOverrides", () => {
  it("sem overrides, devolve uma cópia do array desejado inalterada", () => {
    const desired = [desiredEntry()];
    const result = applyApoioOverrides(desired, []);
    assert.deepEqual(result, desired);
    assert.notEqual(result, desired); // cópia, não a mesma referência
  });

  it("(a) adiciona nível pra quem NÃO está no apoia.se (sem entrada correspondente em desired)", () => {
    const desired: DesiredLevelLike[] = []; // Fulana não existe no apoia.se
    const overrides: ApoioOverrideEntry[] = [
      { email: "fulana@example.com", nivel: "patrono", motivo: "Fulana Exemplo — fixado manualmente (#8820)", desde: "2026-09-25" },
    ];
    const result = applyApoioOverrides(desired, overrides);
    assert.equal(result.length, 1);
    assert.equal(result[0].contactId, "override:fulana@example.com");
    assert.equal(result[0].level, "patrono");
    assert.equal(result[0].unresolved, false);
    assert.deepEqual(result[0].emails, ["fulana@example.com"]);
    assert.equal(result[0].contactName, "Fulana Exemplo — fixado manualmente (#8820)");
  });

  it("(b) override sobrevive quando a pessoa some da base do apoia.se (mesma simulação: desired vazio a cada rodada)", () => {
    // Rodada 1: pessoa ainda aparece na base do apoia.se com nível "amigo".
    const desiredRound1 = [desiredEntry({ contactId: "c-apoiase", level: "amigo", emails: ["fulana@example.com"] })];
    const overrides: ApoioOverrideEntry[] = [
      { email: "fulana@example.com", nivel: "patrono", motivo: "fixado", desde: "2026-09-01" },
    ];
    const resultRound1 = applyApoioOverrides(desiredRound1, overrides);
    assert.equal(resultRound1.length, 1);
    assert.equal(resultRound1[0].level, "patrono"); // override venceu o apoia.se

    // Rodada 2: a pessoa SOME da base do apoia.se (desired não a contém mais) —
    // override é relido do arquivo (mesmo array `overrides`, sem estado
    // persistido de rodada anterior) e continua se aplicando.
    const desiredRound2: DesiredLevelLike[] = [];
    const resultRound2 = applyApoioOverrides(desiredRound2, overrides);
    assert.equal(resultRound2.length, 1);
    assert.equal(resultRound2[0].level, "patrono");
    assert.equal(resultRound2[0].contactId, "override:fulana@example.com");
  });

  it("override substitui o nível calculado quando casa por email com um contato existente", () => {
    const desired = [desiredEntry({ level: "amigo", unresolved: false })];
    const overrides: ApoioOverrideEntry[] = [
      { email: "fulano@example.com", nivel: "patrono", motivo: "fixado", desde: "2026-09-25" },
    ];
    const result = applyApoioOverrides(desired, overrides);
    assert.equal(result.length, 1);
    assert.equal(result[0].contactId, "c1"); // contato original preservado, não sintético
    assert.equal(result[0].level, "patrono");
  });

  it("override resolve um contato 'sem_dados' (unresolved: true vira false)", () => {
    const desired = [desiredEntry({ level: null, unresolved: true })];
    const overrides: ApoioOverrideEntry[] = [
      { email: "fulano@example.com", nivel: "mantenedor", motivo: "fixado", desde: "2026-09-25" },
    ];
    const result = applyApoioOverrides(desired, overrides);
    assert.equal(result[0].level, "mantenedor");
    assert.equal(result[0].unresolved, false);
  });

  it("nunca produz level: null — nenhuma entrada de override é candidata a remoção (guard de blast radius)", () => {
    const desired = [desiredEntry({ level: "patrono" })]; // apoia.se calcula um nível alto
    const overrides: ApoioOverrideEntry[] = [
      { email: "fulano@example.com", nivel: "amigo", motivo: "rebaixado manualmente", desde: "2026-09-25" },
    ];
    const result = applyApoioOverrides(desired, overrides);
    // Rebaixa (patrono → amigo), mas segue com um nível concreto — nunca null.
    assert.equal(result[0].level, "amigo");
    assert.notEqual(result[0].level, null);
  });

  it("contato que já bate com o override (mesmo nível, resolved) é preservado por referência (idempotência)", () => {
    const entry = desiredEntry({ level: "patrono", unresolved: false });
    const desired = [entry];
    const overrides: ApoioOverrideEntry[] = [{ email: "fulano@example.com", nivel: "patrono", motivo: "", desde: "" }];
    const result = applyApoioOverrides(desired, overrides);
    assert.equal(result[0], entry); // mesma referência — nenhuma mutação desnecessária
  });

  it("múltiplos overrides não-casados geram uma entrada sintética cada, sem colidir", () => {
    const overrides: ApoioOverrideEntry[] = [
      { email: "a@example.com", nivel: "amigo", motivo: "", desde: "" },
      { email: "b@example.com", nivel: "patrono", motivo: "", desde: "" },
    ];
    const result = applyApoioOverrides([] as DesiredLevelLike[], overrides);
    assert.equal(result.length, 2);
    const byEmail = new Map(result.map((r) => [r.emails[0], r.level]));
    assert.equal(byEmail.get("a@example.com"), "amigo");
    assert.equal(byEmail.get("b@example.com"), "patrono");
  });
});
