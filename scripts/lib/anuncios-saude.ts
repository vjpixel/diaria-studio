/**
 * scripts/lib/anuncios-saude.ts (#15349, fatia 4)
 *
 * Seção 8 (saúde da conta e da medição), só a parte que dá para decidir
 * localmente: presença das credenciais no ambiente (NUNCA o valor) e
 * frescor/erro de cada fonte do snapshot. Núcleo puro: o ambiente entra por
 * parâmetro. Os checks que dependem de dados que a coleta ainda não traz
 * (anúncio sem `utm_source`, otimização pela "Compra" genérica, conjunto com
 * "Atualização necessária", validade do token da Meta) aparecem como
 * `nao_coletado`, nunca como "ok".
 */
import type { AnunciosSnapshot, FonteAnuncios } from "./anuncios-snapshot.ts";
import { FONTES_ANUNCIOS } from "./anuncios-snapshot.ts";
import { ENV_TOKEN_HOTMART, ENVS_TOKEN_META, primeiraEnvPresente } from "./anuncios-credenciais.ts";

/**
 * Credenciais conferidas, com a MESMA regra da coleta (`fontesReais`, #15587):
 * `nomes` são alternativas em ordem de preferência (a primeira presente vale,
 * e o detalhe diz qual). Derivado das constantes de `anuncios-credenciais.ts`
 * para não divergir da coleta de novo.
 */
export const CREDENCIAIS_ANUNCIOS: ReadonlyArray<{ id: string; nomes: readonly string[]; uso: string }> = [
  { id: "cred-meta", nomes: ENVS_TOKEN_META, uso: "Meta (Graph API, só leitura)" },
  { id: `cred-${ENV_TOKEN_HOTMART}`, nomes: [ENV_TOKEN_HOTMART], uso: "vendas da Hotmart (rota do Worker)" },
  { id: "cred-KIT_CURSOS_API_KEY", nomes: ["KIT_CURSOS_API_KEY"], uso: "Kit dos cursos" },
];

export type EstadoCheck = "ok" | "alerta" | "nao_coletado";

export interface CheckSaude {
  id: string;
  rotulo: string;
  estado: EstadoCheck;
  detalhe: string;
}

/** Checks pendentes de coleta: aparecem para ninguém achar que "sem alerta" é "tudo certo". */
export const CHECKS_NAO_COLETADOS: ReadonlyArray<{ id: string; rotulo: string }> = [
  { id: "sem-utm", rotulo: "Anúncio ativo sem utm_source no link ou nas url_tags" },
  { id: "otimiza-compra-generica", rotulo: "Conjunto otimizando pela Compra genérica do pixel" },
  { id: "atualizacao-necessaria", rotulo: "Conjunto com Atualização necessária ou público pequeno demais" },
  { id: "token-vencimento", rotulo: "Token da Meta perto de vencer" },
];

/** Só presença: o valor nunca é lido para fora desta função. @pure */
export function checksDeSaude(snap: AnunciosSnapshot | null, env: Record<string, string | undefined>): CheckSaude[] {
  const out: CheckSaude[] = [];
  for (const c of CREDENCIAIS_ANUNCIOS) {
    const achada = primeiraEnvPresente(c.nomes, env)?.nome ?? null;
    const rotulo = `Credencial ${c.nomes.join(" ou ")}`;
    const detalhe = achada ? `presente${c.nomes.length > 1 ? ` em ${achada}` : ""} (${c.uso})` : `ausente (${c.uso})`;
    out.push({ id: c.id, rotulo, estado: achada ? "ok" : "alerta", detalhe });
  }
  const rot: Record<FonteAnuncios, string> = { meta: "Meta", hotmart: "Hotmart", kit: "Kit", anuncios: "Meta (por anúncio)" };
  for (const f of FONTES_ANUNCIOS) {
    const s = snap?.[f];
    if (!s || (!s.dados && !s.erro)) out.push({ id: `fonte-${f}`, rotulo: `Fonte ${rot[f]}`, estado: "nao_coletado", detalhe: "nenhuma coleta gravada" });
    else if (s.erro) out.push({ id: `fonte-${f}`, rotulo: `Fonte ${rot[f]}`, estado: "alerta", detalhe: `última tentativa falhou: ${s.erro}` });
    else out.push({ id: `fonte-${f}`, rotulo: `Fonte ${rot[f]}`, estado: "ok", detalhe: `última coleta boa em ${s.coletadoEm ?? "?"}` });
  }
  for (const c of CHECKS_NAO_COLETADOS) out.push({ id: c.id, rotulo: c.rotulo, estado: "nao_coletado", detalhe: "a coleta ainda não traz este dado" });
  return out;
}
