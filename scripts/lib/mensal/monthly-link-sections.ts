/**
 * monthly-link-sections.ts (#4184)
 *
 * Parser de `data/monthly/{ciclo}/prioritized.md` pra extrair, por seção
 * editorial, quais URLs apareceram nela — fonte que alimenta a coluna
 * "Seção" nas tabelas de link do dashboard Clarice
 * (`scripts/lib/shared/brevo-dashboard-render-links.ts`).
 *
 * Formato real (conferido nos 4 ciclos existentes em `data/monthly/` —
 * correção feita na 2ª rodada da #4184 depois de generalizar errado a partir
 * de 1 arquivo só):
 *
 *   2603-04: Destaques, Lançamentos, Pesquisas, Outras Notícias
 *   2604-05: Destaques, Outras Notícias
 *   2605-06: Destaques, Use Melhor, Radar
 *   2606-07: Destaques, Use Melhor, Radar
 *
 * `## Use Melhor`/`## Radar` foram introduzidas junto com o pool ranqueado
 * por cliques (#1901/#1902) — ciclos anteriores usavam o pool de
 * standalones antigo (`## Lançamentos`/`## Pesquisas`/`## Outras
 * Notícias`/`## Warnings`). As 3 primeiras são seções LEGÍTIMAS com links
 * próprios (reconhecidas abaixo com rótulo próprio, nunca fundidas em Use
 * Melhor/Radar); `## Warnings` é nota do analista em prosa, sem lista de
 * link estruturada — não é uma seção reconhecida por este parser.
 * `parsePrioritizedSections` trata seção ausente como "zero URLs daquela
 * seção" — nunca erro; retroatividade PARCIAL (cada ciclo só emite as
 * seções que de fato tinha) é o comportamento correto, não um bug do parser.
 *
 * Duas camadas deliberadas:
 *   - `parsePrioritizedSections` — PURA, recebe o markdown já lido (texto),
 *     nunca toca disco. Testável direto com fixture embutida no teste.
 *   - `buildLinkSectionMap` — PURA, resolve cada URL bruta pro rótulo de
 *     CONTEÚDO via `classifyLinkContent` (#4053) e agrupa content→seções[].
 *     Não é dever de `link-content.ts` (que fica livre de parsing de
 *     markdown/I/O, ver header daquele módulo) nem de `link-section.ts`
 *     (que só resolve/formata um mapa JÁ pronto) — mora aqui porque é
 *     específico do artefato mensal `prioritized.md`.
 *   - `loadLinkSectionMapForCycle` — único ponto de I/O (lê o arquivo via
 *     `monthlyDir`). Fail-soft: arquivo ausente, ciclo sem `prioritized.md`,
 *     ou `data/` inacessível (sessão cloud sem o junction do Google Drive, #2643)
 *     retornam `null`, nunca lançam.
 *
 * #4198: `parsePrioritizedUrlTitles`/`buildLinkTitleMap` espelham a camada
 * acima (mesmo `splitRecognizedSectionBodies`), mas para o TÍTULO editorial
 * de cada item (o texto entre o prefixo `[tag]`/data opcional e a URL, ex:
 * "Como ter acesso à Alexa+" na linha `- 260630 — Como ter acesso à Alexa+
 * — https://link.amazon/B0249coGp (5 cliques)`). Motivação: URLs opacas
 * (encurtadores, links de produto sem slug) caem no fallback de
 * `classifyLinkContent` (regra 4) e produzem rótulos ilegíveis (ex:
 * "B0249coGp (link.amazon)") nas tabelas "Links mais clicados" do dashboard
 * — o título editorial já existe em `prioritized.md` e é mais legível.
 * `buildLinkTitleMap` usa `classifyLinkContent(url)` SEM título pra computar
 * a CHAVE (mesmo cálculo independente que `render-links.ts` faz sobre as
 * URLs de clique da Brevo) — preserva a MESMA chave de agrupamento/seção já
 * em uso, o título é só um valor adicional consultado pela camada de render
 * na hora de EXIBIR o conteúdo (nunca na hora de agrupar). `loadLinkTitleMapForCycle`
 * (logo após `buildLinkTitleMap` abaixo) espelha `loadLinkSectionMapForCycle`
 * — mesmo I/O único, mesmo fail-soft — e alimenta o wiring KV/Studio
 * (`scripts/push-link-titles-kv.ts`, `brevo-api.ts::readLinkTitlesByCycle`,
 * `dashboard-clarice.ts::buildLinkTitlesByCycleLocal`).
 */

import { readFileSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { monthlyDir } from "./monthly-paths.ts";
import { classifyLinkContent } from "../shared/brevo-link-content.ts";
// #4405: reusa a resolução de relink (não recalcula slug) pra mapear a URL
// RELINKADA de cada Destaque — ver buildRelinkedContentAliases abaixo.
import { buildUrlToEdition, loadEditionUrlResolver, normUrl } from "../../monthly-relink-to-diaria.ts";
import type { LinkSectionName, LinkSectionMap } from "../dashboard-kv-types.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** As 6 seções reconhecidas + o texto (normalizado: minúsculas, sem sufixo
 * parentético) do cabeçalho `##` correspondente no `prioritized.md`. Inclui
 * as 3 seções do pool ATUAL (ranqueado por cliques, #1901/#1902) e as 3 do
 * pool LEGADO (`2603-04`/`2604-05`, standalones sem ranking) — nomes
 * distintos, nunca fundidos entre si (cada um vira seu próprio rótulo na
 * coluna "Seção", refletindo o que a edição de fato tinha). */
const SECTION_HEADER_NAMES: Record<LinkSectionName, string> = {
  destaques: "destaques",
  "use-melhor": "use melhor",
  radar: "radar",
  lancamentos: "lançamentos",
  pesquisas: "pesquisas",
  "outras-noticias": "outras notícias",
};

/**
 * Normaliza um texto de cabeçalho `##` pra comparação: remove um sufixo
 * parentético final (ex: `2604-05` tem literalmente `## Outras Notícias (8
 * destaques standalone)` — o "(8 destaques standalone)" não faz parte do
 * NOME da seção, só uma contagem incidental daquele mês), trim, minúsculas.
 * Sem isso, essa seção inteira seria perdida (o parser não reconheceria o
 * cabeçalho e todos os links de "Outras Notícias" daquele ciclo cairiam
 * silenciosamente fora do mapa).
 */
function normalizeHeaderText(headerText: string): string {
  return headerText.replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase();
}

function matchSectionName(headerText: string): LinkSectionName | null {
  const norm = normalizeHeaderText(headerText);
  for (const [section, name] of Object.entries(SECTION_HEADER_NAMES) as Array<[LinkSectionName, string]>) {
    if (norm === name) return section;
  }
  return null;
}

/** Extrai todas as URLs http(s) cruas de um bloco de texto, na ordem em que
 * aparecem. Convenção do `prioritized.md`: cada linha de item termina em
 * `— https://...` ou `— https://... (N cliques)` — a URL é sempre o último
 * token não-parêntese da linha. `[^\s)]+` já exclui o `(N cliques)` final;
 * pontuação de trailing residual (`.`, `,`, `;`) é removida por segurança. */
function extractUrls(body: string): string[] {
  const urls: string[] = [];
  const re = /https?:\/\/[^\s)]+/g;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    urls.push(m[0].replace(/[.,;]+$/, ""));
  }
  return urls;
}

/**
 * #4198: extrai `{url, title}` de UMA linha de item. Convenção do
 * `prioritized.md` (ver exemplos no header do módulo): `- [tag opcional]
 * AAMMDD-opcional — TÍTULO — URL [(N cliques)]` — tag/data são cada um
 * opcional (o pool Use Melhor não tem nenhum dos dois). `title` só é
 * populado quando a linha de fato separa TÍTULO de URL por ` — ` (em dash);
 * caso contrário (linha de prosa, sem esse padrão) retorna `title:
 * undefined` — nunca lança, nunca inventa título.
 */
function extractUrlTitleFromLine(line: string): { url: string; title: string | undefined } | null {
  const m = /https?:\/\/[^\s)]+/.exec(line);
  if (!m) return null;
  const url = m[0].replace(/[.,;]+$/, "");
  const before = line.slice(0, m.index);
  const dashBeforeUrl = /—\s*$/.exec(before);
  if (!dashBeforeUrl) return { url, title: undefined };

  let prefixAndTitle = before.slice(0, dashBeforeUrl.index).trim();
  prefixAndTitle = prefixAndTitle.replace(/^-\s+/, ""); // marcador de lista "- "
  prefixAndTitle = prefixAndTitle.replace(/^\[[^\]]*\]\s*/, ""); // tag "[algo] "
  prefixAndTitle = prefixAndTitle.replace(/^\d{6}\s*/, ""); // data "AAMMDD "
  prefixAndTitle = prefixAndTitle.replace(/^—\s*/, "").trim(); // separador remanescente

  return { url, title: prefixAndTitle || undefined };
}

