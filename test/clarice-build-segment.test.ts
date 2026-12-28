/**
 * test/clarice-build-segment.test.ts (#2885)
 *
 * Regressão pro CLI `clarice-build-segment.ts` — grupos de envio NOMEADOS
 * derivados do store (engajados/reativacao/ramp-warm). Os predicados/ordem em
 * si (entra/sai por condição, ordenação, internos) são testados em
 * `test/clarice-segment.test.ts` — aqui cobrimos a MONTAGEM do artefato
 * (CSV+manifest, corte por --budget) e a integração ponta-a-ponta com o store
 * SQLite via `main()`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Papa from "papaparse";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  buildSegmentArtifact,
  buildPrioritySnapshotCsv,
  main,
  loadSentOrQueuedEmails,
  excludeSentOrQueued,
  appendSentOrQueuedEmails,
  sentOrQueuedFilePath,
  findOrphanedSentOrQueuedEmails,
  unblockOrphanedSentOrQueuedEmails,
  SentOrQueuedCorruptError,
  checkRoundSizeCap,
  checkRecencyMonotonic,
  checkCorruptedNames,
  CORRUPTED_NAME_EMAIL_LIST_CAP,
  NOVOS_ROUND_SIZE_CAP,
  type SegmentRow,
  type SentOrQueuedFile,
} from "../scripts/clarice-build-segment.ts";
import { NAMED_GROUPS, excludeCommittedToQueuedCampaigns } from "../scripts/lib/clarice-segment.ts";
import { openClariceDb, recomputeDerived } from "../scripts/lib/clarice-db.ts";
import { cohortFromTier, INTERNAL_EMAILS, COHORT_ASSINANTES_ATIVOS } from "../scripts/lib/cohorts.ts";
import { clariceSegmentsDir } from "../scripts/lib/clarice-paths.ts";

function row(p: Partial<SegmentRow> & { email: string }): SegmentRow {
  const tier = p.tier ?? null;
  return {
    name: "Fulano Sobrenome",
    tier,
    cohort: cohortFromTier(tier),
    priority_points: 0,
    send_eligible: 1,
    ineligible_reason: null,
    sends_count: 0,
    opens_count: 0,
    last_sent_at: null,
    mv_bucket: null,
    // #4688: default "já sincronizado pela Brevo" — hasMeasuredOpens(row) só
    // é `false` quando um teste sobrescreve com `brevo_modified_at: null`
    // explicitamente (simulando contato nunca tocado por clarice-sync-brevo.ts).
    brevo_modified_at: "2026-06-01T00:00:00Z",
    ...p,
  };
}

function emailsOf(csv: string): string[] {
  return (Papa.parse(csv, { header: true, skipEmptyLines: true }).data as any[]).map((r) => r.email);
}

// ---------------------------------------------------------------------------
// buildSegmentArtifact — puro
// ---------------------------------------------------------------------------

test("buildSegmentArtifact: grupo 'engajados' filtra+ordena+monta CSV email,NOME", () => {
  const rows: SegmentRow[] = [
    row({ email: "b@x.com", sends_count: 2, priority_points: 20, name: "Beatriz Silva" }),
    row({ email: "a@x.com", sends_count: 3, priority_points: 60, name: "Ana Costa" }),
    row({ email: "fresh@x.com", sends_count: 0, priority_points: 999 }), // não é engajados
  ];
  const { csv, manifestEntry } = buildSegmentArtifact(rows, "engajados", 0);
  assert.equal(manifestEntry.key, "engajados");
  assert.equal(manifestEntry.file, "engajados.csv");
  assert.equal(manifestEntry.count, 2);
  assert.deepEqual(emailsOf(csv), ["a@x.com", "b@x.com"]); // priority_points DESC
  const parsed = Papa.parse(csv, { header: true, skipEmptyLines: true }).data as any[];
  assert.equal(parsed[0].NOME, "Ana"); // 1º nome
  assert.deepEqual(Object.keys(parsed[0]).sort(), ["NOME", "email"]); // shape email,NOME
});

test("buildSegmentArtifact: nome com replacement character (U+FFFD) sai sanitizado do CSV (#5184)", () => {
  // Achado ao vivo: "Gonçalo Teste" com o "ç" corrompido em U+FFFD (encoding
  // upstream errado) fazia a Brevo aceitar o import mas descartar essa linha
  // em silêncio. A sanitização em `firstName` remove o byte inválido antes
  // de montar o CSV — preferível perder o acento a perder o contato inteiro.
  const rows: SegmentRow[] = [
    row({ email: "a00002@escola.example", sends_count: 1, priority_points: 10, name: "Gon�alo Teste" }),
  ];
  const { csv } = buildSegmentArtifact(rows, "engajados", 0);
  const parsed = Papa.parse(csv, { header: true, skipEmptyLines: true }).data as any[];
  assert.equal(parsed[0].NOME, "Gonalo"); // sem U+FFFD, sem quebrar o CSV
  assert.ok(!parsed[0].NOME.includes("�"));
});

test("buildSegmentArtifact: --budget corta o TOPO pós-ordenação (não fatia arbitrária)", () => {
  const rows: SegmentRow[] = [
    row({ email: "c@x.com", sends_count: 2, priority_points: 10 }),
    row({ email: "a@x.com", sends_count: 2, priority_points: 90 }),
    row({ email: "b@x.com", sends_count: 2, priority_points: 50 }),
  ];
  const { manifestEntry, csv } = buildSegmentArtifact(rows, "engajados", 2);
  assert.equal(manifestEntry.count, 2);
  assert.deepEqual(emailsOf(csv), ["a@x.com", "b@x.com"]); // topo: 90, 50 — nunca "c" (10, o mais frio)
});

test("buildSegmentArtifact: budget=0 (omitido) não corta — grupo inteiro", () => {
  const rows: SegmentRow[] = [
    row({ email: "a@x.com", sends_count: 2, priority_points: 10 }),
    row({ email: "b@x.com", sends_count: 2, priority_points: 20 }),
    row({ email: "c@x.com", sends_count: 2, priority_points: 30 }),
  ];
  const { manifestEntry } = buildSegmentArtifact(rows, "engajados", 0);
  assert.equal(manifestEntry.count, 3);
});

test("buildSegmentArtifact: grupo 'reativacao' — CSV reflete a ordem last_sent_at DESC", () => {
  const rows: SegmentRow[] = [
    row({ email: "old@x.com", sends_count: 1, opens_count: 0, last_sent_at: "2026-01-01T00:00:00Z" }),
    row({ email: "new@x.com", sends_count: 1, opens_count: 0, last_sent_at: "2026-06-01T00:00:00Z" }),
    row({ email: "abriu@x.com", sends_count: 1, opens_count: 2, last_sent_at: "2026-12-01T00:00:00Z" }), // fora
  ];
  const { csv, manifestEntry } = buildSegmentArtifact(rows, "reativacao", 0);
  assert.equal(manifestEntry.count, 2);
  assert.deepEqual(emailsOf(csv), ["new@x.com", "old@x.com"]);
});

test("buildSegmentArtifact: grupo 'ramp-warm' — mv_bucket='verified' OU cohort MV-isento (#3826), sempre nunca-enviado", () => {
  const rows: SegmentRow[] = [
    row({ email: "warm@x.com", sends_count: 0, tier: 1, mv_bucket: "verified" }),
    row({ email: "cold@x.com", sends_count: 0, tier: 8, mv_bucket: "verified" }),
    // #3826: tier 1 → cohort assinantes-ativos → MV-isento → mv_bucket='unknown'
    // (ou null/ausente) já não barra mais — cenário real da issue (pagante
    // novo, nunca submetido ao MV por ser isento).
    row({ email: "pagante-sem-mv@x.com", sends_count: 0, tier: 1, mv_bucket: "unknown" }),
    row({ email: "jaenviado@x.com", sends_count: 5, tier: 1, mv_bucket: "verified" }), // fora
    row({ email: "leadnaoverificado@x.com", sends_count: 0, tier: 8, mv_bucket: "unknown" }), // fora: cohort NÃO isento (leads), sem regressão
  ];
  const { csv, manifestEntry } = buildSegmentArtifact(rows, "ramp-warm", 0);
  assert.equal(manifestEntry.count, 3);
  assert.deepEqual(
    emailsOf(csv),
    // warm/pagante-sem-mv empatam (T01, cohort assinantes-ativos, rank 0) → email ASC; cold (T08) por último.
    ["pagante-sem-mv@x.com", "warm@x.com", "cold@x.com"],
  );
});

test("buildSegmentArtifact: #5169 — 'ramp-warm'/'novos' sob operação normal produzem recencyViolations=[] (tautológico: selected é sempre o prefixo topo de ordered, compareContactRecency já garante o corte)", () => {
  const rows: SegmentRow[] = [
    row({ email: "novo@x.com", sends_count: 0, cohort: "leads-2023h2", created: "2023-08-01T00:00:00Z", mv_bucket: "verified" }),
    row({ email: "medio@x.com", sends_count: 0, cohort: "leads-2022h2", created: "2022-09-01T00:00:00Z", mv_bucket: "verified" }),
    row({ email: "antigo@x.com", sends_count: 0, cohort: "leads-2022h1", created: "2022-01-15T00:00:00Z", mv_bucket: "verified" }),
  ];
  const rampWarm = buildSegmentArtifact(rows, "ramp-warm", 2);
  assert.deepEqual(rampWarm.recencyViolations, []);
  assert.equal(rampWarm.selected.length, 2);
});

test("buildSegmentArtifact: #5169 — grupos 'engajados'/'reativacao' NÃO computam recencyViolations (fora do escopo — ordenam por engajamento, não por recência de cadastro)", () => {
  const rows: SegmentRow[] = [
    row({ email: "a@x.com", sends_count: 2, priority_points: 90 }),
    row({ email: "b@x.com", sends_count: 2, priority_points: 10 }),
  ];
  const engajados = buildSegmentArtifact(rows, "engajados", 0);
  assert.deepEqual(engajados.recencyViolations, [], "vazio (grupo fora do escopo, nunca computado de verdade)");
});

test("buildSegmentArtifact: 1º nome tira vírgula (Azevedo, Ana → Azevedo)", () => {
  const rows: SegmentRow[] = [row({ email: "x@x.com", sends_count: 2, priority_points: 10, name: "Azevedo, Ana" })];
  const { csv } = buildSegmentArtifact(rows, "engajados", 0);
  const parsed = Papa.parse(csv, { header: true, skipEmptyLines: true }).data as any[];
  assert.equal(parsed[0].NOME, "Azevedo");
});

test("buildSegmentArtifact: #4434 (reverte #2809) — internos voltam a aparecer em 'engajados'/'reativacao'", () => {
  const rows: SegmentRow[] = INTERNAL_EMAILS.map((email) =>
    row({ email, sends_count: 5, priority_points: 999, opens_count: 0, last_sent_at: "2026-06-01T00:00:00Z" }),
  );
  // Decisão do editor (260801, opção (a), #4434): `INTERNAL_EMAILS` só exclui
  // das agregações de exibição (cohort_stats/priority_points médios em
  // clarice-db-summary.ts), nunca da fila de envio — reverte a exclusão de
  // `isEngajados`/`isReativacao` introduzida pelo #2809, que deixava um
  // interno com sends_count>0 (ex: felipe@clarice.ai) inalcançável por
  // qualquer grupo nomeado.
  assert.equal(buildSegmentArtifact(rows, "engajados", 0).manifestEntry.count, INTERNAL_EMAILS.length);
  assert.equal(buildSegmentArtifact(rows, "reativacao", 0).manifestEntry.count, INTERNAL_EMAILS.length);
});

test("buildSegmentArtifact: --min-score exclui priority_points abaixo do piso ANTES do budget (#2973)", () => {
  const rows: SegmentRow[] = [
    row({ email: "a@x.com", sends_count: 2, priority_points: 90 }),
    row({ email: "b@x.com", sends_count: 2, priority_points: 50 }),
    row({ email: "c@x.com", sends_count: 2, priority_points: 10 }), // abaixo do piso
  ];
  const { manifestEntry, csv } = buildSegmentArtifact(rows, "engajados", 0, 20);
  assert.equal(manifestEntry.count, 2);
  assert.deepEqual(emailsOf(csv), ["a@x.com", "b@x.com"]); // "c" (10) fica de fora do piso 20
});

// ---------------------------------------------------------------------------
// buildPrioritySnapshotCsv (#4763) — puro
// ---------------------------------------------------------------------------

test("buildPrioritySnapshotCsv: monta CSV email,priority_points,cohort,priority_optin a partir dos selecionados", () => {
  const selected: SegmentRow[] = [
    row({ email: "a@x.com", priority_points: 60, cohort: "leads-2024h2", priority_optin: 1 }),
    row({ email: "b@x.com", priority_points: 20, cohort: "assinantes-ativos", priority_optin: 0 }),
  ];
  const csv = buildPrioritySnapshotCsv(selected);
  const parsed = Papa.parse(csv, { header: true, skipEmptyLines: true }).data as any[];

  assert.deepEqual(Object.keys(parsed[0]).sort(), ["cohort", "email", "priority_optin", "priority_points"].sort());
  assert.equal(parsed[0].email, "a@x.com");
  assert.equal(parsed[0].priority_points, "60");
  assert.equal(parsed[0].cohort, "leads-2024h2");
  assert.equal(parsed[0].priority_optin, "1");
  assert.equal(parsed[1].priority_optin, "0");
});

test("buildPrioritySnapshotCsv: priority_points/cohort/priority_optin ausentes degradam pra 0/''/0, nunca lançam", () => {
  const selected: SegmentRow[] = [row({ email: "sem-dado@x.com", priority_points: 0, cohort: null })];
  const csv = buildPrioritySnapshotCsv(selected);
  const parsed = Papa.parse(csv, { header: true, skipEmptyLines: true }).data as any[];
  assert.equal(parsed[0].priority_points, "0");
  assert.equal(parsed[0].cohort, "");
  assert.equal(parsed[0].priority_optin, "0");
});

test("buildSegmentArtifact: --min-score=0 (omitido) não corta nada — comportamento inalterado", () => {
  const rows: SegmentRow[] = [
    row({ email: "a@x.com", sends_count: 2, priority_points: 90 }),
    row({ email: "c@x.com", sends_count: 2, priority_points: 10 }),
  ];
  const { manifestEntry } = buildSegmentArtifact(rows, "engajados", 0, 0);
  assert.equal(manifestEntry.count, 2);
});

// ---------------------------------------------------------------------------
// main() — integração ponta-a-ponta com o store SQLite
// ---------------------------------------------------------------------------

async function captureLogs(fn: () => void | Promise<void>): Promise<string[]> {
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return logs;
}

// #4347: main() agora é async e faz uma checagem AO VIVO na Brevo
// (fetchCommittedCampaignListIds) antes de qualquer escrita real — nunca
// deve bater na rede de verdade num teste. `withoutBrevoKey`/`withFakeBrevoFetch`
// isolam esse comportamento de qualquer `BREVO_CLARICE_API_KEY` real que
// `loadProjectEnv()` possa ter carregado de `.env` na máquina do editor.
async function withoutBrevoKey<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.BREVO_CLARICE_API_KEY;
  delete process.env.BREVO_CLARICE_API_KEY;
  try {
    return await fn();
  } finally {
    if (prev !== undefined) process.env.BREVO_CLARICE_API_KEY = prev;
  }
}

async function withFakeBrevoFetch<T>(fn: () => Promise<T>): Promise<T> {
  const prevKey = process.env.BREVO_CLARICE_API_KEY;
  const prevFetch = globalThis.fetch;
  process.env.BREVO_CLARICE_API_KEY = "test-fake-key";
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ campaigns: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey !== undefined) process.env.BREVO_CLARICE_API_KEY = prevKey;
    else delete process.env.BREVO_CLARICE_API_KEY;
  }
}

test("main: --dry-run não escreve nada, imprime summary correto", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-"));
  const dbPath = resolve(dir, "store.db");
  const segDir = clariceSegmentsDir("2606-07", dir);
  const db = openClariceDb(dbPath);
  // priority_points é recomputado por recomputeDerived (opens_count/sends_count) —
  // não precisa inseri-lo diretamente.
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('eng@x.com','Eng',2,3,3,'verified')",
  ).run();
  db.prepare(
    "INSERT INTO clarice_users (email, name, status, tier, mv_bucket) VALUES ('fresh@x.com','Fresh','active',1,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();

  const logs = await withoutBrevoKey(() =>
    captureLogs(() =>
      main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--dry-run", "--data-root", dir]),
    ),
  );
  const out = JSON.parse(logs.join("\n"));
  assert.equal(out.cycle, "2606-07");
  assert.equal(out.group, "engajados");
  assert.equal(out.selected, 1); // só eng@x.com (sends_count>0 e priority_points>0)

  assert.equal(existsSync(resolve(segDir, "engajados.csv")), false, "dry-run não deve escrever CSV");
});

test("main: SEM --dry-run escreve CSV+manifest+sent-or-queued.json de fato, isolado em tmpdir via --data-root (#4207)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-real-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('real@x.com','Real',2,3,3,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();

  const logs = await withFakeBrevoFetch(() =>
    captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--data-root", dir])),
  );
  const out = JSON.parse(logs.join("\n"));
  assert.equal(out.selected, 1);

  // `clariceSegmentsDir(cycle, dir)` — mesmo root injetado via --data-root
  // (#4207) que main() usou por dentro; NUNCA sob CLARICE_BASE (raiz fixa de
  // produção) — o branch `if (!dryRun)` (escrita real) fica, pela 1ª vez,
  // coberto ponta-a-ponta via main() sem tocar o disco real do editor.
  const segDir = clariceSegmentsDir("2606-07", dir);
  assert.ok(segDir.startsWith(dir), "segDir resolvido sob o tmpdir injetado, não CLARICE_BASE");
  assert.ok(existsSync(resolve(segDir, "engajados.csv")), "escreve o CSV de fato (sem --dry-run)");
  assert.ok(existsSync(resolve(segDir, "engajados-manifest.json")), "escreve o manifest de fato");
  assert.ok(existsSync(sentOrQueuedFilePath(segDir)), "escreve sent-or-queued.json de fato");

  const csv = readFileSync(resolve(segDir, "engajados.csv"), "utf8");
  assert.ok(csv.includes("real@x.com"), "CSV contém o contato selecionado");
});

test("main (#4763): SEM --dry-run também escreve {group}-priority-snapshot.csv, com o MESMO conjunto do CSV de transporte", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-snapshot-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, cohort, opens_count, sends_count, mv_bucket) VALUES ('snap@x.com','Snap',2,'leads-2024h2',3,3,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();

  await withFakeBrevoFetch(() =>
    captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--data-root", dir])),
  );

  const segDir = clariceSegmentsDir("2606-07", dir);
  const snapshotPath = resolve(segDir, "engajados-priority-snapshot.csv");
  assert.ok(existsSync(snapshotPath), "escreve o snapshot de priority_points de fato");

  const snapshot = Papa.parse(readFileSync(snapshotPath, "utf8"), { header: true, skipEmptyLines: true })
    .data as any[];
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].email, "snap@x.com");
  assert.equal(snapshot[0].cohort, "leads-2024h2");
  assert.ok(Number(snapshot[0].priority_points) > 0, "priority_points recomputado (engajado com aberturas)");

  // Não é o CSV de transporte — a Brevo não deve ver estas colunas extras no import.
  const transportCsv = readFileSync(resolve(segDir, "engajados.csv"), "utf8");
  assert.deepEqual(
    Papa.parse(transportCsv, { header: true }).meta.fields,
    ["email", "NOME"],
    "engajados.csv continua email,NOME — colunas extras só vão pro snapshot separado",
  );
});

test("main (#4763): --dry-run NÃO escreve {group}-priority-snapshot.csv (mesma disciplina dos outros artefatos)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-snapshot-dryrun-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('dry@x.com','Dry',2,3,3,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();

  await withoutBrevoKey(() =>
    captureLogs(() =>
      main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--dry-run", "--data-root", dir]),
    ),
  );

  const segDir = clariceSegmentsDir("2606-07", dir);
  assert.equal(existsSync(resolve(segDir, "engajados-priority-snapshot.csv")), false);
});

// NOTA (#4207, generaliza o `--segments-dir` pontual do #4176): os testes de
// `main()` abaixo passam `--data-root` apontando pra um tmpdir isolado — sem a
// flag, `clariceSegmentsDir`/`clariceCycleDir` resolveriam a partir de
// `CLARICE_BASE` (raiz FIXA do repo, `data/clarice-subscribers/…`), que pode
// ter artefatos REAIS de invocações passadas do editor no mesmo ciclo de
// produção (ex: `sent-or-queued.json`), fazendo a asserção de ausência
// (`existsSync(...) === false`) falhar em qualquer máquina local que já tenha
// rodado um `--group` real nesse ciclo — só passa em CI (clone novo sem a
// junction `data/`). O teste logo acima já cobre o branch `if (!dryRun)`
// (escrita real) ponta-a-ponta via `main()`; os testes abaixo continuam sob
// `--dry-run` porque o que verificam é justamente o comportamento de
// NÃO-escrita.

test("main: --budget corta o grupo antes de escrever", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-budget-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  // priority_points é RECOMPUTADO por recomputeDerived a partir de
  // opens_count/sends_count (computePriorityPoints, +20/abertura -10/não-aberto)
  // — não adianta inserir o literal direto, precisa dos counts corretos pra
  // obter 3 valores positivos e distintos (100 > 60 > 20).
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('a@x.com','A',2,5,5,'verified')",
  ).run();
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('b@x.com','B',2,3,3,'verified')",
  ).run();
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('c@x.com','C',2,1,1,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();

  const logs = await withoutBrevoKey(() =>
    captureLogs(() =>
      main([
        "--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--budget", "2", "--dry-run",
        "--data-root", dir,
      ]),
    ),
  );
  const out = JSON.parse(logs.join("\n"));
  assert.equal(out.selected, 2);
  assert.equal(out.budget, 2);
});

test("main: --score é alias de --min-score (#2973) — CLI aceita o vocabulário do editor", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-score-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('a@x.com','A',2,5,5,'verified')",
  ).run(); // priority_points alto
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('b@x.com','B',2,1,1,'verified')",
  ).run(); // priority_points baixo
  recomputeDerived(db);
  db.close();

  const logs = await withoutBrevoKey(() =>
    captureLogs(() =>
      main([
        "--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--score", "50", "--dry-run",
        "--data-root", dir,
      ]),
    ),
  );
  const out = JSON.parse(logs.join("\n"));
  assert.equal(out.min_score, 50);
  assert.equal(out.selected, 1); // só quem bate o piso 50 (a@x.com)
});

// ---------------------------------------------------------------------------
// Guard anti-duplo-envio POR CICLO (#3227) — sent-or-queued.json
// ---------------------------------------------------------------------------
//
// `main()` aceita `--data-root` (#4207, generaliza `--segments-dir` do #4176)
// pra isolar testes do disco real de produção — ver a NOTA acima. Aqui abaixo
// testamos as funções PURAS/injetáveis (`loadSentOrQueuedEmails`,
// `excludeSentOrQueued`, `appendSentOrQueuedEmails`) diretamente contra um
// `segmentsDir` de tmpdir — o mesmo padrão de `collectPriorCycleEmails`/
// `excludeAlreadySentEmails` em test/clarice-build-edition-sends.test.ts.

test("loadSentOrQueuedEmails: arquivo ausente -> Set vazio (1ª invocação do ciclo)", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-empty-"));
  assert.deepEqual(loadSentOrQueuedEmails(dir), new Set());
});

// REGRESSÃO (#14139): arquivo PRESENTE e corrompido caía num Set vazio em
// silêncio (o build reselecionava quem já tinha sido escolhido no ciclo) e o
// append recomeçava de `[]` (apagando o histórico). Agora é fail-closed.
const CORRUPT_SENT_OR_QUEUED: Array<[string, string]> = [
  ["JSON truncado", '{ "cycle": "2606-07", "emails": ["a@x.com", "b@x'],
  ["não-objeto (array)", '["a@x.com"]'],
  ["null", "null"],
  ["sem campo emails", '{ "cycle": "2606-07", "history": [] }'],
  ["emails não é lista de strings", '{ "cycle": "2606-07", "emails": [1, 2], "history": [] }'],
  ["history não é lista", '{ "cycle": "2606-07", "emails": ["a@x.com"], "history": "x" }'],
];

for (const [label, content] of CORRUPT_SENT_OR_QUEUED) {
  test(`REGRESSÃO (#14139): loadSentOrQueuedEmails com arquivo corrompido (${label}) LANÇA SentOrQueuedCorruptError, nunca devolve Set vazio`, () => {
    const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-corrupt-"));
    const file = sentOrQueuedFilePath(dir);
    writeFileSync(file, content, "utf8");
    assert.throws(
      () => loadSentOrQueuedEmails(dir),
      (e: unknown) =>
        e instanceof SentOrQueuedCorruptError && e.file === file && e.message.includes(file) && /restaure/.test(e.message),
    );
  });
}

test("REGRESSÃO (#14139): appendSentOrQueuedEmails com arquivo corrompido LANÇA e NÃO sobrescreve o arquivo", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-corrupt-append-"));
  const file = sentOrQueuedFilePath(dir);
  const content = '{ "cycle": "2606-07", "emails": ["ja-escolhido@x.com"';
  writeFileSync(file, content, "utf8");
  assert.throws(() => appendSentOrQueuedEmails(dir, "2606-07", "daily", ["novo@x.com"]), SentOrQueuedCorruptError);
  assert.equal(readFileSync(file, "utf8"), content, "arquivo corrompido fica intacto pra restauração");
});

test("REGRESSÃO (#14139): unblockOrphanedSentOrQueuedEmails com arquivo corrompido LANÇA (antes devolvia 0 em silêncio) e não escreve", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-corrupt-unblock-"));
  const file = sentOrQueuedFilePath(dir);
  writeFileSync(file, "{ lixo", "utf8");
  assert.throws(() => unblockOrphanedSentOrQueuedEmails(dir, "2606-07", ["a@x.com"]), SentOrQueuedCorruptError);
  assert.equal(readFileSync(file, "utf8"), "{ lixo");
});

test("#14139: arquivo válido segue lido normalmente (inclusive sem 'history', formato mínimo)", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-valid-"));
  writeFileSync(sentOrQueuedFilePath(dir), '{ "cycle": "2606-07", "emails": [" A@X.com"] }', "utf8");
  assert.deepEqual(loadSentOrQueuedEmails(dir), new Set(["a@x.com"]));
  appendSentOrQueuedEmails(dir, "2606-07", "daily", ["b@x.com"]);
  const parsed = JSON.parse(readFileSync(sentOrQueuedFilePath(dir), "utf8")) as SentOrQueuedFile;
  assert.deepEqual(parsed.emails, ["a@x.com", "b@x.com"]);
  assert.equal(parsed.history.length, 1);
});

test("REGRESSÃO (#14139): main() sem --dry-run com sent-or-queued.json corrompido aborta sem selecionar nem escrever nada", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-corrupt-main-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('real@x.com','Real',2,3,3,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();

  const segDir = clariceSegmentsDir("2606-07", dir);
  mkdirSync(segDir, { recursive: true });
  const file = sentOrQueuedFilePath(segDir);
  const content = '{ "cycle": "2606-07", "emails": ["real@x.com"'; // truncado: real@x.com JÁ foi escolhido
  writeFileSync(file, content, "utf8");

  await assert.rejects(
    withFakeBrevoFetch(() =>
      captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--data-root", dir])),
    ),
    SentOrQueuedCorruptError,
  );
  assert.equal(existsSync(resolve(segDir, "engajados.csv")), false, "nenhum CSV de seleção escrito");
  assert.equal(readFileSync(file, "utf8"), content, "sent-or-queued.json corrompido fica intacto");
});

test("excludeSentOrQueued: filtra por email normalizado (trim+lowercase), preserva ordem", () => {
  const rows = [{ email: "A@X.com " }, { email: "b@x.com" }, { email: "c@x.com" }];
  const out = excludeSentOrQueued(rows, new Set(["a@x.com"]));
  assert.deepEqual(out.map((r) => r.email), ["b@x.com", "c@x.com"]);
});

test("excludeSentOrQueued: Set vazio -> devolve rows sem filtrar", () => {
  const rows = [{ email: "a@x.com" }];
  assert.equal(excludeSentOrQueued(rows, new Set()), rows);
});

test("appendSentOrQueuedEmails: 1ª chamada cria o arquivo com emails normalizados + history", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-append-"));
  appendSentOrQueuedEmails(dir, "2606-07", "ramp-warm", ["B@X.com", "a@x.com"]);
  const parsed = JSON.parse(readFileSync(sentOrQueuedFilePath(dir), "utf8")) as SentOrQueuedFile;
  assert.equal(parsed.cycle, "2606-07");
  assert.deepEqual(parsed.emails, ["a@x.com", "b@x.com"]); // normalizado + ordenado
  assert.equal(parsed.history.length, 1);
  assert.equal(parsed.history[0].group, "ramp-warm");
  assert.equal(parsed.history[0].count, 2);
  assert.ok(parsed.history[0].at); // timestamp presente
});

test("appendSentOrQueuedEmails: chamadas subsequentes ACUMULAM (união, nunca substituem) e registram nova entrada de history", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-accum-"));
  appendSentOrQueuedEmails(dir, "2606-07", "ramp-warm", ["a@x.com"]);
  appendSentOrQueuedEmails(dir, "2606-07", "engajados", ["b@x.com", "a@x.com"]); // "a" repetido, não duplica
  const parsed = JSON.parse(readFileSync(sentOrQueuedFilePath(dir), "utf8")) as SentOrQueuedFile;
  assert.deepEqual(parsed.emails, ["a@x.com", "b@x.com"]);
  assert.equal(parsed.history.length, 2);
  assert.deepEqual(
    parsed.history.map((h) => [h.group, h.count]),
    [["ramp-warm", 1], ["engajados", 2]],
  );
});

test("appendSentOrQueuedEmails: cross-group — email selecionado por 'engajados' é excluído numa build subsequente de 'ramp-warm' (tracking CICLO-WIDE, não por-grupo)", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-crossgroup-"));
  appendSentOrQueuedEmails(dir, "2606-07", "engajados", ["shared@x.com"]);

  const rampWarmCandidates: SegmentRow[] = [
    row({ email: "shared@x.com", sends_count: 0, mv_bucket: "verified" }),
    row({ email: "fresh@x.com", sends_count: 0, mv_bucket: "verified" }),
  ];
  const sentOrQueued = loadSentOrQueuedEmails(dir);
  const universe = excludeSentOrQueued(rampWarmCandidates, sentOrQueued);
  const { manifestEntry, csv } = buildSegmentArtifact(universe, "ramp-warm", 0);
  assert.equal(manifestEntry.count, 1);
  assert.deepEqual(emailsOf(csv), ["fresh@x.com"]); // "shared@x.com" já contava como usado por 'engajados'
});

// #8038 — findOrphanedSentOrQueuedEmails / unblockOrphanedSentOrQueuedEmails
// (seleções presas em sent-or-queued.json cuja onda original nunca virou
// artefato vivo — nem foi importada no Brevo)

test("findOrphanedSentOrQueuedEmails: quem não aparece em NENHUM CSV vivo é órfão; quem aparece não é", () => {
  const sentOrQueued = new Set(["a@x.com", "b@x.com", "c@x.com"]);
  const currentlyReferenced = new Set(["b@x.com"]); // só b está em alguma onda viva
  assert.deepEqual(findOrphanedSentOrQueuedEmails(sentOrQueued, currentlyReferenced), ["a@x.com", "c@x.com"]);
});

test("findOrphanedSentOrQueuedEmails: comparação normalizada (trim+lowercase), mesmo padrão de excludeSentOrQueued", () => {
  const sentOrQueued = new Set(["A@X.com "]);
  const currentlyReferenced = new Set(["a@x.com"]); // mesma pessoa, já normalizada do lado da onda
  assert.deepEqual(findOrphanedSentOrQueuedEmails(sentOrQueued, currentlyReferenced), []);
});

test("findOrphanedSentOrQueuedEmails: nenhum sentOrQueued ou tudo referenciado -> lista vazia", () => {
  assert.deepEqual(findOrphanedSentOrQueuedEmails(new Set(), new Set()), []);
  assert.deepEqual(findOrphanedSentOrQueuedEmails(new Set(["a@x.com"]), new Set(["a@x.com"])), []);
});

test("unblockOrphanedSentOrQueuedEmails: remove só os emails órfãos, preserva o resto, registra history negativo", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-unblock-"));
  appendSentOrQueuedEmails(dir, "2608-09", "engajados", ["orfao1@x.com", "vivo@x.com", "orfao2@x.com"]);

  const removed = unblockOrphanedSentOrQueuedEmails(dir, "2608-09", ["orfao1@x.com", "orfao2@x.com"]);
  assert.equal(removed, 2);

  const parsed = JSON.parse(readFileSync(sentOrQueuedFilePath(dir), "utf8")) as SentOrQueuedFile;
  assert.deepEqual(parsed.emails, ["vivo@x.com"]);
  assert.equal(parsed.history.length, 2);
  assert.deepEqual(parsed.history[1], { group: "unblock-orphans", count: -2, at: parsed.history[1].at });
});

test("unblockOrphanedSentOrQueuedEmails: arquivo ausente -> 0 removido, não lança", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-unblock-missing-"));
  assert.equal(unblockOrphanedSentOrQueuedEmails(dir, "2608-09", ["a@x.com"]), 0);
});

test("unblockOrphanedSentOrQueuedEmails: nenhum dos orphanEmails está no arquivo -> 0 removido, arquivo intocado", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-unblock-noop-"));
  appendSentOrQueuedEmails(dir, "2608-09", "engajados", ["vivo@x.com"]);
  const before = readFileSync(sentOrQueuedFilePath(dir), "utf8");

  assert.equal(unblockOrphanedSentOrQueuedEmails(dir, "2608-09", ["nao-existe@x.com"]), 0);
  assert.equal(readFileSync(sentOrQueuedFilePath(dir), "utf8"), before, "0 removidos -> não reescreve o arquivo");
});

test("REGRESSÃO (#3227): rodar 'ramp-warm' 3x no mesmo ciclo (incidente 260710, cycle 2606-07) produz ZERO sobreposição entre as 3 seleções", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-incident-"));
  const cycle = "2606-07";

  // Universo fixo de 7 candidatos elegíveis a 'ramp-warm' (send_eligible=1,
  // sends_count=0, mv_bucket='verified') — mesma fila determinística
  // (cohortSendRank) que o incidente real reportou re-selecionar sem o guard.
  const universeAll: SegmentRow[] = Array.from({ length: 7 }, (_, i) =>
    row({ email: `contato${i + 1}@x.com`, sends_count: 0, mv_bucket: "verified", tier: 1 }),
  );

  function runInvocation(budget: number): string[] {
    const sentOrQueued = loadSentOrQueuedEmails(dir);
    const universe = excludeSentOrQueued(universeAll, sentOrQueued);
    const { manifestEntry, selected } = buildSegmentArtifact(universe, "ramp-warm", budget);
    const emails = selected.map((r) => r.email);
    appendSentOrQueuedEmails(dir, cycle, "ramp-warm", emails);
    return emails.slice(0, manifestEntry.count);
  }

  // 3 envios sucessivos (proporção do incidente real: 3 waves consumindo o
  // universo inteiro em vez de re-selecionar o topo da fila a cada vez).
  const wave1 = runInvocation(3);
  const wave2 = runInvocation(3);
  const wave3 = runInvocation(3); // só sobram 1 candidato após wave1+wave2 consumirem 6

  assert.equal(wave1.length, 3);
  assert.equal(wave2.length, 3);
  assert.equal(wave3.length, 1); // universo esgotado — não re-seleciona ninguém de wave1/wave2

  const allSelected = [...wave1, ...wave2, ...wave3];
  assert.equal(new Set(allSelected).size, allSelected.length, "zero sobreposição entre as 3 seleções");
  assert.deepEqual([...new Set(allSelected)].sort(), universeAll.map((r) => r.email).sort()); // cobre o universo inteiro, sem duplicar

  const tracked = JSON.parse(readFileSync(sentOrQueuedFilePath(dir), "utf8")) as SentOrQueuedFile;
  assert.equal(tracked.emails.length, 7);
  assert.equal(tracked.history.length, 3);
});

test("REGRESSÃO (#3227): --dry-run NÃO escreve sent-or-queued.json e não afeta builds reais subsequentes", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-soq-dryrun-"));
  const cycle = "2606-07";
  const universeAll: SegmentRow[] = Array.from({ length: 4 }, (_, i) =>
    row({ email: `dry${i + 1}@x.com`, sends_count: 0, mv_bucket: "verified", tier: 1 }),
  );

  // Simula uma invocação --dry-run: lê (vazio) + filtra + monta, mas NÃO chama
  // appendSentOrQueuedEmails (mesma responsabilidade de main() sob --dry-run).
  const sentOrQueued = loadSentOrQueuedEmails(dir);
  const universe = excludeSentOrQueued(universeAll, sentOrQueued);
  const { selected } = buildSegmentArtifact(universe, "ramp-warm", 2);
  assert.equal(selected.length, 2);
  assert.equal(existsSync(sentOrQueuedFilePath(dir)), false, "dry-run não deve criar sent-or-queued.json");

  // Um build REAL subsequente no mesmo diretório enxerga o universo completo
  // (o dry-run anterior não consumiu ninguém).
  const sentOrQueued2 = loadSentOrQueuedEmails(dir);
  assert.equal(sentOrQueued2.size, 0);
  const universe2 = excludeSentOrQueued(universeAll, sentOrQueued2);
  const { selected: selected2 } = buildSegmentArtifact(universe2, "ramp-warm", 4);
  assert.equal(selected2.length, 4); // todos os 4 — dry-run anterior não tirou ninguém da fila
});

test("main: --dry-run também não escreve sent-or-queued.json (integração)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-main-dryrun-"));
  const dbPath = resolve(dir, "store.db");
  // #4207 (generaliza #4176): segDir ISOLADO sob o tmpdir via --data-root,
  // nunca sob a raiz fixa de produção (CLARICE_BASE) — que pode ter
  // sent-or-queued.json de um --group REAL já rodado nesse ciclo em qualquer
  // máquina local, o que faria a asserção de ausência abaixo falhar por
  // motivo alheio ao dry-run sob teste.
  const segDir = clariceSegmentsDir("2606-07", dir);
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, sends_count, mv_bucket) VALUES ('warm@x.com','Warm',1,0,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();

  await withoutBrevoKey(() =>
    captureLogs(() =>
      main(["--cycle", "2606-07", "--db", dbPath, "--group", "ramp-warm", "--dry-run", "--data-root", dir]),
    ),
  );

  assert.equal(existsSync(sentOrQueuedFilePath(segDir)), false, "dry-run não deve escrever sent-or-queued.json");
});

// ---------------------------------------------------------------------------
// #5410 — main() com --group ramp-warm lê o cutoff persistido (novos-cutoff.json,
// escrito por clarice-novos-run.ts) e exclui a janela `novos` da seleção —
// integração ponta-a-ponta (store real + CLI), não só o predicado puro
// (coberto em test/clarice-segment.test.ts).
// ---------------------------------------------------------------------------

test("REGRESSÃO (#5410): main() --group ramp-warm exclui contato DENTRO da janela novos (cutoff lido de novos-cutoff.json); contato fora da janela continua selecionado", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-5410-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, sends_count, mv_bucket, created) VALUES " +
      "('pendente-novos@x.com','Pendente',5,0,'verified','2026-08-16T09:00:00Z')",
  ).run();
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, sends_count, mv_bucket, created) VALUES " +
      "('fila-fria@x.com','Fria',5,0,'verified','2026-01-01T09:00:00Z')",
  ).run();
  recomputeDerived(db);
  db.close();

  // Cutoff persistido — mesmo formato que `writeNovosCutoff` (clarice-novos-cutoff.ts) grava.
  writeFileSync(
    resolve(dir, "novos-cutoff.json"),
    JSON.stringify({ cutoffIso: "2026-08-14", recordedAt: "2026-08-16T11:00:00.000Z" }) + "\n",
  );

  const logs = await withFakeBrevoFetch(() =>
    captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "ramp-warm", "--data-root", dir])),
  );
  const out = JSON.parse(logs.join("\n"));
  assert.equal(out.selected, 1);
  assert.equal(out.cutoff_novos, "2026-08-14");

  const segDir = clariceSegmentsDir("2606-07", dir);
  const csv = readFileSync(resolve(segDir, "ramp-warm.csv"), "utf8");
  assert.deepEqual(emailsOf(csv), ["fila-fria@x.com"]);
});

test("main() --group ramp-warm SEM novos-cutoff.json (base sem nenhuma rodada de novos ainda) — comportamento pré-#5410, nada excluído por recência", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-5410-nocutoff-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, sends_count, mv_bucket, created) VALUES " +
      "('recente@x.com','Recente',5,0,'verified','2026-08-16T09:00:00Z')",
  ).run();
  recomputeDerived(db);
  db.close();

  const logs = await withFakeBrevoFetch(() =>
    captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "ramp-warm", "--data-root", dir])),
  );
  const out = JSON.parse(logs.join("\n"));
  assert.equal(out.selected, 1);
  assert.equal(out.cutoff_novos, null);
});

// ---------------------------------------------------------------------------
// #4347 — guard queued/sent (fetchCommittedCampaignListIds) wired em main()
// ---------------------------------------------------------------------------

async function withMockedExit<T>(
  fn: () => T | Promise<T>,
): Promise<{ result: T | undefined; exitCode: number | undefined; errors: string[] }> {
  const origExit = process.exit;
  const origErr = console.error;
  const errors: string[] = [];
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  let exitCode: number | undefined;
  // @ts-expect-error — stub de process.exit pra capturar sem matar o test runner
  process.exit = (code?: number) => {
    exitCode = code;
    throw Object.assign(new Error(`__mock_exit__:${code}`), { __mockExit: true });
  };
  let result: T | undefined;
  try {
    result = await fn();
  } catch (e) {
    if (!(e instanceof Error && (e as Error & { __mockExit?: boolean }).__mockExit)) throw e;
  } finally {
    process.exit = origExit;
    console.error = origErr;
  }
  return { result, exitCode, errors };
}

/** Mocka `BREVO_CLARICE_API_KEY` + `fetch` global com um handler custom —
 *  usado pra simular respostas específicas de `GET /emailCampaigns?status=X`. */
