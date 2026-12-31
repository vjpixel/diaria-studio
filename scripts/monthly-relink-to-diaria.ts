#!/usr/bin/env node
/**
 * monthly-relink-to-diaria.ts
 *
 * Gera uma VARIANTE do HTML da edição mensal em que os links das MATÉRIAS
 * CITADAS NOS DESTAQUES apontam para a EDIÇÃO DIÁRIA da diar.ia.br de onde aquele
 * item veio, em vez de apontar direto pro veículo original.
 *
 * Motivação (análise 260726): no ciclo 2606-07 a mensal mandou 253 cliques pra
 * veículos de terceiros e 81 pra diar.ia. Redirecionar a manchete pra edição
 * diária onde ela apareceu transforma o clique de conteúdo em visita ao
 * produto, sem tirar o conteúdo do leitor (a edição diária tem a matéria e o
 * link original).
 *
 * ESCOPO (decisão do editor, 260726): **só os destaques**. Use Melhor e Radar
 * ficam apontando pra fonte original — são seções de serviço, onde o leitor
 * quer o tutorial/link em si, não a edição que o citou.
 *
 * UTMs dos links reescritos:
 *   utm_source=clarice   (igual ao resto da peça)
 *   utm_medium=email     (igual ao resto da peça)
 *   utm_campaign=<o do HTML base, SEM sufixo de braço>  — envios são
 *                        monitorados por envio, então nem o relink nem o braço
 *                        do A/B precisam viver no campaign.
 *   utm_term=<slug do TEXTO ÂNCORA>  — a edição de destino já está na própria
 *                        URL (`/p/{slug}`); o que o utm_term precisa dizer é
 *                        QUAL TRECHO puxou o clique.
 *
 * Também normaliza `diaria.beehiiv.com` → `diar.ia.br` (href canônico desde
 * 260723, #2613/#3970) e `poll.diaria.workers.dev` → `eia.diar.ia.br` (domínio
 * de marca do "É IA?", #3701 — mesmo worker, brand vem do query param).
 *
 * ESTRUTURA: toda a lógica pura fica exportada e livre de I/O (`normUrl`,
 * `slugifyAnchor`, `buildUrlToEdition`, `buildRelink`, `makeEditionUrlResolver`);
 * leitura e escrita de arquivo ficam em `main()`, atrás de `isMainModule`. Sem
 * essa separação, um `import` deste módulo num teste executaria o script
 * inteiro e sobrescreveria o HTML de saída — achado do review da PR #4066.
 *
 * Uso (CLI standalone — reanálise ad-hoc de HTML já gerado):
 *   npx tsx scripts/monthly-relink-to-diaria.ts --cycle 2606-07
 *   npx tsx scripts/monthly-relink-to-diaria.ts --cycle 2606-07 --in <html> --out <html>
 *
 * #4048: desde este PR, esta transformação também roda AUTOMATICAMENTE em toda
 * edição — `relinkMonthlyEditionHtml` (abaixo) é chamada por
 * `scripts/monthly-preview-cloudflare.ts` logo após `draftToEmail` produzir o
 * HTML, ANTES de gravar `_internal/cloudflare-preview.html` (o HTML que
 * efetivamente vira campanha Brevo — ver `clarice-schedule-sends.ts
 * --update-html`). O CLI acima segue existindo pra reanálise pontual de HTML
 * histórico (ex.: ciclos publicados antes do #4048) — não é mais o único jeito
 * de aplicar o relink, só o modo manual.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createHash } from "node:crypto";
import { parseArgsSimple as parseArgs, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { makeSitePageUrlResolver } from "./lib/edition-page-url.ts"; // #16183
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { describeHtmlDivergence, normalizeHtmlForVerify } from "./lib/brevo-html-verify.ts"; // #16856
import { readClariceAbTest } from "./lib/clarice-ab-test.ts";

/** Hosts que nunca são reescritos para edição diária. */
export const KEEP_HOSTS = [
  "diar.ia.br", "diaria.beehiiv.com", "workers.dev",
  "clarice.ai", "apoia.se",
  "linkedin.com", "facebook.com", "instagram.com",
  "commons.wikimedia.org", "creativecommons.org",
  "link.amazon",
] as const;

