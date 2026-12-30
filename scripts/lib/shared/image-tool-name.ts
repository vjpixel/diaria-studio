/**
 * image-tool-name.ts (#10783)
 *
 * Fonte única do NOME da ferramenta de imagem citada ao leitor, na legenda do
 * hero de cada destaque ("Criada com ChatGPT", `imageGeneratorCredit` em
 * `newsletter-render-html.ts`), derivada do slug de `image_generator` ou do
 * sidecar `_internal/04-d{N}-generator.json` (#9095).
 *
 * #17907: o parágrafo de ferramentas do PARA ENCERRAR da DIÁRIA não nomeia mais
 * o gerador; sai sempre com `GENERIC_IMAGE_TOOL` ("IA para criar imagens").
 *
 * #10826: o mensal passou a ler este mesmo helper — `captionForGenerator`
 * (`mensal/monthly-render.ts`) delega a `imageCreditCaption`, e o rodapé do
 * PARA ENCERRAR do mensal passa por `applyImageToolNameToCredits` com o nome
 * extraído da legenda (`imageToolNameFromCaption`).
 *
 * Genérico, sem import de diaria/ nem mensal/ → `lib/shared/` (#2747).
 */

/** Slug de `image_generator` → nome da ferramenta, como o leitor o lê. */
export const IMAGE_TOOL_NAMES: Readonly<Record<string, string>> = {
  gemini: "Gemini",
  antigravity: "Gemini",
  openai: "gpt-image-2",
  codex: "ChatGPT",
  cloudflare: "Cloudflare FLUX",
  comfyui: "ComfyUI",
};

/** Nome usado quando o gerador é desconhecido ou misto (destaques divergem). */
export const GENERIC_IMAGE_TOOL = "IA";

/** Nome da ferramenta pro slug, ou `GENERIC_IMAGE_TOOL` (desconhecido/`mixed`/vazio). */
export function imageToolName(generator: string | null | undefined): string {
  if (!generator) return GENERIC_IMAGE_TOOL;
  return IMAGE_TOOL_NAMES[generator.toLowerCase()] ?? GENERIC_IMAGE_TOOL;
}

const CAPTION_PREFIX = "Criada com ";

/** Legenda do hero: "Criada com {ferramenta}". */
export function imageCreditCaption(generator: string | null | undefined): string {
  return `${CAPTION_PREFIX}${imageToolName(generator)}`;
}

/**
 * #10826: nome da ferramenta a partir de uma legenda "Criada com {ferramenta}"
 * (o formato de `imageCreditCaption`). `null` quando a legenda está ausente ou
 * em outro formato — aí o caller não mexe no texto do rodapé. Existe pro
 * mensal, cujo render recebe só a legenda pronta, não o slug do gerador.
 */
export function imageToolNameFromCaption(caption: string | null | undefined): string | null {
  if (!caption || !caption.startsWith(CAPTION_PREFIX)) return null;
  const name = caption.slice(CAPTION_PREFIX.length).trim();
  return name || null;
}

/** Placeholder aceito no snippet de encerramento (opcional, além do texto legado). */
export const IMAGE_TOOL_PLACEHOLDER = "{{IMAGE_TOOL}}";

const KNOWN_TOOL_ALTERNATION = [...new Set([...Object.values(IMAGE_TOOL_NAMES), GENERIC_IMAGE_TOOL])]
  .sort((a, b) => b.length - a.length) // nome mais longo primeiro ("Cloudflare FLUX" antes de "IA")
  .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

/**
 * Casa o nome de uma ferramenta conhecida imediatamente antes de
 * " para criar imagens" (a redação do parágrafo de ferramentas). Ancorado
 * nessa expressão pra nunca trocar uma menção a "Gemini"/"ChatGPT" em outro
 * contexto do texto.
 */
const TOOL_BEFORE_PURPOSE_RE = new RegExp(`(^|[\\s,(])(${KNOWN_TOOL_ALTERNATION})(?= para criar imagens)`, "g");

/**
 * Alinha o parágrafo de ferramentas do PARA ENCERRAR com o gerador real:
 * substitui `{{IMAGE_TOOL}}` e o nome de ferramenta conhecido antes de
 * " para criar imagens" pelo nome derivado de `generator`. Texto que não cita
 * ferramenta de imagem sai intacto (idempotente).
 */
export function applyImageToolToCredits(text: string, generator: string | null | undefined): string {
  return applyImageToolNameToCredits(text, imageToolName(generator));
}

/** Mesmo que `applyImageToolToCredits`, recebendo o NOME já resolvido (#10826). */
export function applyImageToolNameToCredits(text: string, name: string): string {
  return text
    .split(IMAGE_TOOL_PLACEHOLDER).join(name)
    .replace(TOOL_BEFORE_PURPOSE_RE, (_m, pre: string) => `${pre}${name}`);
}
