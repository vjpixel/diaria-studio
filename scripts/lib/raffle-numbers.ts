/**
 * raffle-numbers.ts (#2724)
 *
 * Registro determinístico do concurso "ache o erro intencional, ganhe um
 * número pro sorteio". Resolve duas lacunas do §0-replies (Stage 0):
 *
 *   1. Hoje o número é alocado 100% manualmente (lido nos e-mails enviados) —
 *      sem fonte de verdade, risco real de colisão entre edições/ciclos.
 *   2. O rascunho automático de resposta a assinante (Gmail draft) nunca
 *      inclui o número quando o assinante acerta o erro intencional — o
 *      editor precisa adicionar isso manualmente (caso real: Ciclano acertou o
 *      erro da 260629 — papéis de Sol/Luna invertidos no "Por que isso
 *      importa" — e o rascunho saiu sem número).
 *
 * Arquivo de registro: `data/raffle-numbers.json` (gitignored — vive em
 * `data/`, blanket .gitignore). Schema: array de RaffleEntry, keyed por
 * `cycle` (mês do sorteio, formato "AAMM" derivado da edição — ex: edição
 * "260629" → ciclo "2606").
 *
 * Tudo aqui é função pura e testável sem depender de Gmail/LLM ao vivo — a
 * orquestração (ler thread, decidir qual edição a reply referencia, chamar
 * `create_draft`) fica no playbook `orchestrator-stage-0-replies.md`
 * (§0-replies), análogo ao padrão de `filter-subscriber-replies.ts`.
 */

import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "./atomic-write.ts";
import { stripQuotedAndSignature } from "../filter-subscriber-replies.ts";

export interface RaffleEntry {
  /** Ciclo do sorteio — "AAMM", derivado dos 4 primeiros dígitos da edição. */
  cycle: string;
  /** E-mail do assinante (lowercase, usado como chave de idempotência). */
  email: string;
  /** Nome/apelido pra exibição (best-effort, vem do header From). */
  nickname?: string;
  /** Número alocado pro sorteio (sequencial dentro do ciclo, começa em 1). */
  number: number;
  /** Edição (AAMMDD) em que o assinante acertou o erro intencional. */
  edition: string;
  /** ISO timestamp de quando o número foi alocado. */
  issued_at: string;
}

/** Subconjunto do record `_internal/intentional-error.json` (#3222) relevante pro matching. */
export interface IntentionalErrorForMatch {
  category?: string;
  location?: string;
  description?: string;
  correct_value?: string;
  /** (#8877) Irmão de `correct_value` — a grafia/valor ERRADO efetivamente
   * plantado no texto (ex: "OppenAI"). Reply que aponta o erro citando só a
   * forma errada — o jeito mais natural de apontar um typo — não menciona
   * `correct_value`; sem checar este campo, `hasCorrectMatch` fica `false` e
   * o acerto vira falso negativo silencioso. */
  wrong_value?: string;
}

/**
 * Pure: parseia o JSON do registro. Tolerante a arquivo ausente/corrompido —
 * retorna [] (presume zero números emitidos ainda), nunca lança.
 */
export function parseRaffleRegistry(content: string): RaffleEntry[] {
  try {
    const parsed = JSON.parse(content);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is RaffleEntry =>
        e &&
        typeof e.cycle === "string" &&
        typeof e.email === "string" &&
        typeof e.number === "number",
    );
  } catch {
    return [];
  }
}

