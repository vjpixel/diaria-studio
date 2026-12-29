/** #15789 — chamado pela avaliação recorrente, inclusive sem contatos no store.
 * Só unsubscribedViaEmail e contactFlaggedAsSpam (#16824) dos remetentes da
 * diária. Quem abriu depois do descadastro é preservado (#15789); spam não tem
 * essa exceção, só inscrição confirmada no Kit depois (#16442). Spam antigo
 * ambíguo não anula o descadastro posterior (#17280). Dry-run por padrão;
 * --push pertence ao caller. Nunca escreve na Brevo nem envia e-mails.
 * Contratos: developers.brevo.com/reference/get-transac-blocked-contacts e
 * developers.kit.com/api-reference/subscribers/filter-subscribers-by-engagement-sign-up-date-state-and-tags
 */
import { brevoGet } from "./lib/brevo-client.ts";
import { kitFetch } from "./lib/kit-client.ts";
import { getKitSubscriberByEmail, getSubscriberById, unsubscribeKitSubscriber } from "./lib/kit-subscribers.ts";
import { conferirInscricaoAposSaida, kitActivationsFromStore, kitCancellationsFromStore, MAX_KIT_UNSUBSCRIBES_PER_RUN, capExceededMessage, selectExits, onlyIdsMessage, retidosMessage, retencaoStore, ErroSemDadoPessoal, type RetencaoStore, type ReadKitActivations, type ReadKitCancellations, type RegistrarAmbiguo, type AmbiguidadeMotivo } from "./lib/reinscricao-apos-saida.ts";
import { maskForLog } from "./lib/shared/email-mask.ts";
import { registrarEAvisarAmbiguo } from "./lib/reinscricao-ambigua-alarm.ts"; // #16998
import { fileURLToPath } from "node:url";
import { appendFileWithRetry } from "./lib/source-runs.ts";
import { createRequestPacer, drainPages, type KitEngagedPage } from "./kit-provider-split.ts";

const TRANSACTIONAL_UNSUBS_LOG_PATH = fileURLToPath(new URL("../data/brevo-diaria/transactional-unsubs-log.jsonl", import.meta.url));

export interface TransactionalBlock {
  email: string;
  blockedAt: string;
  senderEmail: string;
  reason: { code: string };
}

export type TransactionalExit = "transactional_unsubscribe" | "transactional_complaint";

const normalize = (s: string) => s.trim().toLowerCase();

export async function listTransactionalBlocks(apiKey: string): Promise<TransactionalBlock[]> {
  const contacts: TransactionalBlock[] = [];
  // `count` é opcional no contrato: sem ele, só uma página incompleta encerra.
  let total: number | undefined;
  for (let offset = 0; offset < 100_000; offset += 100) {
    const { status, body } = await brevoGet(apiKey, `/smtp/blockedContacts?limit=100&offset=${offset}`);
    const count: unknown = body?.count;
    if (status !== 200 || !Array.isArray(body?.contacts) || (count !== undefined && !(Number.isInteger(count) && (count as number) >= 0))) {
      throw new Error("lista transacional Brevo inválida");
    }
    contacts.push(...body.contacts);
    if (count !== undefined) total = count as number;
    // Total já visto numa página anterior segue valendo se sumir depois.
    if (total !== undefined && offset + body.contacts.length >= total) return contacts;
    if (body.contacts.length !== 100) {
      if (total === undefined) return contacts;
      throw new Error("lista transacional Brevo truncada");
    }
  }
  throw new Error("lista transacional Brevo excedeu teto de páginas");
}

/** A API filtra eventos por DIA, não instante. Começar no dia anterior
 * inclui toda a fronteira do pedido mesmo com timezone/exclusividade distintos.
 * Pode preservar leitores adicionais; nunca cancela por subcontar essa fronteira.
 * Não usar /stats?email_sent_after: isso filtra ENVIOS, não ABERTURAS.
 */
export function opensAfterDay(blockedAt: string): string {
  return new Date(Date.parse(blockedAt) - 86_400_000).toISOString().slice(0, 10);
}

export function opensFilter(blockedAt: string, cursor?: string): Record<string, unknown> {
  const after = opensAfterDay(blockedAt);
  return {
    all: [{ type: "opens", count_greater_than: 1, after }],
    counting_mode: "raw",
    per_page: 100,
    ...(cursor ? { after: cursor } : {}),
  };
}

export interface UnsubSyncDeps {
  listBlocks: () => Promise<TransactionalBlock[]>;
  getSubscriber: typeof getKitSubscriberByEmail;
  getReaders: (blockedAt: string) => Promise<Set<string>>;
  unsubscribe: (id: number) => Promise<void>;
  getState: (id: number) => Promise<string>;
  getActivations: ReadKitActivations;
  getCancellations: ReadKitCancellations;
  /** Registro local do descadastro feito. */
  logUnsubscribe: (subscriberId: number, email: string, brevoExit: TransactionalExit) => void;
  registrarAmbiguo?: RegistrarAmbiguo;
  /** #17284 — quem ficou fora de uma liberação por lista. */
  retencao?: RetencaoStore;
}

