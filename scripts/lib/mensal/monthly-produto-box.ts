/**
 * scripts/lib/mensal/monthly-produto-box.ts (#14703)
 *
 * Box de PRODUTO NOSSO entre o D2 e o D3 da edição mensal (Clarice News).
 * Pedido do editor (03/12/2026): o espaço que era do `**CADASTRO**` (#12040,
 * convite para a diária) passa a vender sempre um produto da diar.ia.br
 * (Conteúdo Autêntico, Manual de Bolso, cursos...), escolhido por ciclo.
 *
 * - O produto do ciclo é um snippet em `data/snippets/`, apontado por
 *   `platform.config.json` → `monthly_produto_box.snippet`. Trocar de produto
 *   é trocar essa chave (e o snippet), nunca reescrever o draft à mão.
 * - O box sai com o label `**DIVULGAÇÃO**` (kind `divulgacao` do render: kicker
 *   "Divulgação", botão do `→`). O canal dos apoiadores já corta esse label
 *   (`isApoiadoresExcludedBox`).
 * - O convite à diária (CADASTRO) sai do slot: segue no APRESENTAÇÃO e no PARA
 *   ENCERRAR, que já têm o link de cadastro. Draft com `**CADASTRO**` no slot
 *   tem o box trocado pelo de produto.
 * - Cupom com validade: header `expires: AAAA-MM-DD` do snippet (mesma
 *   convenção das caixas da diária, #10174), mais `cupom:` e `preco:`
 *   opcionais. A validade é comparada com a data de ENVIO do ciclo
 *   (`monthly_send_schedule`); vencer antes do envio vira aviso no gate 4.
 *
 * Puro: sem I/O. A CLI é `scripts/monthly-produto-box.ts`; o gate mecânico
 * (box ausente ou link sem destino = FATAL) mora em `lint-monthly-draft.ts`.
 */

import { isSectionLabel } from "./monthly-render.ts";
import { parseBoxHeaderField, stripHeaderBlock, evaluateSnippetExpiry, type SnippetExpiry } from "../shared/snippet-header.ts";

/** Label do box de produto no draft. */
export const PRODUTO_BOX_LABEL = "DIVULGAÇÃO";

/** Linha de label do box, em negrito (#2794: label sem negrito não vira seção). */
export const PRODUTO_BOX_LABEL_LINE = `**${PRODUTO_BOX_LABEL}**`;

/** Registro do passo em `data/monthly/{ciclo}/_internal/` (lido pelo lint). */
export const PRODUTO_BOX_RECORD = "produto-box.json";

/**
 * #16174: texto do box que está no `cloudflare-preview.html` gravado, em
 * `_internal/`. Escrito pelo preview a cada render aprovado; é o que a troca
 * automática desconta (o draft pode já ter outro box). Ciclo sem o arquivo
 * segue deduzindo pelo draft.
 */
export const PRODUTO_BOX_RENDERED = "produto-box-rendered.json";

/** Chave de topo do `platform.config.json` que aponta o snippet do ciclo. */
export const PRODUTO_BOX_CONFIG_KEY = "monthly_produto_box";

const DIVULGACAO_LABEL_RE = /^DIVULGA[ÇC][ÃA]O$/i;
const CADASTRO_LABEL_RE = /^CADASTRO$/i;
const D2_LINE_RE = /^\*{0,2}DESTAQUE\s+2\b/m;
const D3_LINE_RE = /^\*{0,2}DESTAQUE\s+3\b/m;
const SEPARATOR_RE = /\n---[ \t]*\n/;

/** Label normalizado da 1ª linha não vazia de um trecho (sem `*`, trim). */
function firstLabel(part: string): string {
  const line = part.split("\n").find((l) => l.trim()) ?? "";
  return line.replace(/\*/g, "").trim();
}

