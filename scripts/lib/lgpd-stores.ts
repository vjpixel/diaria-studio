/**
 * lgpd-stores.ts (#16384) — a lista DECLARADA dos lugares que guardam dado
 * ligado ao e-mail de uma pessoa, com a ação de cada um num pedido de
 * exclusão. `scripts/lgpd-forget.ts` executa esta lista;
 * `test/lgpd-forget-16384.test.ts` falha se surgir store com e-mail fora dela.
 *
 * Ações: `apagar` (o registro sai), `minimizar` (fica o mínimo para não voltar
 * a enviar), `reter` (nada é feito; o motivo aparece na saída).
 * `data`: o que o store guarda (e-mail, hash do e-mail ou identificador).
 */

import { QUIZ_NIVEL_TTL_SECONDS } from "./shared/quiz-nivel.ts";

export type StoreAction = "apagar" | "minimizar" | "reter";

export interface StoreSpec {
  id: string;
  action: StoreAction;
  data: "email" | "hash" | "identificador";
  where: string;
  reason: string;
  /** Tabelas SQLite cobertas. */
  tables?: string[];
  /** Variáveis de credencial usadas. */
  env?: string[];
  /** Bindings KV cobertos (`workers/*\/wrangler.toml`). */
  kv?: string[];
  /** Caminhos sob `data/` (arquivo ou pasta). */
  paths?: string[];
}

/**
 * O comando só avisa que a pessoa aparece no `run-log`. `true` passa a trocar o
 * endereço por máscara (decisão pendente).
 */
export const MASK_RUN_LOG: boolean = false;

