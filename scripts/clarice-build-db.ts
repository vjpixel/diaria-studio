#!/usr/bin/env node
/**
 * clarice-build-db.ts — (re)constrói o store único de usuários da Clarice (#2647).
 *
 * Consolida num SQLite (keyed por email) o que hoje está fragmentado e lossy:
 *   1. Stripe  → base completa (cohorts nomeados, #2857 fase C) + 5 campos
 *      mantidos + cohort, via `buildUniverse()` do merge (preserva sinal que
 *      os CSVs de cohort descartam; cohort escrito DIRETO — o merge tem o
 *      contexto completo do Stripe que este store não persiste).
 *   2. MV      → ingere os `mv-export-*-{verified,rejected,unknown}.csv` de cada
 *      ciclo `{conteúdo}-{envio}/` (result, code, quality, bucket, ciclo).
 *   3. Brevo   → engajamento/supressão (opens, clicks, bounces, unsub). Sync ao
 *      vivo é follow-up (rate-limited, MCP top-level) — ver nota abaixo.
 *   4. Optin   → flag manual da tabela `priority_optin` (CLI `clarice-optin.ts`).
 * Por fim recomputa `priority_points` + `send_eligible` + `ineligible_reason`.
 *
 * Idempotente: re-rodar refaz Stripe+MV e recomputa derivados; a tabela
 * `priority_optin` (manual) e as colunas Brevo já sincronizadas são preservadas
 * (upserts cirúrgicos por bloco de colunas, nunca um DELETE geral).
 *
 * Lista de esquecimento (LGPD, #13573): o ledger `data/clarice-subscribers/forget-requests.jsonl`
 * (`DEFAULT_FORGET_LEDGER_PATH`, ou `--forget-ledger`)
 * é importado pra tabela `forget_requests` antes do Stripe; e-mail nela não
 * tem nome/ids/cohort/MV regravados (ver `lib/clarice-forget.ts`).
 *
 * Uso:
 *   npx tsx scripts/clarice-build-db.ts [--db <path>] [--data-dir <path>] [--forget-ledger <path>]
 *
 * Stdout: JSON summary. Stderr: progresso.
 */