async function withBrevoFetch<T>(
  handler: (url: string) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const prevKey = process.env.BREVO_CLARICE_API_KEY;
  const prevFetch = globalThis.fetch;
  process.env.BREVO_CLARICE_API_KEY = "test-fake-key";
  globalThis.fetch = (async (url: string | URL) => handler(String(url))) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey !== undefined) process.env.BREVO_CLARICE_API_KEY = prevKey;
    else delete process.env.BREVO_CLARICE_API_KEY;
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

test("main: contato em lista com campanha 'queued' sai do grupo", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-committed-queued-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket, brevo_list_ids) VALUES ('committed@x.com','C',2,3,3,'verified','[\"68\"]')",
  ).run();
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket, brevo_list_ids) VALUES ('fresh@x.com','F',2,3,3,'verified','[\"99\"]')",
  ).run();
  recomputeDerived(db);
  db.close();

  const logs = await withBrevoFetch(
    (url) => {
      if (url.includes("status=queued")) return jsonResponse({ campaigns: [{ id: 1, recipients: { lists: [68] } }] });
      return jsonResponse({ campaigns: [] });
    },
    () => captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--dry-run", "--data-root", dir])),
  );
  const out = JSON.parse(logs.join("\n"));
  assert.equal(out.selected, 1);
  assert.equal(out.already_committed_brevo, 1);
});

