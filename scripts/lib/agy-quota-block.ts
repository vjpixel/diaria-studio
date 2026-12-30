/**
 * agy-quota-block.ts (#15124): lembra, nesta máquina, que a cota de imagem do
 * `agy` só volta num prazo longo, para as próximas imagens irem direto à reserva.
 *
 * Só bloqueia prazo acima de `LONG_QUOTA_MIN_MS`. A janela curta é de cerca de
 * 5 h e o prazo dela não é confiável: em 29/12/2026, 9 min depois de um 429 com
 * "3h46", duas imagens saíram pelo `agy` (#17893). Arquivo ausente, ilegível ou
 * vencido vale como "sem bloqueio". Para liberar antes do prazo, apagar o arquivo.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readAgyFailure } from "./image-backends.ts";

export const LONG_QUOTA_MIN_MS = 6 * 3_600_000;

export const agyQuotaBlockPath = (): string => join(homedir(), ".cache", "diaria-agy-quota.json");

const BLOCKED = "ANTIGRAVITY_QUOTA_BLOCKED";

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000, ms: 1 };

/** "140h11m" → milissegundos; `undefined` se não for legível por inteiro. @pure */
export function resetAfterMs(text: string): number | undefined {
  if (!/^(?:\d+(?:\.\d+)?(?:ms|[dhms]))+$/i.test(text)) return undefined;
  let total = 0;
  for (const [, n, unit] of text.matchAll(/(\d+(?:\.\d+)?)(ms|[dhms])/gi)) total += Number(n) * UNIT_MS[unit.toLowerCase()];
  return total;
}

/** Grava o bloqueio se a falha for um 429 de prazo longo. Nunca lança. */
export function recordAgyFailure(message: string, path: string = agyQuotaBlockPath(), now: number = Date.now()): void {
  // O próprio bloqueio traz a marca de 429: regravar adiaria o prazo a cada imagem pulada.
  if (message.includes(BLOCKED)) return;
  const failure = readAgyFailure(message);
  const ms = failure?.kind === "QUOTA" && failure.resetAfter ? resetAfterMs(failure.resetAfter) : undefined;
  if (ms === undefined || ms <= LONG_QUOTA_MIN_MS) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ until: new Date(now + ms).toISOString() }) + "\n");
    renameSync(tmp, path);
  } catch (e) {
    console.error(`agy-quota-block: não foi possível gravar ${path}: ${(e as Error).message}`);
  }
}

/**
 * Motivo para pular o `agy`, ou `undefined` sem bloqueio. O texto termina na
 * marca de causa (`readAgyFailure`), para o run-log trazer o 429 e o prazo que
 * falta, e não repete "quota will reset after": quem repete em série na Etapa 3
 * lê essa frase como "não adianta repetir", e aqui a reserva ainda não falhou.
 */
export function agyBlockReason(path: string = agyQuotaBlockPath(), now: number = Date.now()): string | undefined {
  let until: number;
  try {
    until = Date.parse((JSON.parse(readFileSync(path, "utf8")) as { until: string }).until);
  } catch {
    return undefined;
  }
  if (!(until > now)) return undefined;
  const minutes = Math.ceil((until - now) / 60_000);
  return `${BLOCKED}: agy pulado, cota de imagem esgotada até ${new Date(until).toISOString()} (${path}) `
    + `[agy-falha cota=429 volta=${Math.floor(minutes / 60)}h${minutes % 60}m]`;
}