/** Identidade de artigo — ignora querystring de tracking, `www.` e barra final. */
export function normUrl(u: string): string {
  try {
    const x = new URL(u.replace(/&amp;/g, "&"));
    x.hash = "";
    for (const k of [...x.searchParams.keys()]) if (/^utm_|^ref$|^via$/i.test(k)) x.searchParams.delete(k);
    return (x.host.replace(/^www\./, "") + x.pathname.replace(/\/+$/, "") + (x.search || "")).toLowerCase();
  } catch {
    return u.toLowerCase();
  }
}

/** Slug curto e estável a partir do texto âncora — vira o `utm_term`. */
export function slugifyAnchor(text: string, maxWords = 6, maxLen = 44): string {
  const clean = text
    .normalize("NFD").replace(/[̀-ͯ]/g, "")   // tira acento
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!clean) return "";
  let slug = clean.split(/\s+/).slice(0, maxWords).join("-");
  if (slug.length > maxLen) slug = slug.slice(0, maxLen).replace(/-[^-]*$/, "");
  return slug;
}

export interface DestaqueRef { url?: string; edition?: string; beehiiv_post_id?: string }

/**
 * Monta `url normalizada → edição`. Vence a PRIMEIRA ocorrência do mês.
 *
 * Quando a MESMA url aparece em destaques de edições diferentes (desdobramento
 * da mesma notícia — a regra editorial só proíbe repetir link nas últimas 3
 * edições), a escolha da primeira é arbitrária e pode mandar o clique pra
 * edição errada. Não dá pra resolver automaticamente sem saber qual menção o
 * texto da mensal está citando, então o caso é DEVOLVIDO em `ambiguous` para
 * virar aviso visível em vez de erro silencioso (review da PR #4066).
 */
export function buildUrlToEdition(destaques: DestaqueRef[]): {
  urlToEdition: Map<string, string>;
  editionToPostId: Map<string, string>;
  ambiguous: { url: string; editions: string[] }[];
} {
  const urlToEdition = new Map<string, string>();
  const editionToPostId = new Map<string, string>();
  const seen = new Map<string, Set<string>>();

  for (const d of destaques ?? []) {
    if (d.url && d.edition) {
      const key = normUrl(d.url);
      if (!urlToEdition.has(key)) urlToEdition.set(key, d.edition);
      const set = seen.get(key) ?? new Set<string>();
      set.add(d.edition);
      seen.set(key, set);
    }
    if (d.edition && d.beehiiv_post_id && !editionToPostId.has(d.edition)) {
      editionToPostId.set(d.edition, d.beehiiv_post_id);
    }
  }

  const ambiguous = [...seen.entries()]
    .filter(([, eds]) => eds.size > 1)
    .map(([url, eds]) => ({ url, editions: [...eds].sort() }));

  return { urlToEdition, editionToPostId, ambiguous };
}

export interface RelinkMaps {
  urlToEdition: Map<string, string>;
  /** URLs de Use Melhor/Radar — seções de serviço, nunca reescritas. */
  servicoUrls: Set<string>;
  /** edição AAMMDD → URL canônica do post diário (ou null se não achou).
   *  `urlKey` = `normUrl` do link sendo reescrito, para a data com 2 edições (#18130). */
  editionUrl: (edition: string, urlKey?: string) => string | null;
}

export interface BuildRelinkOptions {
  /** #16289: troca só o `href` dos destaques, sem as normalizações do render. */
  hrefOnly?: boolean;
  /** #18127: `utm_medium` do link reescrito (default `email`; página web passa outro). */
  medium?: string;
}

export interface RelinkResult {
  html: string;
  relinked: number;
  servico: number;
  naoMapeado: number;
  campaign: string;
  log: string[];
  skipped: string[];
  beehiivNormalizados: number;
  pollNormalizados: number;
  ctaSuffixRemovidos: number;
  /**
   * #16183: links de destaque que a `urlToEdition` associa a uma edição, mas
   * cuja URL pública não se resolveu (`editionUrl` devolveu `null`). São os
   * relinks que o resolvedor deixou de fazer; `naoMapeado` os conta junto com
   * links que nunca foram de destaque, por isso não serve para o aviso.
   */
  semUrlEdicao: number;
  /** #16183: edições (AAMMDD, ordenadas) sem URL pública resolvida. */
  edicoesSemUrl: string[];
}

