/**
 * scripts/lib/shared/kit-extra-send.ts (#15071, #15079)
 *
 * Envios Kit extras conhecidos: saem `public: false` para muita gente e nunca
 * viram página nem edição diária. Identificados pelo prefixo da `description`
 * (nome interno do broadcast, gravado por cada publicador), não pelo assunto:
 * o "Semanal frio" repete o assunto da edição que copia.
 *
 * Fonte única do prefixo (#15079): cada publicador monta a `description` a
 * partir da constante exportada AQUI, e a lista de reconhecimento é feita das
 * mesmas constantes. Não dá para inverter (o módulo compartilhado importar o
 * prefixo de cada publicador): os publicadores são CLIs de topo, e
 * `scripts/lib/**` não importa CLI de topo (regra 5 de
 * `test/lib-boundary.test.ts`). Publicador novo de envio extra: exportar o
 * prefixo daqui e incluí-lo em `KIT_EXTRA_SEND_DESCRIPTION_PREFIXES`.
 *
 * No cache unificado a `description` do Kit chega em `subtitle`
 * (`normalizeKitBroadcast`).
 */

export const KIT_SEMANAL_FRIO_DESCRIPTION_PREFIX = "Semanal frio (#11221)";
/** `buildClaudeSemanalDescription` (publish-claude-semanal-kit.ts). */
export const KIT_CLAUDE_SEMANAL_DESCRIPTION_PREFIX = "diar.ia.br Claude na semana — ";
/** `buildApoiadoresKitDescription` (publish-monthly-apoiadores-kit.ts). */
export const KIT_MENSAL_APOIADORES_DESCRIPTION_PREFIX = "diar.ia.br mensal apoiadores — ";
/** `buildStackEmailDescription` (publish-circle-stack-email-kit.ts). */
export const KIT_STACK_DESCRIPTION_PREFIX = "diar.ia.br Stack — ";
/** `buildManualDeBolsoBroadcastInput` (lib/manual-de-bolso-channel.ts, #14545). */
export const KIT_MANUAL_DE_BOLSO_DESCRIPTION_PREFIX = "diar.ia.br Manual de Bolso — ";
/**
 * `buildArtigoEspecialKitDescription` (publish-artigo-especial-kit.ts).
 * Descontinuado no #14533, mas os broadcasts históricos seguem no cache.
 */
export const KIT_ARTIGO_ESPECIAL_DESCRIPTION_PREFIX = "diar.ia.br artigo especial — ";

export const KIT_EXTRA_SEND_DESCRIPTION_PREFIXES: readonly string[] = [
  KIT_CLAUDE_SEMANAL_DESCRIPTION_PREFIX,
  KIT_MENSAL_APOIADORES_DESCRIPTION_PREFIX,
  KIT_STACK_DESCRIPTION_PREFIX,
  KIT_MANUAL_DE_BOLSO_DESCRIPTION_PREFIX,
  KIT_ARTIGO_ESPECIAL_DESCRIPTION_PREFIX,
  KIT_SEMANAL_FRIO_DESCRIPTION_PREFIX,
];

export function isKnownKitExtraSend(description: string | undefined): boolean {
  return KIT_EXTRA_SEND_DESCRIPTION_PREFIXES.some((prefix) => description?.startsWith(prefix));
}
