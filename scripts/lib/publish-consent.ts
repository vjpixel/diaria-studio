/**
 * publish-consent.ts (#1238)
 *
 * Helper puro pra montar/parsear o objeto de consent de Stage 4
 * (`_internal/05-publish-consent.json`).
 *
 * Source values:
 *   - "auto_approve_default" → vem de auto_approve=true (sem prompt)
 *   - "editor_response_{X}"  → editor respondeu no gate interativo
 *   - "default_manual"       → editor não respondeu, fallback manual
 */

export type Mode = "auto" | "manual" | "skipped";

export interface PublishConsent {
  newsletter: Mode;
  linkedin: Mode;
  facebook: Mode;
  /** #49 — Instagram. Default "auto" como os demais canais de social. */
  instagram: Mode;
  /** #2479 — Threads. Best-effort, como Instagram. Default "auto". */
  threads: Mode;
  /** #3994 — Twitter/X. Best-effort, como Threads/Instagram. Default "auto". */
  twitter: Mode;
  /** #5772 — canal Brevo diária (segmento Pending, reativação). Default "auto" como os demais. */
  brevo: Mode;
  /** #10659 — vídeo horizontal do dia (Drive → YouTube, §5b-youtube do Stage 5).
   *  Opcional só pela leitura de consent gravado antes do #10659: ausente = "auto".
   *  Fora de `hasAnyAutoChannel`/`allChannelsSkipped` (não depende de imagem
   *  pública nem encerra a Etapa 5 sozinho). */
  youtube?: Mode;
  /** #14859 — carrosséis no TikTok pela Buffer (§5c-3e do Stage 5). Opcional
   *  pela leitura de consent gravado antes do #14859: ausente segue a origem
   *  (`tiktokPublishEnabled`, #14898). Fora de `allChannelsSkipped`. */
  tiktok?: Mode;
  /** Origem da decisão pra rastreabilidade no run-log. */
  source: string;
}

/**
 * Consent default pra `auto_approve = true`: tudo auto. Source registrado
 * pra auditoria post-edição.
 */
export function autoApproveConsent(): PublishConsent {
  return {
    newsletter: "auto",
    linkedin: "auto",
    facebook: "auto",
    instagram: "auto",
    threads: "auto",
    twitter: "auto",
    brevo: "auto",
    youtube: "auto",
    tiktok: "auto",
    source: "auto_approve_default",
  };
}

/**
 * Consent default quando editor não responde no gate interativo (#1326).
 * Tudo auto — Stage 4 é dispatch, editor já revisou nos gates 1-3.
 * `defaultManualConsent` (legacy) mantido pra retro-compat.
 */
export function defaultAutoConsent(): PublishConsent {
  return {
    newsletter: "auto",
    linkedin: "auto",
    facebook: "auto",
    instagram: "auto",
    threads: "auto",
    twitter: "auto",
    brevo: "auto",
    youtube: "auto",
    tiktok: "auto",
    source: "default_auto",
  };
}

/**
 * @deprecated Use `defaultAutoConsent` (#1326 invertu o default).
 * Mantido pra callers legacy + caso editor queira pedir manual explicitamente
 * (`--skip newsletter,linkedin,facebook` é equivalente).
 */
export function defaultManualConsent(): PublishConsent {
  return {
    newsletter: "manual",
    linkedin: "manual",
    facebook: "manual",
    instagram: "manual",
    threads: "manual",
    twitter: "manual",
    brevo: "manual",
    // #12599: `youtube` != auto dispensa o pré-requisito do vídeo da Etapa 5
    // (#12588), e este construtor não traz decisão nenhuma do editor sobre o
    // vídeo. Fica auto: o vídeo segue exigido; dispensar é `--skip youtube`.
    youtube: "auto",
    tiktok: "manual",
    source: "default_manual",
  };
}

const SKIP_CHANNELS = ["newsletter", "linkedin", "facebook", "instagram", "threads", "twitter", "brevo", "youtube", "tiktok"] as const;

/**
 * #11225: `--skip kit` desligava o canal paralelo Kit diária, que saiu. Aceitar
 * o token sem efeito daria falsa segurança: o editor acharia que segurou o
 * e-mail, e o Kit é o único canal da diária.
 */
const RETIRED_KIT_SKIP_MESSAGE =
  "`--skip kit` saiu no #11225: o e-mail da diária é o canal `newsletter`, use --skip newsletter.";