test("main: contato em lista com campanha 'sent' sai do grupo mesmo com sends_count=0 no store (defasagem do sync)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-committed-sent-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  // ramp-warm: elegível, sends_count=0 (a defasagem real do incidente #3682 —
  // o contato JÁ recebeu, mas o sync do Brevo, 1×/dia, ainda não propagou o
  // incremento de sends_count). Sem o guard queued/sent, este contato
  // reapareceria em 'ramp-warm' e seria re-enviado.
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, sends_count, mv_bucket, brevo_list_ids) VALUES ('ja-enviado-defasado@x.com','D',1,0,'verified','[\"70\"]')",
  ).run();
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, sends_count, mv_bucket, brevo_list_ids) VALUES ('fresh@x.com','F',1,0,'verified','[\"99\"]')",
  ).run();
  recomputeDerived(db);
  db.close();

  const logs = await withBrevoFetch(
    (url) => {
      if (url.includes("status=sent")) return jsonResponse({ campaigns: [{ id: 2, recipients: { lists: [70] } }] });
      return jsonResponse({ campaigns: [] });
    },
    () => captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "ramp-warm", "--dry-run", "--data-root", dir])),
  );
  const out = JSON.parse(logs.join("\n"));
  assert.equal(out.selected, 1);
  assert.equal(out.already_committed_brevo, 1);
});

