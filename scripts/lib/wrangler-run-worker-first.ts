/**
 * Avaliador de `run_worker_first` (Workers Static Assets) para os testes de
 * workers/artigos (#15967).
 *
 * Regras da documentação oficial
 * (https://developers.cloudflare.com/workers/static-assets/binding/):
 * `*` casa em profundidade (inclusive `/`), `!` é exceção, negativo vence
 * positivo, o Worker roda primeiro quando um positivo casa e nenhum negativo
 * casa. Além disso o wrangler (medido na 4.128.0) RECUSA o deploy com
 * "rule '/*' makes it redundant" quando um padrão da lista é coberto por
 * outro padrão do mesmo sinal: `redundantPatterns` replica esse erro para o CI
 * pegá-lo antes do deploy automático.
 */

export function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${esc}$`);
}

/** Extrai os padrões do bloco `run_worker_first = [ ... ]` de um wrangler.toml. */
export function parseRunWorkerFirst(toml: string): string[] | null {
  const m = toml.match(/^run_worker_first\s*=\s*\[([\s\S]*?)\]/m);
  if (!m) return null;
  return [...m[1].matchAll(/^\s*"([^"]+)"/gm)].map((x) => x[1]);
}

/** true quando o Worker roda ANTES do asset para este pathname. */
export function runsWorkerFirst(pathname: string, list: string[]): boolean {
  const neg = list.filter((p) => p.startsWith("!")).map((p) => globToRegExp(p.slice(1)));
  const pos = list.filter((p) => !p.startsWith("!")).map(globToRegExp);
  if (neg.some((r) => r.test(pathname))) return false;
  return pos.some((r) => r.test(pathname));
}

/**
 * Padrões que outro padrão do MESMO sinal já cobre (o wrangler rejeita).
 * Um padrão P é coberto por Q (Q != P) quando o glob de Q casa o texto de P,
 * lido com `*` como caractere comum (qualquer `*` de Q absorve o de P).
 */
export function redundantPatterns(list: string[]): Array<{ pattern: string; coveredBy: string }> {
  const out: Array<{ pattern: string; coveredBy: string }> = [];
  for (const sign of [false, true]) {
    const group = list.filter((p) => p.startsWith("!") === sign).map((p) => (sign ? p.slice(1) : p));
    group.forEach((p, i) => {
      const by = group.find((q, j) => j !== i && q !== p && globToRegExp(q).test(p));
      if (by !== undefined) out.push({ pattern: sign ? `!${p}` : p, coveredBy: sign ? `!${by}` : by });
    });
  }
  return out;
}
