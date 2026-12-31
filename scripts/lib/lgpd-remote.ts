/**
 * lgpd-remote.ts (#16384) — os stores remotos do pedido de exclusão, com os
 * clientes que o repo já usa. Cada função devolve o resultado do seu store;
 * erro inesperado sobe para o chamador, que o reporta sem parar os outros.
 * Sem `execute`, só lê.
 */

import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APOIADOR_SECRET_ENV,
  ApoiadorCredenciaisError,
  apoiadorEpocaKvKey,
  assertSegredoCoerente,
  parseEpoca,
  resolveApoiadorSecrets,
} from "./apoiador-credenciais.ts";
import { chavesDeToken } from "./apoiador-chaves.ts";
import { beehiivApiBase, resolveBeehiivConfig } from "./beehiiv-config.ts";
import { makeBrevoMinimizer, minimizeBrevoTargets } from "./clarice-forget.ts";
import { createKvRestOps, KV_BULK_GET_MAX_KEYS, KvRestHttpError, kvRestBulkGet, type KvOps } from "./cloudflare-kv-rest.ts";
import { DIARIA_EIA_URL } from "./canonical-urls.ts";
import { dohFetch } from "./doh-fetch.ts";
import { findSubscriberByEmail, kitFetch } from "./kit-client.ts";
import { getSubscriberById, unsubscribeKitSubscriber } from "./kit-subscribers.ts";
import { KIT_EVENT_KEY_PREFIX } from "./kit-webhook-events-contract.ts";
import { maskEmail, redactEmails } from "./lgpd-forget-ledger.ts";
import type { StoreResult, Subject } from "./lgpd-local.ts";
import { FORM_HISTORY_PREFIX, formDraftKey, formResponseKey, normalizeFormEmail } from "./onboarding-form-contract.ts";
import { buildPurgePlan } from "./purge-leaderboard-plan.ts";
import { META_ADS_AD_ACCOUNT_ID } from "./meta-ads-ingest.ts";
import {
  dropFromRemovedState,
  META_REMOVED_STATE,
  MetaApiError,
  metaEmailHash,
  metaToken,
  metaWriteToken,
  readMetaPublicosConfig,
  removeFromAudience,
  resolveListAudiences,
} from "./meta-publicos.ts";
import { purgeScoreCounterDo, type PurgeScoreCounterFetchFn } from "./purge-score-counter-do.ts";
import { listStatsDoPending, markStatsDoPending, subtractStatsDo } from "./stats-do-resync.ts"; // #17331
import { deleteVotesAndAdjustStats } from "./purge-vote-stats.ts";
import { apoioDesdeKvKey } from "./shared/apoiador-meses.ts";
import { eleitorHash } from "./shared/voto-tema-core.ts";
import {
  apoiadorConteudoKvKey,
  apoiadorConteudoPorEmailKvKey,
  apoiadorTokenKvKey,
  computeApoiadorConteudoToken,
  computeApoiadorToken,
} from "./shared/apoiador-token.ts";
import { apoioGateTokenKvKey, computeApoioGateToken } from "./shared/apoio-gate-token.ts";
import { apoioLevelKvKey } from "./shared/apoio-level-verify.ts";
import { computePrefToken, prefRecordKvKey, prefTokenKvKey } from "./shared/apoio-preferencias.ts";
import { computePollToken, computePollTokenEmail, pollTokenKvKey } from "./shared/poll-token.ts";
import {
  isQuizNivelSessao,
  isQuizNivelVid,
  QUIZ_NIVEL_COMENTARIO_KV_PREFIX,
  QUIZ_NIVEL_KV_PREFIX,
  QUIZ_NIVEL_TTL_SECONDS,
  quizNivelKeySessao,
} from "./shared/quiz-nivel.ts";
import { subscriberKvKey } from "./shared/subscriber-verify.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface RemoteCtx {
  subject: Subject;
  execute: boolean;
  env: NodeJS.ProcessEnv;
  /** Comprovante (sem dado pessoal) de quando o Kit foi cancelado, entre rodadas. */
  cancelReceipt?: string;
  /** `data/`, para tirar a pessoa do registro local das remoções da Meta. */
  dataDir?: string;
  /** #17250: `true` = o resultado do quiz ainda não foi resolvido; o passo do Kit
   * não limpa `KIT_QUIZ_LINK_FIELDS`, os caminhos até o registro. */
  keepQuizLinks?: boolean;
  /** O Worker do É IA? é chamado por DoH (DNS local do editor); injetável em teste. */
  pollFetch?: PurgeScoreCounterFetchFn;
}

const unverified = (name: string): StoreResult => ({ status: "nao_verificado", detail: `${name} ausente no ambiente` });

function summary(ctx: RemoteCtx, count: number, what: string): StoreResult {
  if (count === 0) return { status: "nada", detail: "sem registro" };
  return { status: "ok", detail: `${count} ${what} ${ctx.execute ? "tratado(s)" : "a tratar"}` };
}

const KIT_FIELDS_PER_PUT = 10;
/** Sessão do quiz, gravada pela inscrição na aula (`workers/site/public/evento/delegueclaude/index.html`). */
const KIT_QUIZ_SESSION_FIELD = "quiz_sessao";
/** `_dia_vid` gravado no cadastro (`KIT_ORIGEM_EXTERNALID_FIELD` nos Workers). */
const KIT_VID_FIELD = "origem_external_id";
const KIT_QUIZ_LINK_FIELDS: readonly string[] = [KIT_QUIZ_SESSION_FIELD, KIT_VID_FIELD];

// ── Kit ───────────────────────────────────────────────────────────────────

