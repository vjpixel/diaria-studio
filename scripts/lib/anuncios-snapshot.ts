/**
 * scripts/lib/anuncios-snapshot.ts (#15349)
 *
 * Último snapshot bom do painel de anúncios (`data/anuncios/snapshot.json`),
 * no modelo do `/painel/clarice` (#4206): abrir o painel só LÊ este arquivo,
 * sem chamar a Meta, a Hotmart nem o Kit; quem escreve é a coleta ao vivo
 * ("Atualizar agora", `?fresh=1`) e, quando existir, a tarefa agendada.
 *
 * Fail-soft POR SEÇÃO: cada fonte (`meta`, `hotmart`, `kit`) guarda os
 * próprios dados, a hora da última coleta boa (`coletadoEm`) e o erro da
 * última tentativa. Uma coleta que falha numa fonte não apaga o dado bom
 * anterior dela: `mesclarColeta` mantém `dados`/`coletadoEm` e só registra o
 * erro, e o painel mostra o aviso naquela seção com o horário do último dado
 * bom.
 *
 * Só agregados, nunca dado pessoal (fora de escopo da issue): gasto e
 * cliques por campanha e dia, contagem de vendas por produto/dia/origem,
 * contagem de inscrições por formulário/dia.
 *
 * Miolo puro (`parseSnapshot`, `mesclarColeta`, `snapshotVazio`); o I/O é
 * `lerSnapshot`/`gravarSnapshot` (gravação atômica por rename).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Caminho do snapshot, relativo a `data/`. */
export const ANUNCIOS_SNAPSHOT_REL_PATH = "anuncios/snapshot.json";
export const ANUNCIOS_SNAPSHOT_VERSION = 1;

/**
 * `anuncios` é a coleta POR ANÚNCIO da Meta (ranking, fatia 2): seção própria
 * para que a falha dela não derrube o resumo por campanha, e vice-versa.
 */
export type FonteAnuncios = "meta" | "hotmart" | "kit" | "anuncios";
export const FONTES_ANUNCIOS: readonly FonteAnuncios[] = ["meta", "hotmart", "kit", "anuncios"];

/** Uma linha de insights da Meta: campanha × dia. */
export interface MetaLinha {
  campanhaId: string;
  campanhaNome: string;
  /** AAAA-MM-DD (fuso da conta de anúncios). */
  dia: string;
  gasto: number;
  impressoes: number;
  cliquesLink: number;
  /**
   * Contagem por `action_type` das ações que o funil usa (página carregada,
   * checkout, cadastro, conversões personalizadas). Ausente em snapshot
   * gravado antes da fatia 2: o funil mostra "sem dado", nunca zero.
   */
  acoes?: Record<string, number>;
}

export interface MetaDados {
  de: string;
  ate: string;
  linhas: MetaLinha[];
}

/** Vendas aprovadas agregadas por produto, oferta, dia e origem. */
export interface HotmartLinha {
  produtoId: number | null;
  oferta: string | null;
  /** AAAA-MM-DD em Brasília. */
  dia: string;
  /** `src` normalizado (minúsculas, `&amp;` desfeito); `null` sem origem. */
  src: string | null;
  sck: string | null;
  vendas: number;
}

export interface HotmartDados {
  de: string;
  ate: string;
  linhas: HotmartLinha[];
}

/** A linha é do form e da turma que o produto conta? @pure */
export function linhaDoKit(linha: KitLinha, kit: { formId: number; turma?: string }): boolean {
  return linha.formId === kit.formId && linha.turma === kit.turma;
}

/** Inscrições por formulário e dia, já sem a equipe (#15446: por origem). */
export interface KitLinha {
  formId: number;
  /** Turma contada (#16356); ausente = o form inteiro. */
  turma?: string;
  dia: string;
  /** Só as inscrições com origem de anúncio da Meta (o resultado que entra no custo). */
  inscricoes: number;
  /** O resto do form (diar.ia.br, perfil, grupo, indicação, sem UTM): fora do custo. */
  organicas: number;
}