export const LGPD_STORES: readonly StoreSpec[] = [
  // ── remotos ────────────────────────────────────────────────────────────
  { id: "kit-diaria", action: "minimizar", data: "email", where: "Kit, conta da diária", env: ["KIT_API_KEY"], reason: "cancela e zera nome e campos; a API v4 não apaga assinante" },
  { id: "kit-cursos", action: "minimizar", data: "email", where: "Kit, conta dos cursos", env: ["KIT_CURSOS_API_KEY"], reason: "cancela e zera nome e campos; a API v4 não apaga assinante" },
  { id: "brevo-clarice", action: "minimizar", data: "email", where: "Brevo, conta Clarice", env: ["BREVO_CLARICE_API_KEY"], reason: "blacklist e fora das listas; apagar tiraria a supressão" },
  { id: "brevo-diaria", action: "minimizar", data: "email", where: "Brevo, conta da diária e onboarding", env: ["BREVO_DIARIA_API_KEY"], reason: "blacklist e fora das listas; apagar tiraria a supressão" },
  { id: "beehiiv", action: "apagar", data: "email", where: "Beehiiv (arquivo histórico)", env: ["BEEHIIV_API_KEY"], reason: "não envia mais; a assinatura é apagada" },
  { id: "kv-tokens", action: "apagar", data: "email", where: "KV de tokens, preferências e gates", env: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "POLL_SECRET"], kv: ["POLL", "ALLOWLIST", "ARTIGOS_APOIO_NIVEL", "CURSOS_SUBSCRIBERS"], reason: "entradas token para e-mail e chaves por hash, inclusive a época de revogação" },
  { id: "kv-poll", action: "apagar", data: "email", where: "KV e contador do É IA?", env: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "POLL_SECRET", "ADMIN_SECRET"], kv: ["POLL"], reason: "votos, placar, apelido e vínculos das três marcas" },
  { id: "kv-formulario", action: "apagar", data: "email", where: "KV do formulário de onboarding", env: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"], kv: ["ONBOARDING_FORM"], reason: "respostas, histórico e rascunho" },
  { id: "kv-kit-events", action: "apagar", data: "email", where: "KV de webhooks do Kit", env: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"], kv: ["KIT_EVENTS"], reason: "eventos trazem o e-mail no valor" },
  { id: "meta-publicos", action: "apagar", data: "hash", where: "Meta, públicos de lista da conta de anúncios, e o registro local das remoções", paths: ["meta-publicos"], env: ["FB_ACCESS_TOKEN_PERMANENTE", "META_ADS_ACCESS_TOKEN"], reason: "remove o hash do e-mail pela Marketing API; sem escrita, passo manual no relatório" },

  // ── locais ─────────────────────────────────────────────────────────────
  { id: "store-clarice", action: "minimizar", data: "email", where: "data/clarice-subscribers/clarice-users.db", tables: ["clarice_users", "priority_optin", "forget_requests"], paths: ["clarice-subscribers/clarice-users.db"], reason: "fica a linha suprimida e o pedido no ledger da Clarice (com o e-mail), senão o rebuild reimporta" },
  { id: "store-diaria", action: "minimizar", data: "email", where: "data/diaria-subscribers/diaria-subscribers.db e cópias", tables: ["identity_alias", "kit_webhook_event", "subscriber_attribute", "event", "subscriber", "subscription"], paths: ["diaria-subscribers"], reason: "e-mail e atributos saem; contagens ficam sem identificação" },
  { id: "arquivos-data", action: "apagar", data: "email", where: "CSV, JSON e JSONL sob data/", paths: ["brevo-diaria", "pending-reativacao", "kit-inativos-reativacao", "kit-frio", "kit-ramp", "kit", "kit-backup", "kit-cache", "kit-sub-state", "kit-gmail-warmup", "kit-delivery", "kit-subscriber-sync", "kit-subscriber-sync-state.json", "subscriber-state-snapshots", "onboarding", "meta-capi", "beehiiv-cache", "beehiiv-backup", "cursos-subscribers", "reconcile-send-audiences", "poll-reconcile", "clarice-subscribers", "clarice-replies", "clarice-studio-cache", "analysis", "aquisicao", "newsletter-intake", "contest-entries.jsonl", "audience-raw.json", "stripe-coupon-usage-*", "aula-delegue"], reason: "cópias de trabalho, inclusive checkpoints da MillionVerifier e exportações do Stripe" },
  { id: "run-log", action: "reter", data: "email", where: "data/run-log.jsonl e run-log-segments", paths: ["run-log.jsonl", "run-log-segments"], reason: "registro de execução; só avisa onde a pessoa aparece" },

  // ── retidos (o editor revisa) ──────────────────────────────────────────
  { id: "apoio", action: "reter", data: "email", where: "data/apoia-se, data/apoio-overrides.json", paths: ["apoia-se", "apoio-overrides.json"], reason: "registro de apoio pago: obrigação legal ou regulatória (LGPD art. 16, I)" },
  { id: "hotmart-vendas", action: "reter", data: "hash", where: "data/hotmart e registros de venda no KV", paths: ["hotmart"], reason: "registro fiscal de venda; guarda hash do e-mail" },
  { id: "hotmart-abandono", action: "reter", data: "hash", where: "registros de abandono de carrinho no KV", reason: "retenção em revisão" },
  // #17250: a chave no KV é data e sessão, sem o `vid` nem o e-mail; achar pelo `vid`
  // exigiria varrer os registros, e o Kit guarda um só `vid` por cadastro.
  { id: "quiz-nivel", action: "reter", data: "identificador", where: "resultado do quiz de nível de IA no KV", kv: ["CURSOS_SUBSCRIBERS"], reason: `sem nome nem e-mail; o comando não procura nem apaga (não dá para saber se há resultado da pessoa); o único elo é o código da visita, quando houver, igual ao campo origem_external_id do Kit (limpo só quando o passo do Kit dá certo); expira ${QUIZ_NIVEL_TTL_SECONDS / 86400} dias depois de gravado` },
  { id: "correspondencia", action: "reter", data: "email", where: "data/inbox.md, data/inbox-archive, data/editions, Gmail", paths: ["inbox.md", "inbox-archive", "editions"], reason: "conteúdo editorial e a própria correspondência do pedido; revisar à mão" },
  { id: "controles", action: "reter", data: "email", where: "registros internos de controle", paths: ["lgpd", "auditoria-seguranca"], reason: "necessários para cumprir e comprovar o pedido" },
  { id: "stripe", action: "reter", data: "email", where: "Stripe (terceiro)", reason: "registro fiscal; pedir no painel o que não for obrigatório guardar" },
  { id: "apoia-se", action: "reter", data: "email", where: "apoia.se (terceiro)", reason: "controlador próprio do pagamento; encaminhar o pedido" },
  { id: "millionverifier", action: "reter", data: "email", where: "MillionVerifier (terceiro)", reason: "sem exclusão por API" },
  { id: "anuncios", action: "reter", data: "hash", where: "Meta, Google e Microsoft", reason: "recebem hash para medição e, na Meta, também para direcionar anúncios; os públicos de lista da Meta são tratados em meta-publicos, os de pixel/regra expiram pela janela de retenção" },
  { id: "painel-cupons", action: "reter", data: "email", where: "KV do painel (uso de cupons)", kv: ["DASHBOARD_DATA"], reason: "cópia do Stripe refeita periodicamente; segue a retenção do Stripe" },
  { id: "logs-e-ttl", action: "reter", data: "identificador", where: "logs da Cloudflare e chaves KV com TTL", kv: ["RATE_LIMIT", "PAGE_USAGE", "DRAFT"], reason: "expiram sozinhos" },
  { id: "sem-pii", action: "reter", data: "identificador", where: "demais KV (conteúdo, painéis, filas)", kv: ["ARTICLES", "STATS_CACHE", "OPS_STATE", "LINKEDIN_QUEUE", "MEDIA"], reason: "não guardam e-mail de leitor" },
  { id: "vote-dedup", action: "reter", data: "email", where: "Durable Object VoteDedup do É IA? (chave marca, edição e e-mail)", reason: "sem exclusão por API; guarda só o controle de voto repetido" },
  { id: "copias-antigas", action: "reter", data: "email", where: "cópias e versões antigas", reason: "fora do alcance deste comando; não informar à pessoa que foram apagadas" },
];

export function storeSpec(id: string): StoreSpec {
  const spec = LGPD_STORES.find((s) => s.id === id);
  if (!spec) throw new Error(`store não declarado: ${id}`);
  return spec;
}