/**
 * Reescreve o HTML. Pura: não lê nem escreve arquivo.
 *
 * @param sourceOverride #4510 (achado code-reviewer, review pré-merge do
 *   #4482): `utm_source` do link reescrito — default `"clarice"` (mesmo
 *   comportamento histórico, preserva todo caller que não passa o
 *   argumento). Sem isto, `render-monthly-beehiiv.ts` reusava esta função
 *   com `utm_source=clarice` hardcoded, misatribuindo a maioria dos cliques
 *   de saída da variante Beehiiv (audiência de apoiadores) ao canal Clarice.
 *   Mesmo padrão de `campaignOverride`, que já era parametrizável.
 */
export function buildRelink(
  htmlIn: string,
  maps: RelinkMaps,
  campaignOverride?: string,
  sourceOverride?: string,
  opts: BuildRelinkOptions = {},
): RelinkResult {
  // Extrai SÓ o `clarice-{ciclo}`, descartando qualquer sufixo do primeiro link
  // que aparecer no HTML. Antes casava `[a-z0-9-]+` inteiro, o que funcionava
  // enquanto todo link tinha o mesmo `utm_campaign` puro — mas desde o #4040
  // cada link carrega a POSIÇÃO no sufixo, e o primeiro do documento é o
  // wordmark da APRESENTAÇÃO. Resultado observado ao re-renderizar a 2606-07 em
  // 260727: os 23 links de destaque relinkados saíram todos como
  // `clarice-2606-07-wordmark-apresentacao` — posição errada (são links inline,
  // espalhados pelos DESTAQUES 1/2/3) e leitura enganosa no agregado, que
  // creditaria os cliques deles ao wordmark da apresentação.
  //
  // O que estes links precisam é do campaign do CICLO, sem posição: quem os
  // separa entre si é o `utm_term` (slug do texto âncora), e a edição de
  // destino já está no próprio path `/p/{slug}`.
  const campaign =
    campaignOverride ??
    (htmlIn.match(/utm_campaign=(clarice-\d{4}-\d{2})/i) ?? [])[1] ??
    "clarice";
  const source = sourceOverride ?? "clarice"; // #4510

  let relinked = 0, servico = 0, naoMapeado = 0, semUrlEdicao = 0;
  const edicoesSemUrl = new Set<string>();
  const termsUsed = new Set<string>();
  const log: string[] = [];
  const skipped: string[] = [];

  let html = htmlIn.replace(/<a\s([^>]*?)href="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/g,
    (full, pre: string, hrefRaw: string, post: string, inner: string) => {
      const href = String(hrefRaw);
      if (href.includes("{{")) return full;
      let host = "";
      try { host = new URL(href.replace(/&amp;/g, "&")).host; } catch { return full; }
      if (KEEP_HOSTS.some((k) => host.endsWith(k) || host.includes(k))) return full;

      const key = normUrl(href);
      if (maps.servicoUrls.has(key)) { servico++; skipped.push(`serviço  ${host}`); return full; }

      const ed = maps.urlToEdition.get(key);
      const base = ed ? maps.editionUrl(ed, key) : null;
      if (!ed || !base) {
        naoMapeado++;
        skipped.push(`sem mapa ${host}`);
        if (ed) { semUrlEdicao++; edicoesSemUrl.add(ed); } // #16183
        return full;
      }

      const anchor = inner.replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/gi, " ").replace(/\s+/g, " ").trim();
      let term = slugifyAnchor(anchor) || `ed-${ed}`;
      // Textos âncora repetidos existem de verdade (ex: "pediu abertura de
      // capital confidencial nos EUA" aparece para Anthropic e para OpenAI, em
      // edições diferentes). Sem desambiguar, os dois virariam a MESMA linha no
      // relatório de utm_term — sufixa com a edição, que é o que os separa.
      if (termsUsed.has(term)) term = `${term}-${ed}`;
      termsUsed.add(term);

      const url = `${base}?utm_source=${source}&utm_medium=${opts.medium ?? "email"}&utm_campaign=${campaign}&utm_term=${term}`;
      relinked++;
      log.push(`  ${term.padEnd(46)} ← "${anchor.slice(0, 40)}…"  (ed ${ed})`);
      return `<a ${pre}href="${url.replace(/&/g, "&amp;")}"${post}>${inner}</a>`;
    });

  // #16289: sobre um HTML já em uso só o `href` de destaque muda; as
  // normalizações abaixo são do render.
  if (opts.hrefOnly) {
    return {
      html, relinked, servico, naoMapeado, campaign, log, skipped,
      beehiivNormalizados: 0, pollNormalizados: 0, ctaSuffixRemovidos: 0,
      semUrlEdicao, edicoesSemUrl: [...edicoesSemUrl].sort(),
    };
  }

  const beehiivNormalizados = (html.match(/diaria\.beehiiv\.com/g) ?? []).length;
  html = html.replace(/https:\/\/diaria\.beehiiv\.com/g, "https://diar.ia.br");

  const pollNormalizados = (html.match(/poll\.diaria\.workers\.dev/g) ?? []).length;
  html = html.replace(/https:\/\/poll\.diaria\.workers\.dev/g, "https://eia.diar.ia.br");

  const ctaSuffixRemovidos = (html.match(/utm_campaign=clarice-[0-9-]+-cta-[ab]/gi) ?? []).length;
  html = html.replace(/(utm_campaign=clarice-[0-9-]+)-cta-[ab]/gi, "$1");

  return {
    html, relinked, servico, naoMapeado, campaign, log, skipped, beehiivNormalizados, pollNormalizados, ctaSuffixRemovidos,
    semUrlEdicao, edicoesSemUrl: [...edicoesSemUrl].sort(),
  };
}

