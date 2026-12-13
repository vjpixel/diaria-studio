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
 *     o plano gratuito INCLUÍDO ("Free", "gratuito", "todos os planos"; nunca
 *     teste grátis, "todos os planos pagos" ou gratuito negado), "não" pede
 *     plano pago ("Pro", "Max", "Team", "pago") sem o gratuito incluído;
 *   - nenhum texto corrido do item pode trazer "Plano gratuito:" escrito à mão,
 *     que passaria por fora destas travas.
 *
 * Formato do texto que chega ao leitor: `Plano gratuito: sim` ou, no lugar
 * de "não", os planos em que o recurso vale (#15399): `Planos: Pro, Max e Team`
 * (`Plano: Enterprise` com um só). Sem seta, sem emoji, sem parênteses. A lista
 * vem do campo `planos` do selo, e cada plano tem de estar escrito no trecho
 * (`exigePlanos` no Claude em Dia e no Atualiza AI). O Manual de Bolso usa o
 * mesmo formato na linha do guia desde o #15501 (`Planos: Pro e Max`); a linha
 * antiga `Plano gratuito: não` é recusada lá.
 */

export type PlanoGratuitoValor = "sim" | "nao";

/** Selo por item, como o escritor grava no rascunho. */
export interface PlanoGratuitoSelo {
  valor: PlanoGratuitoValor;
  /** Frase literal da fonte oficial que sustenta o selo. Vazia = selo sem fonte (recusado). */
  trecho: string;
  /**
   * #15399: com `valor: "nao"`, os planos pagos em que o recurso vale, como o
   * trecho os nomeia ("Pro", "Team"…). Cada um tem de estar no trecho. No
   * Manual de Bolso vem da própria linha do guia (`Planos: Pro e Max`, #15501).
   */
  planos?: string[];
}

export const PLANO_GRATUITO_LABEL = "Plano gratuito";
/** Tamanho mínimo do trecho: uma palavra solta ("Free") não prova nada sobre o item. */
export const PLANO_GRATUITO_TRECHO_MIN_CHARS = 12;

/** Pure: o valor como o leitor lê ("sim" ou "não"). */
export function planoGratuitoValorTexto(valor: PlanoGratuitoValor): string {
  return valor === "sim" ? "sim" : "não";
}

/**
 * #15399: planos pagos que o selo lista, na ordem de preço (individuais antes
 * dos de organização). O escritor grava o nome como a fonte escreve; aqui ele
 * vira o nome canônico ("Teams" e "team" viram "Team").
 */
export const PLANOS_PAGOS = ["Plus", "Pro", "Premium", "Max", "Ultra", "Team", "Business", "Enterprise"] as const;
export type PlanoPago = (typeof PLANOS_PAGOS)[number];

/** Pure: o nome canônico do plano, ou `null` fora da lista. */
export function canonicalPlanoPago(nome: string): PlanoPago | null {
  const n = nome.trim().toLowerCase().replace(/^teams$/, "team");
  return PLANOS_PAGOS.find((p) => p.toLowerCase() === n) ?? null;
}

/** Pure: os planos do selo, canônicos, sem repetição e na ordem de `PLANOS_PAGOS`. Nome fora da lista sai. */
export function planosOrdenados(planos: readonly string[]): PlanoPago[] {
  const set = new Set(planos.map(canonicalPlanoPago).filter((p): p is PlanoPago => p !== null));
  return PLANOS_PAGOS.filter((p) => set.has(p));
}

/** "Pro, Max e Team". */
function listaPt(nomes: readonly string[]): string {
  return nomes.length <= 1 ? (nomes[0] ?? "") : `${nomes.slice(0, -1).join(", ")} e ${nomes[nomes.length - 1]}`;
}

/**
 * Pure: rótulo e valor do selo como o leitor lê. "sim" = `Plano gratuito` /
 * `sim`; "não" com planos = `Planos` / `Pro, Max e Team` (#15399, e no
 * Manual de Bolso desde o #15501); "não" sem planos (mensagens de erro, linha
 * antiga do guia) = `Plano gratuito` / `não`.
 *
 * @pure
 */
export function planoGratuitoSeloPartes(valor: PlanoGratuitoValor, planos: readonly string[] = []): { label: string; texto: string } {
  const lista = valor === "nao" ? planosOrdenados(planos) : [];
  if (lista.length === 0) return { label: PLANO_GRATUITO_LABEL, texto: planoGratuitoValorTexto(valor) };
  return { label: lista.length === 1 ? "Plano" : "Planos", texto: listaPt(lista) };
}

/** Pure: o texto do selo que vai ao leitor. */
export function formatPlanoGratuitoSelo(valor: PlanoGratuitoValor, planos: readonly string[] = []): string {
  const { label, texto } = planoGratuitoSeloPartes(valor, planos);
  return `${label}: ${texto}`;
}

/**
 * Resultado da leitura do campo (#14679 item 2): união discriminada, sem os
 * estados impossíveis do antigo `{ selo, error }` (os dois preenchidos, ou os
 * dois `null`).
 */
export type ParsedPlanoGratuitoSelo =
  | { kind: "ausente" }
  | { kind: "ok"; selo: PlanoGratuitoSelo }
  | { kind: "erro"; error: string };

/**
 * Pure: lê o campo do rascunho. Ausente (`undefined`/`null`) = item sem selo.
 * Forma errada (valor fora de sim/não, trecho que não é texto) é erro de
 * estrutura; trecho vazio NÃO é erro aqui, é o "selo sem fonte" que
 * `planoGratuitoSeloProblems` recusa com a mensagem certa.
 *
 * @pure
 */
export function parsePlanoGratuitoSelo(raw: unknown): ParsedPlanoGratuitoSelo {
  if (raw === undefined || raw === null) return { kind: "ausente" };
  if (typeof raw !== "object" || Array.isArray(raw)) return { kind: "erro", error: 'esperado { "valor": "sim" | "nao", "trecho": "…" }' };
  const r = raw as Record<string, unknown>;
  const valorRaw = typeof r.valor === "string" ? r.valor.trim().toLowerCase() : r.valor;
  const valor = valorRaw === "não" ? "nao" : valorRaw;
  if (valor !== "sim" && valor !== "nao") return { kind: "erro", error: `valor ${JSON.stringify(r.valor)} inválido (use "sim" ou "nao")` };
  if (r.trecho !== undefined && typeof r.trecho !== "string") return { kind: "erro", error: "trecho não é texto" };
  if (r.planos !== undefined && (!Array.isArray(r.planos) || r.planos.some((p) => typeof p !== "string"))) {
    return { kind: "erro", error: 'planos não é uma lista de nomes (ex.: ["Pro", "Max"])' };
  }
  const planos = Array.isArray(r.planos) ? (r.planos as string[]).map((p) => p.trim()).filter(Boolean) : [];
  return {
    kind: "ok",
    selo: { valor, trecho: typeof r.trecho === "string" ? r.trecho.trim() : "", ...(planos.length > 0 ? { planos } : {}) },
  };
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

/**
 * Menções a "grátis" que NÃO falam do plano gratuito (#14538, fleet da PR
 * #14672): teste grátis de plano pago ("Start a free trial of Claude Max"),
 * "todos os planos pagos"/"all paid plans". Saem do texto antes do teste.
 *
 * As até 4 palavras entre "all"/"todos os" e "paid"/"pagos" nunca são uma
 * palavra de gratuito (#14689): "all free and paid users" inclui o gratuito, e
 * engolir o "free" ali fazia `Plano gratuito: não` passar com essa fonte.
 * "Sem custo adicional/extra" é o pago sem cobrança a mais, não o gratuito (#15386).
 */
const NOT_FREE_WORD_GAP = String.raw`(?:(?!free\b|gratuit|gr[áa]tis\b|gra[çc]a\b|custo)[^\s,.;]+\s+){0,4}?`;
const NOT_FREE_PLAN_RE = new RegExp(
  String.raw`\bfree[\s-]+trials?\b|\bsem\s+custos?\s+(adiciona(l|is)|extras?)\b|\btrial\s+gratuit[oa]\b|\bteste\s+(gr[áa]tis|gratuito)\b|\bper[íi]odo\s+(de\s+teste\s+)?gratuito\b` +
    String.raw`|\b(de\s+gra[çc]a|sem\s+custos?)\s+(por|durante|nos?\s+primeiros?)\s+(?:\S+\s+)?(dias?|semanas?|m[eê]s(es)?)\b` +
    String.raw`|\b(all|every)\s+(users?|plans?|customers?|subscribers?)?\s*${NOT_FREE_WORD_GAP}paid\s*(users?|plans?|subscribers?)?\b` +
    String.raw`|\btodos\s+os\s+(planos|usu[áa]rios|assinantes)\s+${NOT_FREE_WORD_GAP}pag(os|antes)\b`,
  "gi",
);
/**
 * Negações que NÃO excluem o gratuito (#14679 item 5): "Free plan users don't
 * need to pay", "Usuários gratuitos não precisam pagar nada", "Free users, not
 * just paid ones, can use it". Saem do texto antes do teste de negação. O
 * verbo depois de "need to" (upgrade, pay, subscribe…) sai junto, para que um
 * "don't need to upgrade" não caia no "upgrade" de `FREE_NEG_AFTER`.
 */
const BENIGN_NEGATION_RE =
  /\b(?:don't|do\s+not|doesn't|does\s+not|won't|will\s+not|n[ãa]o)\s+(?:need|needs|precisa(?:m|r[ãa]o)?)(?:\s+(?:to|de))?(?:\s+(?:upgrade|pay|subscribe|sign\s+up|pagar|assinar|fazer\s+upgrade))?\b|\bnot\s+(?:just|only)\b|\bn[ãa]o\s+(?:s[óo](?=[\s,.;]|$)|apenas\b|somente\b)/gi;
/**
 * "sim": a fonte menciona o plano gratuito (ou todos os planos/usuários).
 * Entre "all"/"every" e "plans"/"users" cabe UMA palavra de marca ("all Claude
 * plans", #15397), nunca "paid"/"pagos" (e "all paid plans" já saiu antes, em
 * `NOT_FREE_PLAN_RE`). "De graça" e "sem custo" também contam (#15386).
 */
const FREE_PLAN_BRAND_GAP = String.raw`(?:(?!(?:paid|pag\w*|teams|${PLANOS_PAGOS.join("|")})\b)[\w-]+\s+)?`;
const FREE_PLAN_RE = new RegExp(
  String.raw`\bfree\b|\bgratuit[oa]s?\b|\bgr[áa]tis\b|\bde\s+gra[çc]a\b|\bsem\s+custos?\b` +
    String.raw`|\ball\s+${FREE_PLAN_BRAND_GAP}(users|plans)\b|\bevery\s+${FREE_PLAN_BRAND_GAP}(user|plan)\b|\btodos\s+os\s+(planos|usu[áa]rios)\b`,
  "i",
);
/**
 * O gratuito EXCLUÍDO, com a negação antes ("not available on the Free plan",
 * "exceto no plano gratuito", "no longer available to free users") ou depois
 * ("Free plan users cannot access", "Free users lose access", "Free users must
 * upgrade"). Gratuito no FUTURO ou condicional ("coming soon to Free", "free
 * users will get it later", "terão acesso em breve", "can join the waitlist",
 * "can upgrade") também não é incluído: conta como excluído.
 */
const FREE_WORD = String.raw`(free|gratuit[oa]s?|gr[áa]tis|de\s+gra[çc]a|sem\s+custos?)`;
// Sem "no" solto: em português é preposição ("no plano gratuito").
const FREE_NEG_BEFORE = String.raw`(not|isn't|aren't|n[ãa]o|no\s+longer|except|excluding|exceto|menos|coming|soon|then|later|em\s+breve)`;
const FREE_NEG_AFTER = String.raw`(cannot|can't|can\s?not|not|don't|doesn't|isn't|aren't|won't|n[ãa]o|nem|no\s+longer|lose|loses|losing|perder[ãa]o|must\s+upgrade|need\s+to\s+upgrade|needs\s+to\s+upgrade|will\s+need|can\s+upgrade|upgrade|precisa(m)?\s+assinar|podem\s+assinar|excluded|exclu[íi]dos?|unavailable|indispon[íi]vel|coming|soon|later|em\s+breve|ter[ãa]o|will\s+get|will\s+have|waitlist|wait\s*list|lista\s+de\s+espera)`;
const FREE_PLAN_NEGATED_RE = new RegExp(
  String.raw`\b${FREE_NEG_BEFORE}\b[^.;]{0,40}\b${FREE_WORD}\b|\b${FREE_WORD}\b[^.;]{0,60}\b${FREE_NEG_AFTER}\b`,
  "i",
);
/** "não": a fonte menciona plano pago. Nome de plano só com maiúscula ("Pro", não "pro" coloquial) ou "plano Pro". */
const PAID_PLAN_NAME_RE = /\b(Pro|Max|Ultra|Team|Teams|Enterprise|Business|Plus|Premium)\b|\bplanos?\s+(pro|max|ultra|team|plus|premium)\b/;
const PAID_PLAN_WORD_RE = /\b(paid|pagos?|assinantes? pagantes?|enterprise)\b/i;

/**
 * Pure: o trecho diz que o plano gratuito está INCLUÍDO? Menção ao gratuito
 * (fora de teste grátis e de "todos os planos pagos") sem negação dos dois lados.
 *
 * @pure
 */
export function trechoIncluiPlanoGratuito(trecho: string): boolean {
  const t = trecho.replace(NOT_FREE_PLAN_RE, " ");
  return FREE_PLAN_RE.test(t) && !FREE_PLAN_NEGATED_RE.test(t.replace(BENIGN_NEGATION_RE, " "));
}

/**
 * Pure: o trecho cita plano pago?
 *
 * @pure
 */
export function trechoCitaPlanoPago(trecho: string): boolean {
  return PAID_PLAN_NAME_RE.test(trecho) || PAID_PLAN_WORD_RE.test(trecho);
}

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
  /**
   * #15399: o canal mostra os planos no lugar de "Plano gratuito: não" (Claude
   * em Dia e Atualiza AI). Com `true`, selo "não" sem `planos` é recusado:
   * trecho que só diz "paid plans", sem nomear os planos, fica sem selo.
   */
  exigePlanos?: boolean;
}

/** Pure: o plano (canônico) está escrito no trecho? Nome com maiúscula, ou depois de "plano(s)"/antes de "plan(s)". */
export function trechoNomeiaPlano(trecho: string, plano: PlanoPago): boolean {
  const nome = plano === "Team" ? "Teams?" : plano;
  return (
    new RegExp(String.raw`\b${nome}\b`).test(trecho) ||
    new RegExp(String.raw`\bplan(?:o|os|s)?\s+${nome}\b|\b${nome}\s+plans?\b`, "i").test(trecho)
  );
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
  const t80 = selo.trecho.slice(0, 80);
  const semTesteGratis = selo.trecho.replace(NOT_FREE_PLAN_RE, " ");
  if (selo.valor === "sim" && !FREE_PLAN_RE.test(semTesteGratis)) {
    out.push(`${w}: "${formatPlanoGratuitoSelo("sim")}" com trecho que não menciona o plano gratuito ("${t80}")`);
  } else if (selo.valor === "sim" && !trechoIncluiPlanoGratuito(selo.trecho)) {
    out.push(`${w}: "${formatPlanoGratuitoSelo("sim")}" com trecho que exclui o plano gratuito ("${t80}")`);
  }
  if (selo.valor === "nao" && !trechoCitaPlanoPago(selo.trecho)) {
    out.push(`${w}: "${formatPlanoGratuitoSelo("nao")}" com trecho que não menciona plano pago ("${t80}")`);
  } else if (selo.valor === "nao" && trechoIncluiPlanoGratuito(selo.trecho)) {
    out.push(`${w}: "${formatPlanoGratuitoSelo("nao")}" com trecho que inclui o plano gratuito ("${t80}")`);
  }
  out.push(...planosDoSeloProblems(selo, c));
  return out;
}

/**
 * Pure (#15399): a lista de planos do selo. Só existe com "não"; cada nome é um
 * plano conhecido (`PLANOS_PAGOS`) escrito no trecho; com `exigePlanos`, selo
 * "não" sem a lista é recusado.
 *
 * @pure
 */
function planosDoSeloProblems(selo: PlanoGratuitoSelo, c: PlanoGratuitoSeloCheck): string[] {
  const out: string[] = [];
  const w = c.where;
  const planos = selo.planos ?? [];
  if (selo.valor === "sim") {
    if (planos.length > 0) out.push(`${w}: selo "${formatPlanoGratuitoSelo("sim")}" com lista de planos (a lista só vale no lugar de "não", #15399)`);
    return out;
  }
  if (planos.length === 0) {
    if (c.exigePlanos) {
      out.push(
        `${w}: selo "não" sem a lista de planos: grave em "planos" os planos que o trecho nomeia (ex.: ["Pro", "Max"]); trecho que só diz "paid plans", sem nomear, fica sem selo (#15399)`,
      );
    }
    return out;
  }
  for (const p of planos) {
    const canon = canonicalPlanoPago(p);
    if (!canon) {
      out.push(`${w}: plano "${p}" fora da lista conhecida (${PLANOS_PAGOS.join(", ")}) (#15399)`);
    } else if (!trechoNomeiaPlano(selo.trecho, canon)) {
      out.push(`${w}: plano "${canon}" não está escrito no trecho do selo ("${selo.trecho.slice(0, 80)}") — liste só os planos que a fonte nomeia (#15399)`);
    }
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
//
// Formato no guia (regra em `context/selo-plano-gratuito.md` §Manual de Bolso):
//
//   Plano gratuito: sim
//   Fonte: https://{página oficial} — "{frase literal da página}"
//
// no lugar de "não", os planos que a fonte nomeia (#15501, mesmo formato dos
// e-mails, #15399), em ordem de preço:
//
//   Planos: Pro, Max e Team
//   Fonte: https://{página oficial} — "{frase literal que nomeia os planos}"
//
// e, num passo que pede plano pago, a alternativa gratuita com o próprio selo:
//
//   Alternativa gratuita: {o que fazer}. Plano gratuito: sim
//   Fonte: https://{página oficial} — "{frase literal da página}"
//
// "Fonte:" é a próxima linha não vazia depois do selo. O trecho vem da linha
// "Fonte:" ou, na linha do selo, do que está depois do link. Ênfase markdown
// (`**Plano gratuito:** sim`, `Plano gratuito: **sim**`) é aceita.

/** Prefixo de linha aceito: citação `>`, marcador de lista. */
const LINE_PREFIX = String.raw`^\s*(?:>\s*)*(?:[-+]\s+|\d+[.)]\s+)?`;
/** O valor fecha o selo: fim de linha, pontuação, "Fonte" ou link. "Plano gratuito: não há…" não é selo. */
const VALOR_END = String.raw`(sim|n[ãa]o)(?=\s*(?:$|[(\[—–.,;:-]|fonte\b|https?:))`;
/** Selo do guia/passo: a linha É o selo. */
const GUIDE_SELO_RE = new RegExp(`${LINE_PREFIX}plano\\s+gratuito\\s*:\\s*${VALOR_END}`, "i");
/** Um plano pago pelo nome ("Teams" vira "Team" em `canonicalPlanoPago`). */
const PLANO_NOME = String.raw`(?:${PLANOS_PAGOS.join("|")}|Teams)\b`;
/** "Pro", "Pro e Max", "Pro, Max e Team". */
const PLANOS_LISTA = String.raw`${PLANO_NOME}(?:\s*,\s*${PLANO_NOME})*(?:\s+e\s+${PLANO_NOME})?`;
/** O fim da lista: fim de linha, pontuação, "Fonte" ou link (mesma regra de `VALOR_END`). */
const LISTA_END = String.raw`(?=\s*(?:$|[(\[—–.,;:-]|fonte\b|https?:))`;
/**
 * #15501: o "não" do guia como os e-mails mostram, `Planos: Pro, Max e Team`
 * (`Plano: Enterprise` com um só). A linha É o selo e a lista só tem planos
 * conhecidos: "Plano: assinar o Pro" não é selo.
 */
const GUIDE_PLANOS_RE = new RegExp(`${LINE_PREFIX}(planos?)\\s*:\\s*(${PLANOS_LISTA})${LISTA_END}`, "i");
/** A lista de planos em qualquer posição, fechada como `SELO_ANYWHERE_RE`. */
const PLANOS_ANYWHERE_RE = new RegExp(String.raw`\bplanos?\s*:\s*${PLANOS_LISTA}(?![\p{L}\p{N}])(?!\s+[\p{L}\p{N}])`, "iu");
/** Alternativa gratuita de um passo, com o selo no fim. */
const GUIDE_ALT_SELO_RE = new RegExp(`${LINE_PREFIX}alternativa\\s+gratuita\\s*:.*\\bplano\\s+gratuito\\s*:\\s*${VALOR_END}`, "i");
/**
 * Linha que começa com "Alternativa gratuita:" (frase corrida com "alternativa
 * gratuita" não conta). Heading (`## Alternativa gratuita: …`) também conta:
 * heading nunca carrega selo, então cai em "sem o selo".
 */
const GUIDE_ALT_LINE_RE = new RegExp(`${LINE_PREFIX}(?:#{1,6}\\s+)?alternativa\\s+gratuita\\s*:`, "i");
/**
 * "Plano gratuito: sim/não" em QUALQUER posição, seguido de algo que não é
 * palavra ("Plano gratuito: não há…" fica de fora). Casa aqui e não é selo de
 * linha própria = selo fora do formato (meio de frase, heading, tabela,
 * `código`), que o lint não confere e por isso recusa.
 */
const SELO_ANYWHERE_RE = /\bplano\s+gratuito\s*:\s*(sim|n[ãa]o)(?![\p{L}\p{N}])(?!\s+[\p{L}\p{N}])/iu;

/**
 * Pure: a linha traz "Plano gratuito: sim/não" fora de uma linha própria de
 * selo (meio de frase, heading, célula de tabela, código)?
 *
 * @pure
 */
export function isSeloForaDeLinhaPropria(line: string): boolean {
  const p = plainLine(line);
  return (SELO_ANYWHERE_RE.test(p) || PLANOS_ANYWHERE_RE.test(p)) && matchSeloLine(line) === null;
}
/** Linha "Fonte:" (aceita citação, lista e negrito, que `plainLine` já tirou). */
const GUIDE_FONTE_LINE_RE = new RegExp(`${LINE_PREFIX}fonte\\b`, "i");
const URL_RE = /https?:\/\/[^\s)>\]"“”]+/g;
/** Trecho literal da fonte, entre aspas retas ou tipográficas. */
const QUOTED_RE = /“([^”]+)”|"([^"]+)"/;

/** Tira ênfase markdown para ler o selo (os links saem da linha original). */
function plainLine(line: string): string {
  return line.replace(/[*_]/g, "");
}

function lineUrls(line: string): string[] {
  return (line.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:!?]+$/, ""));
}

