#!/usr/bin/env node
/**
 * scripts/clarice-unblock-orphaned-selections.ts (#8038)
 *
 * Acha e desbloqueia contatos presos em `sent-or-queued.json` (guard
 * cycle-wide anti-duplo-envio, `clarice-build-segment.ts` #3227) que foram
 * SELECIONADOS pra alguma onda mas nunca aparecem em nenhum CSV de onda
 * vivo do ciclo — indício de que a seleção original nunca virou onda real
 * (build abandonado, superseded pela fila `daily` do #7406, ou perda por
 * concorrência do #4765). Ver `findOrphanedSentOrQueuedEmails` em
 * `clarice-build-segment.ts` pra semântica completa da detecção.
 *
 * ⚠️ Detecção é POR ARQUIVO LOCAL (CSV atual no disco), não por status real
 * na Brevo — um `--group`/`--daily` que roda de novo SOBRESCREVE o CSV do
 * grupo (`writeFileSync` sem guarda de idempotência), então um email cuja
 * seleção original já tenha sido importada pra Brevo mas cujo arquivo local
 * foi depois sobrescrito por um rebuild pode ser classificado aqui como
 * "órfão" mesmo tendo uma campanha real associada (achado do review do
 * #8043/#8043). **Isto não é um risco de envio duplicado**: tanto
 * `excludeCommittedToQueuedCampaigns` (grupos nomeados) quanto
 * `buildDailySendQueue`/`dailyQueuedListIds`/`dailyCommittedListIds`
 * (`--daily`) consultam a Brevo AO VIVO — por `brevo_list_ids` do contato,
 * não por `sent-or-queued.json` nem por CSV local — antes de qualquer nova
 * seleção real escrever/importar algo. Desbloquear aqui só reabre
 * ELEGIBILIDADE pra entrar na PRÓXIMA rodada de seleção; se o contato ainda
 * estiver de fato numa lista Brevo comprometida (agendada/enviada), essa
 * checagem ao vivo o exclui de novo, independente deste script. O gap real
 * (que este achado documenta, não resolve) é só DIAGNÓSTICO: não dá pra
 * distinguir aqui "nunca importado" de "importado, arquivo local
 * sobrescrito depois" sem um sinal mais forte (`{group}-lists.json` só tem
 * metadado de lista, não por-contato).
 *
 * `--check-suspended` (#8117) FECHA esse gap: cruza `group-campaigns.json`
 * (que carrega `campaignId` por `key`) contra o status AO VIVO na Brevo
 * (`GET /v3/emailCampaigns?status=suspended`, paginado, 1 chamada — família
 * com quota apertada, 100 req/hora/conta, CLAUDE.md). Achado ao vivo que
 * motivou (#8113, edição 260914): o editor suspendeu de propósito 3
 * campanhas (`d3-qui03-A/B/C`) em 03/09 — sem nota, sem log local — e os 85
 * contatos delas ficaram presos em `sent-or-queued.json` por 11 dias, "já
 * reivindicados" pra uma campanha que nunca disparou (`sent: 0` na Brevo).
 * A detecção por CSV (acima) não pega este caso: o CSV da onda `d3-qui03-*`
 * continua no disco, intacto — o problema não é o artefato local sumir, é a
 * campanha que ele alimentou ter sido abortada DEPOIS de importada.
 * Idempotente por construção: uma vez desbloqueado, o email sai de
 * `sent-or-queued.json` e a checagem seguinte não o encontra mais lá — não
 * precisa de um registro à parte de "campanha já reconciliada".
 *
 * #9761 — ONDA MONTADA E NUNCA IMPORTADA: sempre roda (com ou sem
 * `--check-suspended`). Onda (`dN-diaDD`) com manifest, sem `-lists.json`,
 * sem campanha e sem `-released.json`, com manifest mais velho que
 * `--min-age-hours` (default 2) → libera os contatos dela que não estejam em
 * nenhuma célula de grupo importado, e sob `--apply` grava
 * `{onda}-released.json` (import-waves/schedule-group passam a recusar a onda).
 * Achado que motivou: Brevo 405 "list creation limit" em 02-03/10/2026 prendeu
 * 43.325 contatos do ciclo 2609-10. Isso MUDA o comportamento da task diária
 * `Diaria-Clarice-Unblock-Suspended` (que roda com `--apply`).
 *
 * Uso:
 *   npx tsx scripts/clarice-unblock-orphaned-selections.ts --cycle 2608-09 [--apply] [--check-suspended] [--min-age-hours N]
 *   (default: dry-run — lista os órfãos encontrados, não escreve)
 *
 * `--check-suspended` requer `BREVO_CLARICE_API_KEY` — sem ela, ABORTA (não
 * degrada silenciosamente pra "nenhum suspenso encontrado", que seria pior
 * que não checar). Sem a flag: gap de CSV + ondas nunca importadas (#9761).
 *
 * Concorrência: adquire o MESMO lock cycle-wide de `clarice-envio-lock.ts`
 * (usado por `clarice-envio-run.ts`/`clarice-envio-guard.ts`) antes de tocar
 * `sent-or-queued.json` sob `--apply` — evita rodar durante uma rampa
 * automática em curso pro mesmo ciclo (mesmo risco de lost-update do #4765
 * que a docstring de `unblockOrphanedSentOrQueuedEmails` já nomeava; agora
 * um mecanismo, não só um comentário). `--dry-run` não adquire lock (só
 * leitura).
 *
 * Stdout: JSON com `{ orphansFound, suspendedCampaignsFound, suspendedEmailsFound,
 * neverImportedWaves, neverImportedEmailsFound, totalToUnblock, apply, emails }`.
 * Stderr: progresso.
 */
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import Papa from "papaparse";
import { getArg, getIntArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { isWaveReleased, writeWaveReleasedMarker } from "./lib/clarice-wave-released.ts"; // #9761
import { clariceSegmentsDir, CLARICE_BASE, REPO_ROOT } from "./lib/clarice-paths.ts";
import { acquireEnvioLock, releaseEnvioLock, LockHeldError } from "./lib/clarice-envio-lock.ts";
import { fetchCampaignsByStatus } from "./lib/brevo-client.ts";
import { computeExpectedEnvioCycle } from "./lib/clarice-envio-cycle.ts";
import type { CampaignEntry } from "./clarice-schedule-group.ts";
import {
  loadSentOrQueuedEmails,
  findOrphanedSentOrQueuedEmails,
  unblockOrphanedSentOrQueuedEmails,
} from "./clarice-build-segment.ts";

function isMissing(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === "ENOENT";
}

function unreadable(path: string, e: unknown): Error {
  return new Error(
    `não consegui ler ${path} (${(e as Error).message}). Nada foi desbloqueado: sem esse arquivo, contato já ` +
      "enfileirado pareceria órfão. Confira o sync do Drive/permissões e rode de novo.",
  );
}

/** Conteúdo do arquivo; `null` só se ele não existe; outra falha lança (#16428). */
function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (isMissing(e)) return null;
    throw unreadable(path, e);
  }
}

