/**
 * scripts/lib/shared/kit-extra-send.ts (#15071)
 *
 * Envios Kit extras conhecidos: saem `public: false` para muita gente e nunca
 * viram página nem edição diária. Identificados pelo prefixo da `description`
 * (nome interno do broadcast, gravado por cada publicador), não pelo assunto:
 * o "Semanal frio" repete o assunto da edição que copia.
 *
 * No cache unificado a `description` do Kit chega em `subtitle`
 * (`normalizeKitBroadcast`).
 */

export const KIT_SEMANAL_FRIO_DESCRIPTION_PREFIX = "Semanal frio (#11221)";

const KIT_EXTRA_SEND_DESCRIPTION_PREFIXES: readonly string[] = [
  "diar.ia.br Claude na semana — ", // buildClaudeSemanalDescription
  "diar.ia.br mensal apoiadores — ", // buildApoiadoresKitDescription
  "diar.ia.br Stack — ", // buildStackEmailDescription
  KIT_SEMANAL_FRIO_DESCRIPTION_PREFIX,
];

export function isKnownKitExtraSend(description: string | undefined): boolean {
  return KIT_EXTRA_SEND_DESCRIPTION_PREFIXES.some((prefix) => description?.startsWith(prefix));
}