/** Uma janela da agenda de boxes (#14962): `snippet` vale até `until`, inclusive. */
export interface ProdutoBoxScheduleEntry {
  snippet: string;
  /** Último dia (`AAAA-MM-DD`, BRT) em que este snippet é o box do ciclo. */
  until: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function nonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/**
 * Agenda de `monthly_produto_box.schedule` (#14962): entradas `{snippet,
 * until}` válidas, na ordem do config. Entrada malformada (sem snippet ou com
 * `until` fora de `AAAA-MM-DD`) é ignorada. Nunca lança.
 */
export function resolveProdutoBoxSchedule(config: unknown): ProdutoBoxScheduleEntry[] {
  if (!config || typeof config !== "object") return [];
  const entry = (config as Record<string, unknown>)[PRODUTO_BOX_CONFIG_KEY];
  if (!entry || typeof entry !== "object") return [];
  const schedule = (entry as Record<string, unknown>).schedule;
  if (!Array.isArray(schedule)) return [];
  const out: ProdutoBoxScheduleEntry[] = [];
  for (const item of schedule) {
    if (!item || typeof item !== "object") continue;
    const snippet = nonEmptyString((item as Record<string, unknown>).snippet);
    const until = nonEmptyString((item as Record<string, unknown>).until);
    if (snippet && until && ISO_DATE_RE.test(until)) out.push({ snippet, until });
  }
  return out;
}

/**
 * Nome do snippet do box de produto em `platform.config.json`, ou `null` se a
 * chave faltar ou vier vazia/não-string. Nunca lança.
 *
 * #14962: com `onIsoDate` (`AAAA-MM-DD`), a 1ª entrada de
 * `monthly_produto_box.schedule` com `until >= onIsoDate` vence; sem entrada
 * vigente, vale `snippet` (o box padrão do ciclo). Sem data, a agenda é
 * ignorada. Ex.: quiz até 17/12, depois NEWS65.
 */
export function resolveProdutoBoxSnippetName(config: unknown, onIsoDate?: string): string | null {
  if (!config || typeof config !== "object") return null;
  if (onIsoDate && ISO_DATE_RE.test(onIsoDate)) {
    const current = resolveProdutoBoxSchedule(config).find((e) => e.until >= onIsoDate);
    if (current) return current.snippet;
  }
  const entry = (config as Record<string, unknown>)[PRODUTO_BOX_CONFIG_KEY];
  if (!entry || typeof entry !== "object") return null;
  return nonEmptyString((entry as Record<string, unknown>).snippet);
}

/**
 * `utm_source` que o box de produto leva na mensal (#14962): o valor de
 * `monthly_produto_box.utm_source`, ou `null` (links ficam como no snippet).
 */
export function resolveProdutoBoxUtmSource(config: unknown): string | null {
  if (!config || typeof config !== "object") return null;
  const entry = (config as Record<string, unknown>)[PRODUTO_BOX_CONFIG_KEY];
  if (!entry || typeof entry !== "object") return null;
  const v = nonEmptyString((entry as Record<string, unknown>).utm_source);
  return v && /^[a-z0-9_-]+$/i.test(v) ? v : null;
}

/**
 * Troca o valor de `utm_source` nos links markdown do box que JÁ têm o
 * parâmetro (#14962: o snippet do quiz nasceu com `utm_source=diaria`, para a
 * diária; na Clarice News vai `utm_source=clarice`). Link sem `utm_source`
 * (checkout da Hotmart) fica intocado: acrescentar UTM num link de terceiro
 * pode quebrar o destino.
 */
export function applyProdutoBoxUtmSource(body: string, utmSource: string | null): string {
  if (!utmSource) return body;
  return body.replace(/(\]\()(https?:\/\/[^)\s]+)(\))/g, (_m, open: string, url: string, close: string) =>
    open + url.replace(/([?&]utm_source=)[^&#]*/i, `$1${utmSource}`) + close,
  );
}

/** Linha que é só um link markdown (o CTA do snippet de divulgação comum). */
const BARE_CTA_LINE_RE = /^\[[^\]]+\]\(https?:\/\/[^)\s]+\)$/;

export interface ProdutoBoxSnippet {
  /** Corpo do box, já com o label `**DIVULGAÇÃO**` na 1ª linha. */
  body: string;
  /** `expires:` do header (último dia em que o cupom/oferta vale), cru. */
  expires: string | null;
  /** `cupom:` do header, se houver. */
  cupom: string | null;
  /** `preco:` do header, se houver. */
  preco: string | null;
}

/**
 * Lê o snippet CRU (com o header `<!-- -->`). O corpo pode vir com ou sem o
 * label: sem label, ganha `**DIVULGAÇÃO**`; com `DIVULGAÇÃO` (com ou sem
 * negrito), o label é normalizado para o negrito. Linha que é só um link
 * (`[Fazer o teste](url)`, formato dos snippets de divulgação da diária)
 * ganha o `→` do botão (#14962). Outro label (ex.:
 * `**CADASTRO**`, `**LIVRO**`) LANÇA: o slot é de produto, e um snippet de
 * outro tipo apontado por engano não pode virar box em silêncio.
 */
