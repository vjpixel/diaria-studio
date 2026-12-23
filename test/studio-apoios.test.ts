/**
 * test/studio-apoios.test.ts (#3602) — cobertura de
 * scripts/lib/apoios-data.ts: CRUD puro de contato, derivação de
 * status (apoiando/não apoia/apoiou e parou, cruzando múltiplos emails),
 * agregação de campanha, parsing/serialização de `contacts.jsonl`, e a
 * orquestração fail-soft de `buildApoiosData` (data/ ausente, credenciais
 * ausentes, 401 da apoia.se) — tudo sem tocar rede real: `fetchImpl` é sempre
 * mockado.
 *
 * #3844: a maquinaria de follow-up/outreach (tipos, funções, campo
 * `outreach[]` do contato) foi removida do módulo — os testes correspondentes
 * saíram daqui junto. O que sobra: a mesma disciplina de campo legado do
 * #3611 (`circle`) agora também cobre `outreach` (ver describe de
 * `parseContactsJsonl` abaixo).
 *
 * #3844 parte 2: `computeRewardGroup`/`computeRewardGroups` — partição de
 * valor pago no mês em nível de recompensa (Amigo/Apoiador/Mantenedor/
 * Patrono), com casos de fronteira exatos nos limiares confirmados pelo
 * editor (R$5/10/25/50).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseContactsJsonl,
  serializeContactsJsonl,
  createContact,
  applyContactUpdate,
  findContact,
  upsertContact,
  deriveContactStatus,
  deriveOpenRate,
  loadOpenRateCache,
  openRateCachePath,
  deriveVinculo,
  loadVinculoCache,
  vinculoCachePath,
  deriveSegments,
  loadSegmentsCache,
  segmentsCachePath,
  computeCampaignSummary,
  emptyCampaignSummary,
  computeRewardGroup,
  computeRewardGroups,
  computeContactRewardLevel,
  emptyRewardGroupsView,
  contactsFilePath,
  checkDataDirAvailable,
  loadContacts,
  saveContacts,
  readPastMonthSnapshots,
  fetchCurrentStatuses,
  buildApoiosData,
  refreshApoiosData,
  importNewApoiadoresFromGmail,
  importPendingApoiadoresFromGmail,
  updateContactById,
  parseUpdateContactBody,
  type ApoioContact,
  type ContactWithStatus,
  type ContactBackerStatus,
  type OpenRateInfo,
  type OpenRateCache,
  type VinculoInfo,
  type VinculoCache,
  type SegmentsInfo,
  type SegmentsCache,
} from "../scripts/lib/apoios-data.ts";
import { buildSegmentsCache } from "../scripts/sync-apoio-segments-kit.ts";
import type { ApoiaSeEnv, BackerStatus } from "../scripts/lib/apoia-se.ts";
import type { DrainApoiaSeResult, DrainedPromessa } from "../scripts/lib/apoia-se-gmail-drain.ts";

const FIXED_NOW = new Date("2026-07-16T12:00:00Z");
const TEST_ENV: ApoiaSeEnv = { apiKey: "k", apiSecret: "s", campaign: "diaria-test" };

/** Drain Gmail neutro (sem notificações novas) — injetado nos testes de
 * `refreshApoiosData` que focam exclusivamente na metade 2 (force-refresh de
 * pagamento, #3859), pra não depender de rede/credenciais Gmail reais. */
const NOOP_GMAIL_DRAIN = async (): Promise<DrainApoiaSeResult> => ({
  notifications: [],
  most_recent_iso: null,
  skipped: false,
});

function makeContact(overrides: Partial<ApoioContact> = {}): ApoioContact {
  return {
    id: "c1",
    name: "Fulano",
    emails: ["fulano@x.com"],
    notes: "",
    createdAt: FIXED_NOW.toISOString(),
    updatedAt: FIXED_NOW.toISOString(),
    ...overrides,
  };
}

// ─── parsing / serialização ─────────────────────────────────────────────

describe("parseContactsJsonl / serializeContactsJsonl (#3602)", () => {
  it("roundtrip preserva os campos", () => {
    const contacts = [makeContact(), makeContact({ id: "c2", name: "Beltrana", emails: ["b@x.com", "b2@x.com"] })];
    const raw = serializeContactsJsonl(contacts);
    const parsed = parseContactsJsonl(raw);
    assert.deepEqual(parsed, contacts);
  });

  it("ignora linhas vazias", () => {
    const raw = `${JSON.stringify(makeContact())}\n\n\n`;
    assert.equal(parseContactsJsonl(raw).length, 1);
  });

  it("array vazio serializa pra string vazia", () => {
    assert.equal(serializeContactsJsonl([]), "");
  });

  it("normaliza emails pra lowercase/trim e dedup na leitura", () => {
    const raw = JSON.stringify({ ...makeContact(), emails: [" Fulano@X.com ", "fulano@x.com"] });
    const parsed = parseContactsJsonl(raw);
    assert.deepEqual(parsed[0].emails, ["fulano@x.com"]);
  });

  it("regressão (#3844): linha legada com campo 'outreach[]' (schema removido) não quebra o parse, e o campo não é lido nem propagado", () => {
    const raw = JSON.stringify({
      ...makeContact(),
      outreach: [
        { date: "2026-07-01", channel: "email", responded: false, followupPending: true },
      ],
    });
    const parsed = parseContactsJsonl(raw);
    assert.equal(parsed.length, 1);
    assert.equal("outreach" in parsed[0], false);
    // roundtrip (parse -> serialize) também não reintroduz o campo.
    assert.equal(serializeContactsJsonl(parsed).includes("outreach"), false);
  });

  it("regressão (#3611): linha legada com campo 'circle' não quebra o parse, e o campo não é lido", () => {
    const raw = JSON.stringify({ ...makeContact(), circle: "import inicial 260716" });
    const parsed = parseContactsJsonl(raw);
    assert.equal(parsed.length, 1);
    assert.equal("circle" in parsed[0], false);
    // roundtrip (parse -> serialize) também não reintroduz o campo.
    assert.equal(serializeContactsJsonl(parsed).includes("circle"), false);
  });
});

// ─── CRUD puro ──────────────────────────────────────────────────────────

describe("createContact (#3602)", () => {
  it("cria contato com id/timestamps determinísticos quando injetados", () => {
    const c = createContact({ name: "Fulano", emails: ["Fulano@X.com"] }, { id: "fixed-id", now: FIXED_NOW });
    assert.equal(c.id, "fixed-id");
    assert.equal(c.name, "Fulano");
    assert.deepEqual(c.emails, ["fulano@x.com"]);
    assert.equal(c.createdAt, FIXED_NOW.toISOString());
    assert.equal("outreach" in c, false);
  });

  it("lança sem nome", () => {
    assert.throws(() => createContact({ name: "  ", emails: ["a@x.com"] }));
  });

  it("lança sem ao menos 1 email", () => {
    assert.throws(() => createContact({ name: "Fulano", emails: [] }));
  });

  it("dedup emails repetidos (case-insensitive)", () => {
    const c = createContact({ name: "F", emails: ["a@x.com", "A@X.COM"] });
    assert.deepEqual(c.emails, ["a@x.com"]);
  });
});

describe("applyContactUpdate (#3602)", () => {
  it("atualiza só os campos passados, preserva o resto", () => {
    const c = makeContact();
    const updated = applyContactUpdate(c, { notes: "nova nota" }, FIXED_NOW);
    assert.equal(updated.notes, "nova nota");
    assert.equal(updated.name, c.name);
    assert.deepEqual(updated.emails, c.emails);
    assert.equal(updated.updatedAt, FIXED_NOW.toISOString());
  });

  it("permite adicionar email à lista existente", () => {
    const c = makeContact({ emails: ["a@x.com"] });
    const updated = applyContactUpdate(c, { emails: ["a@x.com", "b@x.com"] });
    assert.deepEqual(updated.emails, ["a@x.com", "b@x.com"]);
  });

  it("lança se 'emails' for passado vazio", () => {
    assert.throws(() => applyContactUpdate(makeContact(), { emails: [] }));
  });

  it("lança se 'name' for passado vazio", () => {
    assert.throws(() => applyContactUpdate(makeContact(), { name: "   " }));
  });
});

describe("findContact / upsertContact (#3602)", () => {
  it("upsert adiciona quando id não existe", () => {
    const list = upsertContact([makeContact()], makeContact({ id: "c2" }));
    assert.equal(list.length, 2);
  });
  it("upsert substitui quando id já existe (imutável)", () => {
    const original = [makeContact()];
    const updated = upsertContact(original, makeContact({ id: "c1", notes: "mudou" }));
    assert.equal(updated[0].notes, "mudou");
    assert.equal(original[0].notes, ""); // array original intocado
  });
  it("findContact acha por id", () => {
    assert.equal(findContact([makeContact({ id: "x" })], "x")?.id, "x");
    assert.equal(findContact([makeContact({ id: "x" })], "y"), undefined);
  });
});

// ─── status derivado ────────────────────────────────────────────────────

