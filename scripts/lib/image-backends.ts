/**
 * image-backends.ts (#9110 item 5)
 *
 * Fonte única dos scripts usáveis como FALLBACK do Codex (#9088). Antes,
 * `image-generate.ts` tinha um `FALLBACK_SCRIPTS` e `eia-compose.ts` um mapa
 * inline equivalente — dois lugares pra divergir ao adicionar um backend.
 * Caminhos relativos a `scripts/`.
 */
export type CodexFallback = "gemini" | "comfyui" | "cloudflare" | "openai" | "antigravity";

export const CODEX_FALLBACK_SCRIPTS: Record<CodexFallback, string> = {
  antigravity: "antigravity-image.js",
  gemini: "gemini-image.js",
  comfyui: "comfyui-run.js",
  cloudflare: "cloudflare-image.js",
  openai: "openai-image.js",
};

/**
 * #15090: script de cada backend de imagem que pode servir de FALLBACK de
 * outro, inclusive o Codex (fallback do Gemini desde a inversão: Gemini
 * padrão, Codex fallback). Caminhos relativos a `scripts/`.
 */
export type ImageFallback = CodexFallback | "codex";

export const IMAGE_FALLBACK_SCRIPTS: Record<ImageFallback, string> = {
  ...CODEX_FALLBACK_SCRIPTS,
  codex: "codex-image.js",
};

/**
 * #15090: backend de fallback do gerador configurado, ou `undefined` sem
 * fallback. O fallback vive na chave do PRÓPRIO gerador: `codex.fallback`
 * (#9088) ou `gemini.fallback` (#15090). Nunca encadeia: um fallback igual
 * ao gerador é ignorado, e o fallback do fallback nunca é consultado.
 */
export function resolveImageFallback(cfg: {
  image_generator?: string;
  codex?: { fallback?: string };
  gemini?: { fallback?: string };
  antigravity?: { fallback?: string };
}): ImageFallback | undefined {
  const gen = (cfg.image_generator ?? "gemini").toLowerCase();
  const raw =
    gen === "codex" ? cfg.codex?.fallback :
    gen === "gemini" ? cfg.gemini?.fallback :
    gen === "antigravity" ? cfg.antigravity?.fallback :
    undefined;
  const fb = raw?.toLowerCase();
  if (!fb || fb === gen) return undefined;
  return fb in IMAGE_FALLBACK_SCRIPTS ? (fb as ImageFallback) : undefined;
}

/** Backends treinados majoritariamente em EN — prompt pt-BR degrada a
 * fidelidade (#4620). Gemini, Codex e OpenAI são multilíngues. */
export function backendNeedsEnglishPrompt(backend: string): boolean {
  return backend === "comfyui" || backend === "cloudflare";
}

/**
 * #9094: `gemini.model` precisa ser válido sempre que o Gemini PODE gerar
 * imagem — como gerador principal OU como fallback do Codex. Antes, as duas
 * validações (`validate-gemini-config.ts`, invariante `gemini-model-valid`)
 * pulavam com `image_generator=codex`, e um modelo descontinuado (classe
 * #1396) só aparecia quando o fallback disparasse, no meio da edição.
 */
export function usesGeminiModel(cfg: {
  image_generator?: string;
  codex?: { fallback?: string };
  antigravity?: { fallback?: string };
}): boolean {
  const gen = (cfg.image_generator ?? "gemini").toLowerCase();
  if (gen === "gemini") return true;
  return resolveImageFallback(cfg) === "gemini";
}
