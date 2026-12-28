/**
 * aula-delegue.ts (#15346)
 *
 * Lógica pura dos scripts que atualizam os dois artefatos da aula de 17/12
 * ("Delegue ao Claude"): a página de inscritos e o ranking de anúncios.
 * Os CLIs vivem em `scripts/aula-delegue/`; o passo a passo está em
 * `docs/aula-delegue.md`.
 *
 * Nada aqui toca rede nem disco: config, argumentos, ranking (Poisson 85% no
 * custo por inscrição, Wilson 85% no CTR, cortes de R$ 5/10/25, as regras de
 * `fluxo-criativo/scripts/email-anuncios-ativos.mts`), o mapa do grupo do
 * WhatsApp e o HTML que os artefatos recebem. A estatística e o código `ADnn`
 * vêm de `anuncios-ranking.ts` (#15427) e os posicionamentos principais de
 * `meta-posicionamentos.ts` (#15508), os mesmos do painel de anúncios.
 */

import {
  CONFIANCA_RANKING,
  CTR_LIMITE,
  CUSTO_INSCRICAO_LIMITE_PADRAO,
  GASTO_MIN_ARQUIVAR,
  codigoAnuncio,
  poissonFaixa,
  wilson,
} from "./anuncios-ranking.ts";
import { findUnknownFlags } from "./cli-args.ts";
import { ehTurmaValida } from "./kit-cursos-utm.ts";
import { resolverContaMeta } from "./anuncios-credenciais.ts";
import type { InscritosPayload } from "./kit-cursos-inscritos.ts";

// ---------------------------------------------------------------------------
// Config (`platform.config.json` → `aula_delegue`)
// ---------------------------------------------------------------------------

export interface AulaDelegueConfig {
  /** Campanhas Meta cujos anúncios entram no ranking, por turma (#16346): uma aula por vez. */
  campanhas: Record<string, string[]>;
  /** `action_type` da conversão personalizada da inscrição no Meta. */
  conversaoMeta: string;
  /** Anúncios que entram no ranking mas ficam fora do total "principal". */
  foraDoPrincipal: string[];
}

const ID_RE = /^\d+$/;

/** @pure */
export function parseAulaDelegueConfig(raw: unknown): AulaDelegueConfig {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("platform.config.json → aula_delegue ausente ou não é objeto");
  }
  const o = raw as Record<string, unknown>;
  const ids = (campo: string, vazioOk: boolean): string[] => {
    const v = o[campo];
    if (!Array.isArray(v) || (!vazioOk && v.length === 0) || !v.every((x) => typeof x === "string" && ID_RE.test(x))) {
      throw new Error(
        `platform.config.json → aula_delegue.${campo} deve ser lista${vazioOk ? "" : " não vazia"} de ids numéricos em texto`,
      );
    }
    return v as string[];
  };
  const conversao = o.conversao_meta;
  if (typeof conversao !== "string" || conversao.trim() === "") {
    throw new Error("platform.config.json → aula_delegue.conversao_meta deve ser o action_type da conversão");
  }
  const porTurma = o.campanhas;
  const listaOk = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && ID_RE.test(x));
  if (
    porTurma == null ||
    typeof porTurma !== "object" ||
    Array.isArray(porTurma) ||
    Object.keys(porTurma).length === 0 ||
    !Object.entries(porTurma).every(([turma, v]) => ehTurmaValida(turma) && listaOk(v))
  ) {
    throw new Error(
      'platform.config.json → aula_delegue.campanhas deve ser { "<turma: sem-campo ou AAAA-MM-DD>": ["<id numérico em texto>"] }',
    );
  }
  return { campanhas: porTurma as Record<string, string[]>, conversaoMeta: conversao, foraDoPrincipal: ids("fora_do_principal", true) };
}

/**
 * Conta de anúncios da Meta que o `ads-coleta` lê, no formato `act_{id}`
 * (#15427). Delegada a `resolverContaMeta` (`anuncios-credenciais.ts`), a
 * MESMA função que o painel `/painel/anuncios` usa (#15588; o #15535 alinhou
 * só pela metade): `conta_meta` de `data/anuncios/produtos.json`
 * (`contaConfig`) e, sem ela, a constante `META_ADS_AD_ACCOUNT_ID` de
 * `meta-ads-ingest.ts`. `META_ADS_AD_ACCOUNT_ID`/`FB_AD_ACCOUNT_ID` no
 * ambiente não decidem mais a conta (antes a aula as lia e o painel não, e os
 * dois liam contas diferentes); presentes com outro valor, saem em `avisos`.
 *
 * @pure
 */
