/**
 * kit-scheduled-reread.ts (#17592)
 *
 * Decide, pela releitura `GET /v4/broadcasts/{id}`, se o broadcast ficou
 * agendado. Na doc do Kit (https://developers.kit.com/api-reference/broadcasts/get-a-broadcast,
 * lida em 29/12/2026) `send_at` é obrigatório (string ou null); `status` é
 * opcional e sem enum. Por isso quem decide é o `send_at`: `status` só
 * cancela quando PROVA o não agendamento.
 *
 * Não confere audiência nem `public`: isso fica com o chamador.
 */

/** Valores de `status` que provam que o broadcast não vai sair. */
const NOT_SCHEDULED = new Set(["draft", "aborted"]);

/** Valores conhecidos de agendado ou já em saída: não geram aviso. */
const KNOWN_SCHEDULED = new Set(["scheduled", "sending", "sent", "completed"]);

export type KitScheduleCheck = { ok: true; warning?: string } | { ok: false; reason: string };

/**
 * @pure
 * Compara o `send_at` em segundos: os `send_at` do cache local do Kit
 * (`data/kit-cache/broadcasts/`) vêm sem milissegundos.
 */
export function checkKitScheduled(
  reread: { status?: unknown; send_at?: unknown },
  expectedSendAt: string,
): KitScheduleCheck {
  const shown = `status ${String(reread.status)}, send_at ${String(reread.send_at)}`;
  const got = typeof reread.send_at === "string" ? Math.floor(Date.parse(reread.send_at) / 1000) : NaN;
  if (Number.isNaN(got)) return { ok: false, reason: `sem send_at válido (${shown})` };
  if (got !== Math.floor(Date.parse(expectedSendAt) / 1000)) {
    return { ok: false, reason: `send_at divergente do pedido ${expectedSendAt} (${shown})` };
  }
  const status = typeof reread.status === "string" ? reread.status : null;
  if (status !== null && NOT_SCHEDULED.has(status)) return { ok: false, reason: shown };
  if (status !== null && KNOWN_SCHEDULED.has(status)) return { ok: true };
  return {
    ok: true,
    warning: `status ${JSON.stringify(reread.status ?? null)} na releitura do Kit não é conhecido; agendamento aceito pelo send_at ${String(reread.send_at)}.`,
  };
}
