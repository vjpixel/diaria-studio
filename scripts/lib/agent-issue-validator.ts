/**
 * agent-issue-validator.ts (#1421, #2013, #2730)
 *
 * Cross-check determinístico dos issues retornados por `review-test-email`
 * agent (Haiku). O agent tem viés de encoding em ambientes WSL/locale —
 * vê acentos em URL slugs (Beehiiv normaliza pra ASCII) ou entities HTML
 * encoded como corruption do email body. Caso 260520: 4 iterações do
 * loop verify→fix, ~16 falso-positivos investigados manualmente.
 *
 * Estratégia: pra cada issue de tipo conhecido, validar contra o HTML local
 * (autoritativo). Se ground truth confirma OK, drop como falso-positivo.
 *
 * Tipos validados:
 *   - `email:encoding_drop` — match texto "X" no HTML local; se presente
 *     com acentos corretos, é falso-positivo.
 *   - `email:poll_sig_missing` — verifica se `{{email}}` está na vote URL
 *     do HTML local (#1186: merge-tag mode, sig= removido).
 *   - `email:vote_edition_malformed` — checa se `&edition={AAMMDD}` ou
 *     `?edition={AAMMDD}` aparecem corretamente no HTML.
 *   - `email:link_dead` (#2013) — re-verifica o link com HEAD (fallback GET)
 *     e UA de browser; 2xx/3xx = FP. 403 em *.beehiiv.com = FP de bot-block.
 *   - `email:section_missing` (#2013) — grep da section label no HTML local
 *     (byte-idêntico ao corpo enviado); label presente = FP de truncamento.
 *   - `email:intro_*count_mismatch` (#10308) — "X enviados por mim" conta
 *     links do inbox, não `editor_blocks`; comparar os dois é FP.
 *   - `email:encoding_drop` de emoji em header de seção (#2013) — DS #1936
 *     renderiza headers SEM emoji (stripKickerEmoji); emoji de seção ausente
 *     no header é by-design, não corruption.
 *
 * #2730: o formato REAL de `email:encoding_drop` produzido pelo review-test-email
 * (`.claude/agents/review-test-email.md` K13; era o passo 3e do Processo Beehiiv, arquivado no #14041; mapeado de
 * `lint-test-email-encoding.ts`) é `"{codepoint} '{char}' em '…{context}…'"` — 2
 * termos entre aspas simples (char + context), nunca 1. O checker de FP
 * by-design (`isEncodingDropSectionEmojiByDesign`) exigia exatamente 1 termo —
 * nunca disparava em produção, só nos testes sintéticos com 1 termo só.
 * `extractEncodingDropCharAndContext`/`extractEncodingDropCharTerm`
 * reconhecem os 2 formatos (produção com codepoint, e legado/sintético com 1
 * termo) e mantêm o checker funcionando nos dois casos.
 *
 * #3475: removido `isEncodingDropCalloutMarkerByDesign`/`CALLOUT_MARKER_EMOJIS`
 * (checker de FP pro marcador emoji 📣/📚/🎉 dos boxes de divulgação) — o
 * marcador em si foi removido do sistema (`stripCalloutMarker` não existe
 * mais em `newsletter-render-html.ts`), então a premissa "ausente por design"
 * não é mais verdadeira: esses emoji não entram mais no MD source, e se um
 * dia aparecerem cita-los reportados como `encoding_drop` é sinal real, não FP.
 *
 * Outros tipos passam através (caller decide o que fazer).
 *
 * Não cobre: `unexpected_content`, `formatting` etc — esses precisam
 * julgamento editorial, não validation determinística.
 */

// #4604: `isPostWebRedirectTarget` mora em lint-test-email-link-tracking.ts
// (o detector original do sinal) — reusado aqui pra que a re-verificação de
// `email:link_dead` (isLinkDeadFalsePositive, mais abaixo) reconheça o MESMO
// sinal indireto e não desfaça a correção do #4604 uma camada depois. Ver
// rationale completo no header de `isLinkDeadFalsePositive`.
import { isPostWebRedirectTarget } from "../lint-test-email-link-tracking.ts";
import { safeFetch } from "./safe-fetch.ts";

export interface FilterResult {
  kept: string[];
  dropped: Array<{ issue: string; reason: string }>;
  /** Linhas `info:`: vão para o resumo e nunca impedem o `ok` (#17795). */
  info: string[];
}

/**
 * Une o laudo dos lints com os `issues` do `review-test-email`, sem repetir.
 * `downgraded` é o que o agente rebaixou (erro intencional, K16): sem isto a
 * linha voltaria pela cópia do laudo. Só `email:` pode ser rebaixada. @pure
 */
export function mergeReviewIssues(
  report: readonly string[],
  agent: readonly string[],
  downgraded: ReadonlyArray<{ issue: string; reason: string }> = [],
): string[] {
  const off = new Set(downgraded.map((d) => d.issue).filter((i) => i.startsWith("email:")));
  return [...new Set([...report, ...agent])].filter((i) => !off.has(i));
}

/**
 * Extrai os termos entre aspas (\`'X'\`) numa string de issue. Usado pra
 * pegar a string que o agent acha estar corrompida em encoding_drop.
 * Retorna [] quando não há aspas.
 */
export function extractQuotedTerms(issue: string): string[] {
  const out: string[] = [];
  const re = /'([^']+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(issue)) !== null) {
    out.push(m[1]);
  }
  return out;
}

/**
 * #2730: extrai separadamente `char` e `context` do formato de PRODUÇÃO de
 * `email:encoding_drop` mapeado pelo `review-test-email` agent a partir de
 * `lint-test-email-encoding.ts` (ver `.claude/agents/review-test-email.md`
 * passo 3e): `"email:encoding_drop: {codepoint} '{char}' em '…{source_context}…'"`.
 *
 * Esse formato SEMPRE cita 2 termos entre aspas simples — o char dropado E o
 * contexto ao redor no source — então `extractQuotedTerms(issue).length` é 2,
 * nunca 1. O checker de FP by-design (`isEncodingDropSectionEmojiByDesign`)
 * exigia exatamente 1 termo quoted — bug real do #2730: em produção esse gate
 * NUNCA disparava, então os FPs de emoji by-design (headers de seção) nunca
 * eram dropados de fato, só nos testes sintéticos com 1 termo só.
 *
 * Retorna `{ char, context }` quando o formato de produção é reconhecido
 * (codepoint + char + "em" + context). #4629: um segundo formato, também
 * tolerado (não-canônico — o agent desviou do spec ao vivo na edição 260805,
 * emitindo o codepoint DEPOIS do char, entre parênteses: `"char (U+XXXX) em
 * '…context…'"`), também retorna `{ char, context }` pelo mesmo caminho.
 * Só formatos genuinamente NÃO reconhecidos (nem oficial, nem o alternativo
 * do #4629) retornam `null` — inclui o legado/sintético sem codepoint, usado
 * nos testes originais #2013.
 */