/** Mesmo par {url, title} de `extractUrlTitleFromLine`, aplicado a cada
 * linha de um bloco de texto (corpo de uma seção). Linhas sem URL são
 * ignoradas silenciosamente (prosa, cabeçalhos internos, linhas em branco). */
function extractUrlTitlesFromBody(body: string): Array<{ url: string; title: string | undefined }> {
  const out: Array<{ url: string; title: string | undefined }> = [];
  for (const line of body.split("\n")) {
    const pair = extractUrlTitleFromLine(line);
    if (pair) out.push(pair);
  }
  return out;
}

/**
 * Localiza os cabeçalhos `## Nome` de nível 2 RECONHECIDOS (ver
 * `SECTION_HEADER_NAMES`) e devolve, na ordem em que aparecem, o corpo de
 * cada um — do fim do cabeçalho até o próximo `## ` (qualquer nome) ou fim
 * do arquivo. Compartilhado por `parsePrioritizedSections` (só-URLs) e
 * `parsePrioritizedUrlTitles` (#4198, URL+título) — mesma fatia de texto,
 * dois extratores diferentes sobre ela.
 */
function splitRecognizedSectionBodies(markdown: string): Array<{ section: LinkSectionName; body: string }> {
  const headerRe = /^##[ \t]+(.+?)[ \t]*$/gm;
  const headers: Array<{ name: string; bodyStart: number; headerStart: number }> = [];
  for (let m = headerRe.exec(markdown); m; m = headerRe.exec(markdown)) {
    headers.push({ name: m[1].trim(), headerStart: m.index, bodyStart: m.index + m[0].length });
  }

  const out: Array<{ section: LinkSectionName; body: string }> = [];
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i];
    const sectionName = matchSectionName(h.name);
    if (!sectionName) continue;
    const bodyEnd = i + 1 < headers.length ? headers[i + 1].headerStart : markdown.length;
    out.push({ section: sectionName, body: markdown.slice(h.bodyStart, bodyEnd) });
  }
  return out;
}

/**
 * Extrai, por seção reconhecida, as URLs cruas encontradas no corpo daquela
 * seção — do `## Header` até o próximo `## ` (qualquer nome) ou fim do
 * arquivo. Uma mesma URL pode aparecer em mais de uma seção (ex: mesmo link
 * citado no Radar E num destaque, #4184) — merge/precedência ficam a cargo
 * do caller (`buildLinkSectionMap` abaixo, ou a resolução de exibição em
 * `workers/brevo-dashboard/src/link-section.ts`).
 *
 * Pura, nunca lança — markdown malformado/seção ausente só resulta em menos
 * entradas (array vazio para a seção não encontrada).
 */
export function parsePrioritizedSections(markdown: string): Record<LinkSectionName, string[]> {
  const result: Record<LinkSectionName, string[]> = {
    destaques: [],
    "use-melhor": [],
    radar: [],
    lancamentos: [],
    pesquisas: [],
    "outras-noticias": [],
  };

  for (const { section, body } of splitRecognizedSectionBodies(markdown)) {
    result[section].push(...extractUrls(body));
  }

  return result;
}

/**
 * Resolve cada URL bruta (agrupada por seção, saída de `parsePrioritizedSections`)
 * pro rótulo de CONTEÚDO via `classifyLinkContent` (#4053) e monta o
 * `LinkSectionMap` final (content → seções onde apareceu). Pura — não faz
 * I/O, não conhece `prioritized.md` diretamente (recebe já parseado).
 */
export function buildLinkSectionMap(
  rawSections: Record<LinkSectionName, string[]>,
): LinkSectionMap {
  const merged = new Map<string, Set<LinkSectionName>>();
  for (const [section, urls] of Object.entries(rawSections) as Array<[LinkSectionName, string[]]>) {
    for (const url of urls) {
      const { content } = classifyLinkContent(url);
      let set = merged.get(content);
      if (!set) {
        set = new Set();
        merged.set(content, set);
      }
      set.add(section);
    }
  }
  const out: LinkSectionMap = {};
  for (const [content, set] of merged) out[content] = [...set];
  return out;
}

