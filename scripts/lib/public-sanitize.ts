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

/** Lança se um `.env` existe e não pôde ser lido: sem a lista não há redação. */
export function loadSecretsOrThrow(files?: string[]): EnvSecrets {
  const unreadable: string[] = [];
  const secrets = loadEnvSecrets(files, { onUnreadable: (f) => unreadable.push(f) });
  if (unreadable.length > 0) throw new Error(`não li ${unreadable.join(", ")}; texto não pode ser sanitizado`);
  return secrets;
}

/** Sanitiza toda string de `value`. O segredo sai antes: a máscara de e-mail
 *  quebraria um segredo com `@` e o padrão deixaria de casar. */
export function sanitizePublic<T>(value: T, envSecrets: EnvSecrets = (cached ??= loadSecretsOrThrow())): T {
  if (typeof value === "string") return maskPersonalForPublic(redactSecrets(value, envSecrets)) as T;
  if (Array.isArray(value)) return value.map((v) => sanitizePublic(v, envSecrets)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizePublic(v, envSecrets)])) as T;
  }
  return value;
}

export const OMITTED_TEXT = "[omitido: .env ilegível]";

/** Para quem não pode parar (o coletor): omite o trecho em vez de deixá-lo sair. */
export function sanitizePublicOrOmit(text: string, files?: string[]): string {
  try {
    return sanitizePublic(text, files ? loadSecretsOrThrow(files) : undefined);
  } catch (err) {
    console.error(`[public-sanitize] ${(err as Error).message}`);
    return OMITTED_TEXT;
  }
}