/** Carrega o registro do disco. Path ausente → []. */
export function loadRaffleRegistry(path: string): RaffleEntry[] {
  if (!existsSync(path)) return [];
  try {
    return parseRaffleRegistry(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/**
 * Subconjunto mínimo aceito por `saveRaffleRegistry` — `AllocateRaffleNumberResult`
 * satisfaz este shape estruturalmente, então o caller comum
 * `saveRaffleRegistry(path, allocateRaffleNumber(...))` funciona sem wrapper.
 */
export interface RaffleRegistrySave {
  entries: RaffleEntry[];
}

/**
 * Grava o registro completo (pretty JSON, determinístico). Usa `writeFileAtomic`
 * (temp file + fsync + rename com retry) em vez de write direto — `data/` é a
 * junction do Google Drive (CLAUDE.md), sujeita a locks/races de sync; write direto
 * arriscaria deixar o JSON truncado/corrompido no meio de uma leitura
 * concorrente ou de um crash mid-write.
 *
 * **Assinatura (#2780):** recebe `{ entries }` (ex: o próprio
 * `AllocateRaffleNumberResult` retornado por `allocateRaffleNumber`), NÃO um
 * `RaffleEntry[]` cru. Antes aceitava o array diretamente — o risco real era
 * o caller persistir o array ORIGINALMENTE carregado (`loadRaffleRegistry`)
 * em vez de `result.entries` (o novo array com a entry recém-alocada),
 * perdendo a alocação silenciosamente. `allocateRaffleNumber` é pura e só
 * retorna um array NOVO quando `isNew=true` — com essa assinatura, o erro de
 * passar o array antigo vira erro de compilação (arrays não têm `.entries`),
 * em vez de bug silencioso descoberto só em produção. Ver §0-replies em
 * `.claude/agents/orchestrator-stage-0-replies.md`.
 */
export function saveRaffleRegistry(path: string, result: RaffleRegistrySave): void {
  writeFileAtomic(path, `${JSON.stringify(result.entries, null, 2)}\n`);
}

/** Pure: deriva o ciclo do sorteio (AAMM) a partir da edição (AAMMDD). */
export function cycleFromEdition(edition: string): string {
  const m = String(edition).match(/^(\d{4})\d{2}$/);
  if (!m) throw new Error(`cycleFromEdition: edição inválida "${edition}" (esperado AAMMDD)`);
  return m[1];
}

const STOPWORDS = new Set([
  "que",
  "para",
  "com",
  "uma",
  "uns",
  "umas",
  "dos",
  "das",
  "este",
  "esta",
  "isso",
  "aquele",
  "aquela",
  "pelo",
  "pela",
  "mas",
  "por",
  "não",
  "nao",
  "foi",
  "era",
  "são",
  "sao",
  "tem",
  "tinha",
]);

/** Normaliza texto: lowercase + remove acentos + colapsa espaço. */
function normalizeText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extrai palavras-chave "significativas": >3 chars fora da stopword list, OU
 * qualquer token puramente numérico (>=1 dígito) — cobre `correct_value`
 * numéricos curtos como "22" (categoria `numeric`) ou "V5" (não puramente
 * numérico, mas >3 chars já cobre versões tipo "v5w2"; tokens tipo "22" ou
 * "7" sozinhos são o caso que o filtro de 3+ chars descartaria).
 */
function significantWords(s: string): string[] {
  return normalizeText(s)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0 && (w.length > 3 || /^\d+$/.test(w)) && !STOPWORDS.has(w));
}

/**
 * Pure: heurística de match entre o corpo de uma reply de assinante e o
 * `intentional_error` declarado em `_internal/intentional-error.json` (#3222)
 * da edição referenciada.
 *
 * Critério (conservador — preferimos falso-negativo a falso-positivo, já que
 * o fallback "sem número" é seguro e o editor revisa o rascunho no gate):
 *   - se `correct_value` está declarado, a reply precisa mencionar pelo menos
 *     1 palavra-chave significativa dele (cobre tanto "errei X, correto é Y"
 *     quanto "Y é o certo");
 *   - E precisa haver overlap de pelo menos 1 palavra-chave significativa com
 *     `description` OU `location` (garante que a reply está falando do erro
 *     certo, não só citando um número que bate por acaso).
 *
 * Sem `correct_value` declarado: cai só no overlap de description/location
 * (sinal mais fraco, mas ainda exige pelo menos 1 termo em comum).
 *
 * Atalhos que dispensam o overlap de description/location (avaliados antes da
 * regra geral acima, todos sobre o corpo já sem citação/assinatura, #9021):
 *   - (#8751) `correct_value` com token distintivo (caixa mista ou
 *     letras+dígitos, ver `hasDistinctiveCorrectMatch`) citado como palavra
 *     inteira;
 *   - (#8877) idem para `wrong_value` — reply que aponta só a grafia plantada;
 *   - (#13918) `wrong_value` de palavra única citado inteiro com termo
 *     significativo da localização (dispensa citar `correct_value`);
 *   - (#9792) `wrong_value` de 2+ palavras (>=6 chars úteis) citado inteiro e
 *     contíguo (`containsWholePhrase`);
 *   - (#10575) só o token de `wrong_value` multi-palavra que difere do
 *     `correct_value` na mesma posição, citado como palavra inteira
 *     (`differingWrongTokens`);
 *   - (#9792) `wrong_value` E `correct_value` (distintos) citados os dois como
 *     palavras inteiras — "X quando deveria ser Y", vale até pra palavra única.
 */
/**
 * (#8751) Token de `correctValue` que identifica o erro sozinho: >=4 chars e
 * com caixa mista não-inicial (ChatGPT, OpenAI, iPhone) ou letras+dígitos
 * (GPT5, Llama4). Match por palavra inteira na reply já
 * normalizada.
 */
function hasDistinctiveCorrectMatch(correctValue: string | undefined | null, bodyNorm: string): boolean {
  if (!correctValue) return false;
  const tokens = correctValue.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 4);
  return tokens.some((t) => {
    const mixedCase = /\p{Lu}/u.test(t.slice(1)) && /\p{Ll}/u.test(t);
    const alnum = /\p{L}/u.test(t) && /\p{N}/u.test(t);
    if (!mixedCase && !alnum) return false;
    const norm = normalizeText(t);
    return new RegExp(`(^|[^a-z0-9])${norm}([^a-z0-9]|$)`).test(bodyNorm);
  });
}

/** (#9792) Normaliza um valor (wrong/correct) pra sequência de tokens alfanuméricos separados por espaço. */
function normalizePhrase(value: string): string {
  return normalizeText(value)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0)
    .join(" ");
}

