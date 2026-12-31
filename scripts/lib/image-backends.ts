/**
 * image-backends.ts (#9110 item 5)
 *
 * Fonte única dos scripts usáveis como FALLBACK do Codex (#9088). Antes,
 * `image-generate.ts` tinha um `FALLBACK_SCRIPTS` e `eia-compose.ts` um mapa
 * inline equivalente — dois lugares pra divergir ao adicionar um backend.
 * Caminhos relativos a `scripts/`.
 */
import { constants as osConstants } from "node:os";
import { redactSecrets } from "./redact-secrets.ts";

/**
 * #16277/#17649: imagem sai por assinatura (`codex`, `antigravity`) ou pelo
 * ComfyUI local. `gemini`, `openai` e `cloudflare` são APIs cobradas por uso:
 * recusados como gerador ou fallback no schema, no resolvedor, no preflight e
 * no invariante. Única exceção (#17649): `gemini` em
 * `image_generator_last_resort`, o degrau depois de TODOS os outros falharem.
 * Uso manual dos scripts pagos: `--allow-paid-api`
 * (`scripts/lib/paid-image-flag.js`).
 */
export const PAID_IMAGE_GENERATORS = ["gemini", "openai", "cloudflare"] as const;

export type ImageFallback = "codex" | "antigravity" | "comfyui";

/** #17649: a única API paga aceita, e só como último degrau da cadeia. */
export const LAST_RESORT_GENERATOR = "gemini";
export type ImageLastResort = typeof LAST_RESORT_GENERATOR;
export const LAST_RESORT_SCRIPT = "gemini-image.js";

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
/**
 * #17645: usos do Instagram narrativo (`carrossel` = ilustrado, 1 imagem por
 * cena; `video` = 5 por cena). Fora de `IMAGE_USES` porque a produção é depois
 * do gate 4, em segundo plano: a falta de gerador não bloqueia etapa nenhuma
 * (quem avisa é `carousel-rotation-tools.ts`).
 */
export const CAROUSEL_IMAGE_USES = ["carrossel", "video"] as const;
export type CarouselImageUse = (typeof CAROUSEL_IMAGE_USES)[number];
export type ImageUse = (typeof IMAGE_USES)[number];
type AnyImageUse = ImageUse | CarouselImageUse;
const ALL_IMAGE_USES: readonly string[] = [...IMAGE_USES, ...CAROUSEL_IMAGE_USES];

/** Subconjunto de `platform.config.json` que decide o gerador de imagem. */
export interface ImageGeneratorConfig {
  image_generator?: string;
  /** #16125: gerador por uso; uso ausente herda `image_generator`. */
  image_generator_by_use?: Partial<Record<string, string>>;
  codex?: { fallback?: string };
  antigravity?: { fallback?: string };
  /** #17649: `"gemini"` liga a API do Google como último recurso; ausente = desligada. */
  image_generator_last_resort?: string;
  /** #17649: AAMMDD da 1ª edição em que o último recurso vale (ausente = todas). */
  image_generator_last_resort_from?: string;
}

