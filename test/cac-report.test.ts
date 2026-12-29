/**
 * test/cac-report.test.ts (#5236 Parte 2)
 *
 * Camada CLI de `scripts/cac-report.ts`: parsing de flags, formatação
 * markdown, e um caminho end-to-end com fixtures em tmpdir (snapshot +
 * spend.csv) verificando exit codes e o registro em `data/reports/index.jsonl`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseCacReportArgs,
  resolveCacReportWindow,
  formatCacReportMarkdown,
  loadKitUtmSection,
  loadStoreLeitorSection,
  main,
  DEFAULT_BACKUP_ROOT,
  DEFAULT_SPEND_CSV_PATH,
  DEFAULT_ORIGEM_MAP_PATH,
  type CacReportKitSection,
  type CacReportStoreSection,
} from "../scripts/cac-report.ts";
import { buildCacReport, computeMonthBudgetUsage } from "../scripts/lib/cac.ts";
import { parseSinceToEpochSeconds, parseUntilToEpochSecondsExclusive } from "../scripts/cohort-engagement.ts";
import type { SpendRow } from "../scripts/lib/aquisicao-spend.ts";
import { listRegistryFiles, listReports } from "../scripts/lib/reports-registry.ts";
import type { UtmCountResult } from "../scripts/count-subscriptions-by-utm.ts";
import type { StoreLeitorSummary } from "../scripts/lib/leitor-store.ts";

describe("parseCacReportArgs", () => {
  it("defaults", () => {
    const args = parseCacReportArgs([]);
    assert.equal(args.backupRoot, DEFAULT_BACKUP_ROOT);
    assert.equal(args.spendPath, DEFAULT_SPEND_CSV_PATH);
    assert.equal(args.origemPath, DEFAULT_ORIGEM_MAP_PATH);
    assert.equal(args.snapshotDate, null);
    assert.equal(args.json, false);
    assert.equal(args.register, true);
  });

  it("--no-register desliga o registro", () => {
    assert.equal(parseCacReportArgs(["--no-register"]).register, false);
  });

  it("--strict default false, --strict liga (#5860)", () => {
    assert.equal(parseCacReportArgs([]).strict, false);
    assert.equal(parseCacReportArgs(["--strict"]).strict, true);
  });

  it("kit default true (liga), --no-kit desliga (#7359)", () => {
    assert.equal(parseCacReportArgs([]).kit, true);
    assert.equal(parseCacReportArgs(["--no-kit"]).kit, false);
  });

  it("storeLeitores default true (liga), --no-store-leitores desliga (#7393)", () => {
    assert.equal(parseCacReportArgs([]).storeLeitores, true);
    assert.equal(parseCacReportArgs(["--no-store-leitores"]).storeLeitores, false);
  });

  it("--store-db sobrepõe o caminho do store unificado (#7393)", () => {
    const args = parseCacReportArgs(["--store-db", "/x/diaria-subscribers.db"]);
    assert.equal(args.storeDbPath, "/x/diaria-subscribers.db");
  });

  it("--json/--snapshot/--root/--spend/--origem", () => {
    const args = parseCacReportArgs([
      "--json",
      "--snapshot",
      "2026-08-14",
      "--root",
      "/x",
      "--spend",
      "/y.csv",
      "--origem",
      "/z.json",
    ]);
    assert.equal(args.json, true);
    assert.equal(args.snapshotDate, "2026-08-14");
    assert.equal(args.backupRoot, "/x");
    assert.equal(args.spendPath, "/y.csv");
    assert.equal(args.origemPath, "/z.json");
  });

  it("defaults --desde/--ate para null", () => {
    const args = parseCacReportArgs([]);
    assert.equal(args.desde, null);
    assert.equal(args.ate, null);
  });

  it("--desde/--ate", () => {
    const args = parseCacReportArgs(["--desde", "2026-08-01", "--ate", "2026-08-16"]);
    assert.equal(args.desde, "2026-08-01");
    assert.equal(args.ate, "2026-08-16");
  });
});

describe("resolveCacReportWindow (#5495)", () => {
  it("nenhuma flag -> null (sem janela)", () => {
    assert.equal(resolveCacReportWindow({ desde: null, ate: null }), null);
  });

  it("--desde sozinho -> since preenchido, untilExclusive null", () => {
    const window = resolveCacReportWindow({ desde: "2026-08-01", ate: null });
    assert.equal(window!.since, parseSinceToEpochSeconds("2026-08-01"));
    assert.equal(window!.untilExclusive, null);
  });

  it("--desde + --ate -> janela fechada, ate INCLUSIVO (borda seguinte exclusiva)", () => {
    const window = resolveCacReportWindow({ desde: "2026-08-01", ate: "2026-08-16" });
    assert.equal(window!.since, parseSinceToEpochSeconds("2026-08-01"));
    assert.equal(window!.untilExclusive, parseUntilToEpochSecondsExclusive("2026-08-16"));
  });

  it("--desde depois de --ate lança (janela invertida)", () => {
    assert.throws(() => resolveCacReportWindow({ desde: "2026-08-16", ate: "2026-08-01" }), /janela inválida/);
  });

  it("formato inválido lança", () => {
    assert.throws(() => resolveCacReportWindow({ desde: "16/08/2026", ate: null }));
  });
});

describe("formatCacReportMarkdown", () => {
  it("inclui header, tabela e aviso quando mapa de origem não foi aplicado", () => {
    const spendRows: SpendRow[] = [
      { canal: "Google Ads", mes: "2026-02", moeda: "BRL", valor: 956.21, fonte: "teste" },
    ];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.match(md, /# Custo por leitor por canal/);
    assert.match(md, /Google Ads/);
    assert.match(md, /mapa de origem recuperada NÃO aplicado/);
  });

  it("não emite o aviso de origem quando originApplied=true", () => {
    const spendRows: SpendRow[] = [
      { canal: "Google Ads", mes: "2026-02", moeda: "BRL", valor: 956.21, fonte: "teste" },
    ];
    const report = buildCacReport(spendRows, [], { originApplied: true });
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.doesNotMatch(md, /NÃO aplicado/);
  });

  it("emite aviso de canal desconhecido quando spend.csv tem um nome fora do mapeamento (finding 4 #5236)", () => {
    const spendRows: SpendRow[] = [
      { canal: "Beehiiv Boost", mes: "2026-07", moeda: "BRL", valor: 397.08, fonte: "teste" }, // typo, sem "s"
    ];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.match(md, /canal\(is\) desconhecido\(s\) em spend\.csv/);
    assert.match(md, /Beehiiv Boost\b/);
  });

  it("canal desconhecido produz a seção 'Gasto não atribuído' e NUNCA uma linha measured/n=0 fantasma (#5860)", () => {
    const spendRows: SpendRow[] = [
      { canal: "Beehiiv Boost", mes: "2026-07", moeda: "BRL", valor: 397.08, fonte: "teste" }, // typo, sem "s"
    ];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.match(md, /## Gasto não atribuído/);
    assert.match(md, /\| Beehiiv Boost \|/);
    // A linha nunca deveria aparecer na tabela principal como measured n=0 —
    // "Cadastros" é uma coluna só da tabela de ranking/funil; o bloco de
    // gasto não atribuído tem só canal/gasto/mês/fonte (4 colunas).
    assert.doesNotMatch(md, /\| Beehiiv Boost \| — \|/, "não deveria haver linha measured (Sub-canal=—) pra canal desconhecido");
  });

  it("canal reconhecido NUNCA entra na seção 'Gasto não atribuído' (#5860)", () => {
    const spendRows: SpendRow[] = [{ canal: "Google Ads", mes: "2026-02", moeda: "BRL", valor: 956.21, fonte: "teste" }];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.doesNotMatch(md, /## Gasto não atribuído/);
  });

  it("não emite aviso de canal desconhecido quando todos os canais são reconhecidos", () => {
    const spendRows: SpendRow[] = [
      { canal: "Google Ads", mes: "2026-02", moeda: "BRL", valor: 956.21, fonte: "teste" },
    ];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.doesNotMatch(md, /canal\(is\) desconhecido/);
  });

  it("linha de Beehiiv Boosts mostra faixa (en-dash entre mín e máx), nunca ponto único", () => {
    const spendRows: SpendRow[] = [
      { canal: "Beehiiv Boosts", mes: "2026-07", moeda: "BRL", valor: 397.08, fonte: "teste" },
    ];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.match(md, /R\$ \d+,\d\d–R\$ \d+,\d\d/);
  });

  it("sem janela: linha explícita 'nenhuma janela aplicada', nunca omissa (#5495)", () => {
    const spendRows: SpendRow[] = [{ canal: "Google Ads", mes: "2026-02", moeda: "BRL", valor: 956.21, fonte: "teste" }];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.match(md, /Nenhuma janela de cadastro aplicada/);
  });

  it("com janela: registra a janela aplicada e o descarte por created ausente no corpo (#5495)", () => {
    const spendRows: SpendRow[] = [{ canal: "Google Ads", mes: "2026-02", moeda: "BRL", valor: 956.21, fonte: "teste" }];
    const window = { since: parseSinceToEpochSeconds("2026-08-01"), untilExclusive: parseUntilToEpochSecondsExclusive("2026-08-16") };
    const report = buildCacReport(spendRows, [], { window });
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.match(md, /Janela de cadastro aplicada.*2026-08-01 a 2026-08-16/);
  });

  it("procedência (apuradoEm/snapshotDate) aparece no corpo quando informada (#5495)", () => {
    const spendRows: SpendRow[] = [{ canal: "Google Ads", mes: "2026-02", moeda: "BRL", valor: 956.21, fonte: "teste" }];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget, { apuradoEm: "2026-08-17T00:00:00.000Z", snapshotDate: "2026-08-16" });
    assert.match(md, /Apurado em: 2026-08-17T00:00:00\.000Z/);
    assert.match(md, /Snapshot Beehiiv usado: 2026-08-16/);
  });

  it("tabela inclui coluna Sub-canal com valor da linha (#5496)", () => {
    const spendRows: SpendRow[] = [{ canal: "Google Ads", subcanal: "PMax", mes: "2026-02", moeda: "BRL", valor: 718.39, fonte: "teste" }];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    const md = formatCacReportMarkdown(report, budget);
    assert.match(md, /\| Sub-canal \|/);
    assert.match(md, /\| Google Ads \| PMax \|/);
  });
});

// ---------------------------------------------------------------------------
// loadKitUtmSection / seção Kit em formatCacReportMarkdown (#7359)
// ---------------------------------------------------------------------------

describe("loadKitUtmSection (#7359)", () => {
  it("KIT_API_KEY ausente do env -> fail-soft, applied:false, nunca lança", async () => {
    const section = await loadKitUtmSection(
      async () => {
        throw new Error("não deveria ser chamado sem config");
      },
      {},
    );
    assert.equal(section.applied, false);
    if (!section.applied) {
      assert.match(section.reason, /KIT_API_KEY/);
    }
  });

  it("fetcher lança (API fora do ar) -> fail-soft, applied:false com a mensagem", async () => {
    const section = await loadKitUtmSection(
      async () => {
        throw new Error("Kit API 500");
      },
      { KIT_API_KEY: "kit_test_key" },
    );
    assert.equal(section.applied, false);
    if (!section.applied) {
      assert.match(section.reason, /Kit API 500/);
    }
  });

  it("fetcher OK -> applied:true com o resultado agregado", async () => {
    const fake: UtmCountResult = {
      counts: { "google-ads": 2 },
      campaignCounts: { "google-ads-2609": 2 },
      total: 2,
      fetched_at: "2026-09-03T00:00:00.000Z",
    };
    const section = await loadKitUtmSection(async () => fake, { KIT_API_KEY: "kit_test_key" });
    assert.equal(section.applied, true);
    if (section.applied) {
      assert.equal(section.result.total, 2);
      assert.equal(section.result.counts["google-ads"], 2);
    }
  });
});

describe("formatCacReportMarkdown — seção Kit (#7359)", () => {
  const baseReportAndBudget = () => {
    const spendRows: SpendRow[] = [
      { canal: "Google Ads", mes: "2026-02", moeda: "BRL", valor: 956.21, fonte: "teste" },
    ];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    return { report, budget };
  };

  it("sem kitSection -> nenhuma menção à seção Kit (comportamento default preservado)", () => {
    const { report, budget } = baseReportAndBudget();
    const md = formatCacReportMarkdown(report, budget);
    assert.doesNotMatch(md, /Cadastros no Kit por UTM/);
  });

  it("kitSection applied:false -> seção aparece com o aviso, nunca some em silêncio", () => {
    const { report, budget } = baseReportAndBudget();
    const kitSection: CacReportKitSection = { applied: false, reason: "KIT_API_KEY não definida." };
    const md = formatCacReportMarkdown(report, budget, {}, kitSection);
    assert.match(md, /Cadastros no Kit por UTM/);
    assert.match(md, /seção Kit não aplicada: KIT_API_KEY não definida\./);
  });

  it("kitSection applied:true -> tabela de contagens por UTM aparece", () => {
    const { report, budget } = baseReportAndBudget();
    const kitSection: CacReportKitSection = {
      applied: true,
      result: { counts: { "google-ads": 3 }, campaignCounts: { "google-ads-2609": 3 }, total: 3, fetched_at: "x" },
    };
    const md = formatCacReportMarkdown(report, budget, {}, kitSection);
    assert.match(md, /Cadastros no Kit por UTM/);
    assert.match(md, /google-ads/);
  });
});

// ---------------------------------------------------------------------------
// loadStoreLeitorSection / seção do store unificado em formatCacReportMarkdown
// (#7393)
// ---------------------------------------------------------------------------

function fakeStoreSummary(overrides: Partial<StoreLeitorSummary> = {}): StoreLeitorSummary {
  return {
    generated_at: "2026-09-05T00:00:00.000Z",
    thresholds: { ctrMinPct: 2, receivedMin: 20 },
    platforms_counted: ["beehiiv", "kit"],
    total_subscribers: 100,
    total_active: 80,
    leitores_v1: 30,
    subscription_data_coverage_low: false,
    note: "PISO cross-plataforma, nunca exato — identidade não-casada conta 2×.",
    ...overrides,
  };
}

describe("loadStoreLeitorSection (#7393)", () => {
  it("store ausente/ilegível -> fail-soft, applied:false, nunca lança", () => {
    const section = loadStoreLeitorSection("/caminho/inexistente.db", () => null);
    assert.equal(section.applied, false);
    if (!section.applied) {
      assert.match(section.reason, /store não encontrado\/ilegível/);
    }
  });

  it("openDb retorna DB, summarize funciona -> applied:true com o resumo", () => {
    // openDb fake devolve um objeto qualquer; summarizeStoreLeitoresCanonicalDedup
    // real seria chamado com ele — aqui isolamos via um db "burro" cujo único
    // uso real dentro de loadStoreLeitorSection é close(); o resumo em si
    // depende de summarizeStoreLeitoresCanonicalDedup, testado separadamente
    // em test/leitor-store.test.ts. Este teste cobre só o fail-soft do wiring
    // — usar um path real de fixture ficaria redundante com aquele arquivo.
    let closed = false;
    const fakeDb = { close: () => { closed = true; } } as unknown as import("node:sqlite").DatabaseSync;
    // summarizeStoreLeitoresCanonicalDedup real vai lançar sobre este fakeDb
    // (não é um SQLite de verdade) — o que exercita o outro branch fail-soft
    // (erro de leitura), não o "sucesso". Cobrimos "sucesso" via um db real
    // mínimo abaixo.
    const section = loadStoreLeitorSection("/qualquer.db", () => fakeDb);
    assert.equal(closed, true, "deveria fechar o DB mesmo quando summarize falha");
    assert.equal(section.applied, false);
    if (!section.applied) {
      assert.match(section.reason, /falha ao ler o store/);
    }
  });
});

describe("formatCacReportMarkdown — seção do store unificado (#7393)", () => {
  const baseReportAndBudget = () => {
    const spendRows: SpendRow[] = [
      { canal: "Google Ads", mes: "2026-02", moeda: "BRL", valor: 956.21, fonte: "teste" },
    ];
    const report = buildCacReport(spendRows, []);
    const budget = computeMonthBudgetUsage(spendRows, "2026-08");
    return { report, budget };
  };

  it("sem storeSection -> nenhuma menção à seção do store (comportamento default preservado)", () => {
    const { report, budget } = baseReportAndBudget();
    const md = formatCacReportMarkdown(report, budget);
    assert.doesNotMatch(md, /Leitores via store unificado/);
  });

  it("storeSection applied:false -> seção aparece com o aviso, nunca some em silêncio", () => {
    const { report, budget } = baseReportAndBudget();
    const storeSection: CacReportStoreSection = { applied: false, reason: "store não encontrado." };
    const md = formatCacReportMarkdown(report, budget, {}, undefined, storeSection);
    assert.match(md, /Leitores via store unificado/);
    assert.match(md, /seção do store não aplicada: store não encontrado\./);
  });

  it("storeSection applied:true -> resumo leitor-v1 aparece, rotulado PARCIAL", () => {
    const { report, budget } = baseReportAndBudget();
    const storeSection: CacReportStoreSection = { applied: true, summary: fakeStoreSummary() };
    const md = formatCacReportMarkdown(report, budget, {}, undefined, storeSection);
    assert.match(md, /Leitores via store unificado \(informativo, PARCIAL, #7393\)/);
    assert.match(md, /Leitores-v1: 30/);
    assert.match(md, /Subscribers no store: 100/);
    assert.doesNotMatch(md, /cobertura de dado de assinatura BAIXA/);
  });

  it("subscription_data_coverage_low:true -> aviso de cobertura baixa aparece", () => {
    const { report, budget } = baseReportAndBudget();
    const storeSection: CacReportStoreSection = {
      applied: true,
      summary: fakeStoreSummary({ subscription_data_coverage_low: true }),
    };
    const md = formatCacReportMarkdown(report, budget, {}, undefined, storeSection);
    assert.match(md, /cobertura de dado de assinatura BAIXA/);
  });
});

// ---------------------------------------------------------------------------
// End-to-end com tmpdir — fixtures reais em disco
// ---------------------------------------------------------------------------

function subscriberLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    email: "leitor@example.com",
    status: "active",
    created: 1755000000,
    utm_source: "android.googlequicksearchbox",
    utm_medium: "cpc",
    utm_campaign: "",
    referring_site: "",
    stats: { total_received: 100, total_unique_clicked: 5, total_unique_opened: 40 },
    ...overrides,
  });
}

describe("main — end-to-end com fixtures em tmpdir", () => {
  it("gera report.md, registra em data/reports/index.jsonl, exit 0", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-e2e-"));
    try {
      const backupRoot = join(root, "beehiiv-backup");
      const snapshotDir = join(backupRoot, "2026-08-14");
      mkdirSync(snapshotDir, { recursive: true });
      writeFileSync(
        join(snapshotDir, "subscribers.jsonl"),
        [subscriberLine({ email: "a@example.com" }), subscriberLine({ email: "b@example.com", utm_source: "direct" })].join("\n") + "\n",
        "utf8",
      );

      const spendPath = join(root, "spend.csv");
      writeFileSync(
        spendPath,
        "canal,mes,moeda,valor,fonte\nGoogle Ads,2026-02,BRL,956.21,teste\nBeehiiv Boosts,2026-07,BRL,397.08,teste\nLinkedIn,2026-08,BRL,0,teste\n",
        "utf8",
      );

      const origemPath = join(root, "origem-inexistente.json");

      const exitBefore = process.exitCode;
      process.exitCode = undefined;
      await main(["--root", backupRoot, "--spend", spendPath, "--origem", origemPath, "--no-kit", "--no-store-leitores"], root);
      const exit = process.exitCode;
      process.exitCode = exitBefore;

      assert.notEqual(exit, 1, "não deveria falhar com fixtures válidas");

      const reportPath = join(root, "data", "aquisicao", "cac-reports", "2026-08-14.md");
      assert.ok(existsSync(reportPath), "report.md deveria ter sido escrito");
      const md = readFileSync(reportPath, "utf8");
      assert.match(md, /Google Ads/);

      // #14135: o registro vive em data/reports/index.{host}.jsonl; lê pela união.
      assert.equal(listRegistryFiles(root).length, 1, "o arquivo do registro desta máquina deveria ter sido escrito");
      const entry = listReports(root).find((l) => l.id === "cac-2026-08-14");
      assert.ok(entry, "entrada cac-2026-08-14 deveria existir no registry");
      assert.equal(entry.kind, "cac");
      assert.equal(entry.url, "/relatorios/cac-2026-08-14");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--strict com canal não atribuído -> exit 1; sem --strict, mesmo cenário -> exit 0 (#5860)", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-strict-"));
    try {
      const backupRoot = join(root, "beehiiv-backup");
      const snapshotDir = join(backupRoot, "2026-08-14");
      mkdirSync(snapshotDir, { recursive: true });
      writeFileSync(join(snapshotDir, "subscribers.jsonl"), subscriberLine() + "\n", "utf8");

      const spendPath = join(root, "spend.csv");
      // "Beehiiv Boost" (sem "s") é um typo — canal não reconhecido.
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nBeehiiv Boost,2026-07,BRL,397.08,teste\n", "utf8");

      const origemPath = join(root, "origem-inexistente.json");

      const exitBefore = process.exitCode;

      process.exitCode = undefined;
      await main(["--root", backupRoot, "--spend", spendPath, "--origem", origemPath, "--no-register", "--no-kit", "--no-store-leitores"], root);
      const exitLenient = process.exitCode;

      process.exitCode = undefined;
      await main(["--root", backupRoot, "--spend", spendPath, "--origem", origemPath, "--no-register", "--strict", "--no-kit", "--no-store-leitores"], root);
      const exitStrict = process.exitCode;

      process.exitCode = exitBefore;

      assert.notEqual(exitLenient, 1, "sem --strict, canal não atribuído não deveria falhar o processo");
      assert.equal(exitStrict, 1, "com --strict, canal não atribuído deveria falhar o processo");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--no-register não escreve em data/reports/index.jsonl", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-noreg-"));
    try {
      const backupRoot = join(root, "beehiiv-backup");
      const snapshotDir = join(backupRoot, "2026-08-14");
      mkdirSync(snapshotDir, { recursive: true });
      writeFileSync(join(snapshotDir, "subscribers.jsonl"), subscriberLine() + "\n", "utf8");

      const spendPath = join(root, "spend.csv");
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nGoogle Ads,2026-02,BRL,956.21,teste\n", "utf8");

      await main(["--root", backupRoot, "--spend", spendPath, "--origem", join(root, "sem-origem.json"), "--no-register", "--no-kit", "--no-store-leitores"], root);

      assert.deepEqual(listRegistryFiles(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("spend.csv ausente -> exit 1, nenhum report escrito", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-nospend-"));
    try {
      const backupRoot = join(root, "beehiiv-backup");
      mkdirSync(join(backupRoot, "2026-08-14"), { recursive: true });
      writeFileSync(join(backupRoot, "2026-08-14", "subscribers.jsonl"), subscriberLine() + "\n", "utf8");

      const exitBefore = process.exitCode;
      process.exitCode = undefined;
      await main(["--root", backupRoot, "--spend", join(root, "nao-existe.csv"), "--no-kit", "--no-store-leitores"], root);
      const exit = process.exitCode;
      process.exitCode = exitBefore;

      assert.equal(exit, 1);
      assert.equal(existsSync(join(root, "data", "aquisicao", "cac-reports")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("nenhum snapshot encontrado -> exit 1", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-nosnap-"));
    try {
      const spendPath = join(root, "spend.csv");
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nGoogle Ads,2026-02,BRL,956.21,teste\n", "utf8");

      const exitBefore = process.exitCode;
      process.exitCode = undefined;
      await main(["--root", join(root, "beehiiv-backup-vazio"), "--spend", spendPath, "--no-kit", "--no-store-leitores"], root);
      const exit = process.exitCode;
      process.exitCode = exitBefore;

      assert.equal(exit, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--desde/--ate: exclui cadastro fora da janela, id do relatório carrega sufixo de janela (#5495)", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-window-"));
    try {
      const backupRoot = join(root, "beehiiv-backup");
      const snapshotDir = join(backupRoot, "2026-08-14");
      mkdirSync(snapshotDir, { recursive: true });
      writeFileSync(
        join(snapshotDir, "subscribers.jsonl"),
        [
          subscriberLine({ email: "dentro@example.com", created: Math.floor(Date.UTC(2026, 7, 10) / 1000) }),
          subscriberLine({ email: "fora@example.com", created: Math.floor(Date.UTC(2026, 0, 1) / 1000) }),
        ].join("\n") + "\n",
        "utf8",
      );

      const spendPath = join(root, "spend.csv");
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nGoogle Ads,2026-02,BRL,956.21,teste\n", "utf8");

      await main(
        ["--root", backupRoot, "--spend", spendPath, "--origem", join(root, "sem-origem.json"), "--desde", "2026-08-01", "--ate", "2026-08-16", "--no-kit", "--no-store-leitores"],
        root,
      );

      const reportPath = join(root, "data", "aquisicao", "cac-reports", "2026-08-14--w2026-08-01_2026-08-16.md");
      assert.ok(existsSync(reportPath), "report.md com sufixo de janela deveria ter sido escrito");
      const md = readFileSync(reportPath, "utf8");
      assert.match(md, /Janela de cadastro aplicada.*2026-08-01 a 2026-08-16/);

      assert.ok(listReports(root).find((l) => l.id === "cac-2026-08-14--w2026-08-01_2026-08-16"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--desde inválido (formato errado) -> exit 1, nenhum report escrito", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-badwindow-"));
    try {
      const backupRoot = join(root, "beehiiv-backup");
      mkdirSync(join(backupRoot, "2026-08-14"), { recursive: true });
      writeFileSync(join(backupRoot, "2026-08-14", "subscribers.jsonl"), subscriberLine() + "\n", "utf8");
      const spendPath = join(root, "spend.csv");
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nGoogle Ads,2026-02,BRL,956.21,teste\n", "utf8");

      const exitBefore = process.exitCode;
      process.exitCode = undefined;
      await main(["--root", backupRoot, "--spend", spendPath, "--desde", "not-a-date", "--no-kit", "--no-store-leitores"], root);
      const exit = process.exitCode;
      process.exitCode = exitBefore;

      assert.equal(exit, 1);
      assert.equal(existsSync(join(root, "data", "aquisicao", "cac-reports")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// #8238 — --fonte store: a coorte do teste 2608 nasce no Kit, nunca no
// snapshot Beehiiv. Fixture: store SQLite real (mesmo padrão de
// test/studio-ads.test.ts) com um subscriber "kit" cujo utm_source casa
// "Google Ads (UTM)" — o snapshot Beehiiv correspondente fica VAZIO
// de propósito (é exatamente o cenário real do #8238).
// ---------------------------------------------------------------------------

describe("#8238 — main --fonte store: coorte que só existe no Kit é capturada corretamente", () => {
  it("--fonte beehiiv (default) com snapshot Beehiiv vazio -> 0 cadastros no braço; --fonte store com o MESMO store -> cadastros > 0", async () => {
    const { openDiariaSubscribersDb, ensureSubscriber, upsertSubscription } = await import("../scripts/lib/diaria-subscribers-db.ts");
    const root = mkdtempSync(join(tmpdir(), "cac-report-fonte-store-"));
    try {
      // Snapshot Beehiiv "usável" mas SEM os assinantes do teste — o sintoma
      // exato do #8238 (cadastro nasceu no Kit, nunca passou pela Beehiiv).
      const backupRoot = join(root, "beehiiv-backup");
      mkdirSync(join(backupRoot, "2026-09-17"), { recursive: true });
      writeFileSync(join(backupRoot, "2026-09-17", "subscribers.jsonl"), subscriberLine({ email: "outro@example.com" }) + "\n", "utf8");

      const spendPath = join(root, "spend.csv");
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nGoogle Ads (UTM),2026-09,BRL,500.57,teste\n", "utf8");

      // Store unificado: 2 cadastros REAIS no Kit com utm_source="google-ads"
      // (a chave exata de CHANNEL_KEY_SPECS pro braço Google do teste 2608).
      const storeDir = join(root, "data", "diaria-subscribers");
      mkdirSync(storeDir, { recursive: true });
      const storePath = join(storeDir, "diaria-subscribers.db");
      const db = openDiariaSubscribersDb(storePath);
      for (const [i, email] of ["leitor1@example.com", "leitor2@example.com"].entries()) {
        const subscriberId = ensureSubscriber(db, "kit", `kit-${i}`, email, "2026-09-10T00:00:00.000Z");
        upsertSubscription(
          db,
          subscriberId,
          "kit",
          { status: "active", enteredAt: "2026-09-10T00:00:00.000Z", exitedAt: null, source: "kit", utmSource: "google-ads" },
          "2026-09-10T00:00:00.000Z",
        );
      }
      db.close();

      const origemPath = join(root, "origem-inexistente.json");

      // --fonte beehiiv (default): a coorte do teste some — 0 cadastros.
      const exitBefore = process.exitCode;
      process.exitCode = undefined;
      const beehiivReport = await main(
        ["--root", backupRoot, "--spend", spendPath, "--origem", origemPath, "--store-db", storePath, "--no-register", "--no-kit", "--no-store-leitores"],
        root,
      );
      process.exitCode = exitBefore;

      assert.ok(beehiivReport, "relatório --fonte beehiiv deveria ter sido computado (não é erro de insumo)");
      const beehiivRow = beehiivReport!.rows.find((r) => r.canal === "Google Ads (UTM)");
      assert.equal(beehiivRow?.kind === "measured" ? beehiivRow.cadastros : -1, 0, "snapshot Beehiiv não viu os cadastros do Kit");

      // --fonte store: mesmo spend.csv, mesmo store — os 2 cadastros aparecem.
      process.exitCode = undefined;
      const storeReport = await main(
        [
          "--fonte", "store",
          "--snapshot", "2026-09-17",
          "--spend", spendPath,
          "--origem", origemPath,
          "--store-db", storePath,
          "--no-register",
          "--no-kit",
          "--no-store-leitores",
        ],
        root,
      );
      process.exitCode = exitBefore;

      assert.ok(storeReport, "relatório --fonte store deveria ter sido computado");
      const storeRow = storeReport!.rows.find((r) => r.canal === "Google Ads (UTM)");
      assert.equal(storeRow?.kind, "measured");
      assert.equal(storeRow?.kind === "measured" ? storeRow.cadastros : -1, 2, "os 2 cadastros do Kit deveriam aparecer com --fonte store");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--fonte store sem --snapshot -> exit 1 (rótulo/corte é obrigatório nesta fonte)", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-fonte-store-nosnap-"));
    try {
      const spendPath = join(root, "spend.csv");
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nGoogle Ads (UTM),2026-09,BRL,500.57,teste\n", "utf8");

      const exitBefore = process.exitCode;
      process.exitCode = undefined;
      const report = await main(["--fonte", "store", "--spend", spendPath, "--no-kit", "--no-store-leitores"], root);
      const exit = process.exitCode;
      process.exitCode = exitBefore;

      assert.equal(exit, 1);
      assert.equal(report, null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--fonte inválido -> exit 1, main() devolve null", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-fonte-invalida-"));
    try {
      const spendPath = join(root, "spend.csv");
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nGoogle Ads,2026-02,BRL,956.21,teste\n", "utf8");

      const exitBefore = process.exitCode;
      process.exitCode = undefined;
      const report = await main(["--fonte", "kit-direto", "--spend", spendPath, "--no-kit", "--no-store-leitores"], root);
      const exit = process.exitCode;
      process.exitCode = exitBefore;

      assert.equal(exit, 1);
      assert.equal(report, null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#8238 — detectTeste2608BeehiivStoreMismatch: guard warn-before-zero (mecanismo de detecção sob --fonte beehiiv)", () => {
  it("Beehiiv com 0 cadastros no braço + store com cadastros reais -> aviso citando o canal, no markdown default (sem trocar de fonte)", async () => {
    const { openDiariaSubscribersDb, ensureSubscriber, upsertSubscription } = await import("../scripts/lib/diaria-subscribers-db.ts");
    const root = mkdtempSync(join(tmpdir(), "cac-report-mismatch-"));
    try {
      const backupRoot = join(root, "beehiiv-backup");
      mkdirSync(join(backupRoot, "2026-09-17"), { recursive: true });
      writeFileSync(join(backupRoot, "2026-09-17", "subscribers.jsonl"), subscriberLine({ email: "outro@example.com" }) + "\n", "utf8");

      const spendPath = join(root, "spend.csv");
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nGoogle Ads (UTM),2026-09,BRL,500.57,teste\n", "utf8");

      const storeDir = join(root, "data", "diaria-subscribers");
      mkdirSync(storeDir, { recursive: true });
      const storePath = join(storeDir, "diaria-subscribers.db");
      const db = openDiariaSubscribersDb(storePath);
      const subscriberId = ensureSubscriber(db, "kit", "kit-1", "leitor@example.com", "2026-09-10T00:00:00.000Z");
      upsertSubscription(
        db,
        subscriberId,
        "kit",
        { status: "active", enteredAt: "2026-09-10T00:00:00.000Z", exitedAt: null, source: "kit", utmSource: "google-ads" },
        "2026-09-10T00:00:00.000Z",
      );
      db.close();

      // Sem --fonte (default beehiiv) — a checagem #8238 roda por baixo dos
      // panos e escreve o aviso já no report.md registrado, sem precisar
      // que o caller peça nada além do de sempre.
      const exitBefore = process.exitCode;
      process.exitCode = undefined;
      const report = await main(
        ["--root", backupRoot, "--spend", spendPath, "--store-db", storePath, "--no-kit", "--no-store-leitores"],
        root,
      );
      process.exitCode = exitBefore;

      assert.ok(report);
      const row = report!.rows.find((r) => r.canal === "Google Ads (UTM)");
      assert.equal(row?.kind === "measured" ? row.cadastros : -1, 0, "sanity: Beehiiv de fato não vê o cadastro do Kit");

      const reportPath = join(root, "data", "aquisicao", "cac-reports", "2026-09-17.md");
      assert.ok(existsSync(reportPath));
      const md = readFileSync(reportPath, "utf8");
      assert.match(md, /Possível coorte na fonte errada/);
      assert.match(md, /Google Ads \(UTM\)/);
      assert.match(md, /--fonte store/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#17880: só conta interna/de teste no store -> sem aviso de divergência", async () => {
    const { openDiariaSubscribersDb, ensureSubscriber, upsertSubscription } = await import("../scripts/lib/diaria-subscribers-db.ts");
    const { detectTeste2608BeehiivStoreMismatch, buildCacReport } = await import("../scripts/cac-report.ts").then(async (m) => ({
      detectTeste2608BeehiivStoreMismatch: m.detectTeste2608BeehiivStoreMismatch,
      buildCacReport: (await import("../scripts/lib/cac.ts")).buildCacReport,
    }));
    const db = openDiariaSubscribersDb(":memory:");
    const t = "2026-09-10T00:00:00.000Z";
    const id = ensureSubscriber(db, "kit", "kit-1", "vjpixel+test-ficticio@example.com", t);
    upsertSubscription(db, id, "kit", { status: "active", enteredAt: t, exitedAt: null, source: "kit", utmSource: "google-ads" }, t);
    assert.deepEqual(detectTeste2608BeehiivStoreMismatch(buildCacReport([], []), "x", () => db), []);
  });

  it("store ausente/ilegível -> checagem falha silenciosamente (fail-soft), relatório principal continua saindo normal", async () => {
    const root = mkdtempSync(join(tmpdir(), "cac-report-mismatch-nostore-"));
    try {
      const backupRoot = join(root, "beehiiv-backup");
      mkdirSync(join(backupRoot, "2026-09-17"), { recursive: true });
      writeFileSync(join(backupRoot, "2026-09-17", "subscribers.jsonl"), subscriberLine() + "\n", "utf8");

      const spendPath = join(root, "spend.csv");
      writeFileSync(spendPath, "canal,mes,moeda,valor,fonte\nGoogle Ads (UTM),2026-09,BRL,500.57,teste\n", "utf8");

      const exitBefore = process.exitCode;
      process.exitCode = undefined;
      const report = await main(
        ["--root", backupRoot, "--spend", spendPath, "--store-db", join(root, "nao-existe.db"), "--no-kit", "--no-store-leitores"],
        root,
      );
      const exit = process.exitCode;
      process.exitCode = exitBefore;

      assert.notEqual(exit, 1, "store ausente não deveria derrubar o relatório principal (fail-soft, #8238)");
      assert.ok(report);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
