/**
 * image-backends.ts (#9110 item 5)
 *
 * Fonte única dos scripts usáveis como FALLBACK do Codex (#9088). Antes,
 * `image-generate.ts` tinha um `FALLBACK_SCRIPTS` e `eia-compose.ts` um mapa
 * inline equivalente — dois lugares pra divergir ao adicionar um backend.
 * Caminhos relativos a `scripts/`.
 */
export type CodexFallback = "gemini" | "comfyui" | "cloudflare" | "openai";

export const CODEX_FALLBACK_SCRIPTS: Record<CodexFallback, string> = {
  gemini: "gemini-image.js",
  comfyui: "comfyui-run.js",
  cloudflare: "cloudflare-image.js",
  openai: "openai-image.js",
};

/**
 * #15090: backends usáveis como fallback do GEMINI quando ele é o gerador
 * principal (`gemini.fallback`). O Codex roda pela assinatura ChatGPT, sem
 * custo por imagem (#9088), e é o fallback escolhido pelo editor.
 */
export type GeminiFallback = "codex" | "comfyui" | "cloudflare" | "openai";

export const GEMINI_FALLBACK_SCRIPTS: Record<GeminiFallback, string> = {
  codex: "codex-image.js",
  comfyui: "comfyui-run.js",
  cloudflare: "cloudflare-image.js",
  openai: "openai-image.js",
};

/**
 * #15090: fallback configurado para o gerador principal, com o script dele
 * (relativo a `scripts/`). Antes só o Codex tinha fallback (`codex.fallback`,
 * #9088); com o Gemini como padrão, `gemini.fallback` cobre a direção
 * inversa. Outros geradores não têm fallback (`null`). Pura — fonte única
 * para `image-generate.ts` (2:1 e 4:5 por destaque) e `eia-compose.ts`.
 */
export function resolveImageFallback(cfg: {
  image_generator?: string;
  codex?: { fallback?: string };
  gemini?: { fallback?: string };
}): { backend: string; script: string } | null {
  const gen = (cfg.image_generator ?? "gemini").toLowerCase();
  if (gen === "codex") {
    const fb = cfg.codex?.fallback?.toLowerCase() as CodexFallback | undefined;
    return fb && CODEX_FALLBACK_SCRIPTS[fb] ? { backend: fb, script: CODEX_FALLBACK_SCRIPTS[fb] } : null;
  }
  if (gen === "gemini") {
    const fb = cfg.gemini?.fallback?.toLowerCase() as GeminiFallback | undefined;
    return fb && GEMINI_FALLBACK_SCRIPTS[fb] ? { backend: fb, script: GEMINI_FALLBACK_SCRIPTS[fb] } : null;
  }
  return null;
}

/**
 * #15090: roda o gerador principal e, se ele falhar, o fallback configurado.
 * Devolve o backend que DE FATO gerou a imagem (#9095, vai pro sidecar da
 * legenda). Sem fallback, ou com o fallback também falhando, relança o erro
 * (o `status` do processo filho segue no objeto, para o exit code do
 * chamador). `run` recebe o nome do script relativo a `scripts/`; injetável
 * em teste para não gerar imagem de verdade.
 */
export function runImageGeneration(opts: {
  generator: string;
  primaryScript: string;
  fallback: { backend: string; script: string } | null;
  run: (script: string) => void;
  onFallback?: (info: { generator: string; fallback: string; error: unknown }) => void;
}): string {
  try {
    opts.run(opts.primaryScript);
    return opts.generator;
  } catch (e) {
    if (!opts.fallback) throw e;
    opts.onFallback?.({ generator: opts.generator, fallback: opts.fallback.backend, error: e });
    opts.run(opts.fallback.script);
    return opts.fallback.backend;
  }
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
}): boolean {
  const gen = (cfg.image_generator ?? "gemini").toLowerCase();
  if (gen === "gemini") return true;
  return gen === "codex" && (cfg.codex?.fallback ?? "").toLowerCase() === "gemini";
}