/**
 * edição AAMMDD → URL canônica.
 *
 * Precedência (#16183): 1) `pageUrl`, o registro da página publicada da
 * própria edição (`_internal/site-page-published.json`, ver
 * `lib/edition-page-url.ts`); 2) o índice de posts da Beehiiv. O registro vem
 * primeiro porque é nosso, exato e a única fonte das edições que saem pelo Kit
 * (o índice é arquivo histórico congelado, #11225); já o índice acha a edição
 * por `publish_date`, que erra nas importadas. Só as edições antigas, sem
 * registro de página, caem no índice.
 */
export function makeEditionUrlResolver(
  postsIndex: { id: string; web_url: string; publish_date?: number }[],
  editionToPostId: Map<string, string>,
  pageUrl?: (edition: string) => string | null,
): (edition: string) => string | null {
  const byIdPrefix = new Map<string, { web_url: string }>();
  const byDate = new Map<string, { web_url: string }>();
  for (const p of postsIndex) {
    byIdPrefix.set(String(p.id).replace(/^post_/, "").slice(0, 8), p);
    if (p.publish_date) {
      const dt = new Date(Number(p.publish_date) * 1000 - 3 * 3600 * 1000);
      const key = `${String(dt.getUTCFullYear()).slice(2)}${String(dt.getUTCMonth() + 1).padStart(2, "0")}${String(dt.getUTCDate()).padStart(2, "0")}`;
      if (!byDate.has(key)) byDate.set(key, p);
    }
  }
  return (edition: string) => {
    const page = pageUrl?.(edition);
    if (page) return page;
    const pid = editionToPostId.get(edition);
    const p = (pid && byIdPrefix.get(pid)) || byDate.get(edition);
    if (!p?.web_url) return null;
    return String(p.web_url).replace(/^https:\/\/diaria\.beehiiv\.com/, "https://diar.ia.br");
  };
}

/**
 * #16183: resolvedor completo de uma pasta de dados `root` — registro da
 * página publicada primeiro, índice da Beehiiv como fallback. O índice
 * AUSENTE não é erro (arquivo histórico, #11225: clone sem o cache, ou cache
 * não mais atualizado) e o ILEGÍVEL também não derruba o relink, mas os dois
 * entram em `notes` para o chamador transformar em aviso visível.
 */
