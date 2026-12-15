#!/usr/bin/env npx tsx
/**
 * dedup-candidate-pairs.ts (#15691)
 *
 * Passada de LEITURA do pedido de dedup do gate 4. O preset `dedup` do
 * `check-invariants` só cobre os casos das heurísticas que conhece (falso
 * negativo em EN x PT, em comparação só com destaques passados, em exigir termo
 * de incidente). Este script lista os CANDIDATOS A PAR para o orquestrador
 * julgar por assunto, nunca por link:
 *
 *   - cada item da edição final (`02-reviewed.md`: destaques, LANÇAMENTOS,
 *     RADAR, USE MELHOR, VÍDEOS) contra os itens das últimas N edições
 *     ("Links usados" de `data/past-editions.md`, linhas `- url — título`);
 *   - cada item contra os outros itens da própria edição.
 *
 * Candidato = pelo menos 2 CONCEITOS em comum (empresa, produto, assunto) entre
 * título, descrição e slug da URL, com um dicionário pequeno que junta EN e PT
 * (hacks/hackers/invasão, sites/websites, EUA/US...). É de propósito mais
 * permissivo que o preset: só LISTA; quem decide é o orquestrador lendo o par.
 * Nunca bloqueia: exit 0 mesmo com candidatos; exit 2 só em falha de leitura.
 *
 * Autocontido de propósito (#15690 altera as heurísticas de scripts/lib):
 * depende só dos parsers de leitura da edição.
 *
 * Uso:
 *   npx tsx scripts/dedup-candidate-pairs.ts --edition-dir data/editions/AAMMDD/
 *     [--past data/past-editions.md] [--window 5] [--min-shared 2] [--json]
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseDestaques } from "./lib/destaques-parse.ts";
import { parseSections } from "./lib/newsletter-parse.ts";
import { parseArgsSimple, isMainModule } from "./lib/cli-args.ts";

export interface PairItem {
  /** "D1".."D3" ou nome da seção. */
  label: string;
  title: string;
  url: string;
  /** Texto extra (descrição/lead) que entra na comparação. */
  extra?: string;
  /** Só em item de edição passada. */
  edition?: string;
}

export interface CandidatePair {
  scope: "edition" | "past";
  a: PairItem;
  b: PairItem;
  shared: string[];
}

const STOPWORDS = new Set(
  (
    "a o as os um uma uns umas de da do das dos em na no nas nos por para pra com sem sob sobre entre ate ao aos " +
    "e ou mas que se como mais menos muito ja nao sim seu sua seus suas ele ela eles elas isso isto este esta esse essa " +
    "the an and or but of in on at to for from with without by as is are was were be been it its this that these those " +
    "has have had will can could new novo nova novos novas now agora lanca lancou launch launches launched " +
    "ia ai how why what who when after before over into than via vs com www http https html php amp " +
    "diz says say mostra shows show tem ter faz fazer ganha ganhou chega chegou ficar fica passa " +
    "dia dias day days week semana ano anos year years primeiro primeira first " +
    // Genéricas do domínio (#15703): em toda edição, não dizem assunto.
    "inteligencia artificial intelligence blog blogs innovation innovations news noticia noticias " +
    "article articles post posts resource resources report reports update updates tech technology tecnologia"
  ).split(/\s+/),
);

