/**
 * Avaliador de `run_worker_first` (Workers Static Assets) para os testes de
 * workers/artigos (#15967).
 *
 * Regras da documentação oficial
 * (https://developers.cloudflare.com/workers/static-assets/binding/):
 * `*` casa em profundidade (inclusive `/`), `!` é exceção, negativo vence
 * positivo, o Worker roda primeiro quando um positivo casa e nenhum negativo
 * casa. Além disso o wrangler RECUSA o deploy com "rule '/*' makes it
 * redundant" e "rule is a duplicate": `redundantPatterns` e `duplicatePatterns`
 * replicam esses erros (fonte da regra no doc de `redundantPatterns`) para o
 * CI pegá-los antes do deploy automático.
 *
 * @guard-de-teste: reproduz no CI a recusa de deploy do wrangler para `run_worker_first`.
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
 * Regras que o wrangler recusa na validação de `run_worker_first`, replicando
 * `validateStaticRoutingRules` (workers-shared/utils/configuration/
 * parseStaticRouting.ts; lido em wrangler 4.128.0, `node_modules/wrangler/
 * wrangler-dist/cli.js`, e o package declara `^4.126.0`): para cada regra que
 * TERMINA em `*`, qualquer outra regra que comece com o prefixo dela (sem o
 * `*` final) é redundante; regra repetida é duplicata. A validação roda em
 * dois grupos separados: positivas (`/...`) e negativas (`!/...`, comparadas
 * com o `!`). Regra sem `*` final nunca torna outra redundante, então
 * `["/*", "!/*.jpg", "!/img/*.jpg"]` é aceito.
 */
export function redundantPatterns(list: string[]): Array<{ pattern: string; coveredBy: string }> {
  const out: Array<{ pattern: string; coveredBy: string }> = [];
  for (const negative of [false, true]) {
    const group = list.filter((p) => p.startsWith("!") === negative);
    for (const rule of group) {
      if (!rule.endsWith("*")) continue;
      const prefix = rule.slice(0, -1);
      for (const other of group) {
        if (other !== rule && other.startsWith(prefix)) out.push({ pattern: other, coveredBy: rule });
      }
    }
  }
  return out;
}

/** Regras repetidas na lista (o wrangler recusa: "rule is a duplicate"). */
export function duplicatePatterns(list: string[]): string[] {
  return [...new Set(list.filter((p, i) => list.indexOf(p) !== i))];
}
