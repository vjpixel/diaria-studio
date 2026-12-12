/**
 * scripts/lib/anuncios-funil.ts (#15349, fatia 2)
 *
 * Núcleo PURO da seção 3 do painel de anúncios ("Funil por produto"):
 * impressões → cliques no link → página carregada → rolagem 50% → checkout
 * (ou inscrição) → compra (ou grupo do WhatsApp), com a taxa real de cada
 * etapa, a régua do VTSD e o "realizado em relação ao plano" calculado pelas
 * TAXAS (nunca pelos números absolutos), mais o destaque da etapa que trava.
 *
 * Fontes de cada etapa (sem rede aqui; tudo vem do snapshot):
 *   - impressões e cliques no link: insights por campanha da Meta;
 *   - página carregada, rolagem, checkout: `actions` dos mesmos insights
 *     (`landing_page_view`, a conversão personalizada configurada em
 *     `acoes_meta.rolagem`, `initiate_checkout`);
 *   - compra: venda aprovada na Hotmart com `src` de Meta (o mesmo
 *     "resultado que vale" do resumo); inscrição: formulário do Kit sem a
 *     equipe;
 *   - grupo do WhatsApp: ainda sem fonte; a etapa aparece "sem medição".
 *
 * Régua do VTSD (corpo da issue): carregamento 60% (página carregada sobre
 * cliques), checkout 20% (checkout sobre página carregada) e compra de 4% a
 * 9% (compra sobre página carregada: é a conversão da página; sobre o
 * checkout, 4% seria um funil quebrado). Inscrição da aula gratuita e
 * rolagem não têm régua documentada: mostram a taxa sem julgar.
 */
import type { ProdutoAnuncio } from "./anuncios-produtos-config.ts";
import { campanhaDoProduto } from "./anuncios-produtos-config.ts";
import type { AnunciosSnapshot, MetaLinha } from "./anuncios-snapshot.ts";
import { resolverPeriodo, resultadosNoPeriodo, type PeriodoId } from "./anuncios-painel-core.ts";

/**
 * `action_type` padrão por papel, na ordem de preferência. A Meta devolve o
 * mesmo evento em mais de uma forma (`omni_*`, `offsite_conversion.fb_pixel_*`
 * e o nome curto): lê-se só o primeiro presente em cada linha, para não somar
 * o mesmo evento duas vezes.
 */
export const ACOES_PADRAO = {
  pagina: ["landing_page_view", "omni_landing_page_view"],
  checkout: ["omni_initiated_checkout", "offsite_conversion.fb_pixel_initiate_checkout", "initiate_checkout"],
  inscricao: [
    "offsite_conversion.fb_pixel_lead",
    "lead",
    "offsite_conversion.fb_pixel_complete_registration",
    "complete_registration",
  ],
} as const;

/**
 * Tipos que a coleta guarda no snapshot (além das conversões personalizadas,
 * `offsite_conversion.custom.*`, e dos tipos configurados em `acoes_meta`).
 */
export const ACOES_GUARDADAS: ReadonlySet<string> = new Set([
  ...ACOES_PADRAO.pagina,
  ...ACOES_PADRAO.checkout,
  ...ACOES_PADRAO.inscricao,
]);

/** O `action_type` deve ir para o snapshot? @pure */
export function acaoGuardada(tipo: string, extras: ReadonlySet<string> = new Set()): boolean {
  return ACOES_GUARDADAS.has(tipo) || extras.has(tipo) || tipo.startsWith("offsite_conversion.custom.") || tipo === "offsite_conversion.fb_pixel_custom";
}

/** Tipos configurados nos produtos (`acoes_meta`), para a coleta guardar. @pure */
export function acoesConfiguradas(produtos: readonly ProdutoAnuncio[]): Set<string> {
  const out = new Set<string>();
  for (const p of produtos) for (const t of [p.acoesMeta.rolagem, p.acoesMeta.checkout, p.acoesMeta.resultado]) if (t) out.add(t);
  return out;
}

/** Valor da 1ª ação presente na lista de preferência (0 se nenhuma). @pure */
export function valorAcao(acoes: Readonly<Record<string, number>>, tipos: readonly string[]): number {
  for (const t of tipos) if (typeof acoes[t] === "number") return acoes[t];
  return 0;
}

export type EtapaId = "impressoes" | "cliques" | "pagina" | "rolagem" | "checkout" | "inscricao" | "compra" | "grupo";

export interface ReguaEtapa {
  /** Etapa que é o denominador da taxa da régua. */
  base: EtapaId;
  min: number;
  max: number | null;
  rotulo: string;
}