test("main: falha na consulta de campanhas comprometidas ABORTA a escrita real (nunca prossegue silenciosamente)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-committed-failure-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('a@x.com','A',2,3,3,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();
  const segDir = clariceSegmentsDir("2606-07", dir);

  const { exitCode } = await withBrevoFetch(
    () => { throw new Error("network down"); },
    () =>
      withMockedExit(() =>
        main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--data-root", dir]), // SEM --dry-run
      ),
  );
  assert.equal(exitCode, 1);
  assert.equal(existsSync(resolve(segDir, "engajados.csv")), false, "nada deve ser escrito quando a checagem falha em modo de escrita real");
});

test("main: falha na consulta de campanhas comprometidas PROSSEGUE (com aviso) em --dry-run", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-committed-failure-dryrun-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('a@x.com','A',2,3,3,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();

  const { exitCode, result } = await withBrevoFetch(
    () => { throw new Error("network down"); },
    () =>
      withMockedExit(() =>
        captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--dry-run", "--data-root", dir])),
      ),
  );
  assert.equal(exitCode, undefined, "dry-run não deve abortar por falha na consulta");
  const out = JSON.parse((result ?? []).join("\n"));
  assert.equal(out.selected, 1);
});

// ---------------------------------------------------------------------------
// #4347 D13 — teto de tamanho da rodada `novos`
// ---------------------------------------------------------------------------

