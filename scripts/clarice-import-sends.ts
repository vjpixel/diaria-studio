#!/usr/bin/env node
/**
 * clarice-import-sends.ts (#2775 — cutover store-driven da rampa diária)
 *
 * Importa pro Brevo os envios diários gerados por clarice-build-edition-sends.ts:
 * cria 1 lista por envio (dNN) e sobe os contatos do CSV correspondente. NÃO cria
 * campanhas — o agendamento depende do template/edição, que é uma etapa posterior.
 *
 * Listas rotuladas por NÚMERO do envio (dNN) + dia-da-semana PLANEJADO, não por
 * data de calendário — assim a importação é segura mesmo se a data de início
 * escorregar (a edição ainda pode não estar pronta). O agendamento real (depois)
 * é que fixa as datas.
 *
 * #2775: lê o plano de envios de `sends-summary.json` (via `loadSendsSummary`,
 * `scripts/lib/send-plan.ts`) em vez de importar o array `SENDS` hardcoded —
 * o builder (`clarice-build-edition-sends.ts`) agora gera um plano diferente
 * por ciclo, então o número de envios/nomes de arquivo não são mais fixos.
 *
 * SEGURANÇA: dry-run por padrão. `--execute` cria listas + importa contatos na
 * conta de PRODUÇÃO da Clarice. Idempotente: recusa se alguma lista já existe.
 *
 * #4602: mesmo padrão do #4577 (`clarice-import-waves.ts`) — `--execute` AGUARDA
 * o processo assíncrono de `/contacts/import` terminar (`GET /processes/{id}`
 * até status terminal, via `pollProcessUntilTerminal` reusado de
 * `scripts/lib/brevo-process-poll.ts`) e RECONCILIA a contagem confirmada da
 * lista (`GET /contacts/lists/{id}`) contra as linhas de fato enviadas — antes
 * desta correção, o script declarava sucesso assim que a Brevo aceitava o POST,
 * sem nunca confirmar nem o término do processo nem se todos os contatos
 * entraram (mesma classe de bug do #4577: um contato pode ser descartado pela
 * Brevo em silêncio no meio do processamento). Processo `failed`/timeout, ou
 * contagem confirmada menor que a enviada, abortam a invocação inteira antes de
 * gravar `listId` em `sends-summary.json`. `importOneSend` (abaixo) reusa o
 * mesmo `ImportRunClient`/`makeRealImportRunClient` genéricos de
 * `clarice-import-waves.ts` — o transporte não depende do conceito de "wave",
 * só de `createList`/`importCsv`/`pollProcess`/`getListInfo`.
 *
 * Uso:
 *   npx tsx scripts/clarice-import-sends.ts --cycle 2605-06 --label "Jun/2026"            # dry-run
 *   npx tsx scripts/clarice-import-sends.ts --cycle 2605-06 --label "Jun/2026" --execute  # cria + importa
 *   [--folder-id N]     folder Brevo (default 1)
 *   [--only 1,2,3]      importa só esses envios (default: todos os do plano)
 *
 * Env: BREVO_CLARICE_API_KEY (só usado em --execute)
 * Inputs: data/clarice-subscribers/{ciclo}/sends/sends-summary.json + dNN-*.csv
 *         (colunas email,NOME,TIER,IS_SEED) — gerados por clarice-build-edition-sends.ts
 */