/** Lê o 1º campo (coluna `email`) de todo `*.csv` em `segmentsDir` — inclui
 *  `daily.csv`/`novos.csv`/`engajados.csv`/`ramp-warm.csv` e os
 *  `d{N}-*-{A,B,C}.csv` das ondas diárias. Todo artefato de seleção vivo do
 *  ciclo, sem exceção — é este universo que decide "ainda em alguma onda". */
export function collectCurrentlyReferencedEmails(segmentsDir: string): Set<string> {
  const out = new Set<string>();
  let files: string[];
  try {
    files = readdirSync(segmentsDir).filter((f) => f.endsWith(".csv"));
  } catch (e) {
    if (isMissing(e)) return out; // diretório ausente (ciclo sem builds ainda) — universo vazio.
    throw unreadable(segmentsDir, e);
  }
  for (const f of files) {
    // #16428: CSV ilegível aborta — pulá-lo faria seus contatos parecerem órfãos.
    const content = readTextOrNull(resolve(segmentsDir, f));
    if (content === null) continue;
    // Papa.parse (não split(",") ingênuo) — mesma lib já usada por
    // `clarice-build-segment.ts` pra ESCREVER estes CSVs (`Papa.unparse`);
    // usar o par certo pra LER protege contra um campo `email` que um
    // writer futuro venha a quotar/escapar, mesmo que hoje nenhum precise.
    const parsed = Papa.parse<Record<string, string>>(content, { header: true, skipEmptyLines: true });
    for (const row of parsed.data) {
      const email = row.email?.trim();
      if (email) out.add(email.toLowerCase());
    }
  }
  return out;
}

