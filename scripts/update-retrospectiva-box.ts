/**
 * scripts/update-retrospectiva-box.ts (#9474)
 *
 * Canal `box` de `/diaria-mensal-apoiadores`: reescreve o CORPO de
 * `data/snippets/retrospectiva-apoiadores.md` com o mês e os 3 temas da
 * Retrospectiva do ciclo e (por padrão) pina o box no **slot 2** de
 * `platform.config.json` (lógica de pin em `scripts/lib/box-slot-pin.ts`).
 *
 * ## Slot 2
 *
 * Só este script pina o slot 2 (o Artigo Especial, que dividia o slot até o
 * #14533/#16524, saiu). `--unpin` só solta o slot se ele ainda aponta pra
 * `retrospectiva-apoiadores.md`: uma troca manual no config ou no painel Caixas
 * fica intacta (ver docstring de `box-slot-pin.ts`).
 * Trade-off do #6748: em edição de 2 destaques o slot 2 não existe.
 *
 * O pin continua no slot 2, mas onde o box SAI depende do rodízio de livros
 * (#16243, `boxes_divulgacao_auto.rodizio_livros`). Rodízio inativo (desligado
 * ou abaixo do mínimo de boxes): sai no slot 2, como acima. Rodízio ativo: o
 * slot 2 é dos livros e a Retrospectiva pinada ali sai no slot 1 enquanto
 * estiver na janela (inclusive em edição de 2 destaques); fica fora se o slot 1
 * já tem caixa fixa ou se um pin com janela a exclui.
 *
 * ## Formato do snippet (#9845, texto aprovado pelo editor na edição 261008)
 *
 *   **Retrospectiva de {Mês}**
 *
 *   Três temas marcaram o mês: **{tema 1}**, **{tema 2}** e **{tema 3}**. A Retrospectiva liga esses pontos e mostra as tendências por trás deles.
 *
 *   Apoiadores a partir do Clube recebem a Retrospectiva por e-mail e outras recompensas exclusivas.
 *
 *   [Ler a Retrospectiva](https://retrospectiva.diar.ia.br/{AAMM})
 *
 * Regras do editor (#9845): o TÍTULO da retrospectiva não entra no box; entram
 * os 3 temas principais do ciclo (frases curtas, minúsculas, sem ponto final —
 * `--temas "a|b|c"`, gravados em negrito), a frase sobre ligar os pontos e as
 * tendências, e o texto geral dos apoiadores (`TIER_BLOCK`, sem valor e sem lista
 * de benefícios, estável entre ciclos).
 *
 * Edição cirúrgica (#495): num arquivo PRÉ-EXISTENTE só 3 linhas são trocadas
 * (título, parágrafo dos temas, URL do CTA); header de comentário e bloco do
 * tier ficam intocados — exceto a lista de benefícios gravada até 261101
 * (`Quem apoia a partir de R$25/mês recebe:` + itens `- ...`), que vira o
 * `TIER_BLOCK` atual (#11796; caso real: snippet restaurado de `_arquivo`
 * na edição 261103). **Migração:** um arquivo ainda no formato anterior
 * (#9474 — parágrafo `A Retrospectiva de {Mês} é: **"{título}"**. {gancho}.`
 * + tier de uma linha) é aceito e convertido: o parágrafo do título vira o dos
 * temas, o tier de uma linha vira o `TIER_BLOCK`. Header antigo gerado pelo
 * script (`LEGACY_HEADERS`, #16905) vira o atual, também num corpo já no
 * formato novo (ver `migrateLegacyHeader`). Fim de linha CRLF e BOM são
 * preservados. Arquivo que não bate com
 * nenhum dos dois formatos → `RetrospectivaBoxFormatError` (nunca adivinhar
 * onde inserir). Arquivo ausente → seed completo.
 *
 * O CTA do BOX aponta pra página da Retrospectiva (trecho + paywall, a página
 * feita pra vender o apoio, #7580) — mesma escolha do box do Artigo Especial
 * (`[Ler o Artigo Especial](url)`, editor 30/09/2026). A regra "nunca a URL
 * direta" é dos posts PÚBLICOS de rede social (LinkedIn), não do box da
 * newsletter.
 *
 * Uso:
 *   npx tsx scripts/update-retrospectiva-box.ts --cycle 2609-10 \
 *     --temas "{tema 1}|{tema 2}|{tema 3}" [--expires AAAA-MM-DD] [--no-pin] [--force] [--dry-run]
 *   npx tsx scripts/update-retrospectiva-box.ts --unpin [--cycle 2609-10] [--dry-run]
 *   [--snippets-file path] [--config path]
 *
 * `--unpin` não exige `--temas`, não toca no snippet nem no state por
 * canal — só no pin. Fora do `--unpin`, `--cycle` é obrigatório e o canal
 * `box` é gravado em `divulgacao-published.json`.
 *
 * **Retomar o slot depois de uma troca manual:** com o canal `box` já `done`,
 * uma 2ª execução pula (idempotência) e NÃO re-pina — devolver o slot à
 * Retrospectiva é decisão consciente: `--force`.
 *
 * ## Validade: `expires:` até o fim do mês de ENVIO (#13924)
 *
 * Equivalente ao #13894 do Artigo Especial. A cada execução fora do `--unpin`
 * o script grava no header `expires: {último dia do mês de ENVIO do ciclo}`
 * (ciclo `2610-11` → `2026-11-30`; `2612-01` → `2027-01-31`). O mês de envio
 * e não o de conteúdo porque a Retrospectiva sai no 1º sábado do mês de envio
 * (`lib/mensal/monthly-send-schedule.ts`): pelo mês de conteúdo o box já
 * nasceria vencido. Derivado do ciclo, não do relógio, para a validade não
 * depender do dia em que o Passo 7 roda. `--expires AAAA-MM-DD` sobrepõe
 * (envio manual fora do mês, por exemplo). Passada a data, a seleção
 * (`select-boxes-by-clicks.ts`) e o stitch pulam a caixa vencida e o slot 2
 * volta à seleção por cliques (#10174/#10214), ou segue no rodízio de livros
 * se ele estiver ativo (#16243). O campo é inserido/trocado
 * com `upsertBoxHeaderField` (só a linha `expires:`, #495).
 */