interface SeloLine {
  valor: PlanoGratuitoValor;
  alternativa: boolean;
  /** #15501: os planos da linha `Planos: …`, como escritos; ausente na linha "Plano gratuito:". */
  planos?: string[];
  /** #15501: a linha `Planos: …` como está escrita (rótulo e lista), para conferir a forma canônica. */
  escrito?: string;
}

/** Pure: lê uma linha como selo; `null` quando a linha não é selo. */
function matchSeloLine(line: string): SeloLine | null {
  const p = plainLine(line);
  const alt = GUIDE_ALT_SELO_RE.exec(p);
  const m = alt ?? GUIDE_SELO_RE.exec(p);
  if (m) return { valor: m[1].toLowerCase() === "sim" ? "sim" : "nao", alternativa: alt !== null };
  const pl = GUIDE_PLANOS_RE.exec(p);
  if (!pl) return null;
  const planos = pl[2].split(/\s*,\s*|\s+e\s+/i).map((x) => x.trim()).filter(Boolean);
  return { valor: "nao", alternativa: false, planos, escrito: `${pl[1]}: ${pl[2].replace(/\s+/g, " ").trim()}` };
}

function quoted(s: string): string {
  const m = QUOTED_RE.exec(s.replace(URL_RE, " "));
  return (m?.[1] ?? m?.[2] ?? "").trim();
}

