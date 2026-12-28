/**
 * apoiador-esquecidos.ts (#16499) — o que os geradores de allowlist e token em
 * KV fazem com quem pediu exclusão (LGPD): não gravar e apagar o que já estava
 * lá. O direito de exclusão vence o nível de apoio. O registro é o de
 * `lgpd-forget-ledger.ts`; registro sumido LANÇA e a escrita não sai.
 *
 * A remoção só alcança quem a fonte do gerador ainda mostra: o registro guarda
 * HMAC, não o endereço.
 */
import { loadForgetGuard, redactEmails, splitForgotten } from "./lgpd-forget-ledger.ts";
import { chavesDeToken } from "./apoiador-chaves.ts";
import { makeEpocaReader, resolveApoiadorSecrets, type ApoiadorSecrets, type EpocaDe } from "./apoiador-credenciais.ts";
import { resolveApoioPrefKvConfig } from "./apoio-preferencias-store.ts";
import { deleteTextFromWorkerKV, type CloudflareKVConfig } from "./cloudflare-kv-upload.ts";
import { readRetrospectivaNamespaceId } from "./shared/retrospectiva-kv-namespaces.ts";

/** A mensagem de erro sem e-mail nem token. */
export function erroSemDadoPessoal(e: unknown): string {
  return (e as Error).message.replace(/[^\s'"]+@[^\s'"]+|[0-9a-f]{24,64}/gi, "***");
}

/**
 * DELETE das remoções por LGPD. O erro só leva o status: o de
 * `deleteTextFromWorkerKV` cita a chave, e o token dela segue válido. 404 é
 * sempre falha: chave ausente responde 200, e o 404 é namespace inexistente.
 */
export async function apagarChaveKv(key: string, cfg: CloudflareKVConfig, fetchImpl?: typeof fetch): Promise<void> {
  try {
    await deleteTextFromWorkerKV(key, cfg, fetchImpl);
  } catch (e) {
    const message = (e as Error).message;
    const status = /falhou \((\d{3})\)/.exec(message)?.[1];
    if (status) throw new Error(`KV delete falhou (HTTP ${status})`);
    throw new Error(erroSemDadoPessoal(new Error(message.replaceAll(key, "***"))));
  }
}

/** Apaga as entradas KV que dão acesso em nome do endereço. */
export type RemoverChaves = (email: string) => Promise<void>;

/** Remoção de produção: os tokens de todas as épocas e segredos, em `POLL` e `ALLOWLIST`. */
export function makeRemoverChaves(
  opts: {
    poll?: CloudflareKVConfig;
    epocaDe?: EpocaDe;
    secrets?: Pick<ApoiadorSecrets, "todos">;
    fetchImpl?: typeof fetch;
  } = {},
): RemoverChaves {
  const epocaDe = opts.epocaDe ?? makeEpocaReader();
  return async (email) => {
    const secrets = opts.secrets ?? resolveApoiadorSecrets();
    if (secrets.todos.length === 0) throw new Error("sem segredo para derivar os tokens a apagar (POLL_SECRET)");
    const normalized = email.trim().toLowerCase();
    const chaves = await chavesDeToken(secrets, normalized, await epocaDe(normalized));
    const poll = opts.poll ?? resolveApoioPrefKvConfig();
    const allowlist = { kvNamespaceId: readRetrospectivaNamespaceId("ALLOWLIST") };
    const alvos = [
      ...chaves.poll.map((key) => ({ key, cfg: poll })),
      ...chaves.allowlist.map((key) => ({ key, cfg: allowlist })),
    ];
    // Todas são tentadas: uma falha não deixa as outras chaves da pessoa para a próxima rodada.
    const erros: string[] = [];
    for (const { key, cfg } of alvos) {
      try {
        await apagarChaveKv(key, cfg, opts.fetchImpl);
      } catch (e) {
        erros.push((e as Error).message);
      }
    }
    if (erros.length > 0) throw new Error(`${erros.length} de ${alvos.length} chave(s) sem apagar: ${erros[0]}`);
  };
}

/**
 * Separa quem pediu exclusão antes de gravar e, havendo `remover`, apaga o que
 * já estava no KV. O log só leva contagem; `failed` = remoções que não saíram.
 */
export async function separarEsquecidos<T>(
  items: readonly T[],
  emailOf: (item: T) => string,
  remover: RemoverChaves | undefined,
  log: (msg: string) => void,
): Promise<{ kept: T[]; forgotten: T[]; failed: number }> {
  const { kept, forgotten } = splitForgotten(items, emailOf);
  let failed = 0;
  if (forgotten.length === 0) return { kept, forgotten, failed };
  log(`${forgotten.length} fora por LGPD (pediram exclusão de dados).`);
  if (!remover) return { kept, forgotten, failed };
  let causa = "";
  for (const item of forgotten) {
    try {
      await remover(emailOf(item));
    } catch (e) {
      failed++;
      causa = redactEmails((e as Error).message);
    }
  }
  if (failed > 0) log(`FALHA ao apagar do KV as entradas de ${failed} pessoa(s) fora por LGPD: ${causa}`);
  return { kept, forgotten, failed };
}

/**
 * Para as fontes por contato (apoia.se/CRM): um pedido em qualquer e-mail tira o
 * contato inteiro. `emails` traz todos os endereços dos contatos retirados.
 */
export function separarContatosEsquecidos<C extends { emails: readonly string[] }>(
  contacts: readonly C[],
): { kept: C[]; emails: string[] } {
  if (contacts.length === 0) return { kept: [], emails: [] };
  const guard = loadForgetGuard();
  const kept: C[] = [];
  const emails: string[] = [];
  for (const c of contacts) {
    if (c.emails.some((e) => guard.isForgotten(e))) emails.push(...c.emails);
    else kept.push(c);
  }
  return { kept, emails };
}