import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";
import {
  applyBoxPin,
  isBoxSlotOwnedBy,
  serializeConfigSurgically,
  type BoxesDivulgacaoConfig,
} from "./lib/box-slot-pin.ts";
import { decideChannelAction, buildDoneChannelState, buildFailedChannelState, withChannelState } from "./lib/artigo-especial-state.ts";
import { monthlyDir } from "./lib/mensal/monthly-paths.ts";
import { cycleSendYearMonth } from "./lib/mensal/monthly-send-schedule.ts";
import { upsertBoxHeaderField } from "./lib/shared/snippet-header.ts";
import {
  contentMonthLabel,
  retrospectivaUrl,
  retrospectivaDivulgacaoStatePath,
  readRetrospectivaDivulgacaoState,
  writeRetrospectivaDivulgacaoState,
} from "./lib/mensal/retrospectiva-divulgacao.ts";

import { RETROSPECTIVA_BOX_FILENAME } from "./lib/shared/retrospectiva-box-window.ts"; // #16106
export { RETROSPECTIVA_BOX_FILENAME };
/** Slot fixo — decisão do editor (#9474). */
export const RETROSPECTIVA_BOX_SLOT = 2;

export const RETROSPECTIVA_BOX_HEADER = `<!--
nome: Retrospectiva do Mês
categoria: Retrospectiva
retrospectiva-apoiadores.md — box de divulgação da Retrospectiva do Mês
(recompensa a partir do Clube, #12613). Pinado no slot 2 (#9474); com o
rodízio de livros ativo, sai no slot 1 (#16243).
Reescrito por scripts/update-retrospectiva-box.ts (/diaria-mensal-apoiadores)
a cada ciclo — não editar título/parágrafo dos temas/URL do CTA à mão aqui, o
próximo ciclo sobrescreve (o texto geral dos apoiadores segue estável). Formato: context/snippets/README.md.
-->`;

