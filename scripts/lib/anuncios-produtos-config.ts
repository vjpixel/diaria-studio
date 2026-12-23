/**
 * scripts/lib/anuncios-produtos-config.ts (#15349)
 *
 * Configuração dos produtos do painel de anúncios (`/painel/anuncios` do
 * Studio): `data/anuncios/produtos.json`, fora do git, na mesma pasta `data/`
 * que o Studio já lê (mesmo padrão de `data/ltv/amazon-revenue.json` e
 * `amazon-revenue-config.ts`). Formato aprovado pelo editor em 12/12/2026
 * (corpo da issue, "Configuração dos produtos"). Só IDs e metas, nenhum
 * segredo.
 *
 * Fail-soft: arquivo ausente, JSON inválido ou produto malformado nunca
 * lançam. O que não dá para usar vira aviso (o painel mostra no topo) e o
 * resto segue. Um produto inválido é descartado sozinho, sem levar os
 * outros junto.
 *
 * Formato do arquivo (snake_case, como os demais JSONs de `data/`):
 *
 * ```json
 * {
 *   "conta_meta": "10151064543294811",
 *   "produtos": [
 *     {
 *       "id": "conteudo-autentico",
 *       "nome": "Conteúdo Autêntico",
 *       "preco": 97,
 *       "resultado": "venda_hotmart",
 *       "hotmart": { "produto_id": 123456, "ofertas": ["abc123"] },
 *       "campanhas": { "prefixo_nome": "Conteúdo Autêntico", "incluir": [], "excluir": [] },
 *       "conversao_meta": "compra-conteudo-autentico",
 *       "meta_cpr": 60,
 *       "teto_cpr": 97,
 *       "estrutura": "A",
 *       "teste": { "inicio": "2026-12-01", "fim": null, "orcamento": 1500, "meta_resultados": null },
 *       "acoes_meta": { "rolagem": "offsite_conversion.custom.111222333" }
 *     },
 *     {
 *       "id": "aula-delegue-claude",
 *       "nome": "Aula Delegue ao Claude (17/12)",
 *       "resultado": "inscricao_kit",
 *       "kit": { "form_id": 9876543, "tag_equipe_id": 1234567, "equipe_ids": [111, 222] },
 *       "campanhas": { "prefixo_nome": "Delegue ao Claude" },
 *       "meta_cpr": 3.08, "teto_cpr": 5,
 *       "estrutura": "B",
 *       "teste": { "inicio": "2026-12-08", "fim": "2026-12-17", "orcamento": 2000, "meta_resultados": 650 }
 *     }
 *   ]
 * }
 * ```
 *
 * `kit.turma` (opcional, #16356): quando o mesmo form recebe mais de uma aula,
 * conta só os inscritos com esse `fields.aula` (`AAAA-MM-DD`) ou sem o campo
 * (`sem-campo`). O campo guarda só o último valor, e a data usada é a da
 * entrada no form.
 *
 * `acoes_meta` (opcional, fatia 2): `action_type` da Meta que o funil e o
 * ranking leem para `rolagem` (rolagem de 50%, conversão personalizada; sem
 * ele a etapa aparece "sem medição"), `checkout` e `resultado` (inscrição
 * por anúncio na aula gratuita). Sem `checkout`/`resultado`, valem os tipos
 * padrão de `anuncios-funil.ts` (`initiate_checkout`, `lead`,
 * `complete_registration` e variantes).
 *
 * Miolo puro (`parseAnunciosConfig`, `campanhaDoProduto`); o único I/O é
 * `loadAnunciosConfig`.
 */
import { existsSync, readFileSync } from "node:fs";
import { ehTurmaValida } from "./kit-cursos-utm.ts";
import { resolve } from "node:path";

/** Caminho da configuração, relativo a `data/`. */
export const ANUNCIOS_CONFIG_REL_PATH = "anuncios/produtos.json";

export type TipoResultado = "venda_hotmart" | "inscricao_kit";
export type EstruturaCampanha = "A" | "B";

export interface TesteAtivo {
  /** AAAA-MM-DD (Brasília). */
  inicio: string;
  /** AAAA-MM-DD, ou `null` para teste sem data de fim. */
  fim: string | null;
  orcamento: number | null;
  metaResultados: number | null;
}

export interface ProdutoAnuncio {
  id: string;
  nome: string;
  preco: number | null;
  resultado: TipoResultado;
  /** Só em `venda_hotmart`. `ofertas` vazio = qualquer oferta do produto. */
  hotmart: { produtoId: number; ofertas: string[] } | null;
  /** Só em `inscricao_kit`. */
  /** `turma` (#16356): `fields.aula` (AAAA-MM-DD) ou `sem-campo`; ausente = o form inteiro. */
  kit: { formId: number; tagEquipeId: number | null; equipeIds: number[]; turma?: string } | null;
  campanhas: { prefixoNome: string | null; incluir: string[]; excluir: string[] };
  conversaoMeta: string | null;
  /** Meta de custo por resultado (R$). */
  metaCpr: number | null;
  /** Teto de custo por resultado (R$). */
  tetoCpr: number | null;
  estrutura: EstruturaCampanha | null;
  teste: TesteAtivo | null;
  /** `action_type` escolhidos à mão (`acoes_meta`); `null` = padrão. */
  acoesMeta: AcoesMeta;
}