export function extractEncodingDropCharAndContext(
  issue: string,
): { char: string; context: string } | null {
  // Formato oficial (`.claude/agents/review-test-email.md` K13):
  // "U+XXXX 'char' em 'context'" — codepoint primeiro (sem aspas), char entre
  // aspas simples, depois "em", depois o context entre aspas simples.
  const official = issue.match(/U\+[0-9A-Fa-f]{2,8}\s+'([^']+)'\s+em\s+'([^']*)'/i);
  if (official) return { char: official[1], context: official[2] };
  // #4629: formato alternativo observado ao vivo na edição 260805 — o agent
  // desviou do spec e emitiu o codepoint DEPOIS do char, entre parênteses, e
  // o char cru (sem aspas): "char (U+XXXX) em 'context'". Ex real:
  // "email:encoding_drop: 🚨 (U+1F6A8) em 'DESTAQUE 1 | 🚨 SEGURANÇA' — emoji dropado".
  // Tolerar essa ordem evita que emojis by-design (badges de DESTAQUE) sobrevivam
  // ao filtro só porque o agent variou a ordem dos termos — a checagem de
  // by-design abaixo (isEncodingDropSectionEmojiByDesign) depende de conseguir
  // extrair char+context de qualquer um dos 2 formatos.
  const alt = issue.match(/(\S+)\s*\(U\+[0-9A-Fa-f]{2,8}\)\s+em\s+'([^']*)'/i);
  if (alt) return { char: alt[1], context: alt[2] };
  return null;
}

/**
 * #2730: extrai o termo "char" de uma issue `email:encoding_drop`, cobrindo
 * tanto o formato de produção (codepoint + char + context — usa só o char,
 * ignora o context) quanto o formato legado/sintético (exatamente 1 termo
 * quoted na issue inteira, sem codepoint). Retorna `null` quando nenhum dos
 * 2 formatos é reconhecido (issue sem termos, ou múltiplos termos reais sem
 * o padrão de codepoint).
 */
export function extractEncodingDropCharTerm(issue: string): string | null {
  const prod = extractEncodingDropCharAndContext(issue);
  if (prod) return prod.char;
  const terms = extractQuotedTerms(issue);
  if (terms.length === 1) return terms[0];
  return null;
}

/**
 * Pure: decide se uma issue `email:encoding_drop` é falso-positivo
 * cruzando os termos quoted contra o HTML local.
 *
 * Retorna `{ falsePositive: true, reason }` quando todos os termos quoted
 * aparecem no HTML local com acentos preservados (= encoding está OK,
 * agent leu mal). Retorna `{ falsePositive: false }` quando algum termo
 * falta no HTML (= corruption real OU termo não-validável).
 *
 * Quando não há termos extraíveis, retorna `{ falsePositive: false }`
 * pra preservar a issue (não dá pra validar sem termo).
 */
export function isEncodingDropFalsePositive(
  issue: string,
  htmlLocal: string,
): { falsePositive: true; reason: string } | { falsePositive: false } {
  const terms = extractQuotedTerms(issue);
  if (terms.length === 0) return { falsePositive: false };
  const missing = terms.filter((t) => !htmlLocal.includes(t));
  if (missing.length === 0) {
    return {
      falsePositive: true,
      reason: `encoding_drop falso-positivo: termo(s) [${terms.join(", ")}] presentes no HTML com acentos corretos`,
    };
  }
  return { falsePositive: false };
}

/**
 * Pure: decide se uma issue `email:poll_sig_missing` é falso-positivo.
 *
 * #1186: modo merge-tag — a URL de voto NÃO tem mais `sig=`. O check agora
 * só verifica se a URL de voto tem a merge tag de identidade do assinante —
 * `{{poll_token}}` (#4487: token opaco, substitui `{{email}}` cru na URL de
 * voto do e-mail diário desde então — ver `newsletter-render-html.ts`). O
 * check ainda aceita `{{email}}` como sinal válido (arquivos gerados antes
 * do #4487 mergear, ou um eventual rollback) — nunca um regressão silenciosa
 * se algum caminho legado continuar emitindo o merge tag antigo.
 * Historicamente verificava `{{poll_sig}}` — esse campo foi removido do diário.
 */
export function isPollSigMissingFalsePositive(
  htmlLocal: string,
): { falsePositive: true; reason: string } | { falsePositive: false } {
  // #1186: sem sig= na URL — mode merge-tag. Issue poll_sig_missing é sempre
  // falso-positivo agora (a URL sem sig é by-design). Ainda verifica a merge
  // tag de identidade (token opaco #4487, ou o {{email}} legado) pra
  // confirmar que a vote URL existe.
  if (htmlLocal.includes("{{poll_token}}") || htmlLocal.includes("{{email}}")) {
    return {
      falsePositive: true,
      reason: "poll_sig_missing falso-positivo: modo merge-tag (#1186) — sig removido, merge tag de identidade (token opaco #4487 ou {{email}} legado) presente na vote URL",
    };
  }
  return { falsePositive: false };
}

/**
 * Pure: decide se uma issue `email:vote_edition_malformed` é falso-positivo
 * verificando que `edition={AAMMDD}` aparece corretamente no HTML.
 *
 * Tipicamente o agent vê `&amp;edition=` (HTML-encoded) e interpreta como
 * `&edition&` (separador errado). Se `edition={AAMMDD}` está literalmente
 * no HTML (mesmo HTML-escaped), o agent leu mal.
 */
export function isVoteEditionMalformedFalsePositive(
  htmlLocal: string,
  editionDate: string,
): { falsePositive: true; reason: string } | { falsePositive: false } {
  const expected = `edition=${editionDate}`;
  if (htmlLocal.includes(expected) || htmlLocal.includes(`edition=${editionDate.padStart(6, "0")}`)) {
    return {
      falsePositive: true,
      reason: `vote_edition_malformed falso-positivo: ${expected} presente no HTML`,
    };
  }
  return { falsePositive: false };
}

/**
 * #1949: "título sem negrito" é falso-positivo sob o DS #1936 — manchetes são
 * Georgia serif SEM bold por design (hierarquia por tamanho/fonte, não peso).
 *
 * Code-review: SÓ casa issues `email:formatting:` com frase de AUSÊNCIA de
 * negrito. Sem o gate de prefixo, um `email:link_missing` cujo título cita
 * "negrito", ou um defeito INVERSO ("título em negrito demais"), seriam dropados
 * por engano (over-drop = bug real some). `t[íi]tulo.*negrito` (greedy) foi
 * removido — pegava o defeito inverso.
 */
export function isBoldMissingFalsePositive(
  issue: string,
): { falsePositive: true; reason: string } | { falsePositive: false } {
  if (!/^email:formatting:/i.test(issue)) return { falsePositive: false };
  if (/sem\s+negrito|negrito\s+(ausente|faltando)|n[ãa]o\s+est[áa]\s+em\s+negrito/i.test(issue)) {
    return {
      falsePositive: true,
      reason: "DS #1936: manchetes são serif Georgia SEM negrito (hierarquia por tamanho/fonte)",
    };
  }
  return { falsePositive: false };
}

/**
 * #1949: "crédito/caption do É IA? não está em itálico" é falso-positivo sob o
 * DS #1936 — a legenda é sans 12px ink SEM itálico por design.
 *
 * Code-review: SÓ casa `email:formatting:` COM contexto de caption/crédito/
 * legenda (item 11 é específico do crédito do É IA?). Sem isso, um defeito de
 * hierarquia de título que só co-menciona "sem itálico" (ex: "D3 título sem
 * itálico E sem tamanho diferenciado") seria dropado por engano. `italic_literal`
 * (`*texto*` não convertido) é bug REAL — excluído.
 */