export function contaMetaDaAula(
  env: Record<string, string | undefined>,
  contaConfig?: string | null,
): { conta: string; origem: string; avisos: string[] } {
  const r = resolverContaMeta(contaConfig, env);
  return { conta: `act_${r.id}`, origem: r.origem, avisos: r.avisos };
}

// ---------------------------------------------------------------------------
// Argumentos
// ---------------------------------------------------------------------------

/** Valor de `--flag v` ou `--flag=v`; `undefined` se ausente. @pure */
export function flagValue(argv: readonly string[], flag: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  if (eq !== undefined) return eq.slice(flag.length + 1);
  const i = argv.indexOf(flag);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${flag} exige um valor`);
  return v;
}

/**
 * Recusa flag desconhecida e argumento solto (os scripts antigos eram
 * posicionais; um `node x.mjs 123` esquecido não pode virar default calado).
 */
function checkFlags(argv: readonly string[], values: readonly string[], booleans: readonly string[]): void {
  const unknown = findUnknownFlags([...argv], [...values, ...booleans]);
  if (unknown.length > 0) throw new Error(`flag desconhecida: ${unknown.join(", ")}`);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      if (!a.includes("=") && values.includes(a.slice(2))) i++;
      continue;
    }
    throw new Error(`argumento posicional não aceito: ${a} (use as flags)`);
  }
}

function idList(raw: string | undefined, flag: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0 || !ids.every((x) => ID_RE.test(x))) {
    throw new Error(`${flag} deve ser lista de ids numéricos separados por vírgula (recebido: ${raw})`);
  }
  return ids;
}

function oneId(raw: string | undefined, flag: string): string | undefined {
  if (raw === undefined) return undefined;
  if (!ID_RE.test(raw)) throw new Error(`${flag} deve ser um id numérico (recebido: ${raw})`);
  return raw;
}

export const DEFAULTS = {
  grupo: "data/aula-delegue/grupo-whatsapp.json",
  template: "scripts/aula-delegue/template.html",
  inscritosHtml: "data/aula-delegue/inscritos.html",
  adsJson: "data/aula-delegue/ads.json",
  rotulos: "data/aula-delegue/rotulos-anuncios.json",
  rankingTxt: "data/aula-delegue/ranking.txt",
  /** Relativo à pasta que contém o diaria-studio (o clone irmão do fluxo-criativo). */
  equipe: "fluxo-criativo/scripts/delegue-ao-claude/relatorio_quiz.py",
} as const;

export interface InscritosArgs {
  formId?: number;
  grupo?: string;
  semGrupo: boolean;
  template?: string;
  out?: string;
  deJson?: string;
  /** Aula (`AAAA-MM-DD` ou `sem-campo`); ausente = a atual. */
  turma?: string;
  /** Rodada da task agendada (#15447): só até a data de fim da aula. */
  agendado: boolean;
  help: boolean;
}

/** `--turma` validado; ausente não cria a chave. @pure */
function turmaArg(argv: readonly string[]): { turma?: string } {
  const turma = flagValue(argv, "--turma");
  if (turma === undefined) return {};
  if (!ehTurmaValida(turma)) throw new Error(`--turma deve ser AAAA-MM-DD ou sem-campo (recebido: ${turma})`);
  return { turma };
}

/** @pure */
export function parseInscritosArgs(argv: readonly string[]): InscritosArgs {
  checkFlags(argv, ["form", "grupo", "template", "out", "de-json", "turma"], ["sem-grupo", "agendado", "help"]);
  const formRaw = flagValue(argv, "--form");
  if (formRaw !== undefined && !/^[1-9]\d*$/.test(formRaw)) {
    throw new Error(`--form deve ser o id numérico do form (recebido: ${formRaw})`);
  }
  const grupo = flagValue(argv, "--grupo");
  const semGrupo = argv.includes("--sem-grupo");
  if (grupo !== undefined && semGrupo) throw new Error("--grupo e --sem-grupo são excludentes");
  return {
    formId: formRaw === undefined ? undefined : Number(formRaw),
    grupo,
    semGrupo,
    template: flagValue(argv, "--template"),
    out: flagValue(argv, "--out"),
    deJson: flagValue(argv, "--de-json"),
    ...turmaArg(argv),
    agendado: argv.includes("--agendado"),
    help: argv.includes("--help"),
  };
}

export interface AdsColetaArgs {
  turma?: string;
  campanhas?: string[];
  conversao?: string;
  equipe?: string;
  semEquipe: boolean;
  out?: string;
  help: boolean;
}

/** @pure */
export function parseAdsColetaArgs(argv: readonly string[]): AdsColetaArgs {
  checkFlags(argv, ["campanhas", "conversao", "equipe", "out", "turma"], ["sem-equipe", "help"]);
  const equipe = flagValue(argv, "--equipe");
  const semEquipe = argv.includes("--sem-equipe");
  if (equipe !== undefined && semEquipe) throw new Error("--equipe e --sem-equipe são excludentes");
  return {
    ...turmaArg(argv),
    campanhas: idList(flagValue(argv, "--campanhas"), "--campanhas"),
    conversao: flagValue(argv, "--conversao"),
    equipe,
    semEquipe,
    out: flagValue(argv, "--out"),
    help: argv.includes("--help"),
  };
}

export interface AdsCalcArgs {
  turma?: string;
  entrada?: string;
  rotulos?: string;
  foraDoPrincipal?: string[];
  out?: string;
  help: boolean;
}

/** @pure */
export function parseAdsCalcArgs(argv: readonly string[]): AdsCalcArgs {
  checkFlags(argv, ["in", "rotulos", "fora-do-principal", "out", "turma"], ["help"]);
  return {
    ...turmaArg(argv),
    entrada: flagValue(argv, "--in"),
    rotulos: flagValue(argv, "--rotulos"),
    foraDoPrincipal: idList(flagValue(argv, "--fora-do-principal"), "--fora-do-principal"),
    out: flagValue(argv, "--out"),
    help: argv.includes("--help"),
  };
}

export interface OrcamentoArgs {
  adset: string;
  centavos?: number;
  aplicar: boolean;
}

/** Sem `--aplicar` é só leitura (dry-run). @pure */
export function parseOrcamentoArgs(argv: readonly string[]): OrcamentoArgs {
  checkFlags(argv, ["adset", "centavos"], ["aplicar"]);
  const adset = oneId(flagValue(argv, "--adset"), "--adset");
  if (adset === undefined) throw new Error("--adset ID é obrigatório");
  const raw = flagValue(argv, "--centavos");
  if (raw !== undefined && !/^[1-9]\d*$/.test(raw)) {
    throw new Error(`--centavos deve ser inteiro positivo, em centavos (recebido: ${raw})`);
  }
  const aplicar = argv.includes("--aplicar");
  if (aplicar && raw === undefined) throw new Error("--aplicar sem --centavos não tem o que gravar");
  return { adset, centavos: raw === undefined ? undefined : Number(raw), aplicar };
}

export interface PausarArgs {
  ad: string;
  aplicar: boolean;
}

/** Sem `--aplicar` é só leitura (dry-run). @pure */
export function parsePausarArgs(argv: readonly string[]): PausarArgs {
  checkFlags(argv, ["ad"], ["aplicar"]);
  const ad = oneId(flagValue(argv, "--ad"), "--ad");
  if (ad === undefined) throw new Error("--ad ID é obrigatório");
  return { ad, aplicar: argv.includes("--aplicar") };
}

// ---------------------------------------------------------------------------
// Grupo do WhatsApp e equipe
// ---------------------------------------------------------------------------

/**
 * Valida o mapa de quem está no grupo do WhatsApp: objeto `{ "<id do
 * inscrito no Kit>": true }`. Valor falso conta como "fora do grupo".
 *
 * @pure
 */
export function parseGrupoWhatsapp(raw: unknown): Record<string, boolean> {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('mapa do grupo deve ser um objeto { "<id do inscrito no Kit>": true }');
  }
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ID_RE.test(k)) throw new Error(`mapa do grupo: chave "${k}" não é id numérico do Kit`);
    if (typeof v !== "boolean") throw new Error(`mapa do grupo: valor de "${k}" deve ser true ou false`);
    if (v) out[k] = true;
  }
  return out;
}

