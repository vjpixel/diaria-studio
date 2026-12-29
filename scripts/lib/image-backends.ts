/**
 * image-backends.ts (#9110 item 5)
 *
 * Fonte única dos scripts usáveis como FALLBACK do Codex (#9088). Antes,
 * `image-generate.ts` tinha um `FALLBACK_SCRIPTS` e `eia-compose.ts` um mapa
 * inline equivalente — dois lugares pra divergir ao adicionar um backend.
 * Caminhos relativos a `scripts/`.
 */
/**
 * #16277 (regra do editor, 22/12/2026): nenhuma imagem sai por API paga, nem
 * como fallback. Geradores aceitos: assinatura (`codex`, `antigravity`) e o
 * ComfyUI local. `gemini`, `openai` e `cloudflare` são APIs cobradas por uso e
 * são recusados no schema, no resolvedor, no preflight e no invariante; o uso
 * manual dos scripts deles exige `--allow-paid-api`
 * (`scripts/lib/paid-image-flag.js`).
 */
export const PAID_IMAGE_GENERATORS = ["gemini", "openai", "cloudflare"] as const;

export type ImageFallback = "codex" | "antigravity" | "comfyui";

/**
 * Fonte única dos scripts usáveis como fallback (#9088, #15090). Só geradores
 * sem cobrança por uso (#16277). Caminhos relativos a `scripts/`.
 */
export const IMAGE_FALLBACK_SCRIPTS: Record<ImageFallback, string> = {
  codex: "codex-image.js",
  antigravity: "antigravity-image.js",
  comfyui: "comfyui-run.js",
};

/**
 * #15090: backend de fallback do gerador configurado, ou `undefined` sem
 * fallback. O fallback vive na chave do PRÓPRIO gerador: `codex.fallback`
 * (#9088) ou `antigravity.fallback`. Nunca encadeia: um fallback igual
 * ao gerador é ignorado, e o fallback do fallback nunca é consultado.
 */
export function resolveImageFallback(cfg: ImageGeneratorConfig): ImageFallback | undefined {
  const gen = (cfg.image_generator ?? DEFAULT_IMAGE_GENERATOR).toLowerCase();
  const raw =
    gen === "codex" ? cfg.codex?.fallback :
    // #16125: o `agy` depende de CLI instalado e logado na máquina; sem
    // `antigravity.fallback` explícito, cai no Codex (#16277).
    gen === "antigravity" ? (cfg.antigravity?.fallback ?? "codex") :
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

// ── #16125: gerador por uso ────────────────────────────────────────────────

/** Geradores aceitos em `image_generator` e em `image_generator_by_use`. */
export const IMAGE_GENERATORS = ["codex", "antigravity", "comfyui"] as const;
export type ImageGeneratorName = (typeof IMAGE_GENERATORS)[number];

/** Gerador quando `image_generator` está ausente. */
export const DEFAULT_IMAGE_GENERATOR: ImageGeneratorName = "codex";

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
  antigravity?: { fallback?: string };
}

/** #16277: mensagem de recusa de um valor de gerador, ou `null` se aceito. */
function generatorError(key: string, value: unknown): string | null {
  const name = typeof value === "string" ? value.toLowerCase() : "";
  if ((IMAGE_GENERATORS as readonly string[]).includes(name)) return null;
  const valid = IMAGE_GENERATORS.join(", ");
  if ((PAID_IMAGE_GENERATORS as readonly string[]).includes(name)) {
    return `${key}: "${String(value)}" é API paga e não pode gerar imagem, nem como fallback (#16277; válidos: ${valid})`;
  }
  return `${key}: gerador desconhecido "${String(value)}" (válidos: ${valid})`;
}

/**
 * #16125: erros de configuração do gerador (global e por uso), em português,
 * com o valor recebido e os válidos. Lista vazia = config válida. Usado pelo
 * schema Zod e por `resolveImageGenerator`, para os dois dizerem a mesma coisa.
 */
export function imageGeneratorConfigErrors(cfg: ImageGeneratorConfig): string[] {
  const errors: string[] = [];
  const check = (key: string, value: unknown): void => {
    if (value === undefined) return;
    const e = generatorError(key, value);
    if (e) errors.push(e);
  };
  check("image_generator", cfg.image_generator);
  check("codex.fallback", cfg.codex?.fallback);
  check("antigravity.fallback", cfg.antigravity?.fallback);
  const byUse = cfg.image_generator_by_use;
  if (byUse !== undefined && byUse !== null) {
    if (typeof byUse !== "object" || Array.isArray(byUse)) {
      errors.push(`image_generator_by_use: precisa ser um objeto { uso: gerador } (usos válidos: ${IMAGE_USES.join(", ")})`);
    } else {
      for (const [use, g] of Object.entries(byUse)) {
        if (!(IMAGE_USES as readonly string[]).includes(use)) {
          errors.push(`image_generator_by_use: uso desconhecido "${use}" (válidos: ${IMAGE_USES.join(", ")})`);
        } else {
          const e = generatorError(`image_generator_by_use.${use}`, g);
          if (e) errors.push(e);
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
 * (default "codex"). Sem `use` (formatos manuais 1x1/master e leitores que
 * só querem o gerador global) devolve o global. Uso ou gerador desconhecido
 * lança com mensagem clara; nunca devolve um valor fora de `IMAGE_GENERATORS`.
 */
export function resolveImageGenerator(cfg: ImageGeneratorConfig, use?: ImageUse): ImageGeneratorName {
  if (use !== undefined && !(IMAGE_USES as readonly string[]).includes(use)) {
    throw new Error(`uso de imagem desconhecido "${String(use)}" (válidos: ${IMAGE_USES.join(", ")})`);
  }
  assertImageGeneratorConfig(cfg);
  const perUse = use ? cfg.image_generator_by_use?.[use] : undefined;
  return (perUse ?? cfg.image_generator ?? DEFAULT_IMAGE_GENERATOR).toLowerCase() as ImageGeneratorName;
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

/**
 * #16125: fallback do gerador DO USO (nunca encadeia, ver `resolveImageFallback`).
 * #16277: com o Codex de principal no 4:5, o `agy` não entra de reserva (só
 * entrega 1K, abaixo de 1080×1350) e a falha é erro. Não vale para o `agy` de
 * principal, que o editor aceitou ampliado (#17651).
 */
export function resolveImageFallbackForUse(cfg: ImageGeneratorConfig, use?: ImageUse): ImageFallback | undefined {
  const fb = resolveImageFallback({ ...cfg, image_generator: resolveImageGenerator(cfg, use) });
  return use === "4x5" && fb === "antigravity" ? undefined : fb;
}

/** #16277: texto do erro quando a geração falha sem sobrar gerador. */
export function noPaidFallbackMessage(generator: string, fallback: ImageFallback | undefined): string {
  const tried = fallback ? `${generator} e a reserva ${fallback} falharam` : `${generator} falhou e não há gerador de reserva para este formato`;
  return `${tried}. Nenhuma API paga de imagem é usada (#16277): conferir o login do Codex/agy e rodar de novo.`;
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
