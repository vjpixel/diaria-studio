/**
 * scripts/lib/plano-gratuito-selo.ts (#14538)
 *
 * Selo "Plano gratuito: sim/não" das recompensas de apoio: Claude em Dia
 * (`/diaria-claude-semanal`), Atualiza AI (e-mail da Stack, `/diaria-stack`) e
 * Manual de Bolso (guia mensal em PDF). Decisão do editor no briefing 261201b:
 * texto curto por item, e só quando a fonte oficial disser, nunca suposto.
 * Regra completa para quem escreve: `context/selo-plano-gratuito.md`.
 *
 * O que este módulo trava, de forma mecânica:
 *   - selo sem `trecho` (a frase da fonte que sustenta o selo) é recusado;
 *   - o `trecho` tem de estar, literal, no texto da fonte que o escritor leu
 *     (título e resumo do candidato no Claude em Dia; título, corpo e "por que
 *     importa" do item na Stack). Selo cuja frase não está na fonte é suposição;
 *   - o link do item tem de ser fonte oficial (o canal passa o próprio teste:
 *     `isOfficialClaudeUrl` no Claude em Dia, `isPlanoGratuitoSourceUrl` na
 *     Stack e no Manual de Bolso);
 *   - o `trecho` tem de falar de plano, e na direção do valor: "sim" pede
 *     menção ao plano gratuito ("Free", "gratuito", "todos os planos"), "não"
 *     pede menção a plano pago ("Pro", "Max", "Team", "pago");
 *   - nenhum texto corrido do item pode trazer "Plano gratuito:" escrito à mão,
 *     que passaria por fora destas travas.
 *
 * Formato do texto que chega ao leitor: `Plano gratuito: sim` ou
 * `Plano gratuito: não`. Sem seta, sem emoji, sem parênteses.
 */

export type PlanoGratuitoValor = "sim" | "nao";

/** Selo por item, como o escritor grava no rascunho. */
export interface PlanoGratuitoSelo {
  valor: PlanoGratuitoValor;
  /** Frase literal da fonte oficial que sustenta o selo. Vazia = selo sem fonte (recusado). */
  trecho: string;
}

export const PLANO_GRATUITO_LABEL = "Plano gratuito";
/** Tamanho mínimo do trecho: uma palavra solta ("Free") não prova nada sobre o item. */
export const PLANO_GRATUITO_TRECHO_MIN_CHARS = 12;

/** Pure: o valor como o leitor lê ("sim" ou "não"). */
export function planoGratuitoValorTexto(valor: PlanoGratuitoValor): string {
  return valor === "sim" ? "sim" : "não";
}

/** Pure: o texto do selo que vai ao leitor. */
export function formatPlanoGratuitoSelo(valor: PlanoGratuitoValor): string {
  return `${PLANO_GRATUITO_LABEL}: ${planoGratuitoValorTexto(valor)}`;
}

/**
 * Pure: lê o campo do rascunho. Ausente (`undefined`/`null`) = item sem selo.
 * Forma errada (valor fora de sim/não, trecho que não é texto) é erro de
 * estrutura; trecho vazio NÃO é erro aqui, é o "selo sem fonte" que
 * `planoGratuitoSeloProblems` recusa com a mensagem certa.
 *
 * @pure
 */