/**
 * Critério da contagem de `KitLinha.inscricoes`. Snapshot gravado antes do
 * #15446 (sem o campo) contava o form inteiro como resultado: o parse o
 * descarta, e o painel mostra "sem coleta" até o próximo "Atualizar agora".
 */
export const KIT_CRITERIO = "origem-anuncio" as const;

export interface KitDados {
  de: string;
  ate: string;
  criterio: typeof KIT_CRITERIO;
  linhas: KitLinha[];
  /** Inscritos descontados por serem da equipe (tag ou `kit.equipe_ids`). */
  equipeDescontada: number;
}

/** Um anúncio da Meta no período da coleta (sem quebra por dia). */
export interface AnuncioLinha {
  anuncioId: string;
  nome: string;
  campanhaId: string;
  campanhaNome: string;
  /** `effective_status` da Meta (ACTIVE, PAUSED, ADSET_PAUSED...), `null` se não veio. */
  status: string | null;
  /** `thumbnail_url` do criativo (https), `null` se não veio. */
  miniatura: string | null;
  gasto: number;
  impressoes: number;
  cliquesLink: number;
  frequencia: number | null;
  /** Impressões e cliques no link só nos posicionamentos principais. */
  impressoesPrincipais: number;
  cliquesPrincipais: number;
  /** Mesma filtragem de `MetaLinha.acoes`. */
  acoes: Record<string, number>;
}

export interface AnunciosDados {
  de: string;
  ate: string;
  linhas: AnuncioLinha[];
}

export interface SecaoSnapshot<T> {
  dados: T | null;
  /** ISO da última coleta BOA desta fonte (a que gerou `dados`). */
  coletadoEm: string | null;
  /** ISO da última tentativa, boa ou não. */
  tentativaEm: string | null;
  /** Erro da última tentativa; `null` quando ela deu certo. */
  erro: string | null;
}

export interface AnunciosSnapshot {
  v: typeof ANUNCIOS_SNAPSHOT_VERSION;
  meta: SecaoSnapshot<MetaDados>;
  hotmart: SecaoSnapshot<HotmartDados>;
  kit: SecaoSnapshot<KitDados>;
  anuncios: SecaoSnapshot<AnunciosDados>;
}

export type ResultadoColeta<T> = { ok: true; dados: T } | { ok: false; erro: string };

export interface ColetaAnuncios {
  meta: ResultadoColeta<MetaDados>;
  hotmart: ResultadoColeta<HotmartDados>;
  kit: ResultadoColeta<KitDados>;
  /** Ausente = esta coleta não tentou a fonte; a seção fica como estava. */
  anuncios?: ResultadoColeta<AnunciosDados>;
}

function secaoVazia<T>(): SecaoSnapshot<T> {
  return { dados: null, coletadoEm: null, tentativaEm: null, erro: null };
}

/** @pure */
export function snapshotVazio(): AnunciosSnapshot {
  return { v: ANUNCIOS_SNAPSHOT_VERSION, meta: secaoVazia(), hotmart: secaoVazia(), kit: secaoVazia(), anuncios: secaoVazia() };
}

function mesclarSecao<T>(anterior: SecaoSnapshot<T>, r: ResultadoColeta<T>, agoraIso: string): SecaoSnapshot<T> {
  if (r.ok) return { dados: r.dados, coletadoEm: agoraIso, tentativaEm: agoraIso, erro: null };
  return { dados: anterior.dados, coletadoEm: anterior.coletadoEm, tentativaEm: agoraIso, erro: r.erro };
}

/**
 * Aplica uma coleta ao snapshot anterior, fonte por fonte: sucesso troca os
 * dados; falha preserva o último dado bom e só registra o erro. @pure
 */
