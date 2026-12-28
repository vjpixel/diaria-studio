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
/** `buildApoioSemanalDescription` (publish-apoio-semanal-kit.ts, #17315). */
export const KIT_APOIO_SEMANAL_DESCRIPTION_PREFIX = "diar.ia.br resumo semanal — ";
/** `buildApoiadoresKitDescription` (publish-monthly-apoiadores-kit.ts). */
export const KIT_MENSAL_APOIADORES_DESCRIPTION_PREFIX = "diar.ia.br mensal apoiadores — ";
/** `buildStackEmailDescription` (publish-circle-stack-email-kit.ts). */
export const KIT_STACK_DESCRIPTION_PREFIX = "diar.ia.br Stack — ";
/** `buildManualDeBolsoBroadcastInput` (lib/manual-de-bolso-channel.ts, #14545). */
export const KIT_MANUAL_DE_BOLSO_DESCRIPTION_PREFIX = "diar.ia.br Manual de Bolso — ";
/**
 * E-mail do Artigo Especial: emissor apagado no #16524, mas os broadcasts
 * já enviados seguem no cache com este prefixo.
 */
export const KIT_ARTIGO_ESPECIAL_DESCRIPTION_PREFIX = "diar.ia.br artigo especial — ";
/** Cédula e teste da votação de tema (publish-voto-tema-kit.ts, #15087). */
export const KIT_VOTO_TEMA_DESCRIPTION_PREFIX = "diar.ia.br votação de tema — ";
/**
 * Lotes do onboarding e do formulário (`buildOnboardingBroadcastInput`,
 * lib/onboarding-kit-transport.ts, #15087): "Ainda queria te ouvir", "Viu meu
 * pedido?", "Me ajuda a decidir o que vem por aí". Os lotes enviados antes do
 * #15087 saíram sem `description` e seguem no cache sem ela: a edição diária
 * também sai sem `description`, então ausência não pode virar critério.
 */
export const KIT_ONBOARDING_DESCRIPTION_PREFIX = "diar.ia.br onboarding — ";
/**
 * Convenção dos rascunhos montados à mão no painel do Kit (#15087: "RASCUNHO
 * Dia de Doar 261201 — NÃO ENVIAR…", "RASCUNHO níveis novos…"). Nenhum
 * publicador grava este prefixo; a edição diária sai sem `description`.
 */
export const KIT_RASCUNHO_MANUAL_DESCRIPTION_PREFIX = "RASCUNHO ";
/**
 * E-mail avulso aos assinantes (convite, aviso), `scripts/email-avulso.ts`
 * (#15793). O publicador monta `description` como prefixo + slug.
 */
export const KIT_EMAIL_AVULSO_DESCRIPTION_PREFIX = "diar.ia.br e-mail avulso — ";
/**
 * Broadcast 27675142 (aula "Delegue ao Claude", 16/12/2026), montado antes do
 * script avulso existir, com a `description` "diar.ia.br aula Delegue ao
 * Claude…". Fica registrado para o `hub-sources.ts` não acusar "sem slug
 * resolvível" depois do envio (#15793).
 */
export const KIT_AULA_DELEGUE_DESCRIPTION_PREFIX = "diar.ia.br aula Delegue ao Claude";

export const KIT_EXTRA_SEND_DESCRIPTION_PREFIXES: readonly string[] = [
  KIT_CLAUDE_SEMANAL_DESCRIPTION_PREFIX,
  KIT_APOIO_SEMANAL_DESCRIPTION_PREFIX,
  KIT_MENSAL_APOIADORES_DESCRIPTION_PREFIX,
  KIT_STACK_DESCRIPTION_PREFIX,
  KIT_MANUAL_DE_BOLSO_DESCRIPTION_PREFIX,
  KIT_ARTIGO_ESPECIAL_DESCRIPTION_PREFIX,
  KIT_SEMANAL_FRIO_DESCRIPTION_PREFIX,
  KIT_VOTO_TEMA_DESCRIPTION_PREFIX,
  KIT_ONBOARDING_DESCRIPTION_PREFIX,
  KIT_RASCUNHO_MANUAL_DESCRIPTION_PREFIX,
  KIT_EMAIL_AVULSO_DESCRIPTION_PREFIX,
  KIT_AULA_DELEGUE_DESCRIPTION_PREFIX,
];

export function isKnownKitExtraSend(description: string | undefined): boolean {
  return KIT_EXTRA_SEND_DESCRIPTION_PREFIXES.some((prefix) => description?.startsWith(prefix));
}
