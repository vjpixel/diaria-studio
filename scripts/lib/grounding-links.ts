/**
 * A busca do `agy` devolve cada resultado como link de redirecionamento do
 * Google, não como o endereço da página (medido em 29/12/2026, agy 1.6.5,
 * #17573). Sem a troca, dedup, diversidade de domínio e link oficial de
 * LANÇAMENTOS comparariam sempre o mesmo host.
 */
const HOST = "vertexaisearch.cloud.google.com";
const LINK = /https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[\w=%-]+/g;
const PARALLEL = 8;

export type HeadFn = (url: string) => Promise<{ status: number; location: string | null }>;

/** Lê só o `Location`, sem seguir: a página de destino não é visitada. */
const realHead: HeadFn = async (url) => {
  const r = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10_000) });
  return { status: r.status, location: r.headers.get("location") };
};

async function destination(link: string, head: HeadFn): Promise<string | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { status, location } = await head(link);
      if (status >= 300 && status < 400 && location) {
        const u = new URL(location);
        // `href` já codifica aspas; a barra invertida quebraria o JSON que carrega o link.
        return /^https?:$/.test(u.protocol) && u.hostname !== HOST ? u.href.replaceAll("\\", "%5C") : undefined;
      }
      if (status < 500 && status !== 429) return undefined;
    } catch { /* rede: tenta de novo */ }
  }
  return undefined;
}

/** Troca os links nos textos; o que não resolve fica como veio e volta em `unresolved`. */
export async function resolveGroundingLinks(texts: readonly string[], head: HeadFn = realHead): Promise<{ texts: string[]; unresolved: string[] }> {
  const links = [...new Set(texts.flatMap((t) => t.match(LINK) ?? []))];
  const found = new Map<string, string>();
  for (let i = 0; i < links.length; i += PARALLEL) {
    await Promise.all(links.slice(i, i + PARALLEL).map(async (l) => {
      const d = await destination(l, head);
      if (d) found.set(l, d);
    }));
  }
  return { texts: texts.map((t) => t.replace(LINK, (l) => found.get(l) ?? l)), unresolved: links.filter((l) => !found.has(l)) };
}