export function loadEditionUrlResolver(
  root: string,
  editionToPostId: Map<string, string>,
  repoRoot?: string,
): { editionUrl: (edition: string) => string | null; notes: string[] } {
  const notes: string[] = [];
  let idx: { id: string; web_url: string; publish_date?: number }[] = [];
  const idxPath = resolve(root, "data/beehiiv-cache/posts/index.json");
  if (existsSync(idxPath)) {
    try {
      const parsed = JSON.parse(readFileSync(idxPath, "utf8"));
      if (Array.isArray(parsed)) idx = parsed;
      else notes.push(`índice da Beehiiv ${idxPath} não é uma lista — ignorado`);
    } catch (e) {
      notes.push(`índice da Beehiiv ${idxPath} ilegível (${(e as Error).message}) — ignorado`);
    }
  }
  const pageUrl = makeSitePageUrlResolver(root, (m) => notes.push(`registro da página ${m}`), repoRoot);
  return { editionUrl: makeEditionUrlResolver(idx, editionToPostId, pageUrl), notes };
}

/**
 * #16183: o relink zerou, ou quase, havendo destaque mapeável no HTML?
 * `candidatos` = links de destaque com edição conhecida (reescritos + os que
 * ficaram sem URL de edição). Zero candidato não é falha (HTML sem destaque
 * citado). Devolve a mensagem de aviso, ou `null`. Pura.
 */
export function relinkHealthWarning(
  r: Pick<RelinkResult, "relinked" | "semUrlEdicao" | "edicoesSemUrl">,
  resolverNotes: readonly string[] = [],
): string | null {
  const semUrl = r.semUrlEdicao ?? 0; // dublê de teste/relink antigo sem o campo
  const candidatos = r.relinked + semUrl;
  if (!(candidatos > 0)) return null;
  if (r.relinked * 2 >= candidatos) return null; // metade ou mais reescrita: saudável
  const quanto = r.relinked === 0 ? "ZEROU" : `quase zerou (${r.relinked} de ${candidatos})`;
  const eds = r.edicoesSemUrl?.length ? ` Edições sem URL pública: ${r.edicoesSemUrl.join(", ")}.` : "";
  const notas = resolverNotes.length ? ` ${resolverNotes.join("; ")}.` : "";
  return `relink dos destaques para a edição diária (#4048) ${quanto}: ${semUrl} link(s) de destaque com edição conhecida ficaram na fonte porque a página da edição não resolveu (sem _internal/site-page-published.json publicado e fora do índice da Beehiiv).${eds}${notas} O leitor vai direto ao veículo.`;
}

/**
 * #4048: monta os maps de relink (raw-destaques.json + monthly-clicks.json +
 * registro da página publicada e índice de posts do Beehiiv, #16183) e aplica `buildRelink` — MESMA lógica exposta
 * pelo CLI (`main()` abaixo), extraída pra função importável. Ponto único
 * chamado tanto pelo CLI standalone (reanálise ad-hoc de HTML histórico)
 * quanto pelo pipeline real (`scripts/monthly-preview-cloudflare.ts`, que
 * gera `_internal/cloudflare-preview.html` — o HTML que efetivamente vira
 * campanha Brevo via `clarice-schedule-sends.ts --update-html`). Lança se
 * `raw-destaques.json` não existir — caller decide se isso é fatal (CLI) ou
 * fail-soft com HTML original preservado (pipeline, ver
 * `monthly-preview-cloudflare.ts`).
 */
export function relinkMonthlyEditionHtml(
  html: string,
  monthlyDir: string,
  root: string,
  campaignOverride?: string,
  sourceOverride?: string, // #4510 — ver docstring de buildRelink
  opts: BuildRelinkOptions = {},
): RelinkResult & { ambiguous: { url: string; editions: string[] }[]; resolverNotes: string[] } {
  const rawPath = resolve(monthlyDir, "_internal/raw-destaques.json");
  if (!existsSync(rawPath)) throw new Error(`não achei ${rawPath}`);
  const raw = JSON.parse(readFileSync(rawPath, "utf8"));
  const { urlToEdition, editionToPostId, ambiguous } = buildUrlToEdition(raw.destaques ?? []);

  const servicoUrls = new Set<string>();
  const clicksPath = resolve(monthlyDir, "_internal/monthly-clicks.json");
  if (existsSync(clicksPath)) {
    const cl = JSON.parse(readFileSync(clicksPath, "utf8"));
    for (const bucket of ["use_melhor", "radar"]) {
      for (const it of cl[bucket] ?? []) if (it.url) servicoUrls.add(normUrl(it.url));
    }
  }

  // #16183: registro da página publicada primeiro, índice da Beehiiv de fallback.
  const { editionUrl, notes } = loadEditionUrlResolver(root, editionToPostId);

  const r = buildRelink(html, { urlToEdition, servicoUrls, editionUrl }, campaignOverride, sourceOverride, opts);
  return { ...r, ambiguous, resolverNotes: notes };
}

