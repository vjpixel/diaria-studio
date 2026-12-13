/**
 * scripts/lib/anuncios-atualizacao.ts (#15349)
 *
 * Coleta + gravação do snapshot do painel `/painel/anuncios`, compartilhada
 * pelo "Atualizar agora" do Studio (`scripts/studio-ui/studio-anuncios.ts`,
 * com trava e intervalo mínimo) e pela coleta agendada das 8h e das 20h
 * (`scripts/anuncios-coleta-agendada.ts`). Mora em `scripts/lib/` porque
 * `scripts/` fora de `studio-ui/` não importa `studio-ui/**` (#14000).
 *
 * `fontesReais` liga os clientes reais (rede, só leitura); `coletarEGravar`
 * coleta e grava, sem trava nem intervalo (isso é do chamador).
 */
import { buscarJanelaHotmart, coletarAnuncios, type FontesColeta } from "./anuncios-coleta.ts";
import type { AnunciosConfig } from "./anuncios-produtos-config.ts";
import { FONTES_ANUNCIOS, gravarSnapshot, lerSnapshot, mesclarColeta, type AnunciosSnapshot, type FonteAnuncios } from "./anuncios-snapshot.ts";
import { fontesUsadas } from "./anuncios-painel-core.ts";
import { META_ADS_AD_ACCOUNT_ID } from "./meta-ads-ingest.ts";
import { loadKitCursosConfig, resolveKitCursosApiKey } from "./kit-cursos-utm.ts";
import { listAllFormSubscribers } from "./kit-subscribers.ts";
import { listAllTagSubscriberEmails } from "./kit-broadcasts.ts";

const HOTMART_BASE_URL_PADRAO = "https://diar.ia.br";

/**
 * Liga os clientes reais. Credencial ausente vira `{ indisponivel }` na fonte
 * dela (aviso só na seção), nunca exceção. Só presença: o valor do token
 * nunca vai para a página.
 */
export function fontesReais(config: AnunciosConfig, env: Record<string, string | undefined> = process.env): FontesColeta {
  const tokenMeta = env.META_ADS_ACCESS_TOKEN?.trim() || env.FB_ACCESS_TOKEN_PERMANENTE?.trim();
  const meta: FontesColeta["meta"] = tokenMeta
    ? { fetchImpl: fetch, accessToken: tokenMeta, contaId: config.contaMeta ?? META_ADS_AD_ACCOUNT_ID }
    : { indisponivel: "META_ADS_ACCESS_TOKEN (ou FB_ACCESS_TOKEN_PERMANENTE) ausente no ambiente" };

  const tokenHotmart = env.HOTMART_VENDAS_TOKEN?.trim();
  const baseHotmart = env.HOTMART_VENDAS_BASE_URL?.trim() || HOTMART_BASE_URL_PADRAO;
  const hotmart: FontesColeta["hotmart"] = tokenHotmart
    ? { buscarJanela: (de, ate) => buscarJanelaHotmart(fetch, baseHotmart, tokenHotmart, de, ate) }
    : { indisponivel: "HOTMART_VENDAS_TOKEN ausente no ambiente" };

  let kit: FontesColeta["kit"];
  try {
    const key = resolveKitCursosApiKey(loadKitCursosConfig(), env);
    kit = key.ok
      ? {
          listarFormulario: (formId) => listAllFormSubscribers(formId, { apiKey: key.apiKey }, { status: "all" }),
          listarEmailsDaTag: (tagId) => listAllTagSubscriberEmails(tagId, { apiKey: key.apiKey }),
        }
      : { indisponivel: key.reason };
  } catch (e) {
    kit = { indisponivel: `configuração kit_cursos inválida: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { meta, hotmart, kit };
}

// ── coleta + gravação ────────────────────────────────────────────────────

/**
 * Coleta as fontes (só leitura) e grava o snapshot mesclado com o anterior:
 * a fonte que falha mantém o último dado bom (`mesclarColeta`). Usado pelo
 * "Atualizar agora" e pela coleta agendada das 8h e das 20h
 * (`scripts/anuncios-coleta-agendada.ts`, #15349). Sem trava nem intervalo
 * mínimo: isso é do chamador. Devolve as fontes tentadas e as que falharam.
 */
export async function coletarEGravar(
  rootDir: string,
  config: AnunciosConfig,
  fontes: FontesColeta,
  agora: Date,
  anterior: AnunciosSnapshot | null = lerSnapshot(rootDir).snapshot,
): Promise<{ tentadas: FonteAnuncios[]; falhas: FonteAnuncios[]; erros: Partial<Record<FonteAnuncios, string>> }> {
  const coleta = await coletarAnuncios(config, fontes, agora);
  // Relê o snapshot logo antes de mesclar: outra coleta pode ter gravado no meio.
  const base = lerSnapshot(rootDir).snapshot ?? anterior;
  gravarSnapshot(rootDir, mesclarColeta(base, coleta, agora.toISOString()));
  // Só as fontes que os produtos usam: sem produto da Hotmart, a coleta
  // devolve `ok` vazio para ela, e contá-la mascararia "tudo fora".
  const usadas = new Set(fontesUsadas(config.produtos));
  const tentadas = FONTES_ANUNCIOS.filter((f) => coleta[f] !== undefined && usadas.has(f));
  const falhas = tentadas.filter((f) => !coleta[f]!.ok);
  const erros: Partial<Record<FonteAnuncios, string>> = {};
  for (const f of falhas) {
    const r = coleta[f]!;
    if (!r.ok) erros[f] = r.erro;
  }
  return { tentadas, falhas, erros };
}