export async function runKit(ctx: RemoteCtx, keyEnv: "KIT_API_KEY" | "KIT_CURSOS_API_KEY"): Promise<StoreResult> {
  const apiKey = ctx.env[keyEnv];
  if (!apiKey) return unverified(keyEnv);
  const config = { apiKey };
  const keep = new Set(ctx.keepQuizLinks === true ? KIT_QUIZ_LINK_FIELDS : []);
  const kept = new Set<string>();
  let count = 0;
  const left: string[] = [];
  for (const email of ctx.subject.emails) {
    const sub = await findSubscriberByEmail(email, config);
    if (!sub) continue;
    count++;
    if (keyEnv === "KIT_API_KEY") ctx.subject.kitIds.add(String(sub.id));
    if (!ctx.execute) continue;
    const full = await getSubscriberById(sub.id, config);
    const present = Object.entries(full.fields ?? {}).filter(([, v]) => v != null && v !== "");
    for (const [k] of present) if (keep.has(k)) kept.add(k);
    const filled = present.filter(([k]) => !keep.has(k));
    // Em lotes: acima de 10 campos o Kit responde 202 e grava depois, e a releitura
    // falharia à toa. https://developers.kit.com/api-reference/subscribers/update-a-subscriber
    const batches: string[][] = [];
    for (let i = 0; i < filled.length; i += KIT_FIELDS_PER_PUT) batches.push(filled.slice(i, i + KIT_FIELDS_PER_PUT).map(([k]) => k));
    if (full.first_name && batches.length === 0) batches.push([]);
    for (const keys of batches) {
      await kitFetch(`/subscribers/${sub.id}`, {
        method: "PUT",
        body: { email_address: full.email_address, first_name: null, fields: Object.fromEntries(keys.map((k) => [k, ""])) },
        config,
      });
    }
    if (full.state !== "cancelled") {
      await unsubscribeKitSubscriber(sub.id, config);
      if (keyEnv === "KIT_API_KEY") ctx.subject.kitCancelledNow.add(String(sub.id));
    }
    // Releitura: 2xx não prova que os campos saíram.
    const after = await getSubscriberById(sub.id, config);
    const stillFilled = Object.entries(after.fields ?? {})
      .filter(([k, v]) => v != null && v !== "" && !keep.has(k))
      .map(([k]) => k);
    if (after.first_name) stillFilled.unshift("first_name");
    if (stillFilled.length > 0) left.push(`sobrou atributo: ${stillFilled.join(", ")}`);
    if (after.state === "active") left.push("continua ativo");
  }
  if (left.length > 0) return { status: "falhou", detail: `${left.join("; ")} (rode de novo; se persistir, apagar no painel)` };
  const result = summary(ctx, count, "assinante(s)");
  if (kept.size === 0) return result;
  return { ...result, detail: `${result.detail}; mantido até o passo quiz-nivel dar certo: ${[...kept].join(", ")}` };
}

// ── Brevo ─────────────────────────────────────────────────────────────────

export async function runBrevo(
  ctx: RemoteCtx,
  keyEnv: "BREVO_CLARICE_API_KEY" | "BREVO_DIARIA_API_KEY",
): Promise<StoreResult & { found: boolean }> {
  const apiKey = ctx.env[keyEnv];
  if (!apiKey) return { ...unverified(keyEnv), found: false };
  const targets = [...ctx.subject.emails];
  if (!ctx.execute) {
    const { brevoGet } = await import("./brevo-client.ts");
    let count = 0;
    for (const email of targets) {
      const got = await brevoGet(apiKey, `/contacts/${encodeURIComponent(email)}`);
      if (got.status !== 404) count++;
    }
    return { ...summary(ctx, count, "contato(s)"), found: count > 0 };
  }
  const outcome = await minimizeBrevoTargets(await makeBrevoMinimizer(apiKey), targets);
  const { brevoGet } = await import("./brevo-client.ts");
  const left: string[] = [];
  const kept = new Set<string>();
  let count = 0;
  for (const [email, res] of Object.entries(outcome.results)) {
    if (res.status !== "ok") continue;
    count++;
    const stuck = [...(res.attributes_failed ?? [])];
    for (const k of res.attributes_kept) kept.add(k);
    // Releitura: 2xx não prova que os atributos saíram.
    const after = await brevoGet(apiKey, `/contacts/${encodeURIComponent(email)}`);
    const attributes = (after.body as { attributes?: Record<string, unknown> } | null)?.attributes ?? {};
    if ((after.body as { listIds?: unknown[] } | null)?.listIds?.length) left.push("continua em lista");
    for (const k of res.attributes_cleared) if (attributes[k] != null && attributes[k] !== "" && !stuck.includes(k)) stuck.push(k);
    if (stuck.length > 0) left.push(`sobrou atributo: ${stuck.join(", ")}`);
    if ((after.body as { emailBlacklisted?: boolean } | null)?.emailBlacklisted === false) left.push("continua fora da blacklist");
  }
  if (left.length > 0) {
    return { status: "falhou", detail: `${left.join("; ")} (blacklist e listas já valeram; limpar no painel)`, found: true };
  }
  // Número, data e booleano o minimizador não zera: fica para o painel.
  if (left.length === 0 && kept.size > 0) {
    return { status: "conferir", detail: `blacklist e listas tratadas; atributo não texto, conferir no painel: ${[...kept].join(", ")}`, found: true };
  }
  return { ...summary(ctx, count, "contato(s)"), found: outcome.found };
}

// ── Beehiiv ───────────────────────────────────────────────────────────────

