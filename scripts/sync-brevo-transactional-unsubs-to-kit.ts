/** #15789 — chamado pela avaliação recorrente, inclusive sem contatos no store.
 * Só unsubscribedViaEmail dos remetentes da diária. Dry-run por padrão;
 * --push pertence ao caller. Nunca escreve na Brevo nem envia e-mails.
 * Contratos: developers.brevo.com/reference/get-transac-blocked-contacts e
 * developers.kit.com/api-reference/subscribers/filter-subscribers-by-engagement-sign-up-date-state-and-tags
 */
import { brevoGet } from "./lib/brevo-client.ts";
import { kitFetch } from "./lib/kit-client.ts";
import { getKitSubscriberByEmail, getSubscriberById, unsubscribeKitSubscriber } from "./lib/kit-subscribers.ts";
import { conferirInscricaoAposSaida, kitActivationsFromStore, kitCancellationsFromStore, registrarAmbiguo, MAX_KIT_UNSUBSCRIBES_PER_RUN, capExceededMessage, type ReadKitActivations, type ReadKitCancellations, type RegistrarAmbiguo, type AmbiguidadeMotivo } from "./lib/reinscricao-apos-saida.ts";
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

const normalize = (s: string) => s.trim().toLowerCase();

export async function listTransactionalBlocks(apiKey: string): Promise<TransactionalBlock[]> {
  const contacts: TransactionalBlock[] = [];
  for (let offset = 0; offset < 100_000; offset += 100) {
    const { status, body } = await brevoGet(apiKey, `/smtp/blockedContacts?limit=100&offset=${offset}`);
    if (status !== 200 || !Array.isArray(body?.contacts) || !Number.isInteger(body.count) || body.count < 0) {
      throw new Error("lista transacional Brevo inválida");
    }
    contacts.push(...body.contacts);
    if (offset + body.contacts.length >= body.count) return contacts;
    if (body.contacts.length !== 100) throw new Error("lista transacional Brevo truncada");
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
  logUnsubscribe: (subscriberId: number, email: string) => void;
  registrarAmbiguo?: RegistrarAmbiguo;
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
          throw new Error("filtro Kit inválido");
        }
        return page;
      }, "leitores após descadastro Brevo");
      if (result.descartadas) throw new Error("filtro Kit com identidades ausentes");
      return new Set(result.emails.map(normalize));
    },
    unsubscribe: async (id) => { await pace(); await unsubscribeKitSubscriber(id, config); },
    getState: async (id) => { await pace(); return (await getSubscriberById(id, config)).state; },
    getActivations: kitActivationsFromStore(),
    getCancellations: kitCancellationsFromStore(),
    logUnsubscribe: (id, email) =>
      appendFileWithRetry(
        TRANSACTIONAL_UNSUBS_LOG_PATH,
        JSON.stringify({ ts: new Date().toISOString(), event: "kit_unsubscribed", email, kit_subscriber_id: id, brevo_exit: "transactional_unsubscribe" }) + "\n",
      ),
    registrarAmbiguo: (id, motivo) => registrarAmbiguo("transacional", id, motivo),
  };
}

export async function syncTransactionalUnsubs(params: {
  push: boolean;
  senders: string[];
  log: (message: string) => void;
  deps: UnsubSyncDeps;
  nowMs?: number;
  maxUnsubs?: number;
}): Promise<{ eligible: number; cancelled: number; preserved: number; ambiguous: number; failed: number }> {
  const { deps, log, push } = params;
  const result = { eligible: 0, cancelled: 0, preserved: 0, ambiguous: 0, failed: 0 };
  const senders = new Set(params.senders.map(normalize));
  const candidates = new Map<string, TransactionalBlock>();
  const lastBlockedMs = new Map<string, number>();
  const undated = new Set<string>();
  // Drena a lista inteira ANTES de qualquer escrita. Duplicatas usam o pedido
  // mais antigo, protegendo também quem abriu entre dois pedidos.
  for (const block of await deps.listBlocks()) {
    if (block?.reason?.code !== "unsubscribedViaEmail" || typeof block.senderEmail !== "string" || !senders.has(normalize(block.senderEmail))) continue;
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
    const previous = candidates.get(email);
    if (!previous || !(ms >= Date.parse(previous.blockedAt))) candidates.set(email, block);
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
  const warnFailure = () => {
    // Não vazar identidade ou corpo da API nos logs da rodada.
    result.failed++;
    log("warn: sincronização transacional Brevo→Kit falhou para um contato; tentar novamente na próxima rodada (#15789).");
  };
  const ambiguous = (id: number, motivo: AmbiguidadeMotivo) => {
    result.ambiguous++;
    if (push) deps.registrarAmbiguo?.(id, motivo);
  };
  // Decide tudo antes da primeira escrita, para o teto valer sobre o total.
  const toCancel: { id: number; email: string }[] = [];
  for (const [email, block] of candidates) {
    try {
      const subscriber = await deps.getSubscriber(email);
      if (!subscriber || subscriber.state !== "active") continue;
      if (undated.has(email)) { ambiguous(subscriber.id, "pedido_sem_data"); continue; }
      // Confirmou a inscrição depois do ÚLTIMO pedido: não é contra esta inscrição (#15827).
      if (!Number.isFinite(Date.parse(subscriber.created_at))) throw new Error("cadastro Kit sem data");
      const conferencia = await conferirInscricaoAposSaida(
        lastBlockedMs.get(email)!,
        { ...subscriber, email_address: email },
        deps.getActivations,
        deps.getCancellations,
      );
      if (conferencia === "ambigua") { ambiguous(subscriber.id, "automacao_pos_saida"); continue; }
      if (conferencia === "confirmada") { result.preserved++; continue; }
      const readers = await getReadersOnce(block.blockedAt);
      if (readers.has(email)) { result.preserved++; continue; }
      result.eligible++;
      toCancel.push({ id: subscriber.id, email });
    } catch {
      warnFailure();
    }
  }
  const max = params.maxUnsubs ?? MAX_KIT_UNSUBSCRIBES_PER_RUN;
  if (toCancel.length > max) {
    result.failed += toCancel.length;
    log(`ERRO (transacionais): ${capExceededMessage(toCancel.map((c) => c.id), max, "evaluate-brevo-diaria.ts")}`);
  } else if (push) {
    for (const { id, email } of toCancel) {
      try {
        // Releitura impede agir sobre quem deixou de estar ativo durante a consulta.
        if (await deps.getState(id) !== "active") continue;
        await deps.unsubscribe(id);
        if (await deps.getState(id) !== "cancelled") throw new Error("cancelamento Kit não confirmado");
        result.cancelled++;
      } catch {
        warnFailure();
        continue;
      }
      try {
        deps.logUnsubscribe(id, email);
      } catch {
        log("aviso: descadastro transacional confirmado, mas não registrado no log local.");
      }
    }
  }
  log(`Brevo→Kit transacional (#15789): ${JSON.stringify({ ...result, dryRun: !push })}`);
  return result;
}
