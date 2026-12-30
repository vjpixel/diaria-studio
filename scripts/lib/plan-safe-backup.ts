/**
 * plan-safe-backup.ts (#10579)
 *
 * Recuperação de `plan.json` de rodada (overnight/develop/continuo) quando o
 * OneDrive o substitui por uma cópia de conflito `plan-{máquina}-safeBackup-{NNNN}.json`.
 *
 * **Também a cópia do rclone bisync (#12380).** Depois do cutover de `data/`
 * para o Google Drive (#12359) a cópia de conflito vira `plan.json.conflictN`
 * (sufixo depois da extensão, ver `sync-conflict-copy.ts`). Com o
 * `--conflict-resolve newer` atual o vencedor mantém o nome `plan.json` e só
 * o perdedor ganha o sufixo (caso `backup-alongside` abaixo); sem a flag, as
 * duas versões ganham sufixo e o `plan.json` some (caso `restored`). Os dois
 * formatos entram no mesmo contrato; `seq` é o `NNNN` do OneDrive ou o `N`
 * do rclone.
 *
 * ## O incidente (rodada 261019d)
 *
 * No meio da Fase 1, `data/overnight/261019d/plan.json` sumiu e no lugar
 * apareceu `plan-300-safeBackup-0001.json` — o OneDrive resolve conflito de
 * sync renomeando a versão local. Todo leitor do plano trata "arquivo
 * ausente" como "rodada não existe": o resolver de path (`createFsPlanProbe`)
 * devolveria `mode: "fresh"` e o coordenador reescreveria um plano novo por
 * cima do estado vivo (`resume_state`, ondas, timestamps de dispatch); o
 * watchdog deixaria de ver a rodada. Só não houve perda porque o coordenador
 * notou e copiou o backup à mão.
 *
 * ## Contrato de `recoverPlanFromSafeBackup(planPath)`
 *
 * - **Sem backup no diretório** → `status: "clean"`, nada muda.
 * - **`plan.json` ausente + ≥1 backup JSON válido** → copia o backup mais
 *   recente (maior mtime; empate → maior `NNNN`) para `plan.json` (escrita
 *   atômica), preservando o mtime do backup no arquivo restaurado (senão uma
 *   rodada abandonada pareceria ativa pro watchdog, que mede atividade por
 *   mtime). O backup NÃO é apagado — fica como evidência/auditoria.
 *   `status: "restored"`.
 * - **`plan.json` ausente + só backups ilegíveis** → `status: "unrecoverable"`,
 *   nada escrito (nunca promove JSON truncado a plano vivo).
 * - **`plan.json` presente + backups ao lado** → `status: "backup-alongside"`,
 *   só aviso: o backup pode carregar estado divergente que o plano vivo não
 *   tem, e escolher entre os dois sem saber qual é o mais completo é
 *   julgamento — fica para o coordenador (merge manual). O aviso já diz, por
 *   cópia, se há algo além do vivo e em quais campos (`planCopyExtras`, #17931;
 *   CLI `scripts/compare-plan-copies.ts`).
 * - **Exceção (#13687): cópia que está estritamente À FRENTE do plano vivo**
 *   → `status: "promoted"`. O plano é regravado várias vezes por minuto
 *   durante a rodada e o bisync pode deixar o lado errado com o nome
 *   `plan.json` (mtime empatado, relógio). Quando uma cópia válida tem TUDO o
 *   que o vivo tem em `timeline` e `pr` de cada issue (mesmos valores) e algo
 *   a mais, o vivo é só uma versão anterior da mesma sequência de escritas:
 *   ficar com ele faria o coordenador perder `merged`/`pr` e re-despachar
 *   issue já mergeada. Nesse caso (e só nele) a cópia vira `plan.json`, e o
 *   plano vivo anterior é guardado como `plan.json.conflict{N}` (próximo N
 *   livre) antes da troca, para auditoria. Qualquer divergência (valor
 *   diferente, `session_id` diferente, cada lado com algo que o outro não
 *   tem) segue em `backup-alongside`.
 *   **Todos os campos contam, não só `timeline`/`pr` (#13703):** os demais
 *   campos de topo (`waves`, `ci_queue_reawaits`, `state_changed_pending`,
 *   `resume_state`, ...) e de cada issue (`status`, `motivo`, ...) do vivo
 *   precisam estar iguais na cópia, ou ausentes/`null` no vivo (subconjunto:
 *   objeto com as mesmas chaves e valores, array com o vivo como prefixo).
 *   Um `status` ou contador diferente já é divergência: escolher entre os dois
 *   lados seria julgamento, e o vivo fica. Antes da troca o vivo é relido; se
 *   mudou desde a comparação (outro escritor no meio), nada é promovido. O
 *   rebaixado mantém o mtime original do vivo e o restauro (plano ausente)
 *   prefere a cópia que domina as outras, não só a de maior mtime: o
 *   rebaixado nunca volta como "backup mais novo" por cima da versão à frente.
 *   **Avanços conhecidos não são divergência (#13717):** medido sobre as 31
 *   cópias de conflito reais (OneDrive, 260810b a 261110d), a igualdade
 *   estrita não reconhecia nenhuma como versão anterior do plano final; os
 *   campos que barravam eram `goal.last_convergence_scan` (23), `status` (19),
 *   `findings_depth` (18) e `review_1_5b_has_p2` (13). Por isso a cópia pode
 *   ter `status` num posto maior de `PLAN_ISSUE_STATUS_RANK` (`pr-aberta` →
 *   `mergeada`), `rescans_done`/`findings_depth` maiores, `review_1_5b_has_p2`
 *   de `false` para `true` e `goal.last_convergence_scan` de `at` posterior.
 *   Com isso o plano final passa a estar à frente de 6 das 31 cópias (só
 *   `status` não fazia nenhuma passar), e nenhuma cópia fica à frente do
 *   final. A ordem entre os dois lados continua vindo só de `timeline`/`pr`.
 *
 * **Reversão pelo sync (#14813, rodada 261204):** o bisync pode gravar por
 * cima do `plan.json` vivo uma versão ANTIGA que esta mesma máquina escreveu;
 * aí as cópias de conflito guardam o lado antigo e as escritas perdidas não
 * ficam em lugar nenhum do `data/`. Antes do contrato acima, o plano vivo é
 * conferido contra a sombra local (`plan-local-shadow.ts`, fora do `data/`):
 * vivo idêntico a um estado já visto, mesma sessão e com menos progresso →
 * o estado mais recente da sombra volta, `status: "shadow-restored"`.
 *
 * Fail-soft: erro de I/O ao listar o diretório → `clean` (o leitor segue com
 * o comportamento de antes, que já trata ausência).
 */

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { issueKeyOfPlanEntry, studioNumberOfIssueKey } from "./issue-key.ts";
import { normalizeIssues } from "./plan-issues-normalize.ts";
import { reconcilePlanWithLocalShadow } from "./plan-local-shadow.ts";
import { RCLONE_CONFLICT_SUFFIX_RE, rcloneConflictOriginalName } from "./sync-conflict-copy.ts";

