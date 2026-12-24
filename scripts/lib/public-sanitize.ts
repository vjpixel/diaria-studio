/**
 * public-sanitize.ts (#16737)
 *
 * Barreira de texto que vai a repositório público: segredo reconhecível e dado
 * pessoal (e-mail, IP). Aplicar ANTES de qualquer corte: o que fica pela metade
 * não casa mais com os padrões.
 */
import { loadEnvSecrets } from "../../.claude/hooks/lib/env-secrets.mjs";
import { redactSecrets } from "../../.claude/hooks/lib/secret-patterns.mjs";
import { maskPersonalForPublic } from "./shared/email-mask.ts";

export type EnvSecrets = ReturnType<typeof loadEnvSecrets>;

let cached: EnvSecrets | undefined;

/** Sanitiza toda string de `value`. O segredo sai antes: a máscara de e-mail
 *  quebraria um segredo com `@` e o padrão deixaria de casar. */
export function sanitizePublic<T>(value: T, envSecrets: EnvSecrets = (cached ??= loadEnvSecrets())): T {
  if (typeof value === "string") return maskPersonalForPublic(redactSecrets(value, envSecrets)) as T;
  if (Array.isArray(value)) return value.map((v) => sanitizePublic(v, envSecrets)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizePublic(v, envSecrets)])) as T;
  }
  return value;
}
