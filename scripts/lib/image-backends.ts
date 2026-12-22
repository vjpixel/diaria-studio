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
    // #16125: o `agy` depende de CLI instalado e logado na máquina; sem
    // `antigravity.fallback` explícito, cai na API do Gemini.
    gen === "antigravity" ? (cfg.antigravity?.fallback ?? "gemini") :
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
export function usesGeminiModel(cfg: ImageGeneratorConfig): boolean {
  // #16125: vale para QUALQUER gerador em uso (global ou por uso), e para o
  // fallback de cada um.
  return resolveImageGeneratorsInUse(cfg).some(
    (gen) =>
      gen === "gemini" ||
      resolveImageFallback({ ...cfg, image_generator: gen }) === "gemini",
  );
}

// ── #16125: gerador por uso ────────────────────────────────────────────────

/** Geradores aceitos em `image_generator` e em `image_generator_by_use`. */
export const IMAGE_GENERATORS = ["gemini", "comfyui", "cloudflare", "openai", "codex", "antigravity"] as const;
export type ImageGeneratorName = (typeof IMAGE_GENERATORS)[number];

/**
 * Usos de imagem que podem ter gerador próprio: o lado IA do É IA? (`eia`), o
 * hero 2:1 dos destaques (`2x1`) e o card 4:5 nativo (`4x5`). Os formatos
 * manuais (`1x1`, `master`) não têm chave e seguem `image_generator`.
 */
export const IMAGE_USES = ["eia", "2x1", "4x5"] as const;
export type ImageUse = (typeof IMAGE_USES)[number];

/** Subconjunto de `platform.config.json` que decide o gerador de imagem. */
export interface ImageGeneratorConfig {
  image_generator?: string;
  /** #16125: gerador por uso; uso ausente herda `image_generator`. */
  image_generator_by_use?: Partial<Record<string, string>>;
  codex?: { fallback?: string };
  gemini?: { fallback?: string };
  antigravity?: { fallback?: string };
}

/**
 * #16125: erros de configuração do gerador (global e por uso), em português,
 * com o valor recebido e os válidos. Lista vazia = config válida. Usado pelo
 * schema Zod e por `resolveImageGenerator`, para os dois dizerem a mesma coisa.
 */
export function imageGeneratorConfigErrors(cfg: ImageGeneratorConfig): string[] {
  const errors: string[] = [];
  const valid = IMAGE_GENERATORS.join(", ");
  const gen = cfg.image_generator;
  if (gen !== undefined && !(IMAGE_GENERATORS as readonly string[]).includes(gen.toLowerCase())) {
    errors.push(`image_generator: gerador desconhecido "${gen}" (válidos: ${valid})`);
  }
  const byUse = cfg.image_generator_by_use;
  if (byUse !== undefined && byUse !== null) {
    if (typeof byUse !== "object" || Array.isArray(byUse)) {
      errors.push(`image_generator_by_use: precisa ser um objeto { uso: gerador } (usos válidos: ${IMAGE_USES.join(", ")})`);
    } else {
      for (const [use, g] of Object.entries(byUse)) {
        if (!(IMAGE_USES as readonly string[]).includes(use)) {
          errors.push(`image_generator_by_use: uso desconhecido "${use}" (válidos: ${IMAGE_USES.join(", ")})`);
        } else if (typeof g !== "string" || !(IMAGE_GENERATORS as readonly string[]).includes(g.toLowerCase())) {
          errors.push(`image_generator_by_use.${use}: gerador desconhecido "${String(g)}" (válidos: ${valid})`);
        }
      }
    }
  }
  return errors;
}

function assertImageGeneratorConfig(cfg: ImageGeneratorConfig): void {
  const errors = imageGeneratorConfigErrors(cfg);
  if (errors.length) throw new Error(`platform.config.json inválido: ${errors.join("; ")}`);
}

/**
 * #16125: ÚNICA função que responde "qual gerador de imagem este uso usa?".
 * `image_generator_by_use[uso]` quando existe, senão `image_generator`
 * (default "gemini"). Sem `use` (formatos manuais 1x1/master e leitores que
 * só querem o gerador global) devolve o global. Uso ou gerador desconhecido
 * lança com mensagem clara; nunca devolve um valor fora de `IMAGE_GENERATORS`.
 */
export function resolveImageGenerator(cfg: ImageGeneratorConfig, use?: ImageUse): ImageGeneratorName {
  if (use !== undefined && !(IMAGE_USES as readonly string[]).includes(use)) {
    throw new Error(`uso de imagem desconhecido "${String(use)}" (válidos: ${IMAGE_USES.join(", ")})`);
  }
  assertImageGeneratorConfig(cfg);
  const perUse = use ? cfg.image_generator_by_use?.[use] : undefined;
  return (perUse ?? cfg.image_generator ?? "gemini").toLowerCase() as ImageGeneratorName;
}

/**
 * #16125: todos os geradores que a config pode acionar (global + um por uso),
 * sem repetição. É o que preflight, invariantes e health check precisam
 * conferir: o gerador global pode nem ser usado se todos os usos o trocam,
 * mas os formatos manuais ainda o usam.
 */
export function resolveImageGeneratorsInUse(cfg: ImageGeneratorConfig): ImageGeneratorName[] {
  const set = new Set<ImageGeneratorName>([resolveImageGenerator(cfg)]);
  for (const use of IMAGE_USES) set.add(resolveImageGenerator(cfg, use));
  return [...set];
}

/** #16125: fallback do gerador DO USO (nunca encadeia, ver `resolveImageFallback`). */
export function resolveImageFallbackForUse(cfg: ImageGeneratorConfig, use?: ImageUse): ImageFallback | undefined {
  return resolveImageFallback({ ...cfg, image_generator: resolveImageGenerator(cfg, use) });
}

/**
 * #16125: roda o gerador do uso e, se falhar, o fallback; devolve o backend
 * que de fato gerou. Falha do primário sem fallback relança o erro do
 * primário; falha dos dois relança o erro do fallback (com `cause` = erro do
 * primário). Nunca engole: erro dos dois geradores continua sendo erro.
 * Os executores são injetados (o teste usa executores falsos, nunca gera
 * imagem de verdade).
 */
export async function runWithImageFallback(opts: {
  generator: string;
  fallback: ImageFallback | undefined;
  runPrimary: () => void | Promise<void>;
  runFallback: (fb: ImageFallback) => void | Promise<void>;
  /** Chamado depois da falha do primário, antes do fallback. */
  onFallback?: (fb: ImageFallback, primaryError: unknown) => void | Promise<void>;
}): Promise<{ backend: string; fellBack: boolean; primaryError?: unknown }> {
  try {
    await opts.runPrimary();
    return { backend: opts.generator, fellBack: false };
  } catch (primaryError) {
    if (!opts.fallback) throw primaryError;
    await opts.onFallback?.(opts.fallback, primaryError);
    try {
      await opts.runFallback(opts.fallback);
    } catch (fallbackError) {
      if (fallbackError !== null && typeof fallbackError === "object" && !("cause" in fallbackError)) {
        (fallbackError as { cause?: unknown }).cause = primaryError;
      }
      throw fallbackError;
    }
    return { backend: opts.fallback, fellBack: true, primaryError };
  }
}
