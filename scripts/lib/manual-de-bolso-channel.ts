/**
 * scripts/lib/manual-de-bolso-channel.ts (#14545)
 *
 * Audiências Kit da rotina mensal do Manual de Bolso e da Hora Prática:
 *
 *   | público        | quem                         | apoio_nivel          | config (`kit_manual_de_bolso`) |
 *   |----------------|------------------------------|----------------------|--------------------------------|
 *   | `guia`         | aviso do Manual de Bolso     | mantenedor, patrono  | `audience_tag`                 |
 *   | `hora-pratica` | convite da Hora Prática      | patrono              | `hora_pratica_audience_tag`    |
 *
 * Conselho (`mantenedor`, R$ 25) e Núcleo (`patrono`, R$ 50) recebem o guia;
 * só o Núcleo recebe a oficina ao vivo (redesenho dos níveis, #12613).
 *
 * Audiência é TAG, nunca segmento (#6126): a membresia de segmento do Kit não é
 * legível pela API, e `subscriber_filter` não resolvido manda pra base inteira.
 * As tags são PROJEÇÃO de `apoio_nivel` (`sync-apoio-manual-de-bolso-tag-kit.ts`
 * depois de `sync-apoio-nivel-kit.ts`), separadas das tags das outras
 * recompensas de propósito, como as vizinhas (`kit_votacao`, `kit_apoiadores`).
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { resolveAudienceTagName, type TagNameResolution } from "./shared/kit-apoio-tag.ts";
import type { ApoioNivel } from "./shared/apoio-nivel-types.ts";
import type { CreateBroadcastInput, KitSubscriberFilter } from "./kit-broadcasts.ts";
import { APOIO_EXCLUSIVE_PREVIEW_TEXT } from "./shared/apoio-preview-text.ts";

export type ManualDeBolsoPublico = "guia" | "hora-pratica";

/** Níveis de cada público. O do guia é o mesmo de `MANUAL_DE_BOLSO_NIVEIS`
 *  (gate web, `build-apoiador-allowlist.ts`); o teste da #14545 trava os dois. */
export const MANUAL_DE_BOLSO_PUBLICO_NIVEIS: Readonly<Record<ManualDeBolsoPublico, readonly ApoioNivel[]>> = {
  guia: ["mantenedor", "patrono"],
  "hora-pratica": ["patrono"],
};

export const MANUAL_DE_BOLSO_TAG_SYNC_COMMAND = "npx tsx scripts/sync-apoio-manual-de-bolso-tag-kit.ts --publico {publico} --push";

export interface KitManualDeBolsoConfig {
  audience_tag?: unknown;
  hora_pratica_audience_tag?: unknown;
}

export class ManualDeBolsoGuardError extends Error {}

/** Lê `platform.config.json` → `kit_manual_de_bolso` (ausente = `{}`; o
 *  resolvedor de tag recusa com a razão). */
export function readManualDeBolsoConfig(rootDir: string): KitManualDeBolsoConfig {
  const path = resolve(rootDir, "platform.config.json");
  if (!existsSync(path)) throw new ManualDeBolsoGuardError(`platform.config.json não encontrado em ${rootDir}`);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { kit_manual_de_bolso?: KitManualDeBolsoConfig };
  return parsed.kit_manual_de_bolso ?? {};
}

/**
 * Pura: valida o público vindo da CLI. Valor desconhecido é erro, nunca o
 * default: mandar o convite da Hora Prática ao Conselho seria entregar a
 * recompensa do Núcleo a quem não paga por ela.
 *
 * @pure
 */
export function parseManualDeBolsoPublico(raw: string | null | undefined): ManualDeBolsoPublico {
  if (raw === "guia" || raw === "hora-pratica") return raw;
  throw new ManualDeBolsoGuardError(`--publico precisa ser "guia" ou "hora-pratica" (recebeu "${raw ?? ""}")`);
}

/**
 * Pura: nome da tag do público, com a mesma validação das outras audiências de
 * apoio (`resolveAudienceTagName`).
 *
 * @pure
 */
export function resolveManualDeBolsoTagName(
  config: KitManualDeBolsoConfig,
  publico: ManualDeBolsoPublico,
): TagNameResolution {
  return publico === "guia"
    ? resolveAudienceTagName(config.audience_tag, "platform.config.json → kit_manual_de_bolso.audience_tag")
    : resolveAudienceTagName(
        config.hora_pratica_audience_tag,
        "platform.config.json → kit_manual_de_bolso.hora_pratica_audience_tag",
      );
}

/**
 * Pura: payload do broadcast. Sempre RASCUNHO (`send_at: null`) e `public:
 * false`: o envio (test send, Send/Schedule) é do editor no painel do Kit, como
 * na votação de tema. Assunto e corpo vêm do gate da skill, nunca daqui.
 *
 * @pure
 */
export function buildManualDeBolsoBroadcastInput(opts: {
  aamm: string;
  publico: ManualDeBolsoPublico;
  subject: string;
  html: string;
  filter: KitSubscriberFilter;
}): CreateBroadcastInput {
  const subject = opts.subject.trim();
  if (!subject) throw new ManualDeBolsoGuardError("assunto vazio — o assunto sai do gate da skill (--assunto)");
  if (!opts.html.trim()) throw new ManualDeBolsoGuardError("corpo vazio — o corpo sai do gate da skill (--corpo)");
  return {
    subject,
    content: opts.html,
    preview_text: APOIO_EXCLUSIVE_PREVIEW_TEXT,
    description: `diar.ia.br Manual de Bolso — ${opts.aamm} (${opts.publico})`,
    send_at: null,
    subscriber_filter: opts.filter,
    public: false,
  };
}