/** (#9792) `true` quando o valor tem >=2 tokens alfanuméricos e >=6 chars úteis no total. */
function isMultiWordPhrase(value: string | undefined | null): value is string {
  if (!value) return false;
  const phrase = normalizePhrase(value);
  const tokens = phrase.split(" ").filter(Boolean);
  return tokens.length >= 2 && phrase.replace(/ /g, "").length >= 6;
}

/**
 * (#9792) `true` quando a sequência de tokens de `value` aparece na reply como
 * palavras inteiras e contíguas — pontuação/aspas/espaço entre os tokens são
 * ignorados (`"Hugging Race"`, `Hugging-Race` e `hugging race` casam igual).
 */
function containsWholePhrase(value: string, bodyNorm: string): boolean {
  const phrase = normalizePhrase(value);
  if (!phrase) return false;
  const bodyTokens = ` ${bodyNorm.split(/[^a-z0-9]+/).filter(Boolean).join(" ")} `;
  return bodyTokens.includes(` ${phrase} `);
}

/**
 * (#10575) Tokens de `wrongValue` que DIFEREM do token na mesma posição de
 * `correctValue` — a grafia plantada isolada ("Amerika" em "Bank of Amerika" vs
 * "Bank of America"). Só quando os dois valores têm o mesmo número de tokens
 * (2+), pra o alinhamento posicional ser confiável. Cada token devolvido tem
 * >=5 chars, tem letra, não é stopword e não aparece em lugar nenhum de
 * `correctValue` — tokens curtos ou palavras comuns ("race" em "Hugging Race")
 * aparecem por acaso numa reply e não provam acerto sozinhos.
 */