/** `plan-300-safeBackup-0001.json` → captura o número da cópia. Aceita
 * qualquer nome de máquina (inclusive com hífen) entre `plan-` e `-safeBackup-`. */
const PLAN_SAFE_BACKUP_RE = /^plan-.+-safeBackup-(\d+)\.json$/;

/** Número da cópia de conflito de `plan.json` (`NNNN` do OneDrive ou `N` do
 * rclone, #12380); `null` se `name` não é cópia de conflito do plano. */
function planConflictSeq(name: string): number | null {
  const onedrive = PLAN_SAFE_BACKUP_RE.exec(name);
  if (onedrive) return Number(onedrive[1]);
  if (rcloneConflictOriginalName(name) === "plan.json") {
    return Number(RCLONE_CONFLICT_SUFFIX_RE.exec(name)![1]);
  }
  return null;
}

/** Cópia de conflito de `plan.json`: `plan-{máquina}-safeBackup-NNNN.json`
 * (OneDrive) ou `plan.json.conflictN` (rclone bisync, #12380). */
export function isPlanSafeBackupName(name: string): boolean {
  return planConflictSeq(name) !== null;
}

export interface PlanSafeBackupFile {
  path: string;
  name: string;
  seq: number;
  mtimeMs: number;
}

/** Lista as cópias de conflito do plano em `dir` (`plan-*-safeBackup-*.json`
 * e `plan.json.conflictN`, #12380), mais recente primeiro. */
export function findPlanSafeBackups(dir: string): PlanSafeBackupFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: PlanSafeBackupFile[] = [];
  for (const name of names) {
    const seq = planConflictSeq(name);
    if (seq === null) continue;
    const path = join(dir, name);
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    out.push({ path, name, seq, mtimeMs });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || b.seq - a.seq);
}

export type PlanSafeBackupRecovery =
  | { status: "clean" }
  | { status: "restored"; from: string; backups: string[] }
  | { status: "unrecoverable"; backups: string[] }
  | { status: "backup-alongside"; backups: string[] }
  | { status: "promoted"; from: string; demotedTo: string; backups: string[] }
  | { status: "shadow-restored"; shadowPath: string; backups: string[] };

/** Marcos por issue que a dominância compara (#13687): `timeline` e `pr`. */
interface PlanProgressFacts {
  timeline: Map<string, Map<string, string>>;
  pr: Map<string, string>;
}