export function isItalicMissingFalsePositive(
  issue: string,
): { falsePositive: true; reason: string } | { falsePositive: false } {
  if (!/^email:formatting:/i.test(issue)) return { falsePositive: false };
  if (/italic_literal/i.test(issue)) return { falsePositive: false };
  const mentionsItalicAbsence = /n[ãa]o\s+est[áa]\s+em\s+it[áa]lico|sem\s+it[áa]lico/i.test(issue);
  const captionContext = /cr[ée]dito|caption|legenda|[ée]\s*ia\?/i.test(issue);
  if (mentionsItalicAbsence && captionContext) {
    return {
      falsePositive: true,
      reason: "DS #1936: caption/crédito do É IA? é sans ink SEM itálico",
    };
  }
  return { falsePositive: false };
}

/**
 * #1949: reclamação de merge tag inline não expandida é falso-positivo — a
 * merge tag de identidade de voto (`{{poll_token}}`, #4487; era `{{email}}`
 * até então) é inline POR DESIGN (#1186), o Beehiiv expande no ENVIO.
 *
 * Code-review: SÓ o CONJUNTO FECHADO `{{poll_token}}`/`{{email}}`, e SÓ em
 * issues de link/formatting. Um `{{unknown_field}}`/`{{utm_campaign}}` literal
 * num link É bug real (template var vazada) → NÃO dropar. E
 * `email:subject_mismatch` é SEMPRE blocker (#1645) — nunca dropar, mesmo se
 * o subject contiver `{{...}}`.
 *
 * #1186: `{{poll_sig}}` foi removido (modo merge-tag). #4487: `{{email}}` deu
 * lugar a `{{poll_token}}` (token opaco por assinante) na URL de voto do
 * diário — mantemos os dois no set fechado (o legado nunca deveria mais
 * aparecer em edições novas, mas não custa continuar reconhecendo).
 */
export function isMergeTagUnexpandedFalsePositive(
  issue: string,
): { falsePositive: true; reason: string } | { falsePositive: false } {
  if (!/^email:(link_|formatting:)/i.test(issue)) return { falsePositive: false };
  if (/\{\{\s*(poll_token|email)\s*\}\}/i.test(issue)) {
    return {
      falsePositive: true,
      reason: "merge tag inline de identidade de voto ({{poll_token}} #4487, ou {{email}} legado) expande no envio (#1186)",
    };
  }
  return { falsePositive: false };
}

// ---------------------------------------------------------------------------
// #2013 — 3 classes novas de FP (link_dead falso, section_missing por
// truncamento, encoding_drop de emoji em header de seção)
// ---------------------------------------------------------------------------

/**
 * #2013: Emojis de header de seção da newsletter.
 *
 * O DS #1936 renderiza headers via `renderKicker(label)` que chama
 * `stripKickerEmoji(label)` — o emoji é REMOVIDO na saída HTML. Existe
 * apenas no MD source. Se o agent reporta `encoding_drop` citando um
 * desses emojis como ausente num header, é falso-positivo by-design.
 *
 * Lista derivada de `context/templates/newsletter.md` + `section-naming.ts`.
 *
 * #4629: a tabela de categorias de DESTAQUE em `context/templates/newsletter.md`
 * ("Regras de preenchimento" — CATEGORIA dos destaques) é explicitamente
 * OPEN-ENDED — "Para categorias não listadas, escolher emoji semanticamente
 * próximo. Se nenhum se encaixar bem, criar uma nova categoria com emoji
 * adequado." Ou seja, esta lista NUNCA vai cobrir toda categoria possível; ela
 * cobre a tabela canônica do template + os casos ad-hoc já confirmados ao vivo
 * como ausência by-design (`renderKicker`/`stripKickerEmoji` remove QUALQUER
 * emoji de badge, não só os desta lista — `d.category` em
 * `newsletter-render-html.ts` passa direto por `renderKicker`). Se um novo
 * emoji de categoria aparecer reportado como `encoding_drop` num header/badge
 * e não estiver aqui, é o mesmo FP by-design — adicionar à lista (e ao
 * `SECTION_EMOJI_LABEL_PATTERN` correspondente) em vez de tratar como bug real.
 */
export const SECTION_HEADER_EMOJIS: ReadonlySet<string> = new Set([
  "🚀", // LANÇAMENTOS / LANÇAMENTO
  "📡", // RADAR
  "🛠️", // USE MELHOR / FERRAMENTA (inclui variation selector U+FE0F)
  "🎁", // SORTEIO
  "🙋", // PARA ENCERRAR (base — variantes com skin-tone são prefixadas com este)
  "🙋🏼‍♀️", // PARA ENCERRAR (sequência completa com skin-tone)
  "💼", // MERCADO (categoria de negócios, usado em DESTAQUE labels)
  "🌐", // categoria global/internacional
  "📺", // VÍDEOS
  "🔬", // PESQUISAS / PESQUISA (legacy + categoria)
  "📰", // OUTRAS NOTÍCIAS (legacy)
  "⚖️", // REGULAÇÃO (categoria jurídico/regulação)
  "🇧🇷", // BRASIL
  "📦", // PRODUTO (categoria)
  "🏭", // INDÚSTRIA (categoria)
  "📈", // TENDÊNCIA (categoria)
  "💡", // CONCEITO (categoria)
  "🎭", // CULTURA (categoria)
  "💬", // OPINIÃO (categoria)
  "📊", // DADOS (categoria)
  "🚨", // SEGURANÇA — #4629, confirmado ao vivo 260805 (categoria ad-hoc, não estava na tabela do template)
  "👷", // TRABALHO — #4629, confirmado ao vivo 260805 (categoria ad-hoc, não estava na tabela do template)
  "🔒", // PRIVACIDADE — #16640
]);

/**
 * #2013: Pure — decide se um `email:encoding_drop` reportando emoji ausente
 * é falso-positivo porque o DS #1936 remove emojis de headers por design.
 *
 * Critério: o issue cita exatamente 1 termo entre aspas que é um dos emojis
 * de section header canônicos (SECTION_HEADER_EMOJIS) E a frase menciona
 * explicitamente "header", "seção", "section", "kicker", "título da seção"
 * ou "título de seção" — indicando que a reclamação é sobre um HEADER de seção.
 *
 * Sem o gate de header na frase: emojis multi-propósito (📺, 💼, 🌐) são
 * usados também em links inline e no corpo do email. Um emoji genuinamente
 * corrompido nesse contexto cuja issue mencione o nome da seção (ex: "💼 link
 * quebrado na seção USE MELHOR") seria dropado incorretamente. O gate de
 * header garante que só issues sobre o título/kicker da seção são dropadas.
 *
 * Code-review: NÃO dropa quando há múltiplos termos (um deles pode ser
 * texto real com encoding real, não só o emoji) — nesse caso volta pra
 * checagem normal de `isEncodingDropFalsePositive`.
 */
/**
 * #2730: label canônico que acompanha cada emoji de section header no source
 * MD (`context/templates/newsletter.md` — ex: `**🚀 LANÇAMENTOS**`, emoji
 * imediatamente adjacente ao label). Usado como sinal de confirmação quando a
 * issue segue o formato de PRODUÇÃO (codepoint + char + context extraído do
 * source ao redor do char) — nesse formato a issue nunca menciona a palavra
 * "header"/"seção" literalmente (é só um snippet de ~20 chars ao redor do
 * char no MD cru), então o gate de frase original nunca disparava em issues
 * reais. O contexto de um header genuíno inclui o label adjacente (o emoji
 * está colado nele); emoji multi-propósito (💼/🌐/📺) usado em outro lugar do
 * documento não bate o label canônico da seção correspondente.
 */
