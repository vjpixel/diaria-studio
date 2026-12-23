/**
 * draft-auth.ts (#16387) — contrato do PUT do Worker `draft`, compartilhado
 * entre o Worker e `scripts/upload-html-public.ts`. Puro (sem APIs de Node).
 *
 * A assinatura cobre chave, hash do corpo e horário, com o mesmo
 * `ADMIN_SECRET` de sempre; o prefixo separa este uso dos demais HMACs do
 * segredo (inclusive do formato antigo, `html:{key}`).
 */

/** Epoch em SEGUNDOS. A presença do header distingue o formato novo do antigo. */
export const DRAFT_TIMESTAMP_HEADER = "X-Draft-Timestamp";
/**
 * Marca toda resposta de PUT do Worker novo. O cliente só recorre à assinatura
 * antiga quando a recusa vem SEM este header (Worker ainda não implantado).
 */
export const DRAFT_AUTH_VERSION_HEADER = "X-Draft-Auth";
export const DRAFT_AUTH_VERSION = "v2";
/** Janela aceita, para os dois lados (relógio adiantado ou atrasado). */
export const DRAFT_MAX_SKEW_SECONDS = 5 * 60;
/**
 * Fim da assinatura antiga (só a chave, sem corpo nem horário): 00h BRT de
 * 23/01/2027, um mês depois da troca. Cada máquina atualiza o código no início
 * de cada edição (diária); o prazo cobre o recesso de fim de ano. A URL antiga
 * (sufixo curto) não precisa de data: o GET segue servindo o que já está no
 * KV até o TTL de 90 dias.
 */
export const DRAFT_LEGACY_SIGNATURE_UNTIL_MS = Date.parse("2027-01-23T03:00:00Z");

/** Teto do HTML gravado, em caracteres (`string.length`). */
export const DRAFT_MAX_BODY_CHARS = 5 * 1024 * 1024;
/**
 * Teto em bytes, para recusar antes de ler tudo. Nunca recusa o que o teto de
 * caracteres aceita: em UTF-8 cada caractere ocupa no máximo 3 bytes (par
 * substituto: 4 bytes para 2), mais os 3 do BOM que a decodificação descarta.
 */
export const DRAFT_MAX_BODY_BYTES = 3 * DRAFT_MAX_BODY_CHARS + 3;

export function draftPutMessage(key: string, bodySha256Hex: string, timestamp: string): string {
  return `draft-put:v2\n${key}\n${bodySha256Hex}\n${timestamp}`;
}