function differingWrongTokens(
  wrongValue: string | undefined | null,
  correctValue: string | undefined | null,
): string[] {
  if (!wrongValue || !correctValue) return [];
  const wrong = normalizePhrase(wrongValue).split(" ").filter(Boolean);
  const correct = normalizePhrase(correctValue).split(" ").filter(Boolean);
  if (wrong.length < 2 || wrong.length !== correct.length) return [];
  const correctSet = new Set(correct);
  return wrong.filter(
    (t, i) =>
      t !== correct[i] &&
      !correctSet.has(t) &&
      t.length >= 5 &&
      /[a-z]/.test(t) &&
      !STOPWORDS.has(t),
  );
}

/** (#11056) Distância de Levenshtein simples (strings curtas: tokens de typo). */
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** (#11056) Teto de tokens do corpo limpo pra valer o match "reply terse". */
const TERSE_REPLY_MAX_TOKENS = 8;

/**
 * (#11056) wrong_value de PALAVRA ÚNICA em minúscula pura ("Amazom") — não passa
 * no check de token distintivo (#8877). Aceita quando (1) o corpo limpo (sem
 * citação/assinatura) é curto (reply terse), (2) o token aparece nele como
 * palavra inteira e (3) o token é um TYPO plantado: >=5 chars, só letras, não
 * stopword e a 1-2 edições de algum token CAPITALIZADO do correct_value (nome
 * próprio/marca; sem ser igual a ele). Palavra comum que o editor trocou por outra (distância grande) segue
 * exigindo contexto — evita o falso positivo que o #8877 queria evitar.
 */
function isTerseSingleWordTypoHit(
  error: IntentionalErrorForMatch,
  bodyNorm: string,
): boolean {
  if (!error.wrong_value || !error.correct_value) return false;
  const wrongTokens = normalizePhrase(error.wrong_value).split(" ").filter(Boolean);
  if (wrongTokens.length !== 1) return false;
  const wrong = wrongTokens[0]!;
  if (wrong.length < 5 || !/^[a-z]+$/.test(wrong) || STOPWORDS.has(wrong)) return false;
  const bodyTokens = bodyNorm.split(/[^a-z0-9]+/).filter(Boolean);
  if (bodyTokens.length === 0 || bodyTokens.length > TERSE_REPLY_MAX_TOKENS) return false;
  if (!bodyTokens.includes(wrong)) return false;
  // Só nome próprio/marca (token do correct_value com inicial MAIÚSCULA no
  // original): "Amazom" vs "Amazon" é typo plantado; "milhões" vs "bilhões" são
  // duas palavras reais a 1 edição — sem dicionário, a inicial maiúscula é o
  // que separa os dois casos (guard do #9792 "só um dos dois, sem contexto").
  return error.correct_value
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => /^\p{Lu}/u.test(t))
    .map((t) => normalizePhrase(t))
    .some((c) => {
      const d = editDistance(wrong, c);
      return d >= 1 && d <= 2;
    });
}