/** #16277: mensagem de recusa de um valor de gerador, ou `null` se aceito. */
function generatorError(key: string, value: unknown): string | null {
  const name = typeof value === "string" ? value.toLowerCase() : "";
  if ((IMAGE_GENERATORS as readonly string[]).includes(name)) return null;
  const valid = IMAGE_GENERATORS.join(", ");
  if (name === LAST_RESORT_GENERATOR) {
    return `${key}: "${String(value)}" é API paga e não pode vir antes de um gerador por assinatura; só vale em image_generator_last_resort (#16277, #17649; válidos aqui: ${valid})`;
  }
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
  const last = cfg.image_generator_last_resort;
  if (last !== undefined && last !== LAST_RESORT_GENERATOR) {
    errors.push(`image_generator_last_resort: só aceita "${LAST_RESORT_GENERATOR}" (recebido "${String(last)}", #17649)`);
  }
  const from = cfg.image_generator_last_resort_from;
  if (from !== undefined && !(typeof from === "string" && /^\d{6}$/.test(from))) {
    errors.push(`image_generator_last_resort_from: precisa ser AAMMDD (recebido "${String(from)}")`);
  }
  const byUse = cfg.image_generator_by_use;
  if (byUse !== undefined && byUse !== null) {
    if (typeof byUse !== "object" || Array.isArray(byUse)) {
      errors.push(`image_generator_by_use: precisa ser um objeto { uso: gerador } (usos válidos: ${ALL_IMAGE_USES.join(", ")})`);
    } else {
      for (const [use, g] of Object.entries(byUse)) {
        if (!ALL_IMAGE_USES.includes(use)) {
          errors.push(`image_generator_by_use: uso desconhecido "${use}" (válidos: ${ALL_IMAGE_USES.join(", ")})`);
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
export function resolveImageGenerator(cfg: ImageGeneratorConfig, use?: AnyImageUse): ImageGeneratorName {
  if (use !== undefined && !ALL_IMAGE_USES.includes(use)) {
    throw new Error(`uso de imagem desconhecido "${String(use)}" (válidos: ${ALL_IMAGE_USES.join(", ")})`);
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
 * principal, que o editor aceitou ampliado (#17651). Idem no carrossel e no
 * vídeo (#17645): o `agy` só entra se escolhido como principal do uso.
 */
export function resolveImageFallbackForUse(cfg: ImageGeneratorConfig, use?: AnyImageUse): ImageFallback | undefined {
  const fb = resolveImageFallback({ ...cfg, image_generator: resolveImageGenerator(cfg, use) });
  const noAgyReserve = use === "4x5" || (CAROUSEL_IMAGE_USES as readonly unknown[]).includes(use);
  return noAgyReserve && fb === "antigravity" ? undefined : fb;
}

/**
 * #17649: o último recurso deste contexto, ou `undefined` (desligado, ou
 * edição anterior a `image_generator_last_resort_from`). Sem edição (mensal,
 * avulso) o corte por data não se aplica. Config inválida lança.
 */
export function resolveImageLastResort(cfg: ImageGeneratorConfig, edition?: string | null): ImageLastResort | undefined {
  assertImageGeneratorConfig(cfg);
  if (cfg.image_generator_last_resort !== LAST_RESORT_GENERATOR) return undefined;
  const from = cfg.image_generator_last_resort_from;
  if (from && edition && /^\d{6}$/.test(edition) && edition < from) return undefined;
  return LAST_RESORT_GENERATOR;
}

/** #16277: texto do erro quando a geração falha sem sobrar gerador. */
export function noPaidFallbackMessage(generator: string, fallback: ImageFallback | undefined, lastResort?: ImageLastResort): string {
  const tried = fallback ? `${generator} e a reserva ${fallback} falharam` : `${generator} falhou e não há gerador de reserva para este formato`;
  if (lastResort) return `${tried}, e a API do Google (último recurso, #17649) também falhou: conferir GEMINI_API_KEY, o teto do AI Studio e o login do Codex/agy.`;
  return `${tried}. Nenhuma API paga de imagem é usada (#16277): conferir o login do Codex/agy e rodar de novo.`;
}

function causeOf(e: unknown): string {
  return redactSecrets(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim().slice(-300);
}

/** Marca um erro que não é falha do gerador: ele não autoriza a API paga. */
export function withoutLastResort<E>(e: E): E {
  if (e !== null && typeof e === "object") (e as { noLastResort?: boolean }).noLastResort = true;
  return e;
}

/** Erro que não autoriza gasto: marcado, ou gerador morto por sinal (Ctrl+C, encerramento). */
export function blocksLastResort(e: unknown): boolean {
  const err = e as { signal?: unknown; noLastResort?: unknown } | null;
  return err?.noLastResort === true || typeof err?.signal === "string";
}

/** Nome do sinal de um exit `128+N` (como um filho repassa o sinal que matou o neto). */
export function signalFromExit(status: number | null | undefined): string | undefined {
  if (!status || status <= 128) return undefined;
  return Object.entries(osConstants.signals).find(([, n]) => n === status - 128)?.[0];
}

/** #17649: repetição única, em série, do gerador antes de o degrau contar como
 * falha; só quando ele falhou em menos de `maxFailureMs` (falha demorada não
 * cabe no prazo da etapa). */
export async function retryOnce(
  run: () => void | Promise<void>,
  { maxFailureMs = Infinity, now = Date.now }: { maxFailureMs?: number; now?: () => number } = {},
): Promise<void> {
  const t0 = now();
  try {
    await run();
  } catch (e) {
    if (blocksLastResort(e) || now() - t0 >= maxFailureMs) throw e;
    console.warn(`${causeOf(e)}; repetindo uma vez antes da API paga`);
    await run();
  }
}

/** Pendura no erro lançado a causa de cada gerador que falhou (`generatorErrors`), sem mudar a mensagem. */
function withGeneratorErrors<E>(e: E, errors: Array<{ generator: string; error: unknown }>): E {
  if (e !== null && typeof e === "object") Object.defineProperty(e, "generatorErrors", { value: errors, configurable: true });
  return e;
}

/**
 * #16125: roda o gerador do uso e, se falhar, o fallback; devolve o backend
 * que de fato gerou. Falha do primário sem fallback relança o erro do
 * primário; falha dos dois relança o erro do fallback (com `cause` = erro do
 * primário). #17649: com `lastResort`, a API paga só roda depois da falha de
 * todos os anteriores (este é o único ponto que autoriza o gasto); falha dela
 * também lança com a causa de cada gerador. Erro de `blocksLastResort` em
 * qualquer degrau (morto por sinal, erro que não é do gerador) nunca sobe para
 * a API. Os executores são injetados (o teste usa executores falsos,
 * nunca gera imagem de verdade).
 */
export async function runWithImageFallback(opts: {
  generator: string;
  fallback: ImageFallback | undefined;
  runPrimary: () => void | Promise<void>;
  runFallback?: (fb: ImageFallback) => void | Promise<void>;
  /** Chamado depois da falha do primário, antes do fallback. */
  onFallback?: (fb: ImageFallback, primaryError: unknown) => void | Promise<void>;
  lastResort?: ImageLastResort;
  runLastResort?: () => void | Promise<void>;
  /** #17649: chamado antes de gastar, com a causa de cada gerador que falhou. */
  onLastResort?: (causes: string[]) => void | Promise<void>;
}): Promise<{ backend: string; fellBack: boolean; primaryError?: unknown }> {
  const causes: string[] = [];
  const errors: Array<{ generator: string; error: unknown }> = [];
  let primaryError: unknown;
  let lastError: unknown;
  let blocked = false;
  try {
    await opts.runPrimary();
    return { backend: opts.generator, fellBack: false };
  } catch (e) {
    primaryError = lastError = e;
    blocked = blocksLastResort(e);
    causes.push(`${opts.generator}: ${causeOf(e)}`);
    errors.push({ generator: opts.generator, error: e });
  }
  if (opts.fallback && opts.runFallback) {
    await opts.onFallback?.(opts.fallback, primaryError);
    try {
      await opts.runFallback(opts.fallback);
      return { backend: opts.fallback, fellBack: true, primaryError };
    } catch (fallbackError) {
      if (fallbackError !== null && typeof fallbackError === "object" && !("cause" in fallbackError)) {
        (fallbackError as { cause?: unknown }).cause = primaryError;
      }
      lastError = fallbackError;
      blocked ||= blocksLastResort(fallbackError);
      causes.push(`${opts.fallback}: ${causeOf(fallbackError)}`);
      errors.push({ generator: opts.fallback, error: fallbackError });
    }
  }
  if (!opts.lastResort || !opts.runLastResort || blocked) throw withGeneratorErrors(lastError, errors);
  await opts.onLastResort?.(causes);
  try {
    await opts.runLastResort();
  } catch (e) {
    causes.push(`${opts.lastResort}: ${causeOf(e)}`);
    errors.push({ generator: opts.lastResort, error: e });
    const all = Object.assign(new Error(`todos os geradores de imagem falharam. ${causes.join(" | ")}`), {
      status: (e as { status?: number }).status,
      cause: primaryError,
    });
    throw withGeneratorErrors(all, errors);
  }
  return { backend: opts.lastResort, fellBack: true, primaryError };
}

// ── #17893: leitura única da cota (429) e da causa da falha do `agy` ────────

/** #17670: cota esgotada com prazo de volta ("Your quota will reset after
 * 2h54m0s", `agy`). Vem com HTTP 429, mas repetir agora não muda o resultado. */
export const QUOTA_RESET_RE = /\bquota will reset after\s+((?:\d+(?:\.\d+)?(?:ms|[dhms]))+)/i;

/** Prazo de volta da cota citado no stderr, se houver. @pure */
export function quotaResetIn(stderr: string): string | undefined {
  return QUOTA_RESET_RE.exec(stderr)?.[1];
}

export type AgyFailureKind = "QUOTA" | "CAPACITY";

/** `QUOTA` = cota de imagem esgotada; `CAPACITY` = servidor cheio na hora. @pure */
export function classifyAgyFailure(text: string): AgyFailureKind | undefined {
  if (/HTTP 429|RESOURCE_EXHAUSTED|quota (?:will reset|resets)/i.test(text)) return "QUOTA";
  if (/HTTP 503|No capacity available/i.test(text)) return "CAPACITY";
  return undefined;
}

// Marca que o `antigravity-image.js` põe no FIM do erro: o processo pai só
// guarda o final do stderr. Não repete "quota will reset after" nem "HTTP 429"
// de propósito, para não mudar o que `quotaResetIn`, `classifyAgyFailure` e o
// detector de concorrência da Etapa 3 decidem.
const AGY_TAG_RE = /\[agy-falha (cota=429|capacidade=503)(?: volta=([\dhms.]+))?\]/;
// Aceita também "quota resets in ~4h7m51s", forma vista no agy 1.6.1 (22/12/2026).
const AGY_RESET_RE = /\bquota (?:will reset|resets)\s+(?:after|in)\s+~?((?:\d+(?:\.\d+)?(?:ms|[dhms]))+)/i;

/** Causa da falha do `agy`, lida da marca ou do texto original. @pure */
export function readAgyFailure(text: string): { kind: AgyFailureKind; resetAfter?: string } | undefined {
  const tag = AGY_TAG_RE.exec(text);
  if (tag) return { kind: tag[1] === "cota=429" ? "QUOTA" : "CAPACITY", resetAfter: tag[2] };
  const kind = classifyAgyFailure(text);
  if (!kind) return undefined;
  return { kind, resetAfter: kind === "QUOTA" ? AGY_RESET_RE.exec(text)?.[1] : undefined };
}

/** Marca curta da causa, ou `undefined` se o texto não é cota nem capacidade. @pure */
export function agyCauseTag(text: string): string | undefined {
  const f = readAgyFailure(text);
  if (!f) return undefined;
  if (f.kind === "CAPACITY") return "[agy-falha capacidade=503]";
  return `[agy-falha cota=429${f.resetAfter ? ` volta=${f.resetAfter}` : ""}]`;
}

/** O gerador se negando a produzir, na prosa dele ou no erro da API. */
export const IMAGE_REFUSAL_RE = /IMAGE_SAFETY|PROHIBITED|"(finishReason|blockReason)":\s*"SAFETY|content[ _-]?polic|polic(y|ies) violation|safety (system|polic|filter|guidelines)|moderation[ _](blocked|system|policy)|\brefused to (generate|create|produce|make|draw|paint|depict)\b/i;

/**
 * Marca do `REFERENCE_FAILED` (#18072), posta como a `agyCauseTag`: lida da
 * resposta inteira, porque o corte pode levar o código e o motivo da recusa. @pure
 */
export function agyReferenceTag(text: string): string | undefined {
  if (!/REFERENCE_FAILED/i.test(text)) return undefined;
  return IMAGE_REFUSAL_RE.test(text) ? "[agy_referencia=recusa]" : "[agy_referencia=falhou]";
}

/**
 * O que o evento de fallback do run-log leva sobre a falha do gerador (#17893):
 * `note` entra na mensagem; `details` traz o fim do erro (nunca a saída inteira)
 * e, no 429, o prazo informado. A leitura de cota só vale para o `agy`.
 */
export function generatorFailureLog(
  generator: string,
  error: unknown,
): { note?: string; details: { causa: string; reset_after?: string } } {
  const message = error instanceof Error ? error.message : String(error);
  const causa = causeOf(error);
  const f = generator === "antigravity" ? readAgyFailure(message) : undefined;
  if (!f) return { details: { causa } };
  if (f.kind === "CAPACITY") return { note: "503 sem capacidade", details: { causa } };
  return {
    note: f.resetAfter ? `429, reset after ${f.resetAfter}` : "429, prazo não informado",
    details: { causa, ...(f.resetAfter ? { reset_after: f.resetAfter } : {}) },
  };
}