test("checkRoundSizeCap: dentro do teto passa", () => {
  assert.deepEqual(checkRoundSizeCap(NOVOS_ROUND_SIZE_CAP, NOVOS_ROUND_SIZE_CAP, false), { ok: true });
});

test("checkRoundSizeCap: acima do teto sem --force aborta", () => {
  const result = checkRoundSizeCap(NOVOS_ROUND_SIZE_CAP + 1, NOVOS_ROUND_SIZE_CAP, false);
  assert.equal(result.ok, false);
});

test("checkRoundSizeCap: acima do teto COM --force passa", () => {
  assert.deepEqual(checkRoundSizeCap(NOVOS_ROUND_SIZE_CAP + 1, NOVOS_ROUND_SIZE_CAP, true), { ok: true });
});

function insertNovosRows(db: ReturnType<typeof openClariceDb>, count: number): void {
  for (let i = 0; i < count; i++) {
    db.prepare(
      `INSERT INTO clarice_users (email, name, tier, cohort, status, created, sends_count, mv_bucket)
       VALUES (?, ?, 1, 'assinantes-ativos', 'active', '2026-07-15T00:00:00Z', 0, NULL)`,
    ).run(`novo${i}@x.com`, `Novo ${i}`);
  }
}

test("REGRESSÃO (#4347): grupo 'novos' com 0 contatos elegíveis é uma RODADA VAZIA (exit 0), não um erro — outros 3 grupos continuam exit 1", async () => {
  // Store NÃO vazio (senão cai no guard anterior "store vazio", genérico a
  // qualquer grupo) — mas nenhum contato bate o predicado de 'novos' (created
  // antes do --since). Isola o branch sob teste: manifestEntry.count === 0,
  // não rows.length === 0.
  const dirNovos = mkdtempSync(resolve(tmpdir(), "bseg-novos-empty-"));
  const dbNovos = resolve(dirNovos, "store.db");
  const db1 = openClariceDb(dbNovos);
  db1.prepare(
    `INSERT INTO clarice_users (email, name, tier, cohort, status, created, sends_count, mv_bucket)
     VALUES ('velho@x.com', 'Velho', 1, 'assinantes-ativos', 'active', '2026-06-01T00:00:00Z', 0, NULL)`,
  ).run();
  recomputeDerived(db1);
  db1.close();

  const { exitCode: exitNovos, result: logsNovos } = await withoutBrevoKey(() =>
    withMockedExit(() =>
      captureLogs(() =>
        main(["--cycle", "2606-07", "--db", dbNovos, "--group", "novos", "--since", "2026-07-01", "--dry-run", "--data-root", dirNovos]),
      ),
    ),
  );
  assert.equal(exitNovos, undefined, "grupo 'novos' vazio NÃO deve chamar process.exit — é uma rodada válida, não erro");
  const outNovos = JSON.parse((logsNovos ?? []).join("\n"));
  assert.equal(outNovos.selected, 0);
  assert.equal(outNovos.group, "novos");

  // Mesmo cenário (store sem candidatos), mas grupo 'engajados' — continua
  // sinalizando erro (exit 1): 0 contatos ali É tipicamente sintoma de bug
  // (predicado errado, store vazio), diferente de 'novos' (dia calmo é normal).
  const dirEng = mkdtempSync(resolve(tmpdir(), "bseg-engajados-empty-"));
  const dbEng = resolve(dirEng, "store.db");
  const db2 = openClariceDb(dbEng);
  // sends_count=0 nunca bate isEngajados (exige sends_count>0) — store
  // não-vazio, mas 0 contatos no grupo 'engajados' especificamente.
  db2.prepare(
    "INSERT INTO clarice_users (email, name, tier, sends_count, opens_count) VALUES ('fresh@x.com','Fresh',2,0,0)",
  ).run();
  recomputeDerived(db2);
  db2.close();

  const { exitCode: exitEng } = await withoutBrevoKey(() =>
    withMockedExit(() => main(["--cycle", "2606-07", "--db", dbEng, "--group", "engajados", "--dry-run", "--data-root", dirEng])),
  );
  assert.equal(exitEng, 1, "outros grupos continuam tratando 0 contatos como erro (comportamento pré-existente, sem regressão)");
});