/**
 * #16289: os envios usam o `_internal/cloudflare-preview.html` já gravado. HTML
 * gerado antes de uma correção do relink (#16183) seguia com os destaques
 * apontando para o veículo, sem aviso. Antes de enviar, roda o relink sobre o
 * HTML em uso (e sobre os braços do teste A/B) e grava só quando há `href` a
 * trocar. Idempotente (link de `diar.ia.br` fica de fora). Nunca lança: falha
 * vira aviso e o envio segue com o HTML como está.
 *
 * @returns linha para o relatório, ou `null` quando não há nada a dizer.
 */
export function relinkPreviewInUse(monthlyDir: string, root: string): string | null {
  const lines: string[] = [];
  const paths = [resolve(monthlyDir, "_internal", "cloudflare-preview.html")];
  try {
    const ab = readClariceAbTest(monthlyDir);
    if (ab) paths.push(ab.arms.a, ab.arms.b);
  } catch (e) {
    lines.push(`ATENCAO: relink dos destaques não conferiu os HTMLs do teste A/B (${(e as Error).message}).`);
  }
  for (const path of paths) {
    const name = basename(path);
    try {
      if (!existsSync(path)) continue;
      const r = relinkMonthlyEditionHtml(readFileSync(path, "utf8"), monthlyDir, root, undefined, undefined, { hrefOnly: true });
      if (r.relinked > 0) {
        writeFileAtomic(path, r.html);
        lines.push(`relink aplicado em ${name} antes do envio: ${r.relinked} link(s) de destaque saíram da fonte para a edição diária (#16289).`);
      }
      if (r.semUrlEdicao > 0) {
        const notas = r.resolverNotes.length ? ` ${r.resolverNotes.join("; ")}.` : "";
        lines.push(
          `ATENCAO: ${name} vai com ${r.semUrlEdicao} link(s) de destaque na fonte, a página da edição não resolveu ` +
            `(edições ${r.edicoesSemUrl.join(", ")}).${notas}`,
        );
      }
    } catch (e) {
      lines.push(`ATENCAO: relink dos destaques em ${name} FALHOU (${(e as Error).message}); o envio segue com o HTML como está e os destaques podem apontar para a fonte (#16289).`);
    }
  }
  return lines.length ? lines.join(" ") : null;
}

/**
 * #16289: `relinkPreviewInUse` nos caminhos manuais (`clarice-schedule-sends`/
 * `-ramp`). Devolve `true` quando o `cloudflare-preview.html` mudou nesta
 * chamada. Quais rascunhos regravar quem decide é `pushRelinkedHtmlToDrafts`.
 */
export function relinkPreviewBeforeManualSend(monthlyDir: string, root: string, log: (m: string) => void): boolean {
  const path = resolve(monthlyDir, "_internal", "cloudflare-preview.html");
  const read = () => (existsSync(path) ? readFileSync(path, "utf8") : null);
  const before = read();
  const note = relinkPreviewInUse(monthlyDir, root);
  if (note) log(note);
  return read() !== before;
}

/** Campanha vista pela sincronização de HTML (#16289). */
export interface DraftHtmlCampaign {
  key: string;
  campaignId?: number;
  status: string;
  /** #10211: PUT `scheduledAt` aceito — na fila da Brevo mesmo com status local `draft`. */
  scheduleAcceptedAt?: string;
  /** Hash do último HTML que este repo gravou na campanha; ausente = desconhecido. */
  htmlHash?: string;
  /** #16856: hash do mesmo HTML já normalizado, comparável com o que a Brevo devolve no GET. */
  htmlCompareHash?: string;
  /** ISO do último e-mail de teste desta campanha e o hash que ela tinha então. */
  testSentAt?: string;
  testHtmlHash?: string;
}

export function campaignHtmlHash(html: string): string {
  return createHash("sha256").update(html).digest("hex");
}