import { dropForgottenCsvRows } from "./lib/clarice-forget.ts"; // #16499
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import Papa from "papaparse";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { brevoListAllLists } from "./lib/brevo-client.ts"; // #2018: brevoListAllLists
import { clariceCycleDir, parseCycleArg } from "./lib/clarice-paths.ts";
import { parseArgs as parseCliArgs, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import {
  normalizeImportCsv,
  findExistingConflicts,
  countRows,
  makeRealImportRunClient,
  diagnoseImportShortfall,
  isEditorCopyOnlyShortfall,
  editorCopyShortfallWarning,
  isBlacklistOnlyShortfall,
  blacklistSuppressionInfo,
  type ImportRunClient,
} from "./clarice-import-waves.ts"; // #4602: reusa o cliente genérico (poll + reconciliação) do #4577; #14366: tolerância às cópias do editor; #14406: check de blacklist do #4764
import { pollProcessUntilTerminal, type PollOptions } from "./lib/brevo-process-poll.ts"; // #4602
import { loadSendsSummary, sendsSummaryPath } from "./lib/send-plan.ts";
import { ensureEditorCopyRow } from "./lib/editor-copy.ts"; // #3455

loadProjectEnv();

type Row = Record<string, string>;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Nome determinístico da lista. Ex: "Clarice Jun/2026 d01 (qua)". dNN + dia
 *  PLANEJADO (sem data de calendário) → import independente do slip da edição. */
export function sendListName(n: number, day: string, label: string): string {
  return `Clarice ${label} d${String(n).padStart(2, "0")} (${day})`;
}

/**
 * Merge de `{n → listId}` no objeto `sends-summary.json`.
 *
 * Pure: recebe o objeto parsed e o mapa de resultados; devolve cópia com
 * `listId` injetado em cada entry cujo `n` consta nos resultados.
 * Cirúrgico: preserva todos os campos existentes de cada send (file, day, week, comp…).
 *
 * Exportado pra testabilidade (#633): o roundtrip import→summary→schedule
 * depende desta função; se ela for revertida, os testes de roundtrip quebram.
 */
export function mergeSendsSummaryWithListIds(
  summary: { sends: ({ n: number } & Record<string, unknown>)[] },
  results: { n: number; listId: number }[],
): { sends: ({ n: number } & Record<string, unknown>)[] } {
  const listIdByN = new Map(results.map((r) => [r.n, r.listId]));
  return {
    ...summary,
    sends: summary.sends.map((s) => ({
      ...s,
      ...(listIdByN.has(s.n) ? { listId: listIdByN.get(s.n) } : {}),
    })),
  };
}

/** Reduz o CSV do envio a email + NOME (descarta TIER — é metadado de análise
 *  local, não vira atributo Brevo) e normaliza o header de email -> EMAIL.
 *
 *  #2018: detecta coluna NOME por regex case-insensitive (/^nome$/i) — antes
 *  era literal "NOME". Um export do Drive com header "Nome" (capitalized)
 *  zerava silenciosamente todos os nomes (r["NOME"] era undefined → "").
 *  Prioridade: "NOME" primeiro (exato), depois match regex — fallback "" se ausente.
 */
export function toImportCsv(raw: string): { csv: string; count: number } {
  const parsed = Papa.parse<Row>(raw, { header: true, skipEmptyLines: true });
  const rows = parsed.data;
  const fields = parsed.meta.fields ?? [];
  const emailKey = fields.find((f) => /e-?mail/i.test(f.trim())) ?? "email";
  // #2018: NOME column detection via regex — aceita "NOME", "Nome", "nome", etc.
  const nomeKey = fields.find((f) => /^nome$/i.test(f.trim())) ?? "NOME";
  const data = rows.map((r) => ({ email: (r[emailKey] ?? "").trim(), NOME: (r[nomeKey] ?? "").trim() }));
  // #3455: injeta o editor como destinatário determinístico de TODO envio/célula
  // criado (clarice-split-cells.ts reusa esta função pra cada célula A/B/C) —
  // count reflete só os contatos reais (não conta a linha do editor).
  const csv = ensureEditorCopyRow(normalizeImportCsv(Papa.unparse({ fields: ["email", "NOME"], data })));
  return { csv, count: data.length };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface Args {
  execute: boolean;
  label: string;
  folderId: number;
  cycle: string;
  only: number[] | null;
}

export function parseArgs(argv: string[]): Args {
  const { values } = parseCliArgs(argv);
  const folder = parseInt(values["folder-id"] ?? "1", 10);
  const onlyRaw = values["only"];
  const only = onlyRaw
    ? onlyRaw.split(",").map((x) => parseInt(x.trim(), 10)).filter((x) => Number.isFinite(x))
    : null;
  return {
    execute: argv.includes("--execute"),
    label: values["label"] ?? "Jun/2026",
    folderId: Number.isFinite(folder) && folder > 0 ? folder : 1,
    cycle: parseCycleArg(argv),
    only: only && only.length ? only : null,
  };
}

interface Plan {
  n: number;
  day: string;
  listName: string;
  count: number;
  csv: string;
  /**
   * #4602: linhas de fato enviadas no `fileBody` do POST /contacts/import —
   * `count` (contatos reais) + a(s) cópia(s) do editor (`ensureEditorCopyRow`,
   * já embutida em `toImportCsv`). É ESTA contagem que a reconciliação
   * pós-import (`importOneSend`) compara contra `totalSubscribers` da lista —
   * usar `count` aqui inflaria falso-positivo de "tudo bateu" quando faltam
   * só os contatos reais (a cópia do editor mascararia o delta) — mesmo
   * racional de `Plan.sentCount` em `clarice-import-waves.ts` (#4577).
   */
  sentCount: number;
}

export function buildPlan(label: string, cycle: string, only: number[] | null): Plan[] {
  const cycleDir = clariceCycleDir(cycle);
  const sendsDir = resolve(cycleDir, "sends");
  const summary = loadSendsSummary(cycleDir);
  const plans: Plan[] = [];
  for (const s of summary.sends) {
    if (only && !only.includes(s.n)) continue;
    const path = resolve(sendsDir, s.file);
    if (!existsSync(path)) {
      throw new Error(`envio faltando: ${path} — rode 'clarice-build-edition-sends.ts --cycle ${cycle}' antes.`);
    }
    const { csv, count } = toImportCsv(dropForgottenCsvRows(readFileSync(path, "utf-8"))); // #16499
    plans.push({
      n: s.n,
      day: s.day,
      listName: sendListName(s.n, s.day, label),
      count,
      csv,
      sentCount: countRows(csv), // #4602: reais + cópia do editor — o que de fato vai no POST
    });
  }
  return plans;
}

// ---------------------------------------------------------------------------
// Import + confirmação (#4602 — mesmo padrão do #4577 em clarice-import-waves.ts)
// ---------------------------------------------------------------------------

export interface ImportSendResult {
  n: number;
  listId: number;
  listName: string;
  /** #4602: contagem CONFIRMADA pela Brevo pós-import (`totalSubscribers` da
   *  lista recém-criada), não a contagem de linhas enviadas. */
  count: number;
  /** Linhas de fato enviadas no CSV (reais + cópia do editor) — referência
   *  pra auditoria; `count` acima é a fonte de verdade pós-reconciliação. */
  sentCount: number;
  importedAt: string;
}

/**
 * Cria a lista, dispara o import, aguarda o processo assíncrono terminar
 * (`pollProcessUntilTerminal`, scripts/lib/brevo-process-poll.ts — mesmo
 * poller que `importOneWave` usa em `clarice-import-waves.ts`, #4577/#4602) e
 * RECONCILIA a contagem antes de declarar sucesso. Não reusa `importOneWave`
 * diretamente porque seu `Plan` é tipado sobre `WaveDef` (`wave.key`); aqui a
 * unidade é `n`/`day` (envio dNN), não uma wave — mesma lógica, adaptada à
 * estrutura deste arquivo (a issue #4602 pede exatamente isso: reusar o
 * `ImportRunClient`/poller genéricos, não reinventar o poll).
 *
 * `status` terminal `failed`/`error`, ou timeout de poll, já lança dentro de
 * `pollProcessUntilTerminal` — propaga daqui sem tratamento extra. Processo
 * `completed` NÃO garante que toda linha entrou — só a reconciliação contra
 * `getListInfo` pega uma perda silenciosa da Brevo (o caso real do #4577,
 * `a00001@…`); divergência (`totalSubscribers < sentCount`) lança
 * nomeando a lista, o delta e (via diff, #4720) quem faltou — exceto quando o
 * delta é só das cópias do editor, com todo leitor real na lista (#14366,
 * mesma regra do #14337 em `importOneWave`).
 */
export async function importOneSend(
  client: ImportRunClient,
  plan: Pick<Plan, "n" | "listName" | "csv" | "sentCount">,
  opts: {
    folderId: number;
    poll?: PollOptions;
    now?: () => string;
    log?: (msg: string) => void;
    /** #14366: endereços-seed do editor presentes no CSV (default `EDITOR_SEED_EMAILS`) — injetável pra teste. */
    editorSeedEmails?: readonly string[];
  },
): Promise<ImportSendResult> {
  const log = opts.log ?? ((m: string) => console.error(m));
  const now = opts.now ?? (() => new Date().toISOString());
  const label = `d${String(plan.n).padStart(2, "0")}`;

  log(`\n→ ${label}: criando lista "${plan.listName}"…`);
  const list = await client.createList(plan.listName, opts.folderId);
  log(`   list #${list.id} criada · importando ${plan.sentCount} linha(s)…`);
  const { processId } = await client.importCsv(list.id, plan.csv);
  log(`   import disparado (processId=${processId}) · aguardando confirmação da Brevo…`);

  await pollProcessUntilTerminal((pid) => client.pollProcess(pid), processId, opts.poll);

  const info = await client.getListInfo(list.id);
  if (info.totalSubscribers < plan.sentCount) {
    const delta = plan.sentCount - info.totalSubscribers;
    // #14366: mesma tolerância às cópias do editor que `importOneWave` ganhou
    // no #14337 (helpers compartilhados de `clarice-import-waves.ts`): delta
    // que cabe nas cópias do editor, com todo leitor real confirmado na lista
    // pelo diff, avisa e segue; qualquer outro caso aborta como antes.
    // #14406: antes, o mesmo check do #4764 que `importOneWave` faz — delta
    // inteiro explicado por blacklist da conta é supressão esperada, e não
    // pode ser atribuído às cópias do editor.
    const diag = await diagnoseImportShortfall(client, list.id, plan.csv, opts.editorSeedEmails);
    if (isBlacklistOnlyShortfall(info, delta)) {
      log(blacklistSuppressionInfo(delta, diag.missingDetail));
    } else if (isEditorCopyOnlyShortfall(diag, delta)) {
      log(editorCopyShortfallWarning(diag, delta, list.id, plan.sentCount, info.totalBlacklisted));
    } else {
      throw new Error(
        `${label}: lista #${list.id} ("${plan.listName}") — Brevo confirma ${info.totalSubscribers} ` +
          `contato(s), mas o CSV enviado tinha ${plan.sentCount} linha(s). ${delta} contato(s) perdido(s) em ` +
          `silêncio pela Brevo (o processo terminou 'completed', a contagem não bate).${diag.missingDetail} ` +
          `Abortando — limpe a lista #${list.id} antes de re-rodar.`,
      );
    }
  }
  log(`   ✓ confirmado: ${info.totalSubscribers} contato(s) na lista (${plan.sentCount} enviados).`);

  return {
    n: plan.n,
    listId: list.id,
    listName: plan.listName,
    count: info.totalSubscribers,
    sentCount: plan.sentCount,
    importedAt: now(),
  };
}

// #2018: fetchExistingLists triplicada → lib/brevo-client.brevoListAllLists.
// Alias local pra manter a chamada interna legível sem renomear os call-sites.
const fetchExistingLists = brevoListAllLists;

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  if (!args.cycle) {
    console.error("--cycle {conteúdo}-{envio} é obrigatório (ex: --cycle 2605-06).");
    process.exit(1);
  }
  const plans = buildPlan(args.label, args.cycle, args.only);

  console.error(`\n📋 Import de envios — folder ${args.folderId} — modo ${args.execute ? "EXECUTE 🔴" : "DRY-RUN"}`);
  let total = 0;
  for (const p of plans) {
    console.error(`  d${String(p.n).padStart(2, "0")} (${p.day}): "${p.listName}"  (${p.count} contatos)`);
    total += p.count;
  }
  console.error(`  TOTAL: ${total} contatos em ${plans.length} listas`);

  if (!args.execute) {
    console.error(`\nℹ️  dry-run — nada criado. Re-rode com --execute pra criar listas + importar.`);
    console.log(JSON.stringify({ mode: "dry-run", folder_id: args.folderId, label: args.label, lists: plans.map((p) => ({ n: p.n, list: p.listName, count: p.count })), total }, null, 2));
    return;
  }

  const apiKey = process.env.BREVO_CLARICE_API_KEY;
  if (!apiKey) {
    console.error("BREVO_CLARICE_API_KEY não definida (necessária pra --execute).");
    process.exit(1);
  }

  const conflicts = findExistingConflicts(plans.map((p) => p.listName), await fetchExistingLists(apiKey));
  if (conflicts.length) {
    console.error(`\n❌ ${conflicts.length} lista(s) com esses nomes JÁ existem no Brevo:`);
    for (const c of conflicts) console.error(`   #${c.id} "${c.name}"`);
    console.error(`Re-importar criaria duplicatas. Delete-as no Brevo ou use --label/--only diferente.`);
    process.exit(1);
  }

  // #4602: cria + importa + AGUARDA o processo assíncrono terminar + RECONCILIA
  // a contagem final contra a Brevo — antes, o loop disparava o import e seguia
  // pro próximo envio assim que a Brevo aceitava o POST, sem nunca confirmar
  // que o processo tinha de fato terminado (nem com sucesso, nem com a
  // contagem esperada). `importOneSend` (acima) encapsula essa sequência
  // inteira; `client` é injetável — testes usam um fake, aqui é sempre o
  // transporte real da Brevo (mesmo `makeRealImportRunClient` de
  // clarice-import-waves.ts, #4577).
  const client = makeRealImportRunClient(apiKey);
  const results: ImportSendResult[] = [];
  try {
    for (const p of plans) {
      const r = await importOneSend(client, p, { folderId: args.folderId });
      results.push(r);
    }
  } catch (e) {
    if (results.length) {
      console.error(`\n⚠️  erro no meio — ${results.length} lista(s) JÁ criada(s) e confirmada(s), limpe antes de re-rodar:`);
      for (const r of results) console.error(`   #${r.listId} (d${String(r.n).padStart(2, "0")})`);
    }
    throw e;
  }

  console.error(`\n✅ ${results.length} listas criadas + imports CONFIRMADOS (contagem reconciliada contra a Brevo).`);

  // Persiste {n → listId} em sends-summary.json para que clarice-schedule-sends
  // possa ler os IDs Brevo das listas de blocos posteriores sem depender do
  // stdout desta invocação.
  const summaryPath = sendsSummaryPath(clariceCycleDir(args.cycle));
  if (existsSync(summaryPath)) {
    const rawSummary = readFileSync(summaryPath, "utf-8");
    let summary: { sends: ({ n: number } & Record<string, unknown>)[] };
    try {
      summary = JSON.parse(rawSummary);
    } catch (e) {
      throw new Error(`sends-summary.json corrompido (JSON inválido): ${summaryPath}\n${String(e)}`);
    }
    const merged = mergeSendsSummaryWithListIds(summary, results);
    writeFileAtomic(summaryPath, JSON.stringify(merged, null, 2));
    console.error(`↳ listId gravado em sends-summary.json para ${results.length} envio(s).`);
  } else {
    console.error(`⚠️  sends-summary.json não encontrado — listId não persistido. Rode clarice-build-edition-sends.ts antes.`);
  }

  console.log(JSON.stringify({ mode: "execute", folder_id: args.folderId, label: args.label, results }, null, 2));
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "clarice-import-sends.ts", ["execute"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