/**
 * Bloco do tier (#9845, encurtado a pedido do editor em 261101: um parágrafo
 * geral, sem valor e sem lista de benefícios) para os níveis que recebem a
 * Retrospectiva (Clube, Conselho e Núcleo desde o #12613; até 30/11/2026 era só
 * Conselho e Núcleo). Estável entre ciclos — o script só o escreve no
 * seed, na migração do formato antigo, no lugar da lista de benefícios
 * anterior a 261101 (#11796) e no lugar do texto LITERAL anterior ao #12613
 * (`LEGACY_TIER_BLOCK_12613`); fora isso, num arquivo já no formato novo ele
 * fica intocado (o editor pode ajustá-lo à mão).
 */
export const TIER_BLOCK =
  "Apoiadores a partir do Clube recebem a Retrospectiva por e-mail e outras recompensas exclusivas.";

/**
 * `TIER_BLOCK` gravado até 30/11/2026, quando a Retrospectiva era só de
 * Conselho e Núcleo (#12613). Só a frase LITERAL é trocada pela atual; texto
 * editado à mão não bate e fica intocado (#495), como o header do #9474.
 */
export const LEGACY_TIER_BLOCK_12613 =
  "Apoiadores do Conselho e do Núcleo recebem a Retrospectiva por e-mail e outras recompensas exclusivas.";

/** Frase fixa que fecha o parágrafo dos temas (texto aprovado, #9845). */
const TEMAS_CLOSING = "A Retrospectiva liga esses pontos e mostra as tendências por trás deles.";

const TITLE_LINE_RE = /^\*\*Retrospectiva de [^*\n]+\*\*$/m;
const TEMAS_PARAGRAPH_RE = /^Três temas marcaram o mês: .*$/m;
const CTA_LINE_RE = /^\[Ler a Retrospectiva\]\([^)\n]+\)$/m;
// Formato anterior (#9474) — só pra migração.
const LEGACY_QUOTE_PARAGRAPH_RE = /^A Retrospectiva de [^:\n]+ é:.*$/m;
const LEGACY_TIER_PARAGRAPH_RE = /^Quem apoia a partir de R\$25\/mês recebe [^\r\n]+$/m;
/**
 * Lista de benefícios que o `TIER_BLOCK` do #9845 gravava até 261101 (#11796):
 * `Quem apoia a partir de R$25/mês recebe:` + linha em branco + itens `- ...`.
 * Num snippet no formato novo com essa lista (ex.: restaurado de `_arquivo`),
 * o bloco inteiro vira o `TIER_BLOCK` atual. O último item não consome o fim
 * de linha, para a linha em branco antes do CTA ficar onde estava.
 */
const LEGACY_TIER_LIST_RE =
  /^Quem apoia a partir de R\$\d+\/mês recebe:[ \t]*\r?\n(?:[ \t]*\r?\n)*- [^\r\n]*(?:\r?\n- [^\r\n]*)*/m;

/** Pura: o conteúdo ainda traz a lista antiga de benefícios (#11796)? */
export function hasLegacyTierList(content: string): boolean {
  return LEGACY_TIER_LIST_RE.test(content);
}
/** Texto de um header gerado por versões anteriores deste script. */
function legacyHeader(recompensa: string, fecho: string): string {
  return `<!--
nome: Retrospectiva do Mês
categoria: Retrospectiva
retrospectiva-apoiadores.md — box de divulgação da Retrospectiva do Mês
(recompensa ${recompensa}). Slot 2, ALTERNANDO com
artigo-especial-apoiadores.md (quem publica por último ocupa o slot, #9474).
Reescrito por scripts/update-retrospectiva-box.ts (/diaria-mensal-apoiadores)
${fecho}
-->`;
}
const FECHO_9474 = `a cada ciclo — não editar título/frase-padrão/URL do CTA à mão aqui, o
próximo ciclo sobrescreve (o parágrafo do tier segue estável). Formato:
context/snippets/README.md.`;
const FECHO_9845 = `a cada ciclo — não editar título/parágrafo dos temas/URL do CTA à mão aqui, o
próximo ciclo sobrescreve (o bloco do tier, parágrafo + lista de benefícios,
segue estável). Formato: context/snippets/README.md.`;
const FECHO_11796 = `a cada ciclo — não editar título/parágrafo dos temas/URL do CTA à mão aqui, o
próximo ciclo sobrescreve (o texto geral dos apoiadores segue estável). Formato: context/snippets/README.md.`;
/**
 * Headers que descrevem a alternância encerrada (#16905). Comparação LITERAL
 * (fora a linha `expires:`). O de "R$10+" com `FECHO_9845` é um ajuste à mão
 * que ficou no snippet em produção.
 */