describe("deriveContactStatus (#3602)", () => {
  it("apoiando quando QUALQUER email do contato paga este mês", () => {
    const status = deriveContactStatus(
      ["a@x.com", "b@x.com"],
      { "b@x.com": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 25 } },
      [],
    );
    assert.equal(status.label, "apoiando");
    assert.equal(status.monthlyValue, 25);
    assert.equal(status.matchedEmail, "b@x.com");
  });

  it("apoiou_e_parou quando não paga este mês mas pagou em mês passado", () => {
    const status = deriveContactStatus(
      ["a@x.com"],
      { "a@x.com": { isBacker: true, isPaidThisMonth: false } },
      [
        { month: "2026-06", statuses: { "a@x.com": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 10 } } },
      ],
    );
    assert.equal(status.label, "apoiou_e_parou");
    assert.equal(status.lastPaidMonth, "2026-06");
  });

  it("regressão (#4437): apoiou_e_parou também propaga lastPaidValue + lastPaidLevel do mês encontrado", () => {
    const status = deriveContactStatus(
      ["a@x.com"],
      { "a@x.com": { isBacker: true, isPaidThisMonth: false } },
      [
        { month: "2026-06", statuses: { "a@x.com": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 10 } } },
      ],
    );
    assert.equal(status.lastPaidValue, 10);
    assert.equal(status.lastPaidLevel, "apoiador");
  });

  it("regressão (#4437): apoiou_e_parou sem thisMonthPaidValue no snapshot -> lastPaidValue/lastPaidLevel undefined/null (nunca lança)", () => {
    const status = deriveContactStatus(
      ["a@x.com"],
      {},
      [{ month: "2026-06", statuses: { "a@x.com": { isBacker: true, isPaidThisMonth: true } } }],
    );
    assert.equal(status.lastPaidValue, undefined);
    assert.equal(status.lastPaidLevel, null);
  });

  it("usa o mês passado MAIS RECENTE quando há múltiplos matches (snapshots ordenados desc)", () => {
    const status = deriveContactStatus(
      ["a@x.com"],
      {},
      [
        { month: "2026-06", statuses: { "a@x.com": { isBacker: true, isPaidThisMonth: true } } },
        { month: "2026-05", statuses: { "a@x.com": { isBacker: true, isPaidThisMonth: true } } },
      ],
    );
    assert.equal(status.lastPaidMonth, "2026-06");
  });

  it("nao_apoia quando nunca encontrado pagando", () => {
    const status = deriveContactStatus(["a@x.com"], { "a@x.com": { isBacker: false, isPaidThisMonth: false } }, []);
    assert.equal(status.label, "nao_apoia");
  });

  it("nao_apoia quando email não está em nenhum cache", () => {
    assert.equal(deriveContactStatus(["a@x.com"], {}, []).label, "nao_apoia");
  });
});

// ─── taxa de abertura Beehiiv (#3612) ───────────────────────────────────

function makeOpenRateInfo(overrides: Partial<OpenRateInfo> = {}): OpenRateInfo {
  return {
    subscriptionId: "sub-1",
    totalDelivered: 10,
    totalUniqueOpened: 5,
    openRatePct: 50,
    clickRatePct: 10,
    fetchedAt: "2026-07-16T00:00:00.000Z",
    ...overrides,
  };
}

describe("deriveOpenRate (#3612)", () => {
  it("1 email do contato bate no cache -> retorna os stats certos", () => {
    const contact = makeContact({ emails: ["fulano@x.com"] });
    const cache: OpenRateCache = { "fulano@x.com": makeOpenRateInfo({ openRatePct: 82 }) };
    const result = deriveOpenRate(contact, cache);
    assert.equal(result?.openRatePct, 82);
    assert.equal(result?.subscriptionId, "sub-1");
  });

  it("múltiplos emails, mais de 1 bate no cache -> retorna o de MAIOR totalDelivered", () => {
    const contact = makeContact({ emails: ["a@x.com", "b@x.com"] });
    const cache: OpenRateCache = {
      "a@x.com": makeOpenRateInfo({ subscriptionId: "sub-a", totalDelivered: 8 }),
      "b@x.com": makeOpenRateInfo({ subscriptionId: "sub-b", totalDelivered: 40 }),
    };
    const result = deriveOpenRate(contact, cache);
    assert.equal(result?.subscriptionId, "sub-b");
    assert.equal(result?.totalDelivered, 40);
  });

  it("nenhum email do contato está no cache -> null", () => {
    const contact = makeContact({ emails: ["nao-cadastrado@x.com"] });
    const cache: OpenRateCache = { "outro@x.com": makeOpenRateInfo() };
    assert.equal(deriveOpenRate(contact, cache), null);
  });

  it("cache vazio -> null, sem lançar", () => {
    const contact = makeContact({ emails: ["fulano@x.com"] });
    assert.equal(deriveOpenRate(contact, {}), null);
  });

  it("casa email em maiúscula/com espaço via normalização (mesmo padrão de deriveContactStatus)", () => {
    const contact = makeContact({ emails: ["fulano@x.com"] }); // já normalizado na leitura
    const cache: OpenRateCache = { "fulano@x.com": makeOpenRateInfo() };
    assert.notEqual(deriveOpenRate(contact, cache), null);
  });
});

describe("loadOpenRateCache (#3612)", () => {
  let root: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "studio-apoios-openrate-"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("arquivo ausente -> {} (sem lançar)", () => {
    const dir = join(root, "missing");
    mkdirSync(dir, { recursive: true });
    assert.deepEqual(loadOpenRateCache(dir), {});
  });

  it("JSON corrompido -> {} (sem lançar)", () => {
    const dir = join(root, "corrupted");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(openRateCachePath(dir), "{ nao é json válido");
    assert.deepEqual(loadOpenRateCache(dir), {});
  });

  it("array no lugar de objeto -> {} (shape inesperado)", () => {
    const dir = join(root, "array-shape");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(openRateCachePath(dir), JSON.stringify([1, 2, 3]));
    assert.deepEqual(loadOpenRateCache(dir), {});
  });

  it("arquivo válido -> parseia e normaliza chaves (lowercase/trim)", () => {
    const dir = join(root, "valid");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(
      openRateCachePath(dir),
      JSON.stringify({ " Fulano@X.com ": makeOpenRateInfo({ openRatePct: 91 }) }),
    );
    const cache = loadOpenRateCache(dir);
    assert.equal(cache["fulano@x.com"]?.openRatePct, 91);
  });

  it("entrada individual malformada é descartada, resto do cache sobrevive", () => {
    const dir = join(root, "partial-malformed");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(
      openRateCachePath(dir),
      JSON.stringify({
        "bom@x.com": makeOpenRateInfo({ openRatePct: 70 }),
        "ruim@x.com": { openRatePct: "not-a-number" }, // faltam campos + tipo errado
      }),
    );
    const cache = loadOpenRateCache(dir);
    assert.equal(cache["bom@x.com"]?.openRatePct, 70);
    assert.equal("ruim@x.com" in cache, false);
  });
});

// ─── confirmação de vínculo Kit (#4273 parte 3) ─────────────────────

function makeVinculoInfo(overrides: Partial<VinculoInfo> = {}): VinculoInfo {
  return {
    hasVinculo: true,
    subscriptionId: "sub-1",
    status: "active",
    fetchedAt: "2026-07-29T15:00:00Z",
    ...overrides,
  };
}

describe("deriveVinculo (#4273 parte 3)", () => {
  it("contato com 1 email, cache tem hasVinculo: true -> retorna a entrada", () => {
    const contact = makeContact({ emails: ["fulano@x.com"] });
    const cache: VinculoCache = { "fulano@x.com": makeVinculoInfo() };
    const result = deriveVinculo(contact, cache);
    assert.equal(result?.hasVinculo, true);
    assert.equal(result?.subscriptionId, "sub-1");
  });

  it("contato com 2 emails, só o SEGUNDO está no cache com hasVinculo: true -> retorna vínculo (cruza todos os emails)", () => {
    const contact = makeContact({ emails: ["primeiro@x.com", "segundo@x.com"] });
    const cache: VinculoCache = { "segundo@x.com": makeVinculoInfo({ subscriptionId: "sub-2" }) };
    const result = deriveVinculo(contact, cache);
    assert.equal(result?.hasVinculo, true);
    assert.equal(result?.subscriptionId, "sub-2");
  });

  it("contato cujo único email está no cache com hasVinculo: false -> retorna a entrada (não é null)", () => {
    const contact = makeContact({ emails: ["fulano@x.com"] });
    const cache: VinculoCache = {
      "fulano@x.com": makeVinculoInfo({ hasVinculo: false, subscriptionId: null, status: null }),
    };
    const result = deriveVinculo(contact, cache);
    assert.notEqual(result, null);
    assert.equal(result?.hasVinculo, false);
  });

  it("contato sem nenhum email no cache -> null", () => {
    const contact = makeContact({ emails: ["nao-cadastrado@x.com"] });
    const cache: VinculoCache = { "outro@x.com": makeVinculoInfo() };
    assert.equal(deriveVinculo(contact, cache), null);
  });

  it("cache vazio -> null, sem lançar", () => {
    const contact = makeContact({ emails: ["fulano@x.com"] });
    assert.equal(deriveVinculo(contact, {}), null);
  });

  it("QUALQUER email com hasVinculo: true basta, mesmo se outro email do contato tem hasVinculo: false", () => {
    const contact = makeContact({ emails: ["nao-vinculado@x.com", "vinculado@x.com"] });
    const cache: VinculoCache = {
      "nao-vinculado@x.com": makeVinculoInfo({ hasVinculo: false, subscriptionId: null, status: null }),
      "vinculado@x.com": makeVinculoInfo({ hasVinculo: true, subscriptionId: "sub-v" }),
    };
    const result = deriveVinculo(contact, cache);
    assert.equal(result?.hasVinculo, true);
    assert.equal(result?.subscriptionId, "sub-v");
  });
});

describe("loadVinculoCache (#4273 parte 3)", () => {
  let root: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "studio-apoios-vinculo-"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("arquivo ausente -> {} (sem lançar)", () => {
    const dir = join(root, "missing");
    mkdirSync(dir, { recursive: true });
    assert.deepEqual(loadVinculoCache(dir), {});
  });

  it("JSON corrompido -> {} (sem lançar)", () => {
    const dir = join(root, "corrupted");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(vinculoCachePath(dir), "{ nao é json válido");
    assert.deepEqual(loadVinculoCache(dir), {});
  });

  it("array no lugar de objeto -> {} (shape inesperado)", () => {
    const dir = join(root, "array-shape");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(vinculoCachePath(dir), JSON.stringify([1, 2, 3]));
    assert.deepEqual(loadVinculoCache(dir), {});
  });

  it("arquivo válido -> parseia e normaliza chaves (lowercase/trim)", () => {
    const dir = join(root, "valid");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(
      vinculoCachePath(dir),
      JSON.stringify({ " Fulano@X.com ": makeVinculoInfo({ subscriptionId: "sub-x" }) }),
    );
    const cache = loadVinculoCache(dir);
    assert.equal(cache["fulano@x.com"]?.subscriptionId, "sub-x");
  });

  it("entrada individual malformada é descartada, resto do cache sobrevive", () => {
    const dir = join(root, "partial-malformed");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(
      vinculoCachePath(dir),
      JSON.stringify({
        "bom@x.com": makeVinculoInfo({ subscriptionId: "sub-bom" }),
        "ruim@x.com": { hasVinculo: "not-a-boolean" }, // faltam campos + tipo errado
      }),
    );
    const cache = loadVinculoCache(dir);
    assert.equal(cache["bom@x.com"]?.subscriptionId, "sub-bom");
    assert.equal("ruim@x.com" in cache, false);
  });

  it("hasVinculo: false com subscriptionId/status null é uma entrada VÁLIDA (não malformada)", () => {
    const dir = join(root, "valid-no-vinculo");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(
      vinculoCachePath(dir),
      JSON.stringify({
        "sem-vinculo@x.com": makeVinculoInfo({ hasVinculo: false, subscriptionId: null, status: null }),
      }),
    );
    const cache = loadVinculoCache(dir);
    assert.equal(cache["sem-vinculo@x.com"]?.hasVinculo, false);
    assert.equal(cache["sem-vinculo@x.com"]?.subscriptionId, null);
  });
});

