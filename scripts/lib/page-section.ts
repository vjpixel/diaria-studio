/**
 * page-section.ts (#16640) — seção que a própria página declara.
 *
 * Caso real 261224: a página do Canaltech "Como clonar a voz com o Gemini?"
 * declara "Tutoriais" na trilha de navegação (JSON-LD `BreadcrumbList`), sinal
 * que o categorizador ignorava (o `article:section` dela diz só "Inteligência
 * Artificial"). Puro, sem rede.
 */

const TUTORIAL_SECTION_RE = /^\s*(?:tutoria(?:l|is)|tutorials|how[- ]?tos?)\s*$/i;

const JSON_LD_RE = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
const META_SECTION_RE = /<meta\b[^>]*\bproperty\s*=\s*["']article:section["'][^>]*>/gi;

/** Nomes de seção de um nó JSON-LD (trilha sem o último item, que é o próprio artigo). */
function collectSectionNames(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const n of node) collectSectionNames(n, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  // Listas de relacionados descrevem OUTRAS páginas, não esta.
  if (obj["@type"] === "ItemList") return;
  if (obj["@type"] === "BreadcrumbList" && Array.isArray(obj.itemListElement)) {
    for (const el of obj.itemListElement.slice(0, -1)) {
      const e = el as { name?: unknown; item?: { name?: unknown } } | null;
      const name = e?.name ?? e?.item?.name;
      if (typeof name === "string") out.push(name);
    }
  }
  const section = obj.articleSection;
  for (const s of Array.isArray(section) ? section : [section]) if (typeof s === "string") out.push(s);
  for (const [k, v] of Object.entries(obj)) {
    if (k !== "relatedLink" && v && typeof v === "object") collectSectionNames(v, out);
  }
}

/** `"tutorial"` quando o HTML declara a página na seção de tutoriais; senão `undefined`. */
export function extractPageSection(html: string): "tutorial" | undefined {
  const names: string[] = [];
  for (const m of html.matchAll(JSON_LD_RE)) {
    try {
      collectSectionNames(JSON.parse(m[1]), names);
    } catch {
      // JSON-LD malformado em página de terceiro: segue sem este bloco.
    }
  }
  for (const m of html.matchAll(META_SECTION_RE)) {
    const content = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(m[0])?.[1];
    if (content) names.push(content);
  }
  return names.some((n) => TUTORIAL_SECTION_RE.test(n)) ? "tutorial" : undefined;
}