export function mesclarColeta(anterior: AnunciosSnapshot | null, coleta: ColetaAnuncios, agoraIso: string): AnunciosSnapshot {
  const base = anterior ?? snapshotVazio();
  return {
    v: ANUNCIOS_SNAPSHOT_VERSION,
    meta: mesclarSecao(base.meta, coleta.meta, agoraIso),
    hotmart: mesclarSecao(base.hotmart, coleta.hotmart, agoraIso),
    kit: mesclarSecao(base.kit, coleta.kit, agoraIso),
    anuncios: coleta.anuncios ? mesclarSecao(base.anuncios, coleta.anuncios, agoraIso) : base.anuncios,
  };
}

// ── parse defensivo ──────────────────────────────────────────────────────

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isDia = (v: unknown): v is string => typeof v === "string" && DIA_RE.test(v);
const strOuNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const isoOuNull = (v: unknown): string | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);

function parseAcoes(v: unknown): Record<string, number> | null {
  if (!isObj(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v)) if (isNum(n)) out[k] = n;
  return out;
}

function parseMetaLinha(x: unknown): MetaLinha | null {
  if (!isObj(x) || typeof x.campanhaId !== "string" || typeof x.campanhaNome !== "string" || !isDia(x.dia)) return null;
  if (!isNum(x.gasto) || !isNum(x.impressoes) || !isNum(x.cliquesLink)) return null;
  const l: MetaLinha = { campanhaId: x.campanhaId, campanhaNome: x.campanhaNome, dia: x.dia, gasto: x.gasto, impressoes: x.impressoes, cliquesLink: x.cliquesLink };
  const acoes = parseAcoes(x.acoes);
  if (acoes) l.acoes = acoes;
  return l;
}

function parseAnuncioLinha(x: unknown): AnuncioLinha | null {
  if (!isObj(x) || typeof x.anuncioId !== "string" || typeof x.nome !== "string") return null;
  if (typeof x.campanhaId !== "string" || typeof x.campanhaNome !== "string") return null;
  for (const k of ["gasto", "impressoes", "cliquesLink", "impressoesPrincipais", "cliquesPrincipais"] as const) if (!isNum(x[k])) return null;
  return {
    anuncioId: x.anuncioId,
    nome: x.nome,
    campanhaId: x.campanhaId,
    campanhaNome: x.campanhaNome,
    status: strOuNull(x.status),
    miniatura: typeof x.miniatura === "string" && x.miniatura.startsWith("https://") ? x.miniatura : null,
    gasto: x.gasto as number,
    impressoes: x.impressoes as number,
    cliquesLink: x.cliquesLink as number,
    frequencia: isNum(x.frequencia) ? x.frequencia : null,
    impressoesPrincipais: x.impressoesPrincipais as number,
    cliquesPrincipais: x.cliquesPrincipais as number,
    acoes: parseAcoes(x.acoes) ?? {},
  };
}

function parseHotmartLinha(x: unknown): HotmartLinha | null {
  if (!isObj(x) || !isDia(x.dia) || !isNum(x.vendas)) return null;
  const produtoId = isNum(x.produtoId) ? x.produtoId : null;
  return { produtoId, oferta: strOuNull(x.oferta), dia: x.dia, src: strOuNull(x.src), sck: strOuNull(x.sck), vendas: x.vendas };
}

function parseKitLinha(x: unknown): KitLinha | null {
  if (!isObj(x) || !isNum(x.formId) || !isDia(x.dia) || !isNum(x.inscricoes) || !isNum(x.organicas)) return null;
  const turma = typeof x.turma === "string" && x.turma !== "" ? { turma: x.turma } : {};
  return { formId: x.formId, ...turma, dia: x.dia, inscricoes: x.inscricoes, organicas: x.organicas };
}

function parseLinhas<L>(v: unknown, parse: (x: unknown) => L | null): L[] | null {
  if (!Array.isArray(v)) return null;
  const out: L[] = [];
  for (const x of v) {
    const l = parse(x);
    if (l) out.push(l);
  }
  return out;
}