// ─── segmentos Kit (#4437 Entrega 2) ────────────────────────────────

function makeSegmentsInfo(overrides: Partial<SegmentsInfo> = {}): SegmentsInfo {
  return {
    segments: ["Apoio — Amigo", "Apoio — Todos"],
    apoioNivel: "amigo",
    checkedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("deriveSegments (#4437 Entrega 2)", () => {
  it("cache ausente ({}) -> null em todos os contatos, painel não quebra", () => {
    const contact = makeContact({ emails: ["fulano@x.com"] });
    assert.equal(deriveSegments(contact, {}), null);
  });

  it("1 email do contato bate no cache -> retorna a entrada", () => {
    const contact = makeContact({ emails: ["fulano@x.com"] });
    const cache: SegmentsCache = { "fulano@x.com": makeSegmentsInfo({ apoioNivel: "patrono" }) };
    const result = deriveSegments(contact, cache);
    assert.equal(result?.apoioNivel, "patrono");
  });

  it("e-mail SECUNDÁRIO do contato casa o cache (cruza todos os emails)", () => {
    const contact = makeContact({ emails: ["primeiro@x.com", "segundo@x.com"] });
    const cache: SegmentsCache = { "segundo@x.com": makeSegmentsInfo({ apoioNivel: "mantenedor" }) };
    const result = deriveSegments(contact, cache);
    assert.equal(result?.apoioNivel, "mantenedor");
  });

  it("contato sem match em nenhum email -> null (nunca consultado)", () => {
    const contact = makeContact({ emails: ["nao-cadastrado@x.com"] });
    const cache: SegmentsCache = { "outro@x.com": makeSegmentsInfo() };
    assert.equal(deriveSegments(contact, cache), null);
  });

  it("entrada no cache com segments: [] é 'consultado, nenhum segmento' — distinto de null", () => {
    const contact = makeContact({ emails: ["sem-segmento@x.com"] });
    const cache: SegmentsCache = {
      "sem-segmento@x.com": makeSegmentsInfo({ segments: [], apoioNivel: "" }),
    };
    const result = deriveSegments(contact, cache);
    assert.notEqual(result, null);
    assert.deepEqual(result?.segments, []);
  });

  it("contato com vários emails, inativo listado antes do ativo -> vence o ativo (#11832)", () => {
    const contact = makeContact({ emails: ["antigo@x.com", "ativo@x.com"] });
    const cache: SegmentsCache = {
      "antigo@x.com": makeSegmentsInfo({ segments: [], apoioNivel: "" }),
      "ativo@x.com": makeSegmentsInfo({ segments: ["Apoio — Patrono"], apoioNivel: "patrono" }),
    };
    const result = deriveSegments(contact, cache);
    assert.deepEqual(result?.segments, ["Apoio — Patrono"]);
    assert.equal(result?.apoioNivel, "patrono");
  });

  it("sem segmento em nenhum email, prefere o que tem apoioNivel preenchido (#11832)", () => {
    const contact = makeContact({ emails: ["antigo@x.com", "ativo@x.com"] });
    const cache: SegmentsCache = {
      "antigo@x.com": makeSegmentsInfo({ segments: [], apoioNivel: "" }),
      "ativo@x.com": makeSegmentsInfo({ segments: [], apoioNivel: "amigo" }),
    };
    assert.equal(deriveSegments(contact, cache)?.apoioNivel, "amigo");
  });

  it("todos os emails sem segmento nem nível -> primeira entrada (consultado, nenhum segmento)", () => {
    const contact = makeContact({ emails: ["a@x.com", "b@x.com"] });
    const first = makeSegmentsInfo({ segments: [], apoioNivel: "", checkedAt: "2026-11-01T00:00:00.000Z" });
    const cache: SegmentsCache = {
      "a@x.com": first,
      "b@x.com": makeSegmentsInfo({ segments: [], apoioNivel: "" }),
    };
    assert.equal(deriveSegments(contact, cache), first);
  });

  it("formato REAL do cache: e-mail sem nível ('Apoio — Nenhum') antes do patrono não mascara o nível (#11972)", () => {
    const cache = buildSegmentsCache([
      { subscriptionId: "1", email: "sem-nivel@x.com", apoioNivel: "" },
      { subscriptionId: "2", email: "patrono@x.com", apoioNivel: "patrono" },
    ]);
    // pré-condição: a produção grava lista NÃO vazia para quem não tem nível
    assert.deepEqual(cache["sem-nivel@x.com"].segments, ["Apoio — Nenhum"]);
    const contact = makeContact({ emails: ["sem-nivel@x.com", "patrono@x.com"] });
    const result = deriveSegments(contact, cache);
    assert.equal(result?.apoioNivel, "patrono");
    assert.ok(result?.segments.includes("Apoio — Patrono"));
  });

  it("formato REAL do cache: só e-mails sem nível -> 'Apoio — Nenhum' (#11972)", () => {
    const cache = buildSegmentsCache([
      { subscriptionId: "1", email: "a@x.com", apoioNivel: "" },
      { subscriptionId: "2", email: "b@x.com", apoioNivel: "" },
    ]);
    const contact = makeContact({ emails: ["a@x.com", "b@x.com", "fora@x.com"] });
    assert.deepEqual(deriveSegments(contact, cache)?.segments, ["Apoio — Nenhum"]);
  });
});

describe("loadSegmentsCache (#4437 Entrega 2)", () => {
  let root: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "studio-apoios-segments-"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("arquivo ausente -> {} (sem lançar)", () => {
    const dir = join(root, "missing");
    mkdirSync(dir, { recursive: true });
    assert.deepEqual(loadSegmentsCache(dir), {});
  });

  it("JSON corrompido -> {} (sem lançar)", () => {
    const dir = join(root, "corrupted");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(segmentsCachePath(dir), "{ nao é json válido");
    assert.deepEqual(loadSegmentsCache(dir), {});
  });

  it("array no lugar de objeto -> {} (shape inesperado)", () => {
    const dir = join(root, "array-shape");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(segmentsCachePath(dir), JSON.stringify([1, 2, 3]));
    assert.deepEqual(loadSegmentsCache(dir), {});
  });

  it("arquivo válido -> parseia e normaliza chaves (lowercase/trim)", () => {
    const dir = join(root, "valid");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(
      segmentsCachePath(dir),
      JSON.stringify({ " Fulano@X.com ": makeSegmentsInfo({ apoioNivel: "apoiador" }) }),
    );
    const cache = loadSegmentsCache(dir);
    assert.equal(cache["fulano@x.com"]?.apoioNivel, "apoiador");
  });

  it("entrada individual malformada é descartada, resto do cache sobrevive", () => {
    const dir = join(root, "partial-malformed");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(
      segmentsCachePath(dir),
      JSON.stringify({
        "bom@x.com": makeSegmentsInfo({ apoioNivel: "bom" }),
        "ruim@x.com": { segments: "not-an-array" }, // faltam campos + tipo errado
      }),
    );
    const cache = loadSegmentsCache(dir);
    assert.equal(cache["bom@x.com"]?.apoioNivel, "bom");
    assert.equal("ruim@x.com" in cache, false);
  });

  it("segments: [] é entrada VÁLIDA (não malformada) — 'consultado, nenhum segmento'", () => {
    const dir = join(root, "valid-empty-segments");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(
      segmentsCachePath(dir),
      JSON.stringify({ "nenhum@x.com": makeSegmentsInfo({ segments: [], apoioNivel: "" }) }),
    );
    const cache = loadSegmentsCache(dir);
    assert.deepEqual(cache["nenhum@x.com"]?.segments, []);
  });
});

// ─── agregação de campanha ──────────────────────────────────────────────

describe("computeCampaignSummary (#3602)", () => {
  it("agrega totalContacts/Converted/valor", () => {
    const entries: ContactWithStatus[] = [
      { ...makeContact({ id: "c1" }), status: { label: "apoiando", monthlyValue: 20 }, openRate: null },
      { ...makeContact({ id: "c2" }), status: { label: "nao_apoia" }, openRate: null },
      { ...makeContact({ id: "c3" }), status: { label: "apoiando", monthlyValue: 10 }, openRate: null },
    ];
    const summary = computeCampaignSummary(entries);
    assert.equal(summary.totalContacts, 3);
    assert.equal(summary.totalConverted, 2);
    assert.equal(summary.monthlyValueSum, 30);
  });

  it("emptyCampaignSummary zera tudo", () => {
    assert.deepEqual(emptyCampaignSummary(), { totalContacts: 0, totalConverted: 0, monthlyValueSum: 0 });
  });
});

// ─── visão por grupo / nível de recompensa (#3844 parte 2) ─────────────

describe("computeRewardGroup (#3844 parte 2)", () => {
  it("undefined -> nenhum grupo", () => {
    assert.equal(computeRewardGroup(undefined), null);
  });

  it("0 -> nenhum grupo (abaixo do piso de R$5)", () => {
    assert.equal(computeRewardGroup(0), null);
  });

  it("negativo -> nenhum grupo (defensivo, nunca deveria ocorrer na prática)", () => {
    assert.equal(computeRewardGroup(-10), null);
  });

  it("R$4.99 -> nenhum grupo (abaixo do piso de R$5)", () => {
    assert.equal(computeRewardGroup(4.99), null);
  });

  it("R$5 -> amigo (piso exato)", () => {
    assert.equal(computeRewardGroup(5), "amigo");
  });

  it("R$9.99 -> amigo (fronteira abaixo do próximo nível)", () => {
    assert.equal(computeRewardGroup(9.99), "amigo");
  });

  it("R$10 -> apoiador (piso exato)", () => {
    assert.equal(computeRewardGroup(10), "apoiador");
  });

  it("R$24.99 -> apoiador (fronteira abaixo do próximo nível)", () => {
    assert.equal(computeRewardGroup(24.99), "apoiador");
  });

  it("R$15/R$20 (valores fora do valor-base, vistos em produção) -> apoiador", () => {
    assert.equal(computeRewardGroup(15), "apoiador");
    assert.equal(computeRewardGroup(20), "apoiador");
  });

  it("R$25 -> mantenedor (piso exato)", () => {
    assert.equal(computeRewardGroup(25), "mantenedor");
  });

  it("R$49.99 -> mantenedor (fronteira abaixo do próximo nível)", () => {
    assert.equal(computeRewardGroup(49.99), "mantenedor");
  });

  it("R$50 -> patrono (piso exato)", () => {
    assert.equal(computeRewardGroup(50), "patrono");
  });

  it("R$500 -> patrono (patrono é o teto, sem nível acima)", () => {
    assert.equal(computeRewardGroup(500), "patrono");
  });
});

describe("computeRewardGroups (#3844 parte 2, grupo 'ainda não pagou esse mês' #4437 Entrega 1)", () => {
  it("emptyRewardGroupsView zera as 4 faixas + o grupo 'ainda não pagou esse mês'", () => {
    assert.deepEqual(emptyRewardGroupsView(), {
      amigo: [],
      apoiador: [],
      mantenedor: [],
      patrono: [],
      nao_pagou_ainda: [],
    });
  });

  it("particiona uma lista de ContactWithStatus reproduzindo a distribuição de aceitação da issue (#3844)", () => {
    const entries: ContactWithStatus[] = [
      { ...makeContact({ id: "c1", name: "Patrono" }), status: { label: "apoiando", monthlyValue: 50 }, openRate: null },
      { ...makeContact({ id: "c2", name: "Mantenedor" }), status: { label: "apoiando", monthlyValue: 25 }, openRate: null },
      { ...makeContact({ id: "c3", name: "Apoiador1" }), status: { label: "apoiando", monthlyValue: 20 }, openRate: null },
      { ...makeContact({ id: "c4", name: "Apoiador2" }), status: { label: "apoiando", monthlyValue: 10 }, openRate: null },
      { ...makeContact({ id: "c5", name: "Amigo" }), status: { label: "apoiando", monthlyValue: 5 }, openRate: null },
    ];
    const groups = computeRewardGroups(entries, "2026-07");
    assert.deepEqual(groups.patrono.map((c) => c.name), ["Patrono"]);
    assert.deepEqual(groups.mantenedor.map((c) => c.name), ["Mantenedor"]);
    assert.deepEqual(groups.apoiador.map((c) => c.name), ["Apoiador1", "Apoiador2"]);
    assert.deepEqual(groups.amigo.map((c) => c.name), ["Amigo"]);
    assert.deepEqual(groups.nao_pagou_ainda, []);
  });

  it("contato 'nao_apoia'/'sem_dados'/'apoiou_e_parou' FORA da carência (2+ meses) nunca cai em nenhum grupo", () => {
    const entries: ContactWithStatus[] = [
      { ...makeContact({ id: "c1", name: "NaoApoia" }), status: { label: "nao_apoia" }, openRate: null },
      // currentMonth "2026-08" -> mês anterior é "2026-06"; lastPaidMonth "2026-06" está 2 meses
      // atrás -> churn real, fora da carência.
      { ...makeContact({ id: "c2", name: "Parou" }), status: { label: "apoiou_e_parou", lastPaidMonth: "2026-06" }, openRate: null },
      { ...makeContact({ id: "c3", name: "SemDados" }), status: { label: "sem_dados" }, openRate: null },
    ];
    const groups = computeRewardGroups(entries, "2026-08");
    assert.deepEqual(groups, emptyRewardGroupsView());
  });

  it("#4437: contato 'apoiou_e_parou' cujo lastPaidMonth é EXATAMENTE o mês anterior entra em 'nao_pagou_ainda'", () => {
    const entries: ContactWithStatus[] = [
      {
        ...makeContact({ id: "c1", name: "DentroDaCarencia" }),
        status: { label: "apoiou_e_parou", lastPaidMonth: "2026-07", lastPaidValue: 25, lastPaidLevel: "mantenedor" },
        openRate: null,
      },
    ];
    const groups = computeRewardGroups(entries, "2026-08");
    assert.deepEqual(groups.nao_pagou_ainda.map((c) => c.id), ["c1"]);
    // Não entra em NENHUMA das 4 faixas — é um estado de cobrança, não um nível.
    assert.deepEqual(groups.amigo, []);
    assert.deepEqual(groups.apoiador, []);
    assert.deepEqual(groups.mantenedor, []);
    assert.deepEqual(groups.patrono, []);
  });

  it("contato 'apoiando' sem monthlyValue (não deveria ocorrer, mas defensivo) não cai em grupo algum", () => {
    const entries: ContactWithStatus[] = [
      { ...makeContact({ id: "c1", name: "SemValor" }), status: { label: "apoiando" }, openRate: null },
    ];
    assert.deepEqual(computeRewardGroups(entries, "2026-07"), emptyRewardGroupsView());
  });

  it("virada de ano: currentMonth 'YYYY-01' calcula o mês anterior como 'YYYY-1-12' corretamente", () => {
    const entries: ContactWithStatus[] = [
      {
        ...makeContact({ id: "c1", name: "Dezembro" }),
        status: { label: "apoiou_e_parou", lastPaidMonth: "2025-12", lastPaidValue: 5, lastPaidLevel: "amigo" },
        openRate: null,
      },
    ];
    const groups = computeRewardGroups(entries, "2026-01");
    assert.deepEqual(groups.nao_pagou_ainda.map((c) => c.id), ["c1"]);
  });
});

describe("computeContactRewardLevel (#4437 Entrega 2)", () => {
  function statusOf(overrides: Partial<ContactBackerStatus>): ContactBackerStatus {
    return { label: "apoiando", ...overrides };
  }

  it("'apoiando' usa monthlyValue do mês corrente, via computeRewardGroup (fronteiras 5/10/25/50)", () => {
    assert.equal(computeContactRewardLevel(statusOf({ monthlyValue: 5 }), "2026-07"), "amigo");
    assert.equal(computeContactRewardLevel(statusOf({ monthlyValue: 10 }), "2026-07"), "apoiador");
    assert.equal(computeContactRewardLevel(statusOf({ monthlyValue: 25 }), "2026-07"), "mantenedor");
    assert.equal(computeContactRewardLevel(statusOf({ monthlyValue: 50 }), "2026-07"), "patrono");
  });

  it("'apoiando' sem monthlyValue -> null (nunca um badge inventado)", () => {
    assert.equal(computeContactRewardLevel({ label: "apoiando" }, "2026-07"), null);
  });

  it("'apoiou_e_parou' DENTRO da carência (lastPaidMonth = mês anterior) usa lastPaidValue", () => {
    const status: ContactBackerStatus = { label: "apoiou_e_parou", lastPaidMonth: "2026-07", lastPaidValue: 25 };
    assert.equal(computeContactRewardLevel(status, "2026-08"), "mantenedor");
  });

  it("'apoiou_e_parou' FORA da carência (2+ meses) -> null, mesmo com lastPaidValue presente", () => {
    const status: ContactBackerStatus = { label: "apoiou_e_parou", lastPaidMonth: "2026-06", lastPaidValue: 25 };
    assert.equal(computeContactRewardLevel(status, "2026-08"), null);
  });

  it("'nao_apoia' -> null (sem valor no mês, sem badge)", () => {
    assert.equal(computeContactRewardLevel({ label: "nao_apoia" }, "2026-07"), null);
  });

  it("'sem_dados' -> null (sem valor no mês, sem badge)", () => {
    assert.equal(computeContactRewardLevel({ label: "sem_dados" }, "2026-07"), null);
  });
});

// ─── I/O: contacts.jsonl + snapshots mensais ────────────────────────────

describe("loadContacts / saveContacts / checkDataDirAvailable (#3602)", () => {
  let root: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "studio-apoios-io-"));
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("checkDataDirAvailable erra quando data/ não existe", () => {
    const noData = join(root, "no-data-dir");
    mkdirSync(noData, { recursive: true });
    assert.match(checkDataDirAvailable(noData) ?? "", /junction do Google Drive/);
  });

  it("loadContacts retorna [] quando o arquivo ainda não existe (mas data/ existe)", () => {
    const withData = join(root, "with-data-dir");
    mkdirSync(join(withData, "data"), { recursive: true });
    assert.equal(checkDataDirAvailable(withData), null);
    assert.deepEqual(loadContacts(withData), []);
  });

  it("saveContacts + loadContacts fazem roundtrip", () => {
    const dir = join(root, "roundtrip");
    mkdirSync(join(dir, "data"), { recursive: true });
    const contacts = [makeContact()];
    saveContacts(dir, contacts);
    assert.ok(existsSync(contactsFilePath(dir)));
    assert.deepEqual(loadContacts(dir), contacts);
  });

  it("loadContacts lança com mensagem clara em JSON corrompido", () => {
    const dir = join(root, "corrupted");
    mkdirSync(join(dir, "data", "apoia-se"), { recursive: true });
    writeFileSync(contactsFilePath(dir), "{ nao é json válido\n");
    assert.throws(() => loadContacts(dir), /corrompido/);
  });
});