const SECTION_EMOJI_LABEL_PATTERN: ReadonlyMap<string, RegExp> = new Map([
  ["🚀", /LAN[ÇC]AMENTOS?/i],
  ["📡", /RADAR/i],
  ["🛠️", /USE MELHOR|FERRAMENTA/i],
  ["🎁", /SORTEIO/i],
  ["🙋", /PARA ENCERRAR/i],
  ["🙋🏼‍♀️", /PARA ENCERRAR/i],
  ["💼", /MERCADO|TRABALHO/i], // #4629: fixtures existentes (ex: test/collect-monthly.test.ts) usam 💼 pra TRABALHO também — 👷 é outra opção observada ao vivo pra mesma categoria, não substitui
  ["🌐", /GLOBAL/i],
  ["📺", /V[ÍI]DEOS?/i],
  ["🔬", /PESQUISAS?/i],
  ["📰", /OUTRAS NOT[ÍI]CIAS?/i],
  ["⚖️", /REGULA[ÇC][ÃA]O/i],
  ["🇧🇷", /BRASIL/i],
  // #4629: categorias adicionais confirmadas ao vivo 260805 + tabela canônica
  // do template (`context/templates/newsletter.md`, "Regras de preenchimento").
  ["📦", /PRODUTO/i],
  ["🏭", /IND[ÚU]STRIA/i],
  ["📈", /TEND[ÊE]NCIA/i],
  ["💡", /CONCEITO/i],
  ["🎭", /CULTURA/i],
  ["💬", /OPINI[ÃA]O/i],
  ["🔒", /PRIVACIDADE/i], // #16640
  ["📊", /DADOS/i],
  ["🚨", /SEGURAN[ÇC]A/i],
  ["👷", /TRABALHO/i],
]);

export function isEncodingDropSectionEmojiByDesign(
  issue: string,
): { falsePositive: true; reason: string } | { falsePositive: false } {
  if (!/^email:encoding_drop/i.test(issue)) return { falsePositive: false };
  // #2730: reconhece o formato de produção (codepoint + char + context) —
  // guarda o context separadamente pra usar como sinal alternativo ao gate
  // de frase abaixo (que nunca bate no formato real, só no legado/sintético).
  const prod = extractEncodingDropCharAndContext(issue);
  const term = prod ? prod.char : extractEncodingDropCharTerm(issue);
  if (term === null) return { falsePositive: false };
  // Verifica se o termo é um emoji de section header (ou começa com um deles —
  // sequências com skin-tone podem ter substring da lista).
  const matchedKey = [...SECTION_HEADER_EMOJIS].find(
    (e) => term === e || term.startsWith(e) || e.startsWith(term),
  );
  if (matchedKey === undefined) return { falsePositive: false };

  if (prod) {
    // #2730: formato de produção — o context (texto ao redor do char no
    // source MD) é o sinal confiável de header genuíno, já que a issue nunca
    // menciona "header"/"seção" literalmente neste formato. Só confirma FP
    // quando o context bate o label canônico do emoji (headers são
    // `**{emoji} {LABEL}**`, adjacentes) — emoji multi-propósito usado em
    // outro lugar do documento não bate e a issue é mantida (conservador).
    const labelPattern = SECTION_EMOJI_LABEL_PATTERN.get(matchedKey);
    if (labelPattern && labelPattern.test(prod.context)) {
      return {
        falsePositive: true,
        reason: `DS #1936: emoji '${term}' é removido de headers por renderKicker/stripKickerEmoji — ausência by-design (#2013, contexto '${matchedKey}' confirma header — #2730)`,
      };
    }
    return { falsePositive: false };
  }

  // Formato legado/sintético (sem codepoint+context): mantém o gate de frase
  // original — precisa mencionar explicitamente header/kicker/seção. Não
  // altera o comportamento pré-#2730 pra esses casos (testes existentes).
  const hasHeaderInPhrase =
    /header|kicker|se[çc][ãa]o|section|t[íi]tulo\s+da\s+se[çc][ãa]o|t[íi]tulo\s+de\s+se[çc][ãa]o/i.test(issue);
  if (!hasHeaderInPhrase) return { falsePositive: false };
  return {
    falsePositive: true,
    reason: `DS #1936: emoji '${term}' é removido de headers por renderKicker/stripKickerEmoji — ausência by-design (#2013)`,
  };
}

/**
 * #2013: Pure — decide se um `email:section_missing` é falso-positivo por
 * leitura truncada do Gmail, fazendo grep do label da seção no HTML local
 * (byte-idêntico ao corpo enviado).
 *
 * O DS #1936 renderiza seções com `renderKicker(label)` que produz HTML com
 * `text-transform:uppercase`. O label textual no HTML é o resultado de
 * `stripKickerEmoji(label)` — sem emoji, mas com o nome original da seção
 * (ex: "LANÇAMENTOS", "Sorteio", "Para encerrar"). Normalizamos para
 * comparação case-insensitive para cobrir variações de capitalização.
 *
 * Extrai o nome da seção da issue via pattern `'section_name'` (aspas) ou
 * o sufixo após `email:section_missing:`. Se o nome normalizado aparecer no
 * HTML local → FP (a seção existe, o agent só leu o email truncado).
 *
 * EXCEÇÃO CRÍTICA (#2317 finding 4): Se a issue já afirma explicitamente que
 * a seção "está presente no newsletter-final.html mas ausente no email" (ou
 * variações desse padrão), isso é um bug REAL de paste-drop, não FP de
 * truncamento. Esse formato é emitido apenas quando o agent já verificou no
 * HTML local E confirmou que a seção consta lá — a issue está sinalizando um
 * drop real no paste Beehiiv. NÃO dropar como FP neste caso.
 *
 * Limitação: match simples por substring — não valida se a seção tem conteúdo.
 * Mas "seção ausente + encontrada no HTML" é sempre FP de truncamento (se o
 * HTML local é correto, a seção está lá e o Beehiiv vai renderizar) — EXCETO
 * quando a issue já incorporou essa lógica e sinaliza paste-drop explícito.
 */
