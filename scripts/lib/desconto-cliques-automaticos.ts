/**
 * desconto-cliques-automaticos.ts (#17332): tira os cliques de verificador
 * automático de e-mail das análises de clique POR LINK. `leitor-v1`, contagem
 * de leitores e CTR da base não passam por aqui (decisão do editor, 28/12).
 *
 * O artefato só tem contagens por edição e URL (nenhum assinante). Quem grava é
 * `scripts/medir-cliques-automaticos.ts --gravar-desconto`. Artefato ausente ou
 * edição fora dele NÃO é "zero descontado": o resumo diz que ficou sem desconto.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Papa from "papaparse";
import { baseUrl } from "./link-ctr-base-url.ts";

export const DEFAULT_DESCONTO_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
  "data/diaria-subscribers/desconto-cliques-automaticos.json",
);

/** Links distintos clicados para uma edição contar como diária (testes e avisos ficam fora). */
export const URLS_MIN_EDICAO = 10;

export const COMANDO_REGERAR =
  "npx tsx scripts/medir-cliques-automaticos.ts --fetch --timing-edicoes 100 --cache <arquivo em data/> --gravar-desconto";

export interface EdicaoDesconto {
  /** Data do envio (AAAA-MM-DD, UTC), a mesma coluna `date` do CSV. */
  data: string;
  /** URL clicada → quantos marcados clicaram nela. */
  urls: Record<string, number>;
}

export interface ArtefatoDesconto {
  versao: 1;
  gerado_em: string;
  nivel: string;
  assinantes_marcados: number;
  /** Id do broadcast do Kit → desconto. Edição coberta sem marcado: `urls: {}`. */
  edicoes: Record<string, EdicaoDesconto>;
  /** Broadcasts com clique abaixo de `URLS_MIN_EDICAO`: fora do critério, não são edição diária. */
  fora_do_criterio: string[];
}

export function montarDesconto(input: {
  geradoEm: string;
  nivel: string;
  marcados: ReadonlySet<string>;
  datas: ReadonlyMap<string, string>;
  /** Um registro por (edição, URL, assinante) distinto. */
  cliques: Iterable<{ edicao: string; url: string; key: string }>;
}): ArtefatoDesconto {
  const edicoes: Record<string, EdicaoDesconto> = {};
  for (const [id, data] of input.datas) edicoes[id] = { data, urls: {} };
  const fora = new Set<string>();
  for (const c of input.cliques) {
    if (!input.datas.has(c.edicao)) fora.add(c.edicao);
    const e = edicoes[c.edicao];
    if (e && input.marcados.has(c.key)) e.urls[c.url] = (e.urls[c.url] ?? 0) + 1;
  }
  return {
    versao: 1,
    gerado_em: input.geradoEm,
    nivel: input.nivel,
    assinantes_marcados: input.marcados.size,
    edicoes,
    fora_do_criterio: [...fora].sort(),
  };
}

export type CargaDesconto = { ok: true; artefato: ArtefatoDesconto } | { ok: false; motivo: string };

export const caminhoDoDesconto = (dataDir: string) => join(dataDir, "diaria-subscribers", "desconto-cliques-automaticos.json");

const contagem = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

export function carregarDesconto(path: string = DEFAULT_DESCONTO_PATH): CargaDesconto {
  if (!existsSync(path)) return { ok: false, motivo: "artefato ausente" };
  try {
    const a = JSON.parse(readFileSync(path, "utf8")) as ArtefatoDesconto;
    const fora = a?.fora_do_criterio ?? [];
    const valido =
      a?.versao === 1 &&
      typeof a.gerado_em === "string" &&
      !Number.isNaN(Date.parse(a.gerado_em)) &&
      contagem(a.assinantes_marcados) &&
      typeof a.edicoes === "object" &&
      a.edicoes !== null &&
      Object.values(a.edicoes).every(
        (e) => typeof e?.data === "string" && typeof e.urls === "object" && e.urls !== null && Object.values(e.urls).every(contagem),
      ) &&
      Array.isArray(fora) &&
      fora.every((id) => typeof id === "string");
    return valido
      ? { ok: true, artefato: { ...a, fora_do_criterio: fora } }
      : { ok: false, motivo: "artefato em formato desconhecido" };
  } catch (e) {
    return { ok: false, motivo: `artefato ilegível (${e instanceof Error ? e.name : "erro"})` };
  }
}

interface LinhaClique {
  url?: string;
  base_url?: string;
  unique_clicks?: number;
  email?: { unique_clicks?: number; unique_verified_clicks?: number; verified_clicks?: number };
}

interface PostComCliques {
  broadcast_id?: number;
  publish_date?: number | null;
  stats?: { clicks?: LinhaClique[] };
}