describe("readPastMonthSnapshots (#3602)", () => {
  let cacheDir: string;

  before(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-cache-"));
    writeFileSync(join(cacheDir, "2026-06.json"), JSON.stringify({ "a@x.com": { isBacker: true, isPaidThisMonth: true } }));
    writeFileSync(join(cacheDir, "2026-05.json"), JSON.stringify({ "a@x.com": { isBacker: true, isPaidThisMonth: true } }));
    writeFileSync(join(cacheDir, "2026-07.json"), JSON.stringify({ "a@x.com": { isBacker: true, isPaidThisMonth: true } })); // mês corrente — deve ser excluído
    writeFileSync(join(cacheDir, "not-a-month.json"), "{}");
    writeFileSync(join(cacheDir, "2026-04.json"), "{ corrompido");
  });
  after(() => rmSync(cacheDir, { recursive: true, force: true }));

  it("exclui o mês corrente, ordena desc, ignora arquivo corrompido", () => {
    const snaps = readPastMonthSnapshots(cacheDir, "2026-07");
    assert.deepEqual(snaps.map((s) => s.month), ["2026-06", "2026-05"]);
  });

  it("retorna [] quando o diretório não existe", () => {
    assert.deepEqual(readPastMonthSnapshots(join(cacheDir, "nope"), "2026-07"), []);
  });
});

