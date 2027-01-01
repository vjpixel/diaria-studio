#!/usr/bin/env node
/**
 * scripts/list-brevo-saida-criada-no-kit.ts (#16421, item 3)
 *
 * SOMENTE LEITURA. Lista os contatos do canal Brevo da diária que têm
 * descadastro feito pela pessoa ou reclamação de spam na Brevo E existem no Kit
 * com `origem_cadastro = beehiiv-sync`. O que fazer com cada um é decisão do
 * editor; o script só faz GET na Brevo e no Kit, e grava o resultado em
 * `data/` (fora do git). No stdout saem só contagens, nunca e-mail.
 *
 * Limite: a estatística por contato da Brevo cobre uma janela recente
 * (~90 dias); saída mais antiga que isso pode não aparecer.
 *
 * Uso: npx tsx scripts/list-brevo-saida-criada-no-kit.ts [--out data/…json]
 *
 * @uso-manual: listar, para decisão do editor, quem saiu na Brevo e foi criado no Kit pelo beehiiv-sync
 */

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getStringArg, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { brevoGetWithNetworkRetry } from "./lib/brevo-client.ts";
import { listAllKitSubscribers, type KitSubscriberSummary } from "./lib/kit-subscribers.ts";
import { readStore, normalizeEmail, DEFAULT_STORE_PATH, type BrevoDiariaContact } from "./lib/brevo-diaria-store.ts";
import { KIT_ORIGEM_CADASTRO_FIELD_NAME, KIT_BEEHIIV_SYNC_SIGNUP_MARKER } from "./lib/shared/kit-signup-origin.ts";
import { hasUserUnsubscription, hasComplaint } from "./evaluate-brevo-diaria.ts";
refuseDryRunEntrypoint(import.meta.url, "list-brevo-saida-criada-no-kit.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_OUT_PATH = "data/brevo-diaria/saida-criada-no-kit-16421.json";

export interface SaidaCriadaNoKit {
  email: string;
  descadastro: boolean;
  reclamacao: boolean;
  kit_id: number;
  kit_state: string;
  kit_created_at: string;
  store_status: BrevoDiariaContact["status"];
  store_resolution_reason: string | null;
}

export interface ListagemResult {
  storeContacts: number;
  candidates: number;
  matches: SaidaCriadaNoKit[];
  /** Sem registro na Brevo (404): não dá pra saber se saiu. */
  notFoundInBrevo: string[];
  /** Falha de leitura: a lista está INCOMPLETA enquanto isto não estiver vazio. */
  failures: { email: string; error: string }[];
}

export async function listarSaidasCriadasNoKit(params: {
  contacts: readonly BrevoDiariaContact[];
  kitSubscribers: readonly KitSubscriberSummary[];
  brevoApiKey: string;
}): Promise<ListagemResult> {
  const criadosPeloSync = new Map(
    params.kitSubscribers
      .filter((s) => s.fields?.[KIT_ORIGEM_CADASTRO_FIELD_NAME] === KIT_BEEHIIV_SYNC_SIGNUP_MARKER)
      .map((s) => [normalizeEmail(s.email_address), s]),
  );
  const result: ListagemResult = {
    storeContacts: params.contacts.length,
    candidates: 0,
    matches: [],
    notFoundInBrevo: [],
    failures: [],
  };
  for (const contact of params.contacts) {
    const kit = criadosPeloSync.get(normalizeEmail(contact.email));
    if (!kit) continue;
    result.candidates++;
    try {
      const res = await brevoGetWithNetworkRetry(params.brevoApiKey, `/contacts/${encodeURIComponent(contact.email)}`);
      if (res.status === 404) {
        result.notFoundInBrevo.push(contact.email);
        continue;
      }
      const descadastro = hasUserUnsubscription(res.body?.statistics);
      const reclamacao = hasComplaint(res.body?.statistics);
      if (!descadastro && !reclamacao) continue;
      result.matches.push({
        email: contact.email,
        descadastro,
        reclamacao,
        kit_id: kit.id,
        kit_state: kit.state,
        kit_created_at: kit.created_at,
        store_status: contact.status,
        store_resolution_reason: contact.resolution_reason ?? null,
      });
    } catch (e) {
      result.failures.push({ email: contact.email, error: (e as Error).message });
    }
  }
  return result;
}

/** Só contagens: é o que pode ir pro terminal e pro log. */
export function resumoDaListagem(r: ListagemResult): string {
  const porEstado = new Map<string, number>();
  for (const m of r.matches) porEstado.set(m.kit_state, (porEstado.get(m.kit_state) ?? 0) + 1);
  return [
    `contatos no store: ${r.storeContacts}`,
    `criados no Kit com o marcador ${KIT_BEEHIIV_SYNC_SIGNUP_MARKER}: ${r.candidates}`,
    `com saída pedida na Brevo: ${r.matches.length} ` +
      `(descadastro: ${r.matches.filter((m) => m.descadastro).length}, reclamação: ${r.matches.filter((m) => m.reclamacao).length})`,
    `estado no Kit: ${[...porEstado].map(([s, n]) => `${s}=${n}`).join(", ") || "nenhum"}`,
    `sem registro na Brevo: ${r.notFoundInBrevo.length}`,
    `falhas de leitura: ${r.failures.length}${r.failures.length > 0 ? " (lista INCOMPLETA)" : ""}`,
  ].join("\n");
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  loadProjectEnv(ROOT);
  const out = resolve(ROOT, getStringArg(argv, "out", { example: DEFAULT_OUT_PATH }) ?? DEFAULT_OUT_PATH);
  const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as {
    brevo_diaria?: { api_key_env?: string };
  };
  const keyEnv = config.brevo_diaria?.api_key_env;
  const brevoApiKey = keyEnv ? process.env[keyEnv] : undefined;
  if (!brevoApiKey || !process.env.KIT_API_KEY) {
    console.error(`[list-brevo-saida-criada-no-kit] faltam ${keyEnv ?? "brevo_diaria.api_key_env"} e/ou KIT_API_KEY.`);
    return 2;
  }
  const { contacts } = readStore(DEFAULT_STORE_PATH);
  if (contacts.length === 0) {
    console.error(`[list-brevo-saida-criada-no-kit] store vazio ou ausente (${DEFAULT_STORE_PATH}): nada a conferir.`);
    return 2;
  }
  const kitSubscribers = await listAllKitSubscribers(undefined, { status: "all" });
  const result = await listarSaidasCriadasNoKit({ contacts, kitSubscribers, brevoApiKey });
  writeFileAtomic(out, JSON.stringify({ generated_at: new Date().toISOString(), ...result }, null, 2) + "\n", { mode: 0o600 });
  console.log(resumoDaListagem(result));
  console.log(`lista gravada em ${out}`);
  return result.failures.length > 0 ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error(`[list-brevo-saida-criada-no-kit] ${(e as Error).message}`) });
}
