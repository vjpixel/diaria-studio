/**
 * scripts/lib/brevo-html-verify.ts (#15821)
 *
 * Comparação de `htmlContent` na releitura (GET-verify) da Brevo. Saiu de
 * `scripts/clarice-reapply-scheduled-html.ts` (#12053, #15077) para o e-mail
 * avulso (`email-avulso.ts`) reusar: a Brevo regrava o HTML ao salvar, e a
 * comparação crua reprova texto que é o mesmo para o navegador.
 *
 * Tudo puro. O HTML que vai no PUT nunca passa por aqui.
 */

/**
 * #12053: `&amp;` (e as formas numéricas `&#38;`/`&#x26;`) que NÃO iniciam
 * outra entidade. `&amp;utm_medium=` casa; `&amp;lt;` não — aquilo é o texto
 * literal "&lt;", e virar "<" seria mudança real de conteúdo.
 */
const ESCAPED_AMPERSAND_RE = /&(?:amp|#0*38|#x0*26);(?!(?:[a-z][a-z0-9]*|#[0-9]+|#x[0-9a-f]+);)/gi;

/**
 * #15826: trio `utm_source|utm_medium|utm_campaign` (chave E valor) com o `&` ou `?`
 * que o antecede. A Brevo reescreve o valor ou remove o trio inteiro no save, e o
 * `utm_campaign` pode voltar com o nome da campanha cru (com espaço e travessão), então
 * o valor dele vai até `&`, aspa, `#` ou `<`/`>`; o dos outros dois, até o 1º espaço.
 * `utm_term`/`utm_content` ficam de fora: a Brevo os preserva e uma troca real deve divergir.
 */
const UTM_TRIO_AFTER_AMP_RE = /&utm_(?:campaign=[^&"'#<>]*|(?:source|medium)=[^&"'#<>\s]*)/gi;
const UTM_TRIO_AFTER_QMARK_AMP_RE = /\?utm_(?:campaign=[^&"'#<>]*|(?:source|medium)=[^&"'#<>\s]*)&/gi;
const UTM_TRIO_AFTER_QMARK_RE = /\?utm_(?:campaign=[^&"'#<>]*|(?:source|medium)=[^&"'#<>\s]*)/gi;

/** Remove o trio utm_* e deixa a query bem formada (`?a&b` vira `?b`, `?a` some). */
function stripUtmTrio(html: string): string {
  let out = html.replace(UTM_TRIO_AFTER_AMP_RE, "");
  let prev: string;
  do {
    prev = out;
    out = out.replace(UTM_TRIO_AFTER_QMARK_AMP_RE, "?");
  } while (out !== prev);
  return out.replace(UTM_TRIO_AFTER_QMARK_RE, "");
}

export interface HtmlNormalizeOptions {
  /**
   * Ignora o trio `utm_source`/`utm_medium`/`utm_campaign` por inteiro, chave e
   * valor (#15826). O GA tracking da conta Brevo reescreve o valor, remove o trio
   * ou devolve `utm_campaign` com o nome cru no save do `htmlContent`, inclusive
   * pela API (memória `brevo-ga-tracking-rewrites-utms-on-save`). `utm_term` e
   * `utm_content` seguem comparados. Só liga onde essa reescrita é esperada e o
   * link em si, não o rótulo de campanha, é o que se confere (#15821).
   */
  ignoreUtmValues?: boolean;
}

/**
 * Normalização usada SÓ na comparação do GET-verify (#12053). A Brevo grava o
 * `htmlContent` com `&amp;` dentro de `href` desfeito em `&` (achado ao vivo na
 * campanha #395, ciclo 2610-11); o render sempre escreve `&amp;` nos links com
 * UTM. As duas formas são o mesmo HTML para o navegador.
 *
 * Deliberadamente mínima: só a equivalência do `&` (e, por opção, o valor do
 * `utm_*`). Espaço, quebra de linha, aspas e qualquer outra entidade continuam
 * contando como diferença — um afrouxamento maior aceitaria HTML realmente
 * diferente (link trocado, parágrafo faltando) como "verificado". Pure.
 */
export function normalizeHtmlForVerify(html: string, opts: HtmlNormalizeOptions = {}): string {
  const base = html.replace(ESCAPED_AMPERSAND_RE, "&");
  return opts.ignoreUtmValues ? stripUtmTrio(base) : base;
}

/**
 * Compara dois HTMLs com a mesma normalização do GET-verify (#12053) e
 * descreve a 1ª divergência (offset + trecho dos dois lados), ou `null` se
 * forem equivalentes. Compartilhado pelo GET-verify pós-PUT, pela checagem de
 * divergência da fila (`--check-drift`, #15077) e pelo e-mail avulso (#15821). Pure.
 */
export function describeHtmlDivergence(expected: string, actual: string, opts: HtmlNormalizeOptions = {}): string | null {
  const a = normalizeHtmlForVerify(expected, opts);
  const b = normalizeHtmlForVerify(actual, opts);
  if (a === b) return null;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const snippet = (s: string): string => JSON.stringify(s.slice(Math.max(0, i - 40), i + 80));
  return (
    `1ª divergência no offset ${i} (normalizado; esperado ${a.length} chars, Brevo ${b.length}): ` +
    `esperado ${snippet(a)} | Brevo ${snippet(b)}`
  );
}
