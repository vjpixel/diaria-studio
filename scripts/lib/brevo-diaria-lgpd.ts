/**
 * brevo-diaria-lgpd.ts (#16499) — tira das listas de envio da diária quem pediu
 * exclusão (LGPD), antes de a campanha nascer (`publish-daily-brevo.ts`) e de
 * novo antes de agendar (`schedule-daily-brevo.ts`).
 *
 * Falha fecha o envio, como nos demais consumidores do registro: registro
 * ilegível ou sumido LANÇA, e quem pediu e ainda está na lista LANÇA.
 *
 * O corpo do `contacts/remove` não é lido (no OpenAPI da Brevo,
 * `postContactInfo`, os campos são opcionais, podem trazer IDs e o exemplo os
 * põe na raiz): quem decide é a releitura da lista, como em `reconcileTercaList`.
 *
 * Chamadas à Brevo (100 req/h por conta): registro vazio, nenhuma; com pedidos,
 * 1 GET por 500 contatos de cada lista; havendo quem tirar, mais 1 POST por 150
 * e 1 releitura (2 se a 1ª ainda mostrar a pessoa).
 */
import { brevoListContacts, brevoPost } from "./brevo-client.ts";
import { loadForgetGuard, redactEmails, type ForgetGuard } from "./lgpd-forget-ledger.ts";

const REMOVE_BATCH = 150;
/** Espera antes da 2ª releitura: a lista pode demorar a refletir o POST. */
const REREAD_DELAY_MS = 2000;

export interface ForgottenListDeps {
  listContacts: (listId: number) => Promise<string[]>;
  /** `POST /contacts/lists/{id}/contacts/remove`. */
  removeFromList: (listId: number, emails: string[]) => Promise<unknown>;
  loadGuard?: () => ForgetGuard;
  sleep?: (ms: number) => Promise<void>;
}

export function brevoForgottenListDeps(apiKey: string): ForgottenListDeps {
  return {
    listContacts: (id) => brevoListContacts(apiKey, id, undefined, { requireContacts: true }),
    removeFromList: (id, emails) => brevoPost(apiKey, `/contacts/lists/${id}/contacts/remove`, { emails }),
  };
}

/** Devolve quantos saíram. O log e o erro só levam contagem. */
export async function removeForgottenFromBrevoLists(
  deps: ForgottenListDeps,
  listIds: readonly number[],
  log: (msg: string) => void,
): Promise<number> {
  const guard = (deps.loadGuard ?? loadForgetGuard)();
  if (guard.size === 0) {
    log("LGPD (#16499): nenhum pedido de exclusão no registro.");
    return 0;
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let removed = 0;
  for (const listId of listIds) {
    const inList = async () => (await deps.listContacts(listId)).filter((e) => guard.isForgotten(e));
    const forgotten = await inList();
    if (forgotten.length === 0) continue;
    // Erro no POST não decide: a pessoa pode já ter saído. A releitura decide.
    let postError = "";
    for (let i = 0; i < forgotten.length; i += REMOVE_BATCH) {
      try {
        await deps.removeFromList(listId, forgotten.slice(i, i + REMOVE_BATCH));
      } catch (e) {
        postError = ` Erro na remoção: ${redactEmails((e as Error).message)}`;
      }
    }
    let left: string[];
    try {
      left = await inList();
      if (left.length > 0) {
        await sleep(REREAD_DELAY_MS);
        left = await inList();
      }
    } catch (e) {
      throw new Error(
        `LGPD: não deu para reler a lista Brevo ${listId} depois da remoção: ${redactEmails((e as Error).message)}${postError}`,
      );
    }
    if (left.length > 0) {
      throw new Error(`LGPD: ${left.length} contato(s) com pedido de exclusão seguem na lista Brevo ${listId}.${postError}`);
    }
    if (postError) log(`LGPD (#16499): a remoção na lista ${listId} deu erro, mas a releitura veio limpa.${postError}`);
    removed += forgotten.length;
  }
  if (removed > 0) log(`LGPD (#16499): ${removed} contato(s) com pedido de exclusão tirado(s) da lista de envio.`);
  return removed;
}