export async function runBeehiiv(ctx: RemoteCtx): Promise<StoreResult> {
  const cfg = resolveBeehiivConfig(ctx.env);
  if (!cfg.ok) return { status: "nao_verificado", detail: cfg.reason };
  const base = `${beehiivApiBase()}/publications/${cfg.config.publicationId}/subscriptions`;
  const headers = { Authorization: `Bearer ${cfg.config.apiKey}` };
  let count = 0;
  let left = 0;
  for (const email of ctx.subject.emails) {
    const got = await fetch(`${base}/by_email/${encodeURIComponent(email)}`, { headers });
    if (got.status === 404) {
      await got.body?.cancel().catch(() => {});
      continue;
    }
    if (!got.ok) {
      await got.body?.cancel().catch(() => {});
      throw new Error(`Beehiiv GET assinatura: HTTP ${got.status}`);
    }
    const id = ((await got.json()) as { data?: { id?: string } }).data?.id;
    if (!id) throw new Error("Beehiiv GET assinatura: resposta sem data.id");
    count++;
    if (!ctx.execute) continue;
    const del = await fetch(`${base}/${encodeURIComponent(id)}`, { method: "DELETE", headers });
    await del.body?.cancel().catch(() => {});
    if (!del.ok && del.status !== 404) throw new Error(`Beehiiv DELETE assinatura: HTTP ${del.status}`);
    // Releitura: 2xx não prova que a assinatura saiu.
    const again = await fetch(`${base}/by_email/${encodeURIComponent(email)}`, { headers });
    await again.body?.cancel().catch(() => {});
    if (again.status !== 404) left++;
  }
  if (left > 0) return { status: "falhou", detail: `${left} assinatura(s) ainda aparecem depois do DELETE; rodar de novo` };
  return summary(ctx, count, "assinatura(s)");
}

// ── Meta: públicos de lista ───────────────────────────────────────────────

const META_EXPIRA = "os de pixel/regra não são tocados: expiram pela janela de retenção de cada um";

/**
 * #16533. `conferir` = depende de gente (token, permissão, termos, id, resposta
 * sem confirmação); `falhou` = a chamada deu erro e vale repetir. A Meta não
 * devolve membros: `ok` é o pedido aceito, não a prova de que a pessoa estava lá.
 *
 * `conferir` e não `nao_verificado` de propósito: sem token de escrita, um
 * `nao_verificado` pararia a limpeza local de TODO pedido. Em troca, o relatório
 * (já na simulação) manda tirar as variantes à mão antes do `--execute`, que
 * apaga os registros onde elas estão.
 */
export async function runMetaPublicos(ctx: RemoteCtx): Promise<StoreResult> {
  const hashes = [...new Set([...ctx.subject.emails].map(metaEmailHash))];
  if (ctx.execute && ctx.dataDir) dropFromRemovedState(resolve(ctx.dataDir, META_REMOVED_STATE), new Set(hashes));
  const variants = `são ${ctx.subject.emails.size} endereço(s) desta pessoa, contando as variantes dos registros locais (não impressas)`;
  const remove = `PASSO MANUAL: no Gerenciador de Anúncios, em Públicos, tirar TODOS de cada público de lista de clientes (ou recriar a lista sem eles); ${variants}`;
  // Na execução já não há "antes": `falhou` segura os registros locais, `conferir` não.
  const manualFor = (status: StoreResult["status"]) => {
    if (!ctx.execute) return `${remove}. Faça ANTES do --execute, que apaga os registros onde as variantes estão`;
    if (status === "falhou") return `${remove}. Os registros locais ficam enquanto houver falha: resolver e rodar de novo`;
    return `${remove}. Esta execução apaga os registros locais: use os endereços anotados na simulação`;
  };
  const token = metaToken(ctx.env);
  if (!token) return { status: "conferir", detail: `sem token da Meta no ambiente. ${manualFor("conferir")}; ${META_EXPIRA}` };
  const { listIds, ignoredIds } = readMetaPublicosConfig(resolve(ROOT, "platform.config.json"));
  const audiences = await resolveListAudiences({ accountId: META_ADS_AD_ACCOUNT_ID, token, configIds: listIds, ignoredIds });
  const problems = [...audiences.pending];
  // Na simulação não há como provar escrita; só com o token de leitura já se sabe que não há.
  if (!ctx.execute && !metaWriteToken(ctx.env)) problems.push({ detail: "sem token de escrita (FB_ACCESS_TOKEN_PERMANENTE)", manual: true });
  let done = 0;
  for (const id of audiences.ids) {
    if (!ctx.execute) continue;
    try {
      const { unconfirmed } = await removeFromAudience(id, hashes, token);
      if (unconfirmed > 0) problems.push({ detail: `público ${id}: resposta sem num_received, sem confirmação`, manual: true });
      else done++;
    } catch (e) {
      if (!(e instanceof MetaApiError)) throw e;
      // Com token de escrita, a recusa só aparece aqui: falha, para as variantes não sumirem antes.
      // 2635 (versão descontinuada) não se resolve neste pedido e segue manual.
      const manual = e.manual && (!metaWriteToken(ctx.env) || e.code === 2635);
      problems.push({ detail: `público ${id}: ${e.message}`, manual });
    }
  }
  const summaryText = ctx.execute
    ? `pedido de remoção aceito em ${done} de ${audiences.ids.length} público(s) de lista (a Meta não devolve membros)`
    : `${audiences.ids.length} público(s) de lista receberiam o pedido de remoção; ${variants}: se a execução não conseguir remover, faltará tirá-las à mão, então anote-as antes`;
  if (problems.length > 0) {
    const status = problems.every((p) => p.manual) ? "conferir" : "falhou";
    return { status, detail: `${summaryText}; ${problems.map((p) => p.detail).join("; ")}. ${manualFor(status)}; ${META_EXPIRA}` };
  }
  if (audiences.ids.length === 0) return { status: "nada", detail: `a conta não tem público de lista; ${META_EXPIRA}` };
  return { status: "ok", detail: `${summaryText}; ${META_EXPIRA}` };
}