function planProgressFacts(plan: Record<string, unknown>): PlanProgressFacts {
  const timeline = new Map<string, Map<string, string>>();
  const pr = new Map<string, string>();
  for (const entry of normalizeIssues<Record<string, unknown>>(plan)) {
    const key = issueKeyOfPlanEntry(entry);
    if (!key) continue;
    const tl = entry?.timeline;
    if (tl && typeof tl === "object" && !Array.isArray(tl)) {
      const events = new Map<string, string>();
      for (const [event, ts] of Object.entries(tl as Record<string, unknown>)) {
        if (ts !== null && ts !== undefined && ts !== "") events.set(event, String(ts));
      }
      if (events.size > 0) timeline.set(key, events);
    }
    const rawPr = entry?.pr;
    if ((typeof rawPr === "number" && Number.isFinite(rawPr)) || (typeof rawPr === "string" && rawPr.trim() !== "")) {
      pr.set(key, String(rawPr).trim().replace(/^#/, ""));
    }
  }
  return { timeline, pr };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * `true` quando o valor do vivo está contido no da cópia (#13703): `null`/
 * ausente no vivo cabe em qualquer coisa; objeto → cada chave do vivo
 * contida na mesma chave da cópia; array → o vivo é prefixo da cópia
 * (elemento a elemento, com a mesma regra); escalar → igual. Pura.
 */
function liveValueContainedIn(live: unknown, copy: unknown): boolean {
  if (live === null || live === undefined) return true;
  if (Array.isArray(live)) {
    if (!Array.isArray(copy) || copy.length < live.length) return false;
    return live.every((v, i) => liveValueContainedIn(v, copy[i]));
  }
  if (isPlainObject(live)) {
    if (!isPlainObject(copy)) return false;
    return Object.keys(live).every((k) => liveValueContainedIn(live[k], copy[k]));
  }
  return Object.is(live, copy);
}

/** Campos de cada issue que a dominância trata à parte: identidade (`number`,
 * `ref`, já usados na chave), os marcos normalizados por `planProgressFacts`
 * e `status`, que aceita avanço na ordem de `PLAN_ISSUE_STATUS_RANK` (#13717). */
const ISSUE_FIELDS_COMPARED_APART = new Set(["number", "ref", "timeline", "pr", "status"]);

/**
 * Ordem conhecida do `status` de uma issue do plano durante a rodada (#13717):
 * 0 = na fila (ainda não despachada), 1 = em voo (despachada, PR aberta),
 * 2 = desfecho registrado do PR. Um `status` só pode andar para um posto
 * MAIOR; fora desta tabela (`pulada`, `fora-da-rodada-por-track`, os
 * `fechada-*` e os ~80 valores livres que as rodadas já gravaram) vale a
 * igualdade estrita do #13703, porque não há ordem a seguir.
 *
 * O desfecho (posto 2) é o mesmo conjunto de `PR_ACCOUNTED_STATUSES`
 * (`pr-terminal-state.ts`) mais o `merged` legado. Dois desfechos diferentes
 * (`mergeada` contra `draft-ci-vermelho`) são divergência, não avanço.
 */
export const PLAN_ISSUE_STATUS_RANK: ReadonlyMap<string, number> = new Map([
  ["elegivel", 0],
  ["elegivel_especial", 0],
  ["pendente", 0],
  ["pre-classificada", 0],
  ["nao-tentada", 0],
  ["em-andamento", 1],
  ["em_andamento", 1],
  ["em-implementacao", 1],
  ["pr-aberta", 1],
  ["em-review", 1],
  ["mergeada", 2],
  ["merged", 2],
  ["draft-ci-vermelho", 2],
  ["retida-para-editor", 2],
  ["fechada-sem-merge", 2],
]);

/**
 * `true` quando o `status` do vivo cabe no da cópia (#13717): igual, ausente
 * no vivo, ou os dois na tabela `PLAN_ISSUE_STATUS_RANK` com a cópia num posto
 * maior (`pr-aberta` → `mergeada`, `elegivel` → `pr-aberta`). Pura.
 */
export function planIssueStatusContainedIn(live: unknown, copy: unknown): boolean {
  if (live === null || live === undefined || Object.is(live, copy)) return true;
  if (typeof live !== "string" || typeof copy !== "string") return false;
  const from = PLAN_ISSUE_STATUS_RANK.get(live);
  const to = PLAN_ISSUE_STATUS_RANK.get(copy);
  return from !== undefined && to !== undefined && to > from;
}

/** Contadores de topo que só crescem durante a rodada (#13717): a cópia pode
 * ter valor MAIOR ou igual ao do vivo. */
const PLAN_MONOTONE_COUNTERS: ReadonlySet<string> = new Set(["rescans_done", "findings_depth"]);

/** Flags de topo que só passam de `false` para `true` na rodada (#13717). */
const PLAN_MONOTONE_FLAGS: ReadonlySet<string> = new Set(["review_1_5b_has_p2"]);

/**
 * Campo de topo do vivo contido no da cópia, com os avanços conhecidos da
 * rodada (#13717) além do subconjunto do #13703: contador de
 * `PLAN_MONOTONE_COUNTERS` maior na cópia, flag de `PLAN_MONOTONE_FLAGS` de
 * `false` para `true`, e `goal.last_convergence_scan` substituído por uma
 * varredura de `at` posterior (o objeto inteiro: `novas_encontradas` é da
 * varredura, não acumula). O resto de `goal` segue o subconjunto. Pura.
 */
function planTopFieldContained(key: string, live: unknown, copy: unknown): boolean {
  if (liveValueContainedIn(live, copy)) return true;
  if (PLAN_MONOTONE_COUNTERS.has(key)) {
    return typeof live === "number" && typeof copy === "number" && copy >= live;
  }
  if (PLAN_MONOTONE_FLAGS.has(key)) return live === false && copy === true;
  if (key === "goal" && isPlainObject(live) && isPlainObject(copy)) {
    for (const [k, v] of Object.entries(live)) {
      if (k === "last_convergence_scan" && convergenceScanAdvanced(v, copy[k])) continue;
      if (!liveValueContainedIn(v, copy[k])) return false;
    }
    return true;
  }
  return false;
}

/** `true` quando a varredura da cópia é posterior (ou a mesma) à do vivo,
 * pelo `at` ISO (#13717). `at` ausente/ilegível em qualquer lado → `false`. */
function convergenceScanAdvanced(live: unknown, copy: unknown): boolean {
  if (!isPlainObject(live) || !isPlainObject(copy)) return false;
  const a = Date.parse(String(live.at ?? ""));
  const b = Date.parse(String(copy.at ?? ""));
  return Number.isFinite(a) && Number.isFinite(b) && b >= a;
}

/**
 * `true` quando todo campo do vivo fora de `timeline`/`pr` está contido na
 * cópia (#13703): os de topo (exceto `issues`) e os de cada issue, pareadas
 * pela chave. Issue do vivo ausente da cópia → `false`. Desde o #13717 os
 * avanços conhecidos contam como contidos: `status` na ordem de
 * `PLAN_ISSUE_STATUS_RANK` e os campos de topo de `planTopFieldContained`.
 * Pura.
 */
function planOtherFieldsContained(live: Record<string, unknown>, copy: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(live)) {
    if (k === "issues") continue;
    if (!planTopFieldContained(k, v, copy[k])) return false;
  }
  const copyByKey = new Map<string, Record<string, unknown>>();
  for (const entry of normalizeIssues<Record<string, unknown>>(copy)) {
    const key = isPlainObject(entry) ? issueKeyOfPlanEntry(entry) : null;
    if (key) copyByKey.set(key, entry);
  }
  for (const entry of normalizeIssues<Record<string, unknown>>(live)) {
    if (!isPlainObject(entry)) continue;
    const key = issueKeyOfPlanEntry(entry);
    if (!key) continue;
    const other = copyByKey.get(key);
    if (!other) return false;
    if (!planIssueStatusContainedIn(entry.status, other.status)) return false;
    for (const [field, v] of Object.entries(entry)) {
      if (ISSUE_FIELDS_COMPARED_APART.has(field)) continue;
      if (!liveValueContainedIn(v, other[field])) return false;
    }
  }
  return true;
}

/**
 * `true` quando `copy` está estritamente à frente de `live` (#13687, #13703):
 * mesmo `session_id` (quando algum dos dois tem), cada marco de `timeline` e
 * cada `pr` do vivo aparece na cópia com o MESMO valor, todo outro campo do
 * vivo (topo e por issue) está contido na cópia, e a cópia tem ao menos um
 * marco ou `pr` que o vivo não tem. Pura.
 */
export function planCopyIsAheadOf(live: Record<string, unknown>, copy: Record<string, unknown>): boolean {
  if ((live.session_id ?? null) !== (copy.session_id ?? null)) return false;
  if (!planOtherFieldsContained(live, copy)) return false;
  const a = planProgressFacts(live);
  const b = planProgressFacts(copy);
  for (const [key, events] of a.timeline) {
    const other = b.timeline.get(key);
    if (!other) return false;
    for (const [event, ts] of events) if (other.get(event) !== ts) return false;
  }
  for (const [key, value] of a.pr) if (b.pr.get(key) !== value) return false;
  for (const [key, events] of b.timeline) {
    const mine = a.timeline.get(key);
    for (const event of events.keys()) if (!mine?.has(event)) return true;
  }
  for (const key of b.pr.keys()) if (!a.pr.has(key)) return true;
  return false;
}

/** Algo que a cópia de conflito tem e o plano vivo não (#17931). */
export interface PlanCopyExtra {
  /** Ex.: `issues[#17930].timeline.merged`, `waves[1]`, `resume_state.phase`. */
  path: string;
  /** `ausente`: o vivo não tem o campo; `difere`: os dois têm, com valores diferentes. */
  kind: "ausente" | "difere";
  copy: unknown;
  live: unknown;
}

function isBlank(v: unknown): boolean {
  return v === null || v === undefined || v === "";
}

/** Diferenças da cópia para o vivo, recursivo. Objeto: chave a chave; array:
 * posição a posição (o vivo pode ter itens a mais no fim). */
function collectExtras(path: string, copy: unknown, live: unknown, out: PlanCopyExtra[]): void {
  if (isBlank(copy) || Object.is(copy, live)) return;
  if (isBlank(live)) {
    out.push({ path, kind: "ausente", copy, live });
    return;
  }
  if (Array.isArray(copy) && Array.isArray(live)) {
    copy.forEach((v, i) => collectExtras(`${path}[${i}]`, v, live[i], out));
    return;
  }
  if (isPlainObject(copy) && isPlainObject(live)) {
    for (const [k, v] of Object.entries(copy)) collectExtras(`${path}.${k}`, v, live[k], out);
    return;
  }
  out.push({ path, kind: "difere", copy, live });
}

/** `status` de fila (posto 0) que o vivo já trocou por outro fora da fila,
 * inclusive os sem posto (`pulada`). Só para a comparação, nunca para promover. */
function leftTheQueue(copy: unknown, live: unknown): boolean {
  if (typeof copy !== "string" || typeof live !== "string" || live === "") return false;
  return PLAN_ISSUE_STATUS_RANK.get(copy) === 0 && PLAN_ISSUE_STATUS_RANK.get(live) !== 0;
}

/**
 * O que `copy` tem além de `live`, campo a campo (#17931). Lista vazia = tudo
 * da cópia está no vivo, igual ou numa versão anterior pelos mesmos avanços
 * conhecidos da promoção (#13717: `status` por posto, contadores, flag,
 * `goal.last_convergence_scan`). Qualquer outro valor diferente é listado: não
 * há como saber qual lado é o mais novo. Pura.
 */
export function planCopyExtras(live: Record<string, unknown>, copy: Record<string, unknown>): PlanCopyExtra[] {
  const out: PlanCopyExtra[] = [];
  for (const [k, v] of Object.entries(copy)) {
    if (k === "issues" || planTopFieldContained(k, v, live[k])) continue;
    collectExtras(k, v, live[k], out);
  }
  const liveByKey = new Map<string, Record<string, unknown>>();
  for (const entry of normalizeIssues<Record<string, unknown>>(live)) {
    const key = isPlainObject(entry) ? issueKeyOfPlanEntry(entry) : null;
    if (key) liveByKey.set(key, entry);
  }
  normalizeIssues<Record<string, unknown>>(copy).forEach((entry, i) => {
    if (!isPlainObject(entry)) return;
    const key = issueKeyOfPlanEntry(entry);
    const other = key ? liveByKey.get(key) : undefined;
    const studio = key ? studioNumberOfIssueKey(key) : null;
    const label = `issues[${studio !== null ? `#${studio}` : (key ?? `índice ${i}`)}]`;
    if (!other) {
      out.push({ path: label, kind: "ausente", copy: entry, live: undefined });
      return;
    }
    for (const [field, v] of Object.entries(entry)) {
      if (field === "number" || field === "ref") continue;
      if (field === "status" && (planIssueStatusContainedIn(v, other.status) || leftTheQueue(v, other.status))) continue;
      if (field === "pr" && String(v).replace(/^#/, "") === String(other.pr).replace(/^#/, "")) continue;
      collectExtras(`${label}.${field}`, v, other[field], out);
    }
  });
  return out;
}

export interface PlanCopyComparison {
  path: string;
  name: string;
  /** `null` quando a cópia ou o vivo não foi lido como objeto JSON: nunca é redundante. */
  extras: PlanCopyExtra[] | null;
  /** Qual lado não foi lido; os dois podem ser `true`. */
  liveUnreadable: boolean;
  copyUnreadable: boolean;
}

/** `true` só quando a cópia foi lida e não tem nada além do vivo. */
export function isRedundantPlanCopy(c: PlanCopyComparison): boolean {
  return c.extras !== null && c.extras.length === 0;
}

/** Compara cada cópia com o plano vivo. Só leitura. */
export function comparePlanCopies(planPath: string, copyPaths: readonly string[]): PlanCopyComparison[] {
  const liveRaw = isValidPlanJson(planPath);
  const live = liveRaw === null ? null : parsePlanObject(liveRaw);
  return copyPaths.map((path) => {
    const raw = isValidPlanJson(path);
    const copy = raw === null ? null : parsePlanObject(raw);
    const extras = live !== null && copy !== null ? planCopyExtras(live, copy) : null;
    return { path, name: basename(path), extras, liveUnreadable: live === null, copyUnreadable: copy === null };
  });
}

function parsePlanObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Próximo `plan.json.conflictN` livre em `dir`. */
function nextFreeConflictPath(dir: string): string {
  for (let n = 1; ; n++) {
    const p = join(dir, `plan.json.conflict${n}`);
    if (!existsSync(p)) return p;
  }
}

function isValidPlanJson(path: string): string | null {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * Detecta cópias de conflito (OneDrive ou rclone, #12380) ao lado de `planPath` e, se o plano
 * vivo sumiu, restaura a mais recente. Ver contrato no docblock do módulo.
 * Só age quando o basename é `plan.json`.
 */
export function recoverPlanFromSafeBackup(planPath: string): PlanSafeBackupRecovery {
  if (basename(planPath) !== "plan.json") return { status: "clean" };
  const backups = findPlanSafeBackups(dirname(planPath));
  const backupPaths = backups.map((b) => b.path);
  // #14813: o sync pode reverter o plano vivo a um estado antigo que esta
  // máquina mesma escreveu; as escritas perdidas não estão em cópia nenhuma,
  // só na sombra local (fora do data/). Roda antes do contrato das cópias.
  const shadow = reconcilePlanWithLocalShadow(planPath);
  if (shadow.action === "restored") {
    return { status: "shadow-restored", shadowPath: shadow.shadowPath, backups: backupPaths };
  }
  if (backups.length === 0) return { status: "clean" };

  if (existsSync(planPath)) return promoteCopyAheadOrWarn(planPath, backups, backupPaths);

  const b = pickRestoreCandidate(backups);
  if (b === null) return { status: "unrecoverable", backups: backupPaths };
  try {
    writeFileAtomic(planPath, b.raw);
  } catch {
    return { status: "unrecoverable", backups: backupPaths };
  }
  try {
    const mtime = new Date(b.mtimeMs);
    utimesSync(planPath, mtime, mtime);
  } catch {
    // mtime é refinamento (watchdog); o conteúdo já foi restaurado.
  }
  return { status: "restored", from: b.path, backups: backupPaths };
}

/**
 * Cópia a restaurar quando o plano sumiu (#13703): parte da válida de maior
 * mtime e troca por qualquer outra que esteja à frente dela
 * (`planCopyIsAheadOf`), até nenhuma estar. Sem isso, um vivo rebaixado numa
 * promoção anterior (`plan.json.conflictN`, atrasado mas com o mtime do vivo,
 * que no bisync `--conflict-resolve newer` é o maior) voltaria no lugar da
 * versão à frente. `null` se nenhuma cópia é um objeto JSON válido.
 */
function pickRestoreCandidate(
  backups: PlanSafeBackupFile[],
): { path: string; raw: string; mtimeMs: number } | null {
  const valid: { path: string; raw: string; mtimeMs: number; plan: Record<string, unknown> }[] = [];
  for (const b of backups) {
    const raw = isValidPlanJson(b.path);
    if (raw !== null) valid.push({ path: b.path, raw, mtimeMs: b.mtimeMs, plan: parsePlanObject(raw)! });
  }
  if (valid.length === 0) return null;
  let best = valid[0];
  // "À frente" é estrito (cada troca acrescenta marco), então o laço termina.
  for (let changed = true; changed; ) {
    changed = false;
    for (const c of valid) {
      if (c !== best && planCopyIsAheadOf(best.plan, c.plan)) {
        best = c;
        changed = true;
      }
    }
  }
  return best;
}

/**
 * Plano vivo presente (#13687): promove a cópia válida mais à frente (ver
 * `planCopyIsAheadOf`), guardando antes o vivo como `plan.json.conflict{N}`.
 * Sem cópia à frente, ou se qualquer escrita falhar, fica o comportamento de
 * sempre (`backup-alongside`, vivo intocado).
 */
function promoteCopyAheadOrWarn(
  planPath: string,
  backups: PlanSafeBackupFile[],
  backupPaths: string[],
): PlanSafeBackupRecovery {
  const alongside: PlanSafeBackupRecovery = { status: "backup-alongside", backups: backupPaths };
  let liveRaw: string;
  let liveMtimeMs: number;
  try {
    liveRaw = readFileSync(planPath, "utf8");
    liveMtimeMs = statSync(planPath).mtimeMs;
  } catch {
    return alongside;
  }
  const live = parsePlanObject(liveRaw);
  if (live === null) return alongside;

  let best: { path: string; raw: string; plan: Record<string, unknown> } | null = null;
  for (const b of backups) {
    const raw = isValidPlanJson(b.path);
    if (raw === null) continue;
    const plan = parsePlanObject(raw)!;
    if (planCopyIsAheadOf(best?.plan ?? live, plan)) best = { path: b.path, raw, plan };
  }
  if (best === null) return alongside;

  const demotedTo = nextFreeConflictPath(dirname(planPath));
  try {
    writeFileAtomic(demotedTo, liveRaw);
  } catch {
    return alongside;
  }
  try {
    // #13703: o rebaixado guarda o mtime do vivo, não "agora" — senão vira a
    // cópia mais nova e o restauro (plano ausente) a escolheria.
    const mtime = new Date(liveMtimeMs);
    utimesSync(demotedTo, mtime, mtime);
  } catch {
    // mtime é refinamento; o restauro também ranqueia por dominância.
  }
  // #13703: relê o vivo logo antes da troca. Se outro escritor (log-event,
  // watchdog) gravou desde a comparação, a decisão foi sobre um conteúdo que
  // não existe mais: não promove e desfaz o rebaixado recém-criado.
  let currentRaw: string | null;
  try {
    currentRaw = readFileSync(planPath, "utf8");
  } catch {
    currentRaw = null;
  }
  if (currentRaw !== liveRaw) {
    try {
      unlinkSync(demotedTo);
    } catch {
      // cópia idêntica a uma versão antiga do vivo: inofensiva se ficar.
    }
    return alongside;
  }
  try {
    writeFileAtomic(planPath, best.raw);
  } catch {
    return alongside;
  }
  return { status: "promoted", from: best.path, demotedTo, backups: backupPaths };
}

/**
 * Leitura SOMENTE LEITURA da cópia de conflito (#11768): devolve o conteúdo
 * do `plan-*-safeBackup-*.json` válido mais recente ao lado de `planPath`,
 * sem gravar nada no disco. Para exibidores (statusline) que rodam a cada
 * ~30s em toda máquina e não podem virar escritores no `data/` sincronizado
 * pelo OneDrive — o restauro (`recoverPlanFromSafeBackup`) fica com os
 * leitores da própria rodada (coordenador, gates, run-nightly-chain).
 * `null` quando o basename não é `plan.json`, não há backup ou nenhum é um
 * objeto JSON válido.
 */
export function readLatestPlanSafeBackup(planPath: string): Record<string, unknown> | null {
  return findLatestValidPlanSafeBackup(planPath)?.plan ?? null;
}

/**
 * Mesmo critério de `readLatestPlanSafeBackup`, devolvendo também o arquivo e
 * o mtime da cópia lida — a statusline mede a idade da rodada pelo mtime
 * (`isStaleDevelopPlan`); sem `plan.json` em disco, a idade é a do backup
 * (o que o restauro de `recoverPlanFromSafeBackup` preservaria). Só leitura.
 */
export function findLatestValidPlanSafeBackup(
  planPath: string,
): { path: string; mtimeMs: number; plan: Record<string, unknown> } | null {
  if (basename(planPath) !== "plan.json") return null;
  for (const b of findPlanSafeBackups(dirname(planPath))) {
    const raw = isValidPlanJson(b.path);
    if (raw !== null) return { path: b.path, mtimeMs: b.mtimeMs, plan: JSON.parse(raw) as Record<string, unknown> };
  }
  return null;
}

/** Aviso do `backup-alongside` já com a comparação feita (#17931). */
function describeAlongside(planPath: string, backups: string[]): string {
  const compared = comparePlanCopies(planPath, backups);
  const extra = compared.filter((c) => !isRedundantPlanCopy(c));
  const cmd = `npx tsx scripts/compare-plan-copies.ts --plan ${planPath}`;
  const head = `[plan-safe-backup] cópia(s) de conflito de sync ao lado de ${planPath}: ${backups.join(", ")} — o plano vivo foi mantido; `;
  if (compared.some((c) => c.liveUnreadable)) {
    const bad = compared.filter((c) => c.copyUnreadable).map((c) => c.name);
    return (
      `${head}o plano vivo está ilegível (não é um objeto JSON): nada foi comparado e nenhuma cópia conta como redundante` +
      `${bad.length > 0 ? ` (cópia(s) também ilegível(is): ${bad.join(", ")})` : ""}. ` +
      `Recuperar o plano vivo antes de rodar ${cmd} (#10579, #17931).`
    );
  }
  if (extra.length === 0) {
    return `${head}nenhuma tem nada além dele (conferido campo a campo), nada a mesclar. Arquivar: ${cmd} --archive (#17931).`;
  }
  const detail = extra.map((c) =>
    c.extras === null
      ? `${c.name}: cópia ilegível`
      : `${c.name}: ${c.extras.length} campo(s) (${c.extras.slice(0, 5).map((e) => e.path).join(", ")}${c.extras.length > 5 ? ", ..." : ""})`,
  );
  return `${head}com algo além dele: ${detail.join("; ")}. Conferir com ${cmd} antes de mesclar (#10579, #17931).`;
}

/** Mensagem humana (stderr) para os status que exigem atenção; `null` em `clean`. */
export function describePlanSafeBackupRecovery(planPath: string, r: PlanSafeBackupRecovery): string | null {
  switch (r.status) {
    case "clean":
      return null;
    case "restored":
      return (
        `[plan-safe-backup] ${planPath} tinha sumido (conflito de sync) — restaurado de ${r.from}. ` +
        `Backup mantido; confira se as últimas escritas da rodada (dispatch, ondas) estão no plano (#10579).`
      );
    case "unrecoverable":
      return (
        `[plan-safe-backup] ${planPath} ausente e nenhuma cópia de conflito pôde ser restaurada (JSON inválido ou falha de escrita) ` +
        `(${r.backups.join(", ")}) — nada restaurado; recuperar à mão (#10579).`
      );
    case "backup-alongside":
      return describeAlongside(planPath, r.backups);
    case "promoted":
      return (
        `[plan-safe-backup] ${planPath} estava ATRÁS de uma cópia de conflito de sync (timeline/pr) — ` +
        `promovida ${r.from}; o plano anterior foi guardado em ${r.demotedTo} (#13687).`
      );
    case "shadow-restored":
      return (
        `[plan-safe-backup] ${planPath} tinha VOLTADO a um estado antigo já visto nesta máquina (reversão do sync) — ` +
        `restaurado o estado mais recente da sombra local ${r.shadowPath}` +
        (r.backups.length > 0 ? `; cópias de conflito ao lado: ${r.backups.join(", ")}` : "") +
        ` (#14813).`
      );
  }
}

/** Atalho para leitores: recupera e imprime o aviso em stderr. */
export function recoverPlanFromSafeBackupWithWarning(planPath: string): PlanSafeBackupRecovery {
  const r = recoverPlanFromSafeBackup(planPath);
  const msg = describePlanSafeBackupRecovery(planPath, r);
  if (msg) console.error(msg);
  return r;
}

/**
 * Resultado de `readPlanJson` (#11721). `missing` e `unreadable` nunca se
 * confundem com "plano vazio": quem consome decide falhar alto ou seguir
 * fail-soft, mas não pode tratar a ausência como "rodada sem PRs".
 */
export type PlanJsonRead =
  | { status: "ok"; plan: Record<string, unknown>; recovery: PlanSafeBackupRecovery }
  | { status: "missing"; message: string; recovery: PlanSafeBackupRecovery }
  | { status: "unreadable"; message: string; recovery: PlanSafeBackupRecovery };

/**
 * Leitor único de `plan.json` de rodada (#11721, recorrência da #10579 na
 * rodada 261030c). Antes de ler, tenta recuperar a cópia de conflito do
 * OneDrive (`plan-*-safeBackup-*.json`) ou do rclone (`plan.json.conflictN`,
 * #12380) e emite o aviso pelo `warn` (default
 * stderr). Depois:
 *
 * - plano presente e objeto JSON → `ok`;
 * - plano ausente (sem backup, ou backup irrecuperável) → `missing`, com a
 *   lista de backups na mensagem quando houver;
 * - JSON inválido ou não-objeto → `unreadable`.
 */
export function readPlanJson(
  planPath: string,
  opts: { warn?: (msg: string) => void } = {},
): PlanJsonRead {
  const warn = opts.warn ?? ((m: string) => console.error(m));
  const recovery = recoverPlanFromSafeBackup(planPath);
  const note = describePlanSafeBackupRecovery(planPath, recovery);
  if (note) warn(note);

  if (!existsSync(planPath)) {
    const backups = recovery.status === "unrecoverable" ? ` (cópias de conflito ilegíveis: ${recovery.backups.join(", ")})` : "";
    return { status: "missing", message: `plan.json não encontrado: ${planPath}${backups}`, recovery };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(planPath, "utf8"));
  } catch (err) {
    return { status: "unreadable", message: `plan.json ilegível (${planPath}): ${(err as Error).message}`, recovery };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "unreadable", message: `plan.json não é um objeto JSON (${planPath})`, recovery };
  }
  return { status: "ok", plan: parsed as Record<string, unknown>, recovery };
}