test("main: --group novos requer --since (aborta sem ele)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-novos-noSince-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  insertNovosRows(db, 1);
  recomputeDerived(db);
  db.close();

  const { exitCode } = await withoutBrevoKey(() =>
    withMockedExit(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "novos", "--dry-run", "--data-root", dir])),
  );
  assert.equal(exitCode, 1);
});

test("REGRESSÃO (#4347 D13, atualizado #5922): 501 contatos no grupo 'novos' AUTO-FATIA (topo 500 + deferred_by_cap); 500 passa; --force com 501 envia tudo", async () => {
  const dirOver = mkdtempSync(resolve(tmpdir(), "bseg-novos-cap-over-"));
  const dbOver = resolve(dirOver, "store.db");
  const db1 = openClariceDb(dbOver);
  insertNovosRows(db1, NOVOS_ROUND_SIZE_CAP + 1);
  recomputeDerived(db1);
  db1.close();
  const segDirOver = clariceSegmentsDir("2606-07", dirOver);

  // #5922 item 6: sem --force NÃO aborta mais — fatia pro topo do cap e
  // escreve normalmente, com deferred_by_cap no summary.
  const logsOver = await withBrevoFetch(
    () => jsonResponse({ campaigns: [] }), // nenhuma campanha comprometida — isola o teste no teto D13
    () =>
      captureLogs(() =>
        main([
          "--cycle", "2606-07", "--db", dbOver, "--group", "novos", "--since", "2026-07-01", "--data-root", dirOver,
        ]), // SEM --dry-run: prova que o artefato fatiado é escrito de verdade
      ),
  );
  const outOver = JSON.parse(logsOver.find((l) => l.startsWith("{")) ?? "{}") as Record<string, unknown>;
  assert.equal(outOver.selected, NOVOS_ROUND_SIZE_CAP, `seleção fatiada pro topo do teto (logs: ${JSON.stringify(logsOver).slice(0, 600)})`);
  assert.equal(outOver.deferred_by_cap, 1, "excedente registrado pra auditoria");
  const csvOver = readFileSync(resolve(segDirOver, "novos.csv"), "utf-8");
  assert.equal(csvOver.trim().split(/\r?\n/).length - 1, NOVOS_ROUND_SIZE_CAP, "CSV tem exatamente o topo do cap");
  const manifestOver = JSON.parse(readFileSync(resolve(segDirOver, "novos-manifest.json"), "utf-8")) as Array<{ count?: number }>;
  assert.equal(Array.isArray(manifestOver) ? manifestOver[0]?.count : undefined, NOVOS_ROUND_SIZE_CAP, "manifest reflete a seleção fatiada");
  // (O aviso ✂️ do fatiamento vai a console.error — fora do captureLogs, que
  // é stdout-only; o registro durável da auditoria é o deferred_by_cap acima.)

  // --force destrava pro outro lado: 501 inteiros passam
  const dirForce = mkdtempSync(resolve(tmpdir(), "bseg-novos-cap-force-"));
  const dbForce = resolve(dirForce, "store.db");
  const db2 = openClariceDb(dbForce);
  insertNovosRows(db2, NOVOS_ROUND_SIZE_CAP + 1);
  recomputeDerived(db2);
  db2.close();
  const logsForce = await withoutBrevoKey(() =>
    captureLogs(() =>
      main([
        "--cycle", "2606-07", "--db", dbForce, "--group", "novos", "--since", "2026-07-01", "--force",
        "--dry-run", "--data-root", dirForce,
      ]),
    ),
  );
  const outForce = JSON.parse(logsForce.join("\n"));
  assert.equal(outForce.selected, NOVOS_ROUND_SIZE_CAP + 1);

  // 500 (exatamente o teto) passa sem --force
  const dirAt = mkdtempSync(resolve(tmpdir(), "bseg-novos-cap-at-"));
  const dbAt = resolve(dirAt, "store.db");
  const db3 = openClariceDb(dbAt);
  insertNovosRows(db3, NOVOS_ROUND_SIZE_CAP);
  recomputeDerived(db3);
  db3.close();
  const logsAt = await withoutBrevoKey(() =>
    captureLogs(() =>
      main(["--cycle", "2606-07", "--db", dbAt, "--group", "novos", "--since", "2026-07-01", "--dry-run", "--data-root", dirAt]),
    ),
  );
  const outAt = JSON.parse(logsAt.join("\n"));
  assert.equal(outAt.selected, NOVOS_ROUND_SIZE_CAP);
});

// ---------------------------------------------------------------------------
// REGRESSÃO (#5169, review da PR #5174): guard de monotonicidade de recência
// — cobertura CLI-level, não só das funções puras (`compareContactRecency`/
// `assertRecencySelectionMonotonic`/`checkRecencyMonotonic` já têm testes
// próprios em clarice-segment.test.ts/aqui embaixo). `def.segment` correto
// nunca produz uma violação de verdade (é uma tautologia sob operação
// normal, ver docstring de `buildSegmentArtifact`) — os testes abaixo
// monkey-patcham temporariamente `NAMED_GROUPS["ramp-warm"].segment` (objeto
// mutável, não congelado) pra simular EXATAMENTE a regressão que o guard
// existe pra pegar (ordenação quebrada), e provam que `main()` de fato trava
// nesse cenário — sem isso, um bug futuro na fiação de `main()` (variável
// errada, condição invertida, exit removido) passaria pela suíte inteira
// sem ser pego, mesmo com as funções puras 100% corretas.
// ---------------------------------------------------------------------------