export function isSectionMissingFalsePositive(
  issue: string,
  htmlLocal: string,
): { falsePositive: true; reason: string } | { falsePositive: false } {
  if (!/^email:section_missing/i.test(issue)) return { falsePositive: false };

  // #2317 finding 4: se a issue já afirma que a seção está presente no HTML
  // local mas ausente no email, isso é um bug REAL de paste-drop — NÃO é FP
  // de truncamento. O agent só emite esse formato quando verificou no
  // newsletter-final.html e confirmou que a seção existe lá.
  // Frases que indicam paste-drop confirmado (não FP de truncamento):
  //   "presente no newsletter-final.html mas ausente no email"
  //   "presente no newsletter-final.html"  (formato de paste-drop)
  //   "provavel drop no paste" / "drop no paste"
  if (
    /presente\s+no\s+newsletter[-_]?final\.html/i.test(issue) ||
    /provavel\s+drop\s+no\s+paste|drop\s+no\s+paste\s+beehiiv/i.test(issue)
  ) {
    return { falsePositive: false };
  }

  // Extrair o nome da seção: primeiro tenta aspas simples, depois o texto após ':'
  const quotedTerms = extractQuotedTerms(issue);
  const candidates: string[] = [];

  if (quotedTerms.length > 0) {
    candidates.push(...quotedTerms);
  } else {
    // Fallback: pega o texto após o último ':' e extrai o nome da seção.
    // O formato é "email:section_missing: SECTION_NAME resto_do_texto".
    // Nomes de seção conhecidos são multi-palavra (ex: "OUTRAS NOTÍCIAS", "USE MELHOR",
    // "PARA ENCERRAR") — testar do mais longo para o mais curto. Se nenhum casar,
    // pegar o primeiro token antes do primeiro espaço (heurística simples).
    const colonIdx = issue.lastIndexOf(":");
    if (colonIdx >= 0) {
      const suffix = issue.slice(colonIdx + 1).trim();
      if (suffix.length > 0) {
        // Nomes canônicos em ordem de especificidade (mais longo primeiro).
        const knownSectionNames = [
          "OUTRAS NOTÍCIAS", "OUTRA NOTÍCIA", "USE MELHOR",
          "PARA ENCERRAR", "LANÇAMENTOS", "LANÇAMENTO",
          "RADAR", "SORTEIO", "VÍDEOS", "VÍDEO", "PESQUISAS", "PESQUISA",
          "É IA?", "DESTAQUE",
        ];
        let matched = false;
        for (const name of knownSectionNames) {
          if (suffix.toUpperCase().startsWith(name)) {
            candidates.push(name);
            matched = true;
            break;
          }
        }
        if (!matched) {
          // Heurística: primeiro token separado por espaço ou pontuação
          const firstToken = suffix.split(/\s+/)[0].replace(/[,;:.]$/, "");
          if (firstToken.length > 0) candidates.push(firstToken);
        }
      }
    }
  }

  if (candidates.length === 0) return { falsePositive: false };

  // Normaliza o HTML para comparação: strip de emojis de seção e lowercase
  const htmlNorm = htmlLocal.toLowerCase();

  for (const candidate of candidates) {
    // Remove emojis do início do candidate (o agent pode incluir o emoji do MD)
    const stripped = candidate
      .replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}][\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]*\s*/u, "")
      .trim();
    if (stripped.length === 0) continue;

    const norm = stripped.toLowerCase();
    if (htmlNorm.includes(norm)) {
      return {
        falsePositive: true,
        reason: `section_missing falso-positivo: '${stripped}' encontrada no HTML local — agent leu email truncado (#2013)`,
      };
    }
  }

  return { falsePositive: false };
}

// ---------------------------------------------------------------------------
// #2013: re-verificação de link_dead com fetch real
// ---------------------------------------------------------------------------

/** Tipo de fetch injetável (testabilidade — testes NUNCA fazem fetch real). */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** User-Agent de browser pra evitar bot-block em HEAD simples. */
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

/** Timeout curto para re-verificação (não queremos stall o loop). */
const REVERIFY_TIMEOUT_MS = 8000;

/**
 * Extrai a URL de uma string de issue `email:link_dead: {url} → ...`.
 * Retorna null se não houver URL reconhecível.
 */
export function extractLinkDeadUrl(issue: string): string | null {
  // Padrão: "email:link_dead: https://... → HTTP NNN" ou variações
  const m = issue.match(/email:link_dead[^:]*:\s*(https?:\/\/[^\s→>]+)/i);
  if (m) return m[1].trim();
  return null;
}

/**
 * #2013: Pure (async) — decide se um `email:link_dead` é falso-positivo
 * fazendo fetch real (HEAD, fallback GET) com UA de browser.
 *
 * Regras:
 *   - HTTP 2xx ou 3xx → FP (link vivo, bot-block na primeira tentativa do agent)
 *     **#4604 (exceção):** SALVO quando o destino final do redirect bate
 *     `isPostWebRedirectTarget` (`/jogar?...&from=post-web`) — esse padrão só
 *     existe pq `handleVote` (workers/poll/src/vote.ts, guard
 *     `isUnsubstitutedMergeTag`, #4578) redireciona pra lá quando a merge tag
 *     de identidade do voto ainda chegou literal. HTTP final 200 nesse caso
 *     NÃO significa "link vivo" — é o PRÓPRIO defeito que o `link_dead`
 *     original tentou reportar. Sem esta exceção, a re-verificação com
 *     `redirect: "follow"` (que `headOrGet` já usa) sempre resolveria o mesmo
 *     redirect e apagaria como FP o exato issue que `lint-test-email-link-tracking.ts`
 *     (#4604) passou a saber detectar — desfazendo a correção uma camada
 *     depois. Ver rationale completo no header de `isPostWebRedirectTarget`
 *     (`lint-test-email-link-tracking.ts`).
 *   - HTTP 403 em domínio *.beehiiv.com → FP (bot-protection conhecida)
 *   - Qualquer outro 4xx/5xx ou timeout → verdadeiro positivo (mantém issue)
 *
 * O status acima já é o resultado FINAL pós fallback HEAD→GET de `headOrGet`
 * (mais abaixo) — esse fallback só dispara quando o HEAD devolve 404, 405 ou
 * 501 (`HEAD_FALLBACK_STATUSES`, sinal de método/roteamento não suportado,
 * não erro real: #4628 é o caso 404 ao vivo, #2013 é o 405 original).
 * **5xx e 429 NUNCA disparam o fallback** (#4647) — um GET subsequente
 * poderia acertar uma página de erro genérica/soft-404 (comum em
 * WordPress/Squarespace/CDN) que retorna 200, mascarando como "vivo" um link
 * com erro real de servidor ou sob rate-limit. Por isso HEAD 5xx/429 já
 * chegam aqui como status final, sem chance de o fallback apagar o sinal.
 *
 * A `fetchFn` é injetável para testabilidade — testes NUNCA usam o fetch global.
 * Em produção, passar `globalThis.fetch` ou omitir.
 *
 * Code-review: só casa `email:link_dead`. Outros prefixos (link_timeout,
 * link_redirect_chain_long) não são re-verificados — têm semântica diferente.
 */
export async function isLinkDeadFalsePositive(
  issue: string,
  fetchFn: FetchFn,
): Promise<{ falsePositive: true; reason: string } | { falsePositive: false }> {
  if (!/^email:link_dead/i.test(issue)) return { falsePositive: false };

  const url = extractLinkDeadUrl(issue);
  if (!url) return { falsePositive: false };

  // FP known: 403 em *.beehiiv.com (bot-protection — página existe pra humanos)
  try {
    const hostname = new URL(url).hostname;
    if (hostname.endsWith(".beehiiv.com") || hostname === "beehiiv.com") {
      // Fazer o request pra confirmar o 403 (não assumir só pelo hostname)
      const { status, finalUrl } = await headOrGet(url, fetchFn);
      if (status === 403) {
        return {
          falsePositive: true,
          reason: `link_dead falso-positivo: ${url} → HTTP 403 em *.beehiiv.com (bot-protection conhecida, página existe pra humanos — #2013)`,
        };
      }
      if (status !== null && status >= 200 && status < 400) {
        // #4604: ver rationale completo no header desta função.
        if (finalUrl && isPostWebRedirectTarget(finalUrl)) {
          return { falsePositive: false };
        }
        return {
          falsePositive: true,
          reason: `link_dead falso-positivo: ${url} → HTTP ${status} na re-verificação (link vivo — #2013)`,
        };
      }
      return { falsePositive: false };
    }
  } catch {
    // URL mal-formada — não dá pra re-verificar
    return { falsePositive: false };
  }

  // Re-verificação geral: HEAD, fallback GET
  const { status, finalUrl } = await headOrGet(url, fetchFn);
  if (status !== null && status >= 200 && status < 400) {
    // #4604: ver rationale completo no header desta função — o redirect pro
    // jogo anônimo (/jogar?...&from=post-web) NÃO é link vivo, é o defeito.
    if (finalUrl && isPostWebRedirectTarget(finalUrl)) {
      return { falsePositive: false };
    }
    return {
      falsePositive: true,
      reason: `link_dead falso-positivo: ${url} → HTTP ${status} na re-verificação (link vivo — #2013)`,
    };
  }

  return { falsePositive: false };
}