export function matchesIntentionalError(
  replyBody: string,
  error: IntentionalErrorForMatch,
): boolean {
  if (!replyBody || !replyBody.trim()) return false;
  // #9021: os TRÊS checks de acerto rodam sobre o corpo SEM citação/assinatura.
  // A citação do e-mail original é o texto que a edição publicou — contém o
  // wrong_value verbatim (#8877/#8952) e, sempre que a mesma edição grafa a
  // marca corretamente em outro item, também o correct_value ("A OpenAI
  // lançou…" num destaque, "OppenAI" plantado em outro). Sem isolar a
  // citação, um "Obrigado!" + quote ganhava número. `stripQuotedAndSignature`
  // é a mesma heurística de `filter-subscriber-replies.ts`.
  const bodyNorm = normalizeText(stripQuotedAndSignature(replyBody));

  const correctWords = error.correct_value ? significantWords(error.correct_value) : [];
  const descWords = [
    ...(error.description ? significantWords(error.description) : []),
    ...(error.location ? significantWords(error.location) : []),
  ];

  if (correctWords.length === 0 && descWords.length === 0) return false;

  const hasCorrectMatch =
    correctWords.length === 0 || correctWords.some((w) => bodyNorm.includes(w));
  const hasDescMatch = descWords.length === 0 || descWords.some((w) => bodyNorm.includes(w));

  // #8751: resposta terse ("ChatGPT, e não ChatGTP") só cita a palavra
  // corrigida, sem repetir o contexto descritivo. Quando o correct_value tem
  // um token DISTINTIVO (nome de marca/produto: caixa mista tipo "ChatGPT"/
  // "OpenAI", ou letras+dígitos tipo "GPT5") e ele aparece como palavra
  // inteira na reply, isso já basta — a chance de match espúrio é baixa.
  // Número puro ("22") ou palavra comum seguem exigindo o contexto.
  if (hasDistinctiveCorrectMatch(error.correct_value, bodyNorm)) return true;

  // #8877: mesma régua, mas pro lado ERRADO — reply que aponta o typo citando
  // só a grafia plantada ("OppenAI") nunca menciona o correct_value ("OpenAI"),
  // então o check acima não dispara. Se wrong_value tem um token distintivo e
  // ele aparece como palavra inteira na reply (fora da citação), é acerto — a
  // reply está citando exatamente o texto errado que o editor plantou.
  if (hasDistinctiveCorrectMatch(error.wrong_value, bodyNorm)) return true;

  // #13918: a grafia errada inteira + localização explícita também provam
  // acerto em resposta longa, mesmo sem citar a correção. Exigir evidência
  // real da localização (não o default true de hasDescMatch) e palavras
  // inteiras evita aceitar ausência de contexto ou substrings incidentais.
  if (
    error.wrong_value &&
    normalizePhrase(error.wrong_value).split(" ").length === 1 &&
    normalizePhrase(error.wrong_value) !== normalizePhrase(error.correct_value ?? "") &&
    containsWholePhrase(error.wrong_value, bodyNorm) &&
    significantWords(error.location ?? "").some((w) => containsWholePhrase(w, bodyNorm))
  ) {
    return true;
  }

  // #11056: reply terse com wrong_value de palavra única que é typo do
  // correct_value ("Amazom" -> "Amazon"), mesmo sem token distintivo.
  if (isTerseSingleWordTypoHit(error, bodyNorm)) return true;

  // #9792: wrong_value de VÁRIAS palavras citado inteiro ("Hugging Race") é
  // prova de acerto mesmo sem token distintivo — a sequência exata plantada
  // pelo editor não aparece por acaso numa reply (já sem citação). Palavra
  // única comum ("numero") segue exigindo contexto (ver #8877).
  if (isMultiWordPhrase(error.wrong_value) && containsWholePhrase(error.wrong_value, bodyNorm)) return true;

  // #10575: reply que cita só a PALAVRA errada de um wrong_value multi-palavra
  // ('o erro está na palavra "Amerika"', com "Bank of Amerika" plantado no
  // lugar de "Bank of America"). O token que difere do correct_value é a grafia
  // plantada em si; citado como palavra inteira fora da citação, é acerto.
  if (differingWrongTokens(error.wrong_value, error.correct_value).some((t) => containsWholePhrase(t, bodyNorm))) {
    return true;
  }

  // #9792: reply que cita as DUAS formas, a errada e a certa ("X quando
  // deveria ser Y"), está apontando a correção — vale mesmo pra palavra única.
  if (
    error.wrong_value &&
    error.correct_value &&
    normalizePhrase(error.wrong_value) !== normalizePhrase(error.correct_value) &&
    containsWholePhrase(error.wrong_value, bodyNorm) &&
    containsWholePhrase(error.correct_value, bodyNorm)
  ) {
    return true;
  }

  // Exige sinal real de cada conjunto que existir — quando um conjunto está
  // vazio (ex: sem correct_value), o flag correspondente já é `true` por
  // default acima, então o `&&` efetivamente exige só o(s) conjunto(s) não-vazio(s).
  return hasCorrectMatch && hasDescMatch;
}