/** A Brevo regrava o HTML ao salvar (`&amp;`, utm_*, fim de linha): não conta como ajuste. */
const BREVO_REWRITES = { ignoreUtmValues: true };
const lf = (html: string) => html.replace(/\r\n?/g, "\n").trim();

export function campaignHtmlCompareHash(html: string): string {
  return campaignHtmlHash(normalizeHtmlForVerify(lf(html), BREVO_REWRITES));
}

/** Registra no objeto que o HTML gravado na campanha passou a ser este. */
export function markHtmlWritten(c: DraftHtmlCampaign, html: string): void {
  c.htmlHash = campaignHtmlHash(html);
  c.htmlCompareHash = campaignHtmlCompareHash(html);
}

/** Registra no objeto que o e-mail de teste saiu com o HTML atual da campanha. */
export function markTestSent(c: DraftHtmlCampaign, now: () => Date = () => new Date()): void {
  c.testSentAt = now().toISOString();
  c.testHtmlHash = c.htmlHash;
}

/** Status remotos em que a campanha já está na fila ou já saiu: só aviso. */
const QUEUED_OR_GONE = new Set(["queued", "scheduled", "in_process", "sent", "archive"]);

/**
 * #16289: regrava o HTML em uso nos rascunhos cujo `htmlHash` difere (ou falta),
 * não importa quem relinkou o arquivo. Quem decide se o PUT sai é o status
 * REMOTO, também em campanha com marcador local de agendamento (#16856: suspensa
 * e devolvida a rascunho no painel): na fila ou enviada só avisa, porque mexer em
 * envio na fila é decisão do operador (#4935).
 *
 * Sem `force`, rascunho ajustado no painel não é regravado (#16856): o HTML
 * remoto é comparado com o último gravado (`htmlCompareHash`) ou, sem registro,
 * com o local. Registro só com `htmlHash` não tem como ser conferido e é regravado.
 *
 * Falha de uma campanha não para as outras; no fim lança listando as pendentes.
 * Campanha com status local `scheduled` nunca fica pendente (o `--schedule` a
 * pula, então não bloqueia as demais): só avisa.
 */