export function transactionalUnsubDeps(brevoApiKey: string, kitApiKey: string): UnsubSyncDeps {
  const config = { apiKey: kitApiKey };
  const pace = createRequestPacer(350);
  return {
    listBlocks: () => listTransactionalBlocks(brevoApiKey),
    getSubscriber: async (email) => { await pace(); return getKitSubscriberByEmail(email, config); },
    getReaders: async (blockedAt) => {
      const result = await drainPages(async (cursor) => {
        await pace();
        const page = await kitFetch<KitEngagedPage>("/subscribers/filter", {
          method: "POST", body: opensFilter(blockedAt, cursor), config,
        });
        if (!Array.isArray(page?.subscribers) || typeof page.pagination?.has_next_page !== "boolean") {
          throw new ErroSemDadoPessoal("filtro Kit inválido");
        }
        return page;
      }, "leitores após descadastro Brevo");
      if (result.descartadas) throw new ErroSemDadoPessoal("filtro Kit com identidades ausentes");
      return new Set(result.emails.map(normalize));
    },
    unsubscribe: async (id) => { await pace(); await unsubscribeKitSubscriber(id, config); },
    getState: async (id) => { await pace(); return (await getSubscriberById(id, config)).state; },
    getActivations: kitActivationsFromStore(),
    getCancellations: kitCancellationsFromStore(),
    logUnsubscribe: (id, email, brevoExit) =>
      appendFileWithRetry(
        TRANSACTIONAL_UNSUBS_LOG_PATH,
        JSON.stringify({ ts: new Date().toISOString(), event: "kit_unsubscribed", email, kit_subscriber_id: id, brevo_exit: brevoExit }) + "\n",
      ),
    registrarAmbiguo: (id, motivo) => registrarEAvisarAmbiguo("transacional", id, motivo),
    retencao: retencaoStore(),
  };
}