/** Lê a coluna `email` de UM CSV de onda (`{key}.csv` em `segmentsDir`) —
 *  mesmo parser (Papa.parse) de `collectCurrentlyReferencedEmails`, fatorado
 *  pra reuso pontual (#8117: ler só o CSV do grupo suspenso, não o ciclo
 *  inteiro). Arquivo ausente → `[]`; presente e ilegível lança (#16428). */
export function readGroupCsvEmails(segmentsDir: string, key: string): string[] {
  const content = readTextOrNull(resolve(segmentsDir, `${key}.csv`));
  if (content === null) return [];
  const parsed = Papa.parse<Record<string, string>>(content, { header: true, skipEmptyLines: true });
  const out: string[] = [];
  for (const row of parsed.data) {
    const email = row.email?.trim();
    if (email) out.push(email.toLowerCase());
  }
  return out;
}

/** Lê `group-campaigns.json` de `segmentsDir` — mesmo shape que
 *  `clarice-schedule-group.ts` escreve (array de `CampaignEntry`).
 *  Tolerante: ausente/corrompido → `[]` (nunca lança — mesma postura das
 *  demais leituras deste script; um `--check-suspended` sem nenhuma
 *  campanha ainda criada não deveria abortar, só não achar nada). */
export function loadGroupCampaigns(segmentsDir: string): CampaignEntry[] {
  const path = resolve(segmentsDir, "group-campaigns.json");
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Pura (#8117): cruza `groupCampaigns` (entradas `{key, campaignId}` de
 * `group-campaigns.json`) contra `liveSuspendedCampaignIds` (Set de
 * `campaignId` que a Brevo reporta `status=suspended` AGORA) e devolve, por
 * campanha suspensa, os emails do CSV daquele `key` — via `readGroupCsvEmails`
 * injetado (não I/O direto aqui, mesmo padrão testável do resto do arquivo).
 * Uma campanha suspensa cujo CSV não existe mais (ou está vazio) não quebra
 * nada — `emails: []` só não contribui pro total a desbloquear.
 */
export function findSuspendedCampaignEmails(
  groupCampaigns: ReadonlyArray<Pick<CampaignEntry, "key" | "campaignId">>,
  liveSuspendedCampaignIds: ReadonlySet<number>,
  readGroupCsvEmailsFn: (key: string) => string[],
): { key: string; campaignId: number; emails: string[] }[] {
  const out: { key: string; campaignId: number; emails: string[] }[] = [];
  for (const entry of groupCampaigns) {
    if (!liveSuspendedCampaignIds.has(entry.campaignId)) continue;
    out.push({ key: entry.key, campaignId: entry.campaignId, emails: readGroupCsvEmailsFn(entry.key) });
  }
  return out;
}

/**
 * #9761 — onda MONTADA mas nunca IMPORTADA. `clarice-envio-run.ts` roda
 * build-segment (que grava os selecionados em `sent-or-queued.json`) →
 * split (escreve `{grupo}-manifest.json` + CSVs das células) → import (que
 * escreve `{grupo}-lists.json`) → create/schedule (`group-campaigns.json`).
 * Se o import falhar (achado ao vivo 02 e 03/10/2026: Brevo `405 "You have
 * reached your list creation limit"`), o CSV da onda continua no disco — a
 * detecção por CSV (#8038) o conta como "vivo" — e nenhuma campanha existe,
 * então `--check-suspended` (#8117) também não o vê: 43.325 contatos ficaram
 * presos o resto do ciclo 2609-10.
 *
 * Pura: recebe a lista de nomes de arquivo do diretório, as `key`s de
 * `group-campaigns.json` e a idade (ms) de cada manifest; devolve os grupos
 * com manifest, SEM `{grupo}-lists.json` e SEM nenhuma campanha cuja key seja
 * do grupo, e com manifest mais velho que `minAgeMs` (folga pra não pegar uma
 * onda que está sendo montada AGORA — sob `--apply` o lock do envio já
 * impede isso, a idade é defesa extra pro dry-run e pra rodadas manuais).
 */
/** Formato de `waveKey()` (`scripts/lib/clarice-wave-plan.ts`) sem célula: `d1-sab03`. */
const WAVE_GROUP_RE = /^d\d+-[a-z]{3}\d{2}$/;

export function findNeverImportedWaveGroups(
  fileNames: readonly string[],
  campaignKeys: readonly string[],
  manifestAgeMs: (fileName: string) => number,
  minAgeMs: number,
): string[] {
  // Grupo com `{grupo}-released.json` (#9761) já foi liberado: não é reportado de novo.
  const names = new Set(fileNames);
  const out: string[] = [];
  for (const f of fileNames) {
    const m = /^(.+)-manifest\.json$/.exec(f);
    if (!m) continue;
    const group = m[1];
    // Só ONDAS (`waveKey`: `d{N}-{dia}{dd}`) — `daily`/`novos`/`engajados`
    // também têm manifest, mas são filas de seleção, não ondas importáveis.
    if (!WAVE_GROUP_RE.test(group)) continue;
    if (names.has(`${group}-lists.json`)) continue;
    if (names.has(`${group}-released.json`)) continue;
    if (campaignKeys.some((k) => k === group || k.startsWith(`${group}-`))) continue;
    if (manifestAgeMs(f) < minAgeMs) continue;
    out.push(group);
  }
  return out.sort();
}

/** Lê `{grupo}-manifest.json` e devolve os nomes de CSV das células (`file`).
 *  Ausente → `[]`; ilegível ou que não é uma lista lança (#16428). */
export function readManifestCsvFiles(segmentsDir: string, group: string): string[] {
  const path = resolve(segmentsDir, `${group}-manifest.json`);
  const content = readTextOrNull(path);
  if (content === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    throw unreadable(path, e);
  }
  if (!Array.isArray(parsed)) throw unreadable(path, new Error("não é uma lista"));
  return parsed.map((e: { file?: unknown }) => e?.file).filter((f): f is string => typeof f === "string");
}

/**
 * #9761 — emails a desbloquear por ondas nunca importadas: estão num CSV de
 * onda nunca importada, estão em `sent-or-queued.json`, e NÃO aparecem em
 * nenhum OUTRO CSV do ciclo (uma onda viva que também os contenha vence —
 * nesse caso o contato está de fato comprometido e não é liberado).
 */
export function findNeverImportedWaveEmails(
  segmentsDir: string,
  sentOrQueued: ReadonlySet<string>,
  minAgeMs: number,
  nowMs: number,
): { groups: string[]; emails: string[] } {
  let files: string[];
  try {
    files = readdirSync(segmentsDir);
  } catch (e) {
    if (isMissing(e)) return { groups: [], emails: [] };
    throw unreadable(segmentsDir, e);
  }
  // Fail-safe (F5 do review): `loadGroupCampaigns` devolve [] pra arquivo
  // corrompido, o que aqui faria TODA onda com campanha parecer "nunca
  // importada". Arquivo presente mas ilegível → não libera nada.
  const campaignsPath = resolve(segmentsDir, "group-campaigns.json");
  if (existsSync(campaignsPath)) {
    try {
      if (!Array.isArray(JSON.parse(readFileSync(campaignsPath, "utf8")))) return { groups: [], emails: [] };
    } catch {
      return { groups: [], emails: [] };
    }
  }
  const campaignKeys = loadGroupCampaigns(segmentsDir).map((c) => c.key);
  const groups = findNeverImportedWaveGroups(
    files,
    campaignKeys,
    (f) => {
      try {
        return nowMs - statSync(resolve(segmentsDir, f)).mtimeMs;
      } catch {
        return 0; // idade desconhecida = trata como recente (não libera).
      }
    },
    minAgeMs,
  );
  if (groups.length === 0) return { groups, emails: [] };

  const deadCsvs = new Set(groups.flatMap((g) => readManifestCsvFiles(segmentsDir, g)));
  // "Vivo" = célula de grupo IMPORTADO (`{grupo}-lists.json`, uma `key` por
  // lista) ou de grupo com campanha. CSV avulso (raw de montagem manual,
  // snapshot de prioridade, `daily.csv` intermediário) NÃO conta: o achado do
  // #9761 tinha um `daily-d4-raw27000.csv` manual cobrindo 26 mil dos presos.
  // Liberar aqui não arrisca envio duplo: a montagem seguinte ainda exclui
  // quem está numa lista Brevo queued/sent AO VIVO (#7406).
  // Além das `key`s, o CSV-base do grupo (`{grupo}.csv`) e os CSVs do manifest
  // dele: `--key` reescreve a key da lista (ex: `novos-261001`) sem existir
  // `novos-261001.csv` — só `novos.csv` (F4 do review).
  const liveKeys = new Set<string>(campaignKeys);
  for (const f of files) {
    if (!f.endsWith("-lists.json")) continue;
    const importedGroup = f.slice(0, -"-lists.json".length);
    liveKeys.add(importedGroup);
    for (const mf of readManifestCsvFiles(segmentsDir, importedGroup)) liveKeys.add(mf.replace(/\.csv$/, ""));
    try {
      const parsed = JSON.parse(readFileSync(resolve(segmentsDir, f), "utf8")) as { lists?: { key?: unknown }[] };
      for (const l of parsed.lists ?? []) if (typeof l.key === "string") liveKeys.add(l.key);
    } catch {
      // ilegível: sem chaves vivas dele — e sem como saber o que ele cobria,
      // então aborta a liberação inteira (fail-safe: não libera nada).
      return { groups, emails: [] };
    }
  }
  const live = new Set<string>();
  for (const key of liveKeys) for (const e of readGroupCsvEmails(segmentsDir, key)) live.add(e);
  const out = new Set<string>();
  for (const f of deadCsvs) {
    for (const e of readGroupCsvEmails(segmentsDir, f.replace(/\.csv$/, ""))) {
      if (sentOrQueued.has(e) && !live.has(e)) out.add(e);
    }
  }
  return { groups, emails: [...out].sort() };
}

export async function main(argv: string[] = process.argv.slice(2)) {
  // #8117: --cycle vira OPCIONAL — default computeExpectedEnvioCycle(now),
  // mesmo resolvedor que clarice-envio-run.ts já usa pra achar "o ciclo de
  // hoje" sem hardcode de data. Necessário pra registrar a task diária
  // (Diaria-Clarice-Unblock-Suspended) sem precisar de argumento dinâmico no
  // registry declarativo (scheduled-tasks.ts só aceita `args: string[]`
  // estáticos). Passar --cycle explícito continua funcionando igual (uso
  // manual/ad-hoc, ou auditar um ciclo passado).
  const cycleArg = getArg(argv, "cycle");
  const cycle = cycleArg || computeExpectedEnvioCycle(new Date());
  if (!cycleArg) {
    console.error(`[clarice-unblock-orphaned-selections] --cycle não informado — usando o ciclo de hoje: ${cycle}.`);
  }
  const apply = hasFlag(argv, "apply");
  const baseDir = getArg(argv, "base-dir") || CLARICE_BASE;
  const segDir = clariceSegmentsDir(cycle, baseDir);
  // #8043 review: override só de teste — `lockPathForCycle` deriva o caminho
  // do lock de `{rootDir}/data/clarice-subscribers/{cycle}/`; sem isto, um
  // teste de integração do lock escreveria um `.envio-run.lock` de verdade
  // sob o `data/` real do repo (produção). Omitido → REPO_ROOT (produção).
  const lockRootDir = getArg(argv, "lock-root-dir") || REPO_ROOT;

  const sentOrQueued = loadSentOrQueuedEmails(segDir);
  const currentlyReferenced = collectCurrentlyReferencedEmails(segDir);
  const csvOrphans = findOrphanedSentOrQueuedEmails(sentOrQueued, currentlyReferenced);

  // #8117: --check-suspended cruza group-campaigns.json contra status AO
  // VIVO na Brevo — fecha o gap que a detecção por CSV (acima) documentava
  // como fora de escopo (#8038): campanha suspensa DEPOIS de importada,
  // cujo CSV original continua intacto no disco.
  const checkSuspended = hasFlag(argv, "check-suspended");
  let suspendedFound: { key: string; campaignId: number; emails: string[] }[] = [];
  if (checkSuspended) {
    const apiKey = process.env.BREVO_CLARICE_API_KEY;
    if (!apiKey) {
      console.error(
        "[clarice-unblock-orphaned-selections] ❌ --check-suspended requer BREVO_CLARICE_API_KEY — " +
          "abortando (não degrada silenciosamente pra 'nenhum suspenso encontrado', que seria pior que não checar).",
      );
      process.exit(1);
    }
    const groupCampaigns = loadGroupCampaigns(segDir);
    const liveSuspended = await fetchCampaignsByStatus(apiKey, "suspended");
    const liveSuspendedIds = new Set(liveSuspended.map((c) => c.id).filter((id): id is number => typeof id === "number"));
    suspendedFound = findSuspendedCampaignEmails(groupCampaigns, liveSuspendedIds, (key) => readGroupCsvEmails(segDir, key));
    const withEmails = suspendedFound.filter((c) => c.emails.length > 0);
    if (withEmails.length > 0) {
      console.error(
        `[clarice-unblock-orphaned-selections] ⚠️  ${withEmails.length} campanha(s) suspensa(s) na Brevo encontrada(s) ` +
          `neste ciclo: ${withEmails.map((c) => `${c.key} (#${c.campaignId}, ${c.emails.length} contato(s))`).join(", ")}.`,
      );
    }
  }
  const suspendedEmails = suspendedFound.flatMap((c) => c.emails).filter((e) => sentOrQueued.has(e));

  // #9761: ondas montadas cujo import falhou (sem lista nem campanha).
  // getIntArg (não `getArg ?? "2"`: getArg devolve "" quando ausente, e
  // Number("") = 0 zeraria a margem — F1 do review). Inválido → lança.
  const minAgeHours = getIntArg(argv, "min-age-hours") ?? 2;
  const neverImported = findNeverImportedWaveEmails(segDir, sentOrQueued, minAgeHours * 3_600_000, Date.now());
  if (neverImported.emails.length > 0) {
    console.error(
      `[clarice-unblock-orphaned-selections] ⚠️  ${neverImported.groups.length} onda(s) montada(s) e nunca importada(s) ` +
        `(sem -lists.json nem campanha): ${neverImported.groups.join(", ")} — ${neverImported.emails.length} contato(s) presos.`,
    );
  }

  const orphans = [...new Set([...csvOrphans, ...suspendedEmails, ...neverImported.emails])].sort();

  console.log(
    JSON.stringify(
      {
        cycle,
        orphansFound: csvOrphans.length,
        suspendedCampaignsFound: suspendedFound.filter((c) => c.emails.length > 0).length,
        suspendedEmailsFound: suspendedEmails.length,
        neverImportedWaves: neverImported.groups,
        neverImportedEmailsFound: neverImported.emails.length,
        totalToUnblock: orphans.length,
        apply,
        emails: orphans,
      },
      null,
      2,
    ),
  );

  if (orphans.length === 0) {
    console.error("[clarice-unblock-orphaned-selections] nenhum órfão encontrado.");
    return;
  }
  if (!apply) {
    console.error(`[clarice-unblock-orphaned-selections] --dry-run: ${orphans.length} órfão(s) encontrado(s), nada escrito. Rode com --apply pra desbloquear.`);
    return;
  }

  let lockPath: string;
  try {
    lockPath = acquireEnvioLock(lockRootDir, cycle, "unblock-orphaned-selections", new Date());
  } catch (e) {
    if (e instanceof LockHeldError) {
      console.error(`[clarice-unblock-orphaned-selections] ❌ ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
  try {
    const removed = unblockOrphanedSentOrQueuedEmails(segDir, cycle, orphans);
    // #9761: marca as ondas nunca importadas como LIBERADAS — import-waves e
    // schedule-group passam a recusá-las (retomar = envio duplo).
    // #16428: sem e-mail liberado (ex.: um -lists.json ilegível zerou a liberação) a
    // onda não pode ser marcada como liberada, ou os contatos somem do relatório.
    for (const group of neverImported.emails.length > 0 ? neverImported.groups : []) {
      if (isWaveReleased(segDir, group)) continue;
      writeWaveReleasedMarker(segDir, {
        group,
        releasedAt: new Date().toISOString(),
        count: neverImported.emails.length,
        reason: "onda montada e nunca importada (clarice-unblock-orphaned-selections)",
      });
    }
    console.error(`[clarice-unblock-orphaned-selections] ${removed} email(s) desbloqueado(s) — voltam a ser elegíveis na próxima montagem de fila.`);
  } finally {
    releaseEnvioLock(lockPath);
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "clarice-unblock-orphaned-selections.ts", ["apply"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
