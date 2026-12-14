/**
 * scripts/lib/anuncios-credenciais.ts (#15587, #15588)
 *
 * Fonte única do que a coleta de anúncios lê do ambiente e de qual conta da
 * Meta ela lê, compartilhada por:
 *   - `fontesReais` (`anuncios-atualizacao.ts`), a coleta do painel `/painel/anuncios`;
 *   - `checksDeSaude` (`anuncios-saude.ts`), a seção 8 do painel, que confere
 *     a presença das credenciais com a MESMA regra da coleta (#15587: antes
 *     conferia só o nome antigo do token da Meta e ignorava o da Hotmart);
 *   - `contaMetaDaAula` (`aula-delegue.ts`), o `ads-coleta` da aula, que
 *     resolve a conta com a MESMA precedência do painel (#15588).
 *
 * Núcleo puro: o ambiente entra por parâmetro; o valor de um token nunca sai
 * daqui para texto de página (só o nome da variável).
 */
import { META_ADS_AD_ACCOUNT_ID } from "./meta-ads-ingest.ts";

/** Token da Meta: o canônico (#7536) primeiro, o nome antigo como fallback. */
export const ENVS_TOKEN_META = ["META_ADS_ACCESS_TOKEN", "FB_ACCESS_TOKEN_PERMANENTE"] as const;
/** Token da rota de vendas da Hotmart no Worker. */
export const ENV_TOKEN_HOTMART = "HOTMART_VENDAS_TOKEN";

/** Primeira variável da lista com valor não vazio; `null` se nenhuma. @pure */
export function primeiraEnvPresente(
  nomes: readonly string[],
  env: Record<string, string | undefined>,
): { nome: string; valor: string } | null {
  for (const nome of nomes) {
    const v = env[nome]?.trim();
    if (v) return { nome, valor: v };
  }
  return null;
}

/** Token da Meta que a coleta usa, com o nome da variável de onde veio. @pure */
export function tokenMetaDoAmbiente(env: Record<string, string | undefined>): { nome: string; valor: string } | null {
  return primeiraEnvPresente(ENVS_TOKEN_META, env);
}

/** Token da Hotmart que a coleta usa. @pure */
export function tokenHotmartDoAmbiente(env: Record<string, string | undefined>): string | null {
  return primeiraEnvPresente([ENV_TOKEN_HOTMART], env)?.valor ?? null;
}

/**
 * Variáveis de conta da Meta que NÃO decidem a conta (#15588). A conta não é
 * lida do ambiente de propósito: é a constante testada de `meta-ads-ingest.ts`
 * (mesma regra de `metaAdsAuthConfigFromEnv`), e a forma de apontar outra
 * conta é `conta_meta` em `data/anuncios/produtos.json`, que vale para o
 * painel e para a aula ao mesmo tempo. Presentes e divergentes, viram aviso.
 */
export const ENVS_CONTA_META_IGNORADAS = ["META_ADS_AD_ACCOUNT_ID", "FB_AD_ACCOUNT_ID"] as const;

const ID_RE = /^\d+$/;

/**
 * Conta de anúncios da Meta (id numérico, sem `act_`) que painel e aula leem
 * (#15588). Ordem: `conta_meta` de `data/anuncios/produtos.json`
 * (`contaConfig`), depois a constante `META_ADS_AD_ACCOUNT_ID`. O ambiente
 * nunca decide; `META_ADS_AD_ACCOUNT_ID`/`FB_AD_ACCOUNT_ID` presentes com
 * outro valor saem em `avisos`, para a divergência ficar visível em vez de
 * silenciosa. `contaConfig` inválida lança (quem lê de `produtos.json` já
 * recebe o valor validado por `parseAnunciosConfig`).
 *
 * @pure
 */
export function resolverContaMeta(
  contaConfig: string | null | undefined,
  env: Record<string, string | undefined> = {},
): { id: string; origem: string; avisos: string[] } {
  const c = (contaConfig ?? "").trim().replace(/^act_/, "");
  if (c && !ID_RE.test(c)) throw new Error(`conta_meta deve ser o id numérico da conta de anúncios (recebido: ${c})`);
  const id = c || META_ADS_AD_ACCOUNT_ID;
  const origem = c ? "conta_meta (data/anuncios/produtos.json)" : "constante META_ADS_AD_ACCOUNT_ID (meta-ads-ingest.ts)";
  const avisos: string[] = [];
  for (const nome of ENVS_CONTA_META_IGNORADAS) {
    const v = (env[nome] ?? "").trim().replace(/^["']|["']$/g, "").replace(/^act_/, "");
    if (v && v !== id) {
      avisos.push(`${nome}=${v} no ambiente é ignorada: a conta lida é ${id} (${origem}); para mudar, use conta_meta em data/anuncios/produtos.json`);
    }
  }
  return { id, origem, avisos };
}