export interface AcoesMeta {
  rolagem: string | null;
  checkout: string | null;
  resultado: string | null;
}

export interface AnunciosConfig {
  /** Conta de anúncios da Meta (sem o prefixo `act_`), ou `null` para o default. */
  contaMeta: string | null;
  produtos: ProdutoAnuncio[];
}

export interface AnunciosConfigResult {
  /** `null` quando o arquivo não existe ou não tem o formato de topo esperado. */
  config: AnunciosConfig | null;
  avisos: string[];
}

const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function numOuNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function inteiroPositivo(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

function texto(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function listaDeIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    const s = typeof x === "number" && Number.isSafeInteger(x) ? String(x) : texto(x);
    if (s) out.push(s);
  }
  return out;
}

/**
 * `kit.equipe_ids` (#15446): ids do Kit da equipe, os mesmos da linha
 * `EQUIPE = {...}` do `relatorio_quiz.py` que `aula-delegue.ts` lê. Ausente =
 * lista vazia; aceita número ou texto numérico; qualquer outro item invalida
 * a lista (`null`), para um id digitado errado não sumir em silêncio. @pure
 */
function idsDoKit(v: unknown): number[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return null;
  const out: number[] = [];
  for (const x of v) {
    const n = typeof x === "string" && /^\d+$/.test(x.trim()) ? Number(x.trim()) : x;
    const id = inteiroPositivo(n);
    if (id === null) return null;
    out.push(id);
  }
  return out;
}

const ACTION_TYPE_RE = /^[a-z0-9_.]{1,100}$/i;

function actionType(v: unknown): string | null {
  const s = texto(v);
  return s && ACTION_TYPE_RE.test(s) ? s : null;
}

function diaValido(v: unknown): string | null {
  const s = texto(v);
  if (!s || !DIA_RE.test(s)) return null;
  return Number.isNaN(Date.parse(`${s}T00:00:00Z`)) ? null : s;
}

/** Valida um produto. Devolve o produto ou o motivo da recusa. @pure */
export function parseProduto(raw: unknown, indice: number): { ok: true; produto: ProdutoAnuncio } | { ok: false; motivo: string } {
  const onde = `produtos[${indice}]`;
  if (!isObj(raw)) return { ok: false, motivo: `${onde} não é um objeto` };
  const id = texto(raw.id);
  if (!id || !ID_RE.test(id)) return { ok: false, motivo: `${onde}.id ausente ou fora do padrão (minúsculas, números e hífen)` };
  const nome = texto(raw.nome);
  if (!nome) return { ok: false, motivo: `${onde} (${id}): nome ausente` };
  const resultado = raw.resultado;
  if (resultado !== "venda_hotmart" && resultado !== "inscricao_kit") {
    return { ok: false, motivo: `${onde} (${id}): resultado deve ser "venda_hotmart" ou "inscricao_kit"` };
  }

  let hotmart: ProdutoAnuncio["hotmart"] = null;
  let kit: ProdutoAnuncio["kit"] = null;
  if (resultado === "venda_hotmart") {
    const h = isObj(raw.hotmart) ? raw.hotmart : null;
    const produtoId = h ? inteiroPositivo(h.produto_id) : null;
    if (!produtoId) return { ok: false, motivo: `${onde} (${id}): venda_hotmart exige hotmart.produto_id (inteiro)` };
    hotmart = { produtoId, ofertas: listaDeIds(h?.ofertas) };
  } else {
    const k = isObj(raw.kit) ? raw.kit : null;
    const formId = k ? inteiroPositivo(k.form_id) : null;
    if (!formId) return { ok: false, motivo: `${onde} (${id}): inscricao_kit exige kit.form_id (inteiro)` };
    const equipeIds = idsDoKit(k?.equipe_ids);
    if (!equipeIds) return { ok: false, motivo: `${onde} (${id}): kit.equipe_ids deve ser lista de ids numéricos do Kit` };
    const turma = texto(k?.turma);
    if (k?.turma != null && (!turma || !ehTurmaValida(turma))) {
      return { ok: false, motivo: `${onde} (${id}): kit.turma deve ser AAAA-MM-DD ou sem-campo` };
    }
    kit = { formId, tagEquipeId: k ? inteiroPositivo(k.tag_equipe_id) : null, equipeIds, ...(turma ? { turma } : {}) };
  }

  const c = isObj(raw.campanhas) ? raw.campanhas : {};
  const campanhas = {
    prefixoNome: texto(c.prefixo_nome),
    incluir: listaDeIds(c.incluir),
    excluir: listaDeIds(c.excluir),
  };
  if (!campanhas.prefixoNome && campanhas.incluir.length === 0) {
    return { ok: false, motivo: `${onde} (${id}): campanhas.prefixo_nome ou campanhas.incluir é obrigatório (senão nenhuma campanha entra)` };
  }

  const estrutura = raw.estrutura === "A" || raw.estrutura === "B" ? raw.estrutura : null;

  let teste: TesteAtivo | null = null;
  if (isObj(raw.teste)) {
    const inicio = diaValido(raw.teste.inicio);
    if (!inicio) return { ok: false, motivo: `${onde} (${id}): teste.inicio deve ser AAAA-MM-DD` };
    const fim = raw.teste.fim == null ? null : diaValido(raw.teste.fim);
    if (raw.teste.fim != null && !fim) return { ok: false, motivo: `${onde} (${id}): teste.fim deve ser AAAA-MM-DD ou null` };
    if (fim && fim < inicio) return { ok: false, motivo: `${onde} (${id}): teste.fim (${fim}) antes de teste.inicio (${inicio})` };
    teste = {
      inicio,
      fim,
      orcamento: numOuNull(raw.teste.orcamento),
      metaResultados: inteiroPositivo(raw.teste.meta_resultados),
    };
  }

  const am = isObj(raw.acoes_meta) ? raw.acoes_meta : {};
  const acoesMeta: AcoesMeta = {
    rolagem: actionType(am.rolagem),
    checkout: actionType(am.checkout),
    resultado: actionType(am.resultado),
  };

  return {
    ok: true,
    produto: {
      id,
      nome,
      preco: numOuNull(raw.preco),
      resultado,
      hotmart,
      kit,
      campanhas,
      conversaoMeta: texto(raw.conversao_meta),
      metaCpr: numOuNull(raw.meta_cpr),
      tetoCpr: numOuNull(raw.teto_cpr),
      estrutura,
      teste,
      acoesMeta,
    },
  };
}