// ── Quiz de nível de IA ───────────────────────────────────────────────────

const QUIZ_UNREADABLE_SHOWN = 10;
const QUIZ_EXPIRA = `expira ${QUIZ_NIVEL_TTL_SECONDS / 86400} dias depois de gravado`;

type Casamento = boolean | "conferir";

/** Chaves cujo registro satisfaz `casa`; `"conferir"` vai para `ambiguous`, que
 * ninguém apaga. Nenhum valor é impresso, nem em erro. */
async function quizKeysByValue(
  ctx: RemoteCtx,
  keys: string[],
  casa: (record: { vid?: unknown; comentario?: unknown }) => Casamento,
): Promise<{ matched: string[]; ambiguous: string[]; unreadable: string[] }> {
  const cfg = {
    accountId: ctx.env.CLOUDFLARE_ACCOUNT_ID!,
    token: ctx.env.CLOUDFLARE_API_TOKEN!,
    namespaceId: kvNamespaceId("cursos", "CURSOS_SUBSCRIBERS"),
  };
  const ops = createKvRestOps(cfg);
  const matched: string[] = [];
  const ambiguous: string[] = [];
  const unreadable: string[] = [];
  for (let i = 0; i < keys.length; i += KV_BULK_GET_MAX_KEYS) {
    const batch = keys.slice(i, i + KV_BULK_GET_MAX_KEYS);
    let values: Map<string, string | null>;
    try {
      values = await kvRestBulkGet(cfg, batch);
    } catch (e) {
      // Sem a mensagem original: ela pode trazer o corpo da resposta, com registros.
      throw new Error(`leitura em lote do KV falhou${e instanceof KvRestHttpError ? ` (HTTP ${e.status})` : ""}`);
    }
    // A listagem do KV ainda mostra por um tempo uma chave já apagada, e o lote
    // a devolve sem valor. Só a leitura individual (404) confirma; se ela achar
    // valor, o lote veio incompleto.
    const gone = new Set<string>();
    const missing = batch.filter((k) => values.get(k) == null);
    for (const key of missing) {
      let value: string | null;
      try {
        value = await ops.get(key);
      } catch {
        throw new Error("leitura individual do KV falhou");
      }
      if (value !== null) throw new Error(`leitura em lote do KV incompleta: ${missing.length} registro(s) sem valor`);
      gone.add(key);
    }
    for (const key of batch) {
      if (gone.has(key)) continue;
      let record: unknown;
      try {
        record = JSON.parse(values.get(key)!);
      } catch {
        record = null;
      }
      if (record === null || typeof record !== "object") {
        unreadable.push(key);
        continue;
      }
      const casou = casa(record);
      if (casou === "conferir") ambiguous.push(key);
      else if (casou) matched.push(key);
    }
  }
  return { matched, ambiguous, unreadable };
}