/**
 * Status HEAD que justificam fallback pra GET — allowlist explícita, só os
 * status que são genuinamente sobre suporte a MÉTODO/ROTEAMENTO, nunca sobre
 * erro real do servidor (#4647, corrige a ampliação excessiva introduzida
 * pelo #4628 original — ver JSDoc de `headOrGet` abaixo).
 *
 *   - 404 (#4628): caso real ao vivo na edição 260805 — o Worker
 *     `eia.diar.ia.br` (rotas `/vote` e `/jogar`) retorna 404 em HEAD mesmo
 *     quando a rota existe e responde 200 via GET.
 *   - 405 (#2013): Method Not Allowed — o caso original que motivou o
 *     fallback antes de qualquer ampliação.
 *   - 501: Not Implemented — mesma classe de "servidor reconhece a rota mas
 *     recusa o verbo HEAD especificamente".
 *
 * Deliberadamente NÃO inclui 5xx nem 429: ver JSDoc de `headOrGet`.
 */
const HEAD_FALLBACK_STATUSES: ReadonlySet<number> = new Set([404, 405, 501]);

/**
 * Faz HEAD, com fallback GET quando o HEAD devolve um status que sinaliza
 * "método/rota não suportado" (`HEAD_FALLBACK_STATUSES` — 404, 405 ou 501).
 * Retorna o status final (null em caso de timeout/erro) e a URL final após
 * seguir redirects (`safeFetch`, que valida cada salto; `Response.url` reflete
 * o destino pós-redirect).
 *
 * Interno — não exportado.
 *
 * #4628: caso real confirmado ao vivo na edição 260805 — o Worker
 * `eia.diar.ia.br` (rotas `/vote` e `/jogar`) retorna 404 (não 405) em HEAD
 * mesmo quando a rota existe e responde 200 via GET. O fallback pra GET só
 * disparava em `status === 405`, então esses 2 links vivos ficavam presos
 * como falso-positivo `link_dead` (404 na re-verificação HEAD, sem chance de
 * o GET provar que estavam vivos).
 *
 * #4647: o fix acima (#4628) tinha sido implementado ampliando o gatilho pra
 * "qualquer status fora de 2xx/3xx" — isso também disparava fallback pra 5xx
 * (erro real do servidor) e 429 (rate limit), cenários onde um GET
 * subsequente pode acertar uma página de erro genérica/soft-404 do host
 * retornando 200 (comum em WordPress/Squarespace/CDN atrás de proteção
 * anti-bot ou balanceador com fallback de erro). Um link genuinamente
 * morto/instável sobreviveria ao filtro como falso "link vivo". O fallback
 * agora dispara só pra `HEAD_FALLBACK_STATUSES` (404/405/501) — 5xx e 429 no
 * HEAD retornam como status final direto, preservando o verdadeiro-positivo.
 *
 * #4604: `finalUrl` foi adicionado (era só `status`) — necessário pra
 * `isLinkDeadFalsePositive` reconhecer o redirect pro jogo anônimo
 * (`/jogar?...&from=post-web`) mesmo quando o status final "parece" saudável
 * (200). `finalUrl` vem de `res.url`, `null` quando ausente/vazio (mock de
 * teste que não seta essa propriedade) — callers tratam `null` como "sem
 * sinal", nunca lançam.
 *
 * #2048 item 9: divergência intencional vs `verify-accessibility.ts`:
 *   - Aqui: timeout fixo `REVERIFY_TIMEOUT_MS = 8000ms` (re-verificação rápida,
 *     pós-issue-validator; context = validação de issue de email, não pipeline).
 *   - verify-accessibility: `CONFIG.timeouts.verify` (configurável, pipeline Stage 1).
 * Os dois contextos têm requisitos de latência distintos — extrair para lib
 * forçaria um timeout unificado ou um parâmetro extra, aumentando o acoplamento
 * sem ganho real. Mantidos separados; documentada a divergência aqui.
 */
async function headOrGet(url: string, fetchFn: FetchFn): Promise<{ status: number | null; finalUrl: string | null }> {
  const headers = { "User-Agent": BROWSER_UA };
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), REVERIFY_TIMEOUT_MS);
  try {
    // #16379: a URL vem do e-mail de teste; `fetchFn` só faz a requisição.
    const opts = { fetchImpl: fetchFn as typeof fetch };
    const res = await safeFetch(url, {
      method: "HEAD",
      headers,
      signal: controller.signal,
    }, opts);
    const shouldFallbackToGet = HEAD_FALLBACK_STATUSES.has(res.status);
    if (shouldFallbackToGet) {
      // #4628/#4647: HEAD sinalizou "método/rota não suportado" (404, 405 ou
      // 501 — allowlist explícita, NUNCA 5xx/429) — tentar GET antes de
      // desistir.
      clearTimeout(t);
      const controller2 = new AbortController();
      const t2 = setTimeout(() => controller2.abort(), REVERIFY_TIMEOUT_MS);
      try {
        const res2 = await safeFetch(url, {
          method: "GET",
          headers,
          signal: controller2.signal,
        }, opts);
        await res2.body?.cancel().catch(() => {});
        return { status: res2.status, finalUrl: res2.url || null };
      } catch {
        return { status: null, finalUrl: null };
      } finally {
        clearTimeout(t2);
      }
    }
    return { status: res.status, finalUrl: res.url || null };
  } catch {
    return { status: null, finalUrl: null };
  } finally {
    clearTimeout(t);
  }
}

/**
 * #10308: Pure — decide se um `email:intro_*count_mismatch` é falso-positivo
 * por comparar o "X enviados por mim" do intro atual com `editor_blocks`.
 *
 * O intro atual (#3461, "Nesta edição, a IA analisou N conteúdos (X enviados
 * por mim e Y encontrados automaticamente)...") conta LINKS do inbox
 * (`total_editor_urls + total_newsletter_urls` do marker, ver
 * `readInboxLinkCountFromMarker`/#3696), não e-mails. `editor_blocks` conta
 * e-mails distintos do editor — outra unidade. Os dois divergem sempre que o
 * editor encaminha qualquer coisa com mais de 1 link (caso 261016: "30
 * enviados por mim" vs `editor_blocks=2`). O check 20 do `review-test-email`
 * só faz sentido no formato LEGADO ("enviei N submissões", pré-260715), onde
 * N era de fato a contagem de blocos.
 *
 * Drop quando a issue compara contra `editor_blocks` E o intro em questão é o
 * formato atual — sinal: a própria issue cita "enviados por mim", ou o HTML
 * local tem "enviados por mim" e NÃO tem a frase legada "enviei N submissões".
 * Issue no formato legado (HTML com "enviei N submissões") segue mantida:
 * aquele mismatch é real.
 *
 * @pure
 */
