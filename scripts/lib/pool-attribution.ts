/**
 * pool-attribution.ts (#16673)
 *
 * O fact-check do pool é parcial: a descrição de um item do pool que atribui
 * uma fala a alguém pode não ter sido conferida. Caso real (261224, RADAR do g1):
 * "Especialistas ouvidos pela DW pedem correção mais rápida de falhas, sem
 * pânico", com o "sem pânico" dito por outra pessoa sobre outro assunto.
 *
 * Aqui só a DETECÇÃO, determinística, da descrição com atribuição, para o gate 4
 * pedir a conferência na fonte. Premissa: prefere deixar passar a avisar à
 * toa (aviso falso em excesso faz o editor ignorar todos). Por isso "segundo"
 * ordinal ("no segundo trimestre"), "alerta" substantivo ("envia alertas") e
 * verbo com sujeito produto ("o app pede permissão") ficam de fora.
 */

const L = "\\p{L}";
const B = `(?<![${L}\\p{N}])`;
const E = `(?![${L}\\p{N}])`;

/** Quem fala, quando não é nome próprio. */
const SPEAKERS =
  "[Ee]specialistas?|[Pp]esquisador(?:es|as|a)?|[Aa]nalistas?|[Cc]ientistas?|[Pp]rofessor(?:es|as|a)?|[Aa]dvogad[oa]s?|" +
  "[Ee]ntidades?|[Ee]xecutiv[oa]s?|[Aa]utor(?:es|as|a)?|[Rr]elator(?:a)?|[Mm]inistr[oa]s?|[Pp]residente|CEO|[Ff]undador(?:a)?";

/** Verbos de fala que também servem a coisas ("o app pede"): exigem quem fala. */
const SOFT_VERBS =
  "pede|pedem|pediu|pediram|defende|defendem|defendeu|avalia|avaliam|aponta|apontam|sugere|sugerem|recomenda|recomendam|" +
  "alerta|alertam|diz|diz[ea]m|prevê|preveem|critica|criticam";

/** Abrem frase com maiúscula sem serem o nome de quem fala. */
const NOT_A_SPEAKER = new Set(
  (
    "ferramenta guia extensão app aplicativo plataforma recurso modelo sistema agente assistente tutorial curso vídeo " +
    "função plugin novo nova o a os as um uma ele ela também já agora"
  ).split(" "),
);

const STRONG: RegExp[] = [
  // "segundo a DW", "segundo Sam Altman", "segundo especialistas" (não "o segundo maior").
  new RegExp(
    `(?<!${B}(?:[Oo]|[Aa]|[Uu]m|[Nn]o|[Nn]a|[Dd]o|[Dd]a|[Aa]o|[Pp]elo|[Ee]m|[Ss]eu|[Ss]ua|[Ee]ste|[Ee]sse|[Dd]este|[Dd]esse|[Nn]este|[Nn]esse)\\s)` +
      `${B}[Ss]egundo\\s+(?:(?:o|a|os|as)\\s|\\p{Lu}|(?:${SPEAKERS})${E})`,
    "u",
  ),
  new RegExp(`${B}[Dd]e acordo com\\s+(?:(?:o|a|os|as)\\s+)?(?:\\p{Lu}|(?:${SPEAKERS}|relatório|estudo|pesquisa|levantamento|reportagem|empresa)${E})`, "u"),
  new RegExp(`${B}[Oo]uvid[oa]s?\\s+(?:por|pelo|pela)${E}`, "u"),
  new RegExp(`${B}[Nn]a (?:avaliação|opinião|visão) (?:de|do|da|dos|das)${E}`, "u"),
  new RegExp(`${B}(?:afirma|afirmam|afirmou|afirmaram|disse|disseram|alertou|alertaram|argumenta|argumentam|argumentou)${E}`, "u"),
  new RegExp(`${B}(?:diz|dizem|alerta|alertam|avisa|avisam|defende|defendem|avalia|avaliam|sustenta|sustentam) que${E}`, "u"),
  // "Especialistas ... pedem", na mesma frase.
  new RegExp(`${B}(?:${SPEAKERS})${E}[^.!?]{0,60}?${B}(?:${SOFT_VERBS})${E}`, "u"),
];

/** "Anthropic pede ...", "Altman diz ...": nome próprio colado no verbo. */
const NAMED_SPEAKER = new RegExp(`${B}(\\p{Lu}[${L}\\p{N}-]+)\\s+(?:${SOFT_VERBS})${E}`, "gu");

/**
 * Verbo cujo sujeito é um percentual ("45% afirmam", "12,4% dos meninos
 * disseram"): é dado de pesquisa, não fala de alguém. Quantificadores
 * limitados, sem backtracking aninhado.
 */
const PERCENT_SUBJECT = new RegExp(
  `\\d{1,3}(?:[.,]\\d{1,3})?%(?:\\s(?:de|do|da|dos|das)(?:\\s[${L}]{1,30}){1,3}?)?\\s` +
    `(?:${SOFT_VERBS}|afirma|afirmam|afirmou|afirmaram|disse|disseram|avisa|avisam|sustenta|sustentam|argumentam)${E}`,
  "gu",
);

/** A descrição atribui uma fala a alguém? @pure */
export function hasAttribution(text: string): boolean {
  const description = text.replace(PERCENT_SUBJECT, "#");
  if (STRONG.some((re) => re.test(description))) return true;
  return [...description.matchAll(NAMED_SPEAKER)].some((m) => !NOT_A_SPEAKER.has(m[1].toLowerCase()));
}