/**
 * (#3210) Decide se §0-replies deve tentar o fallback remoto (Beehiiv
 * `get_post_content`) antes de tratar uma edição como "sem erro intencional
 * declarado". Pura — sem I/O, só a decisão a partir do que o caller já
 * carregou localmente.
 *
 * Contrato: só usar o fallback remoto quando NEM o JSON local
 * (`_internal/intentional-error.json` da edição referenciada) NEM a entry no
 * jsonl (`data/intentional-errors.jsonl`) existirem. Se qualquer um dos dois
 * existir, ele já é a fonte determinística — não vale a pena gastar uma
 * chamada de API. Isso evita o bug original (#3210): edição 260709 publicada
 * manualmente nunca teve o sync rodado, então tanto o local quanto o jsonl
 * ficaram vazios, e §0-replies degradava silenciosamente pra "não acertou".
 */
export function decideRemoteFallback(
  localRecord: unknown | null | undefined,
  jsonlEntry: unknown | null | undefined,
): { useRemoteFallback: boolean; reason: "local_json_present" | "jsonl_entry_present" | "both_missing" } {
  if (localRecord != null) return { useRemoteFallback: false, reason: "local_json_present" };
  if (jsonlEntry != null) return { useRemoteFallback: false, reason: "jsonl_entry_present" };
  return { useRemoteFallback: true, reason: "both_missing" };
}

/**
 * (#3210) Regex pra extrair a linha de reveal "Na última edição, …" do
 * conteúdo publicado de uma edição (via `mcp__claude_ai_Beehiiv__get_post_content`,
 * formato markdown-ish — campo `free_web_content`, ver `scripts/lib/schemas/beehiiv.ts`).
 * Mesmo padrão usado por `render-erro-intencional.ts` (`existingRevealRe`) pra
 * ler o reveal já renderizado num `02-reviewed.md` local — aqui aplicado ao
 * texto fetchado do Beehiiv em vez do arquivo local.
 */
const PUBLISHED_REVEAL_RE = /Na\s+[úu]ltima\s+edi[çc][ãa]o,?\s+([^\n]+?)\.\s*(?:\n|$)/i;

/**
 * (#3210) Extrai o reveal do erro intencional da edição ANTERIOR a partir do
 * conteúdo publicado (Beehiiv `get_post_content`) de uma edição JÁ ENVIADA.
 *
 * Por que a edição SEGUINTE, não a própria: a regra editorial (#1079, ver
 * `context/templates/newsletter.md` "Regra HTML/Beehiiv") é que o erro da
 * edição corrente NUNCA aparece no HTML enviado aos leitores — só o reveal do
 * erro da edição ANTERIOR aparece, dentro da seção ERRO INTENCIONAL/SORTEIO.
 * Ou seja: pra recuperar o erro declarado da edição E quando os dados locais
 * de E (jsonl + `_internal/intentional-error.json`) sumiram, o único registro
 * público duradouro é o reveal publicado dentro de E+1 — não dentro da própria
 * E. Se E+1 ainda não foi publicada (cenário comum: mesma sessão que está
 * escrevendo E+1 e só agora percebeu que os dados de E sumiram), esta função
 * retorna `null` e o caller cai de volta no comportamento seguro pré-fix
 * (tratar como "sem erro declarado" / "não acertou").
 *
 * Retorna no shape `IntentionalErrorForMatch` — pronto pra alimentar
 * `matchesIntentionalError` diretamente (`description` = reveal extraído;
 * sem `correct_value` separado porque o reveal já embute a correção em prosa,
 * ver `composeRevealText`).
 */
