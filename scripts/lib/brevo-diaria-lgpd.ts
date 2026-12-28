/**
 * brevo-diaria-lgpd.ts (#16499) — tira das listas de envio da diária quem pediu
 * exclusão (LGPD), antes de a campanha nascer (`publish-daily-brevo.ts`) e de
 * novo antes de agendar (`schedule-daily-brevo.ts`).
 *
 * Falha fecha o envio, como nos demais consumidores do registro: registro
 * ilegível ou sumido LANÇA, e remoção que a Brevo não confirma LANÇA.
 *
 * Chamadas à Brevo (100 req/h por conta): registro vazio, nenhuma; com pedidos,
 * 1 GET por 500 contatos de cada lista, e 1 POST por 150 removidos.
 */
import { brevoListContacts, brevoPost } from "./brevo-client.ts";
import { loadForgetGuard, redactEmails, type ForgetGuard } from "./lgpd-forget-ledger.ts";

const REMOVE_BATCH = 150;

export interface ForgottenListDeps {
  listContacts: (listId: number) => Promise<string[]>;
  /** `POST /contacts/lists/{id}/contacts/remove`. */
  removeFromList: (listId: number, emails: string[]) => Promise<unknown>;
  loadGuard?: () => ForgetGuard;
}

export function brevoForgottenListDeps(apiKey: string): ForgottenListDeps {
  return {
    listContacts: (id) => brevoListContacts(apiKey, id),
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
  let removed = 0;
  for (const listId of listIds) {
    const forgotten = (await deps.listContacts(listId)).filter((e) => guard.isForgotten(e));
    for (let i = 0; i < forgotten.length; i += REMOVE_BATCH) {
      const chunk = forgotten.slice(i, i + REMOVE_BATCH);
      let response: unknown;
      try {
        response = await deps.removeFromList(listId, chunk);
      } catch (e) {
        throw new Error(
          `LGPD: falha ao tirar ${chunk.length} contato(s) da lista Brevo ${listId}: ${redactEmails((e as Error).message)}`,
        );
      }
      const success = (response as { contacts?: { success?: unknown[] } } | null)?.contacts?.success ?? [];
      const ok = new Set(success.map((s) => String(s).toLowerCase()));
      const left = chunk.filter((e) => !ok.has(e.toLowerCase())).length;
      if (left > 0) {
        throw new Error(`LGPD: a Brevo não confirmou a saída de ${left} contato(s) da lista ${listId}.`);
      }
      removed += chunk.length;
    }
  }
  if (removed > 0) log(`LGPD (#16499): ${removed} contato(s) com pedido de exclusão tirado(s) da lista de envio.`);
  return removed;
}
