/**
 * scripts/lib/magic-link-limit-alarm.ts (#16388)
 *
 * Alarme do teto global diário de links mágicos do Worker `poll`. Atingido o
 * teto, ninguém mais recebe o link até o dia seguinte, a tela segue mostrando
 * "pendente" e só o log `magiclink_global_limit_reached` registrava. O contador
 * já vive no KV do poll: este módulo (puro) lê o valor por uma função injetada.
 * Roda dentro de `scripts/worker-dlq-alarm.ts` (task já armada).
 */
import type { AlarmFinding } from "./alarm-issues.ts";

/** Espelho de `MAGIC_LINK_GLOBAL_DAILY_LIMIT` (workers/poll/src/magic-link.ts);
 * o teste trava a igualdade. */
export const MAGIC_LINK_DAILY_LIMIT = 50;

/** Chave do contador (brand `web`, dia UTC). */
export function magicLinkGlobalKey(day: string): string {
  return `web:rl:magiclink:global:${day}`;
}

/** Ontem e hoje (UTC): o contador expira 24 h depois do último envio. */
export function magicLinkAlarmDays(now: Date): string[] {
  return [new Date(now.getTime() - 86_400_000), now].map((d) => d.toISOString().slice(0, 10));
}

/** `get` devolve `null` para chave ausente e LANÇA em falha de leitura.
 * Valor não numérico também LANÇA (#16503): o alarme não pode calar. */
export function buildMagicLinkLimitFindings(get: (key: string) => string | null, now: Date): AlarmFinding[] {
  return magicLinkAlarmDays(now).flatMap((day): AlarmFinding[] => {
    const key = magicLinkGlobalKey(day);
    const raw = get(key);
    if (raw === null) return [];
    const count = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(count)) {
      throw new Error(`contador ${key} não numérico: ${JSON.stringify(raw.slice(0, 40))}`);
    }
    if (count < MAGIC_LINK_DAILY_LIMIT) return [];
    return [{
      check: "magiclink-global-limit",
      fingerprint: `magiclink-global-limit:${day}`,
      title: `É IA?: teto diário de links mágicos atingido em ${day} (UTC)`,
      body: [
        `O contador global de links mágicos do Worker \`poll\` chegou a ${MAGIC_LINK_DAILY_LIMIT} em ${day} (UTC).`,
        "",
        "Até a virada do dia UTC (21h BRT), ninguém recebe o link de confirmação e a tela continua mostrando \"pendente\".",
        "",
        "Conferir nos logs do Worker (`magiclink_global_limit_reached`) se foi uso legítimo (subir o teto) ou abuso.",
      ].join("\n"),
      family: "evento",
      labels: ["bug"],
      priority: "P2",
    }];
  });
}