export interface EdicaoComparada {
  /** Id do broadcast do Kit; ausente na Beehiiv. */
  edicao?: string | number;
  data?: string;
  linhas: readonly LinhaClique[];
}

/** Edição diária: links distintos com clique no corte da medição (testes e avisos ficam abaixo). */
function ehDiaria(rows: readonly LinhaClique[]): boolean {
  const urls = new Set<string>();
  for (const r of rows) {
    const n = r.email?.unique_clicks ?? r.email?.unique_verified_clicks ?? r.unique_clicks ?? 0;
    const url = r.url ?? r.base_url;
    if (url && n > 0) urls.add(url);
  }
  return urls.size >= URLS_MIN_EDICAO;
}

const menos = (v: number | undefined, n: number) => (v === undefined ? undefined : Math.max(0, v - n));

export function criarDesconto(carga: CargaDesconto = carregarDesconto()) {
  const artefato = carga.ok ? carga.artefato : null;
  const descontados = new Map<string, number>();
  /** Edições diárias com clique, fora da medição, que deixaram a comparação crua. */
  const bloqueadas = new Set<string>();

  /** Linhas de clique de uma edição do Kit; devolve cópias, nunca muta. */
  function linhas<T extends LinhaClique>(edicao: string | number | undefined, rows: readonly T[]): T[] {
    const id = String(edicao);
    const dado = artefato?.edicoes[id];
    if (!dado || rows.length === 0) return [...rows];
    let total = 0;
    const out = rows.map((row) => {
      const n = row.url ? (dado.urls[row.url] ?? 0) : 0;
      if (n === 0) return row;
      total += Math.min(n, row.email?.unique_clicks ?? row.unique_clicks ?? 0);
      const novo: T = { ...row };
      if (row.unique_clicks !== undefined) novo.unique_clicks = menos(row.unique_clicks, n);
      if (row.email) {
        novo.email = {
          ...row.email,
          unique_clicks: menos(row.email.unique_clicks, n),
          unique_verified_clicks: menos(row.email.unique_verified_clicks, n),
          verified_clicks: menos(row.email.verified_clicks, n),
        };
      }
      return novo;
    });
    descontados.set(id, total);
    return out;
  }

  /** Comparação entre edições é tudo ou nada: `false` = usar os valores crus de todas. */
  function aceita(edicoes: readonly EdicaoComparada[]): boolean {
    if (!artefato) return true;
    let ok = true;
    for (const e of edicoes) {
      const id = e.edicao === undefined ? undefined : String(e.edicao);
      if (id !== undefined && (artefato.edicoes[id] || artefato.fora_do_criterio.includes(id))) continue;
      if (!ehDiaria(e.linhas)) continue;
      bloqueadas.add(e.data ?? id ?? "sem data");
      ok = false;
    }
    return ok;
  }

  /** `lista` = as edições que o consumidor compara entre si. */
  function posts<T extends PostComCliques>(lista: readonly T[]): T[] {
    const ok = aceita(
      lista.map((p) => ({
        edicao: p.broadcast_id,
        data: p.publish_date ? new Date(p.publish_date * 1000).toISOString().slice(0, 10) : undefined,
        linhas: p.stats?.clicks ?? [],
      })),
    );
    if (!ok) return [...lista];
    return lista.map((p) =>
      p.stats?.clicks?.length ? { ...p, stats: { ...p.stats, clicks: linhas(p.broadcast_id, p.stats.clicks) } } : p,
    );
  }

  /**
   * `data/link-ctr-table.csv`: desconta na LEITURA, o arquivo fica cru. Dois
   * envios no mesmo dia com o mesmo link (envio de teste): vale o de mais aberturas.
   * `janela` recorta as datas que o consumidor compara (default: todas).
   */
  function csv(raw: string, janela: { desde?: string; ultimas?: number } = {}): string {
    const parsed = Papa.parse<Record<string, string>>(raw, { header: true, skipEmptyLines: true });
    const fields = parsed.meta.fields;
    if (!artefato || !fields || parsed.data.length === 0) return raw;
    const todas = [...new Set(parsed.data.map((r) => r.date))].sort();
    const desde = janela.desde ?? (janela.ultimas ? todas.slice(-janela.ultimas)[0] : "");
    const cobertas = new Set(Object.values(artefato.edicoes).map((e) => e.data));
    const porChave = new Map<string, Record<string, string>[]>();
    const linksPorData = new Map<string, Set<string>>();
    for (const r of parsed.data) {
      const k = `${r.date}|${r.base_url}`;
      porChave.set(k, [...(porChave.get(k) ?? []), r]);
      if (r.date >= desde && Number(r.unique_verified_clicks) > 0) {
        linksPorData.set(r.date, (linksPorData.get(r.date) ?? new Set()).add(r.base_url));
      }
    }
    const fora = [...linksPorData].filter(([data, links]) => links.size >= URLS_MIN_EDICAO && !cobertas.has(data));
    for (const [data] of fora) bloqueadas.add(data);
    if (fora.length > 0) return raw;
    for (const [id, ed] of Object.entries(artefato.edicoes)) {
      const porBase = new Map<string, number>();
      for (const [url, n] of Object.entries(ed.urls)) {
        const b = baseUrl(url);
        porBase.set(b, (porBase.get(b) ?? 0) + n);
      }
      let total = 0;
      let achou = false;
      for (const [b, n] of porBase) {
        const rows = porChave.get(`${ed.data}|${b}`);
        if (!rows) continue;
        achou = true;
        const principal = rows.reduce((a, r) => (Number(r.unique_opens) > Number(a.unique_opens) ? r : a));
        total += Math.min(n, Number(principal.unique_verified_clicks) || 0);
        for (const r of rows.filter((x) => x.post_title === principal.post_title && x.unique_opens === principal.unique_opens)) {
          for (const col of ["verified_clicks", "unique_verified_clicks"]) {
            if (r[col]) r[col] = String(Math.max(0, Number(r[col]) - n));
          }
          const opens = Number(r.unique_opens);
          if (r.ctr_pct && opens > 0) r.ctr_pct = ((Number(r.unique_verified_clicks) / opens) * 100).toFixed(2);
        }
      }
      if (achou) descontados.set(id, total);
    }
    return Papa.unparse({ fields, data: parsed.data.map((r) => fields.map((f) => r[f] ?? "")) }, { newline: "\n" });
  }

  /** Uma linha para a saída de quem agregou. */
  function resumo(): string {
    const prefixo = "Cliques de verificador automático (#17332):";
    if (!artefato) {
      const motivo = carga.ok ? "" : carga.motivo;
      return `${prefixo} NÃO descontados (${motivo}). Os cliques por link abaixo incluem os verificadores. Gerar: ${COMANDO_REGERAR}`;
    }
    const medicao = artefato.gerado_em.slice(0, 10);
    if (bloqueadas.size > 0) {
      const fim = Object.values(artefato.edicoes).map((e) => e.data).sort().at(-1) ?? "";
      // No máximo 5 datas, as mais recentes primeiro.
      const datas = (l: string[]) => {
        const s = l.sort().reverse();
        return `${s.slice(0, 5).join(", ")}${s.length > 5 ? ` e mais ${s.length - 5}` : ""}`;
      };
      const depois = [...bloqueadas].filter((d) => d > fim);
      const outras = [...bloqueadas].filter((d) => d <= fim);
      const partes = [
        `${prefixo} NÃO descontados nesta comparação: ${bloqueadas.size} edição(ões) diária(s) com clique fora da medição ` +
          `de ${medicao}, então TODAS entram com os valores crus (descontar só parte favoreceria as outras)`,
      ];
      if (depois.length > 0) partes.push(`Posteriores à medição: ${datas(depois)}; atualizar: ${COMANDO_REGERAR}`);
      if (outras.length > 0) partes.push(`Sem medida (Beehiiv ou envio fora do artefato): ${datas(outras)}`);
      return `${partes.join(". ")}.`;
    }
    const cliques = [...descontados.values()].reduce((a, b) => a + b, 0);
    return (
      `${prefixo} ${artefato.assinantes_marcados} assinante(s) marcado(s), ${cliques} clique(s) por link descontado(s) em ` +
      `${descontados.size} edição(ões) (piso; medição de ${medicao}).`
    );
  }

  return { linhas, aceita, posts, csv, resumo };
}

export type Desconto = ReturnType<typeof criarDesconto>;

/** Desconta a janela de edições que o consumidor compara e avisa. */
export function descontarJanela<K, P extends PostComCliques>(
  janela: ReadonlyMap<K, P>,
  carga?: CargaDesconto,
  avisar: (linha: string) => void = (l) => console.error(l),
): Map<K, P> {
  const d = criarDesconto(carga);
  const out = d.posts([...janela.values()]);
  avisar(d.resumo());
  return new Map([...janela.keys()].map((k, i) => [k, out[i]]));
}

/** Atalho para quem lê o CSV: desconta e avisa. `dataDir` = onde o artefato mora. */
export function descontarCsv(
  raw: string,
  opts: { dataDir?: string; desde?: string; ultimas?: number; avisar?: (linha: string) => void } = {},
): string {
  const d = criarDesconto(carregarDesconto(opts.dataDir ? caminhoDoDesconto(opts.dataDir) : undefined));
  const out = d.csv(raw, opts);
  (opts.avisar ?? ((l: string) => console.error(l)))(d.resumo());
  return out;
}