test("REGRESSÃO (#5169): main() com --group ramp-warm ABORTA (exit 1, nada escrito) quando a ordenação viola monotonicidade de recência", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-recency-abort-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    `INSERT INTO clarice_users (email, name, cohort, created, sends_count, mv_bucket)
     VALUES ('aaa-mais-antigo@x.com', 'Antigo', 'leads-2022h1', '2022-01-15T00:00:00Z', 0, 'verified')`,
  ).run();
  db.prepare(
    `INSERT INTO clarice_users (email, name, cohort, created, sends_count, mv_bucket)
     VALUES ('zzz-mais-novo@x.com', 'Novo', 'leads-2023h2', '2023-08-01T00:00:00Z', 0, 'verified')`,
  ).run();
  recomputeDerived(db);
  db.close();
  const segDir = clariceSegmentsDir("2606-07", dir);

  // Ordem CORRETA (compareContactRecency) seria [zzz-mais-novo, aaa-mais-antigo]
  // — o patch abaixo devolve o OPOSTO (alfabético, aaa antes de zzz), a mesma
  // classe de bug que #5169 corrigiu (desempate errado dentro do predicado
  // de 1º envio).
  const originalSegment = NAMED_GROUPS["ramp-warm"].segment;
  NAMED_GROUPS["ramp-warm"].segment = (rows) => [...rows].sort((a, b) => a.email.localeCompare(b.email));
  try {
    const { exitCode, errors } = await withFakeBrevoFetch(() =>
      withMockedExit(() =>
        main(["--cycle", "2606-07", "--db", dbPath, "--group", "ramp-warm", "--budget", "1", "--data-root", dir]),
      ),
    );
    assert.equal(exitCode, 1, "violação de recência sem --force deve abortar");
    assert.ok(
      errors.some((e) => /monotonicidade de rec[êe]ncia/i.test(e)),
      `esperava erro de monotonicidade, recebeu: ${JSON.stringify(errors)}`,
    );
    assert.equal(existsSync(resolve(segDir, "ramp-warm.csv")), false, "nada deve ser escrito quando a violação abortar");
    assert.equal(existsSync(resolve(segDir, "ramp-warm-manifest.json")), false);
  } finally {
    NAMED_GROUPS["ramp-warm"].segment = originalSegment;
  }
});

test("REGRESSÃO (#5169): main() com --group ramp-warm + --force DESTRAVA a violação, loga aviso (não silencia) e registra recency_violations_forced no summary", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-recency-force-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  db.prepare(
    `INSERT INTO clarice_users (email, name, cohort, created, sends_count, mv_bucket)
     VALUES ('aaa-mais-antigo@x.com', 'Antigo', 'leads-2022h1', '2022-01-15T00:00:00Z', 0, 'verified')`,
  ).run();
  db.prepare(
    `INSERT INTO clarice_users (email, name, cohort, created, sends_count, mv_bucket)
     VALUES ('zzz-mais-novo@x.com', 'Novo', 'leads-2023h2', '2023-08-01T00:00:00Z', 0, 'verified')`,
  ).run();
  recomputeDerived(db);
  db.close();

  const originalSegment = NAMED_GROUPS["ramp-warm"].segment;
  NAMED_GROUPS["ramp-warm"].segment = (rows) => [...rows].sort((a, b) => a.email.localeCompare(b.email));
  try {
    const { exitCode, errors, result: logs } = await withFakeBrevoFetch(() =>
      withMockedExit(() =>
        captureLogs(() =>
          main([
            "--cycle", "2606-07", "--db", dbPath, "--group", "ramp-warm", "--budget", "1", "--force",
            "--dry-run", "--data-root", dir,
          ]),
        ),
      ),
    );
    assert.equal(exitCode, undefined, "--force deve destravar — sem exit 1");
    assert.ok(
      errors.some((e) => /monotonicidade de rec[êe]ncia/i.test(e) && /--force/.test(e)),
      `esperava AVISO (não silêncio) sobre a violação forçada, recebeu: ${JSON.stringify(errors)}`,
    );
    const summary = JSON.parse((logs ?? []).join("\n"));
    assert.equal(summary.selected, 1);
    assert.equal(summary.recency_violations_forced, 1, "auditoria: --force não pode apagar o rastro da violação");
  } finally {
    NAMED_GROUPS["ramp-warm"].segment = originalSegment;
  }
});

// ---------------------------------------------------------------------------
// checkRecencyMonotonic — pura (mesmo padrão de checkRoundSizeCap)
// ---------------------------------------------------------------------------

test("checkRecencyMonotonic: sem violações → ok:true, forced:false, independente de --force", () => {
  assert.deepEqual(checkRecencyMonotonic([], false), { ok: true, forced: false, violationCount: 0 });
  assert.deepEqual(checkRecencyMonotonic([], true), { ok: true, forced: false, violationCount: 0 });
});

test("checkRecencyMonotonic: com violações e force=false → ok:false, mensagem descreve o caso concreto", () => {
  const violations = [
    {
      selectedEmail: "antigo@x.com",
      selectedCohort: "leads-2022h1",
      selectedCreated: "2022-01-15T00:00:00Z",
      excludedEmail: "novo@x.com",
      excludedCohort: "leads-2023h2",
      excludedCreated: "2023-08-01T00:00:00Z",
    },
  ];
  const result = checkRecencyMonotonic(violations, false);
  assert.equal(result.ok, false);
  assert.equal(result.forced, false);
  assert.equal(result.violationCount, 1);
  assert.match(result.message!, /antigo@x\.com/);
  assert.match(result.message!, /novo@x\.com/);
});

test("checkRecencyMonotonic: com violações e force=true → ok:true, forced:true (destrava, mas nunca em silêncio — message continua presente)", () => {
  const violations = [
    {
      selectedEmail: "antigo@x.com",
      selectedCohort: "leads-2022h1",
      selectedCreated: "2022-01-15T00:00:00Z",
      excludedEmail: "novo@x.com",
      excludedCohort: "leads-2023h2",
      excludedCreated: "2023-08-01T00:00:00Z",
    },
  ];
  const result = checkRecencyMonotonic(violations, true);
  assert.equal(result.ok, true);
  assert.equal(result.forced, true);
  assert.equal(result.violationCount, 1);
  assert.ok(result.message, "message continua presente mesmo destravado — nunca silencia a violação");
});

// ---------------------------------------------------------------------------
// checkCorruptedNames (#5214 item 1) — pura, mesmo padrão de
// checkRoundSizeCap/checkRecencyMonotonic acima, mas NUNCA bloqueia (só sinaliza)
// ---------------------------------------------------------------------------

test("checkCorruptedNames: onda sem contato corrompido → count 0, sem message", () => {
  const selected = [
    row({ email: "a@x.com", name: "Ana Costa" }),
    row({ email: "b@x.com", name: "Bruno Lima" }),
  ];
  const result = checkCorruptedNames(selected);
  assert.deepEqual(result, { count: 0, emails: [] });
});

test("checkCorruptedNames: onda com contato de nome corrompido → count>0, emails listados, message não-vazia", () => {
  const selected = [
    row({ email: "ok@x.com", name: "Ana Costa" }),
    row({ email: "gonçalo@x.com", name: "Gon�alo Teste" }),
  ];
  const result = checkCorruptedNames(selected);
  assert.equal(result.count, 1);
  assert.deepEqual(result.emails, ["gonçalo@x.com"]);
  assert.match(result.message!, /gonçalo@x\.com/);
  assert.match(result.message!, /não bloqueia/i);
});

test("checkCorruptedNames: name null nunca conta como corrompido (só U+FFFD conta)", () => {
  const selected = [row({ email: "sem-nome@x.com", name: null })];
  assert.deepEqual(checkCorruptedNames(selected), { count: 0, emails: [] });
});

test(`checkCorruptedNames: acima de ${CORRUPTED_NAME_EMAIL_LIST_CAP} afetados → message omite a lista, mas count/emails do resultado continuam completos`, () => {
  const selected = Array.from({ length: CORRUPTED_NAME_EMAIL_LIST_CAP + 1 }, (_, i) =>
    row({ email: `corrompido${i}@x.com`, name: `Nome� ${i}` }),
  );
  const result = checkCorruptedNames(selected);
  assert.equal(result.count, CORRUPTED_NAME_EMAIL_LIST_CAP + 1);
  assert.equal(result.emails.length, CORRUPTED_NAME_EMAIL_LIST_CAP + 1, "o array completo NUNCA é truncado — só a MENSAGEM omite a lista");
  assert.doesNotMatch(result.message!, /corrompido0@x\.com/, "acima do cap, a mensagem não deve listar e-mails individuais");
  assert.match(result.message!, new RegExp(`${CORRUPTED_NAME_EMAIL_LIST_CAP + 1} e-mails`));
});