export function isIntroEditorCountMismatchFalsePositive(
  issue: string,
  htmlLocal: string,
): { falsePositive: true; reason: string } | { falsePositive: false } {
  if (!/^email:intro_[a-z_]*count_mismatch\b/.test(issue)) return { falsePositive: false };
  if (!/editor_blocks/i.test(issue)) return { falsePositive: false };
  const CURRENT_RE = /enviad[oa]s\s+por\s+mim/i;
  const LEGACY_RE = /enviei\s+\d+\s+submiss/i;
  const issueCitesCurrent = CURRENT_RE.test(issue);
  const htmlIsCurrent = CURRENT_RE.test(htmlLocal) && !LEGACY_RE.test(htmlLocal);
  if (!issueCitesCurrent && !htmlIsCurrent) return { falsePositive: false };
  return {
    falsePositive: true,
    reason:
      "intro count falso-positivo: 'X enviados por mim' conta links do inbox (total_editor_urls + total_newsletter_urls), não editor_blocks (e-mails) — unidades diferentes (#10308)",
  };
}

// ---------------------------------------------------------------------------
// filterAgentIssues — integração de todas as classes
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// #2105 — tabela declarativa de handlers (substitui if-else-if linear)
// ---------------------------------------------------------------------------

/**
 * Resultado síncrono de um único issue durante o dispatch.
 *
 * `link_dead_pending` é o variant assíncrono: o handler reconhece o tipo e
 * delegou o resultado final para a Fase 2 (fetch paralelo). Exposto aqui —
 * fora da função — para que a tabela de handlers e a Fase 2 compartilhem o
 * mesmo tipo sem redeclará-lo.
 */
type SyncResult =
  | { kind: "drop"; reason: string }
  | { kind: "keep" }
  | { kind: "link_dead_pending"; issue: string; url: string };

/**
 * Contexto passado a cada handler: parâmetros de `filterAgentIssues` que
 * os checkers precisam consultar.
 */
interface HandlerCtx {
  htmlLocal: string;
  editionDate: string;
  fetchFn?: FetchFn;
  linkCheckCache?: Map<string, boolean>;
}

/**
 * Um entry na tabela de dispatch: `prefix` é o string que o início do issue
 * deve satisfazer (`issue.startsWith(prefix)`); `handle` é o checker específico.
 *
 * Semântica de exclusividade (#2059/#2082): quando `prefix` casa, o resultado
 * de `handle` é retornado IMEDIATAMENTE — o issue NUNCA alcança os genéricos
 * de DS (`isMergeTagUnexpandedFalsePositive`, `isBoldMissingFalsePositive`,
 * `isItalicMissingFalsePositive`), mesmo que o handler retorne `{ kind: "keep" }`.
 * Isso impede que um tipo específico como `link_dead` com `{{poll_sig}}` na URL
 * seja silenciado pelo genérico `isMergeTagUnexpandedFalsePositive` (#2082).
 */
interface IssueHandler {
  prefix: string;
  handle(issue: string, ctx: HandlerCtx): SyncResult;
}

/**
 * Tabela de handlers tipo-específicos, em ordem de avaliação.
 *
 * O loop de dispatch encontra o PRIMEIRO handler cujo `prefix` casa e retorna
 * o resultado dele — a busca para ali. Issues cujo tipo NÃO casa com nenhum
 * handler passam para os genéricos de DS. A ordem só importa para tipos que
 * compartilham prefixo — não há caso assim hoje, mas mantida explícita por
 * legibilidade.
 *
 * `link_dead` (#2082): o handler é registrado mesmo sem `fetchFn` — o guard
 * de tipo fica na tabela, FORA da condição de `fetchFn`, garantindo que todo
 * issue `link_dead` saia por aqui e nunca caia nos genéricos de DS.
 */
export const ISSUE_HANDLERS: readonly IssueHandler[] = [
  {
    // encoding_drop (#1421, #2013): verifica emoji de header por design antes
    // do check genérico de encoding; retorna keep se não é FP (#2059: checker
    // competente → nunca cai nos genéricos de DS).
    prefix: "email:encoding_drop",
    handle(issue, { htmlLocal }) {
      // #2013: emoji de header removido por DS por design — verificar primeiro.
      const emojiCheck = isEncodingDropSectionEmojiByDesign(issue);
      if (emojiCheck.falsePositive) return { kind: "drop", reason: emojiCheck.reason };
      const r = isEncodingDropFalsePositive(issue, htmlLocal);
      if (r.falsePositive) return { kind: "drop", reason: r.reason };
      return { kind: "keep" };
    },
  },
  {
    // poll_sig_missing (#1421, #1186): #1186 removeu sig= — modo merge-tag.
    // Issue poll_sig_missing é sempre FP (a ausência de sig é by-design).
    prefix: "email:poll_sig_missing",
    handle(_issue, { htmlLocal }) {
      const r = isPollSigMissingFalsePositive(htmlLocal);
      if (r.falsePositive) return { kind: "drop", reason: r.reason };
      return { kind: "keep" };
    },
  },
  {
    // vote_edition_malformed (#1421): edition={AAMMDD} correto no HTML local → FP.
    prefix: "email:vote_edition_malformed",
    handle(_issue, { htmlLocal, editionDate }) {
      const r = isVoteEditionMalformedFalsePositive(htmlLocal, editionDate);
      if (r.falsePositive) return { kind: "drop", reason: r.reason };
      return { kind: "keep" };
    },
  },
  {
    // section_missing (#2013): grep da section label no HTML local — presente = FP.
    prefix: "email:section_missing",
    handle(issue, { htmlLocal }) {
      const r = isSectionMissingFalsePositive(issue, htmlLocal);
      if (r.falsePositive) return { kind: "drop", reason: r.reason };
      return { kind: "keep" };
    },
  },
  {
    // intro_count_mismatch / intro_editor_count_mismatch (#10308): "X enviados
    // por mim" conta links, não editor_blocks — comparação de unidades
    // diferentes é FP. Formato legado ("enviei N submissões") segue mantido.
    prefix: "email:intro_",
    handle(issue, { htmlLocal }) {
      const r = isIntroEditorCountMismatchFalsePositive(issue, htmlLocal);
      if (r.falsePositive) return { kind: "drop", reason: r.reason };
      return { kind: "keep" };
    },
  },
  {
    // link_dead (#2013, #2047, #2082): re-verificação via fetch paralelo (Fase 2).
    // IMPORTANTE (#2082): o guard de tipo está aqui, FORA da condição de fetchFn —
    // todo issue link_dead sai por este handler. Sem isso, um issue sem fetchFn
    // cairia nos genéricos de DS onde isMergeTagUnexpandedFalsePositive casaria
    // o prefixo `link_` e droparia silenciosamente links com {{email}} na URL.
    prefix: "email:link_dead",
    handle(issue, { fetchFn, linkCheckCache }) {
      if (fetchFn) {
        const url = extractLinkDeadUrl(issue);
        if (url && linkCheckCache) {
          const cached = linkCheckCache.get(url);
          if (cached === true) {
            return { kind: "drop", reason: `link_dead falso-positivo (cache): ${url} já verificado como vivo (#2047)` };
          }
          if (cached === false) {
            return { kind: "keep" };
          }
          // cached === undefined → URL não verificada ainda → vai pro fetch paralelo
        }
        if (url) {
          return { kind: "link_dead_pending", issue, url };
        }
      }
      // Sem fetchFn (ou URL não extraível) → conservador (mantém sem re-verificar).
      return { kind: "keep" };
    },
  },
] as const;