/** Junta variantes EN e PT do mesmo conceito. Chave já sem acento e sem plural. */
const CONCEPTS: Record<string, string> = {
  hack: "hack", hacker: "hack", hacked: "hack", hacking: "hack", hackeado: "hack", hackear: "hack",
  invasao: "hack", invadiu: "hack", invadir: "hack", invasion: "hack", breach: "hack", intrusao: "hack",
  website: "site", site: "site", portal: "site",
  eua: "us", usa: "us", us: "us", american: "us", americano: "us", states: "us",
  government: "gov", governo: "gov", governamental: "gov", gov: "gov",
  falha: "vuln", flaw: "vuln", vulnerability: "vuln", vulnerabilidade: "vuln", vuln: "vuln", bug: "vuln",
  make: "create", create: "create", criar: "create", cria: "create", criou: "create", gera: "create", gerar: "create", generate: "create",
  widget: "widget", widgets: "widget",
  cut: "cut", corta: "cut", corte: "cut", cuts: "cut",
  job: "job", emprego: "job", vaga: "job", layoff: "job", demissao: "job", fire: "job", demite: "job",
  lawsuit: "lawsuit", processo: "lawsuit", sue: "lawsuit", processa: "lawsuit", sued: "lawsuit",
  price: "price", preco: "price", pricing: "price", cost: "price", custo: "price",
  chip: "chip", chips: "chip", semicondutor: "chip", semiconductor: "chip",
  security: "security", seguranca: "security", ciberseguranca: "security", cybersecurity: "security",
  attack: "attack", ataque: "attack", ataques: "attack",
  leak: "leak", vazamento: "leak", vaza: "leak", vazou: "leak",
  buy: "acquire", acquire: "acquire", compra: "acquire", adquire: "acquire", acquisition: "acquire", aquisicao: "acquire",
  ban: "ban", proibe: "ban", bloqueia: "ban", block: "ban",
};

function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("es") && CONCEPTS[w.slice(0, -2)]) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

/**
 * Tokens do ÚLTIMO segmento do slug da URL (#15703). Sem o host (é o veículo,
 * não a história) e sem as seções do caminho ("/inteligencia-artificial/",
 * "blog.google/innovation-and-ai/"): elas casavam itens sem relação. Mesma
 * regra de `urlSlugText` em `lib/story-anchor-overlap.ts`, copiada de propósito
 * (script autocontido, ver docstring): o último segmento com hífen ou
 * underscore, sem extensão; ids puros ficam de fora.
 */
export function slugText(url: string): string {
  let path: string;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    return "";
  }
  const slugs = path.split("/").filter((seg) => /[-_]/.test(seg));
  const last = slugs[slugs.length - 1];
  return last ? last.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_-]+/g, " ") : "";
}

/** Conceitos de um item: tokens sem stopword/número, com EN e PT unidos. */
export function conceptsOf(item: Pick<PairItem, "title" | "url" | "extra">): Set<string> {
  const text = fold(`${item.title} ${item.extra ?? ""} ${slugText(item.url)}`);
  const out = new Set<string>();
  for (const raw of text.split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || /^\d+$/.test(raw)) continue;
    if (STOPWORDS.has(raw)) continue;
    const w = stem(raw);
    if (STOPWORDS.has(w) || w.length < 3) continue;
    out.add(CONCEPTS[w] ?? CONCEPTS[raw] ?? w);
  }
  return out;
}

export function sharedConcepts(a: PairItem, b: PairItem): string[] {
  const ca = conceptsOf(a);
  const cb = conceptsOf(b);
  return [...ca].filter((c) => cb.has(c)).sort();
}

/** Itens finais da edição: destaques + seções do pool, lidos do `02-reviewed.md`. */
export function readEditionItems(reviewedMd: string): PairItem[] {
  const items: PairItem[] = [];
  for (const d of parseDestaques(reviewedMd)) {
    items.push({ label: `D${d.n}`, title: d.title, url: d.url, extra: d.body.split(/\n\s*\n/)[0] ?? "" });
  }
  for (const s of parseSections(reviewedMd)) {
    for (const i of s.items) {
      if (!i.url) continue;
      items.push({ label: s.name, title: i.title, url: i.url, extra: i.description });
    }
  }
  return items;
}

