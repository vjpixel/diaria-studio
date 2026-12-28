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

/** Algum dia não pôde ser avaliado; `findings` traz os dos dias que puderam. */
export class MagicLinkAlarmError extends Error {
  readonly findings: AlarmFinding[];
  constructor(message: string, findings: AlarmFinding[]) {
    super(message);
    this.name = "MagicLinkAlarmError";
    this.findings = findings;
  }
}

/** `get` devolve `null` para chave ausente e LANÇA em falha de leitura.
 * Falha de leitura ou valor não numérico também LANÇA (#16503): o alarme não
 * pode calar. Só depois de avaliar os dois dias, para um dia ruim não impedir o
 * registro do outro. */
export function buildMagicLinkLimitFindings(get: (key: string) => string | null, now: Date): AlarmFinding[] {
  const errors: string[] = [];
  const findings = magicLinkAlarmDays(now).flatMap((day): AlarmFinding[] => {
    const key = magicLinkGlobalKey(day);
    let raw: string | null;
    try {
      raw = get(key);
    } catch (e) {
      errors.push((e as Error).message);
      return [];
    }
    if (raw === null) return [];
    const count = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(count)) {
      errors.push(`contador ${key} não numérico: ${JSON.stringify(raw.slice(0, 40))}`);
      return [];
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
  if (errors.length > 0) throw new MagicLinkAlarmError(errors.join("; "), findings);
  return findings;
}