// ─── fetchCurrentStatuses (fetchImpl mockado, nunca rede real) ─────────

describe("fetchCurrentStatuses (#3602)", () => {
  let cacheDir: string;

  before(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-fetch-"));
  });
  after(() => rmSync(cacheDir, { recursive: true, force: true }));

  it("resolve sequencialmente e preenche o map por email", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 15 }), { status: 200 });
    }) as typeof fetch;

    const { statuses, error } = await fetchCurrentStatuses(["a@x.com", "b@x.com"], {
      env: TEST_ENV,
      cacheDir: join(cacheDir, "seq"),
      now: FIXED_NOW,
      fetchImpl,
    });
    assert.equal(error, null);
    assert.equal(calls.length, 2);
    assert.equal(statuses["a@x.com"].isPaidThisMonth, true);
    assert.equal(statuses["b@x.com"].thisMonthPaidValue, 15);
  });

  it("pára cedo (fail-fast) em erro de auth — não tenta os emails restantes", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
    }) as typeof fetch;

    const { statuses, error } = await fetchCurrentStatuses(["a@x.com", "b@x.com", "c@x.com"], {
      env: TEST_ENV,
      cacheDir: join(cacheDir, "auth-fail"),
      now: FIXED_NOW,
      fetchImpl,
    });
    assert.equal(calls, 1);
    assert.match(error ?? "", /401|unauthorized|não autorizado/i);
    assert.deepEqual(statuses, {});
  });

  it("erro pontual (não-auth) num email não impede os demais", async () => {
    const fetchImpl = (async (url: string | URL) => {
      if (String(url).includes("bad")) {
        return new Response("boom", { status: 500 });
      }
      return new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 });
    }) as typeof fetch;

    const { statuses, error } = await fetchCurrentStatuses(["bad@x.com", "ok@x.com"], {
      env: TEST_ENV,
      cacheDir: join(cacheDir, "partial"),
      now: FIXED_NOW,
      fetchImpl,
    });
    assert.equal(error, null);
    assert.equal("bad@x.com" in statuses, false);
    assert.equal(statuses["ok@x.com"].isPaidThisMonth, false);
  });
});

// ─── buildApoiosData (orquestração fail-soft) ───────────────────────────

describe("buildApoiosData (#3602)", () => {
  it("data/ ausente -> error preenchido, contacts vazio", async () => {
    const root = mkdtempSync(join(tmpdir(), "studio-apoios-nodatadir-"));
    try {
      const result = await buildApoiosData(root, { now: FIXED_NOW });
      assert.match(result.error ?? "", /junction do Google Drive/);
      assert.deepEqual(result.contacts, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("credenciais ausentes (env vars limpas) -> status sem_dados, error explica variável faltante", async () => {
    const saved = {
      key: process.env.APOIA_SE_API_KEY,
      secret: process.env.APOIA_SE_API_SECRET,
      campaign: process.env.APOIA_SE_CAMPAIGN,
    };
    delete process.env.APOIA_SE_API_KEY;
    delete process.env.APOIA_SE_API_SECRET;
    delete process.env.APOIA_SE_CAMPAIGN;
    try {
      const contacts = [makeContact()];
      const result = await buildApoiosData("irrelevant-root", { now: FIXED_NOW, contacts });
      assert.match(result.error ?? "", /APOIA_SE_API_KEY/);
      assert.equal(result.contacts[0].status.label, "sem_dados");
      assert.deepEqual(result.campaign.totalContacts, 1);
    } finally {
      if (saved.key !== undefined) process.env.APOIA_SE_API_KEY = saved.key;
      if (saved.secret !== undefined) process.env.APOIA_SE_API_SECRET = saved.secret;
      if (saved.campaign !== undefined) process.env.APOIA_SE_CAMPAIGN = saved.campaign;
    }
  });

  it("regressão (self-review #3608): falha de auth NO MEIO do loop marca contato não-checado como sem_dados, não nao_apoia", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-authfail-cache-"));
    try {
      const contacts = [
        makeContact({ id: "checked", name: "Checado", emails: ["a@x.com"] }),
        makeContact({ id: "unchecked", name: "Não checado", emails: ["b@x.com"] }),
      ];
      // "a@x.com" resolve com sucesso (não paga); "b@x.com" nunca chega a ser
      // tentado de verdade — a chamada pra ele estoura 401 (credencial
      // rotacionada no meio da sessão), o que aborta o loop antes de resolver
      // qualquer email subsequente.
      const fetchImpl = (async (url: string | URL) => {
        const u = String(url);
        if (u.includes("a%40x.com") || u.includes("a@x.com")) {
          return new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
      }) as typeof fetch;

      const result = await buildApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
      });

      const byId = Object.fromEntries(result.contacts.map((c) => [c.id, c.status]));
      // Resolvido com sucesso (checkBacker respondeu) -> "nao_apoia" de fato correto.
      assert.equal(byId.checked.label, "nao_apoia");
      // NUNCA resolvido (abortado por auth) -> "sem_dados", NÃO "nao_apoia".
      assert.equal(byId.unchecked.label, "sem_dados");
      assert.match(result.error ?? "", /401|unauthorized|não autorizado/i);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("caminho feliz: cruza status ao vivo (fetchImpl mockado) + histórico do cacheDir", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-happy-cache-"));
    try {
      writeFileSync(
        join(cacheDir, "2026-06.json"),
        JSON.stringify({ "parou@x.com": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 5 } }),
      );
      const contacts = [
        makeContact({ id: "c1", name: "Ativo", emails: ["ativo@x.com"] }),
        makeContact({ id: "c2", name: "Parou", emails: ["parou@x.com"] }),
        makeContact({ id: "c3", name: "Nunca", emails: ["nunca@x.com"] }),
      ];
      const fetchImpl = (async (url: string | URL) => {
        const u = String(url);
        if (u.includes("ativo")) {
          return new Response(JSON.stringify({ isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 20 }), { status: 200 });
        }
        return new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 });
      }) as typeof fetch;

      const result = await buildApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
      });

      assert.equal(result.error, null);
      const byId = Object.fromEntries(result.contacts.map((c) => [c.id, c.status]));
      assert.equal(byId.c1.label, "apoiando");
      assert.equal(byId.c1.monthlyValue, 20);
      assert.equal(byId.c2.label, "apoiou_e_parou");
      assert.equal(byId.c2.lastPaidMonth, "2026-06");
      // #4437: propagado do snapshot, sem chamada de rede nova.
      assert.equal(byId.c2.lastPaidValue, 5);
      assert.equal(byId.c2.lastPaidLevel, "amigo");
      assert.equal(byId.c3.label, "nao_apoia");
      assert.equal(result.campaign.totalContacts, 3);
      assert.equal(result.campaign.totalConverted, 1);
      assert.equal(result.campaign.monthlyValueSum, 20);
      // #3844 parte 2: rewardGroups reusa o MESMO ContactWithStatus[] já
      // montado acima — c1 (R$20, apoiando) cai em "apoiador".
      assert.deepEqual(result.rewardGroups.apoiador.map((c) => c.id), ["c1"]);
      assert.deepEqual(result.rewardGroups.amigo, []);
      assert.deepEqual(result.rewardGroups.mantenedor, []);
      assert.deepEqual(result.rewardGroups.patrono, []);
      // #4437 Entrega 1: FIXED_NOW é 2026-07-16 -> mês anterior é 2026-06 ->
      // c2 (último pagamento EXATAMENTE em 2026-06) entra em "ainda não pagou
      // esse mês" em vez de desaparecer (era o bug motivador da issue,
      // medido em produção no dia 1º: 0 apoiadores na visão).
      assert.deepEqual(result.rewardGroups.nao_pagou_ainda.map((c) => c.id), ["c2"]);
      // #4437 Entrega 2: rewardLevel por contato (badge do card) segue o
      // MESMO critério — c1 (apoiando, R$20) = apoiador; c2 (dentro da
      // carência, R$5) = amigo; c3 (nao_apoia) = null.
      const rewardLevelById = Object.fromEntries(result.contacts.map((c) => [c.id, c.rewardLevel]));
      assert.equal(rewardLevelById.c1, "apoiador");
      assert.equal(rewardLevelById.c2, "amigo");
      assert.equal(rewardLevelById.c3, null);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  // ── #3612: cache de taxa de abertura Beehiiv é ortogonal ao status de
  // apoio — cobre os 2 caminhos de retorno que constroem ContactWithStatus
  // (credenciais ausentes E caminho feliz), garantindo fail-soft total.

  it("cache de open-rate ausente/vazio -> TODOS os contatos com openRate: null (mesmo sem credenciais apoia.se)", async () => {
    const saved = {
      key: process.env.APOIA_SE_API_KEY,
      secret: process.env.APOIA_SE_API_SECRET,
      campaign: process.env.APOIA_SE_CAMPAIGN,
    };
    delete process.env.APOIA_SE_API_KEY;
    delete process.env.APOIA_SE_API_SECRET;
    delete process.env.APOIA_SE_CAMPAIGN;
    try {
      const contacts = [makeContact({ id: "c1", emails: ["fulano@x.com"] })];
      const result = await buildApoiosData("irrelevant-root", { now: FIXED_NOW, contacts, openRateCache: {} });
      assert.equal(result.contacts[0].status.label, "sem_dados"); // credenciais ausentes
      assert.equal(result.contacts[0].openRate, null); // cache vazio, sem lançar
    } finally {
      if (saved.key !== undefined) process.env.APOIA_SE_API_KEY = saved.key;
      if (saved.secret !== undefined) process.env.APOIA_SE_API_SECRET = saved.secret;
      if (saved.campaign !== undefined) process.env.APOIA_SE_CAMPAIGN = saved.campaign;
    }
  });

  it("caminho feliz: openRate populado via cache injetado, independente do status de apoio", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-openrate-happy-cache-"));
    try {
      const contacts = [
        makeContact({ id: "c1", name: "Ativo", emails: ["ativo@x.com"] }),
        makeContact({ id: "c2", name: "SemAbertura", emails: ["sem-abertura@x.com"] }),
      ];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 })) as typeof fetch;
      const openRateCache: OpenRateCache = {
        "ativo@x.com": makeOpenRateInfo({ subscriptionId: "sub-ativo", openRatePct: 77 }),
      };

      const result = await buildApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        openRateCache,
      });

      const byId = Object.fromEntries(result.contacts.map((c) => [c.id, c.openRate]));
      assert.equal(byId.c1?.openRatePct, 77);
      assert.equal(byId.c2, null);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  // ── #4273 parte 3: confirmação de vínculo Kit é ortogonal ao status de
  // apoio e à taxa de abertura — mesma disciplina de injeção via
  // `vinculoCache` + fail-soft, cobrindo os mesmos 2 caminhos de retorno.

  it("cache de vínculo ausente/vazio -> TODOS os contatos com vinculo: null (mesmo sem credenciais apoia.se)", async () => {
    const saved = {
      key: process.env.APOIA_SE_API_KEY,
      secret: process.env.APOIA_SE_API_SECRET,
      campaign: process.env.APOIA_SE_CAMPAIGN,
    };
    delete process.env.APOIA_SE_API_KEY;
    delete process.env.APOIA_SE_API_SECRET;
    delete process.env.APOIA_SE_CAMPAIGN;
    try {
      const contacts = [makeContact({ id: "c1", emails: ["fulano@x.com"] })];
      const result = await buildApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        openRateCache: {},
        vinculoCache: {},
      });
      assert.equal(result.contacts[0].status.label, "sem_dados"); // credenciais ausentes
      assert.equal(result.contacts[0].vinculo, null); // cache vazio, sem lançar
    } finally {
      if (saved.key !== undefined) process.env.APOIA_SE_API_KEY = saved.key;
      if (saved.secret !== undefined) process.env.APOIA_SE_API_SECRET = saved.secret;
      if (saved.campaign !== undefined) process.env.APOIA_SE_CAMPAIGN = saved.campaign;
    }
  });

  it("caminho feliz: vinculo populado via cache injetado, independente do status de apoio", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-vinculo-happy-cache-"));
    try {
      const contacts = [
        makeContact({ id: "c1", name: "Vinculado", emails: ["vinculado@x.com"] }),
        makeContact({ id: "c2", name: "SemVinculo", emails: ["sem-vinculo@x.com"] }),
        makeContact({ id: "c3", name: "NuncaConsultado", emails: ["nunca-consultado@x.com"] }),
      ];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 })) as typeof fetch;
      const vinculoCache: VinculoCache = {
        "vinculado@x.com": makeVinculoInfo({ subscriptionId: "sub-vinculado", hasVinculo: true }),
        "sem-vinculo@x.com": makeVinculoInfo({ hasVinculo: false, subscriptionId: null, status: null }),
      };

      const result = await buildApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        vinculoCache,
      });

      const byId = Object.fromEntries(result.contacts.map((c) => [c.id, c.vinculo]));
      assert.equal(byId.c1?.hasVinculo, true);
      assert.equal(byId.c1?.subscriptionId, "sub-vinculado");
      assert.equal(byId.c2?.hasVinculo, false); // consultado, sem vínculo — não é null
      assert.equal(byId.c3, null); // nunca consultado
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