/** O que vem depois do 1º link da linha (aspas antes dele são do texto do guia, não da fonte). */
function afterFirstUrl(line: string): string {
  const m = /https?:\/\/[^\s)>\]"“”]+/.exec(line);
  return m ? line.slice(m.index + m[0].length) : "";
}

/** Um selo de guia, como o lint lê. */
export interface GuideSelo {
  /** Linha do selo (1-based). */
  line: number;
  valor: PlanoGratuitoValor;
  /** Frase da fonte entre aspas; vazia = selo sem trecho (recusado). */
  trecho: string;
  /** Links citados na linha do selo e na linha "Fonte:" logo abaixo. */
  urls: string[];
  /** A linha é a alternativa gratuita de um passo. */
  alternativa: boolean;
  /** #15501: os planos da linha `Planos: …` (selo "não" no formato novo). Ausente na linha "Plano gratuito:". */
  planos?: string[];
  /** #15501: a linha `Planos: …` como está escrita, para conferir rótulo e ordem. */
  escrito?: string;
}

/**
 * Pure: os selos de um guia em Markdown, na ordem do texto.
 *
 * @pure
 */
export function parseGuideSelos(markdown: string): GuideSelo[] {
  const lines = markdown.split(/\r?\n/);
  const out: GuideSelo[] = [];
  lines.forEach((line, i) => {
    const sel = matchSeloLine(line);
    if (!sel) return;
    const next = lines.slice(i + 1).find((l) => l.trim() !== "") ?? "";
    const fonte = GUIDE_FONTE_LINE_RE.test(plainLine(next)) ? next : "";
    out.push({
      line: i + 1,
      valor: sel.valor,
      trecho: quoted(fonte) || quoted(afterFirstUrl(line)),
      urls: [...new Set([...lineUrls(line), ...lineUrls(fonte)])],
      alternativa: sel.alternativa,
      ...(sel.planos ? { planos: sel.planos, escrito: sel.escrito } : {}),
    });
  });
  return out;
}