/** Mensagem de erro de `--skip` inválido, nomeando o caso do token `kit`. */
export function describeInvalidSkip(input: string): string {
  const tokens = input.trim().toLowerCase().split(/[,\s]+/).filter(Boolean);
  const hint = tokens.includes("kit") ? `${RETIRED_KIT_SKIP_MESSAGE} ` : "";
  return `--skip inválido: ${JSON.stringify(input)}. ${hint}Use lista CSV de canais: ${SKIP_CHANNELS.join(", ")}.`;
}

/**
 * Parseia lista de canais via flag `--skip` (#1326). Cada canal listado
 * fica `manual` no consent; canais não-listados ficam `auto`.
 *
 * Aceita:
 *   - "" / "all" → todos auto (no-op)
 *   - "newsletter" → só newsletter manual
 *   - "linkedin,facebook" → linkedin + facebook manual
 *   - "newsletter,linkedin,facebook,instagram" → tudo manual
 *
 * Retorna null pra input inválido (tokens não reconhecidos), inclusive o token
 * `kit` (#11225), que `describeInvalidSkip` explica.
 */
export function parseSkipFlag(input: string): PublishConsent | null {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) {
    return { ...defaultAutoConsent(), source: "skip_flag_empty" };
  }
  const VALID = new Set<string>(SKIP_CHANNELS);
  const tokens = trimmed
    .split(/[,\s]+/)
    .filter(Boolean);
  if (tokens.some((t) => !VALID.has(t))) return null;
  const skipped = new Set(tokens);
  return {
    newsletter: skipped.has("newsletter") ? "manual" : "auto",
    linkedin: skipped.has("linkedin") ? "manual" : "auto",
    facebook: skipped.has("facebook") ? "manual" : "auto",
    instagram: skipped.has("instagram") ? "manual" : "auto",
    threads: skipped.has("threads") ? "manual" : "auto",
    twitter: skipped.has("twitter") ? "manual" : "auto",
    brevo: skipped.has("brevo") ? "manual" : "auto",
    youtube: skipped.has("youtube") ? "manual" : "auto",
    tiktok: skipped.has("tiktok") ? "manual" : "auto",
    source: `skip_flag_${[...skipped].sort().join("_")}`,
  };
}

/**
 * Parseia a resposta do editor no gate 4b. Aceita:
 *   - "all" → tudo auto
 *   - "none" → tudo skipped
 *   - Lista CSV de números 1-14:
 *     1=Newsletter auto, 2=Newsletter manual
 *     3=LinkedIn auto, 4=LinkedIn manual
 *     5=Facebook auto, 6=Facebook manual
 *     7=Instagram auto, 8=Instagram manual
 *     9=Threads auto, 10=Threads manual
 *     11=Twitter/X auto, 12=Twitter/X manual
 *     13=Brevo diária auto, 14=Brevo diária manual
 *
 * Números conflitantes (1 e 2 ambos, etc) usam o último que aparece.
 * Canais não-mencionados na resposta ficam manual (default conservador),
 * exceto o `youtube`, que a lista não cobre e fica auto (#12599).
 * Retorna null se input é vazio/inválido.
 */
export function parseEditorResponse(input: string): PublishConsent | null {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;

  if (trimmed === "all") {
    return {
      newsletter: "auto",
      linkedin: "auto",
      facebook: "auto",
      instagram: "auto",
      threads: "auto",
      twitter: "auto",
      brevo: "auto",
      youtube: "auto",
      tiktok: "auto",
      source: "editor_response_all",
    };
  }
  if (trimmed === "none") {
    return {
      newsletter: "skipped",
      linkedin: "skipped",
      facebook: "skipped",
      instagram: "skipped",
      threads: "skipped",
      twitter: "skipped",
      brevo: "skipped",
      youtube: "skipped",
      tiktok: "skipped",
      source: "editor_response_none",
    };
  }

  // Parse lista CSV de números
  const nums = trimmed
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((s) => parseInt(s, 10));
  if (nums.length === 0 || nums.some((n) => isNaN(n) || n < 1 || n > 14)) {
    return null;
  }

  // Start com manual default; aplicar overrides na ordem.
  // #49: Instagram = 7 (auto) / 8 (manual).
  // #2479: Threads = 9 (auto) / 10 (manual).
  // #3994: Twitter/X = 11 (auto) / 12 (manual).
  // #5772: Brevo diária = 13 (auto) / 14 (manual).
  const out: PublishConsent = {
    newsletter: "manual",
    linkedin: "manual",
    facebook: "manual",
    instagram: "manual",
    threads: "manual",
    twitter: "manual",
    brevo: "manual",
    // #12599: a lista numérica não tem opção para o YouTube, então nada nela
    // é decisão sobre o vídeo; manual aqui dispensaria o pré-requisito da
    // Etapa 5 (#12588) em silêncio. Auto = o vídeo segue exigido.
    youtube: "auto",
    // #14859: a lista numérica não tem opção para o TikTok; canal não
    // mencionado fica manual, como os demais desta lista.
    tiktok: "manual",
    source: `editor_response_${nums.join("_")}`,
  };
  for (const n of nums) {
    if (n === 1) out.newsletter = "auto";
    else if (n === 2) out.newsletter = "manual";
    else if (n === 3) out.linkedin = "auto";
    else if (n === 4) out.linkedin = "manual";
    else if (n === 5) out.facebook = "auto";
    else if (n === 6) out.facebook = "manual";
    else if (n === 7) out.instagram = "auto";
    else if (n === 8) out.instagram = "manual";
    else if (n === 9) out.threads = "auto";
    else if (n === 10) out.threads = "manual";
    else if (n === 11) out.twitter = "auto";
    else if (n === 12) out.twitter = "manual";
    else if (n === 13) out.brevo = "auto";
    else if (n === 14) out.brevo = "manual";
  }
  return out;
}