/**
 * Cross-check de uma lista de issues contra o HTML local. Drop os que são
 * falso-positivos verificáveis; mantém os outros (incluindo tipos não
 * conhecidos — caller decide).
 *
 * Versão assíncrona (#2013): aceita `fetchFn` opcional para re-verificar
 * links reportados como mortos. Se omitida, o check `link_dead` é pulado
 * (comportamento síncrono compatível com v1421).
 *
 * #2047: os fetches de `link_dead` são independentes entre si e rodados em
 * paralelo via `Promise.all`. A ordem dos issues em `kept`/`dropped` é
 * preservada — `Promise.all` mantém a posição original.
 *
 * #2047: `linkCheckCache` (opcional) — Map<url, boolean> reutilizado
 * entre iterações do loop verify→fix do orchestrator-stage-4. O caller
 * cria o Map UMA vez fora do loop e passa em cada chamada. Evita re-fetch
 * do mesmo URL em iterações posteriores (link genuinamente morto continua
 * morto; link vivo continua vivo). URL ausente no Map (undefined) = não
 * verificada ainda → vai pro fetch paralelo (#2061: narrow de boolean|null).
 *
 * Tipos cobertos:
 *   Síncronos: encoding_drop, poll_sig_missing, vote_edition_malformed,
 *              merge_tag_unexpanded, bold_missing, italic_missing,
 *              encoding_drop (emoji de header — DS by-design), section_missing.
 *   Assíncrono (requer fetchFn): link_dead re-verificação.
 *
 * #2105: dispatch via tabela declarativa `ISSUE_HANDLERS` — exclusividade
 * estrutural: tipos cobertos NUNCA alcançam os genéricos por construção.
 *
 * @param issues          array de strings no formato `email:tipo: detalhe`
 * @param htmlLocal       HTML renderizado localmente — fonte de verdade
 * @param editionDate     AAMMDD da edição (necessário pra vote_edition validation)
 * @param fetchFn         (opcional) função de fetch injetável pro check link_dead.
 *                        Testes NUNCA usam fetch real — passar mock ou omitir pra
 *                        pular o check de rede.
 * @param linkCheckCache  (opcional) Map<url, boolean> — consulta antes do fetch,
 *                        popula depois. Caller mantém o Map vivo entre iterações
 *                        do loop verify→fix pra evitar re-fetches redundantes.
 *                        Só armazena resultados definitivos (true=vivo, false=morto);
 *                        URL ausente no Map (undefined) = não verificada ainda → fetch.
 */
export async function filterAgentIssues(
  issues: string[],
  htmlLocal: string,
  editionDate: string,
  fetchFn?: FetchFn,
  linkCheckCache?: Map<string, boolean>,
): Promise<FilterResult> {
  // ---------------------------------------------------------------------------
  // Fase 1: verificações síncronas (encoding, poll_sig, section, DS checks, etc)
  // ---------------------------------------------------------------------------
  // Para cada issue, calcula o resultado síncrono via tabela de handlers (#2105).
  // Para link_dead com fetchFn, o handler marca como "pendente" (link_dead_pending)
  // para processar em paralelo na Fase 2.
  // ---------------------------------------------------------------------------

  const ctx: HandlerCtx = { htmlLocal, editionDate, fetchFn, linkCheckCache };

  const syncResults: SyncResult[] = issues.map((issue) => {
    // #2105: dispatch via tabela — encontra o PRIMEIRO handler cujo prefix casa.
    // Quando casa, o resultado do handler é retornado IMEDIATAMENTE; o issue
    // NUNCA alcança os genéricos de DS abaixo (#2059/#2082: exclusividade estrutural).
    const handler = ISSUE_HANDLERS.find((h) => issue.startsWith(h.prefix));
    if (handler !== undefined) {
      return handler.handle(issue, ctx);
    }

    // #1949: classes de FP do novo DS / merge tags — baseadas só na string do
    // issue (a reclamação inteira é FP), independem do HTML.
    // #2059/#2105: só chegam aqui issues cujo tipo NÃO foi coberto por nenhum
    // handler específico da tabela (encoding_drop, poll_sig_missing,
    // vote_edition_malformed, section_missing, link_dead). Tipos não-específicos
    // (formatting, link_broken, subject_mismatch, unexpected_content, etc.) são
    // elegíveis para esses genéricos.
    // NOTA (#2082): link_dead está registrado na tabela — sai sempre pelo seu
    // handler, inclusive sem fetchFn, evitando que isMergeTagUnexpandedFalsePositive
    // case o prefixo `link_` e drope silenciosamente issues com {{...}} na URL.
    const dsChecks = [
      isMergeTagUnexpandedFalsePositive(issue),
      isBoldMissingFalsePositive(issue),
      isItalicMissingFalsePositive(issue),
    ];
    const fp = dsChecks.find((r) => r.falsePositive);
    if (fp && fp.falsePositive) return { kind: "drop", reason: fp.reason };

    // Tipos não validáveis (unexpected_content, etc) passam.
    return { kind: "keep" };
  });

  // ---------------------------------------------------------------------------
  // Fase 2: resolução paralela dos link_dead pendentes (#2047)
  // ---------------------------------------------------------------------------
  // Coletar todos os link_dead_pending, fazer os fetches em paralelo (Promise.all),
  // depois substituir cada resultado pendente pelo seu resultado real.
  // ---------------------------------------------------------------------------

  const pendingIndices: number[] = [];
  const pendingFetches: Promise<{ falsePositive: true; reason: string } | { falsePositive: false }>[] = [];

  for (let i = 0; i < syncResults.length; i++) {
    const sr = syncResults[i];
    if (sr.kind === "link_dead_pending") {
      pendingIndices.push(i);
      pendingFetches.push(isLinkDeadFalsePositive(sr.issue, fetchFn!));
    }
  }

  if (pendingFetches.length > 0) {
    const fetchResults = await Promise.all(pendingFetches);
    for (let j = 0; j < pendingIndices.length; j++) {
      const i = pendingIndices[j];
      const pending = syncResults[i] as { kind: "link_dead_pending"; issue: string; url: string };
      const result = fetchResults[j];
      if (result.falsePositive) {
        // Populat cache com hit positivo (link vivo)
        if (linkCheckCache) linkCheckCache.set(pending.url, true);
        syncResults[i] = { kind: "drop", reason: result.reason };
      } else {
        // Populat cache com hit negativo (link morto)
        if (linkCheckCache) linkCheckCache.set(pending.url, false);
        syncResults[i] = { kind: "keep" };
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Fase 3: montar kept/dropped preservando a ordem original dos issues
  // ---------------------------------------------------------------------------

  const kept: string[] = [];
  const dropped: Array<{ issue: string; reason: string }> = [];
  const info: string[] = [];

  for (let i = 0; i < issues.length; i++) {
    const sr = syncResults[i];
    if (sr.kind === "drop") {
      dropped.push({ issue: issues[i], reason: sr.reason });
    } else {
      (issues[i].startsWith("info:") ? info : kept).push(issues[i]);
    }
  }

  return { info, kept, dropped };
}