export function parseProdutoBoxSnippet(raw: string): ProdutoBoxSnippet {
  const content = stripHeaderBlock(raw).replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!content) throw new Error("snippet do box de produto vazio");
  const lines = content.split("\n");
  const label = lines[0].replace(/\*/g, "").trim();
  let body: string;
  if (DIVULGACAO_LABEL_RE.test(label)) {
    body = [PRODUTO_BOX_LABEL_LINE, ...lines.slice(1)].join("\n");
  } else if (isSectionLabel(lines[0].trim())) {
    throw new Error(`snippet do box de produto abre com o label "${label}"; o slot entre D2 e D3 usa ${PRODUTO_BOX_LABEL_LINE}`);
  } else {
    body = `${PRODUTO_BOX_LABEL_LINE}\n\n${content}`;
  }
  // #14962: snippet de divulgação comum (o do quiz) traz o CTA sem a seta; o
  // botão do box de produto sai do `→`, então a linha que é só um link ganha
  // a seta aqui, sem exigir uma 2ª versão do snippet.
  body = body
    .split("\n")
    .map((l) => (BARE_CTA_LINE_RE.test(l.trim()) ? `→ ${l.trim()}` : l))
    .join("\n");
  return {
    body: body.trim(),
    expires: parseBoxHeaderField(raw, "expires"),
    cupom: parseBoxHeaderField(raw, "cupom"),
    preco: parseBoxHeaderField(raw, "preco"),
  };
}

/**
 * Problemas de link do box (o "link sem destino" do #14703): link markdown com
 * destino vazio, `#` ou não-http(s); placeholder `[...]` sem link; box sem
 * nenhum link http(s). Lista vazia = box ok.
 */
export function produtoBoxLinkProblems(body: string): string[] {
  const problems: string[] = [];
  let httpLinks = 0;
  for (const m of body.matchAll(/(!?)\[([^\]]*)\]\(([^)]*)\)/g)) {
    const target = m[3].trim();
    if (/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(target)) {
      if (!m[1]) httpLinks++;
      continue;
    }
    problems.push(`link "${m[2].trim() || "(sem texto)"}" sem destino válido (${target ? JSON.stringify(target) : "vazio"})`);
  }
  if (/\[Placeholder\b/i.test(body)) problems.push("placeholder no lugar do texto do produto");
  if (httpLinks === 0 && problems.length === 0) problems.push("box sem nenhum link para o produto");
  return problems;
}

export type ProdutoBoxInsertAction = "inserted" | "replaced-cadastro" | "replaced" | "cadastro-dropped";

export type ProdutoBoxInsertResult =
  | { changed: true; draft: string; action: ProdutoBoxInsertAction }
  | { changed: false; draft: string; reason: string };

export const NO_SLOT_REASON = "draft sem DESTAQUE 2 e DESTAQUE 3 em ordem";
export const ALREADY_PRESENT_REASON = "box DIVULGAÇÃO já presente entre D2 e D3";

/**
 * Põe o box de produto entre o D2 e o D3 do draft.
 *
 * - Sem box no slot: insere `---` + box antes do `**DESTAQUE 3`.
 * - `**CADASTRO**` no slot: troca pelo box de produto.
 * - `**DIVULGAÇÃO**` já no slot: mantém (o editor pode ter reescrito no gate,
 *   e os passes de humanizador/Clarice mexem no texto), salvo `force`, que
 *   troca pelo snippet atual. CADASTRO que sobrar ao lado dele sai.
 * - Outros boxes no slot (colados à mão) ficam intocados.
 *
 * Preserva CRLF. Puro.
 */
export function insertProdutoBox(draft: string, body: string, opts: { force?: boolean } = {}): ProdutoBoxInsertResult {
  const crlf = draft.includes("\r\n");
  const text = draft.replace(/\r\n/g, "\n");
  const d2 = text.search(D2_LINE_RE);
  const d3 = text.search(D3_LINE_RE);
  if (d2 < 0 || d3 < 0 || d3 < d2) return { changed: false, draft, reason: NO_SLOT_REASON };

  const region = text.slice(d2, d3);
  let parts = region.split(SEPARATOR_RE);
  const boxPart = `\n${body.trim()}\n`;
  const divIdx = parts.findIndex((p, i) => i > 0 && DIVULGACAO_LABEL_RE.test(firstLabel(p)));
  const isCadastro = (p: string, i: number) => i > 0 && CADASTRO_LABEL_RE.test(firstLabel(p));
  let action: ProdutoBoxInsertAction;

  if (divIdx > 0) {
    const hadCadastro = parts.some(isCadastro);
    const sameBody = parts[divIdx].trim() === body.trim();
    if (opts.force && !sameBody) parts[divIdx] = boxPart;
    parts = parts.filter((p, i) => !isCadastro(p, i));
    if (opts.force && !sameBody) action = "replaced";
    else if (hadCadastro) action = "cadastro-dropped";
    else return { changed: false, draft, reason: ALREADY_PRESENT_REASON };
  } else {
    const cadIdx = parts.findIndex(isCadastro);
    if (cadIdx > 0) {
      parts[cadIdx] = boxPart;
      parts = parts.filter((p, i) => !isCadastro(p, i));
      action = "replaced-cadastro";
    } else if (parts.length > 1 && !parts[parts.length - 1].trim()) {
      parts.splice(parts.length - 1, 0, boxPart);
      action = "inserted";
    } else {
      parts = [`${region.replace(/\s+$/, "")}\n`, boxPart, "\n"];
      action = "inserted";
    }
  }

  const out = text.slice(0, d2) + parts.join("\n---\n") + text.slice(d3);
  return { changed: true, draft: crlf ? out.replace(/\n/g, "\r\n") : out, action };
}