/**
 * True se algum canal está auto — pra orchestrator saber se precisa
 * rodar `upload-images-public.ts` (pre-req do dispatch automático).
 * `brevo` não depende de imagem pública (#5772) — incluído aqui só pela
 * semântica geral de "algum canal ativo", não porque acione o upload.
 */
export function hasAnyAutoChannel(consent: PublishConsent): boolean {
  return (
    consent.newsletter === "auto" ||
    consent.linkedin === "auto" ||
    consent.facebook === "auto" ||
    consent.instagram === "auto" ||
    consent.threads === "auto" ||
    consent.twitter === "auto" ||
    // #14859/#14898: consent gravado antes do TikTok não tem a chave; a
    // origem decide (`tiktokPublishEnabled`).
    tiktokPublishEnabled(consent) ||
    consent.brevo === "auto"
  );
}

/**
 * Gate do §5b-youtube do Stage 5 (#10659). Roda só com `auto` explícito ou
 * com a chave AUSENTE (consent gravado antes do #10659 = auto). `manual`
 * (`--skip youtube`) e `skipped` (`--editor-response none`) desligam o upload.
 * Fora o caso ausente, é o critério `=== "auto"` dos demais canais. Um gate `!== "manual"`
 * deixava passar `skipped` e subia o vídeo com tudo desligado.
 */
export function youtubeUploadEnabled(consent: PublishConsent): boolean {
  return consent.youtube === undefined || consent.youtube === "auto";
}

/**
 * #14898: origens de consent em que um canal NÃO listado é `auto`. Com a chave
 * `tiktok` ausente (consent gravado antes do #14859), só essas ligam o canal.
 * Na resposta numérica do editor (`editor_response_1_3`, ...) canal não
 * mencionado é manual (`parseEditorResponse`); `default_manual` e
 * `editor_response_none` também não autorizam nada. Origem desconhecida fica
 * manual: ligar sem o editor ter pedido é o erro que não se desfaz sozinho.
 */
function sourceDefaultsUnlistedToAuto(source: unknown): boolean {
  if (typeof source !== "string") return false;
  return (
    source === "default_auto" ||
    source === "auto_approve_default" ||
    source === "editor_response_all" ||
    source.startsWith("skip_flag_")
  );
}

/**
 * #14859: gate do TikTok (§5c-3e). `auto` explícito liga; `manual`
 * (`--skip tiktok`) e `skipped` desligam. Chave AUSENTE (consent gravado antes
 * do #14859) segue a regra da origem (#14898): liga só quando a origem trata
 * canal não listado como auto (`sourceDefaultsUnlistedToAuto`).
 */
export function tiktokPublishEnabled(consent: PublishConsent): boolean {
  if (consent.tiktok === undefined) return sourceDefaultsUnlistedToAuto(consent.source);
  return consent.tiktok === "auto";
}

/**
 * True se TODOS canais skipped — orchestrator encerra Stage 4 sem
 * dispatch, grava `05-published.json` com `status: "skipped_by_editor"`.
 */
export function allChannelsSkipped(consent: PublishConsent): boolean {
  return (
    consent.newsletter === "skipped" &&
    consent.linkedin === "skipped" &&
    consent.facebook === "skipped" &&
    consent.instagram === "skipped" &&
    consent.threads === "skipped" &&
    consent.twitter === "skipped" &&
    consent.brevo === "skipped"
  );
}