export async function syncTransactionalUnsubs(params: {
  push: boolean;
  senders: string[];
  log: (message: string) => void;
  deps: UnsubSyncDeps;
  nowMs?: number;
  maxUnsubs?: number;
  /** `--only-ids-transacionais`: só estes ids do Kit são descadastrados. */
  onlyIds?: ReadonlySet<number>;
}): Promise<{ eligible: number; cancelled: number; preserved: number; ambiguous: number; failed: number }> {
  const { deps, log, push } = params;
  const result = { eligible: 0, cancelled: 0, preserved: 0, ambiguous: 0, failed: 0 };
  const senders = new Set(params.senders.map(normalize));
  const candidates = new Map<string, TransactionalBlock>();
  const lastBlockedMs = new Map<string, number>();
  const lastSpamMs = new Map<string, number>();
  const undated = new Set<string>();
  // Drena a lista inteira ANTES de qualquer escrita. Duplicatas usam o pedido
  // mais antigo, protegendo também quem abriu entre dois pedidos.
  for (const block of await deps.listBlocks()) {
    const code = block?.reason?.code;
    if ((code !== "unsubscribedViaEmail" && code !== "contactFlaggedAsSpam") || typeof block.senderEmail !== "string" || !senders.has(normalize(block.senderEmail))) continue;
    const ms = Date.parse(block.blockedAt);
    if (typeof block.email !== "string" || !block.email.trim() || ms > (params.nowMs ?? Date.now())) {
      result.failed++;
      continue;
    }
    const email = normalize(block.email);
    // Um pedido sem data entre vários: não dá pra saber qual é o último.
    if (!Number.isFinite(ms)) {
      undated.add(email);
      if (!candidates.has(email)) candidates.set(email, block);
      continue;
    }
    lastBlockedMs.set(email, Math.max(ms, lastBlockedMs.get(email) ?? ms));
    const isSpam = code === "contactFlaggedAsSpam";
    if (isSpam) lastSpamMs.set(email, Math.max(ms, lastSpamMs.get(email) ?? ms));
    // O candidato guarda o descadastro mais antigo (fronteira das aberturas);
    // spam só fica quando não há descadastro.
    const previous = candidates.get(email);
    const previousIsSpam = previous?.reason.code === "contactFlaggedAsSpam";
    if (!previous || (previousIsSpam && !isSpam) || (previousIsSpam === isSpam && !(ms >= Date.parse(previous.blockedAt)))) {
      candidates.set(email, block);
    }
  }
  // #15886: o filtro do Kit é por DIA (`after`); candidatos do mesmo dia
  // compartilham uma única drenagem dentro da rodada. Falha não fica em cache.
  const readersByDay = new Map<string, Promise<Set<string>>>();
  const getReadersOnce = (blockedAt: string): Promise<Set<string>> => {
    const day = opensAfterDay(blockedAt);
    let cached = readersByDay.get(day);
    if (!cached) {
      cached = deps.getReaders(blockedAt);
      readersByDay.set(day, cached);
      cached.catch(() => readersByDay.delete(day));
    }
    return cached;
  };
  const warnFailure = (e: unknown) => {
    // Não vazar identidade ou corpo da API: a mensagem só passa quando é de
    // falha nossa (#17767); das demais, só a classe e o código.
    const { name, status, code } = (e ?? {}) as { name?: string; status?: unknown; code?: unknown };
    const motivo =
      e instanceof ErroSemDadoPessoal
        ? maskForLog(e.message)
        : [name ?? "erro", status, code].filter((v) => v !== undefined).join(" ");
    result.failed++;
    log(`warn: sincronização transacional Brevo→Kit falhou para um contato (${motivo}); tentar novamente na próxima rodada (#15789).`);
  };
  const ambiguous = (id: number, motivo: AmbiguidadeMotivo) => {
    result.ambiguous++;
    if (push) deps.registrarAmbiguo?.(id, motivo);
  };
  // Decide tudo antes da primeira escrita, para o teto valer sobre o total.
  const toCancel: { id: number; email: string; brevoExit: TransactionalExit }[] = [];
  for (const [email, block] of candidates) {
    try {
      const subscriber = await deps.getSubscriber(email);
      if (!subscriber || subscriber.state !== "active") continue;
      if (undated.has(email)) { ambiguous(subscriber.id, "pedido_sem_data"); continue; }
      // Confirmou a inscrição depois do ÚLTIMO pedido: não é contra esta inscrição (#15827).
      if (!Number.isFinite(Date.parse(subscriber.created_at))) throw new ErroSemDadoPessoal("cadastro Kit sem data");
      const conferir = (saidaMs: number) => conferirInscricaoAposSaida(
        saidaMs,
        { ...subscriber, email_address: email },
        deps.getActivations,
        deps.getCancellations,
      );
      const lastMs = lastBlockedMs.get(email)!;
      const conferencia = await conferir(lastMs);
      if (conferencia === "ambigua") { ambiguous(subscriber.id, "automacao_pos_saida"); continue; }
      if (conferencia === "confirmada") { result.preserved++; continue; }
      // #16824 — reclamação de spam não superada por inscrição posterior é saída,
      // independentemente de aberturas.
      const spamMs = lastSpamMs.get(email);
      let spamStands = false;
      let spamAmbiguo = false;
      if (spamMs !== undefined) {
        const aposSpam = spamMs === lastMs ? conferencia : await conferir(spamMs);
        spamStands = aposSpam === "nao_confirmada";
        spamAmbiguo = aposSpam === "ambigua";
      }
      // #17280 — a dúvida sobre o spam só pesa quando há leitura: sem ela, o
      // descadastro posterior (já conferido acima) vale sozinho.
      if (!spamStands && (await getReadersOnce(block.blockedAt)).has(email)) {
        if (spamAmbiguo) ambiguous(subscriber.id, "automacao_pos_saida");
        else result.preserved++;
        continue;
      }
      result.eligible++;
      toCancel.push({ id: subscriber.id, email, brevoExit: spamStands ? "transactional_complaint" : "transactional_unsubscribe" });
    } catch (e) {
      warnFailure(e);
    }
  }
  const max = params.maxUnsubs ?? MAX_KIT_UNSUBSCRIBES_PER_RUN;
  const { release, eligible, capExceeded, retidos, erroRetencao } = selectExits(toCancel, (c) => c.id, max, params.onlyIds, { store: deps.retencao, push });
  if (params.onlyIds) log(`transacionais: ${onlyIdsMessage(toCancel.map((c) => c.id), params.onlyIds, "only-ids-transacionais", push)}`);
  if (retidos.length > 0) log(`warn (transacionais): ${retidosMessage(retidos, "evaluate-brevo-diaria.ts", "only-ids-transacionais")}`);
  if (erroRetencao) {
    result.failed += toCancel.length;
    log(`ERRO (transacionais): ${erroRetencao}`);
  } else if (capExceeded) {
    result.failed += eligible.length;
    log(`ERRO (transacionais): ${capExceededMessage(eligible.map((c) => c.id), max, "evaluate-brevo-diaria.ts", "only-ids-transacionais")}`);
  } else if (push) {
    for (const { id, email, brevoExit } of release) {
      try {
        // Releitura impede agir sobre quem deixou de estar ativo durante a consulta.
        if (await deps.getState(id) !== "active") continue;
        await deps.unsubscribe(id);
        if (await deps.getState(id) !== "cancelled") throw new ErroSemDadoPessoal("cancelamento Kit não confirmado");
        result.cancelled++;
      } catch (e) {
        warnFailure(e);
        continue;
      }
      try {
        deps.logUnsubscribe(id, email, brevoExit);
      } catch {
        log("aviso: descadastro transacional confirmado, mas não registrado no log local.");
      }
    }
  }
  log(`Brevo→Kit transacional (#15789): ${JSON.stringify({ ...result, dryRun: !push })}`);
  return result;
}
