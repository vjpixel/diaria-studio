/**
 * apoiador-chaves.ts (#16386) — as entradas KV que dão acesso em nome de uma
 * pessoa, de todas as épocas até a atual e com todos os segredos disponíveis.
 * Usado pela revogação. Arquivo à parte de `apoiador-credenciais.ts`.
 */
import type { ApoiadorSecrets } from "./apoiador-credenciais.ts";
import {
  apoiadorConteudoKvKey,
  apoiadorConteudoPorEmailKvKey,
  apoiadorTokenKvKey,
  computeApoiadorConteudoToken,
  computeApoiadorToken,
} from "./shared/apoiador-token.ts";
import { apoioGateTokenKvKey, computeApoioGateToken } from "./shared/apoio-gate-token.ts";
import { computePrefToken, prefTokenKvKey } from "./shared/apoio-preferencias.ts";
import { computePollToken, pollTokenKvKey } from "./shared/poll-token.ts";

export async function chavesDeToken(
  secrets: Pick<ApoiadorSecrets, "todos">,
  email: string,
  epocaMax: number,
): Promise<{ poll: string[]; allowlist: string[] }> {
  const poll = new Set<string>([await apoiadorConteudoPorEmailKvKey(email)]);
  const allowlist = new Set<string>();
  for (const secret of secrets.todos) {
    for (let epoca = 0; epoca <= epocaMax; epoca++) {
      const unico = apoiadorTokenKvKey(await computeApoiadorToken(secret, email, epoca));
      const conteudo = apoiadorConteudoKvKey(await computeApoiadorConteudoToken(secret, email, epoca));
      for (const set of [poll, allowlist]) set.add(unico).add(conteudo);
      allowlist.add(apoioGateTokenKvKey(await computeApoioGateToken(secret, email, epoca)));
      poll.add(prefTokenKvKey(await computePrefToken(secret, email, epoca)));
      poll.add(pollTokenKvKey(await computePollToken(secret, email, epoca)));
    }
  }
  return { poll: [...poll], allowlist: [...allowlist] };
}