/** O que vem antes do endereço: `false` = é o fim de um endereço maior. */
function antesDoEndereco(antes: string): Casamento {
  const colado = /[\S\uFEFF]*$/u.exec(antes)![0]; // U+FEFF é invisível, não espaço
  // Nada colado, ou pontuação que não cabe num endereço (`mailto:`, `(`, `"`).
  if (/(?:^|[:;<>()[\]"“”«»…])$/u.test(colado)) return true;
  // Só pontuação de frase até o espaço. `_`, `-` e `+` ficam de fora: `_ana@` é um endereço possível.
  if (/^[.,'‘’*!?¡¿]+$/u.test(colado)) return true;
  if (/[\p{L}\p{N}\p{M}][._%+-]?$/u.test(colado)) return false;
  return "conferir";
}

/** O que vem depois: letra ou número continua o domínio; ponto, travessão ou invisível antes de outra palavra podem ser outro domínio. */
function depoisDoEndereco(depois: string): Casamento {
  if (/^[\p{L}\p{N}\p{M}]/u.test(depois)) return false;
  return /^(?:@|\p{Cf}|(?:[.。]|\p{Pd}+)[\p{L}\p{N}])/u.test(depois) ? "conferir" : true;
}

/**
 * O comentário cita um dos endereços da pessoa (#17995, #17999). Só apaga
 * (`true`) com o endereço isolado: apagar comentário de outra pessoa não tem
 * volta. Contido em outro maior não casa; o resto é `"conferir"`.
 */
export function citaEndereco(texto: unknown, emails: Set<string>): Casamento {
  if (typeof texto !== "string") return false;
  const lower = texto.toLowerCase();
  let conferir = false;
  for (const email of emails) {
    if (email === "") continue;
    for (let at = lower.indexOf(email); at !== -1; at = lower.indexOf(email, at + 1)) {
      const antes = antesDoEndereco(lower.slice(0, at));
      const depois = depoisDoEndereco(lower.slice(at + email.length));
      if (antes === true && depois === true) return true;
      if (antes !== false && depois !== false) conferir = true;
    }
  }
  return conferir ? "conferir" : false;
}

/**
 * #17250. Acha os resultados por dois elos gravados no Kit: a sessão (inscrição
 * na aula) e o `vid` (cadastro). Roda ANTES dos `runKit`: enquanto não termina
 * bem, os dois campos ficam para a próxima tentativa.
 * #17995: os comentários do quiz saem pelos mesmos elos, pela sessão dos
 * resultados achados e, por serem texto livre, pelo endereço escrito neles.
 * Limite: em link de aula compartilhado ou navegador compartilhado, sessão e
 * `vid` podem ser de outra pessoa.
 */
export async function runKvQuiz(ctx: RemoteCtx): Promise<StoreResult> {
  ctx.keepQuizLinks = true;
  const accounts = [ctx.env.KIT_API_KEY, ctx.env.KIT_CURSOS_API_KEY];
  if (accounts.some((k) => !k)) {
    return { status: "nao_verificado", detail: "KIT_API_KEY ou KIT_CURSOS_API_KEY ausente: não dá para saber se há resultado do quiz ligado à pessoa" };
  }
  const sessions = new Set<string>();
  const vids = new Set<string>();
  let malformed = 0;
  const collect = (value: unknown, into: Set<string>, valid: (v: unknown) => v is string) => {
    if (value == null || value === "") return;
    if (valid(value)) into.add(value);
    else malformed++;
  };
  try {
    for (const apiKey of accounts as string[]) {
      for (const email of ctx.subject.emails) {
        const sub = await findSubscriberByEmail(email, { apiKey });
        if (!sub) continue;
        const fields = (await getSubscriberById(sub.id, { apiKey })).fields;
        collect(fields?.[KIT_QUIZ_SESSION_FIELD], sessions, isQuizNivelSessao);
        collect(fields?.[KIT_VID_FIELD], vids, isQuizNivelVid);
      }
    }
  } catch (e) {
    return { status: "falhou", detail: `não verificado: a leitura do Kit falhou (${safeError(e, ctx.subject)})` };
  }
  const odd = malformed > 0 ? `; ${malformed} valor(es) fora do formato no Kit, não usado(s)` : "";
  const linked = sessions.size > 0 || vids.size > 0;
  // Sem elo não há o que preservar no Kit.
  if (!linked) ctx.keepQuizLinks = false;
  const ops = kvOps(ctx, "cursos", "CURSOS_SUBSCRIBERS");
  if (!ops) return unverified("CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN");
  const found = new Set<string>();
  const unreadable: string[] = [];
  const emails = new Set([...ctx.subject.emails].map((e) => e.toLowerCase()));
  let comments = 0;
  if (linked) {
    const all = await ops.list(QUIZ_NIVEL_KV_PREFIX);
    for (const k of all) {
      const sessao = quizNivelKeySessao(k);
      if (sessao !== null && sessions.has(sessao)) found.add(k);
    }
    if (vids.size > 0) {
      const byVid = await quizKeysByValue(ctx, all.filter((k) => !found.has(k)), (r) => typeof r.vid === "string" && vids.has(r.vid));
      for (const k of byVid.matched) found.add(k);
      unreadable.push(...byVid.unreadable);
    }
  }
  // As sessões dos resultados achados pelo `vid` também levam ao comentário.
  const commentSessions = new Set(sessions);
  for (const k of found) {
    const sessao = quizNivelKeySessao(k);
    if (sessao !== null) commentSessions.add(sessao);
  }
  const commentKeys = await ops.list(QUIZ_NIVEL_COMENTARIO_KV_PREFIX);
  const bySession = new Set(commentKeys.filter((k) => commentSessions.has(k.slice(QUIZ_NIVEL_COMENTARIO_KV_PREFIX.length))));
  const byText = await quizKeysByValue(
    ctx,
    commentKeys.filter((k) => !bySession.has(k)),
    (r) => (typeof r.vid === "string" && vids.has(r.vid)) || citaEndereco(r.comentario, emails),
  );
  for (const k of [...bySession, ...byText.matched]) {
    found.add(k);
    comments++;
  }
  unreadable.push(...byText.unreadable);
  const what = comments > 0 ? "registro(s) do quiz" : "resultado(s) do quiz";
  if (ctx.execute) {
    let deleted = 0;
    let left = 0;
    try {
      for (const key of found) {
        await ops.delete(key);
        deleted++;
      }
      for (const key of found) if ((await ops.get(key)) !== null) left++;
    } catch (e) {
      ctx.keepQuizLinks = linked;
      return { status: "falhou", detail: `${deleted} de ${found.size} ${what} já apagado(s), e a operação falhou (${safeError(e, ctx.subject)}); rodar de novo` };
    }
    if (left > 0) {
      ctx.keepQuizLinks = linked;
      return { status: "falhou", detail: `${deleted - left} ${what} já apagado(s) e ${left} ainda aparecem depois de apagar; rodar de novo` };
    }
  }
  ctx.keepQuizLinks = false;
  const verb = ctx.execute ? "apagado(s)" : "a apagar";
  const results = found.size - comments;
  const count = `${results} resultado(s) do quiz ${verb}${comments > 0 ? ` e ${comments} comentário(s) do quiz ${verb}` : ""}`;
  const other = `tentativas sem a sessão ou o código gravados no Kit não são localizáveis e cada uma ${QUIZ_EXPIRA}${odd}`;
  // Só os nomes das chaves (data e sessão), nunca o valor.
  const names = (keys: string[]) => {
    const more = keys.length - QUIZ_UNREADABLE_SHOWN;
    return `${keys.slice(0, QUIZ_UNREADABLE_SHOWN).join(", ")}${more > 0 ? ` e mais ${more}` : ""}`;
  };
  const pending: string[] = [];
  if (unreadable.length > 0) pending.push(`${unreadable.length} registro(s) não puderam ser lidos e não foram apagados: ${names(unreadable)}`);
  if (byText.ambiguous.length > 0) {
    pending.push(`${byText.ambiguous.length} comentário(s) citam um endereço parecido, colado em outro texto, e não foram apagados: ${names(byText.ambiguous)}`);
  }
  if (pending.length > 0) return { status: "conferir", detail: `${count}; ${pending.join("; ")}; ${other}` };
  if (!linked && found.size === 0) {
    return { status: "retido", detail: `não localizável: o Kit não tem sessão nem código de visita válidos para o endereço${odd}; se a pessoa fez o quiz, o resultado (sem nome nem e-mail) ${QUIZ_EXPIRA}; um comentário que não cite o endereço pode conter o que ela escreveu e tem o mesmo prazo` };
  }
  if (found.size === 0) return { status: "nada", detail: `nenhum resultado no KV com a sessão ou o código do cadastro; ${other}` };
  return { status: "ok", detail: `${count}; ${other}` };
}

// ── Cloudflare KV ─────────────────────────────────────────────────────────

/** Id do namespace pelo nome do binding, lido do `wrangler.toml` do Worker. */
export function kvNamespaceId(worker: string, binding: string): string {
  const toml = readFileSync(resolve(ROOT, "workers", worker, "wrangler.toml"), "utf8");
  for (const block of toml.split(/^\s*\[\[?/m)) {
    if (!block.startsWith("kv_namespaces")) continue;
    if (!new RegExp(`^\\s*binding\\s*=\\s*"${binding}"`, "m").test(block)) continue;
    const id = /^\s*id\s*=\s*"([^"]+)"/m.exec(block)?.[1];
    if (id) return id;
  }
  throw new Error(`binding ${binding} sem id em workers/${worker}/wrangler.toml`);
}

function kvOps(ctx: RemoteCtx, worker: string, binding: string): KvOps | null {
  const accountId = ctx.env.CLOUDFLARE_ACCOUNT_ID;
  const token = ctx.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) return null;
  return createKvRestOps({ accountId, token, namespaceId: kvNamespaceId(worker, binding) });
}

async function deleteExisting(ctx: RemoteCtx, ops: KvOps, keys: Iterable<string>): Promise<number> {
  let count = 0;
  for (const key of keys) {
    if ((await ops.get(key)) === null) continue;
    count++;
    if (ctx.execute) await ops.delete(key);
  }
  return count;
}

export async function tokenKvKeys(secret: string, email: string): Promise<string[]> {
  return [
    apoiadorTokenKvKey(await computeApoiadorToken(secret, email)),
    apoiadorConteudoKvKey(await computeApoiadorConteudoToken(secret, email)),
    await apoiadorConteudoPorEmailKvKey(email),
    apoioGateTokenKvKey(await computeApoioGateToken(secret, email)),
    prefTokenKvKey(await computePrefToken(secret, email)),
    await prefRecordKvKey(email),
    pollTokenKvKey(await computePollToken(secret, email)),
    await apoioLevelKvKey(email),
    await apoioDesdeKvKey(email),
    await subscriberKvKey(email),
  ];
}

export const TOKEN_NAMESPACES = [
  ["poll", "POLL"],
  ["retrospectiva", "ALLOWLIST"],
  ["artigos", "ARTIGOS_APOIO_NIVEL"],
  ["cursos", "CURSOS_SUBSCRIBERS"],
] as const;

export async function runKvTokens(ctx: RemoteCtx): Promise<StoreResult> {
  const secret = ctx.env.POLL_SECRET;
  if (!secret) return unverified("POLL_SECRET");
  const poll = kvOps(ctx, "poll", "POLL");
  if (!poll) return unverified("CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN");
  // #16386: quem foi revogado tem época > 0, e há tokens de cada época e de cada
  // segredo. Época ilegível lança: derivar só a 0 deixaria entrada para trás.
  const secrets = resolveApoiadorSecrets(ctx.env);
  // Antes de tudo: sem o segredo certo nada é apagado, senão o registro de época
  // sairia e a repetição na máquina certa não saberia o que procurar.
  try {
    await assertSegredoCoerente(secrets, { kv: poll });
  } catch (e) {
    if (!(e instanceof ApoiadorCredenciaisError)) throw e;
    return { status: "nao_verificado", detail: `${APOIADOR_SECRET_ENV} em uso no KV e ausente ou diferente aqui: nada foi apagado; rodar onde ele está` };
  }
  const keys = new Set<string>();
  const epochKeys: string[] = [];
  for (const email of ctx.subject.emails) {
    const lower = email.toLowerCase();
    const epochKey = await apoiadorEpocaKvKey(lower);
    epochKeys.push(epochKey);
    const derived = await chavesDeToken(secrets, lower, parseEpoca(await poll.get(epochKey)));
    for (const k of [...(await tokenKvKeys(secret, lower)), ...derived.poll, ...derived.allowlist]) keys.add(k);
  }
  let count = 0;
  for (const [worker, binding] of TOKEN_NAMESPACES) {
    const ops = kvOps(ctx, worker, binding);
    if (!ops) return unverified("CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN");
    count += await deleteExisting(ctx, ops, keys);
  }
  // Por último: se uma rodada falhar antes, a repetição ainda sabe as épocas.
  const revogacoes = await deleteExisting(ctx, poll, epochKeys);
  const result = summary(ctx, count + revogacoes, "chave(s)");
  if (revogacoes === 0) return result;
  return {
    ...result,
    detail: `${result.detail}; havia revogação registrada: se a pessoa voltar a apoiar, o link revogado volta a valer (docs/runbooks/poll-secret-rotation.md)`,
  };
}

const POLL_BRANDS = ["diaria", "clarice", "web"] as const;

/** Votação do tema: o voto tem o e-mail na chave; a cédula, o hash dele no eleitorado. */
async function runTema(ctx: RemoteCtx, ops: KvOps): Promise<number> {
  const emails = [...ctx.subject.emails].map((e) => e.toLowerCase());
  const votes = (await ops.list("tema:vote:")).filter((k) => emails.some((e) => k.endsWith(`:${e}`)));
  if (ctx.execute) for (const key of votes) await ops.delete(key);
  let count = votes.length;
  const hashes = new Set(await Promise.all(emails.map(eleitorHash)));
  for (const key of await ops.list("tema:ballot:")) {
    const raw = await ops.get(key);
    if (raw === null) continue;
    const ballot = JSON.parse(raw) as { eleitores?: string[] };
    const kept = (ballot.eleitores ?? []).filter((h) => !hashes.has(h));
    if (kept.length === (ballot.eleitores ?? []).length) continue;
    count++;
    if (ctx.execute) await ops.put(key, JSON.stringify({ ...ballot, eleitores: kept }));
  }
  return count;
}

export async function runKvPoll(ctx: RemoteCtx): Promise<StoreResult> {
  const ops = kvOps(ctx, "poll", "POLL");
  if (!ops) return unverified("CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN");
  const secret = ctx.env.POLL_SECRET;
  if (!secret) return unverified("POLL_SECRET");
  const identities = new Set<string>();
  for (const email of ctx.subject.emails) {
    identities.add(email.toLowerCase());
    identities.add(await computePollTokenEmail(secret, email)); // voto por token (sem e-mail na URL)
  }
  const adminSecret = ctx.env.ADMIN_SECRET || ctx.env.POLL_ADMIN_SECRET;
  const problems: string[] = [];
  // #17331: contador agregado por acertar não é dado pessoal: vira aviso no detail, nunca muda o status
  // (status "falhou" seguraria o apagamento nos outros stores).
  const warnings: string[] = [];
  let count = 0;
  // Identidades de cada marca, inclusive as anônimas vinculadas: apelido, placar
  // arquivado e log de voto delas também saem.
  const known = new Map<string, Set<string>>();
  const links: string[] = [];
  for (const brand of POLL_BRANDS) {
    const bp = brand === "diaria" ? "" : `${brand}:`;
    const mine = new Set(identities);
    known.set(brand, mine);
    // Listagens repetidas por identidade: uma leitura por prefixo.
    const listed = new Map<string, Promise<string[]>>();
    const cached = {
      get: ops.get,
      list: (p: string) => listed.get(p) ?? listed.set(p, ops.list(p)).get(p)!,
    };
    for (const identity of identities) {
      const plan = await buildPurgePlan(cached, bp, identity, null);
      for (const matched of plan.matchedEmails) mine.add(matched);
      const votes = plan.plans.flatMap((p) => p.voteKeys);
      const rest = plan.plans.flatMap((p) => [...(p.scoreExists ? [p.scoreKey] : []), ...p.sbmKeys, ...p.seqKeys]);
      // Listadas, não derivadas dos votos: numa repetição os votos já saíram.
      const counted = (await cached.list(`${bp}counted:`)).filter((k) =>
        plan.matchedEmails.some((m) => ["stats", "score", "month"].some((kind) => k.endsWith(`:${m}:${kind}`))),
      );
      const snapshots = plan.slugsTouched.map((slug) => `${bp}leaderboard-snapshot:${slug}`);
      const pending = await ops.list(`${bp}pending-for:${identity}:`);
      rest.push(...(await ops.list(`${bp}identify-migrated:${identity}:`)));
      rest.push(...(await cached.list(`${bp}identify-migrated-month:`)).filter((k) => k.includes(`:${identity}:`)));
      count += votes.length + rest.length + counted.length + plan.identifyLinkedKeys.length + pending.length;
      if (!ctx.execute) continue;
      // Contador (DO) antes do KV, e para toda identidade: depois de apagado o
      // KV não há como saber, num rerun, que o contador ficou para trás.
      let counterOk = true;
      for (const matched of plan.matchedEmails) {
        if (!adminSecret) {
          counterOk = false;
          continue;
        }
        const res = await purgeScoreCounterDo(matched, brand, adminSecret, ctx.env.POLL_WORKER_URL || DIARIA_EIA_URL, ctx.pollFetch ?? dohFetch);
        if (!res.ok) {
          counterOk = false;
          problems.push(`contador ${brand}: ${res.error}`);
        }
      }
      // Antes dos votos e do score-by-month: é deles que a repetição tira o que apagar.
      for (const key of [...counted, ...snapshots]) await ops.delete(key);
      await deleteVotesAndAdjustStats(ops, votes, bp, undefined, async (edition, delta) => {
        if (!adminSecret) {
          warnings.push(await markStatsDoPending(brand, edition, ops.put, "ADMIN_SECRET ausente"));
          return false;
        }
        const failure = await subtractStatsDo(brand, edition, delta, {
          secret: adminSecret,
          workerUrl: ctx.env.POLL_WORKER_URL || DIARIA_EIA_URL,
          fetchFn: ctx.pollFetch ?? dohFetch,
          put: ops.put,
        });
        if (failure) warnings.push(failure);
        return !failure;
      });
      for (const key of [...rest, ...pending]) await ops.delete(key);
      // Sem o contador tratado, o vínculo com a identidade anônima fica: é por ele que o rerun a acha.
      if (counterOk) links.push(...plan.identifyLinkedKeys);
      // De novo: um acesso ao placar no meio do caminho regrava o snapshot.
      for (const key of snapshots) await ops.delete(key);
    }
    for (const key of await ops.list(`${bp}nickname:`)) {
      const owner = await ops.get(key);
      if (!owner || !mine.has(owner.trim().toLowerCase())) continue;
      count++;
      if (ctx.execute) await ops.delete(key);
    }
  }
  count += await runTema(ctx, ops);
  for (const brand of POLL_BRANDS) {
    const bp = brand === "diaria" ? "" : `${brand}:`;
    const mine = known.get(brand)!;
    const logIds = [...mine].map((e) => createHmac("sha256", secret).update(`votelog:${e}`).digest("hex"));
    const keys = [
      ...(await ops.list(`${bp}score-archive:`)).filter((k) => [...mine].some((i) => k.endsWith(`:${i}`))),
      ...(await ops.list(`${bp}vote-log:`)).filter((k) => logIds.some((h) => k.endsWith(`:${h}`))),
    ];
    count += keys.length;
    if (ctx.execute) for (const key of keys) await ops.delete(key);
  }
  // Por último: se a rodada falhar antes, a repetição ainda acha a identidade anônima pelo vínculo.
  if (ctx.execute) for (const key of links) await ops.delete(key);
  if (ctx.execute) {
    // Pendência de uma rodada anterior: os votos já saíram, só a listagem a mostra.
    try {
      for (const brand of POLL_BRANDS) {
        for (const p of await listStatsDoPending(brand, ops)) {
          if (!warnings.some((m) => m.includes(p.command))) warnings.push(p.message);
        }
      }
    } catch (e) {
      warnings.push(`pendências de contador do É IA? não conferidas: ${(e as Error).message}`);
    }
  }
  const result: StoreResult =
    problems.length > 0
      ? { status: "falhou", detail: problems.join("; ") }
      : ctx.execute && !adminSecret
        ? { status: "nao_verificado", detail: "KV tratado; ADMIN_SECRET ausente, contador do É IA? não apagado" }
        : summary(ctx, count, "chave(s)");
  return { ...result, detail: [result.detail, ...warnings].join("; ") };
}

export async function runKvForm(ctx: RemoteCtx): Promise<StoreResult> {
  const ops = kvOps(ctx, "onboarding-form", "ONBOARDING_FORM");
  if (!ops) return unverified("CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN");
  const keys = new Set<string>();
  for (const email of ctx.subject.emails) {
    keys.add(formResponseKey(email));
    keys.add(formDraftKey(email));
    for (const k of await ops.list(`${FORM_HISTORY_PREFIX}${normalizeFormEmail(email)}:`)) keys.add(k);
  }
  return summary(ctx, await deleteExisting(ctx, ops, keys), "chave(s)");
}

/** Sem ver o evento, quanto esperar desde o cancelamento antes de dar o KV por limpo. */
const WEBHOOK_WAIT_MS = 10 * 60 * 1000;

interface CancelReceipt {
  since: string;
  count: number;
}

/** `null` = não há comprovante; `"ilegivel"` = há e não se sabe desde quando: a espera recomeça. */
function readCancelReceipt(path: string | undefined): CancelReceipt | "ilegivel" | null {
  if (!path) return null;
  try {
    const receipt = JSON.parse(readFileSync(path, "utf8")) as Partial<CancelReceipt> | null;
    if (receipt && Number.isFinite(Date.parse(receipt.since ?? "")) && typeof receipt.count === "number") {
      return receipt as CancelReceipt;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
  return "ilegivel";
}

/**
 * Roda por último: o cancelamento no Kit dispara o webhook, que grava o e-mail
 * de novo. `since` é o início da execução.
 */
export async function runKvKitEvents(ctx: RemoteCtx, kitVerified: boolean, since: string): Promise<StoreResult> {
  // Gravado antes de tudo: a espera precisa sobreviver a uma falha e à próxima rodada.
  const now = ctx.subject.kitCancelledNow.size;
  const saved = now > 0 ? null : readCancelReceipt(ctx.cancelReceipt);
  const restart = now > 0 || saved === "ilegivel";
  const pending = restart ? { since, count: now || Math.max(1, ctx.subject.kitIds.size) } : (saved as CancelReceipt | null);
  if (restart && ctx.execute && ctx.cancelReceipt) {
    mkdirSync(dirname(ctx.cancelReceipt), { recursive: true });
    writeFileSync(ctx.cancelReceipt, JSON.stringify(pending), { mode: 0o600 });
  }
  const ops = kvOps(ctx, "kit-events", "KIT_EVENTS");
  if (!ops) return unverified("CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN");
  if (ctx.subject.kitIds.size === 0) {
    return kitVerified
      ? { status: "nada", detail: "sem id de assinante do Kit" }
      : { status: "nao_verificado", detail: "sem id do Kit (a consulta ao Kit não foi feita)" };
  }
  // Chave: `ev:{ISO de 24 caracteres}:{id}:{tipo}:{sufixo}`.
  const parse = (key: string) => {
    const rest = key.slice(KIT_EVENT_KEY_PREFIX.length);
    const [id, type] = rest.slice(25).split(":");
    return { at: rest.slice(0, 24), id, type };
  };
  const keys = (await ops.list(KIT_EVENT_KEY_PREFIX)).filter((k) => ctx.subject.kitIds.has(parse(k).id));
  if (ctx.execute) for (const key of keys) await ops.delete(key);
  if (ctx.execute && pending) {
    const seen = new Set(keys.map(parse).filter((e) => e.type === "unsubscribe" && e.at >= pending.since).map((e) => e.id));
    if (seen.size < pending.count && Date.now() - Date.parse(pending.since) < WEBHOOK_WAIT_MS) {
      return { status: "nao_verificado", detail: "cancelado há pouco e o evento do webhook ainda não apareceu; rode de novo em alguns minutos" };
    }
    if (ctx.cancelReceipt) rmSync(ctx.cancelReceipt, { force: true });
  }
  return summary(ctx, keys.length, "evento(s)");
}

/** Mensagem de erro sem endereço (URLs de API levam o e-mail). */
export function safeError(e: unknown, subject: Subject): string {
  let text = (e as Error).message ?? String(e);
  for (const email of subject.emails) {
    for (const form of [email, encodeURIComponent(email)]) text = text.split(form).join(maskEmail(email));
  }
  return redactEmails(text).slice(0, 400);
}