/**
 * #16169: texto do(s) box(es) do slot entre o D2 e o D3 (`**DIVULGAÇÃO**` e/ou
 * `**CADASTRO**`), sem o separador, ou `null` sem slot/sem box. É o que o
 * preview estrito desconta da comparação com o HTML no ar: o box que sai (e o
 * que entra) não conta como conteúdo editorial perdido. Puro.
 */
export function extractProdutoBoxText(draft: string): string | null {
  const text = draft.replace(/\r\n/g, "\n");
  const d2 = text.search(D2_LINE_RE);
  const d3 = text.search(D3_LINE_RE);
  if (d2 < 0 || d3 < 0 || d3 < d2) return null;
  const boxes = text
    .slice(d2, d3)
    .split(SEPARATOR_RE)
    .filter((p, i) => i > 0 && (DIVULGACAO_LABEL_RE.test(firstLabel(p)) || CADASTRO_LABEL_RE.test(firstLabel(p))))
    .map((p) => p.trim());
  return boxes.length ? boxes.join("\n\n") : null;
}

/**
 * Aviso de validade do cupom/oferta contra a data de ENVIO (`AAAA-MM-DD`).
 * `null` quando não há nada a avisar (sem `expires:` ou válido no envio).
 */
export function produtoBoxExpiryWarning(expires: string | null, sendIsoDate: string): { expiry: SnippetExpiry; warning: string | null } {
  const expiry = evaluateSnippetExpiry(expires, sendIsoDate);
  if (expiry.status === "expired") {
    return {
      expiry,
      warning: `cupom/oferta do box de produto vence em ${expiry.expires}, antes do envio (${sendIsoDate}): trocar o snippet ou a oferta antes de enviar`,
    };
  }
  if (expiry.status === "invalid") {
    return { expiry, warning: `expires: do snippet do box de produto ilegível (${JSON.stringify(expiry.raw)}); esperado AAAA-MM-DD` };
  }
  return { expiry, warning: null };
}

export interface ProdutoBoxLiveInput {
  /** Snippet gravado em `_internal/produto-box.json` (o box que está no draft). */
  recordSnippet: string | null;
  /** `expires:` gravado no registro. */
  recordExpires: string | null;
  /** Snippet que o config aponta para `onIsoDate` (agenda + padrão). */
  configuredSnippet: string | null;
  /** Ciclo da mensal, para o comando de troca na mensagem. */
  cycle: string;
}

/**
 * Aviso do box de produto EM ENVIO (#14962): a Clarice News segue saindo em
 * ondas (`novos`, rampa) depois do 1º sábado, com o HTML já renderizado. Avisa
 * quando o box do draft venceu (ou vence) em `onIsoDate`, ou quando a agenda
 * do config já aponta outro snippet. `null` = nada a avisar. Puro.
 */
export function produtoBoxLiveWarning(input: ProdutoBoxLiveInput, onIsoDate: string): string | null {
  const fix =
    `trocar com \`npx tsx scripts/monthly-produto-box.ts --cycle ${input.cycle} --force\` ` +
    `e re-renderizar o HTML (monthly-preview-cloudflare.ts) antes do próximo envio`;
  const name = input.recordSnippet ?? "(sem registro)";
  const expiry = evaluateSnippetExpiry(input.recordExpires, onIsoDate);
  if (expiry.status === "expired") {
    return `box de produto da mensal ${input.cycle} (${name}) venceu em ${expiry.expires} e segue no HTML dos envios: ${fix}`;
  }
  if (expiry.status === "valid" && expiry.daysLeft === 0) {
    return `box de produto da mensal ${input.cycle} (${name}) vence hoje (${expiry.expires}): ${fix} a partir de amanhã`;
  }
  if (input.configuredSnippet && input.recordSnippet && input.configuredSnippet !== input.recordSnippet) {
    return `box de produto da mensal ${input.cycle}: o draft tem ${input.recordSnippet}, mas a agenda de monthly_produto_box aponta ${input.configuredSnippet} em ${onIsoDate}: ${fix}`;
  }
  return null;
}