// ─── refreshApoiosData — force-refresh seletivo (#3859 metade 2) ───────

describe("refreshApoiosData (#3859)", () => {
  it("cenário exato da issue: apoiador paga dia 15, cache tinha false do dia 1º — force-refresh corrige e mostra 'apoiando'", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-day15-"));
    try {
      // Simula o que o cache já tinha gravado no dia 1º (checkBacker normal,
      // sem force): apoiador registrado, mas ainda não tinha pago.
      writeFileSync(
        join(cacheDir, "2026-07.json"),
        JSON.stringify({ "late@x.com": { isBacker: true, isPaidThisMonth: false } }),
      );
      const contacts = [makeContact({ id: "c1", name: "Pagou dia 15", emails: ["late@x.com"] })];
      let calls = 0;
      const fetchImpl = (async () => {
        calls++;
        return new Response(
          JSON.stringify({ isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 30 }),
          { status: 200 },
        );
      }) as typeof fetch;

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain: NOOP_GMAIL_DRAIN,
      });

      assert.equal(result.error, null);
      assert.equal(calls, 1, "1 request pro único email não-confirmado");
      assert.equal(result.contacts[0].status.label, "apoiando");
      assert.equal(result.contacts[0].status.monthlyValue, 30);
      assert.equal(result.campaign.totalConverted, 1);

      // O cache em disco reflete o valor fresco (persistido por checkBacker).
      const onDisk = JSON.parse(readFileSync(join(cacheDir, "2026-07.json"), "utf-8"));
      assert.equal(onDisk["late@x.com"].isPaidThisMonth, true);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("teto de 5.000 req/mês: NUNCA re-checa contato já confirmado 'apoiando' — zero requests pros já pagantes", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-cap-"));
    try {
      writeFileSync(
        join(cacheDir, "2026-07.json"),
        JSON.stringify({
          "pagante1@x.com": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 10 },
          "pagante2@x.com": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 20 },
        }),
      );
      const contacts = [
        makeContact({ id: "confirmado1", name: "Confirmado 1", emails: ["pagante1@x.com"] }),
        makeContact({ id: "confirmado2", name: "Confirmado 2", emails: ["pagante2@x.com"] }),
        makeContact({ id: "novo", name: "Não confirmado", emails: ["novo@x.com"] }),
      ];
      const calledUrls: string[] = [];
      const fetchImpl = (async (url: string | URL) => {
        calledUrls.push(String(url));
        return new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 });
      }) as typeof fetch;

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain: NOOP_GMAIL_DRAIN,
      });

      assert.equal(result.error, null);
      // Só o contato não-confirmado gera request — os 2 já pagantes nunca
      // são tocados (nem no path da fetch, nem no resultado final).
      assert.equal(calledUrls.length, 1);
      assert.ok(calledUrls[0].includes("novo") || calledUrls[0].toLowerCase().includes("novo%40x.com"));
      const byId = Object.fromEntries(result.contacts.map((c) => [c.id, c.status]));
      assert.equal(byId.confirmado1.label, "apoiando");
      assert.equal(byId.confirmado1.monthlyValue, 10);
      assert.equal(byId.confirmado2.label, "apoiando");
      assert.equal(byId.confirmado2.monthlyValue, 20);
      assert.equal(byId.novo.label, "nao_apoia");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("contato com múltiplos emails já confirmado por UM email pula TODOS os emails do contato (mesmo os nunca vistos no cache)", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-multiemail-"));
    try {
      writeFileSync(
        join(cacheDir, "2026-07.json"),
        JSON.stringify({ "principal@x.com": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 15 } }),
      );
      const contacts = [
        makeContact({ id: "c1", name: "Multi-email", emails: ["principal@x.com", "secundario@x.com"] }),
      ];
      let calls = 0;
      const fetchImpl = (async () => {
        calls++;
        return new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 });
      }) as typeof fetch;

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain: NOOP_GMAIL_DRAIN,
      });

      assert.equal(calls, 0, "contato já confirmado (por qualquer email) não gera NENHUMA request nova");
      assert.equal(result.contacts[0].status.label, "apoiando");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("contato nunca visto (cache vazio) é tratado como não-confirmado e resolvido normalmente", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-brandnew-"));
    try {
      const contacts = [makeContact({ id: "c1", name: "Novato", emails: ["brand-new@x.com"] })];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 5 }), { status: 200 })) as typeof fetch;

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain: NOOP_GMAIL_DRAIN,
      });

      assert.equal(result.contacts[0].status.label, "apoiando");
      assert.equal(result.contacts[0].status.monthlyValue, 5);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("falha de auth NO MEIO do force-refresh marca contato não-checado como sem_dados (mesmo guard de buildApoiosData)", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-authfail-"));
    try {
      const contacts = [
        makeContact({ id: "resolvido", name: "Resolvido", emails: ["a@x.com"] }),
        makeContact({ id: "nao-resolvido", name: "Não resolvido", emails: ["b@x.com"] }),
      ];
      const fetchImpl = (async (url: string | URL) => {
        const u = String(url);
        if (u.includes("a%40x.com") || u.includes("a@x.com")) {
          return new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
      }) as typeof fetch;

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain: NOOP_GMAIL_DRAIN,
      });

      const byId = Object.fromEntries(result.contacts.map((c) => [c.id, c.status]));
      assert.match(result.error ?? "", /401|unauthorized|não autorizado/i);
      // "a" foi de fato resolvido (respondeu, ainda que negativo) -> nao_apoia.
      assert.equal(byId.resolvido.label, "nao_apoia");
      // "b" nunca foi resolvido (abortado por auth) -> sem_dados, nunca nao_apoia.
      assert.equal(byId["nao-resolvido"].label, "sem_dados");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("data/ ausente -> error preenchido, contacts vazio (mesmo fail-soft de buildApoiosData)", async () => {
    const root = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-nodatadir-"));
    try {
      const result = await refreshApoiosData(root, { now: FIXED_NOW });
      assert.match(result.error ?? "", /junction do Google Drive/);
      assert.deepEqual(result.contacts, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("credenciais ausentes -> status sem_dados pra todos, sem nenhuma tentativa de rede", async () => {
    const saved = {
      key: process.env.APOIA_SE_API_KEY,
      secret: process.env.APOIA_SE_API_SECRET,
      campaign: process.env.APOIA_SE_CAMPAIGN,
    };
    delete process.env.APOIA_SE_API_KEY;
    delete process.env.APOIA_SE_API_SECRET;
    delete process.env.APOIA_SE_CAMPAIGN;
    try {
      const contacts = [makeContact()];
      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        gmailDrain: NOOP_GMAIL_DRAIN,
      });
      assert.match(result.error ?? "", /APOIA_SE_API_KEY/);
      assert.equal(result.contacts[0].status.label, "sem_dados");
    } finally {
      if (saved.key !== undefined) process.env.APOIA_SE_API_KEY = saved.key;
      if (saved.secret !== undefined) process.env.APOIA_SE_API_SECRET = saved.secret;
      if (saved.campaign !== undefined) process.env.APOIA_SE_CAMPAIGN = saved.campaign;
    }
  });

  // ── #4273 parte 3: vinculo populado via cache injetado, sem I/O real ──

  it("vinculo populado corretamente no ContactWithStatus, cache injetável via vinculoCache não bate em I/O real", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-vinculo-"));
    try {
      const contacts = [makeContact({ id: "c1", name: "Vinculado", emails: ["vinculado@x.com"] })];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 })) as typeof fetch;
      const vinculoCache: VinculoCache = {
        "vinculado@x.com": makeVinculoInfo({ subscriptionId: "sub-refresh", hasVinculo: true }),
      };

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain: NOOP_GMAIL_DRAIN,
        vinculoCache,
      });

      assert.equal(result.contacts[0].vinculo?.hasVinculo, true);
      assert.equal(result.contacts[0].vinculo?.subscriptionId, "sub-refresh");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  // ── #3859 metade 1: import automático via e-mail apoia.se ─────────────

  it("import via e-mail: notificação de apoiador NOVO cria contato automaticamente antes do force-refresh", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-gmailimport-new-"));
    const root = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-gmailimport-new-root-"));
    try {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 25 }), { status: 200 })) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => ({
        notifications: [{ name: "ALMIR", email: "ninoteste@example.com", value: 25 }],
        most_recent_iso: "2026-07-16T10:00:00Z",
        skipped: false,
      });

      const result = await refreshApoiosData(root, {
        now: FIXED_NOW,
        contacts: [],
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      assert.equal(result.error, null);
      assert.equal(result.contacts.length, 1);
      assert.equal(result.contacts[0].name, "ALMIR");
      assert.deepEqual(result.contacts[0].emails, ["ninoteste@example.com"]);
      assert.equal(result.contacts[0].notes, "importado automaticamente via e-mail apoia.se");
      assert.equal(result.contacts[0].status.label, "apoiando");

      // Persistido em contacts.jsonl (rootDir real, não injetado) — não só em memória.
      const persisted = JSON.parse(
        readFileSync(join(root, "data", "apoia-se", "contacts.jsonl"), "utf-8").trim(),
      );
      assert.equal(persisted.emails[0], "ninoteste@example.com");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("import via e-mail: notificação de apoiador JÁ EXISTENTE não duplica contato", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-gmailimport-dup-"));
    try {
      const existing = makeContact({ id: "c1", name: "Almir Original", emails: ["ninoteste@example.com"] });
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 25 }), { status: 200 })) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => ({
        notifications: [{ name: "ALMIR", email: "ninoteste@example.com", value: 25 }],
        most_recent_iso: "2026-07-16T10:00:00Z",
        skipped: false,
      });

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts: [existing],
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      // Continua com 1 único contato — o existente, com o nome ORIGINAL
      // preservado (import automático nunca sobrescreve um contato já
      // cadastrado, só cria quando o email é genuinamente novo).
      assert.equal(result.contacts.length, 1);
      assert.equal(result.contacts[0].id, "c1");
      assert.equal(result.contacts[0].name, "Almir Original");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  // ── #3912: promessa vira contato pendente e o MESMO refresh já tenta confirmar ──

  it("caso exato da issue (Beltrano, #3912): promessa importada como pendente E confirmada 'apoiando' no MESMO refresh", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-promessa-beltrano-"));
    const root = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-promessa-beltrano-root-"));
    try {
      // checkBacker(forceRefresh) confirma que a promessa converteu em pagamento.
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 15 }), { status: 200 })) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => ({
        notifications: [],
        promessas: [
          { name: "Beltrano", email: "beltrano.teste81@example.com", value: 15, receivedAtIso: "2026-07-05T14:00:00.000Z" },
        ],
        most_recent_iso: "2026-07-05T14:00:00Z",
        skipped: false,
      });

      const result = await refreshApoiosData(root, {
        now: FIXED_NOW,
        contacts: [],
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      assert.equal(result.error, null);
      assert.equal(result.contacts.length, 1);
      assert.equal(result.contacts[0].name, "Beltrano");
      assert.deepEqual(result.contacts[0].emails, ["beltrano.teste81@example.com"]);
      // O contato foi importado como PENDENTE (nota de promessa)...
      assert.match(result.contacts[0].notes, /promessa/i);
      // ...mas o refresh no MESMO ciclo já resolveu via checkBacker: "apoiando".
      assert.equal(result.contacts[0].status.label, "apoiando");
      assert.equal(result.contacts[0].status.monthlyValue, 15);
      assert.equal(result.campaign.totalConverted, 1);

      // Persistido de verdade (rootDir real) — não só em memória.
      const persisted = JSON.parse(
        readFileSync(join(root, "data", "apoia-se", "contacts.jsonl"), "utf-8").trim(),
      );
      assert.equal(persisted.emails[0], "beltrano.teste81@example.com");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("promessa cujo e-mail JÁ é apoiador confirmado (Beltrana — curadoria manual #3602) não duplica e mantém o status confirmado", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-promessa-beltrana-"));
    try {
      writeFileSync(
        join(cacheDir, "2026-07.json"),
        JSON.stringify({ "beltrana@example.com": { isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 25 } }),
      );
      const existing = makeContact({ id: "c1", name: "Beltrana", emails: ["beltrana@example.com"] });
      let calls = 0;
      const fetchImpl = (async () => {
        calls++;
        return new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 });
      }) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => ({
        notifications: [],
        promessas: [
          { name: "Beltrana", email: "BELTRANA@EXAMPLE.COM", value: 25, receivedAtIso: "2026-07-10T00:00:00.000Z" },
        ],
        most_recent_iso: "2026-07-10T00:00:00Z",
        skipped: false,
      });

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts: [existing],
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      assert.equal(result.error, null);
      // Já confirmado (por cache, sem rede nova) -> nenhuma request de força.
      assert.equal(calls, 0);
      assert.equal(result.contacts.length, 1);
      assert.equal(result.contacts[0].id, "c1");
      assert.equal(result.contacts[0].name, "Beltrana"); // nome original, não sobrescrito
      assert.equal(result.contacts[0].status.label, "apoiando");
      assert.equal(result.contacts[0].status.monthlyValue, 25);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("promessa que NÃO converteu fica visível como pendente com status 'nao_apoia' (não desaparece)", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-promessa-naoconverteu-"));
    const root = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-promessa-naoconverteu-root-"));
    try {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 })) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => ({
        notifications: [],
        promessas: [
          { name: "Nunca Pagou", email: "nunca-pagou@x.com", value: 5, receivedAtIso: "2026-07-05T00:00:00.000Z" },
        ],
        most_recent_iso: "2026-07-05T00:00:00Z",
        skipped: false,
      });

      const result = await refreshApoiosData(root, {
        now: FIXED_NOW,
        contacts: [],
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      assert.equal(result.contacts.length, 1);
      assert.equal(result.contacts[0].status.label, "nao_apoia");
      assert.match(result.contacts[0].notes, /promessa/i);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("import via e-mail: falha do drain (fail-soft) NÃO trava o force-refresh de pagamento", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-gmailimport-failsoft-"));
    try {
      const contacts = [makeContact({ id: "c1", name: "Fulano", emails: ["fulano@x.com"] })];
      let calls = 0;
      const fetchImpl = (async () => {
        calls++;
        return new Response(JSON.stringify({ isBacker: true, isPaidThisMonth: true, thisMonthPaidValue: 40 }), { status: 200 });
      }) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => {
        throw new Error("token expirado (invalid_grant)");
      };

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      // Force-refresh de pagamento roda normalmente mesmo com o drain falhando.
      assert.equal(calls, 1);
      assert.equal(result.contacts[0].status.label, "apoiando");
      assert.equal(result.contacts[0].status.monthlyValue, 40);
      // Falha do drain é reportada (fail-soft), não engolida silenciosamente.
      assert.match(result.error ?? "", /import automático via e-mail apoia\.se falhou/);
      assert.match(result.error ?? "", /invalid_grant/);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("import via e-mail: drain 'skipped' (ex: auth expirado) também NÃO trava o force-refresh, error documenta o motivo", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-gmailimport-skipped-"));
    try {
      const contacts = [makeContact({ id: "c1", name: "Fulano", emails: ["fulano@x.com"] })];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 })) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => ({
        notifications: [],
        most_recent_iso: null,
        skipped: true,
        reason: "auth_expired",
        auth_expired: true,
      });

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      assert.equal(result.contacts[0].status.label, "nao_apoia");
      assert.match(result.error ?? "", /import automático via e-mail apoia\.se pulado/);
      assert.match(result.error ?? "", /auth_expired/);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("import via e-mail: erro do force-refresh de pagamento (mais crítico) NUNCA é sobrescrito pelo erro do drain", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-gmailimport-priority-"));
    try {
      const contacts = [makeContact({ id: "c1", name: "Fulano", emails: ["fulano@x.com"] })];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 })) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => {
        throw new Error("gmail indisponível");
      };

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      // O erro de auth da apoia.se (força-refresh) é mais crítico e prevalece
      // sobre o erro (fail-soft) do drain de e-mail.
      assert.match(result.error ?? "", /401|unauthorized|não autorizado/i);
      assert.doesNotMatch(result.error ?? "", /gmail indisponível/);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  // ── #4171: mensagens não-parseadas nunca somem caladas ─────────────────

  it("#4171 — drain com 'unparsed' > 0 (mensagem que casou a query mas não bateu template): editor vê o contador no 'error' do refresh", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-unparsed-"));
    try {
      const contacts = [makeContact({ id: "c1", name: "Fulano", emails: ["fulano@x.com"] })];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 })) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => ({
        notifications: [],
        most_recent_iso: "2026-07-27T15:15:02Z",
        skipped: false,
        unparsed: 2,
      });

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      // Não é um erro que trava nada — o force-refresh de pagamento roda normal.
      assert.equal(result.contacts[0].status.label, "nao_apoia");
      assert.match(result.error ?? "", /2 mensagem\(ns\) da apoia\.se não reconhecida/);
      assert.match(result.error ?? "", /unparsed-quarantine\.jsonl/);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("#4171 — drain com 'errors' > 0 (thread do Gmail que falhou ao carregar): antes deste fix esse contador nunca chegava ao editor; agora aparece no 'error' do refresh", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-thread-errors-"));
    try {
      const contacts = [makeContact({ id: "c1", name: "Fulano", emails: ["fulano@x.com"] })];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 })) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => ({
        notifications: [],
        most_recent_iso: "2026-07-27T15:15:02Z",
        skipped: false,
        errors: 1,
      });

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      assert.match(result.error ?? "", /1 thread\(s\) do Gmail falharam ao carregar/);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("#4171 — drain sem 'unparsed' nem 'errors' (nenhum dos dois presente): 'error' continua null (caminho feliz não regride)", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-apoios-refresh-no-unparsed-no-errors-"));
    try {
      const contacts = [makeContact({ id: "c1", name: "Fulano", emails: ["fulano@x.com"] })];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ isBacker: false, isPaidThisMonth: false }), { status: 200 })) as typeof fetch;
      const gmailDrain = async (): Promise<DrainApoiaSeResult> => ({
        notifications: [],
        most_recent_iso: "2026-07-27T15:15:02Z",
        skipped: false,
      });

      const result = await refreshApoiosData("irrelevant-root", {
        now: FIXED_NOW,
        contacts,
        env: TEST_ENV,
        cacheDir,
        fetchImpl,
        gmailDrain,
      });

      assert.equal(result.error, null);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