/**
 * #4405: resolve, para cada URL de Destaque, a URL RELINKADA correspondente
 * (`https://diar.ia.br/p/{slug}`, sem query — a chave de conteúdo descarta
 * `utm_term`/`utm_campaign`, então não precisa do slug exato do relink real,
 * só da URL base) — sem isso, o clique real (na edição diária) nunca bate a
 * chave de conteúdo da URL de FONTE que o `prioritized.md` guarda, e
 * Destaques (a seção mais clicada) nunca aparece na coluna Seção (achado
 * #4405, RC2). Reusa a MESMA resolução do relink real (`buildUrlToEdition` +
 * `makeEditionUrlResolver`, ambas puras, de `monthly-relink-to-diaria.ts` —
 * não recalcula slug/âncora).
 *
 * I/O: lê `{monthlyDirPath}/_internal/raw-destaques.json` (por ciclo), o
 * registro da página publicada de cada edição
 * (`{root}/data/editions/.../_internal/site-page-published.json`, #16183) e,
 * de fallback, `{root}/data/beehiiv-cache/posts/index.json` (cache local do
 * drain do Beehiiv, não é fetch de rede). `root` (default `REPO_ROOT`, o mesmo
 * default de `relinkMonthlyEditionHtml` em `monthly-relink-to-diaria.ts`,
 * que essa função reusa) é injetável só pra teste — permite um `root`
 * temporário (`mkdtempSync`) com um `index.json` fixture, sem tocar o
 * `data/` real do repo (mesma convenção já usada em
 * `test/monthly-relink-truncate-share-4048-4050.test.ts`).
 *
 * Fail-soft em 2 níveis DISTINTOS (achado do review, #4405):
 *   - Arquivo AUSENTE (ciclo sem `raw-destaques.json` ainda, ou clone sem o
 *     cache do Beehiiv) → Map vazio, SILENCIOSO — esperado, não é bug. O
 *     índice da Beehiiv ausente já não zera nada (#16183): a URL vem do
 *     registro da página publicada. Índice PRESENTE mas quebrado, ou registro
 *     de página ilegível, também NÃO zera mais o mapa (usa a outra fonte), mas
 *     avisa com `console.warn`.
 *   - Arquivo PRESENTE mas quebrado (JSON malformado, schema mudou,
 *     `raw.destaques`/`idx` não é o shape esperado) → Map vazio TAMBÉM (o
 *     mapa de seção original, sem os aliases, segue funcionando), mas com
 *     `console.warn` — esse caso é indistinguível de "arquivo ausente" pro
 *     resultado, mas NÃO é esperado, e sem o warn o RC2 volta a se
 *     manifestar (Destaques sem seção) de um jeito silencioso e
 *     indistinguível de "ciclo ainda não processado". `console.warn` (não
 *     `run-log.ts`/`logEvent`) de propósito: esta função roda durante
 *     RENDER (Studio, em memória), inclusive em teste — `logEvent` faz
 *     `mkdirSync` incondicional em `data/`, o que criaria a pasta durante
 *     `node --test` (mesma race contra `exec-mode.ts` que os outros testes
 *     deste módulo evitam de propósito, ver docstring do arquivo de teste).
 */
export function buildRelinkedContentAliases(
  destaquesUrls: readonly string[],
  monthlyDirPath: string,
  root: string = REPO_ROOT,
): Map<string, string> {
  const aliases = new Map<string, string>();
  const rawPath = join(monthlyDirPath, "_internal", "raw-destaques.json");
  // #16183: o índice da Beehiiv ausente não é mais motivo para sair — a URL da
  // edição vem do registro da página publicada; o índice é só fallback.
  if (!existsSync(rawPath)) return aliases; // ausência esperada, silenciosa

  try {
    const raw = JSON.parse(readFileSync(rawPath, "utf-8"));
    const { urlToEdition, editionToPostId, ambiguous } = buildUrlToEdition(raw.destaques ?? []);
    // #4405 (achado do review): `ambiguous` já existia (PR #4066) pra sinalizar
    // quando a MESMA URL de fonte aparece em Destaques de 2 edições diárias
    // diferentes (o pick da 1ª ocorrência é arbitrário) — descartar esse sinal
    // aqui reintroduziria silenciosamente o problema que o #4066 tornou
    // visível. Mesmo padrão de warning do CLI (`monthly-relink-to-diaria.ts main()`).
    if (ambiguous.length > 0) {
      console.warn(
        `[monthly-link-sections] ${ambiguous.length} URL(s) de Destaque em mais de uma edição — alias de relink usou a 1ª ocorrência (pode apontar pra edição errada): ${ambiguous.map((a) => a.url).join(", ")}`,
      );
    }
    const { editionUrl, notes } = loadEditionUrlResolver(root, editionToPostId);

    for (const url of destaquesUrls) {
      const edition = urlToEdition.get(normUrl(url));
      const base = edition ? editionUrl(edition) : null;
      if (base) aliases.set(url, base);
    }
    // #16183: índice quebrado / registro de página ilegível não zeram mais o
    // mapa, mas continuam sinalizados. Depois do loop porque o registro da
    // página só é lido ao resolver cada edição.
    for (const n of notes) console.warn(`[monthly-link-sections] ${n} — alias de relink (RC2) segue com a outra fonte`);
  } catch (err) {
    // arquivo PRESENTE mas quebrado — inesperado, sinaliza (ver docstring acima).
    console.warn(
      `[monthly-link-sections] falha lendo raw-destaques.json em ${monthlyDirPath} — alias de relink (RC2) fica sem efeito pra este ciclo: ${String(err)}`,
    );
    return new Map();
  }
  return aliases;
}

