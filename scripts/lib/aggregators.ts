/**
 * aggregators.ts
 *
 * Fonte única da lista de domínios/caminhos tratados como agregadores ou
 * roundup newsletters. A diar.ia.br nunca deve usar URLs destes domínios
 * como fonte primária — os subagentes de pesquisa devem extrair a URL
 * canônica do conteúdo original, ou descartar.
 *
 * Esta lista é espelhada como texto inline nos prompts de:
 *   - `.claude/agents/source-researcher.md`
 *   - `.claude/agents/discovery-searcher.md`
 *
 * Quando adicionar/remover um domínio aqui, atualizar também os prompts.
 * Os prompts usam a lista como instrução ao Haiku; este módulo é o
 * enforcement em código (safety net no dedup).
 *
 * #9746: há uma 2ª lista paralela em `scripts/lib/aggregator-blocklist.ts`
 * (`AGGREGATOR_BLOCKLIST`, pre-flight de fontes no Stage 1). A paridade
 * entre as duas é travada por `test/aggregator-lists-parity.test.ts`, com
 * as exceções declaradas lá — adicionar um domínio só de um lado quebra o
 * teste (foi exatamente a classe de bug do #9655).
 */

/**
 * Hostnames (sem `www.`) que são agregadores ou roundups.
 */
export const AGGREGATOR_HOSTS = new Set<string>([
  // Agregadores clássicos
  "crescendo.ai",
  "flipboard.com",
  "techstartups.com",
  // Newsletters de roundup AI (curadoria/resumo de notícias alheias)
  "therundown.ai",
  "bensbites.co",
  "bensbites.com", // #9655 — mesma newsletter, domínio .com
  "theneurondaily.com",
  "superhuman.ai",
  "theaipulse.beehiiv.com",
  "agentpulse.beehiiv.com",
  "aibreakfast.beehiiv.com",
  "alphasignal.ai",
  "archive.thedeepview.com",
  "recaply.co",
  "7min.ai", // cobre também track.newsletter.7min.ai (match de subdomínio, #9746); newsletter.7min.ai isento (#7662, ver SUBDOMAIN_MATCH_EXEMPT)
  "evolvingai.io",
  "datamachina.com",
  "cyberman.ai",
  // Republishers BR de baixa qualidade editorial (reescrevem press releases sem análise própria)
  "docmanagement.com.br",
  // tldr.tech/ai e tldr.tech/story tratados via AGGREGATOR_PATTERNS (o domínio
  // raiz tem conteúdo primário)
]);

/**
 * Padrões (hostname+pathname, sem `www.`) para agregadores detectados por
 * caminho, não por hostname — ex: tldr.tech/ai é agregador mas tldr.tech/
 * em geral não é.
 */
export const AGGREGATOR_PATTERNS: RegExp[] = [
  /^tldr\.tech\/ai(\/|$)/i,
  /^tldr\.tech\/story(\/|$)/i, // #16222: resumo de 1 parágrafo com link pro original
];

/**
 * #6440: nosso próprio host legado na Beehiiv (`diaria.beehiiv.com`, mais o
 * subdomínio de tracking `link.diaria.beehiiv.com`) — a única exceção ao
 * bloqueio blanket de `*.beehiiv.com` abaixo. `diar.ia.br` (custom domain,
 * host de marca) não é um `*.beehiiv.com` e não precisa de exceção aqui.
 */
const OUR_OWN_BEEHIIV_HOST = "diaria.beehiiv.com";

/**
 * #6440: newsletter de terceiro hospedada na Beehiiv (ex: `therundownai.
 * beehiiv.com/p/...`) é agregador — cobertura roundup de conteúdo alheio,
 * mesma classe editorial de `therundown.ai`/`bensbites.co`/etc já listados
 * acima. Antes só entradas individuais cadastradas manualmente pegavam isso
 * (`theaipulse.beehiiv.com` etc.) — qualquer subdomínio novo de terceiro
 * escapava até alguém adicionar à mão. Caso real 260828 (#6440):
 * `therundownai.beehiiv.com` chegou ao USE MELHOR sem bater nenhuma entrada
 * de `AGGREGATOR_HOSTS`. Bloqueio blanket: todo SUBDOMÍNIO de `*.beehiiv.com`
 * é agregador, exceto o nosso próprio host (`OUR_OWN_BEEHIIV_HOST`, acima).
 *
 * #6724: o domínio RAIZ `beehiiv.com`/`www.beehiiv.com` (página de marketing/
 * referral da própria Beehiiv, ex: link de disclosure `?via=Diaria` no bloco
 * "PARA ENCERRAR") NUNCA hospeda newsletter de terceiro — só subdomínios
 * hospedam conteúdo roundup. Bloquear a raiz produzia falso positivo no
 * nosso próprio link de referral. Checagem restrita a `host.endsWith(".beehiiv.com")`.
 */
function isThirdPartyBeehiivHost(host: string): boolean {
  const isBeehiivHost = host.endsWith(".beehiiv.com");
  if (!isBeehiivHost) return false;
  return host !== OUR_OWN_BEEHIIV_HOST && !host.endsWith("." + OUR_OWN_BEEHIIV_HOST);
}

/**
 * #9746: subdomínios de host listado que NÃO herdam o bloqueio do pai.
 *
 * `newsletter.7min.ai`: é o host das edições do sender `email@newsletter.7min.ai`,
 * que o editor pôs em `newsletter_auto_capture.always_consider_senders`
 * (#7662, "sempre todos os links de @newsletter.7min.ai serem considerados").
 * Antes do match de subdomínio, o dedup só bloqueava `7min.ai` e
 * `track.newsletter.7min.ai` (exatos), e `newsletter.7min.ai/...` passava —
 * comportamento travado por `test/dedup.test.ts` (#7662). Subdomínios dele
 * (`track.newsletter.7min.ai`, o wrapper de tracking) continuam bloqueados.
 *
 * Divergência intencional com `aggregator-blocklist.ts` (pre-flight de
 * fontes), declarada em `test/aggregator-lists-parity.test.ts`.
 */
export const SUBDOMAIN_MATCH_EXEMPT: ReadonlySet<string> = new Set(["newsletter.7min.ai"]);

/**
 * #9746: `true` se o host é uma entrada de `AGGREGATOR_HOSTS` ou subdomínio
 * dela — mesma semântica de `matchesDomain` em `aggregator-blocklist.ts`.
 * Antes o match era exato (só tirava `www.`), então `news.bensbites.com`
 * escapava do dedup enquanto o pre-flight do blocklist o pegava. Sufixo
 * textual sem ponto (`fake-crescendo.ai`) continua não casando.
 *
 * Exceção: hosts em `SUBDOMAIN_MATCH_EXEMPT` nunca são bloqueados por herança
 * do pai (só se estivessem listados por si mesmos).
 */
function matchesAggregatorHost(host: string): boolean {
  if (AGGREGATOR_HOSTS.has(host)) return true;
  if (SUBDOMAIN_MATCH_EXEMPT.has(host)) return false;
  for (let i = host.indexOf("."); i >= 0; i = host.indexOf(".", i + 1)) {
    if (AGGREGATOR_HOSTS.has(host.slice(i + 1))) return true;
  }
  return false;
}

/**
 * Retorna `true` se a URL deve ser tratada como agregador/roundup.
 */
export function isAggregator(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    if (matchesAggregatorHost(host)) return true;
    if (isThirdPartyBeehiivHost(host)) return true;
    const full = host + u.pathname;
    return AGGREGATOR_PATTERNS.some((p) => p.test(full));
  } catch {
    return false;
  }
}
