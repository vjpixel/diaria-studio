/**
 * workers/retrospectiva/src/entrada-limiter.ts (#16863)
 *
 * Durable Object dos limites de ENVIO do link mágico (`entrada.ts`): por e-mail
 * e global. Em KV, ler e gravar não é atômico e POSTs paralelos passavam do
 * teto; aqui uma instância só (`ENTRADA_LIMITER_NAME`) serializa tudo. O volume
 * cabe: só quem está na allowlist chega até aqui.
 *
 * A vaga é reservada ANTES do envio e devolvida (`/release`) quando o envio
 * falha, para a falha da Brevo não gastar a cota de ninguém.
 */

export const ENTRADA_LIMITER_NAME = "envios";
/**
 * Envios por e-mail, por 24 h: teto contra bombardeio da caixa de quem apoia e
 * contra poucos endereços esgotarem `ENTRADA_GLOBAL_LIMIT` (#16912).
 */
export const ENTRADA_EMAIL_LIMIT = 3;
/**
 * Envios somando todo mundo, por 24 h: 50, decisão do editor de 27/12/2026
 * (#16508). A conta Brevo é a da diária, com balde de 300/dia, e 50 é MAIOR que
 * a folga entre `brevo_diaria.stage5_target_total` (290) e `account_daily_limit`
 * (300) em `platform.config.json`. Com a cota ZERADA no disparo da edição, a
 * Brevo marcou a campanha inteira como `suspended`, em silêncio (#6146,
 * `scripts/lib/brevo-account-quota.ts`); falta parcial não foi medida.
 */
export const ENTRADA_GLOBAL_LIMIT = 50;
export const ENTRADA_WINDOW_MS = 24 * 60 * 60 * 1000;

export type Reserva = { ok: true; id: string } | { ok: false; motivo: "email" | "global" };

interface Envio {
  id: string;
  hash: string;
  at: number;
}

export class EntradaLimiter {
  private state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  /** `POST /reserve {hash}` → `Reserva`; `POST /release {id}` → 204. */
  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname;
    const body = (await request.json()) as { hash?: string; id?: string };
    return this.state.blockConcurrencyWhile(async () => {
      const agora = Date.now();
      // Lista única: o teto global limita o tamanho dela a `ENTRADA_GLOBAL_LIMIT`.
      const envios = ((await this.state.storage.get<Envio[]>("envios")) ?? []).filter(
        (e) => agora - e.at < ENTRADA_WINDOW_MS,
      );
      if (op === "/release") {
        await this.state.storage.put("envios", envios.filter((e) => e.id !== body.id));
        return new Response(null, { status: 204 });
      }
      if (op !== "/reserve" || !body.hash) return new Response(null, { status: 400 });
      if (envios.filter((e) => e.hash === body.hash).length >= ENTRADA_EMAIL_LIMIT) {
        return Response.json({ ok: false, motivo: "email" } satisfies Reserva);
      }
      if (envios.length >= ENTRADA_GLOBAL_LIMIT) {
        return Response.json({ ok: false, motivo: "global" } satisfies Reserva);
      }
      const id = crypto.randomUUID();
      envios.push({ id, hash: body.hash, at: agora });
      await this.state.storage.put("envios", envios);
      return Response.json({ ok: true, id } satisfies Reserva);
    });
  }
}
