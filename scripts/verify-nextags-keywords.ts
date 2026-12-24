/**
 * scripts/verify-nextags-keywords.ts (#16654)
 *
 * SÓ LEITURA. Confere, palavra-chave por palavra-chave, se a DM da NexTags
 * respondeu com o link e o UTM certos. Caso que motivou (#15001, 07/12):
 * `QUIZ` respondia e `AULA` não.
 *
 * A API oficial da NexTags (Swagger em app.nextagsai.com.br/api/swagger/,
 * relido em 24/12/2026) NÃO tem leitura de disparo, de mensagem enviada nem de
 * palavra-chave: `GET /accounts/flows` devolve só `id` e `name`. O disparo,
 * portanto, é registrado à mão num arquivo de resultados, a partir do teste
 * que o EDITOR faz de outra conta; este script compara o registro com os links
 * do repo (`nextagsKeywordLink`).
 *
 * Uso:
 *   npx tsx scripts/verify-nextags-keywords.ts --template           # modelo do arquivo
 *   npx tsx scripts/verify-nextags-keywords.ts --results ARQ.json [--check-flows]
 *   npx tsx scripts/verify-nextags-keywords.ts --check-flows        # só a API
 *
 * Arquivo: {"results":[{"keyword":"aula","channel":"instagram-dm",
 *   "tested_at":"2026-12-07","reply_url":"https://..." ou null (sem resposta)}]}
 * Célula sem entrada, ou sem o campo `reply_url`, fica `nao_testado`; link
 * certo sem `tested_at` (AAAA-MM-DD) também. `--only palavra[:canal]`
 * (repetível) restringe a conferência e lista o que ficou de fora.
 *
 * `--check-flows` exige NEXTAGS_API_KEY e confere só que o fluxo
 * "{PALAVRA} por canal" existe; fluxo existente não prova resposta.
 *
 * Exit: 0 = todas respondem certo; 2 = sem resposta, link errado ou fluxo
 * ausente; 3 = NÃO VERIFICADO (célula não testada, sem registro, API fora);
 * 1 = uso.
 */

import { readFileSync } from "node:fs";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { isMainModule } from "./lib/cli-args.ts";
import { listFlows } from "./lib/nextags.ts";
import { nextagsKeywordLink } from "./lib/shared/latest-edition-redirect.ts";
import { NEXTAGS_KEYWORD_LINKS, type NextagsKeyword, type NextagsKeywordSource } from "./lib/shared/utm-registry.ts";

/** Caminhos de entrada ativos (docs/nextags-ai-integracao.md, #15001/#15217). */
export const CHANNELS: Record<string, NextagsKeywordSource> = {
  "instagram-comentario": "instagram",
  "instagram-dm": "instagram",
  "tiktok-dm": "tiktok",
};

export interface KeywordResult {
  keyword: string;
  channel: string;
  tested_at?: string;
  reply_url?: string | null;
}

export interface Cell {
  keyword: NextagsKeyword;
  channel: string;
  expected: string;
  status: "ok" | "sem_resposta" | "link_errado" | "nao_testado";
  got?: string;
  tested_at?: string;
}

const KEYWORDS = Object.keys(NEXTAGS_KEYWORD_LINKS) as NextagsKeyword[];

/** Parâmetros extras (o app do TikTok anexa os dele) são ignorados. */
export function matchesExpected(got: string, expected: string): boolean {
  let g: URL;
  try {
    g = new URL(got.trim());
  } catch {
    return false;
  }
  const e = new URL(expected);
  if (g.origin !== e.origin || g.pathname.replace(/\/$/, "") !== e.pathname.replace(/\/$/, "")) return false;
  // Parâmetro repetido com outro valor é divergente: não se sabe qual vale.
  return [...e.searchParams].every(([k, v]) => {
    const all = g.searchParams.getAll(k);
    return all.length > 0 && all.every((x) => x === v);
  });
}

export function checkKeywords(results: KeywordResult[]): Cell[] {
  for (const r of results) {
    if (!KEYWORDS.includes(r.keyword?.toLowerCase() as NextagsKeyword) || !CHANNELS[r.channel]) {
      // Erro de digitação não pode virar "não testado" em silêncio.
      throw new Error(`entrada desconhecida no registro: keyword=${r.keyword} channel=${r.channel}`);
    }
  }
  return KEYWORDS.flatMap((keyword) =>
    Object.entries(CHANNELS).map(([channel, source]): Cell => {
      const expected = nextagsKeywordLink(keyword, source);
      // A última entrada vale: o arquivo acumula retestes.
      const r = results.filter((x) => x.keyword.toLowerCase() === keyword && x.channel === channel).at(-1);
      const base = { keyword, channel, expected, tested_at: r?.tested_at };
      if (!r || r.reply_url === undefined) return { ...base, status: "nao_testado" };
      if (r.reply_url === null || r.reply_url.trim() === "") return { ...base, status: "sem_resposta" };
      if (!matchesExpected(r.reply_url, expected)) return { ...base, status: "link_errado", got: r.reply_url };
      const dated = /^\d{4}-\d{2}-\d{2}/.test(r.tested_at ?? "");
      return { ...base, status: dated ? "ok" : "nao_testado", got: r.reply_url };
    }),
  );
}