/**
 * Ids do Kit da equipe (fora da contagem de inscrição paga), lidos da linha
 * `EQUIPE = {1, 2, 3}` do `relatorio_quiz.py` do fluxo-criativo.
 *
 * @pure
 */
export function parseEquipeIds(pySource: string): Set<number> {
  const m = pySource.match(/^EQUIPE = \{([\d, ]*)\}/m);
  if (!m) throw new Error("linha `EQUIPE = {...}` não encontrada no arquivo da equipe");
  return new Set(m[1].split(",").map((x) => x.trim()).filter(Boolean).map(Number));
}

// ---------------------------------------------------------------------------
// Página de inscritos
// ---------------------------------------------------------------------------

export interface Contato {
  id: string;
  nome: string;
  email: string;
  whats: string;
  data: string;
  ts: string;
  origem: string;
  conf: "sim" | "nao" | "invalido" | "cancelado";
}

const p2 = (n: number): string => String(n).padStart(2, "0");

/** `dd/mm HH:MM` no horário de Brasília (UTC−3, sem horário de verão). @pure */
export function fmtBrt(iso: string): string {
  const d = new Date(Date.parse(iso) - 3 * 3600 * 1000);
  return `${p2(d.getUTCDate())}/${p2(d.getUTCMonth() + 1)} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}

/** Situação no Kit para a página: cancelou/reclamou não é "não confirmado". @pure */
export function confDoEstado(estado: string): Contato["conf"] {
  if (estado === "active") return "sim";
  if (estado === "bounced") return "invalido";
  if (estado === "cancelled" || estado === "complained") return "cancelado";
  return "nao";
}

/** Chaves do mapa do grupo que não casam com nenhum inscrito (erro de digitação ou gente fora do form). @pure */
export function chavesOrfasDoGrupo(grupo: Record<string, boolean>, contatos: Pick<Contato, "id">[]): string[] {
  const ids = new Set(contatos.map((c) => c.id));
  return Object.keys(grupo).filter((k) => !ids.has(k));
}

/** Inscritos do payload de `list-kit-cursos-inscritos` no formato da página, mais recente primeiro. @pure */
export function toContatos(payload: InscritosPayload): Contato[] {
  return payload.inscritos
    .map((i): Contato => ({
      id: i.kit_id == null ? "" : String(i.kit_id),
      nome: i.nome ?? "",
      email: i.email,
      whats: i.whatsapp ?? "",
      data: i.inscrito_em ? fmtBrt(i.inscrito_em) : "",
      ts: i.inscrito_em ?? "",
      origem: i.origem.utm_source ?? "direto",
      conf: confDoEstado(i.estado),
    }))
    .sort((a, b) => b.ts.localeCompare(a.ts));
}

const safeJson = (o: unknown): string => JSON.stringify(o).replace(/</g, "\\u003c");

/** Preenche `__DADOS__`, `__GRUPO__` e `__AULA__` (dd/mm) do template. @pure dado `agora` */
export function renderInscritosHtml(
  template: string,
  contatos: Contato[],
  grupo: Record<string, boolean>,
  agora: Date,
  aula = "17/12",
): string {
  for (const marca of ["__DADOS__", "__GRUPO__"]) {
    if (!template.includes(marca)) throw new Error(`template sem o marcador ${marca}`);
  }
  const b = new Date(agora.getTime() - 3 * 3600 * 1000);
  const atualizado = `${p2(b.getUTCDate())}/${p2(b.getUTCMonth() + 1)}/${b.getUTCFullYear()}, ${p2(b.getUTCHours())}h${p2(b.getUTCMinutes())}`;
  return template
    .replaceAll("__AULA__", () => aula)
    .replace("__DADOS__", () => safeJson({ atualizado, contatos }))
    .replace("__GRUPO__", () => safeJson(grupo));
}

// ---------------------------------------------------------------------------
// Ranking de anúncios
// ---------------------------------------------------------------------------

// A estatística (Wilson e Poisson a 85%, z, limites de R$ 5 e R$ 25, CTR de
// 1,5%) mora em `anuncios-ranking.ts`, a mesma do ranking do painel
// `/painel/anuncios` (#15427): duas cópias já deixaram entrar uma ordenação
// divergente (#15346). Aqui ficam só os adaptadores para o formato de tupla
// que o ranking da aula usa.

/** Cortes do custo por inscrição, em reais. */
export const CORTES = {
  /** Abaixo disso o custo é verde; teto abaixo disso = "Excelente". */
  bom: CUSTO_INSCRICAO_LIMITE_PADRAO,
  /** Até aqui o custo é amarelo. */
  limite: 10,
  /** Gasto mínimo para arquivar um anúncio com piso acima de `bom`. */
  gastoParaArquivar: GASTO_MIN_ARQUIVAR,
} as const;

/** Intervalo de Wilson (85%) para `c` sucessos em `n`. `[0, 1]` sem amostra. @pure */
export function wilson85(c: number, n: number): [number, number] {
  const f = wilson(c, n);
  return f ? [f.piso, f.teto] : [0, 1];
}

/**
 * Intervalo exato (85%, 7,5% em cada cauda) da taxa de Poisson dado `k`
 * eventos observados (Garwood, `poissonFaixa`). `k = 0` tem limite inferior 0.
 *
 * @pure
 */
export function poissonInterval85(k: number): [number, number] {
  const f = poissonFaixa(k, CONFIANCA_RANKING);
  return [f.piso, f.teto];
}

export type Cor = "good" | "mid" | "bad";

/** @pure */
export function corCtr(x: number): Cor {
  return x > CTR_LIMITE ? "good" : x >= 0.01 ? "mid" : "bad";
}

/** @pure */
export function corCusto(x: number): Cor {
  return !Number.isFinite(x) ? "bad" : x < CORTES.bom ? "good" : x <= CORTES.limite ? "mid" : "bad";
}

export type Grupo = "Excelente" | "Em teste" | "Arquivado";

/** @pure */
export function grupoDoAnuncio(a: { piso: number; teto: number; gasto: number }): Grupo {
  if (a.teto < CORTES.bom) return "Excelente";
  if (a.piso > CORTES.bom && a.gasto >= CORTES.gastoParaArquivar) return "Arquivado";
  return "Em teste";
}

/** Linha de anúncio que o `ads-coleta` grava. */
export interface AdLido {
  id: string;
  nome: string;
  status?: string;
  conjunto?: string;
  gasto: number;
  imp: number;
  alc: number;
  freq: number;
  cli: number;
  cpm: number;
  lpv: number;
  meta: number;
  /** Impressões e cliques nos posicionamentos principais (feed, stories, reels). */
  nP: number;
  cP: number;
  /** Inscrições pagas atribuídas no Kit. */
  kit: number;
}

export interface AdRanqueado extends AdLido {
  rot: string;
  custo: number;
  piso: number;
  teto: number;
  grupo: Grupo;
  ctr: number;
  lo: number;
  hi: number;
}

/** @pure */
export function ranquearAnuncio(a: AdLido, rotulos: Record<string, string> = {}): AdRanqueado {
  const [lmin, lmax] = poissonInterval85(a.kit);
  const custo = a.kit ? a.gasto / a.kit : Infinity;
  const piso = a.gasto / lmax;
  const teto = lmin ? a.gasto / lmin : Infinity;
  const ctr = a.nP ? a.cP / a.nP : 0;
  const [lo, hi] = wilson85(a.cP, a.nP);
  return { ...a, rot: rotulos[a.id] ?? a.nome, custo, piso, teto, grupo: grupoDoAnuncio({ piso, teto, gasto: a.gasto }), ctr, lo, hi };
}

/** Custo por inscrição: menor teto primeiro, sem teto (Infinity) por último, piso desempata (#15349). @pure */
export function porTeto(x: { piso: number; teto: number }, y: { piso: number; teto: number }): number {
  if (x.teto !== y.teto) return x.teto === Infinity ? 1 : y.teto === Infinity ? -1 : x.teto - y.teto;
  return x.piso - y.piso;
}

/** @pure */
export function brl(x: number): string {
  return `R$ ${x.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

/** @pure */
export function pct(x: number): string {
  return `${(x * 100).toFixed(2).replace(".", ",")}%`;
}

const mil = (x: number): string => x.toLocaleString("pt-BR");
const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const sp = (c: Cor, t: string): string => `<span class="${c}">${t}</span>`;
const vf = (x: number): string => sp(corCusto(x), Number.isFinite(x) ? brl(x) : "sem teto");
const inscricoes = (k: number): string => `inscriç${k === 1 ? "ão" : "ões"}`;

/**
 * Texto que vai para o artefato do ranking: as linhas `<tr>` de cada grupo,
 * o `<dl>` de cada anúncio e a linha de totais.
 *
 * @pure
 */
export function renderRanking(ads: AdLido[], opts: { rotulos?: Record<string, string>; foraDoPrincipal?: string[]; totalPagos?: number; semDono?: number } = {}): string {
  const L = ads.map((a) => ranquearAnuncio(a, opts.rotulos));
  const linhas: string[] = [];
  for (const g of ["Excelente", "Em teste", "Arquivado"] as const) {
    const rows = L.filter((x) => x.grupo === g).sort(porTeto);
    linhas.push(`\n=== ${g} (${rows.length})`);
    linhas.push(
      rows
        .map(
          (t, i) =>
            `<tr><td>${i + 1}</td><td>${esc(t.rot)}</td><td class="n">${brl(t.gasto)}</td><td class="n">${t.kit}</td>` +
            `<td class="n">${t.kit ? sp(corCusto(t.custo), brl(t.custo)) : sp("bad", "sem inscrição")}</td>` +
            `<td class="n" title="${t.kit} ${inscricoes(t.kit)} com ${brl(t.gasto)}; faixa com 85% de confiança">${vf(t.piso)} a ${vf(t.teto)}</td>` +
            `<td class="n">${t.nP}</td><td class="n">${sp(corCtr(t.ctr), pct(t.ctr))}</td>` +
            `<td class="n">${sp(corCtr(t.lo), pct(t.lo))} a ${sp(corCtr(t.hi), pct(t.hi))}</td></tr>`,
        )
        .join(""),
    );
  }
  linhas.push("\n=== DL");
  for (const a of L) {
    const ctrLink = a.imp ? a.cli / a.imp : 0;
    const lpvC = a.cli >= 5 ? (a.lpv / a.cli >= 0.6 ? ' class="good"' : ' class="bad"') : "";
    const pctDe = (x: number, de: number): string => (de ? `${Math.round((x / de) * 100)}%` : "–");
    linhas.push(`\n# ${esc(a.rot)}`);
    linhas.push(
      `<dl><div><dt>Gasto</dt><dd>${brl(a.gasto)}</dd></div><div><dt>Impressões</dt><dd>${mil(a.imp)}</dd></div>` +
        `<div><dt>Alcance</dt><dd>${mil(a.alc)}</dd></div><div><dt>Frequência</dt><dd>${a.freq.toFixed(2).replace(".", ",")}</dd></div>` +
        `<div><dt>Cliques no link</dt><dd>${a.cli}</dd></div>` +
        `<div><dt>CTR do link</dt><dd class="${corCtr(ctrLink)}" title="${a.cli} cliques em ${a.imp} impressões; Régua Fluxo">${pct(ctrLink)}</dd></div>` +
        `<div><dt>Custo por clique</dt><dd>${a.cli ? brl(a.gasto / a.cli) : "–"}</dd></div><div><dt>CPM</dt><dd>${brl(a.cpm)}</dd></div>` +
        `<div><dt>Página carregada</dt><dd${lpvC} title="${a.lpv} de ${a.cli} cliques (${pctDe(a.lpv, a.cli)}); regra do VTSD: pelo menos 60%; cor a partir de 5 cliques">${a.lpv}</dd></div>` +
        `<div><dt>Inscrições</dt><dd title="${a.kit} de ${a.lpv} páginas carregadas (${pctDe(a.kit, a.lpv)})">${a.kit}</dd></div>` +
        `<div><dt>Custo por inscrição</dt><dd class="${corCusto(a.custo)}" title="Régua do ranking: abaixo de ${brl(CORTES.bom)} verde, até ${brl(CORTES.limite)} amarelo, acima vermelho (${a.kit} ${inscricoes(a.kit)} com ${brl(a.gasto)})">${a.kit ? brl(a.custo) : "sem inscrição"}</dd></div></dl>`,
    );
  }
  const fora = new Set(opts.foraDoPrincipal ?? []);
  const sum = (f: (x: AdRanqueado) => number, xs: AdRanqueado[] = L): number => xs.reduce((s, x) => s + f(x), 0);
  const princ = L.filter((x) => !fora.has(x.id));
  const tot = { gasto: sum((x) => x.gasto), imp: sum((x) => x.imp), cli: sum((x) => x.cli), lpv: sum((x) => x.lpv), kit: sum((x) => x.kit), meta: sum((x) => x.meta) };
  const pg = sum((x) => x.gasto, princ);
  const pk = sum((x) => x.kit, princ);
  const [a, b] = poissonInterval85(pk);
  const div = (x: number, y: number): string => (y ? brl(x / y) : "sem inscrição");
  linhas.push(
    `\n=== TOTAIS ${JSON.stringify(tot)} cpi ${div(tot.gasto, tot.kit)} | principal ${brl(pg)} ${pk} ${div(pg, pk)} faixa ${div(pg, b)} ${a ? brl(pg / a) : "sem teto"}`,
  );
  if (opts.semDono !== undefined) {
    linhas.push(`=== SEM ANÚNCIO ${opts.semDono} ${inscricoes(opts.semDono)} pagas sem anúncio${opts.totalPagos !== undefined ? ` (de ${opts.totalPagos} pagas no Kit)` : ""}`);
  }
  return linhas.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Atribuição das inscrições pagas aos anúncios (ads-coleta)
// ---------------------------------------------------------------------------

export interface InscricaoPaga {
  /** `utm_term` = id do ad set. */
  conjunto: string;
  /** `utm_content` = nome do anúncio (`AD41`, `ad-41`...). */
  anuncio: string;
  medium: string;
}

/** Código `ADnn` do anúncio, o mesmo parser do ranking do painel (#15427). */
const codigoAd = (s: string): number | null => codigoAnuncio(s);

/** `utm_medium` de tráfego pago, sem diferenciar caixa. @pure */
export const ehMediumPago = (m: string | null | undefined): boolean => ["paid", "nextags"].includes((m ?? "").trim().toLowerCase());

/**
 * Soma cada inscrição paga ao anúncio do mesmo ad set (`utm_term`). Com
 * `utm_term` que não casa com nenhum ad set desta aula, NÃO cai no código
 * `ADnn` (poderia creditar inscrição de outra campanha): fica sem dono. Só
 * sem `utm_term` o código `ADnn` do `utm_content` decide. Ad set com mais de
 * um anúncio resolve pelo código `ADnn`; sem código que case, fica sem dono
 * e entra em `ambiguas`. Devolve as sem dono. Muta `ads[i].kit`.
 */
export function atribuirPagos(ads: AdLido[], pagos: InscricaoPaga[], ambiguas: InscricaoPaga[] = []): InscricaoPaga[] {
  const semDono: InscricaoPaga[] = [];
  for (const p of pagos) {
    const cod = codigoAd(p.anuncio);
    let dono: AdLido | undefined;
    if (p.conjunto) {
      const doConjunto = ads.filter((x) => x.conjunto === p.conjunto);
      if (doConjunto.length === 1) dono = doConjunto[0];
      else if (doConjunto.length > 1) {
        dono = cod !== null ? doConjunto.find((x) => codigoAd(x.nome) === cod) : undefined;
        if (!dono) ambiguas.push(p);
      }
    } else if (cod !== null) {
      dono = ads.find((x) => codigoAd(x.nome) === cod);
    }
    if (dono) dono.kit += 1;
    else semDono.push(p);
  }
  return semDono;
}

/**
 * Falha alto quando a coleta do Kit não serve: nenhum inscrito com atribuição
 * (a API não devolveu `attribution`) ou gasto sem nenhuma inscrição paga.
 * @pure
 */
export function verificarColetaKit(o: { comAtribuicao: number; pagos: number; gasto: number }): void {
  if (o.comAtribuicao === 0) {
    throw new Error("nenhum inscrito do Kit veio com `attribution`: a coleta não serve para ranquear (key/conta errada ou API sem o bloco)");
  }
  if (o.pagos === 0 && o.gasto > 0) {
    throw new Error(`gasto de R$ ${o.gasto.toFixed(2)} no Meta e zero inscrições pagas no Kit: utm_medium diferente de paid/nextags? Confira antes de ranquear`);
  }
}