/** Valida o arquivo inteiro. Nunca lança. @pure */
export function parseAnunciosConfig(raw: unknown): AnunciosConfigResult {
  if (!isObj(raw) || !Array.isArray(raw.produtos)) {
    return { config: null, avisos: ['configuração de anúncios malformada: esperado { "produtos": [...] }'] };
  }
  const avisos: string[] = [];
  const produtos: ProdutoAnuncio[] = [];
  const vistos = new Set<string>();
  raw.produtos.forEach((p, i) => {
    const r = parseProduto(p, i);
    if (!r.ok) {
      avisos.push(`produto ignorado: ${r.motivo}`);
      return;
    }
    if (vistos.has(r.produto.id)) {
      avisos.push(`produto ignorado: id "${r.produto.id}" repetido em produtos[${i}]`);
      return;
    }
    vistos.add(r.produto.id);
    produtos.push(r.produto);
  });
  const contaRaw = typeof raw.conta_meta === "number" ? String(raw.conta_meta) : texto(raw.conta_meta);
  const contaMeta = contaRaw ? contaRaw.replace(/^act_/, "") : null;
  if (contaMeta && !/^\d+$/.test(contaMeta)) {
    avisos.push(`conta_meta "${contaRaw}" ignorada: esperado só dígitos (com ou sem act_)`);
    return { config: { contaMeta: null, produtos }, avisos };
  }
  return { config: { contaMeta, produtos }, avisos };
}

/** Lê `data/anuncios/produtos.json`. Fail-soft, nunca lança. */
export function loadAnunciosConfig(rootDir: string): AnunciosConfigResult {
  const path = resolve(rootDir, "data", ...ANUNCIOS_CONFIG_REL_PATH.split("/"));
  if (!existsSync(path)) {
    return { config: null, avisos: [`configuração ausente: crie data/${ANUNCIOS_CONFIG_REL_PATH} (formato em scripts/lib/anuncios-produtos-config.ts)`] };
  }
  try {
    return parseAnunciosConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    return { config: null, avisos: [`falha ao ler data/${ANUNCIOS_CONFIG_REL_PATH}: ${e instanceof Error ? e.message : String(e)}`] };
  }
}

function normalizarNome(s: string): string {
  return s.normalize("NFC").trim().toLocaleLowerCase("pt-BR");
}

/**
 * A campanha pertence ao produto? Ordem: a lista de exclusão vence, depois a
 * de inclusão, depois a regra por prefixo do nome (padrão "produto +
 * objetivo" do VTSD), sem diferenciar maiúsculas. @pure
 */
export function campanhaDoProduto(produto: Pick<ProdutoAnuncio, "campanhas">, campanha: { id: string; nome: string }): boolean {
  const { prefixoNome, incluir, excluir } = produto.campanhas;
  if (excluir.includes(campanha.id)) return false;
  if (incluir.includes(campanha.id)) return true;
  if (!prefixoNome) return false;
  return normalizarNome(campanha.nome).startsWith(normalizarNome(prefixoNome));
}
