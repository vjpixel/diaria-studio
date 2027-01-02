/**
 * `warnings` das escritas de assinante no Kit (#18207, #18227).
 *
 * `warnings` é `string[]`, presente só quando o request citou chave de custom
 * field que não existe na conta; cada entrada nomeia a chave ignorada e o
 * resto é gravado (schema 201 em
 * https://developers.kit.com/api-reference/subscribers/create-a-subscriber e
 * `.../update-a-subscriber`, conferidas em 02/01/2027; a prosa da mesma página
 * de criação diz que a requisição "returns an error", o que o schema
 * contradiz). A doc não fixa o texto da entrada: só nomes de chaves ENVIADAS
 * saem daqui, nunca a string crua.
 *
 * ## 200 e 202 não são cobertos (#18234)
 *
 * Em create-a-subscriber, só o schema do 201 tem `warnings`. O 200 (e-mail que
 * já existia) e o 202 (mais de 10 custom fields, gravação assíncrona) trazem só
 * `subscriber`: ali a ausência de aviso NÃO prova que o campo foi gravado (não
 * medido se o Kit manda `warnings` neles apesar da doc). A cobertura desses
 * casos é a conferência dos `KIT_*_FIELD` de `workers/*\/wrangler.toml` contra
 * `GET /custom_fields` (`scripts/lib/kit-worker-custom-fields-guard.ts`), que
 * roda a cada 4h na task `Diaria-Brevo-Diaria-Guardrail`
 * (`scripts/check-brevo-diaria-guardrail.ts`). Ela não enxerga chave fixa no
 * código nem var configurada como secret.
 */

/** `null` = nada descartado (`warnings` ausente, vazio ou de outro formato). */
export function discardedFieldKeys(warnings: unknown, sent: readonly string[]): string[] | null {
  if (!Array.isArray(warnings)) return null;
  const texts = warnings.filter((w): w is string => typeof w === "string" && w.trim() !== "");
  if (texts.length === 0) return null;
  const tokens = new Set(texts.flatMap((w) => w.split(/[^A-Za-z0-9_]+/)));
  const named = sent.filter((k) => tokens.has(k));
  // Nenhuma chave reconhecida no texto: o aviso ainda vale, citam-se as enviadas.
  return named.length > 0 ? named : [...sent];
}

/**
 * Para os Workers, que falam `fetch` direto: loga os campos descartados de um
 * 2xx. Lê um `clone()` (o corpo segue disponível ao caller) e nunca lança —
 * o cadastro já entrou.
 */
export async function logKitDiscardedFields(
  res: Response,
  sentFields: Record<string, string>,
  tag: string,
  log: (msg: string) => void = console.warn,
): Promise<void> {
  const sent = Object.keys(sentFields);
  if (sent.length === 0) return;
  let discarded: string[] | null;
  try {
    const data = (await res.clone().json()) as { warnings?: unknown } | null;
    discarded = discardedFieldKeys(data?.warnings, sent);
  } catch (err) {
    // Só o nome do erro: a mensagem do parser pode citar o corpo (e-mail).
    const name = err instanceof Error ? err.name : "erro";
    log(`${tag} corpo do 2xx do Kit ilegível (${name}) — warnings não conferidos.`);
    return;
  }
  if (discarded) {
    log(`${tag} campo(s) ignorado(s) pelo Kit (warnings): ${discarded.join(", ")} — criar o custom field no Kit.`);
  }
}