/**
 * Pure (#15501): o texto canônico de um selo do guia, como o leitor lê
 * ("Plano gratuito: sim", "Planos: Pro e Max"). É o que o gate compara entre
 * o `.md` e o HTML.
 *
 * @pure
 */
export function guideSeloTexto(s: Pick<GuideSelo, "valor" | "planos">): string {
  return formatPlanoGratuitoSelo(s.valor, s.planos ?? []);
}

/**
 * Pure: os links que sustentam os selos do guia (sem repetição), para o
 * chamador buscar o texto de cada fonte e conferir o trecho.
 *
 * @pure
 */
export function guideSeloSourceUrls(markdown: string): string[] {
  return [...new Set(parseGuideSelos(markdown).flatMap((s) => s.urls))];
}

/**
 * Pure: o guia diz, no topo, se roda no plano gratuito? "Topo" = antes da
 * primeira seção `## `. Guia sem selo no topo não é erro (sem fonte oficial,
 * o selo fica de fora), só aviso.
 *
 * @pure
 */
export function guideHasTopSelo(markdown: string): boolean {
  const lines = markdown.split(/\r?\n/);
  const firstSection = lines.findIndex((l) => /^##\s/.test(l));
  const top = firstSection === -1 ? lines : lines.slice(0, firstSection);
  return top.some((l) => {
    const s = matchSeloLine(l);
    return s !== null && !s.alternativa;
  });
}

/** Texto de uma fonte buscada, ou o motivo de não ter aberto. */
export type GuideSourceText = { texto: string } | { erro: string };

export interface GuideSeloOptions {
  /**
   * Texto de cada fonte citada (URL → texto da página, ou motivo de não ter
   * aberto). Presente: o trecho de cada selo tem de estar, literal, no texto
   * de um dos links do selo. Ausente: modo offline, sem a conferência contra
   * a página (o chamador tem de dizer isso, ver `checkGuideSelos`).
   */
  sourceTextsByUrl?: ReadonlyMap<string, GuideSourceText>;
}

/**
 * Pure (#14538): confere os selos de um guia do Manual de Bolso em Markdown.
 * Cada selo precisa de link oficial (na linha do selo ou na linha "Fonte:"
 * logo abaixo) e do trecho literal da fonte entre aspas, que tem de falar do
 * plano na direção do valor e, com `sourceTextsByUrl`, estar na página. Linha
 * "Alternativa gratuita:" sem o próprio selo "sim" também é recusada.
 *
 * @pure
 */
export function guideSeloProblems(
  markdown: string,
  isOfficialUrl: (url: string) => boolean,
  opts: GuideSeloOptions = {},
): string[] {
  const out: string[] = [];
  markdown.split(/\r?\n/).forEach((line, i) => {
    const p = plainLine(line);
    if (GUIDE_ALT_LINE_RE.test(p) && !GUIDE_ALT_SELO_RE.test(p)) {
      out.push(`linha ${i + 1}: "Alternativa gratuita:" sem o selo "${formatPlanoGratuitoSelo("sim")}" no fim da linha (a alternativa também só entra com fonte oficial)`);
    }
    if (isSeloForaDeLinhaPropria(line)) {
      out.push(`linha ${i + 1}: selo de plano gratuito fora de linha própria (meio de frase, heading, tabela ou código): ponha "Plano gratuito: sim/não" numa linha só dele, com a Fonte logo abaixo`);
    }
  });
  for (const s of parseGuideSelos(markdown)) {
    const where = `linha ${s.line}`;
    if (s.alternativa && s.valor !== "sim") {
      out.push(`${where}: alternativa gratuita com "${formatPlanoGratuitoSelo(s.valor)}" (a alternativa precisa ser "${formatPlanoGratuitoSelo("sim")}")`);
    } else if (s.valor === "nao" && !s.planos) {
      // #15501: o "não" do guia mostra os planos, como os e-mails (#15399).
      out.push(
        `${where}: "${formatPlanoGratuitoSelo("nao")}" não é mais o formato do guia: escreva os planos que o trecho da fonte nomeia, em ordem de preço (ex.: "Planos: Pro e Max", "Plano: Enterprise"); trecho que só diz "paid plans", sem nomear, fica sem selo (#15501)`,
      );
    }
    if (s.planos && s.escrito !== undefined) {
      const canonico = guideSeloTexto(s);
      if (s.escrito !== canonico) {
        out.push(`${where}: escreva o selo como "${canonico}" (rótulo no singular com um plano só, planos em ordem de preço, sem repetir) (#15501)`);
      }
    }
    if (s.urls.length === 0) {
      out.push(`${where}: selo de plano gratuito sem fonte (cite o link oficial na mesma linha ou numa linha "Fonte:" logo abaixo)`);
      continue;
    }
    const naoOficiais = s.urls.filter((u) => !isOfficialUrl(u));
    for (const u of naoOficiais) out.push(`${where}: fonte do selo não é oficial (${u})`);
    if (naoOficiais.length > 0) continue;
    // Offline, a "fonte" é o próprio trecho: a busca literal passa e só valem
    // as travas de existência, tamanho e direção.
    let sourceTexts: string[] = [s.trecho];
    if (opts.sourceTextsByUrl) {
      const lidos = s.urls.map((u) => ({ u, r: opts.sourceTextsByUrl?.get(u) ?? { erro: "não buscada" } }));
      const textos = lidos.flatMap(({ r }) => ("texto" in r ? [r.texto] : []));
      if (textos.length > 0) {
        sourceTexts = textos;
      } else {
        for (const { u, r } of lidos) {
          if ("erro" in r) out.push(`${where}: não consegui abrir ${u}: ${r.erro} (sem a página, o trecho do selo não é conferido)`);
        }
      }
    }
    out.push(
      ...planoGratuitoSeloProblems(
        { valor: s.valor, trecho: s.trecho, ...(s.planos ? { planos: s.planos } : {}) },
        { url: s.urls[0], isOfficialUrl, sourceTexts, where },
      ),
    );
  }
  return out;
}

/** Entidades nomeadas comuns em páginas em português e inglês. */
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ", quot: '"', apos: "'", lt: "<", gt: ">",
  rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', mdash: "—", ndash: "–", hellip: "…",
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú",
  Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú",
  agrave: "à", Agrave: "À", acirc: "â", ecirc: "ê", ocirc: "ô", Acirc: "Â", Ecirc: "Ê", Ocirc: "Ô",
  atilde: "ã", otilde: "õ", Atilde: "Ã", Otilde: "Õ", ccedil: "ç", Ccedil: "Ç", uuml: "ü", Uuml: "Ü",
};