// ─── importNewApoiadoresFromGmail — aplicação pura das notificações ────

describe("importNewApoiadoresFromGmail (#3859 metade 1)", () => {
  it("email novo (nenhum contato existente tem ele) cria 1 contato com a nota padrão", () => {
    const { contacts, mutated, imported } = importNewApoiadoresFromGmail(
      [],
      [{ name: "Fulana", email: "fulana@example.com", value: 5 }],
    );
    assert.equal(mutated, true);
    assert.equal(imported, 1);
    assert.equal(contacts.length, 1);
    assert.equal(contacts[0].name, "Fulana");
    assert.deepEqual(contacts[0].emails, ["fulana@example.com"]);
    assert.equal(contacts[0].notes, "importado automaticamente via e-mail apoia.se");
  });

  it("email já cadastrado em QUALQUER contato não gera duplicata", () => {
    const existing = makeContact({ id: "c1", name: "Já Existe", emails: ["ja@x.com", "outro@x.com"] });
    const { contacts, mutated, imported } = importNewApoiadoresFromGmail(
      [existing],
      [{ name: "Nome Diferente", email: "OUTRO@X.COM", value: 10 }],
    );
    assert.equal(mutated, false);
    assert.equal(imported, 0);
    assert.equal(contacts.length, 1);
    assert.equal(contacts[0].name, "Já Existe");
  });

  it("2 notificações pra MESMO email novo dentro do mesmo lote não duplicam entre si", () => {
    const { contacts, imported } = importNewApoiadoresFromGmail(
      [],
      [
        { name: "Luis", email: "ltestador@universidade.example", value: 5 },
        { name: "Luis", email: "ltestador@universidade.example", value: 5 },
      ],
    );
    assert.equal(imported, 1);
    assert.equal(contacts.length, 1);
  });

  it("lista vazia de notificações -> mutated false, contatos inalterados", () => {
    const existing = [makeContact()];
    const { contacts, mutated, imported } = importNewApoiadoresFromGmail(existing, []);
    assert.equal(mutated, false);
    assert.equal(imported, 0);
    assert.deepEqual(contacts, existing);
  });
});