/** Itens das `window` edições anteriores a `beforeAammdd` ("- url — título"). */
export function readPastItems(pastMd: string, beforeAammdd: string, window: number): PairItem[] {
  const sections = pastMd
    .split(/\n(?=## \d{4}-\d{2}-\d{2})/)
    .map((section) => ({ section, m: section.match(/^## (\d{4})-(\d{2})-(\d{2})/m) }))
    .filter((s): s is { section: string; m: RegExpMatchArray } => !!s.m)
    .map((s) => ({ section: s.section, aammdd: `${s.m[1].slice(2)}${s.m[2]}${s.m[3]}` }))
    .filter((s) => s.aammdd < beforeAammdd)
    .sort((a, b) => b.aammdd.localeCompare(a.aammdd))
    .slice(0, window);
  const out: PairItem[] = [];
  for (const { section, aammdd } of sections) {
    for (const m of section.matchAll(/^-\s+(https?:\/\/\S+?)(?:[^\S\n]+—[^\S\n]+(.+))?$/gm)) {
      out.push({ label: aammdd, title: (m[2] ?? "").trim(), url: m[1], edition: aammdd });
    }
  }
  return out;
}

export function findCandidatePairs(
  edition: PairItem[],
  past: PairItem[],
  minShared = 2,
): CandidatePair[] {
  const out: CandidatePair[] = [];
  for (let i = 0; i < edition.length; i++) {
    for (let j = i + 1; j < edition.length; j++) {
      const shared = sharedConcepts(edition[i], edition[j]);
      if (shared.length >= minShared) out.push({ scope: "edition", a: edition[i], b: edition[j], shared });
    }
    for (const p of past) {
      const shared = sharedConcepts(edition[i], p);
      if (shared.length >= minShared) out.push({ scope: "past", a: edition[i], b: p, shared });
    }
  }
  return out.sort((x, y) => y.shared.length - x.shared.length);
}

function cell(s: string): string {
  return s.replace(/\|/g, "/").replace(/\s+/g, " ").trim();
}

export function formatTable(pairs: CandidatePair[]): string {
  const lines = [
    "| Escopo | Item da edição | Contra | Em comum |",
    "|---|---|---|---|",
  ];
  for (const p of pairs) {
    const b = p.scope === "past" ? `${p.b.edition}: ${cell(p.b.title || p.b.url)}` : `${p.b.label}: ${cell(p.b.title)}`;
    lines.push(`| ${p.scope === "past" ? "últimas edições" : "própria edição"} | ${p.a.label}: ${cell(p.a.title)} | ${b} | ${p.shared.join(", ")} |`);
  }
  return lines.join("\n");
}

function main(): void {
  const args = parseArgsSimple(process.argv.slice(2));
  const dirArg = args["edition-dir"];
  if (!dirArg) {
    process.stderr.write("uso: dedup-candidate-pairs.ts --edition-dir data/editions/AAMMDD/ [--past data/past-editions.md] [--window 5] [--min-shared 2] [--json]\n");
    process.exit(2);
  }
  const dir = resolve(dirArg);
  const reviewed = resolve(dir, "02-reviewed.md");
  const pastPath = resolve(args["past"] ?? "data/past-editions.md");
  if (!existsSync(reviewed) || !existsSync(pastPath)) {
    process.stderr.write(`dedup-candidate-pairs: falta ${!existsSync(reviewed) ? reviewed : pastPath}\n`);
    process.exit(2);
  }
  const aammdd = args["aammdd"] ?? basename(dir);
  const window = Number(args["window"] ?? 5);
  const minShared = Number(args["min-shared"] ?? 2);
  const edition = readEditionItems(readFileSync(reviewed, "utf8"));
  const past = readPastItems(readFileSync(pastPath, "utf8"), aammdd, window);
  const pairs = findCandidatePairs(edition, past, minShared);
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify({ edition_items: edition.length, past_items: past.length, pairs }, null, 2) + "\n");
    return;
  }
  process.stdout.write(
    `dedup-candidate-pairs: ${edition.length} itens da edição x ${past.length} itens das últimas ${window} edições; ${pairs.length} candidato(s).\n` +
      "Só lista candidatos: leia cada par por assunto (não por link) e decida. Lista vazia não prova ausência, só que nenhum termo em comum passou do mínimo.\n\n",
  );
  if (pairs.length > 0) process.stdout.write(formatTable(pairs) + "\n");
}

if (isMainModule(import.meta.url)) main();