/** Decodifica entidades; `&amp;` por último, para `&amp;lt;` não virar `<`. */
function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-zA-Z]+);/g, (all, name: string) => NAMED_ENTITIES[name] ?? all)
    .replace(/&amp;/g, "&");
}

/**
 * Pure: texto de uma página da fonte oficial, para a busca literal do trecho.
 * Tira script/style, tags e entidades (nomeadas e numéricas, como `&#8217;`).
 *
 * @pure
 */
export function planoGratuitoSourceText(html: string): string {
  return decodeEntities(
    html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Pure: os valores dos selos de um guia em Markdown, na ordem do texto.
 *
 * @pure
 */
export function guideSeloValores(markdown: string): PlanoGratuitoValor[] {
  return parseGuideSelos(markdown).map((s) => s.valor);
}

/**
 * Pure (#15501): os selos de um guia em Markdown como o leitor lê, na ordem
 * ("Plano gratuito: sim", "Planos: Pro e Max"). O gate compara esta sequência
 * com a do HTML: lista de planos trocada no HTML também é escrita à mão.
 *
 * @pure
 */
export function guideSeloTextos(markdown: string): string[] {
  return parseGuideSelos(markdown).map(guideSeloTexto);
}

/** Pure: quantos selos há num Markdown. */
export function countGuideSelos(markdown: string): number {
  return guideSeloValores(markdown).length;
}

/**
 * Pure: os valores dos selos do HTML gerado, na ordem, lidos linha a linha
 * (cada bloco `<p>`/`<li>`/`<br>` é uma linha) com a MESMA regra do `.md`.
 * Serve para conferir que o HTML publicado saiu do `.md` conferido.
 *
 * @pure
 */
export function htmlSeloValores(html: string): PlanoGratuitoValor[] {
  const out: PlanoGratuitoValor[] = [];
  for (const b of htmlTextLines(html)) {
    const s = matchSeloLine(b);
    if (s) out.push(s.valor);
  }
  return out;
}

/**
 * Pure (#15501): os selos do HTML gerado como o leitor lê, na ordem, com a
 * MESMA regra de linha do `.md` (ver `guideSeloTextos`).
 *
 * @pure
 */
export function htmlSeloTextos(html: string): string[] {
  const out: string[] = [];
  for (const b of htmlTextLines(html)) {
    const s = matchSeloLine(b);
    if (s) out.push(guideSeloTexto(s));
  }
  return out;
}

/** O HTML em linhas de texto: cada bloco (`<p>`, `<li>`, `<td>`, `<br>`…) vira uma linha. */
function htmlTextLines(html: string): string[] {
  return html
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>|<\/?(p|div|li|ul|ol|h[1-6]|tr|td|th|blockquote|pre|section|article|header|footer)\b[^>]*>/gi, "\n")
    .split("\n")
    .map(planoGratuitoSourceText)
    .filter(Boolean);
}

/**
 * Pure: linhas do HTML com "Plano gratuito: sim/não" fora de linha própria
 * (meio de frase): selo que nem o `.md` nem a sequência de valores enxergam,
 * e que por isso o gate recusa.
 *
 * @pure
 */
export function htmlSelosForaDeLinha(html: string): string[] {
  return htmlTextLines(html).filter(isSeloForaDeLinhaPropria);
}

/** Pure: quantos selos há no HTML gerado (mesma leitura de `htmlSeloValores`). */
export function countHtmlSelos(html: string): number {
  return htmlSeloValores(html).length;
}

