/**
 * model-page.ts (#17690)
 *
 * Páginas de modelo do Hugging Face têm resumo de molde ("Text Generation
 * model with 32B parameters…"), e o agrupamento por assunto juntava modelos sem
 * relação. Sem I/O.
 */

/** Primeiro segmento que não é organização: `huggingface.co/blog/x` não é modelo. */
const HF_NOT_ORGS = new Set([
  "blog", "papers", "spaces", "datasets", "collections", "docs", "posts", "organizations", "learn", "tasks", "models",
]);

/** Sufixos de empacotamento: o mesmo modelo, redistribuído ou quantizado. */
const PACKAGING_SUFFIX = /( (gguf|awq|gptq|mlx|onnx|fp8|fp16|bf16|int4|int8|4bit|8bit|base|instruct))+$/;

function words(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/** Nome do modelo (normalizado) se a URL é uma página de modelo; senão `null`. */
export function hfModelName(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.hostname.replace(/^www\./, "") !== "huggingface.co") return null;
  const [org, model] = u.pathname.split("/").filter(Boolean);
  if (!org || !model || HF_NOT_ORGS.has(org.toLowerCase())) return null;
  return words(model).replace(PACKAGING_SUFFIX, "") || null;
}

/**
 * Parte um grupo que tem páginas de 2+ modelos diferentes. Cada modelo leva os
 * links que o citam pelo nome (título, resumo ou URL; o nome mais longo vence);
 * o que não cita nenhum, ou cita dois, fica junto num grupo à parte. Grupo com
 * até um modelo volta intacto.
 */
export function splitByModelPage<T extends { url: string; title?: string; summary?: string }>(members: T[]): T[][] {
  const names = [...new Set(members.map((m) => hfModelName(m.url)).filter((n): n is string => n !== null))];
  if (names.length < 2) return [members];
  const groupOf = (m: T): string => {
    const own = hfModelName(m.url);
    if (own !== null) return own;
    const text = ` ${words(`${m.title ?? ""} ${m.summary ?? ""} ${m.url}`)} `;
    const cited = names.filter((n) => text.includes(` ${n} `));
    // "glm 5 4" também casa em "glm 5 4 flash": sobra só o nome mais específico.
    const specific = cited.filter((n) => !cited.some((o) => o !== n && ` ${o} `.includes(` ${n} `)));
    return specific.length === 1 ? specific[0] : "";
  };
  const groups = new Map<string, T[]>();
  for (const m of members) {
    const key = groupOf(m);
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  return [...groups.values()];
}