/** `--only palavra[:canal]`: células escolhidas e as que ficaram de fora. Lança no desconhecido. */
export function selectCells(cells: Cell[], only: string[]): { selected: Cell[]; left: Cell[] } {
  const wanted = only.map((o) => {
    const [keyword, channel, rest] = o.toLowerCase().split(":");
    if (!KEYWORDS.includes(keyword as NextagsKeyword) || rest !== undefined || (channel !== undefined && !CHANNELS[channel])) {
      throw new Error(`--only desconhecido: ${o}`);
    }
    return { keyword, channel };
  });
  const hit = (c: Cell) => !wanted.length || wanted.some((w) => w.keyword === c.keyword && (!w.channel || w.channel === c.channel));
  return { selected: cells.filter(hit), left: cells.filter((c) => !hit(c)) };
}

/** Palavras sem o fluxo "{PALAVRA} por canal" na conta. */
export function missingFlows(flows: { name: string }[], keywords: NextagsKeyword[] = KEYWORDS): string[] {
  const names = new Set(flows.map((f) => f.name.trim().toLowerCase()));
  return keywords.filter((k) => !names.has(`${k} por canal`)).map((k) => `${k.toUpperCase()} por canal`);
}

export function exitCodeFor(cells: Cell[] | null, flowsMissing: string[] | null, apiError: boolean): number {
  if (cells?.some((c) => c.status === "sem_resposta" || c.status === "link_errado") || flowsMissing?.length) return 2;
  if (!cells || apiError || cells.some((c) => c.status === "nao_testado")) return 3;
  return 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const usage = (msg: string) => {
    console.error(`[verify-nextags-keywords] ${msg}`);
    process.exitCode = 1;
  };
  let file: string | null = null;
  let checkFlows = false;
  const only: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--template") {
      const results = KEYWORDS.flatMap((keyword) => Object.keys(CHANNELS).map((channel) => ({ keyword, channel, tested_at: "" })));
      console.log(JSON.stringify({ results }, null, 2));
      return;
    }
    if (argv[i] === "--check-flows") checkFlows = true;
    else if (argv[i] === "--results" && argv[i + 1]) file = argv[++i];
    else if (argv[i] === "--only" && argv[i + 1]) only.push(argv[++i]);
    else return usage(`flag inválida: ${argv[i]}`);
  }
  if (!file && !checkFlows) return usage("informe --results ARQUIVO, --check-flows ou --template");

  let keywords: NextagsKeyword[];
  try {
    keywords = [...new Set(selectCells(checkKeywords([]), only).selected.map((c) => c.keyword))];
  } catch (e) {
    return usage((e as Error).message);
  }

  let cells: Cell[] | null = null;
  let left: Cell[] = [];
  if (file) {
    try {
      const data = JSON.parse(readFileSync(file, "utf8")) as { results?: KeywordResult[] };
      if (!Array.isArray(data.results)) throw new Error('arquivo sem o array "results"');
      ({ selected: cells, left } = selectCells(checkKeywords(data.results), only));
    } catch (e) {
      return usage((e as Error).message);
    }
    for (const c of cells) {
      const detail = c.status === "link_errado" ? ` veio=${c.got} esperado=${c.expected}` : c.status === "ok" ? ` ${c.got}` : ` esperado=${c.expected}`;
      console.log(`${c.status.padEnd(13)} ${c.keyword.toUpperCase()} ${c.channel} ${c.tested_at ?? ""}${detail}`);
    }
  } else {
    console.log("não verificado: sem --results, nenhum disparo conferido");
  }

  let flowsMissing: string[] | null = null;
  let apiError = false;
  if (checkFlows) {
    loadProjectEnv();
    try {
      const flows = await listFlows({ apiKey: process.env.NEXTAGS_API_KEY ?? "" });
      flowsMissing = missingFlows(flows, keywords);
      console.log(`fluxos na conta: ${flows.length}; ausentes: ${flowsMissing.length ? flowsMissing.join(", ") : "nenhum"}`);
    } catch (e) {
      apiError = true;
      console.log(`não verificado: fluxos (${(e as Error).message})`);
    }
  }
  if (left.length) console.log(`fora desta conferência (--only): ${left.map((c) => `${c.keyword.toUpperCase()} ${c.channel}`).join(", ")}`);
  if (cells) console.log(`conferidas: ${cells.length} de ${cells.length + left.length} célula(s)`);
  process.exitCode = exitCodeFor(cells, flowsMissing, apiError);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[verify-nextags-keywords] ${(e as Error).message}`);
    process.exitCode = 3;
  });
}
