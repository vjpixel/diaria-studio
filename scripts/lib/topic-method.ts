/** Método do dedup por tópico do Stage 1, lido pelos gates 1 e 4 (#16604). */

export type TopicMethod = "jaccard" | "agy";

/** Gravado ao lado do `--out` do topic-cluster; sem prefixo `tmp-`, que o GC de `data/` apaga. */
export const TOPIC_METHOD_FILENAME = "01-topic-method.json";

/**
 * Aviso de modo fraco para os gates, ou `null` se o agy agrupou. Valor ausente
 * ou desconhecido avisa: na dúvida o editor confere as duplicatas.
 */
export function topicDedupWarning(method: unknown): string | null {
  if (method === "agy") return null;
  return "⚠️  Dedup por tópico no modo mais fraco: sem embeddings, e o agrupamento pelo agy ainda não existe (#16604). Conferir no gate se o mesmo assunto aparece mais de uma vez.";
}
