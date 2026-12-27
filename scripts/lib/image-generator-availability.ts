/**
 * image-generator-availability.ts (#17260): "esta máquina consegue gerar as
 * imagens da edição?", respondido antes do primeiro spawn de
 * `run-edition-stages.ts`. É aviso, nunca bloqueio.
 *
 * A detecção é a do preflight de travas externas (`checkApiKeyLocks`); aqui só
 * se traduz o resultado. "Bloqueado" é por FORMATO, como lá: o card 4:5 não
 * aceita o `agy` (#16277), então Codex fora com `agy` ok ainda derruba a
 * Etapa 3.
 */

import {
  checkApiKeyLocks,
  formatRow,
  isBlockingLock,
  type ApiKeyLockOptions,
  type LockCheckResult,
} from "./preflight-external-locks.ts";
import { redactSecrets } from "./redact-secrets.ts";

export type ImageGeneratorCheck =
  | { status: "ok" }
  | { status: "blocked"; blocking: LockCheckResult[]; available: string[] }
  | { status: "unverified"; reason: string };

/** Nunca lança: falha da verificação vira `unverified`, jamais `ok`. */
export function checkImageGenerators(opts?: ApiKeyLockOptions): ImageGeneratorCheck {
  try {
    const locks = checkApiKeyLocks(opts);
    const blocking = locks.filter(isBlockingLock);
    if (blocking.length > 0) {
      return { status: "blocked", blocking, available: locks.filter((l) => l.state === "ok").map((l) => l.dependency) };
    }
    const unchecked = locks.filter((l) => l.state === "unchecked");
    if (unchecked.length > 0) {
      return { status: "unverified", reason: unchecked.map((l) => `${l.dependency}: ${l.detail ?? "sem detalhe"}`).join("; ") };
    }
    return { status: "ok" };
  } catch (e) {
    return { status: "unverified", reason: redactSecrets((e as Error)?.message ?? String(e)).slice(0, 300) };
  }
}

/** Texto do aviso para a sessão, ou `null` quando não há o que avisar. */
export function formatImageGeneratorNotice(check: ImageGeneratorCheck, aammdd: string): string | null {
  if (check.status === "ok") return null;
  if (check.status === "unverified") {
    return (
      `AVISO (#17260): gerador de imagem NÃO VERIFICADO nesta máquina — ${check.reason}\n` +
      `  A Etapa 3 pode falhar. Conferir com \`npx tsx scripts/lib/preflight-external-locks.ts\`. As Etapas 1 e 2 seguem.`
    );
  }
  const stages = [...new Set(check.blocking.flatMap((l) => l.blocks_stages))].sort((a, b) => a - b);
  const eia = stages.includes(1) ? " (na Etapa 1 é a imagem do É IA?)" : "";
  return [
    `AVISO (#17260): sem gerador de imagem utilizável nesta máquina — a geração de imagem vai falhar na(s) Etapa(s) ${stages.join(" e ")}${eia}.`,
    ...check.blocking.map(formatRow),
    ...(check.available.length > 0
      ? [`  Disponível, mas não cobre todos os formatos desta config (ex.: o card 4:5 não aceita o agy, #16277): ${check.available.join(", ")}.`]
      : []),
    `  O que fazer: instalar ou fazer login conforme a "Ação" acima, ou rodar a Etapa 3 em outra máquina ` +
      `(/diaria-3-imagens ${aammdd}). As Etapas 1 e 2 seguem.`,
  ].join("\n");
}