function parseSecao<T>(v: unknown, parseDados: (d: Record<string, unknown>) => T | null): SecaoSnapshot<T> {
  if (!isObj(v)) return secaoVazia();
  const dados = isObj(v.dados) ? parseDados(v.dados) : null;
  return {
    dados,
    // Sem dados válidos, a hora da "coleta boa" não descreve nada.
    coletadoEm: dados ? isoOuNull(v.coletadoEm) : null,
    tentativaEm: isoOuNull(v.tentativaEm),
    erro: strOuNull(v.erro),
  };
}

/**
 * Lê o snapshot gravado. Linha malformada é descartada; seção malformada
 * vira seção vazia; versão desconhecida ou topo inválido devolvem `null`
 * (o painel mostra "sem dados"). @pure
 */
export function parseSnapshot(raw: unknown): AnunciosSnapshot | null {
  if (!isObj(raw) || raw.v !== ANUNCIOS_SNAPSHOT_VERSION) return null;
  return {
    v: ANUNCIOS_SNAPSHOT_VERSION,
    meta: parseSecao<MetaDados>(raw.meta, (d) => {
      const linhas = parseLinhas(d.linhas, parseMetaLinha);
      return linhas && isDia(d.de) && isDia(d.ate) ? { de: d.de, ate: d.ate, linhas } : null;
    }),
    hotmart: parseSecao<HotmartDados>(raw.hotmart, (d) => {
      const linhas = parseLinhas(d.linhas, parseHotmartLinha);
      return linhas && isDia(d.de) && isDia(d.ate) ? { de: d.de, ate: d.ate, linhas } : null;
    }),
    kit: parseSecao<KitDados>(raw.kit, (d) => {
      // Sem o critério do #15446, `inscricoes` é o form inteiro: não serve como resultado.
      if (d.criterio !== KIT_CRITERIO) return null;
      const linhas = parseLinhas(d.linhas, parseKitLinha);
      return linhas && isDia(d.de) && isDia(d.ate)
        ? { de: d.de, ate: d.ate, criterio: KIT_CRITERIO, linhas, equipeDescontada: isNum(d.equipeDescontada) ? d.equipeDescontada : 0 }
        : null;
    }),
    anuncios: parseSecao<AnunciosDados>(raw.anuncios, (d) => {
      const linhas = parseLinhas(d.linhas, parseAnuncioLinha);
      return linhas && isDia(d.de) && isDia(d.ate) ? { de: d.de, ate: d.ate, linhas } : null;
    }),
  };
}

// ── I/O ──────────────────────────────────────────────────────────────────

export function snapshotPath(rootDir: string): string {
  return resolve(rootDir, "data", ...ANUNCIOS_SNAPSHOT_REL_PATH.split("/"));
}

/** Lê o snapshot. Nunca lança: ausente ou ilegível vira `snapshot: null` com aviso. */
export function lerSnapshot(rootDir: string): { snapshot: AnunciosSnapshot | null; aviso: string | null } {
  const path = snapshotPath(rootDir);
  if (!existsSync(path)) return { snapshot: null, aviso: null };
  try {
    const snapshot = parseSnapshot(JSON.parse(readFileSync(path, "utf8")));
    return snapshot
      ? { snapshot, aviso: null }
      : { snapshot: null, aviso: `data/${ANUNCIOS_SNAPSHOT_REL_PATH} com formato desconhecido: ignorado até a próxima coleta` };
  } catch (e) {
    return { snapshot: null, aviso: `falha ao ler data/${ANUNCIOS_SNAPSHOT_REL_PATH}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Grava o snapshot de forma atômica (arquivo temporário + rename). */
export function gravarSnapshot(rootDir: string, snapshot: AnunciosSnapshot): void {
  const path = snapshotPath(rootDir);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}