export const REGUA_VTSD: Readonly<Partial<Record<EtapaId, ReguaEtapa>>> = {
  pagina: { base: "cliques", min: 0.6, max: null, rotulo: "carregamento ≥ 60% dos cliques" },
  checkout: { base: "pagina", min: 0.2, max: null, rotulo: "checkout ≥ 20% das páginas" },
  compra: { base: "pagina", min: 0.04, max: 0.09, rotulo: "compra de 4% a 9% das páginas" },
};

/** Leitura da régua quando a etapa trava. */
export const LEITURA_TRAVA: Readonly<Partial<Record<EtapaId, string>>> = {
  pagina: "muitos cliques e pouca página carregada: velocidade da página, link quebrado ou clique acidental em algum posicionamento",
  checkout: "muitas visitas e pouco checkout: copy e promessa da página",
  compra: "muito checkout e pouca compra (ou página que não vende): preço, oferta, forma de pagamento ou o próprio checkout",
};

/**
 * Base mínima (no denominador da régua) para julgar a etapa. Abaixo disso a
 * etapa fica "volume baixo" e não entra no destaque da trava: 2 de 5 visitas
 * não dizem nada.
 */
export const FUNIL_BASE_MINIMA = 30;

export type SituacaoEtapa = "ok" | "abaixo" | "acima" | "sem-regua" | "sem-dado" | "volume-baixo";

export interface EtapaFunil {
  id: EtapaId;
  rotulo: string;
  valor: number | null;
  /** Por que não há valor (sem medição, coleta antiga, fonte fora). */
  semValor: string | null;
  /** Taxa sobre a etapa anterior que tem valor. */
  taxa: number | null;
  regua: ReguaEtapa | null;
  /** Taxa sobre a base da régua (`regua.base`). */
  taxaRegua: number | null;
  /** `taxaRegua / regua.min` (1 = no plano). */
  realizadoVsPlano: number | null;
  situacao: SituacaoEtapa;
}

export interface FunilProduto {
  produto: ProdutoAnuncio;
  periodo: { de: string; ate: string } | null;
  etapas: EtapaFunil[];
  /** Etapa abaixo da régua com o pior realizado/plano, e a leitura dela. */
  trava: { etapa: EtapaId; rotulo: string; leitura: string } | null;
  avisos: string[];
}

const ROTULO_ETAPA: Record<EtapaId, string> = {
  impressoes: "Impressões",
  cliques: "Cliques no link",
  pagina: "Página carregada",
  rolagem: "Rolagem 50%",
  checkout: "Checkout",
  inscricao: "Inscrição",
  compra: "Compra (src=meta)",
  grupo: "Grupo do WhatsApp",
};

function linhasDoProduto(produto: ProdutoAnuncio, snapshot: AnunciosSnapshot, p: { de: string; ate: string }): MetaLinha[] | null {
  const dados = snapshot.meta.dados;
  if (!dados) return null;
  return dados.linhas.filter((l) => l.dia >= p.de && l.dia <= p.ate && campanhaDoProduto(produto, { id: l.campanhaId, nome: l.campanhaNome }));
}

/**
 * Soma uma ação nas linhas. `null` quando alguma linha veio de coleta sem
 * `actions` (snapshot anterior à fatia 2): somar só parte do período
 * fingiria um número. @pure
 */
function somarAcao(linhas: readonly MetaLinha[], tipos: readonly string[]): number | null {
  let n = 0;
  for (const l of linhas) {
    if (!l.acoes) return null;
    n += valorAcao(l.acoes, tipos);
  }
  return n;
}

/** Julga uma etapa contra a régua. @pure */
export function julgarEtapa(valor: number | null, base: number | null, regua: ReguaEtapa | null): Pick<EtapaFunil, "taxaRegua" | "realizadoVsPlano" | "situacao"> {
  if (valor === null) return { taxaRegua: null, realizadoVsPlano: null, situacao: "sem-dado" };
  if (!regua) return { taxaRegua: null, realizadoVsPlano: null, situacao: "sem-regua" };
  if (base === null || base <= 0) return { taxaRegua: null, realizadoVsPlano: null, situacao: "sem-dado" };
  const taxaRegua = valor / base;
  const realizadoVsPlano = taxaRegua / regua.min;
  if (base < FUNIL_BASE_MINIMA) return { taxaRegua, realizadoVsPlano, situacao: "volume-baixo" };
  if (taxaRegua < regua.min) return { taxaRegua, realizadoVsPlano, situacao: "abaixo" };
  if (regua.max !== null && taxaRegua > regua.max) return { taxaRegua, realizadoVsPlano, situacao: "acima" };
  return { taxaRegua, realizadoVsPlano, situacao: "ok" };
}

