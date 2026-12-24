/**
 * scripts/lib/signup-spike-alarm.ts (#16560)
 *
 * Lógica pura do alarme de pico de cadastros `inactive`/`complained`. Todos os
 * formulários (`poll` e `cursos`) gravam na conta Kit da diária, então contar
 * no Kit cobre os cinco. Robô barrado com 403 não chega ao Kit e não entra na
 * conta (fica no log `signup_blocked_bot` do Worker).
 *
 * O dia é o do CADASTRO, em BRT: o Kit não expõe a data da reclamação.
 */

import type { AlarmFinding } from "./alarm-issues.ts";
import { matchFixtureEmail } from "./kit-fixture-patterns.ts";
import type { KitSubscriberSummary } from "./kit-subscribers.ts";

export const SIGNUP_SPIKE_STATES = ["inactive", "complained"] as const;
export type SignupSpikeState = (typeof SIGNUP_SPIKE_STATES)[number];

/** Cadastros num dia a partir dos quais há pico. O volume antes do ataque era
 * de 1 a 3 cadastros por dia; no pico do #16560, 43 `inactive`. */
export const SIGNUP_SPIKE_THRESHOLDS: Record<SignupSpikeState, number> = {
  inactive: 10,
  complained: 3,
};

/** Dias olhados para trás, contando hoje: a reclamação chega depois do cadastro. */
export const SIGNUP_SPIKE_LOOKBACK_DAYS = 7;

export interface SignupSpike {
  day: string;
  state: SignupSpikeState;
  count: number;
}

const BRT_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function detectSignupSpikes(
  subs: readonly KitSubscriberSummary[],
  now: Date = new Date(),
): SignupSpike[] {
  const oldest = BRT_DAY.format(new Date(now.getTime() - (SIGNUP_SPIKE_LOOKBACK_DAYS - 1) * 86_400_000));
  const counts = new Map<string, SignupSpike>();
  for (const s of subs) {
    const state = SIGNUP_SPIKE_STATES.find((x) => x === s.state);
    const created = Date.parse(s.created_at ?? "");
    if (!state || !Number.isFinite(created) || matchFixtureEmail(s.email_address) !== null) continue;
    const day = BRT_DAY.format(new Date(created));
    if (day < oldest) continue;
    const key = `${state}:${day}`;
    const spike = counts.get(key) ?? { day, state, count: 0 };
    spike.count++;
    counts.set(key, spike);
  }
  return [...counts.values()]
    .filter((c) => c.count >= SIGNUP_SPIKE_THRESHOLDS[c.state])
    .sort((a, b) => a.day.localeCompare(b.day) || a.state.localeCompare(b.state));
}

/** Uma issue por dia e estado. Só contagem: o repo é público. */
export function toSignupSpikeFindings(spikes: readonly SignupSpike[]): AlarmFinding[] {
  return spikes.map((s) => ({
    check: "signup-spike",
    fingerprint: `signup-spike:${s.state}:${s.day}`,
    family: "evento",
    title: `[diar.ia.br] Kit: pico de cadastros ${s.state} em ${s.day}`,
    body: [
      "Achado automático do alarme `Diaria-Signup-Spike-Alarm` (`scripts/signup-spike-alarm.ts`).",
      "",
      `Cadastros criados em ${s.day} (BRT) e hoje ${s.state} no Kit: ${s.count} ` +
        `(limite: ${SIGNUP_SPIKE_THRESHOLDS[s.state]}). Contagem do momento da detecção.`,
      "",
      "Conferir se é envio automático nos formulários (#16560): país e navegador dos POSTs no analytics",
      "da Cloudflare, e a regra de bloqueio em `scripts/lib/shared/signup-policy.ts`.",
    ].join("\n"),
    labels: ["bug"],
    priority: "P2",
  }));
}