/**
 * #4405: aplica um mapa de aliases (URL de fonte → URL relinkada) num mapa
 * CONTEÚDO→valor já construído — para cada alias cuja URL de FONTE já tem
 * entrada conhecida, registra o MESMO valor sob a chave de conteúdo da URL
 * relinkada (nunca sobrescreve uma entrada própria já existente — defensivo,
 * não deveria colidir na prática). Pura — recebe o mapa de aliases já
 * resolvido (`buildRelinkedContentAliases`, que é quem faz I/O). Genérica
 * (`LinkSectionMap` e `Record<string,string>` de título têm o mesmo formato
 * de aplicação, só o tipo do valor difere) — usada pelos 2 wrappers
 * exportados abaixo.
 */
function applyContentAliases<V>(
  map: Record<string, V>,
  aliases: ReadonlyMap<string, string>,
): Record<string, V> {
  const out = { ...map };
  for (const [sourceUrl, relinkedUrl] of aliases) {
    const sourceContent = classifyLinkContent(sourceUrl).content;
    const relinkedContent = classifyLinkContent(relinkedUrl).content;
    if (out[sourceContent] !== undefined && out[relinkedContent] === undefined) {
      out[relinkedContent] = out[sourceContent];
    }
  }
  return out;
}

/** #4405: `applyContentAliases` especializado pro `LinkSectionMap` (coluna Seção). */
export function applyRelinkedContentAliases(
  map: LinkSectionMap,
  aliases: ReadonlyMap<string, string>,
): LinkSectionMap {
  return applyContentAliases(map, aliases);
}

/** #4405: `applyContentAliases` especializado pro mapa de título (#4198). */
export function applyRelinkedTitleAliases(
  map: Record<string, string>,
  aliases: ReadonlyMap<string, string>,
): Record<string, string> {
  return applyContentAliases(map, aliases);
}

/**
 * Carrega e parseia `data/monthly/{ciclo}/prioritized.md`, já resolvido pro
 * `LinkSectionMap` final (content → seções), COM os aliases de relink dos
 * Destaques aplicados (#4405, `buildRelinkedContentAliases`). Fail-soft:
 * ciclo sem `prioritized.md` (ex: edição em andamento, ou `data/` inacessível
 * — sessão cloud sem o junction do Google Drive, #2643) retorna `null`, nunca lança.
 *
 * `allowLegacyFallback: false` — o ciclo aqui SEMPRE vem no formato novo
 * `{conteúdo}-{envio}` (extraído de `extractMonthlyCycleCandidate`/
 * `resolveCampaignCycle`, ver `sections-core.ts::collectMonthlyLinkCycles`),
 * então não faz sentido cair pro diretório legado `YYMM`.
 */
export function loadLinkSectionMapForCycle(cycle: string): LinkSectionMap | null {
  try {
    const dir = monthlyDir(cycle, { allowLegacyFallback: false });
    const path = join(dir, "prioritized.md");
    if (!existsSync(path)) return null;
    const markdown = readFileSync(path, "utf-8");
    const rawSections = parsePrioritizedSections(markdown);
    const map = buildLinkSectionMap(rawSections);
    const aliases = buildRelinkedContentAliases(rawSections.destaques, dir);
    return applyRelinkedContentAliases(map, aliases);
  } catch {
    return null;
  }
}

// ─── #4198: título editorial por conteúdo (rótulo legível pra URLs opacas) ──