export function extractPreviousEditionRevealFromPublishedContent(
  content: string,
): IntentionalErrorForMatch | null {
  if (!content) return null;
  const m = content.match(PUBLISHED_REVEAL_RE);
  if (!m) return null;
  const reveal = m[1].trim();
  if (!reveal) return null;
  return { description: reveal };
}

export interface RaffleLookupResult {
  /** Entradas com (cycle, number) — o esperado é 0 ou 1; 2+ é colisão no registro. */
  matches: RaffleEntry[];
  /** Outros ciclos em que o mesmo número existe (ordenados) — o número se repete entre ciclos. */
  otherCycles: string[];
}

/**
 * (#14686) Pure: resolve "número sorteado → dono" num ciclo. O número é
 * sequencial DENTRO do ciclo (`nextRaffleNumber`), então o mesmo número
 * existe em vários ciclos — o ciclo é obrigatório e nunca inferido.
 */
export function lookupRaffleNumber(
  entries: RaffleEntry[],
  cycle: string,
  number: number,
): RaffleLookupResult {
  const matches = entries.filter((e) => e.cycle === cycle && e.number === number);
  const otherCycles = [
    ...new Set(entries.filter((e) => e.cycle !== cycle && e.number === number).map((e) => e.cycle)),
  ].sort();
  return { matches, otherCycles };
}

/** Pure: próximo número sequencial disponível no ciclo (max + 1, default 1). */
export function nextRaffleNumber(entries: RaffleEntry[], cycle: string): number {
  const inCycle = entries.filter((e) => e.cycle === cycle);
  if (inCycle.length === 0) return 1;
  return Math.max(...inCycle.map((e) => e.number)) + 1;
}

export interface AllocateRaffleNumberResult {
  entries: RaffleEntry[];
  entry: RaffleEntry;
  /** `false` quando esta EDIÇÃO específica já tinha número alocado pro email
   * (idempotência por reprocessamento — #achado-260716, revisão do #2724 item 4). */
  isNew: boolean;
}

/**
 * Pure: aloca (ou retorna o já existente) número de sorteio pra `email` no
 * `cycle`, referente ao acerto na edição `edition`.
 *
 * Regra editorial (confirmada com o editor em 260716 — 1 número NOVO por
 * acerto/edição, não 1 número fixo por pessoa por ciclo): o mesmo email pode
 * acumular VÁRIOS números no mesmo ciclo se acertar o erro em mais de uma
 * edição daquele mês — cada acerto correto é um bilhete a mais no sorteio.
 * Idempotência é por (cycle, email, edition): reprocessar a MESMA reply/edição
 * (ex: §0-replies rodando de novo sobre a mesma captura) nunca realoca nem
 * duplica um número pra aquela edição específica — mas uma edição DIFERENTE,
 * mesmo email, mesmo ciclo, sempre ganha número novo.
 *
 * `nowIso` é injetável pra testes determinísticos.
 */
export function allocateRaffleNumber(
  entries: RaffleEntry[],
  params: { cycle: string; email: string; nickname?: string; edition: string },
  nowIso: string = new Date().toISOString(),
): AllocateRaffleNumberResult {
  const emailNorm = params.email.trim().toLowerCase();
  const existing = entries.find(
    (e) => e.cycle === params.cycle && e.email === emailNorm && e.edition === params.edition,
  );
  if (existing) {
    return { entries, entry: existing, isNew: false };
  }
  const entry: RaffleEntry = {
    cycle: params.cycle,
    email: emailNorm,
    nickname: params.nickname,
    number: nextRaffleNumber(entries, params.cycle),
    edition: params.edition,
    issued_at: nowIso,
  };
  return { entries: [...entries, entry], entry, isNew: true };
}