test("REGRESSÃO (#5214): main() com contato de nome corrompido loga warning (não bloqueia) e registra corrupted_names no summary", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-corrupted-name-"));
  const dbPath = resolve(dir, "store.db");
  const segDir = clariceSegmentsDir("2606-07", dir);
  const db = openClariceDb(dbPath);
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket) VALUES ('eng@x.com','Gon�alo',2,3,3,'verified')",
  ).run();
  recomputeDerived(db);
  db.close();

  const { errors, result: logs } = await withFakeBrevoFetch(() =>
    withMockedExit(() =>
      captureLogs(() =>
        main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--data-root", dir]),
      ),
    ),
  );
  assert.ok(
    errors.some((e) => /nome corrompido/i.test(e) && /e\*\*\*@x\.com/.test(e) && !e.includes("eng@x.com")),
    `esperava warning de nome corrompido mencionando o endereço mascarado, recebeu: ${JSON.stringify(errors)}`,
  );
  const summary = JSON.parse((logs ?? []).join("\n"));
  assert.equal(summary.selected, 1, "warning é não-bloqueante — o contato ainda é selecionado normalmente");
  assert.equal(summary.corrupted_names, 1);
  assert.equal(
    existsSync(resolve(segDir, "engajados.csv")),
    true,
    "CSV é escrito normalmente — a sinalização nunca impede a escrita",
  );
  // O CSV de transporte em si continua sanitizado (firstName já remove o
  // U+FFFD antes do Papa.unparse, #5199/#5200) — a sinalização é SÓ o aviso
  // no stderr/summary, não uma mudança no conteúdo do CSV.
  const csvContent = readFileSync(resolve(segDir, "engajados.csv"), "utf8");
  assert.doesNotMatch(csvContent, /�/, "o CSV de transporte continua sanitizado, como já garantido por #5200");
});

// ---------------------------------------------------------------------------
// Regressão 260731: o guard de campanha comprometida (#4347 Etapa 2c) era
// aplicado com escopo `committed` (queued ∪ sent) aos QUATRO grupos nomeados.
// Isso zerava `engajados` e `reativacao` por CONSTRUÇÃO: os dois exigem
// `sends_count > 0` no predicado, e quem já recebeu está necessariamente em
// alguma lista com campanha `sent` — predicado e guard se anulavam. Medido em
// produção nesse dia: 15.123 de 15.123 engajados excluídos, 0 deles por
// campanha agendada. Ver `CommittedGuardScope` em clarice-segment.ts.
// ---------------------------------------------------------------------------

test("guardScope: grupos de RE-envio excluem só campanha agendada; 1º envio exclui queued∪sent", () => {
  // Se alguém devolver "committed" a engajados/reativacao, os dois grupos
  // voltam a sair sempre vazios — é essa troca que este teste trava.
  assert.equal(NAMED_GROUPS.engajados.guardScope, "queued");
  assert.equal(NAMED_GROUPS.reativacao.guardScope, "queued");
  assert.equal(NAMED_GROUPS["ramp-warm"].guardScope, "committed");
  assert.equal(NAMED_GROUPS.novos.guardScope, "committed");
});

test("guard de re-envio: engajado em lista com campanha JÁ ENVIADA sobrevive; em lista AGENDADA, não", () => {
  // Mesma forma do caso real: contato que já recebeu (por isso está numa lista
  // "sent") e é justamente o alvo de um envio de retenção.
  const engajado = { email: "a@x.com", brevo_list_ids: JSON.stringify(["84", "85"]) };
  const agendado = { email: "b@x.com", brevo_list_ids: JSON.stringify(["99"]) };
  const rows = [engajado, agendado];

  // Escopo "queued" (o que engajados/reativacao usam): só a lista 99 está
  // comprometida por campanha agendada — o engajado passa.
  const soQueued = excludeCommittedToQueuedCampaigns(rows, new Set(["99"]));
  assert.deepEqual(soQueued.map((r) => r.email), ["a@x.com"]);

  // Escopo "committed" (o que ramp-warm/novos usam): as listas já enviadas
  // entram no Set e o engajado é excluído — correto para 1º envio, e é
  // exatamente o que zerava o grupo de retenção antes desta correção.
  const committed = excludeCommittedToQueuedCampaigns(rows, new Set(["84", "85", "99"]));
  assert.deepEqual(committed.map((r) => r.email), []);
});

/**
 * Os dois testes acima travam a TABELA (`guardScope` por grupo) e a FUNÇÃO PURA
 * (`excludeCommittedToQueuedCampaigns`), mas nenhum exercita o `if` de `main()`
 * que LIGA as duas. Verificado por mutação: revertendo só aquele branch para
 * `fetchCommittedCampaignListIds(apiKey)` incondicional — o bug de volta, com a
 * tabela intacta — os 35 testes continuavam passando. Os dois testes abaixo
 * fecham esse buraco: mockam `status=sent` NÃO-VAZIO (o caso que zerava os
 * grupos) e passam por `main()` de verdade.
 */
test("REGRESSÃO main(): engajado em lista com campanha 'sent' SOBREVIVE (o guard de re-envio ignora `sent`)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-reenvio-sent-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  // Engajado real: já recebeu (sends_count>0 ⇒ está numa lista `sent`) e abriu.
  // É exatamente esse contato que o escopo "committed" excluía por construção.
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket, brevo_list_ids) VALUES ('engajado-em-sent@x.com','E',2,3,3,'verified','[\"70\"]')",
  ).run();
  recomputeDerived(db);
  db.close();

  const logs = await withBrevoFetch(
    (url) => {
      // A lista 70 tem campanha JÁ ENVIADA; nada agendado.
      if (url.includes("status=sent")) return jsonResponse({ campaigns: [{ id: 2, recipients: { lists: [70] } }] });
      return jsonResponse({ campaigns: [] });
    },
    () => captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "engajados", "--dry-run", "--data-root", dir])),
  );
  const out = JSON.parse(logs.join("\n"));
  // Com o bug (escopo "committed" em engajados), `selected` seria 0.
  assert.equal(out.selected, 1);
  // O campo só entra no summary quando há exclusão — ausente equivale a zero.
  assert.equal(out.already_committed_brevo ?? 0, 0);
});

test("REGRESSÃO main(): 'reativacao' também ignora `sent` — mas continua excluindo campanha AGENDADA", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-reativacao-scope-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  // `reativacao`: recebeu e NUNCA abriu (opens_count=0). brevo_modified_at
  // populado (#4688: hasMeasuredOpens) — simula contato JÁ sincronizado pela
  // Brevo, opens_count=0 é medição real, não o DEFAULT 0 de nunca-sincronizado.
  // `sends_count=1` (não 3, #5041): reativacao é o 1º re-tentativa de um
  // não-abridor — sends_count>=2 com opens=0 agora dispara o SUNSET
  // permanente (`shouldSunsetNonOpener`, decisão do editor #4705, ligado em
  // classifyEligibility). Este teste verifica o guard de campanha
  // sent/queued, não o sunset — 1 envio prévio mantém o contato elegível pra
  // reativacao sem cruzar o limiar de sunset, preservando o que o teste de
  // fato exercita.
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket, brevo_list_ids, brevo_modified_at) VALUES ('nao-abriu-em-sent@x.com','N',2,0,1,'verified','[\"70\"]','2026-06-01T00:00:00Z')",
  ).run();
  // Mesmo perfil, mas numa lista com campanha AGENDADA — esse tem de sair,
  // senão duplicaria o envio (desfazer exigiria cancelar/recriar via
  // API/painel, #4935 — não é gratuito).
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket, brevo_list_ids, brevo_modified_at) VALUES ('nao-abriu-em-queued@x.com','Q',2,0,1,'verified','[\"71\"]','2026-06-01T00:00:00Z')",
  ).run();
  recomputeDerived(db);
  db.close();

  const logs = await withBrevoFetch(
    (url) => {
      if (url.includes("status=sent")) return jsonResponse({ campaigns: [{ id: 2, recipients: { lists: [70] } }] });
      if (url.includes("status=queued")) return jsonResponse({ campaigns: [{ id: 3, recipients: { lists: [71] } }] });
      return jsonResponse({ campaigns: [] });
    },
    () => captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "reativacao", "--dry-run", "--data-root", dir])),
  );
  const out = JSON.parse(logs.join("\n"));
  // Sobra só o de lista `sent`; o de lista `queued` foi excluído.
  assert.equal(out.selected, 1);
  assert.equal(out.already_committed_brevo, 1);
});

test("REGRESSÃO main(): 'reativacao' sobrevive a sends_count=1 (1ª retentativa), mas sends_count=2 é cortado por SUNSET (#5041) — interação não documentada antes deste teste", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "bseg-reativacao-sunset-"));
  const dbPath = resolve(dir, "store.db");
  const db = openClariceDb(dbPath);
  // `reativacao` exige sends_count>0 && opens_count===0 (isReativacao,
  // clarice-segment.ts). `shouldSunsetNonOpener` (clarice-envio-policy.ts,
  // ligado em classifyEligibility por #5041) corta send_eligible=false pra
  // sends_count>=2 && opens_count<=0 — as duas populações se sobrepõem
  // inteiramente a partir de sends_count=2. Sem este teste, a interação
  // ficava implícita e só um regen de fixture (#5041 self-review, PR #5044)
  // a revelou.
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket, brevo_modified_at) VALUES ('primeira-tentativa@x.com','P',2,0,1,'verified','2026-06-01T00:00:00Z')",
  ).run();
  db.prepare(
    "INSERT INTO clarice_users (email, name, tier, opens_count, sends_count, mv_bucket, brevo_modified_at) VALUES ('sunset-permanente@x.com','S',2,0,2,'verified','2026-06-01T00:00:00Z')",
  ).run();
  recomputeDerived(db);
  db.close();

  const logs = await withBrevoFetch(
    () => jsonResponse({ campaigns: [] }),
    () => captureLogs(() => main(["--cycle", "2606-07", "--db", dbPath, "--group", "reativacao", "--dry-run", "--data-root", dir])),
  );
  const out = JSON.parse(logs.join("\n"));
  // Só o de sends_count=1 sobrevive — o de sends_count=2 foi permanentemente
  // desqualificado por sunset ANTES de chegar ao predicado de reativacao.
  assert.equal(out.selected, 1);
});