import { readdirSync, statSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import Papa from "papaparse";
import { buildUniverse } from "./merge-clarice-subscribers.ts";
import { classifyResult } from "./verify-emails-mv.ts";
import { getArg, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { isValidCycle } from "./lib/clarice-paths.ts";
import {
  openClariceDb,
  recomputeDerived,
  isTestAccount,
  makeForgetMatcher,
  minimizeForgottenRows,
  DEFAULT_DB_PATH,
  type CsvBackfillIndex,
} from "./lib/clarice-db.ts";
import { DEFAULT_FORGET_LEDGER_PATH, importForgetLedger } from "./lib/clarice-forget.ts";
import { loadForgetGuard } from "./lib/lgpd-forget-ledger.ts";
refuseDryRunEntrypoint(import.meta.url, "clarice-build-db.ts"); // #17821

const ROOT = resolve(import.meta.dirname, "..");
const DATA_DIR = resolve(ROOT, "data/clarice-subscribers");

/** Forma de um diretório de ciclo (validação semântica via isValidCycle). */
const CYCLE_FORMAT_RE = /^\d{4}-\d{2}$/;
/** Bucket MV implícito no sufixo do arquivo. */
const MV_FILE_RE = /^mv-export-.*-(verified|rejected|unknown)\.csv$/;

function isoOrNull(d: Date | null): string | null {
  return d ? d.toISOString() : null;
}

// ---------------------------------------------------------------------------
// Stripe → upsert identidade + 5 campos + cohort (#2857 fase C — cutover)
// ---------------------------------------------------------------------------

function ingestStripe(
  db: ReturnType<typeof openClariceDb>,
  dataDir: string,
  now: Date,
): {
  kept: number;
  disputed: number;
  excluded_audit_only: number;
  test_accounts_excluded: number;
  /** #13573: linhas do export puladas por estarem na lista de esquecimento (LGPD). */
  forgotten_skipped: number;
  skipped_files: string[];
  /**
   * Índice email→created (#2873) construído a partir de `merged` — o Map de
   * `buildUniverse` com TODOS os registros Stripe do root, kept E excluded
   * (auditoria de qualidade de email não remove a linha desse Map, só do
   * `kept`/`disputed`). Consumido por `recomputeDerived` pra backfillar
   * `cohort` de linhas nuas (stripe_ids NULL) re-entradas por caminho
   * secundário (mv-exports, sends, Brevo) cujo email de fato existe nos CSVs
   * Stripe mas foi excluído da ingestão pela auditoria.
   */
  csvIndex: CsvBackfillIndex;
} {
  const { kept: allKept, excluded, merged, skippedFiles } = buildUniverse(dataDir, now);
  // #13573: lista de esquecimento (LGPD) — o export do Stripe continua tendo
  // quem pediu exclusão de dados; nome/ids/cohort dele NÃO são regravados.
  // A linha mínima suprimida já está no store (minimizeForgottenRows).
  const inClariceList = makeForgetMatcher(db);
  // #16384: pedido registrado só por hash (a pessoa não estava neste store à época).
  const registry = loadForgetGuard();
  const isForgotten = (email: string) => inClariceList(email) || registry.isForgotten(email);
  // #2895: conta de teste do editor (vjpixel+test*@gmail.com) — exclusão
  // PERMANENTE na ingestão, nunca inserida/mantida no store (mesmo vindo do
  // universo Stripe completo). Filtrado ANTES do upsert — diferente de
  // `excluded`/disputados (que entram no store marcados inelegíveis), test
  // account não entra de forma alguma.
  const keptNoTest = allKept.filter((m) => !isTestAccount(m.email));
  const testAccountsInKept = allKept.length - keptNoTest.length;
  const kept = keptNoTest.filter((m) => !isForgotten(m.email));
  let forgottenSkipped = keptNoTest.length - kept.length;
  // #2857 fase C: escreve `cohort` (não mais `tier` — a coluna vira legado
  // read-only, ver clarice-db.ts) DIRETO a partir do cohort que o merge já
  // computou com o contexto Stripe COMPLETO (status+payment_count+total_spend
  // +created — este store só persiste os 5 campos abaixo, sem payment_count/
  // total_spend, então só o merge pode distinguir payer/lead com segurança).
  // Sobrescrito em TODO rebuild — sempre fresco pra qualquer linha presente no
  // export Stripe atual; `recomputeDerived` só faz backfill quando ausente.
  const upsert = db.prepare(
    `INSERT INTO clarice_users
       (email, name, stripe_ids, status, created, delinquent, dispute_losses, refunded_volume, cohort, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET
       name = excluded.name,
       stripe_ids = excluded.stripe_ids,
       status = excluded.status,
       created = excluded.created,
       delinquent = excluded.delinquent,
       dispute_losses = excluded.dispute_losses,
       refunded_volume = excluded.refunded_volume,
       cohort = excluded.cohort,
       updated_at = excluded.updated_at`,
  );
  const nowIso = now.toISOString();
  db.exec("BEGIN");
  for (const m of kept) {
    upsert.run(
      m.email,
      m.name,
      JSON.stringify(m.stripe_ids ?? []),
      m.status,
      isoOrNull(m.created),
      m.delinquent == null ? null : m.delinquent ? 1 : 0,
      m.dispute_losses,
      m.refunded_volume,
      m.cohort,
      nowIso,
    );
  }
  // Disputados (chargeback) são clientes REAIS — entram no store marcados como
  // inelegíveis (recomputeDerived → ineligible_reason='dispute'), não somem
  // (#2647). cohort=null: não recebem 1º envio classificado como payer/lead
  // direto (mesmo espírito do antigo tier=null) — `recomputeDerived` ainda
  // faz o backfill via `computeCohort` (fallback, deriva do `created` se
  // presente) pra ficarem visíveis/auditáveis num cohort informativo.
  // #2895: mesma exclusão de test account, aplicada aos disputados (chargeback
  // é improvável numa conta de teste, mas mantém a garantia total — nenhum
  // vjpixel+test* entra no store por NENHUM caminho de ingestStripe).
  const disputedCandidates = excluded.filter((e) => e.reason === "dispute_losses");
  const disputedNoTest = disputedCandidates.filter((e) => !isTestAccount(e.email));
  const testAccountsInDisputed = disputedCandidates.length - disputedNoTest.length;
  const disputed = disputedNoTest.filter((e) => !isForgotten(e.email));
  forgottenSkipped += disputedNoTest.length - disputed.length;
  for (const m of disputed) {
    upsert.run(
      m.email,
      m.name,
      JSON.stringify(m.stripe_ids ?? []),
      m.status,
      isoOrNull(m.created),
      m.delinquent == null ? null : m.delinquent ? 1 : 0,
      m.dispute_losses,
      m.refunded_volume,
      null,
      nowIso,
    );
  }
  db.exec("COMMIT");

  // #2873: índice email→created pra backfill de cohort de linhas nuas — ver
  // doc no tipo de retorno acima. Chave normalizada (lowercase/trim), mesma
  // convenção de `findContactByEmail`/`lookupCsvBackfill`. `merged` já traz
  // TODOS os registros (kept + excluded), então cobre o caso central do bug:
  // um email excluído pela auditoria (role/test) mas presente no CSV Stripe.
  const csvIndex: CsvBackfillIndex = new Map();
  for (const [email, m] of merged) {
    if (isForgotten(email)) continue; // #13573: nunca vira fonte de backfill
    csvIndex.set(email, { created: isoOrNull(m.created) });
  }

  // `excluded_audit_only` exclui os disputados (que ENTRAM no store como
  // inelegíveis) → conta só os realmente ausentes (invalid/low-quality/not_clrc_pt),
  // sem double-count com `disputed` (#2649 review).
  return {
    kept: kept.length,
    disputed: disputed.length,
    excluded_audit_only: excluded.length - disputedNoTest.length - testAccountsInDisputed,
    test_accounts_excluded: testAccountsInKept + testAccountsInDisputed,
    forgotten_skipped: forgottenSkipped,
    skipped_files: skippedFiles,
    csvIndex,
  };
}

/**
 * Dica para CSV de fonte ilegível (#12837). Cobre as duas causas: no Drive for
 * desktop em streaming o arquivo pode estar só na nuvem; no 300 o bisync grava
 * cópia local completa, então ilegível lá aponta corrupção ou conflito do
 * bisync, que esperar não resolve.
 */
export const UNREADABLE_SOURCE_HINT =
  `Causa provável: arquivo só na nuvem (Drive for desktop em streaming: marque "Disponível off-line" ou abra o arquivo) ` +
  `ou corrompido/em conflito no bisync do 300 (confira o log do bisync e as cópias .conflictN na pasta).`;

// ---------------------------------------------------------------------------
// MV → upsert colunas mv_* a partir dos mv-export-*.csv de cada ciclo
// ---------------------------------------------------------------------------

export function ingestMv(
  db: ReturnType<typeof openClariceDb>,
  dataDir: string,
): { rows: number; files: number; skipped: string[] } {
  // INSERT OR IGNORE garante a linha (caso o email não tenha vindo do Stripe),
  // depois UPDATE só nas colunas mv_* — nunca toca Stripe/Brevo/derivados.
  // mv_subresult fica de fora: o verify-emails-mv só escreve RESULT/QUALITY/CODE
  // nos CSVs (não persiste subresult), então a coluna fica NULL até a fonte expor.
  const ensure = db.prepare(
    "INSERT OR IGNORE INTO clarice_users (email) VALUES (?)",
  );
  const update = db.prepare(
    `UPDATE clarice_users SET
       mv_result = ?, mv_resultcode = ?, mv_quality = ?, mv_bucket = ?,
       mv_last_verified_at = ?, mv_cycle = ?
     WHERE email = ?`,
  );

  // #13573: lista de esquecimento — resultado MV de quem pediu exclusão de dados não entra.
  const isForgotten = makeForgetMatcher(db);
  let rows = 0;
  let files = 0;
  const skipped: string[] = [];
  const dirs = readdirSync(dataDir).filter((d) => {
    try {
      return statSync(resolve(dataDir, d)).isDirectory();
    } catch {
      return false;
    }
  });
  // isValidCycle valida forma + semântica (envio = conteúdo+1); um dir tipo
  // `2605-08` ou `2605-00` tem forma de ciclo mas é mislabel → ignorar com aviso,
  // não ingerir silenciosamente (#2649 review). Ordenado asc pra o ciclo
  // cronologicamente mais novo ser processado por último (UPDATE later wins) —
  // re-verificação recente sobrescreve a antiga.
  const cycles = dirs.filter((d) => isValidCycle(d)).sort();
  const mislabeled = dirs.filter(
    (d) => CYCLE_FORMAT_RE.test(d) && !isValidCycle(d),
  );
  if (mislabeled.length > 0) {
    console.error(
      `⚠️  ${mislabeled.length} dir(s) com forma de ciclo mas semântica inválida ` +
        `(ignorados — envio deve ser conteúdo+1): ${mislabeled.join(", ")}`,
    );
  }

  db.exec("BEGIN");
  for (const cycle of cycles) {
    const cycleDir = resolve(dataDir, cycle);
    // sort() pra ordem de aplicação determinística dentro do ciclo também.
    const mvFiles = readdirSync(cycleDir)
      .filter((f) => MV_FILE_RE.test(f))
      .sort();
    for (const f of mvFiles) {
      const path = resolve(cycleDir, f);
      // statSync E readFileSync no MESMO try: um placeholder Google Drive pode falhar
      // em qualquer um dos dois; nenhum pode escapar e abortar a transação aberta
      // (BEGIN acima) — senão TODO o MV já acumulado é descartado no rollback.
      let verifiedAt: string;
      let content: string;
      try {
        verifiedAt = statSync(path).mtime.toISOString();
        content = readFileSync(path, "utf8");
      } catch (e) {
        console.error(`⚠️  pulando MV ilegível ${cycle}/${f}: ${(e as Error).message}`);
        skipped.push(`${cycle}/${f}`);
        continue;
      }
      const parsed = Papa.parse<Record<string, string>>(content, {
        header: true,
        skipEmptyLines: true,
      });
      for (const row of parsed.data) {
        const email = (row["email"] || row["Email"] || "").trim().toLowerCase();
        if (!email) continue;
        // #2895: conta de teste do editor — nunca insere/mantém no store,
        // mesmo vinda de um CSV MV verificado.
        if (isTestAccount(email)) continue;
        if (isForgotten(email)) continue;
        const result = (row["MV_RESULT"] || "").trim().toLowerCase() || null;
        const codeRaw = (row["MV_CODE"] || "").trim();
        const code = codeRaw ? Number(codeRaw) : null;
        const quality = (row["MV_QUALITY"] || "").trim() || null;
        const bucket = classifyResult(result);
        ensure.run(email);
        update.run(
          result,
          code != null && Number.isFinite(code) ? code : null,
          quality,
          bucket,
          verifiedAt,
          cycle,
          email,
        );
        rows++;
      }
      files++;
    }
  }
  db.exec("COMMIT");
  return { rows, files, skipped };
}

/**
 * O store já recebeu um sync da Brevo? Sinal: alguma linha com engajamento ou
 * supressão. Linhas da lista de esquecimento (#13573) NÃO contam: a
 * minimização liga `unsubscribed`/`email_blacklisted` antes de qualquer sync,
 * e num store novo isso fazia o check dizer "sincronizado" (review da PR
 * #13583) — escondendo o aviso de que `send_eligible` ainda não é gate de envio.
 */
export function isBrevoSynced(db: DatabaseSync): boolean {
  const engaged = (
    db
      .prepare("SELECT COUNT(*) AS n FROM clarice_users WHERE opens_count > 0 OR sends_count > 0")
      .get() as { n: number }
  ).n;
  if (engaged > 0) return true;
  const isForgotten = makeForgetMatcher(db);
  const suppressed = db
    .prepare(
      `SELECT email FROM clarice_users
        WHERE email_blacklisted = 1 OR unsubscribed = 1
           OR hard_bounced = 1 OR complained = 1`,
    )
    .all() as Array<{ email: string }>;
  return suppressed.some((r) => !isForgotten(r.email));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function main(argv: string[] = process.argv.slice(2)): void {
  const dbPath = getArg(argv, "db") || DEFAULT_DB_PATH;
  const dataDir = getArg(argv, "data-dir") || DATA_DIR;
  const now = new Date();

  if (!existsSync(dataDir)) {
    console.error(`❌ data-dir não existe: ${dataDir}`);
    console.error(
      "   (data/ é um link para o Google Drive da diaria.editor — ver docs/setup.md, passo 2b)",
    );
    process.exit(1);
  }

  const db = openClariceDb(dbPath);

  // #13573: ledger da lista de esquecimento → tabela, ANTES de ingerir o
  // Stripe (store recriado do zero não perde os pedidos). Falha FECHADA (review
  // da PR #13583): ledger ilegível, com linha inválida, ou que não cobre algum
  // pedido já na tabela (ausente porque o Drive ainda não sincronizou) aborta —
  // seguir pode regravar dado pessoal de quem pediu exclusão. Caminho único
  // (CLI, triagem e build): DEFAULT_FORGET_LEDGER_PATH, salvo --forget-ledger.
  const ledgerPath = getArg(argv, "forget-ledger") || DEFAULT_FORGET_LEDGER_PATH;
  let forget: ReturnType<typeof importForgetLedger>;
  try {
    forget = importForgetLedger(db, ledgerPath);
  } catch (e) {
    db.close();
    console.error(
      `❌ lista de esquecimento (LGPD): ${(e as Error).message}. ` +
        `Nada reconstruído. ${UNREADABLE_SOURCE_HINT}`,
    );
    process.exit(1);
  }
  if (forget.conflict_copies.length > 0) {
    // #13607: duas máquinas gravaram o ledger antes do sync; os pedidos das
    // cópias já entraram acima (união). Consolidar e limpar é passo à parte.
    console.error(
      `⚠️  lista de esquecimento (LGPD): ${forget.conflict_copies.length} cópia(s) de conflito do ledger lidas junto ` +
        `(${forget.conflict_copies.join(", ")}). Os pedidos delas já valem neste rebuild. Para consolidar: ` +
        `\`npx tsx scripts/clarice-forget.ts sync-ledger\` e, conferido o ledger principal, apagar as cópias.`,
    );
  }
  if (!forget.ledger_exists) {
    console.error(
      `⚠️  lista de esquecimento (LGPD): ledger ${ledgerPath} não existe — seguindo sem pedidos de exclusão. ` +
        `Se já houve pedido, confira se o Drive terminou de sincronizar antes de usar o store.`,
    );
  }
  const forgetMin = minimizeForgottenRows(db);
  console.error(
    `🔒 lista de esquecimento (LGPD, #13573): ${forget.total} pedido(s) no ledger ` +
      `(${forget.imported} novo(s) na tabela) · ${forgetMin.minimized} linha(s) minimizada(s)`,
  );

  console.error(`📦 ingerindo Stripe (universo completo)…`);
  const stripe = ingestStripe(db, dataDir, now);
  console.error(
    `   kept=${stripe.kept} · disputed=${stripe.disputed} (inelegível no store) · ` +
      `excluded_audit_only=${stripe.excluded_audit_only} · ` +
      `test_accounts_excluded=${stripe.test_accounts_excluded} (#2895) · ` +
      `forgotten_skipped=${stripe.forgotten_skipped} (LGPD, #13573)`,
  );
  if (stripe.skipped_files.length > 0) {
    console.error(
      `⚠️  STORE PARCIAL: ${stripe.skipped_files.length} CSV(s) de fonte ilegíveis ` +
        `(${stripe.skipped_files.join(", ")}) — faltam os contatos desses arquivos. ` +
        `${UNREADABLE_SOURCE_HINT} Corrija e re-rode pra completar.`,
    );
  }

  console.error(`🔎 ingerindo MV (mv-export-* por ciclo)…`);
  const mv = ingestMv(db, dataDir);
  console.error(`   ${mv.rows} emails de ${mv.files} arquivo(s)`);
  if (mv.skipped.length > 0) {
    console.error(
      `⚠️  MV PARCIAL: ${mv.skipped.length} arquivo(s) MV ilegíveis ` +
        `(${mv.skipped.join(", ")}) — verificação desses ciclos fora do store. ` +
        `${UNREADABLE_SOURCE_HINT} Corrija e re-rode.`,
    );
  }

  // Brevo nunca sincronizado? (toda coluna de engajamento/supressão no default)
  const brevoSynced = isBrevoSynced(db);

  if (!brevoSynced) {
    console.error(
      `⚠️  Brevo NÃO sincronizado: supressão de descadastro/bounce não está no ` +
        `store. \`send_eligible=1\` reflete só MV + dispute — NÃO é gate de envio ` +
        `suficiente. Rode \`npx tsx scripts/clarice-sync-brevo.ts\` pra completar.`,
    );
  }

  console.error(`⚙️  recomputando priority_points + send_eligible…`);
  const derived = recomputeDerived(db, stripe.csvIndex);

  const total = (
    db.prepare("SELECT COUNT(*) AS n FROM clarice_users").get() as { n: number }
  ).n;
  const eligible = (
    db
      .prepare("SELECT COUNT(*) AS n FROM clarice_users WHERE send_eligible = 1")
      .get() as { n: number }
  ).n;
  const optin = (
    db.prepare("SELECT COUNT(*) AS n FROM priority_optin").get() as {
      n: number;
    }
  ).n;

  db.close();

  console.log(
    JSON.stringify(
      {
        db: dbPath,
        users_total: total,
        send_eligible: eligible,
        // send_eligible só é autoritativo após o sync do Brevo (#2647)
        send_eligible_authoritative: brevoSynced,
        brevo_synced: brevoSynced,
        priority_optin: optin,
        forget_requests: { ledger: ledgerPath, ledger_exists: forget.ledger_exists, ledger_total: forget.total, imported: forget.imported },
        // csvIndex é um Map interno (não serializa útil via JSON.stringify) —
        // exclui do resumo impresso, só passa adiante pro recomputeDerived acima.
        stripe: { ...stripe, csvIndex: undefined },
        mv,
        derived_recomputed: derived,
      },
      null,
      2,
    ),
  );
}

if (isMainModule(import.meta.url)) {
  main();
}