// ─── importPendingApoiadoresFromGmail — promessas viram contato PENDENTE (#3912) ─

function makePromessa(overrides: Partial<DrainedPromessa> = {}): DrainedPromessa {
  return {
    name: "Beltrano",
    email: "beltrano.teste81@example.com",
    value: 15,
    receivedAtIso: "2026-07-05T14:00:00.000Z",
    ...overrides,
  };
}

describe("importPendingApoiadoresFromGmail (#3912)", () => {
  it("promessa de e-mail novo (Beltrano) cria contato pendente com nota de promessa (nunca 'apoiando')", () => {
    const { contacts, mutated, imported } = importPendingApoiadoresFromGmail([], [makePromessa()]);
    assert.equal(mutated, true);
    assert.equal(imported, 1);
    assert.equal(contacts.length, 1);
    assert.equal(contacts[0].name, "Beltrano");
    assert.deepEqual(contacts[0].emails, ["beltrano.teste81@example.com"]);
    assert.match(contacts[0].notes, /promessa/i);
    assert.match(contacts[0].notes, /R\$15/);
    assert.match(contacts[0].notes, /05\/07/);
  });

  it("promessa de e-mail JÁ cadastrado (Beltrana — curadoria manual #3602) NÃO duplica", () => {
    const existing = makeContact({ id: "c1", name: "Beltrana", emails: ["beltrana@example.com"] });
    const promessa = makePromessa({ name: "Beltrana (nome no e-mail)", email: "BELTRANA@EXAMPLE.COM", value: 25 });
    const { contacts, mutated, imported } = importPendingApoiadoresFromGmail([existing], [promessa]);
    assert.equal(mutated, false);
    assert.equal(imported, 0);
    assert.equal(contacts.length, 1);
    assert.equal(contacts[0].name, "Beltrana");
    assert.equal(contacts[0].notes, ""); // nota original preservada, não sobrescrita
  });

  it("email já importado como CONFIRMADO (mesma leva, ordem: confirmado antes de promessa) não duplica", () => {
    // Reproduz a ordem real de refreshApoiosData: importNewApoiadoresFromGmail
    // roda primeiro; se o mesmo email também vier como promessa na mesma
    // leva, importPendingApoiadoresFromGmail (rodando sobre os contatos JÁ
    // atualizados) precisa pular, não duplicar.
    const afterConfirmedImport = [
      makeContact({ id: "c1", name: "ALMIR", emails: ["ninoteste@example.com"], notes: "importado automaticamente via e-mail apoia.se" }),
    ];
    const promessa = makePromessa({ name: "Almir", email: "ninoteste@example.com", value: 25 });
    const { contacts, mutated, imported } = importPendingApoiadoresFromGmail(afterConfirmedImport, [promessa]);
    assert.equal(mutated, false);
    assert.equal(imported, 0);
    assert.equal(contacts.length, 1);
    assert.equal(contacts[0].notes, "importado automaticamente via e-mail apoia.se");
  });

  it("2 promessas pro MESMO email novo dentro da mesma leva não duplicam entre si", () => {
    const { contacts, imported } = importPendingApoiadoresFromGmail(
      [],
      [makePromessa(), makePromessa({ value: 10 })],
    );
    assert.equal(imported, 1);
    assert.equal(contacts.length, 1);
  });

  it("lista vazia de promessas -> mutated false, contatos inalterados", () => {
    const existing = [makeContact()];
    const { contacts, mutated, imported } = importPendingApoiadoresFromGmail(existing, []);
    assert.equal(mutated, false);
    assert.equal(imported, 0);
    assert.deepEqual(contacts, existing);
  });

  it("ISO de recebimento em formato inesperado não lança — nota cai pro fallback (ISO cru)", () => {
    const promessa = makePromessa({ receivedAtIso: "not-an-iso-date" });
    const { contacts } = importPendingApoiadoresFromGmail([], [promessa]);
    assert.match(contacts[0].notes, /not-an-iso-date/);
  });
});

// ─── mutações de I/O (read-modify-write do jsonl) ───────────────────────

// #3862: `addContact` (o I/O wrapper de POST /api/apoios/contacts) foi
// removido junto com a rota — a criação de contato agora só acontece via
// `createContact` (puro) + `saveContacts` chamados direto pelo drain de
// e-mail (#3859), cobertos no describe de `importNewApoiadoresFromGmail`
// acima. `updateContactById` segue como a única mutação de I/O com HTTP.
describe("updateContactById (#3602)", () => {
  let root: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "studio-apoios-mutations-"));
    mkdirSync(join(root, "data"), { recursive: true });
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("updateContactById atualiza contato existente", () => {
    const created = createContact({ name: "Beltrana", emails: ["b@x.com"] });
    saveContacts(root, [created]);
    const updated = updateContactById(root, created.id, { notes: "nota nova" });
    assert.equal(updated.ok, true);
    if (updated.ok) assert.equal(updated.contact.notes, "nota nova");
  });

  it("updateContactById em id inexistente retorna erro 'não encontrado'", () => {
    const result = updateContactById(root, "does-not-exist", { notes: "x" });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /não encontrado/);
  });

});

// ─── parsing de corpo de request (puro) ─────────────────────────────────

// #3862: `parseCreateContactBody` saiu junto com a rota que o chamava
// (POST /api/apoios/contacts, cadastro manual) — só o parse do PATCH de
// edição segue em uso.
describe("parseUpdateContactBody (#3602)", () => {
  it("parseUpdateContactBody aceita patch parcial", () => {
    const result = parseUpdateContactBody(JSON.stringify({ notes: "x" }));
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.value, { notes: "x" });
  });
  it("parseUpdateContactBody rejeita tipo errado", () => {
    const result = parseUpdateContactBody(JSON.stringify({ name: 123 }));
    assert.equal(result.ok, false);
  });
  it("regressão (#3611): 'circle' no patch é ignorado, nunca aparece no value parseado", () => {
    const result = parseUpdateContactBody(JSON.stringify({ notes: "x", circle: "lista VJs" }));
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal("circle" in result.value, false);
      assert.deepEqual(result.value, { notes: "x" });
    }
  });
});
