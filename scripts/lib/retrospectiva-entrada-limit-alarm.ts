/**
 * scripts/lib/retrospectiva-entrada-limit-alarm.ts (#17248)
 *
 * Alarme do teto global de links mágicos do Worker `retrospectiva`. Atingido o
 * teto, apoiador deixa de receber o link e a tela não muda. O Worker marca o dia
 * no KV `RATE_LIMIT`; este módulo (puro) lê a marca por uma função injetada.
 * Roda dentro de `scripts/worker-dlq-alarm.ts`, como o do Worker `poll` (#16388).
 */
import type { AlarmFinding } from "./alarm-issues.ts";
import { magicLinkAlarmDays } from "./magic-link-limit-alarm.ts";
import { entradaTetoGlobalKey } from "./shared/entrada-teto-alarm-key.ts";

/** KV `RATE_LIMIT` de `workers/retrospectiva/wrangler.toml` (o teste trava a igualdade). */
export const RETROSPECTIVA_RATE_LIMIT_KV_ID = "132c0969a2cf4dfda0a9e7fb511695a4";

/** Algum dia não pôde ser lido; `findings` traz os dos dias que puderam. */
export class EntradaLimitAlarmError extends Error {
  readonly findings: AlarmFinding[];
  constructor(message: string, findings: AlarmFinding[]) {
    super(message);
    this.name = "EntradaLimitAlarmError";
    this.findings = findings;
  }
}

/** `get` devolve `null` para chave ausente e LANÇA em falha de leitura. */
export function buildEntradaLimitFindings(get: (key: string) => string | null, now: Date): AlarmFinding[] {
  const errors: string[] = [];
  const findings = magicLinkAlarmDays(now).flatMap((day): AlarmFinding[] => {
    try {
      if (get(entradaTetoGlobalKey(day)) === null) return [];
    } catch (e) {
      errors.push((e as Error).message);
      return [];
    }
    return [{
      check: "retrospectiva-entrada-global-limit",
      fingerprint: `retrospectiva-entrada-global-limit:${day}`,
      title: `Retrospectiva: teto global de links de acesso atingido em ${day} (UTC)`,
      body: [
        `O Worker \`retrospectiva\` recusou pedido de link de apoiador em ${day} (UTC) por causa do teto global (\`ENTRADA_GLOBAL_LIMIT\`, janela móvel de 24 h, \`workers/retrospectiva/src/entrada-limiter.ts\`).`,
        "",
        "Enquanto o teto estiver cheio, quem pede o link não recebe nada e a tela não muda.",
        "",
        "Conferir se foi uso legítimo (subir o teto, lembrando do balde diário da conta Brevo) ou abuso.",
      ].join("\n"),
      family: "evento",
      labels: ["bug"],
      priority: "P2",
    }];
  });
  if (errors.length > 0) throw new EntradaLimitAlarmError(errors.join("; "), findings);
  return findings;
}