export async function pushRelinkedHtmlToDrafts(
  campaigns: readonly DraftHtmlCampaign[],
  html: string,
  deps: {
    /** GET da campanha: status remoto e HTML gravado, numa chamada só. */
    getCampaign: (campaignId: number) => Promise<{ status: string; htmlContent?: string }>;
    putHtml: (campaignId: number) => Promise<unknown>;
    persist: () => void;
    log: (m: string) => void;
  },
  opts: {
    force?: boolean;
    /** Esta execução manda o e-mail de teste depois: não pedir `--send-test`. */
    willSendTest?: boolean;
  } = {},
): Promise<void> {
  const hash = campaignHtmlHash(html);
  const pending: string[] = [];
  let rewritten = 0;
  for (const c of campaigns) {
    if (c.campaignId === undefined) continue;
    if (!opts.force && c.htmlHash === hash) continue;
    const id = `${c.key} (campanha #${c.campaignId})`;
    const locallyScheduled = c.status === "scheduled";
    const problem = (msg: string) => {
      if (locallyScheduled) deps.log(`ATENCAO: ${id} marcada como agendada, html NÃO regravado: ${msg} (#16856).`);
      else pending.push(`${id}: ${msg}`);
    };
    try {
      const remote = await deps.getCampaign(c.campaignId);
      if (QUEUED_OR_GONE.has(remote.status)) {
        deps.log(
          `ATENCAO: ${id} já agendada ou enviada, html NÃO regravado e pode estar com o anterior ao relink; ` +
            `se ainda não saiu, suspenda e reaplique o HTML (#16289).`,
        );
        continue;
      }
      if (remote.status !== "draft") {
        problem(`status "${remote.status}" na Brevo, volte para rascunho`);
        continue;
      }
      if (!opts.force && (c.htmlHash === undefined || c.htmlCompareHash !== undefined)) {
        if (remote.htmlContent === undefined) {
          problem("a Brevo não devolveu o htmlContent para conferir ajuste do painel; use --update-html para sobrescrever");
          continue;
        }
        const remoteHash = campaignHtmlCompareHash(remote.htmlContent);
        // Remoto já igual ao local: nada a gravar. Diferença só de utm_* segue para o PUT.
        if (describeHtmlDivergence(lf(html), lf(remote.htmlContent)) === null) {
          markHtmlWritten(c, html);
          deps.persist();
          continue;
        }
        if (remoteHash !== (c.htmlCompareHash ?? campaignHtmlCompareHash(html))) {
          problem(
            "o HTML na Brevo não é o que este repo gravou (pode ser ajuste feito no painel); " +
              "confira no painel e use --update-html para sobrescrever",
          );
          continue;
        }
      }
      await deps.putHtml(c.campaignId);
      markHtmlWritten(c, html);
      deps.persist();
      rewritten++;
      deps.log(`✓ ${c.key} html regravado (campanha #${c.campaignId})`);
      if (locallyScheduled) {
        deps.log(
          `ATENCAO: ${id} voltou a rascunho na Brevo mas segue marcada como agendada no registro local; ` +
            `--schedule a pula, reagende à mão (#16856).`,
        );
      }
    } catch (e) {
      problem((e as Error).message);
    }
  }

  const lastTest = campaigns
    .filter((c) => c.testSentAt)
    .sort((a, b) => a.testSentAt!.localeCompare(b.testSentAt!))
    .at(-1);
  if (!opts.willSendTest) {
    if (lastTest && lastTest.testHtmlHash !== hash) {
      deps.log(`ATENCAO: o HTML mudou depois do último e-mail de teste (${lastTest.testSentAt}); rode --send-test antes de agendar (#16289).`);
    } else if (!lastTest && rewritten > 0) {
      deps.log(`ATENCAO: sem registro de e-mail de teste com o HTML regravado; confira com --send-test (#16289).`);
    }
  }

  if (pending.length) {
    throw new Error(
      `${pending.length} rascunho(s) sem o HTML atual; nada foi enviado nem agendado nesta execução (#16289):\n  ${pending.join("\n  ")}`,
    );
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function main(argv: string[] = process.argv.slice(2)): void {
  const args = parseArgs(argv);
  const CYCLE = String(args.cycle ?? "2606-07");
  const ROOT = process.cwd();
  const MDIR = resolve(ROOT, "data/monthly", CYCLE);
  const IN = String(args.in ?? resolve(MDIR, "_internal/cta-ab/envio9-a.html"));
  const OUT = String(args.out ?? resolve(MDIR, "_internal/relink-diaria.html"));

  const r = relinkMonthlyEditionHtml(
    readFileSync(IN, "utf8"),
    MDIR,
    ROOT,
    args.campaign ? String(args.campaign) : undefined,
  );
  const ambiguous = r.ambiguous;
  writeFileSync(OUT, r.html, "utf8");
  // #16198: relink zerado vira aviso em stderr (stdout e exit code seguem como estavam).
  const health = relinkHealthWarning(r, r.resolverNotes);
  if (health) console.error(`aviso: ${health}`);

  console.log(`entrada : ${IN}`);
  console.log(`saída   : ${OUT}`);
  console.log(`campaign: ${r.campaign}\n`);
  console.log(`destaques reescritos para a edição diária: ${r.relinked}`);
  for (const l of r.log) console.log(l);
  console.log(`\nmantidos na fonte original: ${r.servico} (Use Melhor / Radar)${r.naoMapeado ? ` + ${r.naoMapeado} sem mapeamento` : ""}`);
  for (const s of r.skipped) console.log(`  ${s}`);
  console.log(`\ndiaria.beehiiv.com → diar.ia.br          : ${r.beehiivNormalizados} ocorrências`);
  console.log(`poll.diaria.workers.dev → eia.diar.ia.br : ${r.pollNormalizados} ocorrências`);
  console.log(`sufixo -cta-a/-cta-b removido do campaign: ${r.ctaSuffixRemovidos} ocorrências`);

  if (ambiguous.length) {
    console.log(`\n⚠️  ${ambiguous.length} URL(s) aparecem em MAIS DE UMA edição — o relink usou a primeira; confira se é a citada no texto:`);
    for (const a of ambiguous) console.log(`  ${a.url.slice(0, 80)}  → edições ${a.editions.join(", ")} (usada: ${a.editions[0]})`);
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "monthly-relink-to-diaria.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) main();