/**
 * Monta as etapas a partir dos valores brutos (já somados no período) e
 * escolhe a trava. Separado de `funilDoProduto` para testar a régua sem
 * snapshot. @pure
 */
export function montarEtapas(
  valores: ReadonlyArray<{ id: EtapaId; valor: number | null; semValor?: string | null }>,
): { etapas: EtapaFunil[]; trava: FunilProduto["trava"] } {
  const porId = new Map(valores.map((v) => [v.id, v.valor]));
  const etapas: EtapaFunil[] = [];
  let anterior: number | null = null;
  for (const v of valores) {
    const regua = REGUA_VTSD[v.id] ?? null;
    const base = regua ? (porId.get(regua.base) ?? null) : null;
    const taxa = v.valor !== null && anterior !== null && anterior > 0 ? v.valor / anterior : null;
    etapas.push({
      id: v.id,
      rotulo: ROTULO_ETAPA[v.id],
      valor: v.valor,
      semValor: v.valor === null ? (v.semValor ?? "sem dado") : null,
      taxa,
      regua,
      ...julgarEtapa(v.valor, base, regua),
    });
    if (v.valor !== null) anterior = v.valor;
  }
  let pior: EtapaFunil | null = null;
  for (const e of etapas) {
    if (e.situacao !== "abaixo" || e.realizadoVsPlano === null) continue;
    if (!pior || e.realizadoVsPlano < pior.realizadoVsPlano!) pior = e;
  }
  const trava = pior ? { etapa: pior.id, rotulo: pior.rotulo, leitura: LEITURA_TRAVA[pior.id] ?? "abaixo da régua" } : null;
  return { etapas, trava };
}

/** Funil de um produto no período escolhido. @pure */
export function funilDoProduto(produto: ProdutoAnuncio, snapshot: AnunciosSnapshot, periodoId: PeriodoId, hoje: string): FunilProduto {
  const avisos: string[] = [];
  const periodo = resolverPeriodo(periodoId, produto, hoje);
  if (!periodo) {
    return { produto, periodo, etapas: [], trava: null, avisos: ["produto sem teste ativo configurado (teste.inicio): escolha outro período"] };
  }
  const linhas = linhasDoProduto(produto, snapshot, periodo);
  const semMeta = "sem dado da Meta";
  const semAcoes = "coleta sem ações da Meta (gravada antes do funil): clique em Atualizar agora";
  const acao = (tipos: readonly string[]): { valor: number | null; semValor: string | null } => {
    if (!linhas) return { valor: null, semValor: semMeta };
    const v = somarAcao(linhas, tipos);
    return v === null ? { valor: null, semValor: semAcoes } : { valor: v, semValor: null };
  };
  const soma = (f: (l: MetaLinha) => number): number | null => (linhas ? linhas.reduce((s, l) => s + f(l), 0) : null);

  const valores: Array<{ id: EtapaId; valor: number | null; semValor?: string | null }> = [
    { id: "impressoes", valor: soma((l) => l.impressoes), semValor: semMeta },
    { id: "cliques", valor: soma((l) => l.cliquesLink), semValor: semMeta },
    { id: "pagina", ...acao(ACOES_PADRAO.pagina) },
    produto.acoesMeta.rolagem
      ? { id: "rolagem", ...acao([produto.acoesMeta.rolagem]) }
      : { id: "rolagem", valor: null, semValor: "sem medição (configure acoes_meta.rolagem com a conversão de rolagem 50%)" },
  ];
  const r = resultadosNoPeriodo(produto, snapshot, periodo);
  const semResultado = produto.resultado === "venda_hotmart" ? "sem dado da Hotmart" : "sem dado do Kit";
  if (produto.resultado === "venda_hotmart") {
    valores.push({ id: "checkout", ...acao(produto.acoesMeta.checkout ? [produto.acoesMeta.checkout] : ACOES_PADRAO.checkout) });
    valores.push({ id: "compra", valor: r ? r.n : null, semValor: semResultado });
  } else {
    valores.push({ id: "inscricao", valor: r ? r.n : null, semValor: semResultado });
    valores.push({ id: "grupo", valor: null, semValor: "sem medição (ainda sem fonte para a entrada no grupo)" });
  }
  if (linhas && linhas.length === 0) avisos.push("nenhuma campanha da Meta deste produto no período");
  const { etapas, trava } = montarEtapas(valores);
  return { produto, periodo, etapas, trava, avisos };
}
