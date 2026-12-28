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
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Papa from "papaparse";
import { baseUrl } from "./link-ctr-base-url.ts";

export const DEFAULT_DESCONTO_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
  "data/diaria-subscribers/desconto-cliques-automaticos.json",
);

export const COMANDO_REGERAR =
  "npx tsx scripts/medir-cliques-automaticos.ts --fetch --cache <arquivo em data/> --gravar-desconto";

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
  for (const c of input.cliques) {
    const e = edicoes[c.edicao];
    if (e && input.marcados.has(c.key)) e.urls[c.url] = (e.urls[c.url] ?? 0) + 1;
  }
  return {
    versao: 1,
    gerado_em: input.geradoEm,
    nivel: input.nivel,
    assinantes_marcados: input.marcados.size,
    edicoes,
  };
}

export type CargaDesconto = { ok: true; artefato: ArtefatoDesconto } | { ok: false; motivo: string };

export function carregarDesconto(path: string = DEFAULT_DESCONTO_PATH): CargaDesconto {
  if (!existsSync(path)) return { ok: false, motivo: "artefato ausente" };
  try {
    const a = JSON.parse(readFileSync(path, "utf8")) as ArtefatoDesconto;
    const valido =
      a?.versao === 1 &&
      typeof a.assinantes_marcados === "number" &&
      typeof a.edicoes === "object" &&
      a.edicoes !== null &&
      Object.values(a.edicoes).every((e) => typeof e?.data === "string" && typeof e.urls === "object" && e.urls !== null);
    return valido ? { ok: true, artefato: a } : { ok: false, motivo: "artefato em formato desconhecido" };
  } catch (e) {
    return { ok: false, motivo: `artefato ilegível (${e instanceof Error ? e.name : "erro"})` };
  }
}

interface LinhaClique {
  url?: string;
  unique_clicks?: number;
  email?: { unique_clicks?: number; unique_verified_clicks?: number; verified_clicks?: number };
}

interface PostComCliques {
  broadcast_id?: number;
  stats?: { clicks?: LinhaClique[] };
}

const menos = (v: number | undefined, n: number) => (v === undefined ? undefined : Math.max(0, v - n));

export function criarDesconto(carga: CargaDesconto = carregarDesconto()) {
  const artefato = carga.ok ? carga.artefato : null;
  const descontados = new Map<string, number>();
  const semDado = new Set<string>();
  let semMedicao = 0;
  // Datas do CSV com clique e sem edição no artefato (o CSV não diz o ESP).
  const csvAntes = new Set<string>();
  const csvDentro = new Set<string>();
  const csvDepois = new Set<string>();

  /** Linhas de clique de uma edição do Kit; devolve cópias, nunca muta. */
  function linhas<T extends LinhaClique>(edicao: string | number | undefined, rows: readonly T[]): T[] {
    if (rows.length === 0) return [...rows];
    if (edicao === undefined) {
      semMedicao++;
      return [...rows];
    }
    const id = String(edicao);
    const dado = artefato?.edicoes[id];
    if (!dado) {
      semDado.add(id);
      return [...rows];
    }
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

  function posts<T extends PostComCliques>(lista: readonly T[]): T[] {
    return lista.map((p) =>
      p.stats?.clicks?.length ? { ...p, stats: { ...p.stats, clicks: linhas(p.broadcast_id, p.stats.clicks) } } : p,
    );
  }

  /**
   * `data/link-ctr-table.csv`: desconta na LEITURA, o arquivo fica cru. Dois
   * envios no mesmo dia com o mesmo link (envio de teste): vale o de mais aberturas.
   */
  function csv(raw: string): string {
    const parsed = Papa.parse<Record<string, string>>(raw, { header: true, skipEmptyLines: true });
    const fields = parsed.meta.fields;
    if (!artefato || !fields || parsed.data.length === 0) {
      if (parsed.data.length > 0) semMedicao++;
      return raw;
    }
    const porChave = new Map<string, Record<string, string>[]>();
    for (const r of parsed.data) {
      const k = `${r.date}|${r.base_url}`;
      porChave.set(k, [...(porChave.get(k) ?? []), r]);
    }
    const cobertas = new Set(Object.values(artefato.edicoes).map((e) => e.data));
    const ordenadas = [...cobertas].sort();
    for (const r of parsed.data) {
      if (cobertas.has(r.date) || !(Number(r.unique_verified_clicks) > 0)) continue;
      if (ordenadas.length === 0 || r.date > ordenadas[ordenadas.length - 1]) csvDepois.add(r.date);
      else if (r.date < ordenadas[0]) csvAntes.add(r.date);
      else csvDentro.add(r.date);
    }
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
        for (const r of rows.filter((x) => x.post_title === principal.post_title)) {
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
    const cliques = [...descontados.values()].reduce((a, b) => a + b, 0);
    const parcial = semDado.size + csvDentro.size + csvDepois.size > 0 ? "PARCIAL. " : "";
    // No máximo 5 datas, as mais recentes primeiro.
    const datas = (s: ReadonlySet<string>) => {
      const l = [...s].sort().reverse();
      return `${l.slice(0, 5).join(", ")}${l.length > 5 ? ` e mais ${l.length - 5}` : ""}`;
    };
    const partes = [
      `${prefixo} ${parcial}${artefato.assinantes_marcados} assinante(s) marcado(s), ${cliques} clique(s) por link descontado(s) em ` +
        `${descontados.size} edição(ões) do que foi lido (piso; medição de ${artefato.gerado_em.slice(0, 10)})`,
    ];
    if (semDado.size > 0) {
      partes.push(
        `${semDado.size} edição(ões) do Kit SEM dado por assinante, não descontadas (ex.: ${[...semDado].slice(0, 5).join(", ")}); ` +
          `atualizar: ${COMANDO_REGERAR}`,
      );
    }
    if (csvDepois.size > 0) {
      partes.push(
        `${csvDepois.size} data(s) do CSV posteriores à medição, NÃO descontadas: ${datas(csvDepois)}; atualizar: ${COMANDO_REGERAR}`,
      );
    }
    if (csvDentro.size > 0) {
      partes.push(
        `${csvDentro.size} data(s) do CSV no período medido com envio do Kit fora do artefato, NÃO descontadas: ${datas(csvDentro)}`,
      );
    }
    if (csvAntes.size > 0) {
      partes.push(
        `${csvAntes.size} data(s) do CSV anteriores à primeira edição medida (Beehiiv), sem medida e não descontadas: ${datas(csvAntes)}`,
      );
    }
    if (semMedicao > 0) partes.push(`${semMedicao} envio(s) sem medição possível (Beehiiv), não descontados`);
    return `${partes.join(". ")}.`;
  }

  return { linhas, posts, csv, resumo };
}

export type Desconto = ReturnType<typeof criarDesconto>;

/** Atalho para quem lê o CSV inteiro: desconta e avisa. */
export function descontarCsv(
  raw: string,
  avisar: (linha: string) => void = (l) => console.error(l),
  carga?: CargaDesconto,
): string {
  const d = criarDesconto(carga);
  const out = d.csv(raw);
  avisar(d.resumo());
  return out;
}