const LEGACY_HEADERS: readonly string[] = [
  legacyHeader("Mantenedor/Patrono, R$25+", FECHO_9474),
  legacyHeader("Mantenedor/Patrono, R$25+", FECHO_9845),
  legacyHeader("Conselho/Núcleo, R$25+", FECHO_9845),
  legacyHeader("Conselho/Núcleo", FECHO_11796),
  legacyHeader("a partir do Clube, #12613", FECHO_11796),
  legacyHeader("a partir do Clube, R$10+, #12613", FECHO_9845),
];
/** A frase da alternância, pra um header legado que também foi editado à mão. */
const LEGACY_ALTERNANCIA_RE =
  /Slot 2, ALTERNANDO com\r?\nartigo-especial-apoiadores\.md \(quem publica por último ocupa o slot, #9474\)\./;

/**
 * Pura: migra o header legado do topo (BOM preservado). Header literal antigo
 * vira `RETROSPECTIVA_BOX_HEADER`, mantendo a linha `expires:` — ela entra no
 * header a cada execução (#13924) e quebraria a comparação. Header editado à
 * mão só perde a frase da alternância (#495).
 */
function migrateLegacyHeader(content: string): string {
  const m = /^(\uFEFF?)(<!--[\s\S]*?-->)/.exec(content);
  if (!m) return content;
  const [whole, bom, header] = m;
  const eol = header.includes("\r\n") ? "\r\n" : "\n";
  const lf = header.replace(/\r\n/g, "\n");
  const expiresRe = /^expires:[ \t]*(.*)\n/m;
  const expires = expiresRe.exec(lf)?.[1].trim();
  let next: string;
  if (LEGACY_HEADERS.includes(lf.replace(expiresRe, ""))) {
    const current = expires
      ? upsertBoxHeaderField(RETROSPECTIVA_BOX_HEADER, "expires", expires)
      : RETROSPECTIVA_BOX_HEADER;
    next = current.replace(/\n/g, eol);
  } else {
    next = header.replace(LEGACY_ALTERNANCIA_RE, () => `Pinado no slot 2 (#9474).`);
  }
  return bom + next + content.slice(whole.length);
}

/** Teto por tema — o parágrafo é 1 frase no box da diária, não um resumo. */
export const RETROSPECTIVA_TEMA_MAX_CHARS = 120;

/** Quantidade exata de temas do parágrafo (texto aprovado: "Três temas"). */
export const RETROSPECTIVA_TEMAS_COUNT = 3;

/**
 * Pura: normaliza e valida os temas (trim, sem ponto final). Lança se não
 * vierem exatamente 3 temas não vazios — o parágrafo diz "Três temas" —, se
 * algum tiver quebra de linha (partiria o parágrafo, e o próximo ciclo só
 * trocaria a 1ª linha) ou passar de `RETROSPECTIVA_TEMA_MAX_CHARS`.
 */
export function normalizeTemas(temas: readonly string[]): string[] {
  const out = temas.map((t) => t.trim().replace(/\.+$/, "").trim());
  if (out.length !== RETROSPECTIVA_TEMAS_COUNT || out.some((t) => t.length === 0)) {
    throw new Error(
      `--temas precisa de exatamente ${RETROSPECTIVA_TEMAS_COUNT} temas não vazios separados por "|" ` +
        `(recebi ${out.length}${out.some((t) => t.length === 0) ? ", com tema vazio" : ""}): ` +
        '--temas "tema 1|tema 2|tema 3".',
    );
  }
  const multiline = out.find((t) => /[\r\n]/.test(t));
  if (multiline !== undefined) {
    throw new Error(`--temas: tema com quebra de linha não é aceito: ${JSON.stringify(multiline)}.`);
  }
  const long = out.find((t) => t.length > RETROSPECTIVA_TEMA_MAX_CHARS);
  if (long !== undefined) {
    throw new Error(
      `--temas: tema com ${long.length} caracteres (máx. ${RETROSPECTIVA_TEMA_MAX_CHARS}) — ` +
        `encurte a frase: ${JSON.stringify(long)}.`,
    );
  }
  return out;
}

/** Pura: `--temas "a|b|c"` → `["a","b","c"]` (validado por `normalizeTemas`). */
export function parseTemasArg(raw: string): string[] {
  return normalizeTemas(raw.split("|"));
}

function buildTitleLine(mesLabel: string): string {
  return `**Retrospectiva de ${mesLabel}**`;
}
function buildTemasParagraph(temas: readonly string[]): string {
  const [t1, t2, t3] = normalizeTemas(temas);
  return `Três temas marcaram o mês: **${t1}**, **${t2}** e **${t3}**. ${TEMAS_CLOSING}`;
}
function buildCtaLine(url: string): string {
  return `[Ler a Retrospectiva](${url})`;
}

export interface RetrospectivaBoxInput {
  mesLabel: string;
  /** Exatamente 3 frases curtas, minúsculas, sem ponto final (#9845). */
  temas: readonly string[];
  url: string;
  /**
   * #13924 — último dia (`AAAA-MM-DD`, inclusive) em que o box pode sair,
   * gravado como `expires:` no header. Ausente = header intocado.
   */
  expires?: string;
}

export class RetrospectivaBoxFormatError extends Error {}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Pura: `AAAA-MM-DD` de calendário real (rejeita `2026-02-30`). */
export function isIsoCalendarDate(s: string): boolean {
  if (!ISO_DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Pura (#13924): validade default do box — último dia do mês de ENVIO do
 * ciclo `{YYMM}-{MM}` (ver docstring do arquivo). Data de calendário, sem
 * fuso: `expires` é comparado à data da edição (AAMMDD, já em BRT).
 *
 * #16106: o `expires:` NÃO é mais o único limite. A seleção
 * (`select-boxes-by-clicks.ts`) barra a caixa da Retrospectiva nas edições com
 * dia > 15 (`RETROSPECTIVA_BOX_LAST_DAY`), mesmo pinada e com este `expires:`
 * mais largo — o header segue como teto do mês, a regra do dia 15 vive no código.
 */
export function defaultRetrospectivaExpires(cycle: string): string {
  const { year, month } = cycleSendYearMonth(cycle);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
}

/** Pura: data de hoje em BRT (UTC-3 fixo desde 2019) como `AAAA-MM-DD`. */
export function todayBrt(now: Date): string {
  return new Date(now.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
}

function withExpires(content: string, expires: string | undefined): string {
  if (expires === undefined) return content;
  if (!isIsoCalendarDate(expires)) {
    throw new Error(`--expires "${expires}" não é uma data AAAA-MM-DD válida (#13924).`);
  }
  // `upsertBoxHeaderField` insere com `\n`; num arquivo CRLF (preservado pelo
  // resto do script) isso deixaria `\n\r\n` no header.
  if (!content.includes("\r\n")) return upsertBoxHeaderField(content, "expires", expires);
  return upsertBoxHeaderField(content.replace(/\r\n/g, "\n"), "expires", expires).replace(/\n/g, "\r\n");
}

/** Seed do arquivo (bootstrap, arquivo ausente). */
export function buildDefaultRetrospectivaBox(input: RetrospectivaBoxInput): string {
  return [
    RETROSPECTIVA_BOX_HEADER,
    "",
    buildTitleLine(input.mesLabel),
    "",
    buildTemasParagraph(input.temas),
    "",
    TIER_BLOCK,
    "",
    buildCtaLine(input.url),
    "",
  ].join("\n");
}

/**
 * Pura: atualização cirúrgica de um conteúdo EXISTENTE (ver docstring).
 * Formato novo → troca título, parágrafo dos temas e URL. Formato anterior
 * (#9474) → migra: parágrafo do título vira o dos temas e o tier de uma linha
 * vira o `TIER_BLOCK`. Nenhum dos dois → `RetrospectivaBoxFormatError`.
 */
export function applyRetrospectivaBoxUpdate(content: string, input: RetrospectivaBoxInput): string {
  // Blocos de várias linhas inseridos seguem o fim de linha do arquivo.
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const withEol = (s: string): string => (eol === "\n" ? s : s.replace(/\n/g, eol));
  const temasParagraph = buildTemasParagraph(input.temas);
  const isNew = TEMAS_PARAGRAPH_RE.test(content);
  const isLegacy = !isNew && LEGACY_QUOTE_PARAGRAPH_RE.test(content) && LEGACY_TIER_PARAGRAPH_RE.test(content);

  const missing: string[] = [];
  if (!TITLE_LINE_RE.test(content)) missing.push('linha de título "**Retrospectiva de {Mês}**"');
  if (!isNew && !isLegacy) {
    missing.push(
      'parágrafo "Três temas marcaram o mês: ..." (ou, no formato anterior, o par ' +
        '"A Retrospectiva de {Mês} é: ..." + "Quem apoia a partir de R$25/mês recebe ...")',
    );
  }
  if (!CTA_LINE_RE.test(content)) missing.push('linha de CTA "[Ler a Retrospectiva](url)"');
  if (missing.length > 0) {
    throw new RetrospectivaBoxFormatError(
      `${missing.join(", ")} não encontrada(s) — formato do arquivo divergiu da convenção. ` +
        "Ajuste manualmente uma vez (ver context/snippets/README.md) antes de rodar de novo.",
    );
  }
  // Replacers como FUNÇÃO: os temas vêm de texto editorial, e numa string de
  // substituição `$&`, `$'` etc. seriam interpretados como padrões.
  let next = content.replace(TITLE_LINE_RE, () => buildTitleLine(input.mesLabel));
  next = isNew
    ? next
        .replace(TEMAS_PARAGRAPH_RE, () => temasParagraph)
        // Lista de benefícios anterior a 261101 (#11796) vira o texto geral.
        .replace(LEGACY_TIER_LIST_RE, () => TIER_BLOCK)
        // Texto de Conselho e Núcleo anterior ao #12613 vira o do Clube.
        .replace(LEGACY_TIER_BLOCK_12613, () => TIER_BLOCK)
    : next
        .replace(LEGACY_QUOTE_PARAGRAPH_RE, () => temasParagraph)
        .replace(LEGACY_TIER_PARAGRAPH_RE, () => withEol(TIER_BLOCK));
  next = next.replace(CTA_LINE_RE, () => buildCtaLine(input.url));
  return migrateLegacyHeader(next);
}

export function renderRetrospectivaBox(existing: string | null, input: RetrospectivaBoxInput): string {
  const body = existing === null ? buildDefaultRetrospectivaBox(input) : applyRetrospectivaBoxUpdate(existing, input);
  return withExpires(body, input.expires);
}

// ── Orquestração (testável) ─────────────────────────────────────────────

export interface RunRetrospectivaBoxOptions {
  /** Ciclo `YYMM-MM` — obrigatório no modo update; opcional no `--unpin`. */
  cycle?: string;
  /** Exatamente 3 temas (#9845) — obrigatório fora do `--unpin`. */
  temas?: readonly string[];
  unpin: boolean;
  pin: boolean;
  force: boolean;
  dryRun: boolean;
  snippetsFile: string;
  configPath: string;
  /** Diretório do ciclo (`monthlyDir(cycle)`) — injetável pra teste. */
  cycleDir?: string;
  /**
   * #13924 — `expires:` gravado no header. O CLI passa sempre (default
   * `defaultRetrospectivaExpires(cycle)`); ausente = header intocado. Ignorado
   * no `--unpin`.
   */
  expires?: string;
  /** Relógio injetável (aviso de box que já nasce vencido). */
  now?: Date;
}

export type RunRetrospectivaBoxResult =
  | { action: "skipped"; reason: string }
  | { action: "dry-run" }
  /** `--unpin` sem efeito: o slot não aponta (mais) pra Retrospectiva. */
  | { action: "noop"; reason: string }
  | { action: "updated"; snippetWritten: boolean; configChanged: boolean };

export function runUpdateRetrospectivaBox(o: RunRetrospectivaBoxOptions): RunRetrospectivaBoxResult {
  if (!o.unpin && (!o.cycle || !o.temas)) {
    throw new Error('--cycle e --temas "tema 1|tema 2|tema 3" são obrigatórios (exceto com --unpin).');
  }
  // Valida a contagem ANTES de tocar em state/arquivo: erro de uso não é
  // falha do canal.
  const temas = o.unpin ? null : normalizeTemas(o.temas!);
  const expires = o.unpin ? undefined : o.expires;
  if (expires !== undefined) {
    if (!isIsoCalendarDate(expires)) {
      throw new Error(`--expires "${expires}" não é uma data AAAA-MM-DD válida (#13924).`);
    }
    const today = todayBrt(o.now ?? new Date());
    if (expires < today) {
      console.warn(
        `[box] AVISO: expires ${expires} já passou (hoje ${today} BRT) — o box nasce vencido e a seleção o pula. ` +
          "Passe --expires AAAA-MM-DD se a divulgação ainda vale.",
      );
    }
  }
  const statePath = o.cycle ? retrospectivaDivulgacaoStatePath(o.cycleDir ?? monthlyDir(o.cycle)) : null;
  let state = o.cycle && statePath ? readRetrospectivaDivulgacaoState(statePath, o.cycle) : null;

  if (state && !o.unpin) {
    const decision = decideChannelAction(state, "box", o.force);
    if (decision.action === "skip") {
      console.log(`[box] pulado — ${decision.reason}`);
      return { action: "skipped", reason: decision.reason };
    }
  }

  let nextSnippet: string | null = null;
  if (!o.unpin) {
    const existing = existsSync(o.snippetsFile) ? readFileSync(o.snippetsFile, "utf8") : null;
    if (existing !== null && hasLegacyTierList(existing)) {
      console.log("[box] lista antiga de benefícios encontrada — convertida para o texto geral dos apoiadores (#11796).");
    }
    try {
      nextSnippet = renderRetrospectivaBox(existing, {
        mesLabel: contentMonthLabel(o.cycle!),
        temas: temas!,
        url: retrospectivaUrl(o.cycle!),
        expires,
      });
    } catch (e) {
      if (state && statePath && !o.dryRun) {
        writeRetrospectivaDivulgacaoState(
          statePath,
          withChannelState(state, "box", buildFailedChannelState(new Date().toISOString(), (e as Error).message)),
        );
      }
      throw e;
    }
  }

  const configText = readFileSync(o.configPath, "utf8");
  const config = JSON.parse(configText) as BoxesDivulgacaoConfig;
  const doPin = o.unpin ? false : o.pin;
  const touchesConfig = o.unpin || o.pin;
  const nextConfig = touchesConfig
    ? applyBoxPin(config, { slot: RETROSPECTIVA_BOX_SLOT, filename: RETROSPECTIVA_BOX_FILENAME, pin: doPin })
    : config;
  const configChanged = JSON.stringify(nextConfig) !== JSON.stringify(config);

  if (o.unpin && !isBoxSlotOwnedBy(config, RETROSPECTIVA_BOX_SLOT, RETROSPECTIVA_BOX_FILENAME)) {
    const current = config.boxes_divulgacao?.[`slot${RETROSPECTIVA_BOX_SLOT}`];
    const reason =
      `slot${RETROSPECTIVA_BOX_SLOT}=${JSON.stringify(current)} não é o box da Retrospectiva — ` +
      "nada alterado; confira platform.config.json.";
    console.warn(`[box] AVISO --unpin no-op: ${reason}`);
    return { action: "noop", reason };
  }
  if (doPin && configChanged) {
    const before = config.boxes_divulgacao?.[`slot${RETROSPECTIVA_BOX_SLOT}`];
    if (before !== RETROSPECTIVA_BOX_FILENAME) {
      console.log(`[box] slot${RETROSPECTIVA_BOX_SLOT}: ${JSON.stringify(before)} → "${RETROSPECTIVA_BOX_FILENAME}" (last-writer-wins).`);
    }
  }

  if (o.dryRun) {
    if (nextSnippet !== null) console.log(`[dry-run] escreveria ${o.snippetsFile}:\n---\n${nextSnippet}\n---`);
    console.log(
      `[dry-run] ${configChanged ? "escreveria" : "não mudaria"} ${o.configPath} ` +
        `(slot${RETROSPECTIVA_BOX_SLOT}=${JSON.stringify(nextConfig.boxes_divulgacao?.[`slot${RETROSPECTIVA_BOX_SLOT}`])}, ` +
        `pinned_slots=${JSON.stringify(nextConfig.boxes_divulgacao_auto?.pinned_slots)})`,
    );
    return { action: "dry-run" };
  }

  if (nextSnippet !== null) {
    mkdirSync(dirname(o.snippetsFile), { recursive: true });
    writeFileAtomic(o.snippetsFile, nextSnippet);
    console.log(`OK — box atualizado em ${o.snippetsFile}`);
  }
  if (configChanged) {
    writeFileAtomic(o.configPath, serializeConfigSurgically(configText, nextConfig, RETROSPECTIVA_BOX_SLOT));
    console.log(
      `OK — ${o.configPath} atualizado (slot${RETROSPECTIVA_BOX_SLOT}=` +
        `${JSON.stringify(nextConfig.boxes_divulgacao?.[`slot${RETROSPECTIVA_BOX_SLOT}`])}, ` +
        `pinned_slots=${JSON.stringify(nextConfig.boxes_divulgacao_auto?.pinned_slots)}).`,
    );
  }

  if (state && statePath && !o.unpin) {
    state = withChannelState(state, "box", buildDoneChannelState(new Date().toISOString(), null));
    writeRetrospectivaDivulgacaoState(statePath, state);
  }
  return { action: "updated", snippetWritten: nextSnippet !== null, configChanged };
}

// ── CLI ───────────────────────────────────────────────────────────────

const ROOT = resolve(import.meta.dirname, "..");

function main(): void {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const cycle = values["cycle"];
  // #13924: validade até o fim do mês de ENVIO do ciclo, salvo --expires.
  // Sem ciclo (só `--unpin`) não há snippet a gravar.
  const expires = values["expires"] ?? (cycle && !flags.has("unpin") ? defaultRetrospectivaExpires(cycle) : undefined);
  runUpdateRetrospectivaBox({
    cycle,
    expires,
    // `--unpin` ignora `--temas` — não validar o que não vai ser usado.
    temas: !flags.has("unpin") && values["temas"] !== undefined ? parseTemasArg(values["temas"]) : undefined,
    unpin: flags.has("unpin"),
    pin: !flags.has("no-pin"),
    force: flags.has("force"),
    dryRun: flags.has("dry-run"),
    snippetsFile: values["snippets-file"]
      ? resolve(ROOT, values["snippets-file"])
      : resolve(ROOT, "data/snippets", RETROSPECTIVA_BOX_FILENAME),
    configPath: values["config"] ? resolve(ROOT, values["config"]) : resolve(ROOT, "platform.config.json"),
  });
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(`Erro: ${(e as Error).message}`);
    process.exit(1);
  }
}