export function parsePlanoGratuitoSelo(raw: unknown): { selo: PlanoGratuitoSelo | null; error: string | null } {
  if (raw === undefined || raw === null) return { selo: null, error: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { selo: null, error: 'esperado { "valor": "sim" | "nao", "trecho": "…" }' };
  const r = raw as Record<string, unknown>;
  const valorRaw = typeof r.valor === "string" ? r.valor.trim().toLowerCase() : r.valor;
  const valor = valorRaw === "não" ? "nao" : valorRaw;
  if (valor !== "sim" && valor !== "nao") return { selo: null, error: `valor ${JSON.stringify(r.valor)} inválido (use "sim" ou "nao")` };
  if (r.trecho !== undefined && typeof r.trecho !== "string") return { selo: null, error: "trecho não é texto" };
  return { selo: { valor, trecho: typeof r.trecho === "string" ? r.trecho.trim() : "" }, error: null };
}

/** Normaliza para a busca literal: caixa, aspas tipográficas e espaços. */
function normalizeForMatch(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/** "sim": a fonte menciona o plano gratuito (ou todos os planos/usuários). */
const FREE_PLAN_RE = /\bfree\b|\bgratuit[oa]s?\b|\bgr[áa]tis\b|\ball (users|plans)\b|\bevery (user|plan)\b|\btodos os (planos|usu[áa]rios)\b/i;
/** "sim" contradito: a fonte EXCLUI o gratuito ("not available on the Free plan", "exceto no plano gratuito"). */
const FREE_PLAN_NEGATED_RE = /\b(not|isn't|n[ãa]o|except|excluding|exceto|menos)\b[^.;]{0,40}\b(free|gratuit[oa]s?|gr[áa]tis)\b/i;
/** "não": a fonte menciona plano pago. */
const PAID_PLAN_RE = /\b(pro|max|ultra|team|teams|enterprise|business|plus|premium|paid|pagos?|assinantes? pagantes?)\b/i;

export interface PlanoGratuitoSeloCheck {
  /** Link do item (o selo vale para o que esse link anuncia). */
  url: string;
  /** O link é fonte oficial? Cada canal passa o seu teste. */
  isOfficialUrl: (url: string) => boolean;
  /**
   * Textos da fonte que o escritor leu. Vazio = não há contra o que conferir
   * (item fora dos candidatos), e o selo é recusado.
   */
  sourceTexts: readonly string[];
  /** Prefixo das mensagens (onde está o item). */
  where: string;
}

/**
 * Pure: tudo que impede o selo de sair. Lista vazia = o selo pode ir ao leitor.
 *
 * @pure
 */
export function planoGratuitoSeloProblems(selo: PlanoGratuitoSelo, c: PlanoGratuitoSeloCheck): string[] {
  const out: string[] = [];
  const w = c.where;
  if (!selo.trecho) {
    out.push(`${w}: selo "${formatPlanoGratuitoSelo(selo.valor)}" sem fonte (falta o trecho da fonte oficial que o sustenta, #14538)`);
    return out;
  }
  if (!c.isOfficialUrl(c.url)) out.push(`${w}: selo de plano gratuito em item sem fonte oficial (${c.url}) — o selo só entra com fonte oficial (#14538)`);
  if (selo.trecho.length < PLANO_GRATUITO_TRECHO_MIN_CHARS) {
    out.push(`${w}: trecho do selo curto demais ("${selo.trecho}", mínimo ${PLANO_GRATUITO_TRECHO_MIN_CHARS} caracteres): copie a frase da fonte inteira`);
  }
  const sources = c.sourceTexts.map(normalizeForMatch).filter(Boolean);
  if (sources.length === 0) {
    out.push(`${w}: selo sem fonte verificável (o texto da fonte do item não está disponível para conferir o trecho)`);
  } else if (!sources.some((s) => s.includes(normalizeForMatch(selo.trecho)))) {
    out.push(`${w}: o trecho do selo não está na fonte ("${selo.trecho.slice(0, 80)}") — copie a frase literal, nunca resuma nem suponha (#14538)`);
  }
  if (selo.valor === "sim" && !FREE_PLAN_RE.test(selo.trecho)) {
    out.push(`${w}: "${formatPlanoGratuitoSelo("sim")}" com trecho que não menciona o plano gratuito ("${selo.trecho.slice(0, 80)}")`);
  } else if (selo.valor === "sim" && FREE_PLAN_NEGATED_RE.test(selo.trecho)) {
    out.push(`${w}: "${formatPlanoGratuitoSelo("sim")}" com trecho que exclui o plano gratuito ("${selo.trecho.slice(0, 80)}")`);
  }
  if (selo.valor === "nao" && !PAID_PLAN_RE.test(selo.trecho)) {
    out.push(`${w}: "${formatPlanoGratuitoSelo("nao")}" com trecho que não menciona plano pago ("${selo.trecho.slice(0, 80)}")`);
  }
  return out;
}

/** "Plano gratuito:" escrito no texto corrido, por fora do campo do selo. */
const SELO_LITERAL_RE = /\bplano\s+gratuito\s*:/i;

/**
 * Pure: o texto corrido traz o selo escrito à mão? O selo só entra pelo campo
 * próprio, que passa pelas travas acima.
 */
export function hasPlanoGratuitoSeloLiteral(text: string): boolean {
  return SELO_LITERAL_RE.test(text);
}

// ── Manual de Bolso (guia em Markdown) ────────────────────────────────────

/** Linha com o selo num guia: "Plano gratuito: sim" ou "Plano gratuito: não". */
const GUIDE_SELO_LINE_RE = /\bplano\s+gratuito\s*:\s*(sim|n[ãa]o)\b/i;
const URL_RE = /https?:\/\/[^\s)>\]]+/g;

/**
 * Pure (#14538): confere os selos de um guia do Manual de Bolso em Markdown.
 * Cada linha com "Plano gratuito: sim/não" precisa citar, na mesma linha ou
 * na linha seguinte, ao menos um link, e todo link citado ali precisa ser
 * fonte oficial (`isOfficialUrl`). Selo sem link oficial ao lado é recusado.
 *
 * @pure
 */
export function guideSeloProblems(markdown: string, isOfficialUrl: (url: string) => boolean): string[] {
  const out: string[] = [];
  const lines = markdown.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!GUIDE_SELO_LINE_RE.test(line)) return;
    const next = lines.slice(i + 1).find((l) => l.trim() !== "") ?? "";
    const nextIsSource = /^\s*(>\s*)?(\*\*)?fonte/i.test(next);
    const urls = [...(line.match(URL_RE) ?? []), ...(nextIsSource ? (next.match(URL_RE) ?? []) : [])];
    const where = `linha ${i + 1}`;
    if (urls.length === 0) {
      out.push(`${where}: selo de plano gratuito sem fonte (cite o link oficial na mesma linha ou numa linha "Fonte:" logo abaixo)`);
      return;
    }
    for (const u of urls) {
      if (!isOfficialUrl(u)) out.push(`${where}: fonte do selo não é oficial (${u})`);
    }
  });
  return out;
}