/**
 * Extrai `{url, title}` de TODAS as seções reconhecidas do `prioritized.md`,
 * na ordem em que aparecem — mesma fatia de texto de `parsePrioritizedSections`
 * (via `splitRecognizedSectionBodies`), extrator diferente (URL+título em vez
 * de só URL). `title` é `undefined` quando a linha não separa título de URL
 * por ` — ` (nunca lança). Pura, não faz I/O.
 */
export function parsePrioritizedUrlTitles(markdown: string): Array<{ url: string; title: string | undefined }> {
  const out: Array<{ url: string; title: string | undefined }> = [];
  for (const { body } of splitRecognizedSectionBodies(markdown)) {
    out.push(...extractUrlTitlesFromBody(body));
  }
  return out;
}

/**
 * Resolve cada `{url, title}` (saída de `parsePrioritizedUrlTitles`) pro
 * mapa CONTEÚDO→TÍTULO. A chave é `classifyLinkContent(url).content` SEM
 * título (#4198) — o mesmo cálculo independente que `render-links.ts` faz
 * sobre as URLs de clique da Brevo, preservando a chave de
 * agrupamento/seção já em uso por `buildLinkSectionMap`/`lookupLinkSectionCell`
 * (#4184) — o título é só um valor adicional, nunca entra na chave. Itens
 * sem título extraído não entram no mapa (ausência de chave == "sem título
 * conhecido", o sinal pra `classifyLinkContent` cair no rótulo atual). Pura
 * — não faz I/O, não conhece `prioritized.md` diretamente (recebe já
 * parseado). Quando o mesmo conteúdo base aparece mais de uma vez com
 * títulos diferentes (raro — ex: o mesmo link citado 2x com fiação de texto
 * diferente), o PRIMEIRO título encontrado (ordem de leitura do markdown)
 * vence — determinístico.
 */
export function buildLinkTitleMap(
  urlTitles: Array<{ url: string; title: string | undefined }>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { url, title } of urlTitles) {
    if (!title) continue;
    const { content } = classifyLinkContent(url);
    if (!(content in out)) out[content] = title;
  }
  return out;
}

/**
 * Carrega e parseia `data/monthly/{ciclo}/prioritized.md`, já resolvido pro
 * mapa CONTEÚDO→TÍTULO final (#4198) — espelha `loadLinkSectionMapForCycle`
 * acima exatamente (mesmo try/catch-null, mesmo `monthlyDir(cycle, {
 * allowLegacyFallback: false })`). Fail-soft: ciclo sem `prioritized.md` (ex:
 * edição em andamento, ou `data/` inacessível — sessão cloud sem o junction
 * Google Drive, #2643) retorna `null`, nunca lança. Consumida pelo wiring
 * KV/Studio (`scripts/push-link-titles-kv.ts`, `workers/brevo-dashboard/src/brevo-api.ts::readLinkTitlesByCycle`,
 * `scripts/studio-ui/dashboard-clarice.ts::buildLinkTitlesByCycleLocal`).
 *
 * `baseDir` (#6222) — override de teste: quando fornecido, resolve
 * `{baseDir}/{cycle}/prioritized.md` diretamente em vez de `monthlyDir()`
 * (que sempre aponta pra `data/monthly/` real). Sem isto, testar o caminho
 * "existe prioritized.md com título real" exigiria escrever em `data/`
 * real — arriscado em paralelo com outra sessão, e impossível num worktree
 * sem o junction do Google Drive. Default `undefined` preserva o comportamento de
 * produção (nenhum call site existente passa este argumento).
 */
export function loadLinkTitleMapForCycle(cycle: string, baseDir?: string): Record<string, string> | null {
  try {
    const dir = baseDir !== undefined ? resolve(baseDir, cycle) : monthlyDir(cycle, { allowLegacyFallback: false });
    const path = join(dir, "prioritized.md");
    if (!existsSync(path)) return null;
    const markdown = readFileSync(path, "utf-8");
    const map = buildLinkTitleMap(parsePrioritizedUrlTitles(markdown));
    // #4405: mesmo alias de relink de loadLinkSectionMapForCycle — o título
    // editorial segue disponível sob a chave de conteúdo relinkada.
    const destaquesUrls = parsePrioritizedSections(markdown).destaques;
    const aliases = buildRelinkedContentAliases(destaquesUrls, dir);
    return applyRelinkedTitleAliases(map, aliases);
  } catch {
    return null;
  }
}
